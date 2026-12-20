//! Host RPC handlers for Session Experts (`experts.*`) and the exclusive
//! Host Task Slot (`task.*`).

use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

use super::{emit_notification, rpc_err, JsonRpcError};
use crate::session_experts::{self, CreateConfirmationInput};
use crate::state::AppState;
use crate::task_slot;
use crate::tools::ToolsExecuteParams;

pub(super) fn task_slot_occupied_err(message: impl Into<String>) -> JsonRpcError {
    rpc_err(
        task_slot::TASK_SLOT_OCCUPIED_RPC_CODE,
        message,
        task_slot::TASK_SLOT_OCCUPIED_CODE,
    )
}

pub(super) fn map_err(err: anyhow::Error) -> JsonRpcError {
    let msg = err.to_string();
    let code_str = msg.split(':').next().unwrap_or("INTERNAL").trim();
    let (num, detail) = match code_str {
        "INVALID_ARGUMENT" => (1002, "INVALID_ARGUMENT"),
        "SESSION_NOT_FOUND" => (1003, "SESSION_NOT_FOUND"),
        task_slot::TASK_SLOT_OCCUPIED_CODE => (
            task_slot::TASK_SLOT_OCCUPIED_RPC_CODE,
            task_slot::TASK_SLOT_OCCUPIED_CODE,
        ),
        "EXPERT_CONFIRMATION_STALE" => (1009, "EXPERT_CONFIRMATION_STALE"),
        "EXPERT_LOCKED" => (1009, "EXPERT_LOCKED"),
        "EXPERT_UNSUPPORTED_SURFACE" => (1012, "EXPERT_UNSUPPORTED_SURFACE"),
        "LIMIT_EXCEEDED" => (1013, "LIMIT_EXCEEDED"),
        _ => (1001, "INTERNAL"),
    };
    rpc_err(num, msg, detail)
}

fn require_str<'a>(params: &'a Value, key: &str) -> Result<&'a str, JsonRpcError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| rpc_err(1002, format!("{key} is required"), "INVALID_ARGUMENT"))
}

pub(super) fn build_plugin_execute_payload(
    execution_id: &str,
    p: &ToolsExecuteParams,
    session_mode: &str,
) -> Value {
    let mut payload = json!({
        "executionId": execution_id,
        "sessionId": p.session_id,
        "turnId": p.turn_id,
        "toolCallId": p.tool_call_id,
        "toolName": p.tool_name,
        "ptcBinding": p.ptc_binding,
        "args": p.args,
        "mode": session_mode,
        "planSafeActions": p.plan_safe_actions,
    });
    if let Some(role) = p.expert_role.as_deref() {
        payload["expertRole"] = json!(role);
    }
    if p.background_subagent {
        payload["backgroundSubagent"] = json!(true);
        if let Some(id) = &p.background_delegation_id {
            payload["backgroundDelegationId"] = json!(id);
        }
    }
    payload
}

async fn handle_state_file_op(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let sid = require_str(&params, "sessionId")?.to_string();
    let name = require_str(&params, "name")?.to_string();
    match method {
        "experts.state.readFile" => {
            let data_dir = {
                let st = state.lock().await;
                session_experts::ensure_live_session(&st.db, &sid).map_err(map_err)?;
                st.db.data_dir().to_path_buf()
            };
            let content = tokio::task::spawn_blocking(move || {
                session_experts::state_read_file_raw(&data_dir, &sid, &name)
            })
            .await
            .map_err(|e| rpc_err(1001, format!("INTERNAL: {e}"), "INTERNAL"))?
            .map_err(map_err)?;
            Ok(json!({ "content": content }))
        }
        "experts.state.writeFile" => {
            let content = params
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "content is required", "INVALID_ARGUMENT"))?
                .to_string();
            let (data_dir, kv_bytes) = {
                let st = state.lock().await;
                session_experts::ensure_live_session(&st.db, &sid).map_err(map_err)?;
                let kv_bytes = session_experts::state_kv_bytes(&st.db, &sid).map_err(map_err)?;
                (st.db.data_dir().to_path_buf(), kv_bytes)
            };
            tokio::task::spawn_blocking(move || {
                session_experts::state_write_file_with_kv_bytes(
                    &data_dir, &sid, &name, &content, kv_bytes,
                )
            })
            .await
            .map_err(|e| rpc_err(1001, format!("INTERNAL: {e}"), "INTERNAL"))?
            .map_err(map_err)?;
            Ok(json!({ "ok": true }))
        }
        "experts.state.deleteFile" => {
            let data_dir = {
                let st = state.lock().await;
                session_experts::ensure_live_session(&st.db, &sid).map_err(map_err)?;
                st.db.data_dir().to_path_buf()
            };
            let deleted = tokio::task::spawn_blocking(move || {
                session_experts::state_delete_file_raw(&data_dir, &sid, &name)
            })
            .await
            .map_err(|e| rpc_err(1001, format!("INTERNAL: {e}"), "INTERNAL"))?
            .map_err(map_err)?;
            Ok(json!({ "deleted": deleted }))
        }
        _ => Err(rpc_err(
            -32601,
            format!("method not found: {method}"),
            "NOT_FOUND",
        )),
    }
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    if matches!(
        method,
        "experts.state.readFile" | "experts.state.writeFile" | "experts.state.deleteFile"
    ) {
        return handle_state_file_op(state, method, params).await;
    }

    let mut notify_events: Vec<(&'static str, Value)> = Vec::new();
    let response = {
        let st = state.lock().await;
        match method {
            // ---- Controlled Session State API (SQLite KV) ------------------
            "experts.state.get" => {
                let sid = require_str(&params, "sessionId")?;
                let key = require_str(&params, "key")?;
                let value = session_experts::state_get(&st.db, sid, key).map_err(map_err)?;
                json!({ "value": value })
            }
            "experts.state.set" => {
                let sid = require_str(&params, "sessionId")?;
                let key = require_str(&params, "key")?;
                let value = params.get("value").cloned().unwrap_or(Value::Null);
                session_experts::state_set(&st.db, sid, key, value).map_err(map_err)?;
                json!({ "ok": true })
            }
            "experts.state.delete" => {
                let sid = require_str(&params, "sessionId")?;
                let key = require_str(&params, "key")?;
                let deleted = session_experts::state_delete(&st.db, sid, key).map_err(map_err)?;
                json!({ "deleted": deleted })
            }
            "experts.state.list" => {
                let sid = require_str(&params, "sessionId")?;
                let keys = session_experts::state_list(&st.db, sid).map_err(map_err)?;
                json!({ "keys": keys })
            }
            "experts.binding.get" => {
                let sid = require_str(&params, "sessionId")?;
                let binding = session_experts::read_binding(&st.db, sid).map_err(map_err)?;
                json!({ "expert": binding })
            }
            "experts.updateBoundVersion" => {
                let sid = require_str(&params, "sessionId")?;
                let plugin_id = require_str(&params, "pluginId")?;
                let expert_id = require_str(&params, "expertId")?;
                let version = require_str(&params, "version")?;
                let updated = session_experts::update_bound_version(
                    &st.db, sid, plugin_id, expert_id, version,
                )
                .map_err(map_err)?;
                json!({ "updated": updated })
            }

            // ---- Business Confirmations (`requestConfirmation`) ------------
            "experts.confirmations.create" => {
                let sid = require_str(&params, "sessionId")?;
                let turn_id = require_str(&params, "turnId")?;
                let check_id = require_str(&params, "checkId")?;
                let plugin_id = require_str(&params, "pluginId")?;
                let expert_id = require_str(&params, "expertId")?;
                let expert_label = params
                    .get("expertLabel")
                    .and_then(Value::as_str)
                    .unwrap_or(expert_id);
                let expert_version = params
                    .get("expertVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let kind = params
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("expert_confirmation");
                let title = require_str(&params, "title")?;
                let summary = params.get("summary").and_then(Value::as_str).unwrap_or("");
                let preview_file_path = params.get("previewFilePath").and_then(Value::as_str);
                let actions = params
                    .get("actions")
                    .filter(|v| v.is_array())
                    .ok_or_else(|| {
                        rpc_err(1002, "actions array is required", "INVALID_ARGUMENT")
                    })?;
                let record = session_experts::create_confirmation(
                    &st.db,
                    CreateConfirmationInput {
                        session_id: sid,
                        turn_id,
                        check_id,
                        plugin_id,
                        expert_id,
                        expert_label,
                        expert_version,
                        kind,
                        title,
                        summary,
                        preview_file_path,
                        actions,
                    },
                )
                .map_err(map_err)?;
                json!({ "confirmation": record })
            }
            "experts.confirmations.list" => {
                let sid = require_str(&params, "sessionId")?;
                let statuses = match params.get("statuses").filter(|v| !v.is_null()) {
                    Some(raw) => {
                        let arr = raw.as_array().ok_or_else(|| {
                            rpc_err(
                                1002,
                                "statuses must be an array of strings",
                                "INVALID_ARGUMENT",
                            )
                        })?;
                        let mut parsed = Vec::with_capacity(arr.len());
                        for item in arr {
                            let s = item.as_str().ok_or_else(|| {
                                rpc_err(
                                    1002,
                                    "statuses must be an array of strings",
                                    "INVALID_ARGUMENT",
                                )
                            })?;
                            parsed.push(s.to_string());
                        }
                        Some(parsed)
                    }
                    None => None,
                };
                let list = session_experts::list_confirmations(&st.db, sid, statuses.as_deref())
                    .map_err(map_err)?;
                json!({ "confirmations": list })
            }
            "experts.confirmations.resolve" => {
                let cid = require_str(&params, "confirmationId")?;
                let sid = require_str(&params, "sessionId")?;
                let action_id = require_str(&params, "actionId")?;
                let note = params.get("note").and_then(Value::as_str);
                let record =
                    session_experts::resolve_confirmation(&st.db, cid, sid, action_id, note)
                        .map_err(map_err)?;
                json!({ "confirmation": record })
            }
            "experts.confirmations.cancel" => {
                let sid = require_str(&params, "sessionId")?;
                let cancelled = session_experts::cancel_confirmations_for_session(&st.db, sid)
                    .map_err(map_err)?;
                json!({ "cancelled": cancelled })
            }

            // ---- Exclusive Host Task Slot (`None | Plan | Goal`) -----------
            "task.get" => {
                let sid = require_str(&params, "sessionId")?;
                let task = task_slot::read_slot(st.db.conn(), sid).map_err(map_err)?;
                json!({
                    "task": task,
                    "goalDefaults": {
                        "maxRounds": task_slot::GOAL_DEFAULT_MAX_ROUNDS,
                        "blockedAfterConsecutiveRounds": task_slot::GOAL_BLOCKED_AFTER_CONSECUTIVE_ROUNDS,
                    }
                })
            }
            "task.enterPlan" => {
                let sid = require_str(&params, "sessionId")?;
                let file_path = params.get("filePath").and_then(Value::as_str);
                let task = task_slot::enter_plan(&st.db, sid, file_path).map_err(map_err)?;
                notify_events.push(("task.changed", json!({ "sessionId": sid, "task": task })));
                json!({ "ok": true, "task": task })
            }
            "task.exitPlan" => {
                let sid = require_str(&params, "sessionId")?;
                let task = task_slot::exit_plan_keep_file(&st.db, sid).map_err(map_err)?;
                notify_events.push(("task.changed", json!({ "sessionId": sid, "task": task })));
                notify_events.push((
                    "plans.changed",
                    json!({ "sessionId": sid, "state": "inactive" }),
                ));
                json!({ "ok": true, "task": task })
            }
            "task.startGoal" => {
                let sid = require_str(&params, "sessionId")?;
                let objective = require_str(&params, "objective")?.to_string();
                let acceptance = params
                    .get("acceptance")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let max_turns = params.get("maxTurns").and_then(Value::as_i64);
                let (task, goal) =
                    task_slot::start_goal(&st.db, sid, objective, acceptance, max_turns)
                        .map_err(map_err)?;
                notify_events.push(("task.changed", json!({ "sessionId": sid, "task": task })));
                notify_events.push((
                    "goals.changed",
                    json!({ "sessionId": sid, "goal": goal.wire() }),
                ));
                json!({ "ok": true, "task": task, "goal": goal.wire() })
            }
            _ => {
                return Err(rpc_err(
                    -32601,
                    format!("method not found: {method}"),
                    "NOT_FOUND",
                ))
            }
        }
    };
    for (event_name, payload) in notify_events {
        emit_notification(tx, event_name, payload).await;
    }
    Ok(response)
}

pub(super) fn plan_file_modified_response(
    resolution: &crate::plans::PlanResolution,
) -> Option<Value> {
    let detail = resolution.file_modified.as_ref()?;
    Some(json!({
        "ok": false,
        "errorCode": "PLAN_FILE_MODIFIED",
        "proposal": resolution.proposal,
        "state": "awaiting_approval",
        "fileModified": detail,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::handle_request;

    #[tokio::test]
    async fn rpc_state_files_spawn_blocking_project_remove_cleanup_and_lan_precondition() {
        let dir = tempfile::tempdir().unwrap();
        let project_dir = dir.path().join("proj");
        std::fs::create_dir_all(&project_dir).unwrap();
        let project_path = project_dir.to_string_lossy().to_string();

        let mut app = AppState::open(&dir.path().join("data")).unwrap();
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));

        let created = handle_request(
            state.clone(),
            "session.create",
            json!({
                "title": "Expert RPC",
                "projectPath": project_path,
                "mode": "agent",
                "providerId": "p1",
                "modelId": "m1",
                "expert": {
                    "pluginId": "acme.rust",
                    "expertId": "rust-reviewer",
                    "boundVersion": "1.0.0"
                }
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let sid = created["session"]["id"].as_str().unwrap().to_string();

        // LAN bare model precondition must reject Expert-bound sessions with CONFLICT (1008).
        let err = handle_request(
            state.clone(),
            "session.configure",
            json!({
                "id": sid,
                "mode": "agent",
                "providerId": "p2",
                "modelId": "m2",
                "expectedAgentModel": {
                    "projectPath": created["session"]["projectPath"],
                    "providerId": "p1",
                    "modelId": "m1"
                }
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1008);

        // File state RPCs run via spawn_blocking after releasing AppState mutex.
        handle_request(
            state.clone(),
            "experts.state.writeFile",
            json!({ "sessionId": sid, "name": "notes.md", "content": "hello world" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let read = handle_request(
            state.clone(),
            "experts.state.readFile",
            json!({ "sessionId": sid, "name": "notes.md" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(read["content"], json!("hello world"));

        // projects.remove must clean up orphaned session-experts state directory too.
        let state_root = {
            let st = state.lock().await;
            session_experts::session_root_dir(st.db.data_dir(), &sid).unwrap()
        };
        assert!(state_root.exists());
        handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": project_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(!state_root.exists());
    }

    #[tokio::test]
    async fn goals_rpc_enforces_exclusive_slot_defaults_budget_and_emits_task_changed() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let s = crate::sessions::create_session(
            &app.db,
            Some("GoalRPC".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        task_slot::enter_plan(&app.db, &s.id, Some(".pi/plan/block.md")).unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, mut rx) = mpsc::unbounded_channel();

        // goals.start rejected while Plan is active.
        let err = handle_request(
            state.clone(),
            "goals.start",
            json!({ "sessionId": s.id, "objective": "Blocked" }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1009);

        // Exit Plan, then start Goal without budget -> defaults to 256 rounds and emits task.changed.
        handle_request(
            state.clone(),
            "task.exitPlan",
            json!({ "sessionId": s.id }),
            tx.clone(),
        )
        .await
        .unwrap();
        while rx.try_recv().is_ok() {}

        let started = handle_request(
            state.clone(),
            "goals.start",
            json!({ "sessionId": s.id, "objective": "Ship it" }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            started["goal"]["maxTurns"],
            json!(task_slot::GOAL_DEFAULT_MAX_ROUNDS)
        );
        let mut saw_task_changed = false;
        while let Ok(raw) = rx.try_recv() {
            if raw.contains("\"method\":\"task.changed\"") {
                saw_task_changed = true;
            }
        }
        assert!(saw_task_changed, "goals.start must emit task.changed");

        // Pause Goal, then verify goals.start STILL rejects overwriting a paused Goal!
        let rev = started["goal"]["revision"].as_i64().unwrap();
        handle_request(
            state.clone(),
            "goals.setStatus",
            json!({ "sessionId": s.id, "status": "paused", "expectedRevision": rev }),
            tx.clone(),
        )
        .await
        .unwrap();
        let err = handle_request(
            state.clone(),
            "goals.start",
            json!({ "sessionId": s.id, "objective": "Overwrite paused" }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, 1009);

        // Clear Goal -> releases slot and emits task.changed.
        while rx.try_recv().is_ok() {}
        handle_request(
            state.clone(),
            "goals.clear",
            json!({ "sessionId": s.id }),
            tx.clone(),
        )
        .await
        .unwrap();
        let mut saw_clear_task = false;
        while let Ok(raw) = rx.try_recv() {
            if raw.contains("\"method\":\"task.changed\"") {
                saw_clear_task = true;
            }
        }
        assert!(saw_clear_task, "goals.clear must emit task.changed");
    }

    #[test]
    fn build_plugin_execute_payload_forwards_expert_role_only_when_present() {
        let mut params: ToolsExecuteParams = serde_json::from_value(json!({
            "sessionId": "s1",
            "turnId": "t1",
            "toolCallId": "tc1",
            "toolName": "expert_acme_rust_lint",
            "args": { "path": "src/lib.rs" },
            "mode": "agent"
        }))
        .unwrap();
        let without = build_plugin_execute_payload("exec-1", &params, "agent");
        assert!(without.get("expertRole").is_none());
        assert!(without.get("backgroundSubagent").is_none());
        assert!(without.get("backgroundDelegationId").is_none());

        params.expert_role = Some("auditor".to_string());
        params.background_subagent = true;
        params.background_delegation_id = Some("delegate-1".to_string());
        let with = build_plugin_execute_payload("exec-2", &params, "agent");
        assert_eq!(with["expertRole"], json!("auditor"));
        assert_eq!(with["backgroundSubagent"], json!(true));
        assert_eq!(with["backgroundDelegationId"], json!("delegate-1"));
    }

    #[tokio::test]
    async fn task_slot_occupied_rpc_code_is_consistent_across_modes_task_goals_and_plans() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let s = crate::sessions::create_session(
            &app.db,
            Some("slot-consistency".to_string()),
            None,
            None,
            None,
            Some(ws.to_string_lossy().to_string()),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();

        handle_request(
            state.clone(),
            "task.startGoal",
            json!({
                "sessionId": s.id,
                "objective": "Hold slot",
                "acceptance": "Verify consistent RPC numeric code",
            }),
            tx.clone(),
        )
        .await
        .unwrap();

        let goal_def = json!({
            "id": "goal",
            "name": "Goal",
            "permission": "agent",
            "stages": [{ "id": "work", "permission": "agent", "prompt": "Work" }]
        });
        let modes_err = handle_request(
            state.clone(),
            "modes.startGoal",
            json!({
                "sessionId": s.id,
                "turnId": "other-turn",
                "input": "competing goal",
                "modeSnapshot": goal_def,
            }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        let task_err = handle_request(
            state.clone(),
            "task.enterPlan",
            json!({ "sessionId": s.id }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        let goals_err = handle_request(
            state.clone(),
            "goals.start",
            json!({ "sessionId": s.id, "objective": "competing goal" }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        let turn = handle_request(
            state.clone(),
            "session.beginTurn",
            json!({ "sessionId": s.id, "providerId": "p", "modelId": "m" }),
            tx.clone(),
        )
        .await
        .unwrap();
        let plans_err = handle_request(
            state.clone(),
            "plans.enter",
            json!({
                "sessionId": s.id,
                "turnId": turn["turnId"],
                "toolCallId": "tc-enter-plan",
                "kind": "plan",
            }),
            tx.clone(),
        )
        .await
        .unwrap_err();

        for err in [&modes_err, &task_err, &goals_err, &plans_err] {
            assert_eq!(err.code, task_slot::TASK_SLOT_OCCUPIED_RPC_CODE);
            assert_eq!(
                err.data
                    .as_ref()
                    .and_then(|d| d.get("errorCode"))
                    .and_then(Value::as_str),
                Some(task_slot::TASK_SLOT_OCCUPIED_CODE)
            );
        }
    }
}
