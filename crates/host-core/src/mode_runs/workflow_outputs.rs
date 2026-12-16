//! Declared workflow outputs, immutable revision records, and workspace publication.

use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;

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
}

impl Submissions {
    pub(super) fn write(
        conn: &Connection,
        batch: &super::publication::Batch<'_>,
        run: &ModeRun,
        definition: &ModeDefinition,
        turn_id: &str,
        outputs: BTreeMap<String, String>,
    ) -> Result<Self> {
        let mut snapshots = BTreeMap::new();
        for (id, text) in &outputs {
            let artifact = definition
                .artifact(id)
                .ok_or_else(|| snapshot::invalid("unknown output"))?;
            if artifact.storage == Some(Storage::Snapshot) {
                let version = store::submit(conn, run, turn_id, id, text)?;
                batch.check_revision(id, version.revision)?;
                snapshots.insert(id.clone(), version);
            }
        }
        batch.publish(conn, &outputs)?;
        Ok(Self { snapshots })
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
}

fn path_error(error: impl std::fmt::Display) -> anyhow::Error {
    mode_error_detail("MODE_ARTIFACT_PATH", error)
}
