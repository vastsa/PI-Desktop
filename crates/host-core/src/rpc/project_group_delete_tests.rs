//! `projects.remove` with `deleteGroup: true` must roll back as one unit when
//! a later root fails after earlier ones were already written (#2741): the
//! test drives the real RPC handler (the Settings flow), injects a failure on
//! the second root only, verifies both roots, their sessions and the group
//! survive, and that a retry from the original roots then succeeds.
use super::*;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

async fn rpc(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

#[tokio::test]
async fn group_delete_rolls_back_when_a_later_root_fails_after_an_earlier_one_wrote() {
    let dir = tempfile::tempdir().unwrap();
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let state = Arc::new(Mutex::new(st));

    let group = rpc(
        &state,
        "project.group.create",
        json!({
            "name": "Group",
            "folders": [a.path().to_string_lossy(), b.path().to_string_lossy()]
        }),
    )
    .await
    .unwrap()["group"]
        .clone();
    let roots: Vec<String> = group["roots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|root| root["path"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(roots.len(), 2);
    let (root_a, root_b) = (&roots[0], &roots[1]);
    let group_id = group["id"].as_str().unwrap().to_string();

    // One live session per root, attached through the projects table.
    {
        let st = state.lock().await;
        for (id, root) in [("sess-a", root_a), ("sess-b", root_b)] {
            st.db
                .conn()
                .execute(
                    "INSERT INTO sessions(id, project_id, created_at, updated_at)
                     SELECT ?1, p.id, 1, 1 FROM projects p WHERE p.path = ?2",
                    rusqlite::params![id, root],
                )
                .unwrap();
        }
    }

    // Fail only the second root's session delete. The group record and the
    // first root's writes are already in the transaction by then, so a
    // non-atomic implementation would leave the group half-deleted.
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute_batch(&format!(
                "CREATE TRIGGER fail_second_root BEFORE DELETE ON sessions
                 WHEN (SELECT p.path FROM projects p WHERE p.id = OLD.project_id) = '{root_b}'
                 BEGIN SELECT RAISE(ABORT, 'second root failed'); END;"
            ))
            .unwrap();
    }

    let failed = rpc(
        &state,
        "projects.remove",
        json!({"path": root_a, "deleteGroup": true}),
    )
    .await
    .unwrap_err();
    assert_eq!(failed.code, 1000);

    // Everything survives: both roots, both sessions and the group record
    // with both roots still attached.
    {
        let st = state.lock().await;
        for root in [root_a, root_b] {
            assert!(
                st.db
                    .conn()
                    .query_row(
                        "SELECT 1 FROM projects WHERE path = ?1",
                        rusqlite::params![root],
                        |_| Ok(()),
                    )
                    .is_ok(),
                "{root}"
            );
        }
        for id in ["sess-a", "sess-b"] {
            assert!(
                st.db
                    .conn()
                    .query_row(
                        "SELECT 1 FROM sessions WHERE id = ?1",
                        rusqlite::params![id],
                        |_| Ok(()),
                    )
                    .is_ok(),
                "{id}"
            );
        }
        let group = st.db.project_group_for_path(root_a).unwrap().unwrap();
        assert_eq!(group.id, group_id);
        assert_eq!(group.roots.len(), 2);
        let _ = st.db.conn().execute_batch("DROP TRIGGER fail_second_root;");
    }

    // The retry runs from the original roots and now succeeds as one unit.
    let retried = rpc(
        &state,
        "projects.remove",
        json!({"path": root_a, "deleteGroup": true}),
    )
    .await
    .unwrap();
    assert_eq!(retried["removed"], true);
    assert_eq!(retried["sessionsRemoved"], 2);

    {
        let st = state.lock().await;
        for root in [root_a, root_b] {
            assert!(
                st.db
                    .conn()
                    .query_row(
                        "SELECT 1 FROM projects WHERE path = ?1",
                        rusqlite::params![root],
                        |_| Ok(()),
                    )
                    .is_err(),
                "{root}"
            );
        }
        for id in ["sess-a", "sess-b"] {
            assert!(
                st.db
                    .conn()
                    .query_row(
                        "SELECT 1 FROM sessions WHERE id = ?1",
                        rusqlite::params![id],
                        |_| Ok(()),
                    )
                    .is_err(),
                "{id}"
            );
        }
        assert!(st.db.project_group_for_path(root_a).unwrap().is_none());
    }
}
