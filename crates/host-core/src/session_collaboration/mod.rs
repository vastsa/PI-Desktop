//! Durable provenance, idempotent delivery and turn-bound outcomes. Execution
//! remains owned by Agent Host; this module never starts a runtime.
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    db::{ms_to_ts, now_ms, Database},
    providers, sessions,
};
mod batches;
mod permissions;
mod projections;
mod provenance;
mod report_text;
mod repository;
mod settlement;
pub(crate) use batches::{cancel_entry, queue_content};
pub use provenance::{prepare_append, validate_replacement};
pub use repository::{get, Message};
#[cfg(test)]
use settlement::begin_turn;
pub use settlement::{begin_delivery, recover, settle_turn};
pub const SCHEMA: &str = include_str!("schema.sql");

pub(super) fn string<'a>(input: &'a Value, key: &str, limit: usize) -> Result<&'a str> {
    let value = input
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: {key} required"))?;
    if value.chars().count() > limit {
        return Err(anyhow!("LIMIT_EXCEEDED: {key} too long"));
    }
    Ok(value)
}

fn send_record(db: &Database, input: &Value, target: &str, kind: &str) -> Result<Message> {
    let source = string(input, "sourceSessionId", 256)?;
    let plugin = string(input, "pluginId", 256)?;
    let content = string(input, "content", 65_536)?;
    let key = string(input, "idempotencyKey", 256)?;
    let notify = input
        .get("notifyOnCompletion")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if let Some(existing) = repository::existing(db, plugin, source, key)? {
        if existing.target_session_id != target
            || existing.content != content
            || existing.kind != kind
            || existing.notify_on_completion != notify
        {
            return Err(anyhow!(
                "IDEMPOTENCY_CONFLICT: key was already used for another message"
            ));
        }
        return Ok(existing);
    }
    if source == target {
        return Err(anyhow!(
            "INVALID_ARGUMENT: cannot send a session message to itself"
        ));
    }
    permissions::require_agent_permission(db, source)?;
    permissions::require_agent_permission(db, target)?;
    // A message sent during a ceiling-bound turn carries that turn's ceiling.
    let permission_ceiling = crate::turn_permissions::clamp(
        permissions::effective_mode(db, source)?,
        crate::turn_permissions::for_call(db.conn(), source, None)?.as_deref(),
    );
    permissions::check_target(db, target, &permission_ceiling)?;
    let pending: i64 = db.conn().query_row(
        "SELECT COUNT(DISTINCT COALESCE(b.batch_id,m.id)) FROM session_collaboration_messages m
         LEFT JOIN completion_batch_members b ON b.receipt_id=m.id
         WHERE m.target_session_id=?1 AND m.status='queued'",
        params![target],
        |row| row.get(0),
    )?;
    if pending >= crate::turn_queue::MAX_QUEUED_TURNS_PER_SESSION {
        return Err(anyhow!("AGENT_BUSY: target session inbox is full"));
    }
    let at = ms_to_ts(now_ms());
    let message = Message {
        id: Uuid::new_v4().to_string(),
        plugin_id: plugin.into(),
        source_session_id: source.into(),
        source_title: repository::title(db, source)?,
        target_session_id: target.into(),
        target_title: repository::title(db, target)?,
        kind: kind.into(),
        content: content.into(),
        status: "queued".into(),
        notify_on_completion: notify,
        turn_id: None,
        reply_to_message_id: None,
        dispatch_id: None,
        result: None,
        error: None,
        created_at: at.clone(),
        updated_at: at,
        remaining_hops: repository::remaining_hops(
            db,
            source,
            input.get("sourceTurnId").and_then(Value::as_str),
        )?,
        permission_ceiling,
    };
    repository::insert(db, &message, key)?;
    Ok(message)
}

fn spawn_response(db: &Database, message: Message) -> Result<Value> {
    let session = sessions::get_session_with_options(
        db,
        &message.target_session_id,
        sessions::SessionReadOptions {
            message_limit: Some(1),
            content_limit: Some(1),
            ..Default::default()
        },
    )?
    .ok_or_else(|| anyhow!("NOT_FOUND: spawned session"))?;
    let mut response = json!({
        "sessionId": session.summary.id,
        "message": message,
        "thinkingLevel": session.summary.thinking_level,
    });
    if let (Some(provider), Some(model)) = (session.summary.provider_id, session.summary.model_id) {
        response["modelKey"] = json!(format!("{provider}/{model}"));
    }
    Ok(response)
}

fn validate_spawn_thinking_level(
    db: &Database,
    provider_id: &str,
    model_id: &str,
    level: &str,
) -> Result<()> {
    if !sessions::is_valid_thinking_level(level) || level == "omit" {
        return Err(anyhow!(
            "INVALID_ARGUMENT: thinkingLevel must be a canonical thinking level"
        ));
    }
    let configured: Option<(String, Option<String>)> = db
        .conn()
        .query_row(
            "SELECT config_json,default_model_id FROM providers WHERE id=?1",
            params![provider_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((raw, default_model_id)) = configured else {
        return Err(anyhow!("MODEL_NOT_CONFIGURED: provider is unavailable"));
    };
    let bindings = providers::config_model_bindings(&raw, default_model_id, provider_id);
    let binding = bindings
        .iter()
        .find(|binding| binding.id.eq_ignore_ascii_case(model_id))
        .ok_or_else(|| anyhow!("MODEL_NOT_CONFIGURED: model is unavailable for provider"))?;
    let configured_levels = if binding.thinking_levels.is_empty() {
        providers::config_thinking_levels_override(&raw).unwrap_or_default()
    } else {
        binding.thinking_levels.clone()
    };
    // `off` is valid for every model. Any reasoning level must be explicitly
    // supported by the selected model/provider binding; never clamp a request.
    if level != "off" && !configured_levels.iter().any(|supported| supported == level) {
        return Err(anyhow!(
            "UNSUPPORTED_THINKING_LEVEL: model does not support thinkingLevel {level}"
        ));
    }
    Ok(())
}

fn spawn(db: &Database, input: &Value) -> Result<Value> {
    let source = string(input, "sourceSessionId", 256)?;
    let plugin = string(input, "pluginId", 256)?;
    let key = string(input, "idempotencyKey", 256)?;
    let content = string(input, "content", 65_536)?;
    let requested_thinking_level = match input.get("thinkingLevel") {
        None => None,
        Some(Value::String(level)) => Some(level.as_str()),
        Some(_) => return Err(anyhow!("INVALID_ARGUMENT: thinkingLevel must be a string")),
    };
    if requested_thinking_level
        .is_some_and(|level| !sessions::is_valid_thinking_level(level) || level == "omit")
    {
        return Err(anyhow!(
            "INVALID_ARGUMENT: thinkingLevel must be a canonical thinking level"
        ));
    }
    if let Some(existing) = repository::existing(db, plugin, source, key)? {
        if existing.content != content || existing.kind != "task" {
            return Err(anyhow!("IDEMPOTENCY_CONFLICT"));
        }
        let response = spawn_response(db, existing)?;
        let requested_model_key = match (
            input.get("providerId").and_then(Value::as_str),
            input.get("modelId").and_then(Value::as_str),
        ) {
            (Some(provider), Some(model)) => Some(format!("{provider}/{model}")),
            _ => None,
        };
        if requested_model_key
            .as_deref()
            .is_some_and(|model| response["modelKey"] != model)
            || requested_thinking_level.is_some_and(|level| response["thinkingLevel"] != level)
        {
            return Err(anyhow!(
                "IDEMPOTENCY_CONFLICT: thinkingLevel differs from the original spawn"
            ));
        }
        return Ok(response);
    }
    // Any further worker creation is refused below, so recursion cannot grow.
    // How many workers may run at once is the orchestrating plugin's call: the
    // host records who created a session and lets the plugin enforce its own
    // configured ceiling instead of a fixed one baked in here. ADR 0237.
    let tx = db.conn().unchecked_transaction()?;
    let is_worker: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM session_collaboration_links WHERE session_id=?1)",
        params![source],
        |row| row.get(0),
    )?;
    if is_worker {
        return Err(anyhow!("PERMISSION_DENIED: workers may message existing sessions but cannot create further workers"));
    }
    let parent = sessions::get_session_with_options(
        db,
        source,
        sessions::SessionReadOptions {
            message_limit: Some(1),
            content_limit: Some(1),
            ..Default::default()
        },
    )?
    .ok_or_else(|| anyhow!("NOT_FOUND: parent session"))?;
    if let Some(level) = requested_thinking_level {
        let provider_id = input
            .get("providerId")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                anyhow!("MODEL_NOT_CONFIGURED: explicit thinkingLevel requires a selected model")
            })?;
        let model_id = input
            .get("modelId")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                anyhow!("MODEL_NOT_CONFIGURED: explicit thinkingLevel requires a selected model")
            })?;
        validate_spawn_thinking_level(db, provider_id, model_id, level)?;
    }
    let created = sessions::create_session_with_options(
        db,
        sessions::SessionCreateOptions {
            title: Some(
                input
                    .get("title")
                    .and_then(Value::as_str)
                    .map(|value| repository::bounded(value, 80))
                    .unwrap_or_else(|| repository::bounded(content, 80)),
            ),
            mode: Some("agent".into()),
            provider_id: input
                .get("providerId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            model_id: input
                .get("modelId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            project_path: parent.summary.project_path,
            thinking_level: Some(
                requested_thinking_level
                    .unwrap_or(&parent.summary.thinking_level)
                    .to_string(),
            ),
            permission_mode: Some(parent.summary.permission_mode),
            // Delegated workers keep the default tier (ADR 0334).
            fast_mode: false,
            fast_mode_tier: None,
        },
    )?;
    db.conn().execute("INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at) VALUES(?1,?2,?3,?4)",params![created.id,source,plugin,now_ms()])?;
    let message = send_record(db, input, &created.id, "task")?;
    tx.commit()?;
    spawn_response(db, message)
}

pub fn handle(db: &Database, method: &str, input: &Value) -> Result<Value> {
    match method {
        "session.collaboration.spawn" => spawn(db, input),
        "session.collaboration.send" => {
            let target = string(input, "sessionId", 256)?;
            let kind = input
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("message");
            if !matches!(kind, "task" | "message") {
                return Err(anyhow!("INVALID_ARGUMENT: invalid message kind"));
            }
            let tx = db.conn().unchecked_transaction()?;
            let message = send_record(db, input, target, kind)?;
            tx.commit()?;
            Ok(json!({"message":message}))
        }
        "session.collaboration.message" => {
            Ok(json!({"message":get(db,string(input,"messageId",256)?)?}))
        }
        "session.collaboration.status" => {
            projections::summary(db, string(input, "sessionId", 256)?)
        }
        "session.collaboration.list" => projections::list(db),
        "session.collaboration.result" => projections::result(db, input),
        "session.collaboration.pending" => Ok(
            json!({"messages":repository::pending_callbacks(db,input.get("sessionId").and_then(Value::as_str))?}),
        ),
        "session.collaboration.fail" => {
            let id = string(input, "messageId", 256)?;
            let scope = match input.get("scope") {
                None => repository::FailureScope::Dispatch,
                Some(Value::String(scope)) if scope == "dispatch" => {
                    repository::FailureScope::Dispatch
                }
                Some(Value::String(scope)) if scope == "receipt" => {
                    repository::FailureScope::Receipt
                }
                _ => return Err(anyhow!("INVALID_ARGUMENT: invalid failure scope")),
            };
            let tx = db.conn().unchecked_transaction()?;
            repository::fail_queued(
                db,
                id,
                string(input, "error", 2000)?,
                input
                    .get("sessionId")
                    .map(|_| string(input, "sessionId", 256))
                    .transpose()?,
                scope,
            )?;
            if let Some(message) = get(db, id)?.filter(|message| message.status == "failed") {
                settlement::callback(db, &message)?;
            }
            tx.commit()?;
            Ok(json!({"ok":true}))
        }
        "session.collaboration.settle" => {
            Ok(json!({"callback":settle_turn(db,string(input,"turnId",256)?)?}))
        }
        "session.collaboration.cancel" => settlement::cancel(db, input),
        _ => Err(anyhow!(
            "NOT_FOUND: unknown session collaboration operation"
        )),
    }
}

#[cfg(test)]
mod tests;
