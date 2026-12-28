use super::*;
use std::collections::HashMap;
use tokio::sync::watch;
use uuid::Uuid;

type Key = (String, String, Uuid);

#[derive(Default)]
pub(crate) struct Admissions {
    active: HashMap<Key, Option<watch::Sender<bool>>>,
    early: HashMap<Key, Instant>,
}

impl Admissions {
    pub(super) fn register(&mut self, key: &mut Option<Key>) -> Option<watch::Receiver<bool>> {
        if key.as_ref().is_some_and(|id| self.active.contains_key(id)) {
            *key = None;
            return Some(watch::channel(true).1);
        }
        let key = key.as_ref()?;
        let skipped = self
            .early
            .remove(key)
            .is_some_and(|at| at.elapsed().as_secs() < 60);
        let (sender, receiver) = watch::channel(skipped);
        self.active.insert(key.clone(), Some(sender));
        Some(receiver)
    }

    pub(super) fn claim(&mut self, key: &Option<Key>) -> bool {
        let Some(key) = key else {
            return true;
        };
        self.active
            .get_mut(key)
            .and_then(Option::take)
            .is_some_and(|sender| !*sender.borrow())
    }

    pub(super) fn finish(&mut self, key: Option<Key>) {
        if let Some(key) = key {
            self.active.remove(&key);
        }
    }

    fn invalidate(&mut self, key: Key) -> bool {
        if let Some(entry) = self.active.get(&key) {
            let Some(sender) = entry else {
                return false;
            };
            sender.send_replace(true);
            return true;
        }
        self.early.retain(|_, at| at.elapsed().as_secs() < 60);
        if self.early.len() < 1024 {
            self.early.insert(key, Instant::now());
        }
        false
    }
}

#[test]
fn admission_skip_and_dispatch_are_exclusive_per_invocation() {
    let mut admissions = Admissions::default();
    for race in ["early", "awaiting", "started"] {
        let key = (
            "session".to_owned(),
            "reused-call".to_owned(),
            Uuid::new_v4(),
        );
        if race == "early" {
            assert!(!admissions.invalidate(key.clone()));
        }
        let mut identity = Some(key.clone());
        let receiver = admissions.register(&mut identity);
        let mut duplicate = identity.clone();
        assert!(tool_cancellation_requested(
            &admissions.register(&mut duplicate)
        ));
        assert!(duplicate.is_none());
        if race == "awaiting" {
            assert!(admissions.invalidate(key.clone()));
        }
        assert_eq!(tool_cancellation_requested(&receiver), race != "started");
        assert_eq!(admissions.claim(&identity), race == "started");
        assert!(!admissions.invalidate(key));
        assert!(!admissions.claim(&identity));
        admissions.finish(identity);
        assert!(admissions.active.is_empty() && admissions.early.is_empty());
    }
}

pub(super) fn key(params: &Value, call: &ToolsExecuteParams) -> Option<Key> {
    let id = Uuid::parse_str(params.get("admissionId")?.as_str()?).ok()?;
    Some((call.session_id.clone(), call.tool_call_id.clone(), id))
}

pub(super) async fn skip(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let field = |name: &str| {
        params
            .get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 1024)
            .ok_or_else(|| rpc_err(1002, format!("Invalid {name}"), "INVALID_PARAMS"))
    };
    let id = Uuid::parse_str(field("admissionId")?)
        .map_err(|_| rpc_err(1002, "Invalid admissionId", "INVALID_PARAMS"))?;
    let key = (
        field("sessionId")?.to_owned(),
        field("toolCallId")?.to_owned(),
        id,
    );
    let found = state.lock().await.tool_admissions.invalidate(key);
    Ok(json!({ "found": found }))
}

pub(super) fn skipped(call: &ToolsExecuteParams, started: Instant) -> Value {
    json!({"toolCallId": call.tool_call_id, "ok": false, "isError": true,
        "errorCode": "TOOL_SKIPPED", "durationMs": started.elapsed().as_millis() as u64,
        "content": { "code": "TOOL_SKIPPED", "error": "Skipped because new user input is waiting." }})
}

pub(super) async fn abort(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(|value| value.as_str())
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let tool_call_id = params
        .get("toolCallId")
        .and_then(|value| value.as_str())
        .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
    let tool_name = params.get("toolName").and_then(Value::as_str);
    let mut st = state.lock().await;
    let permission_found = st.cancel_pending_permission(session_id, tool_call_id);
    let (cancellation_found, queued) = match tool_name {
        Some("Bash" | "GenerateImages") => st.abort_or_queue_bash(session_id, tool_call_id),
        Some(name) => st.abort_or_queue_tool(session_id, tool_call_id, name),
        None => {
            let active_tool = st.abort_active_tool(session_id, tool_call_id);
            if active_tool {
                (true, false)
            } else {
                st.abort_or_queue_bash(session_id, tool_call_id)
            }
        }
    };
    let remote = match sessions::session_summary(&st.db, session_id)
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
    {
        Some(_) => remote_tools::session_remote_workspace(&st, session_id)?.is_some(),
        None => false,
    };
    if remote {
        send_notification(
            &tx,
            "tools.remoteAbort",
            json!({ "sessionId": session_id, "toolCallId": tool_call_id }),
        );
    }
    let found = cancellation_found || permission_found;
    Ok(json!({
        "ok": true,
        "found": found,
        "queued": queued,
        "aborted": found || queued
    }))
}
