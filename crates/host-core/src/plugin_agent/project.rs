//! A project run is bound to a registered local primary root, not a caller path.
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};

use crate::db::Database;
use crate::tools::{plugin_agent as files, write_scope};
use crate::workspace::simple_canonicalize;

pub(super) const PROJECT_PERMISSION: &str = "agent.run.project";
pub(super) const WRITE_PERMISSION: &str = "agent.run.project.write";

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Scope {
    pub(super) read_only: Option<bool>,
    pub(super) paths: Option<Vec<String>>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(super) struct Boundary {
    pub(super) read_only: bool,
    prefixes: Option<Vec<files::ProjectPrefix>>,
}

impl Boundary {
    pub(super) fn narrow(
        previous: Option<&Self>,
        scope: Scope,
        project: Option<&Project>,
    ) -> Result<Self> {
        let read_only = scope
            .read_only
            .or_else(|| previous.map(|scope| scope.read_only))
            .unwrap_or(false);
        let prefixes = match scope.paths {
            Some(paths) => {
                let project = project
                    .ok_or_else(|| anyhow!("INVALID_PARAMS: scope.paths requires a project"))?;
                Some(files::project_prefixes(&project.root, &paths)?)
            }
            None => previous.and_then(|scope| scope.prefixes.clone()),
        };
        let widens = previous.is_some_and(|old| {
            (!read_only && old.read_only)
                || old.prefixes.as_ref().is_some_and(|allowed| {
                    prefixes.as_ref().is_none_or(|prefixes| {
                        prefixes.iter().any(|prefix| {
                            !allowed
                                .iter()
                                .any(|old_prefix| old_prefix.permits_prefix(prefix))
                        })
                    })
                })
        });
        if widens {
            bail!("PERMISSION_DENIED: plugin agent session scope cannot be widened");
        }
        Ok(Self {
            read_only,
            prefixes,
        })
    }

    pub(super) fn prefixes(&self) -> Option<&[files::ProjectPrefix]> {
        self.prefixes.as_deref()
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProjectKey {
    pub(super) id: i64,
    created_at: i64,
    path: String,
}

impl ProjectKey {
    fn lookup(db: &Database, id: i64) -> Result<Self> {
        let record = db
            .get_project(id)?
            .ok_or_else(|| anyhow!("NOT_FOUND: plugin agent project not found"))?;
        if db.remote_workspace_for_path(&record.path)?.is_some() {
            bail!("PERMISSION_DENIED: plugin agent projects must be local");
        }
        Ok(Self {
            id,
            created_at: record.created_at,
            path: record.path,
        })
    }
}

pub(super) struct Project {
    pub(super) key: ProjectKey,
    pub(super) root: PathBuf,
    pinned: write_scope::ArtifactDirectory,
}

fn contains(root: &Path, path: &Path) -> bool {
    #[cfg(windows)]
    {
        let root = root.to_string_lossy().to_lowercase();
        let path = path.to_string_lossy().to_lowercase();
        Path::new(&path).starts_with(Path::new(&root))
    }
    #[cfg(not(windows))]
    path.starts_with(root)
}

impl Project {
    pub(super) fn open(db: &Database, id: i64) -> Result<Self> {
        let key = ProjectKey::lookup(db, id)?;
        let unavailable =
            || anyhow!("PERMISSION_DENIED: registered project directory is unavailable or linked");
        let path = Path::new(&key.path);
        let pinned =
            write_scope::pin_existing_artifact_directory(path).map_err(|_| unavailable())?;
        let root = simple_canonicalize(path).map_err(|_| unavailable())?;
        pinned.verify(&root).map_err(|_| unavailable())?;
        let data = simple_canonicalize(db.data_dir())?;
        if contains(&root, &data) || contains(&data, &root) {
            bail!("PERMISSION_DENIED: plugin agent project overlaps host storage");
        }
        Ok(Self { key, root, pinned })
    }

    pub(super) fn memory(&self, db: &Database) -> Result<String> {
        Ok(db
            .project_memory_by_registered_path(&self.key.path)?
            .content)
    }

    pub(super) fn verify(&self, db: &Database) -> Result<()> {
        if ProjectKey::lookup(db, self.key.id)? != self.key
            || self.pinned.verify(&self.root).is_err()
        {
            bail!("CONFLICT: registered plugin agent project changed during the run");
        }
        Ok(())
    }
}
