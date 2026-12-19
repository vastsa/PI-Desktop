//! Crash recovery for composed artifact batches. Only a Host-owned intent can
//! authorize recovery; never discover operations by scanning a workspace.
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use anyhow::{ensure, Result};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    mode_error, mode_error_detail, outputs, repository, snapshot, store, ModeDefinition, ModeRun,
    StageComposition, Storage,
};
use crate::db::{now_ms, Database};
use crate::mode_runs::artifacts;

#[path = "workflow_discard.rs"]
mod discard;
pub(crate) use discard::SessionDeletion;

const NS: &str = "modeOutputPublication.v1";

#[derive(Serialize, Deserialize)]
struct Intent {
    root: PathBuf,
    #[serde(default)]
    root_id: Option<String>,
    files: Vec<Entry>,
    committed: bool,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    id: String,
    revision: Option<i64>,
    nonce: Uuid,
    target: PathBuf,
    before: Option<String>,
    after: String,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    original_id: Option<String>,
    #[serde(default)]
    staged_id: Option<String>,
}

fn write_error(error: impl std::fmt::Display) -> anyhow::Error {
    mode_error_detail("MODE_ARTIFACT_WRITE", error)
}

fn conflict() -> anyhow::Error {
    write_error(
        "output recovery conflict; preserve the workspace and check the artifact and backup",
    )
}

fn digest(mut file: &File) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 16384];
    loop {
        let n = std::io::Read::read(&mut file, &mut buffer).map_err(write_error)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(hex::encode(hash.finalize()))
}

fn fingerprint(path: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => digest(&File::open(path).map_err(write_error)?).map(Some),
        Ok(_) => Err(mode_error("MODE_ARTIFACT_PATH")),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(write_error(e)),
    }
}

fn sync_directory(target: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(target.parent().ok_or_else(conflict)?)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = target;
    Ok(())
}

fn relative(
    run: &ModeRun,
    definition: &ModeDefinition,
    id: &str,
    revision: Option<i64>,
) -> Result<String> {
    let artifact = definition.artifact(id).ok_or_else(conflict)?;
    match (artifact.storage == Some(Storage::Snapshot), revision) {
        (true, Some(n)) if n > 0 => Ok(snapshot::substitute_run_id(&artifact.path, &run.id)
            .replace("{{artifact.revision}}", &n.to_string())),
        (false, None) => Ok(outputs::relative(run, id)?.to_owned()),
        _ => Err(conflict()),
    }
}

impl Entry {
    fn sibling(&self, suffix: &str) -> PathBuf {
        self.target
            .with_file_name(format!(".workflow-{}.{suffix}", self.nonce))
    }

    fn verify_parent(&self, root: &Path) -> Result<()> {
        let parent = self.target.parent().ok_or_else(conflict)?;
        ensure!(
            parent.starts_with(root) && fs::canonicalize(parent)? == parent,
            conflict()
        );
        if let Some(id) = &self.parent_id {
            ensure!(discard::directory_id(parent)? == *id, conflict());
        }
        Ok(())
    }

    fn stage(&mut self, root: &Path, text: &str) -> Result<()> {
        self.verify_parent(root)?;
        let staged = self.sibling("tmp");
        let mut file = File::create_new(&staged).map_err(write_error)?;
        file.write_all(text.as_bytes()).map_err(write_error)?;
        file.sync_all().map_err(write_error)?;
        self.staged_id = Some(discard::identity(&file).map_err(write_error)?);
        Ok(())
    }

    fn publish(&self, root: &Path) -> Result<()> {
        self.verify_parent(root)?;
        let staged = self.sibling("tmp");
        ensure!(
            Some(discard::identity(&File::open(&staged)?)?) == self.staged_id
                && fingerprint(&staged)?.as_ref() == Some(&self.after),
            conflict()
        );
        ensure!(fingerprint(&self.target)? == self.before, conflict());
        if self.before.is_some() {
            let backup = self.sibling("bak");
            // Reserve a private name and check link support before touching the
            // original. Rename captures even an editor's last-minute save;
            // never unlink the public name after copying an earlier version.
            fs::hard_link(&staged, &backup).map_err(write_error)?;
            fs::rename(&self.target, &backup).map_err(write_error)?;
            ensure!(fingerprint(&backup)? == self.before, conflict());
            sync_directory(&self.target)?;
        }
        // A same-directory link publishes all bytes at once, without replacing
        // an existing revision or leaving an empty reservation after a crash.
        fs::hard_link(&staged, &self.target).map_err(write_error)?;
        // First publication may have created a whole chain of directories.
        #[cfg(unix)]
        for path in self.target.ancestors().take_while(|path| *path != root) {
            sync_directory(path)?;
        }
        Ok(())
    }

    fn reconcile(&self, committed: bool) -> Result<()> {
        let staged = self.sibling("tmp");
        let backup = self.sibling("bak");
        let mut saved = fingerprint(&backup)?;
        let temp = fingerprint(&staged)?;
        if !committed
            && saved.is_some()
            && temp.is_some()
            && same_file::is_same_file(&backup, &staged).map_err(write_error)?
        {
            // Interrupted between reserving the backup and moving the original.
            fs::remove_file(&backup).map_err(write_error)?;
            saved = None;
        }
        if saved.is_some() && saved != self.before {
            // A concurrent save won the rename race. Put it back only if the
            // public name is still vacant, and keep the evidence for review.
            if !committed && fingerprint(&self.target)?.is_none() {
                fs::hard_link(&backup, &self.target).map_err(write_error)?;
            }
            return Err(conflict());
        }
        if committed {
            // The visible file now belongs to the user. Never revert it, even
            // if it was edited after commit but before cleanup.
            if saved.is_some() {
                fs::remove_file(&backup).map_err(write_error)?;
            }
        } else {
            let current = fingerprint(&self.target)?;
            // Interrupted restore may leave both names for the original.
            // Content equality alone cannot identify a file.
            let original_linked = saved.is_some()
                && current.is_some()
                && same_file::is_same_file(&backup, &self.target).map_err(write_error)?;
            if !original_linked && (saved.is_some() || self.before.is_none()) {
                if let Some(digest) = current {
                    ensure!(
                        digest == self.after
                            && temp.as_ref() == Some(&digest)
                            && same_file::is_same_file(&staged, &self.target)
                                .map_err(write_error)?,
                        conflict()
                    );
                    fs::remove_file(&self.target).map_err(write_error)?;
                }
                if saved.is_some() {
                    fs::hard_link(&backup, &self.target).map_err(write_error)?;
                    sync_directory(&self.target)?;
                }
            } else if !original_linked {
                ensure!(current == self.before, conflict());
            }
            if saved.is_some() {
                fs::remove_file(&backup).map_err(write_error)?;
            }
        }
        if temp.is_some() {
            fs::remove_file(staged).map_err(write_error)?;
        }
        sync_directory(&self.target)
    }
}

/// SQLite normally runs in WAL/NORMAL. Flush the intent before moving files
/// and the verdict before dropping backups, without changing other operations.
struct Durable<'a>(&'a Connection, i64);
impl<'a> Durable<'a> {
    fn begin(conn: &'a Connection) -> Result<Self> {
        let level = conn.pragma_query_value(None, "synchronous", |row| row.get(0))?;
        if level < 2 {
            conn.pragma_update(None, "synchronous", "FULL")?;
        }
        Ok(Self(conn, level))
    }
}
impl Drop for Durable<'_> {
    fn drop(&mut self) {
        if self.1 < 2 && self.0.pragma_update(None, "synchronous", self.1).is_err() {
            tracing::warn!("Could not restore SQLite sync policy after output publication");
        }
    }
}

pub(super) struct Batch<'a> {
    db: &'a Database,
    run_id: String,
    intent: Intent,
    _durable: Option<Durable<'a>>,
}

impl<'a> Batch<'a> {
    pub(super) fn prepare(
        db: &'a Database,
        workspace: &Path,
        run: &ModeRun,
        definition: &ModeDefinition,
        composition: &StageComposition,
        outputs: &BTreeMap<String, String>,
    ) -> Result<Self> {
        recover_run(db, &run.id)?;
        let mut files: Vec<Entry> = Vec::new();
        let root = if outputs.is_empty() {
            PathBuf::new()
        } else {
            fs::canonicalize(workspace).map_err(write_error)?
        };
        for (id, text) in outputs {
            if !outputs::declared(composition).contains(id) || definition.artifact(id).is_none() {
                return Err(mode_error_detail("MODE_ARTIFACT_UNKNOWN", id));
            }
            if text.len() > artifacts::MAX_ARTIFACT_BYTES {
                return Err(mode_error("MODE_ARTIFACT_TOO_LARGE"));
            }
            let revision = if definition
                .artifact(id)
                .is_some_and(|a| a.storage == Some(Storage::Snapshot))
            {
                // Older frozen workflows store snapshots only in SQLite.
                if composition.output.reply.is_none() {
                    continue;
                }
                let last = store::latest(db.conn(), &run.id, id)?.map_or(0, |v| v.revision);
                Some(last.checked_add(1).ok_or_else(conflict)?)
            } else {
                None
            };
            let path = relative(run, definition, id, revision)?;
            let target = artifacts::prepare_target(&root, &path)?;
            if files.iter().any(|f| {
                f.target
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&target.to_string_lossy())
            }) {
                return Err(mode_error("MODE_ARTIFACT_PATH"));
            }
            let before = fingerprint(&target)?;
            ensure!(
                revision.is_none() || before.is_none(),
                write_error("snapshot already exists")
            );
            files.push(Entry {
                id: id.clone(),
                revision,
                nonce: Uuid::new_v4(),
                parent_id: Some(
                    discard::directory_id(target.parent().ok_or_else(conflict)?)
                        .map_err(write_error)?,
                ),
                original_id: before
                    .as_ref()
                    .map(|_| discard::identity(&File::open(&target)?))
                    .transpose()
                    .map_err(write_error)?,
                staged_id: None,
                target,
                before,
                after: hex::encode(Sha256::digest(text.as_bytes())),
            });
        }
        let intent = Intent {
            root_id: if files.is_empty() {
                None
            } else {
                Some(discard::directory_id(&root).map_err(write_error)?)
            },
            root,
            files,
            committed: false,
        };
        let durable = if intent.files.is_empty() {
            None
        } else {
            let guard = Durable::begin(db.conn())?;
            db.conn().execute(
                "INSERT INTO kv(ns,key,value_json,updated_at) VALUES(?1,?2,?3,?4)",
                params![NS, run.id, serde_json::to_string(&intent)?, now_ms()],
            )?;
            Some(guard)
        };
        let mut batch = Self {
            db,
            run_id: run.id.clone(),
            intent,
            _durable: durable,
        };
        if !batch.intent.files.is_empty() {
            // Journal names before creation, then persist their file identities
            // before the stage transaction can move an original or publish.
            let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)?;
            let initial = serde_json::to_string(&batch.intent)?;
            ensure!(
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM kv WHERE ns=?1 AND key=?2 AND value_json=?3)",
                    params![NS, run.id, initial],
                    |row| row.get::<_, bool>(0)
                )?,
                conflict()
            );
            for file in &mut batch.intent.files {
                file.stage(
                    &batch.intent.root,
                    outputs.get(&file.id).ok_or_else(conflict)?,
                )?;
            }
            tx.execute(
                "UPDATE kv SET value_json=?3 WHERE ns=?1 AND key=?2",
                params![NS, run.id, serde_json::to_string(&batch.intent)?],
            )?;
            tx.commit()?;
        }
        Ok(batch)
    }

    pub(super) fn check_revision(&self, id: &str, actual: i64) -> Result<()> {
        if let Some(file) = self.intent.files.iter().find(|f| f.id == id) {
            ensure!(
                file.revision == Some(actual),
                mode_error("MODE_ARTIFACT_REVISION_CONFLICT")
            );
        }
        Ok(())
    }

    pub(super) fn publish(
        &self,
        conn: &Connection,
        outputs: &BTreeMap<String, String>,
    ) -> Result<()> {
        if self.intent.files.is_empty() {
            return Ok(());
        }
        // This change is visible only if the stage, its gates and run commit.
        let changed = conn.execute(
            "UPDATE kv SET value_json=json_set(value_json,'$.committed',json('true'))
            WHERE ns=?1 AND key=?2 AND value_json=?3",
            params![NS, self.run_id, serde_json::to_string(&self.intent)?],
        )?;
        ensure!(changed == 1, conflict());
        for file in &self.intent.files {
            ensure!(outputs.contains_key(&file.id), conflict());
            file.publish(&self.intent.root)?;
        }
        Ok(())
    }
}

impl Drop for Batch<'_> {
    fn drop(&mut self) {
        if !self.intent.files.is_empty() && recover_run(self.db, &self.run_id).is_err() {
            tracing::warn!(run_id=%self.run_id,"Workflow output cleanup pending; recovery will retry");
        }
    }
}

pub(in crate::mode_runs) fn recover_run(db: &Database, id: &str) -> Result<()> {
    if db.kv_get(NS, id)?.is_none() {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)?;
    let Some(value) = db.kv_get(NS, id)? else {
        return Ok(());
    };
    let intent: Intent = serde_json::from_value(value)?;
    let run = repository::by_id(&tx, id)?;
    let root =
        fs::canonicalize(store::working_workspace(&tx, &run.session_id)?).map_err(write_error)?;
    ensure!(root == intent.root, conflict());
    let snapshot = snapshot::require(&tx, &run.snapshot_hash)?;
    for file in intent.files.iter().rev() {
        let path = relative(&run, &snapshot.definition, &file.id, file.revision)?;
        ensure!(snapshot::valid_artifact_path(&path), conflict());
        let expected = root.join(&path);
        let directory_error = || {
            let directory = path.rsplit_once('/').map_or(".", |(dir, _)| dir);
            write_error(format!(
                "Cannot verify workflow output directory '{directory}'. Restore the original output directory and its contents, then retry. Keep any backups."
            ))
        };
        file.verify_parent(&root).map_err(|_| directory_error())?;
        ensure!(
            fs::canonicalize(expected.parent().ok_or_else(conflict)?)
                .map_err(|_| directory_error())?
                .join(expected.file_name().ok_or_else(conflict)?)
                == file.target,
            directory_error()
        );
        file.reconcile(intent.committed)?;
    }
    db.kv_delete(NS, id)?;
    tx.commit()?;
    Ok(())
}

pub(in crate::mode_runs) fn recover_all(db: &Database) -> Result<()> {
    discard::retry_all(db)?;
    let ids = db
        .conn()
        .prepare("SELECT key FROM kv JOIN mode_runs ON mode_runs.id=kv.key WHERE ns=?1")?
        .query_map([NS], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        if recover_run(db, &id).is_err() {
            tracing::warn!(run_id=%id,"Workflow outputs need recovery before reuse");
        }
    }
    Ok(())
}
