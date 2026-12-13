use super::*;

#[test]
fn picker_rows_require_title_and_list_structure() {
    let (models, reason) = parse_model_catalog(b"Select Model and Effort\n > 1. gpt-6.1-sol (current)\n   2. provider/model.1\n   3. gpt-6.1-sol\n Esc to cancel");
    assert_eq!(models, ["gpt-6.1-sol", "provider/model.1"]);
    assert!(reason.is_empty());
    assert_eq!(
        parse_model_catalog(b"Choose model\n  GLM-5.2-ArkTS-SPARK\n  OpenPangu-2.0-Pro").0,
        ["GLM-5.2-ArkTS-SPARK", "OpenPangu-2.0-Pro"]
    );
}

#[test]
fn picker_does_not_promote_prose_scrollback_or_invalid_rows() {
    for input in [
        "no picker here",
        "gpt-6.1-sol\ngpt-6.1-sol",
        "Models available in a reply: gpt-6.1-sol",
        "Select model\n ordinary prose about models\n  invalid $ token\n  x\n  模型\n  Default\n Esc to close\n  outside-model",
    ] {
        assert!(parse_model_catalog(input.as_bytes()).0.is_empty(), "{input}");
    }
    assert!(parse_model_catalog(b"Select model\n  \xffabc").0.is_empty());
    assert!(
        parse_model_catalog(format!("Select model\n  {}", "a".repeat(65)).as_bytes())
            .0
            .is_empty()
    );
}

#[test]
fn picker_handles_sgr_and_excerpts_are_utf8_bounded() {
    assert_eq!(
        parse_model_catalog(b"\x1b[1mSelect model\x1b[0m\n  \x1b[32mprovider/model-1\x1b[0m").0,
        ["provider/model-1"]
    );
    let text = "模".repeat(2000);
    let excerpt = truncate_probe_excerpt(text.as_bytes());
    assert!(excerpt.len() <= 4096);
    assert!(text.starts_with(&excerpt));
}
