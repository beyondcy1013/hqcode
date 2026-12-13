//! Zero-dependency flat JSON locale catalog loader embedded at compile time.

use std::{collections::HashMap, sync::OnceLock};

use crate::Locale;

static EN_JSON: &str = include_str!("../locales/en.json");
static EN_MAP: OnceLock<HashMap<String, String>> = OnceLock::new();

/// Looks up an exact source message inside the embedded JSON catalog for `locale`.
pub(crate) fn lookup(locale: Locale, message: &str) -> Option<&'static str> {
    match locale {
        Locale::En => EN_MAP
            .get_or_init(|| parse_flat_json_object(EN_JSON))
            .get(message)
            .map(String::as_str),
        Locale::ZhCn | Locale::ZhTw | Locale::Ja | Locale::Ko => None,
    }
}

/// Parses a flat JSON object `{ "source": "translated", ... }` without external crates.
pub(crate) fn parse_flat_json_object(input: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let bytes = input.as_bytes();
    let mut idx = skip_ws(bytes, 0);
    if bytes.get(idx) != Some(&b'{') {
        return map;
    }
    idx += 1;

    loop {
        idx = skip_ws(bytes, idx);
        match bytes.get(idx) {
            None | Some(&b'}') => break,
            Some(&b',') => {
                idx += 1;
                continue;
            }
            Some(&b'"') => {}
            _ => break,
        }

        let Some((key, after_key)) = parse_json_string(input, idx) else {
            break;
        };
        idx = skip_ws(bytes, after_key);
        if bytes.get(idx) != Some(&b':') {
            break;
        }
        idx = skip_ws(bytes, idx + 1);
        let Some((val, after_val)) = parse_json_string(input, idx) else {
            break;
        };
        if !key.is_empty() && !val.is_empty() {
            map.insert(key, val);
        }
        idx = after_val;
    }
    map
}

fn skip_ws(bytes: &[u8], mut idx: usize) -> usize {
    while let Some(&b) = bytes.get(idx) {
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            idx += 1;
        } else {
            break;
        }
    }
    idx
}

fn parse_json_string(input: &str, start_quote: usize) -> Option<(String, usize)> {
    let bytes = input.as_bytes();
    if bytes.get(start_quote) != Some(&b'"') {
        return None;
    }
    let mut out = String::new();
    let mut idx = start_quote + 1;

    while idx < bytes.len() {
        let ch = input[idx..].chars().next()?;
        match ch {
            '"' => return Some((out, idx + 1)),
            '\\' => {
                idx += 1;
                let esc = *bytes.get(idx)?;
                match esc {
                    b'"' => {
                        out.push('"');
                        idx += 1;
                    }
                    b'\\' => {
                        out.push('\\');
                        idx += 1;
                    }
                    b'/' => {
                        out.push('/');
                        idx += 1;
                    }
                    b'b' => {
                        out.push('\x08');
                        idx += 1;
                    }
                    b'f' => {
                        out.push('\x0c');
                        idx += 1;
                    }
                    b'n' => {
                        out.push('\n');
                        idx += 1;
                    }
                    b'r' => {
                        out.push('\r');
                        idx += 1;
                    }
                    b't' => {
                        out.push('\t');
                        idx += 1;
                    }
                    b'u' => {
                        let hex = input.get(idx + 1..idx + 5)?;
                        let code = u16::from_str_radix(hex, 16).ok()?;
                        idx += 5;
                        if (0xD800..=0xDBFF).contains(&code)
                            && bytes.get(idx..idx + 2) == Some(b"\\u")
                        {
                            let low_hex = input.get(idx + 2..idx + 6)?;
                            let low = u16::from_str_radix(low_hex, 16).ok()?;
                            if (0xDC00..=0xDFFF).contains(&low) {
                                let combined = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                out.push(char::from_u32(combined)?);
                                idx += 6;
                                continue;
                            }
                        }
                        out.push(char::from_u32(code as u32)?);
                    }
                    _ => return None,
                }
            }
            _ => {
                out.push(ch);
                idx += ch.len_utf8();
            }
        }
    }
    None
}
