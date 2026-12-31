use anyhow::{anyhow, bail, Result};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use super::{array_of, is_contrib_id, require_permission, safe_join, validate_mcp_url};
use crate::plugins::manifest::PluginManifest;

const MAX_EXPERTS: usize = 16;
const MAX_VERSIONS: usize = 16;
const MAX_PRIVATE_TOOLS: usize = 32;
const MAX_PRIVATE_MCP_SERVERS: usize = 8;
const MAX_LOCAL_SUBAGENTS: usize = 16;
const MAX_CHECKS: usize = 16;
const MAX_AVATAR_BYTES: u64 = 256 * 1024;
const ALLOWED_AVATAR_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "svg"];

fn is_forbidden_js_key(s: &str) -> bool {
    matches!(s, "__proto__" | "constructor" | "prototype")
}

fn is_expert_id(s: &str) -> bool {
    let mut chars = s.chars();
    s.len() <= 64
        && !is_forbidden_js_key(s)
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn is_version_key(s: &str) -> bool {
    let mut chars = s.chars();
    s.len() <= 64
        && !is_forbidden_js_key(s)
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_safe_identifier(s: &str) -> bool {
    is_contrib_id(s) && !is_forbidden_js_key(s)
}

fn normalize_wire_segment(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn is_env_key(s: &str) -> bool {
    let mut chars = s.chars();
    !s.is_empty()
        && s.len() <= 128
        && !is_forbidden_js_key(s)
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn is_header_key(s: &str) -> bool {
    let mut chars = s.chars();
    !s.is_empty()
        && s.len() <= 128
        && !is_forbidden_js_key(s)
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn is_protected_env_key(s: &str) -> bool {
    matches!(
        s.to_ascii_uppercase().as_str(),
        "LD_PRELOAD"
            | "LD_LIBRARY_PATH"
            | "DYLD_INSERT_LIBRARIES"
            | "DYLD_LIBRARY_PATH"
            | "NODE_OPTIONS"
            | "BASH_ENV"
            | "ENV"
            | "PYTHONSTARTUP"
            | "PATH"
            | "PATHEXT"
            | "COMSPEC"
            | "SYSTEMROOT"
            | "PI_PLUGIN_ID"
    )
}

fn has_control_break(s: &str) -> bool {
    s.contains('\r') || s.contains('\n')
}

fn validate_string_or_setting_ref(value: &Value, label: &str, reject_crlf: bool) -> Result<()> {
    match value {
        Value::String(s) => {
            if s.contains('\0') {
                bail!("PLUGIN_INVALID: {label} must not contain NUL bytes");
            }
            if reject_crlf && has_control_break(s) {
                bail!("PLUGIN_INVALID: {label} must not contain CR/LF characters");
            }
            Ok(())
        }
        Value::Object(map) => {
            if map.len() != 1 {
                bail!("PLUGIN_INVALID: {label} must be a string or {{ \"setting\": \"<key>\" }}");
            }
            let setting = map
                .get("setting")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    anyhow!("PLUGIN_INVALID: {label} setting reference must be a non-empty string")
                })?;
            if is_forbidden_js_key(setting) {
                bail!("PLUGIN_INVALID: {label} setting reference uses forbidden key");
            }
            Ok(())
        }
        _ => bail!("PLUGIN_INVALID: {label} must be a string or {{ \"setting\": \"<key>\" }}"),
    }
}

fn resolve_confined_asset(
    root: &Path,
    canonical_root: &Path,
    rel: &str,
    label: &str,
) -> Result<PathBuf> {
    let joined =
        safe_join(root, rel).map_err(|e| anyhow!("PLUGIN_INVALID: {label} path invalid: {e}"))?;
    let canonical = std::fs::canonicalize(&joined)
        .map_err(|_| anyhow!("PLUGIN_INVALID: {label} file {rel} does not exist"))?;
    if !canonical.starts_with(canonical_root) {
        bail!("PLUGIN_INVALID: {label} file {rel} resolves outside the plugin package");
    }
    Ok(canonical)
}

fn check_relative_asset(
    root: &Path,
    canonical_root: &Path,
    value: &Value,
    label: &str,
) -> Result<()> {
    let rel = value
        .as_str()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} must be a string"))?;
    let canonical = resolve_confined_asset(root, canonical_root, rel, label)?;
    if !canonical.exists() {
        bail!("PLUGIN_INVALID: {label} file {rel} does not exist");
    }
    Ok(())
}

fn svg_event_handler_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\bon[a-z]+\s*=").expect("valid svg event handler regex"))
}

fn svg_href_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:^|[\s<])(?:[a-z0-9_-]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))"#,
        )
        .expect("valid svg href regex")
    })
}

fn svg_script_entity_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:<\s*[^>\s]*&#|script[^<>]*&#|&#[x0-9a-f;]+[^<>]*script)")
            .expect("valid svg entity regex")
    })
}

fn validate_svg_avatar(bytes: &[u8], label: &str) -> Result<()> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| anyhow!("PLUGIN_INVALID: {label} SVG must be valid UTF-8"))?;
    let lower = text.to_ascii_lowercase();
    if !lower.contains("<svg") {
        bail!("PLUGIN_INVALID: {label} SVG must contain an <svg> root element");
    }
    for forbidden in [
        "<script",
        ":script",
        "foreignobject",
        "<iframe",
        "<object",
        "<embed",
        "<animate",
        "<set",
        "javascript:",
        "vbscript:",
        "data:text/html",
    ] {
        if lower.contains(forbidden) {
            bail!("PLUGIN_INVALID: {label} SVG contains disallowed content ({forbidden})");
        }
    }
    if svg_event_handler_re().is_match(text) {
        bail!("PLUGIN_INVALID: {label} SVG must not contain inline event handlers");
    }
    if svg_script_entity_re().is_match(text) {
        bail!("PLUGIN_INVALID: {label} SVG contains disallowed entity encoding");
    }
    for caps in svg_href_re().captures_iter(text) {
        let raw_val = caps
            .get(1)
            .or_else(|| caps.get(2))
            .or_else(|| caps.get(3))
            .map(|m| m.as_str())
            .unwrap_or("");
        if raw_val.contains("&#") {
            bail!("PLUGIN_INVALID: {label} SVG href must not contain numeric character entities");
        }
        let compact: String = raw_val
            .chars()
            .filter(|c| !c.is_ascii_whitespace() && !c.is_ascii_control())
            .collect::<String>()
            .to_ascii_lowercase();
        if compact.starts_with("http://")
            || compact.starts_with("https://")
            || compact.starts_with("//")
            || compact.starts_with("javascript:")
            || compact.starts_with("vbscript:")
            || compact.starts_with("data:text/html")
        {
            bail!("PLUGIN_INVALID: {label} SVG href must not reference external or active URIs");
        }
    }
    Ok(())
}

fn validate_avatar_bytes(ext: &str, bytes: &[u8], label: &str) -> Result<()> {
    match ext {
        "png" => {
            if !bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
                bail!("PLUGIN_INVALID: {label} content does not match PNG signature");
            }
        }
        "jpg" | "jpeg" => {
            if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
                bail!("PLUGIN_INVALID: {label} content does not match JPEG signature");
            }
        }
        "gif" => {
            if !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
                bail!("PLUGIN_INVALID: {label} content does not match GIF signature");
            }
        }
        "webp" => {
            if !(bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP") {
                bail!("PLUGIN_INVALID: {label} content does not match WEBP signature");
            }
        }
        "svg" => validate_svg_avatar(bytes, label)?,
        _ => bail!(
            "PLUGIN_INVALID: {label} must reference a supported image (.png, .jpg, .jpeg, .webp, .gif, .svg)"
        ),
    }
    Ok(())
}

fn check_avatar_asset(
    root: &Path,
    canonical_root: &Path,
    value: &Value,
    label: &str,
) -> Result<()> {
    let rel = value
        .as_str()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} must be a string"))?;
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        bail!("PLUGIN_INVALID: {label} must not be empty");
    }
    let ext = Path::new(trimmed)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    let Some(ext) = ext.filter(|e| ALLOWED_AVATAR_EXTENSIONS.contains(&e.as_str())) else {
        bail!(
            "PLUGIN_INVALID: {label} must reference a supported image (.png, .jpg, .jpeg, .webp, .gif, .svg)"
        );
    };
    let canonical = resolve_confined_asset(root, canonical_root, trimmed, label)?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|_| anyhow!("PLUGIN_INVALID: {label} file {trimmed} does not exist"))?;
    if !meta.is_file() {
        bail!("PLUGIN_INVALID: {label} path {trimmed} must be a regular file");
    }
    if meta.len() == 0 || meta.len() > MAX_AVATAR_BYTES {
        bail!("PLUGIN_INVALID: {label} file {trimmed} exceeds {MAX_AVATAR_BYTES} bytes limit");
    }
    let bytes = std::fs::read(&canonical)
        .map_err(|_| anyhow!("PLUGIN_INVALID: {label} file {trimmed} cannot be read"))?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_AVATAR_BYTES {
        bail!("PLUGIN_INVALID: {label} file {trimmed} exceeds {MAX_AVATAR_BYTES} bytes limit");
    }
    validate_avatar_bytes(&ext, &bytes, label)
}

fn validate_non_empty_string_array(value: &Value, label: &str) -> Result<Vec<String>> {
    let entries = array_of(value, label)?;
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let s = entry
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} entries must be non-empty strings"))?;
        out.push(s.to_string());
    }
    Ok(out)
}

struct DeclaredExpertResources {
    tools: HashSet<String>,
    mcp: HashSet<String>,
    skills: HashSet<String>,
}

fn validate_role_grant_refs(
    grant_obj: &Map<String, Value>,
    declared: &DeclaredExpertResources,
    label: &str,
) -> Result<()> {
    if let Some(tools_val) = grant_obj.get("tools") {
        for tool in array_of(tools_val, &format!("{label}.tools"))? {
            let name = tool
                .as_str()
                .filter(|s| declared.tools.contains(*s))
                .ok_or_else(|| {
                    anyhow!("PLUGIN_INVALID: {label}.tools references undeclared private tool")
                })?;
            let _ = name;
        }
    }
    if let Some(mcp_val) = grant_obj.get("mcp") {
        for mcp_id in array_of(mcp_val, &format!("{label}.mcp"))? {
            let id = mcp_id
                .as_str()
                .filter(|s| declared.mcp.contains(*s))
                .ok_or_else(|| {
                    anyhow!("PLUGIN_INVALID: {label}.mcp references undeclared private MCP server")
                })?;
            let _ = id;
        }
    }
    if let Some(skills_val) = grant_obj.get("skills") {
        for skill in array_of(skills_val, &format!("{label}.skills"))? {
            let path = skill
                .as_str()
                .filter(|s| declared.skills.contains(*s))
                .ok_or_else(|| {
                    anyhow!("PLUGIN_INVALID: {label}.skills references undeclared private skill")
                })?;
            let _ = path;
        }
    }
    Ok(())
}

fn validate_private_tools(
    plugin_id: &str,
    expert_id: &str,
    ver: &str,
    v_obj: &Map<String, Value>,
) -> Result<HashSet<String>> {
    let mut seen_names = HashSet::new();
    let Some(raw) = v_obj.get("privateTools") else {
        return Ok(seen_names);
    };
    let label = format!("experts.{expert_id}.{ver}.privateTools");
    let entries = array_of(raw, &label)?;
    if entries.len() > MAX_PRIVATE_TOOLS {
        bail!("PLUGIN_INVALID: {label} exceeds limit of {MAX_PRIVATE_TOOLS}");
    }
    let mut seen_wire_names = HashSet::new();
    let plugin_seg = normalize_wire_segment(plugin_id);
    let expert_seg = normalize_wire_segment(expert_id);
    for entry in entries {
        let obj = entry
            .as_object()
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} entries must be objects"))?;
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| is_safe_identifier(n))
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} entry has missing or invalid name"))?;
        let desc = obj
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if desc.is_none() {
            bail!("PLUGIN_INVALID: {label}.{name} requires a non-empty description");
        }
        if let Some(risk) = obj.get("risk") {
            let Some(risk_str) = risk.as_str() else {
                bail!("PLUGIN_INVALID: {label}.{name}.risk must be low, medium, or high");
            };
            if !matches!(risk_str, "low" | "medium" | "high") {
                bail!("PLUGIN_INVALID: {label}.{name}.risk must be low, medium, or high");
            }
        }
        if let Some(plan_safe) = obj.get("planSafeActions") {
            validate_non_empty_string_array(plan_safe, &format!("{label}.{name}.planSafeActions"))?;
        }
        if let Some(schema) = obj.get("schema") {
            if !schema.is_object() {
                bail!("PLUGIN_INVALID: {label}.{name}.schema must be an object");
            }
        }
        if !seen_names.insert(name.to_string()) {
            bail!("PLUGIN_INVALID: {label} contains duplicate tool {name}");
        }
        let wire_name = format!(
            "expert_{plugin_seg}_{expert_seg}_{}",
            normalize_wire_segment(name)
        );
        if !seen_wire_names.insert(wire_name) {
            bail!("PLUGIN_INVALID: {label} tool {name} collides with another tool's wire name");
        }
    }
    Ok(seen_names)
}

fn validate_private_mcp_servers(
    root: &Path,
    canonical_root: &Path,
    expert_id: &str,
    ver: &str,
    v_obj: &Map<String, Value>,
) -> Result<HashSet<String>> {
    let mut seen_ids = HashSet::new();
    let Some(raw) = v_obj.get("privateMcpServers") else {
        return Ok(seen_ids);
    };
    let label = format!("experts.{expert_id}.{ver}.privateMcpServers");
    let entries = array_of(raw, &label)?;
    if entries.len() > MAX_PRIVATE_MCP_SERVERS {
        bail!("PLUGIN_INVALID: {label} exceeds limit of {MAX_PRIVATE_MCP_SERVERS}");
    }
    let mut seen_normalized_ids = HashSet::new();
    for entry in entries {
        let obj = entry
            .as_object()
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} entries must be objects"))?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| is_safe_identifier(id))
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} server id is missing or invalid"))?;
        if !seen_ids.insert(id.to_string()) {
            bail!("PLUGIN_INVALID: {label} contains duplicate server id {id}");
        }
        let normalized_id = normalize_wire_segment(id);
        if !seen_normalized_ids.insert(normalized_id) {
            bail!("PLUGIN_INVALID: {label} server id {id} collides with another server's normalized id");
        }
        match obj.get("transport").and_then(Value::as_str) {
            Some("stdio") => {
                if obj.contains_key("url") || obj.contains_key("headers") {
                    bail!("PLUGIN_INVALID: {label}.{id} must not set url or headers");
                }
                let raw_command = obj
                    .get("command")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label}.{id} requires command"))?;
                if raw_command.contains('\0') || has_control_break(raw_command) {
                    bail!("PLUGIN_INVALID: {label}.{id} command must not contain NUL, CR, or LF characters");
                }
                let command = raw_command.trim();
                if command.is_empty() {
                    bail!("PLUGIN_INVALID: {label}.{id} requires command");
                }
                if command.contains('/') || command.contains('\\') {
                    let resolved = resolve_confined_asset(
                        root,
                        canonical_root,
                        command,
                        &format!("{label}.{id}.command"),
                    )?;
                    if !resolved.exists() {
                        bail!("PLUGIN_INVALID: {label}.{id} command missing: {command}");
                    }
                } else if command == "."
                    || command == ".."
                    || !command
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
                {
                    bail!("PLUGIN_INVALID: {label}.{id} command is not a valid executable name");
                }
                if let Some(args) = obj.get("args") {
                    for arg in array_of(args, &format!("{label}.{id}.args"))? {
                        let s = arg.as_str().ok_or_else(|| {
                            anyhow!("PLUGIN_INVALID: {label}.{id} args must be strings")
                        })?;
                        if s.contains('\0') || has_control_break(s) {
                            bail!("PLUGIN_INVALID: {label}.{id} args must not contain NUL, CR, or LF characters");
                        }
                    }
                }
                if let Some(env_val) = obj.get("env") {
                    let env_map = env_val.as_object().ok_or_else(|| {
                        anyhow!("PLUGIN_INVALID: {label}.{id}.env must be an object")
                    })?;
                    for (k, v) in env_map {
                        if !is_env_key(k) {
                            bail!("PLUGIN_INVALID: {label}.{id}.env has invalid key {k}");
                        }
                        if is_protected_env_key(k) {
                            bail!("PLUGIN_INVALID: {label}.{id}.env key {k} is protected and cannot be overridden");
                        }
                        validate_string_or_setting_ref(v, &format!("{label}.{id}.env.{k}"), false)?;
                    }
                }
            }
            Some("http") => {
                if obj.contains_key("command")
                    || obj.contains_key("args")
                    || obj.contains_key("env")
                {
                    bail!("PLUGIN_INVALID: {label}.{id} must not set command, args or env");
                }
                let url = obj
                    .get("url")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label}.{id} requires url"))?;
                if url.contains('\0') {
                    bail!("PLUGIN_INVALID: {label}.{id} url must not contain NUL bytes");
                }
                validate_mcp_url(id, url)?;
                if let Some(headers_val) = obj.get("headers") {
                    let headers_map = headers_val.as_object().ok_or_else(|| {
                        anyhow!("PLUGIN_INVALID: {label}.{id}.headers must be an object")
                    })?;
                    for (k, v) in headers_map {
                        if !is_header_key(k) {
                            bail!("PLUGIN_INVALID: {label}.{id}.headers has invalid key {k}");
                        }
                        validate_string_or_setting_ref(
                            v,
                            &format!("{label}.{id}.headers.{k}"),
                            true,
                        )?;
                    }
                }
            }
            _ => bail!("PLUGIN_INVALID: {label}.{id} transport must be stdio or http"),
        }
    }
    Ok(seen_ids)
}

fn validate_subagents(
    root: &Path,
    canonical_root: &Path,
    expert_id: &str,
    ver: &str,
    v_obj: &Map<String, Value>,
    declared: &DeclaredExpertResources,
) -> Result<HashSet<String>> {
    let mut seen_names = HashSet::new();
    let Some(raw) = v_obj.get("subagents") else {
        return Ok(seen_names);
    };
    let label = format!("experts.{expert_id}.{ver}.subagents");
    let obj = raw
        .as_object()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} must be an object"))?;
    if let Some(inherit_global) = obj.get("inheritGlobal") {
        if !inherit_global.is_boolean() {
            bail!("PLUGIN_INVALID: {label}.inheritGlobal must be a boolean");
        }
    }
    let Some(local_raw) = obj.get("local") else {
        return Ok(seen_names);
    };
    let entries = array_of(local_raw, &format!("{label}.local"))?;
    if entries.len() > MAX_LOCAL_SUBAGENTS {
        bail!("PLUGIN_INVALID: {label}.local exceeds limit of {MAX_LOCAL_SUBAGENTS}");
    }
    for entry in entries {
        let sub = entry
            .as_object()
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label}.local entries must be objects"))?;
        let name = sub
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| is_safe_identifier(n))
            .ok_or_else(|| {
                anyhow!("PLUGIN_INVALID: {label}.local entry has missing or invalid name")
            })?;
        if name == "main" {
            bail!("PLUGIN_INVALID: {label}.local cannot use reserved role name \"main\"");
        }
        let desc = sub
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if desc.is_none() {
            bail!("PLUGIN_INVALID: {label}.local.{name} requires a non-empty description");
        }
        if !seen_names.insert(name.to_string()) {
            bail!("PLUGIN_INVALID: {label}.local contains duplicate role {name}");
        }
        if let Some(prompt_val) = sub.get("prompt") {
            if !prompt_val.is_string() {
                bail!("PLUGIN_INVALID: {label}.local.{name}.prompt must be a string");
            }
        }
        if let Some(prompt_val) = sub.get("promptFile").filter(|v| !v.is_null()) {
            check_relative_asset(
                root,
                canonical_root,
                prompt_val,
                &format!("{label}.local.{name}.promptFile"),
            )?;
        }
        if let Some(builtin_tools) = sub.get("builtinTools") {
            validate_non_empty_string_array(
                builtin_tools,
                &format!("{label}.local.{name}.builtinTools"),
            )?;
        }
        if let Some(model) = sub.get("model") {
            if model
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
            {
                bail!("PLUGIN_INVALID: {label}.local.{name}.model must be a non-empty string");
            }
        }
        if let Some(thinking) = sub.get("thinkingLevel") {
            if thinking
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
            {
                bail!(
                    "PLUGIN_INVALID: {label}.local.{name}.thinkingLevel must be a non-empty string"
                );
            }
        }
        validate_role_grant_refs(sub, declared, &format!("{label}.local.{name}"))?;
    }
    Ok(seen_names)
}

fn validate_roles_and_checks(
    expert_id: &str,
    ver: &str,
    v_obj: &Map<String, Value>,
    declared: &DeclaredExpertResources,
    local_subagents: &HashSet<String>,
) -> Result<()> {
    if let Some(roles_val) = v_obj.get("roles") {
        let label = format!("experts.{expert_id}.{ver}.roles");
        let roles = roles_val
            .as_object()
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} must be an object"))?;
        for (role_key, grant_val) in roles {
            if !is_safe_identifier(role_key) {
                bail!("PLUGIN_INVALID: {label} has invalid role key {role_key}");
            }
            if role_key != "main" && !local_subagents.contains(role_key) {
                bail!("PLUGIN_INVALID: {label} references unknown role {role_key}");
            }
            let grant_obj = grant_val
                .as_object()
                .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label}.{role_key} must be an object"))?;
            validate_role_grant_refs(grant_obj, declared, &format!("{label}.{role_key}"))?;
        }
    }
    if let Some(checks_val) = v_obj.get("checks") {
        let label = format!("experts.{expert_id}.{ver}.checks");
        let entries = array_of(checks_val, &label)?;
        if entries.len() > MAX_CHECKS {
            bail!("PLUGIN_INVALID: {label} exceeds limit of {MAX_CHECKS}");
        }
        let mut seen_ids = HashSet::new();
        for entry in entries {
            let obj = entry
                .as_object()
                .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} entries must be objects"))?;
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| is_safe_identifier(id))
                .ok_or_else(|| {
                    anyhow!("PLUGIN_INVALID: {label} entry has missing or invalid id")
                })?;
            if !seen_ids.insert(id) {
                bail!("PLUGIN_INVALID: {label} contains duplicate check id {id}");
            }
            let applies_raw = obj.get("appliesTo").ok_or_else(|| {
                anyhow!("PLUGIN_INVALID: {label}.{id}.appliesTo must be a non-empty array")
            })?;
            let applies = array_of(applies_raw, &format!("{label}.{id}.appliesTo"))?;
            if applies.is_empty() {
                bail!("PLUGIN_INVALID: {label}.{id}.appliesTo must be a non-empty array");
            }
            for surface in applies {
                let Some(s) = surface.as_str() else {
                    bail!("PLUGIN_INVALID: {label}.{id}.appliesTo contains invalid surface");
                };
                if !matches!(s, "delivery" | "planDraft" | "goalStage") {
                    bail!("PLUGIN_INVALID: {label}.{id}.appliesTo contains invalid surface {s}");
                }
            }
            if let Some(required) = obj.get("required") {
                if !required.is_boolean() {
                    bail!("PLUGIN_INVALID: {label}.{id}.required must be a boolean");
                }
            }
            if let Some(timeout_ms) = obj.get("timeoutMs") {
                let valid = timeout_ms
                    .as_f64()
                    .is_some_and(|v| v.is_finite() && v > 0.0);
                if !valid {
                    bail!(
                        "PLUGIN_INVALID: {label}.{id}.timeoutMs must be a positive finite number"
                    );
                }
            }
        }
    }
    Ok(())
}

fn validate_expert_translation(value: &Value, path: &str) -> Result<()> {
    let fields = value
        .as_object()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: {path} must be an object"))?;
    for (key, text) in fields {
        if !matches!(key.as_str(), "label" | "description") {
            bail!("PLUGIN_INVALID: {path} has unknown field {key}");
        }
        if !text.is_string() {
            bail!("PLUGIN_INVALID: {path}.{key} must be a string");
        }
    }
    Ok(())
}

fn validate_expert_display(id: &str, obj: &Map<String, Value>) -> Result<()> {
    let label = obj.get("label").and_then(Value::as_str).unwrap_or("");
    if label.trim().is_empty() {
        bail!("PLUGIN_INVALID: expert {id} requires non-empty label");
    }
    let Some(raw) = obj.get("i18n") else {
        return Ok(());
    };
    let translations = raw
        .as_object()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: expert {id}.i18n must be an object"))?;
    for (locale, entry) in translations {
        if locale.trim().is_empty() || is_forbidden_js_key(locale) {
            bail!("PLUGIN_INVALID: expert {id}.i18n has invalid locale {locale}");
        }
        validate_expert_translation(entry, &format!("expert {id}.i18n.{locale}"))?;
    }
    Ok(())
}

pub(crate) fn validate(
    root: &Path,
    manifest: &PluginManifest,
    map: &Map<String, Value>,
) -> Result<()> {
    let Some(raw) = map.get("experts") else {
        return Ok(());
    };
    let entries = array_of(raw, "contributes.experts")?;
    if entries.len() > MAX_EXPERTS {
        bail!("PLUGIN_INVALID: contributes.experts exceeds limit of {MAX_EXPERTS}");
    }
    if entries.is_empty() {
        return Ok(());
    }
    require_permission(manifest, "agent.expert", "session experts")?;
    let canonical_root = std::fs::canonicalize(root)
        .map_err(|_| anyhow!("PLUGIN_INVALID: plugin package root cannot be resolved"))?;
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
        validate_expert_display(id, obj)?;
        if let Some(avatar_val) = obj.get("avatar").filter(|v| !v.is_null()) {
            check_avatar_asset(
                root,
                &canonical_root,
                avatar_val,
                &format!("experts.{id}.avatar"),
            )?;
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
            if let Some(entry_val) = v_obj.get("entry").filter(|v| !v.is_null()) {
                check_relative_asset(
                    root,
                    &canonical_root,
                    entry_val,
                    &format!("experts.{id}.{ver}.entry"),
                )?;
            }
            if let Some(prompt_val) = v_obj.get("promptFile").filter(|v| !v.is_null()) {
                check_relative_asset(
                    root,
                    &canonical_root,
                    prompt_val,
                    &format!("experts.{id}.{ver}.promptFile"),
                )?;
            }
            let mut declared_skills = HashSet::new();
            if let Some(skills_val) = v_obj.get("skills") {
                for skill in array_of(skills_val, &format!("experts.{id}.{ver}.skills"))? {
                    check_relative_asset(
                        root,
                        &canonical_root,
                        skill,
                        &format!("experts.{id}.{ver}.skills"),
                    )?;
                    if let Some(rel) = skill.as_str() {
                        declared_skills.insert(rel.to_string());
                    }
                }
            }
            let declared = DeclaredExpertResources {
                tools: validate_private_tools(&manifest.id, id, ver, v_obj)?,
                mcp: validate_private_mcp_servers(root, &canonical_root, id, ver, v_obj)?,
                skills: declared_skills,
            };
            let local_subagents =
                validate_subagents(root, &canonical_root, id, ver, v_obj, &declared)?;
            validate_roles_and_checks(id, ver, v_obj, &declared, &local_subagents)?;
        }
    }
    Ok(())
}
