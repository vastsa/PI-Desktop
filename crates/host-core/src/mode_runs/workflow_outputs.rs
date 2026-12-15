//! Declared workflow outputs, immutable revision records, and workspace publication.

use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use anyhow::Result;
use rusqlite::Connection;

use super::super::artifacts;
use super::super::composition_snapshot::{StageComposition, Storage};
use super::super::model::ModeRun;
use super::super::snapshot::{self, ModeArtifact, ModeDefinition};
use super::super::workflow_store::{self as store, ArtifactVersion};
use super::super::{mode_error, mode_error_detail};

pub(super) fn declared(composition: &StageComposition) -> &[String] {
    composition
        .output
        .artifacts
        .as_deref()
        .or_else(|| {
            composition
                .output
                .artifact
                .as_ref()
                .map(std::slice::from_ref)
        })
        .unwrap_or_default()
}

pub(super) fn relative<'a>(run: &'a ModeRun, id: &str) -> Result<&'a str> {
    run.artifact_paths
        .get(id)
        .map(String::as_str)
        .ok_or_else(|| snapshot::invalid("missing artifact path"))
}

pub(super) fn read_working(workspace: &Path, path: &str) -> Result<Option<String>> {
    // Like the legacy reader, enforce workspace containment and the read cap.
    // Unlike it, do not misreport unexpected I/O errors as failed checks.
    const READ_LIMIT: u64 = 1024 * 1024;
    if !snapshot::valid_artifact_path(path) {
        return Err(mode_error("MODE_ARTIFACT_PATH"));
    }
    let root = fs::canonicalize(workspace).map_err(path_error)?;
    let resolved = match fs::canonicalize(root.join(path)) {
        Ok(resolved) if resolved.starts_with(&root) => resolved,
        Ok(_) => {
            return Err(mode_error_detail(
                "MODE_ARTIFACT_PATH",
                "path leaves workspace",
            ))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(path_error(error)),
    };
    let meta = fs::metadata(&resolved).map_err(path_error)?;
    if !meta.is_file() {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    fs::File::open(&resolved)
        .and_then(|file| file.take(READ_LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|error| mode_error_detail("MODE_ARTIFACT_READ", error))?;
    if bytes.len() as u64 > READ_LIMIT {
        return Err(mode_error("MODE_ARTIFACT_TOO_LARGE"));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|error| mode_error_detail("MODE_ARTIFACT_READ", error))
}

pub(super) struct Submissions {
    snapshots: BTreeMap<String, ArtifactVersion>,
    files: FileBatch,
}

impl Submissions {
    pub(super) fn write(
        conn: &Connection,
        workspace: &Path,
        run: &ModeRun,
        definition: &ModeDefinition,
        composition: &StageComposition,
        turn_id: &str,
        outputs: BTreeMap<String, String>,
    ) -> Result<Self> {
        let declared = declared(composition);
        for (id, text) in &outputs {
            if !declared.contains(id) || definition.artifact(id).is_none() {
                return Err(mode_error_detail("MODE_ARTIFACT_UNKNOWN", id));
            }
            if text.len() > artifacts::MAX_ARTIFACT_BYTES {
                return Err(mode_error("MODE_ARTIFACT_TOO_LARGE"));
            }
        }
        let modern = composition.output.reply.is_some();
        let mut snapshots = BTreeMap::new();
        let mut files = FileBatch::default();
        for (id, text) in outputs {
            let artifact = definition
                .artifact(&id)
                .ok_or_else(|| snapshot::invalid("unknown output"))?;
            if artifact.storage == Some(Storage::Snapshot) {
                let version = store::submit(conn, run, turn_id, &id, &text)?;
                if modern {
                    let path = snapshot::substitute_run_id(&artifact.path, &run.id)
                        .replace("{{artifact.revision}}", &version.revision.to_string());
                    files.stage(workspace, &path, &text, true)?;
                }
                snapshots.insert(id, version);
            } else {
                let path = relative(run, &id)?;
                if modern {
                    files.stage(workspace, path, &text, false)?;
                } else {
                    artifacts::write(workspace, path, &text)?;
                }
            }
        }
        files.publish()?;
        Ok(Self { snapshots, files })
    }

    pub(super) fn version(&self, id: &str) -> Option<&ArtifactVersion> {
        self.snapshots.get(id)
    }

    pub(super) fn text(
        &self,
        workspace: &Path,
        run: &ModeRun,
        artifact: &ModeArtifact,
        modern: bool,
    ) -> Result<Option<String>> {
        if artifact.storage == Some(Storage::Snapshot) {
            return Ok(self
                .version(&artifact.id)
                .map(|version| version.content.clone()));
        }
        let path = relative(run, &artifact.id)?;
        if modern {
            read_working(workspace, path)
        } else {
            artifacts::read(workspace, path)
        }
    }

    /// Keep the published files only after the caller's SQL commit succeeds.
    pub(super) fn commit(mut self) {
        self.files.committed = true;
    }
}

#[derive(Default)]
struct FileBatch {
    files: Vec<PreparedFile>,
    committed: bool,
}

struct PreparedFile {
    staged: PathBuf,
    target: PathBuf,
    immutable: bool,
    backup: Option<PathBuf>,
    published: bool,
}

fn path_error(error: impl std::fmt::Display) -> anyhow::Error {
    mode_error_detail("MODE_ARTIFACT_PATH", error)
}

fn write_error(error: std::io::Error) -> anyhow::Error {
    mode_error_detail("MODE_ARTIFACT_WRITE", error)
}

impl FileBatch {
    fn stage(
        &mut self,
        workspace: &Path,
        relative: &str,
        text: &str,
        immutable: bool,
    ) -> Result<()> {
        if !snapshot::valid_artifact_path(relative) {
            return Err(mode_error("MODE_ARTIFACT_PATH"));
        }
        let (parent, name) = relative.rsplit_once('/').unwrap_or(("", relative));
        let random = format!(".workflow-{}.tmp", uuid::Uuid::new_v4());
        let temp = if parent.is_empty() {
            random
        } else {
            format!("{parent}/{random}")
        };
        // Reuse the artifact writer's workspace and symlink containment checks.
        let root = fs::canonicalize(workspace).map_err(path_error)?;
        artifacts::write(workspace, &temp, text)?;
        let directory = fs::canonicalize(root.join(parent)).map_err(path_error)?;
        if !directory.starts_with(&root) {
            return Err(path_error("output parent leaves workspace"));
        }
        let temp_name = Path::new(&temp)
            .file_name()
            .ok_or_else(|| path_error("missing staging filename"))?;
        let staged = directory.join(temp_name);
        let target = directory.join(name);
        if self.files.iter().any(|file| {
            file.target
                .to_string_lossy()
                .eq_ignore_ascii_case(&target.to_string_lossy())
        }) {
            remove_temp(&staged);
            return Err(path_error("workflow output paths resolve to the same file"));
        }
        self.files.push(PreparedFile {
            staged,
            target,
            immutable,
            backup: None,
            published: false,
        });
        Ok(())
    }

    fn publish(&mut self) -> Result<()> {
        for file in &mut self.files {
            if file.immutable {
                // Reserve a new name without replacing any disk entry. SQLite
                // remains the authority for reviewed bytes, never this copy.
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&file.target)
                    .map_err(write_error)?;
                file.published = true;
            } else {
                match fs::symlink_metadata(&file.target) {
                    Ok(meta) if meta.is_file() || meta.is_symlink() => {
                        let backup = file.staged.with_extension("bak");
                        fs::rename(&file.target, &backup).map_err(write_error)?;
                        file.backup = Some(backup);
                    }
                    Ok(_) => return Err(path_error("output target is not a file")),
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(error) => return Err(write_error(error)),
                }
            }
            fs::rename(&file.staged, &file.target).map_err(write_error)?;
            file.published = true;
        }
        Ok(())
    }
}

impl Drop for FileBatch {
    fn drop(&mut self) {
        for file in self.files.iter().rev() {
            if self.committed {
                if let Some(backup) = &file.backup {
                    remove_temp(backup);
                }
            } else if let Some(backup) = &file.backup {
                if let Err(error) = fs::rename(backup, &file.target) {
                    tracing::warn!(%error, "Could not restore workflow output backup");
                }
            } else if file.published {
                remove_temp(&file.target);
            }
            remove_temp(&file.staged);
        }
    }
}

fn remove_temp(path: &Path) {
    if let Err(error) = fs::remove_file(path) {
        if error.kind() != ErrorKind::NotFound {
            tracing::warn!(%error, "Could not remove temporary workflow output");
        }
    }
}
