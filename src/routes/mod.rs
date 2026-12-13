mod agent;
mod artifacts;
mod auth;
mod codearts;
mod codebuddy;
mod codex_task;
mod collaboration;
#[cfg(not(feature = "hqcode-brand"))]
mod cymusic_diagnostics;
mod frp;
mod gateway;
mod native_login;
mod opencode;
mod operations;
mod pages;
mod system;
mod terminal;
mod workspace;

use axum::{
    Router,
    body::{Body, HttpBody, to_bytes},
    extract::Request,
    http::{self, Response},
    middleware::{self, Next},
    routing::get,
};
use tower_http::compression::CompressionLayer;

use crate::{AppState, auth_guard, spa_fallback};

const MAX_LOCALIZE_ERROR_BYTES: usize = 64 * 1024;
const MAX_LOCALIZE_JSON_OK_BYTES: usize = 16 * 1024;
const LOCALIZABLE_JSON_FIELDS: &[&str] = &["message", "error", "detail", "warning"];

pub(super) fn app(state: AppState) -> Router {
    #[allow(unused_mut)]
    let mut protected = Router::new()
        .merge(pages::protected())
        .merge(artifacts::protected_routes())
        .merge(workspace::routes())
        .merge(operations::routes())
        .merge(gateway::routes())
        .merge(frp::routes())
        .merge(system::routes())
        .merge(auth::routes())
        .merge(codebuddy::routes())
        .merge(opencode::routes())
        .merge(codearts::routes())
        .merge(native_login::routes())
        .merge(crate::agy::routes())
        .merge(crate::workflow_scheduler::routes())
        .merge(crate::devin::routes())
        .merge(crate::qoder::routes())
        .merge(codex_task::routes())
        .merge(collaboration::routes());
    #[cfg(not(feature = "hqcode-brand"))]
    {
        protected = protected.merge(cymusic_diagnostics::protected_routes());
    }
    let protected = protected
        .merge(terminal::routes())
        .merge(agent::routes())
        // SPA path routing: any non-API/asset GET that matches no explicit route
        // serves the app shell so deep links like /settings/agent survive refresh.
        .fallback(get(spa_fallback))
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(state.clone(), auth_guard::require_auth));

    #[allow(unused_mut)]
    let mut app = pages::public(state.clone())
        .merge(gateway::proxy_routes().with_state(state.clone()))
        .merge(artifacts::public_routes().with_state(state.clone()));
    #[cfg(not(feature = "hqcode-brand"))]
    {
        app = app.merge(cymusic_diagnostics::public_routes().with_state(state.clone()));
    }
    app.merge(protected)
        .layer(middleware::from_fn(localize_response))
        // Compress text/JSON APIs as usual, but skip SSE streams, already-compressed
        // media/fonts, and file downloads: a compressed response buffers/drops its
        // Content-Length header, breaking SSE flushing and browser download progress.
        .layer(CompressionLayer::new().compress_when(skip_file_downloads))
}

async fn localize_response(req: Request, next: Next) -> axum::response::Response {
    let locale = i18n_core::resolve_request_locale(
        req.headers().get("x-locale").and_then(|v| v.to_str().ok()),
        req.headers()
            .get(http::header::COOKIE)
            .and_then(|v| v.to_str().ok()),
        req.headers()
            .get(http::header::ACCEPT_LANGUAGE)
            .and_then(|v| v.to_str().ok()),
    );
    let path = req.uri().path();
    let should_inspect = locale != i18n_core::Locale::ZhCn
        && path.starts_with("/api/")
        && !path.starts_with("/api/codex-proxy/")
        && !path.starts_with("/api/upstream/")
        && !path.starts_with("/api/file")
        && !path.starts_with("/api/terminal/ws");

    let res = next.run(req).await;
    if !should_inspect || res.status() == http::StatusCode::SWITCHING_PROTOCOLS {
        return res;
    }

    if is_attachment(res.headers()) {
        return res;
    }

    let media_type = response_media_type(res.headers());
    if media_type == "text/event-stream" {
        return res;
    }

    let is_error = res.status().is_client_error() || res.status().is_server_error();
    let is_plain_error = is_error && media_type == "text/plain";
    let is_json = media_type == "application/json";
    if !is_plain_error && !is_json {
        return res;
    }

    let max_bytes = if is_error {
        MAX_LOCALIZE_ERROR_BYTES
    } else {
        MAX_LOCALIZE_JSON_OK_BYTES
    };

    if let Some(len) = res
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<usize>().ok())
        && len > max_bytes
    {
        return res;
    }
    let size_hint = res.body().size_hint();
    if size_hint.lower() > max_bytes as u64 {
        return res;
    }
    if !is_error
        && size_hint
            .exact()
            .is_none_or(|exact| exact > max_bytes as u64)
    {
        return res;
    }

    let (mut parts, body) = res.into_parts();
    let Ok(bytes) = to_bytes(body, max_bytes).await else {
        return Response::from_parts(parts, Body::empty());
    };

    if is_plain_error {
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return Response::from_parts(parts, Body::from(bytes));
        };
        let translated = i18n_core::translate(locale, text);
        if translated.as_ref() != text {
            parts.headers.remove(http::header::CONTENT_LENGTH);
            return Response::from_parts(parts, Body::from(translated.into_owned()));
        }
        return Response::from_parts(parts, Body::from(bytes));
    }

    let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    let mut changed = localize_json_object_fields(&mut value, locale);
    if let Some(data_obj) = value.get_mut("data") {
        changed |= localize_json_object_fields(data_obj, locale);
    }
    if changed && let Ok(serialized) = serde_json::to_vec(&value) {
        parts.headers.remove(http::header::CONTENT_LENGTH);
        return Response::from_parts(parts, Body::from(serialized));
    }
    Response::from_parts(parts, Body::from(bytes))
}

fn localize_json_object_fields(value: &mut serde_json::Value, locale: i18n_core::Locale) -> bool {
    let Some(map) = value.as_object_mut() else {
        return false;
    };
    let mut changed = false;
    for field in LOCALIZABLE_JSON_FIELDS {
        if let Some(serde_json::Value::String(text)) = map.get_mut(*field) {
            let translated = i18n_core::translate(locale, text);
            if translated.as_ref() != text.as_str() {
                *text = translated.into_owned();
                changed = true;
            }
        }
    }
    changed
}

fn is_attachment(headers: &http::HeaderMap) -> bool {
    headers
        .get_all(http::header::CONTENT_DISPOSITION)
        .iter()
        .any(|disposition| {
            disposition
                .to_str()
                .map(|value| value.to_ascii_lowercase().contains("attachment"))
                .unwrap_or(false)
        })
}

fn response_media_type(headers: &http::HeaderMap) -> String {
    headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Returns `false` (don't compress) for SSE streams, already-compressed media
/// and fonts, and binary file downloads so streaming flushes immediately and
/// `Content-Length` headers are preserved.
fn skip_file_downloads(
    _status: http::StatusCode,
    _version: http::Version,
    headers: &http::HeaderMap,
    _extensions: &http::Extensions,
) -> bool {
    if headers
        .get_all(http::header::CONTENT_DISPOSITION)
        .iter()
        .any(|disposition| {
            disposition
                .to_str()
                .map(|value| value.to_ascii_lowercase().contains("attachment"))
                .unwrap_or(false)
        })
    {
        return false;
    }
    let media_type = headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_default();
    !matches!(
        media_type.as_str(),
        "text/event-stream"
            | "application/vnd.android.package-archive"
            | "application/zip"
            | "application/gzip"
            | "application/octet-stream"
            | "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "image/x-icon"
            | "font/woff2"
            | "font/woff"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn should_compress(content_type: Option<&str>, content_disposition: Option<&str>) -> bool {
        let mut headers = http::HeaderMap::new();
        if let Some(value) = content_type {
            headers.insert(http::header::CONTENT_TYPE, value.parse().unwrap());
        }
        if let Some(value) = content_disposition {
            headers.insert(http::header::CONTENT_DISPOSITION, value.parse().unwrap());
        }
        skip_file_downloads(
            http::StatusCode::OK,
            http::Version::HTTP_11,
            &headers,
            &http::Extensions::new(),
        )
    }

    #[test]
    fn skip_file_downloads_excludes_sse_compressed_media_and_attachments() {
        assert!(!should_compress(Some("text/event-stream"), None));
        assert!(!should_compress(Some("text/event-stream; charset=utf-8"), None));
        assert!(!should_compress(Some("Text/Event-Stream; Charset=UTF-8"), None));
        assert!(!should_compress(Some("font/woff2"), None));
        assert!(!should_compress(Some("font/woff"), None));
        assert!(!should_compress(Some("image/png"), None));
        assert!(!should_compress(Some("image/jpeg"), None));
        assert!(!should_compress(Some("image/webp"), None));
        assert!(!should_compress(Some("image/gif"), None));
        assert!(!should_compress(Some("image/x-icon"), None));
        assert!(!should_compress(Some("application/vnd.android.package-archive"), None));
        assert!(!should_compress(Some("application/zip"), None));
        assert!(!should_compress(Some("application/gzip"), None));
        assert!(!should_compress(Some("application/octet-stream"), None));
        assert!(!should_compress(Some("application/json"), Some("attachment")));
        assert!(!should_compress(
            Some("text/plain; charset=utf-8"),
            Some("attachment; filename=\"notes.txt\"")
        ));
    }

    #[test]
    fn skip_file_downloads_keeps_text_json_and_svg_compressed() {
        assert!(should_compress(Some("application/json"), None));
        assert!(should_compress(Some("application/json; charset=utf-8"), None));
        assert!(should_compress(Some("text/html; charset=utf-8"), None));
        assert!(should_compress(Some("text/javascript; charset=utf-8"), None));
        assert!(should_compress(Some("text/css; charset=utf-8"), None));
        assert!(should_compress(Some("text/plain; charset=utf-8"), None));
        assert!(should_compress(Some("image/svg+xml"), None));
        assert!(should_compress(None, None));
    }

    #[tokio::test]
    async fn localize_response_translates_api_errors_and_json_while_skipping_proxy_and_files() {
        use axum::{Json, routing::get};

        async fn err_plain() -> (http::StatusCode, &'static str) {
            (http::StatusCode::UNAUTHORIZED, "用户名或密码错误")
        }
        async fn ok_json() -> Json<serde_json::Value> {
            Json(serde_json::json!({
                "ok": true,
                "message": "WebUI 登录密码已更新，请重新登录。"
            }))
        }
        async fn passthrough_file() -> (http::StatusCode, &'static str) {
            (http::StatusCode::BAD_REQUEST, "用户名或密码错误")
        }
        async fn passthrough_proxy() -> (http::StatusCode, &'static str) {
            (http::StatusCode::BAD_GATEWAY, "用户名或密码错误")
        }

        let router = Router::new()
            .route("/api/auth/login", get(err_plain))
            .route("/api/auth/password", get(ok_json))
            .route("/api/file", get(passthrough_file))
            .route("/api/codex-proxy/test", get(passthrough_proxy))
            .layer(middleware::from_fn(localize_response))
            .layer(CompressionLayer::new().compress_when(skip_file_downloads));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        let resp = client
            .get(format!("{base}/api/auth/login"))
            .header(http::header::COOKIE, "webclx_locale=en")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::UNAUTHORIZED);
        assert_eq!(resp.text().await.unwrap(), "Invalid username or password");

        let resp = client
            .get(format!("{base}/api/auth/login"))
            .header(http::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.text().await.unwrap(), "Invalid username or password");

        let resp = client
            .get(format!("{base}/api/auth/login"))
            .header(http::header::COOKIE, "webclx_locale=zh-CN")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.text().await.unwrap(), "用户名或密码错误");

        let resp = client
            .get(format!("{base}/api/auth/password"))
            .header(http::header::COOKIE, "webclx_locale=en")
            .send()
            .await
            .unwrap();
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["message"], "WebUI login password updated. Please sign in again.");

        let file_resp = client
            .get(format!("{base}/api/file"))
            .header(http::header::COOKIE, "webclx_locale=en")
            .send()
            .await
            .unwrap();
        assert_eq!(file_resp.text().await.unwrap(), "用户名或密码错误");

        let proxy_resp = client
            .get(format!("{base}/api/codex-proxy/test"))
            .header(http::header::COOKIE, "webclx_locale=en")
            .send()
            .await
            .unwrap();
        assert_eq!(proxy_resp.text().await.unwrap(), "用户名或密码错误");

        server.abort();
    }
}
