//! Session-scoped multi-version Expert bindings, controlled mutable Session
//! State storage (SQLite `session_expert_kv` + files under
//! `<data_dir>/session-experts/<session_id>/state/files/`), and persisted
//! business confirmations (`requestConfirmation`).

use anyhow::{anyhow, bail, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, Database};

#[path = "session_experts_confirmations.rs"]
mod confirmations;
#[cfg(test)]
pub use confirmations::get_confirmation;
pub use confirmations::{
    cancel_confirmations_for_session, create_confirmation, interrupt_pending_on_startup,
    list_confirmations, resolve_confirmation, CreateConfirmationInput,
};

/// Hard per-session mutable state budget (10 MiB across KV + files).
pub const MAX_SESSION_STATE_BYTES: u64 = 10 * 1024 * 1024;
pub const MAX_SESSION_STATE_KEYS: usize = 512;
pub const MAX_SESSION_STATE_KEY_CHARS: usize = 128;
pub const MAX_SESSION_STATE_FILES: usize = 256;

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

pub type OrthogonalRowMeta = (
    Option<i64>,
    Option<String>,
    Option<SessionExpertBinding>,
    Option<SessionTaskSlot>,
);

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
    if let Some(binding) = binding {
        validate_binding(binding)?;
    }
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

fn is_valid_plugin_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value != "."
        && value != ".."
        && !value.ends_with('.')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

fn is_valid_expert_id(value: &str) -> bool {
    let mut chars = value.chars();
    !value.is_empty()
        && value.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn is_valid_bound_version(value: &str) -> bool {
    let mut chars = value.chars();
    !value.is_empty()
        && value.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub fn validate_binding(binding: &SessionExpertBinding) -> Result<()> {
    if !is_valid_plugin_id(&binding.plugin_id) {
        bail!("INVALID_ARGUMENT: expert pluginId is invalid");
    }
    if !is_valid_expert_id(&binding.expert_id) {
        bail!("INVALID_ARGUMENT: expert expertId is invalid");
    }
    if !is_valid_bound_version(&binding.bound_version) {
        bail!("INVALID_ARGUMENT: expert boundVersion is invalid");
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
    if !is_valid_plugin_id(plugin_id)
        || !is_valid_expert_id(expert_id)
        || !is_valid_bound_version(new_version)
    {
        bail!("INVALID_ARGUMENT: invalid pluginId, expertId, or version");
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

/// Hydrate Epoch 2 orthogonal session metadata directly from a `SUMMARY_SELECT`
/// row (O(1) indexed query with zero secondary full-table scan).
pub fn hydrate_orthogonal_meta(
    row: &rusqlite::Row<'_>,
    session_id: &str,
) -> rusqlite::Result<OrthogonalRowMeta> {
    let epoch: i64 = row.get("epoch")?;
    let base_mode: String = row.get("base_mode")?;
    let plugin_id: Option<String> = row.get("expert_plugin_id")?;
    let expert_id: Option<String> = row.get("expert_id")?;
    let bound_version: Option<String> = row.get("expert_bound_version")?;
    let task_kind: String = row.get("task_kind")?;
    let task_phase: Option<String> = row.get("task_phase")?;
    let plan_file_path: Option<String> = row.get("plan_file_path")?;
    let pending_plan_id: Option<String> = row.get("pending_plan_id")?;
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
            goal_id: Some(session_id.to_string()),
            phase: task_phase.unwrap_or_else(|| "running".to_string()),
        },
        _ => SessionTaskSlot::None,
    };
    Ok((Some(epoch), Some(base_mode), expert, Some(task)))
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

pub fn ensure_live_session(db: &Database, session_id: &str) -> Result<()> {
    safe_session_id(session_id)?;
    let live: bool = db
        .conn()
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND deleted_at IS NULL)",
        )?
        .query_row(params![session_id], |r| r.get(0))?;
    if !live {
        bail!("SESSION_NOT_FOUND: session {session_id} not found");
    }
    Ok(())
}

fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.len() == 4
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

pub fn safe_state_file_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 128
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.chars().any(|c| c.is_control())
        || name == "."
        || name == ".."
        || name.ends_with('.')
        || name.ends_with(' ')
        || is_windows_reserved_device_name(name)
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

fn legacy_kv_file_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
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

fn count_state_files(files_dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(files_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            fs::symlink_metadata(entry.path())
                .map(|m| m.is_file() && !m.is_symlink())
                .unwrap_or(false)
        })
        .count()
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

/// One-time automatic import of legacy on-disk `kv.json` into `session_expert_kv`.
/// Preserves the legacy file on parse errors, non-object payloads, or invalid/oversized
/// keys so original session state is never silently discarded.
fn import_legacy_kv_if_needed(db: &Database, session_id: &str) -> Result<()> {
    let legacy_path = legacy_kv_file_path(db.data_dir(), session_id)?;
    if !legacy_path.exists() {
        return Ok(());
    }
    let Ok(meta) = fs::symlink_metadata(&legacy_path) else {
        return Ok(());
    };
    if !meta.is_file() || meta.is_symlink() {
        return Ok(());
    }
    let raw = fs::read(&legacy_path)?;
    let parsed: Value = serde_json::from_slice(&raw).map_err(|err| {
        anyhow!(
            "INTERNAL: failed to parse legacy kv.json for session {session_id} (file preserved): {err}"
        )
    })?;
    let Value::Object(map) = parsed else {
        bail!(
            "INTERNAL: legacy kv.json for session {session_id} must be a JSON object (file preserved)"
        );
    };
    let mut entries: Vec<(String, String, i64)> = Vec::with_capacity(map.len());
    for (k, v) in map {
        if k.is_empty() || k.chars().count() > MAX_SESSION_STATE_KEY_CHARS {
            bail!(
                "INTERNAL: legacy kv.json for session {session_id} contains invalid key length (file preserved)"
            );
        }
        let encoded = serde_json::to_string(&v)?;
        let size_bytes = (k.len() + encoded.len()) as i64;
        entries.push((k, encoded, size_bytes));
    }
    let updated_at = ms_to_ts(now_ms());
    let tx = db.conn().unchecked_transaction()?;
    {
        let mut stmt = tx.prepare_cached(
            "INSERT OR IGNORE INTO session_expert_kv
             (session_id, key, value_json, size_bytes, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        for (k, encoded, size_bytes) in entries {
            stmt.execute(params![session_id, k, encoded, size_bytes, updated_at])?;
        }
    }
    tx.commit()?;
    let _ = fs::remove_file(&legacy_path);
    Ok(())
}

pub fn state_kv_bytes(db: &Database, session_id: &str) -> Result<u64> {
    import_legacy_kv_if_needed(db, session_id)?;
    let sum: i64 = db
        .conn()
        .prepare_cached(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM session_expert_kv WHERE session_id = ?1",
        )?
        .query_row(params![session_id], |r| r.get(0))?;
    Ok(sum.max(0) as u64)
}

pub fn state_get(db: &Database, session_id: &str, key: &str) -> Result<Option<Value>> {
    ensure_live_session(db, session_id)?;
    import_legacy_kv_if_needed(db, session_id)?;
    let raw: Option<String> = db
        .conn()
        .prepare_cached(
            "SELECT value_json FROM session_expert_kv WHERE session_id = ?1 AND key = ?2",
        )?
        .query_row(params![session_id, key], |r| r.get(0))
        .optional()?;
    match raw {
        Some(text) => Ok(Some(serde_json::from_str(&text)?)),
        None => Ok(None),
    }
}

pub fn state_list(db: &Database, session_id: &str) -> Result<Vec<String>> {
    ensure_live_session(db, session_id)?;
    import_legacy_kv_if_needed(db, session_id)?;
    let mut stmt = db.conn().prepare_cached(
        "SELECT key FROM session_expert_kv WHERE session_id = ?1 ORDER BY key ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |r| r.get::<_, String>(0))?;
    let mut keys = Vec::new();
    for row in rows {
        keys.push(row?);
    }
    Ok(keys)
}

pub fn state_set(db: &Database, session_id: &str, key: &str, value: Value) -> Result<()> {
    ensure_live_session(db, session_id)?;
    if key.is_empty() || key.chars().count() > MAX_SESSION_STATE_KEY_CHARS {
        bail!("INVALID_ARGUMENT: state key must be 1..={MAX_SESSION_STATE_KEY_CHARS} chars");
    }
    import_legacy_kv_if_needed(db, session_id)?;
    let encoded = serde_json::to_string(&value)?;
    let new_size = (key.len() + encoded.len()) as u64;
    let files_bytes = dir_size_bytes(&state_files_dir(db.data_dir(), session_id)?);
    let updated_at = ms_to_ts(now_ms());
    let tx = db.conn().unchecked_transaction()?;
    let old_size: Option<i64> = tx
        .prepare_cached(
            "SELECT size_bytes FROM session_expert_kv WHERE session_id = ?1 AND key = ?2",
        )?
        .query_row(params![session_id, key], |r| r.get(0))
        .optional()?;
    if old_size.is_none() {
        let count: i64 = tx
            .prepare_cached("SELECT COUNT(*) FROM session_expert_kv WHERE session_id = ?1")?
            .query_row(params![session_id], |r| r.get(0))?;
        if count as usize >= MAX_SESSION_STATE_KEYS {
            bail!("LIMIT_EXCEEDED: session state key limit ({MAX_SESSION_STATE_KEYS}) reached");
        }
    }
    let kv_total: i64 = tx
        .prepare_cached(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM session_expert_kv WHERE session_id = ?1",
        )?
        .query_row(params![session_id], |r| r.get(0))?;
    let old_bytes = old_size.unwrap_or(0).max(0) as u64;
    let projected = (kv_total.max(0) as u64)
        .saturating_sub(old_bytes)
        .saturating_add(new_size)
        .saturating_add(files_bytes);
    if projected > MAX_SESSION_STATE_BYTES {
        bail!("LIMIT_EXCEEDED: session state quota exceeded");
    }
    tx.prepare_cached(
        "INSERT INTO session_expert_kv (session_id, key, value_json, size_bytes, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(session_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           size_bytes = excluded.size_bytes,
           updated_at = excluded.updated_at",
    )?
    .execute(params![
        session_id,
        key,
        encoded,
        new_size as i64,
        updated_at
    ])?;
    tx.commit()?;
    Ok(())
}

pub fn state_delete(db: &Database, session_id: &str, key: &str) -> Result<bool> {
    ensure_live_session(db, session_id)?;
    import_legacy_kv_if_needed(db, session_id)?;
    let removed = db
        .conn()
        .prepare_cached("DELETE FROM session_expert_kv WHERE session_id = ?1 AND key = ?2")?
        .execute(params![session_id, key])?;
    Ok(removed > 0)
}

pub fn state_read_file_raw(
    data_dir: &Path,
    session_id: &str,
    name: &str,
) -> Result<Option<String>> {
    safe_session_id(session_id)?;
    safe_state_file_name(name)?;
    let path = state_files_dir(data_dir, session_id)?.join(name);
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !meta.is_symlink() => Ok(Some(fs::read_to_string(&path)?)),
        Ok(_) => bail!("INVALID_ARGUMENT: state entry is not a regular file"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

pub fn state_write_file_with_kv_bytes(
    data_dir: &Path,
    session_id: &str,
    name: &str,
    content: &str,
    kv_bytes: u64,
) -> Result<()> {
    safe_session_id(session_id)?;
    safe_state_file_name(name)?;
    let files_dir = state_files_dir(data_dir, session_id)?;
    let path = files_dir.join(name);
    let existing_meta = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !meta.is_symlink() => Some(meta),
        Ok(_) => bail!("INVALID_ARGUMENT: state entry is not a regular file"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    if existing_meta.is_none() && count_state_files(&files_dir) >= MAX_SESSION_STATE_FILES {
        bail!("LIMIT_EXCEEDED: session state file limit ({MAX_SESSION_STATE_FILES}) reached");
    }
    let old_len = existing_meta.map(|m| m.len()).unwrap_or(0);
    let projected = kv_bytes
        .saturating_add(dir_size_bytes(&files_dir).saturating_sub(old_len))
        .saturating_add(content.len() as u64);
    if projected > MAX_SESSION_STATE_BYTES {
        bail!("LIMIT_EXCEEDED: session state quota exceeded");
    }
    atomic_write(&path, content.as_bytes())
}

pub fn state_delete_file_raw(data_dir: &Path, session_id: &str, name: &str) -> Result<bool> {
    safe_session_id(session_id)?;
    safe_state_file_name(name)?;
    let path = state_files_dir(data_dir, session_id)?.join(name);
    match fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

#[cfg(test)]
pub fn state_read_file(db: &Database, session_id: &str, name: &str) -> Result<Option<String>> {
    ensure_live_session(db, session_id)?;
    state_read_file_raw(db.data_dir(), session_id, name)
}

#[cfg(test)]
pub fn state_write_file(db: &Database, session_id: &str, name: &str, content: &str) -> Result<()> {
    ensure_live_session(db, session_id)?;
    let kv_bytes = state_kv_bytes(db, session_id)?;
    state_write_file_with_kv_bytes(db.data_dir(), session_id, name, content, kv_bytes)
}

#[cfg(test)]
pub fn state_delete_file(db: &Database, session_id: &str, name: &str) -> Result<bool> {
    ensure_live_session(db, session_id)?;
    state_delete_file_raw(db.data_dir(), session_id, name)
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

/// Full Session State copy (SQLite `session_expert_kv` + `files/`) used by `session.fork`.
pub fn fork_session_state(db: &Database, source_id: &str, target_id: &str) -> Result<()> {
    safe_session_id(source_id)?;
    safe_session_id(target_id)?;
    import_legacy_kv_if_needed(db, source_id)?;
    db.conn().execute(
        "INSERT INTO session_expert_kv (session_id, key, value_json, size_bytes, updated_at)
         SELECT ?1, key, value_json, size_bytes, updated_at
         FROM session_expert_kv
         WHERE session_id = ?2",
        params![target_id, source_id],
    )?;
    let src_files = state_files_dir(db.data_dir(), source_id)?;
    if src_files.exists() {
        let dst_files = state_files_dir(db.data_dir(), target_id)?;
        copy_dir_recursive(&src_files, &dst_files)?;
    }
    Ok(())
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

#[cfg(test)]
#[path = "session_experts_tests.rs"]
mod tests;
