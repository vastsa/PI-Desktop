//! Model-only preferences. Never writes mode snapshots, permissions or turn identity.
use super::*;

pub fn configure_model(
    db: &Database,
    id: &str,
    provider: &str,
    model: &str,
    thinking: &str,
    turn: Option<&str>,
    execution_claim: Option<(&str, &str)>,
) -> Result<Option<SessionSummary>> {
    if provider.trim().is_empty() || model.trim().is_empty() {
        return Err(anyhow!("providerId and modelId required"));
    }
    validate_thinking_level(thinking)?;
    crate::plans::expire_pending_approvals(db)?;
    let pending: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM plan_approvals
         WHERE session_id = ?1 AND (status = 'pending' OR execution_state = 'queued'))",
        params![id],
        |row| row.get(0),
    )?;
    if pending {
        return Err(anyhow!("PLAN_CONFIGURATION_BLOCKED"));
    }
    // The unique running-turn index makes this the authoritative identity, not
    // just a busy flag. RPC callers hold the Host state lock through the write.
    let active_turn: Option<String> = db
        .conn()
        .query_row(
            "SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if active_turn.as_deref() != turn {
        return Err(anyhow!("MODEL_SELECTION_TURN_STALE"));
    }
    let execution: Option<String> = db
        .conn()
        .query_row(
            "SELECT execution_id FROM plan_approvals
             WHERE session_id = ?1 AND execution_state = 'running' LIMIT 1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(execution) = execution {
        if !execution_claim.is_some_and(|(claimed, claimed_turn)| {
            claimed == execution && Some(claimed_turn) == turn && active_turn.is_some()
        }) {
            return Err(anyhow!("PLAN_CONFIGURATION_BLOCKED"));
        }
    }
    let changed = db.conn().execute(
        "UPDATE sessions SET provider_id = ?2, model_id = ?3, thinking_level = ?4,
         updated_at = ?5 WHERE id = ?1 AND deleted_at IS NULL",
        params![id, provider, model, thinking, now_ms()],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    session_summary(db, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_selection_preserves_policy_and_requires_the_live_turn() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = create_session(
            &db,
            None,
            Some("agent".into()),
            Some("a".into()),
            Some("a".into()),
            None,
        )
        .unwrap();
        let turn = begin_turn(&db, &session.id, Some("a"), Some("a")).unwrap();
        assert!(configure_model(&db, &session.id, "b", "b", "off", None, None).is_err());
        let updated = configure_model(&db, &session.id, "b", "b", "off", Some(&turn), None)
            .unwrap()
            .unwrap();
        assert_eq!(updated.provider_id.as_deref(), Some("b"));
        assert_eq!(updated.model_id.as_deref(), Some("b"));
        assert_eq!(updated.mode, session.mode);
        assert_eq!(updated.permission_mode, session.permission_mode);
        let stored_turn: String = db
            .conn()
            .query_row(
                "SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'",
                [&session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored_turn, turn);
    }
}
