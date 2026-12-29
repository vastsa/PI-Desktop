use super::{dedupe_records, transcripts, MessageRecord};
use crate::state::AppState;
use anyhow::Result;
use rusqlite::params;
use tokio::sync::Mutex;

pub(crate) fn is_user_round(record: &MessageRecord) -> bool {
    let meta = record.meta.as_ref();
    record.role == "user"
        && meta
            .and_then(|value| value.get("parentToolCallId"))
            .and_then(|value| value.as_str())
            .is_none()
        && meta.and_then(|value| value.get("modelSystem")).is_none()
        && meta.and_then(|value| value.get("sessionMessage")).is_none()
}

pub(crate) fn index_legacy_users(state: &Mutex<AppState>, session: &str) -> Result<()> {
    let data = {
        let current = state.blocking_lock();
        let missing: bool = current.db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND role='user' AND user_round IS NULL)",
            [session], |row| row.get(0),
        )?;
        if !missing {
            return Ok(());
        }
        current.data_dir.clone()
    };
    let records = dedupe_records(transcripts::read_transcript(&data, session)?);
    let users = records
        .iter()
        .filter(|record| record.role == "user")
        .map(|record| (&record.id, is_user_round(record)))
        .collect::<Vec<_>>();
    for batch in users.chunks(256) {
        let current = state.blocking_lock();
        let transaction = current.db.conn().unchecked_transaction()?;
        {
            let mut statement = transaction.prepare_cached(
                "UPDATE messages SET user_round=?3 WHERE session_id=?1 AND id=?2 AND role='user' AND user_round IS NULL",
            )?;
            for (id, round) in batch {
                statement.execute(params![session, id, round])?;
            }
        }
        transaction.commit()?;
    }
    // Rows absent from the transcript (or with no matching user record) were
    // classified once already: mark them 0 so every artifact query returns at
    // the "no legacy rows" guard without re-reading the transcript.
    {
        let current = state.blocking_lock();
        current.db.conn().execute(
            "UPDATE messages SET user_round=0
             WHERE session_id=?1 AND role='user' AND user_round IS NULL",
            [session],
        )?;
    }
    Ok(())
}
