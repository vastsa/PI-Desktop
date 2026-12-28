mod recovery;
mod registry;
mod source;

use crate::tools::write_scope::{
    create_artifact_object, open_workspace_file, pin_artifact_directory,
    pin_existing_artifact_directory, remove_artifact_directory, remove_artifact_entry,
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use source::Snapshot;
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use uuid::Uuid;

const PREFIX: &str = "subagent:";
const DOCUMENT: &str = "SKILL.md";
const MAX_PRIVATE_SKILLS: usize = 16;
const MAX_PENDING_BYTES: usize = 32 * 1024 * 1024;
const OWNERSHIP: &str = "owner.json";

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct Ownership {
    role: String,
    definition: PathBuf,
}

impl Ownership {
    fn new(binding: &Binding, definition: &Path) -> Self {
        Self {
            role: binding.role.clone(),
            definition: definition.to_path_buf(),
        }
    }
}
const TICKET_LIFETIME: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PrivateSkill {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledSkill {
    #[serde(flatten)]
    skill: PrivateSkill,
    body: String,
    base_dir: PathBuf,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SourceKind {
    File,
    Dir,
}

/// Only written by the Host into local definition frontmatter. The definition
/// is the publication point: packages not listed here are never discoverable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Binding {
    owner: Uuid,
    role: String,
    pub(super) skills: Vec<PrivateSkill>,
}

fn skill_uuid(id: &str) -> Option<Uuid> {
    let raw = id.strip_prefix(PREFIX)?;
    let uuid = Uuid::parse_str(raw).ok()?;
    (uuid.get_version_num() == 4 && uuid.hyphenated().to_string() == raw).then_some(uuid)
}

impl Binding {
    pub(super) fn parse(raw: &str, role: &str) -> Option<Self> {
        let binding: Self = serde_json::from_str(raw).ok()?;
        let mut seen = HashSet::new();
        (binding.role == role
            && binding.owner.get_version_num() == 4
            && !binding.skills.is_empty()
            && binding.skills.len() <= MAX_PRIVATE_SKILLS
            && binding.skills.iter().all(|skill| {
                skill_uuid(&skill.id).is_some() && seen.insert(&skill.id) && !skill.name.is_empty()
            }))
        .then_some(binding)
    }
}

pub(super) struct PrivateSkills {
    root: PathBuf,
    pending: VecDeque<(Instant, Snapshot)>,
}

impl PrivateSkills {
    pub(super) fn new(data_dir: &Path) -> Self {
        let base = crate::workspace::simple_canonicalize(data_dir)
            .unwrap_or_else(|_| data_dir.to_path_buf());
        Self {
            root: base.join("subagent-private-skills"),
            pending: VecDeque::new(),
        }
    }

    pub(super) fn preview(&mut self, path: &Path, kind: SourceKind) -> Result<PrivateSkill> {
        let snapshot =
            Snapshot::read(format!("{PREFIX}{}", Uuid::new_v4()), path, kind).map_err(|error| {
                anyhow::anyhow!("SUBAGENT_INVALID: cannot preview private skill: {error:#}")
            })?;
        self.expire();
        while self.pending.len() >= MAX_PRIVATE_SKILLS
            || self
                .pending
                .iter()
                .map(|(_, entry)| entry.bytes)
                .sum::<usize>()
                + snapshot.bytes
                > MAX_PENDING_BYTES
        {
            self.pending.pop_front();
        }
        let skill = snapshot.skill.clone();
        self.pending.push_back((Instant::now(), snapshot));
        Ok(skill)
    }

    fn expire(&mut self) {
        self.pending
            .retain(|(at, _)| at.elapsed() < TICKET_LIFETIME);
    }

    fn ticket(&self, id: &str) -> Result<&Snapshot> {
        self.pending
            .iter()
            .find_map(|(_, entry)| (entry.skill.id == id).then_some(entry))
            .context("SUBAGENT_INVALID: private skill import ticket is unknown, expired, or already used")
    }

    pub(super) fn prepare(
        &mut self,
        role: &str,
        previous: Option<&Binding>,
        ids: &[String],
    ) -> Result<Option<Binding>> {
        if previous.is_none() && ids.is_empty() {
            return Ok(None);
        }
        let mut binding = previous.cloned().unwrap_or_else(|| Binding {
            owner: Uuid::new_v4(),
            role: role.to_owned(),
            skills: Vec::new(),
        });
        binding.role = role.to_owned();
        if binding.skills.len() + ids.len() > MAX_PRIVATE_SKILLS {
            bail!("SUBAGENT_INVALID: at most {MAX_PRIVATE_SKILLS} private skills per subagent");
        }
        self.expire();
        for id in ids {
            let skill = &self.ticket(id)?.skill;
            if binding.skills.iter().any(|current| {
                current.id == *id || current.name.to_lowercase() == skill.name.to_lowercase()
            }) {
                bail!("SUBAGENT_INVALID: conflicting private skill import");
            }
            binding.skills.push(skill.clone());
        }
        Ok(Some(binding))
    }

    pub(super) fn install(
        &self,
        binding: Option<&Binding>,
        ids: &[String],
        definition: &Path,
    ) -> Result<Install> {
        let mut install = Install::default();
        if ids.is_empty() {
            return Ok(install);
        }
        let binding = binding.context("private skill import has no owner")?;
        let owner_dir = self.root.join(binding.owner.to_string());
        let root_pin = pin_artifact_directory(&self.root, &self.root)?;
        root_pin.verify(&self.root)?;
        if binding.skills.len() == ids.len() {
            fs::create_dir(&owner_dir)
                .context("SUBAGENT_INVALID: cannot reserve private skill owner directory")?;
            install.new_owner = Some(owner_dir.clone());
            let marker = serde_json::to_vec(&Ownership::new(binding, definition))?;
            create_artifact_object(&owner_dir.join(OWNERSHIP), &owner_dir, &marker)?;
        }
        let owner_pin = pin_existing_artifact_directory(&owner_dir)?;
        for id in ids {
            let entry = self.ticket(id)?;
            let folder = skill_uuid(id)
                .context("invalid private skill ID")?
                .to_string();
            let dir = owner_dir.join(folder);
            owner_pin.verify(&owner_dir)?;
            fs::create_dir(&dir)
                .context("SUBAGENT_INVALID: cannot reserve private skill package directory")?;
            install.packages.push(dir.clone());
            let pin = pin_existing_artifact_directory(&dir)?;
            for (relative, bytes) in &entry.files {
                create_artifact_object(&dir.join(relative), &dir, bytes)?;
            }
            pin.verify(&dir)?;
        }
        Ok(install)
    }

    pub(super) fn finish(&mut self, mut install: Install, ids: &[String]) {
        install.packages.clear();
        install.new_owner = None;
        self.pending
            .retain(|(_, entry)| !ids.contains(&entry.skill.id));
    }

    fn owner(&self, binding: &Binding) -> Result<Ownership> {
        read_owner(&self.root.join(binding.owner.to_string()))
    }

    pub(super) fn owns(&self, binding: &Binding, definition: &Path) -> bool {
        self.owner(binding)
            .is_ok_and(|owner| owner == Ownership::new(binding, definition))
    }

    pub(super) fn rename_owner(
        &self,
        from: &Binding,
        old_definition: &Path,
        to: &Binding,
        new_definition: &Path,
    ) -> Result<()> {
        if from.owner != to.owner || !self.owns(from, old_definition) {
            bail!("SUBAGENT_INVALID: private skill owner changed during save");
        }
        let dir = self.root.join(to.owner.to_string());
        let pin = pin_existing_artifact_directory(&dir)?;
        let mut staged = tempfile::NamedTempFile::new_in(&dir)?;
        staged.write_all(&serde_json::to_vec(&Ownership::new(to, new_definition))?)?;
        pin.verify(&dir)?;
        staged.persist(dir.join(OWNERSHIP))?;
        Ok(())
    }

    pub(super) fn read(&self, binding: &Binding, id: &str) -> Result<InstalledSkill> {
        let skill = binding
            .skills
            .iter()
            .find(|skill| skill.id == id)
            .cloned()
            .context("SUBAGENT_INVALID: private skill is not available to this subagent")?;
        let folder = skill_uuid(id)
            .context("invalid private skill ID")?
            .to_string();
        let base_dir = self.root.join(binding.owner.to_string()).join(folder);
        let body = source::installed_body(&base_dir)
            .context("SUBAGENT_INVALID: installed private skill is unavailable or invalid")?;
        Ok(InstalledSkill {
            skill,
            body,
            base_dir,
        })
    }
}

fn read_owner(dir: &Path) -> Result<Ownership> {
    let file = open_workspace_file(dir, &dir.join(OWNERSHIP))?;
    let mut bytes = Vec::new();
    file.take(16 * 1024).read_to_end(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn remove_tree(path: &Path) -> Result<()> {
    remove_tree_at_depth(path, 0)
}

fn remove_tree_at_depth(path: &Path, depth: usize) -> Result<()> {
    if depth > 64 {
        bail!("private skill storage exceeds the cleanup depth limit");
    }
    let pin = match pin_existing_artifact_directory(path) {
        Ok(pin) => pin,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    for entry in fs::read_dir(path)? {
        let child = entry?.path();
        let meta = fs::symlink_metadata(&child)?;
        if meta.is_dir() && !source::is_link(&meta) {
            remove_tree_at_depth(&child, depth + 1)?;
        } else {
            remove_artifact_entry(&child)?;
        }
    }
    pin.verify(path)?;
    // Windows denies deletion while the target (rather than its parent) is pinned.
    drop(pin);
    remove_artifact_directory(path)?;
    Ok(())
}

/// New package directories remain invisible until their definition is saved.
/// Failed saves discard these directories without consuming their tickets.
#[derive(Default)]
pub(super) struct Install {
    packages: Vec<PathBuf>,
    new_owner: Option<PathBuf>,
}

impl Drop for Install {
    fn drop(&mut self) {
        if let Some(owner) = &self.new_owner {
            if let Err(error) = remove_tree(owner) {
                eprintln!("Failed to roll back private skill owner directory: {error}");
            }
        } else {
            for path in &self.packages {
                if let Err(error) = remove_tree(path) {
                    eprintln!("Failed to roll back private skill package directory: {error}");
                }
            }
        }
    }
}
