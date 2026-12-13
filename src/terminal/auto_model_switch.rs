//! P1 only: pure picker parsing and probe transport contracts. No runtime switch.
use serde::Serialize;
use settings_core::TerminalAutoModelSwitchProbe;

#[derive(Debug, Serialize)]
pub(crate) struct ModelCatalogProbeResponse {
    pub agent: String,
    pub session_id: String,
    #[serde(flatten)]
    pub probe: TerminalAutoModelSwitchProbe,
}

#[derive(Debug, Serialize)]
pub(crate) struct ModelCatalogProbeError {
    pub error: String,
    pub candidates: Vec<ProbeSessionCandidate>,
    #[serde(skip)]
    pub status: axum::http::StatusCode,
}

impl ModelCatalogProbeError {
    pub fn internal(error: impl ToString) -> Self {
        Self {
            error: error.to_string(),
            candidates: vec![],
            status: axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn bad_request(error: impl ToString) -> Self {
        Self {
            error: error.to_string(),
            candidates: vec![],
            status: axum::http::StatusCode::BAD_REQUEST,
        }
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct ProbeSessionCandidate {
    pub session_id: String,
    pub name: String,
    pub model_family: String,
}

pub(crate) fn picker_title(line: &str) -> bool {
    let line = line.to_lowercase();
    (line.contains("model")
        && ["select", "choose", "selection", "available models"]
            .iter()
            .any(|word| line.contains(word)))
        || (line.contains("模型") && ["选择", "可用"].iter().any(|word| line.contains(word)))
}

pub(crate) fn plain_snapshot(snapshot: &[u8]) -> String {
    let text = String::from_utf8_lossy(snapshot);
    let mut chars = text.chars();
    let mut plain = String::new();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.next() == Some('[') {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
        } else if !c.is_control() || matches!(c, '\n' | '\t') {
            plain.push(c);
        }
    }
    plain
}

pub(crate) fn parse_model_catalog(snapshot: &[u8]) -> (Vec<String>, String) {
    let plain = plain_snapshot(snapshot);
    let lines: Vec<_> = plain.lines().collect();
    let Some(title) = lines.iter().rposition(|line| picker_title(line)) else {
        return (vec![], "未检测到模型选择器标题".into());
    };
    let mut models = Vec::new();
    for line in lines.iter().skip(title + 1) {
        let row =
            line.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '│' | '┃' | '║'));
        if row.is_empty() {
            continue;
        }
        if row.to_lowercase().starts_with("esc")
            || row.to_lowercase().starts_with("press esc")
            || row.contains('╰')
            || row.contains('└')
        {
            break;
        }
        let marked = row.starts_with(['❯', '›', '>', '●', '○', '◉', '*']);
        let mut value = row
            .trim_start_matches(['❯', '›', '>', '●', '○', '◉', '*'])
            .trim_start();
        let numbered = value
            .split_once(['.', ')'])
            .is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        if numbered {
            value = value.split_once(['.', ')']).unwrap().1.trim_start();
        }
        let indented = line.len() - line.trim_start().len() >= 2;
        if !marked && !numbered && !indented {
            continue;
        }
        let token = value.split_whitespace().next().unwrap_or("");
        // Plain indented rows must contain just the model. Described rows need
        // an explicit selection marker or number; prose is never a catalog.
        if !marked && !numbered && value.trim() != token {
            continue;
        }
        if !(2..=64).contains(&token.len())
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
        {
            continue;
        }
        if [
            "default", "custom", "other", "current", "model", "models", "cancel", "back", "enter",
        ]
        .contains(&token.to_ascii_lowercase().as_str())
        {
            continue;
        }
        if !models.iter().any(|m| m == token) {
            models.push(token.to_string());
        }
    }
    let reason = if models.is_empty() {
        "未在模型选择器列表行中找到合法模型名".into()
    } else if models.len() > 50 {
        models.clear();
        "探测结果超过50个模型，未保存；请缩小选择器范围".into()
    } else {
        String::new()
    };
    (models, reason)
}

pub(crate) fn truncate_probe_excerpt(snapshot: &[u8]) -> String {
    let text = String::from_utf8_lossy(snapshot);
    let mut end = text.len().min(4096);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

#[cfg(test)]
mod tests;
