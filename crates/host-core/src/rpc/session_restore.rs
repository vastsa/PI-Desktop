use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::Mutex;

use super::{remote_tools, rpc_err, session_display, JsonRpcError};
use crate::{
    db::Database,
    sessions::{self, SessionDetail},
    state::AppState,
    transcripts::restore,
};

pub(super) async fn outline(
    state: Arc<Mutex<AppState>>,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?
        .to_owned();
    let offset = params
        .get("offset")
        .and_then(Value::as_i64)
        .unwrap_or_default()
        .max(0);
    let limit = params
        .get("limit")
        .and_then(Value::as_i64)
        .map(|size| size.clamp(1, 200));
    tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
        let (data_dir, candidates, more) = {
            let current = state.blocking_lock();
            let db = &current.db;
            if sessions::session_summary(db, &id)?.is_none() {
                return Ok(json!({"messages": []}));
            }
            let mut query = db.conn().prepare_cached(
                "SELECT m.id, t.id FROM messages m LEFT JOIN turns t ON m.turn_id=t.id AND t.session_id=m.session_id
                 WHERE m.session_id=?1 AND (m.role IN ('user','assistant') OR m.tool_name IN ('BashOutput','TaskReport'))
                 ORDER BY m.seq LIMIT ?2 OFFSET ?3"
            )?;
            let mut rows = query.query(rusqlite::params![id, limit.map_or(-1, |size| size + 1), offset])?;
            let mut candidates = HashMap::new();
            let mut more = false;
            while let Some(row) = rows.next()? {
                if limit == Some(candidates.len() as i64) {
                    more = true;
                    break;
                }
                candidates.insert(row.get(0)?, row.get(1)?);
            }
            (db.data_dir().to_owned(), candidates, more)
        };
        let messages = restore::outline::read(&data_dir, &id, &candidates)?;
        Ok(json!({"messages": messages, "hasMore": more}))
    }).await.map_err(|error| internal(error.into()))?.map_err(internal)
}

pub(super) fn history_page(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let before = match params.get("beforeItemId") {
        None => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => {
            return Err(rpc_err(
                1002,
                "beforeItemId must be a string",
                "INVALID_PARAMS",
            ))
        }
    };
    let limit = params
        .get("messageLimit")
        .and_then(Value::as_u64)
        .filter(|limit| *limit > 0)
        .ok_or_else(|| rpc_err(1002, "positive messageLimit required", "INVALID_PARAMS"))?
        .try_into()
        .map_err(|_| rpc_err(1002, "invalid messageLimit", "INVALID_PARAMS"))?;
    let Some(summary) = sessions::session_summary(db, id).map_err(internal)? else {
        return Ok(json!({ "messages": [], "hasMoreBefore": false }));
    };
    let page = restore::history_page(db.data_dir(), id, before, limit).map_err(internal)?;
    // Use the same turn attribution as session.get, without returning the
    // session summary or unrelated compaction and plan records to RACP.
    let mut result = session_display::serialize(
        db,
        Some(SessionDetail {
            summary,
            messages: page
                .messages
                .into_iter()
                .map(sessions::record_to_ui)
                .collect(),
            plan_history: Vec::new(),
            navigation_parent: None,
            message_start: None,
            message_end: None,
            has_more_after: None,
            has_more_before: Some(page.has_more_before),
            compaction: None,
            compactions: Vec::new(),
        }),
    )?;
    Ok(json!({
        "messages": result["messages"].take(),
        "hasMoreBefore": page.has_more_before,
    }))
}

pub(super) fn contains_message(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let message_id = params
        .get("messageId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "messageId required", "INVALID_PARAMS"))?;
    let contains = if sessions::session_summary(db, id)
        .map_err(internal)?
        .is_some()
    {
        restore::contains_message(db.data_dir(), id, message_id).map_err(internal)?
    } else {
        false
    };
    Ok(json!({ "contains": contains }))
}

fn internal(error: anyhow::Error) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

#[cfg(test)]
#[tokio::test]
async fn outline_receipts_keep_only_source_ids_and_allow_bounded_older_jumps() {
    let directory = tempfile::tempdir().unwrap();
    let mut app = AppState::open(directory.path()).unwrap();
    app.handshook = true;
    let session = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
    let turn = sessions::begin_turn(&app.db, &session.id, None, None).unwrap();
    for mut row in [
        json!({"role":"user","id":"ask","content":"request"}),
        json!({"role":"tool","id":"cmd","toolName":"Bash","content":"private"}),
        json!({"role":"tool","id":"background-completion-job","toolCallId":"background-completion-job","toolName":"BashOutput","content":"private",
            "toolResult":{"details":{"automaticBackgroundCompletion":true,"sourceTurnId":"origin","requestId":"root","output":"private"}}}),
        json!({"role":"assistant","id":"answer","content":"done"}),
    ] {
        row["createdAt"] = json!("2026-12-01T00:00:00Z");
        sessions::append_message(
            &app.db,
            &session.id,
            &serde_json::from_value(row).unwrap(),
            Some(&turn),
        )
        .unwrap();
    }
    let state = Arc::new(Mutex::new(app));
    let call = |method: &'static str, params| {
        super::handle_request(
            state.clone(),
            method,
            params,
            tokio::sync::mpsc::unbounded_channel().0,
        )
    };
    let page = call("session.outline", json!({"id":session.id,"limit":2}))
        .await
        .unwrap();
    assert_eq!(page["messages"][0]["turnId"], turn);
    assert_eq!(
        page["messages"][1]["toolResult"]["details"]["requestId"],
        "root"
    );
    assert_eq!(page["hasMore"], true);
    assert!(!page.to_string().contains("private"));
    let older = call(
        "session.get",
        json!({"id":session.id,"messageAround":page["messages"][0]["id"],"messageLimit":1}),
    )
    .await
    .unwrap();
    assert_eq!(older["session"]["messages"][0]["content"], "request");
    let tail = call(
        "session.outline",
        json!({"id":session.id,"offset":2,"limit":2}),
    )
    .await
    .unwrap();
    assert_eq!(tail["messages"][0]["id"], "answer");
    assert_eq!(tail["hasMore"], false);
}

pub(super) fn restore_context(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    if sessions::session_summary(db, id)
        .map_err(internal)?
        .is_none()
    {
        return Ok(json!({ "session": null }));
    }
    let excluded: Vec<String> = params
        .get("excludeMessageIds")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let continuation = match params.get("cursor") {
        None => None,
        Some(cursor) => Some((
            cursor
                .get("position")
                .and_then(Value::as_u64)
                .and_then(|value| usize::try_from(value).ok())
                .filter(|position| *position > 0)
                .ok_or_else(|| rpc_err(1002, "invalid cursor position", "INVALID_PARAMS"))?,
            cursor
                .get("generation")
                .and_then(Value::as_str)
                .filter(|generation| !generation.is_empty())
                .ok_or_else(|| rpc_err(1002, "invalid cursor generation", "INVALID_PARAMS"))?,
        )),
    };
    let limit = match params.get("messageLimit") {
        Some(limit) => Some(
            limit
                .as_u64()
                .and_then(|value| usize::try_from(value).ok())
                .filter(|limit| *limit > 0)
                .ok_or_else(|| rpc_err(1002, "positive messageLimit required", "INVALID_PARAMS"))?,
        ),
        None => None,
    };
    let read = crate::transcripts::context_restore::read_context(
        db.data_dir(),
        id,
        &excluded,
        continuation.map_or(0, |cursor| cursor.0),
        continuation.map(|cursor| cursor.1),
        limit,
    )
    .map_err(internal)?;
    Ok(json!({ "session": {
        "messages": read.messages.into_iter().map(sessions::record_to_ui).collect::<Vec<_>>(),
        "compaction": read.compaction,
        "nextCursor": read.next_position.map(|position| json!({"position": position, "generation": read.generation})),
        "excludedCheckpointAnchor": read.excluded_checkpoint_anchor,
        "readBytes": read.read_bytes,
    }}))
}

pub(super) fn get_metadata(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let session = sessions::session_summary(db, id)
        .map_err(internal)?
        .map(|summary| remote_tools::session_value(db, summary))
        .transpose()?;
    Ok(json!({ "session": session }))
}

pub(super) fn get_session(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let message_before = params.get("messageBefore").and_then(|v| v.as_i64());
    let message_around = params
        .get("messageAround")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let message_limit = params.get("messageLimit").and_then(|v| v.as_i64());
    let snapshot = params.get("messageRevision");
    let revision = match snapshot {
        None | Some(Value::Null) => None,
        Some(Value::String(revision)) if !revision.is_empty() => Some(revision.as_str()),
        Some(_) => return Err(rpc_err(1002, "invalid messageRevision", "INVALID_PARAMS")),
    };
    if snapshot.is_some()
        && (message_limit.is_none()
            || message_around.is_some()
            || message_before.is_some() != revision.is_some())
    {
        return Err(rpc_err(
            1002,
            "messageRevision requires a tail or continuation window",
            "INVALID_PARAMS",
        ));
    }
    if message_before.is_some_and(|value| value < 0)
        || message_limit.is_some_and(|value| value <= 0)
        || (message_around.is_some() && (message_before.is_some() || message_limit.is_none()))
    {
        return Err(rpc_err(
            1002,
            "session read window must use non-negative messageBefore and positive messageLimit",
            "INVALID_PARAMS",
        ));
    }
    let content_limit = params
        .get("contentLimit")
        .and_then(|v| v.as_u64())
        .map(|limit| limit.min(256 * 1024) as usize);
    if params
        .get("contentLimit")
        .and_then(|value| value.as_u64())
        .is_some_and(|value| value == 0)
    {
        return Err(rpc_err(
            1002,
            "session contentLimit must be positive",
            "INVALID_PARAMS",
        ));
    }
    let (session, revision) = sessions::get_session_with_snapshot(
        db,
        id,
        sessions::SessionReadOptions {
            message_around,
            message_before,
            message_limit,
            content_limit,
        },
        snapshot.is_some(),
        revision,
    )
    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    let mut session = remote_tools::decorate_session(db, session_display::serialize(db, session)?)?;
    if let Some(revision) = revision {
        session["messageRevision"] = json!(revision);
    }
    Ok(json!({ "session": session }))
}
