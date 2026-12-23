//! Model-only selection through public RPC admission, approval and persistence paths.
use crate::rpc::{handle_request, JsonRpcError};
use crate::{sessions, state::AppState, turn_permissions};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

struct Fixture {
    dir: tempfile::TempDir,
    state: Arc<Mutex<AppState>>,
    session: String,
}

impl Fixture {
    async fn new(mode: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        let mut app = AppState::open(&dir.path().join("data")).unwrap();
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));
        let created = handle_request(
            state.clone(),
            "session.create",
            json!({
                "title": "Model configuration fixture", "projectPath": project,
                "mode": mode, "providerId": "provider-a", "modelId": "model-a",
                "thinkingLevel": "off", "permissionMode": "accept-edits", "fastMode": true,
                "modeSnapshot": { "version": 1, "id": mode, "permission": "contract", "stages": [] }
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        Self {
            dir,
            state,
            session: created["session"]["id"].as_str().unwrap().to_owned(),
        }
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value, JsonRpcError> {
        handle_request(
            self.state.clone(),
            method,
            params,
            mpsc::unbounded_channel().0,
        )
        .await
    }

    async fn begin(&self, execution: Option<&str>) -> Result<String, JsonRpcError> {
        let mut params = json!({
            "sessionId": self.session, "providerId": "provider-a", "modelId": "model-a",
            "permissionCeiling": "ask"
        });
        if let Some(execution) = execution {
            params["executionId"] = json!(execution);
        }
        Ok(self.rpc("session.beginTurn", params).await?["turnId"]
            .as_str()
            .unwrap()
            .to_owned())
    }

    async fn end(&self, turn: &str) {
        self.rpc(
            "session.endTurn",
            json!({ "turnId": turn, "createNotification": false }),
        )
        .await
        .unwrap();
    }

    fn selection(&self, turn: Option<&str>, execution: Option<&str>) -> Value {
        let mut params = json!({
            "id": self.session, "providerId": "provider-b", "modelId": "model-b", "thinkingLevel": "high"
        });
        if let Some(turn) = turn {
            params["turnId"] = json!(turn);
        }
        if let Some(execution) = execution {
            params["executionId"] = json!(execution);
        }
        params
    }

    async fn select(
        &self,
        turn: Option<&str>,
        execution: Option<&str>,
    ) -> Result<Value, JsonRpcError> {
        self.rpc("session.configureModel", self.selection(turn, execution))
            .await
    }

    async fn session_row(&self) -> Value {
        self.rpc("session.get", json!({ "id": self.session }))
            .await
            .unwrap()["session"]
            .clone()
    }

    async fn pinned_session_fields(&self) -> Vec<rusqlite::types::Value> {
        let st = self.state.lock().await;
        let mut statement = st
            .db
            .conn()
            .prepare("SELECT * FROM sessions WHERE id = ?1")
            .unwrap();
        let columns: Vec<usize> = statement
            .column_names()
            .iter()
            .enumerate()
            .filter_map(|(index, name)| {
                (!matches!(
                    *name,
                    "provider_id" | "model_id" | "thinking_level" | "updated_at"
                ))
                .then_some(index)
            })
            .collect();
        statement
            .query_row([&self.session], |row| {
                columns.iter().map(|index| row.get(*index)).collect()
            })
            .unwrap()
    }

    async fn assert_rejected(&self, params: Value, message: &str) {
        let before = self.session_row().await;
        let error = self
            .rpc("session.configureModel", params)
            .await
            .unwrap_err();
        assert_eq!(error.message, message);
        assert_eq!(
            self.session_row().await,
            before,
            "rejected selection must not write any preference"
        );
    }

    async fn proposal(&self) -> Value {
        let turn = self.begin(None).await.unwrap();
        let proposal = self.rpc("plans.submit", json!({
            "sessionId": self.session, "turnId": turn, "toolCallId": format!("submit-{turn}"),
            "title": "Continue original work", "markdown": "# Plan\n- preserve work", "question": "Proceed?"
        })).await.unwrap()["proposal"].clone();
        self.end(&turn).await;
        proposal
    }

    async fn approve(&self, proposal: &Value) -> String {
        let result = self.rpc("plans.resolve", json!({
            "proposalId": proposal["id"], "sessionId": self.session, "turnId": proposal["turnId"],
            "toolCallId": proposal["toolCallId"], "version": proposal["version"],
            "action": "approve", "targetPermissionMode": "accept-edits"
        })).await.unwrap();
        assert_eq!(result["execution"]["state"], "queued");
        result["execution"]["id"].as_str().unwrap().to_owned()
    }

    async fn claim(&self, execution: &str) {
        let result = self
            .rpc("plans.claimExecution", json!({ "executionId": execution }))
            .await
            .unwrap();
        assert_eq!(result["execution"]["state"], "running");
    }

    async fn admitted_execution(&self) -> (String, String) {
        let proposal = self.proposal().await;
        let execution = self.approve(&proposal).await;
        self.claim(&execution).await;
        let turn = self.begin(Some(&execution)).await.unwrap();
        (execution, turn)
    }

    async fn sibling(&self) -> Self {
        let created = self
            .rpc(
                "session.create",
                json!({ "mode": "plan", "projectPath": self.dir.path().join("project") }),
            )
            .await
            .unwrap();
        Self {
            dir: tempfile::tempdir().unwrap(),
            state: self.state.clone(),
            session: created["session"]["id"].as_str().unwrap().to_owned(),
        }
    }

    async fn assert_admitted(&self, execution: &str, turn: &str) {
        assert_eq!(
            self.state.lock().await.model_execution_turns.get(execution),
            Some(&turn.to_owned())
        );
        self.select(Some(turn), Some(execution)).await.unwrap();
    }

    async fn assert_released(&self, execution: &str) {
        assert!(self
            .state
            .lock()
            .await
            .model_execution_turns
            .get(execution)
            .is_none());
    }

    fn restart(self) -> Self {
        let Self {
            dir,
            state,
            session,
        } = self;
        drop(state);
        let mut app = AppState::open(&dir.path().join("data")).unwrap();
        app.handshook = true;
        assert!(app.model_execution_turns.is_empty());
        Self {
            dir,
            state: Arc::new(Mutex::new(app)),
            session,
        }
    }
}

#[tokio::test]
async fn idle_model_selection_changes_only_model_preferences_and_survives_restart() {
    let f = Fixture::new("agent").await;
    let pinned = f.pinned_session_fields().await;
    let updated = f.select(None, None).await.unwrap();
    assert_eq!(updated["session"]["providerId"], "provider-b");
    assert_eq!(updated["session"]["modelId"], "model-b");
    assert_eq!(updated["session"]["thinkingLevel"], "high");
    assert_eq!(f.pinned_session_fields().await, pinned);
    assert!(!sessions::running_turn(&f.state.lock().await.db, &f.session).unwrap());
    let f = f.restart();
    assert_eq!(f.session_row().await["modelId"], "model-b");
    assert_eq!(f.session_row().await["thinkingLevel"], "high");
    assert_eq!(f.pinned_session_fields().await, pinned);
}

#[tokio::test]
async fn running_selection_requires_exact_turn_and_preserves_turn_binding_and_permission_ceiling() {
    let f = Fixture::new("agent").await;
    let turn = f.begin(None).await.unwrap();
    let pinned = f.pinned_session_fields().await;
    f.assert_rejected(f.selection(None, None), "MODEL_SELECTION_TURN_STALE")
        .await;
    f.assert_rejected(
        f.selection(Some("wrong-turn"), None),
        "MODEL_SELECTION_TURN_STALE",
    )
    .await;
    f.select(Some(&turn), None).await.unwrap();
    assert_eq!(f.pinned_session_fields().await, pinned);
    let st = f.state.lock().await;
    let stored: (String, String, String, String) = st.db.conn().query_row(
        "SELECT id, provider_id, model_id, status FROM turns WHERE session_id = ?1 AND status = 'running'",
        [&f.session], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
    ).unwrap();
    assert_eq!(
        stored,
        (
            turn.clone(),
            "provider-a".into(),
            "model-a".into(),
            "running".into()
        )
    );
    assert_eq!(
        turn_permissions::for_call(st.db.conn(), &f.session, Some(&turn))
            .unwrap()
            .as_deref(),
        Some("ask")
    );
    drop(st);
    let generic = f
        .rpc(
            "session.configure",
            json!({ "id": f.session, "mode": "agent", "permissionMode": "auto" }),
        )
        .await
        .unwrap_err();
    assert_eq!(
        generic.data.unwrap()["errorCode"],
        "PLAN_CONFIGURATION_BLOCKED"
    );
    f.end(&turn).await;
    f.assert_rejected(f.selection(Some(&turn), None), "MODEL_SELECTION_TURN_STALE")
        .await;
    f.select(None, None).await.unwrap();
}

#[tokio::test]
async fn pending_and_queued_approval_block_model_configuration() {
    let f = Fixture::new("plan").await;
    let proposal = f.proposal().await;
    f.assert_rejected(f.selection(None, None), "PLAN_CONFIGURATION_BLOCKED")
        .await;
    let execution = f.approve(&proposal).await;
    f.assert_rejected(
        f.selection(None, Some(&execution)),
        "PLAN_CONFIGURATION_BLOCKED",
    )
    .await;
    let error = f.begin(Some(&execution)).await.unwrap_err();
    assert_eq!(
        error.data.unwrap()["errorCode"],
        "PLAN_CONFIGURATION_BLOCKED"
    );
    assert!(!sessions::running_turn(&f.state.lock().await.db, &f.session).unwrap());
    assert!(f.state.lock().await.model_execution_turns.is_empty());
}

#[tokio::test]
async fn claimed_execution_requires_real_admission_and_matching_execution_and_turn() {
    let f = Fixture::new("plan").await;
    let proposal = f.proposal().await;
    let execution = f.approve(&proposal).await;
    f.claim(&execution).await;
    f.assert_rejected(
        f.selection(None, Some(&execution)),
        "PLAN_CONFIGURATION_BLOCKED",
    )
    .await;
    assert!(f.state.lock().await.model_execution_turns.is_empty());
    let turn = f.begin(Some(&execution)).await.unwrap();
    let pinned = f.pinned_session_fields().await;
    for supplied in [None, Some("wrong-execution")] {
        f.assert_rejected(
            f.selection(Some(&turn), supplied),
            "PLAN_CONFIGURATION_BLOCKED",
        )
        .await;
    }
    f.assert_rejected(
        f.selection(Some("wrong-turn"), Some(&execution)),
        "MODEL_SELECTION_TURN_STALE",
    )
    .await;
    f.select(Some(&turn), Some(&execution)).await.unwrap();
    assert_eq!(f.pinned_session_fields().await, pinned);
    let st = f.state.lock().await;
    assert_eq!(st.model_execution_turns.get(&execution), Some(&turn));
    let stored: (String, String) = st.db.conn().query_row(
        "SELECT execution_state, target_permission_mode FROM plan_approvals WHERE execution_id = ?1",
        [&execution], |row| Ok((row.get(0)?, row.get(1)?))
    ).unwrap();
    assert_eq!(stored, ("running".into(), "accept-edits".into()));
    assert_eq!(
        turn_permissions::for_call(st.db.conn(), &f.session, Some(&turn))
            .unwrap()
            .as_deref(),
        Some("ask")
    );
    drop(st);
    f.end(&turn).await;
    f.assert_rejected(
        f.selection(None, Some(&execution)),
        "PLAN_CONFIGURATION_BLOCKED",
    )
    .await;
    // A later ordinary turn cannot reuse an earlier approved execution's claim.
    let next = f.begin(None).await.unwrap();
    f.assert_rejected(
        f.selection(Some(&next), Some(&execution)),
        "PLAN_CONFIGURATION_BLOCKED",
    )
    .await;
}

#[tokio::test]
async fn running_database_flag_without_owned_admission_is_insufficient() {
    let f = Fixture::new("plan").await;
    let proposal = f.proposal().await;
    let execution = f.approve(&proposal).await;
    f.claim(&execution).await;
    // Ordinary admission creates a durable turn but does not bind the execution.
    let turn = f.begin(None).await.unwrap();
    f.assert_rejected(
        f.selection(Some(&turn), Some(&execution)),
        "PLAN_CONFIGURATION_BLOCKED",
    )
    .await;
    assert!(f.state.lock().await.model_execution_turns.is_empty());
}

#[tokio::test]
async fn execution_admission_rejects_other_session_or_busy_turn_without_creating_a_claim() {
    let f = Fixture::new("plan").await;
    let proposal = f.proposal().await;
    let execution = f.approve(&proposal).await;
    f.claim(&execution).await;
    let other = f
        .rpc("session.create", json!({ "mode": "agent" }))
        .await
        .unwrap();
    let error = f
        .rpc(
            "session.beginTurn",
            json!({ "sessionId": other["session"]["id"], "executionId": execution }),
        )
        .await
        .unwrap_err();
    assert_eq!(
        error.data.unwrap()["errorCode"],
        "PLAN_CONFIGURATION_BLOCKED"
    );
    let turn = f.begin(None).await.unwrap();
    assert!(f.begin(Some(&execution)).await.is_err());
    assert!(f.state.lock().await.model_execution_turns.is_empty());
    f.end(&turn).await;
    f.begin(Some(&execution)).await.unwrap();
}

#[tokio::test]
async fn narrow_model_rpc_rejects_policy_fields_and_invalid_models_without_writes() {
    let f = Fixture::new("agent").await;
    for (field, value) in [
        ("mode", json!("plan")),
        ("permissionMode", json!("auto")),
        ("fastMode", json!(false)),
        ("modeSnapshot", json!({})),
    ] {
        let mut params = f.selection(None, None);
        params[field] = value;
        f.assert_rejected(params, "model-only configuration required")
            .await;
    }
    for (field, value) in [
        ("providerId", json!(" ")),
        ("modelId", json!("")),
        ("thinkingLevel", json!("invalid")),
    ] {
        let mut params = f.selection(None, None);
        params[field] = value;
        let before = f.session_row().await;
        assert!(f.rpc("session.configureModel", params).await.is_err());
        assert_eq!(f.session_row().await, before);
    }
    let mut missing = f.selection(None, None);
    missing["id"] = json!("missing");
    let error = f.rpc("session.configureModel", missing).await.unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "NOT_FOUND");
}

#[tokio::test]
async fn model_selection_observes_existing_lazy_approval_expiration() {
    let f = Fixture::new("plan").await;
    let proposal = f.proposal().await;
    {
        let st = f.state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE plan_approvals SET expires_at = 1 WHERE request_id = ?1",
                [proposal["id"].as_str().unwrap()],
            )
            .unwrap();
    }
    f.select(None, None).await.unwrap();
    let pending = f
        .rpc("plans.pending", json!({ "sessionId": f.session }))
        .await
        .unwrap();
    assert!(pending["plans"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn restart_keeps_saved_selection_but_discards_process_execution_admission() {
    let f = Fixture::new("plan").await;
    let proposal = f.proposal().await;
    let execution = f.approve(&proposal).await;
    f.claim(&execution).await;
    let turn = f.begin(Some(&execution)).await.unwrap();
    f.select(Some(&turn), Some(&execution)).await.unwrap();
    let f = f.restart();
    assert_eq!(f.session_row().await["modelId"], "model-b");
    assert!(!sessions::running_turn(&f.state.lock().await.db, &f.session).unwrap());
    f.assert_rejected(
        f.selection(Some(&turn), Some(&execution)),
        "MODEL_SELECTION_TURN_STALE",
    )
    .await;
    f.select(None, None).await.unwrap();
}

#[tokio::test]
async fn model_admission_releases_each_terminal_turn_without_affecting_other_sessions() {
    let live = Fixture::new("plan").await;
    let (live_execution, live_turn) = live.admitted_execution().await;
    for status in ["completed", "error", "aborted"] {
        let f = live.sibling().await;
        let (execution, turn) = f.admitted_execution().await;
        f.assert_admitted(&execution, &turn).await;
        for expected in [true, false] {
            let result = f
                .rpc(
                    "session.endTurn",
                    json!({ "turnId": turn, "status": status, "createNotification": false }),
                )
                .await
                .unwrap();
            assert_eq!(result["ok"], expected);
            f.assert_released(&execution).await;
            live.assert_admitted(&live_execution, &live_turn).await;
        }
    }
}

#[tokio::test]
async fn model_admission_releases_finished_or_interrupted_execution_before_turn_settles() {
    let live = Fixture::new("plan").await;
    let (live_execution, live_turn) = live.admitted_execution().await;
    for status in ["completed", "interrupted"] {
        let f = live.sibling().await;
        let (execution, turn) = f.admitted_execution().await;
        for _ in 0..2 {
            let result = f
                .rpc(
                    "plans.finishExecution",
                    json!({ "executionId": execution, "status": status, "errorCode": "TEST_ERROR" }),
                )
                .await
                .unwrap();
            assert_eq!(result["execution"]["state"], status);
            f.assert_released(&execution).await;
            live.assert_admitted(&live_execution, &live_turn).await;
        }
        // Completion order is independent: the durable turn may settle later.
        assert!(sessions::running_turn(&f.state.lock().await.db, &f.session).unwrap());
        f.end(&turn).await;
        f.assert_released(&execution).await;
    }
}

#[tokio::test]
async fn model_admission_survives_failed_terminal_transitions_and_noop_plan_abort() {
    let f = Fixture::new("plan").await;
    let (execution, turn) = f.admitted_execution().await;
    for params in [
        json!({ "executionId": execution, "status": "error" }),
        json!({ "executionId": "missing", "status": "completed" }),
    ] {
        assert!(f.rpc("plans.finishExecution", params).await.is_err());
        f.assert_admitted(&execution, &turn).await;
    }
    {
        let st = f.state.lock().await;
        st.db.conn().execute_batch(
            "CREATE TEMP TRIGGER reject_execution_finish BEFORE UPDATE OF execution_state ON plan_approvals
             WHEN OLD.execution_state = 'running' AND NEW.execution_state != 'running'
             BEGIN SELECT RAISE(ABORT, 'injected execution failure'); END;",
        ).unwrap();
    }
    assert!(f
        .rpc(
            "plans.finishExecution",
            json!({ "executionId": execution, "status": "completed" })
        )
        .await
        .is_err());
    f.assert_admitted(&execution, &turn).await;
    f.state
        .lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TRIGGER reject_execution_finish")
        .unwrap();
    assert!(!f
        .rpc("session.endTurn", json!({ "turnId": "missing" }))
        .await
        .unwrap()["ok"]
        .as_bool()
        .unwrap());
    for _ in 0..2 {
        // plans.abort only interrupts pending approvals, never a live execution.
        let result = f
            .rpc("plans.abort", json!({ "sessionId": f.session }))
            .await
            .unwrap();
        assert_eq!(result["changed"], false);
        f.assert_admitted(&execution, &turn).await;
    }
    {
        let st = f.state.lock().await;
        st.db
            .conn()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_turn_end BEFORE UPDATE OF status ON turns
             WHEN OLD.status = 'running' AND NEW.status != 'running'
             BEGIN SELECT RAISE(ABORT, 'injected turn failure'); END;",
            )
            .unwrap();
    }
    assert!(f
        .rpc("session.endTurn", json!({ "turnId": turn }))
        .await
        .is_err());
    f.assert_admitted(&execution, &turn).await;
    f.state
        .lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TRIGGER reject_turn_end")
        .unwrap();
    f.end(&turn).await;
    f.assert_released(&execution).await;
}

#[tokio::test]
async fn model_admission_delete_is_scoped_and_preserves_failed_deletion() {
    let live = Fixture::new("plan").await;
    let (live_execution, live_turn) = live.admitted_execution().await;
    let f = live.sibling().await;
    let (execution, turn) = f.admitted_execution().await;
    {
        let st = f.state.lock().await;
        st.db
            .conn()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_session_delete BEFORE DELETE ON sessions
             BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END;",
            )
            .unwrap();
    }
    assert!(f
        .rpc("session.delete", json!({ "id": f.session }))
        .await
        .is_err());
    f.assert_admitted(&execution, &turn).await;
    f.state
        .lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TRIGGER reject_session_delete")
        .unwrap();
    for expected in [true, false] {
        let result = f
            .rpc("session.delete", json!({ "id": f.session }))
            .await
            .unwrap();
        assert_eq!(result["ok"], expected);
        f.assert_released(&execution).await;
        live.assert_admitted(&live_execution, &live_turn).await;
    }
}

#[tokio::test]
async fn model_admission_pending_abort_neither_grants_nor_clears_execution_ownership() {
    let live = Fixture::new("plan").await;
    let (live_execution, live_turn) = live.admitted_execution().await;
    let f = live.sibling().await;
    let proposal = f.proposal().await;
    for expected in [true, false] {
        let result = f
            .rpc("plans.abort", json!({ "sessionId": f.session }))
            .await
            .unwrap();
        assert_eq!(result["changed"], expected);
        live.assert_admitted(&live_execution, &live_turn).await;
    }
    assert!(f
        .rpc("plans.claimExecution", json!({ "executionId": "missing" }))
        .await
        .is_err());
    assert_eq!(
        f.rpc("plans.pending", json!({ "sessionId": f.session }))
            .await
            .unwrap()["plans"],
        json!([])
    );
    let status: String = f
        .state
        .lock()
        .await
        .db
        .conn()
        .query_row(
            "SELECT status FROM plan_approvals WHERE request_id = ?1",
            [proposal["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "interrupted");
}

#[tokio::test]
async fn model_admission_old_terminal_replay_cannot_clear_newly_admitted_turn() {
    let f = Fixture::new("plan").await;
    let (execution, old_turn) = f.admitted_execution().await;
    f.end(&old_turn).await;
    f.assert_released(&execution).await;
    let new_turn = f.begin(Some(&execution)).await.unwrap();
    f.end(&old_turn).await;
    f.assert_admitted(&execution, &new_turn).await;
    f.end(&new_turn).await;
    f.assert_released(&execution).await;
}

#[tokio::test]
async fn model_admission_project_delete_releases_side_data_only_after_success() {
    let live = Fixture::new("plan").await;
    let (live_execution, live_turn) = live.admitted_execution().await;
    let f = live.sibling().await;
    let (execution, turn) = f.admitted_execution().await;
    let project = live.dir.path().join("project");
    assert!(f
        .rpc("projects.remove", json!({ "path": project }))
        .await
        .is_err());
    live.assert_admitted(&live_execution, &live_turn).await;
    f.assert_admitted(&execution, &turn).await;
    // Simulate durable settlement by another Host domain before RPC side cleanup.
    {
        let st = f.state.lock().await;
        for turn in [&turn, &live_turn] {
            sessions::end_turn_settling(&st.db, turn, "completed", None, None, false, false)
                .unwrap();
        }
    }
    let result = f
        .rpc("projects.remove", json!({ "path": project }))
        .await
        .unwrap();
    assert_eq!(result["sessionsRemoved"], 2);
    f.assert_released(&execution).await;
    live.assert_released(&live_execution).await;
}
