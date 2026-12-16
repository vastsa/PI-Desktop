use super::*;

fn fixture() -> (tempfile::TempDir, Arc<Mutex<AppState>>) {
    let profile = tempfile::tempdir().unwrap();
    let mut state = AppState::open(profile.path()).unwrap();
    state.handshook = true;
    (profile, Arc::new(Mutex::new(state)))
}

async fn call(state: &Arc<Mutex<AppState>>, method: &str, params: Value) -> Value {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0)
        .await
        .unwrap()
}

#[tokio::test]
async fn first_settings_patch_preserves_defaults() {
    let (_profile, state) = fixture();
    let mut expected = call(&state, "settings.get", json!({})).await;
    expected["onboardingDismissed"] = json!(true);

    call(
        &state,
        "settings.set",
        json!({ "onboardingDismissed": true }),
    )
    .await;
    assert_eq!(call(&state, "settings.get", json!({})).await, expected);
    assert_eq!(
        state.lock().await.db.get_setting("app").unwrap(),
        Some(expected)
    );
}

#[tokio::test]
async fn sparse_settings_preserve_values_and_fill_missing_defaults() {
    let (_profile, state) = fixture();
    state
        .lock()
        .await
        .db
        .set_setting(
            "app",
            &json!({"theme":"light", "enterToSend":false, "defaultMode":"chat"}),
        )
        .unwrap();

    let before = call(&state, "settings.get", json!({})).await;
    assert_eq!(before["theme"], "light");
    assert_eq!(before["enterToSend"], false);
    assert_eq!(before["defaultMode"], "plan");
    assert_eq!(before["contextCompaction"]["enabled"], true);

    call(&state, "settings.set", json!({"largePasteThreshold": 1199})).await;
    let mut expected = before;
    expected["largePasteThreshold"] = json!(1199);
    assert_eq!(call(&state, "settings.get", json!({})).await, expected);
}
