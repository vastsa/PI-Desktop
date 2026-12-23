use serde_json::Value;

const BUILTIN_PTC: &str = "builtin:ptc";

pub(super) fn encode(field: Option<&mut Value>) {
    if let Some(mode) = field.filter(|value| value.as_str() == Some("ptc")) {
        *mode = Value::from(BUILTIN_PTC);
    }
}

pub(super) fn decode_default(value: &Value) -> Value {
    match value.as_str() {
        Some(BUILTIN_PTC) => Value::from("ptc"),
        Some("ptc") => Value::from("agent"),
        _ => value.clone(),
    }
}

pub(super) fn decode_task(task: &mut Value) {
    if task.get("mode").and_then(Value::as_str) == Some(BUILTIN_PTC) {
        task["mode"] = Value::from("ptc");
    } else {
        crate::scheduled::preserve_legacy_mode(task);
    }
}
