use super::{json, truncate_display_text, Value};

fn identifier(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 128)
}

pub(crate) fn source_details(details: &Value) -> Option<Value> {
    let mut compact = if details["automaticBackgroundCompletion"] == true {
        json!({"automaticBackgroundCompletion": true, "sourceTurnId": identifier(&details["sourceTurnId"])?})
    } else if details["automaticSubagentCompletion"] == true {
        let source = if let Some(items) = details["delegations"].as_array() {
            let first = identifier(&items.first()?["originTurnId"])?;
            if !items
                .iter()
                .all(|item| identifier(&item["originTurnId"]) == Some(first))
            {
                return None;
            }
            first
        } else {
            identifier(&details["sourceTurnId"])?
        };
        json!({"automaticSubagentCompletion": true, "sourceTurnId":source})
    } else {
        return None;
    };
    if let Some(root) = identifier(&details["requestId"]) {
        compact["requestId"] = json!(root);
    }
    Some(compact)
}

pub(super) fn preview_result(value: Value, limit: usize) -> Value {
    let compact = source_details(&value["details"]);
    let mut preview = preview_value(value, limit);
    if let Some(source) = compact {
        let details = &mut preview["details"];
        if !details.is_object() {
            *details = source;
        } else {
            if let Some(items) = details["delegations"].as_array() {
                if items.iter().any(|item| {
                    identifier(&item["originTurnId"]) != identifier(&source["sourceTurnId"])
                }) {
                    if let Some(object) = details.as_object_mut() {
                        object.remove("delegations");
                    }
                }
            }
            for key in [
                "sourceTurnId",
                "requestId",
                "automaticBackgroundCompletion",
                "automaticSubagentCompletion",
            ] {
                if let Some(value) = source.get(key) {
                    details[key] = value.clone();
                }
            }
        }
    }
    preview
}

pub(super) fn preview_value(value: Value, limit: usize) -> Value {
    fn walk(value: Value, budget: &mut usize) -> Value {
        if *budget == 0 {
            return Value::String("[truncated for display]".into());
        }
        match value {
            Value::String(text) => {
                let (clipped, _) = truncate_display_text(text, *budget);
                *budget = (*budget).saturating_sub(clipped.chars().count());
                Value::String(clipped)
            }
            Value::Array(items) => {
                let mut output = Vec::with_capacity(items.len().min(32));
                for item in items {
                    if *budget == 0 || output.len() >= 256 {
                        output.push(Value::String("[truncated for display]".into()));
                        break;
                    }
                    output.push(walk(item, budget));
                }
                Value::Array(output)
            }
            Value::Object(object) => {
                let mut output = serde_json::Map::new();
                for (key, item) in object {
                    if *budget == 0 || output.len() >= 256 {
                        output.insert("_truncated".into(), Value::Bool(true));
                        break;
                    }
                    output.insert(key, walk(item, budget));
                }
                Value::Object(output)
            }
            other => other,
        }
    }

    let mut budget = limit.max(1);
    walk(value, &mut budget)
}
