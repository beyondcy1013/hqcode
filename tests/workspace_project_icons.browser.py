import os
import shutil
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]


def test_workspace_icon_select_interaction() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=os.environ.get("WEBCLX_TEST_CHROMIUM", shutil.which("chromium") or "/home/third_party/browser-tools/bin/chromium"),
            headless=True,
        )
        page = browser.new_page(viewport={"width": 375, "height": 720})
        page.route(
            "http://icons.test/**",
            lambda route: route.fulfill(
                status=200,
                content_type="image/svg+xml",
                body='<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24">'
                '<rect width="24" height="24" fill="#287b62"/></svg>',
            ),
        )
        page.set_content(
            """
            <base href="http://icons.test/">
            <select id="sessions" aria-label="切换当前终端">
              <option value="root" data-workspace-path="">工作区根目录</option>
              <option value="alpha" data-workspace-path="alpha" selected>Alpha 终端</option>
              <option value="beta" data-workspace-path="beta/src">Beta 终端</option>
            </select>
            """
        )
        page.add_style_tag(path=ROOT / "static/styles-base.css")
        page.add_script_tag(path=ROOT / "static/workspace-project-icons.js")
        page.evaluate(
            """
            window.changeCount = 0;
            const select = document.querySelector('#sessions');
            select.addEventListener('change', () => window.changeCount += 1);
            WebClxWorkspaceProjectIcons.enhanceWorkspaceIconSelect(
              select,
              () => 'static/favicon.svg',
            );
            """
        )

        trigger = page.get_by_role("button", name="切换当前终端")
        trigger.click()
        menu = page.get_by_role("listbox")
        assert menu.is_visible()
        assert page.get_by_role("option").count() == 3
        assert page.get_by_role("option", name="工作区根目录").locator(
            ".workspace-project-icon"
        ).count() == 1
        beta_option = page.get_by_role("option", name="Beta 终端")
        beta_option.hover()
        assert beta_option.evaluate(
            "element => getComputedStyle(element).backgroundColor"
        ) != "rgba(0, 0, 0, 0)"
        # A session-list refresh between press and release used to destroy the
        # pressed button, reload icons, lose focus, and swallow the click.
        beta_option.focus()
        beta_option.hover()
        page.mouse.down()
        page.evaluate("""() => {
          window.pressedOption = document.activeElement;
          const select = document.querySelector('#sessions');
          for (let i = 0; i < 5; i++) {
            select.options[1].textContent = `Alpha 刷新 ${i}`;
            select.workspaceIconSelectController.sync();
          }
        }""")
        page.wait_for_timeout(100)
        assert page.evaluate("window.pressedOption.isConnected"), "refresh destroyed pressed menu item"
        assert page.evaluate("document.activeElement === window.pressedOption"), "refresh stole menu focus"
        page.mouse.up()
        assert page.locator("#sessions").input_value() == "beta"
        assert page.evaluate("window.changeCount") == 1
        assert "Beta 终端" in trigger.inner_text()

        trigger.click()
        page.keyboard.press("Escape")
        assert menu.is_hidden()
        assert page.evaluate("document.activeElement === document.querySelector('.workspace-icon-select-trigger')")
        visible_icon = page.locator(".workspace-project-icon:not([hidden])").first
        visible_icon.wait_for(state="visible", timeout=5_000)
        assert visible_icon.is_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth")

        browser.close()


def test_workspace_icon_select_escapes_scrolling_toolbar() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=os.environ.get("WEBCLX_TEST_CHROMIUM", shutil.which("chromium") or "/home/third_party/browser-tools/bin/chromium"),
            headless=True,
        )
        page = browser.new_page(viewport={"width": 375, "height": 720})
        page.route(
            "http://icons.test/**",
            lambda route: route.fulfill(status=404, content_type="text/plain", body="missing"),
        )
        page.set_content(
            """
            <base href="http://icons.test/">
            <header class="topbar slim compact terminal-control-bar">
              <label class="terminal-session-picker" for="sessions">
                <select id="sessions" aria-label="切换当前终端">
                  <option value="alpha" data-workspace-path="alpha" selected>Alpha 终端</option>
                  <option value="alpha-src" data-workspace-path="alpha/src">Alpha 子目录终端</option>
                  <option value="beta" data-workspace-path="beta">Beta 终端</option>
                </select>
              </label>
            </header>
            """
        )
        page.add_style_tag(path=ROOT / "static/styles-base.css")
        page.add_script_tag(path=ROOT / "static/workspace-project-icons.js")
        page.evaluate(
            """
            WebClxWorkspaceProjectIcons.enhanceWorkspaceIconSelect(
              document.querySelector('#sessions'),
              () => 'static/favicon.svg',
            );
            """
        )

        trigger = page.get_by_role("button", name="切换当前终端")
        trigger.click()
        page.wait_for_function(
            "() => document.querySelectorAll("
            "'.workspace-icon-select-menu .workspace-project-icon-image[hidden]'"
            ").length === 3"
        )
        fallback_icons = page.locator(
            ".workspace-icon-select-menu .workspace-project-text-icon"
        ).all_inner_texts()
        assert fallback_icons[0] != fallback_icons[1]
        assert fallback_icons[0] != fallback_icons[2]
        assert fallback_icons[1] != fallback_icons[2]
        fallback_hues = page.locator(
            ".workspace-icon-select-menu .workspace-project-icon"
        ).evaluate_all(
            "elements => elements.map(element => "
            "element.style.getPropertyValue('--workspace-project-icon-hue'))"
        )
        assert fallback_hues[0] == "210"
        assert fallback_hues[1] == "347.508"
        print("fallback_hues:", fallback_hues)
        assert len(set(fallback_hues)) == 3
        geometry = page.evaluate(
            """
            () => {
              const toolbar = document.querySelector('.terminal-control-bar');
              const menu = document.querySelector('.workspace-icon-select-menu');
              const toolbarRect = toolbar.getBoundingClientRect();
              const menuRect = menu.getBoundingClientRect();
              const probeX = Math.min(innerWidth - 1, menuRect.left + 12);
              const probeY = Math.min(innerHeight - 1, toolbarRect.bottom + 12);
              const hit = document.elementFromPoint(probeX, probeY);
              return {
                expanded: document.querySelector('.workspace-icon-select-trigger')
                  .getAttribute('aria-expanded'),
                menuHidden: menu.hidden,
                menuBelowToolbar: menuRect.bottom > toolbarRect.bottom,
                optionVisibleBelowToolbar: Boolean(hit?.closest('.workspace-icon-select-menu')),
                menuOpaque: !getComputedStyle(menu).backgroundColor.startsWith('rgba('),
              };
            }
            """
        )
        assert geometry == {
            "expanded": "true",
            "menuHidden": False,
            "menuBelowToolbar": True,
            "optionVisibleBelowToolbar": True,
            "menuOpaque": True,
        }

        browser.close()


def test_terminal_role_icons_and_group_status_spacing() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=os.environ.get("WEBCLX_TEST_CHROMIUM", shutil.which("chromium") or "/home/third_party/browser-tools/bin/chromium"),
            headless=True,
        )
        try:
            for width in (375, 1280):
                page = browser.new_page(viewport={"width": width, "height": 720})
                page.route(
                    "http://icons.test/**",
                    lambda route: route.fulfill(status=200, content_type="text/html", body="<html><body></body></html>"),
                )
                page.goto("http://icons.test/")
                page.set_content(
                    """
                    <select id="sessions" aria-label="切换当前终端">
                      <option value="super" data-group-role="super_admin" data-group-name="协作组">[工作中] 监督终端</option>
                      <option value="manager" data-group-role="manager" data-group-name="协作组">[协作组][工作中] 管理终端</option>
                      <option value="executor" data-group-role="executor" data-group-name="协作组" selected>[协作组] [工作中] 执行终端</option>
                      <option value="reviewer" data-group-role="reviewer" data-group-name="协作组">[工作中] 复核终端</option>
                      <option value="solo">[空闲] 独立终端</option>
                    </select>
                    """
                )
                page.add_style_tag(path=ROOT / "static/styles-base.css")
                page.add_script_tag(path=ROOT / "static/workspace-project-icons.js")
                page.evaluate("""() => WebClxWorkspaceProjectIcons.enhanceWorkspaceIconSelect(
                    document.querySelector('#sessions'), () => 'static/favicon.svg')""")
                trigger = page.get_by_role("button", name="切换当前终端")
                assert trigger.locator(".terminal-role-emoji").inner_text() == "🚀"
                assert trigger.locator(".workspace-icon-select-text").inner_text() == "[协作组] [工作中] 执行终端"
                assert trigger.locator(".terminal-role-emoji + .workspace-project-icon + .workspace-icon-select-text").count() == 1
                trigger.click()
                assert page.locator(".workspace-icon-select-option .terminal-role-emoji").all_inner_texts() == ["👑", "🔱", "🚀", "🔍"]
                assert page.locator(".workspace-icon-select-option .workspace-icon-select-text").all_inner_texts() == [
                    "[协作组] [工作中] 监督终端",
                    "[协作组] [工作中] 管理终端",
                    "[协作组] [工作中] 执行终端",
                    "[协作组] [工作中] 复核终端",
                    "[空闲] 独立终端",
                ]
                page.get_by_role("option", name="[协作组] [工作中] 管理终端").click()
                assert trigger.locator(".terminal-role-emoji").inner_text() == "🔱"
                assert trigger.locator(".workspace-icon-select-text").inner_text() == "[协作组] [工作中] 管理终端"
                assert page.locator("#sessions").input_value() == "manager"
                page.close()
        finally:
            browser.close()


def test_workspace_icon_select_height_follows_visible_viewport() -> None:
    """A long list gets 80% of the page height, bounded by the roomier side."""
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=os.environ.get("WEBCLX_TEST_CHROMIUM", shutil.which("chromium") or "/home/third_party/browser-tools/bin/chromium"),
            headless=True,
        )
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 1000})
            page.route(
                "http://icons.test/**",
                lambda route: route.fulfill(status=404, content_type="text/plain", body="missing"),
            )
            margin, gap, tolerance = 8, 5, 1

            def mount(option_count: int, trigger_top: int) -> None:
                options = "".join(
                    "<option value='s{0}' data-workspace-path='project{1}'>终端 {0:03d}</option>".format(
                        index, index % 3
                    )
                    for index in range(option_count)
                )
                page.set_content(
                    """
                    <base href="http://icons.test/">
                    <div style="position: absolute; top: {0}px; left: 40px">
                      <select id="sessions" aria-label="切换当前终端">{1}</select>
                    </div>
                    """.format(trigger_top, options)
                )
                page.add_style_tag(path=ROOT / "static/styles-base.css")
                page.add_script_tag(path=ROOT / "static/workspace-project-icons.js")
                page.evaluate(
                    """
                    WebClxWorkspaceProjectIcons.enhanceWorkspaceIconSelect(
                      document.querySelector('#sessions'),
                      () => 'static/favicon.svg',
                    );
                    """
                )

            def geometry() -> dict:
                return page.evaluate(
                    """
                    () => {
                      const menu = document.querySelector('.workspace-icon-select-menu');
                      const menuRect = menu.getBoundingClientRect();
                      const triggerRect = document.querySelector('.workspace-icon-select-trigger')
                        .getBoundingClientRect();
                      return {
                        menuTop: menuRect.top,
                        menuBottom: menuRect.bottom,
                        menuHeight: menuRect.height,
                        scrollHeight: menu.scrollHeight,
                        triggerTop: triggerRect.top,
                        triggerBottom: triggerRect.bottom,
                        viewportHeight: innerHeight,
                        scrollable: menu.scrollHeight > menu.clientHeight,
                      };
                    }
                    """
                )

            def close_to(actual: float, expected: float) -> bool:
                return abs(actual - expected) <= tolerance

            def expected_height(geometry: dict, room: float) -> float:
                return min(0.8 * geometry["viewportHeight"], room)

            # 60 terminals under a trigger near the top: the list gets 80% of a
            # 1000px-tall page (800px) instead of the old fixed 460px.
            mount(60, 40)
            page.get_by_role("button", name="切换当前终端").click()
            tall = geometry()
            room_below = tall["viewportHeight"] - tall["triggerBottom"] - gap - margin
            assert close_to(tall["menuTop"], tall["triggerBottom"] + gap), tall
            assert tall["menuHeight"] > 700, tall
            assert close_to(tall["menuHeight"], expected_height(tall, room_below)), tall
            assert tall["menuBottom"] <= tall["viewportHeight"] - margin + tolerance, tall
            assert tall["scrollable"], tall

            # The open list follows the page height while a window resize happens.
            page.set_viewport_size({"width": 1280, "height": 700})
            page.wait_for_timeout(150)
            resized = geometry()
            room_below = resized["viewportHeight"] - resized["triggerBottom"] - gap - margin
            assert close_to(resized["menuHeight"], 0.8 * resized["viewportHeight"]), resized
            assert resized["menuBottom"] <= resized["viewportHeight"] - margin + tolerance, resized
            page.keyboard.press("Escape")

            # A short list still opens at its natural height; it is never stretched.
            mount(3, 40)
            page.get_by_role("button", name="切换当前终端").click()
            short = geometry()
            assert close_to(short["menuTop"], short["triggerBottom"] + gap), short
            assert short["menuHeight"] < 200, short
            assert close_to(short["menuHeight"], short["scrollHeight"] + 2), short
            assert not short["scrollable"], short
            page.keyboard.press("Escape")

            # Near the bottom of the page the same long list flips to the roomier side.
            page.set_viewport_size({"width": 1280, "height": 1000})
            mount(60, 900)
            page.get_by_role("button", name="切换当前终端").click()
            above = geometry()
            room_above = above["triggerTop"] - gap - margin
            assert close_to(above["menuBottom"], above["triggerTop"] - gap), above
            assert above["menuHeight"] > 700, above
            assert close_to(above["menuHeight"], expected_height(above, room_above)), above
            assert above["menuTop"] >= margin - tolerance, above
        finally:
            browser.close()


if __name__ == "__main__":
    test_workspace_icon_select_interaction()
    test_workspace_icon_select_escapes_scrolling_toolbar()
    test_terminal_role_icons_and_group_status_spacing()
    test_workspace_icon_select_height_follows_visible_viewport()
    print("workspace project icon browser test passed")
