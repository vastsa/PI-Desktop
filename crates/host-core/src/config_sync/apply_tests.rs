use super::*;

fn test_config_and_key() -> Result<(StoredConfig, VaultKey)> {
    let (header, key) = create_vault("test-passphrase", "test-vault")?;
    let mut categories = BTreeMap::new();
    categories.insert(domains::DOMAIN_PLUGINS.to_string(), true);
    let config = StoredConfig {
        format: FORMAT.into(),
        version: 1,
        connection: S3Connection {
            endpoint: "https://example.invalid".into(),
            region: "us-east-1".into(),
            bucket: "bucket".into(),
            prefix: "prefix".into(),
            access_key_id: "key".into(),
            path_style: true,
        },
        mode: SyncMode::Sync,
        state_id: new_device_id(),
        device_label: "test-device".into(),
        device_id: new_device_id(),
        categories,
        include_secrets: false,
        include_memory: false,
        automatic_sync: false,
        enabled: true,
        paused: false,
        vault_id: header.vault_id.clone(),
        vault_header: header,
        last_run_at: None,
        last_success_at: None,
        last_revision_id: None,
        last_error: None,
        last_error_code: None,
        last_local_digest: None,
        local_change_seen_at: None,
        retry_count: 0,
        next_retry_at: None,
        project_mappings: BTreeMap::new(),
        project_group_mappings: BTreeMap::new(),
        dismissed: BTreeMap::new(),
        resolved_conflicts: Vec::new(),
        plugin_intents: BTreeMap::new(),
        recovery_points: Vec::new(),
    };
    Ok((config, key))
}

fn plugin_entity(entity_id: &str, plugin_id: &str, version: &str) -> PortableEntity {
    let mut entity = PortableEntity {
        domain: domains::DOMAIN_PLUGINS.into(),
        entity_id: entity_id.into(),
        label: plugin_id.into(),
        deleted: false,
        requires_approval: false,
        secret_bearing: false,
        mapping_required: false,
        digest: String::new(),
        payload: json!({
            "id": plugin_id,
            "version": version,
            "enabled": true,
        }),
        resource_ids: Vec::new(),
    };
    domains::refresh_digest(&mut entity);
    entity
}

#[test]
fn apply_bundle_captures_once_per_batch_and_preserves_conflict_safety() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    save_config(&st, &config)?;

    let local_before = domains::capture(
        &mut st,
        &key,
        &selection(&config),
        config.include_secrets,
        &config.plugin_intents,
        &identity_overrides(&config),
    )?
    .manifest;

    // Simulate a concurrent local edit made after `local_before` was captured.
    config.plugin_intents.insert(
        "concurrent.plugin".into(),
        json!({"id":"concurrent.plugin","version":"local-edit","enabled":true}),
    );

    let mut entities: Vec<PortableEntity> = (0..25)
        .map(|i| plugin_entity(&format!("plugin:p.{i}"), &format!("p.{i}"), "1.0.0"))
        .collect();
    entities.push(plugin_entity(
        "plugin:concurrent.plugin",
        "concurrent.plugin",
        "remote-edit",
    ));

    let manifest = RevisionManifest {
        format: REVISION_FORMAT.into(),
        version: 1,
        revision_id: "rev-1".into(),
        parents: Vec::new(),
        created_at: Utc::now().to_rfc3339(),
        entities,
        resource_ids: Vec::new(),
    };
    let bundle = PendingBundle {
        manifest,
        local_before: Some(local_before.clone()),
        resources: BTreeMap::new(),
        approvals: Vec::new(),
        conflicts: Vec::new(),
        journal_state: "applying".into(),
        remote_revision_id: "rev-1".into(),
    };

    APPLY_CAPTURE_CALLS.with(|c| c.set(0));
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    let first_pass_captures = APPLY_CAPTURE_CALLS.with(|c| c.get());
    // 1 capture before the loop + 1 capture after mutations (NOT 26 + 1).
    assert_eq!(first_pass_captures, 2);
    assert_eq!(config.plugin_intents.len(), 26);
    assert_eq!(
        config.plugin_intents["concurrent.plugin"]["version"],
        "local-edit"
    );
    assert_eq!(config.plugin_intents["p.24"]["version"], "1.0.0");

    // Re-applying an already-matching snapshot should reuse `current` as `after` (1 capture).
    let local_now = domains::capture(
        &mut st,
        &key,
        &selection(&config),
        config.include_secrets,
        &config.plugin_intents,
        &identity_overrides(&config),
    )?
    .manifest;
    let noop_bundle = PendingBundle {
        manifest: local_now.clone(),
        local_before: Some(local_now.clone()),
        resources: BTreeMap::new(),
        approvals: Vec::new(),
        conflicts: Vec::new(),
        journal_state: "applying".into(),
        remote_revision_id: "rev-2".into(),
    };
    APPLY_CAPTURE_CALLS.with(|c| c.set(0));
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_now, &noop_bundle)?;
    assert_eq!(APPLY_CAPTURE_CALLS.with(|c| c.get()), 1);

    // Two ready conflict candidates for the same logical entity must refresh once
    // on the second candidate so only the first wins.
    let before_dup = domains::capture(
        &mut st,
        &key,
        &selection(&config),
        config.include_secrets,
        &config.plugin_intents,
        &identity_overrides(&config),
    )?
    .manifest;
    let dup_bundle = PendingBundle {
        manifest: RevisionManifest {
            format: REVISION_FORMAT.into(),
            version: 1,
            revision_id: "rev-3".into(),
            parents: Vec::new(),
            created_at: Utc::now().to_rfc3339(),
            entities: vec![
                plugin_entity("plugin:dup.plugin:local", "dup.plugin", "v-local"),
                plugin_entity("plugin:dup.plugin:remote", "dup.plugin", "v-remote"),
            ],
            resource_ids: Vec::new(),
        },
        local_before: Some(before_dup.clone()),
        resources: BTreeMap::new(),
        approvals: Vec::new(),
        conflicts: Vec::new(),
        journal_state: "applying".into(),
        remote_revision_id: "rev-3".into(),
    };
    APPLY_CAPTURE_CALLS.with(|c| c.set(0));
    apply_bundle_locked(&mut st, &mut config, &key, None, &before_dup, &dup_bundle)?;
    // 1 initial + 1 refresh on duplicate logical key (no mutation on second -> reused as after).
    assert_eq!(APPLY_CAPTURE_CALLS.with(|c| c.get()), 2);
    assert_eq!(config.plugin_intents["dup.plugin"]["version"], "v-local");
    Ok(())
}

fn capture_manifest(
    st: &mut AppState,
    config: &StoredConfig,
    key: &VaultKey,
) -> Result<RevisionManifest> {
    Ok(domains::capture(
        st,
        key,
        &selection(config),
        config.include_secrets,
        &config.plugin_intents,
        &identity_overrides(config),
    )?
    .manifest)
}

fn instruction_bundle(
    local_before: RevisionManifest,
    entity: PortableEntity,
    revision_id: &str,
) -> PendingBundle {
    PendingBundle {
        manifest: RevisionManifest {
            format: REVISION_FORMAT.into(),
            version: 1,
            revision_id: revision_id.into(),
            parents: Vec::new(),
            created_at: Utc::now().to_rfc3339(),
            entities: vec![entity],
            resource_ids: Vec::new(),
        },
        local_before: Some(local_before),
        resources: BTreeMap::new(),
        approvals: Vec::new(),
        conflicts: Vec::new(),
        journal_state: "applying".into(),
        remote_revision_id: revision_id.into(),
    }
}

#[test]
fn apply_bundle_revalidates_instruction_file_before_overwrite_and_delete() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config
        .categories
        .insert(domains::DOMAIN_INSTRUCTIONS.to_string(), true);
    save_config(&st, &config)?;

    // A registered project with a local AGENTS.md, mapped like a
    // receiving device that has bound the portable identity to a folder.
    let project = tempfile::tempdir()?;
    let project_path = project.path().to_string_lossy().to_string();
    let agents_path = project.path().join("AGENTS.md");
    std::fs::write(&agents_path, "local-before")?;
    st.db.conn().execute(
        "INSERT INTO projects(path,name,created_at,last_opened_at) VALUES(?1,'test-project',0,0)",
        rusqlite::params![project_path],
    )?;

    let local_before = capture_manifest(&mut st, &config, &key)?;
    let before_entity = local_before
        .entities
        .iter()
        .find(|entity| {
            entity.domain == domains::DOMAIN_INSTRUCTIONS
                && entity.payload.get("scope").and_then(Value::as_str) == Some("project")
        })
        .cloned()
        .ok_or_else(|| anyhow!("project instruction entity was not captured"))?;
    let logical_id = before_entity
        .payload
        .get("projectLogicalId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("project instruction entity has no logical id"))?
        .to_string();
    config
        .project_mappings
        .insert(logical_id, project_path.clone());
    save_config(&st, &config)?;

    let mut remote_entity = before_entity.clone();
    remote_entity.payload["content"] = json!("remote-v1");
    domains::refresh_digest(&mut remote_entity);

    // Control: with no mid-batch edit the remote update applies.
    let bundle = instruction_bundle(local_before.clone(), remote_entity.clone(), "rev-inst-1");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(std::fs::read_to_string(&agents_path)?, "remote-v1");

    // An edit made after the batch capture but before the entity is
    // processed must survive the overwrite.
    let local_before = capture_manifest(&mut st, &config, &key)?;
    let before_entity = local_before
        .entities
        .iter()
        .find(|entity| entity.entity_id == remote_entity.entity_id)
        .cloned()
        .ok_or_else(|| anyhow!("project instruction entity was not recaptured"))?;
    let mut remote_entity = before_entity.clone();
    remote_entity.payload["content"] = json!("remote-v2");
    domains::refresh_digest(&mut remote_entity);
    let bundle = instruction_bundle(local_before.clone(), remote_entity.clone(), "rev-inst-2");
    let hook_path = agents_path.clone();
    APPLY_AFTER_CAPTURE_HOOK.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || {
            std::fs::write(&hook_path, "local-edit").unwrap();
        }));
    });
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(std::fs::read_to_string(&agents_path)?, "local-edit");

    // The same protection covers deletion: a mid-batch edit must not be
    // removed by a remote tombstone captured before the edit.
    let local_before = capture_manifest(&mut st, &config, &key)?;
    let before_entity = local_before
        .entities
        .iter()
        .find(|entity| entity.entity_id == remote_entity.entity_id)
        .cloned()
        .ok_or_else(|| anyhow!("project instruction entity was not recaptured"))?;
    let mut delete_entity = before_entity;
    delete_entity.deleted = true;
    domains::refresh_digest(&mut delete_entity);
    let bundle = instruction_bundle(local_before.clone(), delete_entity, "rev-inst-3");
    let hook_path = agents_path.clone();
    APPLY_AFTER_CAPTURE_HOOK.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || {
            std::fs::write(&hook_path, "local-edit-2").unwrap();
        }));
    });
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(std::fs::read_to_string(&agents_path)?, "local-edit-2");
    Ok(())
}

#[test]
fn group_memory_import_follows_the_group_identity_across_a_primary_change() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config.include_memory = true;
    save_config(&st, &config)?;

    // Two folders form one project, with the first as its primary.
    let first = tempfile::tempdir()?;
    let second = tempfile::tempdir()?;
    let first_path = first.path().to_string_lossy().to_string();
    let second_path = second.path().to_string_lossy().to_string();
    let group = st
        .db
        .create_project_group("Grouped", &[first_path.clone(), second_path.clone()])?;
    st.db.set_project_group_memory(
        &group.id,
        &json!([{ "id": "note-1", "title": "Note", "content": "local memory" }]),
    )?;

    let local_before = capture_manifest(&mut st, &config, &key)?;
    let memory_entity = local_before
        .entities
        .iter()
        .find(|entity| {
            entity.domain == domains::DOMAIN_MEMORY
                && entity.payload["projectGroupLogicalId"].is_string()
        })
        .cloned()
        .ok_or_else(|| anyhow!("group memory entity was not captured"))?;
    let logical_id = memory_entity.payload["projectGroupLogicalId"]
        .as_str()
        .ok_or_else(|| anyhow!("group memory entity has no logical id"))?
        .to_string();
    config
        .project_group_mappings
        .insert(logical_id, vec![first_path.clone(), second_path.clone()]);
    save_config(&st, &config)?;

    // Locally the second folder became primary, so the mapped list no longer
    // starts at the group's primary folder.
    st.db.update_project_group(
        &group.id,
        "Grouped",
        &[first_path.clone(), second_path.clone()],
        Some(&second_path),
    )?;

    let mut remote_entity = memory_entity.clone();
    remote_entity.payload["memory"] = json!({
        "entries": [{ "id": "remote-1", "title": "Remote", "content": "remote memory" }],
    });
    domains::refresh_digest(&mut remote_entity);
    let bundle = instruction_bundle(local_before.clone(), remote_entity, "rev-mem-1");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;

    let stored: Vec<_> = st
        .db
        .list_project_groups()?
        .into_iter()
        .filter(|group| !group.legacy)
        .collect();
    assert_eq!(
        stored.len(),
        1,
        "the import must not create a second project"
    );
    assert_eq!(stored[0].id, group.id);
    assert!(st
        .db
        .get_project_group_memory(&group.id)?
        .content
        .contains("remote memory"));
    Ok(())
}

struct TwoRootFixture {
    dir: tempfile::TempDir,
    path_a: String,
    path_b: String,
    group_logical_id: String,
}

fn two_root_fixture(
    st: &mut AppState,
    config: &StoredConfig,
    key: &VaultKey,
) -> Result<TwoRootFixture> {
    let dir = tempfile::tempdir()?;
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    std::fs::create_dir_all(&a)?;
    std::fs::create_dir_all(&b)?;
    std::fs::write(a.join("AGENTS.md"), "a-local")?;
    std::fs::write(b.join("AGENTS.md"), "b-local")?;
    let path_a = crate::db::canonical_project_path(a.to_str().unwrap()).unwrap();
    let path_b = crate::db::canonical_project_path(b.to_str().unwrap()).unwrap();
    st.db.ensure_project(&path_a, false)?;
    st.db.ensure_project(&path_b, false)?;
    st.db
        .create_project_group("Grouped", &[path_a.clone(), path_b.clone()])?;
    let manifest = capture_manifest(st, config, key)?;
    let group_logical_id = manifest
        .entities
        .iter()
        .find_map(|entity| {
            entity
                .payload
                .get("projectGroupLogicalId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .ok_or_else(|| anyhow!("group logical id was not captured"))?;
    Ok(TwoRootFixture {
        dir,
        path_a,
        path_b,
        group_logical_id,
    })
}

fn project_instruction_entity(
    manifest: &RevisionManifest,
    content: &str,
) -> Result<PortableEntity> {
    manifest
        .entities
        .iter()
        .find(|entity| {
            entity.domain == domains::DOMAIN_INSTRUCTIONS
                && entity.payload.get("content").and_then(Value::as_str) == Some(content)
        })
        .cloned()
        .ok_or_else(|| anyhow!("project instruction entity {content} was not captured"))
}

fn retarget_root(entity: &mut PortableEntity, root_id: &str, position: usize) {
    entity.payload["projectLogicalId"] = json!(root_id);
    entity.payload["projectRootPosition"] = json!(position);
    entity.entity_id = format!("instructions:project:{root_id}");
    domains::refresh_digest(entity);
}

#[test]
fn reordered_remote_root_writes_to_its_mapped_folder_not_its_position() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config
        .categories
        .insert(domains::DOMAIN_INSTRUCTIONS.to_string(), true);
    save_config(&st, &config)?;
    let fixture = two_root_fixture(&mut st, &config, &key)?;
    let _keep = &fixture.dir;

    // The sender promoted B to primary, so its entities report position 0
    // for B. This device maps B's sender identity explicitly to folder B
    // and the group in mapping-time order [A, B].
    let sender_root_b = domains::path_root_id("/sender/b");
    config.project_group_mappings.insert(
        fixture.group_logical_id.clone(),
        vec![fixture.path_a.clone(), fixture.path_b.clone()],
    );
    config
        .project_mappings
        .insert(sender_root_b.clone(), fixture.path_b.clone());
    save_config(&st, &config)?;

    let local_before = capture_manifest(&mut st, &config, &key)?;
    let mut remote_b = project_instruction_entity(&local_before, "b-local")?;
    retarget_root(&mut remote_b, &sender_root_b, 0);
    remote_b.payload["content"] = json!("b-remote");
    domains::refresh_digest(&mut remote_b);

    let bundle = instruction_bundle(local_before.clone(), remote_b, "rev-reorder-1");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;

    assert_eq!(
        std::fs::read_to_string(Path::new(&fixture.path_b).join("AGENTS.md"))?,
        "b-remote"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&fixture.path_a).join("AGENTS.md"))?,
        "a-local",
        "position 0 must not route B's content into folder A"
    );
    Ok(())
}

#[test]
fn unmapped_current_root_identity_defers_instead_of_writing_by_position() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config
        .categories
        .insert(domains::DOMAIN_INSTRUCTIONS.to_string(), true);
    save_config(&st, &config)?;
    let fixture = two_root_fixture(&mut st, &config, &key)?;
    let _keep = &fixture.dir;

    // Only the group is mapped. The sender's current root identity for B
    // has no explicit per-root mapping on this device, so applying it
    // must defer rather than guess folder A from position 0.
    config.project_group_mappings.insert(
        fixture.group_logical_id.clone(),
        vec![fixture.path_a.clone(), fixture.path_b.clone()],
    );
    save_config(&st, &config)?;

    let local_before = capture_manifest(&mut st, &config, &key)?;
    let mut remote_b = project_instruction_entity(&local_before, "b-local")?;
    retarget_root(&mut remote_b, &domains::path_root_id("/sender/b"), 0);
    remote_b.payload["content"] = json!("b-remote");
    domains::refresh_digest(&mut remote_b);

    let bundle = instruction_bundle(local_before.clone(), remote_b, "rev-reorder-2");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;

    assert_eq!(
        std::fs::read_to_string(Path::new(&fixture.path_a).join("AGENTS.md"))?,
        "a-local"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&fixture.path_b).join("AGENTS.md"))?,
        "b-local",
        "an unmapped current root identity must not be routed by position"
    );
    Ok(())
}

#[test]
fn legacy_position_root_identity_applies_by_position_and_deletes_only_there() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config.include_memory = true;
    save_config(&st, &config)?;
    let fixture = two_root_fixture(&mut st, &config, &key)?;
    let _keep = &fixture.dir;
    let a_entries = json!([{ "id": "a-1", "title": "A", "content": "a-mem" }]);
    let b_entries = json!([{ "id": "b-1", "title": "B", "content": "b-mem" }]);
    st.db
        .set_project_memory_entries(&fixture.path_a, &a_entries)?;
    st.db
        .set_project_memory_entries(&fixture.path_b, &b_entries)?;
    config.project_group_mappings.insert(
        fixture.group_logical_id.clone(),
        vec![fixture.path_a.clone(), fixture.path_b.clone()],
    );
    save_config(&st, &config)?;

    fn root_memory_entity(manifest: &RevisionManifest, content: &str) -> Result<PortableEntity> {
        manifest
            .entities
            .iter()
            .find(|entity| {
                entity.domain == domains::DOMAIN_MEMORY
                    && entity.payload["memory"]["entries"][0]["content"].as_str() == Some(content)
            })
            .cloned()
            .ok_or_else(|| anyhow!("root memory entity {content} was not captured"))
    }
    fn retarget_memory(entity: &mut PortableEntity, root_id: &str, position: usize) {
        entity.payload["projectLogicalId"] = json!(root_id);
        entity.payload["projectRootPosition"] = json!(position);
        entity.entity_id = format!("memory:{root_id}");
        domains::refresh_digest(entity);
    }
    fn memory_content(st: &AppState, path: &str) -> Result<String> {
        Ok(st
            .db
            .get_project_memory(path)?
            .entries
            .and_then(|entries| entries.into_iter().next())
            .map(|entry| entry.content)
            .unwrap_or_default())
    }

    // A bundle captured by an older build: B's identity is provably the
    // legacy group-plus-position derivation for slot 1.
    let legacy_root_b = domains::position_root_id(&fixture.group_logical_id, 1);
    let local_before = capture_manifest(&mut st, &config, &key)?;
    let mut remote_b = root_memory_entity(&local_before, "b-mem")?;
    retarget_memory(&mut remote_b, &legacy_root_b, 1);
    remote_b.payload["memory"]["entries"][0]["content"] = json!("b-legacy-remote");
    domains::refresh_digest(&mut remote_b);
    let bundle = instruction_bundle(local_before.clone(), remote_b, "rev-legacy-1");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(memory_content(&st, &fixture.path_b)?, "b-legacy-remote");
    assert_eq!(memory_content(&st, &fixture.path_a)?, "a-mem");

    // The matching legacy tombstone clears only B's memory.
    let local_before = capture_manifest(&mut st, &config, &key)?;
    let mut tombstone = root_memory_entity(&local_before, "b-legacy-remote")?;
    retarget_memory(&mut tombstone, &legacy_root_b, 1);
    tombstone.deleted = true;
    domains::refresh_digest(&mut tombstone);
    let bundle = instruction_bundle(local_before.clone(), tombstone, "rev-legacy-2");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(memory_content(&st, &fixture.path_b)?, "");
    assert_eq!(memory_content(&st, &fixture.path_a)?, "a-mem");
    Ok(())
}
