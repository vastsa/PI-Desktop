//! Session-scoped multi-version Expert bindings, controlled mutable Session
//! State storage (`<data_dir>/session-experts/<session_id>/state/`), and
//! persisted business confirmations (`requestConfirmation`).

use anyhow::{anyhow, bail, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, Database};

/// Hard per-session mutable state budget (10 MiB across KV + files).
pub const MAX_SESSION_STATE_BYTES: u64 = 10 * 1024 * 1024;
pub const MAX_SESSION_STATE_KEYS: usize = 512;
pub const MAX_SESSION_STATE_KEY_CHARS: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionExpertBinding {
    pub plugin_id: String,
    pub expert_id: String,
    pub bound_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SessionTaskSlot {
    None,
    Plan {
        #[serde(skip_serializing_if = "Option::is_none")]
        plan_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        file_path: Option<String>,
        phase: String,
    },
    Goal {
        #[serde(skip_serializing_if = "Option::is_none")]
        goal_id: Option<String>,
        phase: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpertConfirmationRecord {
    pub confirmation_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub check_id: String,
    pub plugin_id: String,
    pub expert_id: String,
    pub expert_label: String,
    pub expert_version: String,
    pub kind: String,
    pub title: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_file_path: Option<String>,
    pub actions: Value,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_action_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
}

pub struct CreateConfirmationInput<'a> {
    pub session_id: &'a str,
    pub turn_id: &'a str,
    pub check_id: &'a str,
    pub plugin_id: &'a str,
    pub expert_id: &'a str,
    pub expert_label: &'a str,
    pub expert_version: &'a str,
    pub kind: &'a str,
    pub title: &'a str,
    pub summary: &'a str,
    pub preview_file_path: Option<&'a str>,
    pub actions: &'a Value,
}

pub fn normalize_base_mode(value: Option<&str>) -> &'static str {
    match value {
        Some("ptc") => "ptc",
        _ => "agent",
    }
}

pub fn is_remote_project_path(path: Option<&str>) -> bool {
    path.is_some_and(|p| p.trim_start().starts_with("remote-project:"))
}

/// Reject moving an Expert-bound session onto a remote workspace in v1 (D9).
pub fn ensure_move_project_allowed(
    db: &Database,
    session_id: &str,
    project_path: Option<&str>,
) -> Result<()> {
    if !is_remote_project_path(project_path) {
        return Ok(());
    }
    let has_expert: Option<String> = db
        .conn()
        .query_row(
            "SELECT expert_plugin_id FROM sessions WHERE id = ?1",
            params![session_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    if has_expert.is_some() {
        bail!(
            "EXPERT_UNSUPPORTED_SURFACE: expert sessions cannot move onto remote workspaces in v1"
        );
    }
    Ok(())
}

pub fn parse_expert_binding_param(
    params: &Value,
    project_path: Option<&str>,
) -> Result<Option<SessionExpertBinding>> {
    let Some(raw) = params.get("expert").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    if is_remote_project_path(project_path) {
        bail!("EXPERT_UNSUPPORTED_SURFACE: experts are not supported on remote workspaces in v1");
    }
    let binding: SessionExpertBinding = serde_json::from_value(raw.clone()).map_err(|_| {
        anyhow!("INVALID_ARGUMENT: expert must specify pluginId, expertId, boundVersion")
    })?;
    validate_binding(&binding)?;
    Ok(Some(binding))
}

/// Bind `epoch = 2`, `base_mode`, and optional `expert` on a newly created session.
pub fn bind_created_session(
    db: &Database,
    session: &mut crate::sessions::SessionSummary,
    binding: Option<&SessionExpertBinding>,
) -> Result<()> {
    let base_mode = normalize_base_mode(Some(&session.mode)).to_string();
    db.conn().execute(
        "UPDATE sessions
         SET epoch = 2, base_mode = ?1, task_kind = 'none', task_phase = NULL,
             expert_plugin_id = ?2, expert_id = ?3, expert_bound_version = ?4
         WHERE id = ?5",
        params![
            base_mode,
            binding.map(|b| b.plugin_id.as_str()),
            binding.map(|b| b.expert_id.as_str()),
            binding.map(|b| b.bound_version.as_str()),
            session.id,
        ],
    )?;
    session.epoch = Some(2);
    session.base_mode = Some(base_mode);
    session.expert = binding.cloned();
    session.task = Some(SessionTaskSlot::None);
    Ok(())
}

/// Update `base_mode` when a session switches between orthogonal base modes (`agent` | `ptc`).
pub fn sync_base_mode(db: &Database, session_id: &str, mode: &str) -> Result<()> {
    if matches!(mode, "agent" | "ptc") {
        db.conn().execute(
            "UPDATE sessions SET base_mode = ?1 WHERE id = ?2",
            params![mode, session_id],
        )?;
    }
    Ok(())
}

pub fn validate_binding(binding: &SessionExpertBinding) -> Result<()> {
    if binding.plugin_id.trim().is_empty()
        || binding.expert_id.trim().is_empty()
        || binding.bound_version.trim().is_empty()
    {
        bail!("INVALID_ARGUMENT: expert binding requires pluginId, expertId, and boundVersion");
    }
    Ok(())
}

/// Update `bound_version` lazily ONLY when an auto-upgraded historical session
/// actually sends a turn under the newer version (read-only browsing never writes).
pub fn update_bound_version(
    db: &Database,
    session_id: &str,
    plugin_id: &str,
    expert_id: &str,
    new_version: &str,
) -> Result<bool> {
    if new_version.trim().is_empty() {
        bail!("INVALID_ARGUMENT: newVersion is required");
    }
    let changed = db.conn().execute(
        "UPDATE sessions
         SET expert_bound_version = ?1, updated_at = ?2
         WHERE id = ?3 AND expert_plugin_id = ?4 AND expert_id = ?5",
        params![new_version, now_ms(), session_id, plugin_id, expert_id],
    )?;
    Ok(changed > 0)
}

pub fn read_binding(db: &Database, session_id: &str) -> Result<Option<SessionExpertBinding>> {
    let row = db
        .conn()
        .query_row(
            "SELECT expert_plugin_id, expert_id, expert_bound_version
             FROM sessions WHERE id = ?1",
            params![session_id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(match row {
        Some((Some(plugin_id), Some(expert_id), Some(bound_version))) => {
            Some(SessionExpertBinding {
                plugin_id,
                expert_id,
                bound_version,
            })
        }
        _ => None,
    })
}

pub struct SessionOrthogonalMeta {
    pub epoch: i64,
    pub base_mode: String,
    pub expert: Option<SessionExpertBinding>,
    pub task: SessionTaskSlot,
}

pub fn read_all_session_meta(db: &Database) -> Result<HashMap<String, SessionOrthogonalMeta>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT s.id, s.epoch, s.base_mode, s.expert_plugin_id, s.expert_id,
                s.expert_bound_version, s.task_kind, s.task_phase, s.plan_file_path,
                (SELECT pa.request_id FROM plan_approvals pa
                 WHERE pa.session_id = s.id AND pa.status = 'pending'
                 ORDER BY pa.created_at DESC LIMIT 1) AS pending_plan_id
         FROM sessions s
         WHERE s.deleted_at IS NULL",
    )?;
    let rows = stmt.query_map([], |r| {
        let id: String = r.get(0)?;
        let epoch: i64 = r.get(1)?;
        let base_mode: String = r.get(2)?;
        let plugin_id: Option<String> = r.get(3)?;
        let expert_id: Option<String> = r.get(4)?;
        let bound_version: Option<String> = r.get(5)?;
        let task_kind: String = r.get(6)?;
        let task_phase: Option<String> = r.get(7)?;
        let plan_file_path: Option<String> = r.get(8)?;
        let pending_plan_id: Option<String> = r.get(9)?;
        let expert = match (plugin_id, expert_id, bound_version) {
            (Some(plugin_id), Some(expert_id), Some(bound_version)) => Some(SessionExpertBinding {
                plugin_id,
                expert_id,
                bound_version,
            }),
            _ => None,
        };
        let task = match task_kind.as_str() {
            "plan" => SessionTaskSlot::Plan {
                plan_id: pending_plan_id,
                file_path: plan_file_path,
                phase: task_phase.unwrap_or_else(|| "writing".to_string()),
            },
            "goal" => SessionTaskSlot::Goal {
                goal_id: Some(id.clone()),
                phase: task_phase.unwrap_or_else(|| "running".to_string()),
            },
            _ => SessionTaskSlot::None,
        };
        Ok((
            id,
            SessionOrthogonalMeta {
                epoch,
                base_mode,
                expert,
                task,
            },
        ))
    })?;
    let mut map = HashMap::new();
    for item in rows {
        let (id, meta) = item?;
        map.insert(id, meta);
    }
    Ok(map)
}

pub fn attach_session_metadata(
    db: &Database,
    summaries: &mut [crate::sessions::SessionSummary],
) -> Result<()> {
    if summaries.is_empty() {
        return Ok(());
    }
    let mut meta = read_all_session_meta(db)?;
    for summary in summaries {
        if let Some(m) = meta.remove(&summary.id) {
            summary.epoch = Some(m.epoch);
            summary.base_mode = Some(m.base_mode);
            summary.expert = m.expert;
            summary.task = Some(m.task);
        }
    }
    Ok(())
}

// ---- Controlled Session State Storage --------------------------------------

fn safe_session_id(session_id: &str) -> Result<()> {
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        bail!("INVALID_ARGUMENT: unsafe session id");
    }
    Ok(())
}

fn safe_state_file_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 128
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name == "."
        || name == ".."
    {
        bail!("INVALID_ARGUMENT: invalid state file name");
    }
    Ok(())
}

pub fn session_root_dir(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    safe_session_id(session_id)?;
    Ok(data_dir.join("session-experts").join(session_id))
}

pub fn state_dir(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    Ok(session_root_dir(data_dir, session_id)?.join("state"))
}

fn kv_file_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    Ok(state_dir(data_dir, session_id)?.join("kv.json"))
}

fn state_files_dir(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    Ok(state_dir(data_dir, session_id)?.join("files"))
}

fn dir_size_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_symlink() {
                continue;
            }
            if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&path));
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp-{}", Uuid::new_v4()));
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

fn load_kv_map(data_dir: &Path, session_id: &str) -> Result<Map<String, Value>> {
    let path = kv_file_path(data_dir, session_id)?;
    if !path.exists() {
        return Ok(Map::new());
    }
    let raw = fs::read(&path)?;
    match serde_json::from_slice::<Value>(&raw)? {
        Value::Object(map) => Ok(map),
        _ => Ok(Map::new()),
    }
}

pub fn state_get(data_dir: &Path, session_id: &str, key: &str) -> Result<Option<Value>> {
    let map = load_kv_map(data_dir, session_id)?;
    Ok(map.get(key).cloned())
}

pub fn state_list(data_dir: &Path, session_id: &str) -> Result<Vec<String>> {
    let map = load_kv_map(data_dir, session_id)?;
    let mut keys: Vec<String> = map.keys().cloned().collect();
    keys.sort();
    Ok(keys)
}

pub fn state_set(data_dir: &Path, session_id: &str, key: &str, value: Value) -> Result<()> {
    if key.is_empty() || key.chars().count() > MAX_SESSION_STATE_KEY_CHARS {
        bail!("INVALID_ARGUMENT: state key must be 1..={MAX_SESSION_STATE_KEY_CHARS} chars");
    }
    let mut map = load_kv_map(data_dir, session_id)?;
    if !map.contains_key(key) && map.len() >= MAX_SESSION_STATE_KEYS {
        bail!("LIMIT_EXCEEDED: session state key limit ({MAX_SESSION_STATE_KEYS}) reached");
    }
    map.insert(key.to_string(), value);
    let encoded = serde_json::to_vec(&Value::Object(map))?;
    let base = state_dir(data_dir, session_id)?;
    let kv_path = kv_file_path(data_dir, session_id)?;
    let old_kv_len = fs::metadata(&kv_path).map(|m| m.len()).unwrap_or(0);
    let projected = dir_size_bytes(&base)
        .saturating_sub(old_kv_len)
        .saturating_add(encoded.len() as u64);
    if projected > MAX_SESSION_STATE_BYTES {
        bail!("LIMIT_EXCEEDED: session state quota exceeded");
    }
    atomic_write(&kv_path, &encoded)
}

pub fn state_delete(data_dir: &Path, session_id: &str, key: &str) -> Result<bool> {
    let mut map = load_kv_map(data_dir, session_id)?;
    let removed = map.remove(key).is_some();
    if removed {
        let encoded = serde_json::to_vec(&Value::Object(map))?;
        atomic_write(&kv_file_path(data_dir, session_id)?, &encoded)?;
    }
    Ok(removed)
}

pub fn state_read_file(data_dir: &Path, session_id: &str, name: &str) -> Result<Option<String>> {
    safe_state_file_name(name)?;
    let path = state_files_dir(data_dir, session_id)?.join(name);
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !meta.is_symlink() => Ok(Some(fs::read_to_string(&path)?)),
        Ok(_) => bail!("INVALID_ARGUMENT: state entry is not a regular file"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

pub fn state_write_file(
    data_dir: &Path,
    session_id: &str,
    name: &str,
    content: &str,
) -> Result<()> {
    safe_state_file_name(name)?;
    let base = state_dir(data_dir, session_id)?;
    let path = state_files_dir(data_dir, session_id)?.join(name);
    let old_len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let projected = dir_size_bytes(&base)
        .saturating_sub(old_len)
        .saturating_add(content.len() as u64);
    if projected > MAX_SESSION_STATE_BYTES {
        bail!("LIMIT_EXCEEDED: session state quota exceeded");
    }
    atomic_write(&path, content.as_bytes())
}

pub fn state_delete_file(data_dir: &Path, session_id: &str, name: &str) -> Result<bool> {
    safe_state_file_name(name)?;
    let path = state_files_dir(data_dir, session_id)?.join(name);
    match fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let meta = fs::symlink_metadata(&from)?;
        if meta.is_symlink() {
            continue;
        }
        let to = dst.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if meta.is_file() {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// Full Session State copy used by `session.fork`.
pub fn copy_state_for_fork(data_dir: &Path, source_id: &str, target_id: &str) -> Result<()> {
    let src = state_dir(data_dir, source_id)?;
    if !src.exists() {
        return Ok(());
    }
    let dst = state_dir(data_dir, target_id)?;
    copy_dir_recursive(&src, &dst)
}

/// Hard-delete cleanup ONLY (no age-based expiry sweep).
pub fn remove_session_state(data_dir: &Path, session_id: &str) {
    if let Ok(root) = session_root_dir(data_dir, session_id) {
        if root.exists() {
            if let Err(err) = fs::remove_dir_all(&root) {
                tracing::warn!(path = %root.display(), %err, "failed to remove session expert state");
            }
        }
    }
}

// ---- Business Confirmations (`requestConfirmation`) ------------------------

fn row_to_confirmation(row: &rusqlite::Row<'_>) -> rusqlite::Result<ExpertConfirmationRecord> {
    let actions_raw: String = row.get(11)?;
    let actions = serde_json::from_str(&actions_raw).unwrap_or(Value::Array(vec![]));
    Ok(ExpertConfirmationRecord {
        confirmation_id: row.get(0)?,
        session_id: row.get(1)?,
        turn_id: row.get(2)?,
        check_id: row.get(3)?,
        plugin_id: row.get(4)?,
        expert_id: row.get(5)?,
        expert_label: row.get(6)?,
        expert_version: row.get(7)?,
        kind: row.get(8)?,
        title: row.get(9)?,
        summary: row.get(10)?,
        preview_file_path: row.get(12)?,
        actions,
        status: row.get(13)?,
        selected_action_id: row.get(14)?,
        note: row.get(15)?,
        created_at: ms_to_ts(row.get(16)?),
        resolved_at: row.get::<_, Option<i64>>(17)?.map(ms_to_ts),
    })
}

const CONFIRMATION_SELECT: &str =
    "SELECT confirmation_id, session_id, turn_id, check_id, plugin_id,
    expert_id, expert_label, expert_version, kind, title, summary, actions_json,
    preview_file_path, status, selected_action_id, note, created_at, resolved_at
 FROM expert_confirmations";

pub fn create_confirmation(
    db: &Database,
    input: CreateConfirmationInput<'_>,
) -> Result<ExpertConfirmationRecord> {
    if !matches!(input.kind, "expert_confirmation" | "revision_loop_guard") {
        bail!("INVALID_ARGUMENT: invalid confirmation kind");
    }
    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    let actions_json = serde_json::to_string(input.actions)?;
    let tx = db.conn().unchecked_transaction()?;
    tx.execute(
        "UPDATE expert_confirmations
         SET status = 'cancelled', resolved_at = ?1
         WHERE session_id = ?2 AND status = 'pending'",
        params![now, input.session_id],
    )?;
    tx.execute(
        "INSERT INTO expert_confirmations (
            confirmation_id, session_id, turn_id, check_id, plugin_id, expert_id,
            expert_label, expert_version, kind, title, summary, preview_file_path,
            actions_json, status, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'pending', ?14)",
        params![
            id,
            input.session_id,
            input.turn_id,
            input.check_id,
            input.plugin_id,
            input.expert_id,
            input.expert_label,
            input.expert_version,
            input.kind,
            input.title,
            input.summary,
            input.preview_file_path,
            actions_json,
            now
        ],
    )?;
    tx.commit()?;
    get_confirmation(db, &id)?.ok_or_else(|| anyhow!("failed to read inserted confirmation"))
}

pub fn get_confirmation(db: &Database, id: &str) -> Result<Option<ExpertConfirmationRecord>> {
    let sql = format!("{CONFIRMATION_SELECT} WHERE confirmation_id = ?1");
    Ok(db
        .conn()
        .query_row(&sql, params![id], row_to_confirmation)
        .optional()?)
}

pub fn list_confirmations(
    db: &Database,
    session_id: &str,
) -> Result<Vec<ExpertConfirmationRecord>> {
    let sql =
        format!("{CONFIRMATION_SELECT} WHERE session_id = ?1 ORDER BY created_at DESC LIMIT 20");
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt.query_map(params![session_id], row_to_confirmation)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn resolve_confirmation(
    db: &Database,
    confirmation_id: &str,
    session_id: &str,
    action_id: &str,
    note: Option<&str>,
) -> Result<ExpertConfirmationRecord> {
    if action_id.trim().is_empty() {
        bail!("INVALID_ARGUMENT: actionId is required");
    }
    let now = now_ms();
    let changed = db.conn().execute(
        "UPDATE expert_confirmations
         SET status = 'resolved', selected_action_id = ?1, note = ?2, resolved_at = ?3
         WHERE confirmation_id = ?4 AND session_id = ?5 AND status = 'pending'",
        params![action_id, note, now, confirmation_id, session_id],
    )?;
    if changed != 1 {
        bail!("EXPERT_CONFIRMATION_STALE: confirmation is no longer pending");
    }
    get_confirmation(db, confirmation_id)?
        .ok_or_else(|| anyhow!("EXPERT_CONFIRMATION_STALE: confirmation missing"))
}

pub fn cancel_confirmations_for_session(db: &Database, session_id: &str) -> Result<usize> {
    let now = now_ms();
    let changed = db.conn().execute(
        "UPDATE expert_confirmations
         SET status = 'cancelled', resolved_at = ?1
         WHERE session_id = ?2 AND status = 'pending'",
        params![now, session_id],
    )?;
    Ok(changed)
}

/// Startup fence: mark any pending business confirmations as `interrupted`
/// (grayed out, non-clickable) and auto-pause any running Goal in those sessions.
pub fn interrupt_pending_on_startup(db: &Database) -> Result<usize> {
    let now = now_ms();
    let tx = db.conn().unchecked_transaction()?;
    let affected_sessions: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT session_id FROM expert_confirmations WHERE status = 'pending'",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let changed = tx.execute(
        "UPDATE expert_confirmations
         SET status = 'interrupted', resolved_at = ?1
         WHERE status = 'pending'",
        params![now],
    )?;
    for sid in affected_sessions {
        tx.execute(
            "UPDATE sessions SET task_phase = 'paused', updated_at = ?1
             WHERE id = ?2 AND task_kind = 'goal' AND task_phase = 'running'",
            params![now, sid],
        )?;
        tx.execute(
            "UPDATE session_goal_state SET status = 'paused', updated_at = ?1
             WHERE session_id = ?2 AND status = 'active'",
            params![now, sid],
        )?;
    }
    tx.commit()?;
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn controlled_session_state_crud_fork_and_hard_delete() {
        let dir = tempfile::tempdir().unwrap();
        state_set(dir.path(), "s1", "attempts", json!(3)).unwrap();
        state_write_file(dir.path(), "s1", "report.md", "# OK").unwrap();
        assert_eq!(
            state_get(dir.path(), "s1", "attempts").unwrap(),
            Some(json!(3))
        );
        assert_eq!(
            state_read_file(dir.path(), "s1", "report.md")
                .unwrap()
                .as_deref(),
            Some("# OK")
        );
        assert!(state_write_file(dir.path(), "s1", "../escape.txt", "x").is_err());

        // Fork copies full state independently.
        copy_state_for_fork(dir.path(), "s1", "s2").unwrap();
        state_set(dir.path(), "s2", "attempts", json!(4)).unwrap();
        assert_eq!(
            state_get(dir.path(), "s1", "attempts").unwrap(),
            Some(json!(3))
        );
        assert_eq!(
            state_get(dir.path(), "s2", "attempts").unwrap(),
            Some(json!(4))
        );
        assert_eq!(
            state_read_file(dir.path(), "s2", "report.md")
                .unwrap()
                .as_deref(),
            Some("# OK")
        );

        // Hard delete removes only deleted session.
        remove_session_state(dir.path(), "s1");
        assert_eq!(state_get(dir.path(), "s1", "attempts").unwrap(), None);
        assert_eq!(
            state_get(dir.path(), "s2", "attempts").unwrap(),
            Some(json!(4))
        );
    }

    #[test]
    fn startup_fence_interrupts_pending_confirmations_and_pauses_goal() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        crate::sessions::create_session(&db, Some("S".into()), None, None, None, None).unwrap();
        let sid = crate::sessions::list_sessions(&db).unwrap()[0].id.clone();
        db.conn()
            .execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'running' WHERE id = ?1",
                [&sid],
            )
            .unwrap();
        let created = create_confirmation(
            &db,
            CreateConfirmationInput {
                session_id: &sid,
                turn_id: "t1",
                check_id: "perf",
                plugin_id: "p",
                expert_id: "e",
                expert_label: "Expert",
                expert_version: "1.0.0",
                kind: "expert_confirmation",
                title: "Confirm?",
                summary: "230ms",
                preview_file_path: None,
                actions: &json!([{ "id": "accept", "label": "Accept" }]),
            },
        )
        .unwrap();
        assert_eq!(created.status, "pending");

        let count = interrupt_pending_on_startup(&db).unwrap();
        assert_eq!(count, 1);

        let after = get_confirmation(&db, &created.confirmation_id)
            .unwrap()
            .unwrap();
        assert_eq!(after.status, "interrupted");
        // Resolving an interrupted confirmation must fail.
        assert!(resolve_confirmation(&db, &created.confirmation_id, &sid, "accept", None).is_err());

        let phase: String = db
            .conn()
            .query_row(
                "SELECT task_phase FROM sessions WHERE id = ?1",
                [&sid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(phase, "paused");
    }

    #[test]
    fn fork_inherits_expert_copies_state_resets_task_and_delete_cleans_state() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let mut parent = crate::sessions::create_session(
            &db,
            Some("Parent".into()),
            Some("ptc".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let binding = SessionExpertBinding {
            plugin_id: "acme.expert".into(),
            expert_id: "rust-reviewer".into(),
            bound_version: "1.2.0".into(),
        };
        bind_created_session(&db, &mut parent, Some(&binding)).unwrap();
        crate::task_slot::enter_plan(&db, &parent.id, Some(".pi/plan/p.md")).unwrap();
        state_set(db.data_dir(), &parent.id, "cursor", json!(42)).unwrap();
        state_write_file(db.data_dir(), &parent.id, "notes.md", "hello").unwrap();

        let crate::sessions::ForkSessionResult::Created(forked) =
            crate::sessions::fork_session_through(&db, &parent.id, None, None).unwrap()
        else {
            panic!("expected forked session");
        };
        assert_eq!(forked.summary.base_mode.as_deref(), Some("ptc"));
        assert_eq!(forked.summary.expert, Some(binding.clone()));
        assert_eq!(forked.summary.task, Some(SessionTaskSlot::None));
        assert_eq!(
            read_binding(&db, &forked.summary.id).unwrap(),
            Some(binding)
        );
        assert_eq!(
            state_get(db.data_dir(), &forked.summary.id, "cursor").unwrap(),
            Some(json!(42))
        );
        assert_eq!(
            state_read_file(db.data_dir(), &forked.summary.id, "notes.md").unwrap(),
            Some("hello".into())
        );

        // Mutating child state does not affect parent, and deleting child cleans only child state.
        state_set(db.data_dir(), &forked.summary.id, "cursor", json!(99)).unwrap();
        assert_eq!(
            state_get(db.data_dir(), &parent.id, "cursor").unwrap(),
            Some(json!(42))
        );
        assert!(crate::sessions::delete_session(&db, &forked.summary.id).unwrap());
        assert!(!session_root_dir(db.data_dir(), &forked.summary.id)
            .unwrap()
            .exists());
        assert!(session_root_dir(db.data_dir(), &parent.id)
            .unwrap()
            .exists());
    }
}
