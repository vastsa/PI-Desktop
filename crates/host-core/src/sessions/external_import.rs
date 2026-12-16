use anyhow::Result;
use rusqlite::params;
use sha2::{Digest, Sha256};

use super::{insert_index_row, normalize_mode, validate_thinking_level, SessionSummary, UiMessage};
use crate::db::{ts_to_ms, Database};
use crate::transcripts;

/// Follow the selected Codex history to its matching local conversation.
/// A PI fork is a separate session with its own full transcript. Use a
/// reproducible fork id so retries can find it without a second import index.
pub fn import_session_target(
    db: &Database,
    summary: &SessionSummary,
    messages: &[UiMessage],
) -> Result<(bool, String)> {
    let mut target = summary.clone();
    loop {
        if import_session(db, &target, messages)? {
            return Ok((true, target.id));
        }
        let id = &target.id;
        if !id.starts_with("import-codex-") {
            return Ok((false, target.id));
        }
        let Some(current) = super::session_summary(db, id)? else {
            return Ok((false, target.id));
        };
        let owned: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND source = 'codex')",
            params![id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(owned && !current.scheduled_run, "unexpected import target");
        let mut history = transcripts::read_transcript_window(db.data_dir(), id, 0, None)?;
        let records = &mut history.messages;
        anyhow::ensure!(
            records.len() as i64 == current.message_count,
            "incomplete local history"
        );
        // Compare durable source identity and content, not usage counters,
        // titles, display timestamps or other mutable metadata.
        let common = records
            .iter()
            .zip(messages)
            .take_while(|(saved, item)| {
                saved.id.strip_prefix(id).and_then(|s| s.strip_prefix('/'))
                    == Some(item.id.as_str())
                    && saved.role == item.role
                    && saved.tool_name == item.tool_name
                    && saved.blocks == super::ui_to_record(item).0.blocks
            })
            .count();
        if common == messages.len() {
            return Ok((false, target.id));
        }
        if common < records.len() {
            let next = &messages[common];
            let key = serde_json::to_vec(&(
                id,
                common,
                &next.id,
                &next.role,
                &next.tool_name,
                super::ui_to_record(next).0.blocks,
            ))?;
            target.id = format!("import-codex-branch-{}", hex::encode(Sha256::digest(key)));
            target.title = format!("{} (Codex)", summary.title);
            target.project_path = current.project_path;
            continue;
        }
        anyhow::ensure!(
            !super::session_has_running_turn(db, id)?,
            "session is running"
        );
        let tx = db.conn().unchecked_transaction()?;
        for item in &messages[common..] {
            let (record, text) = imported_record(id, item);
            insert_index_row(
                &tx,
                id,
                records.len() as i64,
                None,
                &record,
                text.as_deref(),
            )?;
            records.push(record);
        }
        let updated = tx.execute(
            "UPDATE sessions SET last_seq = ?1, updated_at = max(updated_at, ?2)
             WHERE id = ?3 AND last_seq = ?4 AND deleted_at IS NULL",
            params![
                records.len() as i64,
                ts_to_ms(&summary.updated_at),
                id,
                current.message_count
            ],
        )?;
        anyhow::ensure!(updated == 1, "session changed during import");
        transcripts::write_transcript_and_commit(
            db.data_dir(),
            id,
            &current.created_at,
            records,
            &history.compactions,
            || Ok(tx.commit()?),
        )?;
        return Ok((true, target.id));
    }
}

fn imported_record(id: &str, item: &UiMessage) -> (transcripts::MessageRecord, Option<String>) {
    let mut message = item.clone();
    // Codex can reuse item ids across forks. Host message ids are global.
    if id.starts_with("import-codex-") {
        message.id = format!("{id}/{}", message.id);
    }
    // An import brings no local regenerate history.
    message.revision_root_id = None;
    message.revision_count = None;
    message.active_revision = None;
    super::ui_to_record(&message)
}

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
    let (records, texts): (Vec<_>, Vec<_>) = messages
        .iter()
        .map(|item| imported_record(&summary.id, item))
        .unzip();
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
