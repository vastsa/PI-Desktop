use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;
use tokio::time::{timeout_at, Instant as AsyncInstant};

use super::{
    check_request_authorization, plugin_err, request_timeout_error, rpc_err, send_notification,
    JsonRpcError,
};
use crate::plugins::{
    progress, CancelToken, InstallObserver, InstallPhase, InstallProgress, InstallStop,
};
use crate::state::AppState;

pub(super) async fn install(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
    budget_ms: u64,
) -> Result<Value, JsonRpcError> {
    let deadline = AsyncInstant::now() + Duration::from_millis(budget_ms);
    let owner = Arc::as_ptr(&state) as usize;
    let mut st = timeout_at(deadline, state.lock_owned())
        .await
        .map_err(|_| request_timeout_error(budget_ms))?;
    check_request_authorization(&st)?;
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?
        .to_owned();
    let version = params
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let enable = params
        .get("enable")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let auto_update = params
        .get("autoUpdate")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let granted = params
        .get("grantedPermissions")
        .cloned()
        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok());

    let cancel = CancelToken::with_deadline(deadline.into_std());
    let active = progress::arm_active_cancel(owner, &id, &cancel);
    let worker_cancel = cancel.clone();
    let worker = tokio::task::spawn_blocking(move || {
        let _active = active;
        let mut observer = RpcInstallObserver {
            tx,
            cancel: worker_cancel,
            last: None,
            last_phase: None,
        };
        let result = st.plugins.install_from_market_observed(
            &id,
            version.as_deref(),
            enable,
            auto_update,
            granted,
            &mut observer,
        );
        observer
            .finish()
            .map_or(result, |reason| Err(reason.into()))
    });
    let result = await_install(worker, &cancel, deadline, budget_ms).await?;
    Ok(json!({ "result": result }))
}

async fn await_install<T>(
    mut worker: JoinHandle<anyhow::Result<T>>,
    cancel: &CancelToken,
    deadline: AsyncInstant,
    budget_ms: u64,
) -> Result<T, JsonRpcError> {
    let result = match timeout_at(deadline, &mut worker).await {
        Ok(result) => result,
        Err(_) => {
            if let Some(reason) = cancel.reply_if_stopped() {
                // An unstarted worker can be removed from the queue. A running
                // worker observes the same stop before it can write the plugin.
                worker.abort();
                return Err(install_error(reason.into(), budget_ms));
            }
            worker.await
        }
    };
    result
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
        .map_err(|error| install_error(error, budget_ms))
}

fn install_error(error: anyhow::Error, budget_ms: u64) -> JsonRpcError {
    if error.downcast_ref() == Some(&InstallStop::Deadline) {
        request_timeout_error(budget_ms)
    } else {
        plugin_err(error)
    }
}

pub(super) async fn cancel(
    state: &Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let owner = Arc::as_ptr(state) as usize;
    let id = params.get("id").and_then(Value::as_str);
    let state_lock = state.lock();
    tokio::pin!(state_lock);
    let cancelled = loop {
        // An install queued ahead of us can register while acquiring state.
        // Subscribe before looking up the token so we cannot miss that handoff.
        let registered = progress::install_registered();
        if let Some(cancelled) = progress::cancel_active_install(owner, id) {
            break cancelled;
        }
        tokio::select! {
            _ = registered => {}
            st = &mut state_lock => {
                check_request_authorization(&st)?;
                break false;
            }
        }
    };
    let id = id.ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
    Ok(json!({ "cancelled": cancelled, "id": id }))
}

/// Reports progress to the renderer. Phase changes and terminal reports
/// bypass throttling so the dialog sees each transition.
struct RpcInstallObserver {
    tx: mpsc::UnboundedSender<String>,
    cancel: CancelToken,
    last: Option<Instant>,
    last_phase: Option<InstallPhase>,
}

impl InstallObserver for RpcInstallObserver {
    fn progress(&mut self, event: InstallProgress) {
        const MIN_INTERVAL: Duration = Duration::from_millis(200);
        let phase_changed = self.last_phase != Some(event.phase);
        let terminal = event.error.is_some();
        let due = self
            .last
            .map(|at| at.elapsed() >= MIN_INTERVAL)
            .unwrap_or(true);
        if !phase_changed && !terminal && !due {
            return;
        }
        self.last = Some(Instant::now());
        self.last_phase = Some(event.phase);
        let tried: Vec<Value> = event
            .tried
            .iter()
            .map(|mirror| {
                json!({
                    "source": mirror.source,
                    "url": mirror.url,
                    "error": mirror.error,
                })
            })
            .collect();
        let payload = json!({
            "pluginId": event.plugin_id,
            "version": event.version,
            "phase": event.phase.as_str(),
            "source": event.source,
            "attempt": event.attempt,
            "attempts": event.attempts,
            "receivedBytes": event.received_bytes,
            "totalBytes": event.total_bytes,
            "tried": tried,
            "error": event.error,
        });
        self.cancel.report_if_attached(|| {
            send_notification(&self.tx, "plugin.installProgress", payload);
        });
    }

    fn stop_reason(&self) -> Option<InstallStop> {
        self.cancel.stop_reason()
    }

    fn finish(&self) -> Option<InstallStop> {
        self.cancel.close()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn a_committed_install_waits_for_the_worker_after_the_deadline() {
        let deadline = AsyncInstant::now();
        let cancel = CancelToken::default();
        assert_eq!(cancel.close(), None);
        let (release, gate) = oneshot::channel();
        let worker = tokio::task::spawn_blocking(move || {
            gate.blocking_recv().unwrap();
            Ok("installed")
        });
        let install = await_install(worker, &cancel, deadline, 0);
        tokio::pin!(install);
        tokio::select! {
            result = &mut install => panic!("reply before the write finished: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
        }
        release.send(()).unwrap();
        assert_eq!(install.await.unwrap(), "installed");
    }
}
