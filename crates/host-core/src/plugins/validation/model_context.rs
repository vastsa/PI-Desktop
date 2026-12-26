use anyhow::{bail, Result};
use serde_json::{Map, Value};

use super::{require_permission, PluginManifest};

/// A model-context contribution is a grant, not a manifest-only capability:
/// declaring it without `agent.modelContext` would silently contribute nothing.
pub(super) fn validate(map: &Map<String, Value>, manifest: &PluginManifest) -> Result<()> {
    for name in ["modelContext", "sessionContext"] {
        if let Some(value) = map.get(name) {
            if value.as_bool() != Some(true) {
                bail!("PLUGIN_INVALID: contributes.{name} must be true");
            }
            require_permission(manifest, "agent.modelContext", "model context")?;
        }
    }
    Ok(())
}
