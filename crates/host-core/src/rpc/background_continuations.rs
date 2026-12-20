//! Main-only control plane. Never add these methods to the model proxy allowlist.
use super::*;
use crate::background_tasks::{
    continuations::{self, ContinuationState, Readiness},
    jobs,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    session_id: Option<String>,
    id: Option<String>,
    ids: Option<Vec<String>>,
    turn_id: Option<String>,
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let request: Request = serde_json::from_value(params)
        .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
    let mut st = state.lock().await;
    if method == "backgroundContinuations.cancel" {
        if request.id.is_none() && request.session_id.is_none() {
            return Err(rpc_err(1002, "id or sessionId required", "INVALID_PARAMS"));
        }
        st.background_tasks.cancel_continuations(
            request.session_id.as_deref(),
            request.turn_id.as_deref(),
            request.id.as_deref(),
        );
        return Ok(json!({"ok": true}));
    }
    if !continuations::enabled(&st).map_err(|e| rpc_err(1000, e, "INTERNAL"))? {
        st.background_tasks.cancel_continuations(None, None, None);
    }
    // Source turn settlement is durable; main turn Stop preserves background
    // tasks and lets their final state (including single-task stops/failures)
    // auto-report once the originating turn is no longer running.
    let mut pending: Vec<_> = st
        .background_tasks
        .continuations
        .iter()
        .filter(|(_, entry)| entry.state == ContinuationState::Pending)
        .map(|(id, _)| id.clone())
        .collect();
    pending.sort_by_key(|id| {
        st.background_tasks
            .tasks
            .get(id)
            .map(|task| task.started_at)
    });
    let mut ready = Vec::new();
    let mut claim_busy = false;
    for id in pending {
        let Some(task) = st.background_tasks.tasks.get(&id) else {
            continue;
        };
        let is_claim = request.session_id.as_deref() == Some(task.session_id.as_str())
            && match method {
                "backgroundContinuations.claim" => request.id.as_ref() == Some(&id),
                "backgroundContinuations.claimBatch" => request
                    .ids
                    .as_ref()
                    .is_none_or(|ids| ids.is_empty() || ids.contains(&id)),
                _ => false,
            };
        let destination_turn = if is_claim {
            request.turn_id.as_deref()
        } else {
            None
        };
        let readiness = st.background_tasks.continuations[&id]
            .readiness(&st, task, destination_turn)
            .map_err(|e| rpc_err(1000, e, "INTERNAL"))?;
        match readiness {
            Readiness::Revoked => st
                .background_tasks
                .cancel_continuations(None, None, Some(&id)),
            Readiness::Busy if is_claim => claim_busy = true,
            Readiness::Ready(state, exit_code)
                if is_claim || method == "backgroundContinuations.list" =>
            {
                ready.push(json!({"id": id, "sessionId": task.session_id, "state": state, "exitCode": exit_code}));
            }
            _ => {}
        }
    }
    if method == "backgroundContinuations.list" {
        return Ok(json!({"tasks": ready}));
    }
    let session_id = request
        .session_id
        .as_deref()
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    if method == "backgroundContinuations.claimBatch" {
        let turn_id = request
            .turn_id
            .as_deref()
            .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
        if continuations::turn_status(&st, session_id, turn_id)
            .map_err(|e| rpc_err(1000, e, "INTERNAL"))?
            .as_deref()
            != Some("running")
        {
            return Err(rpc_err(
                1001,
                "continuation no longer available",
                "PERMISSION_DENIED",
            ));
        }
        let requested_ids: Vec<String> = match request.ids {
            Some(ids) if !ids.is_empty() => ids,
            _ => ready
                .iter()
                .filter(|entry| entry["sessionId"] == session_id)
                .filter_map(|entry| entry["id"].as_str().map(str::to_owned))
                .collect(),
        };
        let mut claimed_tasks = Vec::new();
        for id in &requested_ids {
            if !ready
                .iter()
                .any(|entry| entry["id"] == id.as_str() && entry["sessionId"] == session_id)
            {
                continue;
            }
            let Some(task) = jobs::find(&st.background_tasks, session_id, id) else {
                continue;
            };
            if let Some(entry) = st.background_tasks.continuations.get_mut(id) {
                if entry.state == ContinuationState::Pending {
                    entry.state = ContinuationState::Started;
                    claimed_tasks.push(task);
                }
            }
        }
        if claimed_tasks.is_empty() {
            if claim_busy {
                return Err(rpc_err(
                    1008,
                    "another turn or workflow is still active",
                    "AGENT_BUSY",
                ));
            }
            return Err(rpc_err(
                1001,
                "continuation no longer available",
                "PERMISSION_DENIED",
            ));
        }
        background_tasks::bump_change_counter();
        drop(st);
        let mut snapshots = Vec::with_capacity(claimed_tasks.len());
        for task in claimed_tasks {
            snapshots.push(jobs::snapshot(&task, true).await);
        }
        return Ok(json!({ "jobs": snapshots }));
    }
    let id = request
        .id
        .as_deref()
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    let task = jobs::find(&st.background_tasks, session_id, id)
        .ok_or_else(|| rpc_err(1007, "task not found", "NOT_FOUND"))?;
    let current = st
        .background_tasks
        .continuations
        .get(id)
        .map(|entry| entry.state);
    match method {
        "backgroundContinuations.consume" => {
            if task.settled.borrow().is_some() && current == Some(ContinuationState::Pending) {
                st.background_tasks.continuations.get_mut(id).unwrap().state =
                    ContinuationState::Consumed;
                background_tasks::bump_change_counter();
            }
            Ok(json!({"ok": true}))
        }
        "backgroundContinuations.claim" => {
            let turn_id = request
                .turn_id
                .as_deref()
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            if current != Some(ContinuationState::Pending)
                || continuations::turn_status(&st, session_id, turn_id)
                    .map_err(|e| rpc_err(1000, e, "INTERNAL"))?
                    .as_deref()
                    != Some("running")
            {
                return Err(rpc_err(
                    1001,
                    "continuation no longer available",
                    "PERMISSION_DENIED",
                ));
            }
            if claim_busy {
                return Err(rpc_err(
                    1008,
                    "another turn or workflow is still active",
                    "AGENT_BUSY",
                ));
            }
            if ready.is_empty() {
                return Err(rpc_err(
                    1001,
                    "continuation no longer available",
                    "PERMISSION_DENIED",
                ));
            }
            // One-shot claim immediately before sidecar dispatch. Ambiguous
            // failures are never automatically retried into duplicate turns.
            st.background_tasks.continuations.get_mut(id).unwrap().state =
                ContinuationState::Started;
            background_tasks::bump_change_counter();
            drop(st);
            Ok(jobs::snapshot(&task, true).await)
        }
        "backgroundContinuations.fail" => {
            if matches!(
                current,
                Some(ContinuationState::Pending | ContinuationState::Started)
            ) {
                st.background_tasks.continuations.get_mut(id).unwrap().state =
                    ContinuationState::Failed;
                background_tasks::bump_change_counter();
            }
            Ok(json!({"ok": true}))
        }
        _ => Err(rpc_err(-32601, "method not found", "METHOD_NOT_FOUND")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    async fn fixture(enabled: bool) -> (tempfile::TempDir, Arc<Mutex<AppState>>, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::open(dir.path()).unwrap();
        st.db
            .set_setting("app", &json!({"backgroundJobContinuationEnabled": enabled}))
            .unwrap();
        let session =
            sessions::create_session(&st.db, Some("continuation".into()), None, None, None, None)
                .unwrap()
                .id;
        let turn = sessions::begin_turn(&st.db, &session, None, None).unwrap();
        (dir, Arc::new(Mutex::new(st)), session, turn)
    }
    async fn spawn(
        state: &Mutex<AppState>,
        dir: &Path,
        session: &str,
        turn: &str,
    ) -> Result<String, (String, String)> {
        let command = if cfg!(windows) {
            "[Console]::Out.Write('final-output'); [Console]::Error.Write('final-error'); exit 7"
        } else {
            "printf final-output; printf final-error >&2; exit 7"
        };
        background_tasks::spawn_background_task_with_continuation(
            state,
            session,
            command,
            tools::shell::default_shell_id(),
            dir,
            None,
            Some(turn),
        )
        .await
    }
    async fn settle(state: &Mutex<AppState>, session: &str, id: &str) {
        let task = jobs::find(&state.lock().await.background_tasks, session, id).unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                jobs::wait(&task, 1000).await;
                if jobs::snapshot(&task, false).await["state"] != "running" {
                    break;
                }
            }
        })
        .await
        .unwrap();
    }
    async fn end(state: &Mutex<AppState>, turn: &str, reason: &str) {
        sessions::end_turn(&state.lock().await.db, turn, reason, None, None, false).unwrap();
    }
    fn start_agent(st: &AppState, workspace: &Path, session: &str, turn: &str) -> String {
        let snapshot = json!({
            "version": 2, "id": "agent", "label": "Agent", "source": "builtin",
            "permission": "agent", "prompt": "", "returnTo": "agent", "artifacts": [],
            "budget": { "maxTurns": null, "maxTokens": null },
            "composition": { "entry": "work", "objective": false, "ui": { "icon": "target", "overlays": [] } },
            "stages": [{ "id": "work", "permission": "agent", "prompt": "Work on the request.",
                "loop": false, "onEnter": [], "onCompaction": [], "exit": [],
                "composition": { "inputs": ["request"], "output": { "history": false },
                    "guidance": [], "roundReplyFallback": false, "onPass": "finish" } }],
        });
        crate::mode_runs::start_builtin(
            &st.db,
            workspace,
            crate::mode_runs::StartParams {
                session_id: session.into(),
                turn_id: turn.into(),
                input: "Run the job".into(),
            },
            &snapshot,
        )
        .unwrap()
        .run
        .id
    }

    async fn finish_agent(state: &Arc<Mutex<AppState>>, session: &str, run: &str, turn: &str) {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let result = super::super::modes_rpc::handle(
            state.clone(),
            &tx,
            "modes.settleTurn",
            json!({"sessionId":session,"runId":run,"turnId":turn,"outcome":"completed"}),
        )
        .await
        .unwrap();
        assert_eq!(result["run"]["state"], "finished");
    }

    async fn ready(state: &Arc<Mutex<AppState>>) -> Value {
        handle(state.clone(), "backgroundContinuations.list", json!({}))
            .await
            .unwrap()["tasks"]
            .clone()
    }

    #[tokio::test]
    async fn workflow_completion_waits_for_run_settlement_and_accepts_fresh_agent_claim() {
        let (dir, state, session, turn) = fixture(true).await;
        let run = start_agent(&*state.lock().await, dir.path(), &session, &turn);
        let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        settle(&state, &session, &id).await;
        end(&state, &turn, "completed").await;
        assert_eq!(ready(&state).await, json!([]));
        assert_eq!(
            state.lock().await.background_tasks.continuations[&id].state,
            ContinuationState::Pending
        );
        finish_agent(&state, &session, &run, &turn).await;
        assert_eq!(
            ready(&state).await,
            json!([{"id":id,"sessionId":session,"state":"failed","exitCode":7}])
        );

        // Desktop has already started the independent Agent before claiming the result.
        let next = {
            let st = state.lock().await;
            let next = sessions::begin_turn(&st.db, &session, None, None).unwrap();
            assert_ne!(start_agent(&st, dir.path(), &session, &next), run);
            next
        };
        let result = handle(
            state,
            "backgroundContinuations.claim",
            json!({"sessionId":session,"id":id,"turnId":next}),
        )
        .await
        .unwrap();
        assert_eq!(result["stdout"], "final-output");
    }

    #[tokio::test]
    async fn workflow_non_success_withdraws_delivery_without_losing_output() {
        for (status, wait_reason, last_error) in [
            ("stopped", None, None),
            ("paused", None, None),
            ("waiting", Some("blocked"), None),
            ("budget_exhausted", None, None),
            (
                "finished",
                None,
                Some("Workflow finished on its unmet branch"),
            ),
        ] {
            let (dir, state, session, turn) = fixture(true).await;
            let run = start_agent(&*state.lock().await, dir.path(), &session, &turn);
            let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
            settle(&state, &session, &id).await;
            end(&state, &turn, "completed").await;
            let next = {
                let st = state.lock().await;
                st.db.conn().execute(
                    "UPDATE mode_runs SET state=?1, wait_reason=?2, last_error=?3, active_turn_id=NULL, active_origin=NULL WHERE id=?4",
                    rusqlite::params![status, wait_reason, last_error, run],
                ).unwrap();
                sessions::begin_turn(&st.db, &session, None, None).unwrap()
            };
            assert_eq!(ready(&state).await, json!([]), "{status} {wait_reason:?}");
            assert!(handle(
                state.clone(),
                "backgroundContinuations.claim",
                json!({"sessionId":session,"id":id,"turnId":next})
            )
            .await
            .is_err());
            let task = {
                let st = state.lock().await;
                assert_eq!(
                    st.background_tasks.continuations[&id].state,
                    ContinuationState::Cancelled
                );
                jobs::find(&st.background_tasks, &session, &id).unwrap()
            };
            assert_eq!(jobs::snapshot(&task, true).await["exitCode"], 7);
        }
    }

    #[tokio::test]
    async fn workflow_unrelated_running_run_delays_without_withdrawing_delivery() {
        let (dir, state, session, turn) = fixture(true).await;
        let run = start_agent(&*state.lock().await, dir.path(), &session, &turn);
        let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        settle(&state, &session, &id).await;
        end(&state, &turn, "completed").await;
        finish_agent(&state, &session, &run, &turn).await;
        assert_eq!(ready(&state).await.as_array().unwrap().len(), 1);

        let (other, other_turn) = {
            let st = state.lock().await;
            let other_turn = sessions::begin_turn(&st.db, &session, None, None).unwrap();
            (
                start_agent(&st, dir.path(), &session, &other_turn),
                other_turn,
            )
        };
        assert_eq!(ready(&state).await, json!([]));
        end(&state, &other_turn, "completed").await;
        let next = sessions::begin_turn(&state.lock().await.db, &session, None, None).unwrap();
        let error = handle(
            state.clone(),
            "backgroundContinuations.claim",
            json!({"sessionId":session,"id":id,"turnId":next}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "AGENT_BUSY");
        let error = handle(
            state.clone(),
            "backgroundContinuations.claimBatch",
            json!({"sessionId":session,"ids":[id],"turnId":next}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "AGENT_BUSY");
        end(&state, &next, "aborted").await;
        assert_eq!(
            state.lock().await.background_tasks.continuations[&id].state,
            ContinuationState::Pending
        );
        finish_agent(&state, &session, &other, &other_turn).await;
        assert_eq!(
            ready(&state).await,
            json!([{"id":id,"sessionId":session,"state":"failed","exitCode":7}])
        );
        let receipt = sessions::begin_turn(&state.lock().await.db, &session, None, None).unwrap();
        start_agent(&*state.lock().await, dir.path(), &session, &receipt);
        let batch = handle(
            state,
            "backgroundContinuations.claimBatch",
            json!({"sessionId":session,"ids":[id],"turnId":receipt}),
        )
        .await
        .unwrap();
        assert_eq!(batch["jobs"][0]["job"]["id"], id);
    }

    #[tokio::test]
    async fn workflow_later_handoff_on_same_turn_does_not_rebind_the_intent() {
        let (dir, state, session, turn) = fixture(true).await;
        let run = start_agent(&*state.lock().await, dir.path(), &session, &turn);
        let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        let mut plan: Value = serde_json::from_str(include_str!(
            "../../../../packages/agent-runtime/test/fixtures/composed-plan-snapshot.json"
        ))
        .unwrap();
        plan["id"] = json!("plan");
        plan["source"] = json!("builtin");
        plan["composition"]["objective"] = json!(true);
        plan["stages"][1]["composition"]["inputs"] = json!(["objective"]);
        {
            let st = state.lock().await;
            let replacement = crate::mode_runs::enter_plan(
                &st.db,
                dir.path(),
                crate::mode_runs::StartParams {
                    session_id: session.clone(),
                    turn_id: turn.clone(),
                    input: "Plan instead".into(),
                },
                &run,
                &plan,
            )
            .unwrap()
            .run;
            // The transferred run can eventually finish with the same historical turn link.
            st.db.conn().execute("UPDATE mode_runs SET state='finished', active_turn_id=NULL, active_origin=NULL WHERE id=?1", [&replacement.id]).unwrap();
            st.db
                .conn()
                .execute("UPDATE sessions SET mode='agent' WHERE id=?1", [&session])
                .unwrap();
        }
        settle(&state, &session, &id).await;
        end(&state, &turn, "completed").await;
        assert_eq!(ready(&state).await, json!([]));
        assert_eq!(
            state.lock().await.background_tasks.continuations[&id].state,
            ContinuationState::Cancelled
        );
    }

    #[tokio::test]
    async fn disabled_continuation_spawns_without_registering_continuation() {
        let (dir, state, session, turn) = fixture(false).await;
        let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        settle(&state, &session, &id).await;
        end(&state, &turn, "completed").await;
        assert!(state.lock().await.background_tasks.continuations.is_empty());
        assert_eq!(
            handle(state.clone(), "backgroundContinuations.list", json!({}))
                .await
                .unwrap()["tasks"],
            json!([])
        );
    }
    #[tokio::test]
    async fn completion_waits_for_source_turn_and_claims_original_output_once() {
        let (dir, state, session, turn) = fixture(true).await;
        let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        settle(&state, &session, &id).await;
        assert_eq!(
            handle(state.clone(), "backgroundContinuations.list", json!({}))
                .await
                .unwrap()["tasks"],
            json!([])
        );
        end(&state, &turn, "completed").await;
        assert_eq!(
            handle(state.clone(), "backgroundContinuations.list", json!({}))
                .await
                .unwrap()["tasks"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let next = sessions::begin_turn(&state.lock().await.db, &session, None, None).unwrap();
        let args = json!({"sessionId":session,"id":id,"turnId":next});
        let result = handle(state.clone(), "backgroundContinuations.claim", args.clone())
            .await
            .unwrap();
        assert_eq!(result["stdout"], "final-output");
        assert_eq!(result["stderr"], "final-error");
        assert_eq!(result["exitCode"], 7);
        assert!(handle(state.clone(), "backgroundContinuations.claim", args)
            .await
            .is_err());
    }
    #[tokio::test]
    async fn consumed_cancelled_and_disabled_never_resume_while_aborted_turn_does() {
        for scenario in ["consumed", "cancelled", "disabled", "aborted"] {
            let (dir, state, session, turn) = fixture(true).await;
            let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
            settle(&state, &session, &id).await;
            if scenario == "consumed" {
                handle(
                    state.clone(),
                    "backgroundContinuations.consume",
                    json!({"sessionId":session,"id":id}),
                )
                .await
                .unwrap();
            } else if scenario == "cancelled" {
                handle(
                    state.clone(),
                    "backgroundContinuations.cancel",
                    json!({"sessionId":session,"id":id}),
                )
                .await
                .unwrap();
            } else if scenario == "disabled" {
                state
                    .lock()
                    .await
                    .db
                    .set_setting("app", &json!({"backgroundJobContinuationEnabled":false}))
                    .unwrap();
            }
            end(
                &state,
                &turn,
                if scenario == "aborted" {
                    "aborted"
                } else {
                    "completed"
                },
            )
            .await;
            let ready = handle(state.clone(), "backgroundContinuations.list", json!({}))
                .await
                .unwrap()["tasks"]
                .clone();
            if scenario == "aborted" {
                assert_eq!(
                    ready.as_array().unwrap().len(),
                    1,
                    "aborted source turn still reports background job"
                );
            } else {
                assert_eq!(ready, json!([]), "{scenario}");
            }
            // Revocation never discards the original result.
            let task = jobs::find(&state.lock().await.background_tasks, &session, &id).unwrap();
            assert_eq!(jobs::snapshot(&task, true).await["exitCode"], 7);
        }
    }
    #[tokio::test]
    async fn claim_batch_claims_all_ready_tasks_for_session_once() {
        let (dir, state, session, turn) = fixture(true).await;
        let id1 = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        let id2 = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        settle(&state, &session, &id1).await;
        settle(&state, &session, &id2).await;
        end(&state, &turn, "completed").await;
        let next = sessions::begin_turn(&state.lock().await.db, &session, None, None).unwrap();
        let claimed = handle(
            state.clone(),
            "backgroundContinuations.claimBatch",
            json!({"sessionId":session,"ids":[id1,id2],"turnId":next}),
        )
        .await
        .unwrap();
        assert_eq!(claimed["jobs"].as_array().unwrap().len(), 2);
        let second = handle(
            state.clone(),
            "backgroundContinuations.claimBatch",
            json!({"sessionId":session,"ids":[id1,id2],"turnId":next}),
        )
        .await;
        assert!(second.is_err());
    }
    #[tokio::test]
    async fn another_session_cannot_claim_or_consume_the_result() {
        let (dir, state, session, turn) = fixture(true).await;
        let id = spawn(&state, dir.path(), &session, &turn).await.unwrap();
        settle(&state, &session, &id).await;
        for method in [
            "backgroundContinuations.claim",
            "backgroundContinuations.consume",
        ] {
            assert!(handle(
                state.clone(),
                method,
                json!({"sessionId":"other","id":id,"turnId":turn})
            )
            .await
            .is_err());
        }
        assert_eq!(
            state.lock().await.background_tasks.continuations[&id].state,
            ContinuationState::Pending
        );
    }
}
