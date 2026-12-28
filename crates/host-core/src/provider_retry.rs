use serde_json::{Map, Value};

const KEY: &str = "providerRetryRules";

// Match JavaScript String.trim() and String.length at the settings boundary.
fn text(value: &Value, limit: usize) -> Option<&str> {
    let trimmed = value
        .as_str()?
        .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
    (!trimmed.is_empty() && trimmed.encode_utf16().count() <= limit).then_some(trimmed)
}

fn rule(value: &Value) -> Option<Value> {
    let fields = value.as_object()?;
    if fields
        .keys()
        .any(|key| !matches!(key.as_str(), "providerId" | "statusCode" | "keyword"))
        || !(fields.contains_key("statusCode") || fields.contains_key("keyword"))
    {
        return None;
    }
    let mut result = Map::new();
    result.insert(
        "providerId".into(),
        text(fields.get("providerId")?, 256)?.into(),
    );
    if let Some(status) = fields.get("statusCode") {
        let code = status.as_f64()?;
        if code.fract() != 0.0 || !(400.0..=599.0).contains(&code) {
            return None;
        }
        result.insert("statusCode".into(), (code as u16).into());
    }
    if let Some(keyword) = fields.get("keyword") {
        result.insert("keyword".into(), text(keyword, 200)?.into());
    }
    Some(Value::Object(result))
}

fn rules(value: &Value) -> Option<Vec<Value>> {
    let list = value.as_array()?;
    if list.len() > 32 {
        return None;
    }
    list.iter().map(rule).collect()
}

pub(crate) fn valid(settings: &Map<String, Value>) -> bool {
    settings.get(KEY).is_none_or(|value| rules(value).is_some())
}

pub(crate) fn normalize(settings: &mut Map<String, Value>) {
    let normalized = settings.get(KEY).and_then(rules).unwrap_or_default();
    settings.insert(KEY.into(), Value::Array(normalized));
}
