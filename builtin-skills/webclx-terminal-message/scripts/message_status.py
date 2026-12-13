#!/usr/bin/env python3
"""Inspect delivery separately from draft recovery; never inject terminal input."""
import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import send_terminal_message as sender_api
api_json = sender_api.api_json
normalized_base_url = getattr(sender_api, 'normalized_base_url', None) or sender_api.normalize_url
is_loopback_base_url = getattr(sender_api, 'is_loopback_base_url', None) or sender_api.is_loopback


def inspect_task(task, archive=None, export=None):
    task_id = task.get('task_id') or task['id']
    error = task.get('last_error') or ''
    ref = task.get('parked_draft_ref') or ''
    if not ref:
        match = re.search(r'parked=([^; ]+)', error)
        ref = match.group(0) if match else ''
    result = {'task_id':task_id, 'session_id':task.get('session_id'),
              'delivery_status':task.get('status','unknown'), 'business_ack':'not_evaluated',
              'draft_restore_status':'unverified_archive_retained' if ref else 'unknown',
              'draft_reference':ref, 'diagnostic':error, 'archive_verified':False}
    if export and not archive:
        raise RuntimeError('--export-draft requires --archive')
    if archive:
        entries = json.loads(Path(archive).read_text(encoding='utf-8')).get('entries', [])
        matches = [entry for entry in entries if entry.get('task_id') == task_id and entry.get('session_id') == task.get('session_id')]
        if len(matches) != 1:
            raise RuntimeError('draft archive is absent or ambiguous; no export')
        entry = matches[0]
        data = entry['text'].encode('utf-8')
        digest = hashlib.sha256(data).hexdigest()
        if digest != entry.get('digest'):
            raise RuntimeError('draft digest mismatch; no export')
        if ref:
            match = re.fullmatch(r'parked=(.+):sha256=([a-fA-F0-9]{16,64})', ref)
            if not match or entry.get('buffer') != match[1] or not digest.startswith(match[2].lower()):
                raise RuntimeError('draft receipt does not match archived content; no export')
        result.update(archive_verified=True, draft_bytes=len(data), draft_sha256=digest)
        if export:
            fd = os.open(export, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            result['exported_to'] = str(Path(export).resolve())
            result['draft_restore_status'] = 'exported_for_manual_review_not_submitted'
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--task-id', required=True)
    parser.add_argument('--base-url', default='http://127.0.0.1:11111')
    parser.add_argument('--archive', help='Explicit local terminal-scheduled-drafts.json path.')
    parser.add_argument('--export-draft', help='New private file for verified original; never sent to terminal.')
    args = parser.parse_args()
    if not re.fullmatch(r'[A-Za-z0-9_-]+', args.task_id):
        raise RuntimeError('invalid task id')
    base = normalized_base_url(args.base_url, '--base-url')
    if args.archive and not is_loopback_base_url(base):
        raise RuntimeError('local archive cannot be used to claim recovery on a remote service')
    task = api_json(base, '/api/terminal/scheduled-inputs/' + args.task_id)
    print(json.dumps(inspect_task(task, args.archive, args.export_draft), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
