//! Ownership rules shared by every project-group mutation: which project keeps a
//! folder's chats when the folder is claimed as a primary root, registered as an
//! additional root, detached, or relocated.

use super::project_groups::{ProjectGroupRecord, ProjectPrimaryConflict, GROUP_NAMESPACE};
use super::{now_ms, project_display_name, project_path_key, Database, Result};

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
    /// root, `SHARED_ROOT_IN_USE` when another project still registers it while
    /// this one detaches it. Each names a different remedy, so the wire reason
    /// distinguishes them.
    pub reason: &'static str,
}

impl Database {
    /// Refuses a primary claim on a folder another project owns or depends on.
    ///
    /// A stored group's primary root stays exclusive. A folder that is only
    /// another group's additional root has no stored primary owner, yet making it
    /// primary would move its chats out of that project and let this project's
    /// deletion take them along, so it is refused with `SECONDARY_WITHOUT_OWNER`
    /// until it owns nothing.
    pub(super) fn ensure_primary_available(
        &self,
        path: &str,
        group_id: Option<&str>,
    ) -> Result<()> {
        if let Some(owner) = self.primary_group_for_path(path)? {
            if !owner.legacy && Some(owner.id.as_str()) != group_id {
                return Err(ProjectPrimaryConflict {
                    owner_name: owner.name,
                    path: path.to_string(),
                }
                .into());
            }
            return Ok(());
        }
        let groups = self.list_project_groups()?;
        let Some(member) = Self::primary_or_unique_member_group(&groups, path)? else {
            return Ok(());
        };
        if member.legacy || Some(member.id.as_str()) == group_id {
            return Ok(());
        }
        if !super::project_path_migration::project_path_owns_data(&self.conn, path)? {
            return Ok(());
        }
        // The folder is another project's additional root, not its primary: the
        // remedy is to promote it there first, so the refusal carries the reason
        // whose message names that step instead of a primary-folder swap.
        Err(ProjectFolderOwnerConflict {
            owner_name: member.name.clone(),
            path: path.to_string(),
            reason: "SECONDARY_WITHOUT_OWNER",
        }
        .into())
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
    /// first. Creating a group from several folders and upgrading a standalone
    /// project into a group stay the explicit merge paths, where another
    /// standalone project's chats are meant to join; a folder that is only
    /// another group's additional root is still refused there.
    pub(super) fn ensure_added_roots_keep_their_owner(
        &self,
        current: &ProjectGroupRecord,
        groups: &[ProjectGroupRecord],
        ordered: &[String],
        primary: &str,
    ) -> Result<()> {
        // Upgrading a standalone project into a group is the explicit merge
        // path, so it may absorb other standalone projects. It may still not
        // make a folder another group uses as an additional root a member of a
        // second group: that folder would belong to two groups with no owner.
        let merging = current.legacy;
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
            if let Some(conflict) = self.folder_owner_conflict(groups, path)? {
                if merging && conflict.reason == "INDEPENDENT_OWNER" {
                    continue;
                }
                return Err(conflict.into());
            }
        }
        Ok(())
    }

    /// A new group may be built out of standalone projects: that is the explicit
    /// merge path. It may not make a folder that another project already uses as
    /// an additional folder a member of a second project, because that folder
    /// would then have no owner at all.
    pub(super) fn ensure_new_group_shares_only_owned_folders(
        &self,
        groups: &[ProjectGroupRecord],
        folders: &[String],
    ) -> Result<()> {
        for path in folders.iter().skip(1) {
            if let Some(conflict) = self.folder_owner_conflict(groups, path)? {
                if conflict.reason == "SECONDARY_WITHOUT_OWNER" {
                    return Err(conflict.into());
                }
            }
        }
        Ok(())
    }

    /// The conflict that stops `path` becoming another project's additional
    /// folder, or `None` when sharing it moves nothing: an empty folder, or a
    /// folder whose stored primary owner keeps it.
    pub(super) fn folder_owner_conflict(
        &self,
        groups: &[ProjectGroupRecord],
        path: &str,
    ) -> Result<Option<ProjectFolderOwnerConflict>> {
        // An empty folder owns nothing, so sharing it moves nothing.
        if !super::project_path_migration::project_path_owns_data(&self.conn, path)? {
            return Ok(None);
        }
        let Some(owner) = Self::primary_or_unique_member_group(groups, path)? else {
            return Ok(None);
        };
        let reason = if owner.legacy {
            "INDEPENDENT_OWNER"
        } else if project_path_key(&owner.primary_path) == project_path_key(path) {
            return Ok(None);
        } else {
            "SECONDARY_WITHOUT_OWNER"
        };
        Ok(Some(ProjectFolderOwnerConflict {
            owner_name: owner.name.clone(),
            path: path.to_string(),
            reason,
        }))
    }
    /// A folder that loses its primary owner in `current` keeps its chats only
    /// while no other project registers it, or while one of them holds it as its
    /// own primary root. Otherwise it would belong to two groups with no owner,
    /// so the edit is refused until that project drops it.
    pub(super) fn ensure_detached_root_keeps_owner(
        &self,
        groups: &[ProjectGroupRecord],
        current_id: &str,
        path: &str,
    ) -> Result<()> {
        let key = project_path_key(path);
        let borrowers = groups
            .iter()
            .filter(|group| !group.legacy && group.id != current_id)
            .filter(|group| {
                group
                    .roots
                    .iter()
                    .any(|root| project_path_key(&root.path) == key)
            })
            .collect::<Vec<_>>();
        let Some(borrower) = borrowers.first() else {
            return Ok(());
        };
        // The project that holds the folder as its primary root keeps the chats,
        // so stopping a secondary registration here moves nothing.
        if borrowers
            .iter()
            .any(|group| project_path_key(&group.primary_path) == key)
        {
            return Ok(());
        }
        if !super::project_path_migration::project_path_owns_data(&self.conn, path)? {
            return Ok(());
        }
        Err(ProjectFolderOwnerConflict {
            owner_name: borrower.name.clone(),
            path: path.to_string(),
            reason: "SHARED_ROOT_IN_USE",
        }
        .into())
    }

    /// A relocated folder keeps one identity, so every project that registered
    /// the old path as an additional root follows it to the new path instead of
    /// keeping a registration that no longer names a folder.
    pub(super) fn rewrite_shared_root_registrations(
        &self,
        groups: &[ProjectGroupRecord],
        current_id: &str,
        source: &str,
        target: &str,
    ) -> Result<()> {
        let source_key = project_path_key(source);
        let borrowers = groups
            .iter()
            .filter(|group| !group.legacy && group.id != current_id)
            .cloned()
            .collect::<Vec<_>>();
        for mut group in borrowers {
            let mut changed = false;
            for root in &mut group.roots {
                if project_path_key(&root.path) == source_key {
                    root.path = target.to_string();
                    root.name = project_display_name(target);
                    changed = true;
                }
            }
            if !changed {
                continue;
            }
            // A borrower that already registers the relocation target keeps one
            // root: the rewritten entry must not leave two identical folders.
            let mut seen = std::collections::HashSet::new();
            group
                .roots
                .retain(|root| seen.insert(project_path_key(&root.path)));
            for (position, root) in group.roots.iter_mut().enumerate() {
                root.position = position as i64;
            }
            group.primary_path = group.roots[0].path.clone();
            group.updated_at = now_ms();
            self.kv_set(GROUP_NAMESPACE, &group.id, &serde_json::to_value(&group)?)?;
        }
        Ok(())
    }
}
