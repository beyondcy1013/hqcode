#!/usr/bin/env python3
"""Multi-dimensional frontend & terminal performance profiler (Track D).

Supports both:
  1. Full authenticated live-WS mode when `--storage-state` or
     `WEBCLX_TEST_STORAGE_STATE` is provided; and
  2. Sanctioned local mode (`X-WebClx-Local-Token` for HTTP `/api/*` and live
     `/assets/*` bundles + local WS harness in Playwright for browser interaction)
     with explicit `metric_scope` labeling and zero auth bypass.
"""

import argparse
import asyncio
import json
import os
import secrets
import statistics
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BASE_URL = os.environ.get("WEBCLX_TEST_BASE_URL", "http://127.0.0.1:11111").rstrip("/")
DEFAULT_CHROMIUM = os.environ.get(
    "WEBCLX_TEST_CHROMIUM",
    "/opt/google/chrome/chrome"
    if Path("/opt/google/chrome/chrome").is_file()
    else "/home/third_party/browser-tools/bin/chromium",
)
TOKEN_PATH = Path("/home/bin/webclx/.webclx-local-api-token")
OWNER_PREFIX = "perf-profile-fixture"
DEFAULT_CLEANUP_RETRY_DELAY = 6.0


def pct(values, fraction):
    ordered = sorted(float(v) for v in values)
    if not ordered:
        return None
    idx = min(len(ordered) - 1, int((len(ordered) - 1) * fraction))
    return round(ordered[idx], 2)


def summarize(values, failures=0, total=None):
    total = len(values) + failures if total is None else total
    return {
        "samples": total,
        "valid": len(values),
        "failures": failures,
        "failure_rate": round(failures / total, 4) if total else 0.0,
        "p50_ms": pct(values, 0.50),
        "p95_ms": pct(values, 0.95),
        "max_ms": round(max(values), 2) if values else None,
        "mean_ms": round(statistics.mean(values), 2) if values else None,
    }


def api_call(base_url, token, method, path, body=None, headers=None):
    req_headers = {"X-WebClx-Local-Token": token}
    data = None
    if body is not None:
        req_headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=req_headers, method=method)
    t0 = time.monotonic()
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read()
        elapsed_ms = round((time.monotonic() - t0) * 1000, 2)
        return resp.status, elapsed_ms, (json.loads(raw.decode("utf-8")) if raw else {})


def cleanup_created_sessions(base_url, token, session_ids, source, retry_delay=None):
    delay = DEFAULT_CLEANUP_RETRY_DELAY if retry_delay is None else retry_delay
    failures = []
    for sid in session_ids:
        last_err = None
        for attempt in range(5):
            try:
                api_call(
                    base_url,
                    token,
                    "DELETE",
                    f"/api/terminal/sessions/{sid}",
                    headers={
                        "X-WebClx-Confirm-Session": sid,
                        "X-WebClx-Delete-Source": source,
                    },
                )
                last_err = None
                break
            except urllib.error.HTTPError as err:
                if err.code == 404:
                    last_err = None
                    break
                last_err = err
                if err.code == 429 and attempt < 4:
                    if delay > 0:
                        time.sleep(delay)
                    continue
                break
            except Exception as err:
                last_err = err
                break
        if last_err is not None:
            failures.append((sid, repr(last_err)))
    return failures


def cleanup_or_report_sessions(base_url, token, session_ids, source, primary_exc=None, retry_delay=None):
    failures = cleanup_created_sessions(base_url, token, session_ids, source, retry_delay=retry_delay)
    if not failures:
        return
    detail = "; ".join(f"{sid}: {err}" for sid, err in failures)
    msg = f"cleanup failed for {source}: {detail}"
    if primary_exc is None:
        raise RuntimeError(msg)
    if hasattr(primary_exc, "add_note"):
        primary_exc.add_note(msg)
    print(f"[cleanup-error] {msg}", file=sys.stderr)


async def close_context_safely(ctx, label, primary_exc=None):
    if ctx is None:
        return None
    try:
        await ctx.close()
        return None
    except BaseException as close_err:
        msg = f"{label} close failed: {close_err!r}"
        if primary_exc is not None:
            if hasattr(primary_exc, "add_note"):
                primary_exc.add_note(msg)
            print(f"[close-error] {msg}", file=sys.stderr)
            return None
        return close_err


def check_fixture_residue(base_url, token, owner_prefix=OWNER_PREFIX):
    _, _, final_list = api_call(base_url, token, "GET", "/api/terminal/sessions?all=true")
    return [
        s["id"]
        for s in final_list.get("sessions", [])
        if str(s.get("owner_key") or "").startswith(owner_prefix)
    ]


def attach_api_request_logger(page, api_log):
    def on_request(req):
        try:
            u = urlparse(req.url)
        except Exception:
            return
        if u.path.startswith("/api/"):
            api_log.append((time.monotonic(), u.path))

    page.on("request", on_request)
    return on_request


def measure_live_http_assets(base_url, token):
    """Measure direct HTTP transfer & Brotli bundle sizes from running server."""
    targets = [
        "/assets/bundle/terminal.bundle.js",
        "/assets/bundle/terminal.bundle.css",
        "/assets/bundle/index.bundle.js",
        "/assets/bundle/index.bundle.css",
        "/assets/theme-init.js",
    ]
    out = {}
    for asset_path in targets:
        timings = []
        last_meta = {}
        for _ in range(3):
            t0 = time.monotonic()
            req = urllib.request.Request(
                f"{base_url}{asset_path}",
                headers={"X-WebClx-Local-Token": token, "Accept-Encoding": "br, gzip"},
            )
            try:
                with urllib.request.urlopen(req, timeout=20) as resp:
                    ttfb_ms = round((time.monotonic() - t0) * 1000, 2)
                    raw_len = len(resp.read())
                    total_ms = round((time.monotonic() - t0) * 1000, 2)
                    timings.append(total_ms)
                    last_meta = {
                        "status": resp.status,
                        "ttfb_ms": ttfb_ms,
                        "transfer_bytes": raw_len,
                        "content_encoding": resp.headers.get("Content-Encoding", "identity"),
                        "cache_control": resp.headers.get("Cache-Control", ""),
                    }
            except urllib.error.HTTPError as e:
                last_meta = {"status": e.code, "error": str(e)}
        out[asset_path] = {
            **last_meta,
            "fetch_ms": summarize(timings),
        }
    return out


def measure_live_backend_session_api(base_url, token, samples=10):
    """Measure live server create / input / list / delete latency safely within delete rate limits."""
    _, _, settings = api_call(base_url, token, "GET", "/api/settings")
    workspace = settings.get("workspace_dir") or "/home/codes"
    create_ms, input_ms, list_ms, delete_ms = [], [], [], []
    create_failures = input_failures = list_failures = delete_failures = 0
    created_ids = []

    def delete_with_backoff(sid):
        for attempt in range(5):
            try:
                _, dt_d, _ = api_call(
                    base_url,
                    token,
                    "DELETE",
                    f"/api/terminal/sessions/{sid}",
                    headers={
                        "X-WebClx-Confirm-Session": sid,
                        "X-WebClx-Delete-Source": "terminal-performance-profile",
                    },
                )
                return dt_d
            except urllib.error.HTTPError as err:
                if err.code == 429 and attempt < 4:
                    time.sleep(6)
                    continue
                raise

    try:
        # 1) Create a primary session and measure `samples` input + list round-trips on it.
        owner0 = f"{OWNER_PREFIX}-{secrets.token_hex(5)}-main"
        try:
            _, dt_c, sess0 = api_call(
                base_url,
                token,
                "POST",
                "/api/terminal/sessions",
                {"path": workspace, "origin": "normal", "owner_key": owner0},
            )
            main_sid = sess0["id"]
            created_ids.append(main_sid)
            create_ms.append(dt_c)
        except Exception:
            main_sid = None
            create_failures += 1

        if main_sid:
            for _ in range(samples):
                try:
                    _, dt_i, _ = api_call(
                        base_url,
                        token,
                        "POST",
                        f"/api/terminal/sessions/{main_sid}/input",
                        {"data": "printf 'ok\\n'\r"},
                    )
                    input_ms.append(dt_i)
                except Exception:
                    input_failures += 1
                try:
                    _, dt_l, _ = api_call(base_url, token, "GET", "/api/terminal/sessions?all=true")
                    list_ms.append(dt_l)
                except Exception:
                    list_failures += 1
            try:
                dt_d = delete_with_backoff(main_sid)
                delete_ms.append(dt_d)
                created_ids.remove(main_sid)
            except Exception:
                delete_failures += 1

        # 2) Measure up to 3 additional create/delete cycles (staying under the 5/window delete cap).
        for i in range(min(3, max(1, samples - 1))):
            owner = f"{OWNER_PREFIX}-{secrets.token_hex(5)}-{i}"
            sid = None
            try:
                _, dt_c, sess = api_call(
                    base_url,
                    token,
                    "POST",
                    "/api/terminal/sessions",
                    {"path": workspace, "origin": "normal", "owner_key": owner},
                )
                sid = sess["id"]
                created_ids.append(sid)
                create_ms.append(dt_c)
            except Exception:
                create_failures += 1
                continue
            try:
                dt_d = delete_with_backoff(sid)
                delete_ms.append(dt_d)
                created_ids.remove(sid)
            except Exception:
                delete_failures += 1
    finally:
        for sid in list(created_ids):
            try:
                delete_with_backoff(sid)
            except Exception:
                pass

    residue = check_fixture_residue(base_url, token)
    return {
        "metric_scope": "live_backend_http_api",
        "create_session_ms": summarize(create_ms, create_failures),
        "send_input_ms": summarize(input_ms, input_failures),
        "list_sessions_ms": summarize(list_ms, list_failures),
        "delete_session_ms": summarize(delete_ms, delete_failures),
        "cleanup_residue": residue,
    }


def install_sanctioned_routes(page, base_url, token, mock_sessions, api_log=None, ws_sockets=None):
    """Serve static HTML cleanly while letting /assets/* hit live server and mocking WS."""
    ws_sockets = ws_sockets if ws_sockets is not None else []

    async def handle_route(r):
        u = urlparse(r.request.url)
        if u.hostname not in ("127.0.0.1", "localhost"):
            await r.abort()
            return
        if u.path in ("/", "/workspace", "/llm_api", "/settings"):
            await r.fulfill(content_type="text/html", body=(ROOT / "static/index.html").read_bytes())
            return
        if u.path == "/terminal":
            await r.fulfill(content_type="text/html", body=(ROOT / "static/terminal.html").read_bytes())
            return
        if u.path.startswith("/api/"):
            if api_log is not None:
                api_log.append((time.monotonic(), u.path))
            if u.path == "/api/auth/session":
                await r.fulfill(json={"authenticated": True, "user": "perf-profile", "role": "admin"})
                return
            if u.path == "/api/terminal/sessions":
                await r.fulfill(
                    json={"path": "tools/webClx", "display_path": "/tools/webClx", "sessions": mock_sessions}
                )
                return
            if u.path == "/api/settings":
                await r.fulfill(
                    json={"workspace_dir": "/home/codes", "desktop_terminal_soft_keyboard_enabled": False}
                )
                return
            if u.path == "/api/terminal/resume-archives":
                await r.fulfill(json={"archives": []})
                return
            if u.path in ("/api/terminal/scheduled-inputs", "/api/terminal/auto-continue-tasks"):
                await r.fulfill(json={"tasks": []})
                return
            if u.path == "/api/build/compile/status":
                await r.fulfill(json={"runs": [], "pending_requests": []})
                return
            if u.path == "/api/agy/tasks/status":
                await r.fulfill(json={"ok": True, "quoting_ids": []})
                return
            await r.continue_(headers={**r.request.headers, "X-WebClx-Local-Token": token})
            return
        # Static /assets/* hit the running server directly to measure live HTTP asset delivery.
        await r.continue_()

    async def handle_ws(ws):
        ws_sockets.append(ws)
        sid = "unknown"
        if "session=" in ws.url:
            sid = ws.url.split("session=")[1].split("&")[0]
        ws.send(f"ready:{sid}\r\n".encode("utf-8"))

        def on_msg(msg):
            if isinstance(msg, (bytes, bytearray)):
                ws.send(bytes(msg))
                return
            if isinstance(msg, str):
                if msg.startswith("{"):
                    try:
                        payload = json.loads(msg)
                        if payload.get("type") == "input" and payload.get("data"):
                            ws.send(str(payload["data"]).encode("utf-8"))
                    except Exception:
                        pass
                else:
                    ws.send(msg.encode("utf-8"))

        ws.on_message(on_msg)

    return page.route("**/*", handle_route), page.route_web_socket("**/api/terminal/ws?**", handle_ws)


async def inject_perf_observers(page):
    await page.add_init_script(
        """(() => {
          window.__perfMetrics = { initialized: true, fcp: null, lcp: null, longTasks: [] };
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (entry.name === 'first-contentful-paint') {
                  window.__perfMetrics.fcp = entry.startTime;
                }
              }
            }).observe({ type: 'paint', buffered: true });
          } catch {}
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                window.__perfMetrics.lcp = entry.startTime;
              }
            }).observe({ type: 'largest-contentful-paint', buffered: true });
          } catch {}
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                window.__perfMetrics.longTasks.push({
                  duration: entry.duration,
                  startTime: entry.startTime,
                  name: entry.name || 'self',
                });
              }
            }).observe({ type: 'longtask', buffered: true });
          } catch {}
        })();"""
    )


async def collect_page_load(browser, base_url, token, storage_state, path_url, cold=True, runs=3, workspace="/home/codes"):
    records = []
    sessions = []
    real_created_ids = []
    ctx = None
    primary_exc = None

    try:
        if storage_state:
            _, _, sess = api_call(
                base_url,
                token,
                "POST",
                "/api/terminal/sessions",
                {"path": workspace, "origin": "normal", "owner_key": f"{OWNER_PREFIX}-load-{secrets.token_hex(4)}"},
            )
            real_created_ids.append(sess["id"])
            target_url = f"/terminal?session={real_created_ids[0]}" if "/terminal" in path_url else path_url
        else:
            sessions = [
                {"id": "s_perf_1", "name": "perf-1", "path": "tools/webClx", "display_path": "/tools/webClx", "idle": False, "connected": True, "created_at": 1, "last_opened_at": 100}
            ]
            target_url = path_url

        if not cold:
            ctx_kwargs = {"viewport": {"width": 1440, "height": 900}}
            if storage_state:
                ctx_kwargs["storage_state"] = storage_state
            ctx = await browser.new_context(**ctx_kwargs)

        for _ in range(runs):
            local_ctx = ctx
            if cold:
                ctx_kwargs = {"viewport": {"width": 1440, "height": 900}}
                if storage_state:
                    ctx_kwargs["storage_state"] = storage_state
                local_ctx = await browser.new_context(**ctx_kwargs)
            iter_exc = None
            try:
                page = await local_ctx.new_page()
                await inject_perf_observers(page)
                cdp = await local_ctx.new_cdp_session(page)
                await cdp.send("Performance.enable")
                if not storage_state:
                    r1, r2 = install_sanctioned_routes(page, base_url, token, sessions)
                    await r1
                    await r2

                t0 = time.monotonic()
                await page.goto(f"{base_url}{target_url}", wait_until="load")
                if "/terminal" in path_url:
                    await page.wait_for_function("typeof state !== 'undefined' && Boolean(activeTerminalContext?.term)", timeout=15000)
                await page.wait_for_timeout(150)
                wall_ms = round((time.monotonic() - t0) * 1000, 2)

                nav = await page.evaluate(
                    """() => {
                      const pm = window.__perfMetrics;
                      if (!pm || !pm.initialized) {
                        throw new Error('performance observers were not initialized on page');
                      }
                      const n = performance.getEntriesByType('navigation')[0];
                      const res = performance.getEntriesByType('resource');
                      const transfer = res.reduce((acc, x) => acc + (x.transferSize || 0), 0);
                      const decoded = res.reduce((acc, x) => acc + (x.decodedBodySize || 0), 0);
                      const fcpEntry = performance.getEntriesByName('first-contentful-paint')[0];
                      return {
                        ttfb: n ? (n.responseStart - n.requestStart) : 0,
                        dcl: n ? n.domContentLoadedEventEnd : 0,
                        load: n ? n.loadEventEnd : 0,
                        fcp: pm.fcp ?? (fcpEntry ? fcpEntry.startTime : null),
                        lcp: pm.lcp ?? null,
                        longTaskCount: pm.longTasks.length,
                        longTaskMs: pm.longTasks.reduce((a, b) => a + b.duration, 0),
                        resourceCount: res.length,
                        transferBytes: transfer,
                        decodedBytes: decoded,
                        url: window.location.href,
                      };
                    }"""
                )
                cdp_raw = await cdp.send("Performance.getMetrics")
                cdp_map = {m["name"]: m["value"] for m in cdp_raw.get("metrics", [])}
                nav["wallMs"] = wall_ms
                nav["scriptDurationMs"] = round(cdp_map.get("ScriptDuration", 0) * 1000, 2)
                nav["jsHeapMb"] = round(cdp_map.get("JSHeapUsedSize", 0) / (1024 * 1024), 2)
                nav["domNodes"] = int(cdp_map.get("Nodes", 0))
                records.append(nav)
                await page.close()
            except BaseException as exc:
                iter_exc = exc
                raise
            finally:
                if cold and local_ctx is not None:
                    close_err = await close_context_safely(local_ctx, "cold context", primary_exc=iter_exc)
                    if iter_exc is None and close_err is not None:
                        raise close_err
    except BaseException as exc:
        primary_exc = exc
        raise
    finally:
        close_err = await close_context_safely(ctx, "warm context", primary_exc=primary_exc)
        effective_exc = primary_exc or close_err
        cleanup_or_report_sessions(
            base_url, token, real_created_ids, "terminal-performance-profile-load", primary_exc=effective_exc
        )
        if primary_exc is None and close_err is not None:
            raise close_err

    return {
        "cache": "cold" if cold else "warm",
        "path": path_url,
        "metric_scope": "authenticated_live" if storage_state else "live_assets_with_sanctioned_html_route",
        "wall_ms": summarize([r["wallMs"] for r in records]),
        "ttfb_ms": summarize([r["ttfb"] for r in records]),
        "fcp_ms": summarize([r["fcp"] for r in records if r["fcp"] is not None]),
        "lcp_ms": summarize([r["lcp"] for r in records if r["lcp"] is not None]),
        "dom_content_loaded_ms": summarize([r["dcl"] for r in records]),
        "load_ms": summarize([r["load"] for r in records]),
        "script_duration_ms": summarize([r["scriptDurationMs"] for r in records]),
        "long_task_total_ms": summarize([r["longTaskMs"] for r in records]),
        "long_task_count_mean": round(statistics.mean([r["longTaskCount"] for r in records]), 1),
        "transfer_bytes": records[-1]["transferBytes"],
        "decoded_bytes": records[-1]["decodedBytes"],
        "resource_count": records[-1]["resourceCount"],
        "js_heap_mb_mean": round(statistics.mean([r["jsHeapMb"] for r in records]), 2),
        "dom_nodes_mean": int(statistics.mean([r["domNodes"] for r in records])),
    }


async def collect_terminal_interaction_and_scaling(browser, base_url, token, storage_state, samples=10, workspace="/home/codes"):
    real_created_ids = []
    ctx = None
    api_log = []
    ws_sockets = []
    primary_exc = None

    try:
        if storage_state:
            sessions = []
            for i in range(1, 11):
                _, _, sess = api_call(
                    base_url,
                    token,
                    "POST",
                    "/api/terminal/sessions",
                    {"path": workspace, "origin": "normal", "owner_key": f"{OWNER_PREFIX}-scale-{secrets.token_hex(4)}-{i}"},
                )
                real_created_ids.append(sess["id"])
                sessions.append(sess)
            session_ids = [s["id"] for s in sessions]
            start_url = f"{base_url}/terminal?session={session_ids[0]}"
        else:
            sessions = [
                {"id": f"s_scale_{i}", "name": f"perf-{i}", "path": "tools/webClx", "display_path": "/tools/webClx", "idle": False, "connected": True, "created_at": i, "last_opened_at": 100 - i}
                for i in range(1, 11)
            ]
            session_ids = [s["id"] for s in sessions]
            start_url = f"{base_url}/terminal?path=tools%2FwebClx&session={session_ids[0]}"

        ctx_kwargs = {"viewport": {"width": 1440, "height": 900}}
        if storage_state:
            ctx_kwargs["storage_state"] = storage_state
        ctx = await browser.new_context(**ctx_kwargs)
        page = await ctx.new_page()
        cdp = await ctx.new_cdp_session(page)
        await cdp.send("Performance.enable")
        attach_api_request_logger(page, api_log)
        if not storage_state:
            r1, r2 = install_sanctioned_routes(page, base_url, token, sessions, api_log=None, ws_sockets=ws_sockets)
            await r1
            await r2

        t_first = time.monotonic()
        await page.goto(start_url, wait_until="domcontentloaded")
        await page.wait_for_function("() => typeof activeTerminalContext !== 'undefined' && activeTerminalContext?.socket?.readyState === WebSocket.OPEN && activeTerminalContext?.term?.cols > 0", timeout=15000)
        first_connect_ms = round((time.monotonic() - t_first) * 1000, 2)

        async def switch_to(sid):
            t0 = time.monotonic()
            await page.select_option("#session-switcher", sid)
            await page.wait_for_function(
                "(id) => activeTerminalContext?.sessionId === id && activeTerminalContext?.socket?.readyState === WebSocket.OPEN && activeTerminalContext?.hasLoadedOutput",
                arg=sid,
                timeout=10000,
            )
            return round((time.monotonic() - t0) * 1000, 2)

        # Warm up 2 terminals so switch measures cached path
        await switch_to(session_ids[1])
        cached_switch_ms = []
        for i in range(samples):
            target = session_ids[0] if i % 2 == 0 else session_ids[1]
            cached_switch_ms.append(await switch_to(target))

        # Key-to-echo latency on active xterm
        key_echo_ms = []
        await page.evaluate(
            "() => { if (typeof focusTerminalForDirectInput === 'function') focusTerminalForDirectInput(); else activeTerminalContext?.term?.focus?.(); }"
        )
        for i in range(samples):
            ch = chr(ord("a") + (i % 26))
            before_state = await page.evaluate(
                "() => { const b = activeTerminalContext.term.buffer.active; return { x: b.cursorX, line: b.getLine(b.baseY + b.cursorY)?.translateToString(true) || '' }; }"
            )
            t_k = time.monotonic()
            await page.keyboard.type(ch)
            await page.wait_for_function(
                "({prev}) => { const b = activeTerminalContext.term.buffer.active; const line = b.getLine(b.baseY + b.cursorY)?.translateToString(true) || ''; return b.cursorX !== prev.x || line !== prev.line; }",
                arg={"prev": before_state},
                timeout=5000,
            )
            key_echo_ms.append(round((time.monotonic() - t_k) * 1000, 2))

        # WebSocket reconnect latency via WebClxDiagnostics
        reconnect_ms = []
        for _ in range(3):
            t_r = time.monotonic()
            await page.evaluate("() => window.WebClxDiagnostics?.forceReconnectActiveTerminal?.()")
            await page.wait_for_function(
                "() => activeTerminalContext?.socket?.readyState === WebSocket.OPEN",
                timeout=10000,
            )
            reconnect_ms.append(round((time.monotonic() - t_r) * 1000, 2))

        # Scaling tiers: 1, 5, 10 terminals
        scaling = {}
        for tier in (1, 5, 10):
            if tier > 1:
                for i in range(tier):
                    await switch_to(session_ids[i])
            tier_switches = [await switch_to(session_ids[i % tier]) for i in range(3)]
            metrics_raw = await cdp.send("Performance.getMetrics")
            m = {item["name"]: item["value"] for item in metrics_raw.get("metrics", [])}
            ctx_count = await page.evaluate(
                """() => {
                  let count = 0;
                  if (typeof forEachTerminalSessionContext === 'function') {
                    forEachTerminalSessionContext(() => { count += 1; });
                    return count;
                  }
                  if (typeof terminalContexts !== 'undefined' && typeof terminalContexts.size === 'number') {
                    return terminalContexts.size;
                  }
                  return activeTerminalContext ? 1 : 0;
                }"""
            )
            scaling[str(tier)] = {
                "cached_contexts": ctx_count,
                "js_heap_used_mb": round(m.get("JSHeapUsedSize", 0) / (1024 * 1024), 2),
                "dom_nodes": int(m.get("Nodes", 0)),
                "event_listeners": int(m.get("JSEventListeners", 0)),
                "switch_ms": summarize(tier_switches),
            }

        # Background idle visibility measurement (15s visible vs 15s hidden)
        api_log.clear()
        await page.wait_for_timeout(15000)
        visible_reqs = list(api_log)

        await cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": False})
        await page.evaluate(
            """() => {
              Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
              Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
              document.dispatchEvent(new Event('visibilitychange'));
            }"""
        )
        api_log.clear()
        await page.wait_for_timeout(15000)
        hidden_reqs = list(api_log)

        def count_by_path(items):
            counts = {}
            for _, p in items:
                counts[p] = counts.get(p, 0) + 1
            return counts

        return {
            "metric_scope": "authenticated_live" if storage_state else "browser_local_ws_harness",
            "first_connection_ms": first_connect_ms,
            "cached_switch_ms": summarize(cached_switch_ms),
            "key_to_echo_ms": summarize(key_echo_ms),
            "ws_reconnect_ms": summarize(reconnect_ms),
            "scaling_tiers": scaling,
            "background_idle_15s": {
                "visible_request_count": len(visible_reqs),
                "visible_by_endpoint": count_by_path(visible_reqs),
                "hidden_request_count": len(hidden_reqs),
                "hidden_by_endpoint": count_by_path(hidden_reqs),
            },
        }
    except BaseException as exc:
        primary_exc = exc
        raise
    finally:
        close_err = await close_context_safely(ctx, "scale context", primary_exc=primary_exc)
        effective_exc = primary_exc or close_err
        cleanup_or_report_sessions(
            base_url, token, real_created_ids, "terminal-performance-profile-scale", primary_exc=effective_exc
        )
        if primary_exc is None and close_err is not None:
            raise close_err


async def main_async(args):
    token = TOKEN_PATH.read_text(encoding="utf-8").strip()
    storage_state = args.storage_state or os.environ.get("WEBCLX_TEST_STORAGE_STATE", "")

    live_assets = measure_live_http_assets(args.base_url, token)
    live_backend_api = measure_live_backend_session_api(args.base_url, token, samples=args.samples)
    _, _, settings = api_call(args.base_url, token, "GET", "/api/settings")
    workspace = settings.get("workspace_dir") or "/home/codes"

    final_cleanup_residue = []
    primary_exc = None
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(
                executable_path=args.chromium,
                headless=True,
                args=["--no-sandbox"],
            )
            try:
                page_loads = {
                    "terminal_cold": await collect_page_load(browser, args.base_url, token, storage_state, "/terminal?path=tools%2FwebClx&session=s_perf_1", cold=True, runs=3, workspace=workspace),
                    "terminal_warm": await collect_page_load(browser, args.base_url, token, storage_state, "/terminal?path=tools%2FwebClx&session=s_perf_1", cold=False, runs=3, workspace=workspace),
                    "llm_api_cold": await collect_page_load(browser, args.base_url, token, storage_state, "/llm_api", cold=True, runs=3, workspace=workspace),
                    "llm_api_warm": await collect_page_load(browser, args.base_url, token, storage_state, "/llm_api", cold=False, runs=3, workspace=workspace),
                }
                interaction_and_scaling = await collect_terminal_interaction_and_scaling(
                    browser, args.base_url, token, storage_state, samples=args.samples, workspace=workspace
                )
            except BaseException as exc:
                primary_exc = exc
                raise
            finally:
                close_err = await close_context_safely(browser, "browser", primary_exc=primary_exc)
                if primary_exc is None and close_err is not None:
                    primary_exc = close_err
                    raise close_err
    except BaseException as exc:
        if primary_exc is None:
            primary_exc = exc
        raise
    finally:
        try:
            final_cleanup_residue = check_fixture_residue(args.base_url, token)
        except BaseException as residue_err:
            if primary_exc is not None:
                msg = f"post-browser residue check failed: {residue_err!r}"
                if hasattr(primary_exc, "add_note"):
                    primary_exc.add_note(msg)
                print(f"[residue-check-error] {msg}", file=sys.stderr)
            else:
                raise
        else:
            if primary_exc is not None and final_cleanup_residue:
                msg = f"post-browser fixture residue remained: {final_cleanup_residue}"
                if hasattr(primary_exc, "add_note"):
                    primary_exc.add_note(msg)
                print(f"[residue-error] {msg}", file=sys.stderr)
    report = {
        "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "base_url": args.base_url,
        "authenticated_storage_state": bool(storage_state),
        "cleanup_residue": final_cleanup_residue,
        "live_assets": live_assets,
        "live_backend_api": live_backend_api,
        "page_loads": page_loads,
        "interaction_and_scaling": interaction_and_scaling,
    }
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2, ensure_ascii=False))
    assert not live_backend_api["cleanup_residue"], f"fixture residue remained: {live_backend_api['cleanup_residue']}"
    assert not final_cleanup_residue, f"post-browser fixture residue remained: {final_cleanup_residue}"


def main():
    parser = argparse.ArgumentParser(description="webClx multi-dimensional performance profiler")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--chromium", default=DEFAULT_CHROMIUM)
    parser.add_argument("--storage-state", default="")
    parser.add_argument("--samples", type=int, default=10)
    parser.add_argument("--out", default="")
    args = parser.parse_args()
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
