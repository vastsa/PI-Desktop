//! Reconciliation of Host-managed command output directories.
//!
//! Retention is conservative: a visible turn's unrecorded regular files are
//! kept because they may be incomplete captures or legacy outputs. Cleanup
//! removes explicitly unsafe entries (credentials, symbolic links, junctions,
//! hard links), hidden turns, and execution directories after a complete,
//! successful settlement. Running captures are protected for their whole
//! lifetime, including intermediate output that is not recorded yet.

use super::session_root;
use crate::db::Database;
use crate::tools::{ignore_rules, write_scope};
use anyhow::{bail, ensure, Result};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

const MAX_ENTRIES: usize = 2048;
const MAX_DEPTH: usize = 32;

fn safe_component(value: &str) -> bool {
    let mut components = Path::new(value).components();
    matches!(components.next(), Some(Component::Normal(name)) if !name.is_empty())
        && components.next().is_none()
}

#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes()
        & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
        != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_metadata: &fs::Metadata) -> bool {
    false
}

fn is_link_like(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink() || is_reparse_point(metadata)
}

fn is_ordinary_dir(metadata: &fs::Metadata) -> bool {
    metadata.is_dir() && !is_link_like(metadata)
}

fn warn_entry(error: impl std::fmt::Display, action: &str) {
    tracing::warn!(%error, action, "session output cleanup skipped one entry");
}

fn remove_entry(path: &Path) -> bool {
    match write_scope::remove_artifact_entry(path) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => true,
        Err(error) => {
            warn_entry(error, "remove");
            false
        }
    }
}

fn remove_empty_dir(path: &Path) {
    match write_scope::remove_artifact_directory(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) if error.kind() == io::ErrorKind::DirectoryNotEmpty => {}
        Err(error) => warn_entry(error, "remove directory"),
    }
}

struct Budget {
    visited: usize,
    stop: bool,
}

impl Budget {
    fn new() -> Self {
        Self {
            visited: 0,
            stop: false,
        }
    }

    fn visit(&mut self) -> bool {
        if self.visited == MAX_ENTRIES {
            tracing::warn!("session output cleanup entry limit reached; leaving the rest in place");
            self.stop = true;
            return false;
        }
        self.visited += 1;
        true
    }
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

fn visible_turns(db: &Database, session: &str) -> Result<HashSet<String>> {
    let mut statement = db.conn().prepare(
        "SELECT DISTINCT turn_id FROM messages
         WHERE session_id=?1 AND role='user' AND user_round=1 AND turn_id IS NOT NULL",
    )?;
    let rows = statement.query_map([session], |row| row.get::<_, String>(0))?;
    let mut turns = HashSet::new();
    for row in rows {
        turns.insert(row?);
    }
    Ok(turns)
}

fn ordinary_root(root: &Path) -> Result<bool> {
    match fs::symlink_metadata(root) {
        Ok(metadata) if is_ordinary_dir(&metadata) => {
            write_scope::check_artifact_directory(root, None)?;
            Ok(true)
        }
        Ok(_) => bail!("session output root is not an ordinary directory"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn turn_visible(relative: &Path, visible: &HashSet<String>) -> bool {
    relative
        .components()
        .next()
        .and_then(|part| part.as_os_str().to_str())
        .is_some_and(|turn| visible.contains(turn))
}

fn path_needed(relative: &Path, needed: &HashSet<PathBuf>) -> bool {
    needed
        .iter()
        .any(|path| path == relative || path.starts_with(relative))
}

/// Reconcile every Host-managed output directory for one session.
///
/// Visible turns keep unrecorded regular files (legacy or failed captures),
/// but lose explicit credentials and links. Hidden turns lose everything
/// except retained records and active executions.
pub(super) fn sweep(db: &Database, session: &str) -> Result<()> {
    let root = session_root(db.data_dir(), session)?.join("outputs");
    if !ordinary_root(&root)? {
        return Ok(());
    }
    let retained = retained_outputs(db, session)?;
    let visible = visible_turns(db, session)?;
    let active = super::active_output_paths(session);
    let mut budget = Budget::new();
    reconcile_directory(
        &root,
        Path::new(""),
        &retained,
        &visible,
        &active,
        &mut budget,
    );
    Ok(())
}

fn reconcile_directory(
    root: &Path,
    relative: &Path,
    retained: &HashSet<PathBuf>,
    visible: &HashSet<String>,
    active: &HashSet<PathBuf>,
    budget: &mut Budget,
) {
    if budget.stop {
        return;
    }
    if relative.components().count() > MAX_DEPTH {
        tracing::warn!("session output cleanup depth limit reached; leaving deeper entries");
        budget.stop = true;
        return;
    }
    let directory = if relative.as_os_str().is_empty() {
        root.to_path_buf()
    } else {
        root.join(relative)
    };
    let entries = match fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) => {
            warn_entry(error, "read directory");
            return;
        }
    };
    for entry in entries {
        if budget.stop {
            break;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                warn_entry(error, "read entry");
                continue;
            }
        };
        if !budget.visit() {
            break;
        }
        let name = entry.file_name();
        let child = relative.join(&name);
        let path = directory.join(&name);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                warn_entry(error, "inspect entry");
                continue;
            }
        };
        if is_link_like(&metadata) {
            remove_entry(&path);
            continue;
        }
        if metadata.is_dir() {
            if !is_ordinary_dir(&metadata) {
                remove_entry(&path);
                continue;
            }
            if active.contains(&child) {
                continue;
            }
            if let Err(error) = write_scope::check_artifact_directory(&path, None) {
                warn_entry(error, "pin directory");
                continue;
            }
            let parent_visible = relative.as_os_str().is_empty() || turn_visible(relative, visible);
            if parent_visible && turn_visible(&child, visible) {
                reconcile_directory(root, &child, retained, visible, active, budget);
            } else {
                prune_hidden(&child, &path, retained, active, budget);
                if !path_needed(&child, active) && !path_needed(&child, retained) {
                    remove_empty_dir(&path);
                }
            }
            continue;
        }
        if metadata.is_file() {
            if ignore_rules::is_sensitive_path(&path) {
                remove_entry(&path);
                continue;
            }
            match write_scope::artifact_entry_single_link(&path) {
                Ok(true) => {
                    // Unknown regular files in visible turns are preserved.
                    if !relative.as_os_str().is_empty()
                        && !turn_visible(relative, visible)
                        && !retained.contains(&child)
                    {
                        remove_entry(&path);
                    }
                }
                Ok(false) => {
                    remove_entry(&path);
                }
                Err(error) => {
                    warn_entry(error, "classify file");
                }
            }
        } else {
            remove_entry(&path);
        }
    }
}

fn prune_hidden(
    child: &Path,
    directory: &Path,
    retained: &HashSet<PathBuf>,
    active: &HashSet<PathBuf>,
    budget: &mut Budget,
) {
    if budget.stop {
        return;
    }
    if child.components().count() > MAX_DEPTH {
        tracing::warn!("session output cleanup depth limit reached; leaving deeper entries");
        budget.stop = true;
        return;
    }
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) => {
            warn_entry(error, "read hidden directory");
            return;
        }
    };
    for entry in entries {
        if budget.stop {
            break;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                warn_entry(error, "read hidden entry");
                continue;
            }
        };
        if !budget.visit() {
            break;
        }
        let name = entry.file_name();
        let grandchild = child.join(&name);
        let path = directory.join(&name);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                warn_entry(error, "inspect hidden entry");
                continue;
            }
        };
        if is_link_like(&metadata) {
            remove_entry(&path);
            continue;
        }
        if metadata.is_dir() {
            if active.contains(&grandchild) {
                continue;
            }
            if !is_ordinary_dir(&metadata) {
                remove_entry(&path);
                continue;
            }
            if let Err(error) = write_scope::check_artifact_directory(&path, None) {
                warn_entry(error, "pin hidden directory");
                continue;
            }
            prune_hidden(&grandchild, &path, retained, active, budget);
            if !budget.stop
                && !path_needed(&grandchild, active)
                && !path_needed(&grandchild, retained)
            {
                remove_empty_dir(&path);
            }
            continue;
        }
        if metadata.is_file() && retained.contains(&grandchild) {
            continue;
        }
        remove_entry(&path);
    }
}

/// Reconcile one execution's output directory after a complete, successful
/// capture. Unrecorded entries are now known to be credentials, links or
/// drafts rather than incomplete/legacy output.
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
    if super::execution_is_active(session, turn, execution) {
        return Ok(());
    }
    let root = session_root(db.data_dir(), session)?.join("outputs");
    if !ordinary_root(&root)? {
        return Ok(());
    }
    let relative = PathBuf::from(turn).join(execution);
    let directory = root.join(&relative);
    match fs::symlink_metadata(&directory) {
        Ok(metadata) if is_ordinary_dir(&metadata) => {
            write_scope::check_artifact_directory(&directory, None)?;
        }
        Ok(_) => bail!("session output directory is not an ordinary directory"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    }
    let retained = retained_outputs(db, session)?;
    let mut budget = Budget::new();
    prune_execution_directory(&root, &relative, &retained, &mut budget);
    if !budget.stop && !retained.iter().any(|path| path.starts_with(&relative)) {
        remove_empty_dir(&directory);
        if let Some(turn_dir) = directory.parent() {
            remove_empty_dir(turn_dir);
        }
    }
    Ok(())
}

fn prune_execution_directory(
    root: &Path,
    relative: &Path,
    retained: &HashSet<PathBuf>,
    budget: &mut Budget,
) {
    if budget.stop {
        return;
    }
    if relative.components().count() > MAX_DEPTH {
        tracing::warn!("session output cleanup depth limit reached; leaving deeper entries");
        budget.stop = true;
        return;
    }
    let directory = root.join(relative);
    let entries = match fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) => {
            warn_entry(error, "read execution directory");
            return;
        }
    };
    for entry in entries {
        if budget.stop {
            break;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                warn_entry(error, "read execution entry");
                continue;
            }
        };
        if !budget.visit() {
            break;
        }
        let name = entry.file_name();
        let child = relative.join(&name);
        let path = directory.join(&name);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                warn_entry(error, "inspect execution entry");
                continue;
            }
        };
        if is_link_like(&metadata) {
            remove_entry(&path);
            continue;
        }
        if metadata.is_dir() {
            if !is_ordinary_dir(&metadata) {
                remove_entry(&path);
                continue;
            }
            if let Err(error) = write_scope::check_artifact_directory(&path, None) {
                warn_entry(error, "pin execution directory");
                continue;
            }
            prune_execution_directory(root, &child, retained, budget);
            if !budget.stop && !path_needed(&child, retained) {
                remove_empty_dir(&path);
            }
            continue;
        }
        if metadata.is_file() {
            let retained_ok =
                retained.contains(&child) && write_scope::open_artifact_file(&path).is_ok();
            if !retained_ok {
                remove_entry(&path);
            }
        } else {
            remove_entry(&path);
        }
    }
}
