use super::*;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::model::{ProjectMemoryEntryRecord, ProjectMemoryRecord, ProjectRecord};
use super::repositories::{
    canonical_project_path, normalize_project_memory_entries, project_display_name,
    project_path_key, render_project_memory_entries, MAX_PROJECT_MEMORY_BYTES,
};

const GROUP_NAMESPACE: &str = "projectGroups";
const GROUP_MEMORY_NAMESPACE: &str = "projectGroupMemory";
const GROUP_INSTRUCTIONS_NAMESPACE: &str = "projectGroupInstructions";
pub const MAX_PROJECT_GROUP_NAME_CHARS: usize = 80;
pub const MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES: usize = 32 * 1024;

pub const REMOTE_PROJECT_PREFIX: &str = "remote-project:";

#[derive(Debug, thiserror::Error)]
#[error("folder is already the primary root of project {owner_name}: {path}")]
pub(crate) struct ProjectPrimaryConflict {
    pub owner_name: String,
    pub path: String,
}

/// A folder that already owns chats, memory, or scheduled work keeps them with
/// the project that owns it. Registering it as another project's additional
/// folder would either move that work into the borrower or leave the folder with
/// no owner at all, so the edit is refused and the UI names the owning project.
#[derive(Debug, thiserror::Error)]
#[error("folder still belongs to project {owner_name}: {path}")]
pub(crate) struct ProjectFolderOwnerConflict {
    pub owner_name: String,
    pub path: String,
    /// `INDEPENDENT_OWNER` when the folder is still its own standalone project,
    /// `SECONDARY_WITHOUT_OWNER` when it is only another project's additional
    /// root. Each names a different remedy, so the wire reason distinguishes
    /// them.
    pub reason: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteWorkspace {
    pub host_key: String,
    pub path: String,
}

impl RemoteWorkspace {
    pub fn validate(&self) -> Result<()> {
        if self.host_key.trim().is_empty()
            || self.host_key.len() > 200
            || self.host_key.contains(':')
            || self.host_key.chars().any(char::is_control)
            || !self.path.starts_with('/')
            || self.path.len() > 4096
            || self.path.chars().any(char::is_control)
        {
            return Err(anyhow!("invalid remote workspace binding"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroupRoot {
    pub path: String,
    pub name: String,
    pub position: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroupRecord {
    pub id: String,
    pub name: String,
    pub primary_path: String,
    pub roots: Vec<ProjectGroupRoot>,
    pub created_at: i64,
    pub updated_at: i64,
    pub pinned: bool,
    pub last_opened_at: i64,
    #[serde(default)]
    pub legacy: bool,
    /// Roots removed without chats remain suppressed as legacy projections.
    #[serde(default)]
    pub detached_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<RemoteWorkspace>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroupContextRecord {
    pub group_id: String,
    pub roots: Vec<ProjectGroupRoot>,
    pub instructions: String,
    pub memory: ProjectMemoryRecord,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<RemoteWorkspace>,
}

fn group_from_value(raw: &str) -> Result<ProjectGroupRecord> {
    let group: ProjectGroupRecord = serde_json::from_str(raw)?;
    if group.id.trim().is_empty() || group.name.trim().is_empty() {
        return Err(anyhow!("project group record is missing an id or name"));
    }
    if group.roots.is_empty() || group.primary_path.trim().is_empty() {
        return Err(anyhow!("project group record must contain a primary root"));
    }
    if group.roots[0].path != group.primary_path {
        return Err(anyhow!("project group primary root must be first"));
    }
    if let Some(remote) = &group.remote {
        remote.validate()?;
        if group.primary_path != format!("{REMOTE_PROJECT_PREFIX}{}", group.id)
            || group.roots.len() != 1
        {
            return Err(anyhow!("invalid remote project identity"));
        }
    } else if group.primary_path.starts_with(REMOTE_PROJECT_PREFIX) {
        return Err(anyhow!("remote project identity requires a binding"));
    }
    Ok(group)
}

fn legacy_group(project: &ProjectRecord) -> ProjectGroupRecord {
    ProjectGroupRecord {
        id: format!("legacy:{}", project.path),
        name: project.name.clone(),
        primary_path: project.path.clone(),
        roots: vec![ProjectGroupRoot {
            path: project.path.clone(),
            name: project.name.clone(),
            position: 0,
        }],
        created_at: project.created_at,
        updated_at: project.last_opened_at,
        pinned: project.pinned,
        last_opened_at: project.last_opened_at,
        legacy: true,
        detached_paths: Vec::new(),
        remote: None,
    }
}

impl Database {
    pub fn remote_workspace_for_path(&self, path: &str) -> Result<Option<RemoteWorkspace>> {
        if !path.starts_with(REMOTE_PROJECT_PREFIX) {
            return Ok(None);
        }
        let group = self
            .group_by_id(&path[REMOTE_PROJECT_PREFIX.len()..])?
            .ok_or_else(|| anyhow!("remote project not found"))?;
        if group.primary_path != path {
            return Err(anyhow!("invalid remote project identity"));
        }
        group
            .remote
            .map(Some)
            .ok_or_else(|| anyhow!("remote project binding missing"))
    }

    pub fn create_remote_project_group(
        &self,
        name: &str,
        remote: RemoteWorkspace,
    ) -> Result<ProjectGroupRecord> {
        remote.validate()?;
        let name = name.trim();
        if name.is_empty() || name.chars().count() > MAX_PROJECT_GROUP_NAME_CHARS {
            return Err(anyhow!("project group name is invalid"));
        }
        if self
            .stored_project_groups()?
            .iter()
            .any(|group| group.remote.as_ref() == Some(&remote))
        {
            return Err(anyhow!("folder already belongs to a project group"));
        }
        let id = Uuid::new_v4().to_string();
        let primary_path = format!("{REMOTE_PROJECT_PREFIX}{id}");
        let now = now_ms();
        let group = ProjectGroupRecord {
            id,
            name: name.to_string(),
            primary_path: primary_path.clone(),
            roots: vec![ProjectGroupRoot {
                path: primary_path.clone(),
                name: name.to_string(),
                position: 0,
            }],
            created_at: now,
            updated_at: now,
            pinned: false,
            last_opened_at: now,
            legacy: false,
            detached_paths: Vec::new(),
            remote: Some(remote),
        };
        let transaction = self.conn.unchecked_transaction()?;
        // The synthetic row owns local session metadata; no remote directory is
        // ever probed, canonicalized or created on this machine.
        self.conn.execute(
            "INSERT INTO projects(path,name,created_at,last_opened_at) VALUES(?1,?2,?3,?3)",
            params![primary_path, name, now],
        )?;
        self.kv_set(GROUP_NAMESPACE, &group.id, &serde_json::to_value(&group)?)?;
        transaction.commit()?;
        Ok(group)
    }

    fn stored_project_groups(&self) -> Result<Vec<ProjectGroupRecord>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT value_json FROM kv WHERE ns = ?1 ORDER BY key")?;
        let rows = stmt.query_map(params![GROUP_NAMESPACE], |row| row.get::<_, String>(0))?;
        rows.map(|row| group_from_value(&row?)).collect()
    }

    fn group_by_id(&self, id: &str) -> Result<Option<ProjectGroupRecord>> {
        Ok(self
            .list_project_groups()?
            .into_iter()
            .find(|group| group.id == id))
    }

    pub fn list_project_groups(&self) -> Result<Vec<ProjectGroupRecord>> {
        let projects = self.list_projects()?;
        let stored = self.stored_project_groups()?;
        // Membership is decided on comparison keys so a second spelling of the
        // same folder (Windows case, extended-length prefix) never projects a
        // duplicate standalone project beside its group.
        let mut used_keys = std::collections::HashSet::new();
        let mut groups = Vec::with_capacity(stored.len() + projects.len());

        for mut group in stored {
            for root in &mut group.roots {
                let path = canonical_project_path(&root.path)
                    .ok_or_else(|| anyhow!("project group root path must not be blank"))?;
                root.path = path.clone();
                used_keys.insert(project_path_key(&path));
            }
            group.primary_path = group.roots[0].path.clone();
            for path in &group.detached_paths {
                if let Some(path) = canonical_project_path(path) {
                    used_keys.insert(project_path_key(&path));
                }
            }
            groups.push(group);
        }
        for project in projects {
            if !used_keys.contains(&project_path_key(&project.path)) {
                groups.push(legacy_group(&project));
            }
        }
        groups.sort_by(|left, right| {
            right
                .pinned
                .cmp(&left.pinned)
                .then(right.last_opened_at.cmp(&left.last_opened_at))
                .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
        });
        Ok(groups)
    }

    /// Resolve the owner of an exact project path, including a standalone
    /// legacy projection. Secondary membership never conveys ownership.
    pub fn primary_group_for_path(&self, path: &str) -> Result<Option<ProjectGroupRecord>> {
        let Some(canonical) = canonical_project_path(path) else {
            return Ok(None);
        };
        Ok(Self::primary_owner(&self.list_project_groups()?, &canonical)?.cloned())
    }

    fn primary_owner<'a>(
        groups: &'a [ProjectGroupRecord],
        path: &str,
    ) -> Result<Option<&'a ProjectGroupRecord>> {
        let key = project_path_key(path);
        let mut owners = groups
            .iter()
            .filter(|group| project_path_key(&group.primary_path) == key);
        let owner = owners.next();
        if owners.next().is_some() {
            return Err(anyhow!(
                "multiple project groups have the same primary folder: {path}"
            ));
        }
        Ok(owner)
    }

    /// Compatibility for path-scoped data formerly associated with a single
    /// group. Prefer the primary owner and use a secondary membership only
    /// when it is unambiguous.
    pub(crate) fn primary_or_unique_member_group<'a>(
        groups: &'a [ProjectGroupRecord],
        path: &str,
    ) -> Result<Option<&'a ProjectGroupRecord>> {
        let key = project_path_key(path);
        if let Some(primary) = Self::primary_owner(groups, path)? {
            return Ok(Some(primary));
        }
        let mut members = groups.iter().filter(|group| {
            group
                .roots
                .iter()
                .any(|root| project_path_key(&root.path) == key)
        });
        Ok(members.next().filter(|_| members.next().is_none()))
    }

    pub(crate) fn session_project_group_for_path(
        &self,
        path: &str,
    ) -> Result<Option<ProjectGroupRecord>> {
        let Some(canonical) = canonical_project_path(path) else {
            return Ok(None);
        };
        let groups = self.list_project_groups()?;
        Ok(Self::primary_or_unique_member_group(&groups, &canonical)?.cloned())
    }

    fn ensure_primary_available(&self, path: &str, group_id: Option<&str>) -> Result<()> {
        if let Some(owner) = self.primary_group_for_path(path)? {
            if !owner.legacy && Some(owner.id.as_str()) != group_id {
                return Err(ProjectPrimaryConflict {
                    owner_name: owner.name,
                    path: path.to_string(),
                }
                .into());
            }
        }
        Ok(())
    }

    /// Additional folders added to an existing project never take chats away
    /// from the project that owns them, and never leave a folder's chats without
    /// an owner.
    ///
    /// Sharing a folder a stored group holds as its primary root is the real
    /// sharing case: that owner keeps the chats. A standalone project, or a
    /// folder that is only another group's additional root, has no stored owner
    /// to fall back on, so registering it here would either move its chats into
    /// this project or make the folder a member of several groups with no owner
    /// at all. Both are refused; the folder has to become a primary folder
    /// first. Creating or upgrading a group from several folders stays the
    /// explicit merge path.
    fn ensure_added_roots_keep_their_owner(
        &self,
        current: &ProjectGroupRecord,
        groups: &[ProjectGroupRecord],
        ordered: &[String],
        primary: &str,
    ) -> Result<()> {
        if current.legacy {
            return Ok(());
        }
        let primary_key = project_path_key(primary);
        for path in ordered {
            let key = project_path_key(path);
            if key == primary_key
                || current
                    .roots
                    .iter()
                    .any(|root| project_path_key(&root.path) == key)
            {
                continue;
            }
            // An empty folder owns nothing, so sharing it moves nothing.
            if !super::project_path_migration::project_path_owns_data(&self.conn, path)? {
                continue;
            }
            let Some(owner) = Self::primary_or_unique_member_group(groups, path)? else {
                continue;
            };
            let reason = if owner.legacy {
                "INDEPENDENT_OWNER"
            } else if project_path_key(&owner.primary_path) == key {
                continue;
            } else {
                "SECONDARY_WITHOUT_OWNER"
            };
            return Err(ProjectFolderOwnerConflict {
                owner_name: owner.name.clone(),
                path: path.clone(),
                reason,
            }
            .into());
        }
        Ok(())
    }

    /// Delete a stored project group record together with its group-scoped
    /// memory and instructions. The underlying project rows are left untouched;
    /// callers remove those separately when appropriate.
    pub fn delete_project_group_record(&self, id: &str) -> Result<()> {
        self.kv_delete(GROUP_NAMESPACE, id)?;
        self.kv_delete(GROUP_MEMORY_NAMESPACE, id)?;
        self.kv_delete(GROUP_INSTRUCTIONS_NAMESPACE, id)?;
        Ok(())
    }

    pub fn create_project_group(&self, name: &str, paths: &[String]) -> Result<ProjectGroupRecord> {
        let name = name.trim();
        if name.is_empty() {
            return Err(anyhow!("project group name must not be blank"));
        }
        if name.chars().count() > MAX_PROJECT_GROUP_NAME_CHARS {
            return Err(anyhow!(
                "project group name exceeds {MAX_PROJECT_GROUP_NAME_CHARS} characters"
            ));
        }
        let mut canonical_paths: Vec<String> = Vec::with_capacity(paths.len());
        for raw in paths {
            let path = canonical_project_path(raw)
                .ok_or_else(|| anyhow!("project group root path must not be blank"))?;
            if !Path::new(&path).is_dir() {
                return Err(anyhow!("project group root is not a directory: {path}"));
            }
            if canonical_paths
                .iter()
                .any(|candidate| project_path_key(candidate) == project_path_key(&path))
            {
                continue;
            }
            canonical_paths.push(path);
        }
        let primary = canonical_paths
            .first()
            .ok_or_else(|| anyhow!("project group requires at least one folder"))?;
        let transaction = self.conn.unchecked_transaction()?;
        self.ensure_primary_available(primary, None)?;

        let now = now_ms();
        let roots = canonical_paths
            .iter()
            .enumerate()
            .map(|(position, path)| ProjectGroupRoot {
                path: path.clone(),
                name: project_display_name(path),
                position: position as i64,
            })
            .collect::<Vec<_>>();
        for path in &canonical_paths {
            self.ensure_project(path, false)?;
        }
        let group = ProjectGroupRecord {
            id: Uuid::new_v4().to_string(),
            name: name.to_string(),
            primary_path: primary.clone(),
            roots,
            created_at: now,
            updated_at: now,
            pinned: false,
            last_opened_at: now,
            legacy: false,
            detached_paths: Vec::new(),
            remote: None,
        };
        self.kv_set(GROUP_NAMESPACE, &group.id, &serde_json::to_value(&group)?)?;
        transaction.commit()?;
        Ok(group)
    }

    /// Edits a stored group's display name and ordered roots.
    ///
    /// `primary` selects which selected root becomes the primary root; the
    /// stored primary is kept when it is `None`, and dropping it from `paths`
    /// without naming a replacement is refused. The primary root always stays
    /// first, so naming another root reorders the group around it.
    pub fn update_project_group(
        &self,
        id: &str,
        name: &str,
        paths: &[String],
        primary: Option<&str>,
    ) -> Result<ProjectGroupRecord> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > MAX_PROJECT_GROUP_NAME_CHARS {
            return Err(anyhow!("project group name is invalid"));
        }
        let Some(current) = self.group_by_id(id.trim())? else {
            return Err(anyhow!("project group not found"));
        };
        if current.remote.is_some() {
            let keeps_current_primary = primary.is_none_or(|path| path == current.primary_path);
            if paths != [current.primary_path.clone()] || !keeps_current_primary {
                return Err(anyhow!("remote project folder binding cannot be changed"));
            }
            return self.rename_project_group(&current.id, name);
        }
        let transaction = self.conn.unchecked_transaction()?;
        let current_primary = canonical_project_path(&current.primary_path)
            .ok_or_else(|| anyhow!("project group primary path is invalid"))?;
        let requested_primary = primary
            .map(|path| {
                canonical_project_path(path)
                    .ok_or_else(|| anyhow!("project group primary path must not be blank"))
            })
            .transpose()?;
        let mut selected: Vec<String> = Vec::with_capacity(paths.len());
        for raw in paths {
            let path = canonical_project_path(raw)
                .ok_or_else(|| anyhow!("project group root path must not be blank"))?;
            let key = project_path_key(&path);
            // A root this group already owns may have been renamed or unmounted
            // externally since it was stored; editing the group must still be
            // able to keep, reorder, or drop it (#1869). Only folders that are
            // new to the group must exist on disk.
            let is_current_root = current
                .roots
                .iter()
                .any(|root| project_path_key(&root.path) == key);
            if !is_current_root && !Path::new(&path).is_dir() {
                return Err(anyhow!("project group root is not a directory: {path}"));
            }
            if selected
                .iter()
                .any(|candidate| project_path_key(candidate) == key)
            {
                continue;
            }
            selected.push(path);
        }
        let primary = match requested_primary {
            Some(requested)
                if selected
                    .iter()
                    .any(|path| project_path_key(path) == project_path_key(&requested)) =>
            {
                requested
            }
            Some(requested) => {
                return Err(anyhow!(
                    "the primary folder must be one of the group folders: {requested}"
                ))
            }
            None if selected
                .iter()
                .any(|path| project_path_key(path) == project_path_key(&current_primary)) =>
            {
                current_primary.clone()
            }
            None => return Err(anyhow!("the primary folder cannot be removed")),
        };
        self.ensure_primary_available(&primary, Some(&current.id))?;
        let groups = self.list_project_groups()?;
        let other_roots: std::collections::HashSet<String> = groups
            .iter()
            .filter(|group| !group.legacy && group.id != current.id)
            .flat_map(|group| group.roots.iter())
            .map(|root| project_path_key(&root.path))
            .collect();
        let primary_key = project_path_key(&primary);
        let mut ordered = vec![primary.clone()];
        ordered.extend(
            selected
                .into_iter()
                .filter(|path| project_path_key(path) != primary_key),
        );
        self.ensure_added_roots_keep_their_owner(&current, &groups, &ordered, &primary)?;

        let removed = current
            .roots
            .iter()
            .map(|root| root.path.as_str())
            .filter(|path| {
                let key = project_path_key(path);
                !ordered
                    .iter()
                    .any(|candidate| project_path_key(candidate) == key)
            })
            .collect::<Vec<_>>();
        // An edit that leaves one root is an explicit relocation only when the
        // project being replaced no longer exists on disk; replacing a folder
        // that still exists keeps the detach semantics below (#2469).
        let current_primary_key = project_path_key(&current_primary);
        let relocation_source = if ordered.len() != 1 {
            None
        } else if current.roots.len() == 1 {
            // One-save repair: the sole root is swapped for its replacement.
            (primary_key != current_primary_key && !Path::new(&current_primary).is_dir())
                .then(|| current_primary.clone())
        } else {
            // Two-step repair (#1869): the replacement was saved next to the
            // stale root first and the stale root is dropped now. Relocate only
            // one unambiguous stale project with data onto an empty target;
            // otherwise the stale root detaches as before.
            let mut stale = Vec::new();
            for path in &removed {
                if (project_path_key(path) == current_primary_key
                    || !other_roots.contains(&project_path_key(path)))
                    && !Path::new(path).is_dir()
                    && super::project_path_migration::project_path_owns_data(&self.conn, path)?
                {
                    stale.push(path.to_string());
                }
            }
            if stale.len() == 1
                && !super::project_path_migration::project_path_owns_data(&self.conn, &primary)?
            {
                stale.pop()
            } else {
                None
            }
        };
        let mut removed_without_sessions = Vec::new();
        for path in &removed {
            if relocation_source.as_deref() == Some(*path) {
                continue;
            }
            let has_sessions: bool = self.conn.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM sessions s
                    JOIN projects p ON p.id = s.project_id
                    WHERE p.path = ?1
                )",
                params![path],
                |row| row.get(0),
            )?;
            if !has_sessions {
                removed_without_sessions.push(*path);
            }
        }
        if let Some(source) = relocation_source.as_deref() {
            super::project_path_migration::relocate_project_path(&self.conn, source, &primary)?;
        } else {
            for path in &ordered {
                self.ensure_project(path, false)?;
            }
        }

        if current.legacy && ordered.len() == 1 {
            self.conn
                .prepare_cached("UPDATE projects SET name = ?1 WHERE path = ?2")?
                .execute(params![name, primary])?;
            let mut legacy = current;
            legacy.name = name.to_string();
            if relocation_source.is_some() {
                legacy.id = format!("legacy:{primary}");
                legacy.primary_path = primary.clone();
                legacy.roots[0].path = primary.clone();
                legacy.roots[0].name = project_display_name(&primary);
            }
            transaction.commit()?;
            return Ok(legacy);
        }

        let now = now_ms();
        let roots = ordered
            .iter()
            .enumerate()
            .map(|(position, path)| ProjectGroupRoot {
                path: path.clone(),
                name: project_display_name(path),
                position: position as i64,
            })
            .collect::<Vec<_>>();
        let mut detached_paths = current.detached_paths;
        for path in removed_without_sessions {
            if !detached_paths
                .iter()
                .any(|candidate| project_path_key(candidate) == project_path_key(path))
            {
                detached_paths.push(path.to_string());
            }
        }
        detached_paths.retain(|path| {
            let key = project_path_key(path);
            !ordered
                .iter()
                .any(|candidate| project_path_key(candidate) == key)
        });

        let group = ProjectGroupRecord {
            id: if current.legacy {
                Uuid::new_v4().to_string()
            } else {
                current.id
            },
            name: name.to_string(),
            primary_path: primary,
            roots,
            created_at: current.created_at,
            updated_at: now,
            pinned: current.pinned,
            last_opened_at: current.last_opened_at,
            legacy: false,
            detached_paths,
            remote: None,
        };
        if current.legacy {
            // A legacy project may already have path-scoped memory. Merge the
            // memory of every selected legacy root into the new group so
            // upgrading a project never silently discards user context.
            let mut merged_entries = Vec::new();
            for (root_index, path) in ordered.iter().enumerate() {
                if other_roots.contains(&project_path_key(path)) {
                    continue;
                }
                let memory = self.get_project_memory(path)?;
                if let Some(entries) = memory.entries {
                    merged_entries.extend(entries.into_iter().map(|entry| {
                        ProjectMemoryEntryRecord {
                            id: format!("root-{root_index}-{}", entry.id),
                            title: entry.title,
                            content: entry.content,
                        }
                    }));
                } else if !memory.content.is_empty() {
                    merged_entries.push(ProjectMemoryEntryRecord {
                        id: format!("root-{root_index}-legacy"),
                        title: project_display_name(path),
                        content: memory.content,
                    });
                }
            }
            if !merged_entries.is_empty() {
                let content = render_project_memory_entries(&merged_entries);
                self.kv_set(
                    GROUP_MEMORY_NAMESPACE,
                    &group.id,
                    &serde_json::json!({
                        "format": "entries-v1",
                        "content": content,
                        "entries": merged_entries,
                        "updatedAt": now_ms()
                    }),
                )?;
            }
        }
        self.kv_set(GROUP_NAMESPACE, &group.id, &serde_json::to_value(&group)?)?;
        transaction.commit()?;
        Ok(group)
    }

    /// Removes one root from a stored group as part of that project's delete
    /// (#1358). The caller preflights running sessions and then deletes this
    /// project's sessions as part of the same RPC flow. Unlike
    /// `update_project_group`, this may remove the fixed primary root; the
    /// first remaining root becomes primary. Removing the last root deletes
    /// the group record.
    pub fn remove_project_from_group(
        &self,
        id: &str,
        path: &str,
    ) -> Result<Option<ProjectGroupRecord>> {
        let Some(current) = self.group_by_id(id.trim())? else {
            return Err(anyhow!("project group not found"));
        };
        if current.legacy {
            return Ok(Some(current));
        }
        let target = canonical_project_path(path).unwrap_or_else(|| path.to_string());
        let target_key = project_path_key(&target);
        let Some(removed) = current
            .roots
            .iter()
            .find(|root| {
                project_path_key(&root.path) == target_key
                    || canonical_project_path(&root.path).as_deref() == Some(target.as_str())
            })
            .map(|root| root.path.clone())
        else {
            return Ok(Some(current));
        };
        let removed_key = project_path_key(&removed);
        let remaining: Vec<String> = current
            .roots
            .iter()
            .map(|root| root.path.clone())
            .filter(|candidate| project_path_key(candidate) != removed_key)
            .collect();
        if remaining.is_empty() {
            self.delete_project_group_record(&current.id)?;
            return Ok(None);
        }
        // The primary moves to the first remaining root when it is removed.
        let primary = if current.primary_path == removed {
            self.ensure_primary_available(&remaining[0], Some(&current.id))?;
            remaining[0].clone()
        } else {
            current.primary_path.clone()
        };
        let ordered = vec![primary.clone()];
        let mut ordered = ordered;
        ordered.extend(
            remaining
                .into_iter()
                .filter(|candidate| candidate != &primary),
        );

        let now = now_ms();
        let roots = ordered
            .iter()
            .enumerate()
            .map(|(position, candidate)| ProjectGroupRoot {
                path: candidate.clone(),
                name: project_display_name(candidate),
                position: position as i64,
            })
            .collect::<Vec<_>>();
        let group = ProjectGroupRecord {
            id: current.id,
            name: current.name,
            primary_path: primary,
            roots,
            created_at: current.created_at,
            updated_at: now,
            pinned: current.pinned,
            last_opened_at: current.last_opened_at,
            legacy: false,
            detached_paths: current.detached_paths,
            remote: current.remote,
        };
        self.kv_set(GROUP_NAMESPACE, &group.id, &serde_json::to_value(&group)?)?;
        Ok(Some(group))
    }

    pub fn rename_project_group(&self, id: &str, name: &str) -> Result<ProjectGroupRecord> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > MAX_PROJECT_GROUP_NAME_CHARS {
            return Err(anyhow!("project group name is invalid"));
        }
        let Some(mut group) = self.group_by_id(id.trim())? else {
            return Err(anyhow!("project group not found"));
        };
        if group.legacy {
            self.conn
                .prepare_cached("UPDATE projects SET name = ?1 WHERE path = ?2")?
                .execute(params![name, group.primary_path])?;
        } else {
            group.name = name.to_string();
            if group.remote.is_some() {
                group.roots[0].name = name.to_string();
                self.conn.execute(
                    "UPDATE projects SET name = ?1 WHERE path = ?2",
                    params![name, group.primary_path],
                )?;
            }
            group.updated_at = now_ms();
            self.kv_set(GROUP_NAMESPACE, &group.id, &serde_json::to_value(&group)?)?;
        }
        group.name = name.to_string();
        Ok(group)
    }

    pub fn get_project_group_memory(&self, id: &str) -> Result<ProjectMemoryRecord> {
        let Some(group) = self.group_by_id(id)? else {
            return Err(anyhow!("project group not found"));
        };
        if group.legacy {
            return self.get_project_memory(&group.primary_path);
        }
        let value = self.kv_get(GROUP_MEMORY_NAMESPACE, &group.id)?;
        let content = value
            .as_ref()
            .and_then(|item| item.get("content"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let updated_at = value
            .as_ref()
            .and_then(|item| item.get("updatedAt"))
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let entries = value
            .as_ref()
            .and_then(super::repositories::parse_project_memory_entries);
        Ok(ProjectMemoryRecord {
            content,
            entries,
            updated_at,
        })
    }

    pub fn set_project_group_memory(
        &self,
        id: &str,
        raw_entries: &Value,
    ) -> Result<ProjectMemoryRecord> {
        let Some(group) = self.group_by_id(id)? else {
            return Err(anyhow!("project group not found"));
        };
        if group.legacy {
            return self.set_project_memory_entries(&group.primary_path, raw_entries);
        }
        let entries = normalize_project_memory_entries(raw_entries)?;
        let content = render_project_memory_entries(&entries);
        if content.len() > MAX_PROJECT_MEMORY_BYTES {
            return Err(anyhow!(
                "project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"
            ));
        }
        let updated_at = now_ms();
        self.kv_set(
            GROUP_MEMORY_NAMESPACE,
            &group.id,
            &serde_json::json!({
                "format": "entries-v1",
                "content": content,
                "entries": entries,
                "updatedAt": updated_at
            }),
        )?;
        Ok(ProjectMemoryRecord {
            content,
            entries: Some(entries),
            updated_at,
        })
    }

    pub fn get_project_group_instructions(&self, id: &str) -> Result<String> {
        let Some(group) = self.group_by_id(id)? else {
            return Err(anyhow!("project group not found"));
        };
        if group.legacy {
            return Ok(String::new());
        }
        Ok(self
            .kv_get(GROUP_INSTRUCTIONS_NAMESPACE, &group.id)?
            .and_then(|value| {
                value
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_default())
    }

    pub fn set_project_group_instructions(&self, id: &str, content: &str) -> Result<String> {
        let Some(group) = self.group_by_id(id)? else {
            return Err(anyhow!("project group not found"));
        };
        if group.legacy {
            return Err(anyhow!("legacy project groups use folder instructions"));
        }
        if content.len() > MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES {
            return Err(anyhow!(
                "project instructions exceed {MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES} bytes"
            ));
        }
        self.kv_set(
            GROUP_INSTRUCTIONS_NAMESPACE,
            &group.id,
            &serde_json::json!({ "content": content, "updatedAt": now_ms() }),
        )?;
        Ok(content.to_string())
    }

    pub fn project_group_context_for_path(
        &self,
        path: &str,
    ) -> Result<Option<ProjectGroupContextRecord>> {
        let Some(group) = self.session_project_group_for_path(path)? else {
            return Ok(None);
        };
        if group.legacy {
            return Ok(None);
        }
        Ok(Some(ProjectGroupContextRecord {
            group_id: group.id.clone(),
            roots: group.roots,
            instructions: self.get_project_group_instructions(&group.id)?,
            memory: self.get_project_group_memory(&group.id)?,
            remote: group.remote,
        }))
    }
}
