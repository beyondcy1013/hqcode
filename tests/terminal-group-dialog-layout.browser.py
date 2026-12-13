"""Terminal group dialog keeps a large viewport-relative list area."""
import asyncio
import json
import mimetypes
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright

STATIC = Path(__file__).resolve().parents[1] / 'static'
CHROMIUM = os.environ.get(
    'WEBCLX_TEST_CHROMIUM',
    '/home/third_party/browser-tools/bin/chromium'
    if Path('/home/third_party/browser-tools/bin/chromium').is_file()
    else '/home/root/.cache/ms-playwright/chromium-1217/chrome-linux64/chrome',
)


async def check(browser, width, height):
    page = await browser.new_page(viewport={'width': width, 'height': height})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    sessions = [
        dict(
            id=f's{i}',
            name=f'分组布局测试终端 {i:02d}',
            path='webClx',
            display_path='/webClx',
            idle=False,
            connected=True,
            created_at=i,
            last_opened_at=100 - i,
            group_token='',
        )
        for i in range(1, 17)
    ]

    async def http(route):
        path = urlparse(route.request.url).path
        if path == '/terminal':
            await route.fulfill(
                content_type='text/html', body=(STATIC / 'terminal.html').read_bytes()
            )
        elif path.startswith('/assets/'):
            asset = STATIC / path.removeprefix('/assets/')
            await route.fulfill(
                status=200 if asset.is_file() else 404,
                content_type=mimetypes.guess_type(asset.name)[0]
                or 'application/octet-stream',
                body=asset.read_bytes() if asset.is_file() else b'',
            )
        elif path == '/api/settings':
            await route.fulfill(
                json={
                    'workspace_dir': '/home/codes',
                    'desktop_terminal_soft_keyboard_enabled': True,
                }
            )
        elif path == '/api/terminal/sessions':
            await route.fulfill(
                json={
                    'path': 'webClx',
                    'display_path': '/webClx',
                    'sessions': sessions,
                }
            )
        elif path == '/api/terminal/resume-archives':
            await route.fulfill(json={'archives': []})
        elif path in [
            '/api/terminal/scheduled-inputs',
            '/api/terminal/auto-continue-tasks',
        ]:
            await route.fulfill(json={'tasks': []})
        else:
            await route.fulfill(json={})

    async def websocket(ws):
        ws.send(b'group layout fixture ready\r\n')

    await page.route('**/*', http)
    await page.route_web_socket('**/api/terminal/ws?**', websocket)
    await page.goto(
        'http://webclx.test/terminal?path=webClx&session=s1',
        wait_until='domcontentloaded',
    )
    await page.wait_for_function(
        "typeof state !== 'undefined' && state.activeSessionId === 's1'"
        ' && state.sessions.length === 16'
    )
    await page.locator('#terminal-tools-button').click()
    await page.locator('#terminal-tools-menu #terminal-group-sessions').click()
    await page.locator('#terminal-group-dialog').wait_for(state='visible')
    assert await page.locator('#terminal-group-token-display').is_hidden()

    geometry = await page.evaluate(
        """() => {
            const rect = (selector) => {
                const box = document.querySelector(selector).getBoundingClientRect();
                return {x: box.x, y: box.y, width: box.width, height: box.height,
                    right: box.right, bottom: box.bottom};
            };
            const list = document.querySelector('#terminal-group-session-list');
            return {
                dialog: rect('#terminal-group-dialog'),
                form: rect('#terminal-group-form'),
                list: rect('#terminal-group-session-list'),
                orderActions: rect('#terminal-group-form .terminal-group-order-actions'),
                actions: rect('#terminal-group-form > .dialog-actions'),
                nameInput: rect('#terminal-group-name'),
                listClientHeight: list.clientHeight,
                listScrollHeight: list.scrollHeight,
                pageOverflow: document.documentElement.scrollWidth > innerWidth,
            };
        }"""
    )
    print(f'{width}x{height}: {json.dumps(geometry, ensure_ascii=False)}')

    assert not geometry['pageOverflow'], geometry
    assert geometry['dialog']['x'] >= 0 and geometry['dialog']['right'] <= width + 1, geometry
    assert geometry['dialog']['y'] >= 0 and geometry['dialog']['bottom'] <= height + 1, geometry
    assert geometry['form']['height'] >= height * 0.85, geometry
    assert geometry['list']['height'] >= height * 0.25, geometry
    assert geometry['list']['y'] >= geometry['form']['y'], geometry
    assert geometry['list']['bottom'] <= geometry['orderActions']['y'] + 1, geometry
    assert geometry['orderActions']['bottom'] <= geometry['actions']['y'] + 1, geometry
    assert geometry['orderActions']['height'] >= 32, geometry
    assert geometry['actions']['height'] >= 32, geometry
    assert geometry['actions']['bottom'] <= geometry['form']['bottom'] + 1, geometry
    if width <= 640:
        assert geometry['nameInput']['width'] >= 120, geometry
    assert geometry['listScrollHeight'] > geometry['listClientHeight'], geometry

    last_row = page.locator('#terminal-group-session-list input[value="s16"]').locator('..')
    await last_row.scroll_into_view_if_needed()
    assert await page.locator('#terminal-group-session-list').evaluate('(list) => list.scrollTop > 0')
    last_box = await last_row.bounding_box()
    assert last_box['y'] >= geometry['list']['y'], (last_box, geometry)
    assert last_box['y'] + last_box['height'] <= geometry['list']['bottom'] + 1, (last_box, geometry)
    await page.screenshot(
        path=f'/tmp/webclx-terminal-group-layout-{width}x{height}.png'
    )
    assert not errors, errors
    await page.close()


async def main():
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=CHROMIUM,
            headless=True,
            args=['--no-sandbox'],
        )
        try:
            for width, height in [(1440, 1000), (375, 812), (360, 640)]:
                await check(browser, width, height)
        finally:
            await browser.close()


asyncio.run(main())
