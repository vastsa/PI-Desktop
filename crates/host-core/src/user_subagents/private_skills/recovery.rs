//! Recovery for interrupted private role edits. The owner marker chooses the
//! committed side of a rename; deleting the role document commits a removal.
use super::{read_owner, remove_tree, source, Binding, PrivateSkills};
use crate::tools::write_scope::{open_workspace_file, pin_existing_artifact_directory};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const RENAME: &str = "rename.json";
const RETIRING: &str = ".retiring-";
const DELETED: &str = ".deleted-";

#[derive(Serialize, Deserialize)]
struct Rename {
    old: PathBuf,
    new: PathBuf,
    before: [u8; 32],
    after: [u8; 32],
}

fn matches_document(directory: &Path, path: &Path, expected: &[u8; 32]) -> bool {
    if path.parent() != Some(directory) {
        return false;
    }
    let Ok(file) = open_workspace_file(directory, path) else {
        return false;
    };
    let mut bytes = Vec::new();
    file.take(super::super::MAX_SUBAGENT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_ok()
        && Sha256::digest(&bytes)[..] == expected[..]
}

impl PrivateSkills {
    pub(in crate::user_subagents) fn begin_rename(
        &self,
        binding: &Binding,
        old: &Path,
        raw: &str,
        new: &Path,
        document: &str,
    ) -> Result<()> {
        if !self.owns(binding, old) {
            bail!("SUBAGENT_INVALID: private skill owner changed");
        }
        let dir = self.root.join(binding.owner.to_string());
        let pin = pin_existing_artifact_directory(&dir)?;
        let journal = Rename {
            old: old.into(),
            new: new.into(),
            before: Sha256::digest(raw).into(),
            after: Sha256::digest(document).into(),
        };
        let mut staged = tempfile::NamedTempFile::new_in(&dir)?;
        staged.write_all(&serde_json::to_vec(&journal)?)?;
        pin.verify(&dir)?;
        staged.persist(dir.join(RENAME))?;
        Ok(())
    }

    pub(in crate::user_subagents) fn finish_rename(&self, binding: &Binding) {
        let path = self.root.join(binding.owner.to_string()).join(RENAME);
        if let Err(error) = crate::tools::write_scope::remove_artifact_entry(&path) {
            eprintln!("Failed to retire private skill rename journal: {error}");
        }
    }

    /// Only an exact pending pair may be reconciled. Never retire a copied
    /// role or an edited file just because it mentions another owner's UUID.
    pub(super) fn recover_rename(&self, binding: &Binding, path: &Path) -> Result<bool> {
        let dir = self.root.join(binding.owner.to_string());
        let Ok(file) = open_workspace_file(&dir, &dir.join(RENAME)) else {
            return Ok(false);
        };
        let Ok(journal) = serde_json::from_reader::<_, Rename>(file.take(32 * 1024)) else {
            return Ok(false);
        };
        let Ok(owner) = self.owner(binding) else {
            return Ok(false);
        };
        let directory = path.parent().context("missing subagent directory")?;
        if journal.old == journal.new
            && path == journal.new
            && owner.definition == path
            && matches_document(directory, path, &journal.after)
        {
            let mut prior = binding.clone();
            prior.role = owner.role;
            self.rename_owner(&prior, path, binding, path)?;
            self.finish_rename(binding);
            return Ok(false);
        }
        if !((path == journal.old && owner.definition == journal.new)
            || (path == journal.new && owner.definition == journal.old))
            || !matches_document(directory, &journal.old, &journal.before)
            || !matches_document(directory, &journal.new, &journal.after)
        {
            return Ok(false);
        }
        let pin = pin_existing_artifact_directory(directory)?;
        pin.verify(directory)?;
        let backup = directory.join(format!(".subagent-recovered-{}", Uuid::new_v4()));
        fs::rename(path, backup).context("cannot retire interrupted subagent rename")?;
        self.finish_rename(binding);
        Ok(true)
    }

    pub(in crate::user_subagents) fn remove(
        &self,
        binding: &Binding,
        definition: &Path,
    ) -> Result<()> {
        let pin = pin_existing_artifact_directory(&self.root)?;
        if !self.owns(binding, definition) {
            bail!("SUBAGENT_INVALID: private skill owner changed during deletion");
        }
        let live = self.root.join(binding.owner.to_string());
        let staged = self.root.join(format!("{RETIRING}{}", binding.owner));
        pin.verify(&self.root)?;
        fs::rename(&live, &staged).context("cannot stage private skill removal")?;
        if let Err(error) = fs::remove_file(definition) {
            fs::rename(staged, live).context("cannot restore private skill packages")?;
            return Err(error.into());
        }
        // The definition is gone. Moving to a distinct name makes a partially
        // cleaned directory unambiguously disposable even without owner.json.
        self.finish_deletion(&staged, binding.owner);
        Ok(())
    }

    fn finish_deletion(&self, staged: &Path, id: Uuid) {
        let trash = self.root.join(format!("{DELETED}{id}"));
        if let Err(error) = fs::rename(staged, &trash)
            .map_err(anyhow::Error::from)
            .and_then(|_| remove_tree(&trash))
        {
            eprintln!("Private skill cleanup deferred: {error}");
        }
    }

    pub(in crate::user_subagents) fn recover_deletions(&self, directory: &Path) -> Result<()> {
        let pin = match pin_existing_artifact_directory(&self.root) {
            Ok(pin) => pin,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(raw) = name
                .strip_prefix(RETIRING)
                .or_else(|| name.strip_prefix(DELETED))
            else {
                continue;
            };
            let Ok(id) = Uuid::parse_str(raw) else {
                continue;
            };
            if id.get_version_num() != 4 || id.to_string() != raw {
                continue;
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)?;
            if !meta.is_dir() || source::is_link(&meta) {
                continue;
            }
            pin.verify(&self.root)?;
            if name.starts_with(DELETED) {
                if let Err(error) = remove_tree(&path) {
                    eprintln!("Private skill cleanup deferred: {error}");
                }
                continue;
            }
            let Ok(owner) = read_owner(&path) else {
                // Leave an unverified directory untouched. A broken marker
                // must not take the entire role catalog offline.
                eprintln!("Private skill recovery deferred: unreadable ownership marker");
                continue;
            };
            if owner.definition.parent() != Some(directory) {
                continue;
            }
            if owner.definition.try_exists()? {
                let live = self.root.join(raw);
                if !live.try_exists()? {
                    fs::rename(&path, live)?;
                }
            } else {
                self.finish_deletion(&path, id);
            }
        }
        Ok(())
    }
}
