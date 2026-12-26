//! Durable grouping and freeze rules for Host-generated completion receipts.
//! The queue row is a mutable preview; only `begin_delivery` can freeze and
//! hand input to a worker. Original ledger receipt rows are never coalesced.
use super::repository::{self, Message};
use crate::db::{now_ms, Database};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};

const MAX_RECEIPTS: i64 = 8;
const MAX_CONTENT_BYTES: i64 = 64 * 1024;

#[derive(Debug, Serialize)]
pub struct DeliveryInput {
    pub content: String,
    pub origin: Value,
}

pub(super) fn input(members: &[Message]) -> Result<DeliveryInput> {
    let first = members
        .first()
        .ok_or_else(|| anyhow!("CONFLICT: delivery is no longer queued"))?;
    let mut origin = repository::origin(first);
    let mut content = first.content.clone();
    if members.len() > 1 {
        let mut sources = Vec::with_capacity(members.len());
        for (index, member) in members.iter().enumerate() {
            let reply = member
                .reply_to_message_id
                .as_ref()
                .ok_or_else(|| anyhow!("INTERNAL: completion receipt has no source delivery"))?;
            sources.push(json!({
                "messageId": member.id,
                "sourceSessionId": member.source_session_id,
                "sourceTitle": member.source_title,
                "replyToMessageId": reply,
            }));
            if index != 0 {
                if !content.ends_with('\n') {
                    content.push('\n');
                }
                content.push('\n');
                content.push_str(&member.content);
            }
        }
        origin["completionSources"] = json!(sources);
    }
    Ok(DeliveryInput { content, origin })
}

/// Active receipts in durable arrival order. `key` stays the first receipt ID
/// even if that sender cancels before claim; membership never changes after claim.
pub(super) fn queued(db: &Database, key: &str) -> Result<Vec<Message>> {
    let mut stmt = db.conn().prepare_cached(&format!(
        "{} JOIN completion_batch_members b ON b.receipt_id=session_collaboration_messages.id
        WHERE b.batch_id=?1 AND session_collaboration_messages.status='queued' ORDER BY b.arrival",
        repository::SELECT
    ))?;
    let rows = stmt
        .query_map([key], repository::row)?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// Only enrolled receipts enter the search. The newly inserted row has no
/// membership yet; a task, message or user prompt is never a candidate.
/// Use the latest queued batch, not an older one with unused capacity.
pub(super) fn enroll(db: &Database, receipt: &Message) -> Result<String> {
    let candidate: Option<String> = db
        .conn()
        .query_row(
            "SELECT batch_id FROM (
                SELECT b.batch_id,m.plugin_id,m.permission_ceiling,m.remaining_hops
                FROM session_collaboration_messages m
                JOIN completion_batch_members b ON b.receipt_id=m.id
                WHERE m.target_session_id=?1 AND m.kind='completion' AND m.status='queued'
                ORDER BY b.arrival DESC LIMIT 1
            ) WHERE plugin_id=?2 AND permission_ceiling=?3 AND remaining_hops=?4",
            params![
                receipt.target_session_id,
                receipt.plugin_id,
                receipt.permission_ceiling,
                receipt.remaining_hops
            ],
            |row| row.get(0),
        )
        .optional()?;
    let mut key = &receipt.id;
    if let Some(candidate) = &candidate {
        let (count, bytes): (i64, i64) = db.conn().query_row(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN m.status='queued'
                THEN length(CAST(m.content AS BLOB))+2 ELSE 0 END),0)
             FROM completion_batch_members b JOIN session_collaboration_messages m ON m.id=b.receipt_id
             WHERE b.batch_id=?1",
            [candidate],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if count < MAX_RECEIPTS && bytes + receipt.content.len() as i64 <= MAX_CONTENT_BYTES {
            key = candidate;
        }
    }
    db.conn().execute(
        "INSERT INTO completion_batch_members(receipt_id,batch_id) VALUES(?1,?2)",
        params![receipt.id, key],
    )?;
    refresh_queue(db, &receipt.target_session_id, key)?;
    Ok(key.to_owned())
}

/// Keep the durable queue preview synchronized while the receipt is unclaimed.
pub(super) fn refresh_queue(db: &Database, session: &str, key: &str) -> Result<()> {
    let entry: Option<String> = db
        .conn()
        .query_row(
            "SELECT id FROM turn_queue WHERE session_id=?1 AND session_message_id=?2",
            params![session, key],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(queue_id) = entry {
        let members = queued(db, key)?;
        if members.is_empty() {
            db.conn()
                .execute("DELETE FROM turn_queue WHERE id=?1", [&queue_id])?;
        } else {
            // input_hash describes admission, not the mutable preview; a retry
            // with the original input must still resolve to the same queue row.
            db.conn().execute(
                "UPDATE turn_queue SET content=?2 WHERE id=?1",
                params![queue_id, input(&members)?.content],
            )?;
        }
    }
    Ok(())
}

/// One representative per queued batch. The representative is the earliest
/// still-queued receipt, while dispatchId stays the batch's immutable first ID.
pub(super) fn pending(db: &Database, session_id: Option<&str>) -> Result<Vec<Message>> {
    let mut stmt = db.conn().prepare_cached(&format!(
        "{} JOIN completion_batch_members b ON b.receipt_id=session_collaboration_messages.id
        WHERE b.arrival IN (
            SELECT MIN(b.arrival) FROM session_collaboration_messages m
            JOIN completion_batch_members b ON m.id=b.receipt_id
            WHERE m.kind='completion' AND m.status='queued'
              AND (?1 IS NULL OR m.target_session_id=?1)
            GROUP BY b.batch_id ORDER BY MIN(b.arrival) LIMIT 64
        ) ORDER BY b.arrival",
        repository::SELECT
    ))?;
    let rows = stmt
        .query_map([session_id], repository::row)?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

pub(super) fn dispatch_members(db: &Database, session_id: &str, key: &str) -> Result<Vec<Message>> {
    let record = repository::get(db, key)?.ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
    if record.target_session_id != session_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: message belongs to another session"
        ));
    }
    let members = if record.kind == "completion" {
        queued(db, key)?
    } else if record.status == "queued" {
        vec![record]
    } else {
        vec![]
    };
    if members.is_empty() {
        return Err(anyhow!(
            "CONFLICT: session message already claimed or settled"
        ));
    }
    Ok(members)
}

pub(crate) fn queue_content(db: &Database, session: &str, key: &str) -> Result<String> {
    Ok(input(&dispatch_members(db, session, key)?)?.content)
}

pub(super) fn claimed_input(db: &Database, turn: &str) -> Result<Option<DeliveryInput>> {
    let mut stmt = db.conn().prepare_cached(&format!(
        "{} LEFT JOIN completion_batch_members b ON b.receipt_id=session_collaboration_messages.id
        WHERE session_collaboration_messages.turn_id=?1 ORDER BY b.arrival",
        repository::SELECT
    ))?;
    let members = stmt
        .query_map([turn], repository::row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if members.is_empty() {
        Ok(None)
    } else {
        input(&members).map(Some)
    }
}

/// Host turn-queue removal is whole-batch cancellation; sender cancellation is
/// deliberately different and only updates the selected receipt.
pub(crate) fn cancel_entry(db: &Database, session: &str, key: &str) -> Result<()> {
    let Some(message) = repository::get(db, key)? else {
        return Ok(());
    };
    if message.target_session_id != session {
        return Err(anyhow!(
            "PERMISSION_DENIED: message belongs to another session"
        ));
    }
    if message.kind != "completion" {
        return super::settlement::cancel_queued_member(db, message);
    }
    db.conn().execute(
        "UPDATE session_collaboration_messages SET status='cancelled',updated_at=?3
        WHERE target_session_id=?1 AND status='queued' AND id IN
          (SELECT receipt_id FROM completion_batch_members WHERE batch_id=?2)",
        params![session, key, now_ms()],
    )?;
    Ok(())
}
