use super::{
    file_timestamp, parse_document, render_document, UserSubagentRecord, UserSubagentRegistry,
    MAX_SUBAGENT_BYTES, SUBAGENT_KIND,
};
use anyhow::{bail, Context, Result};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

impl UserSubagentRegistry {
    pub(super) fn save_definition(
        &mut self,
        mut next: UserSubagentRecord,
        path: &Path,
        body: &str,
        previous: Option<(&UserSubagentRecord, &str)>,
        imports: &[String],
    ) -> Result<UserSubagentRecord> {
        next.binding = self
            .private_skills
            .prepare(&next.id, next.binding.as_ref(), imports)?;
        let document = render_document(&next, body)?;
        if document.len() > MAX_SUBAGENT_BYTES {
            bail!("SUBAGENT_INVALID: document exceeds {MAX_SUBAGENT_BYTES} bytes");
        }
        let mut saved = parse_document(path, &document, &self.state)
            .filter(|parsed| parsed.id == next.id && parsed.binding == next.binding)
            .context("SUBAGENT_INVALID: invalid subagent document")?;

        let same_path = previous.filter(|(record, _)| Path::new(&record.path) == path);
        let renamed =
            previous.filter(|(record, _)| record.id != next.id || Path::new(&record.path) != path);
        // An in-place save replaces only the version the editor's update read.
        if let Some((_, raw)) = same_path {
            let meta = fs::symlink_metadata(path)?;
            if !meta.is_file() || fs::read(path)? != raw.as_bytes() {
                bail!("SUBAGENT_INVALID: the subagent definition changed during save");
            }
        }
        let install = self
            .private_skills
            .install(next.binding.as_ref(), imports, path)?;
        let rename =
            renamed.and_then(|(old, raw)| old.binding.as_ref().map(|binding| (binding, raw, old)));
        if let Some((binding, raw, old)) = rename {
            self.private_skills.begin_rename(
                binding,
                Path::new(&old.path),
                raw,
                path,
                &document,
            )?;
        }
        write_document(path, &document, same_path.is_some())?;
        let old_enabled = saved.enabled;
        if next.enabled != old_enabled {
            if let Err(error) = self.save_enabled(&next.id, next.enabled) {
                restore_document(path, same_path.map(|(_, raw)| raw)).with_context(|| {
                    format!("could not roll back subagent definition after: {error:#}")
                })?;
                return Err(error);
            }
        }
        if let Some((record, raw)) = renamed {
            if let Err(error) = self.retire_definition(record, raw, &next, path) {
                let document_result = restore_document(path, same_path.map(|(_, raw)| raw));
                let activation_result = if next.enabled != old_enabled {
                    self.save_enabled(&next.id, old_enabled)
                } else {
                    Ok(())
                };
                document_result.and(activation_result).with_context(|| {
                    format!("could not roll back subagent rename after: {error}")
                })?;
                return Err(error);
            }
        }

        if let Some((binding, _, _)) = rename {
            self.private_skills.finish_rename(binding);
        }
        self.private_skills.finish(install, imports);
        saved.enabled = next.enabled;
        saved.updated_at = file_timestamp(path);
        saved.created_at = saved.updated_at.clone();
        Ok(saved)
    }

    fn save_enabled(&mut self, id: &str, enabled: bool) -> Result<()> {
        self.state
            .set_global_enabled_atomic(SUBAGENT_KIND, id, enabled)
    }

    fn retire_definition(
        &self,
        old: &UserSubagentRecord,
        raw: &str,
        next: &UserSubagentRecord,
        path: &Path,
    ) -> Result<()> {
        let old_path = Path::new(&old.path);
        if old_path == path {
            if let Some((from, to)) = old.binding.as_ref().zip(next.binding.as_ref()) {
                self.private_skills.rename_owner(from, old_path, to, path)?;
            }
            return Ok(());
        }
        if !fs::symlink_metadata(old_path)?.is_file() || fs::read(old_path)? != raw.as_bytes() {
            bail!("SUBAGENT_INVALID: the subagent definition changed during rename");
        }
        let bindings = old.binding.as_ref().zip(next.binding.as_ref());
        if let Some((from, to)) = bindings {
            self.private_skills.rename_owner(from, old_path, to, path)?;
        }
        if let Err(error) = fs::remove_file(old_path) {
            if let Some((from, to)) = bindings {
                self.private_skills
                    .rename_owner(to, path, from, old_path)
                    .with_context(|| {
                        format!("could not roll back private skill owner after: {error}")
                    })?;
            }
            return Err(error.into());
        }
        Ok(())
    }
}

fn write_document(path: &Path, document: &str, replace: bool) -> Result<()> {
    let parent = path
        .parent()
        .context("subagent definition has no directory")?;
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    staged.write_all(document.as_bytes())?;
    if replace {
        staged.persist(path)?;
    } else if let Err(error) = staged.persist_noclobber(path) {
        if error.error.kind() == ErrorKind::AlreadyExists {
            bail!("SUBAGENT_INVALID: a definition already exists at the target path");
        }
        return Err(error.into());
    }
    Ok(())
}

fn restore_document(path: &Path, previous: Option<&str>) -> Result<()> {
    match previous {
        Some(document) => write_document(path, document, true),
        None => Ok(fs::remove_file(path)?),
    }
}
