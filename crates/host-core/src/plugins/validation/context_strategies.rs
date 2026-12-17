use super::*;

pub(super) fn validate(map: &serde_json::Map<String, Value>) -> Result<()> {
    let Some(value) = map.get("contextStrategies") else {
        return Ok(());
    };
    let entries = array_of(value, "contributes.contextStrategies")?;
    if entries.len() > 8
        || (!entries.is_empty()
            && map
                .get("agentExtensions")
                .and_then(Value::as_array)
                .is_none_or(|list| list.is_empty()))
    {
        bail!(
            "PLUGIN_INVALID: contextStrategies requires agentExtensions and allows up to 8 entries"
        );
    }
    let mut ids = std::collections::HashSet::new();
    for entry in entries {
        let id = entry["id"].as_str().unwrap_or_default();
        let name = entry["name"].as_str().unwrap_or_default();
        if !is_contrib_id(id)
            || !ids.insert(id)
            || entry["apiVersion"].as_u64() != Some(1)
            || name.trim().is_empty()
            || name.chars().count() > 80
            || entry.get("description").is_some_and(|description| {
                description
                    .as_str()
                    .is_none_or(|text| text.chars().count() > 512)
            })
        {
            bail!("PLUGIN_INVALID: invalid or duplicate context strategy");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_strategy_requires_a_unique_versioned_extension() {
        let item = serde_json::json!({ "id": "notes", "name": "Notes", "apiVersion": 1 });
        let mut manifest = serde_json::json!({"contextStrategies": [item]});
        assert!(validate(manifest.as_object().unwrap()).is_err());
        manifest["agentExtensions"] = serde_json::json!(["agent.ts"]);
        assert!(validate(manifest.as_object().unwrap()).is_ok());
        manifest["contextStrategies"] = serde_json::json!([item, item]);
        assert!(validate(manifest.as_object().unwrap()).is_err());
    }
}
