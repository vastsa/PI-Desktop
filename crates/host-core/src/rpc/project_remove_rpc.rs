//! `projects.remove` RPC handler.
//!
//! Removing a single project path keeps the historical `#1358` contract: if it
//! belongs to a multi-folder project group, only that root is detached and the
//! next root becomes primary. When the caller explicitly requests
//! `deleteGroup: true` (as the Settings Projects workbench does for a grouped
//! project entry), every root of the group is preflighted atomically before any
//! state is mutated and then removed together with the group record.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{drop_session_side_data, rpc_err, JsonRpcError};
use crate::sessions;
use crate::state::AppState;

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let raw_path = params
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
    let delete_group = params
        .get("deleteGroup")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let st = state.lock().await;
    let primary_path = st
        .db
        .stored_project_path(raw_path)
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
    let group = st
        .db
        .stored_project_group_for_path(&primary_path)
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;

    let mut target_paths = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut push_target = |candidate: String| {
        if seen_paths.insert(candidate.clone()) {
            target_paths.push(candidate);
        }
    };
    push_target(primary_path.clone());
    if delete_group {
        if let Some(ref stored_group) = group {
            for root in &stored_group.roots {
                let resolved = st
                    .db
                    .stored_project_path(&root.path)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .unwrap_or_else(|| root.path.clone());
                push_target(resolved);
            }
        }
    }

    // Preflight every targeted root before mutating group membership, tasks,
    // sessions, or project rows so a busy root never leaves a partial delete.
    for target in &target_paths {
        if crate::scheduled::project::has_running_tasks(&st.db, target)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        {
            return Err(rpc_err(
                1008,
                "project has running scheduled tasks",
                "CONFLICT",
            ));
        }
        let active_session_ids = st
            .db
            .active_project_session_ids(target)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        // A running turn still owns its session's tools and working directory
        // and is still writing to that session's transcript, so bulk delete
        // waits until every live attached session is idle.
        for id in &active_session_ids {
            if sessions::session_has_running_turn(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            {
                return Err(rpc_err(1008, "project has running sessions", "CONFLICT"));
            }
        }
    }

    let mut all_session_ids = Vec::new();
    let mut seen_sessions = HashSet::new();
    for target in &target_paths {
        for id in st
            .db
            .project_session_ids(target)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        {
            if seen_sessions.insert(id.clone()) {
                all_session_ids.push(id);
            }
        }
    }

    let mut group_deleted = false;
    if let Some(stored_group) = group {
        if delete_group || stored_group.roots.len() <= 1 {
            st.db
                .delete_project_group_record(&stored_group.id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            group_deleted = true;
        } else {
            st.db
                .remove_project_from_group(&stored_group.id, &primary_path)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        }
    }

    for target in &target_paths {
        crate::scheduled::project::pause(&st.db, target)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    }

    let mut sessions_removed = 0;
    for id in &all_session_ids {
        if sessions::delete_session(&st.db, id)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        {
            drop_session_side_data(&st, id);
            sessions_removed += 1;
        }
    }

    let mut removed = group_deleted;
    for target in &target_paths {
        if st
            .db
            .delete_project(target)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        {
            removed = true;
        }
        st.db
            .delete_project_memory(target)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    }

    Ok(json!({
        "removed": removed,
        "sessionsRemoved": sessions_removed,
        "removedPaths": target_paths,
    }))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::Arc;

    use serde_json::json;
    use tokio::sync::{mpsc, Mutex};

    use crate::rpc::handle_request;
    use crate::sessions;
    use crate::state::AppState;

    #[tokio::test]
    async fn projects_remove_delete_group_removes_all_roots_and_sessions() {
        let data_dir = tempfile::tempdir().unwrap();
        let primary_dir = data_dir.path().join("primary");
        let extra_dir = data_dir.path().join("extra");
        fs::create_dir_all(&primary_dir).unwrap();
        fs::create_dir_all(&extra_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let primary_path = primary_dir.to_string_lossy().to_string();
        let extra_path = extra_dir.to_string_lossy().to_string();
        app_state
            .db
            .create_project_group("Grouped", &[primary_path.clone(), extra_path.clone()])
            .unwrap();
        sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(primary_path.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(extra_path.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));

        let result = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": primary_path, "deleteGroup": true }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect("deleteGroup removes the whole multi-folder group");
        assert_eq!(result["removed"], json!(true));
        assert_eq!(result["sessionsRemoved"], json!(2));
        assert_eq!(result["removedPaths"].as_array().unwrap().len(), 2);

        let groups = handle_request(
            state.clone(),
            "project.groups.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(groups["groups"].as_array().unwrap().is_empty());

        let listed = handle_request(
            state,
            "session.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(listed["sessions"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn projects_remove_delete_group_refuses_atomically_when_secondary_root_is_busy() {
        let data_dir = tempfile::tempdir().unwrap();
        let primary_dir = data_dir.path().join("primary");
        let extra_dir = data_dir.path().join("extra");
        fs::create_dir_all(&primary_dir).unwrap();
        fs::create_dir_all(&extra_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let primary_path = primary_dir.to_string_lossy().to_string();
        let extra_path = extra_dir.to_string_lossy().to_string();
        app_state
            .db
            .create_project_group("Grouped", &[primary_path.clone(), extra_path.clone()])
            .unwrap();
        let secondary_session = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(extra_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let state = Arc::new(Mutex::new(app_state));

        handle_request(
            state.clone(),
            "session.beginTurn",
            json!({ "sessionId": secondary_session }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();

        let err = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": primary_path, "deleteGroup": true }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect_err("running session on secondary root must block group delete");
        assert_eq!(err.code, 1008);
        assert_eq!(
            err.data.as_ref().and_then(|data| data.get("errorCode")),
            Some(&json!("CONFLICT"))
        );

        let groups = handle_request(
            state,
            "project.groups.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(groups["groups"].as_array().unwrap().len(), 1);
        assert_eq!(groups["groups"][0]["roots"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn projects_remove_ignores_stale_running_turn_on_soft_deleted_session() {
        let data_dir = tempfile::tempdir().unwrap();
        let project_dir = data_dir.path().join("alpha");
        fs::create_dir_all(&project_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let project_path = project_dir.to_string_lossy().to_string();
        let session_id = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(project_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let state = Arc::new(Mutex::new(app_state));

        handle_request(
            state.clone(),
            "session.beginTurn",
            json!({ "sessionId": session_id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        {
            let guard = state.lock().await;
            guard
                .db
                .conn()
                .execute(
                    "UPDATE sessions SET deleted_at = 1 WHERE id = ?1",
                    rusqlite::params![session_id],
                )
                .unwrap();
        }

        let removed = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": project_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect("soft-deleted session must not block project removal");
        assert_eq!(removed["removed"], json!(true));
        assert_eq!(removed["sessionsRemoved"], json!(1));
    }
}
