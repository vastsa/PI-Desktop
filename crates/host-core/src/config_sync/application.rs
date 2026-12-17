use super::domains::PORTABLE_APPLICATION_FIELDS;
use crate::retired_settings::normalize_display_mode;
use serde_json::{Map, Value};

const PORTABLE_PTC: &str = "builtin:ptc";

pub(super) fn capture(settings: &mut Map<String, Value>) {
    settings.retain(|key, _| PORTABLE_APPLICATION_FIELDS.contains(&key.as_str()));
    normalize_display_mode(settings);
    if settings.get("defaultMode").and_then(Value::as_str) == Some("ptc") {
        settings.insert("defaultMode".into(), Value::from(PORTABLE_PTC));
    }
}

pub(super) fn apply(current: &mut Map<String, Value>, incoming: &Map<String, Value>) {
    for &field in PORTABLE_APPLICATION_FIELDS {
        let Some(value) = incoming.get(field) else {
            current.remove(field);
            continue;
        };
        let local = match (field, value.as_str()) {
            ("defaultMode", Some(PORTABLE_PTC)) => Value::from("ptc"),
            ("defaultMode", Some("ptc")) => Value::from("agent"),
            _ => value.clone(),
        };
        current.insert(field.into(), local);
    }
    normalize_display_mode(current);
}
