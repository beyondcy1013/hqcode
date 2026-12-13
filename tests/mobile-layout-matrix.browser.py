#!/usr/bin/env python3
"""Cross-page mobile & responsive layout matrix across 7 viewport widths."""

import json
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BASE_URL = "http://127.0.0.1:11111"
TOKEN_PATH = Path("/home/bin/webclx/.webclx-local-api-token")
WIDTHS = [320, 360, 390, 430, 768, 1024, 1366]
ALL_KINDS = ["oauth", "api", "claude", "codebuddy", "devin", "agy", "opencode", "codearts", "qoder"]


def install_read_only_routes(page, token):
    page.context.route(
        "https://codearts.huaweicloud.com/portal/settings/cli-auth",
        lambda r: r.fulfill(content_type="text/html", body="<title>Fixture</title>"),
    )

    def handle_route(r):
        u = urlparse(r.request.url)
        if u.hostname != "127.0.0.1":
            r.abort()
            return
        if u.path in ("/", "/workspace", "/llm_api", "/settings"):
            r.fulfill(content_type="text/html", body=(ROOT / "static/index.html").read_text())
            return
        if u.path == "/terminal":
            r.fulfill(content_type="text/html", body=(ROOT / "static/terminal.html").read_text())
            return
        if u.path == "/api/auth/codearts-options":
            r.fulfill(
                content_type="application/json",
                body=json.dumps({"initialized": True, "allowAllPermissions": True, "applied": True}),
            )
            return
        if u.path.startswith("/api/"):
            r.continue_(headers={**r.request.headers, "X-WebClx-Local-Token": token})
            return
        r.continue_()

    page.route("**/*", handle_route)


def assert_no_horizontal_overflow(page, width, label):
    metrics = page.evaluate(
        "() => ({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth })"
    )
    assert metrics["scrollWidth"] <= width + 1, f"{label} @ {width}px overflow: {metrics}"


def check_llm_api(browser, token, width):
    page = browser.new_page(viewport={"width": width, "height": 900}, is_mobile=width < 640, has_touch=width < 640)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    try:
        install_read_only_routes(page, token)
        page.goto(f"{BASE_URL}/llm_api", wait_until="networkidle")
        assert_no_horizontal_overflow(page, width, "/llm_api")

        tabs_info = page.evaluate(
            """() => {
              const bar = document.querySelector('.account-type-tabs');
              const r = bar.getBoundingClientRect();
              const styles = getComputedStyle(bar);
              return {
                height: r.height,
                clientWidth: bar.clientWidth,
                scrollWidth: bar.scrollWidth,
                flexWrap: styles.flexWrap,
                overflowX: styles.overflowX,
                tabCount: document.querySelectorAll('.account-type-tab').length,
              };
            }"""
        )
        assert tabs_info["tabCount"] == 9, f"expected 9 tabs, got {tabs_info}"
        if width <= 430:
            assert tabs_info["height"] <= 56, f"/llm_api @ {width}px .account-type-tabs height > 56px: {tabs_info}"
            assert tabs_info["flexWrap"] == "nowrap", f"/llm_api @ {width}px expected nowrap: {tabs_info}"
            assert tabs_info["overflowX"] in ("auto", "scroll"), f"/llm_api @ {width}px expected horizontal scroll: {tabs_info}"
        else:
            assert tabs_info["height"] <= 100, f"/llm_api @ {width}px .account-type-tabs height > 100px: {tabs_info}"

        # Ensure all 9 tabs can be reached and activated cleanly.
        for kind in ALL_KINDS:
            tab = page.locator(f'.account-type-tab[data-kind="{kind}"]')
            tab.scroll_into_view_if_needed()
            tab.click()
            page.wait_for_timeout(40)
            assert tab.get_attribute("aria-selected") == "true", f"{width}px failed activating {kind}"
            assert_no_horizontal_overflow(page, width, f"/llm_api[{kind}]")

        assert not errors, f"/llm_api @ {width}px pageerrors: {errors}"
        return tabs_info
    finally:
        page.close()


def check_workspace_and_settings(browser, token, width):
    page = browser.new_page(viewport={"width": width, "height": 900}, is_mobile=width < 640, has_touch=width < 640)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    try:
        install_read_only_routes(page, token)
        page.goto(f"{BASE_URL}/", wait_until="networkidle")
        assert_no_horizontal_overflow(page, width, "/workspace")

        page.locator("#tab-settings").click()
        page.wait_for_timeout(120)
        assert_no_horizontal_overflow(page, width, "/settings")

        if page.locator("#settings-tab-auto-continue-tasks").count():
            page.locator("#settings-tab-auto-continue-tasks").click()
            page.wait_for_timeout(120)
            assert_no_horizontal_overflow(page, width, "/settings/auto-continue-tasks")

        assert not errors, f"/workspace+/settings @ {width}px pageerrors: {errors}"
    finally:
        page.close()


def check_terminal_and_dialogs(browser, width):
    page = browser.new_page(viewport={"width": width, "height": 900}, is_mobile=width < 640, has_touch=width < 640)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    sessions = [
        {
            "id": f"s_mob_{i}",
            "name": f"mobile-matrix-{i}",
            "path": "tools/webClx",
            "display_path": "/tools/webClx",
            "idle": False,
            "connected": True,
            "created_at": i,
            "last_opened_at": 100 - i,
            "group_token": "",
        }
        for i in range(1, 4)
    ]

    def handle_route(r):
        u = urlparse(r.request.url)
        if u.hostname != "webclx.test":
            r.abort()
            return
        if u.path == "/terminal":
            r.fulfill(content_type="text/html", body=(ROOT / "static/terminal.html").read_text())
            return
        if u.path.startswith("/assets/"):
            asset = ROOT / "static" / u.path.removeprefix("/assets/")
            if asset.is_file():
                ctype = "application/javascript" if asset.suffix == ".js" else ("text/css" if asset.suffix == ".css" else "application/octet-stream")
                r.fulfill(status=200, content_type=ctype, body=asset.read_bytes())
            else:
                r.fulfill(status=404, body=b"")
            return
        if u.path == "/api/settings":
            r.fulfill(json={"workspace_dir": "/home/codes", "desktop_terminal_soft_keyboard_enabled": True})
            return
        if u.path == "/api/terminal/sessions":
            r.fulfill(json={"path": "tools/webClx", "display_path": "/tools/webClx", "sessions": sessions})
            return
        if u.path == "/api/terminal/resume-archives":
            r.fulfill(json={"archives": []})
            return
        if u.path in ("/api/terminal/scheduled-inputs", "/api/terminal/auto-continue-tasks"):
            r.fulfill(json={"tasks": []})
            return
        if u.path == "/api/build/compile/status":
            r.fulfill(json={"running": [], "queued": []})
            return
        if u.path == "/api/agy/tasks/status":
            r.fulfill(json={"tasks": []})
            return
        r.fulfill(json={})

    try:
        page.route("**/*", handle_route)
        page.route_web_socket("**/api/terminal/ws?**", lambda ws: ws.send(b"mobile matrix fixture ready\r\n"))
        page.goto("http://webclx.test/terminal?path=tools%2FwebClx&session=s_mob_1", wait_until="domcontentloaded")
        page.wait_for_function("typeof state !== 'undefined' && state.activeSessionId === 's_mob_1'", timeout=10000)
        page.wait_for_timeout(120)
        assert_no_horizontal_overflow(page, width, "/terminal")

        dialogs = [
            ("quick-search", "window.WebClxQuickSearch?.openDialog?.()", "#terminal-quick-search-dialog", "#terminal-quick-search-close"),
            ("message-basket", "document.getElementById('terminal-message-basket-open')?.click()", "#terminal-message-basket-dialog", "#terminal-message-basket-close"),
            ("workspace-scenes", "window.WebClxWorkspaceScenes?.openDialog?.()", "#terminal-workspace-scenes-dialog", "#terminal-workspace-scenes-close"),
            ("diagnostics", "window.WebClxDiagnostics?.openDialog?.()", "#terminal-diagnostics-dialog", "#terminal-diagnostics-close"),
            ("unified-tasks", "document.getElementById('terminal-paste-schedule-chip')?.click()", "#unified-task-dialog", "#unified-task-dialog-close"),
        ]
        for name, opener_js, dialog_sel, close_sel in dialogs:
            has_opener = page.evaluate(
                "({d, c}) => Boolean(document.querySelector(d) && document.querySelector(c))",
                {"d": dialog_sel, "c": close_sel},
            )
            if not has_opener:
                continue
            page.evaluate(opener_js)
            page.wait_for_timeout(80)
            info = page.evaluate(
                """({dialogSel, closeSel}) => {
                  const d = document.querySelector(dialogSel);
                  const c = document.querySelector(closeSel);
                  if (!d || !d.open || !c) return { open: false };
                  const dr = d.getBoundingClientRect();
                  const cr = c.getBoundingClientRect();
                  return {
                    open: true,
                    dLeft: dr.left,
                    dRight: dr.right,
                    dBottom: dr.bottom,
                    cLeft: cr.left,
                    cRight: cr.right,
                    cTop: cr.top,
                    cBottom: cr.bottom,
                    cW: cr.width,
                    cH: cr.height,
                  };
                }""",
                {"dialogSel": dialog_sel, "closeSel": close_sel},
            )
            assert info.get("open"), f"/terminal {name} @ {width}px did not open: {info}"
            assert info["dRight"] <= width + 2 and info["dLeft"] >= -1, f"/terminal {name} @ {width}px dialog horizontal clip: {info}"
            assert info["cW"] > 0 and info["cH"] > 0 and info["cRight"] <= width + 1 and info["cBottom"] <= 901, (
                f"/terminal {name} @ {width}px close button out of viewport: {info}"
            )
            page.locator(close_sel).click()
            page.wait_for_timeout(40)
            assert not page.evaluate("(s) => Boolean(document.querySelector(s)?.open)", dialog_sel), (
                f"/terminal {name} @ {width}px failed to close"
            )
            assert_no_horizontal_overflow(page, width, f"/terminal[{name}]")

        assert not errors, f"/terminal @ {width}px pageerrors: {errors}"
    finally:
        page.close()


def main():
    token = TOKEN_PATH.read_text(encoding="utf-8").strip()
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path="/opt/google/chrome/chrome",
            headless=True,
            args=["--no-sandbox"],
        )
        try:
            for width in WIDTHS:
                tabs_info = check_llm_api(browser, token, width)
                check_workspace_and_settings(browser, token, width)
                check_terminal_and_dialogs(browser, width)
                print(
                    f"PASS {width}px: tab_strip_h={tabs_info['height']:.1f}px wrap={tabs_info['flexWrap']} "
                    f"/llm_api + /workspace + /settings + /terminal(dialogs) zero overflow"
                )
        finally:
            browser.close()


if __name__ == "__main__":
    main()
