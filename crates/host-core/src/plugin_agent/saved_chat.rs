//! An explicitly retained run is a normal pathless imported conversation.
use std::fs;
use std::path::Path;

use anyhow::{bail, Result};
use serde::Deserialize;
use serde_json::{json, Value};

use super::Credentials;
use crate::{db::Database, plugin_sessions, transcripts};

const PENDING_SUFFIX: &str = ".plugin-agent-pending";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Input {
    #[serde(flatten)]
    pub(super) credentials: Credentials,
    messages: Vec<Message>,
    text: String,
    tool_names: Vec<String>,
    stop_reason: StopReason,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: Role,
    content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum StopReason {
    Completed,
    MaxTurns,
    Timeout,
    Denied,
    Failed,
    Cancelled,
}

pub(super) fn save(db: &Database, input: Input) -> Result<String> {
    if input.messages.is_empty()
        || input.messages.len() >= plugin_sessions::MAX_IMPORT_MESSAGES
        || input.tool_names.len() > 256
        || input.tool_names.iter().any(|name| {
            name.is_empty()
                || name.len() > 128
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        })
    {
        bail!("INVALID_PARAMS: invalid plugin agent chat summary");
    }
    let content_len = input
        .messages
        .iter()
        .try_fold(input.text.len(), |len, message| {
            len.checked_add(message.content.len())
        });
    if content_len.is_none_or(|len| len > 4 * 1024 * 1024) {
        bail!("LIMIT_EXCEEDED: plugin agent chat exceeds the save byte limit");
    }
    let now = chrono::Utc::now().to_rfc3339();
    let mut messages: Vec<Value> = input
        .messages
        .into_iter()
        .map(|message| {
            let role = match message.role {
                Role::User => "user",
                Role::Assistant => "assistant",
            };
            json!({"role": role, "content": message.content, "createdAt": now})
        })
        .collect();
    if !input.text.is_empty() {
        messages.push(json!({"role": "assistant", "content": input.text, "createdAt": now}));
    }
    let stop_reason = match input.stop_reason {
        StopReason::Completed => "completed",
        StopReason::MaxTurns => "max_turns",
        StopReason::Timeout => "timeout",
        StopReason::Denied => "denied",
        StopReason::Failed => "failed",
        StopReason::Cancelled => "cancelled",
    };
    let tool_names: std::collections::BTreeSet<_> = input.tool_names.into_iter().collect();
    plugin_sessions::save_agent_chat(
        db,
        &input.credentials.plugin_id,
        input.credentials.run_id,
        json!({
            "title": "Plugin agent run",
            "createdAt": now,
            "updatedAt": now,
            "messages": messages,
        }),
        json!({"toolNames": tool_names, "stopReason": stop_reason}),
    )
}

// A process can die between publishing the transcript file and committing
// its SQLite index. The marker prevents the general transcript recovery
// from resurrecting such an uncommitted save as a different conversation.
pub(crate) fn mark_pending(db: &Database, session_id: &str) -> Result<std::path::PathBuf> {
    let base = transcripts::base_dir(db.data_dir());
    fs::create_dir_all(&base)?;
    let marker = base.join(format!("{session_id}{PENDING_SUFFIX}"));
    fs::File::create_new(&marker)?.sync_all()?;
    Ok(marker)
}

fn remove_if_present(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn finish_pending(
    db: &Database,
    session_id: &str,
    marker: &Path,
    committed: bool,
) -> Result<()> {
    if !committed {
        let transcript = transcripts::transcript_path(db.data_dir(), session_id)?;
        remove_if_present(&transcript.with_extension("jsonl.tmp"))?;
        remove_if_present(&transcript)?;
    }
    remove_if_present(marker)
}

pub(crate) fn recover_pending_saves(db: &Database) -> Result<()> {
    let entries = match fs::read_dir(transcripts::base_dir(db.data_dir())) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|name| name.strip_suffix(PENDING_SUFFIX))
        else {
            continue;
        };
        if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
            continue;
        }
        let committed: bool = db.conn().query_row(
            "SELECT EXISTS (SELECT 1 FROM sessions WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )?;
        finish_pending(db, id, &entry.path(), committed)?;
    }
    Ok(())
}
