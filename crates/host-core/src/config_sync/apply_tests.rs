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

fn single_entity_bundle(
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
fn application_import_distinguishes_legacy_defaults_from_explicit_ptc() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config.categories = BTreeMap::from([(domains::DOMAIN_APPLICATION.into(), true)]);
    save_config(&st, &config)?;
    st.db.set_setting("app", &json!({"defaultMode": "ptc"}))?;
    let explicit = capture_manifest(&mut st, &config, &key)?
        .entities
        .into_iter()
        .find(|entity| entity.domain == domains::DOMAIN_APPLICATION)
        .ok_or_else(|| anyhow!("application preferences not captured"))?;

    for (revision, payload, expected) in [
        ("legacy", json!({"defaultMode": "ptc"}), Some("agent")),
        ("explicit", explicit.payload.clone(), Some("ptc")),
        ("other", json!({"defaultMode": "goal"}), Some("goal")),
        ("unset", json!({}), None),
    ] {
        let local = json!({"defaultMode": "plan", "defaultPermissionMode": "ask"});
        st.db.set_setting("app", &local)?;
        let before = capture_manifest(&mut st, &config, &key)?;
        let mut incoming = explicit.clone();
        incoming.payload = payload;
        incoming.payload["defaultPermissionMode"] = json!("full");
        domains::refresh_digest(&mut incoming);
        let bundle = single_entity_bundle(before.clone(), incoming, revision);
        apply_bundle_locked(&mut st, &mut config, &key, None, &before, &bundle)?;
        let saved = st.db.get_setting("app")?.unwrap_or_default();
        assert_eq!(
            saved.get("defaultMode").and_then(Value::as_str),
            expected,
            "{revision}"
        );
        assert_eq!(saved["defaultPermissionMode"], "ask");
    }
    Ok(())
}

#[test]
fn application_import_carries_reply_typography_and_legacy_bundles_drop_it() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config.categories = BTreeMap::from([(domains::DOMAIN_APPLICATION.into(), true)]);
    save_config(&st, &config)?;
    let local = json!({
        "theme": "dark",
        "fontFamily": "'Inter', sans-serif",
        "replyFontFamily": "'Georgia', serif",
        "codeFontFamily": "'Fira Code', monospace",
        "fontScale": 1.25,
        "fontScaleReply": 1.15,
        "typographyAxesVersion": 2,
    });
    st.db.set_setting("app", &local)?;
    let explicit = capture_manifest(&mut st, &config, &key)?
        .entities
        .into_iter()
        .find(|entity| entity.domain == domains::DOMAIN_APPLICATION)
        .ok_or_else(|| anyhow!("application preferences not captured"))?;
    for (field, value) in [
        ("replyFontFamily", json!("'Georgia', serif")),
        ("fontScaleReply", json!(1.15)),
        ("typographyAxesVersion", json!(2)),
    ] {
        assert_eq!(
            explicit.payload[field], value,
            "{field} crosses config sync"
        );
    }

    // A bundle captured before the reply axis existed carries no reply fields;
    // applying it drops them from the local document, so the receiving build's
    // legacy pin renders that bundle the way it was captured.
    st.db.set_setting("app", &local)?;
    let before = capture_manifest(&mut st, &config, &key)?;
    let mut incoming = explicit.clone();
    incoming.payload = json!({
        "theme": "light",
        "fontFamily": "'Inter', sans-serif",
        "fontScale": 1.25,
    });
    domains::refresh_digest(&mut incoming);
    let bundle = single_entity_bundle(before.clone(), incoming, "legacy");
    apply_bundle_locked(&mut st, &mut config, &key, None, &before, &bundle)?;
    let saved = st.db.get_setting("app")?.unwrap_or_default();
    assert_eq!(saved["theme"], "light");
    assert_eq!(saved["fontScale"], json!(1.25));
    assert!(saved.get("replyFontFamily").is_none());
    assert!(saved.get("fontScaleReply").is_none());
    assert!(saved.get("typographyAxesVersion").is_none());
    Ok(())
}

#[test]
fn automation_import_requires_explicit_builtin_ptc_on_insert_and_update() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config.categories = BTreeMap::from([(domains::DOMAIN_AUTOMATION.into(), true)]);
    save_config(&st, &config)?;
    let source = crate::scheduled::create_task(
        &st.db,
        &json!({"title":"Task", "prompt":"Check", "cadence":"manual", "mode":"ptc"}),
    )?;
    let explicit = capture_manifest(&mut st, &config, &key)?
        .entities
        .into_iter()
        .find(|entity| entity.domain == domains::DOMAIN_AUTOMATION)
        .ok_or_else(|| anyhow!("scheduled task not captured"))?;
    crate::scheduled::delete_task(&st.db, &source.id)?;
    let mut legacy = explicit.clone();
    legacy.payload["mode"] = json!("ptc");
    domains::refresh_digest(&mut legacy);
    for (revision, incoming, expected) in [
        ("old-insert", legacy.clone(), "agent"),
        ("new-update", explicit.clone(), "ptc"),
        ("old-update", legacy, "agent"),
    ] {
        let before = capture_manifest(&mut st, &config, &key)?;
        let bundle = single_entity_bundle(before.clone(), incoming.clone(), revision);
        apply_entity(&mut st, &mut config, &bundle, &incoming)?;
        let saved = crate::scheduled::get_task(&st.db, &source.id)?
            .ok_or_else(|| anyhow!("scheduled task not imported"))?;
        assert_eq!(saved.mode, expected, "{revision}");
        assert!(!saved.enabled);
    }
    Ok(())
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
    let bundle = single_entity_bundle(local_before.clone(), remote_entity.clone(), "rev-inst-1");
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
    let bundle = single_entity_bundle(local_before.clone(), remote_entity.clone(), "rev-inst-2");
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
    let bundle = single_entity_bundle(local_before.clone(), delete_entity, "rev-inst-3");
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

struct TwoRootFixture {
    _directory: tempfile::TempDir,
    path_a: String,
    path_b: String,
    group_logical_id: String,
}

fn two_root_fixture(st: &mut AppState) -> Result<TwoRootFixture> {
    let dir = tempfile::tempdir()?;
    let first = dir.path().join("a");
    let second = dir.path().join("b");
    std::fs::create_dir_all(&first)?;
    std::fs::create_dir_all(&second)?;
    std::fs::write(first.join("AGENTS.md"), "a-local")?;
    std::fs::write(second.join("AGENTS.md"), "b-local")?;
    let path_a = crate::db::canonical_project_path(first.to_str().unwrap()).unwrap();
    let path_b = crate::db::canonical_project_path(second.to_str().unwrap()).unwrap();
    st.db.ensure_project(&path_a, false)?;
    st.db.ensure_project(&path_b, false)?;
    st.db
        .create_project_group("Grouped", &[path_a.clone(), path_b.clone()])?;
    let group_logical_id = "project-group:sender".to_string();
    Ok(TwoRootFixture {
        _directory: dir,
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
    entity.payload["projectGroupLogicalId"] = json!("project-group:sender");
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
    let fixture = two_root_fixture(&mut st)?;

    // The sender promoted B to primary, so its entities report position 0
    // for B. This device maps B's sender identity explicitly to folder B
    // and the group in mapping-time order [A, B].
    let sender_root_b = "project:sender-b".to_string();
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

    let bundle = single_entity_bundle(local_before.clone(), remote_b, "rev-reorder-1");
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
    let fixture = two_root_fixture(&mut st)?;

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
    retarget_root(&mut remote_b, "project:sender-b", 0);
    remote_b.payload["content"] = json!("b-remote");
    domains::refresh_digest(&mut remote_b);

    let bundle = single_entity_bundle(local_before.clone(), remote_b, "rev-reorder-2");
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
fn a_reviewed_legacy_instruction_uses_the_bound_files_freshness_check() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    let fixture = two_root_fixture(&mut st)?;
    let local = capture_manifest(&mut st, &config, &key)?;
    let mut remote = project_instruction_entity(&local, "b-local")?;
    retarget_root(&mut remote, "project-root:old-slot-zero", 0);
    remote.payload["content"] = json!("recovered");
    domains::refresh_digest(&mut remote);
    config
        .project_mappings
        .insert(remote.root_mapping_key().unwrap(), fixture.path_b.clone());
    save_config(&st, &config)?;
    let bundle = single_entity_bundle(local.clone(), remote, "legacy-file");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local, &bundle)?;
    assert_eq!(
        std::fs::read_to_string(Path::new(&fixture.path_b).join("AGENTS.md"))?,
        "recovered"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&fixture.path_a).join("AGENTS.md"))?,
        "a-local"
    );
    Ok(())
}

#[test]
fn legacy_position_root_requires_an_explicit_mapping_for_writes_and_deletes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    config.include_memory = true;
    save_config(&st, &config)?;
    let fixture = two_root_fixture(&mut st)?;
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
        entity.payload["projectGroupLogicalId"] = json!("project-group:sender");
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

    let legacy_root_b = "project-root:old-slot-one".to_string();
    let local_before = capture_manifest(&mut st, &config, &key)?;
    let mut remote_b = root_memory_entity(&local_before, "b-mem")?;
    retarget_memory(&mut remote_b, &legacy_root_b, 0);
    remote_b.payload["memory"]["entries"][0]["content"] = json!("b-legacy-remote");
    domains::refresh_digest(&mut remote_b);
    let bundle = single_entity_bundle(local_before.clone(), remote_b, "rev-legacy-1");
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(memory_content(&st, &fixture.path_a)?, "a-mem");
    assert_eq!(memory_content(&st, &fixture.path_b)?, "b-mem");
    let pending = load_pending(&st, &key)?;
    let write_key = public_pending(pending.as_ref())[0]
        .mapping_key
        .clone()
        .unwrap();
    assert_ne!(write_key, legacy_root_b);
    config
        .project_mappings
        .insert(write_key.clone(), fixture.path_b.clone());
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(memory_content(&st, &fixture.path_b)?, "b-legacy-remote");
    assert_eq!(memory_content(&st, &fixture.path_a)?, "a-mem");

    let acknowledged = bundle.manifest.clone();
    st.db
        .set_project_memory_entries(&fixture.path_b, &b_entries)?;
    let local_before = capture_manifest(&mut st, &config, &key)?;
    apply_bundle_locked(
        &mut st,
        &mut config,
        &key,
        Some(&acknowledged),
        &local_before,
        &bundle,
    )?;
    assert_eq!(memory_content(&st, &fixture.path_b)?, "b-mem");
    assert!(load_pending(&st, &key)?.is_none());
    let local_before = capture_manifest(&mut st, &config, &key)?;
    let mut tombstone = root_memory_entity(&local_before, "b-mem")?;
    retarget_memory(&mut tombstone, &legacy_root_b, 0);
    tombstone.deleted = true;
    domains::refresh_digest(&mut tombstone);
    let bundle = single_entity_bundle(local_before.clone(), tombstone, "rev-legacy-2");
    config
        .project_mappings
        .insert(legacy_root_b, fixture.path_a.clone());
    apply_bundle_locked(
        &mut st,
        &mut config,
        &key,
        Some(&acknowledged),
        &local_before,
        &bundle,
    )?;
    assert_eq!(memory_content(&st, &fixture.path_a)?, "a-mem");
    assert_eq!(memory_content(&st, &fixture.path_b)?, "b-mem");
    let pending = load_pending(&st, &key)?;
    let delete_key = public_pending(pending.as_ref())[0]
        .mapping_key
        .clone()
        .unwrap();
    assert_ne!(write_key, delete_key);
    config
        .project_mappings
        .insert(delete_key, fixture.path_b.clone());
    apply_bundle_locked(&mut st, &mut config, &key, None, &local_before, &bundle)?;
    assert_eq!(memory_content(&st, &fixture.path_b)?, "");
    assert_eq!(memory_content(&st, &fixture.path_a)?, "a-mem");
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
    let bundle = single_entity_bundle(local_before.clone(), remote_entity, "rev-mem-1");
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

#[test]
fn group_instructions_import_follows_the_group_identity_across_a_primary_change() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut st = AppState::open(dir.path())?;
    let (mut config, key) = test_config_and_key()?;
    save_config(&st, &config)?;

    let first = tempfile::tempdir()?;
    let second = tempfile::tempdir()?;
    let first_path = first.path().to_string_lossy().to_string();
    let second_path = second.path().to_string_lossy().to_string();
    let group = st
        .db
        .create_project_group("Grouped", &[first_path.clone(), second_path.clone()])?;
    st.db
        .set_project_group_instructions(&group.id, "local instructions")?;

    let local_before = capture_manifest(&mut st, &config, &key)?;
    let instructions_entity = local_before
        .entities
        .iter()
        .find(|entity| {
            entity.domain == domains::DOMAIN_INSTRUCTIONS
                && entity.payload["projectGroupLogicalId"].is_string()
        })
        .cloned()
        .ok_or_else(|| anyhow!("group instructions entity was not captured"))?;
    let logical_id = instructions_entity.payload["projectGroupLogicalId"]
        .as_str()
        .ok_or_else(|| anyhow!("group instructions entity has no logical id"))?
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

    let mut remote_entity = instructions_entity.clone();
    remote_entity.payload["content"] = json!("remote instructions");
    domains::refresh_digest(&mut remote_entity);
    let bundle = single_entity_bundle(local_before.clone(), remote_entity, "rev-ins-1");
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
    assert_eq!(
        st.db.get_project_group_instructions(&group.id)?,
        "remote instructions"
    );

    // A tombstone captured against the imported state clears the same group the
    // mapped paths no longer start with.
    let after_import = capture_manifest(&mut st, &config, &key)?;
    let mut deleted_entity = after_import
        .entities
        .iter()
        .find(|entity| {
            entity.domain == domains::DOMAIN_INSTRUCTIONS
                && entity.payload["projectGroupLogicalId"].is_string()
        })
        .cloned()
        .ok_or_else(|| anyhow!("group instructions entity was not recaptured"))?;
    deleted_entity.deleted = true;
    domains::refresh_digest(&mut deleted_entity);
    let bundle = single_entity_bundle(after_import.clone(), deleted_entity, "rev-ins-2");
    apply_bundle_locked(&mut st, &mut config, &key, None, &after_import, &bundle)?;
    assert_eq!(
        st.db.get_project_group_instructions(&group.id)?,
        "",
        "a deleted entity clears the same group it was imported into"
    );
    Ok(())
}

#[test]
fn imported_group_binds_logical_id_so_a_second_device_tracks_primary_changes() -> Result<()> {
    let (dir_a, dir_b) = (tempfile::tempdir()?, tempfile::tempdir()?);
    let (mut st_a, mut st_b) = (AppState::open(dir_a.path())?, AppState::open(dir_b.path())?);
    let (config_a, key) = test_config_and_key()?;
    let (mut config_b, _) = test_config_and_key()?;
    save_config(&st_a, &config_a)?;

    let (af, a_s, bf, b_s) = (
        tempfile::tempdir()?,
        tempfile::tempdir()?,
        tempfile::tempdir()?,
        tempfile::tempdir()?,
    );
    let paths_a = [
        af.path().to_string_lossy().into_owned(),
        a_s.path().to_string_lossy().into_owned(),
    ];
    let paths_b = [
        bf.path().to_string_lossy().into_owned(),
        b_s.path().to_string_lossy().into_owned(),
    ];
    let group_a = st_a.db.create_project_group("Synced", &paths_a)?;
    st_a.db
        .set_project_group_instructions(&group_a.id, "v1 instructions")?;
    let mut entity = capture_manifest(&mut st_a, &config_a, &key)?
        .entities
        .into_iter()
        .find(|e| {
            e.domain == domains::DOMAIN_INSTRUCTIONS
                && e.payload["projectGroupLogicalId"].is_string()
        })
        .ok_or_else(|| anyhow!("missing group instructions entity"))?;
    let logical_id = entity.payload["projectGroupLogicalId"]
        .as_str()
        .unwrap()
        .to_string();
    config_b
        .project_group_mappings
        .insert(logical_id, paths_b.to_vec());
    save_config(&st_b, &config_b)?;

    let empty_b = capture_manifest(&mut st_b, &config_b, &key)?;
    let b1 = single_entity_bundle(empty_b.clone(), entity.clone(), "rev-b-1");
    apply_bundle_locked(&mut st_b, &mut config_b, &key, None, &empty_b, &b1)?;
    let group_b = st_b
        .db
        .list_project_groups()?
        .into_iter()
        .find(|g| !g.legacy)
        .ok_or_else(|| anyhow!("imported group missing on device B"))?;
    st_b.db
        .update_project_group(&group_b.id, "Synced", &paths_b, Some(&paths_b[1]))?;

    let after_b = capture_manifest(&mut st_b, &config_b, &key)?;
    entity.payload["content"] = json!("v2 instructions");
    domains::refresh_digest(&mut entity);
    let b2 = single_entity_bundle(after_b.clone(), entity, "rev-b-2");
    apply_bundle_locked(&mut st_b, &mut config_b, &key, None, &after_b, &b2)?;

    let stored_b: Vec<_> = st_b
        .db
        .list_project_groups()?
        .into_iter()
        .filter(|g| !g.legacy)
        .collect();
    assert_eq!(stored_b.len(), 1);
    assert_eq!(stored_b[0].id, group_b.id);
    assert_eq!(
        st_b.db.get_project_group_instructions(&group_b.id)?,
        "v2 instructions"
    );
    Ok(())
}
