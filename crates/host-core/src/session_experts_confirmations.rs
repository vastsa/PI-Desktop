//! Persisted business confirmations (`requestConfirmation`) for Session Experts.

use anyhow::{anyhow, bail, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, Database};

const MAX_CONFIRMATION_TITLE_CHARS: usize = 256;
const MAX_CONFIRMATION_SUMMARY_CHARS: usize = 8_192;
const MAX_CONFIRMATION_ACTIONS: usize = 8;
const MAX_CONFIRMATION_ACTION_ID_CHARS: usize = 64;
const MAX_CONFIRMATION_ACTION_LABEL_CHARS: usize = 128;
const MAX_CONFIRMATION_ACTIONS_JSON_BYTES: usize = 16_384;
const MAX_CONFIRMATION_NOTE_BYTES: usize = 4_096;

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

fn validate_preview_file_path(path: &str) -> Result<()> {
    if path.trim().is_empty() {
        bail!("INVALID_ARGUMENT: previewFilePath must not be empty");
    }
    if path.chars().any(|c| c == '\0' || c.is_control()) {
        bail!("INVALID_ARGUMENT: previewFilePath contains disallowed control characters");
    }
    let bytes = path.as_bytes();
    let is_win_drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if path.starts_with('/') || path.starts_with('\\') || is_win_drive {
        bail!("INVALID_ARGUMENT: previewFilePath must be a relative path");
    }
    if path.split(['/', '\\']).any(|seg| seg == "..") {
        bail!("INVALID_ARGUMENT: previewFilePath must not contain parent traversal segments");
    }
    Ok(())
}

fn validate_confirmation_actions(actions: &Value) -> Result<String> {
    let entries = actions
        .as_array()
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: actions must be an array"))?;
    if entries.is_empty() || entries.len() > MAX_CONFIRMATION_ACTIONS {
        bail!("INVALID_ARGUMENT: actions must contain 1..={MAX_CONFIRMATION_ACTIONS} entries");
    }
    let mut seen_ids = HashSet::new();
    for entry in entries {
        let obj = entry.as_object().ok_or_else(|| {
            anyhow!("INVALID_ARGUMENT: each confirmation action must be an object")
        })?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| {
                !s.is_empty()
                    && s.trim() == *s
                    && s.chars().count() <= MAX_CONFIRMATION_ACTION_ID_CHARS
            })
            .ok_or_else(|| anyhow!("INVALID_ARGUMENT: confirmation action id is invalid"))?;
        if !seen_ids.insert(id) {
            bail!("INVALID_ARGUMENT: duplicate confirmation action id {id}");
        }
        let label_ok = obj
            .get("label")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|s| {
                !s.is_empty() && s.chars().count() <= MAX_CONFIRMATION_ACTION_LABEL_CHARS
            });
        if !label_ok {
            bail!("INVALID_ARGUMENT: confirmation action {id} requires a valid label");
        }
        if let Some(allow_note) = obj.get("allowNote").filter(|v| !v.is_null()) {
            if !allow_note.is_boolean() {
                bail!("INVALID_ARGUMENT: confirmation action {id} allowNote must be a boolean");
            }
        }
    }
    let actions_json = serde_json::to_string(actions)?;
    if actions_json.len() > MAX_CONFIRMATION_ACTIONS_JSON_BYTES {
        bail!("INVALID_ARGUMENT: confirmation actions exceed maximum size");
    }
    Ok(actions_json)
}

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
    if input.title.trim().is_empty() || input.title.chars().count() > MAX_CONFIRMATION_TITLE_CHARS {
        bail!(
            "INVALID_ARGUMENT: confirmation title must be 1..={MAX_CONFIRMATION_TITLE_CHARS} chars"
        );
    }
    if input.summary.chars().count() > MAX_CONFIRMATION_SUMMARY_CHARS {
        bail!(
            "INVALID_ARGUMENT: confirmation summary exceeds {MAX_CONFIRMATION_SUMMARY_CHARS} chars"
        );
    }
    if let Some(preview_path) = input.preview_file_path {
        validate_preview_file_path(preview_path)?;
    }
    let actions_json = validate_confirmation_actions(input.actions)?;
    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    let tx = db.conn().unchecked_transaction()?;
    let session_binding: Option<(Option<i64>, Option<String>, Option<String>)> = tx
        .prepare_cached(
            "SELECT deleted_at, expert_plugin_id, expert_id FROM sessions WHERE id = ?1",
        )?
        .query_row(params![input.session_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    let Some((deleted_at, bound_plugin_id, bound_expert_id)) = session_binding else {
        bail!(
            "SESSION_NOT_FOUND: session {} does not exist",
            input.session_id
        );
    };
    if deleted_at.is_some() {
        bail!("SESSION_NOT_FOUND: session {} is deleted", input.session_id);
    }
    if bound_plugin_id.as_deref() != Some(input.plugin_id)
        || bound_expert_id.as_deref() != Some(input.expert_id)
    {
        bail!(
            "INVALID_ARGUMENT: confirmation expert ({}/{}) does not match session binding",
            input.plugin_id,
            input.expert_id
        );
    }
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
        .prepare_cached(&sql)?
        .query_row(params![id], row_to_confirmation)
        .optional()?)
}

pub fn list_confirmations(
    db: &Database,
    session_id: &str,
    statuses: Option<&[String]>,
) -> Result<Vec<ExpertConfirmationRecord>> {
    let filter = statuses.filter(|list| !list.is_empty());
    let mut out = Vec::new();
    if let Some(list) = filter {
        for status in list {
            if !matches!(
                status.as_str(),
                "pending" | "resolved" | "interrupted" | "cancelled"
            ) {
                bail!("INVALID_ARGUMENT: invalid confirmation status filter {status}");
            }
        }
        let statuses_json = serde_json::to_string(list)?;
        let sql = format!(
            "{CONFIRMATION_SELECT}
             WHERE session_id = ?1 AND status IN (SELECT value FROM json_each(?2))
             ORDER BY created_at DESC LIMIT 20"
        );
        let mut stmt = db.conn().prepare_cached(&sql)?;
        let rows = stmt.query_map(params![session_id, statuses_json], row_to_confirmation)?;
        for row in rows {
            out.push(row?);
        }
    } else {
        let sql = format!(
            "{CONFIRMATION_SELECT} WHERE session_id = ?1 ORDER BY created_at DESC LIMIT 20"
        );
        let mut stmt = db.conn().prepare_cached(&sql)?;
        let rows = stmt.query_map(params![session_id], row_to_confirmation)?;
        for row in rows {
            out.push(row?);
        }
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
    let tx = db.conn().unchecked_transaction()?;
    let actions_raw: Option<String> = tx
        .prepare_cached(
            "SELECT actions_json FROM expert_confirmations
             WHERE confirmation_id = ?1 AND session_id = ?2 AND status = 'pending'",
        )?
        .query_row(params![confirmation_id, session_id], |r| r.get(0))
        .optional()?;
    let Some(actions_raw) = actions_raw else {
        bail!("EXPERT_CONFIRMATION_STALE: confirmation is no longer pending");
    };
    let parsed_actions: Value = serde_json::from_str(&actions_raw)
        .map_err(|_| anyhow!("INTERNAL: stored confirmation actions are corrupted"))?;
    let matched_action = parsed_actions
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(action_id))
        })
        .ok_or_else(|| {
            anyhow!("INVALID_ARGUMENT: actionId {action_id} is not in confirmation actions")
        })?;
    if let Some(note_text) = note.filter(|s| !s.is_empty()) {
        if matched_action.get("allowNote").and_then(Value::as_bool) != Some(true) {
            bail!("INVALID_ARGUMENT: action {action_id} does not allow a note");
        }
        if note_text.len() > MAX_CONFIRMATION_NOTE_BYTES {
            bail!(
                "INVALID_ARGUMENT: confirmation note exceeds {MAX_CONFIRMATION_NOTE_BYTES} bytes"
            );
        }
    }
    let changed = tx.execute(
        "UPDATE expert_confirmations
         SET status = 'resolved', selected_action_id = ?1, note = ?2, resolved_at = ?3
         WHERE confirmation_id = ?4 AND session_id = ?5 AND status = 'pending'",
        params![action_id, note, now, confirmation_id, session_id],
    )?;
    if changed != 1 {
        bail!("EXPERT_CONFIRMATION_STALE: confirmation is no longer pending");
    }
    tx.commit()?;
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
        crate::task_slot::pause_active_goal_in_tx(&tx, &sid, now)?;
    }
    tx.commit()?;
    Ok(changed)
}
