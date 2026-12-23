use super::{rpc_err, JsonRpcError};
use crate::{
    db::Database,
    sessions::{self, UiMessage},
};
use rusqlite::params;
use serde_json::{json, Value};

pub(super) fn append(
    db: &Database,
    session: &str,
    message: &UiMessage,
    turn: Option<&str>,
    retry: Option<&Value>,
    retry_list: Option<&Value>,
) -> Result<Value, JsonRpcError> {
    if retry.is_some() || retry_list.is_some() {
        let invalid = || rpc_err(1002, "Invalid TaskReport retry", "INVALID_PARAMS");
        let mut candidates: Vec<&str> = Vec::new();
        if let Some(list) = retry_list {
            let items = list.as_array().ok_or_else(invalid)?;
            if items.is_empty() || items.len() > 16 {
                return Err(invalid());
            }
            for item in items {
                let id = item.as_str().ok_or_else(invalid)?;
                if !candidates.contains(&id) {
                    candidates.push(id);
                }
            }
        }
        if let Some(previous) = retry {
            let previous = previous.as_str().ok_or_else(invalid)?;
            if !candidates.contains(&previous) {
                candidates.push(previous);
            }
        }
        if candidates.is_empty() || candidates.len() > 16 {
            return Err(invalid());
        }
        let next = turn.ok_or_else(invalid)?;
        if message.role != "tool"
            || message.tool_name.as_deref() != Some("TaskReport")
            || !message.id.starts_with("subagent-completion-")
            || message.tool_call_id.as_ref() != Some(&message.id)
        {
            return Err(invalid());
        }
        let mut rebound = false;
        for previous in &candidates {
            let changed = db
                .conn()
                .execute(
                    "UPDATE messages SET turn_id=?4 WHERE session_id=?1 AND id=?2 AND role='tool'
                     AND tool_name='TaskReport' AND turn_id IN (?3,?4)
                     AND EXISTS (SELECT 1 FROM turns WHERE session_id=?1 AND id=?3 AND status='error')
                     AND EXISTS (SELECT 1 FROM turns WHERE session_id=?1 AND id=?4 AND status='running')
                     AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id=?1 AND turn_id IN (?3,?4) AND id<>?2)",
                    params![session, message.id, previous, next],
                )
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            if changed > 0 {
                rebound = true;
                break;
            }
        }
        if !rebound {
            let next_ready: bool = db
                .conn()
                .query_row(
                    "SELECT NOT EXISTS (SELECT 1 FROM messages WHERE id=?2 OR turn_id=?3)
                     AND EXISTS (SELECT 1 FROM turns WHERE session_id=?1 AND id=?3 AND status='running')",
                    params![session, message.id, next],
                    |row| row.get(0),
                )
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            if !next_ready {
                return Err(invalid());
            }
            for previous in &candidates {
                let prior_ok: bool = db
                    .conn()
                    .query_row(
                        "SELECT NOT EXISTS (SELECT 1 FROM messages WHERE turn_id=?2)
                         AND EXISTS (SELECT 1 FROM turns WHERE session_id=?1 AND id=?2 AND status='error')",
                        params![session, previous],
                        |row| row.get(0),
                    )
                    .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
                if !prior_ok {
                    return Err(invalid());
                }
            }
            sessions::append_message(db, session, message, turn)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
        }
        return Ok(json!({"ok":true,"rebound":true}));
    }
    let inserted = sessions::append_message_with_receipt(db, session, message, turn)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
    Ok(json!({"ok":true,"insertedUserMessageId": inserted}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_report_retry_inserts_once_when_the_first_append_never_committed() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("app.sqlite")).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None)
            .unwrap()
            .id;
        let first = sessions::begin_turn(&db, &session, None, None).unwrap();
        sessions::end_turn(&db, &first, "error", None, None, false).unwrap();
        let next = sessions::begin_turn(&db, &session, None, None).unwrap();
        let report: UiMessage = serde_json::from_value(json!({
            "id":"subagent-completion-missing","toolCallId":"subagent-completion-missing","toolName":"TaskReport",
            "role":"tool","content":"","createdAt":"2026-11-01T00:00:00Z","status":"complete",
            "toolResult":{"details":{"automaticSubagentCompletion":true,"delegations":[{"originTurnId":"source"}]}}
        })).unwrap();
        for _ in 0..2 {
            append(
                &db,
                &session,
                &report,
                Some(&next),
                Some(&json!(first)),
                None,
            )
            .unwrap();
        }
        let detail = sessions::get_session_with_options(&db, &session, Default::default()).unwrap();
        let rows = super::super::session_display::serialize(&db, detail).unwrap();
        assert_eq!(rows["messages"].as_array().unwrap().len(), 1);
        assert_eq!(rows["messages"][0]["turnId"], next);
    }

    #[test]
    fn task_report_retry_rebinds_across_multiple_errored_attempts() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("app.sqlite")).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None)
            .unwrap()
            .id;
        let first = sessions::begin_turn(&db, &session, None, None).unwrap();
        let report: UiMessage = serde_json::from_value(json!({
            "id":"subagent-completion-multi","toolCallId":"subagent-completion-multi","toolName":"TaskReport",
            "role":"tool","content":"","createdAt":"2026-11-01T00:00:00Z","status":"complete",
            "toolResult":{"details":{"automaticSubagentCompletion":true,"delegations":[{"originTurnId":"source"}]}}
        })).unwrap();
        append(&db, &session, &report, Some(&first), None, None).unwrap();
        sessions::end_turn(&db, &first, "error", None, None, false).unwrap();

        let second = sessions::begin_turn(&db, &session, None, None).unwrap();
        sessions::end_turn(&db, &second, "error", None, None, false).unwrap();

        let third = sessions::begin_turn(&db, &session, None, None).unwrap();
        assert!(append(
            &db,
            &session,
            &report,
            Some(&third),
            Some(&json!(second)),
            None
        )
        .is_err());
        let prior_list = json!([first, second]);
        for _ in 0..2 {
            assert_eq!(
                append(
                    &db,
                    &session,
                    &report,
                    Some(&third),
                    Some(&json!(second)),
                    Some(&prior_list),
                )
                .unwrap()["rebound"],
                true
            );
        }
        let detail = sessions::get_session_with_options(&db, &session, Default::default()).unwrap();
        let rows = super::super::session_display::serialize(&db, detail).unwrap();
        assert_eq!(rows["messages"].as_array().unwrap().len(), 1);
        assert_eq!(rows["messages"][0]["turnId"], third);
    }

    #[test]
    fn task_report_retry_rebinds_one_rejected_receipt_not_a_foreign_or_completed_turn() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.sqlite");
        let db = Database::open(&path).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None)
            .unwrap()
            .id;
        let other = sessions::create_session(&db, None, None, None, None, None)
            .unwrap()
            .id;
        let first = sessions::begin_turn(&db, &session, None, None).unwrap();
        let foreign = sessions::begin_turn(&db, &other, None, None).unwrap();
        let report: UiMessage = serde_json::from_value(json!({
            "id":"subagent-completion-test","toolCallId":"subagent-completion-test","toolName":"TaskReport",
            "role":"tool","content":"","createdAt":"2026-11-01T00:00:00Z","status":"complete",
            "toolResult":{"details":{"automaticSubagentCompletion":true,"delegations":[{"originTurnId":"source"}]}}
        })).unwrap();
        append(&db, &session, &report, Some(&first), None, None).unwrap();
        sessions::end_turn(&db, &first, "error", None, None, false).unwrap();
        let next = sessions::begin_turn(&db, &session, None, None).unwrap();
        let retry = json!(first);
        assert!(append(&db, &session, &report, Some(&foreign), Some(&retry), None).is_err());
        for _ in 0..2 {
            assert_eq!(
                append(&db, &session, &report, Some(&next), Some(&retry), None).unwrap()["rebound"],
                true
            );
        }
        sessions::end_turn(&db, &next, "completed", None, None, false).unwrap();
        assert!(append(&db, &session, &report, Some(&next), Some(&retry), None).is_err());
        drop(db);
        let db = Database::open(&path).unwrap();
        let detail = sessions::get_session_with_options(&db, &session, Default::default()).unwrap();
        let rows = super::super::session_display::serialize(&db, detail).unwrap();
        assert_eq!(rows["messages"].as_array().unwrap().len(), 1);
        assert_eq!(rows["messages"][0]["turnId"], next);
    }
}
