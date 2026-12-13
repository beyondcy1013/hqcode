//! Shared, brand-agnostic localization primitives for HQCode and sibling binaries.
//!
//! Resolves active request locales (`zh-CN` / `en`) from headers or cookies and
//! translates backend API/error messages without adding runtime dependencies.

mod catalog;
mod messages;

use std::borrow::Cow;

/// Supported UI & API localization targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locale {
    ZhCn,
    ZhTw,
    En,
    Ja,
    Ko,
}

impl Locale {
    /// Returns the BCP 47 tag string for this locale.
    pub fn as_tag(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
            Self::En => "en",
            Self::Ja => "ja",
            Self::Ko => "ko",
        }
    }
}

/// Parses a single locale token (`en`, `en-US`, `zh-CN`, `zh-TW`, `ja`, `ko`, etc.).
pub fn parse_locale(value: &str) -> Option<Locale> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.to_ascii_lowercase().replace('_', "-");
    let mut parts = normalized.split('-');
    let primary = parts.next().unwrap_or_default();
    match primary {
        "en" => Some(Locale::En),
        "ja" => Some(Locale::Ja),
        "ko" => Some(Locale::Ko),
        "zh" => {
            if parts.any(|sub| matches!(sub, "tw" | "hk" | "mo" | "hant")) {
                Some(Locale::ZhTw)
            } else {
                Some(Locale::ZhCn)
            }
        }
        _ => None,
    }
}

/// Extracts a locale from a `Cookie` header, supporting both `hqcode_locale` and `webclx_locale`.
pub fn parse_cookie_locale(cookie_header: &str) -> Option<Locale> {
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        let Some((name, raw_val)) = trimmed.split_once('=') else {
            continue;
        };
        let key = name.trim();
        if (key == "hqcode_locale" || key == "webclx_locale")
            && let Some(locale) = parse_locale(raw_val.trim().trim_matches('"'))
        {
            return Some(locale);
        }
    }
    None
}

/// Resolves the highest-weight supported locale from an HTTP `Accept-Language` header.
pub fn parse_accept_language(header: &str) -> Locale {
    let mut best: Option<(u16, usize, Locale)> = None;
    for (idx, item) in header.split(',').enumerate() {
        let mut segments = item.split(';');
        let tag = segments.next().unwrap_or_default().trim();
        if tag.is_empty() {
            continue;
        }
        let mut weight: u16 = 1000;
        let mut invalid_q = false;
        for param in segments {
            let param = param.trim();
            if let Some((k, v)) = param.split_once('=')
                && k.trim().eq_ignore_ascii_case("q")
            {
                match v.trim().parse::<f32>() {
                    Ok(q) if q.is_finite() && (0.0..=1.0).contains(&q) => {
                        weight = (q * 1000.0).round() as u16;
                    }
                    _ => invalid_q = true,
                }
            }
        }
        if invalid_q || weight == 0 {
            continue;
        }
        let Some(locale) = parse_locale(tag) else {
            continue;
        };
        let replace = match best {
            None => true,
            Some((best_w, best_idx, _)) => {
                weight > best_w || (weight == best_w && idx < best_idx)
            }
        };
        if replace {
            best = Some((weight, idx, locale));
        }
    }
    best.map(|(_, _, locale)| locale).unwrap_or(Locale::ZhCn)
}

/// Resolves request locale with precedence: `X-Locale` > `Cookie` > `Accept-Language` > `zh-CN`.
pub fn resolve_request_locale(
    x_locale: Option<&str>,
    cookie: Option<&str>,
    accept_language: Option<&str>,
) -> Locale {
    if let Some(raw) = x_locale
        && let Some(locale) = parse_locale(raw)
    {
        return locale;
    }
    if let Some(raw) = cookie
        && let Some(locale) = parse_cookie_locale(raw)
    {
        return locale;
    }
    if let Some(raw) = accept_language {
        return parse_accept_language(raw);
    }
    Locale::ZhCn
}

/// Translates a backend message into the requested `Locale`.
///
/// Returns `Cow::Borrowed` untouched for `Locale::ZhCn` or empty/ASCII-only inputs.
pub fn translate(locale: Locale, message: &str) -> Cow<'_, str> {
    if locale == Locale::ZhCn || message.is_empty() || message.is_ascii() {
        return Cow::Borrowed(message);
    }
    if let Some(found) = catalog::lookup(locale, message) {
        return Cow::Borrowed(found);
    }
    match locale {
        Locale::En => messages::translate_to_en(message),
        Locale::ZhCn | Locale::ZhTw | Locale::Ja | Locale::Ko => Cow::Borrowed(message),
    }
}

/// Translates `template` into `locale` and substitutes `{key}` placeholders.
pub fn translate_with_vars(locale: Locale, template: &str, vars: &[(&str, &str)]) -> String {
    let mut rendered = translate(locale, template).into_owned();
    for (key, value) in vars {
        let placeholder = format!("{{{key}}}");
        if rendered.contains(&placeholder) {
            rendered = rendered.replace(&placeholder, value);
        }
    }
    rendered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_locale_handles_variants_and_rejects_unknown() {
        assert_eq!(parse_locale("en"), Some(Locale::En));
        assert_eq!(parse_locale("en-US"), Some(Locale::En));
        assert_eq!(parse_locale("en_GB"), Some(Locale::En));
        assert_eq!(parse_locale("EN"), Some(Locale::En));
        assert_eq!(parse_locale("zh"), Some(Locale::ZhCn));
        assert_eq!(parse_locale("zh-CN"), Some(Locale::ZhCn));
        assert_eq!(parse_locale("zh_Hans"), Some(Locale::ZhCn));
        assert_eq!(parse_locale("zh-TW"), Some(Locale::ZhTw));
        assert_eq!(parse_locale("zh_Hant_HK"), Some(Locale::ZhTw));
        assert_eq!(parse_locale("ja-JP"), Some(Locale::Ja));
        assert_eq!(parse_locale("ko"), Some(Locale::Ko));
        assert_eq!(parse_locale("fr-FR"), None);
        assert_eq!(parse_locale("   "), None);
    }

    #[test]
    fn parse_cookie_locale_supports_both_hqcode_and_webclx_cookies() {
        assert_eq!(
            parse_cookie_locale("foo=1; hqcode_locale=en; theme=dark"),
            Some(Locale::En)
        );
        assert_eq!(
            parse_cookie_locale("webclx_locale=en-US; other=2"),
            Some(Locale::En)
        );
        assert_eq!(
            parse_cookie_locale("hqcode_locale=zh-CN"),
            Some(Locale::ZhCn)
        );
        assert_eq!(parse_cookie_locale("session=abc"), None);
    }

    #[test]
    fn parse_accept_language_respects_q_weights_and_defaults_to_zh_cn() {
        assert_eq!(parse_accept_language("en-US,en;q=0.9,zh-CN;q=0.8"), Locale::En);
        assert_eq!(parse_accept_language("fr-FR;q=1.0, en;q=0.7, zh;q=0.9"), Locale::ZhCn);
        assert_eq!(parse_accept_language("en;q=0, zh-CN;q=0.5"), Locale::ZhCn);
        assert_eq!(parse_accept_language("en;q=invalid, fr"), Locale::ZhCn);
        assert_eq!(parse_accept_language(""), Locale::ZhCn);
    }

    #[test]
    fn resolve_request_locale_follows_precedence() {
        assert_eq!(
            resolve_request_locale(
                Some("zh-CN"),
                Some("hqcode_locale=en"),
                Some("en-US,en;q=0.9"),
            ),
            Locale::ZhCn
        );
        assert_eq!(
            resolve_request_locale(
                None,
                Some("hqcode_locale=en"),
                Some("zh-CN,zh;q=0.9"),
            ),
            Locale::En
        );
        assert_eq!(
            resolve_request_locale(None, None, Some("en-GB,en;q=0.8")),
            Locale::En
        );
        assert_eq!(resolve_request_locale(None, None, None), Locale::ZhCn);
    }

    #[test]
    fn translate_covers_exact_template_and_zh_passthrough() {
        assert_eq!(translate(Locale::ZhCn, "用户名或密码错误"), "用户名或密码错误");
        assert_eq!(
            translate(Locale::En, "用户名或密码错误"),
            "Invalid username or password"
        );
        assert_eq!(
            translate(Locale::En, "WebUI 登录密码已更新，请重新登录。"),
            "WebUI login password updated. Please sign in again."
        );
        assert_eq!(
            translate(Locale::En, "保存文件失败: Permission denied"),
            "Failed to save file: Permission denied"
        );
        assert_eq!(
            translate(Locale::En, "auth.json JSON 格式无效。"),
            "Invalid JSON format in auth.json."
        );
        assert_eq!(
            translate(Locale::En, "文件超过 2048 KB，当前页面只支持在线编辑较小的 UTF-8 文本文件。"),
            "File exceeds 2048 KB; only smaller UTF-8 text files can be edited online."
        );
        assert_eq!(translate(Locale::En, "plain ascii"), "plain ascii");
    }

    #[test]
    fn json_catalog_and_variable_interpolation_work() {
        let parsed = catalog::parse_flat_json_object(
            r#"{ "关闭倒计时 {n} 秒": "Closing in {n}s", "转义\"引号\"": "Escaped \"quote\"\nline2" }"#,
        );
        assert_eq!(
            parsed.get("关闭倒计时 {n} 秒").map(String::as_str),
            Some("Closing in {n}s")
        );
        assert_eq!(
            parsed.get("转义\"引号\"").map(String::as_str),
            Some("Escaped \"quote\"\nline2")
        );
        assert_eq!(
            translate_with_vars(Locale::ZhCn, "关闭倒计时 {n} 秒", &[("n", "3")]),
            "关闭倒计时 3 秒"
        );
        assert_eq!(Locale::ZhTw.as_tag(), "zh-TW");
        assert_eq!(Locale::Ja.as_tag(), "ja");
        assert_eq!(Locale::Ko.as_tag(), "ko");
    }
}
