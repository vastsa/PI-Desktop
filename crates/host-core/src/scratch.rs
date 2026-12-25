//! Per-session scratch directories (D114).
//!
//! Temporary files an agent turn produces (intermediate scripts, downloaded
//! data, drafts) live under `<data_dir>/scratch/<session_id>/` instead of the
//! user's workspace, so the project directory and git status stay clean.
//! Lifecycle: created lazily on first use, removed with the
//! session, swept at startup for orphans and stale entries.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Stale scratch dirs older than this are removed by the startup sweep even
/// if their session still exists (spec 03-tools-and-permissions §scratch).
const MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// Session ids come from our own DB (UUIDs), but stay defensive: an id that
/// could traverse out of the scratch base gets no directory at all.
pub(crate) fn safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn base_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("scratch")
}

/// Absolute scratch directory for a session, or None for unsafe ids.
pub fn session_dir(data_dir: &Path, session_id: &str) -> Option<PathBuf> {
    if !safe_session_id(session_id) {
        return None;
    }
    Some(base_dir(data_dir).join(session_id))
}

pub fn ensure_directory(path: &Path) -> std::io::Result<bool> {
    ensure_directories(path, true)
}

/// A late output writer must never recreate a retired session directory.
pub(crate) fn ensure_output_directory(path: &Path) -> std::io::Result<bool> {
    ensure_directories(path, false)
}

fn ensure_directories(path: &Path, create_parent: bool) -> std::io::Result<bool> {
    let Some(parent) = path.parent() else {
        return Ok(false);
    };
    for directory in [parent, path] {
        let metadata = match std::fs::symlink_metadata(directory) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if !create_parent && directory == parent {
                    return Ok(false);
                }
                let builder = &mut std::fs::DirBuilder::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(0o700);
                }
                if let Err(error) = builder.create(directory) {
                    if error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(error);
                    }
                }
                std::fs::symlink_metadata(directory)?
            }
            Err(error) => return Err(error),
        };
        if !metadata.is_dir() {
            return Ok(false);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

const PENDING_REMOVAL_PREFIX: &str = ".pending-removal-";
static REMOVAL_SLOT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn retire_session_dir(data_dir: &Path, session_id: &str) {
    let Some(dir) = session_dir(data_dir, session_id) else {
        return;
    };
    retire_owned_directory(&dir);
}

pub(crate) fn retire_owned_directory(dir: &Path) {
    if !dir.parent().is_some_and(|parent| {
        std::fs::symlink_metadata(parent).is_ok_and(|metadata| metadata.is_dir())
    }) {
        return;
    }
    if !std::fs::symlink_metadata(dir).is_ok_and(|metadata| metadata.is_dir()) {
        return;
    }
    let pending = dir.with_file_name(format!("{PENDING_REMOVAL_PREFIX}{}", uuid::Uuid::new_v4()));
    // Detach the old directory before a worker can touch it or its name can be reused.
    match std::fs::rename(dir, &pending) {
        Ok(()) => schedule_removal(pending),
        Err(error) => {
            tracing::warn!(%error, "could not detach session directory")
        }
    }
}

fn schedule_removal(path: PathBuf) {
    tokio::spawn(async move {
        let _slot = REMOVAL_SLOT.lock().await;
        if let Err(error) = tokio::task::spawn_blocking(move || {
            let started = std::time::Instant::now();
            match std::fs::remove_dir_all(&path) {
                Ok(()) => tracing::info!(
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "session scratch cleanup completed"
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "scratch cleanup failed")
                }
            }
        })
        .await
        {
            tracing::warn!(%error, "session scratch cleanup task failed");
        }
    });
}

pub(crate) fn is_pending_removal(name: &str) -> bool {
    name.strip_prefix(PENDING_REMOVAL_PREFIX)
        .is_some_and(|suffix| uuid::Uuid::parse_str(suffix).is_ok())
}

/// Remove a session's scratch directory (idempotent, best-effort).
#[cfg(test)]
pub fn remove_session_dir(data_dir: &Path, session_id: &str) {
    if let Some(dir) = session_dir(data_dir, session_id) {
        if dir.exists() {
            if let Err(error) = std::fs::remove_dir_all(&dir) {
                tracing::warn!(path = %dir.display(), %error, "scratch cleanup failed");
            }
        }
    }
}

/// Startup sweep: drop scratch dirs whose session no longer exists and dirs
/// untouched for more than MAX_AGE. Covers every path that skipped the
/// regular per-session cleanup (crash, force-quit, external db edits).
pub fn sweep(data_dir: &Path, live_session_ids: &HashSet<String>) {
    let base = base_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&base) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_pending_removal(&name) && std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
            schedule_removal(path);
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|mtime| now.duration_since(mtime).ok())
            .map(|age| age > MAX_AGE)
            .unwrap_or(false);
        if live_session_ids.contains(&name) && !stale {
            continue;
        }
        if let Err(error) = std::fs::remove_dir_all(&path) {
            tracing::warn!(path = %path.display(), %error, "scratch sweep failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn rejects_unsafe_session_ids() {
        let dir = tempdir().unwrap();
        assert!(session_dir(dir.path(), "../evil").is_none());
        assert!(session_dir(dir.path(), "a/b").is_none());
        assert!(session_dir(dir.path(), "").is_none());
        assert!(session_dir(dir.path(), "0b0e9a52-1_ok").is_some());
    }

    #[test]
    fn remove_is_idempotent() {
        let dir = tempdir().unwrap();
        let s = session_dir(dir.path(), "s1").unwrap();
        std::fs::create_dir_all(s.join("sub")).unwrap();
        std::fs::write(s.join("sub/a.txt"), "x").unwrap();
        remove_session_dir(dir.path(), "s1");
        assert!(!s.exists());
        remove_session_dir(dir.path(), "s1");
    }

    #[tokio::test]
    async fn retirement_releases_session_path_before_cleanup_and_preserves_reuse() {
        let root = tempdir().unwrap();
        let slot = REMOVAL_SLOT.lock().await;
        let session = session_dir(root.path(), "s1").unwrap();
        std::fs::create_dir_all(&session).unwrap();
        std::fs::write(session.join("old.txt"), "old").unwrap();

        retire_session_dir(root.path(), "s1");
        assert!(!session.exists());
        let pending = std::fs::read_dir(base_dir(root.path()))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(is_pending_removal(
            pending.file_name().unwrap().to_str().unwrap()
        ));
        assert!(pending.join("old.txt").is_file());
        std::fs::create_dir(&session).unwrap();
        std::fs::write(session.join("new.txt"), "new").unwrap();
        drop(slot);

        tokio::time::timeout(Duration::from_secs(5), async {
            while pending.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(session.join("new.txt")).unwrap(),
            "new"
        );
    }

    #[tokio::test]
    async fn sweep_resumes_detached_scratch_after_restart() {
        let root = tempdir().unwrap();
        let pending =
            base_dir(root.path()).join(format!("{PENDING_REMOVAL_PREFIX}{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&pending).unwrap();
        std::fs::write(pending.join("leftover"), "data").unwrap();
        sweep(root.path(), &HashSet::new());
        tokio::time::timeout(Duration::from_secs(5), async {
            while pending.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn sweep_removes_orphans_keeps_live() {
        let dir = tempdir().unwrap();
        let live = session_dir(dir.path(), "live").unwrap();
        let orphan = session_dir(dir.path(), "orphan").unwrap();
        std::fs::create_dir_all(&live).unwrap();
        std::fs::create_dir_all(&orphan).unwrap();
        let mut ids = HashSet::new();
        ids.insert("live".to_string());
        sweep(dir.path(), &ids);
        assert!(live.exists());
        assert!(!orphan.exists());
    }
}
