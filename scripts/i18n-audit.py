#!/usr/bin/env python3
"""Audit HTML, JS, and Rust UI/API CJK strings against active i18n dictionaries.

Supports:
  --check-html             Exit non-zero if any HTML CJK text/attr remains untranslated.
  --export-missing <path>  Write JSON map of untranslated strings grouped by layer.
  --json                   Print machine-readable summary to stdout.
"""

from __future__ import annotations

import argparse
import html as html_lib
import json
import re
import subprocess
import sys
from pathlib import Path

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
SCRIPT_STYLE_COMMENT_RE = re.compile(
    r"<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?</script>|<style\b[^>]*>[\s\S]*?</style>",
    re.IGNORECASE,
)
TAG_RE = re.compile(r"<([a-zA-Z0-9-]+)\b([^>]*)>")
ATTR_RE = re.compile(
    r"""\b(aria-label|aria-description|placeholder|title|alt)\s*=\s*(?:"([^"]*)"|'([^']*)')""",
    re.IGNORECASE,
)
INPUT_TYPE_RE = re.compile(r"""\btype\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
INPUT_VALUE_RE = re.compile(r"""\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)


def extract_html_items(static_dir: Path) -> list[tuple[str, str]]:
    found: dict[str, set[str]] = {}
    for html_file in sorted(static_dir.glob("*.html")):
        if html_file.name.startswith("."):
            continue
        raw = html_file.read_text(encoding="utf-8", errors="ignore")
        stripped = SCRIPT_STYLE_COMMENT_RE.sub("", raw)
        items: set[str] = set()
        for tag_match in TAG_RE.finditer(stripped):
            attrs = tag_match.group(2)
            for am in ATTR_RE.finditer(attrs):
                val = html_lib.unescape((am.group(2) or am.group(3) or "").strip())
                if CJK_RE.search(val):
                    items.add(val)
            if tag_match.group(1).lower() == "input":
                tm = INPUT_TYPE_RE.search(attrs)
                itype = (tm.group(1) or tm.group(2) or "text").lower() if tm else "text"
                if itype in ("button", "submit", "reset"):
                    vm = INPUT_VALUE_RE.search(attrs)
                    if vm:
                        val = html_lib.unescape((vm.group(1) or vm.group(2) or "").strip())
                        if CJK_RE.search(val):
                            items.add(val)
        text_only = re.sub(r"<[^>]+>", "\n", stripped)
        for line in text_only.splitlines():
            val = html_lib.unescape(line.strip())
            if val and CJK_RE.search(val):
                items.add(val)
        for item in sorted(items):
            found.setdefault(item, set()).add(html_file.name)
    return [(item, ",".join(sorted(files))) for item, files in sorted(found.items())]


def extract_js_strings(static_dir: Path) -> list[tuple[str, str]]:
    found: dict[str, set[str]] = {}
    for js_file in sorted(static_dir.rglob("*.js")):
        rel = js_file.relative_to(static_dir).as_posix()
        if (
            js_file.name.startswith(".")
            or js_file.name.startswith("i18n")
            or rel.startswith("vendor/")
        ):
            continue
        text = js_file.read_text(encoding="utf-8", errors="ignore")
        # Strip line/block comments conservatively (skipping strings).
        i = 0
        n = len(text)
        line_start = 0
        while i < n:
            ch = text[i]
            if ch == "\n":
                line_start = i + 1
                i += 1
                continue
            if ch == "/" and i + 1 < n and text[i + 1] == "/":
                nl = text.find("\n", i)
                i = n if nl == -1 else nl
                continue
            if ch == "/" and i + 1 < n and text[i + 1] == "*":
                end = text.find("*/", i + 2)
                i = n if end == -1 else end + 2
                continue
            if ch in ('"', "'"):
                quote = ch
                j = i + 1
                buf = []
                escaped = False
                while j < n:
                    c = text[j]
                    if escaped:
                        buf.append(c)
                        escaped = False
                    elif c == "\\":
                        buf.append(c)
                        escaped = True
                    elif c == quote:
                        break
                    elif c == "\n":
                        break
                    else:
                        buf.append(c)
                    j += 1
                if j < n and text[j] == quote:
                    literal = "".join(buf)
                    if CJK_RE.search(literal) and not re.search(r"console\.\w+\s*\(\s*$", text[line_start:i]):
                        # Unescape common JS sequences for clean lookup
                        cleaned = (
                            literal.replace("\\n", "\n")
                            .replace("\\r", "\r")
                            .replace("\\t", "\t")
                            .replace('\\"', '"')
                            .replace("\\'", "'")
                            .replace("\\\\", "\\")
                            .strip()
                        )
                        if cleaned and len(cleaned) <= 180 and "${" not in cleaned:
                            found.setdefault(cleaned, set()).add(rel)
                    i = j + 1
                    continue
            i += 1
    return [(item, ",".join(sorted(files))) for item, files in sorted(found.items())]


def evaluate_js_runtime(static_dir: Path, candidates: list[str]) -> list[str]:
    node_script = """
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const staticDir = process.argv[1];
const candidates = JSON.parse(fs.readFileSync(0, "utf8"));
const noopEl = () => ({ id: "", className: "", innerHTML: "", options: [], append() {}, replaceWith() {}, addEventListener() {}, querySelector() { return noopEl(); }, setAttribute() {} });
const context = {
  window: null,
  document: { title: "", cookie: "", readyState: "complete", body: noopEl(), addEventListener() {}, createElement: noopEl, querySelector() { return null; }, createTreeWalker() { return { nextNode: () => null }; }, getElementById() { return null; }, documentElement: { dataset: {}, lang: "" } },
  localStorage: { getItem() { return "en"; }, setItem() {} },
  navigator: { language: "en", languages: ["en"] },
  Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9 },
  NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
  MutationObserver: class { observe() {} },
  CustomEvent: class {},
};
context.window = context;
context.window.dispatchEvent = () => {};
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(staticDir, "i18n.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(staticDir, "i18n-en.js"), "utf8"), context);
const out = candidates.map((s) => context.webclxI18n.translate(s, "en"));
process.stdout.write(JSON.stringify(out));
"""
    res = subprocess.run(
        ["node", "-e", node_script, str(static_dir)],
        input=json.dumps(candidates, ensure_ascii=False),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(res.stdout)


def load_rust_translations(repo_root: Path) -> tuple[dict[str, str], list[str]]:
    en_json_path = repo_root / "crates" / "i18n_core" / "locales" / "en.json"
    exact: dict[str, str] = {}
    if en_json_path.is_file():
        exact.update(json.loads(en_json_path.read_text(encoding="utf-8")))
    messages_rs = repo_root / "crates" / "i18n_core" / "src" / "messages.rs"
    prefixes: list[str] = []
    if messages_rs.is_file():
        src = messages_rs.read_text(encoding="utf-8", errors="ignore")
        for m in re.finditer(r'"([^"\\]*(?:\\.[^"\\]*)*)"\s*=>\s*(?:\{\s*)?"([^"\\]*(?:\\.[^"\\]*)*)"', src):
            k = m.group(1)
            v = m.group(2)
            if CJK_RE.search(k):
                exact.setdefault(k, v)
        for m in re.finditer(r'strip_prefix\("([^"]+)"\)', src):
            if CJK_RE.search(m.group(1)):
                prefixes.append(m.group(1))
    return exact, prefixes


def extract_rust_strings(src_dir: Path) -> list[tuple[str, str]]:
    found: dict[str, set[str]] = {}
    literal_re = re.compile(r'"([^"\\]*(?:\\.[^"\\]*)*)"')
    log_line_re = re.compile(r"\b(?:tracing::|info!|warn!|debug!|trace!|error!|eprintln!|println!|assert|///|//!)")
    for rs_file in sorted(src_dir.rglob("*.rs")):
        rel = rs_file.relative_to(src_dir).as_posix()
        if rel.endswith("tests.rs") or "_tests.rs" in rel or rel.endswith("cymusic_diagnostics.rs"):
            continue
        lines = rs_file.read_text(encoding="utf-8", errors="ignore").splitlines()
        for line in lines:
            stripped = line.strip()
            if stripped.startswith("#[cfg(test)]"):
                break
            if stripped.startswith("//") or log_line_re.search(stripped):
                continue
            for m in literal_re.finditer(stripped):
                lit = m.group(1)
                if CJK_RE.search(lit) and len(lit) <= 160 and "{" not in lit:
                    found.setdefault(lit, set()).add(rel)
    return [(k, ",".join(sorted(v))) for k, v in sorted(found.items())]


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit i18n coverage across HTML, JS, and Rust")
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--check-html", action="store_true")
    parser.add_argument("--export-missing", default="")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    static_dir = root / "static"
    src_dir = root / "src"

    html_items = extract_html_items(static_dir)
    html_translations = evaluate_js_runtime(static_dir, [k for k, _ in html_items])
    missing_html = {
        k: {"files": files, "translation": ""}
        for (k, files), out in zip(html_items, html_translations)
        if CJK_RE.search(out)
    }

    js_items = extract_js_strings(static_dir)
    js_translations = evaluate_js_runtime(static_dir, [k for k, _ in js_items])
    missing_js = {
        k: {"files": files, "translation": ""}
        for (k, files), out in zip(js_items, js_translations)
        if CJK_RE.search(out) and k not in missing_html
    }

    rust_exact, rust_prefixes = load_rust_translations(root)
    rust_items = extract_rust_strings(src_dir)
    missing_rust = {
        k: {"files": files, "translation": ""}
        for k, files in rust_items
        if k not in rust_exact and not any(k.startswith(p) for p in rust_prefixes)
    }

    summary = {
        "html_total": len(html_items),
        "html_missing": len(missing_html),
        "js_total": len(js_items),
        "js_missing": len(missing_js),
        "rust_total": len(rust_items),
        "rust_missing": len(missing_rust),
    }

    if args.export_missing:
        out_path = Path(args.export_missing)
        out_path.write_text(
            json.dumps(
                {
                    "summary": summary,
                    "html": missing_html,
                    "js": missing_js,
                    "rust": missing_rust,
                },
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        print(
            f"i18n audit: HTML {summary['html_total'] - summary['html_missing']}/{summary['html_total']} translated "
            f"(missing {summary['html_missing']}); "
            f"JS exact literals missing {summary['js_missing']}/{summary['js_total']}; "
            f"Rust API literals missing {summary['rust_missing']}/{summary['rust_total']}"
        )
        if missing_html:
            print("Missing HTML strings:")
            for k, meta in missing_html.items():
                print(f"  - [{meta['files']}] {k}")

    if args.check_html and missing_html:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
