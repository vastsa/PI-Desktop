//! A deleted run can never be recovered. Freeze only enough authority to
//! unlink its private names, atomically with deleting the owning session.
use super::{
    conflict, digest, relative, repository, snapshot, store, sync_directory, Durable, Entry,
    Intent, NS,
};
use crate::db::{now_ms, Database};
use anyhow::{ensure, Result};
use rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use uuid::Uuid;

const DISCARD: &str = "modeOutputDiscard.v1";

#[derive(Serialize, Deserialize)]
struct Pending {
    temp: bool,
    backup: bool,
    workspace: PathBuf,
    root: PathBuf,
    root_id: Option<String>,
    relative: String,
    file: Entry,
}

pub(crate) struct SessionDeletion<'a> {
    db: &'a Database,
    tx: Transaction<'a>,
    keys: Vec<String>,
    _durable: Durable<'a>,
}

impl<'a> SessionDeletion<'a> {
    pub(crate) fn begin(db: &'a Database) -> Result<Self> {
        let durable = Durable::begin(db.conn())?;
        Ok(Self {
            db,
            tx: db.conn().unchecked_transaction()?,
            keys: Vec::new(),
            _durable: durable,
        })
    }

    /// The caller retains its own SQL ownership predicate. A rejected delete
    /// or a later failure in a project transaction must leave recovery intact.
    pub(crate) fn delete(
        &mut self,
        session: &str,
        delete_row: impl FnOnce() -> Result<bool>,
    ) -> Result<bool> {
        let ids = self
            .tx
            .prepare_cached(
                "SELECT kv.key FROM mode_runs r JOIN kv ON kv.key=r.id AND kv.ns=?1
                 WHERE r.session_id=?2",
            )?
            .query_map(params![NS, session], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut pending = Vec::new();
        let mut frozen = Vec::new();
        for id in &ids {
            match self.freeze(session, id) {
                Ok(files) => {
                    frozen.push(id);
                    pending.extend(files);
                }
                Err(_) => {
                    tracing::warn!(run_id=%id, "Invalid workflow publication; leaving private files untouched")
                }
            }
        }
        if !delete_row()? {
            return Ok(false);
        }
        for id in frozen {
            self.db.kv_delete(NS, id)?;
        }
        for file in pending {
            let key = Uuid::new_v4().to_string();
            self.tx.execute(
                "INSERT INTO kv(ns,key,value_json,updated_at) VALUES(?1,?2,?3,?4)",
                params![DISCARD, key, serde_json::to_string(&file)?, now_ms()],
            )?;
            self.keys.push(key);
        }
        Ok(true)
    }

    fn freeze(&self, session: &str, id: &str) -> Result<Vec<Pending>> {
        let intent: Intent = serde_json::from_value(self.db.kv_get(NS, id)?.ok_or_else(conflict)?)?;
        let run = repository::owned(&self.tx, session, id)?;
        let snapshot = snapshot::require(&self.tx, &run.snapshot_hash)?;
        let workspace = store::deletion_workspace(&self.tx, session)?;
        let mut pending = Vec::new();
        for file in intent.files {
            let Ok(path) = relative(&run, &snapshot.definition, &file.id, file.revision) else {
                tracing::warn!(run_id=%id, "Unknown workflow output; skipping private files");
                continue;
            };
            pending.push(Pending {
                temp: true,
                backup: file.before.is_some(),
                workspace: workspace.clone(),
                root: intent.root.clone(),
                root_id: intent.root_id.clone(),
                relative: path,
                file,
            });
        }
        Ok(pending)
    }

    pub(crate) fn commit(self) -> Result<()> {
        self.tx.commit()?;
        for key in self.keys {
            retry(self.db, &key);
        }
        Ok(())
    }
}

pub(super) fn retry_all(db: &Database) -> Result<()> {
    let keys = db
        .conn()
        .prepare("SELECT key FROM kv WHERE ns=?1")?
        .query_map([DISCARD], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for key in keys {
        retry(db, &key);
    }
    Ok(())
}

fn retry(db: &Database, key: &str) {
    if discard(db, key).is_err() {
        tracing::warn!(cleanup_id=%key, "Workflow private files could not be verified; discard pending");
    }
}

fn discard(db: &Database, key: &str) -> Result<()> {
    let Some(value) = db.kv_get(DISCARD, key)? else {
        return Ok(());
    };
    let mut pending: Pending = serde_json::from_value(value)?;
    pending.verify()?;
    // One unreadable sibling must not retain the other. In particular the
    // backup may be a reservation hard-linked to the temporary file.
    let backup = pending.backup && pending.unlink(true).is_err();
    let temp = pending.temp && pending.unlink(false).is_err();
    pending.verify()?;
    sync_directory(&pending.file.target)?;
    if backup || temp {
        if (backup, temp) != (pending.backup, pending.temp) {
            pending.backup = backup;
            pending.temp = temp;
            db.kv_set(DISCARD, key, &serde_json::to_value(pending)?)?;
        }
        return Err(conflict());
    }
    db.kv_delete(DISCARD, key)
}

impl Pending {
    fn verify(&self) -> Result<()> {
        ensure!(
            self.workspace.is_absolute()
                && self.root.is_absolute()
                && fs::canonicalize(&self.workspace)? == self.root,
            conflict()
        );
        if let Some(id) = &self.root_id {
            ensure!(directory_id(&self.root)? == *id, conflict());
        }
        ensure!(
            snapshot::valid_artifact_path(&self.relative) && self.file.nonce.get_version_num() == 4,
            conflict()
        );
        self.file.verify_parent(&self.root)?;
        let expected = self.root.join(&self.relative);
        let parent = fs::canonicalize(expected.parent().ok_or_else(conflict)?)?;
        ensure!(
            parent.join(expected.file_name().ok_or_else(conflict)?) == self.file.target,
            conflict()
        );
        Ok(())
    }

    fn unlink(&self, backup: bool) -> Result<()> {
        let entry = &self.file;
        let path = entry.sibling(if backup { "bak" } else { "tmp" });
        ensure!(path != entry.target, conflict());
        match fs::symlink_metadata(&path) {
            Ok(meta) => ensure!(meta.is_file(), conflict()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        }
        let file = open_private(&path)?;
        ensure!(file.metadata()?.is_file(), conflict());
        let id = identity(&file)?;
        let staged = entry.staged_id.as_ref().is_none_or(|saved| *saved == id);
        let original = entry.original_id.as_ref().is_none_or(|saved| *saved == id);
        ensure!(staged || (backup && original), conflict());
        let digest = digest(&file)?;
        let linked = |other: &Path| -> Result<bool> {
            match fs::symlink_metadata(other) {
                Ok(meta) if meta.is_file() => Ok(identity(&File::open(other)?)? == id),
                Ok(_) => Ok(false),
                Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
                Err(e) => Err(e.into()),
            }
        };
        let owned = if backup {
            (original && entry.before.as_ref() == Some(&digest))
                || (staged
                    && digest == entry.after
                    && (entry.staged_id.is_some() || linked(&entry.sibling("tmp"))?))
        } else {
            // An in-place edit also changed the bytes under the private link.
            staged && (digest == entry.after || linked(&entry.target)?)
        };
        ensure!(owned, conflict());
        self.verify()?;
        remove_private(&file, &path)
    }
}

pub(super) fn directory_id(path: &Path) -> io::Result<String> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
        };
        options
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
    }
    let dir = options.open(path)?;
    if !dir.metadata()?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    identity(&dir)
}

#[cfg(windows)]
pub(super) fn identity(file: &File) -> io::Result<String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: a live file handle and a writable output structure.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(format!(
        "{}:{}:{}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}

#[cfg(unix)]
pub(super) fn identity(file: &File) -> io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    // Inodes can be recycled immediately after unlink. Include birth time on
    // filesystems that expose it; ctime changes on hard-link operations.
    let birth = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    Ok(format!("{}:{}:{birth}", meta.dev(), meta.ino()))
}

#[cfg(windows)]
fn open_private(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_SHARE_READ,
    };
    File::options()
        .access_mode(FILE_GENERIC_READ | DELETE)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(windows)]
fn remove_private(file: &File, _path: &Path) -> Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: delete the verified handle, never reopen a potentially swapped name.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(unix)]
fn open_private(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

#[cfg(unix)]
fn remove_private(file: &File, path: &Path) -> Result<()> {
    ensure!(
        identity(file)? == identity(&open_private(path)?)?,
        conflict()
    );
    fs::remove_file(path)?;
    Ok(())
}
