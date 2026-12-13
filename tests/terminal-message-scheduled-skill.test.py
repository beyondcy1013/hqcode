"""Offline CLI boundary checks: no real network, PTY, browser or process."""
import importlib.util
import io
import json
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / '.codex/skills/webclx-terminal-message/scripts/send_terminal_message.py'
spec = importlib.util.spec_from_file_location('scheduled_skill', SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class ScheduledSkillTests(unittest.TestCase):
    def invoke(self, response, extra=()):
        calls = []
        def api(base, path, payload=None):
            calls.append((path, payload))
            self.assertEqual(path, '/api/terminal/scheduled-inputs')
            return response
        output = io.StringIO()
        with patch.object(sys, 'argv', [str(SCRIPT), '--target', 'worker', '--message', 'first\nsecond', *extra]), patch.object(module, 'resolve_sender_session', return_value={'id':'manager', 'name':'manager'}), patch.object(module, 'resolve_target_session', return_value={'id':'worker-id', 'name':'worker'}), patch.object(module, 'api_json', side_effect=api), patch.object(module.time, 'time', return_value=1000), redirect_stdout(output):
            module.main()
        return calls, json.loads(output.getvalue())

    def test_acceptance_is_not_submission_and_no_enter_api_called(self):
        calls, result = self.invoke({'ok':True, 'task':{'id':'task-1', 'due_at':1005000}})
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1]['task_type'], 'agent_message')
        self.assertEqual(calls[0][1]['due_at'], 1008000)
        self.assertNotIn('\n', calls[0][1]['text'])
        self.assertTrue(result['accepted'])
        self.assertFalse(result['submitted'])
        self.assertEqual(result['due_at'], 1005000)  # server avoidance window wins
        self.assertTrue(result['status_url'].endswith('/task-1'))

    def test_failed_acceptance_is_not_success(self):
        with self.assertRaisesRegex(RuntimeError, 'not acknowledged'):
            self.invoke({'ok':False})

    def test_scheduled_mode_rejects_unverified_input(self):
        with self.assertRaisesRegex(RuntimeError, 'cannot use'):
            self.invoke({}, ['--no-verify'])

    def test_local_auth_defaults_without_exposing_token_to_remote(self):
        with patch.dict(module.os.environ, {}, clear=True), patch.object(module.Path, 'is_file', return_value=True), patch.object(module.Path, 'read_text', return_value='a' * 64) as read:
            self.assertEqual(module.local_auth_headers('http://127.0.0.1:11111'), {'X-WebClx-Local-Token': 'a' * 64})
            read.assert_called_once()
            self.assertEqual(module.local_auth_headers('http://remote-webclx:11111'), {})
            read.assert_called_once()

    def test_invalid_delay(self):
        with self.assertRaisesRegex(RuntimeError, 'positive'):
            self.invoke({}, ['--delay-seconds', 'nan'])

    def test_message_with_existing_sender_tag_does_not_duplicate(self):
        calls, result = self.invoke(
            {'ok': True, 'task': {'id': 'task-dup', 'due_at': 1005000}},
            extra=['--message', '[from manager] followup audit report'],
        )
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1]['text'], '[from manager] followup audit report')

    def test_message_with_repeated_sender_tag_is_deduplicated(self):
        calls, result = self.invoke(
            {'ok': True, 'task': {'id': 'task-dup2', 'due_at': 1005000}},
            extra=['--message', '[from manager] [from manager] followup audit report'],
        )
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1]['text'], '[from manager] followup audit report')

class BuiltinScheduledTests(unittest.TestCase):
    def invoke(self, extra=(), response=None):
        path = SCRIPT.parents[4] / 'builtin-skills/webclx-terminal-message/scripts/send_terminal_message.py'
        spec = importlib.util.spec_from_file_location('builtin_message', path)
        builtin = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(builtin)
        calls = []
        def api(base, route, payload=None):
            calls.append((route, payload))
            if route != '/api/terminal/scheduled-inputs':
                raise AssertionError('unexpected direct delivery or polling: ' + route)
            return response if response is not None else {'ok': True, 'task': {'id': 't1', 'due_at': 1004000}}
        output = io.StringIO()
        with patch.object(sys, 'argv', [str(path), '--target', 'worker', '--from', 'manager', '--message', 'first\nsecond', *extra]), patch.object(builtin, 'resolve_target', return_value={'id': 'worker-id'}), patch.object(builtin, 'api_json', side_effect=api), patch.object(builtin.time, 'time', return_value=1000), redirect_stdout(output):
            builtin.run()
        return calls, json.loads(output.getvalue())

    def test_default_queues_once_without_direct_enter(self):
        calls, result = self.invoke()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], {'session_id': 'worker-id', 'text': '[from manager] first second', 'send_enter': True, 'task_type': 'agent_message', 'due_at': 1008000})
        self.assertTrue(result['accepted'])
        self.assertFalse(result['submitted'])
        self.assertEqual(result['due_at'], 1004000)

    def test_builtin_message_with_existing_sender_tag_does_not_duplicate(self):
        calls, result = self.invoke(extra=['--message', '[from manager] followup audit report'])
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1]['text'], '[from manager] followup audit report')

    def test_rejects_unsafe_options_before_network(self):
        for option in ('--no-enter', '--no-verify', '--wait-ready'):
            with self.subTest(option=option), self.assertRaisesRegex(RuntimeError, 'reject'):
                self.invoke([option])
        with self.assertRaisesRegex(RuntimeError, 'positive'):
            self.invoke(['--delay-seconds', 'nan'])

    def test_rejects_unacknowledged_schedule(self):
        with self.assertRaisesRegex(RuntimeError, 'not acknowledged'):
            self.invoke(response={'ok': False})


class BatchAndCacheSkillTests(unittest.TestCase):
    @staticmethod
    def _load_script(rel_path: str):
        import importlib.util
        from pathlib import Path
        script_path = Path(__file__).resolve().parents[1] / rel_path
        spec = importlib.util.spec_from_file_location(
            f"test_mod_{rel_path.replace('/', '_').replace('.', '_')}",
            script_path,
        )
        mod = importlib.util.module_from_spec(spec)
        assert spec.loader is not None
        spec.loader.exec_module(mod)
        return mod

    def test_codex_script_caches_sessions_batches_targets_and_uses_compact_reply(self):
        mod = self._load_script('.codex/skills/webclx-terminal-message/scripts/send_terminal_message.py')
        calls = []
        sessions_list = [
            {'id': 's-mgr', 'name': 'manager', 'group_role': 'admin'},
            {'id': 's-w1', 'name': 'worker1', 'group_role': 'executor'},
            {'id': 's-w2', 'name': 'worker2', 'group_role': 'executor'},
        ]
        created_idx = 0

        def fake_api(base, path, payload=None):
            nonlocal created_idx
            calls.append((base, path, payload))
            if path.startswith('/api/terminal/sessions?all=true'):
                return {'sessions': sessions_list}
            if path == '/api/terminal/scheduled-inputs':
                created_idx += 1
                return {'ok': True, 'task': {'id': f'task-{created_idx}', 'due_at': payload['due_at'], 'status': 'pending'}}
            raise AssertionError(f'unexpected path {path}')

        out = io.StringIO()
        with patch.object(sys, 'argv', [
            'send_terminal_message.py',
            '--from', 'manager',
            '--target', 'worker1,worker2',
            '--message', 'line1\nline2',
            '--request-reply',
        ]), patch.object(mod, 'api_json', side_effect=fake_api), patch.object(mod.time, 'time', return_value=1000), redirect_stdout(out):
            mod.main()

        session_calls = [c for c in calls if c[1] == '/api/terminal/sessions?all=true&compact=true']
        sched_calls = [c for c in calls if c[1] == '/api/terminal/scheduled-inputs']
        self.assertEqual(len(session_calls), 1)
        self.assertEqual([c[2]['session_id'] for c in sched_calls], ['s-w1', 's-w2'])
        self.assertEqual(sched_calls[0][2]['due_at'], 1008000)
        self.assertIn('[from manager] line1 line2 [回:s-mgr 禁纯ACK]', sched_calls[0][2]['text'])
        result = json.loads(out.getvalue())
        self.assertTrue(result['batch'])
        self.assertEqual(result['count'], 2)
        self.assertEqual([item['session_id'] for item in result['tasks']], ['s-w1', 's-w2'])

    def test_codex_script_remote_request_reply_includes_reply_url(self):
        mod = self._load_script('.codex/skills/webclx-terminal-message/scripts/send_terminal_message.py')
        calls = []

        def fake_api(base, path, payload=None):
            calls.append((base, path, payload))
            if path.startswith('/api/terminal/sessions?all=true'):
                if '10.0.0.1' in base:
                    return {'sessions': [{'id': 's-mgr', 'name': 'manager', 'group_role': 'admin'}]}
                return {'sessions': [{'id': 's-w1', 'name': 'worker1', 'group_role': 'executor'}]}
            if path == '/api/terminal/scheduled-inputs':
                return {'ok': True, 'task': {'id': 'task-1', 'due_at': payload['due_at'], 'status': 'pending'}}
            raise AssertionError(f'unexpected {base} {path}')

        out = io.StringIO()
        with patch.object(sys, 'argv', [
            'send_terminal_message.py',
            '--base-url', 'http://10.0.0.2:11111',
            '--reply-base-url', 'http://10.0.0.1:11111',
            '--from', 'manager',
            '--target', 'worker1',
            '--message', 'ping',
            '--request-reply',
        ]), patch.object(mod, 'api_json', side_effect=fake_api), patch.object(mod.time, 'time', return_value=1000), redirect_stdout(out):
            mod.main()

        sched = [c for c in calls if c[1] == '/api/terminal/scheduled-inputs'][0]
        self.assertEqual(sched[2]['text'], '[from manager] ping [回:http://10.0.0.1:11111/s-mgr 禁纯ACK]')

    def test_builtin_script_caches_sessions_batches_targets_and_uses_compact_reply(self):
        mod = self._load_script('builtin-skills/webclx-terminal-message/scripts/send_terminal_message.py')
        calls = []
        sessions_list = [
            {'id': 's-mgr', 'name': 'manager', 'group_role': 'admin', 'status': 'running'},
            {'id': 's-w1', 'name': 'worker1', 'group_role': 'executor', 'status': 'running'},
            {'id': 's-w2', 'name': 'worker2', 'group_role': 'executor', 'status': 'running'},
        ]
        created_idx = 0

        def fake_api(base, path, payload=None):
            nonlocal created_idx
            calls.append((base, path, payload))
            if path.startswith('/api/terminal/sessions?all=true'):
                return {'sessions': sessions_list}
            if path == '/api/terminal/scheduled-inputs':
                created_idx += 1
                return {'ok': True, 'task': {'id': f'btask-{created_idx}', 'due_at': payload['due_at'], 'status': 'pending'}}
            raise AssertionError(f'unexpected path {path}')

        out = io.StringIO()
        with patch.object(sys, 'argv', [
            'send_terminal_message.py',
            '--target', 'worker1,worker2',
            '--message', 'task body',
            '--request-reply',
        ]), patch.dict('os.environ', {'WEBCLX_TERMINAL_ID': 's-mgr'}, clear=False), patch.object(mod, 'api_json', side_effect=fake_api), patch.object(mod.time, 'time', return_value=1000), redirect_stdout(out):
            mod.run()

        session_calls = [c for c in calls if c[1] == '/api/terminal/sessions?all=true&compact=true']
        sched_calls = [c for c in calls if c[1] == '/api/terminal/scheduled-inputs']
        self.assertEqual(len(session_calls), 1)
        self.assertEqual([c[2]['session_id'] for c in sched_calls], ['s-w1', 's-w2'])
        self.assertIn('[回:s-mgr 禁纯ACK]', sched_calls[0][2]['text'])
        result = json.loads(out.getvalue())
        self.assertTrue(result['batch'])
        self.assertEqual(result['count'], 2)
        self.assertEqual([item['session_id'] for item in result['tasks']], ['s-w1', 's-w2'])

    def test_batch_dispatch_with_bump_wake_key_in_single_invocation(self):
        import tempfile
        mod = self._load_script('.codex/skills/webclx-terminal-message/scripts/send_terminal_message.py')
        calls = []
        sessions_list = [
            {'id': 's-mgr', 'name': 'manager', 'group_role': 'admin'},
            {'id': 's-w1', 'name': 'worker1', 'group_role': 'executor'},
            {'id': 's-w2', 'name': 'worker2', 'group_role': 'executor'},
        ]
        scheduled_rows = []
        created_idx = 0

        def fake_api(base, path, payload=None, method=None):
            nonlocal created_idx
            calls.append((base, path, payload, method))
            if path.startswith('/api/terminal/sessions?all=true'):
                return {'sessions': sessions_list}
            if path == '/api/terminal/scheduled-inputs' and payload is None:
                return {'tasks': list(scheduled_rows)}
            if path == '/api/terminal/scheduled-inputs':
                created_idx += 1
                row = {
                    'id': f'task-{created_idx}',
                    'session_id': payload['session_id'],
                    'label': payload.get('label', ''),
                    'due_at': payload['due_at'],
                    'status': 'queued',
                }
                scheduled_rows.append(row)
                return {'ok': True, 'task': dict(row)}
            if path.startswith('/api/terminal/scheduled-inputs/') and method == 'PATCH':
                tid = path.rsplit('/', 1)[-1]
                for row in scheduled_rows:
                    if row['id'] == tid:
                        row.update(payload)
                        return {'ok': True, 'task': dict(row)}
            raise AssertionError(f'unexpected path {path} method={method}')

        with tempfile.TemporaryDirectory() as fake_home:
            out = io.StringIO()
            with patch.object(sys, 'argv', [
                'send_terminal_message.py',
                '--from', 'manager',
                '--target', 'worker1,worker2',
                '--message', 'dispatch batch',
                '--bump-wake-key', 'round-1',
                '--bump-wake-delay', '1800',
            ]), patch.dict('os.environ', {'WEBCLX_TERMINAL_ID': 's-mgr'}, clear=False), patch.object(Path, 'home', return_value=Path(fake_home)), patch.object(mod, 'api_json', side_effect=fake_api), patch.object(mod.time, 'time', return_value=1000), redirect_stdout(out):
                mod.main()

            result = json.loads(out.getvalue())
            self.assertTrue(result['batch'])
            self.assertEqual(result['count'], 2)
            self.assertEqual(result['wake_bump']['wake_key'], 'round-1')
            self.assertEqual(result['wake_bump']['operation'], 'created')
            self.assertEqual(result['wake_bump']['due_at'], 2800000)

            out2 = io.StringIO()
            with patch.object(sys, 'argv', [
                'send_terminal_message.py',
                '--from', 'manager',
                '--target', 'worker1,worker2',
                '--message', 'dispatch round 2',
                '--bump-wake-key', 'round-1',
                '--bump-wake-delay', '1800',
            ]), patch.dict('os.environ', {'WEBCLX_TERMINAL_ID': 's-mgr'}, clear=False), patch.object(Path, 'home', return_value=Path(fake_home)), patch.object(mod, 'api_json', side_effect=fake_api), patch.object(mod.time, 'time', return_value=1100), redirect_stdout(out2):
                mod.main()

            result2 = json.loads(out2.getvalue())
            self.assertEqual(result2['wake_bump']['operation'], 'updated')
            self.assertEqual(result2['wake_bump']['due_at'], 2900000)


if __name__ == '__main__':
    unittest.main()
