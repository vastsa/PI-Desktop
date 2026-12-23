//! The Host-owned turn queue (D375 / ADR 0213 / ADR 0260, schema v20).
//!
//! Queued prompts used to live in renderer memory, so only the window that
//! typed them knew they existed and a reload dropped them. The table lets the
//! headless Agent Host restore a session's queue in order after a restart and
//! hold it until a controller attaches, and lets every client see the same
//! pending prompts. The Host never starts a restored entry on its own.

use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, Database};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceOrigin {
    pub call_id: String,
    pub operation_id: String,
}

/// Initial target from the RACP limits table (spec §12).
pub const MAX_QUEUED_TURNS_PER_SESSION: i64 = 8;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTurnInput {
    /// Client-chosen id (the RACP turn id); minted when absent.
    pub id: Option<String>,
    pub session_id: String,
    pub principal: String,
    pub idempotency_key: Option<String>,
    pub input_hash: String,
    pub content: String,
    #[serde(default)]
    pub start_goal: bool,
    pub session_message_id: Option<String>,
    pub user_message_id: Option<String>,
    pub voice_origin: Option<VoiceOrigin>,
    pub attachments: Option<Value>,
    pub permission_mode: String,
    /// Host-enforced ceiling of the turn this entry starts (spec §7.3);
    /// absent when no ceiling binds the admitting principal.
    #[serde(default)]
    pub permission_ceiling: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTurn {
    pub id: String,
    pub session_id: String,
    pub principal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub input_hash: String,
    pub content: String,
    pub start_goal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice_origin: Option<VoiceOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Value>,
    pub permission_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_ceiling: Option<String>,
    pub position: i64,
    /// Set once the entry is promoted ("send now"). The value is the entry's
    /// place inside the session's priority block, so promotions leave in the
    /// order they were clicked. `None` means the entry was never promoted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    /// Whether a steering delivery attempt has started for this promoted row.
    /// `None` marks rows saved before schema v41, when only the presence of a
    /// `user_message_id` hinted that steering might have been attempted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steer_attempted: Option<bool>,
    /// Server-minted UUID that identifies this promoted row's steering message
    /// in the transcript. Distinct from the queue row id and the client
    /// `user_message_id`; `None` until the row is promoted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steering_message_id: Option<String>,
    pub created_at: String,
}

fn row_to_entry(row: &rusqlite::Row<'_>) -> rusqlite::Result<QueuedTurn> {
    let attachments: Option<String> = row.get(6)?;
    let voice_origin_json: Option<String> = row.get(13)?;
    let voice_origin = voice_origin_json
        .map(|value| {
            serde_json::from_str(&value).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    13,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
        })
        .transpose()?;
    Ok(QueuedTurn {
        id: row.get(0)?,
        session_id: row.get(1)?,
        principal: row.get(2)?,
        idempotency_key: row.get(3)?,
        input_hash: row.get(4)?,
        content: row.get(5)?,
        start_goal: row.get(14)?,
        session_message_id: row.get(10)?,
        attachments: attachments.and_then(|text| serde_json::from_str(&text).ok()),
        permission_mode: row.get(7)?,
        permission_ceiling: row.get(15)?,
        position: row.get(8)?,
        priority: row.get(11)?,
        user_message_id: row.get(12)?,
        voice_origin,
        created_at: ms_to_ts(row.get::<_, i64>(9)?),
        steer_attempted: row.get(16)?,
        steering_message_id: row.get(17)?,
    })
}

const SELECT: &str = "SELECT id, session_id, principal, idempotency_key, input_hash, content,
        attachments_json, permission_mode, position, created_at, session_message_id, priority,
        user_message_id, voice_origin_json, start_goal, permission_ceiling, steer_attempted,
        steering_message_id
 FROM turn_queue";

/// Delivery order: promoted entries first in click order (ascending
/// `priority`), then every remaining entry in queue (`position`) order.
const ORDER_BY: &str = "ORDER BY (priority IS NULL) ASC, priority ASC, position ASC";

/// Append an entry. A reused `(session, principal, idempotencyKey)` returns
/// the existing entry when the input hash matches and fails with
/// `IDEMPOTENCY_CONFLICT` otherwise; a full queue fails with `QUEUE_FULL`.
pub fn push(db: &Database, mut input: QueuedTurnInput) -> Result<QueuedTurn> {
    if let Some(origin) = &input.voice_origin {
        if origin.call_id.trim().is_empty()
            || origin.call_id.len() > 128
            || origin.operation_id.trim().is_empty()
            || origin.operation_id.len() > 128
            || input
                .user_message_id
                .as_deref()
                .is_none_or(|message_id| message_id.trim().is_empty())
        {
            return Err(anyhow!(
                "INVALID_ARGUMENT: invalid voice-origin queue metadata"
            ));
        }
    }
    if let Some(ceiling) = input.permission_ceiling.as_deref() {
        if !crate::turn_permissions::is_ceiling_mode(ceiling) {
            return Err(anyhow!("INVALID_ARGUMENT: invalid permission ceiling"));
        }
    }
    let conn = db.conn();
    let session_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![input.session_id],
        |row| row.get(0),
    )?;
    if !session_exists {
        return Err(anyhow!("session not found: {}", input.session_id));
    }
    if let Some(key) = input.idempotency_key.as_deref() {
        let existing = conn
            .prepare_cached(&format!(
                "{SELECT} WHERE session_id = ?1 AND principal = ?2 AND idempotency_key = ?3"
            ))?
            .query_row(
                params![input.session_id, input.principal, key],
                row_to_entry,
            )
            .optional()?;
        if let Some(existing) = existing {
            if existing.input_hash == input.input_hash
                && existing.start_goal == input.start_goal
                && existing.session_message_id == input.session_message_id
            {
                return Ok(existing);
            }
            return Err(anyhow!("IDEMPOTENCY_CONFLICT"));
        }
    }
    let tx = conn.unchecked_transaction()?;
    if let Some(key) = &input.session_message_id {
        if input.voice_origin.is_some()
            || input.user_message_id.is_some()
            || input.start_goal
            || input.attachments.is_some()
        {
            return Err(anyhow!(
                "INVALID_ARGUMENT: collaboration is a separate delivery"
            ));
        }
        input.content = crate::session_collaboration::queue_content(db, &input.session_id, key)?;
        let present: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM turn_queue WHERE session_id=?1 AND session_message_id=?2)",
            params![input.session_id, key],
            |r| r.get(0),
        )?;
        if present {
            return Err(anyhow!("CONFLICT: delivery already has a queue entry"));
        }
    }
    let (count, max_position): (i64, i64) = tx.query_row(
        "SELECT COUNT(*), COALESCE(MAX(position), 0) FROM turn_queue WHERE session_id = ?1",
        params![input.session_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if count >= MAX_QUEUED_TURNS_PER_SESSION {
        return Err(anyhow!("QUEUE_FULL"));
    }
    let id = input
        .id
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let attachments_json = input
        .attachments
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let voice_origin_json = input
        .voice_origin
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let created_at = now_ms();
    tx.execute(
        "INSERT INTO turn_queue (
            id, session_id, principal, idempotency_key, input_hash, content,
            attachments_json, permission_mode, position, created_at, session_message_id,
            user_message_id, voice_origin_json, start_goal, permission_ceiling, steer_attempted
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 0)",
        params![
            id,
            input.session_id,
            input.principal,
            input.idempotency_key,
            input.input_hash,
            input.content,
            attachments_json,
            input.permission_mode,
            max_position + 1,
            created_at,
            input.session_message_id,
            input.user_message_id,
            voice_origin_json,
            input.start_goal,
            input.permission_ceiling
        ],
    )?;
    tx.commit()?;
    Ok(QueuedTurn {
        id,
        session_id: input.session_id,
        principal: input.principal,
        idempotency_key: input.idempotency_key,
        input_hash: input.input_hash,
        content: input.content,
        start_goal: input.start_goal,
        session_message_id: input.session_message_id,
        user_message_id: input.user_message_id,
        voice_origin: input.voice_origin,
        attachments: input.attachments,
        permission_mode: input.permission_mode,
        permission_ceiling: input.permission_ceiling,
        position: max_position + 1,
        priority: None,
        steer_attempted: Some(false),
        steering_message_id: None,
        created_at: ms_to_ts(created_at),
    })
}

/// Record whether a promoted row has been handed to steering delivery.
///
/// Rows promoted before schema v41 keep `NULL`: their recovery must stay
/// conservative because an old promotion may have been delivered. New rows
/// start `false`; only an actual steering attempt makes them candidates for
/// "Check before resending" after a restart. Clearing the flag when steering
/// is definitively refused keeps such a row eligible for boundary delivery.
pub fn set_steer_attempted(db: &Database, id: &str, attempted: bool) -> Result<bool> {
    let updated = db.conn().execute(
        "UPDATE turn_queue SET steer_attempted = ?1 WHERE id = ?2",
        params![attempted, id],
    )?;
    Ok(updated > 0)
}

/// Entries in delivery order, for one session or for every session: promoted
/// entries first in click order, then the rest by `position`.
pub fn list(db: &Database, session_id: Option<&str>) -> Result<Vec<QueuedTurn>> {
    let conn = db.conn();
    let entries = match session_id {
        Some(session_id) => conn
            .prepare_cached(&format!("{SELECT} WHERE session_id = ?1 {ORDER_BY}"))?
            .query_map(params![session_id], row_to_entry)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
        None => conn
            .prepare_cached(&format!("{SELECT} ORDER BY session_id ASC, (priority IS NULL) ASC, priority ASC, position ASC"))?
            .query_map([], row_to_entry)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
    };
    Ok(entries)
}

/// Remove one entry; `false` when it was not queued. Positions of the
/// remaining entries keep their relative order.
pub fn remove(db: &Database, id: &str) -> Result<bool> {
    let tx = db.conn().unchecked_transaction()?;
    let delivery = tx.query_row("SELECT session_id,session_message_id FROM turn_queue WHERE id=?1 AND session_message_id IS NOT NULL", [id],|r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
    if let Some((session, key)) = delivery {
        crate::session_collaboration::cancel_entry(db, &session, &key)?;
    }
    let removed = tx.execute("DELETE FROM turn_queue WHERE id=?1", [id])?;
    tx.commit()?;
    Ok(removed > 0)
}

/// Direction of one `reorder` step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReorderDirection {
    Up,
    Down,
}

/// Promote one entry to the end of its session's priority block ("send now").
///
/// The entry gets `COALESCE(MAX(priority), 0) + 1`, so successive promotions
/// are delivered in the order they were requested. Promotion is one-way: an
/// entry that already has a priority is a conflict (`ALREADY_PRIORITIZED`)
/// instead of being moved again. A promoted row restored from before schema
/// v41 starts with `steer_attempted = 0`: it has not entered steering yet.
/// Promotion also mints the steering transcript message id when the row has
/// none, independently of the queue row id and the client message id. `Ok(None)`
/// means the entry is not queued.
pub fn prioritize(db: &Database, id: &str) -> Result<Option<QueuedTurn>> {
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    let Some((session_id, priority)) = tx
        .prepare_cached("SELECT session_id, priority FROM turn_queue WHERE id = ?1")?
        .query_row(params![id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?))
        })
        .optional()?
    else {
        return Ok(None);
    };
    if priority.is_some() {
        return Err(anyhow!("ALREADY_PRIORITIZED"));
    }
    let next_priority: i64 = tx.query_row(
        "SELECT COALESCE(MAX(priority), 0) + 1 FROM turn_queue WHERE session_id = ?1",
        params![session_id],
        |row| row.get(0),
    )?;
    let steering_message_id = Uuid::new_v4().to_string();
    tx.execute(
        "UPDATE turn_queue
         SET priority = ?1, user_message_id = COALESCE(user_message_id, id),
             steer_attempted = COALESCE(steer_attempted, 0),
             steering_message_id = COALESCE(steering_message_id, ?3)
         WHERE id = ?2",
        params![next_priority, id, steering_message_id],
    )?;
    let entry = tx
        .prepare_cached(&format!("{SELECT} WHERE id = ?1"))?
        .query_row(params![id], row_to_entry)?;
    tx.commit()?;
    Ok(Some(entry))
}

/// Swap one entry with its adjacent non-prioritized neighbour in the session.
///
/// Only the plain queue (`position`) moves: a promoted entry keeps its place
/// in the priority block and is never reordered by this path. `Ok(false)` is
/// the no-op result for a missing entry, a promoted entry, or a missing
/// neighbour in that direction.
pub fn reorder(db: &Database, id: &str, direction: ReorderDirection) -> Result<bool> {
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    let Some((session_id, position, priority)) = tx
        .prepare_cached("SELECT session_id, position, priority FROM turn_queue WHERE id = ?1")?
        .query_row(params![id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })
        .optional()?
    else {
        return Ok(false);
    };
    if priority.is_some() {
        return Ok(false);
    }
    let neighbour = match direction {
        ReorderDirection::Up => tx
            .prepare_cached(
                "SELECT id, position FROM turn_queue
                 WHERE session_id = ?1 AND priority IS NULL AND position < ?2
                 ORDER BY position DESC LIMIT 1",
            )?
            .query_row(params![session_id, position], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .optional()?,
        ReorderDirection::Down => tx
            .prepare_cached(
                "SELECT id, position FROM turn_queue
                 WHERE session_id = ?1 AND priority IS NULL AND position > ?2
                 ORDER BY position ASC LIMIT 1",
            )?
            .query_row(params![session_id, position], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .optional()?,
    };
    let Some((neighbour_id, neighbour_position)) = neighbour else {
        return Ok(false);
    };
    tx.execute(
        "UPDATE turn_queue SET position = ?1 WHERE id = ?2",
        params![neighbour_position, id],
    )?;
    tx.execute(
        "UPDATE turn_queue SET position = ?1 WHERE id = ?2",
        params![position, neighbour_id],
    )?;
    tx.commit()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions;

    fn open_with_session() -> (tempfile::TempDir, Database, String) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_in_dir(dir.path()).unwrap();
        let session = sessions::create_session(
            &db,
            Some("Queue".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        (dir, db, session.id)
    }

    fn input(session_id: &str, content: &str, key: Option<&str>) -> QueuedTurnInput {
        QueuedTurnInput {
            id: None,
            session_id: session_id.to_string(),
            principal: "desktop".into(),
            idempotency_key: key.map(str::to_string),
            input_hash: format!("hash:{content}"),
            content: content.to_string(),
            session_message_id: None,
            user_message_id: None,
            voice_origin: None,
            attachments: None,
            permission_mode: "ask".into(),
            permission_ceiling: None,
            start_goal: false,
        }
    }

    #[test]
    fn a_permission_ceiling_survives_restart_and_is_validated() {
        let (dir, db, session) = open_with_session();
        let mut phone = input(&session, "from phone", Some("phone-key"));
        phone.principal = "lan:device".into();
        phone.permission_ceiling = Some("ask".into());
        push(&db, phone).unwrap();
        push(&db, input(&session, "from desktop", None)).unwrap();
        let mut invalid = input(&session, "bad", None);
        invalid.permission_ceiling = Some("inherit".into());
        assert!(push(&db, invalid)
            .unwrap_err()
            .to_string()
            .starts_with("INVALID_ARGUMENT"));
        drop(db);
        let db = Database::open_in_dir(dir.path()).unwrap();
        let restored = list(&db, Some(&session)).unwrap();
        assert_eq!(
            restored
                .iter()
                .map(|entry| entry.permission_ceiling.as_deref())
                .collect::<Vec<_>>(),
            vec![Some("ask"), None]
        );
        let json = serde_json::to_value(&restored[0]).unwrap();
        assert_eq!(json["permissionCeiling"], "ask");
        assert!(serde_json::to_value(&restored[1])
            .unwrap()
            .get("permissionCeiling")
            .is_none());
    }

    #[test]
    fn explicit_goal_identity_survives_restart_and_idempotency() {
        let (dir, db, session) = open_with_session();
        let mut goal = input(&session, "new objective", Some("goal-key"));
        goal.start_goal = true;
        let accepted = push(&db, goal.clone()).unwrap();
        assert!(accepted.start_goal);
        assert_eq!(push(&db, goal.clone()).unwrap().id, accepted.id);
        goal.start_goal = false;
        assert!(push(&db, goal)
            .unwrap_err()
            .to_string()
            .contains("IDEMPOTENCY_CONFLICT"));
        drop(db);
        let db = Database::open_in_dir(dir.path()).unwrap();
        let restored = list(&db, Some(&session)).unwrap();
        assert_eq!(restored, vec![accepted]);
        assert!(restored[0].start_goal);
    }

    #[test]
    fn push_keeps_order_positions_and_the_bound() {
        let (_dir, db, session_id) = open_with_session();
        let first = push(&db, input(&session_id, "one", None)).unwrap();
        let second = push(&db, input(&session_id, "two", None)).unwrap();
        assert_eq!(first.position, 1);
        assert_eq!(second.position, 2);
        assert!(!first.created_at.is_empty());
        let listed = list(&db, Some(&session_id)).unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|e| e.content.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        assert!(remove(&db, &first.id).unwrap());
        assert!(!remove(&db, &first.id).unwrap());
        assert_eq!(list(&db, None).unwrap().len(), 1);
        for index in 0..MAX_QUEUED_TURNS_PER_SESSION - 1 {
            push(&db, input(&session_id, &format!("fill {index}"), None)).unwrap();
        }
        let full = push(&db, input(&session_id, "overflow", None)).unwrap_err();
        assert_eq!(full.to_string(), "QUEUE_FULL");
    }

    #[test]
    fn promoting_an_older_row_assigns_its_queue_id_as_message_id() {
        let (dir, db, session_id) = open_with_session();
        let queued = push(&db, input(&session_id, "send now", None)).unwrap();

        let promoted = prioritize(&db, &queued.id).unwrap().unwrap();

        assert_eq!(
            promoted.user_message_id.as_deref(),
            Some(queued.id.as_str())
        );
        drop(db);
        let db = Database::open_in_dir(dir.path()).unwrap();
        let restored = list(&db, Some(&session_id)).unwrap();
        assert_eq!(
            restored[0].user_message_id.as_deref(),
            Some(queued.id.as_str())
        );
    }

    #[test]
    fn promoting_mints_a_separate_steering_message_id() {
        let (dir, db, session_id) = open_with_session();
        let queued = push(&db, input(&session_id, "send now", None)).unwrap();
        assert_eq!(queued.steering_message_id, None);

        let promoted = prioritize(&db, &queued.id).unwrap().unwrap();
        let steering_id = promoted.steering_message_id.clone().expect("steering id");
        assert!(Uuid::parse_str(&steering_id).is_ok());
        assert_ne!(steering_id, queued.id);
        assert_ne!(
            Some(steering_id.as_str()),
            promoted.user_message_id.as_deref()
        );

        drop(db);
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert_eq!(
            list(&db, Some(&session_id)).unwrap()[0]
                .steering_message_id
                .as_deref(),
            Some(steering_id.as_str())
        );
    }

    #[test]
    fn steering_attempt_is_recorded_separately_from_promotion() {
        let (dir, db, session_id) = open_with_session();
        let queued = push(&db, input(&session_id, "send now", None)).unwrap();
        assert_eq!(queued.steer_attempted, Some(false));
        let promoted = prioritize(&db, &queued.id).unwrap().unwrap();
        assert_eq!(promoted.steer_attempted, Some(false));

        assert!(set_steer_attempted(&db, &queued.id, true).unwrap());
        assert_eq!(
            list(&db, Some(&session_id)).unwrap()[0].steer_attempted,
            Some(true)
        );
        drop(db);

        let db = Database::open_in_dir(dir.path()).unwrap();
        assert_eq!(
            list(&db, Some(&session_id)).unwrap()[0].steer_attempted,
            Some(true)
        );
        assert!(set_steer_attempted(&db, &queued.id, false).unwrap());
        assert_eq!(
            list(&db, Some(&session_id)).unwrap()[0].steer_attempted,
            Some(false)
        );
        assert!(!set_steer_attempted(&db, "missing", true).unwrap());
    }

    #[test]
    fn promoting_a_legacy_row_records_an_unattempted_steer() {
        let (_dir, db, session_id) = open_with_session();
        let queued = push(&db, input(&session_id, "send now", None)).unwrap();
        db.conn()
            .execute(
                "UPDATE turn_queue SET steer_attempted = NULL WHERE id = ?1",
                params![queued.id],
            )
            .unwrap();

        let promoted = prioritize(&db, &queued.id).unwrap().unwrap();

        assert_eq!(promoted.steer_attempted, Some(false));
        assert_eq!(
            list(&db, Some(&session_id)).unwrap()[0].steer_attempted,
            Some(false)
        );
    }

    #[test]
    fn voice_origin_and_user_message_identity_roundtrip_through_queue() {
        let (_dir, db, session_id) = open_with_session();
        let origin = VoiceOrigin {
            call_id: "call-1".into(),
            operation_id: "operation-1".into(),
        };
        let mut request = input(&session_id, "voice request", None);
        request.user_message_id = Some("message-1".into());
        request.voice_origin = Some(origin.clone());

        let inserted = push(&db, request).unwrap();
        assert_eq!(inserted.user_message_id.as_deref(), Some("message-1"));
        assert_eq!(inserted.voice_origin, Some(origin.clone()));

        let restored = list(&db, Some(&session_id)).unwrap();
        assert_eq!(restored[0].user_message_id.as_deref(), Some("message-1"));
        assert_eq!(restored[0].voice_origin, Some(origin));
    }

    #[test]
    fn voice_origin_survives_database_reopen_without_replaying_or_reordering_entries() {
        let (dir, db, session_id) = open_with_session();
        let legacy = push(&db, input(&session_id, "legacy text request", None)).unwrap();
        let origin = VoiceOrigin {
            call_id: "closed-live-call".into(),
            operation_id: "accepted-operation".into(),
        };
        let mut request = input(&session_id, "accepted voice request", Some("voice-request"));
        request.id = Some("voice-queue-entry".into());
        request.user_message_id = Some("voice-user-message".into());
        request.voice_origin = Some(origin.clone());
        let mut mixed = request.clone();
        mixed.session_message_id = Some("not-a-voice-receipt".into());
        assert!(push(&db, mixed)
            .unwrap_err()
            .to_string()
            .starts_with("INVALID_ARGUMENT"));
        let voice = push(&db, request.clone()).unwrap();
        let voice = prioritize(&db, &voice.id).unwrap().unwrap();
        drop(db);

        let reopened = Database::open_in_dir(dir.path()).unwrap();
        let restored = list(&reopened, Some(&session_id)).unwrap();
        assert_eq!(restored, vec![voice.clone(), legacy]);
        assert_eq!(restored[0].voice_origin, Some(origin));
        assert_eq!(
            restored[0].user_message_id.as_deref(),
            Some("voice-user-message")
        );
        assert!(restored[0].session_message_id.is_none());
        assert_eq!(restored[0].permission_mode, "ask");
        assert!(restored[1].voice_origin.is_none());
        assert!(restored[1].user_message_id.is_none());
        assert_eq!(push(&reopened, request).unwrap(), voice);
        assert_eq!(list(&reopened, None).unwrap(), restored);
        drop(reopened);

        let reopened_again = Database::open_in_dir(dir.path()).unwrap();
        assert_eq!(list(&reopened_again, Some(&session_id)).unwrap(), restored);
    }

    #[test]
    fn malformed_voice_origin_is_reported_instead_of_dropped() {
        let (_dir, db, session_id) = open_with_session();
        let origin = VoiceOrigin {
            call_id: "call-1".into(),
            operation_id: "operation-1".into(),
        };
        let mut request = input(&session_id, "voice request", None);
        request.user_message_id = Some("message-1".into());
        request.voice_origin = Some(origin);
        let queued = push(&db, request).unwrap();
        db.conn()
            .execute(
                "UPDATE turn_queue SET voice_origin_json = '{invalid' WHERE id = ?1",
                [&queued.id],
            )
            .unwrap();

        assert!(list(&db, Some(&session_id)).is_err());
    }

    #[test]
    fn v19_queue_upgrade_preserves_existing_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let session_id;
        let entry_id;
        {
            let db = Database::open(&path).unwrap();
            let session = sessions::create_session(
                &db,
                Some("Queue".into()),
                Some("agent".into()),
                None,
                None,
                None,
            )
            .unwrap();
            session_id = session.id;
            entry_id = push(&db, input(&session_id, "existing", None)).unwrap().id;
            db.conn()
                .execute_batch(
                    "ALTER TABLE turn_queue DROP COLUMN voice_origin_json;
                     ALTER TABLE turn_queue DROP COLUMN user_message_id;
                     PRAGMA user_version = 19;",
                )
                .unwrap();
        }

        let db = Database::open(&path).unwrap();
        let entries = list(&db, Some(&session_id)).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, entry_id);
        assert_eq!(entries[0].content, "existing");
        assert!(entries[0].user_message_id.is_none());
        assert!(entries[0].voice_origin.is_none());
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, crate::db::SCHEMA_VERSION);
    }

    #[test]
    fn push_is_idempotent_per_principal_and_key() {
        let (_dir, db, session_id) = open_with_session();
        let first = push(&db, input(&session_id, "same", Some("k1"))).unwrap();
        let again = push(&db, input(&session_id, "same", Some("k1"))).unwrap();
        assert_eq!(first, again);
        let conflict = push(&db, input(&session_id, "different", Some("k1"))).unwrap_err();
        assert_eq!(conflict.to_string(), "IDEMPOTENCY_CONFLICT");
        assert_eq!(list(&db, Some(&session_id)).unwrap().len(), 1);
    }

    #[test]
    fn push_rejects_an_unknown_session_and_keeps_a_client_id() {
        let (_dir, db, session_id) = open_with_session();
        let missing = push(&db, input("nope", "x", None)).unwrap_err();
        assert!(missing.to_string().starts_with("session not found"));
        let mut chosen = input(&session_id, "x", None);
        chosen.id = Some("turn_client_1".into());
        chosen.attachments = Some(serde_json::json!([{ "name": "a.txt" }]));
        let entry = push(&db, chosen).unwrap();
        assert_eq!(entry.id, "turn_client_1");
        assert_eq!(
            list(&db, Some(&session_id)).unwrap()[0].attachments,
            entry.attachments
        );
    }

    fn content_order(db: &Database, session_id: &str) -> Vec<String> {
        list(db, Some(session_id))
            .unwrap()
            .into_iter()
            .map(|entry| entry.content)
            .collect()
    }

    #[test]
    fn prioritize_appends_to_the_priority_block_in_click_order() {
        let (_dir, db, session_id) = open_with_session();
        push(&db, input(&session_id, "one", None)).unwrap();
        let second = push(&db, input(&session_id, "two", None)).unwrap();
        let third = push(&db, input(&session_id, "three", None)).unwrap();
        let promoted = prioritize(&db, &second.id).unwrap().unwrap();
        assert_eq!(promoted.priority, Some(1));
        assert_eq!(promoted.position, 2, "promotion leaves the position alone");
        assert_eq!(content_order(&db, &session_id), ["two", "one", "three"]);
        // A second promotion appends to the block: the first click leaves first.
        let later = prioritize(&db, &third.id).unwrap().unwrap();
        assert_eq!(later.priority, Some(2));
        assert_eq!(content_order(&db, &session_id), ["two", "three", "one"]);
        // Promotion is one-way; promoting twice is a conflict, not a reorder.
        let again = prioritize(&db, &second.id).unwrap_err();
        assert_eq!(again.to_string(), "ALREADY_PRIORITIZED");
        assert_eq!(content_order(&db, &session_id), ["two", "three", "one"]);
        assert!(prioritize(&db, "missing").unwrap().is_none());
    }

    #[test]
    fn reorder_swaps_adjacent_non_prioritized_entries() {
        let (_dir, db, session_id) = open_with_session();
        let first = push(&db, input(&session_id, "one", None)).unwrap();
        let second = push(&db, input(&session_id, "two", None)).unwrap();
        let third = push(&db, input(&session_id, "three", None)).unwrap();
        assert!(!reorder(&db, &first.id, ReorderDirection::Up).unwrap());
        assert!(reorder(&db, &third.id, ReorderDirection::Up).unwrap());
        assert_eq!(content_order(&db, &session_id), ["one", "three", "two"]);
        assert!(reorder(&db, &first.id, ReorderDirection::Down).unwrap());
        assert_eq!(content_order(&db, &session_id), ["three", "one", "two"]);
        assert!(!reorder(&db, &second.id, ReorderDirection::Down).unwrap());
        assert!(!reorder(&db, "missing", ReorderDirection::Up).unwrap());
        assert_eq!(content_order(&db, &session_id), ["three", "one", "two"]);
    }

    #[test]
    fn reorder_never_moves_a_prioritized_entry() {
        let (_dir, db, session_id) = open_with_session();
        let first = push(&db, input(&session_id, "one", None)).unwrap();
        push(&db, input(&session_id, "two", None)).unwrap();
        let third = push(&db, input(&session_id, "three", None)).unwrap();
        prioritize(&db, &third.id).unwrap().unwrap();
        assert_eq!(content_order(&db, &session_id), ["three", "one", "two"]);
        assert!(!reorder(&db, &third.id, ReorderDirection::Down).unwrap());
        assert_eq!(content_order(&db, &session_id), ["three", "one", "two"]);
        // A promoted entry is not a neighbour: `one` is already first in the
        // plain queue, so it cannot move up.
        assert!(!reorder(&db, &first.id, ReorderDirection::Up).unwrap());
        assert!(reorder(&db, &first.id, ReorderDirection::Down).unwrap());
        assert_eq!(content_order(&db, &session_id), ["three", "two", "one"]);
        assert_eq!(
            list(&db, Some(&session_id)).unwrap()[0].priority,
            Some(1),
            "the promoted entry stays at the head of the priority block"
        );
    }

    #[test]
    fn a_v16_queue_upgrades_with_its_rows_and_keeps_working() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let session_id: String;
        let first: QueuedTurn;
        let second: QueuedTurn;
        {
            let db = Database::open(&path).unwrap();
            let session = sessions::create_session(
                &db,
                Some("Queue".into()),
                Some("agent".into()),
                None,
                None,
                None,
            )
            .unwrap();
            session_id = session.id;
            first = push(&db, input(&session_id, "one", None)).unwrap();
            second = push(&db, input(&session_id, "two", None)).unwrap();
            // A v16 database has no priority column yet.
            db.conn()
                .execute_batch("ALTER TABLE turn_queue DROP COLUMN priority;")
                .unwrap();
            db.conn().pragma_update(None, "user_version", 16).unwrap();
        }
        let db = Database::open(&path).unwrap();
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, crate::db::SCHEMA_VERSION);
        let restored = list(&db, Some(&session_id)).unwrap();
        assert_eq!(
            restored
                .iter()
                .map(|entry| entry.content.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        assert_eq!(
            (restored[0].id.as_str(), restored[1].id.as_str()),
            (first.id.as_str(), second.id.as_str())
        );
        assert!(restored.iter().all(|entry| entry.priority.is_none()));
        // Migrated rows stay usable: promote, append, and reorder after the upgrade.
        prioritize(&db, &second.id).unwrap().unwrap();
        let third = push(&db, input(&session_id, "three", None)).unwrap();
        assert!(reorder(&db, &third.id, ReorderDirection::Up).unwrap());
        assert_eq!(content_order(&db, &session_id), ["two", "three", "one"]);
    }

    #[test]
    fn deleting_the_session_drops_its_queue() {
        let (_dir, db, session_id) = open_with_session();
        push(&db, input(&session_id, "one", None)).unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session_id])
            .unwrap();
        assert!(list(&db, None).unwrap().is_empty());
    }
}
