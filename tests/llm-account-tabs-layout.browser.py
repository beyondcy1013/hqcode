import json
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

# Regression check: `#api-view .account-type-tabs` must never crush tab buttons so
# labels like `Codex OAuth` overflow into neighboring `Codex API` on desktop or mobile.
ROOT = Path(__file__).resolve().parents[1]
TOKEN = Path("/home/bin/webclx/.webclx-local-api-token").read_text().strip()
WIDTHS = [320, 360, 390, 412, 640, 768, 900, 1024, 1280, 1366]
ACTIVE_KINDS = ["oauth", "api"]


def inspect_tabs(page):
    return page.evaluate(
        """() => {
            const bar = document.querySelector('#api-view .account-type-tabs');
            const barRect = bar.getBoundingClientRect();
            const tabs = Array.from(document.querySelectorAll('#api-view .account-type-tab')).map((el) => {
                const r = el.getBoundingClientRect();
                const range = document.createRange();
                range.selectNodeContents(el);
                const tr = range.getBoundingClientRect();
                return {
                    kind: el.dataset.kind || '',
                    text: el.textContent.trim(),
                    left: r.left,
                    right: r.right,
                    top: r.top,
                    bottom: r.bottom,
                    width: r.width,
                    textLeft: tr.left,
                    textRight: tr.right,
                };
            });
            const overlaps = [];
            for (let i = 0; i < tabs.length; i += 1) {
                for (let j = i + 1; j < tabs.length; j += 1) {
                    const a = tabs[i];
                    const b = tabs[j];
                    if (Math.abs(a.top - b.top) >= 10) continue;
                    if (a.textRight > b.textLeft + 0.5) {
                        overlaps.push({ type: 'text', a: a.text, b: b.text, px: a.textRight - b.textLeft });
                    }
                    if (a.right > b.left + 0.5) {
                        overlaps.push({ type: 'box', a: a.text, b: b.text, px: a.right - b.left });
                    }
                }
            }
            const overflowingTabs = tabs
                .filter((t) => t.textRight > t.right + 0.5 || t.textLeft < t.left - 0.5)
                .map((t) => ({ text: t.text, boxW: t.width, textW: t.textRight - t.textLeft }));
            return {
                barLeft: barRect.left,
                barRight: barRect.right,
                barWidth: barRect.width,
                barHeight: barRect.height,
                scrollWidth: document.documentElement.scrollWidth,
                overlaps,
                overflowingTabs,
            };
        }"""
    )


def main():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path="/opt/google/chrome/chrome",
            headless=True,
            args=["--no-sandbox"],
        )
        try:
            for width in WIDTHS:
                page = browser.new_page(
                    viewport={"width": width, "height": 900},
                    is_mobile=width < 640,
                    has_touch=width < 640,
                )
                errors = []
                page.on("pageerror", lambda exc: errors.append(str(exc)))

                def route(request_route):
                    url = urlparse(request_route.request.url)
                    if url.hostname != "127.0.0.1":
                        request_route.abort()
                        return
                    if url.path == "/llm_api":
                        request_route.fulfill(
                            content_type="text/html",
                            body=(ROOT / "static/index.html").read_text(),
                        )
                        return
                    if url.path.startswith("/api/"):
                        request_route.continue_(
                            headers={**request_route.request.headers, "X-WebClx-Local-Token": TOKEN}
                        )
                        return
                    request_route.continue_()

                page.route("**/*", route)
                page.goto("http://127.0.0.1:11111/llm_api", wait_until="networkidle")

                for kind in ACTIVE_KINDS:
                    page.locator(f'.account-type-tab[data-kind="{kind}"]').click()
                    page.wait_for_timeout(80)
                    metrics = inspect_tabs(page)
                    max_height = 60 if width >= 900 else (100 if width >= 390 else 130)
                    assert not metrics["overlaps"], (width, kind, metrics["overlaps"])
                    assert not metrics["overflowingTabs"], (width, kind, metrics["overflowingTabs"])
                    assert metrics["scrollWidth"] <= width + 1, (width, kind, metrics["scrollWidth"])
                    assert metrics["barLeft"] >= 0 and metrics["barRight"] <= width + 1, (width, kind, metrics)
                    assert metrics["barHeight"] <= max_height, (width, kind, metrics["barHeight"], max_height)

                assert not errors, (width, errors)
                if width in (390, 1366):
                    page.locator('.account-type-tab[data-kind="agy"]').click()
                    page.wait_for_selector('#agy-preset-list tr[data-agy-id]', timeout=10000)
                    assert not errors, (width, errors)
                    page.screenshot(path=f"/tmp/webclx-account-toolbar-{width}.png", full_page=False)
                    if width == 1366:
                        row_count = page.locator('#agy-preset-list tr[data-agy-id]').count()
                        for key in ('weekly', '5h'):
                            sort_button = page.locator(f'#agy-sort-{key}')
                            sort_button.click()
                            assert sort_button.locator('xpath=..').get_attribute('aria-sort') == 'ascending'
                            assert page.locator('#agy-preset-list tr[data-agy-id]').count() == row_count
                            sort_button.click()
                            assert sort_button.locator('xpath=..').get_attribute('aria-sort') == 'descending'
                            assert page.locator('#agy-preset-list tr[data-agy-id]').count() == row_count
                        page.locator(".account-actions-menu > summary").click()
                        assert page.locator("#account-global-import").is_visible()
                        page.screenshot(path="/tmp/webclx-account-toolbar-1366-open.png", full_page=False)
                        page.locator(".account-actions-menu > summary").click()
                print(
                    f"PASS {width}px: zero overlaps/overflows across {ACTIVE_KINDS} ({json.dumps({'barH': round(metrics['barHeight']), 'barW': round(metrics['barWidth'])})})"
                )
                page.close()
        finally:
            browser.close()


if __name__ == "__main__":
    main()
