//! Per-session scratch directories (D114).
//!
//! Temporary files an agent turn produces (intermediate scripts, downloaded
//! data, drafts) live under `<data_dir>/scratch/<session_id>/` instead of the
//! user's workspace, so the project directory and git status stay clean.
//! Lifecycle: created lazily on first mutating tool call, removed with the
//! session, swept at startup for orphans and stale entries.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// Stale scratch dirs older than this are removed by the startup sweep even
/// if their session still exists (spec 03-tools-and-permissions §scratch).
const MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const PENDING_REMOVAL_PREFIX: &str = ".pending-removal-";
static CLEANUP_SLOT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Session ids come from our own DB (UUIDs), but stay defensive: an id that
/// could traverse out of the scratch base gets no directory at all.
fn safe_session_id(session_id: &str) -> bool {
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

/// Detach a session's scratch before queuing its recursive removal.
pub fn remove_session_dir(data_dir: &Path, session_id: &str) {
    let Some(dir) = session_dir(data_dir, session_id) else {
        return;
    };
    retire_directory(&base_dir(data_dir), &dir);
}

fn real_directory(path: &Path) -> io::Result<bool> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::other("scratch directory is a reparse point"));
        }
    }
    if !metadata.is_dir() {
        return Err(io::Error::other("scratch path is not a real directory"));
    }
    Ok(true)
}

fn retire_directory(base: &Path, dir: &Path) {
    let result = (|| -> io::Result<()> {
        if !real_directory(base)? || !real_directory(dir)? {
            return Ok(());
        }
        // Rename within the scratch root so the worker cannot erase a reused session path.
        let pending =
            dir.with_file_name(format!("{PENDING_REMOVAL_PREFIX}{}", uuid::Uuid::new_v4()));
        fs::rename(dir, &pending)?;
        schedule_removal(pending);
        Ok(())
    })();
    if let Err(error) = result {
        tracing::warn!(path = %dir.display(), %error, "could not detach session scratch");
    }
}

fn schedule_removal(path: PathBuf) {
    tokio::spawn(async move {
        let _slot = CLEANUP_SLOT.lock().await;
        let cleanup_path = path.clone();
        let started = Instant::now();
        match tokio::task::spawn_blocking(move || -> io::Result<bool> {
            let base = cleanup_path
                .parent()
                .ok_or_else(|| io::Error::other("missing scratch base"))?;
            if !real_directory(base)? || !real_directory(&cleanup_path)? {
                return Ok(false);
            }
            fs::remove_dir_all(cleanup_path)?;
            Ok(true)
        })
        .await
        {
            Ok(Ok(true)) => tracing::info!(
                path = %path.display(),
                elapsed_ms = started.elapsed().as_millis() as u64,
                "session scratch cleanup completed"
            ),
            Ok(Ok(false)) => {}
            Ok(Err(error)) => {
                tracing::warn!(path = %path.display(), %error, "scratch cleanup failed")
            }
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "scratch cleanup task failed")
            }
        }
    });
}

/// Resume interrupted cleanup and retire orphaned or stale session scratch.
pub fn sweep(data_dir: &Path, live_session_ids: &HashSet<String>) {
    let base = base_dir(data_dir);
    let entries = match real_directory(&base)
        .and_then(|exists| exists.then(|| fs::read_dir(&base)).transpose())
    {
        Ok(Some(entries)) => entries,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(path = %base.display(), %error, "could not scan session scratch");
            return;
        }
    };
    let now = SystemTime::now();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                tracing::warn!(path = %base.display(), %error, "could not read scratch entry");
                continue;
            }
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let path = entry.path();
        if name
            .strip_prefix(PENDING_REMOVAL_PREFIX)
            .is_some_and(|suffix| uuid::Uuid::parse_str(suffix).is_ok())
        {
            schedule_removal(path);
            continue;
        }
        if !safe_session_id(name) {
            continue;
        }
        if live_session_ids.contains(name) {
            match entry.metadata().and_then(|metadata| metadata.modified()) {
                Ok(mtime) if now.duration_since(mtime).is_ok_and(|age| age > MAX_AGE) => {}
                Ok(_) => continue,
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "could not read scratch modification time");
                    continue;
                }
            }
        }
        retire_directory(&base, &path);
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

    #[tokio::test]
    async fn remove_is_idempotent() {
        let dir = tempdir().unwrap();
        let s = session_dir(dir.path(), "s1").unwrap();
        std::fs::create_dir_all(s.join("sub")).unwrap();
        std::fs::write(s.join("sub/a.txt"), "x").unwrap();
        remove_session_dir(dir.path(), "s1");
        assert!(!s.exists());
        remove_session_dir(dir.path(), "s1");
    }

    #[tokio::test]
    async fn removal_detaches_large_scratch_before_recursive_cleanup() {
        let dir = tempdir().unwrap();
        let session = session_dir(dir.path(), "large").unwrap();
        let other = session_dir(dir.path(), "other").unwrap();
        std::fs::create_dir_all(&session).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("keep"), "other session").unwrap();
        for file in 0..2_048 {
            std::fs::File::create(session.join(file.to_string())).unwrap();
        }

        remove_session_dir(dir.path(), "large");

        assert!(!session.exists());
        let detached = std::fs::read_dir(base_dir(dir.path()))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path != &other)
            .expect("recursive removal must not run before the request can return");
        assert!(detached.join("2047").is_file());
        std::fs::create_dir(&session).unwrap();
        std::fs::write(session.join("keep"), "reused path").unwrap();

        tokio::time::timeout(Duration::from_secs(10), async {
            while detached.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("background cleanup did not finish");
        assert_eq!(
            std::fs::read_to_string(session.join("keep")).unwrap(),
            "reused path"
        );
        assert_eq!(
            std::fs::read_to_string(other.join("keep")).unwrap(),
            "other session"
        );
    }

    #[tokio::test]
    async fn sweep_resumes_interrupted_cleanup_without_removing_live_scratch() {
        let dir = tempdir().unwrap();
        let live = session_dir(dir.path(), "live").unwrap();
        let orphan = session_dir(dir.path(), "orphan").unwrap();
        let pending =
            base_dir(dir.path()).join(".pending-removal-47d28f0f-3060-4df9-a34a-ada42f6ca690");
        std::fs::create_dir_all(&live).unwrap();
        std::fs::create_dir_all(&orphan).unwrap();
        std::fs::create_dir_all(&pending).unwrap();
        std::fs::write(pending.join("leftover"), "not yet removed").unwrap();
        sweep(dir.path(), &HashSet::from(["live".to_string()]));
        assert!(live.exists());
        assert!(!orphan.exists());
        assert!(
            pending.join("leftover").exists(),
            "startup must not wait for removal"
        );
        tokio::time::timeout(Duration::from_secs(10), async {
            while std::fs::read_dir(base_dir(dir.path())).unwrap().count() != 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("startup did not finish cleaning up the leftover folders");
        assert!(live.exists());
    }
}
