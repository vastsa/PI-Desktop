use anyhow::Result;
use rusqlite::params;

use super::{
    insert_index_row, normalize_mode, records_and_texts, validate_thinking_level, SessionSummary,
    UiMessage,
};
use crate::db::{ts_to_ms, Database};
use crate::transcripts;

/// Insert a session with caller-provided timestamps and messages in one
/// transaction. Idempotent: if a session with the same id already exists the
/// call is a no-op and returns false.
pub fn import_session(
    db: &Database,
    summary: &SessionSummary,
    messages: &[UiMessage],
) -> Result<bool> {
    validate_thinking_level(&summary.thinking_level)?;
    let mode = normalize_mode(Some(&summary.mode));
    let conn = db.conn();
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sessions WHERE id = ?1",
        params![summary.id],
        |row| row.get(0),
    )?;
    if exists > 0 {
        return Ok(false);
    }
    // An import brings no regenerate history, so a pager stamp it carries would
    // name revisions that do not exist. Forks drop the stamp the same way.
    let messages: Vec<UiMessage> = messages
        .iter()
        .cloned()
        .map(|mut message| {
            if summary.id.starts_with("import-codex-") {
                // Codex can reuse item IDs across forks. Host message IDs are global,
                // so qualify the storage ID by session while retaining the source ID.
                message.id = format!("{}/{}", summary.id, message.id);
            }
            message.revision_root_id = None;
            message.revision_count = None;
            message.active_revision = None;
            message
        })
        .collect();
    let (records, texts) = records_and_texts(&messages);
    transcripts::write_transcript(db.data_dir(), &summary.id, &summary.created_at, &records)?;
    let indexed = (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        let project_id = match summary
            .project_path
            .as_deref()
            .filter(|path| !path.trim().is_empty())
        {
            Some(path) => Some(db.ensure_project(path, false)?),
            None => None,
        };
        let source = summary.id.strip_prefix("import-").map(|rest| {
            for known in ["claude-code", "opencode", "codex", "pi"] {
                if rest.starts_with(&format!("{known}-")) {
                    return known.to_string();
                }
            }
            "external".to_string()
        });
        tx.prepare_cached(
            "INSERT INTO sessions (
                id, title, project_id, provider_id, model_id, mode, thinking_level, source,
                last_seq, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        )?
        .execute(params![
            summary.id,
            summary.title,
            project_id,
            summary.provider_id,
            summary.model_id,
            mode,
            summary.thinking_level,
            source,
            records.len() as i64,
            ts_to_ms(&summary.created_at),
            ts_to_ms(&summary.updated_at),
        ])?;
        for (seq, record) in records.iter().enumerate() {
            insert_index_row(
                &tx,
                &summary.id,
                seq as i64,
                None,
                record,
                texts[seq].as_deref(),
            )?;
        }
        // A successful re-import makes this transcript eligible for recovery again.
        db.kv_delete(super::PENDING_TRANSCRIPT_DELETION, &summary.id)?;
        tx.commit()?;
        Ok(())
    })();
    if let Err(e) = indexed {
        // Don't leave transcript files behind for a session row that never
        // materialized.
        transcripts::remove_session_files(db.data_dir(), &summary.id);
        return Err(e);
    }
    Ok(true)
}
