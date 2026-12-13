# 短消息、唯一唤醒与草稿查询

正文最多300字符；短正文可由 `--message-file` 读入，长报告用 `--evidence` 引用。示例：

```bash
python3 scripts/send_terminal_message.py --target MANAGER_SESSION --message-file /path/summary.txt --evidence /path/report.md --kind progress
python3 scripts/send_terminal_message.py --target SUPER_SESSION --message '整个受托任务已通过验收。' --kind completed --evidence /path/acceptance.md
python3 scripts/send_terminal_message.py --target SUPER_SESSION --message '现有授权无法解决此重大异常。' --kind escalation --decision '请决定方案A或方案B' --authority-source contract --authority-ref /path/contract.md
```

## 唯一自唤醒

仅针对真实当前发送会话；以服务地址、稳定session ID、逻辑任务键、检查类型构造稳定label，复用现有GET/POST/PATCH API。

```bash
python3 scripts/send_terminal_message.py --target CURRENT_SESSION --message '读取最新任务账本，按原验收继续。' --wake-key project-review --check-kind hourly --delay-seconds 3600
python3 scripts/send_terminal_message.py --target CURRENT_SESSION --message '读取最新任务账本，按原验收继续。' --wake-key project-review --check-kind hourly --wake-action status
python3 scripts/send_terminal_message.py --target CURRENT_SESSION --message '读取最新任务账本，按原验收继续。' --wake-key project-review --check-kind hourly --wake-action update --delay-seconds 3600
```

- 默认ensure：存在queued/dispatching/unknown等未完成状态则复用，不重发；只有queued允许PATCH更新，不取消重建。
- 前轮confirmed后需要下一周期时显式 `--next-cycle`；confirmed不等于原业务完成，应先复核事实。
- 同主机共享技能使用文件锁和持久请求日志序列化创建；POST前落request_unknown，超时后必须先查服务器label，不能盲重试。服务器历史被淘汰但本地已有请求时拒绝自动补建。
- 本工具不提供跨主机原子幂等或跨服务重启exactly-once；多个主机不得同时拥有同一检查。旧无label唤醒先查重并保留，不额外创建；可用已有PATCH接口为准确queued任务补label，但不得批量改他人任务。
- `~/.local/state/webclx-terminal-message/wakes/` 保存本机请求日志，仅用于去重，不能作为接单或验收证据。

## 投递与草稿恢复分开

```bash
python3 scripts/message_status.py --task-id TASK_ID
python3 scripts/message_status.py --task-id TASK_ID --archive /actual/service/terminal-scheduled-drafts.json
python3 scripts/message_status.py --task-id TASK_ID --archive /actual/service/terminal-scheduled-drafts.json --export-draft /private/new-draft.txt
```

查询仅GET：分别显示delivery_status、business_ack=not_evaluated、draft_restore_status、诊断和引用；confirmed不证明草稿恢复。未提供恢复证据时写unknown，不从缺少告警推定恢复成功。

存档路径须按真实服务配置确认；不得扫描全部用户草稿或输出其正文。只读准确session/task记录，重算完整SHA256并匹配存档和投递引用；不一致或多条记录拒绝导出。显式导出只创建权限0600的新文件，不覆盖已有文件、不写回输入框、不补Enter、不删除原件。由用户审阅后决定如何恢复。远端状态不得用本地同名存档冒充。

服务器“尽力提取草稿，失败继续首次发送”的既有用户合同不变。此改动增加诊断和可核验导出，不声称修复全部TUI自动恢复，也不引入草稿门禁阻断消息。
