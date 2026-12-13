---
name: webclx-terminal-message
description: Send reliable, tagged messages and task handoffs between webClx terminals running Codex, Claude, DeepSeek Harness, or a plain shell; use for delegation, review requests, replies, and cross-host terminal communication.
---

# webClx Terminal Message

Responses may include `renamed_target: true` and `current_terminal_name` when a
message addressed an older terminal name. Keep the returned JSON and use
`current_terminal_name` for the next send; the server retains the old name as
an alias so subsequent sends still reach the same session.

Use `scripts/send_terminal_message.py` from this Skill directory. It sends through webClx's terminal sessions API and defaults to a persistent scheduled agent message after 3 seconds.

## Rules

- Identify the destination with `--target <name-or-id>` or discover it with `--agent codex|claude|deepseek` plus optional `--path`.
- Include `--from <sender>` when the current terminal cannot be inferred uniquely. The script automatically prefixes `[from <sender>]`; do not manually duplicate `[from ...]` in `--message`.
- Use `--request-reply` for delegation or review so the recipient receives an explicit return route.
- For a remote destination, set `--base-url` and a sender URL reachable by the recipient with `--reply-base-url`.
- Local webClx terminals receive `WEBCLX_LOCAL_TOKEN_FILE`; the script reads it for loopback API authentication and never sends that token to a remote URL.
- Collaboration uses the default scheduled mode (default 8s delay, queued 3m if recipient received input within 3m), or explicit `--delay-seconds 8`; never `--immediate`.
- Scheduling returns `accepted: true`, `submitted: false`, a task ID and status URL. This is not receipt. Wait for the recipient ACK without polling or resending the body.
- `confirmed` means the task marker appears in native user history, not business completion or proof that no manual Enter occurred.
- `pending_confirmation` and `unknown` require diagnosis; do not blindly send another Enter or recreate the task.
- Legacy plain-shell or unsupported Harness input may explicitly use `--immediate --no-verify`; that is unverified input, not confirmed Agent collaboration.
- Keep automatic prompts single-line. The script normalizes newlines before submission.
- Preserve one writer per working tree. Ask other Agents to review read-only unless isolated working directories are intentional.

## Send

From the Skill directory:

```bash
python3 scripts/send_terminal_message.py \
  --target 'project-review' \
  --from 'project-implement' \
  --message 'Review the current diff read-only and report concrete findings.' \
  --request-reply
```

Discover a running Agent:

```bash
python3 scripts/send_terminal_message.py \
  --agent claude \
  --path webClx \
  --message 'Review the current task without modifying files.'
```

DeepSeek Harness discovers this managed Skill from its user Skill root (`$DSH_HOME/skills`, or `~/.dsh/skills` by default). Use `--agent deepseek` when webClx reports the terminal's `activity_agent` as `deepseek`. Skill discovery is independent of submission confirmation: specify the terminal name and explicitly use legacy `--immediate --no-verify` when the Harness does not expose Codex/Claude-compatible rollout confirmation.

## Cross-host Reply

```bash
python3 scripts/send_terminal_message.py \
  --base-url 'https://worker.example.com' \
  --reply-base-url 'https://controller.example.com' \
  --target 'worker-agent' \
  --from 'controller-agent' \
  --message 'Run the requested checks and reply with the result.' \
  --request-reply
```

Remote webClx requires its normal authenticated session. Do not put passwords, cookies, API keys, or tokens in terminal messages.

## 任务归属与短消息（2026-11-13 用户确认）

管理员是任务负责人，独立处理执行者反馈和子阶段验收；超级管理员负责项目整体方向及用户指定的全局工作。管理员只在整个受托任务完成或重大异常确需询问用户时联系超级管理员；普通失败、子测试、阶段完成、纯ACK不转报。用户指定的每小时全局复核由超级管理员只读任务账本，不要求管理员小时转发流水账。

脚本按真实会话角色检查向 super_admin 的上报类型；整项完成用 `--kind completed`，需用户决定用 `--kind escalation --decision '实际缺少的决定'`。这些字段不证明验收或权限，不能把小任务伪装为整项完成。执行者向管理员正常回报；纯ACK不需要二次回复。

`--message` 与 `--message-file` 必选其一，UTF-8正文规范为单行后最多300字符，超长在网络请求前报错，不截断。详细报告用 `--evidence /绝对路径/报告.md`，只传路径，不读入报告；正文加元数据最多900字符。`--authority-source user|contract|manager|observation` 必须配 `--authority-ref` 原件引用，不得将管理意见标成用户指令。发信者仍须检查真实来源；标签不是认证。

完整用法、唯一唤醒及草稿查询见 [协议工具](references/protocol-tools.md)。
