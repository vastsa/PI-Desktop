//! `session.get` transcript-window paging through the real RPC entry point:
//! a rewrite between pages answers `SESSION_HISTORY_CHANGED` so the sidecar
//! can restart paging from the tail (#3111).

use std::fs;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::handle_request;
use crate::state::AppState;
use crate::{sessions, transcripts};

struct Harness {
    _dir: tempfile::TempDir,
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    session_id: String,
}

impl Harness {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_path_buf();
        let project = data_dir.join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(&data_dir).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Restore".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let (tx, _rx) = mpsc::unbounded_channel();
        Self {
            _dir: dir,
            state: Arc::new(Mutex::new(app_state)),
            tx,
            session_id: session.id,
        }
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
        handle_request(self.state.clone(), method, params, self.tx.clone())
            .await
            .map_err(|error| serde_json::to_value(error).unwrap())
    }
}

fn message(id: &str, text: &str) -> sessions::UiMessage {
    serde_json::from_value(json!({
        "id": id, "role": "user", "content": text, "createdAt": "2026-12-23T00:00:00Z"
    }))
    .unwrap()
}

#[tokio::test]
async fn a_stale_window_revision_answers_session_history_changed() {
    let h = Harness::new();
    {
        let state = h.state.lock().await;
        for index in 0..40 {
            let row = message(&format!("m{index}"), "page filler");
            sessions::append_message(&state.db, &h.session_id, &row, None).unwrap();
        }
    }
    let tail = h
        .call(
            "session.get",
            json!({ "id": h.session_id, "messageLimit": 32, "messageRevision": null }),
        )
        .await
        .unwrap();
    let revision = tail["session"]["messageRevision"]
        .as_str()
        .unwrap()
        .to_owned();
    let start = tail["session"]["messageStart"].as_i64().unwrap();

    // A settled delegation snapshot rewrites a non-tail row between pages.
    {
        let state = h.state.lock().await;
        let (record, _) = sessions::ui_to_record(&message("m0", "settled"));
        transcripts::update_message(state.db.data_dir(), &h.session_id, &record).unwrap();
    }

    let error = h
        .call(
            "session.get",
            json!({
                "id": h.session_id, "messageLimit": 32,
                "messageRevision": revision, "messageBefore": start
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(error["data"]["errorCode"], "SESSION_HISTORY_CHANGED");
}
