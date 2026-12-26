//! Suffix cuts of canonical history. RPC callers hold the Host state lock.
use super::*;
use crate::transcripts::cut::{self, CutAt};

#[cfg(test)]
mod tests;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateFromResult {
    pub ok: bool,
    pub kept_count: i64,
    pub discarded_count: i64,
    pub aborted_turn_id: Option<String>,
}

/// Cut the live transcript at a named message (or a count) under the RPC lock.
///
/// Regenerating from Electron used to ship the kept prefix back through
/// `session.replaceMessages`. That JSON-RPC line is one NDJSON record, so an
/// 80 MB transcript both exceeds the 64 MiB stdin cap and races the 130 s
/// client deadline. This call cuts the file inside host-core and drops the
/// discarded tail without archiving old answer versions. No transcript
/// snapshot crosses the process boundary.
///
/// The kept prefix is normally not read, re-encoded, or re-indexed, because
/// the state lock is held throughout. `cut_suffix` declines the histories it
/// cannot cut that way, and every refusal below, to the full rewrite.
pub fn truncate_from(
    db: &Database,
    session_id: &str,
    from_message_id: Option<&str>,
    truncate_before: Option<i64>,
) -> Result<TruncateFromResult> {
    let from_message_id = from_message_id.map(str::trim).filter(|id| !id.is_empty());
    let at = match from_message_id {
        Some(message_id) => Some(CutAt::Message(message_id)),
        None => truncate_before
            .and_then(|count| usize::try_from(count).ok())
            .map(CutAt::Count),
    };
    if let Some(at) = at {
        if let Some(result) = cut_suffix(db, session_id, at)? {
            return Ok(result);
        }
    }
    let Some(detail) = get_session(db, session_id)? else {
        return Err(anyhow!("NOT_FOUND: session not found"));
    };
    let messages = detail.messages;
    let cut = match from_message_id {
        Some(message_id) => messages
            .iter()
            .position(|message| message.id == message_id)
            .ok_or_else(|| anyhow!("NOT_FOUND: truncateFromMessageId is not in this session"))?,
        None => match truncate_before {
            Some(count) if count >= 0 => (count as usize).min(messages.len()),
            Some(_) => {
                return Err(anyhow!(
                    "INVALID_PARAMS: truncateBefore must be non-negative"
                ));
            }
            None => {
                return Err(anyhow!(
                    "INVALID_PARAMS: fromMessageId or truncateBefore required"
                ));
            }
        },
    };
    let discarded = &messages[cut..];
    if discarded
        .first()
        .is_some_and(|message| message.session_message.is_some())
    {
        return Err(anyhow!(
            "PERMISSION_DENIED: session messages cannot be edited or regenerated"
        ));
    }
    let kept = &messages[..cut];

    let aborted_turn_id = abort_running_turn(db, session_id)?;
    rewrite_transcript(db, session_id, kept)?;
    let _ = transcripts::remove_inflight(db.data_dir(), session_id);
    Ok(TruncateFromResult {
        ok: true,
        kept_count: kept.len() as i64,
        discarded_count: discarded.len() as i64,
        aborted_turn_id,
    })
}

fn cut_suffix(db: &Database, session_id: &str, at: CutAt) -> Result<Option<TruncateFromResult>> {
    if session_summary(db, session_id)?.is_none() {
        return Ok(None);
    }
    let created_at = session_created_at(db, session_id)?;
    let Some(plan) = cut::plan(db.data_dir(), session_id, &created_at, at)? else {
        return Ok(None);
    };
    if !index_mirrors(db, session_id, &plan.ids, plan.kept)? {
        return Ok(None);
    }
    let kept_count = i64::try_from(plan.kept)?;
    let aborted_turn_id = abort_running_turn(db, session_id)?;
    history_mutations::invalidate_strategy_cache(db, session_id)?;
    // The file is replaced inside the open transaction: a failed index delete
    // leaves both untouched, and a crash before the commit leaves stale rows,
    // which `index_mirrors` sends to the full rewrite.
    let tx = db.conn().unchecked_transaction()?;
    tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND seq >= ?2")?
        .execute(params![session_id, kept_count])?;
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![kept_count, now_ms(), session_id])?;
    cut::commit(db.data_dir(), session_id, &plan)?;
    tx.commit()?;
    crate::session_artifacts::prune_after_rewrite(db, session_id);
    let _ = transcripts::remove_inflight(db.data_dir(), session_id);
    Ok(Some(TruncateFromResult {
        ok: true,
        kept_count,
        discarded_count: i64::try_from(plan.ids.len() - plan.kept)?,
        aborted_turn_id,
    }))
}

/// Whether the index holds exactly these messages in this order. Rows without
/// a `user_round` also need the rewrite: artifact pruning would read them as
/// hidden rounds and delete files the kept history still shows. So does a kept
/// row still marked streaming: its settled text may have reached only the file.
fn index_mirrors(db: &Database, session_id: &str, ids: &[String], kept: usize) -> Result<bool> {
    let last_seq: i64 = db
        .conn()
        .prepare_cached("SELECT last_seq FROM sessions WHERE id = ?1")?
        .query_row(params![session_id], |row| row.get(0))?;
    if usize::try_from(last_seq).ok() != Some(ids.len()) {
        return Ok(false);
    }
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, seq, (role = 'user' AND user_round IS NULL) OR (seq < ?2 AND streaming IS 1)
         FROM messages WHERE session_id = ?1 ORDER BY seq",
    )?;
    let mut rows = stmt.query(params![session_id, i64::try_from(kept)?])?;
    let mut expected = ids.iter().zip(0i64..);
    while let Some(row) = rows.next()? {
        let (id, seq): (String, i64) = (row.get(0)?, row.get(1)?);
        let outdated: bool = row.get(2)?;
        if outdated || expected.next() != Some((&id, seq)) {
            return Ok(false);
        }
    }
    Ok(expected.next().is_none())
}

fn abort_running_turn(db: &Database, session_id: &str) -> Result<Option<String>> {
    let turn_id: Option<String> = db
        .conn()
        .prepare_cached("SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'")?
        .query_row(params![session_id], |row| row.get(0))
        .optional()?;
    let Some(turn_id) = turn_id else {
        return Ok(None);
    };
    end_turn_settling(
        db,
        &turn_id,
        "aborted",
        Some("TURN_ABORTED"),
        None,
        false,
        false,
    )?;
    Ok(Some(turn_id))
}
