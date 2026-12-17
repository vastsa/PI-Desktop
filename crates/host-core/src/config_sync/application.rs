use super::domains::PORTABLE_APPLICATION_FIELDS;
use super::portable_mode;
use crate::retired_settings::normalize_display_mode;
use serde_json::{Map, Value};

pub(super) fn capture(settings: &mut Map<String, Value>) {
    settings.retain(|key, _| PORTABLE_APPLICATION_FIELDS.contains(&key.as_str()));
    normalize_display_mode(settings);
    portable_mode::encode(settings.get_mut("defaultMode"));
}

pub(super) fn apply(current: &mut Map<String, Value>, incoming: &Map<String, Value>) {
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
    normalize_display_mode(current);
}
