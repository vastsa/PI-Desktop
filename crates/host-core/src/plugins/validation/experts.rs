use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::Path;

use crate::plugins::install::safe_join;
use crate::plugins::manifest::PluginManifest;
use crate::plugins::validation::array_of;

const MAX_EXPERTS: usize = 16;
const MAX_VERSIONS: usize = 16;
const MAX_AVATAR_BYTES: u64 = 256 * 1024;
const ALLOWED_AVATAR_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "svg"];

fn is_expert_id(s: &str) -> bool {
    let mut chars = s.chars();
    s.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn is_version_key(s: &str) -> bool {
    let mut chars = s.chars();
    s.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn check_relative_asset(root: &Path, value: &Value, label: &str) -> Result<()> {
    let rel = value
        .as_str()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} must be a string"))?;
    let resolved =
        safe_join(root, rel).map_err(|e| anyhow!("PLUGIN_INVALID: {label} path invalid: {e}"))?;
    if !resolved.exists() {
        bail!("PLUGIN_INVALID: {label} file {rel} does not exist");
    }
    Ok(())
}

fn check_avatar_asset(root: &Path, value: &Value, label: &str) -> Result<()> {
    let rel = value
        .as_str()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} must be a string"))?;
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        bail!("PLUGIN_INVALID: {label} must not be empty");
    }
    let resolved = safe_join(root, trimmed)
        .map_err(|e| anyhow!("PLUGIN_INVALID: {label} path invalid: {e}"))?;
    let ext = resolved
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    if !ext
        .as_deref()
        .is_some_and(|e| ALLOWED_AVATAR_EXTENSIONS.contains(&e))
    {
        bail!(
            "PLUGIN_INVALID: {label} must reference a supported image (.png, .jpg, .jpeg, .webp, .gif, .svg)"
        );
    }
    let meta = std::fs::metadata(&resolved)
        .map_err(|_| anyhow!("PLUGIN_INVALID: {label} file {trimmed} does not exist"))?;
    if !meta.is_file() {
        bail!("PLUGIN_INVALID: {label} path {trimmed} must be a regular file");
    }
    if meta.len() == 0 || meta.len() > MAX_AVATAR_BYTES {
        bail!("PLUGIN_INVALID: {label} file {trimmed} exceeds {MAX_AVATAR_BYTES} bytes limit");
    }
    Ok(())
}

pub(crate) fn validate(
    root: &Path,
    _manifest: &PluginManifest,
    map: &Map<String, Value>,
) -> Result<()> {
    let Some(raw) = map.get("experts") else {
        return Ok(());
    };
    let entries = array_of(raw, "contributes.experts")?;
    if entries.len() > MAX_EXPERTS {
        bail!("PLUGIN_INVALID: contributes.experts exceeds limit of {MAX_EXPERTS}");
    }
    let mut seen_ids = HashSet::new();
    for entry in entries {
        let obj = entry.as_object().ok_or_else(|| {
            anyhow!("PLUGIN_INVALID: contributes.experts entries must be objects")
        })?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: expert entry requires string id"))?;
        if !is_expert_id(id) {
            bail!("PLUGIN_INVALID: invalid expert id {id}");
        }
        if !seen_ids.insert(id.to_string()) {
            bail!("PLUGIN_INVALID: duplicate expert id {id}");
        }
        let label = obj
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if label.is_empty() {
            bail!("PLUGIN_INVALID: expert {id} requires non-empty label");
        }
        if let Some(avatar_val) = obj.get("avatar").filter(|v| !v.is_null()) {
            check_avatar_asset(root, avatar_val, &format!("experts.{id}.avatar"))?;
        }
        let versions = obj
            .get("versions")
            .and_then(Value::as_object)
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: expert {id} requires versions object"))?;
        if versions.is_empty() || versions.len() > MAX_VERSIONS {
            bail!("PLUGIN_INVALID: expert {id} must declare 1..={MAX_VERSIONS} versions");
        }
        let latest = obj
            .get("latest")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: expert {id} requires latest version"))?;
        if !versions.contains_key(latest) {
            bail!("PLUGIN_INVALID: expert {id}.latest ({latest}) not present in versions");
        }
        for (ver, v_val) in versions {
            if !is_version_key(ver) {
                bail!("PLUGIN_INVALID: expert {id} has invalid version key {ver}");
            }
            let v_obj = v_val.as_object().ok_or_else(|| {
                anyhow!("PLUGIN_INVALID: expert {id} version {ver} must be an object")
            })?;
            if let Some(entry_val) = v_obj.get("entry") {
                check_relative_asset(root, entry_val, &format!("experts.{id}.{ver}.entry"))?;
            }
            if let Some(prompt_val) = v_obj.get("promptFile") {
                check_relative_asset(root, prompt_val, &format!("experts.{id}.{ver}.promptFile"))?;
            }
            if let Some(skills_val) = v_obj.get("skills") {
                for skill in array_of(skills_val, &format!("experts.{id}.{ver}.skills"))? {
                    check_relative_asset(root, skill, &format!("experts.{id}.{ver}.skills"))?;
                }
            }
        }
    }
    Ok(())
}
