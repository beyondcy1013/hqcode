import asyncio
import json
import mimetypes
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.async_api import TimeoutError as PlaywrightTimeoutError
from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(os.environ.get("WEBCLX_TEST_STATIC_DIR", ROOT / "static")).resolve()
MOBILE = os.environ.get("WEBCLX_TEST_MOBILE") == "1"
RECONNECT = os.environ.get("WEBCLX_TEST_RECONNECT") == "1"
LEGACY_ANDROID = os.environ.get("WEBCLX_TEST_ANDROID_LEGACY") == "1"
ANDROID = os.environ.get("WEBCLX_TEST_ANDROID") == "1" or LEGACY_ANDROID
# CI uses Playwright's installed Chromium. Local runs may select system Chrome
# without depending on a particular user's Playwright cache version.
CHROMIUM = os.environ.get("WEBCLX_TEST_CHROMIUM") or (
    "/opt/google/chrome/chrome" if Path("/opt/google/chrome/chrome").is_file() else None
)
SESSIONS = [
    {
        "id": "session-a",
        "name": "Terminal A",
        "path": "demo",
        "display_path": "/demo",
        "idle": False,
        "connected": True,
    },
    {
        "id": "session-b",
        "name": "Terminal B",
        "path": "demo",
        "display_path": "/demo",
        "idle": False,
        "connected": True,
    },
]


def terminal_payload(session_id):
    lines = [f"{session_id}-line-{index:03d}" for index in range(140)]
    lines.append(f"{session_id}-ready")
    return ("\r\n".join(lines) + "\r\n").encode()


@asynccontextmanager
async def managed_browser(playwright):
    browser = await playwright.chromium.launch(
        executable_path=CHROMIUM,
        headless=True,
        args=["--no-sandbox", "--disable-gpu"],
    )
    try:
        yield browser
    finally:
        await browser.close()


async def main():
    websocket_routes = {}
    websocket_messages = {}
    console_errors = []
    page_errors = []
    reconnect_release = asyncio.Event()
    restart_probe_mode = [False]

    async with async_playwright() as playwright, managed_browser(playwright) as browser:
        page = await browser.new_page(
            viewport={"width": 390, "height": 844} if MOBILE else {"width": 1440, "height": 1000},
            is_mobile=MOBILE,
            has_touch=MOBILE,
            user_agent=(
                "Mozilla/5.0 (Linux; Android 14; Pixel Build/UP1A; wv) "
                "AppleWebKit/537.36 Version/4.0 Chrome/126.0 Mobile Safari/537.36"
                if LEGACY_ANDROID
                else (
                    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 "
                    "Chrome/126.0 Mobile Safari/537.36 webClxAndroid/1.0.0"
                    if ANDROID else None
                )
            ),
        )
        page.on("console", lambda message: console_errors.append(
            f"{message.text} @ {message.location}"
        ) if message.type == "error" else None)
        page.on("pageerror", lambda error: page_errors.append(str(error)))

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
                    content_type = mimetypes.guess_type(asset.name)[0] or "application/octet-stream"
                    await route.fulfill(status=200, content_type=content_type, body=asset.read_bytes())
                else:
                    await route.fulfill(status=404, body="missing asset")
                return
            if parsed.path == "/api/terminal/sessions":
                await route.fulfill(
                    json={"path": "demo", "display_path": "/demo", "sessions": SESSIONS},
                )
                return
            if parsed.path == "/api/settings":
                await route.fulfill(
                    json={
                        "terminal_scrollback_lines": 10000,
                        "terminal_fab_auto_expand": True,
                        "theme_mode": "dark",
                    },
                )
                return
            if parsed.path == "/api/terminal/resume-archives":
                await route.fulfill(json={"archives": []})
                return
            if parsed.path in {
                "/api/terminal/scheduled-inputs",
                "/api/terminal/auto-continue-tasks",
            }:
                await route.fulfill(json={"tasks": []})
                return
            if parsed.path.startswith("/api/"):
                await route.fulfill(json={})
                return
            await route.fulfill(status=404, body="not found")

        async def handle_websocket(websocket):
            parsed = urlparse(websocket.url)
            session_id = parse_qs(parsed.query).get("session_id", [""])[0]
            websocket_routes.setdefault(session_id, []).append(websocket)
            connection_index = len(websocket_routes[session_id]) - 1
            if RECONNECT and session_id == "session-a" and connection_index == 1:
                # Hold a real write completion until after switching. Sampling a tiny
                # outputWriteInFlight interval made this overlap test timing-dependent.
                await page.evaluate(
                    """() => {
                        const context = terminalSessionCache.get('session-a');
                        const originalWrite = context.term.write.bind(context.term);
                        context.term.write = (bytes, callback) => {
                            context.term.write = originalWrite;
                            originalWrite(bytes, () => { window.finishReconnectWrite = callback; });
                        };
                    }""",
                )
            websocket_messages.setdefault(session_id, [])
            websocket.on_message(
                lambda message: websocket_messages[session_id].append(message)
            )

            async def replay():
                if restart_probe_mode[0] and session_id == "session-a":
                    await asyncio.sleep(0.6)
                    websocket.send(
                        json.dumps(
                            {
                                "type": "terminal_backlog_replay",
                                "action": "start",
                                "delta": False,
                                "instance": "restart-2",
                            }
                        )
                    )
                    wide_lines = (
                        "\r\n".join(
                            f"restart-wide-{index:03d}-" + ("W" * 90)
                            for index in range(200)
                        )
                        + "\r\n"
                    )
                    websocket.send(wide_lines.encode())
                    websocket.send(
                        json.dumps(
                            {
                                "type": "terminal_backlog_replay",
                                "action": "end",
                                "delta": False,
                                "instance": "restart-2",
                            }
                        )
                    )
                    return
                await asyncio.sleep(0.05)
                websocket.send(json.dumps({"type": "terminal_backlog_replay", "action": "start"}))
                if RECONNECT and session_id == "session-a" and connection_index > 0:
                    for index in range(140):
                        websocket.send(f"{session_id}-reconnect-{index:03d}\r\n".encode())
                        await asyncio.sleep(0.02)
                    await reconnect_release.wait()
                else:
                    websocket.send(terminal_payload(session_id))
                websocket.send(json.dumps({"type": "terminal_backlog_replay", "action": "end"}))

            asyncio.create_task(replay())

        await page.route("**/*", handle_http)
        await page.route_web_socket("**/api/terminal/ws?**", handle_websocket)
        await page.goto("http://webclx.test/terminal?path=demo&session=session-a")
        if ANDROID or LEGACY_ANDROID:
            # Complete the real first-use flow before testing terminal input/focus.
            await page.locator('#webclx-language-welcome button[data-locale="zh-CN"]').click()
        try:
            await page.wait_for_function(
                """() => activeTerminalContext?.sessionId === 'session-a' &&
                    activeTerminalContext.hasLoadedOutput &&
                    !activeTerminalContext.outputWriteInFlight""",
                timeout=10000,
            )
        except PlaywrightTimeoutError as error:
            runtime = await page.evaluate(
                """() => ({
                    activeSessionId: typeof state === 'undefined' ? null : state.activeSessionId,
                    contextSessionId: typeof activeTerminalContext === 'undefined' ? null : activeTerminalContext?.sessionId,
                    hasLoadedOutput: typeof activeTerminalContext === 'undefined' ? null : activeTerminalContext?.hasLoadedOutput,
                    replayActive: typeof activeTerminalContext === 'undefined' ? null : activeTerminalContext?.backlogReplayActive,
                    status: document.querySelector('#terminal-status')?.textContent || '',
                })""",
            )
            raise AssertionError(
                json.dumps(
                    {
                        "runtime": runtime,
                        "websockets": sorted(websocket_routes),
                        "page_errors": page_errors,
                        "console_errors": console_errors,
                    },
                    ensure_ascii=False,
                )
            ) from error

        await page.evaluate(
            """() => {
                terminalSessionCache.get('session-a').term.element.dataset.cacheProbe = 'session-a-node';
            }""",
        )
        await page.evaluate("() => scheduleTerminalBackgroundPreconnect()")
        if ANDROID:
            await page.wait_for_timeout(100)
            assert "session-b" not in websocket_routes, sorted(websocket_routes)
            assert await page.evaluate(
                "() => !terminalSessionCache.get('session-b')"
            ), "Android must not preconnect background contexts"
        else:
            await page.wait_for_function(
                """() => {
                    const context = terminalSessionCache.get('session-b');
                    return context && !context.disposed &&
                        context.socket && context.socket.readyState === WebSocket.OPEN &&
                        context.hasLoadedOutput &&
                        !context.backlogReplayActive &&
                        !context.outputWriteInFlight;
                }""",
                timeout=5000,
            )
            preconnect_grid = await page.evaluate(
                """() => {
                    const a = terminalSessionCache.get('session-a');
                    const b = terminalSessionCache.get('session-b');
                    return {
                        aCols: a?.term?.cols, aRows: a?.term?.rows,
                        bCols: b?.term?.cols, bRows: b?.term?.rows,
                    };
                }""",
            )
            assert (
                preconnect_grid["bCols"] == preconnect_grid["aCols"]
                and preconnect_grid["bRows"] == preconnect_grid["aRows"]
            ), ("preconnected session must adopt active grid instead of 80x24", preconnect_grid)
        fresh_switch_probe = None
        if not ANDROID:
            await page.evaluate(
                """() => {
                    const context = terminalSessionCache.get('session-b');
                    const element = context.term.element;
                    const screen = element.querySelector('.xterm-screen');
                    const result = {
                        resizeCalls: 0,
                        refreshCalls: 0,
                        hiddenChanges: 0,
                        screenWidthClears: 0,
                        hidden: element.hidden,
                    };
                    const originalResize = context.term.resize.bind(context.term);
                    const originalRefresh = context.term.refresh.bind(context.term);
                    context.term.resize = (...args) => {
                        result.resizeCalls += 1;
                        return originalResize(...args);
                    };
                    context.term.refresh = (...args) => {
                        result.refreshCalls += 1;
                        return originalRefresh(...args);
                    };
                    const observer = new MutationObserver(() => {
                        if (element.hidden !== result.hidden) {
                            result.hiddenChanges += 1;
                            result.hidden = element.hidden;
                        }
                        if (screen?.style.width === '') result.screenWidthClears += 1;
                    });
                    observer.observe(element, { attributes: true, attributeFilter: ['hidden'] });
                    if (screen) observer.observe(screen, { attributes: true, attributeFilter: ['style'] });
                    window.__freshSwitchProbe = {
                        result,
                        observer,
                        originalResize,
                        originalRefresh,
                        term: context.term,
                    };
                }""",
            )
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_function(
            """() => activeTerminalContext?.sessionId === 'session-b' &&
                activeTerminalContext.hasLoadedOutput &&
                !activeTerminalContext.outputWriteInFlight""",
        )
        await page.wait_for_timeout(50)

        if not ANDROID:
            fresh_switch_probe = await page.evaluate(
                """() => {
                    const probe = window.__freshSwitchProbe;
                    probe?.observer.disconnect();
                    if (probe) {
                        probe.term.resize = probe.originalResize;
                        probe.term.refresh = probe.originalRefresh;
                    }
                    return probe?.result || null;
                }""",
            )
            assert fresh_switch_probe["refreshCalls"] <= 1, fresh_switch_probe
            assert fresh_switch_probe["resizeCalls"] == 0, fresh_switch_probe
            assert fresh_switch_probe["hiddenChanges"] == 1, fresh_switch_probe
            assert fresh_switch_probe["screenWidthClears"] == 0, fresh_switch_probe

        await page.evaluate(
            """() => {
                const context = terminalSessionCache.get('session-b');
                context.term.element.dataset.outputRefreshCalls = '0';
                const originalRefresh = context.term.refresh.bind(context.term);
                context.term.refresh = (...args) => {
                    context.term.element.dataset.outputRefreshCalls = String(
                        Number(context.term.element.dataset.outputRefreshCalls || '0') + 1,
                    );
                    return originalRefresh(...args);
                };
            }""",
        )
        websocket_routes["session-b"][0].send(b"\r\nVISIBLE-WITHOUT-INPUT\r\n")
        await page.wait_for_function(
            """() => {
                const context = terminalSessionCache.get('session-b');
                const buffer = context.term.buffer.active;
                const hasMarker = Array.from({ length: buffer.length }, (_, row) =>
                    buffer.getLine(row)?.translateToString(true) || ''
                ).some((line) => line.includes('VISIBLE-WITHOUT-INPUT'));
                return hasMarker &&
                    Number(context.term.element.dataset.outputRefreshCalls || '0') > 0 &&
                    !document.querySelector('#terminal-host')?.classList.contains('terminal-host-replaying');
            }""",
        )

        await page.evaluate(
            """() => {
                terminalSessionCache.get('session-b').term.element.dataset.outputRefreshCalls = '0';
            }""",
        )
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_function("() => activeTerminalContext?.sessionId === 'session-a'")
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_function("() => activeTerminalContext?.sessionId === 'session-b'")
        await page.wait_for_function(
            """() => Number(
                terminalSessionCache.get('session-b').term.element.dataset.outputRefreshCalls || '0'
            ) > 0""",
        )
        await page.wait_for_timeout(120)
        cached_switch_refreshes = await page.evaluate(
            """() => Number(
                terminalSessionCache.get('session-b').term.element.dataset.outputRefreshCalls || '0'
            )""",
        )
        assert cached_switch_refreshes <= 2, (
            f"cached terminal switch triggered {cached_switch_refreshes} full refreshes (expected <= 2)"
        )
        await page.evaluate("() => focusTerminalForDirectInput()")
        await page.keyboard.type("typed-repaint-probe")
        input_deadline = time.monotonic() + 2
        typed_input = ""
        while time.monotonic() < input_deadline:
            typed_input = "".join(
                json.loads(message).get("data", "")
                for message in websocket_messages["session-b"]
                if isinstance(message, str) and json.loads(message).get("type") == "input"
            )
            if "typed-repaint-probe" in typed_input:
                break
            await asyncio.sleep(0.02)
        assert "typed-repaint-probe" in typed_input, typed_input

        websocket_routes["session-a"][0].send(b"\r\nBACKGROUND-A-MARKER\r\n")
        await page.wait_for_function(
            """() => {
                const buffer = terminalSessionCache.get('session-a').term.buffer.active;
                for (let row = 0; row < buffer.length; row += 1) {
                    if (buffer.getLine(row)?.translateToString(true).includes('BACKGROUND-A-MARKER')) return true;
                }
                return false;
            }""",
        )
        assert await page.evaluate(
            "() => terminalSessionCache.get('session-a').term.element.hidden"
        )

        if RECONNECT:
            await websocket_routes["session-a"][0].close()
            reconnect_deadline = time.monotonic() + 5
            while len(websocket_routes["session-a"]) < 2 and time.monotonic() < reconnect_deadline:
                await asyncio.sleep(0.05)
            assert len(websocket_routes["session-a"]) == 2, websocket_routes["session-a"]
            await page.wait_for_function(
                """() => {
                    const context = terminalSessionCache.get('session-a');
                    return context?.backlogReplayActive && context.outputWriteInFlight &&
                        typeof window.finishReconnectWrite === 'function';
                }""",
                timeout=5000,
            )

        await page.evaluate(
            """() => {
                const context = terminalSessionCache.get('session-a');
                context.term.element.dataset.scrollToBottomCalls = '0';
                const originalScrollToBottom = context.term.scrollToBottom.bind(context.term);
                context.term.scrollToBottom = () => {
                    const element = context.term.element;
                    element.dataset.scrollToBottomCalls = String(
                        Number(element.dataset.scrollToBottomCalls || '0') + 1,
                    );
                    return originalScrollToBottom();
                };
            }""",
        )

        switch_started_at = time.monotonic()
        retained_repaint_ms = None
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_function("() => activeTerminalContext?.sessionId === 'session-a'")
        if RECONNECT:
            visible_probe = await page.evaluate(
                """() => Array.from(document.querySelectorAll('#terminal-host > .xterm'))
                    .find((element) => !element.hidden && getComputedStyle(element).display !== 'none')
                    ?.dataset.cacheProbe || ''""",
            )
            assert visible_probe == "session-a-node", visible_probe
            retained_repaint_ms = round((time.monotonic() - switch_started_at) * 1000)
            await page.evaluate("() => window.finishReconnectWrite()")
            reconnect_release.set()
            await page.wait_for_function(
                """() => {
                    const context = terminalSessionCache.get('session-a');
                    return context?.hasLoadedOutput && !context.backlogReplayActive &&
                        !context.outputWriteInFlight;
                }""",
                timeout=10000,
            )
        await page.wait_for_timeout(50)
        await page.wait_for_function(
            """(android) => {
                const context = terminalSessionCache.get('session-a');
                if (!context) return false;
                if (android) {
                    return context.term.element.querySelectorAll('canvas').length === 0 &&
                        (context.term.element.querySelector('.xterm-rows')?.textContent || '')
                            .includes('session-a-ready');
                }
                let paintedPixels = 0;
                context.term.element.querySelectorAll('canvas').forEach((canvas) => {
                    const canvasContext = canvas.getContext('2d', { willReadFrequently: true });
                    if (!canvasContext || canvas.width === 0 || canvas.height === 0) return;
                    const pixels = canvasContext.getImageData(0, 0, canvas.width, canvas.height).data;
                    const [red, green, blue, alpha] = pixels;
                    for (let index = 4; index < pixels.length; index += 4) {
                        if (pixels[index] !== red || pixels[index + 1] !== green ||
                            pixels[index + 2] !== blue || pixels[index + 3] !== alpha) {
                            paintedPixels += 1;
                        }
                    }
                });
                return paintedPixels > 500;
            }""",
            arg=ANDROID,
            timeout=1000,
        )
        repaint_ms = round((time.monotonic() - switch_started_at) * 1000)
        result = await page.evaluate(
            """() => {
                const context = terminalSessionCache.get('session-a');
                const buffer = context.term.buffer.active;
                const canvases = Array.from(context.term.element.querySelectorAll('canvas'));
                let paintedPixels = 0;
                canvases.forEach((canvas) => {
                    const canvasContext = canvas.getContext('2d', { willReadFrequently: true });
                    if (!canvasContext || canvas.width === 0 || canvas.height === 0) return;
                    const pixels = canvasContext.getImageData(0, 0, canvas.width, canvas.height).data;
                    const red = pixels[0];
                    const green = pixels[1];
                    const blue = pixels[2];
                    const alpha = pixels[3];
                    for (let index = 4; index < pixels.length; index += 4) {
                        if (pixels[index] !== red || pixels[index + 1] !== green ||
                            pixels[index + 2] !== blue || pixels[index + 3] !== alpha) {
                            paintedPixels += 1;
                        }
                    }
                });
                return {
                    cacheProbe: context.term.element.dataset.cacheProbe,
                    scrollToBottomCalls: Number(
                        context.term.element.dataset.scrollToBottomCalls || '0',
                    ),
                    atBottom: buffer.viewportY === buffer.baseY,
                    visibleXterms: Array.from(document.querySelectorAll('#terminal-host > .xterm'))
                        .filter((element) => !element.hidden && getComputedStyle(element).display !== 'none').length,
                    cachedContexts: terminalSessionCache.size,
                    paintedPixels,
                    rendererType: context.term.options.rendererType,
                    domTextVisible:
                        (context.term.element.querySelector('.xterm-rows')?.textContent || '')
                            .includes('session-a-ready'),
                    pageAtBottom:
                        Math.max(document.documentElement.scrollHeight - window.innerHeight, 0) -
                            window.scrollY <= 8,
                    pageScrollY: window.scrollY,
                    pageMaxScroll: Math.max(
                        document.documentElement.scrollHeight - window.innerHeight,
                        0,
                    ),
                    primaryPointerCoarse: matchMedia('(pointer: coarse)').matches,
                };
            }""",
        )

        if not RECONNECT:
            assert result["cacheProbe"] == "session-a-node"
            assert result["scrollToBottomCalls"] == 0, result
        assert result["atBottom"] is True
        assert result["visibleXterms"] == 1
        assert result["cachedContexts"] == 2
        if ANDROID:
            assert result["rendererType"] == "dom", result
            assert result["domTextVisible"] is True, result
            assert result["paintedPixels"] == 0, result
        else:
            assert result["rendererType"] == "canvas", result
            assert result["paintedPixels"] > 500, result
        assert result["pageAtBottom"] is True, result
        assert result["primaryPointerCoarse"] is MOBILE, result
        visible_repaint_ms = retained_repaint_ms if RECONNECT else repaint_ms
        assert visible_repaint_ms is not None and visible_repaint_ms < 1000, visible_repaint_ms
        assert len(websocket_routes["session-a"]) == (2 if RECONNECT else 1)
        assert len(websocket_routes["session-b"]) == 1
        visibility_messages = {
            session_id: [
                json.loads(message)["visible"]
                for message in messages
                if isinstance(message, str)
                and json.loads(message).get("type") == "visibility"
            ]
            for session_id, messages in websocket_messages.items()
        }
        assert visibility_messages["session-a"] == (
            [True, False, True, False, False, True]
            if RECONNECT
            else [True, False, True, False, True]
        )
        assert visibility_messages["session-b"] == (
            [True, False, True, False] if ANDROID else [False, True, False, True, False]
        ), visibility_messages["session-b"]
        assert not page_errors, page_errors
        assert not console_errors, console_errors

        # Background output must follow the latest line even if this terminal
        # was left reading history. It must not move the foreground reader.
        await page.evaluate(
            """() => {
                const context = activeTerminalContext;
                const originalVisibility = setTerminalContextRenderVisibility;
                window.backgroundScrollProbe = { reveals: [] };
                setTerminalContextRenderVisibility = (target, visible) => {
                    if (visible && target === context && target.term.element.hidden) {
                        window.backgroundScrollProbe.reveals.push({
                            following: target.followOutput,
                            viewportY: target.term.buffer.active.viewportY,
                            baseY: target.term.buffer.active.baseY,
                        });
                    }
                    originalVisibility(target, visible);
                };
                window.restoreBackgroundScrollProbe = () => {
                    setTerminalContextRenderVisibility = originalVisibility;
                };
            }""",
        )
        for cycle in range(3):
            await page.click("#scroll-terminal-top")
            await page.select_option("#session-switcher", "session-b")
            await page.click("#scroll-terminal-top")
            websocket_routes["session-a"][-1].send(
                json.dumps({"type": "terminal_viewport_size", "cols": 90, "rows": 24 + cycle})
            )
            websocket_routes["session-a"][-1].send(
                ("\r\n".join(f"background-{cycle}-{row}" for row in range(200)) + "\r\n").encode()
            )
            await page.wait_for_function(
                """marker => {
                    const context = terminalSessionCache.get('session-a');
                    const buffer = context.term.buffer.active;
                    return !context.outputWriteInFlight && context.outputQueue.length === 0 &&
                        Array.from({ length: context.term.rows }, (_, row) =>
                            buffer.getLine(buffer.baseY + row)?.translateToString(true) || '')
                            .some(line => line.includes(marker));
                }""",
                arg=f"background-{cycle}-199",
            )
            background_state = await page.evaluate(
                """() => {
                    const context = terminalSessionCache.get('session-a');
                    return {
                        following: context.followOutput,
                        viewportY: context.term.buffer.active.viewportY,
                        baseY: context.term.buffer.active.baseY,
                        savedBottom: terminalScrollPositions.get(context.sessionId)?.atBottom,
                        foregroundFollowing: activeTerminalContext.followOutput,
                        foregroundRow: term.buffer.active.viewportY,
                    };
                }""",
            )
            assert background_state["following"] is True, background_state
            assert background_state["viewportY"] == background_state["baseY"], background_state
            assert background_state["savedBottom"] is True, background_state
            assert background_state["foregroundFollowing"] is False, background_state
            assert background_state["foregroundRow"] == 0, background_state
            await page.select_option("#session-switcher", "session-a")
            await page.wait_for_timeout(400)
            bottom_state = await page.evaluate(
                """() => ({
                    following: activeTerminalContext.followOutput,
                    viewportY: term.buffer.active.viewportY,
                    baseY: term.buffer.active.baseY,
                    domTop: terminalViewportElement().scrollTop,
                    expectedTop: term.buffer.active.viewportY * terminalViewportRowHeight(),
                    saved: terminalScrollPositions.get(state.activeSessionId),
                })""",
            )
            assert bottom_state["viewportY"] == bottom_state["baseY"], bottom_state
            assert bottom_state["following"] is True, bottom_state
            assert abs(bottom_state["domTop"] - bottom_state["expectedTop"]) <= 1, bottom_state

        # New background output replaces a previously saved history position.
        await page.click("#scroll-terminal-top")
        assert await page.evaluate("() => term.buffer.active.viewportY") == 0
        await page.select_option("#session-switcher", "session-b")
        websocket_routes["session-a"][-1].send(b"\r\nHISTORY-SHOULD-STAY\r\n")
        await page.wait_for_timeout(100)
        await page.select_option("#session-switcher", "session-a")
        assert await page.evaluate("() => term.buffer.active.viewportY === term.buffer.active.baseY")
        await page.wait_for_timeout(400)
        assert await page.evaluate("() => term.buffer.active.viewportY === term.buffer.active.baseY")
        assert await page.evaluate("() => activeTerminalContext.followOutput") is True
        websocket_routes["session-a"][-1].send(b"\r\nFOLLOW-AFTER-SWITCH\r\n")
        await page.wait_for_timeout(100)
        assert await page.evaluate("() => term.buffer.active.viewportY === term.buffer.active.baseY")

        reveals = await page.evaluate("() => window.backgroundScrollProbe.reveals")
        assert len(reveals) == 4, reveals
        assert all(item["following"] and item["viewportY"] == item["baseY"] for item in reveals), reveals
        await page.evaluate("() => window.restoreBackgroundScrollProbe()")

        # A cached session with no new output keeps its reading position.
        # Sample every frame through layout/focus settling: a final-position
        # check alone misses repeated scrolling after the dropdown switch.
        for reading_row in [0, 20]:
            await page.evaluate(
                """row => {
                    noteTerminalUserScrollIntent();
                    term.scrollToLine(row);
                    syncTerminalViewportDomToBuffer();
                    saveTerminalScrollPositionForSession(state.activeSessionId, { userIntent: true });
                    refreshTerminalInputVisibilityAfterPageResume();
                }""",
                reading_row,
            )
            for cycle in range(3):
                await page.select_option("#session-switcher", "session-b")
                await page.select_option("#session-switcher", "session-a")
                positions = await page.evaluate(
                    """() => new Promise(resolve => {
                        const samples = [];
                        const started = performance.now();
                        const sample = () => {
                            samples.push({
                                row: term.buffer.active.viewportY,
                                following: activeTerminalContext.followOutput,
                                domTop: terminalViewportElement().scrollTop,
                                expectedTop: term.buffer.active.viewportY * terminalViewportRowHeight(),
                            });
                            if (performance.now() - started < 500) requestAnimationFrame(sample);
                            else resolve(samples);
                        };
                        sample();
                    })""",
                )
                assert all(item["row"] == reading_row and not item["following"]
                           and abs(item["domTop"] - item["expectedTop"]) <= 1
                           for item in positions), ("cached-reading-switch", reading_row, cycle, positions)

        # Typing returns to live output and persists that choice for switching.
        await page.evaluate("() => focusTerminalFromTerminalTap()")
        await page.keyboard.type("follow-again")
        await page.wait_for_timeout(700)
        await page.select_option("#session-switcher", "session-b")
        websocket_routes["session-a"][-1].send(b"\r\nFOLLOW-AFTER-INPUT\r\n")
        await page.wait_for_timeout(100)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(400)
        assert await page.evaluate("() => term.buffer.active.viewportY === term.buffer.active.baseY")
        assert await page.evaluate("() => activeTerminalContext.followOutput") is True

        # CodeBuddy/quiet agent regression: foreground output scrolls the terminal,
        # goes silent (no background output), switching away and back preserves bottom.
        websocket_routes["session-a"][-1].send(b"\r\nQUIET-AGENT-OUTPUT-1\r\nQUIET-AGENT-OUTPUT-2\r\n")
        await page.wait_for_timeout(100)
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_timeout(100)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(400)
        assert await page.evaluate("() => term.buffer.active.viewportY === term.buffer.active.baseY")
        assert await page.evaluate("() => activeTerminalContext.followOutput") is True

        # Spurious DOM viewport scroll (xterm's suppressScrollEvent path) shortly
        # after switching back must not trap the terminal in the middle.
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_timeout(80)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(320)
        await page.evaluate(
            """() => {
                const vp = terminalViewportElement();
                vp.scrollTop = Math.round(vp.scrollHeight / 2);
                vp.dispatchEvent(new Event("scroll"));
            }""",
        )
        await page.wait_for_timeout(150)
        guarded_state = await page.evaluate(
            """() => ({
                viewportY: term.buffer.active.viewportY,
                baseY: term.buffer.active.baseY,
                following: activeTerminalContext.followOutput,
                userScrolling: Boolean(term._core?._bufferService?.isUserScrolling),
                domTop: terminalViewportElement().scrollTop,
                expectedTop: term.buffer.active.viewportY * terminalViewportRowHeight(),
            })""",
        )
        assert guarded_state["viewportY"] == guarded_state["baseY"], guarded_state
        assert guarded_state["following"] is True, guarded_state
        assert guarded_state["userScrolling"] is False, guarded_state
        assert abs(guarded_state["domTop"] - guarded_state["expectedTop"]) <= 2, guarded_state

        # Hold only the write completion, after the real xterm has parsed the
        # bytes. A newer input decision must survive this older callback.
        await page.click("#scroll-terminal-top")
        await page.wait_for_timeout(1400)
        await page.evaluate(
            """() => {
                const context = activeTerminalContext;
                const originalWrite = context.term.write.bind(context.term);
                context.term.write = (bytes, callback) => {
                    context.term.write = originalWrite;
                    originalWrite(bytes, () => {
                        window.finishHeldTerminalWrite = callback;
                    });
                };
            }""",
        )
        websocket_routes["session-a"][-1].send(b"\r\nIN-FLIGHT-INPUT\r\n")
        await page.wait_for_function("() => typeof window.finishHeldTerminalWrite === 'function'")
        await page.evaluate("() => focusTerminalFromTerminalTap()")
        await page.keyboard.type("x")
        await page.wait_for_function(
            "() => activeTerminalContext.followOutput && term.buffer.active.viewportY === term.buffer.active.baseY",
            timeout=2000,
        )
        await page.select_option("#session-switcher", "session-b")
        in_flight_state = await page.evaluate(
            """() => {
                window.finishHeldTerminalWrite();
                delete window.finishHeldTerminalWrite;
                const context = terminalSessionCache.get('session-a');
                return {
                    following: context.followOutput,
                    viewportY: context.term.buffer.active.viewportY,
                    baseY: context.term.buffer.active.baseY,
                };
            }""",
        )
        assert in_flight_state["following"] is True, in_flight_state
        assert in_flight_state["viewportY"] == in_flight_state["baseY"], in_flight_state
        await page.select_option("#session-switcher", "session-a")

        # A write that began at the bottom must likewise honor a later top
        # button click rather than dragging the reader back down.
        await page.evaluate(
            """() => {
                const context = activeTerminalContext;
                const originalWrite = context.term.write.bind(context.term);
                context.term.write = (bytes, callback) => {
                    context.term.write = originalWrite;
                    originalWrite(bytes, () => {
                        window.finishHeldTerminalWrite = callback;
                    });
                };
            }""",
        )
        websocket_routes["session-a"][-1].send(b"\r\nIN-FLIGHT-HISTORY\r\n")
        await page.wait_for_function("() => typeof window.finishHeldTerminalWrite === 'function'")
        await page.click("#scroll-terminal-top")
        await page.evaluate(
            """() => {
                window.finishHeldTerminalWrite();
                delete window.finishHeldTerminalWrite;
            }""",
        )
        assert await page.evaluate("() => term.buffer.active.viewportY") == 0
        assert await page.evaluate("() => activeTerminalContext.followOutput") is False

        # An explicit history choice cancels both the older input settle
        # callbacks and a replay's delayed bottom anchors.
        await page.click("#scroll-terminal-top")
        await page.wait_for_timeout(650)
        assert await page.evaluate("() => term.buffer.active.viewportY") == 0
        assert await page.evaluate("() => activeTerminalContext.followOutput") is False
        websocket_routes["session-a"][-1].send(
            json.dumps({"type": "terminal_backlog_replay", "action": "start"})
        )
        websocket_routes["session-a"][-1].send(b"\r\nREPLAY-PRESERVE-HISTORY\r\n")
        websocket_routes["session-a"][-1].send(
            json.dumps({"type": "terminal_backlog_replay", "action": "end"})
        )
        await page.wait_for_timeout(1400)
        assert await page.evaluate("() => term.buffer.active.viewportY") == 0
        assert await page.evaluate("() => activeTerminalContext.followOutput") is False

        # The bottom button changes intent immediately, including when layout
        # is still suppressing its own DOM scroll events after a switch.
        await page.select_option("#session-switcher", "session-b")
        await page.select_option("#session-switcher", "session-a")
        await page.click("#scroll-terminal-bottom")
        await page.select_option("#session-switcher", "session-b")
        websocket_routes["session-a"][-1].send(b"\r\nFOLLOW-AFTER-BUTTON\r\n")
        await page.wait_for_timeout(100)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(400)
        assert await page.evaluate("() => term.buffer.active.viewportY === term.buffer.active.baseY")
        assert await page.evaluate("() => activeTerminalContext.followOutput") is True

        screen = page.locator(".xterm:not([hidden]) .xterm-screen")
        await screen.scroll_into_view_if_needed()
        bounds = await screen.bounding_box()
        if MOBILE:
            cdp = await page.context.new_cdp_session(page)
            point = {"x": bounds["x"] + 40, "y": bounds["y"] + 40}
            await cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [point]})
            point["y"] += 80
            await cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [point]})
            await cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            await cdp.detach()
        else:
            await page.mouse.move(bounds["x"] + 40, bounds["y"] + 40)
            await page.mouse.wheel(0, -300)
        await page.wait_for_function("() => term.buffer.active.viewportY < term.buffer.active.baseY")
        await page.wait_for_timeout(100)
        touch_scroll_state = await page.evaluate(
            """() => ({following: activeTerminalContext.followOutput,
                row: term.buffer.active.viewportY, baseY: term.buffer.active.baseY,
                saved: terminalScrollPositions.get(state.activeSessionId)})""",
        )
        assert touch_scroll_state["following"] is False, touch_scroll_state
        await page.select_option("#session-switcher", "session-b")
        websocket_routes["session-a"][-1].send(b"\r\nMANUAL-PRESERVE-HISTORY\r\n")
        await page.wait_for_timeout(100)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(400)
        assert await page.evaluate("() => term.buffer.active.viewportY === term.buffer.active.baseY")
        assert await page.evaluate("() => activeTerminalContext.followOutput") is True

        # Audit real DOM geometry, not just xterm's logical bottom flag.
        async def scroll_probe(label, *, following=True, reading_row=None):
            probe = await page.evaluate(
                    """() => ({
                        following: activeTerminalContext.followOutput,
                        viewportY: term.buffer.active.viewportY,
                        baseY: term.buffer.active.baseY,
                        rows: term.rows,
                        domTop: terminalViewportElement().scrollTop,
                        domMax: terminalViewportElement().scrollHeight - terminalViewportElement().clientHeight,
                        viewportHeight: terminalViewportElement().clientHeight,
                        canvasHeight: term._core._renderService.dimensions.canvasHeight,
                        saved: terminalScrollPositions.get(state.activeSessionId),
                    })""",
            )
            assert probe["following"] is following, (label, probe)
            if following:
                assert probe["viewportY"] == probe["baseY"], (label, probe)
                assert abs(probe["domTop"] - probe["domMax"]) <= 1, (label, probe)
            elif reading_row is not None:
                assert probe["viewportY"] == reading_row, (label, probe)
            assert probe["canvasHeight"] <= probe["viewportHeight"] + 1, (label, probe)
            return probe

        await page.wait_for_timeout(1800)
        # Agent output arrives over many frames, including carriage-return
        # status redraws. Following must survive without another input event.
        for batch in range(30):
            websocket_routes["session-a"][-1].send(
                (f"\r\x1b[2KWorking {batch}\r\n" + "agent output\r\n" * 8).encode()
            )
            await page.wait_for_timeout(40)
            await scroll_probe(f"continuous-agent-output-{batch}")

        async def wait_for_output_drain():
            await page.wait_for_function(
                """() => Boolean(activeTerminalContext)
                    && !activeTerminalContext.outputWriteInFlight
                    && activeTerminalContext.outputQueue.length === 0""",
                timeout=5000,
            )

        for cols, rows in [(200, 80), (45, 18), (120, 65), (90, 24)]:
            websocket_routes["session-a"][-1].send(json.dumps({
                "type": "terminal_viewport_size", "cols": cols, "rows": rows,
            }))
            await page.wait_for_function(
                """([expectedCols, expectedRows]) => Boolean(activeTerminalContext)
                    && activeTerminalContext.canonicalTerminalSize?.cols === expectedCols
                    && activeTerminalContext.canonicalTerminalSize?.rows === expectedRows
                    && !activeTerminalContext.outputWriteInFlight
                    && activeTerminalContext.outputQueue.length === 0""",
                arg=[cols, rows],
                timeout=5000,
            )
            await page.wait_for_timeout(100)
            await scroll_probe(f"active-resize-{cols}-{rows}")
            # A TUI places its prompt/status at the canonical last row.
            websocket_routes["session-a"][-1].send(
                f"\x1b[{rows};1HSHARED-LAST-ROW".encode()
            )
            await wait_for_output_drain()
            await page.wait_for_timeout(80)
            shared_last_row = await page.evaluate(
                """() => ({
                    termCols: term.cols,
                    termRows: term.rows,
                    baseY: term.buffer.active.baseY,
                    viewportY: term.buffer.active.viewportY,
                    queueLen: activeTerminalContext?.outputQueue?.length ?? -1,
                    inFlight: activeTerminalContext?.outputWriteInFlight ?? null,
                    lastLine: term.buffer.active
                        .getLine(term.buffer.active.baseY + term.rows - 1)
                        ?.translateToString(true) ?? null,
                })"""
            )
            assert (
                shared_last_row["lastLine"]
                and "SHARED-LAST-ROW" in shared_last_row["lastLine"]
            ), (cols, rows, shared_last_row)
            await scroll_probe(f"visible-last-row-{cols}-{rows}")
            websocket_routes["session-a"][-1].send(b"\r\nFOLLOW-ACTIVE-RESIZE\r\n")
            await wait_for_output_drain()
            await page.wait_for_timeout(80)
            await scroll_probe(f"active-output-{cols}-{rows}")

        for cycle in range(8):
            await page.select_option("#session-switcher", "session-b")
            await page.select_option("#session-switcher", "session-a")
            await scroll_probe(f"fast-switch-{cycle}")
            await page.wait_for_timeout(100)
            await scroll_probe(f"settled-switch-{cycle}")

        websocket_routes["session-a"][-1].send(b"\x1b[3J\x1b[H\x1b[2JTUI redraw\r\n")
        await page.wait_for_timeout(150)
        websocket_routes["session-a"][-1].send(terminal_payload("session-a"))
        await page.wait_for_timeout(150)
        await scroll_probe("clear-scrollback-redraw")

        await page.evaluate("() => term.element.hidden = true")
        await page.wait_for_timeout(80)
        await page.evaluate("() => term.element.hidden = false")
        await page.wait_for_timeout(250)
        await scroll_probe("native-hide-reveal")

        # Shorten the actual scroll area to reproduce browser scrollTop clamping
        # from a stale asynchronous xterm refresh. No user gesture occurred.
        await page.evaluate("() => term._core.viewport._scrollArea.style.height = '1px'")
        await page.wait_for_timeout(100)
        await scroll_probe("clamped-scroll-area")
        await page.evaluate("() => term._core.viewport.syncScrollArea(true)")
        await page.wait_for_timeout(100)
        await scroll_probe("restored-scroll-area")
        websocket_routes["session-a"][-1].send(b"\r\nAFTER-LAYOUT-CLAMP\r\n")
        await page.wait_for_timeout(150)
        await scroll_probe("output-after-clamp")

        # Native scrollbar changes still reach xterm before the saved intent is
        # read. Repairing a layout clamp must also preserve a manual reading spot.
        await page.wait_for_timeout(1400)
        await page.evaluate("() => terminalViewportElement().scrollTop = 20 * terminalViewportRowHeight()")
        await page.wait_for_function("() => term.buffer.active.viewportY === 20")
        await scroll_probe("native-scrollbar", following=False, reading_row=20)
        await page.evaluate("() => term._core.viewport._scrollArea.style.height = '1px'")
        await page.wait_for_timeout(100)
        await scroll_probe("reading-after-clamp", following=False, reading_row=20)
        websocket_routes["session-a"][-1].send(b"\r\nPRESERVE-NATIVE-READING\r\n")
        await page.wait_for_timeout(150)
        await scroll_probe("reading-after-output", following=False, reading_row=20)
        await page.click("#scroll-terminal-bottom")
        result["scrollGeometryAudit"] = await scroll_probe("restored-follow")

        # Android may evict a quiet cached xterm. Replaying the same history
        # must still restore the saved reading position instead of saving the
        # empty/intermediate buffer as the new position.
        await page.evaluate(
            """() => {
                noteTerminalUserScrollIntent();
                term.scrollToLine(20);
                syncTerminalViewportDomToBuffer();
                saveTerminalScrollPositionForSession(state.activeSessionId, { userIntent: true });
            }""",
        )
        await page.select_option("#session-switcher", "session-b")
        await page.evaluate("() => disposeTerminalSessionContext('session-a')")
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_function(
            """() => activeTerminalContext.hasLoadedOutput &&
                !activeTerminalContext.initialReplayPending &&
                !activeTerminalContext.backlogReplayActive &&
                !activeTerminalContext.outputWriteInFlight""",
        )
        await page.wait_for_timeout(500)
        await scroll_probe("evicted-reading-replay", following=False, reading_row=20)

        # Background write-in-flight during dropdown switch must still follow to bottom.
        await page.click("#scroll-terminal-top")
        await page.wait_for_function("() => term.buffer.active.viewportY === 0 && activeTerminalContext.followOutput === false")
        await page.select_option("#session-switcher", "session-b")
        await page.evaluate(
            """() => {
                const context = terminalSessionCache.get('session-a');
                const originalWrite = context.term.write.bind(context.term);
                context.term.write = (bytes, callback) => {
                    context.term.write = originalWrite;
                    originalWrite(bytes, () => {
                        window.finishBgInFlightWrite = callback;
                    });
                };
            }""",
        )
        websocket_routes["session-a"][-1].send(b"\r\nBG-IN-FLIGHT-OUTPUT\r\n")
        await page.wait_for_function("() => typeof window.finishBgInFlightWrite === 'function'")
        await page.select_option("#session-switcher", "session-a")
        await page.evaluate(
            """() => {
                window.finishBgInFlightWrite();
                delete window.finishBgInFlightWrite;
            }""",
        )
        await page.wait_for_timeout(400)
        await scroll_probe("bg-in-flight-switch-bottom", following=True)

        # Stuck xterm isUserScrolling=true must be cleared when switching back after
        # background output so subsequent live output continues following bottom.
        await page.evaluate("() => { term._core._bufferService.isUserScrolling = true; }")
        await page.select_option("#session-switcher", "session-b")
        websocket_routes["session-a"][-1].send(b"\r\nCLEAR-USER-SCROLLING-LOCK\r\n")
        await page.wait_for_timeout(200)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(300)
        assert await page.evaluate("() => term._core._bufferService.isUserScrolling") is False
        websocket_routes["session-a"][-1].send(b"\r\nPOST-UNLOCK-LIVE-OUTPUT\r\n")
        await page.wait_for_timeout(200)
        await scroll_probe("cleared-user-scrolling-lock", following=True)

        # Post-restart slow full replay (delta=false, instance changed) must preserve
        # terminal width and stay anchored at the bottom.
        cols_before_restart = await page.evaluate("() => term.cols")
        restart_probe_mode[0] = True
        await websocket_routes["session-a"][-1].close()
        await page.wait_for_function(
            """() => activeTerminalContext?.sessionId === 'session-a' &&
                activeTerminalContext.outputInstanceId === 'restart-2' &&
                !activeTerminalContext.backlogReplayActive &&
                !activeTerminalContext.outputWriteInFlight""",
            timeout=15000,
        )
        await page.wait_for_timeout(600)
        cols_after_restart = await page.evaluate("() => term.cols")
        assert cols_after_restart == cols_before_restart, (cols_before_restart, cols_after_restart)
        await scroll_probe("post-restart-slow-replay", following=True)

        # Open foreground live-output detach regression (after switchBottomGuard expires):
        # streaming chunks + programmatic viewport echo / 1-row clamping must NOT flip followOutput=false,
        # subsequent live output must keep scrolling to bottom, and switching away & back must land at bottom.
        await page.evaluate("() => { activeTerminalContext.switchBottomGuard = null; }")
        for idx in range(5):
            websocket_routes["session-a"][-1].send(f"\r\nLIVE-STREAM-GUARD-{idx}-A\r\nLIVE-STREAM-GUARD-{idx}-B\r\n".encode())
            await page.wait_for_timeout(30)
            await page.evaluate(
                """() => {
                    const vp = terminalViewportElement();
                    const rowH = terminalViewportRowHeight();
                    if (vp && rowH > 0) {
                        const buf = term.buffer.active;
                        term.scrollLines(-1);
                        vp.scrollTop = Math.max(0, (buf.baseY - 1) * rowH);
                        vp.dispatchEvent(new Event("scroll"));
                    }
                }""",
            )
            await page.wait_for_timeout(40)
        websocket_routes["session-a"][-1].send(b"\r\nFINAL-LIVE-STREAM-FOLLOW-CHECK\r\n")
        await page.wait_for_timeout(150)
        await scroll_probe("live-output-spurious-scroll-guarded", following=True)
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_timeout(80)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(200)
        await scroll_probe("live-output-switch-back-bottom", following=True)

        # Real mouse wheel UP during active live output must still detach and keep reading position.
        if not MOBILE:
            websocket_routes["session-a"][-1].send(b"\r\nBEFORE-MANUAL-WHEEL-UP\r\n")
            await page.wait_for_timeout(60)
            box = await page.locator("#terminal-host").bounding_box()
            assert box is not None
            await page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            await page.mouse.wheel(0, -360)
            await page.wait_for_timeout(120)
            detached = await page.evaluate(
                """() => ({
                    following: activeTerminalContext.followOutput,
                    viewportY: term.buffer.active.viewportY,
                    baseY: term.buffer.active.baseY,
                })""",
            )
            assert detached["following"] is False, detached
            assert detached["viewportY"] < detached["baseY"], detached
            await scroll_probe("wheel-up-during-live-output", following=False, reading_row=detached["viewportY"])
            await page.click("#scroll-terminal-bottom")
            await page.wait_for_timeout(120)
            await scroll_probe("wheel-up-restored-bottom", following=True)

            # Clicking #scroll-terminal-bottom immediately after wheel-up (within the
            # 450ms manual gesture window) must still clear userScrollGestureAt and follow bottom.
            await page.mouse.wheel(0, -360)
            await page.wait_for_timeout(40)
            await page.click("#scroll-terminal-bottom")
            await page.wait_for_timeout(120)
            await scroll_probe("wheel-up-immediate-jump-bottom", following=True)

        # Fractional DPR (Windows 125% scaling) regression:
        # 1) Single-notch wheel-up steps must never lock at bottom during live output or after switch.
        # 2) Native scrollbar drag must detach during active live output.
        # 3) Switching to a preconnected session mid-replay must keep terminal-host-replaying until replay ends.
        if not MOBILE and not ANDROID and not RECONNECT:
            dpr_context = await browser.new_context(
                viewport={"width": 1440, "height": 900},
                device_scale_factor=1.25,
            )
            dpr_page = await dpr_context.new_page()
            dpr_errors = []
            dpr_page.on("pageerror", lambda err: dpr_errors.append(str(err)))
            dpr_ws = {}
            slow_b_release = asyncio.Event()

            async def handle_dpr_ws(websocket):
                parsed = urlparse(websocket.url)
                sid = parse_qs(parsed.query).get("session_id", [""])[0]
                dpr_ws[sid] = websocket

                async def dpr_replay():
                    await asyncio.sleep(0.03)
                    websocket.send(json.dumps({"type": "terminal_backlog_replay", "action": "start"}))
                    if sid == "session-b":
                        websocket.send(b"partial-b-line-01\r\npartial-b-line-02\r\n")
                        await slow_b_release.wait()
                    lines = "\r\n".join(f"{sid}-dpr-{i:03d}" for i in range(260)) + "\r\n"
                    websocket.send(lines.encode())
                    websocket.send(json.dumps({"type": "terminal_backlog_replay", "action": "end"}))

                asyncio.create_task(dpr_replay())

            await dpr_page.route("**/*", handle_http)
            await dpr_page.route_web_socket("**/api/terminal/ws?**", handle_dpr_ws)
            try:
                await dpr_page.goto("http://webclx.test/terminal?path=demo&session=session-a")
                await dpr_page.wait_for_function(
                    """() => activeTerminalContext?.sessionId === 'session-a' &&
                        activeTerminalContext.hasLoadedOutput &&
                        !activeTerminalContext.backlogReplayActive &&
                        !activeTerminalContext.outputWriteInFlight""",
                    timeout=30000,
                )
                await dpr_page.wait_for_timeout(150)
                idle_ign = await dpr_page.evaluate(
                    "() => Boolean(term._core?.viewport?._ignoreNextScrollEvent)"
                )
                assert idle_ign is False, "fractional DPR idle settle must not leave _ignoreNextScrollEvent=true"

                # Stream live output while sending 6 single-notch wheel-up steps.
                dpr_box = await dpr_page.locator("#terminal-host").bounding_box()
                assert dpr_box is not None
                await dpr_page.mouse.move(
                    dpr_box["x"] + dpr_box["width"] / 2,
                    dpr_box["y"] + dpr_box["height"] / 2,
                )
                prev_vy = await dpr_page.evaluate("() => term.buffer.active.viewportY")
                for step in range(6):
                    dpr_ws["session-a"].send(f"\r\nDPR-LIVE-LINE-{step}-A\r\nDPR-LIVE-LINE-{step}-B\r\n".encode())
                    await dpr_page.wait_for_timeout(40)
                    await dpr_page.mouse.wheel(0, -100)
                    if step == 0:
                        await dpr_page.wait_for_function(
                            "() => activeTerminalContext.followOutput === false && term.buffer.active.viewportY < term.buffer.active.baseY",
                            timeout=5000,
                        )
                    else:
                        await dpr_page.wait_for_function(
                            "prev => term.buffer.active.viewportY < prev",
                            arg=prev_vy,
                            timeout=5000,
                        )
                    await dpr_page.wait_for_timeout(80)
                    step_state = await dpr_page.evaluate(
                        """() => ({
                            vy: term.buffer.active.viewportY,
                            baseY: term.buffer.active.baseY,
                            following: activeTerminalContext.followOutput,
                            ign: Boolean(term._core?.viewport?._ignoreNextScrollEvent),
                        })"""
                    )
                    assert step_state["vy"] < step_state["baseY"], (step, prev_vy, step_state)
                    if step > 0:
                        assert step_state["vy"] < prev_vy, (step, prev_vy, step_state)
                    assert step_state["following"] is False, (step, step_state)
                    assert step_state["ign"] is False, (step, step_state)
                    prev_vy = step_state["vy"]

                # Re-attach to bottom, then drag scrollbar upward during active live output.
                await dpr_page.click("#scroll-terminal-bottom")
                await dpr_page.wait_for_timeout(120)
                dpr_ws["session-a"].send(b"\r\nDPR-BEFORE-SCROLLBAR-DRAG\r\n")
                await dpr_page.wait_for_timeout(30)
                await dpr_page.evaluate(
                    """() => {
                        const vp = terminalViewportElement();
                        const rowH = terminalViewportRowHeight();
                        vp.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
                        vp.scrollTop = Math.round(45 * rowH);
                        vp.dispatchEvent(new Event('scroll'));
                        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
                    }"""
                )
                await dpr_page.wait_for_function(
                    "() => activeTerminalContext.followOutput === false && Math.abs(term.buffer.active.viewportY - 45) <= 2",
                    timeout=5000,
                )
                dpr_ws["session-a"].send(b"\r\nDPR-AFTER-SCROLLBAR-DRAG\r\n")
                await dpr_page.wait_for_timeout(120)
                drag_state = await dpr_page.evaluate(
                    """() => ({
                        vy: term.buffer.active.viewportY,
                        baseY: term.buffer.active.baseY,
                        following: activeTerminalContext.followOutput,
                    })"""
                )
                assert drag_state["following"] is False, drag_state
                assert abs(drag_state["vy"] - 45) <= 2, drag_state

                # Preconnect session-b and switch to it mid-replay: partial buffer must stay hidden.
                await dpr_page.evaluate("() => scheduleTerminalBackgroundPreconnect()")
                await dpr_page.wait_for_function(
                    """() => {
                        const ctx = terminalSessionCache.get('session-b');
                        return Boolean(ctx && ctx.backlogReplayActive && ctx.hasLoadedOutput);
                    }""",
                    timeout=15000,
                )
                await dpr_page.select_option("#session-switcher", "session-b")
                await dpr_page.wait_for_timeout(40)
                mid_replay_state = await dpr_page.evaluate(
                    """() => ({
                        sid: activeTerminalContext?.sessionId,
                        replaying: document.querySelector('#terminal-host')?.classList.contains('terminal-host-replaying'),
                        switching: document.querySelector('#terminal-host')?.classList.contains('terminal-host-switching'),
                        backlog: activeTerminalContext?.backlogReplayActive,
                    })"""
                )
                assert mid_replay_state["sid"] == "session-b", mid_replay_state
                assert mid_replay_state["replaying"] is True, mid_replay_state
                assert mid_replay_state["switching"] is True, mid_replay_state

                slow_b_release.set()
                await dpr_page.wait_for_function(
                    """() => activeTerminalContext?.sessionId === 'session-b' &&
                        !activeTerminalContext.backlogReplayActive &&
                        !document.querySelector('#terminal-host')?.classList.contains('terminal-host-replaying')""",
                    timeout=15000,
                )
                await dpr_page.wait_for_timeout(150)
                b_before = await dpr_page.evaluate(
                    """() => ({
                        vy: term.buffer.active.viewportY,
                        baseY: term.buffer.active.baseY,
                        ign: Boolean(term._core?.viewport?._ignoreNextScrollEvent),
                    })"""
                )
                assert b_before["vy"] == b_before["baseY"] and b_before["baseY"] > 100, b_before
                assert b_before["ign"] is False, b_before
                # First single-notch wheel-up after switch at DPR=1.25 must move upward immediately.
                await dpr_page.mouse.move(
                    dpr_box["x"] + dpr_box["width"] / 2,
                    dpr_box["y"] + dpr_box["height"] / 2,
                )
                await dpr_page.mouse.wheel(0, -100)
                await dpr_page.wait_for_function(
                    "prev => term.buffer.active.viewportY < prev && activeTerminalContext.followOutput === false",
                    arg=b_before["vy"],
                    timeout=5000,
                )
                b_after = await dpr_page.evaluate(
                    """() => ({
                        vy: term.buffer.active.viewportY,
                        baseY: term.buffer.active.baseY,
                        following: activeTerminalContext.followOutput,
                    })"""
                )
                assert b_after["vy"] < b_before["vy"], (b_before, b_after)
                assert b_after["following"] is False, b_after

                # When the page itself has vertical scroll overflow and is scrolled to the top,
                # clicking #scroll-terminal-bottom right after wheel-up must restore both the
                # terminal buffer/DOM bottom and the page bottom.
                await dpr_page.set_viewport_size({"width": 1440, "height": 580})
                await dpr_page.wait_for_timeout(200)
                await dpr_page.evaluate("() => window.scrollTo(0, 0)")
                await dpr_page.mouse.move(
                    dpr_box["x"] + dpr_box["width"] / 2,
                    min(dpr_box["y"] + dpr_box["height"] / 2, 420),
                )
                await dpr_page.mouse.wheel(0, -240)
                await dpr_page.wait_for_timeout(40)
                await dpr_page.click("#scroll-terminal-bottom")
                await dpr_page.wait_for_timeout(200)
                page_jump_state = await dpr_page.evaluate(
                    """() => {
                        const se = document.scrollingElement || document.documentElement;
                        const vp = terminalViewportElement();
                        return {
                            vy: term.buffer.active.viewportY,
                            baseY: term.buffer.active.baseY,
                            domTop: vp ? vp.scrollTop : -1,
                            domMax: vp ? vp.scrollHeight - vp.clientHeight : -1,
                            following: activeTerminalContext.followOutput,
                            winY: window.scrollY,
                            pageMax: se.scrollHeight - window.innerHeight,
                        };
                    }""",
                )
                assert page_jump_state["vy"] == page_jump_state["baseY"], page_jump_state
                assert abs(page_jump_state["domTop"] - page_jump_state["domMax"]) <= 1, page_jump_state
                assert page_jump_state["following"] is True, page_jump_state
                assert page_jump_state["pageMax"] > 0 and page_jump_state["winY"] >= page_jump_state["pageMax"] - 4, page_jump_state

                assert not dpr_errors, dpr_errors
            finally:
                await dpr_context.close()

        # Page-resume multi-deformation regression & 482c7037 review-gap coverage:
        # 1) Long-idle page resume events must not trigger repeated fit/resize/host jumps.
        # 2) Shared-grid overflow fit must not transiently clear host inline width or scrollLeft.
        # 3) Rapid A->B->A switching, cursor theme state, PTY resize dedup, delayed fonts,
        #    and steady-reconnect .xterm-screen width preservation must all hold.
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_function(
            """() => activeTerminalContext?.sessionId === 'session-b' &&
                !activeTerminalContext.backlogReplayActive &&
                !activeTerminalContext.outputWriteInFlight""",
            timeout=10000,
        )
        await page.wait_for_timeout(150)

        # (1) Page-resume events on steady foreground terminal must not deform host geometry or resize xterm.
        resume_probe = await page.evaluate(
            """() => new Promise(resolve => {
                const ctx = activeTerminalContext;
                const host = document.querySelector('#terminal-host');
                const screenEl = ctx.term.element.querySelector('.xterm-screen');
                const initialRect = host.getBoundingClientRect();
                const initialCols = ctx.term.cols;
                const initialRows = ctx.term.rows;
                let resizeCalls = 0;
                let screenWidthClears = 0;
                const originalResize = ctx.term.resize.bind(ctx.term);
                ctx.term.resize = (...args) => {
                    resizeCalls += 1;
                    return originalResize(...args);
                };
                const styleObserver = screenEl ? new MutationObserver(() => {
                    if (screenEl.style.width === '') {
                        screenWidthClears += 1;
                    }
                }) : null;
                styleObserver?.observe(screenEl, { attributes: true, attributeFilter: ['style'] });

                refreshSessionsAfterPageResume();
                document.dispatchEvent(new Event('visibilitychange'));
                window.dispatchEvent(new Event('focus'));

                let widthOscillations = 0;
                let heightOscillations = 0;
                const started = performance.now();
                const sample = () => {
                    const rect = host.getBoundingClientRect();
                    if (Math.abs(rect.width - initialRect.width) > 0.5) widthOscillations += 1;
                    if (Math.abs(rect.height - initialRect.height) > 0.5) heightOscillations += 1;
                    if (performance.now() - started < 420) {
                        requestAnimationFrame(sample);
                    } else {
                        ctx.term.resize = originalResize;
                        styleObserver?.disconnect();
                        resolve({
                            resizeCalls,
                            screenWidthClears,
                            widthOscillations,
                            heightOscillations,
                            colsSame: ctx.term.cols === initialCols,
                            rowsSame: ctx.term.rows === initialRows,
                        });
                    }
                };
                requestAnimationFrame(sample);
            })""",
        )
        assert resume_probe["resizeCalls"] == 0, resume_probe
        assert resume_probe["screenWidthClears"] == 0, resume_probe
        assert resume_probe["widthOscillations"] == 0, resume_probe
        assert resume_probe["heightOscillations"] == 0, resume_probe
        assert resume_probe["colsSame"] and resume_probe["rowsSame"], resume_probe

        # (2) Shared-grid overflow fit must not clear terminalHost.style.width or scrollLeft mid-fit.
        overflow_probe_js = """(inject) => {
                const ctx = activeTerminalContext;
                const host = document.querySelector('#terminal-host');
                const shell = document.querySelector('.terminal-scroll-shell');
                const local = terminalLocalFitSize(ctx) || { cols: ctx.term.cols, rows: ctx.term.rows };
                ctx.localTerminalFitSize = local;
                ctx.canonicalTerminalSize = { cols: local.cols + 30, rows: local.rows };
                applyTerminalCanonicalViewportLayout(ctx);
                const widthBefore = host.style.width;
                if (shell) shell.scrollLeft = 24;
                let clearedDuringFit = false;
                const observer = new MutationObserver(() => {});
                observer.observe(host, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
                const origFit = terminalLocalFitSize;
                if (inject) {
                    // Negative control: reintroduce the old mutating width-clear + forced layout.
                    terminalLocalFitSize = (c) => {
                        const w = host.style.width;
                        host.style.width = '';
                        void host.offsetWidth;
                        host.style.width = w;
                        return origFit(c);
                    };
                }
                let shellResetDuringFit = false;
                try {
                    fitTerminal();
                } finally {
                    terminalLocalFitSize = origFit;
                }
                const records = observer.takeRecords();
                observer.disconnect();
                for (const r of records) {
                    const m = /(?:^|;)\\s*width:\\s*([^;]*)/.exec(r.oldValue || '');
                    if (r.oldValue && m && host.style.width !== '' && /width:\\s*;|width:\\s*$/.test(r.oldValue)) clearedDuringFit = true;
                }
                // Any record whose recorded old value lacked a width while we had one before = cleared at some point.
                clearedDuringFit = clearedDuringFit || records.some(r => r.oldValue != null && !/(^|;)\\s*width:/.test(r.oldValue));
                shellResetDuringFit = Boolean(shell && shell.scrollLeft === 0 && shell.scrollWidth > shell.clientWidth + 4);
                const widthAfter = host.style.width;
                ctx.canonicalTerminalSize = null;
                fitTerminal();
                return { widthBefore, widthAfter, clearedDuringFit, scrollResetDuringFit: shellResetDuringFit, records: records.length };
            }"""
        overflow_fit_probe = await page.evaluate(overflow_probe_js, False)
        assert overflow_fit_probe["widthBefore"], overflow_fit_probe
        assert overflow_fit_probe["widthAfter"] == overflow_fit_probe["widthBefore"], overflow_fit_probe
        assert overflow_fit_probe["clearedDuringFit"] is False, overflow_fit_probe
        assert overflow_fit_probe["scrollResetDuringFit"] is False, overflow_fit_probe
        overflow_control = await page.evaluate(overflow_probe_js, True)
        assert overflow_control["records"] > 0 and overflow_control["clearedDuringFit"] is True, (
            "negative control must be detected",
            overflow_control,
        )

        # (3a) Cursor theme state preserved per session across cached switches.
        await page.evaluate(
            "() => { if (typeof cancelTerminalPageResumeTimers === 'function') cancelTerminalPageResumeTimers(); }"
        )
        await page.evaluate("() => setTerminalCursorHiddenForCorrection(true)")
        cursor_b = await page.evaluate(
            """() => ({
                hiddenFlag: terminalCursorCorrectionActive,
                ctxHidden: activeTerminalContext.cursorCorrectionActive,
                cursorColor: term.options.theme?.cursor,
                expectedColor: terminalThemeForCursorState(true).cursor,
            })""",
        )
        assert cursor_b["hiddenFlag"] is True and cursor_b["ctxHidden"] is True, cursor_b
        assert cursor_b["cursorColor"] == cursor_b["expectedColor"], cursor_b

        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_function("() => activeTerminalContext?.sessionId === 'session-a'")
        cursor_a = await page.evaluate(
            """() => ({
                hiddenFlag: terminalCursorCorrectionActive,
                cursorColor: term.options.theme?.cursor,
                expectedColor: terminalThemeForCursorState(false).cursor,
            })""",
        )
        assert cursor_a["hiddenFlag"] is False, cursor_a
        assert cursor_a["cursorColor"] == cursor_a["expectedColor"], cursor_a

        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_function("() => activeTerminalContext?.sessionId === 'session-b'")
        cursor_b_restored = await page.evaluate(
            """() => ({
                hiddenFlag: terminalCursorCorrectionActive,
                cursorColor: term.options.theme?.cursor,
                expectedColor: terminalThemeForCursorState(true).cursor,
            })""",
        )
        assert cursor_b_restored["hiddenFlag"] is True, cursor_b_restored
        assert cursor_b_restored["cursorColor"] == cursor_b_restored["expectedColor"], cursor_b_restored
        await page.evaluate("() => setTerminalCursorHiddenForCorrection(false)")

        # (3b) Rapid A->B->A switch race + PTY resize deduplication on cached switch.
        def count_resize_msgs(sid):
            return sum(
                1
                for msg in websocket_messages.get(sid, [])
                if isinstance(msg, str) and json.loads(msg).get("type") == "resize"
            )

        b_resizes_before = count_resize_msgs("session-b")
        await page.evaluate(
            """() => {
                const ctxB = terminalSessionCache.get('session-b');
                ctxB.term.element.dataset.outputRefreshCalls = '0';
            }""",
        )
        await page.select_option("#session-switcher", "session-a")
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_timeout(260)
        aba_state = await page.evaluate(
            """() => ({
                activeId: activeTerminalContext?.sessionId,
                aHidden: Boolean(terminalSessionCache.get('session-a')?.term?.element?.hidden),
                bHidden: Boolean(terminalSessionCache.get('session-b')?.term?.element?.hidden),
                bRefreshes: Number(
                    terminalSessionCache.get('session-b')?.term?.element?.dataset?.outputRefreshCalls || '0'
                ),
            })""",
        )
        assert aba_state["activeId"] == "session-b", aba_state
        assert aba_state["aHidden"] is True and aba_state["bHidden"] is False, aba_state
        assert aba_state["bRefreshes"] <= 2, aba_state
        assert count_resize_msgs("session-b") == b_resizes_before, (
            b_resizes_before,
            count_resize_msgs("session-b"),
        )

        # (3c) Delayed document.fonts.ready: OLD callbacks (A→B and A→B→A) must not fit/resize/refresh.
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_function("() => activeTerminalContext?.sessionId === 'session-b'")
        await page.wait_for_timeout(120)
        a_resizes_before_fonts = count_resize_msgs("session-a")
        await page.evaluate(
            """() => {
                window.__fontQueue = [];
                window.__fitLog = [];
                window.__origEnsureFontsReady = ensureFontsReady;
                window.__origFitTerminal = fitTerminal;
                ensureFontsReady = () => new Promise(resolve => {
                    window.__fontQueue.push({
                        sessionId: activeTerminalContext?.sessionId,
                        resolve,
                    });
                });
                fitTerminal = function(opts) {
                    window.__fitLog.push({ sessionId: activeTerminalContext?.sessionId, t: performance.now() });
                    return window.__origFitTerminal.call(this, opts);
                };
            }""",
        )
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(40)
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_timeout(40)
        await page.select_option("#session-switcher", "session-a")
        await page.wait_for_timeout(40)
        released = await page.evaluate(
            """async () => {
                const queue = window.__fontQueue.slice();
                const activeId = activeTerminalContext?.sessionId;
                // Release every queued resolver, OLDEST first; only the newest visit may fit.
                const beforeFit = window.__fitLog.length;
                const perCall = [];
                for (const entry of queue) {
                    const fitsBefore = window.__fitLog.length;
                    entry.resolve();
                    await new Promise(r => setTimeout(r, 30));
                    perCall.push({ sessionId: entry.sessionId, fits: window.__fitLog.length - fitsBefore });
                }
                ensureFontsReady = window.__origEnsureFontsReady;
                fitTerminal = window.__origFitTerminal;
                return { queued: queue.length, activeId, perCall, beforeFit };
            }""",
        )
        await page.wait_for_timeout(180)
        assert released["queued"] >= 2, released
        assert released["activeId"] == "session-a", released
        # all but the newest queued resolver belong to stale visits and must not fit
        assert all(c["fits"] == 0 for c in released["perCall"][:-1]), released
        assert count_resize_msgs("session-a") == a_resizes_before_fonts, (
            a_resizes_before_fonts,
            count_resize_msgs("session-a"),
            released,
        )

        # (3d) Steady reconnect preserves .xterm-screen inline width until replacement fit runs.
        await page.select_option("#session-switcher", "session-b")
        await page.wait_for_function("() => activeTerminalContext?.sessionId === 'session-b'")
        await page.wait_for_timeout(150)
        if RECONNECT:
            b_routes_before = len(websocket_routes["session-b"])
            await page.evaluate(
                """() => {
                    const screenEl = activeTerminalContext.term.element.querySelector('.xterm-screen');
                    window.__reconnectScreenWidthCleared = false;
                    window.__reconnectWidthObserver = new MutationObserver(() => {
                        if (screenEl.style.width === '') {
                            window.__reconnectScreenWidthCleared = true;
                        }
                    });
                    if (screenEl) {
                        window.__reconnectWidthObserver.observe(screenEl, {
                            attributes: true,
                            attributeFilter: ['style'],
                        });
                    }
                }""",
            )
            await websocket_routes["session-b"][-1].close()
            await page.evaluate("() => resumeTerminalReconnects()")
            reconnect_b_deadline = time.monotonic() + 5
            while len(websocket_routes["session-b"]) <= b_routes_before and time.monotonic() < reconnect_b_deadline:
                await asyncio.sleep(0.05)
            assert len(websocket_routes["session-b"]) > b_routes_before, websocket_routes["session-b"]
            await page.wait_for_function(
                """() => activeTerminalContext?.sessionId === 'session-b' &&
                    isTerminalConnected() &&
                    !activeTerminalContext.backlogReplayActive &&
                    !activeTerminalContext.outputWriteInFlight""",
                timeout=10000,
            )
            await page.wait_for_timeout(150)
            cleared_on_reconnect = await page.evaluate(
                """() => {
                    window.__reconnectWidthObserver?.disconnect();
                    const res = Boolean(window.__reconnectScreenWidthCleared);
                    delete window.__reconnectWidthObserver;
                    delete window.__reconnectScreenWidthCleared;
                    return res;
                }""",
            )
            assert cleared_on_reconnect is False, "steady reconnect cleared .xterm-screen.style.width"

        assert not page_errors, page_errors
        if MOBILE:
            # The unchanged bundled xterm registers touchstart as passive but
            # calls cancel() with cancelEvents enabled. Account for that exact
            # upstream warning without accepting other browser errors.
            expected_warning = (
                "Unable to preventDefault inside passive event listener invocation. @ "
                "{'url': 'http://webclx.test/assets/vendor/xterm.js?v=20260923scroll1', "
                "'lineNumber': 0, 'columnNumber': 0}"
            )
            assert console_errors == [expected_warning], console_errors
            result["knownXtermTouchWarning"] = True
        else:
            assert not console_errors, console_errors

        screenshot_path = (
            "/tmp/webclx-terminal-cache-mobile.png"
            if MOBILE
            else "/tmp/webclx-terminal-cache-desktop.png"
        )
        await page.screenshot(path=screenshot_path, full_page=True)

    result["repaintMs"] = retained_repaint_ms if RECONNECT else repaint_ms
    if RECONNECT:
        result["replayCommitMs"] = repaint_ms
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    asyncio.run(main())
