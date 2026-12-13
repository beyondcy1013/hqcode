import asyncio
import json
import os
import shutil
from pathlib import Path

from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "static"
CHROMIUM = os.environ.get(
    "WEBCLX_TEST_CHROMIUM",
    shutil.which("chromium") or "/home/codes/third_party/browser-tools/bin/chromium",
)


def make_route_handler():
    terminal_html = (STATIC / "terminal.html").read_text(encoding="utf-8")

    async def handle_route(route):
        url = route.request.url
        path = url.split("://", 1)[1].split("/", 1)[1].split("?", 1)[0]
        if path == "terminal":
            await route.fulfill(
                status=200,
                content_type="text/html; charset=utf-8",
                body=terminal_html,
            )
            return
        if path.startswith("assets/"):
            rel = path[len("assets/"):]
            target = STATIC / rel
            if target.is_file():
                if rel.endswith(".css"):
                    mime = "text/css; charset=utf-8"
                elif rel.endswith(".js"):
                    mime = "application/javascript; charset=utf-8"
                elif rel.endswith(".svg"):
                    mime = "image/svg+xml"
                else:
                    mime = "application/octet-stream"
                await route.fulfill(
                    status=200,
                    content_type=mime,
                    body=target.read_bytes(),
                )
                return
        if path == "api/terminal/sessions":
            await route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "sessions": [
                        {
                            "id": "s-standalone",
                            "name": "webClx_34__独立端",
                            "path": "/repo/demo",
                            "display_path": "/repo/demo",
                            "group_token": "",
                            "idle": False,
                        },
                        {
                            "id": "s-grouped-a1",
                            "name": "webClx_1__一组甲",
                            "path": "/repo/demo",
                            "display_path": "/repo/demo",
                            "group_token": "group-1",
                            "group_name": "一组",
                            "group_color": "#2563eb",
                            "idle": False,
                        },
                        {
                            "id": "s-grouped-a2",
                            "name": "webClx_2__一组乙",
                            "path": "/repo/demo",
                            "display_path": "/repo/demo",
                            "group_token": "group-1",
                            "group_name": "一组",
                            "group_color": "#2563eb",
                            "idle": False,
                        },
                        {
                            "id": "s-grouped-b1",
                            "name": "webClx_3__二组甲",
                            "path": "/repo/demo",
                            "display_path": "/repo/demo",
                            "group_token": "group-2",
                            "group_name": "二组",
                            "group_color": "#16a34a",
                            "idle": False,
                        },
                        {
                            "id": "s-grouped-b2",
                            "name": "webClx_4__二组乙",
                            "path": "/repo/demo",
                            "display_path": "/repo/demo",
                            "group_token": "group-2",
                            "group_name": "二组",
                            "group_color": "#16a34a",
                            "idle": False,
                        },
                    ]
                }),
            )
            return
        if path == "api/auth/session":
            await route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({"authenticated": True}),
            )
            return
        await route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({}),
        )

    return handle_route


async def check_session_actions_row(page):
    return await page.evaluate(
        """() => {
            const fieldset = document.querySelector('.terminal-specified-task-session-actions');
            const labels = Array.from(fieldset.querySelectorAll('label'));
            const rects = labels.map((label) => {
                const r = label.getBoundingClientRect();
                return {
                    text: label.textContent.trim(),
                    value: label.querySelector('input')?.value || '',
                    top: r.top,
                    bottom: r.bottom,
                    height: r.height,
                    width: r.width,
                };
            });
            const tops = rects.map((r) => r.top);
            const bottoms = rects.map((r) => r.bottom);
            return {
                count: rects.length,
                rects,
                maxTopDiff: Math.max(...tops) - Math.min(...tops),
                maxBottomDiff: Math.max(...bottoms) - Math.min(...bottoms),
                scrollWidth: fieldset.scrollWidth,
                clientWidth: fieldset.clientWidth,
            };
        }"""
    )


async def run():
    page_errors = []
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=CHROMIUM,
            headless=True,
            args=["--no-sandbox", "--disable-gpu"],
        )
        context = await browser.new_context(viewport={"width": 1440, "height": 900})
        page = await context.new_page()
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        await page.route("http://webclx.test/**", make_route_handler())
        await page.goto("http://webclx.test/terminal", wait_until="domcontentloaded")
        await page.wait_for_function(
            "() => typeof openTerminalSpecifiedTaskDialog === 'function' && typeof state === 'object' && !state.loadingSessions"
        )
        await page.evaluate(
            """() => {
                state.currentPath = '/repo/demo';
                state.sessions = [
                    { id: 's-standalone', name: 'webClx_34__独立端', path: '/repo/demo', display_path: '/repo/demo', group_token: '' },
                    { id: 's-grouped-a1', name: 'webClx_1__一组甲', path: '/repo/demo', display_path: '/repo/demo', group_token: 'group-1', group_name: '一组', group_color: '#2563eb' },
                    { id: 's-grouped-a2', name: 'webClx_2__一组乙', path: '/repo/demo', display_path: '/repo/demo', group_token: 'group-1', group_name: '一组', group_color: '#2563eb' },
                    { id: 's-grouped-b1', name: 'webClx_3__二组甲', path: '/repo/demo', display_path: '/repo/demo', group_token: 'group-2', group_name: '二组', group_color: '#16a34a' },
                    { id: 's-grouped-b2', name: 'webClx_4__二组乙', path: '/repo/demo', display_path: '/repo/demo', group_token: 'group-2', group_name: '二组', group_color: '#16a34a' },
                ];
                state.activeSessionId = 's-standalone';
                loadTerminalAccounts = async () => [];
                refreshTerminalSpecifiedTaskWorkspaceHistory = async () => {};
                renderTerminalSpecifiedTaskWorkspaceChoices = () => {};
                renderTerminalSpecifiedTaskFavoriteChoices = () => {};
                refreshTerminalSpecifiedTaskNamingPreview = async () => {};
                loadTerminalSpecifiedTaskPresets = async () => {};
                loadTerminalSpecifiedTaskConsultAgents = async () => {};
            }"""
        )

        await page.evaluate("() => openTerminalSpecifiedTaskDialog(null, { mode: 'fixed', sessionAction: 'new' })")
        await page.wait_for_selector("#terminal-specified-task-dialog[open]")

        desktop_layout = await check_session_actions_row(page)
        assert desktop_layout["count"] == 6, desktop_layout
        assert [r["text"] for r in desktop_layout["rects"]] == [
            "新会话", "恢复", "Fork", "提问", "复核", "组群复核"
        ], desktop_layout
        assert desktop_layout["maxTopDiff"] <= 1.0, desktop_layout
        assert desktop_layout["maxBottomDiff"] <= 1.0, desktop_layout
        assert desktop_layout["scrollWidth"] <= desktop_layout["clientWidth"] + 1, desktop_layout

        # 点击「组群复核」：独立终端自动勾选「自组群」而非「加入当前群组」，并可填写自定义群组名
        await page.locator('.terminal-specified-task-session-actions label:has-text("组群复核")').click()
        standalone_state = await page.evaluate(
            """() => ({
                joinChecked: document.querySelector('#terminal-specified-task-join-group').checked,
                groupDisabled: document.querySelector('#terminal-specified-task-group').disabled,
                groupRole: document.querySelector('#terminal-specified-task-group-role').value,
                newGroupChecked: document.querySelector('#terminal-specified-task-new-group').checked,
                newGroupCount: document.querySelector('#terminal-specified-task-new-group-count').value,
                newGroupCountDisabled: document.querySelector('#terminal-specified-task-new-group-count').disabled,
                newGroupConfigHidden: document.querySelector('#terminal-specified-task-new-group-config').hidden,
                newGroupNameDisabled: document.querySelector('#terminal-specified-task-new-group-name').disabled,
                pairHintHidden: document.querySelector('#terminal-specified-task-new-group-pair-hint').hidden,
                pairHintText: document.querySelector('#terminal-specified-task-new-group-pair-hint').textContent,
                templateRowHidden: document.querySelector('#terminal-specified-task-new-group-template-row').hidden,
                rolesRowHidden: document.querySelector('#terminal-specified-task-new-group-roles-row').hidden,
                suffix: document.querySelector('#terminal-specified-task-terminal-name-suffix').value,
                task: document.querySelector('#terminal-specified-task-text').value,
            })"""
        )
        assert standalone_state["joinChecked"] is False, standalone_state
        assert standalone_state["groupDisabled"] is True, standalone_state
        assert standalone_state["groupRole"] == "reviewer", standalone_state
        assert standalone_state["newGroupChecked"] is True, standalone_state
        assert standalone_state["newGroupCount"] == "2", standalone_state
        assert standalone_state["newGroupCountDisabled"] is False, standalone_state
        assert standalone_state["newGroupConfigHidden"] is False, standalone_state
        assert standalone_state["newGroupNameDisabled"] is False, standalone_state
        assert standalone_state["pairHintHidden"] is False, standalone_state
        assert "webClx_34__独立端" in standalone_state["pairHintText"], standalone_state
        assert standalone_state["templateRowHidden"] is True, standalone_state
        assert standalone_state["rolesRowHidden"] is True, standalone_state
        assert standalone_state["suffix"] == "针对「webClx_34__独立端」的复核", standalone_state
        assert "webClx_34__独立端" in standalone_state["task"], standalone_state

        # 在自组群配置中填写自定义群组名，摘要实时反映群组名
        await page.locator('#terminal-specified-task-new-group-name').fill('支付复核组')
        named_summary = await page.evaluate(
            "() => document.querySelector('#terminal-specified-task-new-group-summary').textContent"
        )
        assert "支付复核组" in named_summary and "webClx_34__独立端" in named_summary, named_summary

        # 切回「复核」：取消自动勾选的自组群并收起配置，保留复核提示词与后缀
        await page.locator('.terminal-specified-task-session-actions label:has-text("复核")').first.click()
        review_state = await page.evaluate(
            """() => ({
                joinChecked: document.querySelector('#terminal-specified-task-join-group').checked,
                newGroupChecked: document.querySelector('#terminal-specified-task-new-group').checked,
                newGroupConfigHidden: document.querySelector('#terminal-specified-task-new-group-config').hidden,
                groupDisabled: document.querySelector('#terminal-specified-task-group').disabled,
                suffix: document.querySelector('#terminal-specified-task-terminal-name-suffix').value,
                task: document.querySelector('#terminal-specified-task-text').value,
            })"""
        )
        assert review_state["joinChecked"] is False, review_state
        assert review_state["newGroupChecked"] is False, review_state
        assert review_state["newGroupConfigHidden"] is True, review_state
        assert review_state["groupDisabled"] is True, review_state
        assert review_state["suffix"] == "针对「webClx_34__独立端」的复核", review_state
        assert "webClx_34__独立端" in review_state["task"], review_state

        # 普通「新会话」勾选「自组群」时显示群组名输入、模式行和角色行，并隐藏配对提示
        await page.locator('.terminal-specified-task-session-actions label:has-text("新会话")').click()
        await page.locator('#terminal-specified-task-new-group').check()
        await page.locator('#terminal-specified-task-new-group-name').fill('重构突击队')
        normal_self_group_state = await page.evaluate(
            """() => ({
                newGroupConfigHidden: document.querySelector('#terminal-specified-task-new-group-config').hidden,
                newGroupNameDisabled: document.querySelector('#terminal-specified-task-new-group-name').disabled,
                pairHintHidden: document.querySelector('#terminal-specified-task-new-group-pair-hint').hidden,
                templateRowHidden: document.querySelector('#terminal-specified-task-new-group-template-row').hidden,
                rolesRowHidden: document.querySelector('#terminal-specified-task-new-group-roles-row').hidden,
                summary: document.querySelector('#terminal-specified-task-new-group-summary').textContent,
            })"""
        )
        assert normal_self_group_state["newGroupConfigHidden"] is False, normal_self_group_state
        assert normal_self_group_state["newGroupNameDisabled"] is False, normal_self_group_state
        assert normal_self_group_state["pairHintHidden"] is True, normal_self_group_state
        assert normal_self_group_state["templateRowHidden"] is False, normal_self_group_state
        assert normal_self_group_state["rolesRowHidden"] is False, normal_self_group_state
        assert "重构突击队" in normal_self_group_state["summary"], normal_self_group_state

        # 切换当前活动终端为已入群终端 s-grouped-b1，测试「组群复核」锁定 group-2 且不勾选自组群
        await page.evaluate(
            """() => {
                state.activeSessionId = 's-grouped-b1';
                closeTerminalSpecifiedTaskDialog();
                return openTerminalSpecifiedTaskDialog(null, { mode: 'fixed', sessionAction: 'new' });
            }"""
        )
        await page.wait_for_selector("#terminal-specified-task-dialog[open]")
        await page.locator('.terminal-specified-task-session-actions label:has-text("组群复核")').click()
        grouped_state = await page.evaluate(
            """() => ({
                joinChecked: document.querySelector('#terminal-specified-task-join-group').checked,
                newGroupChecked: document.querySelector('#terminal-specified-task-new-group').checked,
                newGroupConfigHidden: document.querySelector('#terminal-specified-task-new-group-config').hidden,
                groupValue: document.querySelector('#terminal-specified-task-group').value,
                groupDisabled: document.querySelector('#terminal-specified-task-group').disabled,
                groupRole: document.querySelector('#terminal-specified-task-group-role').value,
            })"""
        )
        assert grouped_state["joinChecked"] is True, grouped_state
        assert grouped_state["newGroupChecked"] is False, grouped_state
        assert grouped_state["newGroupConfigHidden"] is True, grouped_state
        assert grouped_state["groupValue"] == "group-2", grouped_state
        assert grouped_state["groupDisabled"] is False, grouped_state
        assert grouped_state["groupRole"] == "reviewer", grouped_state

        # 移动端 375x812 视口下仍保持单行不折行
        await page.set_viewport_size({"width": 375, "height": 812})
        mobile_layout = await check_session_actions_row(page)
        assert mobile_layout["maxTopDiff"] <= 1.0, mobile_layout
        assert mobile_layout["maxBottomDiff"] <= 1.0, mobile_layout

        await browser.close()

    assert not page_errors, f"Unexpected page errors: {page_errors}"
    print(json.dumps({
        "desktop_layout": {
            "count": desktop_layout["count"],
            "maxTopDiff": desktop_layout["maxTopDiff"],
            "scrollWidth": desktop_layout["scrollWidth"],
            "clientWidth": desktop_layout["clientWidth"],
        },
        "mobile_layout": {
            "count": mobile_layout["count"],
            "maxTopDiff": mobile_layout["maxTopDiff"],
            "scrollWidth": mobile_layout["scrollWidth"],
            "clientWidth": mobile_layout["clientWidth"],
        },
        "standalone_state": {
            "joinChecked": standalone_state["joinChecked"],
            "newGroupChecked": standalone_state["newGroupChecked"],
            "newGroupCount": standalone_state["newGroupCount"],
            "newGroupConfigHidden": standalone_state["newGroupConfigHidden"],
            "pairHintHidden": standalone_state["pairHintHidden"],
            "templateRowHidden": standalone_state["templateRowHidden"],
            "rolesRowHidden": standalone_state["rolesRowHidden"],
            "namedSummary": named_summary,
        },
        "normal_self_group_state": normal_self_group_state,
        "grouped_state": grouped_state,
    }, ensure_ascii=False))


if __name__ == "__main__":
    asyncio.run(run())
