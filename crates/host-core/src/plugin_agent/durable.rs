//! Plugin-owned continuation state. Hidden sessions never enter the chat index.
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::project::{Boundary, ProjectKey};
use super::saved_chat::{self, Message, Role};
use crate::{db::Database, plugin_sessions, sessions};

pub(super) const SESSION_PERMISSION: &str = "agent.run.session";
const HIDDEN_NS: &str = "host.plugin-agent.sessions.v1";
const MAX_HIDDEN_SESSIONS: i64 = 1024;
const MAX_HIDDEN_BYTES: i64 = 64 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    pub(super) id: Option<Uuid>,
    pub(super) project_id: Option<String>,
    #[serde(default)]
    pub(super) persist: bool,
    pub(super) visible: Option<bool>,
    pub(super) title: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Binding {
    pub(super) agent_id: String,
    pub(super) project: Option<ProjectKey>,
    pub(super) boundary: Boundary,
}

#[derive(Deserialize, Serialize)]
struct Hidden {
    plugin_id: String,
    binding: Binding,
    last_run: Uuid,
    messages: Vec<Message>,
    summary: Value,
}

pub(super) enum Previous {
    Hidden(Uuid),
    Visible(plugin_sessions::VisibleAgentRevision),
}

pub(super) struct Lease {
    pub(super) id: Uuid,
    pub(super) binding: Binding,
    pub(super) previous: Option<Previous>,
    pub(super) title: String,
    pub(super) visible: bool,
    pub(super) saved: bool,
    pub(super) history_size: (usize, usize),
}

fn denied() -> anyhow::Error {
    anyhow!("PERMISSION_DENIED: plugin agent session is not available to this caller")
}

pub(crate) fn remove_hidden_sessions(tx: &rusqlite::Transaction<'_>, plugin: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM kv WHERE ns = ?1 AND json_extract(value_json, '$.plugin_id') = ?2",
        params![HIDDEN_NS, plugin],
    )?;
    Ok(())
}

fn read_hidden_raw(db: &Database, id: &str) -> Result<Option<String>> {
    Ok(db
        .conn()
        .query_row(
            "SELECT value_json FROM kv WHERE ns = ?1 AND key = ?2",
            params![HIDDEN_NS, id],
            |row| row.get(0),
        )
        .optional()?)
}

pub(super) fn lookup(db: &Database, id: Uuid, plugin_id: &str, agent_id: &str) -> Result<Located> {
    let id = id.to_string();
    if let Some(raw) = read_hidden_raw(db, &id)? {
        let hidden: Hidden = serde_json::from_str(&raw)?;
        if hidden.plugin_id != plugin_id || hidden.binding.agent_id != agent_id {
            return Err(denied());
        }
        return Ok(Located {
            binding: hidden.binding,
            storage: LocatedStorage::Hidden(hidden.last_run, hidden.messages),
        });
    }
    let origin = plugin_sessions::visible_agent_origin(db, &id, plugin_id)?.ok_or_else(denied)?;
    let binding: Binding = serde_json::from_value(origin["binding"].clone())?;
    if binding.agent_id != agent_id {
        return Err(denied());
    }
    Ok(Located {
        binding,
        storage: LocatedStorage::Visible(origin),
    })
}

pub(super) struct Located {
    pub(super) binding: Binding,
    storage: LocatedStorage,
}

enum LocatedStorage {
    Hidden(Uuid, Vec<Message>),
    Visible(Value),
}

impl Located {
    pub(super) fn visible(&self) -> bool {
        matches!(self.storage, LocatedStorage::Visible(_))
    }

    pub(super) fn load(self, db: &Database, id: Uuid) -> Result<(Option<Previous>, Vec<Message>)> {
        let (previous, messages) = match self.storage {
            LocatedStorage::Hidden(last_run, messages) => (Previous::Hidden(last_run), messages),
            LocatedStorage::Visible(origin) => {
                let project_id = self.binding.project.as_ref().ok_or_else(denied)?.id;
                let (revision, records) = plugin_sessions::visible_agent_history(
                    db,
                    &id.to_string(),
                    origin,
                    project_id,
                )?;
                let messages = records
                    .into_iter()
                    .map(|record| {
                        let message = sessions::record_to_ui(record);
                        let role = match message.role.as_str() {
                            "user" => Role::User,
                            "assistant" => Role::Assistant,
                            _ => return Err(denied()),
                        };
                        Ok(Message {
                            role,
                            content: message.content,
                        })
                    })
                    .collect::<Result<Vec<_>>>()?;
                (Previous::Visible(revision), messages)
            }
        };
        Ok((Some(previous), messages))
    }
}

pub(super) fn history_size(messages: &[Message]) -> (usize, usize) {
    (
        messages.len(),
        messages.iter().map(|message| message.content.len()).sum(),
    )
}

impl Lease {
    pub(super) fn save(&mut self, db: &Database, input: saved_chat::Input) -> Result<String> {
        let (credentials, messages, summary) = saved_chat::turn(input)?;
        let id = self.id.to_string();
        if self.saved {
            return Ok(id);
        }
        let (count, bytes) = history_size(&messages);
        if self.history_size.0 + count > plugin_sessions::MAX_IMPORT_MESSAGES
            || self.history_size.1 + bytes > MAX_TEXT_BYTES
        {
            bail!("LIMIT_EXCEEDED: plugin agent session history is full");
        }
        if self.visible {
            let mut item = saved_chat::import_item(&self.title, messages);
            item["projectId"] = json!(self.binding.project.as_ref().ok_or_else(denied)?.id);
            match &self.previous {
                Some(Previous::Visible(expected)) => plugin_sessions::append_visible_agent_chat(
                    db,
                    &id,
                    &credentials.plugin_id,
                    item,
                    expected,
                    json!({"binding": self.binding, "summary": summary}),
                )?,
                None => plugin_sessions::create_visible_agent_chat(
                    db,
                    &id,
                    &credentials.plugin_id,
                    item,
                    json!({"binding": self.binding, "summary": summary}),
                )?,
                _ => return Err(denied()),
            }
        } else {
            self.save_hidden(db, &id, credentials, messages, summary)?;
        }
        self.saved = true;
        Ok(id)
    }

    fn save_hidden(
        &self,
        db: &Database,
        id: &str,
        credentials: super::Credentials,
        messages: Vec<Message>,
        summary: Value,
    ) -> Result<()> {
        let tx = db.conn().unchecked_transaction()?;
        let previous = read_hidden_raw(db, id)?;
        let mut history = match (&self.previous, previous.as_deref()) {
            (None, None) => Vec::new(),
            (Some(Previous::Hidden(expected)), Some(raw)) => {
                let prior: Hidden = serde_json::from_str(raw)?;
                if prior.last_run != *expected
                    || prior.plugin_id != credentials.plugin_id
                    || prior.binding.agent_id != self.binding.agent_id
                    || prior.binding.project != self.binding.project
                {
                    bail!("CONFLICT: hidden plugin agent session changed during the run");
                }
                prior.messages
            }
            _ => bail!("CONFLICT: hidden plugin agent session changed during the run"),
        };
        history.extend(messages);
        let raw = serde_json::to_string(&json!({
            "plugin_id": credentials.plugin_id, "binding": self.binding,
            "last_run": credentials.run_id, "messages": history, "summary": summary,
        }))?;
        let (count, bytes): (i64, i64) = tx.query_row(
            "SELECT count(*), coalesce(sum(length(CAST(value_json AS BLOB))), 0) FROM kv WHERE ns = ?1 AND key != ?2",
            params![HIDDEN_NS, id], |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if count >= MAX_HIDDEN_SESSIONS || bytes + raw.len() as i64 > MAX_HIDDEN_BYTES {
            bail!("LIMIT_EXCEEDED: hidden plugin agent storage limit reached");
        }
        tx.execute("INSERT INTO kv (ns, key, value_json, updated_at) VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(ns, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![HIDDEN_NS, id, raw, chrono::Utc::now().timestamp_millis()])?;
        tx.commit()?;
        Ok(())
    }
}
