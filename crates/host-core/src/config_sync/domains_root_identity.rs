use super::*;

/// Domains whose entities are bound to one project-group root.
const ROOT_BOUND_DOMAINS: [&str; 5] = [
    DOMAIN_MCP,
    DOMAIN_SKILLS,
    DOMAIN_INSTRUCTIONS,
    DOMAIN_MEMORY,
    DOMAIN_AUTOMATION,
];

/// Current root identity: a stable hash of the canonical root path. It
/// does not depend on the root's position in its group or on which group
/// currently owns the folder, so promoting, reordering, adding, or
/// removing roots and moving a shared folder between groups never
/// renumbers a folder. Receiving devices bind this identity to their
/// local folder through an explicit per-root mapping.
pub(crate) fn path_root_id(path: &str) -> String {
    stable_id("project-root", path)
}

/// Legacy root identity used before path-based identities: a stable hash
/// of the group identity and the root's ordered position. Only ever
/// reconstructed to recognize entities captured by older builds, never
/// to select a write target for current-format entities.
pub(crate) fn position_root_id(group_id: &str, position: usize) -> String {
    stable_id("project-root", &format!("{group_id}:{position}"))
}

/// The (group, root, position) identity triple a root-bound payload
/// carries, when it carries one.
pub(crate) fn entity_root_identity(
    payload: &Value,
) -> (Option<String>, Option<String>, Option<usize>) {
    let group = payload
        .get("projectGroupLogicalId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let root = payload
        .get("projectLogicalId")
        .or_else(|| payload.get("workspaceProjectLogicalId"))
        .or_else(|| payload.get("logicalId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let position = payload
        .get("projectRootPosition")
        .and_then(Value::as_u64)
        .map(|value| value as usize);
    (group, root, position)
}

/// Payload with every root-identity field removed, for recognizing the
/// same logical content under a legacy position identity and its current
/// path identity.
fn root_stripped_payload(entity: &PortableEntity) -> Value {
    let mut payload = entity.payload.clone();
    strip_keys(
        &mut payload,
        &[
            "projectLogicalId",
            "workspaceProjectLogicalId",
            "logicalId",
            "projectRootPosition",
        ],
    );
    payload
}

/// Derive legacy position-root-id -> current root-id aliases from the
/// manifests at hand (acknowledged base, observed projection, local
/// capture, remote revision). An alias is only trusted when the same
/// content appears under exactly one legacy and one current identity,
/// or when an explicit per-root mapping plus the group mapping prove
/// the correspondence for a slot. Ambiguous candidates are dropped, so
/// a root whose content is identical to another root's keeps the legacy
/// handling instead of risking a cross-folder rewrite.
pub(crate) fn derive_root_aliases(
    project_mappings: &BTreeMap<String, String>,
    project_group_mappings: &BTreeMap<String, Vec<String>>,
    manifests: &[&RevisionManifest],
) -> BTreeMap<String, String> {
    struct RootRef {
        domain: String,
        group_id: String,
        root_id: String,
        stripped: Value,
    }
    let mut legacy: Vec<RootRef> = Vec::new();
    let mut current: Vec<RootRef> = Vec::new();
    let mut slot_candidates: Vec<(String, String)> = Vec::new();
    for manifest in manifests {
        for entity in &manifest.entities {
            if !ROOT_BOUND_DOMAINS.contains(&entity.domain.as_str()) {
                continue;
            }
            let (Some(group_id), Some(root_id), Some(position)) =
                entity_root_identity(&entity.payload)
            else {
                continue;
            };
            let reference = RootRef {
                domain: entity.domain.clone(),
                group_id: group_id.clone(),
                root_id: root_id.clone(),
                stripped: root_stripped_payload(entity),
            };
            if root_id == position_root_id(&group_id, position) {
                legacy.push(reference);
            } else {
                // Slot-and-mapping proof: when this device already maps
                // the legacy identity for this slot to the group's mapped
                // folder for the slot, the current identity at the same
                // slot is the same folder even if the content changed.
                let legacy_id = position_root_id(&group_id, position);
                if project_mappings.get(&root_id).is_none() {
                    if let Some(path) = project_group_mappings
                        .get(&group_id)
                        .and_then(|paths| paths.get(position))
                    {
                        if project_mappings.get(&legacy_id) == Some(path) {
                            slot_candidates.push((legacy_id, root_id.clone()));
                        }
                    }
                }
                current.push(reference);
            }
        }
    }
    let mut candidates: BTreeMap<String, std::collections::BTreeSet<String>> = BTreeMap::new();
    for old in &legacy {
        let matches: std::collections::BTreeSet<String> = current
            .iter()
            .filter(|new| {
                new.domain == old.domain
                    && new.group_id == old.group_id
                    && new.stripped == old.stripped
            })
            .map(|new| new.root_id.clone())
            .collect();
        if matches.len() == 1 {
            candidates
                .entry(old.root_id.clone())
                .or_default()
                .extend(matches);
        }
    }
    for (old, new) in slot_candidates {
        candidates.entry(old).or_default().insert(new);
    }
    let mut reverse: BTreeMap<String, std::collections::BTreeSet<String>> = BTreeMap::new();
    for (old, news) in &candidates {
        for new in news {
            reverse.entry(new.clone()).or_default().insert(old.clone());
        }
    }
    candidates
        .into_iter()
        .filter_map(|(old, news)| {
            if news.len() != 1 {
                return None;
            }
            let new = news.into_iter().next()?;
            (reverse.get(&new).is_some_and(|olds| olds.len() == 1)).then_some((old, new))
        })
        .collect()
}

fn rewrite_entity_root_id(entity: &mut PortableEntity, old: &str, new: &str) -> bool {
    if !ROOT_BOUND_DOMAINS.contains(&entity.domain.as_str()) {
        return false;
    }
    let mut changed = false;
    if let Some(object) = entity.payload.as_object_mut() {
        for key in ["projectLogicalId", "workspaceProjectLogicalId", "logicalId"] {
            if object.get(key).and_then(Value::as_str) == Some(old) {
                object.insert((*key).into(), Value::String(new.into()));
                changed = true;
            }
        }
    }
    if !changed {
        return false;
    }
    let (base_id, suffix) = ["local", "remote"]
        .iter()
        .find_map(|candidate| {
            entity
                .entity_id
                .strip_suffix(&format!(":{candidate}"))
                .map(|base| (base.to_string(), format!(":{candidate}")))
        })
        .unwrap_or_else(|| (entity.entity_id.clone(), String::new()));
    let rewritten = if entity.domain == DOMAIN_MEMORY && base_id == format!("memory:{old}") {
        Some(format!("memory:{new}"))
    } else if entity.domain == DOMAIN_INSTRUCTIONS
        && base_id == format!("instructions:project:{old}")
    {
        Some(format!("instructions:project:{new}"))
    } else if entity.domain == DOMAIN_MCP {
        entity
            .payload
            .get("id")
            .and_then(Value::as_str)
            .and_then(|record_id| {
                let level = entity
                    .payload
                    .get("level")
                    .and_then(Value::as_str)
                    .unwrap_or("global");
                let expected = format!(
                    "mcp:{level}:{}",
                    stable_id("id", &format!("{old}:{record_id}"))
                );
                (base_id == expected).then(|| {
                    format!(
                        "mcp:{level}:{}",
                        stable_id("id", &format!("{new}:{record_id}"))
                    )
                })
            })
    } else if entity.domain == DOMAIN_SKILLS {
        entity
            .payload
            .get("id")
            .and_then(Value::as_str)
            .and_then(|record_id| {
                let expected = format!(
                    "skill:{}",
                    stable_id("skill", &format!("{old}:{record_id}"))
                );
                (base_id == expected).then(|| {
                    format!(
                        "skill:{}",
                        stable_id("skill", &format!("{new}:{record_id}"))
                    )
                })
            })
    } else {
        None
    };
    if let Some(rewritten) = rewritten {
        entity.entity_id = format!("{rewritten}{suffix}");
    }
    refresh_digest(entity);
    true
}

/// Rewrite legacy position root identities in a manifest to their
/// current identities. Entities that were already current keep their
/// keys; a rewritten duplicate of a native current entity is dropped.
pub(crate) fn rewrite_manifest_root_ids(
    manifest: &mut RevisionManifest,
    aliases: &BTreeMap<String, String>,
) {
    if aliases.is_empty() {
        return;
    }
    let native_keys: std::collections::BTreeSet<(String, String)> = manifest
        .entities
        .iter()
        .filter(|entity| {
            let (_, root, _) = entity_root_identity(&entity.payload);
            root.as_ref().is_none_or(|root| !aliases.contains_key(root))
        })
        .map(|entity| (entity.domain.clone(), entity.entity_id.clone()))
        .collect();
    let mut rewritten_flags = Vec::with_capacity(manifest.entities.len());
    for entity in &mut manifest.entities {
        let mut rewritten = false;
        for (old, new) in aliases {
            if rewrite_entity_root_id(entity, old, new) {
                rewritten = true;
                break;
            }
        }
        rewritten_flags.push(rewritten);
    }
    let mut entities = Vec::with_capacity(manifest.entities.len());
    for (entity, rewritten) in manifest.entities.drain(..).zip(rewritten_flags) {
        if rewritten && native_keys.contains(&(entity.domain.clone(), entity.entity_id.clone())) {
            continue;
        }
        entities.push(entity);
    }
    entities.sort_by(|left, right| {
        left.domain
            .cmp(&right.domain)
            .then(left.entity_id.cmp(&right.entity_id))
    });
    manifest.entities = entities;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;

    #[test]
    fn group_root_identity_survives_promotion_reorder_and_secondary_changes() {
        let data_dir = tempfile::tempdir().unwrap();
        let first = data_dir.path().join("first");
        let second = data_dir.path().join("second");
        let third = data_dir.path().join("third");
        for path in [&first, &second, &third] {
            std::fs::create_dir_all(path).unwrap();
        }
        let mut state = AppState::open(data_dir.path()).unwrap();
        let group = state
            .db
            .create_project_group(
                "Workspace",
                &[
                    first.to_string_lossy().into_owned(),
                    second.to_string_lossy().into_owned(),
                ],
            )
            .unwrap();
        let canonical_first =
            crate::db::canonical_project_path(first.to_string_lossy().as_ref()).unwrap();
        let canonical_second =
            crate::db::canonical_project_path(second.to_string_lossy().as_ref()).unwrap();
        let overrides = ProjectIdentityOverrides::default();
        let (first_id, _, first_position) =
            project_scope(&mut state, &canonical_first, &overrides).unwrap();
        let (second_id, group_id, second_position) =
            project_scope(&mut state, &canonical_second, &overrides).unwrap();
        assert_eq!(first_position, Some(0));
        assert_eq!(second_position, Some(1));
        let group_logical_id = group_id.expect("group logical id");

        // Promote the secondary root to primary: root order flips.
        state
            .db
            .update_project_group(
                &group.id,
                "Workspace",
                &[canonical_second.clone(), canonical_first.clone()],
                Some(&canonical_second),
            )
            .unwrap();
        let (promoted_second_id, _, promoted_position) =
            project_scope(&mut state, &canonical_second, &overrides).unwrap();
        let (demoted_first_id, _, _) =
            project_scope(&mut state, &canonical_first, &overrides).unwrap();
        assert_eq!(promoted_position, Some(0));
        assert_eq!(
            promoted_second_id, second_id,
            "promoting a root must not change its synced identity"
        );
        assert_eq!(
            demoted_first_id, first_id,
            "demoting the primary root must not change its synced identity"
        );
        assert_ne!(first_id, second_id);
        assert_ne!(
            second_id,
            stable_id("project-root", &format!("{group_logical_id}:1")),
            "root identity must not be derived from ordered position"
        );

        // Adding another secondary root must not renumber existing roots.
        let canonical_third =
            crate::db::canonical_project_path(third.to_string_lossy().as_ref()).unwrap();
        state
            .db
            .update_project_group(
                &group.id,
                "Workspace",
                &[
                    canonical_second.clone(),
                    canonical_third.clone(),
                    canonical_first.clone(),
                ],
                Some(&canonical_second),
            )
            .unwrap();
        let (second_after_add, _, _) =
            project_scope(&mut state, &canonical_second, &overrides).unwrap();
        let (first_after_add, _, _) =
            project_scope(&mut state, &canonical_first, &overrides).unwrap();
        assert_eq!(second_after_add, second_id);
        assert_eq!(first_after_add, first_id);
    }

    #[test]
    fn shared_root_identity_survives_owner_removal() {
        let data_dir = tempfile::tempdir().unwrap();
        let owner_path = data_dir.path().join("owner");
        let borrower_path = data_dir.path().join("borrower");
        for path in [&owner_path, &borrower_path] {
            std::fs::create_dir(path).unwrap();
        }
        let mut state = AppState::open(data_dir.path()).unwrap();
        let owner = state
            .db
            .create_project_group("Owner", &[owner_path.to_string_lossy().into_owned()])
            .unwrap();
        state
            .db
            .create_project_group(
                "Borrower",
                &[
                    borrower_path.to_string_lossy().into_owned(),
                    owner_path.to_string_lossy().into_owned(),
                ],
            )
            .unwrap();
        let canonical_owner =
            crate::db::canonical_project_path(owner_path.to_string_lossy().as_ref()).unwrap();
        let overrides = ProjectIdentityOverrides::default();
        let (owned_id, owned_group, _) =
            project_scope(&mut state, &canonical_owner, &overrides).unwrap();
        assert!(owned_group.is_some());

        // The owner group goes away; the folder remains as the borrower's
        // secondary root. Its synced root identity must not change.
        state.db.delete_project_group_record(&owner.id).unwrap();
        let (borrowed_id, borrowed_group, _) =
            project_scope(&mut state, &canonical_owner, &overrides).unwrap();
        assert!(borrowed_group.is_some());
        assert_ne!(owned_group, borrowed_group);
        assert_eq!(borrowed_id, owned_id);
    }

    fn root_instruction_entity(
        root_id: &str,
        group_id: &str,
        position: usize,
        content: &str,
    ) -> PortableEntity {
        entity(
            DOMAIN_INSTRUCTIONS,
            format!("instructions:project:{root_id}"),
            "root",
            json!({
                "scope": "project",
                "projectLogicalId": root_id,
                "projectGroupLogicalId": group_id,
                "projectRootPosition": position,
                "content": content,
            }),
            true,
            true,
            true,
            Vec::new(),
        )
    }

    fn manifest_with(entities: Vec<PortableEntity>) -> RevisionManifest {
        RevisionManifest {
            format: "test".into(),
            version: 1,
            revision_id: "r".into(),
            parents: Vec::new(),
            created_at: "2026-01-01T00:00:00Z".into(),
            entities,
            resource_ids: Vec::new(),
        }
    }

    #[test]
    fn position_root_alias_rewrite_prevents_upgrade_tombstone() {
        let group_id = "project-group:test";
        let legacy_root = position_root_id(group_id, 0);
        let current_root = path_root_id("/sender/a");
        // The baseline still carries the legacy identity; the upgraded
        // capture carries the path identity at a new position (the root
        // was promoted), with unchanged content.
        let base = manifest_with(vec![root_instruction_entity(
            &legacy_root,
            group_id,
            0,
            "alpha",
        )]);
        let local = manifest_with(vec![root_instruction_entity(
            &current_root,
            group_id,
            1,
            "alpha",
        )]);
        let aliases = derive_root_aliases(&BTreeMap::new(), &BTreeMap::new(), &[&base, &local]);
        assert_eq!(aliases.get(&legacy_root), Some(&current_root));

        let mut rewritten_base = base.clone();
        rewrite_manifest_root_ids(&mut rewritten_base, &aliases);
        assert_eq!(
            rewritten_base.entities[0].entity_id,
            format!("instructions:project:{current_root}")
        );
        let mut snapshot = LocalSnapshot {
            manifest: local,
            resources: BTreeMap::new(),
        };
        crate::config_sync::merge::snapshot_with_tombstones(
            Some(&rewritten_base),
            &mut snapshot,
            &CategorySelection::all_selected(),
        );
        assert!(
            snapshot
                .manifest
                .entities
                .iter()
                .all(|entity| !entity.deleted),
            "upgrading must not publish a deletion for a root that only changed identity: {:?}",
            snapshot
                .manifest
                .entities
                .iter()
                .map(|entity| entity.entity_id.clone())
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn position_root_alias_is_not_guessed_for_identical_root_content() {
        let group_id = "project-group:test";
        let base = manifest_with(vec![
            root_instruction_entity(&position_root_id(group_id, 0), group_id, 0, "same"),
            root_instruction_entity(&position_root_id(group_id, 1), group_id, 1, "same"),
        ]);
        let local = manifest_with(vec![
            root_instruction_entity(&path_root_id("/sender/a"), group_id, 0, "same"),
            root_instruction_entity(&path_root_id("/sender/b"), group_id, 1, "same"),
        ]);
        let aliases = derive_root_aliases(&BTreeMap::new(), &BTreeMap::new(), &[&base, &local]);
        assert!(
            aliases.is_empty(),
            "identical content on two roots must not be matched by guesswork: {aliases:?}"
        );
    }
}
