"""首次加载时设置接口较慢，也只能向后端发出一种终端尺寸。

回归背景：桌面软键盘开关原先要等 /api/settings 返回才生效，首次 fit 比最终布局多 3 行，
随后缩回，后端因此收到两次 resize，PTY 收到 SIGWINCH，agy 整屏重绘并短暂把底部状态行顶到顶部。
"""

import asyncio
import json
import mimetypes
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(os.environ.get("WEBCLX_TEST_STATIC_DIR", ROOT / "static")).resolve()
CHROMIUM = os.environ.get("WEBCLX_TEST_CHROMIUM") or (
    "/opt/google/chrome/chrome" if Path("/opt/google/chrome/chrome").is_file() else None
)
TIERS = [0.64, 0.68, 0.72, 0.74]
SETTINGS = {
    "theme_mode": "dark",
    "terminal_scrollback_lines": 5000,
    "desktop_terminal_soft_keyboard_enabled": True,
    "font_size_tier_1": TIERS[0],
    "font_size_tier_2": TIERS[1],
    "font_size_tier_3": TIERS[2],
    "font_size_tier_4": TIERS[3],
}
SESSION = {
    "id": "s1",
    "name": "s1",
    "path": "demo",
    "display_path": "/demo",
    "idle": False,
    "connected": True,
}


async def collect_resizes(playwright, settings_delay, stored_keyboard):
    browser = await playwright.chromium.launch(
        executable_path=CHROMIUM, headless=True, args=["--no-sandbox", "--disable-gpu"]
    )
    try:
        page = await (await browser.new_context(viewport={"width": 1920, "height": 960})).new_page()
        sizes = []

        async def handle_http(route):
            parsed = urlparse(route.request.url)
            if parsed.path == "/terminal":
                await route.fulfill(
                    status=200,
                    content_type="text/html; charset=utf-8",
                    body=(STATIC / "terminal.html").read_bytes(),
                )
                return
            if parsed.path.startswith("/assets/"):
                asset = STATIC / parsed.path.removeprefix("/assets/")
                if asset.is_file():
                    await route.fulfill(
                        status=200,
                        content_type=mimetypes.guess_type(asset.name)[0]
                        or "application/octet-stream",
                        body=asset.read_bytes(),
                    )
                    return
            if parsed.path == "/api/settings":
                await asyncio.sleep(settings_delay)
                await route.fulfill(json=SETTINGS)
                return
            if parsed.path == "/api/terminal/sessions":
                await route.fulfill(
                    json={"path": "demo", "display_path": "/demo", "sessions": [SESSION]}
                )
                return
            await route.fulfill(json={})

        def on_ws(ws):
            def on_message(message):
                if isinstance(message, str) and '"resize"' in message:
                    data = json.loads(message)
                    sizes.append((data["cols"], data["rows"]))

            ws.on_message(on_message)

        await page.route("**/*", handle_http)
        await page.route_web_socket("**/api/terminal/ws*", on_ws)
        init = f'localStorage.setItem("webclx:font-size-tiers", {json.dumps(json.dumps(TIERS))});'
        if stored_keyboard:
            init += 'localStorage.setItem("webclx:desktop-terminal-soft-keyboard", "enabled");'
        await page.add_init_script(init)
        await page.goto("http://127.0.0.1:11111/terminal?session=s1", wait_until="domcontentloaded")
        await page.wait_for_timeout(2000)
        return sizes
    finally:
        await browser.close()


async def main():
    async with async_playwright() as playwright:
        fast = await collect_resizes(playwright, 0.0, False)
        slow = await collect_resizes(playwright, 0.4, False)
    assert fast, "没有收到任何 resize"
    assert len(set(fast)) == 1, f"设置立即返回时出现多种尺寸: {fast}"
    assert len(set(slow)) == 1, f"设置延迟返回时出现多种尺寸（会触发 SIGWINCH 重绘）: {slow}"
    assert set(fast) == set(slow), f"快慢设置的最终尺寸不一致: {fast} vs {slow}"
    print(json.dumps({"fast": fast, "slow": slow}))


if __name__ == "__main__":
    asyncio.run(main())
