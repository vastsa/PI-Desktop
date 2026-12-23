use std::collections::HashSet;

use super::{repository, string};
use crate::db::{ms_to_ts, now_ms, Database};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension, StatementStatus};
use serde_json::{json, Value};

pub(super) const MAX_DISCOVERABLE_SESSIONS: i64 = 100;

/// A ledger reference survives the deletion of the session it points at, so it
/// reports availability instead of silently disappearing.
fn creator(db: &Database, session_id: &str) -> Result<Option<Value>> {
    let value: Option<(String, String, bool)> = db
        .conn()
        .query_row(
            "SELECT l.created_by_session_id,COALESCE(NULLIF(s.title,''),l.created_by_session_id),
        (s.id IS NOT NULL AND s.deleted_at IS NULL)
        FROM session_collaboration_links l LEFT JOIN sessions s ON s.id=l.created_by_session_id
        WHERE l.session_id=?1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    Ok(value.map(|(session_id, title, available)| {
        json!({"sessionId":session_id,"title":title,"available":available})
    }))
}

fn created_sessions(db: &Database, session_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.conn().prepare_cached(
        "SELECT s.id,COALESCE(NULLIF(s.title,''),s.id)
        FROM session_collaboration_links l JOIN sessions s ON s.id=l.session_id
        WHERE l.created_by_session_id=?1 AND s.deleted_at IS NULL
        ORDER BY l.created_at DESC,l.session_id DESC LIMIT ?2",
    )?;
    let rows = statement.query_map(params![session_id, MAX_DISCOVERABLE_SESSIONS], |row| {
        Ok(json!({"sessionId":row.get::<_, String>(0)?,"title":row.get::<_, String>(1)?,"available":true}))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// The session on the far side of a ledger message, relative to `session_id`.
fn peer_session_id<'a>(message: &'a repository::Message, session_id: &str) -> &'a str {
    if message.target_session_id == session_id {
        &message.source_session_id
    } else {
        &message.target_session_id
    }
}

/// Availability of the referenced peer sessions. One bounded lookup resolves
/// the distinct ids; it never scans or loads the sessions table.
fn available_sessions(db: &Database, session_ids: &[String]) -> Result<HashSet<String>> {
    let mut distinct: Vec<&str> = session_ids
        .iter()
        .map(String::as_str)
        .filter(|id| !id.is_empty())
        .collect();
    distinct.sort_unstable();
    distinct.dedup();
    if distinct.is_empty() {
        return Ok(HashSet::new());
    }
    let placeholders = (1..=distinct.len())
        .map(|index| format!("?{index}"))
        .collect::<Vec<_>>()
        .join(",");
    let mut statement = db.conn().prepare_cached(&format!(
        "SELECT id FROM sessions WHERE id IN ({placeholders}) AND deleted_at IS NULL"
    ))?;
    let rows = statement.query_map(rusqlite::params_from_iter(distinct), |row| {
        row.get::<_, String>(0)
    })?;
    Ok(rows.collect::<rusqlite::Result<HashSet<_>>>()?)
}

fn model_fields(
    db: &Database,
    session_id: &str,
) -> Result<(Option<String>, Option<String>, Option<String>, String)> {
    let (provider_id, model_id, provider_name, model_name, thinking_level): (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    ) = db.conn().query_row(
        "SELECT s.provider_id,s.model_id,p.name,m.display_name,s.thinking_level
        FROM sessions s
        LEFT JOIN providers p ON p.id=s.provider_id
        LEFT JOIN models m ON m.provider_id=s.provider_id AND m.model_id=s.model_id
        WHERE s.id=?1",
        params![session_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )?;
    let model_key = match (provider_id.as_deref(), model_id.as_deref()) {
        (Some(provider), Some(model)) if !provider.is_empty() && !model.is_empty() => {
            Some(format!("{provider}/{model}"))
        }
        _ => None,
    };
    let model_name = model_name.or(model_id);
    Ok((model_key, provider_name, model_name, thinking_level))
}

fn status(db: &Database, session_id: &str) -> Result<String> {
    let turn: Option<(String, String)> = db.conn().query_row(
        "SELECT id,status FROM turns WHERE session_id=?1 ORDER BY started_at DESC,rowid DESC LIMIT 1",
        params![session_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    let current = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE target_session_id=?1
        ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
        created_at DESC,rowid DESC LIMIT 1",
            repository::SELECT
        ))?
        .query_row(params![session_id], repository::row)
        .optional()?;
    let mut value = match turn.as_ref().map(|(_, value)| value.as_str()) {
        Some("running") => "running",
        Some("completed") => "completed",
        Some("error") => "failed",
        Some("aborted") => "cancelled",
        _ => "idle",
    };
    if let Some(message) = &current {
        if value != "running"
            && (turn.is_none()
                || message.status == "queued"
                || message.turn_id.as_deref() == turn.as_ref().map(|(id, _)| id.as_str()))
        {
            value = &message.status;
        }
    }
    Ok(value.to_string())
}

pub(super) fn result(db: &Database, input: &Value) -> Result<Value> {
    let session_id = string(input, "sessionId", 256)?;
    repository::title(db, session_id)?;
    let message = match input.get("messageId").and_then(Value::as_str) {
        Some(id) => repository::get(db, id)?,
        None => repository::latest_incoming(
            db,
            session_id,
            input.get("turnId").and_then(Value::as_str),
        )?,
    };
    if input.get("messageId").is_some() && message.is_none() {
        return Err(anyhow!("NOT_FOUND: session message"));
    }
    if message
        .as_ref()
        .is_some_and(|value| value.target_session_id != session_id)
    {
        return Err(anyhow!("NOT_FOUND: message for session"));
    }
    let ready = message
        .as_ref()
        .is_some_and(|value| !matches!(value.status.as_str(), "queued" | "running"));
    Ok(json!({"ready":ready,"message":message}))
}

pub(super) fn summary(db: &Database, id: &str) -> Result<Value> {
    let title = repository::title(db, id)?;
    let creator = creator(db, id)?;
    let turn: Option<(String,String)> = db.conn().query_row(
        "SELECT id,status FROM turns WHERE session_id=?1 ORDER BY started_at DESC,rowid DESC LIMIT 1",
        params![id],|row|Ok((row.get(0)?,row.get(1)?))).optional()?;
    let current = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE target_session_id=?1
        ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
        created_at DESC,rowid DESC LIMIT 1",
            repository::SELECT
        ))?
        .query_row(params![id], repository::row)
        .optional()?;
    let mut status = match turn.as_ref().map(|(_, status)| status.as_str()) {
        Some("running") => "running",
        Some("completed") => "completed",
        Some("error") => "failed",
        Some("aborted") => "cancelled",
        _ => "idle",
    }
    .to_string();
    if let Some(message) = &current {
        if status != "running"
            && (turn.is_none()
                || message.status == "queued"
                || message.turn_id.as_deref() == turn.as_ref().map(|(id, _)| id.as_str()))
        {
            status = message.status.clone();
        }
    }
    let (model_key, provider_name, model_name, thinking_level) = model_fields(db, id)?;
    // Peer references come from the ledger, so resolve their availability with
    // one bounded lookup for the at most five distinct referenced sessions.
    let current_task = current.filter(|message| {
        message.status == "queued"
            || message.turn_id.as_deref() == turn.as_ref().map(|(id, _)| id.as_str())
    });
    let recent = repository::recent(db, id, 4)?;
    let mut referenced: Vec<String> = recent
        .iter()
        .map(|message| peer_session_id(message, id).to_owned())
        .collect();
    if let Some(message) = &current_task {
        referenced.push(message.source_session_id.clone());
    }
    let available = available_sessions(db, &referenced)?;
    let exchanges: Vec<Value> = recent.into_iter().map(|message| {
        let incoming = message.target_session_id == id;
        let peer_id = if incoming {
            message.source_session_id.clone()
        } else {
            message.target_session_id.clone()
        };
        let peer_available = available.contains(&peer_id);
        let peer_title = if incoming { &message.source_title } else { &message.target_title };
        json!({"messageId":message.id,"direction":if incoming {"incoming"}else{"outgoing"},
            "peer":{"sessionId":peer_id,"title":peer_title,"available":peer_available},
            "kind":message.kind,"status":message.status,"preview":repository::bounded(&message.content,240),"createdAt":message.created_at})
    }).collect();
    let mut value = json!({"sessionId":id,"title":title,"status":status,"observedAt":ms_to_ts(now_ms()),"thinkingLevel":thinking_level,"recentExchanges":exchanges});
    if let Some(model) = model_key {
        value["modelKey"] = json!(model);
    }
    if let Some(name) = provider_name {
        value["providerName"] = json!(name);
    }
    if let Some(name) = model_name {
        value["modelName"] = json!(name);
    }
    if let Some(created_by) = creator {
        value["createdBySession"] = created_by;
    }
    let created = created_sessions(db, id)?;
    if !created.is_empty() {
        value["createdSessions"] = json!(created);
    }
    if let Some(message) = current_task {
        let sender_available = available.contains(&message.source_session_id);
        value["currentTask"] = json!({"messageId":message.id,"senderSession":{"sessionId":message.source_session_id,"title":message.source_title,"available":sender_available},
            "text":repository::bounded(&message.content,512),"status":message.status,"turnId":message.turn_id,"createdAt":message.created_at});
        if !matches!(message.status.as_str(), "queued" | "running")
            && message.turn_id.as_deref() == turn.as_ref().map(|(id, _)| id.as_str())
        {
            value["result"] = json!({"messageId":message.id,"turnId":message.turn_id,"status":message.status,"text":message.result,"error":message.error});
        }
    }
    if let Some(task) = value.get_mut("currentTask").and_then(Value::as_object_mut) {
        task.retain(|_, value| !value.is_null());
    }
    if let Some(result) = value.get_mut("result").and_then(Value::as_object_mut) {
        result.retain(|_, value| !value.is_null());
    }
    Ok(value)
}

struct ListRow {
    id: String,
    title: String,
    provider_id: Option<String>,
    model_id: Option<String>,
    provider_name: Option<String>,
    model_name: Option<String>,
    updated_at: i64,
}

fn list_entry(db: &Database, row: ListRow) -> Result<Value> {
    let model_key = match (row.provider_id.as_deref(), row.model_id.as_deref()) {
        (Some(provider), Some(model)) if !provider.is_empty() && !model.is_empty() => {
            Some(format!("{provider}/{model}"))
        }
        _ => None,
    };
    let model_name = row.model_name.or(row.model_id);
    let mut item = json!({
        "sessionId": row.id,
        "title": row.title,
        "status": status(db, &row.id)?,
        "updatedAt": ms_to_ts(row.updated_at),
    });
    if let Some(model) = model_key {
        item["modelKey"] = json!(model);
    }
    if let Some(name) = row.provider_name {
        item["providerName"] = json!(name);
    }
    if let Some(name) = model_name {
        item["modelName"] = json!(name);
    }
    if let Some(created_by) = creator(db, &row.id)? {
        item["createdBySession"] = created_by;
    }
    let created = created_sessions(db, &row.id)?;
    if !created.is_empty() {
        item["createdSessions"] = json!(created);
    }
    Ok(item)
}

macro_rules! list_select {
    () => {
        "SELECT s.id,COALESCE(NULLIF(s.title,''),s.id),s.provider_id,s.model_id,
            p.name,m.display_name,s.updated_at
        FROM sessions s
        LEFT JOIN providers p ON p.id=s.provider_id
        LEFT JOIN models m ON m.provider_id=s.provider_id AND m.model_id=s.model_id"
    };
}

const LIST_FIRST_PAGE_SQL: &str = concat!(
    list_select!(),
    " WHERE s.deleted_at IS NULL ORDER BY s.updated_at DESC,s.id DESC LIMIT ?1",
);

/// After the first page, compare the full `(updated_at, id)` key so SQLite can
/// SEARCH `idx_sessions_updated_id` instead of re-scanning the newer prefix.
const LIST_SEEK_PAGE_SQL: &str = concat!(
    list_select!(),
    " WHERE s.deleted_at IS NULL AND (s.updated_at, s.id) < (?1, ?2)",
    " ORDER BY s.updated_at DESC,s.id DESC LIMIT ?3",
);

pub(super) struct ListScan {
    pub sessions: Value,
    #[cfg_attr(not(test), allow(dead_code))]
    pub pages: i64,
    #[cfg_attr(not(test), allow(dead_code))]
    pub vm_steps: i64,
}

fn map_list_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ListRow> {
    Ok(ListRow {
        id: row.get(0)?,
        title: row.get(1)?,
        provider_id: row.get(2)?,
        model_id: row.get(3)?,
        provider_name: row.get(4)?,
        model_name: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

fn query_list_page(
    statement: &mut rusqlite::CachedStatement<'_>,
    params: impl rusqlite::Params,
) -> Result<(Vec<ListRow>, i64)> {
    let page = statement
        .query_map(params, map_list_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok((
        page,
        i64::from(statement.reset_status(StatementStatus::VmStep)),
    ))
}

/// Discover sessions the Host will accept as collaboration peers. The same
/// Agent-permission policy as send/spawn is applied, and the result stays
/// bounded by `MAX_DISCOVERABLE_SESSIONS` after that filter — not before it,
/// so newer contract sessions cannot crowd eligible peers out of the window.
pub(super) fn list(db: &Database) -> Result<Value> {
    Ok(list_scan(db)?.sessions)
}

/// Same discovery as `list`, plus page and SQLite VM-step counters for the
/// paging SELECTs (not the per-row policy lookups).
pub(super) fn list_scan(db: &Database) -> Result<ListScan> {
    let mut first = db.conn().prepare_cached(LIST_FIRST_PAGE_SQL)?;
    let mut seek = db.conn().prepare_cached(LIST_SEEK_PAGE_SQL)?;
    let mut sessions = Vec::new();
    let mut cursor: Option<(i64, String)> = None;
    let mut pages = 0i64;
    let mut vm_steps = 0i64;
    loop {
        let (page, steps) = match &cursor {
            None => query_list_page(&mut first, params![MAX_DISCOVERABLE_SESSIONS])?,
            Some((updated_at, id)) => query_list_page(
                &mut seek,
                params![updated_at, id, MAX_DISCOVERABLE_SESSIONS],
            )?,
        };
        pages += 1;
        vm_steps += steps;
        let Some(last) = page.last() else {
            break;
        };
        let exhausted = (page.len() as i64) < MAX_DISCOVERABLE_SESSIONS;
        let last_updated_at = last.updated_at;
        let last_id = last.id.clone();
        for row in page {
            if !super::permissions::has_agent_permission(db, &row.id)? {
                continue;
            }
            sessions.push(list_entry(db, row)?);
            if sessions.len() as i64 == MAX_DISCOVERABLE_SESSIONS {
                break;
            }
        }
        if sessions.len() as i64 == MAX_DISCOVERABLE_SESSIONS || exhausted {
            break;
        }
        cursor = Some((last_updated_at, last_id));
    }
    Ok(ListScan {
        sessions: json!({"sessions": sessions}),
        pages,
        vm_steps,
    })
}

#[cfg(test)]
pub(super) fn list_seek_query_plan(db: &Database) -> Result<Vec<String>> {
    let sql = format!("EXPLAIN QUERY PLAN {LIST_SEEK_PAGE_SQL}");
    let mut statement = db.conn().prepare(&sql)?;
    let rows = statement.query_map(params![1, "cursor", MAX_DISCOVERABLE_SESSIONS], |row| {
        row.get::<_, String>(3)
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}
