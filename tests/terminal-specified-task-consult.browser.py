import asyncio
import importlib.util
import json
import os
from pathlib import Path

from playwright.async_api import async_playwright

BASE_URL = os.environ.get("WEBCLX_TEST_BASE_URL", "http://127.0.0.1:11111").rstrip("/")
CHROMIUM = os.environ.get(
    "WEBCLX_TEST_CHROMIUM",
    "/home/codes/third_party/browser-tools/bin/chromium",
)


def load_viewport_helper():
    spec = importlib.util.spec_from_file_location(
        "terminal_shared_viewport",
        str(Path(__file__).with_name("terminal-shared-viewport.browser.py")),
    )
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper


async def main():
    helper = load_viewport_helper()
    console_errors = []
    page_errors = []
    failed_responses = []

    async with async_playwright() as p:
        browser = await p.chromium.launch(
            executable_path=CHROMIUM,
            headless=True,
            args=["--no-sandbox", "--disable-gpu"],
        )
        context = await browser.new_context(viewport={"width": 1280, "height": 900})
        await context.add_cookies([helper.local_session_cookie()])
        page = await context.new_page()
        page.on(
            "console",
            lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
        )
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on(
            "response",
            lambda resp: failed_responses.append({"status": resp.status, "url": resp.url})
            if resp.status >= 400
            else None,
        )

        # 1. Open /terminal and verify Project Management -> 对话转智能体
        await page.goto(f"{BASE_URL}/terminal", wait_until="domcontentloaded")
        await page.wait_for_function(
            "() => typeof openTerminalConversationToAgentDialog === 'function'"
            " && typeof loadTerminalSpecifiedTaskConsultAgents === 'function'"
            " && !state.loadingSessions"
        )

        await page.click("#terminal-project-command-button")
        action_btn = page.locator('#terminal-project-command-menu button[data-project-action="conversation_to_agent"]')
        assert await action_btn.is_visible(), "conversation_to_agent menu item must be visible"
        await action_btn.click()

        # 2. Verify dialog opened in consult mode with real profiles & API presets loaded
        await page.wait_for_selector("#terminal-specified-task-dialog[open]")
        await page.wait_for_function(
            "() => document.querySelector('#terminal-specified-task-consult-agent')?.options?.length > 5"
            " && document.querySelector('#terminal-specified-task-preset')?.dataset?.agent === 'consult'"
        )

        consult_state = await page.evaluate(
            """() => {
                const mode = document.querySelector('input[name="terminal-specified-task-mode"]:checked')?.value;
                const consultOpts = document.getElementById('terminal-specified-task-consult-options');
                const fixedOpts = document.getElementById('terminal-specified-task-fixed-options');
                const agentSelect = document.getElementById('terminal-specified-task-consult-agent');
                const presetSelect = document.getElementById('terminal-specified-task-preset');
                const agentOptions = Array.from(agentSelect.options).map(o => ({ value: o.value, text: o.textContent }));
                const presetTexts = Array.from(presetSelect.options).map(o => o.textContent);
                return {
                    mode,
                    consultHidden: consultOpts.hidden,
                    fixedHidden: fixedOpts.hidden,
                    agentOptions,
                    presetTexts,
                };
            }"""
        )

        assert consult_state["mode"] == "consult", f"expected consult mode, got {consult_state['mode']}"
        assert consult_state["consultHidden"] is False
        assert consult_state["fixedHidden"] is True
        assert any(o["value"].startswith("profile:") for o in consult_state["agentOptions"]), (
            f"expected backend skill-agent profiles in dropdown, got {consult_state['agentOptions']}"
        )
        assert not any("[OAuth]" in t for t in consult_state["presetTexts"]), (
            f"consult mode must NOT list OAuth accounts, got {consult_state['presetTexts']}"
        )

        # 3. Switch intelligent agent dropdown -> verify System Prompt updates
        profile_value = next(o["value"] for o in consult_state["agentOptions"] if o["value"].startswith("profile:"))
        await page.select_option("#terminal-specified-task-consult-agent", profile_value)
        sys_prompt = await page.input_value("#terminal-specified-task-consult-system-prompt")
        assert len(sys_prompt.strip()) > 0, "switching to profile must populate system prompt"

        # 4. Toggle JSON format -> verify schema field appears; toggle inline save-profile panel
        await page.click('#terminal-specified-task-consult-options label:has(input[name="terminal-specified-task-consult-format"][value="json"])')
        assert await page.locator("#terminal-specified-task-consult-schema-field").is_visible()
        mode_geometry = await page.evaluate(
            """() => {
                const dialog = document.getElementById('terminal-specified-task-dialog');
                const modeField = document.getElementById('terminal-specified-task-mode-field');
                const rect = dialog.getBoundingClientRect();
                const labels = Array.from(modeField.querySelectorAll('label'));
                return {
                    inViewport: rect.left >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
                    sameRow: new Set(labels.map(l => Math.round(l.getBoundingClientRect().top))).size === 1,
                };
            }"""
        )
        assert mode_geometry["inViewport"], f"dialog out of viewport: {mode_geometry}"
        assert mode_geometry["sameRow"], f"all 4 execution mode pills should fit on one row: {mode_geometry}"
        await page.click("#terminal-specified-task-save-profile")
        assert await page.locator("#terminal-specified-task-save-profile-panel").is_visible()
        await page.click("#terminal-specified-task-save-profile-cancel")
        assert not await page.locator("#terminal-specified-task-save-profile-panel").is_visible()

        await page.click("#terminal-specified-task-close")

        # 5. Also verify /collaboration 8 tabs & /settings/agent load cleanly
        await page.goto(f"{BASE_URL}/collaboration", wait_until="domcontentloaded")
        nav_count = await page.locator(".terminal-page-nav .topbar-link-button").count()
        assert nav_count == 8, f"expected 8 nav tabs on collaboration page, got {nav_count}"

        await page.goto(f"{BASE_URL}/settings/agent", wait_until="domcontentloaded")
        await page.wait_for_selector("#skill-agent-profiles-grid .skill-agent-profile-card", timeout=8000)

        assert not console_errors, f"console errors: {console_errors}"
        assert not page_errors, f"page errors: {page_errors}"
        assert not failed_responses, f"HTTP >=400 responses: {failed_responses}"

        print(
            json.dumps(
                {
                    "ok": True,
                    "profiles_loaded": len([o for o in consult_state["agentOptions"] if o["value"].startswith("profile:")]),
                    "api_presets_loaded": len(consult_state["presetTexts"]),
                    "collab_nav_tabs": nav_count,
                },
                ensure_ascii=False,
            )
        )
        await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
