use anyhow::{bail, Result};
use serde_json::{Map, Value};

use super::is_contrib_id;

pub(super) fn validate(view: &Map<String, Value>, id: &str) -> Result<()> {
    let layout = view.get("layout");
    if layout.is_some_and(|value| !matches!(value.as_str(), Some("focus" | "wideSplit" | "split")))
    {
        bail!("PLUGIN_INVALID: view {id} layout must be one of: focus, wideSplit, split");
    }
    let sidebar_entry = view.get("sidebarEntry");
    if sidebar_entry.is_some_and(|value| !value.is_boolean()) {
        bail!("PLUGIN_INVALID: view {id} sidebarEntry must be a boolean");
    }
    if view.get("placement").and_then(Value::as_str) == Some("sidebar")
        && (layout.is_some() || sidebar_entry.is_some())
    {
        bail!("PLUGIN_INVALID: view {id} layout and sidebarEntry require workPanel placement");
    }
    if let Some(target) = view.get("dockTarget") {
        if view.get("placement").and_then(Value::as_str) != Some("sidebar") {
            bail!("PLUGIN_INVALID: view {id} dockTarget is only supported in the sidebar");
        }
        if !target.as_str().is_some_and(is_contrib_id) {
            bail!("PLUGIN_INVALID: view {id} dockTarget must be a valid view id of this plugin");
        }
        if target.as_str() == Some(id) {
            bail!("PLUGIN_INVALID: view {id} dockTarget cannot point to itself");
        }
    }
    if view.get("placement").and_then(Value::as_str) == Some("sidebar")
        && view
            .get("acceptsTranscriptSelection")
            .and_then(Value::as_bool)
            == Some(true)
    {
        bail!("PLUGIN_INVALID: view {id} cannot accept transcript selection in the sidebar");
    }
    Ok(())
}
