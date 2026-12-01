use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{check_request_authorization, plugin_err, rpc_err, send_notification, JsonRpcError};
use crate::plugins::{progress, CancelToken, InstallObserver, InstallPhase, InstallProgress};
use crate::state::AppState;

pub(super) async fn install(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value, JsonRpcError> {
    let owner = Arc::as_ptr(&state) as usize;
    let mut st = state.lock_owned().await;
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

    let cancel = CancelToken::default();
    let active = progress::arm_active_cancel(owner, &id, &cancel);
    let result = tokio::task::spawn_blocking(move || {
        let _active = active;
        let mut observer = RpcInstallObserver {
            tx,
            cancel,
            last: None,
            last_phase: None,
        };
        st.plugins.install_from_market_observed(
            &id,
            version.as_deref(),
            enable,
            auto_update,
            granted,
            &mut observer,
        )
    })
    .await
    .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
    .map_err(plugin_err)?;
    Ok(json!({ "result": result }))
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
        send_notification(
            &self.tx,
            "plugin.installProgress",
            json!({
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
            }),
        );
    }

    fn cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    fn begin_install(&self) -> bool {
        self.cancel.begin_install()
    }
}
