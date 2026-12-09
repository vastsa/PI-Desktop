use serde_json::Value;

use super::{
    prompt_enhancement_template_error, rpc_err, JsonRpcError, MAX_LARGE_PASTE_THRESHOLD,
    MIN_LARGE_PASTE_THRESHOLD,
};

pub(super) fn validate_settings_value(value: &Value) -> std::result::Result<(), JsonRpcError> {
    let Some(object) = value.as_object() else {
        return Ok(());
    };
    if object
        .get("backgroundJobContinuationEnabled")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "backgroundJobContinuationEnabled must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if object
        .get("scheduledTasksEnabled")
        .is_some_and(|enabled| !enabled.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "scheduledTasksEnabled must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if object
        .get("contextManagementProfile")
        .is_some_and(|profile| !matches!(profile.as_str(), Some("standard") | Some("token-saver")))
    {
        return Err(rpc_err(
            1002,
            "contextManagementProfile must be standard or token-saver",
            "INVALID_PARAMS",
        ));
    }
    if let Some(policy) = object.get("networkPolicy").filter(|v| !v.is_null()) {
        let Some(policy) = policy.as_object() else {
            return Err(rpc_err(
                1002,
                "networkPolicy must be an object",
                "INVALID_PARAMS",
            ));
        };
        if policy
            .get("mode")
            .is_some_and(|mode| !matches!(mode.as_str(), Some("relaxed") | Some("strict")))
        {
            return Err(rpc_err(
                1002,
                "networkPolicy.mode must be relaxed or strict",
                "INVALID_PARAMS",
            ));
        }
        if policy
            .get("insecureNoticeAcknowledged")
            .is_some_and(|flag| !flag.is_boolean())
        {
            return Err(rpc_err(
                1002,
                "insecureNoticeAcknowledged must be a boolean",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(binding) = object.get("imageGeneration").filter(|v| !v.is_null()) {
        for (key, max) in [("providerId", 128), ("modelId", 256)] {
            if !binding
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= max)
            {
                return Err(rpc_err(
                    1002,
                    "invalid image generation binding",
                    "INVALID_PARAMS",
                ));
            }
        }
    }
    if let Some(candidates) = object.get("imageGenerationModels").filter(|v| !v.is_null()) {
        let Some(candidates) = candidates.as_array() else {
            return Err(rpc_err(
                1002,
                "imageGenerationModels must be an array",
                "INVALID_PARAMS",
            ));
        };
        if candidates.len() > 128 {
            return Err(rpc_err(
                1002,
                "imageGenerationModels contains too many models",
                "INVALID_PARAMS",
            ));
        }
        for binding in candidates {
            for (key, max) in [("providerId", 128), ("modelId", 256)] {
                if !binding
                    .get(key)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty() && s.len() <= max)
                {
                    return Err(rpc_err(
                        1002,
                        "invalid image generation candidate",
                        "INVALID_PARAMS",
                    ));
                }
            }
        }
    }
    if let Some(template_value) = object.get("promptEnhancementUserTemplate") {
        if let Some(message) =
            prompt_enhancement_template_error("promptEnhancementUserTemplate", template_value)
        {
            return Err(rpc_err(1002, message, "INVALID_PARAMS"));
        }
    }
    if let Some(preference) = object.get("updatePreference") {
        if !matches!(preference.as_str(), Some("automatic") | Some("manual")) {
            return Err(rpc_err(
                1002,
                "updatePreference must be automatic or manual",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(version) = object.get("lastNotifiedUpdateVersion") {
        let Some(version) = version.as_str() else {
            return Err(rpc_err(
                1002,
                "lastNotifiedUpdateVersion must be a non-empty string",
                "INVALID_PARAMS",
            ));
        };
        if version.trim().is_empty() || version.len() > 128 {
            return Err(rpc_err(
                1002,
                "lastNotifiedUpdateVersion must contain 1 to 128 characters",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(version) = object.get("updateDismissedVersion") {
        match version {
            serde_json::Value::Null => {}
            serde_json::Value::String(version) => {
                if version.trim().is_empty() || version.len() > 128 {
                    return Err(rpc_err(
                        1002,
                        "updateDismissedVersion must contain 1 to 128 characters",
                        "INVALID_PARAMS",
                    ));
                }
            }
            _ => {
                return Err(rpc_err(
                    1002,
                    "updateDismissedVersion must be a string or null",
                    "INVALID_PARAMS",
                ));
            }
        }
    }
    if let Some(infinite_retry) = object.get("infiniteProviderRetry") {
        if !infinite_retry.is_boolean() {
            return Err(rpc_err(
                1002,
                "infiniteProviderRetry must be a boolean",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(keep_awake) = object.get("keepAwakeWhileRunning") {
        if !keep_awake.is_boolean() {
            return Err(rpc_err(
                1002,
                "keepAwakeWhileRunning must be a boolean",
                "INVALID_PARAMS",
            ));
        }
    }
    if object
        .get("foregroundCacheWarmingEnabled")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "foregroundCacheWarmingEnabled must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if let Some(threshold_value) = object.get("largePasteThreshold") {
        let Some(threshold) = threshold_value.as_i64() else {
            return Err(rpc_err(
                1002,
                "largePasteThreshold must be an integer",
                "INVALID_PARAMS",
            ));
        };
        if !(MIN_LARGE_PASTE_THRESHOLD..=MAX_LARGE_PASTE_THRESHOLD).contains(&threshold) {
            return Err(rpc_err(
                1002,
                format!(
                    "largePasteThreshold must be between {MIN_LARGE_PASTE_THRESHOLD} and {MAX_LARGE_PASTE_THRESHOLD}"
                ),
                "INVALID_PARAMS",
            ));
        }
    }
    if let Err(message) = crate::network_proxy::validate_network_proxy(value) {
        return Err(rpc_err(1002, message, "INVALID_PARAMS"));
    }
    let Some(shell_value) = object.get("defaultCommandShell") else {
        return Ok(());
    };
    let Some(shell_id) = shell_value.as_str() else {
        return Err(rpc_err(
            1002,
            "defaultCommandShell must be a supported command shell ID",
            "COMMAND_SHELL_INVALID",
        ));
    };
    if !crate::tools::shell::is_known_shell_id(shell_id) {
        return Err(rpc_err(
            1002,
            format!("unknown command shell ID '{shell_id}'"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    let catalog = crate::tools::shell::catalog(None);
    if !catalog
        .choices
        .iter()
        .any(|choice| choice.id == shell_id && choice.available)
    {
        return Err(rpc_err(
            1002,
            format!("command shell ID '{shell_id}' is unavailable on this platform"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn context_management_profile_requires_a_supported_value() {
        for value in [
            json!({}),
            json!({"contextManagementProfile": "standard"}),
            json!({"contextManagementProfile": "token-saver"}),
        ] {
            assert!(validate_settings_value(&value).is_ok(), "{value}");
        }
        for value in [
            json!({"contextManagementProfile": null}),
            json!({"contextManagementProfile": "aggressive"}),
            json!({"contextManagementProfile": true}),
        ] {
            assert!(validate_settings_value(&value).is_err(), "{value}");
        }
    }
}
