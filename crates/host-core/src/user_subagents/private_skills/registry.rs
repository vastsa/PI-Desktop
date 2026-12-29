use super::super::{
    extension_loading, parse_document, UserSubagentInput, UserSubagentRecord, UserSubagentRegistry,
    MAX_SUBAGENT_BYTES,
};
use super::{InstalledSkill, PrivateSkill, SourceKind};
use crate::tools::write_scope::open_workspace_file;
use anyhow::{Context, Result};
use std::{io::Read, path::Path};

impl UserSubagentRecord {
    pub(crate) fn redact_private_skills(&mut self) {
        self.private_skills.clear();
        if let Some(rules) = &mut self.extension_loading {
            extension_loading::strip_private_skill_ids(rules);
        }
    }
}

impl UserSubagentRegistry {
    pub(in crate::user_subagents) fn validate_private_binding(
        &self,
        record: &mut UserSubagentRecord,
        directory: &Path,
        path: &Path,
    ) -> Result<bool> {
        if let Some(binding) = &record.binding {
            if open_workspace_file(directory, path).is_ok() {
                if self.private_skills.owns(binding, path) {
                    return Ok(true);
                }
                if self.private_skills.recover_rename(binding, path)? {
                    return Ok(false);
                }
                if self.private_skills.owns(binding, path) {
                    return Ok(true);
                }
            }
            record.binding = None;
            record.private_skills.clear();
        }
        Ok(true)
    }

    /// A scan hides unverifiable packages. Never persist that temporary view
    /// as a permanent loss of the binding when the owner marker is offline.
    pub(in crate::user_subagents) fn check_private_edit(
        &self,
        record: &UserSubagentRecord,
        raw: &str,
    ) -> Result<()> {
        let path = Path::new(&record.path);
        let live =
            parse_document(path, raw, &self.state).context("SUBAGENT_INVALID: the role changed")?;
        if let Some(binding) = &live.binding {
            let owner = self
                .private_skills
                .owner(binding)
                .context("SUBAGENT_INVALID: cannot verify the private skill owner")?;
            if (owner == super::Ownership::new(binding, path)) != record.binding.is_some() {
                anyhow::bail!("SUBAGENT_INVALID: private skill owner changed");
            }
        }
        if live.id != record.id || (record.binding.is_some() && record.binding != live.binding) {
            anyhow::bail!("SUBAGENT_INVALID: the role changed");
        }
        Ok(())
    }

    pub(crate) fn prepare_config_sync_input(
        &mut self,
        id: &str,
        input: &mut UserSubagentInput,
    ) -> Result<()> {
        input.private_skill_imports = None;
        let Some(loading) = &mut input.extension_loading else {
            return Ok(());
        };
        extension_loading::strip_private_skill_ids(loading);
        let Some(local) = self
            .find(id)?
            .filter(|role| !role.private_skills.is_empty())
        else {
            return Ok(());
        };
        let legacy_inherit = input
            .tools
            .as_ref()
            .filter(|tools| !tools.is_empty())
            .unwrap_or(&local.tools)
            .iter()
            .any(|tool| tool.trim().eq_ignore_ascii_case("inherit"));
        extension_loading::merge_local_private_selection(
            loading,
            local.extension_loading.as_ref(),
            local.private_skills.iter().map(|skill| skill.id.as_str()),
            legacy_inherit,
        );
        Ok(())
    }

    pub(crate) fn preview_private_skill(
        &mut self,
        path: &Path,
        source_kind: SourceKind,
    ) -> Result<PrivateSkill> {
        self.private_skills.preview(path, source_kind)
    }

    pub(crate) fn read_private_skill(
        &mut self,
        id: &str,
        skill_id: &str,
    ) -> Result<InstalledSkill> {
        const DENIED: &str = "SUBAGENT_INVALID: private skill is not available to this subagent";
        let record = self
            .find(id)?
            .filter(|role| role.binding.is_some())
            .context(DENIED)?;
        let path = Path::new(&record.path);
        let dir = path.parent().context(DENIED)?;
        let file = open_workspace_file(dir, path).context(DENIED)?;
        let mut raw = String::new();
        file.take(MAX_SUBAGENT_BYTES as u64 + 1)
            .read_to_string(&mut raw)
            .context(DENIED)?;
        let live = parse_document(path, &raw, &self.state)
            .filter(|role| {
                role.id == id
                    && role.enabled
                    && extension_loading::allows_private_skill(
                        role.extension_loading.as_ref(),
                        skill_id,
                    )
            })
            .context(DENIED)?;
        let binding = live
            .binding
            .as_ref()
            .filter(|binding| self.private_skills.owns(binding, path))
            .context(DENIED)?;
        self.private_skills.read(binding, skill_id)
    }
}
