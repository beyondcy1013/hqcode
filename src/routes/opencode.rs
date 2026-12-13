use std::{fs, io, path::Path, sync::Mutex};

use axum::{Json, extract::State, routing::get};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::{ApiResult, AppError, AppState};

// Serialize short read-modify-write updates to opencode.json on the blocking pool.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Deserialize)]
struct UpdateOpenCodeOptionsRequest {
    allow_all_permissions: bool,
}

pub(super) fn routes() -> axum::Router<AppState> {
    axum::Router::new().route("/api/auth/opencode-options", get(get_options).put(update_options))
}

async fn get_options(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let path = config_path(&state)?;
    let root = read_config(&path).await?;
    Ok(Json(serde_json::json!({
        "allowAllPermissions": root.get("permission") == Some(&Value::String("allow".to_string())),
    })))
}

async fn update_options(
    State(state): State<AppState>,
    Json(payload): Json<UpdateOpenCodeOptionsRequest>,
) -> ApiResult<Json<Value>> {
    let path = config_path(&state)?;
    write_options(&path, payload.allow_all_permissions).await?;
    Ok(Json(serde_json::json!({
        "ok": true,
        "allowAllPermissions": payload.allow_all_permissions,
    })))
}

async fn write_options(path: &Path, allow_all_permissions: bool) -> ApiResult<()> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || write_options_sync(&path, allow_all_permissions))
        .await
        .map_err(|error| AppError::internal(format!("写入 opencode.json 任务异常: {error}")))?
}

fn write_options_sync(path: &Path, allow_all_permissions: bool) -> ApiResult<()> {
    let _guard = crate::lock_or_recover!(WRITE_LOCK.lock());
    validate_target_path(path)?;
    let mut root = read_config_sync(path)?;
    if allow_all_permissions {
        root.insert("permission".to_string(), Value::String("allow".to_string()));
    } else {
        root.insert("permission".to_string(), Value::String("ask".to_string()));
    }
    root.entry("$schema")
        .or_insert_with(|| Value::String("https://opencode.ai/config.json".to_string()));
    let content = serde_json::to_vec_pretty(&Value::Object(root))
        .map_err(|error| AppError::internal(format!("序列化 opencode.json 失败: {error}")))?;
    crate::private_file::write_atomic_with_parent(path, &content)
        .map_err(|error| map_private_file_error("写入 opencode.json 失败", error))
}

fn config_path(state: &AppState) -> ApiResult<std::path::PathBuf> {
    Ok(state.workspace_root().join("opencode.json"))
}

async fn read_config(path: &Path) -> ApiResult<Map<String, Value>> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || read_config_sync(&path))
        .await
        .map_err(|error| AppError::internal(format!("读取 opencode.json 任务异常: {error}")))?
}

fn read_config_sync(path: &Path) -> ApiResult<Map<String, Value>> {
    if !validate_target_path(path)? {
        return Ok(Map::new());
    }
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => "{}".to_string(),
        Err(error) => return Err(AppError::internal(format!("读取 opencode.json 失败: {error}"))),
    };
    let value: Value = serde_json::from_str(&content)
        .map_err(|error| AppError::bad_request(format!("opencode.json 格式无效: {error}")))?;
    value
        .as_object()
        .cloned()
        .ok_or_else(|| AppError::bad_request("opencode.json 顶层必须是对象。"))
}

fn validate_target_path(path: &Path) -> ApiResult<bool> {
    crate::private_file::validate_optional_existing(path)
        .map_err(|error| map_private_file_error("校验 opencode.json 路径失败", error))
}

fn map_private_file_error(prefix: &str, error: io::Error) -> AppError {
    if error.kind() == io::ErrorKind::InvalidData {
        AppError::bad_request(format!("{prefix}: {error}"))
    } else {
        AppError::internal(format!("{prefix}: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::http::StatusCode;

    use super::*;

    struct TempDirGuard(std::path::PathBuf);

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("webclx-opencode-{label}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).expect("temp dir should be created");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn write_options_creates_private_file_and_preserves_existing_keys() {
        let dir = TempDirGuard::new("create");
        let path = dir.path().join("nested").join("opencode.json");

        write_options(&path, true)
            .await
            .expect("write_options should succeed");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::symlink_metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let created = read_config(&path).await.expect("config should read back");
        assert_eq!(created.get("permission"), Some(&Value::String("allow".to_string())));
        assert_eq!(
            created.get("$schema"),
            Some(&Value::String("https://opencode.ai/config.json".to_string()))
        );

        let existing = serde_json::json!({
            "$schema": "https://example.invalid/custom.json",
            "model": "gpt-5",
            "permission": "allow"
        });
        crate::private_file::write_json_atomic(&path, &existing).unwrap();

        write_options(&path, false)
            .await
            .expect("updating existing opencode.json should succeed");

        let updated = read_config(&path)
            .await
            .expect("updated config should read back");
        assert_eq!(updated.get("permission"), Some(&Value::String("ask".to_string())));
        assert_eq!(updated.get("model"), Some(&Value::String("gpt-5".to_string())));
        assert_eq!(
            updated.get("$schema"),
            Some(&Value::String("https://example.invalid/custom.json".to_string()))
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::symlink_metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_options_rejects_symlink_target() {
        use std::os::unix::fs::symlink;

        let dir = TempDirGuard::new("symlink");
        let real_target = dir.path().join("real-target.json");
        fs::write(&real_target, br#"{"permission":"ask"}"#).unwrap();

        let link_path = dir.path().join("opencode.json");
        symlink(&real_target, &link_path).unwrap();

        let err = write_options(&link_path, true)
            .await
            .expect_err("symlink target must be rejected");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert_eq!(fs::read_to_string(&real_target).unwrap(), r#"{"permission":"ask"}"#);
        assert!(
            fs::symlink_metadata(&link_path)
                .unwrap()
                .file_type()
                .is_symlink()
        );

        let read_err = read_config(&link_path)
            .await
            .expect_err("reading symlink target must be rejected");
        assert_eq!(read_err.status, StatusCode::BAD_REQUEST);

        let dangling_link = dir.path().join("dangling.json");
        symlink(dir.path().join("missing.json"), &dangling_link).unwrap();
        let dangling_err = write_options(&dangling_link, true)
            .await
            .expect_err("dangling symlink target must be rejected");
        assert_eq!(dangling_err.status, StatusCode::BAD_REQUEST);
        assert!(
            fs::symlink_metadata(&dangling_link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
    }
}
