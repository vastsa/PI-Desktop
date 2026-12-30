mod extension_loading;
mod model_fallbacks;
#[cfg(test)]
mod private_skill_tests;
mod private_skills;
mod save;

pub(crate) use private_skills::SourceKind;

use crate::activation::ActivationScope;
use crate::agent_capabilities::{
    capability_dir, file_timestamp, parse_front_matter, slugify, sorted_files, CapabilityLevel,
    CapabilityState,
};
use anyhow::{bail, Result};
use chrono::Utc;
use extension_loading::SubagentExtensionLoading;
use private_skills::{Binding, PrivateSkill, PrivateSkills};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

const MAX_USER_SUBAGENTS: usize = 64;
pub const MAX_SUBAGENT_BYTES: usize = 32 * 1024;
const MAX_NAME_CHARS: usize = 40;
const MAX_DESCRIPTION_CHARS: usize = 400;
/// Mirrors `MAX_SUBAGENT_MAX_TOKENS` in `packages/shared`. No published model
/// accepts an output limit above 128k, so a larger declared value is a typo.
const MAX_TOKENS_CEILING: u32 = 200_000;
const DEFAULT_TOOLS: [&str; 3] = ["Read", "Glob", "Grep"];
const ASSIGNABLE_TOOLS: [&str; 7] = [
    "Read",
    "Glob",
    "Grep",
    "BrowserPreview",
    "Bash",
    "Edit",
    "Write",
];
const THINKING_LEVELS: [&str; 8] = [
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "omit",
];
const SUBAGENT_KIND: &str = "subagents";
/// Activation state for the subagent builtins, kept in its own file
/// (`<data-dir>/agent-capabilities/subagent-builtins.json`).
///
/// The builtins are constant documents inside agent-runtime, not files in
/// `~/.agents/subagents`, so the directory scan that `list()` performs can
/// never see their handles. That scan also `prune`s state for records it no
/// longer finds, which would delete every builtin entry as an orphan on the
/// first listing. A separate kind keeps the two catalogs apart, and because a
/// `Global` value is only ever stored for an explicit `false`, the state is
/// lazy and sticky: a handle that is off stays off even while it is absent, so
/// a builtin restored in a later release comes back still disabled.
const SUBAGENT_BUILTIN_KIND: &str = "subagent-builtins";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserSubagentRecord {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    pub description: String,
    pub enabled: bool,
    #[serde(default)]
    pub scope: ActivationScope,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fallback_models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension_loading: Option<SubagentExtensionLoading>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    pub path: String,
    #[serde(default)]
    pub size_bytes: u64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) private_skills: Vec<PrivateSkill>,
    #[serde(skip)]
    binding: Option<Binding>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserSubagentInput {
    pub id: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub body: Option<String>,
    pub tools: Option<Vec<String>>,
    pub model: Option<String>,
    pub fallback_models: Option<Vec<String>>,
    #[serde(default, deserialize_with = "extension_loading::deserialize_present")]
    pub extension_loading: Option<SubagentExtensionLoading>,
    pub thinking_level: Option<String>,
    pub max_tokens: Option<u32>,
    pub enabled: Option<bool>,
    pub private_skill_imports: Option<Vec<String>>,
    /// Kept for protocol compatibility; subagents are global-only now.
    #[allow(dead_code)]
    pub scope: Option<ActivationScope>,
}

pub struct UserSubagentRegistry {
    state: CapabilityState,
    builtins: CapabilityState,
    private_skills: PrivateSkills,
}

fn normalize_name(value: &str) -> String {
    slugify(value, MAX_NAME_CHARS)
}

fn clip(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

fn normalize_tools(requested: Option<&Vec<String>>) -> Vec<String> {
    let requested = requested
        .filter(|tools| !tools.is_empty())
        .cloned()
        .unwrap_or_else(|| {
            DEFAULT_TOOLS
                .iter()
                .map(|tool| (*tool).to_string())
                .collect()
        });
    let mut inherit = false;
    let mut result = Vec::new();
    for tool in &requested {
        let trimmed = tool.trim();
        if trimmed.eq_ignore_ascii_case("inherit") {
            inherit = true;
            continue;
        }
        if let Some(canonical) = ASSIGNABLE_TOOLS
            .iter()
            .find(|candidate| candidate.eq_ignore_ascii_case(trimmed))
        {
            if !result.iter().any(|value: &String| value == canonical) {
                result.push((*canonical).to_string());
            }
        }
    }
    if inherit {
        let mut tools = vec!["inherit".to_string()];
        tools.extend(result);
        tools
    } else {
        result
    }
}

fn normalize_thinking(value: Option<&str>) -> Option<String> {
    let candidate = value?.trim().to_lowercase();
    THINKING_LEVELS
        .iter()
        .find(|level| **level == candidate)
        .map(|level| (*level).to_string())
}

/// A definition pin, normalized, or an error when it is not a pin.
///
/// The stored shape is `provider/model`. Only the slash is structural: the
/// provider half is matched by a normalized alias in the runtime
/// (`findProvider`), and a custom endpoint's display name may contain spaces,
/// so those are valid here too. Rejecting a value the editor offers would leave
/// the user with a definition that saves but can never resolve.
fn normalize_model(value: Option<&str>) -> Result<Option<String>> {
    let Some(trimmed) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let Some((provider, model)) = trimmed.split_once('/') else {
        bail!("SUBAGENT_INVALID: `model` must be written as provider/model");
    };
    if provider.is_empty() || model.is_empty() || trimmed.contains(['\r', '\n']) {
        bail!("SUBAGENT_INVALID: `model` must be written as provider/model");
    }
    Ok(Some(trimmed.to_string()))
}

fn parse_record(path: &Path, state: &CapabilityState) -> Option<UserSubagentRecord> {
    let raw = fs::read_to_string(path).ok()?;
    parse_document(path, &raw, state)
}

fn parse_document(path: &Path, raw: &str, state: &CapabilityState) -> Option<UserSubagentRecord> {
    if raw.len() > MAX_SUBAGENT_BYTES {
        return None;
    }
    let (front, body) = parse_front_matter(raw);
    if body.trim().is_empty() {
        return None;
    }
    let fallback = path.file_stem()?.to_str()?;
    let name = normalize_name(front.get("name").map(String::as_str).unwrap_or(fallback));
    let description = clip(front.get("description")?, MAX_DESCRIPTION_CHARS);
    if name.is_empty() || description.is_empty() {
        return None;
    }
    let tools = front.get("tools").map(|value| {
        value
            .trim_matches(['[', ']'])
            .split(',')
            .map(|tool| tool.trim().to_string())
            .collect::<Vec<_>>()
    });
    let tools = normalize_tools(tools.as_ref());
    if tools.is_empty() {
        return None;
    }
    let enabled = state.enabled(SUBAGENT_KIND, CapabilityLevel::Global, &name, None);
    let updated_at = file_timestamp(path);
    let max_tokens = front
        .get("maxtokens")
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|value| *value > 0)
        .map(|value| value.min(MAX_TOKENS_CEILING));
    let binding = front
        .get("privateskillbinding")
        .and_then(|raw| Binding::parse(raw, &name));
    Some(UserSubagentRecord {
        id: name.clone(),
        name,
        level: Some("global".into()),
        description,
        enabled,
        scope: ActivationScope::default(),
        tools,
        model: front
            .get("model")
            .cloned()
            .filter(|value| !value.is_empty()),
        fallback_models: model_fallbacks::parse(raw).ok()?,
        extension_loading: extension_loading::parse(raw).ok()?,
        thinking_level: normalize_thinking(front.get("thinkinglevel").map(String::as_str)),
        max_tokens,
        path: path.to_string_lossy().to_string(),
        size_bytes: raw.len() as u64,
        created_at: updated_at.clone(),
        updated_at,
        private_skills: binding
            .as_ref()
            .map(|binding| binding.skills.clone())
            .unwrap_or_default(),
        binding,
    })
}

fn render_document(record: &UserSubagentRecord, body: &str) -> Result<String> {
    let mut output = String::from("---\n");
    output.push_str(&format!("name: {}\n", record.name));
    output.push_str(&format!(
        "description: {}\n",
        record.description.replace('\n', " ")
    ));
    if record.tools.len() == 1 && record.tools[0].eq_ignore_ascii_case("inherit") {
        output.push_str("tools: inherit\n");
    } else {
        output.push_str(&format!("tools: [{}]\n", record.tools.join(", ")));
    }
    if let Some(model) = &record.model {
        output.push_str(&format!("model: {model}\n"));
    }
    if !record.fallback_models.is_empty() {
        output.push_str(&format!(
            "fallbackModels: [{}]\n",
            record.fallback_models.join(", ")
        ));
    }
    if let Some(loading) = &record.extension_loading {
        let json = serde_json::to_string(loading)?;
        output.push_str(&format!("extensionLoading: {json}\n"));
    }
    if let Some(binding) = &record.binding {
        output.push_str(&format!(
            "privateSkillBinding: {}\n",
            serde_json::to_string(binding)?
        ));
    }
    if let Some(level) = &record.thinking_level {
        output.push_str(&format!("thinkingLevel: {level}\n"));
    }
    if let Some(max_tokens) = record.max_tokens {
        output.push_str(&format!("maxTokens: {max_tokens}\n"));
    }
    output.push_str("---\n\n");
    output.push_str(body.trim());
    output.push('\n');
    Ok(output)
}

fn default_body(name: &str) -> String {
    format!("Do the work the task names and report only what the parent needs. Start with the first concrete step for `{name}`.\n")
}

impl UserSubagentRegistry {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            state: CapabilityState::new(data_dir, SUBAGENT_KIND),
            builtins: CapabilityState::new(data_dir, SUBAGENT_BUILTIN_KIND),
            private_skills: PrivateSkills::new(data_dir),
        }
    }

    fn scan(&mut self) -> Result<Vec<UserSubagentRecord>> {
        let directory = capability_dir(CapabilityLevel::Global, None, "subagents")?;
        if let Err(error) = self.private_skills.recover_deletions(&directory) {
            eprintln!("Private skill recovery deferred: {error}");
        }
        let mut records = Vec::new();
        let mut seen = HashSet::new();
        for path in sorted_files(&directory, "md") {
            let Some(mut record) = parse_record(&path, &self.state) else {
                continue;
            };
            if !self.validate_private_binding(&mut record, &directory, &path)? {
                continue;
            }
            if seen.insert(record.id.clone()) {
                records.push(record);
            }
        }
        let ids = records.iter().map(|record| record.id.clone()).collect();
        self.state
            .prune(SUBAGENT_KIND, CapabilityLevel::Global, None, &ids)?;
        records.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(records)
    }

    pub fn list(&mut self) -> Result<Vec<UserSubagentRecord>> {
        self.scan()
    }

    pub fn active_for(&mut self, _project_path: Option<&str>) -> Result<Vec<UserSubagentRecord>> {
        Ok(self
            .scan()?
            .into_iter()
            .filter(|record| record.enabled)
            .collect())
    }

    fn find(&mut self, id: &str) -> Result<Option<UserSubagentRecord>> {
        Ok(self.scan()?.into_iter().find(|record| record.id == id))
    }

    pub fn create(&mut self, input: UserSubagentInput) -> Result<UserSubagentRecord> {
        let name = normalize_name(
            input
                .id
                .as_deref()
                .filter(|value| !value.trim().is_empty())
                .or(input.name.as_deref())
                .unwrap_or_default(),
        );
        if name.is_empty() {
            bail!("SUBAGENT_INVALID: name is required");
        }
        let description = clip(
            input.description.as_deref().unwrap_or_default(),
            MAX_DESCRIPTION_CHARS,
        );
        if description.is_empty() {
            bail!("SUBAGENT_INVALID: description is required");
        }
        if self
            .scan()?
            .iter()
            .any(|record| record.id == name || record.name == name)
        {
            bail!("SUBAGENT_INVALID: a subagent named \"{name}\" already exists");
        }
        if self.scan()?.len() >= MAX_USER_SUBAGENTS {
            bail!("SUBAGENT_INVALID: at most {MAX_USER_SUBAGENTS} subagents");
        }
        let tools = normalize_tools(input.tools.as_ref());
        if tools.is_empty() {
            bail!("SUBAGENT_INVALID: grant at least one known tool");
        }
        let record = UserSubagentRecord {
            id: name.clone(),
            name,
            level: Some("global".into()),
            description,
            enabled: input.enabled.unwrap_or(true),
            scope: ActivationScope::default(),
            tools,
            model: normalize_model(input.model.as_deref())?,
            fallback_models: model_fallbacks::normalize(
                input.fallback_models.as_deref().unwrap_or(&[]),
            )?,
            extension_loading: input
                .extension_loading
                .and_then(extension_loading::normalize),
            thinking_level: normalize_thinking(input.thinking_level.as_deref()),
            max_tokens: input
                .max_tokens
                .filter(|value| *value > 0)
                .map(|value| value.min(MAX_TOKENS_CEILING)),
            path: String::new(),
            size_bytes: 0,
            created_at: Utc::now().to_rfc3339(),
            updated_at: Utc::now().to_rfc3339(),
            private_skills: Vec::new(),
            binding: None,
        };
        let directory = capability_dir(CapabilityLevel::Global, None, "subagents")?;
        fs::create_dir_all(&directory)?;
        let path = directory.join(format!("{}.md", record.id));
        let default_body = default_body(&record.name);
        let body = input.body.as_deref().unwrap_or(default_body.as_str());
        self.save_definition(
            record,
            &path,
            body,
            None,
            input.private_skill_imports.as_deref().unwrap_or(&[]),
        )
    }

    pub fn update(
        &mut self,
        id: &str,
        input: UserSubagentInput,
    ) -> Result<Option<UserSubagentRecord>> {
        let Some(current) = self.find(id)? else {
            return Ok(None);
        };
        let name = input
            .name
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(normalize_name)
            .unwrap_or_else(|| current.name.clone());
        if name != current.name && self.scan()?.iter().any(|record| record.id == name) {
            bail!("SUBAGENT_INVALID: a subagent named \"{name}\" already exists");
        }
        let description = input
            .description
            .as_deref()
            .map(|value| clip(value, MAX_DESCRIPTION_CHARS))
            .unwrap_or_else(|| current.description.clone());
        if description.is_empty() {
            bail!("SUBAGENT_INVALID: description is required");
        }
        let tools = normalize_tools(input.tools.as_ref().or(Some(&current.tools)));
        if tools.is_empty() {
            bail!("SUBAGENT_INVALID: grant at least one known tool");
        }
        let raw = fs::read_to_string(&current.path)?;
        self.check_private_edit(&current, &raw)?;
        let (_, old_body) = parse_front_matter(&raw);
        let body = input.body.unwrap_or(old_body);
        let mut next = current.clone();
        next.id = name.clone();
        next.name = name.clone();
        next.description = description;
        next.tools = tools;
        next.model = match input.model {
            Some(value) if value.trim().is_empty() => None,
            Some(value) => normalize_model(Some(value.as_str()))?,
            None => current.model.clone(),
        };
        if let Some(values) = input.fallback_models {
            next.fallback_models = model_fallbacks::normalize(&values)?;
        }
        if let Some(loading) = input.extension_loading {
            next.extension_loading = extension_loading::normalize(loading);
        }
        next.thinking_level = match input.thinking_level {
            Some(value) if value.trim().is_empty() => None,
            Some(value) => normalize_thinking(Some(value.as_str())),
            None => current.thinking_level.clone(),
        };
        next.max_tokens = match input.max_tokens {
            Some(0) => None,
            Some(value) => Some(value.min(MAX_TOKENS_CEILING)),
            None => current.max_tokens,
        };
        next.enabled = input.enabled.unwrap_or(current.enabled);
        next.path = current.path.clone();
        if next.id != current.id {
            next.path = capability_dir(CapabilityLevel::Global, None, "subagents")?
                .join(format!("{}.md", next.id))
                .to_string_lossy()
                .to_string();
        }
        let path = std::path::PathBuf::from(&next.path);
        self.save_definition(
            next,
            &path,
            &body,
            Some((&current, &raw)),
            input.private_skill_imports.as_deref().unwrap_or(&[]),
        )
        .map(Some)
    }

    pub fn read(&mut self, id: &str) -> Result<Option<(UserSubagentRecord, String)>> {
        let Some(record) = self.find(id)? else {
            return Ok(None);
        };
        let raw = fs::read_to_string(&record.path)?;
        if raw.len() > MAX_SUBAGENT_BYTES {
            bail!("SUBAGENT_INVALID: document exceeds {MAX_SUBAGENT_BYTES} bytes");
        }
        let (_, body) = parse_front_matter(&raw);
        Ok(Some((record, body)))
    }

    pub fn remove(&mut self, id: &str) -> Result<bool> {
        let Some(record) = self.find(id)? else {
            return Ok(false);
        };
        self.check_private_edit(&record, &fs::read_to_string(&record.path)?)?;
        if let Some(binding) = &record.binding {
            self.private_skills
                .remove(binding, Path::new(&record.path))?;
        } else {
            fs::remove_file(&record.path)?;
        }
        let _ = self.scan()?;
        Ok(true)
    }

    pub fn set_enabled(&mut self, id: &str, enabled: bool) -> Result<Option<UserSubagentRecord>> {
        let Some(record) = self.find(id)? else {
            return Ok(None);
        };
        self.state.set_enabled(
            SUBAGENT_KIND,
            CapabilityLevel::Global,
            &record.id,
            None,
            enabled,
        )?;
        self.find(id)
    }

    pub fn set_scope(
        &mut self,
        id: &str,
        scope: ActivationScope,
    ) -> Result<Option<UserSubagentRecord>> {
        let _ = scope;
        self.find(id)
    }

    /// Handles the user turned off among the shipped subagent builtins.
    ///
    /// Read straight from the state file: the builtins have no document to
    /// scan, and the answer must not depend on which of them the running
    /// build happens to define.
    pub fn disabled_builtins(&self) -> Vec<String> {
        self.builtins
            .disabled_ids(SUBAGENT_BUILTIN_KIND, CapabilityLevel::Global)
    }

    /// Turn one builtin handle on or off, returning the normalized handle.
    ///
    /// The handle is normalized exactly like a document id, so the same
    /// spelling reaches the runtime catalog. Nothing is validated against a
    /// current builtin list on purpose: the state is sticky for handles a
    /// later build may reintroduce.
    pub fn set_builtin_enabled(&mut self, handle: &str, enabled: bool) -> Result<String> {
        let name = normalize_name(handle);
        if name.is_empty() {
            bail!("SUBAGENT_INVALID: a builtin handle is required");
        }
        self.builtins.set_enabled(
            SUBAGENT_BUILTIN_KIND,
            CapabilityLevel::Global,
            &name,
            None,
            enabled,
        )?;
        Ok(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn parser_rejects_missing_description() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("agent.md");
        fs::write(&path, "---\nname: agent\n---\n\nDo it\n").unwrap();
        let state = CapabilityState::new(dir.path(), SUBAGENT_KIND);
        assert!(parse_record(&path, &state).is_none());
    }

    #[test]
    fn extension_loading_round_trips_through_user_registry() {
        use crate::agent_capabilities::test_support;
        use serde_json::{json, Value};

        let dir = tempdir().unwrap();
        let agents = tempdir().unwrap();
        test_support::with_global_agents(agents.path(), || {
            let mut registry = UserSubagentRegistry::new(dir.path());
            let expected = json!({
                "skills": { "mode": "follow", "include": ["global:Review/API"] },
                "mcp": { "mode": "auto" },
                "plugins": { "mode": "all", "include": [] }
            });
            let input = serde_json::from_value(json!({
                "name": "worker",
                "description": "Review PRs",
                "body": "Review the change.",
                "tools": ["inherit"],
                "extensionLoading": expected
            }))
            .unwrap();
            let created = registry.create(input).unwrap();
            let assert_loading = |record: &UserSubagentRecord, wanted: &Value| {
                assert_eq!(
                    &serde_json::to_value(record).unwrap()["extensionLoading"],
                    wanted
                );
            };
            assert_loading(&created, &expected);
            let markdown = fs::read_to_string(&created.path).unwrap();
            assert!(markdown.contains("\nextensionLoading: {"));
            assert_loading(&registry.list().unwrap()[0], &expected);
            assert_loading(&registry.active_for(None).unwrap()[0], &expected);

            let input = serde_json::from_value(json!({ "description": "Review changes" })).unwrap();
            let edited = registry.update("worker", input).unwrap().unwrap();
            assert_loading(&edited, &expected);
            let input = serde_json::from_value(json!({ "extensionLoading": {} })).unwrap();
            let cleared = registry.update("worker", input).unwrap().unwrap();
            let assert_cleared = |record: &UserSubagentRecord| {
                assert!(record.extension_loading.is_none());
                assert!(serde_json::to_value(record)
                    .unwrap()
                    .get("extensionLoading")
                    .is_none());
                assert!(!fs::read_to_string(&record.path)
                    .unwrap()
                    .contains("extensionLoading:"));
            };
            assert_cleared(&cleared);
            let (reopened, body) = registry.read("worker").unwrap().unwrap();
            assert_cleared(&reopened);
            assert_eq!(body, "Review the change.");
            let input = serde_json::from_value(json!({
                "name": "empty", "description": "No overrides.", "extensionLoading": {}
            }))
            .unwrap();
            assert_cleared(&registry.create(input).unwrap());
            let exclusions = json!({"plugins": {"mode": "follow", "exclude": ["demo.foo"]}});
            let input = serde_json::from_value(json!({ "extensionLoading": exclusions })).unwrap();
            registry.update("worker", input).unwrap().unwrap();
            assert_loading(&registry.read("worker").unwrap().unwrap().0, &exclusions);
        });
    }

    #[test]
    fn malformed_extension_loading_is_rejected_before_the_user_document_is_used() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("worker.md");
        let state = CapabilityState::new(dir.path(), SUBAGENT_KIND);
        for invalid in [
            "null",
            "[]",
            r#"{"tools":{"mode":"all"}}"#,
            r#"{"skills":[]}"#,
            r#"{"skills":["all",[]]}"#,
            r#"{"mcp":{"mode":"bogus"}}"#,
            r#"{"mcp":{"mode":{"all":null}}}"#,
            r#"{"plugins":{"mode":"off","include":null}}"#,
            r#"{"plugins":{"mode":"all","exclude":null}}"#,
            r#"{"mcp":{"mode":"auto","include":[],"exclude":[]}}"#,
            r#"{"skills":{"mode":"follow","exclude":[" "]}}"#,
            r#"{"plugins":{"mode":"off","include":[""]}}"#,
        ] {
            let input = format!(r#"{{"extensionLoading":{invalid}}}"#);
            assert!(
                serde_json::from_str::<UserSubagentInput>(&input).is_err(),
                "{input}"
            );
            let document = format!(
                "---\ndescription: Review.\nextensionLoading: {invalid}\n---\nReview the change."
            );
            fs::write(&path, document).unwrap();
            assert!(parse_record(&path, &state).is_none(), "{input}");
        }

        fs::write(&path, "---\ndescription: Review.\n---\nReview the change.").unwrap();
        let legacy = parse_record(&path, &state).unwrap();
        fs::write(
            &path,
            "---\ndescription: Review.\nextensionLoading: {}\n---\nReview the change.",
        )
        .unwrap();
        assert!(parse_record(&path, &state)
            .unwrap()
            .extension_loading
            .is_none());
        assert!(legacy.extension_loading.is_none());
        assert!(serde_json::to_value(&legacy)
            .unwrap()
            .get("extensionLoading")
            .is_none());
    }

    #[test]
    fn tools_are_normalized_and_unknown_tools_are_dropped() {
        assert_eq!(
            normalize_tools(Some(&vec!["read".into(), "Nope".into(), "Bash".into()])),
            vec!["Read", "Bash"]
        );
    }

    #[test]
    fn inherit_token_is_kept_and_unknown_tools_still_drop() {
        assert_eq!(
            normalize_tools(Some(&vec!["inherit".into()])),
            vec!["inherit"]
        );
        assert_eq!(
            normalize_tools(Some(&vec!["inherit".into(), "Bash".into(), "Nope".into()])),
            vec!["inherit".to_string(), "Bash".to_string()]
        );
    }

    #[test]
    fn inherit_only_documents_round_trip() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("worker.md");
        fs::write(
            &path,
            "---\nname: worker\ndescription: Uses the parent tools.\ntools: inherit\n---\n\nDo the job.\n",
        )
        .unwrap();
        let state = CapabilityState::new(dir.path(), SUBAGENT_KIND);
        let record = parse_record(&path, &state).expect("inherit-only document must load");
        assert_eq!(record.tools, vec!["inherit"]);
        let rendered = render_document(&record, "Do the job.").unwrap();
        assert!(rendered.contains("tools: inherit\n"));
        assert!(!rendered.contains("tools: [inherit]"));
    }

    #[test]
    fn fallback_pins_survive_record_document_round_trips() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("worker.md");
        fs::write(&path, "---\nname: worker\ndescription: Fixture.\nmodel: primary/model\nfallbackModels: [backup/one, Other Gateway/vendor/two]\n---\n\nKeep the body.\n").unwrap();
        let state = CapabilityState::new(dir.path(), SUBAGENT_KIND);
        let mut record = parse_record(&path, &state).unwrap();
        assert_eq!(
            record.fallback_models,
            vec!["backup/one", "Other Gateway/vendor/two"]
        );
        let wire = serde_json::to_value(&record).unwrap();
        assert_eq!(
            wire["fallbackModels"],
            serde_json::json!(["backup/one", "Other Gateway/vendor/two"])
        );
        fs::write(&path, render_document(&record, "Keep the body.").unwrap()).unwrap();
        assert_eq!(
            parse_record(&path, &state).unwrap().fallback_models,
            record.fallback_models
        );
        record.fallback_models.clear();
        let cleared = render_document(&record, "Keep the body.").unwrap();
        assert!(!cleared.contains("fallbackModels"));
        fs::write(&path, cleared).unwrap();
        assert!(parse_record(&path, &state)
            .unwrap()
            .fallback_models
            .is_empty());
        let old: UserSubagentInput = serde_json::from_str("{}").unwrap();
        assert!(old.fallback_models.is_none());
        let clear: UserSubagentInput = serde_json::from_str(r#"{"fallbackModels":[]}"#).unwrap();
        assert_eq!(clear.fallback_models, Some(vec![]));
    }

    #[test]
    fn omit_is_a_valid_thinking_override() {
        assert_eq!(normalize_thinking(Some("omit")), Some("omit".into()));
        assert_eq!(normalize_thinking(Some(" OMIT ")), Some("omit".into()));
    }

    #[test]
    fn document_contains_no_activation_state() {
        let record = UserSubagentRecord {
            id: "review".into(),
            name: "review".into(),
            level: Some("global".into()),
            description: "Review code".into(),
            enabled: false,
            scope: ActivationScope::default(),
            tools: vec!["Read".into()],
            model: None,
            fallback_models: Vec::new(),
            extension_loading: None,
            thinking_level: None,
            max_tokens: None,
            path: "/tmp/review.md".into(),
            size_bytes: 0,
            created_at: String::new(),
            updated_at: String::new(),
            private_skills: Vec::new(),
            binding: None,
        };
        assert!(!render_document(&record, "Review it")
            .unwrap()
            .contains("enabled"));
    }

    #[test]
    fn an_output_cap_is_written_and_an_absent_one_is_omitted() {
        let mut record = UserSubagentRecord {
            id: "review".into(),
            name: "review".into(),
            level: Some("global".into()),
            description: "Review code".into(),
            enabled: true,
            scope: ActivationScope::default(),
            tools: vec!["Read".into()],
            model: None,
            fallback_models: Vec::new(),
            extension_loading: None,
            thinking_level: None,
            max_tokens: Some(16_000),
            path: "/tmp/review.md".into(),
            size_bytes: 0,
            created_at: String::new(),
            updated_at: String::new(),
            private_skills: Vec::new(),
            binding: None,
        };
        let document = render_document(&record, "Review it").unwrap();
        assert!(document.contains("maxTokens: 16000\n"));

        // Absent means "follow the model", so the key must not appear at all —
        // a written `maxTokens: 0` would read back as an explicit empty cap.
        record.max_tokens = None;
        assert!(!render_document(&record, "Review it")
            .unwrap()
            .contains("maxTokens"));
    }

    #[test]
    fn legacy_max_turns_frontmatter_is_ignored() {
        // The turn limit is gone (ADR 0253). A document that still declares the
        // key must load like any other unknown frontmatter key: keys are only
        // lowercased, so `maxTurns` used to normalize to `maxturns`, while
        // `max-turns` was never read in the first place.
        let dir = tempdir().unwrap();
        let path = dir.path().join("worker.md");
        fs::write(
            &path,
            "---\nname: worker\ndescription: Uses the parent tools.\ntools: [Read]\nmaxTurns: 20\nmax-turns: 20\n---\n\nDo the job.\n",
        )
        .unwrap();
        let state = CapabilityState::new(dir.path(), SUBAGENT_KIND);
        let record =
            parse_record(&path, &state).expect("a legacy maxTurns key must not fail the load");
        assert_eq!(record.description, "Uses the parent tools.");
        assert!(!render_document(&record, "Do the job.")
            .unwrap()
            .contains("maxTurns"));
    }

    #[test]
    fn a_model_pin_requires_a_slash_and_keeps_the_users_spelling() {
        // The shape is `provider/model`; the provider half may be a vendor key
        // or a display name, and a custom endpoint's name contains spaces.
        assert_eq!(
            normalize_model(Some("anthropic/claude-haiku-4-5")).unwrap(),
            Some("anthropic/claude-haiku-4-5".into())
        );
        assert_eq!(
            normalize_model(Some("  My Gateway/local-model  ")).unwrap(),
            Some("My Gateway/local-model".into())
        );
        // An openrouter-style model id keeps its own slashes.
        assert_eq!(
            normalize_model(Some("openrouter/deepseek/deepseek-chat")).unwrap(),
            Some("openrouter/deepseek/deepseek-chat".into())
        );
    }

    #[test]
    fn a_cleared_model_is_none_and_a_malformed_one_is_rejected() {
        assert_eq!(normalize_model(None).unwrap(), None);
        assert_eq!(normalize_model(Some("   ")).unwrap(), None);

        // A bare id has no provider to look up, so the runtime could never
        // resolve it; the editor rejects the same shape before saving.
        assert!(normalize_model(Some("claude-haiku-4-5")).is_err());
        assert!(normalize_model(Some("/claude-haiku-4-5")).is_err());
        assert!(normalize_model(Some("anthropic/")).is_err());
    }

    #[test]
    fn builtins_are_enabled_until_one_is_turned_off() {
        let dir = tempdir().unwrap();
        let mut registry = UserSubagentRegistry::new(dir.path());
        assert!(registry.disabled_builtins().is_empty());

        let handle = registry.set_builtin_enabled("Fixer", false).unwrap();
        assert_eq!(handle, "fixer");
        assert_eq!(registry.disabled_builtins(), vec!["fixer".to_string()]);

        registry.set_builtin_enabled("fixer", true).unwrap();
        assert!(registry.disabled_builtins().is_empty());
    }

    #[test]
    fn builtin_state_survives_a_registry_rebuild() {
        let dir = tempdir().unwrap();
        let mut registry = UserSubagentRegistry::new(dir.path());
        registry.set_builtin_enabled("fixer", false).unwrap();
        registry
            .set_builtin_enabled("code-reviewer", false)
            .unwrap();

        let reopened = UserSubagentRegistry::new(dir.path());
        // Sorted, so the answer never depends on insertion order.
        assert_eq!(
            reopened.disabled_builtins(),
            vec!["code-reviewer".to_string(), "fixer".to_string()]
        );
    }

    #[test]
    fn a_blank_builtin_handle_is_rejected() {
        let dir = tempdir().unwrap();
        let mut registry = UserSubagentRegistry::new(dir.path());
        let error = registry.set_builtin_enabled("   ", false).unwrap_err();
        assert!(error.to_string().contains("SUBAGENT_INVALID"));
        assert!(registry.disabled_builtins().is_empty());
    }

    #[test]
    fn listing_documents_does_not_prune_builtin_state() {
        // The scan prunes state for ids it did not find. A builtin has no
        // document at all, so the two kinds must never share one state file or
        // the first `list()` would delete every builtin the user turned off.
        use crate::agent_capabilities::test_support;

        let dir = tempdir().unwrap();
        let agents = tempdir().unwrap();
        let mut registry = UserSubagentRegistry::new(dir.path());
        registry.set_builtin_enabled("fixer", false).unwrap();

        test_support::with_global_agents(agents.path(), || {
            registry.list().unwrap();
        });
        assert_eq!(registry.disabled_builtins(), vec!["fixer".to_string()]);

        // And a rebuilt registry still agrees after the listing.
        let mut reopened = UserSubagentRegistry::new(dir.path());
        test_support::with_global_agents(agents.path(), || {
            reopened.list().unwrap();
        });
        assert_eq!(reopened.disabled_builtins(), vec!["fixer".to_string()]);

        // The document kind keeps its own file, so the builtin entry is not
        // mistaken for a user subagent either.
        assert!(dir
            .path()
            .join("agent-capabilities/subagent-builtins.json")
            .exists());
    }
}
