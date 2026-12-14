use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};
use std::collections::HashSet;

use super::{array_of, is_contrib_id, require_permission, PluginManifest};

fn title(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        !text.trim().is_empty() && text.len() <= 256 && !text.bytes().any(|b| b.is_ascii_control())
    })
}

fn integer(value: &Value, min: i32, max: i32) -> bool {
    value
        .as_f64()
        .is_some_and(|v| v.fract() == 0.0 && v >= f64::from(min) && v <= f64::from(max))
}

pub(super) fn validate(map: &Map<String, Value>, manifest: &PluginManifest) -> Result<()> {
    let Some(cards) = map.get("contextCards") else {
        return Ok(());
    };
    let entries = array_of(cards, "contributes.contextCards")?;
    if entries.len() > 8 {
        bail!("PLUGIN_INVALID: at most 8 context cards per plugin");
    }
    if !entries.is_empty() {
        require_permission(manifest, "ui.contextCards", "context cards")?;
    }
    let mut seen = HashSet::new();
    for entry in entries {
        let bad = || anyhow!("PLUGIN_INVALID: invalid context card declaration");
        let group = entry.as_object().ok_or_else(bad)?;
        let id = entry["id"]
            .as_str()
            .filter(|v| is_contrib_id(v))
            .ok_or_else(bad)?;
        let label = &entry["title"];
        let inline = group.get("layout").and_then(Value::as_str) == Some("inlineList");
        if !seen.insert(id)
            || group.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "id" | "title"
                        | "previewCount"
                        | "order"
                        | "onAction"
                        | "layout"
                        | "maxVisibleRows"
                        | "rowStyle"
                )
            })
            || !(title(label)
                || label.as_object().is_some_and(|labels| {
                    labels
                        .keys()
                        .all(|key| matches!(key.as_str(), "en" | "zh-CN" | "ru"))
                        && title(&label["en"])
                        && title(&label["zh-CN"])
                        && labels.get("ru").is_none_or(title)
                }))
            || group
                .get("previewCount")
                .is_some_and(|v| !integer(v, 1, 10))
            || group
                .get("order")
                .is_some_and(|v| !integer(v, -10_000, 10_000))
            || group
                .get("onAction")
                .is_some_and(|v| !v.as_str().is_some_and(is_contrib_id))
            || (group.contains_key("layout") && !inline)
            || group.get("maxVisibleRows").is_some_and(|v| {
                !inline
                    || !v
                        .as_f64()
                        .is_some_and(|n| (3.0..=8.0).contains(&n) && (n * 2.0).fract() == 0.0)
            })
            || group.get("rowStyle").is_some_and(|v| {
                !inline
                    || !matches!(
                        v.as_str(),
                        Some(
                            "compact"
                                | "collaboration"
                                | "fileChange"
                                | "activity"
                                | "checklist"
                                | "keyValue"
                        )
                    )
            })
        {
            return Err(bad());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn accepts(cards: Value, permissions: Value) -> bool {
        let manifest: PluginManifest = serde_json::from_value(json!({
            "schemaVersion":1, "id":"test.cards", "name":"Cards", "version":"1.0.0",
            "main":"main.js", "permissions":permissions,
        }))
        .unwrap();
        validate(
            json!({"contextCards":cards}).as_object().unwrap(),
            &manifest,
        )
        .is_ok()
    }

    #[test]
    fn context_cards_require_strict_bounded_declarations_and_consent() {
        let perms = json!(["ui.contextCards"]);
        let group = json!({"id":"tasks", "title":{"en":"Tasks","zh-CN":"任务"}, "onAction":"open", "previewCount":3, "order":-2});
        assert!(accepts(json!([group]), perms.clone()));
        assert!(accepts(json!([]), json!([])));
        assert!(!accepts(json!([group]), json!(["ui.view"])));
        assert!(!accepts(json!([group, group]), perms.clone()));
        assert!(accepts(
            json!([{ "id":"list", "title":"T", "layout":"inlineList", "maxVisibleRows":5.5, "rowStyle":"activity" }]),
            perms.clone()
        ));
        for invalid in [
            json!({"id":"x","title":"T","entry":"main.js"}),
            json!({"id":"x","title":"T","previewCount":0}),
            json!({"id":"x","title":{"en":"T"}}),
            json!({"id":"x","title":"字".repeat(90)}),
            json!({"id":"x","title":"T","onAction":"shell.run"}),
            json!({"id":"x","title":"T","maxVisibleRows":5.5}),
            json!({"id":"x","title":"T","layout":"inlineList","maxVisibleRows":5.2}),
            json!({"id":"x","title":"T","layout":"inlineList","maxVisibleRows":9}),
            json!({"id":"x","title":"T","layout":"inlineList","rowStyle":"custom"}),
        ] {
            assert!(!accepts(json!([invalid]), perms.clone()));
        }
    }
}
