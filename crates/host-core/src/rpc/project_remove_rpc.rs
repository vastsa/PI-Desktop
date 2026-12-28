//! `projects.remove` RPC handler.
//!
//! Removing a single project path keeps the historical `#1358` contract: if it
//! belongs to a multi-folder project group, only that root is detached and the
//! next root becomes primary. When the caller explicitly requests
//! `deleteGroup: true` (as the Settings Projects workbench does for a grouped
//! project entry), the primary and exclusive secondary roots are removed
//! together with the group record. Other groups retain their shared roots.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{drop_session_side_data, project_group_rpc::group_error, rpc_err, JsonRpcError};
use crate::db::{
    canonical_project_path, project_path_key, Database, ProjectFolderOwnerConflict,
    ProjectPrimaryConflict,
};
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
    let mut st = state.lock().await;
    let primary_path = st
        .db
        .stored_project_path(raw_path)
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
    let groups = st
        .db
        .list_project_groups()
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    let canonical = canonical_project_path(&primary_path).unwrap_or_else(|| primary_path.clone());
    let canonical_key = project_path_key(&canonical);
    let group = Database::primary_or_unique_member_group(&groups, &canonical)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
    let owned_here =
        group.is_some_and(|group| project_path_key(&group.primary_path) == canonical_key);
    // Retrying a delete whose project record is already gone must not detach the
    // folder from the project that still registers it as an additional root.
    let project_row_exists = st
        .db
        .project_id_at_path(&primary_path)
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        .is_some();
    if group.is_some() && !owned_here && !project_row_exists {
        return Ok(json!({ "removed": false, "sessionsRemoved": 0, "removedPaths": [] }));
    }
    let could_delete = owned_here || (group.is_some() && !delete_group);
    if !could_delete
        && groups.iter().any(|group| {
            group
                .roots
                .iter()
                .any(|root| project_path_key(&root.path) == canonical_key)
        })
    {
        return Err(JsonRpcError {
            code: 1008,
            message: "remove the shared folder from its project groups first".into(),
            data: Some(json!({ "errorCode": "CONFLICT", "reason": "SHARED_ROOT" })),
        });
    }

    let group = group.filter(|group| !group.legacy);
    let mut target_paths = Vec::new();
    let mut seen_keys = HashSet::new();
    let mut push_target = |candidate: String| -> Result<(), JsonRpcError> {
        // The stored spelling owns the project row: an alias must never queue
        // first and leave the real project row and its sessions behind.
        let stored = st
            .db
            .stored_project_path(&candidate)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            .unwrap_or(candidate);
        if seen_keys.insert(project_path_key(&stored)) {
            target_paths.push(stored);
        }
        Ok(())
    };
    push_target(primary_path.clone())?;
    if delete_group {
        if let Some(stored_group) = group {
            let other_roots: HashSet<String> = groups
                .iter()
                .filter(|group| !group.legacy && group.id != stored_group.id)
                .flat_map(|group| group.roots.iter())
                .map(|root| project_path_key(&root.path))
                .collect();
            let stored_primary_key = project_path_key(&stored_group.primary_path);
            for root in &stored_group.roots {
                let root_key = project_path_key(&root.path);
                if root_key != stored_primary_key && other_roots.contains(&root_key) {
                    continue;
                }
                push_target(root.path.clone())?;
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

    let (removed, deleted_session_ids) = {
        // Commit every database mutation (group record, scheduled task pauses,
        // session rows, project rows, project memory) atomically in one
        // transaction so a mid-delete failure rolls back cleanly and leaves the
        // group retryable from its original path.
        let tx = st
            .db
            .conn()
            .unchecked_transaction()
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;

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
                    .map_err(|error| {
                        if error.is::<ProjectPrimaryConflict>()
                            || error.is::<ProjectFolderOwnerConflict>()
                        {
                            group_error(error)
                        } else {
                            rpc_err(1000, error.to_string(), "INTERNAL")
                        }
                    })?;
            }
        }

        for target in &target_paths {
            crate::scheduled::project::pause_in_tx(&st.db, target)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        }

        let mut deleted_session_ids = Vec::new();
        for id in &all_session_ids {
            if st
                .db
                .delete_session_row(id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            {
                deleted_session_ids.push(id.clone());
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

        tx.commit()
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        (removed, deleted_session_ids)
    };

    // Defer irreversible filesystem and in-memory side-data cleanup until the
    // database transaction has committed.
    for id in &deleted_session_ids {
        crate::transcripts::remove_session_files(st.db.data_dir(), id);
        crate::session_experts::remove_session_state(st.db.data_dir(), id);
        drop_session_side_data(&mut st, id);
    }

    Ok(json!({
        "removed": removed,
        "sessionsRemoved": deleted_session_ids.len(),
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
    async fn shared_secondary_roots_resolve_and_delete_by_primary_owner() {
        let data = tempfile::tempdir().unwrap();
        let folders: Vec<_> = [
            "owner",
            "borrower",
            "owner-private",
            "shared-secondary",
            "third",
        ]
        .into_iter()
        .map(|name| {
            let folder = data.path().join(name);
            fs::create_dir(&folder).unwrap();
            crate::db::canonical_project_path(folder.to_str().unwrap()).unwrap()
        })
        .collect();
        let [owner, borrower, private, shared, third] = folders.as_slice() else {
            unreachable!();
        };
        let mut app = AppState::open(data.path()).unwrap();
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));
        let call = |method, params| {
            handle_request(state.clone(), method, params, mpsc::unbounded_channel().0)
        };

        let owned = call(
            "project.group.create",
            json!({
                "name": "Z owner", "folders": [owner, private]
            }),
        )
        .await
        .unwrap();
        let borrowing = call(
            "project.group.create",
            json!({
                "name": "A borrower", "folders": [borrower, shared]
            }),
        )
        .await
        .unwrap();
        let borrower_id = &borrowing["group"]["id"];
        let third_group = call(
            "project.group.create",
            json!({
                "name": "Third", "folders": [third, shared]
            }),
        )
        .await
        .unwrap();
        let third_id = third_group["group"]["id"].as_str().unwrap().to_string();
        call(
            "project.group.update",
            json!({
                "groupId": borrower_id, "name": "A borrower", "folders": [borrower, owner, shared]
            }),
        )
        .await
        .expect("another project's primary is allowed as a secondary root");

        let conflict = call(
            "project.group.update",
            json!({
                "groupId": borrower_id, "name": "A borrower", "folders": [borrower, owner, shared],
                "primary": owner,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(conflict.data.unwrap()["ownerName"], "Z owner");
        let context = call("project.group.context", json!({ "path": owner }))
            .await
            .unwrap();
        assert_eq!(context["context"]["groupId"], owned["group"]["id"]);
        let context = call("project.group.context", json!({ "path": shared }))
            .await
            .unwrap();
        assert!(context["context"].is_null());

        let (owner_session, borrower_session, shared_session) = {
            let app = state.lock().await;
            let create = |path: &String| {
                sessions::create_session_with_options(
                    &app.db,
                    sessions::SessionCreateOptions {
                        project_path: Some(path.clone()),
                        ..Default::default()
                    },
                )
                .unwrap()
                .id
            };
            (create(owner), create(borrower), create(shared))
        };
        {
            let app = state.lock().await;
            let resolve = |session: &str, folder: &str| {
                super::super::resolve_tool_workspace_for_call(
                    &app,
                    session,
                    &json!({ "path": std::path::Path::new(folder).join("file.txt") }),
                )
                .unwrap()
                .unwrap()
            };
            assert_eq!(resolve(&borrower_session, owner), *owner);
            assert_eq!(resolve(&borrower_session, private), *borrower);
            assert_eq!(resolve(&owner_session, borrower), *owner);
            assert_eq!(resolve(&shared_session, borrower), *shared);
        }
        let permission = call(
            "permissions.evaluate",
            json!({
                "sessionId": borrower_session,
                "toolName": "Write",
                "args": { "path": std::path::Path::new(private).join("private.txt") },
            }),
        )
        .await
        .unwrap();
        assert_eq!(permission["externalPathPermission"], true);

        let file = std::path::Path::new(owner).join("shared-write.txt");
        let write = call(
            "tools.execute",
            json!({
                "sessionId": borrower_session,
                "toolCallId": "shared-write",
                "toolName": "Write",
                "args": { "path": file, "content": "written from the borrower" },
                "mode": "agent",
                "permissionScope": "accept-edits"
            }),
        )
        .await
        .unwrap();
        assert_eq!(write["ok"], true, "{write}");
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "written from the borrower"
        );

        let ambiguous = call("projects.remove", json!({ "path": shared }))
            .await
            .unwrap_err();
        assert_eq!(ambiguous.data.unwrap()["reason"], "SHARED_ROOT");

        let implicit_promotion = call("projects.remove", json!({ "path": borrower }))
            .await
            .unwrap_err();
        assert_eq!(implicit_promotion.data.unwrap()["ownerName"], "Z owner");

        call("session.beginTurn", json!({ "sessionId": owner_session }))
            .await
            .unwrap();
        let removed = call(
            "projects.remove",
            json!({ "path": borrower, "deleteGroup": true }),
        )
        .await
        .unwrap();
        assert_eq!(removed["removedPaths"], json!([borrower]));
        assert_eq!(removed["sessionsRemoved"], 1);
        let groups = call("project.groups.list", json!({})).await.unwrap();
        assert_eq!(groups["groups"].as_array().unwrap().len(), 2);
        let sessions = call("session.list", json!({})).await.unwrap();
        let remaining: Vec<_> = sessions["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|session| session["id"].as_str().unwrap())
            .collect();
        assert!(remaining.contains(&owner_session.as_str()));
        assert!(remaining.contains(&shared_session.as_str()));
        assert!(!remaining.contains(&borrower_session.as_str()));

        let duplicate = call(
            "project.group.create",
            json!({
                "name": "Duplicate", "folders": [owner]
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(duplicate.data.unwrap()["ownerName"], "Z owner");

        // A folder another project still uses as an additional folder keeps its
        // chats with that project, so it cannot be claimed as a new primary.
        let claimed = call(
            "project.group.create",
            json!({
                "name": "New owner", "folders": [shared]
            }),
        )
        .await
        .unwrap_err();
        let claimed = claimed.data.unwrap();
        assert_eq!(claimed["reason"], "SECONDARY_WITHOUT_OWNER");
        assert_eq!(claimed["ownerName"], "Third");

        // Once the third project drops the folder, it is its own project again
        // and a new group can adopt it.
        call(
            "project.group.update",
            json!({ "groupId": third_id, "name": "Third", "folders": [third] }),
        )
        .await
        .expect("the borrowing project can stop registering the folder");
        let new_owner = call(
            "project.group.create",
            json!({
                "name": "New owner", "folders": [shared]
            }),
        )
        .await
        .unwrap();
        let context = call("project.group.context", json!({ "path": shared }))
            .await
            .unwrap();
        assert_eq!(context["context"]["groupId"], new_owner["group"]["id"]);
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

    #[tokio::test]
    async fn projects_remove_delete_group_rolls_back_atomically_on_post_preflight_write_failure() {
        let data_dir = tempfile::tempdir().unwrap();
        let primary_dir = data_dir.path().join("primary");
        let extra_dir = data_dir.path().join("extra");
        fs::create_dir_all(&primary_dir).unwrap();
        fs::create_dir_all(&extra_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let primary_path = primary_dir.to_string_lossy().to_string();
        let extra_path = extra_dir.to_string_lossy().to_string();
        let canonical_primary =
            crate::db::canonical_project_path(&primary_path).expect("canonical primary path");
        let canonical_extra =
            crate::db::canonical_project_path(&extra_path).expect("canonical extra path");

        app_state
            .db
            .create_project_group("Grouped", &[primary_path.clone(), extra_path.clone()])
            .unwrap();
        app_state
            .db
            .set_project_memory(&primary_path, "keep me on rollback")
            .unwrap();
        let primary_session = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(primary_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let extra_session = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(extra_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        app_state.workspace.set(&primary_dir);
        let state = Arc::new(Mutex::new(app_state));

        let scheduled_task_id = handle_request(
            state.clone(),
            "scheduled.create",
            json!({
                "title": "Keep enabled on rollback",
                "prompt": "Check status",
                "cadence": "hourly",
                "schedule": { "hour": 9, "minute": 30, "weekday": 0 }
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap()["task"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        for (session_id, msg_id) in [
            (&primary_session, "msg-primary"),
            (&extra_session, "msg-extra"),
        ] {
            handle_request(
                state.clone(),
                "session.appendMessage",
                json!({
                    "sessionId": session_id,
                    "message": {
                        "id": msg_id,
                        "role": "user",
                        "content": "hello",
                        "createdAt": "2025-05-01T00:00:00Z"
                    }
                }),
                mpsc::unbounded_channel().0,
            )
            .await
            .unwrap();
        }
        let primary_transcript =
            crate::transcripts::transcript_path(data_dir.path(), &primary_session).unwrap();
        let extra_transcript =
            crate::transcripts::transcript_path(data_dir.path(), &extra_session).unwrap();
        assert!(primary_transcript.exists());
        assert!(extra_transcript.exists());

        // Inject a deterministic write failure after preflight when deleting
        // the second root's session row.
        {
            let guard = state.lock().await;
            guard
                .db
                .conn()
                .execute_batch(&format!(
                    "CREATE TRIGGER fail_second_session_delete
                     BEFORE DELETE ON sessions
                     WHEN OLD.id = '{extra_session}'
                     BEGIN
                         SELECT RAISE(ABORT, 'injected session delete failure');
                     END;"
                ))
                .unwrap();
        }

        let err = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": primary_path, "deleteGroup": true }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect_err("injected write failure must abort whole-group removal");
        assert_eq!(err.code, 1000);
        assert_eq!(
            err.data.as_ref().and_then(|data| data.get("errorCode")),
            Some(&json!("INTERNAL"))
        );

        // Every piece of durable state and both transcript files must survive
        // the rolled-back transaction intact.
        let groups = handle_request(
            state.clone(),
            "project.groups.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(groups["groups"].as_array().unwrap().len(), 1);
        assert_eq!(groups["groups"][0]["primaryPath"], json!(canonical_primary));
        assert_eq!(groups["groups"][0]["roots"].as_array().unwrap().len(), 2);

        let projects = handle_request(
            state.clone(),
            "projects.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let project_paths: Vec<&str> = projects["projects"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["path"].as_str())
            .collect();
        assert!(project_paths.contains(&canonical_primary.as_str()));
        assert!(project_paths.contains(&canonical_extra.as_str()));

        let listed = handle_request(
            state.clone(),
            "session.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let listed_ids: Vec<&str> = listed["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert!(listed_ids.contains(&primary_session.as_str()));
        assert!(listed_ids.contains(&extra_session.as_str()));
        assert!(primary_transcript.exists());
        assert!(extra_transcript.exists());

        {
            let guard = state.lock().await;
            let task = crate::scheduled::get_task(&guard.db, &scheduled_task_id)
                .unwrap()
                .expect("scheduled task still exists");
            assert!(task.enabled, "scheduled task pause must roll back");
            assert_eq!(
                guard.db.get_project_memory(&primary_path).unwrap().content,
                "keep me on rollback"
            );
            guard
                .db
                .conn()
                .execute_batch("DROP TRIGGER fail_second_session_delete;")
                .unwrap();
        }

        // Retrying from the original primary path succeeds once the fault clears.
        let retried = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": primary_path, "deleteGroup": true }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect("retrying from original path succeeds after fault clears");
        assert_eq!(retried["removed"], json!(true));
        assert_eq!(retried["sessionsRemoved"], json!(2));
        assert!(!primary_transcript.exists());
        assert!(!extra_transcript.exists());
        let groups_after = handle_request(
            state,
            "project.groups.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(groups_after["groups"].as_array().unwrap().is_empty());
    }
}
