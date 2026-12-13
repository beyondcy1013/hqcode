#!/usr/bin/env python3
"""Send a tagged, optionally verified message to a webClx terminal."""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from collaboration_protocol import add_options, bump_caller_wakeup, prepare_message, queue_wakeup, validate_route


DEFAULT_URL = "http://127.0.0.1:11111"
SUPPORTED_AGENTS = ("codex", "claude", "deepseek")
LOCAL_TOKEN_HEADER = "X-WebClx-Local-Token"


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTP_OPENER = urllib.request.build_opener(NoRedirectHandler())


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", default="", help="Terminal name or stable session id.")
    parser.add_argument("--agent", choices=SUPPORTED_AGENTS, default="")
    parser.add_argument("--path", default="", help="Optional workspace path used to narrow discovery.")
    parser.add_argument("--message", help="Short message, at most 300 characters.")
    add_options(parser)
    parser.add_argument("--from", dest="sender", default="")
    parser.add_argument("--base-url", default=os.environ.get("WEBCLX_URL", DEFAULT_URL))
    parser.add_argument("--reply-base-url", default=os.environ.get("WEBCLX_REPLY_URL", ""))
    parser.add_argument("--request-reply", action="store_true")
    parser.add_argument("--delay-seconds", type=float, default=8.0)
    parser.add_argument("--immediate", action="store_true", help="Explicit legacy mode for non-collaboration terminal input.")
    parser.add_argument("--wait-ready", action="store_true")
    parser.add_argument("--wait-ready-timeout", type=float, default=120.0)
    parser.add_argument("--no-enter", action="store_true")
    parser.add_argument("--no-verify", action="store_true")
    parser.add_argument("--submit-enters", type=int, default=1)
    parser.add_argument("--raw", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args()


def normalize_url(value: str, option: str) -> str:
    value = value.strip().rstrip("/")
    parsed = urllib.parse.urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise RuntimeError(f"{option} must be an http(s) URL with a hostname")
    return value


def is_loopback(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in {"127.0.0.1", "::1", "localhost"}


def local_auth_headers(base_url: str) -> dict[str, str]:
    if not is_loopback(base_url):
        return {}
    configured = os.environ.get("WEBCLX_LOCAL_TOKEN_FILE", "").strip()
    if not configured:
        return {}
    try:
        token = Path(configured).read_text(encoding="utf-8").strip()
    except OSError as error:
        raise RuntimeError(f"cannot read WEBCLX_LOCAL_TOKEN_FILE: {error}") from error
    if len(token) != 64 or any(character not in "0123456789abcdefABCDEF" for character in token):
        raise RuntimeError("WEBCLX_LOCAL_TOKEN_FILE does not contain a valid local API token")
    return {LOCAL_TOKEN_HEADER: token}


def api_json(base_url: str, path: str, payload: dict | None = None, method: str | None = None) -> dict:
    url = urllib.parse.urljoin(base_url + "/", path.lstrip("/"))
    data = None
    headers = local_auth_headers(base_url)
    method = method or ("POST" if payload is not None else "GET")
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with HTTP_OPENER.open(request, timeout=45) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"{error.code} {error.reason}: {detail}") from error


_SESSIONS_CACHE: dict[tuple[str, bool], list[dict]] = {}


def sessions(
    base_url: str,
    *,
    force_refresh: bool = False,
    compact: bool = True,
) -> list[dict]:
    if not force_refresh:
        if (base_url, False) in _SESSIONS_CACHE:
            return list(_SESSIONS_CACHE[(base_url, False)])
        if compact and (base_url, True) in _SESSIONS_CACHE:
            return list(_SESSIONS_CACHE[(base_url, True)])
    route = "/api/terminal/sessions?all=true&compact=true" if compact else "/api/terminal/sessions?all=true"
    fetched = api_json(base_url, route).get("sessions", [])
    _SESSIONS_CACHE[(base_url, compact)] = fetched
    if not compact:
        _SESSIONS_CACHE[(base_url, True)] = fetched
    return list(fetched)


def clean_path(value: str) -> str:
    return "/".join(part for part in value.strip().strip("/").split("/") if part)


def single_line(value: str, label: str) -> str:
    value = value.replace("\x00", "").replace("\r", "\n")
    value = " ".join(part.strip() for part in value.split("\n") if part.strip())
    if not value:
        raise RuntimeError(f"{label} is empty")
    return value


def deduplicate_consecutive_sender_tags(text: str) -> str:
    """Normalize consecutive identical [from <sender>] tags into a single tag."""
    pattern = re.compile(r"(\[from\s+[^\]]+\])(?:\s+\1)+", re.IGNORECASE)
    return pattern.sub(r"\1", text)


def format_message_with_sender(message: str, sender: str, raw: bool = False) -> str:
    """Format message with sender tag, avoiding duplicate tags if already present."""
    normalized = deduplicate_consecutive_sender_tags(message.strip())
    if raw:
        return normalized
    sender = sender.strip()
    if not sender:
        return normalized
    sender_tag = f"[from {sender}]"
    prefix_pattern = re.compile(rf"^(?:\[from\s+{re.escape(sender)}\]\s*)+", re.IGNORECASE)
    if prefix_pattern.match(normalized):
        rest = prefix_pattern.sub("", normalized).strip()
        return f"{sender_tag} {rest}" if rest else sender_tag
    return f"{sender_tag} {normalized}" if normalized else sender_tag


def session_matches_path(session: dict, path: str) -> bool:
    if not path:
        return True
    expected = clean_path(path)
    actual = clean_path(str(session.get("path") or ""))
    display = clean_path(str(session.get("display_path") or ""))
    return actual == expected or display == expected or display.endswith("/" + expected)


def session_label(session: dict) -> str:
    return f"{session.get('name', '?')} ({session.get('id', '?')}, agent={session.get('activity_agent') or 'shell'})"


def unique(candidates: list[dict], purpose: str) -> dict:
    if len(candidates) == 1:
        return candidates[0]
    if not candidates:
        raise RuntimeError(f"no terminal found for {purpose}")
    labels = ", ".join(session_label(item) for item in candidates)
    raise RuntimeError(f"multiple terminals found for {purpose}: {labels}")


def resolve_target(base_url: str, target: str, agent: str, path: str) -> dict:
    candidates = [item for item in sessions(base_url) if session_matches_path(item, path)]
    if target:
        candidates = [
            item for item in candidates
            if str(item.get("id") or "") == target or str(item.get("name") or "") == target
        ]
        selected = unique(candidates, target)
        detected = str(selected.get("activity_agent") or "").lower()
        if agent and detected != agent:
            raise RuntimeError(f"{session_label(selected)} is not running {agent}")
        return selected
    if not agent:
        raise RuntimeError("pass --target or --agent")
    return unique(
        [item for item in candidates if str(item.get("activity_agent") or "").lower() == agent],
        f"running {agent}",
    )


def infer_sender(base_url: str) -> str:
    session_id = os.environ.get("WEBCLX_TERMINAL_ID", "").strip()
    name = os.environ.get("WEBCLX_TERMINAL_NAME", "").strip()
    if name:
        return name
    if session_id:
        matches = [item for item in sessions(base_url) if str(item.get("id") or "") == session_id]
        return str(unique(matches, session_id).get("name") or session_id)
    raise RuntimeError("cannot infer sender terminal; pass --from")


def verify_reply_target(base_url: str, sender: str) -> dict:
    return unique(
        [item for item in sessions(base_url) if sender in {str(item.get("id") or ""), str(item.get("name") or "")}],
        f"reply terminal {sender}",
    )


def wait_until_ready(base_url: str, session_id: str, timeout: float) -> None:
    deadline = time.monotonic() + max(timeout, 0.0)
    while True:
        current = next((item for item in sessions(base_url, force_refresh=True) if str(item.get("id") or "") == session_id), None)
        if current is None:
            raise RuntimeError(f"terminal disappeared: {session_id}")
        if not current.get("busy") and str(current.get("activity_state") or "").lower() != "agent":
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f"terminal is still busy: {session_label(current)}")
        time.sleep(2)


def run() -> int:
    _SESSIONS_CACHE.clear()
    args = arguments()
    message = prepare_message(args, single_line)
    if args.immediate and args.wake_key:
        raise RuntimeError('wakeups must use scheduled mode')
    if not args.immediate:
        if not math.isfinite(args.delay_seconds) or args.delay_seconds <= 0:
            raise RuntimeError("delay must be finite and positive")
        if args.no_enter or args.no_verify or args.wait_ready:
            raise RuntimeError("scheduled messages reject no-enter/no-verify/wait-ready")
    base_url = normalize_url(args.base_url, "--base-url")
    raw_target = args.target.strip()
    targets = [item.strip() for item in raw_target.split(",") if item.strip()] if "," in raw_target else ([raw_target] if raw_target else [])
    if "," in raw_target and not targets:
        raise RuntimeError("--target cannot be empty")
    if len(targets) > 1 and (args.immediate or args.agent or args.wake_key):
        raise RuntimeError("multiple comma-separated targets require scheduled agent_message mode without --agent or --wake-key")
    if len(targets) > 1:
        selected_targets = []
        seen_ids = set()
        for item in targets:
            candidate = resolve_target(base_url, item, "", args.path)
            sid = str(candidate.get("id") or "")
            if not sid:
                raise RuntimeError(f"target {item} resolved without id")
            if sid not in seen_ids:
                seen_ids.add(sid)
                selected_targets.append(candidate)
    else:
        selected_targets = [resolve_target(base_url, raw_target, args.agent, args.path)]
    selected = selected_targets[0]
    target = str(selected.get("id") or "")
    if args.wait_ready:
        wait_until_ready(base_url, target, args.wait_ready_timeout)

    sender = args.sender.strip()
    if not args.raw and not sender:
        sender = infer_sender(args.reply_base_url.strip() or base_url)
    sender = single_line(sender, "sender") if sender else ""
    sender_session = None
    if args.wake_key or getattr(args, "bump_wake_key", None) or any(
        str(item.get('group_role') or '').lower() in {'super_admin', '超级管理员', '超级管理'}
        for item in selected_targets
    ):
        if getattr(args, "bump_wake_key", None) and (args.raw or args.immediate):
            raise RuntimeError('--bump-wake-key requires scheduled mode and sender identity (remove --raw/--immediate)')
        sender_session = unique([item for item in sessions(args.reply_base_url.strip() or base_url) if sender in {str(item.get('id') or ''), str(item.get('name') or '')}], 'sender identity')
        if args.wake_key:
            current = os.environ.get('WEBCLX_TERMINAL_ID', '').strip()
            if not current:
                match = re.search(r'webclx_(s[0-9]+)', os.environ.get('TMUX', ''))
                current = match[1] if match else ''
            if current != sender_session.get('id'):
                raise RuntimeError('self-wakeup requires current environment/tmux identity')
        for item in selected_targets:
            validate_route(args, sender_session, item)

    reply_url = ""
    if args.request_reply:
        if args.raw:
            raise RuntimeError("--request-reply cannot be combined with --raw")
        reply_url = args.reply_base_url.strip() or (base_url if is_loopback(base_url) else "")
        if not reply_url:
            raise RuntimeError("remote reply requires --reply-base-url or WEBCLX_REPLY_URL")
        reply_url = normalize_url(reply_url, "--reply-base-url")
        if not is_loopback(base_url) and is_loopback(reply_url):
            raise RuntimeError("a remote destination cannot reply to a loopback URL")
        reply_session = verify_reply_target(reply_url, sender)
        reply_ref = str(reply_session.get("id") or sender)
        if is_loopback(reply_url):
            message += f" [回:{reply_ref} 禁纯ACK]"
        else:
            message += f" [回:{reply_url}/{reply_ref} 禁纯ACK]"

    data = format_message_with_sender(message, sender, args.raw)
    if not args.immediate:
        due_at = int(time.time() * 1000 + args.delay_seconds * 1000)
        wake_url = reply_url or (
            normalize_url(args.reply_base_url.strip(), "--reply-base-url")
            if args.reply_base_url.strip()
            else base_url
        )
        if len(selected_targets) == 1:
            payload = {"session_id": target, "text": data, "send_enter": True,
                       "task_type": "agent_message",
                       "due_at": due_at}
            if args.wake_key:
                result = queue_wakeup(api_json, base_url, payload, args)
                if args.dry_run or args.wake_action == 'status':
                    print(json.dumps(result, ensure_ascii=False))
                    return 0
            elif args.dry_run:
                if getattr(args, "bump_wake_key", None):
                    wake_bump = bump_caller_wakeup(api_json, wake_url, sender_session, args, now_fn=time.time)
                    print(json.dumps({"payload": payload, "wake_bump": wake_bump}, ensure_ascii=False))
                else:
                    print(json.dumps(payload, ensure_ascii=False))
                return 0
            else:
                result = api_json(base_url, "/api/terminal/scheduled-inputs", payload)
            task = result.get("task", {})
            if result.get("ok") is not True or not task.get("id") or not task.get("due_at"):
                raise RuntimeError("schedule was not acknowledged")
            output_payload = {
                "accepted": True,
                "submitted": False,
                "task_id": task["id"],
                "due_at": task["due_at"],
                "status": task.get("status", "accepted_unverified"),
                "reused": result.get("reused", False),
                "next_cycle_requires_flag": result.get("next_cycle_requires_flag", False),
                "status_url": base_url + "/api/terminal/scheduled-inputs/" + urllib.parse.quote(task["id"], safe=""),
            }
            if getattr(args, "bump_wake_key", None):
                output_payload["wake_bump"] = bump_caller_wakeup(
                    api_json, wake_url, sender_session, args, now_fn=time.time
                )
            print(json.dumps(output_payload, ensure_ascii=False))
            return 0
        payloads = [
            {
                "session_id": str(item.get("id") or ""),
                "text": data,
                "send_enter": True,
                "task_type": "agent_message",
                "due_at": due_at,
            }
            for item in selected_targets
        ]
        if args.dry_run:
            dry_payload = {"batch": True, "tasks": payloads}
            if getattr(args, "bump_wake_key", None):
                dry_payload["wake_bump"] = bump_caller_wakeup(
                    api_json, wake_url, sender_session, args, now_fn=time.time
                )
            print(json.dumps(dry_payload, ensure_ascii=False))
            return 0
        created = []
        for payload in payloads:
            result = api_json(base_url, "/api/terminal/scheduled-inputs", payload)
            task = result.get("task", {})
            if result.get("ok") is not True or not task.get("id") or not task.get("due_at"):
                raise RuntimeError("schedule was not acknowledged")
            created.append({
                "session_id": payload["session_id"],
                "task_id": task["id"],
                "due_at": task["due_at"],
                "status": task.get("status", "accepted_unverified"),
                "reused": result.get("reused", False),
                "status_url": base_url + "/api/terminal/scheduled-inputs/" + urllib.parse.quote(task["id"], safe=""),
            })
        output_payload = {
            "accepted": True,
            "submitted": False,
            "batch": True,
            "count": len(created),
            "task_id": created[0]["task_id"],
            "due_at": created[0]["due_at"],
            "tasks": created,
        }
        if getattr(args, "bump_wake_key", None):
            output_payload["wake_bump"] = bump_caller_wakeup(
                api_json, wake_url, sender_session, args, now_fn=time.time
            )
        print(json.dumps(output_payload, ensure_ascii=False))
        return 0
    verify = not args.no_enter and not args.no_verify
    payload = {
        "target": target,
        "data": data,
        "submit": not args.no_enter,
        "submit_enters": 0 if args.no_enter else max(1, min(args.submit_enters, 4)),
        "bracketed_paste": not args.no_enter,
        "verify_submission": verify,
        "delivery_id": data if verify else "",
    }
    if args.path:
        payload["path"] = clean_path(args.path)
    if args.dry_run:
        print(json.dumps(payload, ensure_ascii=False))
        return 0
    message_payload = {
        **payload,
        "submit": False,
        "submit_enters": 0,
        "verify_submission": False,
        "delivery_id": "",
    }
    result = api_json(base_url, "/api/terminal/sessions/message", message_payload)
    if not args.no_enter:
        session_id = str(result.get("session_id") or target)
        enter_result = api_json(
            base_url,
            f"/api/terminal/sessions/{urllib.parse.quote(session_id, safe='')}/enter",
            {
                "submit_enters": payload["submit_enters"],
                "verify_submission": verify,
                "delivery_id": data,
            },
        )
        result = {**result, **enter_result}
    if verify and not result.get("submitted"):
        raise RuntimeError(f"terminal message submission was not confirmed: {json.dumps(result, ensure_ascii=False)}")
    if result.get("renamed_target"):
        current_name = str(result.get("current_terminal_name") or result.get("terminal_name") or "").strip()
        if current_name:
            print(
                f"终端已改名，下次请用 --target '{current_name}' 发送。",
                file=sys.stderr,
            )
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(run())
    except Exception as error:
        print(f"send_terminal_message.py: {error}", file=sys.stderr)
        raise SystemExit(1)
