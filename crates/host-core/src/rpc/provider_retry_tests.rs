use super::*;

#[tokio::test]
async fn settings_set_round_trips_provider_retry_rules_and_rejects_invalid_values() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let tx = mpsc::unbounded_channel().0;

    handle_request(
        state.clone(),
        "settings.set",
        json!({ "providerRetryRules": [{"providerId":" p ", "statusCode":429,"keyword":" busy "}], "infiniteProviderRetry": false }),
        tx.clone(),
    )
    .await
    .unwrap();
    handle_request(
        state.clone(),
        "settings.set",
        json!({ "theme": "light" }),
        tx.clone(),
    )
    .await
    .unwrap();
    let stored = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
        .await
        .unwrap();
    assert_eq!(
        stored["providerRetryRules"],
        json!([{"providerId":"p","statusCode":429,"keyword":"busy"}])
    );
    assert_eq!(stored["infiniteProviderRetry"], false);

    for key in ["providerRetryRules", "infiniteProviderRetry"] {
        for value in [Value::Null, json!("yes"), json!(1), json!({})] {
            let error = handle_request(
                state.clone(),
                "settings.set",
                json!({ (key): value }),
                tx.clone(),
            )
            .await
            .unwrap_err();
            assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
        }
    }
}

#[test]
fn provider_retry_rules_fail_closed_and_use_utf16_lengths() {
    assert_eq!(
        normalize_settings_value(json!({}))["providerRetryRules"],
        json!([])
    );
    let rule = json!({"providerId":"😀".repeat(128), "keyword":"😀".repeat(100), "statusCode":599});
    for rules in [
        json!([]),
        json!(vec![rule.clone(); 32]),
        json!([{"providerId":"p","statusCode":400}, {"providerId":"p","keyword":"x"}]),
    ] {
        assert!(validate_settings_value(&json!({"providerRetryRules":rules})).is_ok());
    }
    for bad in [
        json!(true),
        json!(vec![rule.clone(); 33]),
        json!([rule, {}]),
        json!([{"providerId":"p"}]),
        json!([{"keyword":"x"}]),
        json!([{"providerId":"\u{feff}","keyword":"x"}]),
        json!([{"providerId":"😀".repeat(129),"keyword":"x"}]),
        json!([{"providerId":"p","keyword":"😀".repeat(101)}]),
        json!([{"providerId":"p","statusCode":429,"keyword":" "}]),
        json!([{"providerId":"p","statusCode":399}]),
        json!([{"providerId":"p","statusCode":600}]),
        json!([{"providerId":"p","statusCode":401.5}]),
        json!([{"providerId":"p","keyword":"x","extra":true}]),
    ] {
        let value = json!({"providerRetryRules":bad});
        assert!(validate_settings_value(&value).is_err());
        assert_eq!(
            normalize_settings_value(value)["providerRetryRules"],
            json!([])
        );
    }
}
