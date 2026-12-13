use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::SystemTime,
};

use axum::{
    body::Bytes,
    extract::{Path as AxumPath, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use tokio::sync::RwLock as AsyncRwLock;

use crate::{AppState, StaticAssetQuery};

const BUNDLE_PAGES: &[&str] = &[
    "index",
    "terminal",
    "login",
    "agent",
    "agent-profiles",
    "collaboration",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BundleKind {
    Js,
    Css,
}

impl BundleKind {
    fn content_type(self) -> &'static str {
        match self {
            Self::Js => "text/javascript; charset=utf-8",
            Self::Css => "text/css; charset=utf-8",
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Js => "js",
            Self::Css => "css",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    path: PathBuf,
    meta: Option<(SystemTime, u64)>,
}

#[derive(Clone)]
struct CachedBundle {
    html_stamp: FileStamp,
    asset_stamps: Vec<FileStamp>,
    bytes: Bytes,
    etag: String,
    version: String,
}

static STATIC_BUNDLE_CACHE: LazyLock<AsyncRwLock<HashMap<(PathBuf, String), CachedBundle>>> =
    LazyLock::new(|| AsyncRwLock::new(HashMap::new()));

pub(crate) fn parse_bundle_name(bundle_name: &str) -> Option<(&'static str, BundleKind)> {
    let (page, kind) = if let Some(page) = bundle_name.strip_suffix(".bundle.js") {
        (page, BundleKind::Js)
    } else if let Some(page) = bundle_name.strip_suffix(".bundle.css") {
        (page, BundleKind::Css)
    } else {
        return None;
    };

    let matched = BUNDLE_PAGES
        .iter()
        .copied()
        .find(|candidate| *candidate == page)?;
    Some((matched, kind))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AssetTagKind {
    Stylesheet,
    ScriptDefer,
    ScriptBlocking,
}

#[derive(Debug, Clone)]
struct HtmlAssetTag {
    start: usize,
    end: usize,
    kind: AssetTagKind,
    asset_path: String,
    normalized_path: PathBuf,
}

fn find_bytes_ci(haystack: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || from >= haystack.len() || haystack.len() - from < needle.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle))
        .map(|offset| from + offset)
}

fn find_tag_end(bytes: &[u8], mut pos: usize) -> Option<usize> {
    let mut quote: Option<u8> = None;
    while pos < bytes.len() {
        let ch = bytes[pos];
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
        } else if ch == b'"' || ch == b'\'' {
            quote = Some(ch);
        } else if ch == b'>' {
            return Some(pos);
        }
        pos += 1;
    }
    None
}

fn parse_attributes(attr_src: &str) -> Vec<(String, Option<String>)> {
    let bytes = attr_src.as_bytes();
    let mut attrs = Vec::new();
    let mut pos = 0;

    while pos < bytes.len() {
        while pos < bytes.len() && (bytes[pos].is_ascii_whitespace() || bytes[pos] == b'/') {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }

        let name_start = pos;
        while pos < bytes.len()
            && !bytes[pos].is_ascii_whitespace()
            && bytes[pos] != b'='
            && bytes[pos] != b'/'
            && bytes[pos] != b'>'
        {
            pos += 1;
        }
        if pos == name_start {
            pos += 1;
            continue;
        }
        let name = attr_src[name_start..pos].to_ascii_lowercase();

        while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }

        let value = if pos < bytes.len() && bytes[pos] == b'=' {
            pos += 1;
            while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
                pos += 1;
            }
            if pos >= bytes.len() {
                Some(String::new())
            } else if bytes[pos] == b'"' || bytes[pos] == b'\'' {
                let q = bytes[pos];
                pos += 1;
                let val_start = pos;
                while pos < bytes.len() && bytes[pos] != q {
                    pos += 1;
                }
                let val = attr_src[val_start..pos].to_string();
                if pos < bytes.len() && bytes[pos] == q {
                    pos += 1;
                }
                Some(val)
            } else {
                let val_start = pos;
                while pos < bytes.len() && !bytes[pos].is_ascii_whitespace() {
                    pos += 1;
                }
                Some(attr_src[val_start..pos].to_string())
            }
        } else {
            None
        };

        attrs.push((name, value));
    }

    attrs
}

fn resolve_local_asset_url(raw_url: &str) -> Option<(String, PathBuf)> {
    let trimmed = raw_url.trim();
    let rel = trimmed.strip_prefix("/assets/")?;
    if rel.starts_with("bundle/") {
        return None;
    }
    let clean = rel
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_start_matches('/');
    let normalized = crate::normalize_static_asset_path(clean)?;
    let asset_path = normalized.to_string_lossy().replace('\\', "/");
    Some((asset_path, normalized))
}

fn scan_html_asset_tags(html: &str) -> Vec<HtmlAssetTag> {
    let bytes = html.as_bytes();
    let mut tags = Vec::new();
    let mut pos = 0;

    while pos < bytes.len() {
        let Some(lt_rel) = bytes[pos..].iter().position(|&b| b == b'<') else {
            break;
        };
        let lt = pos + lt_rel;

        if bytes[lt..].starts_with(b"<!--") {
            if let Some(comment_end) = bytes[lt + 4..].windows(3).position(|w| w == b"-->") {
                pos = lt + 4 + comment_end + 3;
                continue;
            }
            break;
        }

        if bytes.len().saturating_sub(lt) >= 6
            && bytes[lt..lt + 6].eq_ignore_ascii_case(b"<style")
            && bytes
                .get(lt + 6)
                .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>')
        {
            if let Some(open_end) = find_tag_end(bytes, lt + 6) {
                if let Some(close_start) = find_bytes_ci(bytes, open_end + 1, b"</style") {
                    if let Some(close_end) = find_tag_end(bytes, close_start + 7) {
                        pos = close_end + 1;
                        continue;
                    }
                }
            }
            break;
        }

        if bytes.len().saturating_sub(lt) >= 7
            && bytes[lt..lt + 7].eq_ignore_ascii_case(b"<script")
            && bytes
                .get(lt + 7)
                .is_some_and(|b| b.is_ascii_whitespace() || *b == b'/' || *b == b'>')
        {
            let Some(open_end) = find_tag_end(bytes, lt + 7) else {
                break;
            };
            let Some(close_start) = find_bytes_ci(bytes, open_end + 1, b"</script") else {
                pos = open_end + 1;
                continue;
            };
            let Some(close_end) = find_tag_end(bytes, close_start + 8) else {
                break;
            };

            let body_empty = html[open_end + 1..close_start].trim().is_empty();
            if body_empty {
                let attrs = parse_attributes(&html[lt + 7..open_end]);
                let src = attrs
                    .iter()
                    .find(|(name, _)| name == "src")
                    .and_then(|(_, val)| val.as_deref());
                let is_module = attrs.iter().any(|(name, val)| {
                    (name == "type"
                        && val
                            .as_deref()
                            .is_some_and(|v| v.trim().eq_ignore_ascii_case("module")))
                        || name == "nomodule"
                });
                let has_defer = attrs.iter().any(|(name, val)| {
                    name == "defer"
                        && !val
                            .as_deref()
                            .is_some_and(|v| v.trim().eq_ignore_ascii_case("false"))
                });
                if !is_module
                    && let Some(src_val) = src
                    && let Some((asset_path, normalized_path)) = resolve_local_asset_url(src_val)
                {
                    tags.push(HtmlAssetTag {
                        start: lt,
                        end: close_end + 1,
                        kind: if has_defer {
                            AssetTagKind::ScriptDefer
                        } else {
                            AssetTagKind::ScriptBlocking
                        },
                        asset_path,
                        normalized_path,
                    });
                }
            }

            pos = close_end + 1;
            continue;
        }

        if bytes.len().saturating_sub(lt) >= 5
            && bytes[lt..lt + 5].eq_ignore_ascii_case(b"<link")
            && bytes
                .get(lt + 5)
                .is_some_and(|b| b.is_ascii_whitespace() || *b == b'/' || *b == b'>')
        {
            let Some(open_end) = find_tag_end(bytes, lt + 5) else {
                break;
            };
            let attrs = parse_attributes(&html[lt + 5..open_end]);
            let is_stylesheet = attrs.iter().any(|(name, val)| {
                name == "rel"
                    && val
                        .as_deref()
                        .is_some_and(|v| v.trim().eq_ignore_ascii_case("stylesheet"))
            });
            let href = attrs
                .iter()
                .find(|(name, _)| name == "href")
                .and_then(|(_, val)| val.as_deref());
            if is_stylesheet
                && let Some(href_val) = href
                && let Some((asset_path, normalized_path)) = resolve_local_asset_url(href_val)
            {
                tags.push(HtmlAssetTag {
                    start: lt,
                    end: open_end + 1,
                    kind: AssetTagKind::Stylesheet,
                    asset_path,
                    normalized_path,
                });
            }

            pos = open_end + 1;
            continue;
        }

        pos = lt + 1;
    }

    tags
}

async fn read_file_meta(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = tokio::fs::metadata(path).await.ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta.modified().ok()?;
    Some((modified, meta.len()))
}

async fn stamp_matches(stamp: &FileStamp) -> bool {
    read_file_meta(&stamp.path).await == stamp.meta
}

async fn bundle_stamps_match(cached: &CachedBundle) -> bool {
    if !stamp_matches(&cached.html_stamp).await {
        return false;
    }
    for stamp in &cached.asset_stamps {
        if !stamp_matches(stamp).await {
            return false;
        }
    }
    true
}

async fn read_static_file_with_fallback(
    disk_path: &Path,
    asset_path: &str,
) -> Option<(Vec<u8>, Option<(SystemTime, u64)>)> {
    match tokio::fs::read(disk_path).await {
        Ok(contents) => {
            let meta = match tokio::fs::metadata(disk_path).await {
                Ok(m) if m.is_file() => m
                    .modified()
                    .ok()
                    .filter(|_| m.len() == contents.len() as u64)
                    .map(|modified| (modified, m.len())),
                _ => None,
            };
            Some((contents, meta))
        }
        Err(_) => {
            crate::embedded_static_asset(asset_path).map(|asset| (asset.bytes.to_vec(), None))
        }
    }
}

async fn get_or_build_bundle(
    static_dir: &Path,
    page: &'static str,
    kind: BundleKind,
) -> Option<CachedBundle> {
    let bundle_name = format!("{page}.bundle.{}", kind.extension());
    let cache_key = (static_dir.to_path_buf(), bundle_name);

    let cached_candidate = {
        let cache = STATIC_BUNDLE_CACHE.read().await;
        cache.get(&cache_key).cloned()
    };
    if let Some(cached) = cached_candidate
        && bundle_stamps_match(&cached).await
    {
        return Some(cached);
    }

    let html_filename = format!("{page}.html");
    let html_disk_path = static_dir.join(&html_filename);
    let (html_bytes, html_meta) =
        read_static_file_with_fallback(&html_disk_path, &html_filename).await?;
    let html_str = String::from_utf8(html_bytes).ok()?;
    let target_tag_kind = match kind {
        BundleKind::Js => AssetTagKind::ScriptDefer,
        BundleKind::Css => AssetTagKind::Stylesheet,
    };

    let tags: Vec<HtmlAssetTag> = scan_html_asset_tags(&html_str)
        .into_iter()
        .filter(|tag| tag.kind == target_tag_kind)
        .collect();
    if tags.len() < 2 {
        return None;
    }

    let mut asset_stamps = Vec::with_capacity(tags.len());
    let out = match kind {
        BundleKind::Css => {
            let mut css_out = Vec::new();
            for tag in &tags {
                let disk_path = static_dir.join(&tag.normalized_path);
                let (bytes, meta) =
                    read_static_file_with_fallback(&disk_path, &tag.asset_path).await?;
                asset_stamps.push(FileStamp {
                    path: disk_path,
                    meta,
                });
                css_out.extend_from_slice(format!("/* === {} === */\n", tag.asset_path).as_bytes());
                css_out.extend_from_slice(&bytes);
                css_out.push(b'\n');
            }
            css_out
        }
        BundleKind::Js => {
            let mut entries: Vec<(String, String)> = Vec::with_capacity(tags.len());
            for tag in &tags {
                let disk_path = static_dir.join(&tag.normalized_path);
                let (bytes, meta) =
                    read_static_file_with_fallback(&disk_path, &tag.asset_path).await?;
                asset_stamps.push(FileStamp {
                    path: disk_path,
                    meta,
                });
                entries
                    .push((tag.asset_path.clone(), String::from_utf8_lossy(&bytes).into_owned()));
            }
            let payload_json = serde_json::to_string(&entries)
                .ok()?
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029");
            let mut js_out = Vec::with_capacity(payload_json.len() + 256);
            js_out.extend_from_slice(
                b"(function(entries){\n  var parent = document.head || document.documentElement;\n  for (var i = 0; i < entries.length; i++) {\n    var s = document.createElement(\"script\");\n    s.textContent = entries[i][1] + \"\\n//# sourceURL=/assets/\" + entries[i][0];\n    parent.appendChild(s);\n    s.remove();\n  }\n})(",
            );
            js_out.extend_from_slice(payload_json.as_bytes());
            js_out.extend_from_slice(b");\n");
            js_out
        }
    };

    let etag = crate::static_asset_etag(&out);
    let bare = etag.trim_matches('"');
    let version_len = bare.len().min(16);
    let version = bare[..version_len].to_string();

    let built = CachedBundle {
        html_stamp: FileStamp {
            path: html_disk_path,
            meta: html_meta,
        },
        asset_stamps,
        bytes: Bytes::from(out),
        etag,
        version,
    };

    let mut cache = STATIC_BUNDLE_CACHE.write().await;
    cache.insert(cache_key, built.clone());
    Some(built)
}

fn rewrite_url_attribute_version(raw_tag: &str, attr_name: &str, version_url: &str) -> String {
    let bytes = raw_tag.as_bytes();
    let mut pos = 0;

    while pos < bytes.len() {
        let Some(eq_rel) = bytes[pos..].iter().position(|&b| b == b'=') else {
            break;
        };
        let eq = pos + eq_rel;
        let mut name_end = eq;
        while name_end > 0 && bytes[name_end - 1].is_ascii_whitespace() {
            name_end -= 1;
        }
        let mut name_start = name_end;
        while name_start > 0
            && !bytes[name_start - 1].is_ascii_whitespace()
            && bytes[name_start - 1] != b'<'
        {
            name_start -= 1;
        }

        if raw_tag[name_start..name_end].eq_ignore_ascii_case(attr_name) {
            let mut val_start = eq + 1;
            while val_start < bytes.len() && bytes[val_start].is_ascii_whitespace() {
                val_start += 1;
            }
            if val_start < bytes.len() && (bytes[val_start] == b'"' || bytes[val_start] == b'\'') {
                let q = bytes[val_start];
                let inner_start = val_start + 1;
                if let Some(close_rel) = bytes[inner_start..].iter().position(|&b| b == q) {
                    let inner_end = inner_start + close_rel;
                    let mut out = String::with_capacity(raw_tag.len() + 32);
                    out.push_str(&raw_tag[..inner_start]);
                    out.push_str(version_url);
                    out.push_str(&raw_tag[inner_end..]);
                    return out;
                }
            }
        }
        pos = eq + 1;
    }

    raw_tag.to_string()
}

pub(crate) async fn rewrite_html_with_bundles(
    static_dir: &Path,
    html_filename: &str,
    html: String,
) -> String {
    let page = html_filename
        .strip_suffix(".html")
        .and_then(|stem| BUNDLE_PAGES.iter().copied().find(|p| *p == stem));

    let tags = scan_html_asset_tags(&html);
    if tags.is_empty() {
        return html;
    }

    let css_count = tags
        .iter()
        .filter(|t| t.kind == AssetTagKind::Stylesheet)
        .count();
    let js_defer_count = tags
        .iter()
        .filter(|t| t.kind == AssetTagKind::ScriptDefer)
        .count();

    let css_bundle = if css_count >= 2
        && let Some(p) = page
    {
        get_or_build_bundle(static_dir, p, BundleKind::Css).await
    } else {
        None
    };

    let js_bundle = if js_defer_count >= 2
        && let Some(p) = page
    {
        get_or_build_bundle(static_dir, p, BundleKind::Js).await
    } else {
        None
    };

    let mut out = String::with_capacity(html.len());
    let mut cursor = 0;
    let mut emitted_css_bundle = false;
    let mut emitted_js_bundle = false;

    for tag in tags {
        out.push_str(&html[cursor..tag.start]);
        match tag.kind {
            AssetTagKind::Stylesheet => {
                if let (Some(p), Some(bundle)) = (page, css_bundle.as_ref()) {
                    if !emitted_css_bundle {
                        emitted_css_bundle = true;
                        out.push_str(&format!(
                            "<link rel=\"stylesheet\" href=\"/assets/bundle/{p}.bundle.css?v={}\" />",
                            bundle.version
                        ));
                    }
                } else if let Some(etag) =
                    crate::static_asset_etag_for_path(static_dir, &tag.normalized_path).await
                {
                    let bare = etag.trim_matches('"');
                    let ver = &bare[..bare.len().min(16)];
                    let url = format!("/assets/{}?v={ver}", tag.asset_path);
                    out.push_str(&rewrite_url_attribute_version(
                        &html[tag.start..tag.end],
                        "href",
                        &url,
                    ));
                } else {
                    out.push_str(&html[tag.start..tag.end]);
                }
            }
            AssetTagKind::ScriptDefer => {
                if let (Some(p), Some(bundle)) = (page, js_bundle.as_ref()) {
                    if !emitted_js_bundle {
                        emitted_js_bundle = true;
                        out.push_str(&format!(
                            "<script defer src=\"/assets/bundle/{p}.bundle.js?v={}\"></script>",
                            bundle.version
                        ));
                    }
                } else if let Some(etag) =
                    crate::static_asset_etag_for_path(static_dir, &tag.normalized_path).await
                {
                    let bare = etag.trim_matches('"');
                    let ver = &bare[..bare.len().min(16)];
                    let url = format!("/assets/{}?v={ver}", tag.asset_path);
                    out.push_str(&rewrite_url_attribute_version(
                        &html[tag.start..tag.end],
                        "src",
                        &url,
                    ));
                } else {
                    out.push_str(&html[tag.start..tag.end]);
                }
            }
            AssetTagKind::ScriptBlocking => {
                if let Some(etag) =
                    crate::static_asset_etag_for_path(static_dir, &tag.normalized_path).await
                {
                    let bare = etag.trim_matches('"');
                    let ver = &bare[..bare.len().min(16)];
                    let url = format!("/assets/{}?v={ver}", tag.asset_path);
                    out.push_str(&rewrite_url_attribute_version(
                        &html[tag.start..tag.end],
                        "src",
                        &url,
                    ));
                } else {
                    out.push_str(&html[tag.start..tag.end]);
                }
            }
        }
        cursor = tag.end;
    }

    out.push_str(&html[cursor..]);
    out
}

pub(crate) async fn static_bundle_asset(
    State(state): State<AppState>,
    request_headers: HeaderMap,
    Query(query): Query<StaticAssetQuery>,
    AxumPath(bundle_name): AxumPath<String>,
) -> Response {
    let Some((page, kind)) = parse_bundle_name(&bundle_name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(bundle) = get_or_build_bundle(&state.static_dir, page, kind).await else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let content_type = kind.content_type();
    let cache_control = crate::static_asset_cache_control(query.v.as_deref(), &bundle.etag);
    if crate::if_none_match_matches(&request_headers, &bundle.etag) {
        return crate::static_asset_not_modified_response_with_cache_control(
            content_type,
            &bundle.etag,
            cache_control,
        );
    }

    let mut response = bundle.bytes.into_response();
    crate::apply_static_asset_headers_with_cache_control(
        &mut response,
        content_type,
        &bundle.etag,
        cache_control,
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::TestTempDir;
    use axum::{
        body::to_bytes,
        http::{HeaderValue, header},
    };
    use std::time::Duration;

    async fn clear_bundle_cache_for(static_dir: &Path) {
        let mut cache = STATIC_BUNDLE_CACHE.write().await;
        cache.retain(|(dir, _), _| dir != static_dir);
    }

    #[test]
    fn rewrites_real_terminal_and_index_html_asset_counts() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let real_static = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static");
            clear_bundle_cache_for(&real_static).await;

            for page in ["terminal.html", "index.html"] {
                let html = tokio::fs::read_to_string(real_static.join(page))
                    .await
                    .unwrap();
                let rewritten = rewrite_html_with_bundles(&real_static, page, html).await;
                let stem = page.strip_suffix(".html").unwrap();
                assert_eq!(
                    rewritten
                        .matches(&format!("/assets/bundle/{stem}.bundle.css?v="))
                        .count(),
                    1,
                    "{page} should contain exactly one CSS bundle link"
                );
                assert_eq!(
                    rewritten
                        .matches(&format!("/assets/bundle/{stem}.bundle.js?v="))
                        .count(),
                    1,
                    "{page} should contain exactly one JS bundle script"
                );
                assert!(rewritten.contains("/assets/theme-init.js?v="));
                assert!(!rewritten.contains("theme-init.js?v=20261127-ui-unify"));
                assert!(rewritten.contains("<link rel=\"icon\" href=\"/assets/favicon.svg\""));
                assert!(!rewritten.contains("styles-base.css"));
                assert!(!rewritten.contains("app-unified-tasks.js"));
                assert!(rewritten.contains("<style>"));
            }

            clear_bundle_cache_for(&real_static).await;
        });
    }

    #[tokio::test]
    async fn static_bundle_serves_cache_headers_304_404_and_invalidates_on_edit() {
        let temp_dir = TestTempDir::new("webclx-static-bundle-test");
        let static_dir = temp_dir.path().join("static");
        std::fs::create_dir_all(&static_dir).unwrap();

        tokio::fs::write(static_dir.join("theme-init.js"), b"window.__themeInit = 1;")
            .await
            .unwrap();
        tokio::fs::write(static_dir.join("a.css"), b"body { color: red; }")
            .await
            .unwrap();
        tokio::fs::write(static_dir.join("b.css"), b".x { color: blue; }")
            .await
            .unwrap();
        tokio::fs::write(static_dir.join("a.js"), b"window.__a = 1;")
            .await
            .unwrap();
        tokio::fs::write(static_dir.join("b.js"), b"window.__b = 2;")
            .await
            .unwrap();
        let html = r#"<!doctype html>
<html>
  <head>
    <link rel="icon" href="/assets/favicon.svg" />
    <script src="/assets/theme-init.js?v=old"></script>
    <link rel="stylesheet" href="/assets/a.css?v=1" />
    <link rel="stylesheet" href="/assets/b.css?v=1" />
    <script defer src="/assets/a.js?v=1"></script>
    <script defer src="/assets/b.js?v=1"></script>
    <script>window.__inline = true;</script>
  </head>
</html>"#
            .to_string();
        tokio::fs::write(static_dir.join("login.html"), &html)
            .await
            .unwrap();

        let state = crate::tests::test_state(temp_dir.path(), static_dir.clone());
        let rewritten = rewrite_html_with_bundles(&static_dir, "login.html", html.clone()).await;

        assert!(rewritten.contains("<link rel=\"icon\" href=\"/assets/favicon.svg\" />"));
        assert!(rewritten.contains("<script>window.__inline = true;</script>"));
        assert!(rewritten.contains("/assets/bundle/login.bundle.css?v="));
        assert!(rewritten.contains("/assets/bundle/login.bundle.js?v="));
        assert!(!rewritten.contains("/assets/a.js"));
        assert!(!rewritten.contains("/assets/a.css"));
        assert!(!rewritten.contains("theme-init.js?v=old"));

        let bundle_js = get_or_build_bundle(&static_dir, "login", BundleKind::Js)
            .await
            .expect("login bundle js should exist");

        // 1. Unversioned request -> 200 OK with no-cache, must-revalidate
        let res_no_ver = static_bundle_asset(
            State(state.clone()),
            HeaderMap::new(),
            Query(StaticAssetQuery::default()),
            AxumPath("login.bundle.js".to_string()),
        )
        .await;
        assert_eq!(res_no_ver.status(), StatusCode::OK);
        assert_eq!(
            res_no_ver.headers().get(header::CACHE_CONTROL).unwrap(),
            crate::STATIC_ASSET_CACHE_CONTROL
        );
        assert_eq!(
            res_no_ver.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/javascript; charset=utf-8"
        );
        let etag1 = res_no_ver
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let body1 = to_bytes(res_no_ver.into_body(), usize::MAX).await.unwrap();
        let body1_str = std::str::from_utf8(&body1).unwrap();
        assert!(body1_str.contains("\"a.js\""));
        assert!(body1_str.contains("window.__a = 1;"));
        assert!(body1_str.contains("window.__b = 2;"));
        assert!(body1_str.contains("//# sourceURL=/assets/"));

        // 2. Matching ?v=<version> -> immutable
        let res_ver = static_bundle_asset(
            State(state.clone()),
            HeaderMap::new(),
            Query(StaticAssetQuery {
                v: Some(bundle_js.version.clone()),
            }),
            AxumPath("login.bundle.js".to_string()),
        )
        .await;
        assert_eq!(res_ver.status(), StatusCode::OK);
        assert_eq!(
            res_ver.headers().get(header::CACHE_CONTROL).unwrap(),
            crate::STATIC_ASSET_IMMUTABLE_CACHE_CONTROL
        );

        // 3. Mismatched ?v=stale -> no-cache, must-revalidate
        let res_stale = static_bundle_asset(
            State(state.clone()),
            HeaderMap::new(),
            Query(StaticAssetQuery {
                v: Some("0000000000000000".to_string()),
            }),
            AxumPath("login.bundle.js".to_string()),
        )
        .await;
        assert_eq!(res_stale.status(), StatusCode::OK);
        assert_eq!(
            res_stale.headers().get(header::CACHE_CONTROL).unwrap(),
            crate::STATIC_ASSET_CACHE_CONTROL
        );

        // 4. Matching If-None-Match -> 304
        let mut h_inm = HeaderMap::new();
        h_inm.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&etag1).unwrap());
        let res_304 = static_bundle_asset(
            State(state.clone()),
            h_inm,
            Query(StaticAssetQuery {
                v: Some(bundle_js.version.clone()),
            }),
            AxumPath("login.bundle.js".to_string()),
        )
        .await;
        assert_eq!(res_304.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            res_304.headers().get(header::CACHE_CONTROL).unwrap(),
            crate::STATIC_ASSET_IMMUTABLE_CACHE_CONTROL
        );

        // 5. Unknown bundle -> 404
        let res_404 = static_bundle_asset(
            State(state.clone()),
            HeaderMap::new(),
            Query(StaticAssetQuery::default()),
            AxumPath("unknown.bundle.js".to_string()),
        )
        .await;
        assert_eq!(res_404.status(), StatusCode::NOT_FOUND);

        // 6. Edit a.js on disk -> bundle content, ETag, and rewritten HTML ?v= immediately update
        let prev_mtime = std::fs::metadata(static_dir.join("a.js"))
            .unwrap()
            .modified()
            .unwrap();
        tokio::fs::write(static_dir.join("a.js"), b"window.__a = 999;")
            .await
            .unwrap();
        std::fs::File::options()
            .write(true)
            .open(static_dir.join("a.js"))
            .unwrap()
            .set_modified(prev_mtime + Duration::from_secs(2))
            .unwrap();

        let res_updated = static_bundle_asset(
            State(state),
            HeaderMap::new(),
            Query(StaticAssetQuery::default()),
            AxumPath("login.bundle.js".to_string()),
        )
        .await;
        assert_eq!(res_updated.status(), StatusCode::OK);
        let etag2 = res_updated
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert_ne!(etag2, etag1);
        let body2 = to_bytes(res_updated.into_body(), usize::MAX).await.unwrap();
        assert!(
            std::str::from_utf8(&body2)
                .unwrap()
                .contains("window.__a = 999;")
        );

        let rewritten2 = rewrite_html_with_bundles(&static_dir, "login.html", html).await;
        assert!(!rewritten2.contains(&bundle_js.version));

        clear_bundle_cache_for(&static_dir).await;
    }
}
