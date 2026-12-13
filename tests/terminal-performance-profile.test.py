#!/usr/bin/env python3
import argparse
import importlib.util
import io
import json
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "tests" / "terminal-performance-profile.py"


def load_profiler_module():
    spec = importlib.util.spec_from_file_location("terminal_performance_profile", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeReq:
    def __init__(self, url):
        self.url = url


class FakePage:
    def __init__(self, emit_visible_requests=None):
        self.listeners = {}
        self.hidden = False
        self.emit_visible_requests = emit_visible_requests or []
        self.wait_calls = 0

    def on(self, event, cb):
        self.listeners.setdefault(event, []).append(cb)

    def emit(self, event, payload):
        for cb in self.listeners.get(event, []):
            cb(payload)

    async def goto(self, url, wait_until=None):
        self.goto_url = url

    async def wait_for_function(self, expr, arg=None, timeout=None):
        return None

    async def select_option(self, selector, value):
        return None

    async def evaluate(self, expr):
        if "visibilityState" in expr and "'hidden'" in expr:
            self.hidden = True
            return None
        if "forEachTerminalSessionContext" in expr:
            return 10
        return {"cursorX": self.wait_calls, "line": "prompt$ "}

    async def wait_for_timeout(self, ms):
        self.wait_calls += 1
        if ms == 15000 and not self.hidden:
            for url in self.emit_visible_requests:
                self.emit("request", FakeReq(url))

    @property
    def keyboard(self):
        page = self

        class FakeKeyboard:
            async def type(self, ch):
                page.wait_calls += 1

        return FakeKeyboard()

    async def close(self):
        return None


class FakeCDP:
    async def send(self, method, params=None):
        if method == "Performance.getMetrics":
            return {
                "metrics": [
                    {"name": "JSHeapUsedSize", "value": 8 * 1024 * 1024},
                    {"name": "Nodes", "value": 1200},
                    {"name": "JSEventListeners", "value": 240},
                ]
            }
        return {}


class FakeContext:
    def __init__(self, page):
        self.page = page
        self.closed = False

    async def new_page(self):
        return self.page

    async def new_cdp_session(self, page):
        return FakeCDP()

    async def close(self):
        self.closed = True


class FakeBrowser:
    def __init__(self, page):
        self.page = page
        self.closed = False
        self.contexts = []

    async def new_context(self, **kwargs):
        ctx = FakeContext(self.page)
        self.contexts.append((kwargs, ctx))
        return ctx

    async def close(self):
        self.closed = True


class TerminalPerformanceProfileTests(unittest.IsolatedAsyncioTestCase):
    async def test_partial_create_failure_cleans_up_prior_sessions(self):
        mod = load_profiler_module()
        calls = []

        def fake_api_call(base_url, token, method, path, body=None, headers=None):
            calls.append((method, path))
            if method == "POST" and path == "/api/terminal/sessions":
                create_idx = sum(1 for m, p in calls if m == "POST" and p == "/api/terminal/sessions")
                if create_idx == 3:
                    raise RuntimeError("boom on 3rd create")
                return 200, 1.0, {"id": f"s_created_{create_idx}"}
            if method == "DELETE":
                return 200, 1.0, {}
            raise AssertionError(f"unexpected api call: {method} {path}")

        browser = FakeBrowser(FakePage())
        with (
            patch.object(mod, "api_call", side_effect=fake_api_call),
            patch.object(mod, "DEFAULT_CLEANUP_RETRY_DELAY", 0.0),
        ):
            with self.assertRaisesRegex(RuntimeError, "boom on 3rd create"):
                await mod.collect_terminal_interaction_and_scaling(
                    browser, "http://127.0.0.1:11111", "tok", "fake-auth.json", samples=2
                )

        deletes = [p for m, p in calls if m == "DELETE"]
        self.assertEqual(
            deletes,
            ["/api/terminal/sessions/s_created_1", "/api/terminal/sessions/s_created_2"],
        )

    async def test_cleanup_failure_is_not_swallowed_and_retries_429(self):
        mod = load_profiler_module()
        created = []
        delete_attempts = {}

        def fake_api_call_fail_delete(base_url, token, method, path, body=None, headers=None):
            if method == "POST" and path == "/api/terminal/sessions":
                sid = f"s_live_{len(created) + 1}"
                created.append(sid)
                return 200, 1.0, {"id": sid}
            if method == "DELETE":
                if path.endswith("/s_live_3"):
                    raise RuntimeError("delete failed for s_live_3")
                return 200, 1.0, {}
            raise AssertionError(f"unexpected call: {method} {path}")

        page = FakePage()
        browser = FakeBrowser(page)
        with (
            patch.object(mod, "api_call", side_effect=fake_api_call_fail_delete),
            patch.object(mod, "DEFAULT_CLEANUP_RETRY_DELAY", 0.0),
        ):
            with self.assertRaisesRegex(RuntimeError, "cleanup failed.*s_live_3"):
                await mod.collect_terminal_interaction_and_scaling(
                    browser, "http://127.0.0.1:11111", "tok", "fake-auth.json", samples=2
                )
        self.assertTrue(browser.contexts[0][1].closed)

        # Verify 429 retry + 404 tolerance succeeds cleanly in cleanup_created_sessions.
        def fake_api_call_429_and_404(base_url, token, method, path, body=None, headers=None):
            sid = path.rsplit("/", 1)[-1]
            delete_attempts[sid] = delete_attempts.get(sid, 0) + 1
            if sid == "s_retry" and delete_attempts[sid] == 1:
                raise urllib.error.HTTPError(path, 429, "Too Many Requests", {}, None)
            if sid == "s_gone":
                raise urllib.error.HTTPError(path, 404, "Not Found", {}, None)
            return 200, 1.0, {}

        with patch.object(mod, "api_call", side_effect=fake_api_call_429_and_404):
            failures = mod.cleanup_created_sessions(
                "http://127.0.0.1:11111", "tok", ["s_retry", "s_gone"], "test-src", retry_delay=0.0
            )
        self.assertEqual(failures, [])
        self.assertEqual(delete_attempts["s_retry"], 2)

        # Verify partial-create failure preserves cleanup failure note on primary exception.
        def fake_api_call_abort_and_delete_fail(base_url, token, method, path, body=None, headers=None):
            if method == "POST":
                if "s_abort_1" not in delete_attempts:
                    delete_attempts["s_abort_1"] = 0
                    return 200, 1.0, {"id": "s_abort_1"}
                raise RuntimeError("create exploded")
            if method == "DELETE":
                raise RuntimeError("delete exploded")
            raise AssertionError("unexpected")

        stderr_buf = io.StringIO()
        with (
            patch.object(mod, "api_call", side_effect=fake_api_call_abort_and_delete_fail),
            patch.object(mod, "DEFAULT_CLEANUP_RETRY_DELAY", 0.0),
            patch.object(sys, "stderr", stderr_buf),
        ):
            with self.assertRaises(RuntimeError) as ctx_err:
                await mod.collect_terminal_interaction_and_scaling(
                    FakeBrowser(FakePage()), "http://127.0.0.1:11111", "tok", "fake-auth.json", samples=2
                )
        self.assertIn("create exploded", str(ctx_err.exception))
        self.assertTrue(
            any("s_abort_1" in n for n in getattr(ctx_err.exception, "__notes__", []))
            or "s_abort_1" in stderr_buf.getvalue()
        )

    async def test_storage_state_records_real_api_requests_via_page_event(self):
        mod = load_profiler_module()
        created = []
        deleted = []

        def fake_api_call(base_url, token, method, path, body=None, headers=None):
            if method == "POST" and path == "/api/terminal/sessions":
                sid = f"s_auth_{len(created) + 1}"
                created.append(sid)
                return 200, 1.0, {"id": sid}
            if method == "DELETE":
                deleted.append(path.rsplit("/", 1)[-1])
                return 200, 1.0, {}
            raise AssertionError(f"unexpected call: {method} {path}")

        page = FakePage(
            emit_visible_requests=[
                "http://127.0.0.1:11111/api/terminal/scheduled-inputs",
                "http://127.0.0.1:11111/api/terminal/auto-continue-tasks",
                "http://127.0.0.1:11111/api/terminal/sessions?all=true",
                "http://127.0.0.1:11111/assets/bundle/terminal.bundle.js",
            ]
        )
        browser = FakeBrowser(page)
        with (
            patch.object(mod, "api_call", side_effect=fake_api_call),
            patch.object(mod, "DEFAULT_CLEANUP_RETRY_DELAY", 0.0),
        ):
            result = await mod.collect_terminal_interaction_and_scaling(
                browser, "http://127.0.0.1:11111", "tok", "fake-auth.json", samples=2
            )

        self.assertEqual(result["metric_scope"], "authenticated_live")
        self.assertEqual(result["background_idle_15s"]["visible_request_count"], 3)
        self.assertEqual(
            result["background_idle_15s"]["visible_by_endpoint"],
            {
                "/api/terminal/scheduled-inputs": 1,
                "/api/terminal/auto-continue-tasks": 1,
                "/api/terminal/sessions": 1,
            },
        )
        self.assertEqual(result["background_idle_15s"]["hidden_request_count"], 0)
        self.assertEqual(len(created), 10)
        self.assertEqual(deleted, created)

    async def test_main_async_checks_residue_after_browser_tests(self):
        mod = load_profiler_module()
        call_order = []

        class FakePlaywrightCM:
            async def __aenter__(self):
                return SimpleNamespace(
                    chromium=SimpleNamespace(launch=self._launch)
                )

            async def _launch(self, **kwargs):
                call_order.append("browser_launch")

                class B:
                    async def close(self):
                        call_order.append("browser_close")

                return B()

            async def __aexit__(self, exc_type, exc, tb):
                return False

        async def fake_page_load(*args, **kwargs):
            call_order.append("collect_page_load")
            return {"ok": True}

        async def fake_interaction(*args, **kwargs):
            call_order.append("collect_interaction")
            return {"ok": True}

        def fake_residue(*args, **kwargs):
            call_order.append("check_fixture_residue")
            return ["s_leaked_99"]

        with tempfile.TemporaryDirectory() as td:
            tok_file = Path(td) / "token"
            tok_file.write_text("tok", encoding="utf-8")
            out_file = Path(td) / "out.json"
            args = argparse.Namespace(
                base_url="http://127.0.0.1:11111",
                chromium="/usr/bin/true",
                storage_state="fake-auth.json",
                samples=2,
                out=str(out_file),
            )
            with (
                patch.object(mod, "TOKEN_PATH", tok_file),
                patch.object(mod, "measure_live_http_assets", return_value={}),
                patch.object(mod, "measure_live_backend_session_api", return_value={"cleanup_residue": []}),
                patch.object(mod, "api_call", return_value=(200, 1.0, {"workspace_dir": "/home/codes"})),
                patch.object(mod, "async_playwright", return_value=FakePlaywrightCM()),
                patch.object(mod, "collect_page_load", side_effect=fake_page_load),
                patch.object(mod, "collect_terminal_interaction_and_scaling", side_effect=fake_interaction),
                patch.object(mod, "check_fixture_residue", side_effect=fake_residue),
                redirect_stdout(io.StringIO()),
            ):
                with self.assertRaisesRegex(AssertionError, "post-browser fixture residue remained: \\['s_leaked_99'\\]"):
                    await mod.main_async(args)

            saved = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(saved["cleanup_residue"], ["s_leaked_99"])
            self.assertEqual(call_order[-2:], ["browser_close", "check_fixture_residue"])

    async def test_new_page_and_ctx_close_both_fail_still_deletes_sessions_and_preserves_primary_exc(self):
        mod = load_profiler_module()

        class FailingCtx:
            async def new_page(self):
                raise RuntimeError("new_page boom")

            async def close(self):
                raise RuntimeError("ctx_close boom")

        class FailingBrowser:
            async def new_context(self, **kwargs):
                return FailingCtx()

        # 1) collect_page_load (warm) creates 1 session, both new_page & ctx.close throw
        load_created = []
        load_deleted = []

        def fake_api_load(base_url, token, method, path, body=None, headers=None):
            if method == "POST" and path == "/api/terminal/sessions":
                sid = f"s_load_{len(load_created) + 1}"
                load_created.append(sid)
                return 200, 1.0, {"id": sid}
            if method == "DELETE":
                load_deleted.append(path.rsplit("/", 1)[-1])
                return 200, 1.0, {}
            raise AssertionError(f"unexpected call: {method} {path}")

        stderr_load = io.StringIO()
        with (
            patch.object(mod, "api_call", side_effect=fake_api_load),
            patch.object(mod, "DEFAULT_CLEANUP_RETRY_DELAY", 0.0),
            patch.object(sys, "stderr", stderr_load),
        ):
            with self.assertRaises(RuntimeError) as load_err:
                await mod.collect_page_load(
                    FailingBrowser(),
                    "http://127.0.0.1:11111",
                    "tok",
                    "fake-auth.json",
                    "/terminal?session=s_perf_1",
                    cold=False,
                    runs=1,
                )
        self.assertIn("new_page boom", str(load_err.exception))
        self.assertEqual(len(load_created), 1)
        self.assertEqual(load_deleted, load_created)
        self.assertTrue(
            any("ctx_close boom" in n for n in getattr(load_err.exception, "__notes__", []))
            or "ctx_close boom" in stderr_load.getvalue()
        )

        # 2) collect_terminal_interaction_and_scaling creates 10 sessions, both new_page & ctx.close throw
        scale_created = []
        scale_deleted = []

        def fake_api_scale(base_url, token, method, path, body=None, headers=None):
            if method == "POST" and path == "/api/terminal/sessions":
                sid = f"s_scale_err_{len(scale_created) + 1}"
                scale_created.append(sid)
                return 200, 1.0, {"id": sid}
            if method == "DELETE":
                scale_deleted.append(path.rsplit("/", 1)[-1])
                return 200, 1.0, {}
            raise AssertionError(f"unexpected call: {method} {path}")

        stderr_scale = io.StringIO()
        with (
            patch.object(mod, "api_call", side_effect=fake_api_scale),
            patch.object(mod, "DEFAULT_CLEANUP_RETRY_DELAY", 0.0),
            patch.object(sys, "stderr", stderr_scale),
        ):
            with self.assertRaises(RuntimeError) as scale_err:
                await mod.collect_terminal_interaction_and_scaling(
                    FailingBrowser(), "http://127.0.0.1:11111", "tok", "fake-auth.json", samples=2
                )
        self.assertIn("new_page boom", str(scale_err.exception))
        self.assertEqual(len(scale_created), 10)
        self.assertEqual(scale_deleted, scale_created)
        self.assertTrue(
            any("ctx_close boom" in n for n in getattr(scale_err.exception, "__notes__", []))
            or "ctx_close boom" in stderr_scale.getvalue()
        )

    async def test_main_async_runs_residue_check_even_when_page_load_fails(self):
        mod = load_profiler_module()
        call_order = []

        class FakePlaywrightCM:
            async def __aenter__(self):
                return SimpleNamespace(chromium=SimpleNamespace(launch=self._launch))

            async def _launch(self, **kwargs):
                call_order.append("browser_launch")

                class B:
                    async def close(self):
                        call_order.append("browser_close")

                return B()

            async def __aexit__(self, exc_type, exc, tb):
                return False

        async def failing_page_load(*args, **kwargs):
            call_order.append("collect_page_load")
            raise RuntimeError("page load boom")

        def fake_residue(*args, **kwargs):
            call_order.append("check_fixture_residue")
            return ["s_leaked_on_err"]

        stderr_buf = io.StringIO()
        with tempfile.TemporaryDirectory() as td:
            tok_file = Path(td) / "token"
            tok_file.write_text("tok", encoding="utf-8")
            args = argparse.Namespace(
                base_url="http://127.0.0.1:11111",
                chromium="/usr/bin/true",
                storage_state="fake-auth.json",
                samples=2,
                out="",
            )
            with (
                patch.object(mod, "TOKEN_PATH", tok_file),
                patch.object(mod, "measure_live_http_assets", return_value={}),
                patch.object(mod, "measure_live_backend_session_api", return_value={"cleanup_residue": []}),
                patch.object(mod, "api_call", return_value=(200, 1.0, {"workspace_dir": "/home/codes"})),
                patch.object(mod, "async_playwright", return_value=FakePlaywrightCM()),
                patch.object(mod, "collect_page_load", side_effect=failing_page_load),
                patch.object(mod, "check_fixture_residue", side_effect=fake_residue),
                patch.object(sys, "stderr", stderr_buf),
            ):
                with self.assertRaises(RuntimeError) as ctx_err:
                    await mod.main_async(args)

            self.assertIn("page load boom", str(ctx_err.exception))
            self.assertEqual(call_order.count("browser_close"), 1)
            self.assertEqual(call_order.count("check_fixture_residue"), 1)
            self.assertEqual(call_order[-2:], ["browser_close", "check_fixture_residue"])
            self.assertTrue(
                any("s_leaked_on_err" in n for n in getattr(ctx_err.exception, "__notes__", []))
                or "s_leaked_on_err" in stderr_buf.getvalue()
            )


if __name__ == "__main__":
    unittest.main()
