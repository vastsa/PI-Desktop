use anyhow::{bail, Result};
use serde_json::{Map, Value};

pub(super) fn validate(view: &Map<String, Value>, id: &str) -> Result<()> {
    let layout = view.get("layout");
    if layout.is_some_and(|value| value.as_str() != Some("focus")) {
        bail!("PLUGIN_INVALID: view {id} layout must be focus");
    }
    let sidebar_entry = view.get("sidebarEntry");
    if sidebar_entry.is_some_and(|value| !value.is_boolean()) {
        bail!("PLUGIN_INVALID: view {id} sidebarEntry must be a boolean");
    }
    if view.get("placement").and_then(Value::as_str) == Some("sidebar") {
        if layout.is_some() || sidebar_entry.is_some() {
            bail!("PLUGIN_INVALID: view {id} layout/sidebarEntry require workPanel placement");
        }
        if view
            .get("acceptsTranscriptSelection")
            .and_then(Value::as_bool)
            == Some(true)
        {
            bail!("PLUGIN_INVALID: view {id} cannot accept transcript selection in the sidebar");
        }
    }
    Ok(())
}
