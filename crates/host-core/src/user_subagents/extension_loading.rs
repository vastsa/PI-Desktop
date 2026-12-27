use anyhow::{Context, Result};
use serde::{de, Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

pub type SubagentExtensionLoading = BTreeMap<ExtensionCategory, ExtensionRule>;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtensionCategory {
    Skills,
    Mcp,
    Plugins,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ExtensionMode {
    Follow,
    Auto,
    All,
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "serde_json::Map<String, serde_json::Value>")]
pub struct ExtensionRule {
    mode: ExtensionMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    include: Option<Vec<String>>,
}

impl TryFrom<serde_json::Map<String, serde_json::Value>> for ExtensionRule {
    type Error = serde_json::Error;

    fn try_from(value: serde_json::Map<String, serde_json::Value>) -> Result<Self, Self::Error> {
        // Strictly require an object: Serde's default struct visitor also accepts sequences.
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Fields {
            mode: String,
            #[serde(default, deserialize_with = "deserialize_include")]
            include: Option<Vec<String>>,
        }
        let Fields { mode, include } = serde_json::from_value(serde_json::Value::Object(value))?;
        let mode = serde_json::from_value(serde_json::Value::String(mode))?;
        Ok(Self { mode, include })
    }
}

fn deserialize_include<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Vec<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    let ids = Vec::<String>::deserialize(deserializer)?;
    if ids.iter().any(|id| id.trim().is_empty()) {
        return Err(de::Error::custom(
            "include must contain non-empty catalog IDs",
        ));
    }
    Ok(Some(ids))
}

pub(super) fn deserialize_present<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<SubagentExtensionLoading>, D::Error>
where
    D: Deserializer<'de>,
{
    SubagentExtensionLoading::deserialize(deserializer).map(Some)
}

/// Read the inline JSON field from the same flat frontmatter as the shared parser.
/// Read raw lines so a present-but-empty value is not confused with no override.
pub(super) fn parse(raw: &str) -> Result<Option<SubagentExtensionLoading>> {
    let mut lines = raw.trim_start_matches('\u{feff}').lines();
    if lines.next() != Some("---") {
        return Ok(None);
    }
    let mut field = None;
    for line in lines {
        if line.starts_with("---") {
            return field
                .map(|value| {
                    serde_json::from_str::<SubagentExtensionLoading>(value)
                        .context("SUBAGENT_INVALID: invalid `extensionLoading`")
                })
                .transpose();
        }
        if let Some((key, value)) = line.split_once(':') {
            if !key.starts_with(char::is_whitespace)
                && key.to_ascii_lowercase().replace(['-', '_', ' '], "") == "extensionloading"
            {
                let value = value.trim();
                let unquoted = ['"', '\'']
                    .into_iter()
                    .find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote));
                field = Some(unquoted.unwrap_or(value));
            }
        }
    }
    Ok(None)
}
