use super::{
    batches::{self, DeliveryInput},
    report_text::report_content,
    repository::{self, Message},
    string,
};
use crate::{
    db::{ms_to_ts, now_ms, Database},
    sessions,
};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

/// Freeze membership, verify each delivery and bind it to the one real turn.
/// The returned input and transcript check derive from the same frozen rows.
pub fn begin_delivery(
    db: &Database,
    session: &str,
    key: &str,
    provider: Option<&str>,
    model: Option<&str>,
    ceiling: Option<&str>,
) -> Result<(String, DeliveryInput, String)> {
    let tx = db.conn().unchecked_transaction()?;
    let members = batches::dispatch_members(db, session, key)?;
    // Enrollment requires identical ceilings. The per-turn clamp also keeps a
    // stricter admitting controller ceiling when a stored queue is resumed.
    repository::title(db, session)?;
    super::permissions::check_target(db, session, &members[0].permission_ceiling)?;
    let turn = sessions::begin_turn(db, session, provider, model)?;
    let ceiling = crate::turn_permissions::clamp(members[0].permission_ceiling.clone(), ceiling);
    let admitted: Option<String> = tx.query_row(
        "SELECT permission_ceiling FROM turn_queue WHERE session_id=?1 AND session_message_id=?2
         AND permission_ceiling IS NOT NULL", params![session,key], |row| row.get(0),
    ).optional()?;
    let ceiling = crate::turn_permissions::clamp(ceiling, admitted.as_deref());
    crate::turn_permissions::record(db.conn(), &turn, &ceiling)?;
    for member in &members {
        let changed = db.conn().execute("UPDATE session_collaboration_messages SET status='running',turn_id=?2,updated_at=?3 WHERE id=?1 AND status='queued'",params![member.id,turn,now_ms()])?;
        if changed != 1 {
            return Err(anyhow!(
                "CONFLICT: session message already claimed or settled"
            ));
        }
    }
    db.conn().execute(
        "DELETE FROM turn_queue WHERE session_message_id=?1 AND session_id=?2",
        params![key, session],
    )?;
    let input = batches::input(&members)?;
    tx.commit()?;
    Ok((turn, input, ceiling))
}

#[cfg(test)]
pub(super) fn begin_turn(
    db: &Database,
    session: &str,
    key: &str,
    provider: Option<&str>,
    model: Option<&str>,
) -> Result<String> {
    Ok(begin_delivery(db, session, key, provider, model, None)?.0)
}

pub(super) fn callback(db: &Database, message: &Message) -> Result<Option<Message>> {
    if !message.notify_on_completion || message.kind == "completion" {
        return Ok(None);
    }
    if let Some(existing) = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE kind='completion' AND reply_to_message_id=?1",
            repository::SELECT
        ))?
        .query_row([&message.id], repository::row)
        .optional()?
    {
        return Ok(Some(existing));
    }
    // A removed sender cannot receive a callback. The original result stays queryable.
    let target_title: Option<String> = db
        .conn()
        .query_row(
            "SELECT title FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            params![message.source_session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(target_title) = target_title else {
        return Ok(None);
    };
    let content = report_content(message);
    let at = ms_to_ts(now_ms());
    let mut receipt = Message {
        id: Uuid::new_v4().to_string(),
        plugin_id: message.plugin_id.clone(),
        source_session_id: message.target_session_id.clone(),
        source_title: message.target_title.clone(),
        target_session_id: message.source_session_id.clone(),
        target_title,
        kind: "completion".into(),
        content,
        status: "queued".into(),
        notify_on_completion: false,
        turn_id: None,
        dispatch_id: None,
        reply_to_message_id: Some(message.id.clone()),
        result: None,
        error: None,
        created_at: at.clone(),
        updated_at: at,
        remaining_hops: message.remaining_hops.saturating_sub(1),
        permission_ceiling: message.permission_ceiling.clone(),
    };
    // Callback uniqueness belongs to the originating delivery, not to a
    // plugin-supplied key in a worker's outbound namespace.
    repository::insert(db, &receipt, &format!("completion:{}", receipt.id))?;
    receipt.dispatch_id = Some(batches::enroll(db, &receipt)?);
    Ok(Some(receipt))
}

/// Must be called after the transcript outbox and durable turn have settled.
/// Repeated terminal notifications return the same receipt, never a new one.
pub fn settle_turn(db: &Database, turn_id: &str) -> Result<Option<Message>> {
    let original = db
        .conn()
        .prepare_cached(&format!("{} WHERE turn_id=?1", repository::SELECT))?
        .query_row(params![turn_id], repository::row)
        .optional()?;
    let Some(message) = original else {
        return Ok(None);
    };
    let (status, error): (String, Option<String>) = db.conn().query_row(
        "SELECT status,error_code FROM turns WHERE id=?1",
        params![turn_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let outcome = match status.as_str() {
        "completed" => "completed",
        "error" => "failed",
        "aborted" => "cancelled",
        _ => return Ok(None),
    };
    let report = if outcome == "completed" {
        db.conn().query_row("SELECT text FROM messages WHERE turn_id=?1 AND role='assistant' ORDER BY seq DESC LIMIT 1",
            params![turn_id],|row|row.get::<_,Option<String>>(0)).optional()?.flatten()
            .map(|text|repository::bounded(&text,12_000))
    } else {
        None
    };
    let tx = db.conn().unchecked_transaction()?;
    db.conn().execute("UPDATE session_collaboration_messages SET status=?2,result=?3,error=?4,updated_at=?5 WHERE turn_id=?1 AND status='running'",
        params![turn_id,outcome,report,error,now_ms()])?;
    let updated =
        repository::get(db, &message.id)?.ok_or_else(|| anyhow!("NOT_FOUND: settled message"))?;
    let receipt = callback(db, &updated)?;
    tx.commit()?;
    Ok(receipt)
}

/// Called inside the owner's transaction by sender cancellation and by the
/// controller removing an entire queue entry. Only a queued row can change.
pub(super) fn cancel_queued_member(db: &Database, mut message: Message) -> Result<()> {
    let changed = db.conn().execute("UPDATE session_collaboration_messages SET status='cancelled',updated_at=?2 WHERE id=?1 AND status='queued'", params![message.id,now_ms()])?;
    if changed != 0 {
        message.status = "cancelled".into();
        callback(db, &message)?;
    }
    Ok(())
}

pub(super) fn cancel(db: &Database, input: &Value) -> Result<Value> {
    let id = string(input, "sessionId", 256)?;
    repository::title(db, id)?;
    let selected = input.get("messageId").and_then(Value::as_str);
    if let Some(message_id) = selected {
        let message = repository::get(db, message_id)?
            .ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
        if message.target_session_id != id {
            return Err(anyhow!(
                "PERMISSION_DENIED: message belongs to another session"
            ));
        }
    }
    let plugin = input.get("pluginId").and_then(Value::as_str);
    let source = input.get("sourceSessionId").and_then(Value::as_str);
    let tx = db.conn().unchecked_transaction()?;
    let candidates = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE target_session_id=?1
        AND status IN ('queued','running') AND (?2 IS NULL OR id=?2)",
            repository::SELECT
        ))?
        .query_map(params![id, selected], repository::row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut message_ids = Vec::new();
    let mut turn_ids = Vec::new();
    for message in candidates {
        if plugin.is_some_and(|plugin| plugin != message.plugin_id)
            || source.is_some_and(|source| source != message.source_session_id)
        {
            if selected.is_some() {
                return Err(anyhow!(
                    "PERMISSION_DENIED: cannot cancel another sender's message"
                ));
            }
            continue;
        }
        if message.status == "running" {
            if let Some(turn) = message.turn_id {
                // A frozen turn is indivisible. Do not turn a member-only
                // request into a whole-turn abort, even for the same sender.
                let (shared, foreign): (bool, bool) = db.conn().query_row(
                    "SELECT COUNT(*)>1, MAX((?2 IS NOT NULL AND plugin_id<>?2) OR
                        (?3 IS NOT NULL AND source_session_id<>?3)) FROM session_collaboration_messages
                     WHERE turn_id=?1", params![turn,plugin,source],|r|Ok((r.get(0)?,r.get(1)?)))?;
                if shared && selected.is_some() {
                    return Err(anyhow!(
                        "CONFLICT: cannot cancel an individual receipt after batch claim"
                    ));
                }
                if !foreign && !turn_ids.contains(&turn) {
                    turn_ids.push(turn);
                }
            }
        } else {
            let key = message.dispatch_id.clone();
            message_ids.push(message.id.clone());
            if key.is_none() {
                db.conn().execute(
                    "DELETE FROM turn_queue WHERE session_message_id=?1 AND session_id=?2",
                    params![message.id, id],
                )?;
            }
            cancel_queued_member(db, message)?;
            if let Some(key) = key {
                batches::refresh_queue(db, id, &key)?;
            }
        }
    }
    tx.commit()?;
    Ok(
        json!({"sessionId":id,"cancelled":true,"sessionRetained":true,
        "messageIds":message_ids,"runningTurnIds":turn_ids}),
    )
}

/// The startup fence keeps received data but never replays an unclaimed or
/// interrupted operation. Existing turn_queue rows are restored held by Agent Host.
///
/// Nothing will ever settle a run this fence closes, so a sender that opted into
/// the completion callback gets the receipt it is waiting for instead of waiting
/// forever. The callback key keeps repeated starts idempotent.
pub fn recover(db: &Database) -> Result<()> {
    let tx = db.conn().unchecked_transaction()?;
    db.conn().execute("UPDATE session_collaboration_messages SET status='interrupted',
        error='Execution interrupted by application restart',updated_at=?1 WHERE status='running'
        OR (status='queued' AND NOT EXISTS(SELECT 1 FROM turn_queue q WHERE q.session_id=session_collaboration_messages.target_session_id AND q.session_message_id=COALESCE(
            (SELECT batch_id FROM completion_batch_members WHERE receipt_id=session_collaboration_messages.id),session_collaboration_messages.id)))",
        params![now_ms()])?;
    let interrupted = {
        let mut statement = db.conn().prepare_cached(
            "SELECT id FROM session_collaboration_messages
            WHERE status='interrupted' AND notify_on_completion=1 AND kind<>'completion'
            AND NOT EXISTS(SELECT 1 FROM session_collaboration_messages receipt WHERE receipt.kind='completion'
                AND receipt.reply_to_message_id=session_collaboration_messages.id) ORDER BY rowid",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in interrupted {
        if let Some(message) = repository::get(db, &id)? {
            callback(db, &message)?;
        }
    }
    tx.commit()?;
    Ok(())
}
