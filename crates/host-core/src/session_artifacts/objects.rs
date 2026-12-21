use super::{session_root, Capture, Outcome};
use crate::db::{now_ms, Database};
use crate::tools::{ignore_rules, write_scope};
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const MAX_OBJECT: u64 = 16 * 1024 * 1024;

pub(super) struct Version<'a> {
    pub source: &'static str,
    pub name: &'a str,
    pub path: &'a Path,
    pub expected: Option<&'a str>,
    pub job_id: Option<&'a str>,
    pub outcome: Outcome,
}

struct Staged(Option<PathBuf>);

impl Drop for Staged {
    fn drop(&mut self) {
        let Some(path) = self.0.take() else { return };
        if let Err(error) = write_scope::discard_artifact_object(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("could not remove unreferenced artifact object");
            }
        }
    }
}

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn read_bounded(file: std::fs::File, size: u64) -> Result<Vec<u8>> {
    ensure!(size <= MAX_OBJECT, "artifact too large");
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == size, "artifact size changed");
    Ok(bytes)
}

fn stored(connection: &Connection, session: &str, hash: &str) -> Result<Option<String>> {
    Ok(connection
        .query_row(
            "SELECT object_id FROM session_artifact_objects WHERE session_id=?1 AND digest=?2",
            params![session, hash],
            |row| row.get(0),
        )
        .optional()?)
}

impl Capture {
    pub(super) fn record(&self, version: Version<'_>) -> Result<()> {
        let data = self
            .root
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| anyhow::anyhow!("invalid storage root"))?;
        let protected = version.path.iter().any(|part| {
            matches!(
                part.to_string_lossy().to_ascii_lowercase().as_str(),
                ".ssh" | ".aws" | ".gnupg" | ".git" | ".netrc" | ".git-credentials"
            )
        });
        ensure!(
            !protected && !ignore_rules::is_sensitive_path(version.path),
            "sensitive path"
        );
        if version.path.starts_with(data) {
            ensure!(
                version.path.starts_with(self.outputs())
                    || version
                        .path
                        .starts_with(data.join("scratch").join(&self.session_id))
                    || version
                        .path
                        .starts_with(data.join("visualizations").join(&self.session_id)),
                "private host path"
            );
        }
        let file = write_scope::open_artifact_file(version.path)?;
        if let Some(handle) = &self.output_handle {
            handle.verify(&self.outputs())?;
        }
        let size = file.metadata()?.len();
        // Single-file safety only: the raw output stays in place and remains
        // locatable; its bytes are simply not copied into the object store.
        let unavailable = (size > MAX_OBJECT).then_some("tooLarge");
        let object_id = Uuid::new_v4().to_string();
        let mut staged = Staged(None);
        let mut damaged = None;
        let mut hash = None;
        let mut content = None;
        if unavailable.is_none() {
            let bytes = read_bounded(file, size)?;
            let actual = digest(&bytes);
            ensure!(
                version.expected.is_none_or(|expected| expected == actual),
                "file changed after review"
            );
            let existing = {
                let state = self.state.blocking_lock();
                stored(state.db.conn(), &self.session_id, &actual)?
            };
            let available = existing
                .as_deref()
                .is_some_and(|id| read(data, &self.session_id, id, &actual, size).is_ok());
            if !available {
                damaged = existing;
                let directory = self.root.join("objects");
                let path = directory.join(&object_id);
                let base = self
                    .root
                    .parent()
                    .ok_or_else(|| anyhow::anyhow!("invalid artifact root"))?;
                write_scope::create_artifact_object(&path, base, &bytes)?;
                staged.0 = Some(path);
            }
            hash = Some(actual);
            content = Some(bytes);
        }
        let size = i64::try_from(size)?;
        let state = self.state.blocking_lock();
        let transaction = state.db.conn().unchecked_transaction()?;
        let valid: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM turns AS origin JOIN messages AS prompt
               ON prompt.session_id=origin.session_id AND prompt.turn_id=origin.id
               WHERE origin.session_id=?1 AND origin.id=?2 AND prompt.role='user' AND prompt.user_round=1)",
            params![self.session_id, self.turn_id],
            |row| row.get(0),
        )?;
        if !valid {
            ensure!(version.source != "declared", "missing artifact user round");
            return Ok(());
        }
        let mut retained = false;
        if let Some(actual) = hash.as_deref() {
            let current = stored(&transaction, &self.session_id, actual)?;
            if current.is_some() && current == damaged {
                transaction.execute(
                    "UPDATE session_artifact_objects SET object_id=?3 WHERE session_id=?1 AND digest=?2",
                    params![self.session_id, actual, object_id],
                )?;
                retained = true;
            } else if current.is_none() {
                if staged.0.is_none() {
                    let bytes = content
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("missing artifact bytes"))?;
                    let directory = self.root.join("objects");
                    let path = directory.join(&object_id);
                    let base = self
                        .root
                        .parent()
                        .ok_or_else(|| anyhow::anyhow!("invalid artifact root"))?;
                    write_scope::create_artifact_object(&path, base, bytes)?;
                    staged.0 = Some(path);
                }
                transaction.execute(
                    "INSERT INTO session_artifact_objects(session_id,digest,object_id,size) VALUES (?1,?2,?3,?4)",
                    params![self.session_id, actual, object_id, size],
                )?;
                retained = true;
            }
        }
        transaction.execute(
            "INSERT INTO session_artifact_versions
             (id,session_id,turn_id,tool_call_id,execution_id,job_id,source,path,outcome,digest,size,unavailable,created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![Uuid::new_v4().to_string(), self.session_id, self.turn_id, self.call_id,
                self.execution_id, version.job_id, version.source, version.name, version.outcome.label(),
                hash, size, unavailable, now_ms()],
        )?;
        let revision = transaction.last_insert_rowid();
        transaction.commit()?;
        drop(state);
        crate::rpc::send_notification(
            &self.notifications,
            "sessionArtifacts.changed",
            serde_json::json!({"sessionId":self.session_id,"revision":revision}),
        );
        if retained {
            staged.0 = None;
        }
        Ok(())
    }
}

pub(super) fn read(
    data: &Path,
    session: &str,
    id: &str,
    expected: &str,
    size: u64,
) -> Result<Vec<u8>> {
    let object = Uuid::parse_str(id)?.to_string();
    let path = session_root(data, session)?.join("objects").join(object);
    let bytes = read_bounded(write_scope::open_artifact_file(&path)?, size)?;
    ensure!(
        digest(&bytes) == expected,
        "artifact integrity check failed"
    );
    Ok(bytes)
}

pub(super) fn sweep(db: &Database, session: &str) -> Result<()> {
    let directory = session_root(db.data_dir(), session)?.join("objects");
    if !directory.try_exists()? {
        return Ok(());
    }
    write_scope::check_artifact_directory(&directory, None)?;
    db.conn().execute(
        "DELETE FROM session_artifact_objects AS obj WHERE session_id=?1 AND NOT EXISTS
        (SELECT 1 FROM session_artifact_versions AS ver WHERE ver.session_id=?1 AND ver.digest=obj.digest)",
        [session],
    )?;
    let mut statement = db
        .conn()
        .prepare("SELECT object_id FROM session_artifact_objects WHERE session_id=?1")?;
    let ids = statement
        .query_map([session], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name.to_str() else { continue };
        if !ids.contains(id) && Uuid::parse_str(id).is_ok() && entry.file_type()?.is_file() {
            write_scope::discard_artifact_object(&entry.path())?;
        }
    }
    Ok(())
}
