"""Collaboration boundaries; no terminal input or implicit retry."""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import tempfile
import time
from pathlib import Path

MAX_BODY_CHARS = 300


def add_options(parser):
    parser.add_argument('--message-file', help='UTF-8 short message file; not a long report.')
    parser.add_argument('--evidence', action='append', default=[], help='Evidence path/reference, not file contents.')
    parser.add_argument('--authority-source', choices=['user', 'contract', 'manager', 'observation'])
    parser.add_argument('--authority-ref', help='Original instruction/contract reference; required for authority-source.')
    parser.add_argument('--kind', choices=['task', 'ack', 'progress', 'completed', 'escalation'], default='task')
    parser.add_argument('--decision', help='Specific user decision needed for an escalation.')
    parser.add_argument('--wake-key', help='Stable logical task key for a self-wakeup.')
    parser.add_argument('--check-kind', default='progress', help='Distinct check type within the logical task.')
    parser.add_argument('--wake-action', choices=['ensure', 'update', 'status'], default='ensure')
    parser.add_argument('--next-cycle', action='store_true', help='Create next cycle only after prior wake is confirmed.')
    parser.add_argument('--bump-wake-key', help='Atomically ensure or bump caller self-wakeup timer in the same dispatch call.')
    parser.add_argument('--bump-wake-delay', type=float, default=1800.0, help='Delay in seconds for --bump-wake-key (default: 1800).')
    parser.add_argument('--bump-wake-message', default='检查协作进度与待处理汇报', help='Self-wakeup message when --bump-wake-key is used.')


def prepare_message(args, normalize):
    if bool(args.message is not None) == bool(args.message_file):
        raise RuntimeError('provide exactly one of --message or --message-file')
    body = Path(args.message_file).read_text(encoding='utf-8') if args.message_file else args.message
    body = normalize(body, 'message')
    if len(body) > MAX_BODY_CHARS:
        raise RuntimeError(f'message has {len(body)} characters; maximum is 300. Put details in evidence; nothing sent.')
    if bool(args.authority_source) != bool(args.authority_ref):
        raise RuntimeError('--authority-source and --authority-ref must be supplied together')
    if args.kind == 'escalation' and not args.decision:
        raise RuntimeError('--kind escalation requires --decision naming the user decision')
    if args.decision and args.kind != 'escalation':
        raise RuntimeError('--decision is only valid with --kind escalation')
    fields = []
    if args.kind != 'task':
        fields.append('kind=' + args.kind)
    if args.authority_source:
        fields.append('authority=' + args.authority_source + ':' + normalize(args.authority_ref, 'authority reference'))
    if args.decision:
        fields.append('decision=' + normalize(args.decision, 'decision'))
    fields.extend('evidence=' + normalize(ref, 'evidence') for ref in args.evidence)
    if fields:
        body += ' [' + '; '.join(fields) + ']'
    if len(body) > 900:
        raise RuntimeError('message plus references exceeds 900 characters; use one evidence index')
    if getattr(args, 'bump_wake_key', None) and args.wake_key:
        raise RuntimeError('--bump-wake-key cannot be combined with --wake-key')
    if not args.wake_key and (args.next_cycle or args.wake_action != 'ensure'):
        raise RuntimeError('wake options require --wake-key')
    return body


def validate_route(args, sender, target):
    if args.wake_key and (not sender or sender.get('id') != target.get('id')):
        raise RuntimeError('--wake-key is for the verified current sender session only')
    if args.wake_key:
        current = os.environ.get('WEBCLX_TERMINAL_ID', '').strip()
        if not current:
            match = re.search(r'webclx_(s[0-9]+)', os.environ.get('TMUX', ''))
            current = match[1] if match else ''
        if current != sender.get('id'):
            raise RuntimeError('self-wakeup requires current environment/tmux identity')
    role = str(target.get('group_role') or '').strip().lower()
    source_role = str((sender or {}).get('group_role') or '').strip().lower()
    if role in {'super_admin', '超级管理员', '超级管理'} and not sender:
        raise RuntimeError('super_admin messages require a verified sender; --raw is not a routing bypass')
    if role in {'super_admin', '超级管理员', '超级管理'} and source_role in {'executor', 'reviewer', '执行者', '复核者'}:
        raise RuntimeError('executors and reviewers report to the task manager, not super_admin')
    if role in {'super_admin', '超级管理员', '超级管理'} and source_role in {'manager', 'executor', 'reviewer', '普通管理员', '管理员', '执行者', '复核者'}:
        if args.kind not in {'completed', 'escalation'}:
            raise RuntimeError('task owners handle subtask feedback locally; contact super_admin only for whole-task completion or a user decision')


def wake_label(base_url, session_id, task_key, check_kind):
    key = json.dumps([base_url.rstrip('/'), session_id, task_key, check_kind], ensure_ascii=False)
    return 'webclx-wake-v1:' + hashlib.sha256(key.encode()).hexdigest()


def _rows(data):
    if isinstance(data, list):
        return data
    for key in ['tasks', 'items', 'data']:
        if isinstance(data.get(key), list):
            return data[key]
    raise RuntimeError('unrecognized schedule list response; refusing to create a duplicate')


def _atomic(path, data):
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.wake-')
    try:
        with os.fdopen(fd, 'w') as handle:
            json.dump(data, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def queue_wakeup(api, base_url, payload, args, state_dir=None):
    """One-host serialized ensure/update. Uncertain POST is never repeated."""
    label = wake_label(base_url, payload['session_id'], args.wake_key, args.check_kind)
    payload = {**payload, 'label': label}
    if args.dry_run:
        return {'dry_run': True, 'payload': payload, 'operation': args.wake_action}
    if os.name != 'posix':
        raise RuntimeError('unique wake locking currently requires a POSIX host; ordinary messaging remains available')
    import fcntl
    root = Path(state_dir) if state_dir else Path.home() / '.local/state/webclx-terminal-message/wakes'
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    stem = label.split(':')[1]
    journal_path = root / (stem + '.json')
    with (root / (stem + '.lock')).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        journal = json.loads(journal_path.read_text()) if journal_path.exists() else {}
        rows = [r for r in _rows(api(base_url, '/api/terminal/scheduled-inputs')) if r.get('session_id') == payload['session_id'] and r.get('label') == label]
        active = [r for r in rows if r.get('status') in {'queued', 'dispatching', 'pending_confirmation', 'unknown', 'unverified', 'written', 'blocked_manual_action'}]
        if len(active) > 1:
            raise RuntimeError('multiple active wakes already exist for this key; retain evidence and resolve explicitly')
        previous = active[0] if active else (max(rows, key=lambda r:r.get('created_at_millis',0)) if rows else None)
        if args.wake_action == 'status':
            return {'accepted': False, 'submitted': False, 'task': previous, 'journal': journal, 'label': label}
        if previous and previous.get('status') != 'confirmed':
            if args.wake_action == 'update':
                if previous.get('status') != 'queued':
                    raise RuntimeError('only a queued wake may be updated; never cancel/recreate a claimed delivery')
                task_id = previous.get('task_id') or previous['id']
                result = api(base_url, '/api/terminal/scheduled-inputs/' + task_id, {'text':payload['text'], 'due_at':payload['due_at']}, method='PATCH')
                if result.get('ok') is not True or not result.get('task'):
                    raise RuntimeError('wake update not acknowledged; inspect existing task, do not create another')
                previous = result['task']
            _atomic(journal_path, {'task_id':previous.get('task_id') or previous['id'], 'phase':'accepted'})
            return {'ok':True, 'task':previous, 'reused':True}
        if journal and not previous:
            raise RuntimeError('prior wake absent from retained server history; inspect saved task ID/unknown request before creating another')
        if journal.get('phase') == 'request_unknown' and previous and (previous.get('task_id') or previous.get('id')) == journal.get('previous_task_id'):
            raise RuntimeError('next-cycle POST outcome unknown; only the old confirmed wake is visible, do not retry creation')
        if previous and not args.next_cycle:
            return {'ok':True, 'task':previous, 'reused':True, 'next_cycle_requires_flag':True}
        if args.wake_action == 'update':
            raise RuntimeError('no queued wake to update')
        _atomic(journal_path, {'phase':'request_unknown', 'payload':payload, 'previous_task_id':(previous.get('task_id') or previous.get('id')) if previous else None})
        result = api(base_url, '/api/terminal/scheduled-inputs', payload)
        task = result.get('task', {})
        if result.get('ok') is not True or not task.get('id') or not task.get('due_at'):
            raise RuntimeError('wake create not acknowledged; retain uncertain journal and inspect, never blindly retry')
        _atomic(journal_path, {'phase':'accepted', 'task_id':task['id']})
        return result


def bump_caller_wakeup(api, base_url, sender_session, args, state_dir=None, now_fn=None):
    """Ensure or bump the caller's self-wakeup task atomically within one dispatch invocation."""
    if not isinstance(sender_session, dict) or not str(sender_session.get('id') or '').strip():
        raise RuntimeError('--bump-wake-key requires a verified sender terminal')
    session_id = str(sender_session['id']).strip()
    current = os.environ.get('WEBCLX_TERMINAL_ID', '').strip()
    if not current:
        match = re.search(r'webclx_(s[0-9]+)', os.environ.get('TMUX', ''))
        current = match[1] if match else ''
    if current != session_id:
        raise RuntimeError('self-wakeup requires current environment/tmux identity')
    delay = getattr(args, 'bump_wake_delay', 1800.0)
    if not isinstance(delay, (int, float)) or not math.isfinite(delay) or delay <= 0:
        raise RuntimeError('--bump-wake-delay must be finite and positive')
    wake_body = ' '.join(str(getattr(args, 'bump_wake_message', '') or '').split())
    if not wake_body:
        raise RuntimeError('--bump-wake-message cannot be empty')
    sender_name = ' '.join(str(sender_session.get('name') or session_id).split()) or session_id
    wake_text = f'[from {sender_name}] {wake_body}'
    now_secs = now_fn() if now_fn is not None else time.time()
    due_at = int(now_secs * 1000 + delay * 1000)
    label = wake_label(base_url, session_id, args.bump_wake_key, getattr(args, 'check_kind', 'progress'))
    if getattr(args, 'dry_run', False):
        return {
            'dry_run': True,
            'wake_key': args.bump_wake_key,
            'session_id': session_id,
            'due_at': due_at,
            'label': label,
        }
    if os.name != 'posix':
        raise RuntimeError('unique wake locking currently requires a POSIX host; ordinary messaging remains available')
    import fcntl
    root = Path(state_dir) if state_dir else Path.home() / '.local/state/webclx-terminal-message/wakes'
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    stem = label.split(':')[1]
    journal_path = root / (stem + '.json')
    with (root / (stem + '.lock')).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        rows = [
            r for r in _rows(api(base_url, '/api/terminal/scheduled-inputs'))
            if r.get('session_id') == session_id and r.get('label') == label
        ]
        active = [
            r for r in rows
            if r.get('status') in {
                'queued', 'dispatching', 'pending_confirmation',
                'unknown', 'unverified', 'written', 'blocked_manual_action',
            }
        ]
        if len(active) > 1:
            raise RuntimeError('multiple active wakes already exist for this key; retain evidence and resolve explicitly')
        if active:
            existing = active[0]
            task_id = existing.get('task_id') or existing['id']
            if existing.get('status') == 'queued':
                result = api(
                    base_url,
                    '/api/terminal/scheduled-inputs/' + task_id,
                    {'text': wake_text, 'due_at': due_at},
                    method='PATCH',
                )
                updated = result.get('task') if isinstance(result, dict) else None
                if not isinstance(result, dict) or result.get('ok') is not True or not isinstance(updated, dict):
                    raise RuntimeError('wake update not acknowledged; inspect existing task, do not create another')
                updated_id = updated.get('task_id') or updated.get('id') or task_id
                _atomic(journal_path, {'task_id': updated_id, 'phase': 'accepted'})
                return {
                    'wake_key': args.bump_wake_key,
                    'task_id': updated_id,
                    'due_at': updated.get('due_at', due_at),
                    'operation': 'updated',
                    'reused': True,
                }
            _atomic(journal_path, {'task_id': task_id, 'phase': 'accepted'})
            return {
                'wake_key': args.bump_wake_key,
                'task_id': task_id,
                'due_at': existing.get('due_at'),
                'operation': 'in_flight',
                'reused': True,
            }
        payload = {
            'session_id': session_id,
            'text': wake_text,
            'send_enter': True,
            'task_type': 'agent_message',
            'due_at': due_at,
            'label': label,
        }
        previous = max(rows, key=lambda r: r.get('created_at_millis', 0)) if rows else None
        _atomic(
            journal_path,
            {
                'phase': 'request_unknown',
                'payload': payload,
                'previous_task_id': (previous.get('task_id') or previous.get('id')) if previous else None,
            },
        )
        result = api(base_url, '/api/terminal/scheduled-inputs', payload)
        task = result.get('task', {}) if isinstance(result, dict) else {}
        if not isinstance(result, dict) or result.get('ok') is not True or not task.get('id') or not task.get('due_at'):
            raise RuntimeError('wake create not acknowledged; retain uncertain journal and inspect, never blindly retry')
        _atomic(journal_path, {'phase': 'accepted', 'task_id': task['id']})
        return {
            'wake_key': args.bump_wake_key,
            'task_id': task['id'],
            'due_at': task['due_at'],
            'operation': 'created',
            'reused': False,
        }
