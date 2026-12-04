use super::*;
use std::collections::BTreeMap;

pub(super) fn migrate(conn: &Connection, path: &Path, from: i64) -> Result<()> {
    let backup = create_migration_backup(conn, path, from)?;
    let tx = conn.unchecked_transaction()?;
    reconcile_project_paths(conn, None)?;
    // Stamp the version this step produces so the v28 -> v29 step follows.
    tx.pragma_update(None, "user_version", from + 1)?;
    tx.commit().with_context(|| {
        format!(
            "commit project path migration; backup {} remains",
            backup.display()
        )
    })
}

/// Resolve actual filesystem identities, not a platform-wide lowercase guess:
/// Windows directories and macOS volumes can both be case-sensitive.
pub(super) fn reconcile_project_paths(conn: &Connection, target: Option<&str>) -> Result<()> {
    let rows = conn
        .prepare(
            "SELECT id, path FROM projects
         ORDER BY EXISTS(SELECT 1 FROM sessions s WHERE s.project_id=projects.id) DESC,
                  last_opened_at DESC, id ASC",
        )?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // Most lists contain no aliases. Avoid filesystem probes of unrelated or
    // unavailable roots on every project-group/tool-context read.
    let mut spellings = BTreeMap::<String, usize>::new();
    for (_, path) in &rows {
        if let Some(path) = normalize_project_path(path) {
            *spellings.entry(path.to_uppercase()).or_default() += 1;
        }
    }
    let mut groups = BTreeMap::<String, Vec<(i64, String)>>::new();
    for (id, path) in rows {
        if path.starts_with(REMOTE_PROJECT_PREFIX) {
            continue;
        }
        let Some(normalized) = normalize_project_path(&path) else {
            continue;
        };
        if target.is_none()
            && normalized == path
            && spellings.get(&normalized.to_uppercase()) == Some(&1)
        {
            continue;
        }
        if target.is_some_and(|target| normalized.to_uppercase() != target.to_uppercase()) {
            continue;
        }
        if let Some(canonical) = canonical_project_path(&path) {
            // A retargeted symlink must not redirect an old project's ownership.
            if normalized.to_uppercase() != canonical.to_uppercase() {
                continue;
            }
            if target.is_none_or(|target| target == canonical) {
                groups.entry(canonical).or_default().push((id, path));
            }
        }
    }
    let groups: Vec<_> = groups
        .into_iter()
        .filter(|(path, rows)| rows.len() > 1 || rows[0].1 != *path)
        .collect();
    if groups.is_empty() {
        return Ok(());
    }
    // Session import can already own a transaction on this connection.
    conn.execute_batch("SAVEPOINT reconcile_project_paths")?;
    let result = (|| -> Result<()> {
        for (canonical, rows) in groups {
            let keep = rows[0].0;
            for (id, old_path) in &rows {
                // Keep both original memory records if they conflict. A missing
                // canonical record inherits the survivor's memory without loss.
                conn.execute(
                    "INSERT OR IGNORE INTO kv(ns,key,value_json,updated_at)
                 SELECT ns,?1,value_json,updated_at FROM kv WHERE ns='projectMemory' AND key=?2",
                    params![canonical, old_path],
                )?;
                if *id == keep {
                    continue;
                }
                conn.execute(
                    "UPDATE sessions SET project_id=?1 WHERE project_id=?2",
                    params![keep, id],
                )?;
                conn.execute(
                    "UPDATE scheduled_tasks SET project_id=?1 WHERE project_id=?2",
                    params![keep, id],
                )?;
                conn.execute(
                "UPDATE projects SET pinned=MAX(pinned,(SELECT pinned FROM projects WHERE id=?2)),
                 created_at=MIN(created_at,(SELECT created_at FROM projects WHERE id=?2)),
                 last_opened_at=MAX(last_opened_at,(SELECT last_opened_at FROM projects WHERE id=?2)),
                 worktree_setup_command=COALESCE(worktree_setup_command,(SELECT worktree_setup_command FROM projects WHERE id=?2))
                 WHERE id=?1", params![keep, id],
            )?;
                conn.execute(
                "UPDATE kv SET value_json=?1 WHERE ns='app' AND key='currentProjectId' AND value_json=?2",
                params![keep.to_string(), id.to_string()],
            )?;
                conn.execute("DELETE FROM projects WHERE id=?1", params![id])?;
            }
            conn.execute(
                "UPDATE projects SET path=?1 WHERE id=?2",
                params![canonical, keep],
            )?;
        }
        conn.execute_batch("RELEASE reconcile_project_paths")?;
        Ok(())
    })();
    if let Err(error) = result {
        conn.execute_batch("ROLLBACK TO reconcile_project_paths; RELEASE reconcile_project_paths")
            .context("roll back project path repair")?;
        return Err(error);
    }
    Ok(())
}

#[derive(Debug, thiserror::Error)]
#[error("replacement folder already has project data: {0}")]
pub(crate) struct ProjectRelocationConflict(pub String);

#[derive(Debug, thiserror::Error)]
#[error("finish running conversations and scheduled tasks before relocating the project")]
pub(crate) struct ProjectRelocationBusy;

fn former_workspace_path(path: &str) -> Option<String> {
    let path = normalize_project_path(path)?;
    let original = Path::new(&path);
    // Imported tasks can retain a symlink that now dangles at the old root.
    // Resolve its still-existing parent without guessing from case alone.
    let target = match std::fs::read_link(original) {
        Ok(target) => original.parent()?.join(target),
        Err(_) => original.to_path_buf(),
    };
    let parent = target.parent()?.canonicalize().ok()?;
    normalize_project_path(parent.join(target.file_name()?).to_str()?)
}

pub(super) fn relocate_project_path(
    db: &Database,
    tx: &rusqlite::Transaction<'_>,
    old: &str,
    new: &str,
) -> Result<()> {
    let project_id = |path| {
        tx.query_row("SELECT id FROM projects WHERE path=?1", [path], |row| {
            row.get::<_, i64>(0)
        })
        .optional()
    };
    let source = project_id(old)?.ok_or_else(|| anyhow!("project to relocate not found: {old}"))?;
    let target = project_id(new)?;
    // Do not create a second spelling for an existing target. The normal
    // project listing reconciles filesystem aliases by merging their rows.
    let mut possible_aliases = tx.prepare(
        "SELECT path FROM projects WHERE id!=?1 AND path!=?2
         UNION SELECT key FROM kv WHERE ns='projectMemory' AND key!=?2",
    )?;
    for path in possible_aliases.query_map(params![source, new], |row| row.get::<_, String>(0))? {
        if canonical_project_path(&path?).as_deref() == Some(new) {
            return Err(ProjectRelocationConflict(new.to_string()).into());
        }
    }
    let bound_tasks = tx
        .prepare(
            "SELECT id,json_extract(config_json,'$.workspacePath'),project_id FROM scheduled_tasks
             WHERE json_type(config_json,'$.workspacePath')='text'",
        )?
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let owns_data: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE project_id=?1)
             OR EXISTS(SELECT 1 FROM scheduled_tasks WHERE project_id=?1)
             OR EXISTS(SELECT 1 FROM kv WHERE ns='projectMemory' AND key=?2)
             OR EXISTS(SELECT 1 FROM projects WHERE id=?1
                 AND (worktree_setup_command IS NOT NULL OR pinned!=0 OR name!=?3))",
        params![target, new, project_display_name(new)],
        |row| row.get(0),
    )?;
    if owns_data {
        return Err(ProjectRelocationConflict(new.to_string()).into());
    }
    let mut moving_tasks = Vec::new();
    for (id, path, owner) in bound_tasks {
        let bound_path = canonical_project_path(&path);
        if bound_path.as_deref() == Some(new) {
            return Err(ProjectRelocationConflict(new.to_string()).into());
        }
        if owner == Some(source)
            || bound_path.as_deref() == Some(old)
            || former_workspace_path(&path).as_deref() == Some(old)
        {
            moving_tasks.push(id);
        }
    }
    let running_turn: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM turns t JOIN sessions s ON s.id=t.session_id
         WHERE s.project_id=?1 AND t.status='running')",
        [source],
        |row| row.get(0),
    )?;
    if running_turn {
        return Err(ProjectRelocationBusy.into());
    }
    for id in &moving_tasks {
        if crate::scheduled::automation::running(db, id)? {
            return Err(ProjectRelocationBusy.into());
        }
    }

    if let Some(target) = target {
        // Only an empty project row can be replaced; keep either spelling of
        // the current selection readable on restart.
        tx.execute(
            "UPDATE kv SET value_json=CAST(?1 AS TEXT) WHERE ns='app' AND key='currentProjectId'
             AND value_json IN (CAST(?2 AS TEXT),json_quote(CAST(?2 AS TEXT)))",
            params![source, target],
        )?;
        tx.execute("DELETE FROM projects WHERE id=?1", [target])?;
    }
    for id in moving_tasks {
        tx.execute(
            "UPDATE scheduled_tasks SET config_json=json_set(config_json,'$.workspacePath',?1)
                 WHERE id=?2",
            params![new, id],
        )?;
    }
    tx.execute(
        "UPDATE kv SET key=?1 WHERE ns='projectMemory' AND key=?2",
        params![new, old],
    )?;
    tx.execute(
        "UPDATE projects SET path=?1 WHERE id=?2",
        params![new, source],
    )?;
    Ok(())
}

impl Database {
    /// A destructive operation must prefer the selected stored row. Resolving
    /// symlinks/case first can silently select a different historical row.
    pub(crate) fn stored_project_path(&self, raw: &str) -> Result<Option<String>> {
        let Some(path) = normalize_project_path(raw) else {
            return Ok(None);
        };
        let target = canonical_project_path(raw);
        if let Some(target) = target.as_deref() {
            reconcile_project_paths(&self.conn, Some(target))?;
        }
        let exact = self
            .conn
            .query_row(
                "SELECT path FROM projects WHERE path=?1",
                params![path],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        Ok(exact.or_else(|| canonical_project_path(raw)))
    }
}
