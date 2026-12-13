use std::borrow::Cow;

/// Translates a backend message from Chinese (`zh-CN`) to English (`en`).
///
/// Exact matches run first, followed by prefix/suffix pattern rules for
/// formatted error strings carrying dynamic paths, IDs, or underlying causes.
pub(crate) fn translate_to_en(message: &str) -> Cow<'_, str> {
    if let Some(exact) = exact_translation(message) {
        return Cow::Borrowed(exact);
    }
    if let Some(templated) = pattern_translation(message) {
        return Cow::Owned(templated);
    }
    Cow::Borrowed(message)
}

fn exact_translation(message: &str) -> Option<&'static str> {
    Some(match message {
        // --- Auth & Login (src/login.rs) ---
        "用户名或密码错误" => "Invalid username or password",
        "用户名不能为空" => "Username cannot be empty",
        "当前密码错误" => "Current password is incorrect",
        "新密码不能为空" => "New password cannot be empty",
        "请输入当前密码" => "Please enter your current password",
        "登录请求过多，请稍后重试" => "Too many sign-in requests. Try again shortly.",
        "密码校验请求过多，请稍后重试" => "Too many password verification requests. Try again shortly.",
        "密码长度不能超过 4096 字节" => "Password cannot exceed 4096 bytes",
        "WebUI 登录密码已更新，请重新登录。" => "WebUI login password updated. Please sign in again.",
        "跨实例免登录未启用" => "Cross-instance sign-in is not enabled",
        "跨实例凭证无效" => "Invalid cross-instance sign-in ticket",
        "跨实例凭证已过期或不适用于本服务器" => "Cross-instance ticket has expired or is not valid for this server",
        "宿主会话无效" => "Invalid host session",
        "目标服务器地址无效" => "Invalid target server URL",
        "登录凭据尚未初始化" => "Login credentials are not initialized",
        "登录凭据锁已损坏" => "Login credentials lock is poisoned",
        "会话密钥尚未初始化" => "Session key is not initialized",
        "会话密钥锁已损坏" => "Session key lock is poisoned",
        "无法初始化登录凭据" => "Unable to initialize login credentials",
        "无法初始化会话密钥" => "Unable to initialize session key",

        // --- Native Login Backup (src/routes/native_login.rs) ---
        "不支持的智能体类型。" => "Unsupported agent type.",
        "未检测到该智能体的本机登录凭据，请先在原生客户端登录。" => {
            "No local login credentials detected for this agent. Sign in with the native client first."
        }
        "本机凭据检测不代表服务端登录仍有效；备份不会切换或修改当前账号。" => {
            "Detected local credentials do not guarantee active server auth; backup will not switch or modify the current account."
        }
        "读取智能体登录任务失败。" => "Failed to read agent login task.",
        "Devin 凭据不是 UTF-8。" => "Devin credentials are not valid UTF-8.",
        "Devin 凭据 TOML 格式无效。" => "Invalid TOML format in Devin credentials.",

        // --- Filesystem (src/filesystem.rs) ---
        "只允许访问当前工作目录及其上一层目录。" => {
            "Access is restricted to the current working directory and its parent directory."
        }
        "路径必须使用相对路径。" => "Path must be a relative path.",
        "无法计算相对路径。" => "Unable to compute relative path.",
        "目标不是目录。" => "Target is not a directory.",
        "目标不是普通文件。" => "Target is not a regular file.",
        "当前路径不能重命名。" => "Current path cannot be renamed.",
        "只能重命名普通文件、文件夹或软链接。" => {
            "Only regular files, directories, or symlinks can be renamed."
        }
        "新名称不能为空。" => "New name cannot be empty.",
        "新名称不能包含路径分隔符。" => "New name cannot contain path separators.",
        "新名称不能是 . 或 ..。" => "New name cannot be . or ..",
        "新名称包含非法字符。" => "New name contains invalid characters.",
        "目标名称已存在。" => "Target name already exists.",
        "当前只支持 UTF-8 文本文件，二进制文件不能在网页里直接编辑。" => {
            "Only UTF-8 text files are supported; binary files cannot be edited in the web UI."
        }
        "文件包含二进制内容，当前页面只支持 UTF-8 文本文件。" => {
            "File contains binary content; only UTF-8 text files are supported here."
        }
        "项目图标不存在。" => "Project icon does not exist.",
        "项目图标不能超过 2 MB。" => "Project icon cannot exceed 2 MB.",
        "项目图标仅支持 ICO、SVG、PNG、WebP、GIF 或 JPEG。" => {
            "Project icon supports only ICO, SVG, PNG, WebP, GIF, or JPEG."
        }
        "项目图标必须使用项目内的相对路径。" => {
            "Project icon must use a relative path within the project."
        }
        "项目图标路径不能离开项目目录。" => {
            "Project icon path cannot escape the project directory."
        }

        // --- Config Files & Auth Apply (src/config_files.rs, src/auth/apply.rs) ---
        "Codex 配置目录不在当前终端用户 HOME 下。" => {
            "Codex config directory is outside the current terminal user's HOME."
        }
        "Codex 配置路径包含 NUL" => "Codex config path contains a NUL byte",
        "Codex 配置路径缺少父目录。" => "Codex config path is missing a parent directory.",
        "配置文件不在当前终端用户 HOME 下。" => {
            "Config file is outside the current terminal user's HOME."
        }
        "配置目录不在当前终端用户 HOME 下。" => {
            "Config directory is outside the current terminal user's HOME."
        }
        "配置路径不是普通文件。" => "Config path is not a regular file.",
        "未知配置文件。" => "Unknown config file.",
        "找不到指定的 API 预设。" => "Specified API preset not found.",
        "找不到指定的 Claude 预设。" => "Specified Claude preset not found.",
        "找不到指定的 auth 预设。" => "Specified auth preset not found.",
        "当前没有可注销的 Codex OAuth 登录。" => "No active Codex OAuth sign-in to sign out.",
        "命令执行超时" => "Command execution timed out",
        "已自动断开 codex-chatgpt-web 本地路由桥接" => {
            "Automatically disconnected local codex-chatgpt-web route bridge"
        }
        "读取 Claude onboarding 状态失败: .claude.json 顶层必须是对象。" => {
            "Failed to read Claude onboarding status: top level of .claude.json must be a JSON object."
        }
        "Codex 配置" => "Codex Config",
        "Claude 配置" => "Claude Config",

        // --- OpenCode & CodeArts (src/routes/opencode.rs, src/routes/codearts.rs) ---
        "opencode.json 顶层必须是对象。" => "Top level of opencode.json must be a JSON object.",
        "写入 opencode.json 失败" => "Failed to write opencode.json",
        "读取 opencode.json 失败" => "Failed to read opencode.json",
        "校验 opencode.json 路径失败" => "Failed to validate opencode.json path",
        "CodeArts 全局权限必须为数组" => "CodeArts global permissions must be an array",
        "CodeArts 权限规则格式无效" => "Invalid CodeArts permission rule format",
        "CodeArts 权限配置任务失败。" => "CodeArts permission configuration task failed.",
        "JSONC 注释未结束，原文件未覆盖" => {
            "Unterminated JSONC comment; original file was not overwritten"
        }
        "不支持的 CodeArts 权限快照版本" => "Unsupported CodeArts permission snapshot version",
        "权限快照包含非权限配置字段" => {
            "Permission snapshot contains non-permission configuration fields"
        }
        "权限快照字段不完整" => "Permission snapshot fields are incomplete",
        "权限配置父节点必须为对象" => "Permission configuration parent node must be an object",
        "权限配置节点必须为对象" => "Permission configuration node must be an object",
        "配置目录不存在" => "Config directory does not exist",
        "配置已保存后，重新启动原生 CodeArts 会话可完整生效；不会终止当前终端。" => {
            "Configuration saved. Restart a native CodeArts session to apply fully; active terminals will not be terminated."
        }

        // --- CodeBuddy / AGY / Codex OAuth (src/codebuddy.rs, src/agy.rs, crates/auth_core/src/oauth.rs) ---
        "access_token 不能为空。" => "access_token cannot be empty.",
        "CodeBuddy settings.json 不是有效 JSON" => "CodeBuddy settings.json is not valid JSON",
        "CodeBuddy settings.json 已配置其他 apiKeyHelper，请先确认后移除再切换。" => {
            "CodeBuddy settings.json already defines another apiKeyHelper. Remove it before switching."
        }
        "CodeBuddy settings.json 的 env 字段不是对象" => {
            "CodeBuddy settings.json env field is not a JSON object"
        }
        "CodeBuddy settings.json 的 permissions 字段不是对象" => {
            "CodeBuddy settings.json permissions field is not a JSON object"
        }
        "CodeBuddy settings.json 顶层不是对象" => {
            "Top level of CodeBuddy settings.json is not a JSON object"
        }
        "没有可导入的有效 CodeBuddy 账号数据。" => "No valid CodeBuddy accounts found to import.",
        "账号不存在" => "Account not found",
        "账号不存在。" => "Account not found.",
        "缺少 refresh token，无法刷新，需重新登录" => {
            "Missing refresh token; sign in again to refresh"
        }
        "该账号没有 access token，无法切换。" => {
            "Account has no access token and cannot be activated."
        }
        "国际版账号不支持每日签到" => "Daily check-in is not supported for international accounts",
        "国际版账号不支持成长中心旅行" => {
            "Growth-center travel is not supported for international accounts"
        }
        "登录请求不存在" => "Sign-in request does not exist",
        "登录超时" => "Sign-in timed out",
        "登录的账号与目标账号不一致，已拒绝覆盖。" => {
            "Signed-in account does not match target account; overwrite rejected."
        }
        "重新登录的档位与账号档位不一致。" => {
            "Re-authenticated tier does not match the account tier."
        }
        "目标账号已不存在，已取消重新登录。" => {
            "Target account no longer exists; re-authentication cancelled."
        }
        "响应解析失败" => "Failed to parse response",
        "请求失败" => "Request failed",
        "刷新响应缺少 accessToken" => "Refresh response is missing accessToken",
        "积分接口未返回资源明细。" => "Credits API returned no resource details.",
        "查询签到状态失败" => "Failed to query check-in status",
        "查询旅行状态失败" => "Failed to query travel status",
        "领取奖励失败" => "Failed to claim reward",
        "暂无可旅行的 Buddy" => "No Buddy available for travel",
        "AGY settings.json 的 permissions 字段不是对象" => {
            "AGY settings.json permissions field is not a JSON object"
        }
        "AGY settings.json 顶层不是对象" => {
            "Top level of AGY settings.json is not a JSON object"
        }
        "AGY 登录会话已过期，请重新发起登录。" => {
            "AGY sign-in session expired. Start a new sign-in."
        }
        "state 校验失败，请重新发起登录。" => "State verification failed. Start a new sign-in.",
        "Google token 响应缺少 access_token" => "Google token response is missing access_token",
        "OAuth 刷新响应缺少 access_token" => "OAuth refresh response is missing access_token",
        "找不到 AGY 登录会话，请重新发起登录。" => {
            "AGY sign-in session not found. Start a new sign-in."
        }
        "找不到 AGY 账号" => "AGY account not found",
        "文本不是合法 JSON" => "Input text is not valid JSON",
        "未检测到本机 AGY 登录凭据，请先在原生客户端登录" => {
            "No local AGY login credentials detected. Sign in with the native client first."
        }
        "未能获取账号邮箱（userinfo 与 id_token 均无 email）。" => {
            "Unable to retrieve account email (missing in both userinfo and id_token)."
        }
        "没有可导入的账号" => "No accounts available to import",
        "没有可导出的账号" => "No accounts available to export",
        "登录备份中的 antigravity-oauth-token JSON 格式无效" => {
            "Invalid antigravity-oauth-token JSON in login backup"
        }
        "登录备份文件 Base64 解码失败" => "Failed to Base64-decode login backup file",
        "缺少 session_id，请重新发起登录。" => "Missing session_id. Start a new sign-in.",
        "缺少授权码，请粘贴登录回调 URL 或其中的 code。" => {
            "Missing authorization code. Paste the callback URL or its code parameter."
        }
        "缺少有效的 OAuth access_token 或 refresh_token" => {
            "Missing valid OAuth access_token or refresh_token"
        }
        "解析配额响应失败" => "Failed to parse quota response",
        "账号缺少 OAuth access_token" => "Account is missing OAuth access_token",
        "账号缺少 OAuth refresh_token" => "Account is missing OAuth refresh_token",
        "账号缺少有效 token 或 refresh_token" => {
            "Account is missing valid token or refresh_token"
        }
        "需要包含 email 和 refresh_token 的 JSON 数组" => {
            "Expected a JSON array containing email and refresh_token"
        }
        "Codex 授权状态响应缺少 authorization_code 或 code_verifier。" => {
            "Codex auth state response is missing authorization_code or code_verifier."
        }
        "Codex 设备验证码响应缺少 device_auth_id 或 user_code。" => {
            "Codex device-code response is missing device_auth_id or user_code."
        }
        "创建 Codex 刷新客户端失败" => "Failed to create Codex refresh HTTP client",
        "刷新 Codex token 失败" => "Failed to refresh Codex token",
        "刷新 Codex token 失败: 当前账号没有 refresh_token，请重新导入完整凭据。" => {
            "Failed to refresh Codex token: account has no refresh_token; re-import full credentials."
        }
        "刷新 Codex token 失败: 返回了空 access_token。" => {
            "Failed to refresh Codex token: upstream returned an empty access_token."
        }
        "回调中没有找到授权 code。" => "Authorization code not found in callback.",
        "未能从 id_token / access_token 中解析 account_id。" => {
            "Unable to extract account_id from id_token or access_token."
        }
        "等待官网登录超时，请重新发起登录。" => {
            "Official sign-in timed out. Start a new sign-in."
        }
        "解析 Codex token 刷新响应失败" => "Failed to parse Codex token refresh response",
        "解析 Codex token 响应失败" => "Failed to parse Codex token response",
        "解析 Codex 授权状态响应失败" => "Failed to parse Codex auth state response",
        "解析 Codex 设备验证码响应失败" => "Failed to parse Codex device-code response",
        "请求 Codex token 接口失败" => "Codex token endpoint request failed",
        "请粘贴登录完成后的完整回调 URL 或其中的 code。" => {
            "Paste the full callback URL after signing in, or its code parameter."
        }
        "请输入有效的邮箱地址。" => "Please enter a valid email address.",
        "读取系统随机数失败" => "Failed to read system randomness",
        "读取邀请响应失败" => "Failed to read invitation response",
        "读取邀请资格响应失败" => "Failed to read invitation eligibility response",
        "读取额度重置响应失败" => "Failed to read quota reset response",
        "超过 15 分钟仍未在官网完成授权。" => {
            "Official authorization was not completed within 15 minutes."
        }
        "轮询 Codex 设备授权状态失败" => "Failed to poll Codex device authorization status",
        "远端没有返回可读错误信息。" => "Upstream returned no readable error message.",
        "邀请结果未知：请先在 Codex 中确认邀请状态，避免重复发送。" => {
            "Invitation result is unknown: check invitation status in Codex before resending."
        }

        // --- Artifacts (src/artifacts.rs) ---
        "产物不存在。" => "Artifact does not exist.",
        "产物文件不是普通文件，拒绝删除。" => "Artifact is not a regular file; deletion rejected.",
        "产物路径不是普通文件。" => "Artifact path is not a regular file.",
        "产物路径不能为空。" => "Artifact path cannot be empty.",
        "产物路径不能包含 ..。" => "Artifact path cannot contain '..'.",
        "产物路径必须是绝对路径。" => "Artifact path must be an absolute path.",
        "产物项目或文件名与索引记录不匹配。" => {
            "Artifact project or filename does not match the index record."
        }
        "产物项目目录不是普通目录，拒绝删除。" => {
            "Artifact project directory is not a regular directory; deletion rejected."
        }
        "产物项目目录超出受管范围，拒绝删除。" => {
            "Artifact project directory is outside the managed scope; deletion rejected."
        }
        "当前 Android 更新清单引用的产物不允许删除。" => {
            "Artifact referenced by the current Android update manifest cannot be deleted."
        }
        "当前 Windows 更新清单产物不允许删除。" => {
            "Artifact referenced by the current Windows update manifest cannot be deleted."
        }
        "当前项目最新产物不允许删除。" => "The latest artifact for a project cannot be deleted.",
        "文件名不能包含路径分隔符。" => "Filename cannot contain path separators.",
        "文件名无效。" => "Invalid filename.",
        "无法确定产物文件名。" => "Unable to determine artifact filename.",
        "没有可用的 Android 更新。" => "No Android update available.",
        "没有可用的 Windows 更新。" => "No Windows update available.",
        "索引中的产物名称不是规范化名称，拒绝删除。" => {
            "Indexed artifact name is not normalized; deletion rejected."
        }
        "索引中的产物路径不在受管目录内，拒绝删除。" => {
            "Indexed artifact path is outside the managed directory; deletion rejected."
        }
        "索引中的产物路径包含 ..，拒绝删除。" => {
            "Indexed artifact path contains '..'; deletion rejected."
        }
        "索引中的项目名不是规范化名称，拒绝删除。" => {
            "Indexed project name is not normalized; deletion rejected."
        }
        "项目名无效。" => "Invalid project name.",
        "读取产物失败: 目标不是普通文件" => {
            "Failed to read artifact: target is not a regular file"
        }
        "删除产物需要 x-webclx-confirm-artifact 头确认目标产物 ID。" => {
            "Deleting an artifact requires the x-webclx-confirm-artifact header to confirm its ID."
        }

        // --- FRP (src/frpc.rs) ---
        "frpc 未启用" => "frpc is not enabled",
        "frps 未启用" => "frps is not enabled",
        "frpc 正在运行，请先停止再下载或更新二进制" => {
            "frpc is running; stop it before downloading or updating the binary"
        }
        "frps 正在运行，请先停止再下载或更新二进制" => {
            "frps is running; stop it before downloading or updating the binary"
        }
        "frpc 角色缺少客户端配置" => "frpc role is missing client configuration",
        "frps 角色缺少服务端配置" => "frps role is missing server configuration",
        "frps 管理端口不能和 bindPort 相同" => "frps dashboard port cannot match bindPort",
        "frp latest release 响应失败" => "Failed to read frp latest release response",
        "frp 下载响应失败" => "Failed to read frp download response",
        "代理名称不能为空" => "Proxy name cannot be empty",
        "外部 frpc TOML 格式无效" => "Invalid external frpc TOML format",
        "打开 frp tar.gz 失败" => "Failed to open frp tar.gz archive",
        "打开 frp zip 失败" => "Failed to open frp zip archive",
        "接管 FRP 时需要二进制路径" => "Binary path is required to adopt an FRP process",
        "接管正在运行的 FRP 需要配置文件路径" => {
            "Config file path is required to adopt a running FRP process"
        }
        "服务器必须填写公网地址" => "Server public host is required",
        "角色 ID 不能为空" => "Role ID cannot be empty",
        "角色名称不能为空" => "Role name cannot be empty",
        "解析 frp latest release 失败" => "Failed to parse frp latest release response",
        "请填写 frps 服务器地址" => "Please enter the frps server address",
        "请填写 frps 绑定地址" => "Please enter the frps bind address",
        "请填写有效 frps 端口" => "Please enter a valid frps port",
        "请填写有效 frps 绑定端口" => "Please enter a valid frps bind port",
        "请求 frp latest release 失败" => "Failed to request frp latest release",
        "请求 frp 下载地址失败" => "Failed to request frp download URL",
        "读取 frp tar.gz 二进制失败" => "Failed to read frp binary from tar.gz archive",
        "读取 frp tar.gz 条目失败" => "Failed to read frp tar.gz archive entry",
        "读取 frp tar.gz 路径失败" => "Failed to read entry path in frp tar.gz archive",
        "读取 frp zip 二进制失败" => "Failed to read frp binary from zip archive",
        "读取 frp zip 条目失败" => "Failed to read frp zip archive entry",
        "读取 frp 下载内容失败" => "Failed to read downloaded frp content",

        // --- Codex Task & Compile Service (src/codex_task.rs, src/compile_service.rs) ---
        "Codex 任务已取消。" => "Codex task cancelled.",
        "Codex 任务结束，但任务终端关闭失败。" => {
            "Codex task finished, but closing the task terminal failed."
        }
        "Codex 任务记录丢失。" => "Codex task record is missing.",
        "Codex 任务记录在执行期间丢失。" => "Codex task record was lost during execution.",
        "Codex 任务路径包含 NUL。" => "Codex task path contains a NUL byte.",
        "codex exec 最终消息不是有效 JSON。" => "codex exec final message is not valid JSON.",
        "codex exec 未返回最终消息。" => "codex exec did not return a final message.",
        "output_schema 必须是 JSON 对象。" => "output_schema must be a JSON object.",
        "preset 必须且只能提供 id、name、model 其中一个选择器。" => {
            "preset must specify exactly one of id, name, or model."
        }
        "task 不能为空。" => "task cannot be empty.",
        "找不到指定的 Codex 任务。" => "Specified Codex task not found.",
        "任务启动期间已取消。" => "Cancelled during task startup.",
        "任务在 Codex 启动确认前已超时。" => "Task timed out before Codex confirmed startup.",
        "任务在启动前已取消。" => "Cancelled before task started.",
        "当前平台不支持以其他终端用户执行 Codex 任务。" => {
            "Running Codex tasks as another terminal user is not supported on this platform."
        }
        "required_artifacts 不能包含空路径" => "required_artifacts cannot contain empty paths",
        "webhook/inbox 返回模式需要提供有效的 http:// 或 https:// 回调地址 callback_url" => {
            "webhook/inbox return_mode requires a valid http:// or https:// callback_url"
        }
        "缺少来源终端 source_terminal_name" => "Missing source_terminal_name",
        "缺少来源终端 source_terminal_name 或回调配置（若仅通过状态接口轮询请传 return_mode=\"poll\"）" => {
            "Missing source_terminal_name or callback configuration (pass return_mode=\"poll\" to poll the status endpoint only)"
        }
        "缺少编译请求 request_id" => "Missing request_id",
        "缺少编译通知内容 message" => "Missing notification message",
        "缺少编译通知目标终端 target" => "Missing notification target terminal",
        "请提供 return_mode（auto/terminal/webhook/poll/toast）或明确的目标字段" => {
            "Provide return_mode (auto/terminal/webhook/poll/toast) or explicit target fields"
        }
        "部署请求必须显式指定部署脚本 install_command，例如 bash scripts/deploy.sh；纯编译请使用 /api/build/compile" => {
            "Deploy requests must explicitly specify install_command (e.g. bash scripts/deploy.sh); use /api/build/compile for builds only"
        }
        "请求文件缺少父目录" => "Request file is missing a parent directory",
        "读取 Git worktree 列表" => "Failed to read Git worktree list",
        "无法读取 Git worktree 列表" => "Unable to read Git worktree list",

        // --- Settings & Terminal Errors (crates/settings_core, src/terminal) ---
        "工作目录不能为空。" => "Working directory cannot be empty.",
        "工作目录必须是绝对路径。" => "Working directory must be an absolute path.",
        "收藏路径不能为空。" => "Favorite path cannot be empty.",
        "收藏路径必须使用绝对路径。" => "Favorite path must be an absolute path.",
        "没有可用候选目录。" => "No candidate directories available.",
        "终端会话不存在。" => "Terminal session does not exist.",
        "文档不是普通文件。" => "Document is not a regular file.",
        "文档路径必须位于当前目录内。" => "Document path must stay within the current directory.",
        "文档路径无效。" => "Invalid document path.",
        "只允许编辑当前目录内的文档。" => {
            "Editing is restricted to documents inside the current directory."
        }
        "只能编辑文本类文档。" => "Only text documents can be edited.",
        "分组名称不能包含控制字符" => "Group name cannot contain control characters",
        "分组颜色必须使用 #RRGGBB 格式" => "Group color must use #RRGGBB format",
        "分组角色只能是超级管理员、普通管理员、执行者或复核者" => {
            "Group role must be super admin, manager, executor, or reviewer"
        }
        "智能体不能超过64个" => "Cannot exceed 64 agents",
        "智能体名称重复" => "Duplicate agent name",
        "智能体正在工作，请空闲后再探测" => "Agent is working; wait until idle before probing",
        "指定会话不存活或活动智能体不匹配" => {
            "Specified session is not active or active agent does not match"
        }
        "检测到多个存活会话，请选择会话后重试" => {
            "Multiple active sessions detected; select a session and retry"
        }
        "终端已有选择器，请先退出后重试" => {
            "A selector is already open in the terminal; exit it and retry"
        }
        "探测前会话智能体已变化，请刷新后重试" => {
            "Session agent changed before probing; refresh and retry"
        }
        "探测启动命令必须直接调用原生智能体，不支持 shell/环境或预设包装器" => {
            "Probe command must launch the native agent directly without shell wrappers"
        }
        "探测结果超过50个模型，未保存；请缩小选择器范围" => {
            "Probe found more than 50 models and did not save; narrow the selector"
        }
        "未检测到模型选择器标题" => "Model selector title was not detected",
        "未在模型选择器列表行中找到合法模型名" => {
            "No valid model name found in model selector list"
        }
        "等待模型选择器超时" => "Timed out waiting for model selector",
        "无法回读确认模型命令；未发送 Enter" => {
            "Unable to read back model command confirmation; Enter was not sent"
        }
        "无效子进程 PID" => "Invalid child process PID",
        "拒绝回收服务自身或系统进程" => "Refusing to terminate service or system processes",
        "无法读取 tmux pane pid" => "Unable to read tmux pane PID",
        "打开终端进程 pidfd 失败（不降级为裸 PID 信号）" => {
            "Failed to open terminal process pidfd (not falling back to raw PID signal)"
        }
        "终端输入记录任务失败" => "Terminal input logging task failed",
        "终端可见状态更新任务失败" => "Terminal visibility update task failed",
        "候选账号 ID 无效" => "Invalid candidate account ID",
        "当前账号 ID 无效" => "Invalid current account ID",
        "利器条目名称为空、过长或包含控制字符" => {
            "Workflow item name is empty, too long, or contains control characters"
        }

        _ => return None,
    })
}

fn pattern_translation(message: &str) -> Option<String> {
    const PROXY_HINT_SUFFIX: &str = "。当前未启用应用内代理，且服务不继承 shell 里的代理环境；请在“代理”页启用可用代理后重试。";
    const PROXY_HINT_EN: &str = ". In-app proxy is not enabled and the service does not inherit shell proxy env vars; enable a proxy in Settings -> Network -> Proxies and retry.";
    if let Some(prefix) = message.strip_suffix(PROXY_HINT_SUFFIX) {
        let translated_prefix = translate_to_en(prefix);
        return Some(format!("{translated_prefix}{PROXY_HINT_EN}"));
    }

    // Prefix: English translation + separator + trailing payload
    const PREFIXES: &[(&str, &str)] = &[
        // Login / Auth
        ("登录凭据格式无效: ", "Invalid login credentials format: "),
        ("密码校验任务失败: ", "Password verification task failed: "),
        ("密码哈希任务失败: ", "Password hashing task failed: "),
        ("Argon2id 哈希失败: ", "Argon2id hashing failed: "),
        ("保存新登录凭据失败: ", "Failed to save new login credentials: "),
        ("生成新密码哈希失败: ", "Failed to generate new password hash: "),
        ("无法删除初始登录凭据: ", "Unable to remove initial credentials file: "),
        ("构造会话 cookie 失败: ", "Failed to build session cookie: "),
        ("构造会话签名失败: ", "Failed to build session signature: "),
        ("构造登出 cookie 失败: ", "Failed to build sign-out cookie: "),
        ("构造跨实例签名失败: ", "Failed to build cross-instance signature: "),
        ("验证跨实例签名失败: ", "Failed to verify cross-instance signature: "),
        ("轮换会话密钥失败: ", "Failed to rotate session key: "),
        ("加载会话密钥失败: ", "Failed to load session key: "),
        ("加载登录凭据失败: ", "Failed to load login credentials: "),
        ("序列化凭据失败: ", "Failed to serialize credentials: "),
        // Filesystem
        ("保存文件失败: ", "Failed to save file: "),
        ("读取文件失败: ", "Failed to read file: "),
        ("读取文件信息失败: ", "Failed to read file metadata: "),
        ("读取目录失败: ", "Failed to read directory: "),
        ("读取目录项失败: ", "Failed to read directory entry: "),
        ("检查目标路径失败: ", "Failed to inspect target path: "),
        ("文件不存在: ", "File does not exist: "),
        ("目录不存在: ", "Directory does not exist: "),
        ("父目录不存在: ", "Parent directory does not exist: "),
        ("路径不存在: ", "Path does not exist: "),
        ("重命名失败: ", "Rename failed: "),
        ("读取原始 config.toml 失败: ", "Failed to read original config.toml: "),
        ("读取项目图标失败: ", "Failed to read project icon: "),
        ("项目图标不存在: ", "Project icon does not exist: "),
        ("项目图标不可访问: ", "Project icon is not accessible: "),
        ("创建项目图标响应失败: ", "Failed to build project icon response: "),
        // Config / Auth apply
        ("保存配置文件失败: ", "Failed to save config file: "),
        ("保存 Codex 配置失败: ", "Failed to save Codex config: "),
        ("读取配置文件失败: ", "Failed to read config file: "),
        ("读取配置文件信息失败: ", "Failed to read config file metadata: "),
        ("读取配置目录失败: ", "Failed to read config directory: "),
        ("读取 Codex 配置失败: ", "Failed to read Codex config: "),
        ("读取 Codex 配置目录失败: ", "Failed to read Codex config directory: "),
        ("解析 Codex config.toml 失败: ", "Failed to parse Codex config.toml: "),
        ("更新 Codex config.toml 失败: ", "Failed to update Codex config.toml: "),
        ("回读 Codex config.toml 失败: ", "Failed to read back Codex config.toml: "),
        ("创建配置目录失败: ", "Failed to create config directory: "),
        ("创建 Codex 配置目录失败: ", "Failed to create Codex config directory: "),
        ("读取终端用户失败: ", "Failed to read terminal user: "),
        ("配置文件不存在: ", "Config file does not exist: "),
        ("用户 HOME 不存在: ", "User HOME directory does not exist: "),
        ("API 预设 config 覆盖无效: ", "Invalid API preset config override: "),
        ("API 预设写入后校验失败: ", "API preset post-write validation failed: "),
        ("auth 预设 config 覆盖无效: ", "Invalid auth preset config override: "),
        ("Claude settings 无效: ", "Invalid Claude settings: "),
        ("Claude 全局默认选项或预设覆盖无效: ", "Invalid Claude defaults or preset overrides: "),
        ("保存 API 动态中转上游失败: ", "Failed to save dynamic API relay upstream: "),
        ("保存 Claude 动态中转上游失败: ", "Failed to save dynamic Claude relay upstream: "),
        ("更新 Claude settings 失败: ", "Failed to update Claude settings: "),
        ("读取 Claude settings 失败: ", "Failed to read Claude settings: "),
        ("读取 Claude onboarding 状态失败: .claude.json 格式无效: ", "Failed to read Claude onboarding status: invalid .claude.json: "),
        ("读取 Claude onboarding 状态失败: ", "Failed to read Claude onboarding status: "),
        ("同步项目本地 auth.json 失败: ", "Failed to sync project-local auth.json: "),
        ("同步项目本地 config.toml 失败: ", "Failed to sync project-local config.toml: "),
        ("同步项目本地 model_catalog 失败: ", "Failed to sync project-local model_catalog: "),
        ("清除 auth.json 失败: ", "Failed to clear auth.json: "),
        ("执行 runuser 失败: ", "Failed to execute runuser: "),
        ("更新 API 预设使用计数失败: ", "Failed to update API preset usage count: "),
        ("更新 Claude 预设使用计数失败: ", "Failed to update Claude preset usage count: "),
        ("更新 auth 预设使用计数失败: ", "Failed to update auth preset usage count: "),
        // OpenCode / CodeArts
        ("opencode.json 格式无效: ", "Invalid opencode.json format: "),
        ("写入 opencode.json 任务异常: ", "Failed to run write task for opencode.json: "),
        ("读取 opencode.json 任务异常: ", "Failed to run read task for opencode.json: "),
        ("序列化 opencode.json 失败: ", "Failed to serialize opencode.json: "),
        ("CodeArts 权限配置失败：", "CodeArts permission configuration failed: "),
        // Artifacts
        ("Windows 更新清单格式无效: ", "Invalid Windows update manifest format: "),
        ("读取 Windows 更新清单失败: ", "Failed to read Windows update manifest: "),
        ("读取产物失败: ", "Failed to read artifact: "),
        ("读取产物信息失败: ", "Failed to read artifact metadata: "),
        ("读取产物文件失败: ", "Failed to read artifact file: "),
        ("读取产物索引失败: ", "Failed to read artifact index: "),
        ("写入产物索引失败: ", "Failed to write artifact index: "),
        ("扫描产物目录失败: ", "Failed to scan artifact directory: "),
        ("扫描产物文件失败: ", "Failed to scan artifact files: "),
        ("创建产物目录失败: ", "Failed to create artifact directory: "),
        ("产物不存在: ", "Artifact does not exist: "),
        // FRP
        ("FRP 二进制不存在: ", "FRP binary not found: "),
        ("FRP 配置文件不存在: ", "FRP config file not found: "),
        ("外部 frpc 配置文件不存在: ", "External frpc config file not found: "),
        ("外部 frps 配置文件不存在: ", "External frps config file not found: "),
        ("外部 frpc TOML 格式无效: ", "Invalid external frpc TOML format: "),
        ("启动 frpc 失败: ", "Failed to start frpc: "),
        ("启动 frps 失败: ", "Failed to start frps: "),
        ("检查 FRP 角色状态失败: ", "Failed to inspect FRP role status: "),
        ("检查 frpc 状态失败: ", "Failed to inspect frpc status: "),
        ("检查 frps 状态失败: ", "Failed to inspect frps status: "),
        ("不支持的 frp 压缩包格式: ", "Unsupported frp archive format: "),
        // AGY / CodeBuddy / OAuth
        ("AGY 账号 token 已过期且自动刷新失败: ", "AGY token expired and auto-refresh failed: "),
        ("OAuth 刷新失败 ", "OAuth refresh failed "),
        ("OAuth 刷新请求失败: ", "OAuth refresh request failed: "),
        ("OAuth 刷新响应无法解析: ", "Unable to parse OAuth refresh response: "),
        ("构造 Antigravity 授权链接失败: ", "Failed to build Antigravity auth URL: "),
        ("构造 HTTP 客户端失败: ", "Failed to create HTTP client: "),
        ("解析 Google token 响应失败: ", "Failed to parse Google token response: "),
        ("请求 Google token 端点失败: ", "Failed to request Google token endpoint: "),
        ("请求 fetchAvailableModels 失败: ", "fetchAvailableModels request failed: "),
        ("请求 loadCodeAssist 失败: ", "loadCodeAssist request failed: "),
        ("保存配额缓存失败: ", "Failed to save quota cache: "),
        ("保存账号失败: ", "Failed to save account: "),
        ("响应解析失败: ", "Failed to parse response: "),
        ("请求失败: ", "Request failed: "),
        ("构建 CodeBuddy HTTP 客户端失败: ", "Failed to create CodeBuddy HTTP client: "),
        ("创建 Codex 配额客户端失败: ", "Failed to create Codex quota client: "),
        ("换取 Codex token 失败: ", "Failed to exchange Codex token: "),
        ("等待 Codex 官网授权完成失败: ", "Failed waiting for official Codex sign-in: "),
        ("解析 Codex 配额响应失败: ", "Failed to parse Codex quota response: "),
        ("请求 Codex 配额失败: ", "Codex quota request failed: "),
        ("当前未启用应用内代理，且服务不继承 shell 里的代理环境；请在“代理”页启用可用代理后重试。", "In-app proxy is not enabled and the service does not inherit shell proxy env vars; enable a proxy in Settings -> Network -> Proxies and retry."),
        ("刷新额度失败: ", "Failed to refresh quota: "),
        // Codex Task / Compile Service / Terminal
        ("output_schema 无效: ", "Invalid output_schema: "),
        ("写入编译请求失败: ", "Failed to write compile request: "),
        ("序列化编译请求失败: ", "Failed to serialize compile request: "),
        ("编译入队任务失败: ", "Failed to enqueue build task: "),
        ("部署入队任务失败: ", "Failed to enqueue deploy task: "),
        ("未找到请求 ", "Request not found: "),
        ("无效请求 ID: ", "Invalid request ID: "),
        ("保存文档失败: ", "Failed to save document: "),
        ("文档不存在: ", "Document does not exist: "),
        ("文档目录不存在: ", "Document directory does not exist: "),
        ("终端工作目录不存在: ", "Terminal working directory does not exist: "),
        ("工作目录无效: ", "Invalid working directory: "),
        ("用户身份无效: ", "Invalid user identity: "),
    ];
    for &(prefix, replacement) in PREFIXES {
        if let Some(rest) = message.strip_prefix(prefix) {
            return Some(format!("{replacement}{rest}"));
        }
    }

    // Native login templates (`src/routes/native_login.rs`)
    if let Some(name) = message.strip_suffix(" JSON 格式无效。") {
        return Some(format!("Invalid JSON format in {name}."));
    }
    if let Some(rel) = message.strip_suffix(" 不是普通文件。") {
        return Some(format!("{rel} is not a regular file."));
    }
    if let Some(rel) = message.strip_suffix(" 超过 2 MiB，拒绝备份。") {
        return Some(format!("{rel} exceeds 2 MiB; backup rejected."));
    }
    if let Some(rel) = message
        .strip_prefix("无法检查 ")
        .and_then(|s| s.strip_suffix('。'))
    {
        return Some(format!("Unable to inspect {rel}."));
    }
    if let Some(rel) = message
        .strip_prefix("无法读取 ")
        .and_then(|s| s.strip_suffix('。'))
    {
        return Some(format!("Unable to read {rel}."));
    }

    // Filesystem size limit (`src/filesystem.rs`)
    if let Some(kb) = message
        .strip_prefix("文件超过 ")
        .and_then(|s| s.strip_suffix(" KB，当前页面只支持在线编辑较小的 UTF-8 文本文件。"))
    {
        return Some(format!(
            "File exceeds {kb} KB; only smaller UTF-8 text files can be edited online."
        ));
    }

    // OpenCode / CodeArts patterns
    if let Some(file) = message.strip_suffix(" 超过 2 MiB") {
        return Some(format!("{file} exceeds 2 MiB"));
    }
    if let Some(file) = message.strip_suffix(" 配置格式无效；原文件未覆盖") {
        return Some(format!(
            "Invalid config format in {file}; original file was not overwritten"
        ));
    }
    if let Some(file) = message.strip_suffix(" 顶层必须为对象") {
        return Some(format!("Top level of {file} must be a JSON object"));
    }

    None
}
