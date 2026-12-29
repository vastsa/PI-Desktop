use super::domains::PORTABLE_APPLICATION_FIELDS;
use super::portable_mode;
use crate::retired_settings::normalize_display_mode;
use serde_json::{Map, Value};

pub(super) fn capture(settings: &mut Map<String, Value>) {
    settings.retain(|key, _| PORTABLE_APPLICATION_FIELDS.contains(&key.as_str()));
    if settings.contains_key("providerRetryRules") {
        crate::provider_retry::normalize(settings);
    }
    normalize_display_mode(settings);
    portable_mode::encode(settings.get_mut("defaultMode"));
}

pub(super) fn apply(
    current: &mut Map<String, Value>,
    incoming: &Map<String, Value>,
) -> anyhow::Result<()> {
    if !crate::provider_retry::valid(incoming) {
        anyhow::bail!("CONFIG_SYNC_INVALID: providerRetryRules is invalid");
    }
    for &field in PORTABLE_APPLICATION_FIELDS {
        let Some(value) = incoming.get(field) else {
            current.remove(field);
            continue;
        };
        let local = if field == "defaultMode" {
            portable_mode::decode_default(value)
        } else {
            value.clone()
        };
        current.insert(field.into(), local);
    }
    if current.contains_key("providerRetryRules") {
        crate::provider_retry::normalize(current);
    }
    normalize_display_mode(current);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn provider_retry_rules_sync_and_reject_invalid_imports_before_mutation() {
        let mut source = Map::new();
        capture(&mut source);
        assert!(!source.contains_key("providerRetryRules"));
        source.insert(
            "providerRetryRules".into(),
            json!([{"providerId":"p","statusCode":403}]),
        );
        capture(&mut source);
        let mut target = Map::new();
        apply(&mut target, &source).unwrap();
        assert_eq!(
            target["providerRetryRules"],
            json!([{"providerId":"p","statusCode":403}])
        );
        let original = target.clone();
        source.insert("providerRetryRules".into(), json!(true));
        assert!(apply(&mut target, &source).is_err());
        assert_eq!(target, original);
        capture(&mut source);
        apply(&mut target, &source).unwrap();
        assert_eq!(target["providerRetryRules"], json!([]));
    }
}
