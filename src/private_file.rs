use std::{
    fs, io,
    io::Write,
    path::{Path, PathBuf},
};

use rand::RngCore;

pub fn validate_existing(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "private path must be a regular file, not a symbolic link",
        ));
    }
    Ok(())
}

pub fn validate_optional_existing(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "private path must be a regular file, not a symbolic link",
                ));
            }
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

pub fn write_atomic(path: &Path, contents: &[u8]) -> io::Result<()> {
    validate_optional_existing(path)?;
    let temporary = private_temporary_path(path);
    let result = write_new(&temporary, contents)
        .and_then(|()| replace(&temporary, path))
        .and_then(|()| crate::atomic_file::sync_parent_directory(path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// Ensures `path`'s parent directory exists (creating missing directories with
/// owner-only permissions on Unix) and writes `contents` atomically with `0o600`.
pub fn write_atomic_with_parent(path: &Path, contents: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
        && !parent.exists()
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(parent)?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir_all(parent)?;
        }
    }
    write_atomic(path, contents)
}

/// Best-effort permission tightening for pre-existing regular private files on
/// load/upgrade. Missing files and symbolic links are left untouched.
pub fn tighten_if_existing_regular(path: &Path) {
    if matches!(validate_optional_existing(path), Ok(true)) {
        let _ = tighten_permissions(path);
    }
}

/// Tightens permissions on an existing regular private file and decodes it as JSON.
/// Missing files, symlinks, and malformed JSON return `None`.
pub fn read_json_tightened<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    tighten_if_existing_regular(path);
    if !matches!(validate_optional_existing(path), Ok(true)) {
        return None;
    }
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
}

/// Serializes `value` as pretty JSON and writes it atomically with `0o600`
/// permissions, creating any missing parent directories with `0o700` on Unix.
pub fn write_json_atomic<T: serde::Serialize + ?Sized>(path: &Path, value: &T) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    write_atomic_with_parent(path, &bytes)
}

fn private_temporary_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("private-file");
    let mut random = [0_u8; 16];
    rand::thread_rng().fill_bytes(&mut random);
    path.with_file_name(format!(".{name}.{}.part", hex::encode(random)))
}

#[cfg(unix)]
fn write_new(path: &Path, contents: &[u8]) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    file.write_all(contents)?;
    file.sync_all()
}

#[cfg(windows)]
fn write_new(path: &Path, contents: &[u8]) -> io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    tighten_permissions(path)?;
    file.write_all(contents)?;
    file.sync_all()
}

#[cfg(not(any(unix, windows)))]
fn write_new(_path: &Path, _contents: &[u8]) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "private files are unsupported on this platform",
    ))
}

#[cfg(unix)]
pub(crate) fn replace(temporary: &Path, destination: &Path) -> io::Result<()> {
    fs::rename(temporary, destination)
}

#[cfg(windows)]
pub(crate) fn replace(temporary: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{REPLACEFILE_WRITE_THROUGH, ReplaceFileW};

    if !destination.exists() {
        match fs::rename(temporary, destination) {
            Ok(()) => return Ok(()),
            Err(error) if !destination.exists() => return Err(error),
            Err(_) => {}
        }
    }

    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let temporary: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: both paths are NUL-terminated UTF-16 buffers valid for this call.
    let replaced = unsafe {
        ReplaceFileW(
            destination.as_ptr(),
            temporary.as_ptr(),
            std::ptr::null(),
            REPLACEFILE_WRITE_THROUGH,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if replaced == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn replace(_temporary: &Path, _destination: &Path) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "private files are unsupported on this platform",
    ))
}

#[cfg(unix)]
pub fn tighten_permissions(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    validate_existing(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

#[cfg(windows)]
pub fn tighten_permissions(path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            },
            DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
            SetFileSecurityW,
        },
    };

    validate_existing(path)?;
    const OWNER_ONLY_SDDL: &str = "D:P(A;;FA;;;OW)(A;;FA;;;SY)(A;;FA;;;BA)";
    let sddl: Vec<u16> = OWNER_ONLY_SDDL.encode_utf16().chain(Some(0)).collect();
    let path: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: sddl is NUL-terminated and descriptor points to writable storage.
    let converted = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            std::ptr::null_mut(),
        )
    };
    if converted == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: descriptor was allocated by the conversion call and remains live until LocalFree.
    let secured = unsafe {
        SetFileSecurityW(
            path.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        )
    };
    // SAFETY: descriptor is the allocation returned by LocalAlloc inside the conversion API.
    unsafe { LocalFree(descriptor.cast()) };
    if secured == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
pub fn tighten_permissions(_path: &Path) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "private files are unsupported on this platform",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_replaces_existing_private_file() {
        let directory = std::env::temp_dir().join(format!(
            "webclx-private-file-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("secret");

        write_atomic(&path, b"first").unwrap();
        write_atomic(&path, b"second").unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"second");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn existing_symbolic_link_is_rejected() {
        use std::os::unix::fs::symlink;

        let directory = std::env::temp_dir().join(format!(
            "webclx-private-symlink-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&directory).unwrap();
        let target = directory.join("target");
        let link = directory.join("secret");
        fs::write(&target, b"outside secret").unwrap();
        symlink(&target, &link).unwrap();

        let error = validate_existing(&link).unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(fs::read(&target).unwrap(), b"outside secret");
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn dangling_symbolic_link_is_not_treated_as_a_missing_private_file() {
        use std::os::unix::fs::symlink;

        let directory = std::env::temp_dir().join(format!(
            "webclx-private-dangling-symlink-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&directory).unwrap();
        let link = directory.join("secret");
        symlink(directory.join("missing-target"), &link).unwrap();

        let error = write_atomic(&link, b"new secret").unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(
            fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn write_atomic_with_parent_and_tighten_enforce_owner_only_mode() {
        use std::os::unix::fs::PermissionsExt;

        let directory = std::env::temp_dir().join(format!(
            "webclx-private-tighten-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let nested = directory.join("sub").join("secret.json");

        write_atomic_with_parent(&nested, br#"{"token":"x"}"#).unwrap();
        assert_eq!(fs::metadata(&nested).unwrap().permissions().mode() & 0o777, 0o600);

        let legacy = directory.join("legacy.json");
        fs::write(&legacy, b"old").unwrap();
        fs::set_permissions(&legacy, fs::Permissions::from_mode(0o644)).unwrap();
        tighten_if_existing_regular(&legacy);
        assert_eq!(fs::metadata(&legacy).unwrap().permissions().mode() & 0o777, 0o600);

        // Missing path must be a harmless no-op.
        tighten_if_existing_regular(&directory.join("missing.json"));

        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn json_atomic_round_trip_tightens_legacy_file_and_ignores_symlinks() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let directory = std::env::temp_dir().join(format!(
            "webclx-private-json-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = directory.join("vault").join("accounts.json");
        let payload = vec!["acc-1".to_string(), "acc-2".to_string()];

        write_json_atomic(&path, &payload).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);

        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let loaded: Vec<String> = read_json_tightened(&path).expect("json should load");
        assert_eq!(loaded, payload);
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);

        let link = directory.join("vault").join("link.json");
        symlink(&path, &link).unwrap();
        assert!(read_json_tightened::<Vec<String>>(&link).is_none());

        fs::remove_dir_all(directory).unwrap();
    }
}
