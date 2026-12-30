//! Shared-root ownership rules across `project.group.*` and `projects.remove`.
//!
//! A folder can be an additional root of several projects, but ownership stays
//! with exactly one project. These tests pin the two ways ownership could leak:
//! adding a folder that is still its own project, and deleting the owner of a
//! folder another project still uses.

use std::fs;
use std::sync::Arc;

use serde_json::json;
use tokio::sync::{mpsc, Mutex};

use super::handle_request;
use crate::sessions;
use crate::state::AppState;

/// Create the named folders under the temporary data directory and return their
/// canonical spellings, the way the host stores project roots.
fn canonical_folders(data: &std::path::Path, names: &[&str]) -> Vec<String> {
    names
        .iter()
        .map(|name| {
            let folder = data.join(name);
            fs::create_dir(&folder).unwrap();
            crate::db::canonical_project_path(folder.to_str().unwrap()).unwrap()
        })
        .collect()
}

fn session_at(db: &crate::db::Database, path: &str) -> String {
    sessions::create_session_with_options(
        db,
        sessions::SessionCreateOptions {
            project_path: Some(path.to_string()),
            ..Default::default()
        },
    )
    .unwrap()
    .id
}

fn session_ids(value: &serde_json::Value) -> Vec<String> {
    value["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|session| session["id"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn independent_project_folder_keeps_its_chats_instead_of_joining_a_project() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "empty", "standalone"]);
    let [borrower, empty, standalone] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    // The standalone folder is its own project with a saved chat.
    let standalone_session = session_at(&app.db, standalone);
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    let group = call(
        "project.group.create",
        json!({ "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let group_id = group["group"]["id"].as_str().unwrap().to_string();

    // A folder with no chats carries no ownership, so sharing it is allowed.
    call(
        "project.group.update",
        json!({ "groupId": group_id, "name": "Borrower", "folders": [borrower, empty] }),
    )
    .await
    .expect("a folder without chats can become an additional folder");

    let conflict = call(
        "project.group.update",
        json!({ "groupId": group_id, "name": "Borrower", "folders": [borrower, empty, standalone] }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "INDEPENDENT_OWNER");
    assert_eq!(details["ownerName"], "standalone");

    // The refused edit changed nothing: the folder is still its own project with
    // its chat, and the borrowing project kept the roots it already stored.
    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    assert_eq!(listed.len(), 2);
    let independent = listed
        .iter()
        .find(|group| group["legacy"] == json!(true))
        .expect("the standalone project is still listed");
    assert_eq!(independent["primaryPath"], json!(standalone));
    let borrowing = listed
        .iter()
        .find(|group| group["id"] == json!(group_id))
        .expect("the borrowing project still exists");
    assert_eq!(borrowing["roots"].as_array().unwrap().len(), 2);
    let listed_sessions = call("session.list", json!({})).await.unwrap();
    assert!(session_ids(&listed_sessions).contains(&standalone_session));
}

#[tokio::test]
async fn creating_a_group_merges_independent_projects_with_their_chats() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["alpha", "beta"]);
    let [alpha, beta] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let alpha_session = session_at(&app.db, alpha);
    let beta_session = session_at(&app.db, beta);
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    let merged = call(
        "project.group.create",
        json!({ "name": "Merged", "folders": [alpha, beta] }),
    )
    .await
    .expect("building one project out of several folders stays the explicit merge path");
    let group_id = merged["group"]["id"].clone();

    // Both folders resolve group context from the merged project, including the
    // exclusive additional folder.
    for path in [alpha, beta] {
        let context = call("project.group.context", json!({ "path": path }))
            .await
            .unwrap();
        assert_eq!(context["context"]["groupId"], group_id);
    }
    let listed_sessions = call("session.list", json!({})).await.unwrap();
    let ids = session_ids(&listed_sessions);
    assert!(ids.contains(&alpha_session));
    assert!(ids.contains(&beta_session));
}

#[tokio::test]
async fn deleting_a_shared_root_owner_removes_its_chats_and_keeps_the_borrower() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "owner"]);
    let [borrower, owner] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let owner_session = session_at(&app.db, owner);
    let borrower_session = session_at(&app.db, borrower);
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "Owner", "folders": [owner] }),
    )
    .await
    .unwrap();
    let borrowing = call(
        "project.group.create",
        json!({ "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let borrower_id = borrowing["group"]["id"].as_str().unwrap().to_string();
    call(
        "project.group.update",
        json!({ "groupId": borrower_id, "name": "Borrower", "folders": [borrower, owner] }),
    )
    .await
    .expect("a stored owner keeps its folder when the folder is shared");

    let removed = call(
        "projects.remove",
        json!({ "path": owner, "deleteGroup": true }),
    )
    .await
    .unwrap();
    // Only the owner's own root is deleted; the shared folder stays with the
    // borrowing project instead of being detached from it.
    assert_eq!(removed["removedPaths"], json!([owner]));
    assert_eq!(removed["sessionsRemoved"], json!(1));

    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["id"], json!(borrower_id));
    // The surviving folder resolves to its sole remaining member rather than an
    // orphaned owner.
    let context = call("project.group.context", json!({ "path": owner }))
        .await
        .unwrap();
    assert_eq!(context["context"]["groupId"], json!(borrower_id));

    let ids = session_ids(&call("session.list", json!({})).await.unwrap());
    assert!(ids.contains(&borrower_session));
    assert!(!ids.contains(&owner_session));
}

#[tokio::test]
async fn a_folder_another_project_uses_as_an_additional_folder_needs_a_primary_owner_first() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "first", "shared"]);
    let [borrower, first, shared] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    // The first project uses the folder as an additional root and it owns a chat.
    let first_group = call(
        "project.group.create",
        json!({ "name": "First", "folders": [first, shared] }),
    )
    .await
    .unwrap();
    let first_id = first_group["group"]["id"].as_str().unwrap().to_string();
    {
        let app = state.lock().await;
        session_at(&app.db, shared);
    }
    let second = call(
        "project.group.create",
        json!({ "name": "Second", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let second_id = second["group"]["id"].as_str().unwrap().to_string();

    // Sharing it now would leave that chat a member of two projects with no
    // owner, so the save is refused and nothing changes.
    let conflict = call(
        "project.group.update",
        json!({ "groupId": second_id, "name": "Second", "folders": [borrower, shared] }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "SECONDARY_WITHOUT_OWNER");
    assert_eq!(details["ownerName"], "First");
    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    let second_group = listed
        .iter()
        .find(|group| group["id"] == json!(second_id))
        .expect("the refused save changed nothing");
    assert_eq!(second_group["roots"].as_array().unwrap().len(), 1);

    // Promoting the folder to the first project's primary folder gives it an
    // owner, and the same save then shares it.
    call(
        "project.group.update",
        json!({ "groupId": first_id, "name": "First", "folders": [first, shared], "primary": shared }),
    )
    .await
    .expect("an additional folder can be promoted to primary");
    call(
        "project.group.update",
        json!({ "groupId": second_id, "name": "Second", "folders": [borrower, shared] }),
    )
    .await
    .expect("a stored primary owner can be shared");
    let context = call("project.group.context", json!({ "path": shared }))
        .await
        .unwrap();
    assert_eq!(context["context"]["groupId"], json!(first_id));
}

#[tokio::test]
async fn a_new_group_cannot_register_another_projects_additional_folder() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "first", "shared"]);
    let [borrower, first, shared] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "First", "folders": [first, shared] }),
    )
    .await
    .unwrap();
    {
        let app = state.lock().await;
        session_at(&app.db, shared);
    }

    // Creating a second project that also registers the folder would leave the
    // folder with no owner of its own.
    let conflict = call(
        "project.group.create",
        json!({ "name": "Second", "folders": [borrower, shared] }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "SECONDARY_WITHOUT_OWNER");
    assert_eq!(details["ownerName"], "First");
    let groups = call("project.groups.list", json!({})).await.unwrap();
    assert_eq!(groups["groups"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn detaching_a_root_another_project_uses_keeps_its_chats() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "other", "owner"]);
    let [borrower, other, owner] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    let owner_group = call(
        "project.group.create",
        json!({ "name": "Owner", "folders": [owner, other] }),
    )
    .await
    .unwrap();
    let owner_id = owner_group["group"]["id"].as_str().unwrap().to_string();
    let borrowing = call(
        "project.group.create",
        json!({ "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let borrower_id = borrowing["group"]["id"].as_str().unwrap().to_string();
    call(
        "project.group.update",
        json!({ "groupId": borrower_id, "name": "Borrower", "folders": [borrower, owner] }),
    )
    .await
    .expect("a stored primary owner can be shared");
    {
        let app = state.lock().await;
        session_at(&app.db, owner);
    }

    // Dropping the folder here would hand its chats to the borrower, so the edit
    // is refused while the borrower still registers it.
    let conflict = call(
        "project.group.update",
        json!({ "groupId": owner_id, "name": "Owner", "folders": [other], "primary": other }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "SHARED_ROOT_IN_USE");
    assert_eq!(details["ownerName"], "Borrower");
    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    let owner_after = listed
        .iter()
        .find(|group| group["id"] == json!(owner_id))
        .expect("the refused edit changed nothing");
    assert_eq!(owner_after["primaryPath"], json!(owner));
    assert_eq!(owner_after["roots"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn retrying_a_group_delete_after_it_is_gone_changes_nothing() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "owner"]);
    let [borrower, owner] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let owner_session = session_at(&app.db, owner);
    let borrower_session = session_at(&app.db, borrower);
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "Owner", "folders": [owner] }),
    )
    .await
    .unwrap();
    let borrowing = call(
        "project.group.create",
        json!({ "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let borrower_id = borrowing["group"]["id"].as_str().unwrap().to_string();
    call(
        "project.group.update",
        json!({ "groupId": borrower_id, "name": "Borrower", "folders": [borrower, owner] }),
    )
    .await
    .unwrap();

    let removed = call(
        "projects.remove",
        json!({ "path": owner, "deleteGroup": true }),
    )
    .await
    .unwrap();
    assert_eq!(removed["removedPaths"], json!([owner]));
    assert_eq!(removed["sessionsRemoved"], json!(1));

    // Replaying the delete must not detach the folder from the project that
    // still registers it.
    for request in [
        json!({ "path": owner, "deleteGroup": true }),
        json!({ "path": owner }),
    ] {
        let replay = call("projects.remove", request).await.unwrap();
        assert_eq!(replay["removed"], json!(false));
        assert_eq!(replay["sessionsRemoved"], json!(0));
        assert_eq!(replay["removedPaths"], json!([]));
    }
    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["roots"].as_array().unwrap().len(), 2);
    let ids = session_ids(&call("session.list", json!({})).await.unwrap());
    assert!(ids.contains(&borrower_session));
    assert!(!ids.contains(&owner_session));
}

#[tokio::test]
async fn relocating_a_shared_folder_updates_the_borrowing_project() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "old"]);
    let [borrower, old] = folders.as_slice() else {
        unreachable!()
    };
    let moved = data.path().join("moved");
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "Owner", "folders": [old] }),
    )
    .await
    .unwrap();
    let borrowing = call(
        "project.group.create",
        json!({ "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let borrower_id = borrowing["group"]["id"].as_str().unwrap().to_string();
    call(
        "project.group.update",
        json!({ "groupId": borrower_id, "name": "Borrower", "folders": [borrower, old] }),
    )
    .await
    .unwrap();
    {
        let app = state.lock().await;
        session_at(&app.db, old);
    }

    // The folder is renamed outside the app, then repaired in the owner.
    fs::rename(old, &moved).unwrap();
    let new_path = crate::db::canonical_project_path(moved.to_str().unwrap()).unwrap();
    let owner_group = {
        let groups = call("project.groups.list", json!({})).await.unwrap();
        let listed = groups["groups"].as_array().unwrap().to_vec();
        listed
            .into_iter()
            .find(|group| group["primaryPath"] == json!(old))
            .expect("owner group still points at the old path")
    };
    let owner_id = owner_group["id"].as_str().unwrap().to_string();
    call(
        "project.group.update",
        json!({ "groupId": owner_id, "name": "Owner", "folders": [new_path], "primary": new_path }),
    )
    .await
    .expect("the stale root is replaced by its new path");

    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    let borrower_group = listed
        .iter()
        .find(|group| group["id"] == json!(borrower_id))
        .expect("borrower still exists");
    let roots: Vec<_> = borrower_group["roots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|root| root["path"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(roots, vec![borrower.clone(), new_path.clone()]);
    let context = call("project.group.context", json!({ "path": new_path }))
        .await
        .unwrap();
    assert_eq!(context["context"]["groupId"], json!(owner_id));
}

#[tokio::test]
async fn demoting_a_primary_another_project_borrows_keeps_its_chats() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["a", "b", "borrower"]);
    let [a, b, borrower] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    let owner = call(
        "project.group.create",
        json!({ "name": "Owner", "folders": [a, b] }),
    )
    .await
    .unwrap();
    let owner_id = owner["group"]["id"].as_str().unwrap().to_string();
    let borrowing = call(
        "project.group.create",
        json!({ "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let borrower_id = borrowing["group"]["id"].as_str().unwrap().to_string();
    call(
        "project.group.update",
        json!({ "groupId": borrower_id, "name": "Borrower", "folders": [borrower, a] }),
    )
    .await
    .expect("a stored primary owner can be shared");
    {
        let app = state.lock().await;
        session_at(&app.db, a);
    }

    // Demoting the shared folder would leave it a member of both projects with no
    // owner, so the save is refused and the stored primary is unchanged.
    let conflict = call(
        "project.group.update",
        json!({ "groupId": owner_id, "name": "Owner", "folders": [b, a], "primary": b }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "SHARED_ROOT_IN_USE");
    assert_eq!(details["ownerName"], "Borrower");
    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    let owner_after = listed
        .iter()
        .find(|group| group["id"] == json!(owner_id))
        .expect("the refused edit changed nothing");
    assert_eq!(owner_after["primaryPath"], json!(a));

    // Once the borrower drops the folder it has one member again, so the
    // demotion keeps its chats in the owner.
    call(
        "project.group.update",
        json!({ "groupId": borrower_id, "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .expect("the borrowing project can stop registering the folder");
    call(
        "project.group.update",
        json!({ "groupId": owner_id, "name": "Owner", "folders": [b, a], "primary": b }),
    )
    .await
    .expect("a folder with one member can stop being primary");
    let context = call("project.group.context", json!({ "path": a }))
        .await
        .unwrap();
    assert_eq!(context["context"]["groupId"], json!(owner_id));
}

#[tokio::test]
async fn claiming_another_projects_additional_folder_as_a_primary_names_that_project() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["first", "shared"]);
    let [first, shared] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "First", "folders": [first, shared] }),
    )
    .await
    .unwrap();
    {
        let app = state.lock().await;
        session_at(&app.db, shared);
    }

    // A new project cannot adopt a folder another project still uses as an
    // additional root: the chat would move out of the project that uses it.
    let conflict = call(
        "project.group.create",
        json!({ "name": "Second", "folders": [shared] }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "SECONDARY_WITHOUT_OWNER");
    assert_eq!(details["ownerName"], "First");
    let groups = call("project.groups.list", json!({})).await.unwrap();
    assert_eq!(groups["groups"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn relocating_a_shared_folder_onto_a_borrowed_path_keeps_one_root() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["borrower", "old", "moved"]);
    let [borrower, old, moved] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "Owner", "folders": [old] }),
    )
    .await
    .unwrap();
    let borrowing = call(
        "project.group.create",
        json!({ "name": "Borrower", "folders": [borrower] }),
    )
    .await
    .unwrap();
    let borrower_id = borrowing["group"]["id"].as_str().unwrap().to_string();
    // The borrower already registers the path the owner is about to move to.
    call(
        "project.group.update",
        json!({ "groupId": borrower_id, "name": "Borrower", "folders": [borrower, old, moved] }),
    )
    .await
    .unwrap();
    {
        let app = state.lock().await;
        session_at(&app.db, old);
    }

    // The old primary no longer exists on disk, so saving its replacement
    // relocates the project onto the path the borrower already registers.
    fs::remove_dir_all(old).unwrap();
    let owner_group = {
        let groups = call("project.groups.list", json!({})).await.unwrap();
        let listed = groups["groups"].as_array().unwrap().to_vec();
        listed
            .into_iter()
            .find(|group| group["primaryPath"] == json!(old))
            .expect("owner group still points at the old path")
    };
    let owner_id = owner_group["id"].as_str().unwrap().to_string();
    call(
        "project.group.update",
        json!({ "groupId": owner_id, "name": "Owner", "folders": [moved], "primary": moved }),
    )
    .await
    .expect("the repair relocates onto the borrowed path");

    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    let borrower_group = listed
        .iter()
        .find(|group| group["id"] == json!(borrower_id))
        .expect("borrower still exists");
    let roots: Vec<_> = borrower_group["roots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|root| {
            (
                root["path"].as_str().unwrap().to_string(),
                root["position"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        roots,
        vec![(borrower.clone(), 0), (moved.clone(), 1)],
        "the relocated root replaces the duplicate registration"
    );
}

#[tokio::test]
async fn upgrading_a_standalone_project_refuses_an_owned_additional_folder_but_merges_a_standalone_one(
) {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["a", "shared", "solo", "peer"]);
    let [a, shared, solo, peer] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "A", "folders": [a, shared] }),
    )
    .await
    .unwrap();
    {
        let app = state.lock().await;
        session_at(&app.db, shared);
    }
    call("projects.create", json!({ "path": solo }))
        .await
        .unwrap();
    let legacy_id = {
        let groups = call("project.groups.list", json!({})).await.unwrap();
        groups["groups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| group["primaryPath"] == json!(solo))
            .map(|group| group["id"].as_str().unwrap().to_string())
            .expect("the standalone project is a legacy group")
    };

    // Upgrading it may not take another group's additional root that owns chats.
    let conflict = call(
        "project.group.update",
        json!({ "groupId": legacy_id, "name": "Solo", "folders": [solo, shared] }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "SECONDARY_WITHOUT_OWNER");
    assert_eq!(details["ownerName"], "A");
    let groups = call("project.groups.list", json!({})).await.unwrap();
    assert_eq!(groups["groups"].as_array().unwrap().len(), 2);

    // Merging another standalone project that owns a chat stays the merge path.
    {
        let app = state.lock().await;
        session_at(&app.db, peer);
    }
    let upgraded = call(
        "project.group.update",
        json!({ "groupId": legacy_id, "name": "Solo", "folders": [solo, peer] }),
    )
    .await
    .expect("upgrading a standalone project merges its standalone peer");
    let group_id = upgraded["group"]["id"].as_str().unwrap().to_string();
    assert_ne!(
        group_id, legacy_id,
        "the upgrade stores a real project group"
    );
    let context = call("project.group.context", json!({ "path": peer }))
        .await
        .unwrap();
    assert_eq!(context["context"]["groupId"], json!(group_id));
}

#[tokio::test]
async fn editing_a_group_cannot_claim_an_owned_standalone_folder_as_its_primary() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["group", "solo"]);
    let [group_folder, solo] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "Group", "folders": [group_folder] }),
    )
    .await
    .unwrap();
    call("projects.create", json!({ "path": solo }))
        .await
        .unwrap();
    let standalone_session = {
        let app = state.lock().await;
        session_at(&app.db, solo)
    };
    let groups = call("project.groups.list", json!({})).await.unwrap();
    let group_id = groups["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| group["primaryPath"] == json!(group_folder))
        .map(|group| group["id"].as_str().unwrap().to_string())
        .expect("the stored group exists");

    // A standalone project's folder is its primary root: another group cannot
    // take it over and move its chats into that group.
    let conflict = call(
        "project.group.update",
        json!({ "groupId": group_id, "name": "Group", "folders": [group_folder, solo], "primary": solo }),
    )
    .await
    .unwrap_err();
    let details = conflict.data.unwrap();
    assert_eq!(details["reason"], "INDEPENDENT_OWNER");
    assert_eq!(details["ownerName"], "solo");

    let groups = call("project.groups.list", json!({})).await.unwrap();
    let listed = groups["groups"].as_array().unwrap();
    let stored = listed
        .iter()
        .find(|group| group["id"] == json!(group_id))
        .expect("the refused edit changed nothing");
    assert_eq!(stored["primaryPath"], json!(group_folder));
    assert_eq!(stored["roots"].as_array().unwrap().len(), 1);
    let standalone = listed
        .iter()
        .find(|group| group["primaryPath"] == json!(solo))
        .expect("the standalone project keeps its folder");
    assert_eq!(standalone["legacy"], true);
    let sessions = call("session.list", json!({})).await.unwrap();
    assert!(session_ids(&sessions).contains(&standalone_session));
    let context = call("project.group.context", json!({ "path": solo }))
        .await
        .unwrap();
    assert!(context["context"].is_null());
}

#[tokio::test]
async fn an_empty_standalone_folder_can_still_become_a_groups_primary() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["group", "empty"]);
    let [group_folder, empty] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    call(
        "project.group.create",
        json!({ "name": "Group", "folders": [group_folder] }),
    )
    .await
    .unwrap();
    call("projects.create", json!({ "path": empty }))
        .await
        .unwrap();
    let groups = call("project.groups.list", json!({})).await.unwrap();
    let group_id = groups["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| group["primaryPath"] == json!(group_folder))
        .map(|group| group["id"].as_str().unwrap().to_string())
        .unwrap();

    // A folder that owns nothing moves nothing: it can be claimed the same way
    // it can be shared as an additional folder.
    let updated = call(
        "project.group.update",
        json!({ "groupId": group_id, "name": "Group", "folders": [group_folder, empty], "primary": empty }),
    )
    .await
    .expect("an empty standalone folder can become the group's primary");
    assert_eq!(updated["group"]["primaryPath"], json!(empty));
}

#[tokio::test]
async fn an_ownerless_shared_folder_with_data_refuses_a_claim_and_another_borrower() {
    let data = tempfile::tempdir().unwrap();
    let folders = canonical_folders(data.path(), &["a", "b", "c", "shared"]);
    let [a, b, c, shared] = folders.as_slice() else {
        unreachable!()
    };
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let call =
        |method, params| handle_request(state.clone(), method, params, mpsc::unbounded_channel().0);

    // Two projects register the empty folder as their additional root.
    let first = call(
        "project.group.create",
        json!({ "name": "A", "folders": [a, shared] }),
    )
    .await
    .unwrap();
    call(
        "project.group.create",
        json!({ "name": "B", "folders": [b, shared] }),
    )
    .await
    .unwrap();
    {
        let app = state.lock().await;
        session_at(&app.db, shared);
    }
    let first_id = first["group"]["id"].as_str().unwrap().to_string();

    // Now that it owns a chat without a primary owner, a third project can
    // neither claim it as its primary nor register it as an additional root.
    let claimed = call(
        "project.group.create",
        json!({ "name": "Third", "folders": [shared] }),
    )
    .await
    .unwrap_err();
    let details = claimed.data.unwrap();
    assert_eq!(details["reason"], "SECONDARY_WITHOUT_OWNER");
    assert!(
        ["A", "B"].contains(&details["ownerName"].as_str().unwrap_or_default()),
        "the refusal names one of the groups that use the folder: {details}"
    );
    let third = call(
        "project.group.create",
        json!({ "name": "Third", "folders": [c] }),
    )
    .await
    .unwrap();
    let third_id = third["group"]["id"].as_str().unwrap().to_string();
    let borrowed = call(
        "project.group.update",
        json!({ "groupId": third_id, "name": "Third", "folders": [c, shared] }),
    )
    .await
    .unwrap_err();
    assert_eq!(borrowed.data.unwrap()["reason"], "SECONDARY_WITHOUT_OWNER");

    // A group that already registers the folder may still promote it to primary.
    call(
        "project.group.update",
        json!({ "groupId": first_id, "name": "A", "folders": [a, shared], "primary": shared }),
    )
    .await
    .expect("a member promotes the folder it already registers");
    let context = call("project.group.context", json!({ "path": shared }))
        .await
        .unwrap();
    assert_eq!(context["context"]["groupId"], json!(first_id));
}
