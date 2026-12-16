use std::collections::HashSet;

use anyhow::{bail, Result};
use serde_json::{Map, Value};

use super::{array_of, is_contrib_id, PluginManifest};

fn text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        !text.trim().is_empty()
            && text.len() <= 128
            && !text.bytes().any(|byte| byte < 32 || byte == 127)
    })
}

fn label(value: &Value) -> bool {
    text(value)
        || value
            .as_object()
            .is_some_and(|labels| labels.len() == 2 && text(&value["en"]) && text(&value["zh-CN"]))
}

fn declared(map: &Map<String, Value>, group: &str, field: &str, id: &str) -> bool {
    map.get(group)
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item[field].as_str() == Some(id)))
}

fn valid_slot(entry: &Value, map: &Map<String, Value>) -> bool {
    let Some(fields) = entry.as_object() else {
        return false;
    };
    let allowed = [
        "id", "slot", "position", "title", "command", "items", "order", "tone",
    ];
    if fields.keys().any(|key| !allowed.contains(&key.as_str()))
        || !matches!(
            entry["slot"].as_str(),
            Some("userAction" | "assistantAction" | "composerControl")
        )
        || !matches!(entry["position"].as_str(), Some("left" | "right"))
        || !label(&entry["title"])
        || fields
            .get("order")
            .is_some_and(|order| !matches!(order.as_i64(), Some(-1000..=1000)))
    {
        return false;
    }
    let owned = |command: &Value| {
        command.as_str().is_some_and(|id| {
            !id.trim().is_empty()
                && !id.starts_with("builtin.")
                && !id.starts_with("extension:")
                && declared(map, "commands", "id", id)
        })
    };
    match (
        fields.get("command"),
        fields.get("items"),
        fields.get("tone"),
    ) {
        (None, None, None) => true,
        (Some(command), None, None) => owned(command),
        (None, None, Some(tone)) => matches!(
            tone.as_str(),
            Some("neutral" | "success" | "warning" | "error")
        ),
        (None, Some(items), None) => items.as_array().is_some_and(|items| {
            (1..=12).contains(&items.len())
                && items.iter().all(|item| {
                    item.as_object().is_some_and(|fields| fields.len() == 2)
                        && label(&item["title"])
                        && owned(&item["command"])
                })
        }),
        _ => false,
    }
}

pub(super) fn validate(map: &Map<String, Value>, manifest: &PluginManifest) -> Result<()> {
    if let Some(value) = map.get("uiSlots") {
        let slots = array_of(value, "contributes.uiSlots")?;
        let mut ids = HashSet::new();
        if slots.len() > 32
            || slots.iter().any(|slot| {
                let id = slot["id"].as_str().unwrap_or_default();
                !is_contrib_id(id) || !ids.insert(id) || !valid_slot(slot, map)
            })
        {
            bail!("PLUGIN_INVALID: invalid contributes.uiSlots");
        }
    }
    let Some(value) = map.get("rendererActivation") else {
        return Ok(());
    };
    let events = array_of(value, "contributes.rendererActivation")?;
    if manifest.renderer.is_none() || !(1..=32).contains(&events.len()) {
        bail!("PLUGIN_INVALID: rendererActivation requires a renderer and 1 to 32 events");
    }
    let prefix = format!("{}:", manifest.id);
    let mut keys = HashSet::new();
    for event in events {
        let key = event["key"].as_str().unwrap_or_default();
        let slot = event["slot"].as_str().unwrap_or_default();
        let valid = match slot {
            "toolCard" => declared(map, "agentTools", "name", key),
            "composerTrigger" => matches!(key, "@" | "#" | "/"),
            "blockRenderer" => key.strip_prefix(&prefix).is_some_and(|suffix| {
                !suffix.is_empty()
                    && suffix.bytes().all(|byte| {
                        byte.is_ascii_lowercase()
                            || byte.is_ascii_digit()
                            || matches!(byte, b'_' | b'-')
                    })
            }),
            _ => false,
        };
        if !valid
            || !text(&event["key"])
            || !keys.insert((slot, key))
            || event.as_object().is_none_or(|fields| fields.len() != 2)
        {
            bail!("PLUGIN_INVALID: invalid contributes.rendererActivation");
        }
    }
    Ok(())
}
