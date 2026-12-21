//! Reconciliation of Host-managed command output directories.
//!
//! Only files referenced by a retained `managed-output` version (including
//! `tooLarge` metadata-only versions) stay behind for `sessionArtifacts.target`.
//! Unrecorded regular files, credentials, symbolic links, hard links and
//! unreferenced directories are removed without following links.

use super::session_root;
use crate::db::Database;
use crate::tools::write_scope;
use anyhow::{bail, ensure, Result};
use std::collections::HashSet;
use std::io;
use std::path::{Component, Path, PathBuf};

fn safe_component(value: &str) -> bool {
    let mut components = Path::new(value).components();
    matches!(components.next(), Some(Component::Normal(name)) if !name.is_empty())
        && components.next().is_none()
}

fn retained_outputs(db: &Database, session: &str) -> Result<HashSet<PathBuf>> {
    let mut statement = db.conn().prepare(
        "SELECT turn_id, execution_id, path FROM session_artifact_versions
         WHERE session_id=?1 AND source='managed-output'",
    )?;
    let rows = statement.query_map([session], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut retained = HashSet::new();
    for row in rows {
        let (turn, execution, path) = row?;
        ensure!(
            safe_component(&turn) && safe_component(&execution),
            "unsafe managed output scope"
        );
        let mut relative = PathBuf::from(&turn);
        relative.push(&execution);
        let path = Path::new(&path);
        ensure!(
            !path.as_os_str().is_empty() && path.is_relative(),
            "unsafe managed output path"
        );
        for component in path.components() {
            let Component::Normal(name) = component else {
                bail!("unsafe managed output path");
            };
            if name.is_empty() {
                bail!("unsafe managed output path");
            }
            relative.push(name);
        }
        retained.insert(relative);
    }
    Ok(retained)
}

fn ordinary_root(root: &Path) -> Result<bool> {
    match std::fs::symlink_metadata(root) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            write_scope::check_artifact_directory(root, None)?;
            Ok(true)
        }
        Ok(_) => bail!("session output root is not an ordinary directory"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// Reconcile every Host-managed output directory for one session.
pub(super) fn sweep(db: &Database, session: &str) -> Result<()> {
    let root = session_root(db.data_dir(), session)?.join("outputs");
    if !ordinary_root(&root)? {
        return Ok(());
    }
    let retained = retained_outputs(db, session)?;
    prune_directory(&root, Path::new(""), &retained)
}

/// Reconcile one execution's output directory after capture collection.
/// Sibling executions may still be running, so nothing outside this
/// execution directory is touched.
pub(super) fn sweep_execution(
    db: &Database,
    session: &str,
    turn: &str,
    execution: &str,
) -> Result<()> {
    ensure!(
        safe_component(turn) && safe_component(execution),
        "unsafe managed output scope"
    );
    let root = session_root(db.data_dir(), session)?.join("outputs");
    if !ordinary_root(&root)? {
        return Ok(());
    }
    let relative = PathBuf::from(turn).join(execution);
    let directory = root.join(&relative);
    match std::fs::symlink_metadata(&directory) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        Ok(_) => bail!("session output directory is not an ordinary directory"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    }
    let retained = retained_outputs(db, session)?;
    prune_directory(&root, &relative, &retained)?;
    if !retained.iter().any(|path| path.starts_with(&relative)) {
        match write_scope::remove_artifact_directory(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) if error.kind() == io::ErrorKind::DirectoryNotEmpty => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn prune_directory(root: &Path, relative: &Path, retained: &HashSet<PathBuf>) -> Result<()> {
    let directory = if relative.as_os_str().is_empty() {
        root.to_path_buf()
    } else {
        root.join(relative)
    };
    write_scope::check_artifact_directory(&directory, None)?;
    let entries = std::fs::read_dir(&directory)?;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let child = relative.join(&name);
        let path = directory.join(&name);
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if metadata.is_dir() {
            let needed = retained.iter().any(|path| path.starts_with(&child));
            prune_directory(root, &child, retained)?;
            if !needed {
                match write_scope::remove_artifact_directory(&path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) if error.kind() == io::ErrorKind::DirectoryNotEmpty => {}
                    Err(error) => return Err(error.into()),
                }
            }
        } else if metadata.is_file()
            && !metadata.file_type().is_symlink()
            && retained.contains(&child)
            && write_scope::open_artifact_file(&path).is_ok()
        {
            // Keep the recorded raw output, including metadata-only tooLarge
            // files, so the original path stays locatable.
        } else {
            match write_scope::remove_artifact_entry(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(())
}
