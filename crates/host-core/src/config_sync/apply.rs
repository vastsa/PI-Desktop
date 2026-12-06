use super::*;

fn mapped_project_paths(config: &StoredConfig, payload: &Value) -> Result<Option<Vec<String>>> {
    let logical_ids = [
        payload.get("projectGroupLogicalId"),
        payload.get("projectLogicalId"),
        payload.get("workspaceProjectLogicalId"),
        payload.get("logicalId"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .collect::<Vec<_>>();
    if logical_ids.is_empty() {
        return Ok(None);
    }
    let paths = logical_ids
        .iter()
        .find_map(|logical_id| config.project_group_mappings.get(*logical_id).cloned())
        .or_else(|| {
            logical_ids.iter().find_map(|logical_id| {
                config
                    .project_mappings
                    .get(*logical_id)
                    .map(|path| vec![path.clone()])
            })
        })
        .ok_or_else(|| anyhow!("CONFIG_SYNC_MAPPING_REQUIRED: project folder is not mapped"))?;
    if paths.is_empty() {
        bail!("CONFIG_SYNC_MAPPING_REQUIRED: project folder is not mapped");
    }
    for path in &paths {
        if !Path::new(path).is_dir() {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: mapped project folder is unavailable");
        }
    }
    Ok(Some(paths))
}

fn mapped_project_path(config: &StoredConfig, payload: &Value) -> Result<Option<String>> {
    let Some(paths) = mapped_project_paths(config, payload)? else {
        return Ok(None);
    };
    let position = payload
        .get("projectRootPosition")
        .and_then(Value::as_u64)
        .map(|value| value as usize);
    if let Some(position) = position {
        if let Some(path) = paths.get(position) {
            return Ok(Some(path.clone()));
        }
        bail!("CONFIG_SYNC_MAPPING_REQUIRED: project root mapping is incomplete");
    }
    Ok(paths.into_iter().next())
}

fn required_resource(bundle: &PendingBundle, entity: &PortableEntity) -> Result<String> {
    let id = entity
        .resource_ids
        .first()
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: portable entity has no resource"))?;
    let bytes = bundle
        .resources
        .get(id)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_REMOTE: portable resource is missing"))?;
    String::from_utf8(bytes.clone()).context("portable resource is not UTF-8")
}

fn require_provider_reference(st: &AppState, value: &Value, context: &str) -> Result<()> {
    let Some(provider_id) = value.get("providerId").and_then(Value::as_str) else {
        return Ok(());
    };
    if providers::get_provider(&st.db, &st.secrets, provider_id)?.is_none() {
        bail!("CONFIG_SYNC_DEPENDENCY: {context} references missing provider {provider_id}");
    }
    Ok(())
}

pub(crate) fn validate_application_references(st: &AppState, payload: &Value) -> Result<()> {
    for provider_key in ["defaultProviderId", "promptEnhancementProviderId"] {
        let Some(provider_id) = payload.get(provider_key).and_then(Value::as_str) else {
            continue;
        };
        if providers::get_provider(&st.db, &st.secrets, provider_id)?.is_none() {
            bail!(
                "CONFIG_SYNC_DEPENDENCY: {provider_key} references missing provider {provider_id}"
            );
        }
    }
    if let Some(binding) = payload.get("imageGeneration") {
        require_provider_reference(st, binding, "imageGeneration")?;
    }
    if let Some(bindings) = payload
        .get("imageGenerationModels")
        .and_then(Value::as_array)
    {
        for binding in bindings {
            require_provider_reference(st, binding, "imageGenerationModels")?;
        }
    }
    if let Some(speech) = payload.get("speech").and_then(Value::as_object) {
        for (role, binding) in speech {
            require_provider_reference(st, binding, &format!("speech.{role}"))?;
        }
    }
    Ok(())
}

fn apply_entity(
    st: &mut AppState,
    config: &mut StoredConfig,
    bundle: &PendingBundle,
    entity: &PortableEntity,
) -> Result<()> {
    if entity.domain == domains::DOMAIN_APPLICATION {
        validate_application_references(st, &entity.payload)?;
        let mut current = st.db.get_setting("app")?.unwrap_or_else(|| json!({}));
        if let (Some(current), Some(incoming)) =
            (current.as_object_mut(), entity.payload.as_object())
        {
            for field in domains::PORTABLE_APPLICATION_FIELDS {
                if !incoming.contains_key(*field) {
                    current.remove(*field);
                }
            }
            current.extend(
                incoming
                    .iter()
                    .filter(|(name, _)| {
                        domains::PORTABLE_APPLICATION_FIELDS.contains(&name.as_str())
                    })
                    .map(|(name, value)| (name.clone(), value.clone())),
            );
        }
        return st.db.set_setting("app", &current);
    }
    if entity.domain == domains::DOMAIN_PROVIDERS {
        let provider_id = entity
            .payload
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| entity.entity_id.strip_prefix("provider:"))
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: provider entity id is invalid"))?;
        if entity.deleted {
            let _ = providers::delete_provider(&st.db, &st.secrets, provider_id)?;
            return Ok(());
        }
        let mut payload = entity.payload.clone();
        let secret_value = config
            .include_secrets
            .then(|| {
                payload
                    .get("portableApiKey")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .flatten();
        if let Some(object) = payload.as_object_mut() {
            object.remove("portableApiKey");
            object.remove("secretValue");
            object.insert("id".into(), Value::String(provider_id.into()));
            if let Some(secret) = secret_value.as_ref() {
                object.insert("secretValue".into(), Value::String(secret.clone()));
            }
        }
        // A bundle from a peer on an older build, or a backup taken before the
        // header rule was tightened, can carry a value this build refuses. That
        // is dropped here — the rule `config_headers` already applies when
        // reading a store — so one stale row cannot fail the whole revision,
        // which is what the strict write the editor goes through would do.
        providers::retain_storable_headers(&mut payload);
        let exists = st
            .db
            .conn()
            .query_row(
                "SELECT 1 FROM providers WHERE id = ?1",
                rusqlite::params![provider_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        let missing_portable_secret = entity.secret_bearing && secret_value.is_none();
        if exists {
            let input: ProviderUpdateInput = serde_json::from_value(payload)?;
            providers::update_provider(&st.db, &st.secrets, input)?;
        } else {
            let input: ProviderCreateInput = serde_json::from_value(payload)?;
            providers::create_provider_with_id(&st.db, &st.secrets, provider_id, input)?;
            if missing_portable_secret {
                st.db.conn().execute(
                    "UPDATE providers SET enabled = 0 WHERE id = ?1",
                    rusqlite::params![provider_id],
                )?;
            }
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_MCP {
        let mut payload = entity.payload.clone();
        if !config.include_secrets {
            if let Some(object) = payload.as_object_mut() {
                object.remove("env");
                object.remove("headers");
            }
        }
        if let Some(path) = mapped_project_path(config, &payload)? {
            if let Some(object) = payload.as_object_mut() {
                object.remove("projectLogicalId");
                object.insert("projectPath".into(), Value::String(path));
                object.insert("level".into(), Value::String("project".into()));
            }
        }
        let input: McpServerInput = serde_json::from_value(payload)?;
        let mut input = input;
        if entity.secret_bearing && input.env.is_none() && input.headers.is_none() {
            // A credential-excluded MCP record is retained as an explicit,
            // disabled definition. Approval alone must not claim it is ready
            // to send requests without the device-local secret values.
            input.enabled = Some(false);
        }
        if entity.deleted {
            let level = input
                .level
                .as_deref()
                .and_then(|value| CapabilityLevel::parse(Some(value)).ok());
            let _ = st
                .mcp_servers
                .remove(&input.id, level, input.project_path.as_deref())?;
        } else {
            st.mcp_servers.upsert(input)?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_SKILLS {
        let mut input: crate::user_skills::UserSkillInput =
            serde_json::from_value(entity.payload.clone())?;
        if let Some(path) = mapped_project_path(config, &entity.payload)? {
            input.project_path = Some(path);
            input.level = Some("project".into());
        }
        if !entity.deleted {
            input.body = Some(required_resource(bundle, entity)?);
        }
        let package_files =
            entity
                .payload
                .get("packageFiles")
                .and_then(Value::as_array)
                .filter(|_| !entity.deleted)
                .map(|descriptors| {
                    descriptors
                        .iter()
                        .map(|descriptor| {
                            let path = descriptor.get("path").and_then(Value::as_str).ok_or_else(
                                || anyhow!("CONFIG_SYNC_INVALID: skill package path is missing"),
                            )?;
                            let resource_id = descriptor
                                .get("resourceId")
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    anyhow!(
                                        "CONFIG_SYNC_INVALID: skill package resource is missing"
                                    )
                                })?;
                            let bytes =
                                bundle.resources.get(resource_id).cloned().ok_or_else(|| {
                                    anyhow!("CONFIG_SYNC_REMOTE: skill package resource is missing")
                                })?;
                            Ok((path.to_string(), bytes))
                        })
                        .collect::<Result<Vec<_>>>()
                })
                .transpose()?
                .unwrap_or_default();
        if !package_files.is_empty() {
            input.shape = Some("dir".into());
        }
        let id = input.id.clone().unwrap_or_default();
        let package_project_path = input.project_path.clone();
        let level = input
            .level
            .as_deref()
            .and_then(|value| CapabilityLevel::parse(Some(value)).ok());
        let expected_package_files = if entity.deleted {
            Vec::new()
        } else {
            st.user_skills.package_files(
                &id,
                level.unwrap_or(CapabilityLevel::Global),
                package_project_path.as_deref(),
            )?
        };
        if entity.deleted {
            if !id.is_empty() {
                st.user_skills
                    .remove(&id, level, input.project_path.as_deref())?;
            }
        } else if st.user_skills.update(&id, input.clone())?.is_none() {
            st.user_skills.create(input)?;
        }
        if !entity.deleted {
            st.user_skills.replace_package_files(
                &id,
                level.unwrap_or(CapabilityLevel::Global),
                package_project_path.as_deref(),
                &expected_package_files,
                &package_files,
            )?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_SUBAGENTS {
        let mut input: crate::user_subagents::UserSubagentInput =
            serde_json::from_value(entity.payload.clone())?;
        if !entity.deleted {
            input.body = Some(required_resource(bundle, entity)?);
        }
        let id = input.id.clone().unwrap_or_default();
        if entity.deleted {
            st.user_subagents.remove(&id)?;
        } else if st.user_subagents.update(&id, input.clone())?.is_none() {
            st.user_subagents.create(input)?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_MEMORY {
        let Some(paths) = mapped_project_paths(config, &entity.payload)? else {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: project memory needs a local folder");
        };
        let group_logical_id = entity
            .payload
            .get("projectGroupLogicalId")
            .and_then(Value::as_str);
        let is_group_memory =
            group_logical_id.is_some() && entity.payload.get("projectRootPosition").is_none();
        if is_group_memory {
            let group = st.db.stored_project_group_for_path(&paths[0])?;
            let group_id = if let Some(group) = group {
                group.id
            } else if entity.deleted {
                if let Some(group) = st.db.project_group_for_path(&paths[0])? {
                    st.db.delete_project_memory(&group.primary_path)?;
                }
                return Ok(());
            } else {
                let name = entity
                    .payload
                    .get("projectGroupName")
                    .and_then(Value::as_str)
                    .unwrap_or("Imported project")
                    .to_string();
                st.db.create_project_group(&name, &paths)?.id
            };
            if entity.deleted {
                st.db.set_project_group_memory(&group_id, &json!([]))?;
            } else if let Some(memory) = entity.payload.get("memory") {
                if let Some(entries) = memory.get("entries") {
                    st.db.set_project_group_memory(&group_id, entries)?;
                } else {
                    let content = memory
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let entries = json!([{
                        "id": "imported-content",
                        "title": "Imported memory",
                        "content": content,
                    }]);
                    st.db.set_project_group_memory(&group_id, &entries)?;
                }
            }
            return Ok(());
        }
        let Some(path) = mapped_project_path(config, &entity.payload)? else {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: project memory needs a local folder");
        };
        if entity.deleted {
            st.db.delete_project_memory(&path)?;
        } else if let Some(memory) = entity.payload.get("memory") {
            if let Some(entries) = memory.get("entries") {
                st.db.set_project_memory_entries(&path, entries)?;
            } else {
                st.db.set_project_memory(
                    &path,
                    memory
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                )?;
            }
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_AUTOMATION {
        let mut payload = entity.payload.clone();
        if let Some(path) = mapped_project_path(config, &payload)? {
            if let Some(object) = payload.as_object_mut() {
                object.remove("workspaceProjectLogicalId");
                object.insert("workspacePath".into(), Value::String(path));
            }
        }
        let id = payload
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| entity.entity_id.strip_prefix("automation:"))
            .unwrap_or(&entity.entity_id);
        if entity.deleted {
            let _ = crate::scheduled::delete_task(&st.db, id)?;
        } else if crate::scheduled::get_task(&st.db, id)?.is_some() {
            let _ = crate::scheduled::update_task(&st.db, &payload)?;
        } else {
            // Execution ownership is device-local. A new device must not
            // start a scheduled task merely because its definition was
            // approved for import.
            if let Some(object) = payload.as_object_mut() {
                object.insert("enabled".into(), Value::Bool(false));
            }
            let _ = crate::scheduled::import_tasks(&st.db, std::slice::from_ref(&payload))?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_INSTRUCTIONS {
        if let Some(scope) = entity.payload.get("scope").and_then(Value::as_str) {
            if scope == "global" {
                let path = domains::global_instruction_path_for_sync()?;
                if entity.deleted {
                    domains::remove_instruction_file(&path)?;
                } else {
                    let content = entity
                        .payload
                        .get("content")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            anyhow!("CONFIG_SYNC_INVALID: global instructions are missing")
                        })?;
                    domains::write_instruction_file(&path, content)?;
                }
                return Ok(());
            }
            if scope == "project" {
                let Some(path) = mapped_project_path(config, &entity.payload)? else {
                    bail!("CONFIG_SYNC_MAPPING_REQUIRED: project instructions need a local folder");
                };
                let instruction_path = Path::new(&path).join("AGENTS.md");
                if entity.deleted {
                    domains::remove_instruction_file(&instruction_path)?;
                } else {
                    let content = entity
                        .payload
                        .get("content")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            anyhow!("CONFIG_SYNC_INVALID: project instructions are missing")
                        })?;
                    domains::write_instruction_file(&instruction_path, content)?;
                }
                return Ok(());
            }
            bail!("CONFIG_SYNC_INVALID: unsupported instruction scope");
        }
        let paths = mapped_project_paths(config, &entity.payload)?;
        let group_id = if let Some(paths) = paths {
            if let Some(group) = st.db.project_group_for_path(&paths[0])? {
                group.id
            } else {
                let name = entity
                    .payload
                    .get("projectGroupName")
                    .and_then(Value::as_str)
                    .unwrap_or("Imported project")
                    .to_string();
                st.db.create_project_group(&name, &paths)?.id
            }
        } else {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: project instructions need a group")
        };
        st.db.set_project_group_instructions(
            &group_id,
            if entity.deleted {
                ""
            } else {
                entity
                    .payload
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            },
        )?;
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_PLUGINS {
        let plugin_id = entity
            .payload
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| entity.entity_id.strip_prefix("plugin:"))
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: plugin entity id is invalid"))?;
        if entity.deleted {
            config.plugin_intents.remove(plugin_id);
        } else {
            // Installation and activation remain explicit user actions. The
            // portable intent is retained locally, but no plugin bytes or
            // permissions are pulled from S3.
            config
                .plugin_intents
                .insert(plugin_id.to_string(), entity.payload.clone());
        }
        return Ok(());
    }
    bail!(
        "CONFIG_SYNC_UNSUPPORTED: unsupported portable domain {}",
        entity.domain
    )
}

fn ready_entity(config: &StoredConfig, bundle: &PendingBundle, entity: &PortableEntity) -> bool {
    if !selection(config).is_selected(&entity.domain) {
        return false;
    }
    if config.dismissed.get(&approval_key(entity)) == Some(&entity.digest) {
        return false;
    }
    bundle
        .approvals
        .iter()
        .find(|item| {
            item.entity.entity_id == entity.entity_id && item.entity.domain == entity.domain
        })
        .is_none_or(|item| item.approved)
}

fn deferred_apply_reason(error: &anyhow::Error) -> Option<&'static str> {
    let message = error.to_string();
    if message.starts_with("CONFIG_SYNC_DEPENDENCY") {
        Some("dependency")
    } else if message.starts_with("CONFIG_SYNC_MAPPING_REQUIRED") {
        Some("mapping")
    } else {
        None
    }
}

fn retain_deferred_entity(bundle: &mut PendingBundle, entity: &PortableEntity, reason: &str) {
    if let Some(item) = bundle.approvals.iter_mut().find(|item| {
        item.entity.domain == entity.domain && item.entity.entity_id == entity.entity_id
    }) {
        item.approved = false;
        item.reason = reason.to_string();
        return;
    }
    bundle.approvals.push(PendingApproval {
        approval_id: Uuid::new_v4().to_string(),
        entity: entity.clone(),
        reason: reason.to_string(),
        approved: false,
    });
}

fn apply_priority(domain: &str) -> u8 {
    match domain {
        // Providers are prerequisites for application-level model bindings.
        domains::DOMAIN_PROVIDERS => 20,
        domains::DOMAIN_INSTRUCTIONS => 30,
        domains::DOMAIN_MCP
        | domains::DOMAIN_SKILLS
        | domains::DOMAIN_SUBAGENTS
        | domains::DOMAIN_AUTOMATION
        | domains::DOMAIN_MEMORY => 40,
        domains::DOMAIN_PLUGINS => 50,
        domains::DOMAIN_APPLICATION => 90,
        _ => 60,
    }
}

fn acknowledged_manifest(
    base: Option<&RevisionManifest>,
    merged: &RevisionManifest,
    applied: &BTreeSet<(String, String)>,
) -> RevisionManifest {
    let mut values = manifest_map(base);
    for entity in &merged.entities {
        let candidate_key = entity_key(entity);
        if !applied.contains(&candidate_key) {
            continue;
        }
        let mut acknowledged = entity.clone();
        if let Some(base_id) = conflict_base_id(&acknowledged.entity_id) {
            acknowledged.entity_id = base_id.to_string();
            domains::refresh_digest(&mut acknowledged);
        }
        let acknowledged_key = entity_key(&acknowledged);
        values.insert(acknowledged_key, acknowledged);
    }
    let mut entities: Vec<_> = values.into_values().collect();
    entities.sort_by(|left, right| {
        left.domain
            .cmp(&right.domain)
            .then(left.entity_id.cmp(&right.entity_id))
    });
    RevisionManifest {
        format: REVISION_FORMAT.into(),
        version: 1,
        revision_id: merged.revision_id.clone(),
        parents: merged.parents.clone(),
        created_at: merged.created_at.clone(),
        resource_ids: merged.resource_ids.clone(),
        entities,
    }
}

#[cfg(test)]
thread_local! {
    static APPLY_CAPTURE_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// One-shot hook run inside `capture_for_apply`, letting a test change
    /// on-disk state between the batch capture and per-entity processing.
    static APPLY_AFTER_CAPTURE_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

fn capture_for_apply(
    st: &mut AppState,
    config: &StoredConfig,
    key: &VaultKey,
) -> Result<LocalSnapshot> {
    #[cfg(test)]
    APPLY_CAPTURE_CALLS.with(|calls| calls.set(calls.get() + 1));
    let snapshot = domains::capture(
        st,
        key,
        &selection(config),
        config.include_secrets,
        &config.plugin_intents,
        &identity_overrides(config),
    )?;
    #[cfg(test)]
    APPLY_AFTER_CAPTURE_HOOK.with(|hook| {
        if let Some(hook) = hook.borrow_mut().take() {
            hook();
        }
    });
    Ok(snapshot)
}

/// Revalidate the single on-disk target of a file-backed instruction entity
/// (global or single-project scope) against the batch snapshot.
///
/// The batch capture in `apply_bundle_locked` cannot see edits made to that
/// file after the capture: an editor or another tool does not take the
/// AppState lock, and `write_instruction_file` / `remove_instruction_file`
/// only check for symlinks. Re-reading just this one file right before it is
/// written or removed restores the per-entity freshness the pre-optimization
/// loop had, without rescanning unrelated domains. Returns `false` when the
/// file changed since the snapshot, in which case the caller skips the
/// entity and preserves the local edit. Non-file-backed entities (including
/// project-group instructions, which live in SQLite) return `true`.
fn instruction_target_unchanged(
    config: &StoredConfig,
    entity: &PortableEntity,
    local_map: &BTreeMap<(String, String), PortableEntity>,
    current_map: &BTreeMap<(String, String), PortableEntity>,
    logical_key: &(String, String),
) -> bool {
    if entity.domain != domains::DOMAIN_INSTRUCTIONS {
        return true;
    }
    let Some(scope) = entity.payload.get("scope").and_then(Value::as_str) else {
        return true;
    };
    let path = match scope {
        "global" => match domains::global_instruction_path_for_sync() {
            Ok(path) => path,
            Err(_) => return true,
        },
        "project" => match mapped_project_path(config, &entity.payload) {
            // Mapping failures stay with `apply_entity`, which defers them.
            Ok(Some(project)) => Path::new(&project).join("AGENTS.md"),
            _ => return true,
        },
        _ => return true,
    };
    // The on-disk content the batch snapshot observed for this entity: the
    // live capture if it is still present there, otherwise the snapshot the
    // caller started from (a tombstone there means the file was absent).
    let expected = current_map
        .get(logical_key)
        .or_else(|| local_map.get(logical_key))
        .filter(|snapshot| !snapshot.deleted)
        .and_then(|snapshot| snapshot.payload.get("content"))
        .and_then(Value::as_str);
    match domains::read_instruction_file(&path) {
        Ok(on_disk) => on_disk.as_deref() == expected,
        // An unreadable target (for example non-UTF-8 content written
        // mid-batch) must not be overwritten blindly.
        Err(_) => false,
    }
}

fn apply_bundle_locked(
    st: &mut AppState,
    config: &mut StoredConfig,
    key: &VaultKey,
    base: Option<&RevisionManifest>,
    local_before: &RevisionManifest,
    bundle: &PendingBundle,
) -> Result<()> {
    // Conflict candidates carry a temporary `:local`/`:remote` entity ID.
    // Compare them by their original logical ID so an edit made after the
    // snapshot capture cannot be overwritten merely because the candidate
    // ID is new.
    let local_map = logical_manifest_map(Some(local_before));
    // Capture the live local state once under the exclusive AppState lock
    // instead of re-capturing inside the per-entity loop: `domains::capture`
    // scans and hashes every selected domain on disk and in SQLite, so calling
    // it per entity is O(N^2) and starves the global AppState lock for tens of
    // minutes on large snapshots. No other RPC can mutate AppState while this
    // function holds `&mut AppState`; only refresh if a later ready candidate
    // targets a logical entity already mutated earlier in this loop.
    let mut current = capture_for_apply(st, config, key)?;
    let mut current_map = logical_manifest_map(Some(&current.manifest));
    let mut mutated_logical_keys = BTreeSet::new();
    let mut applied = BTreeSet::new();
    let mut staged = bundle.clone();
    let mut entities = bundle.manifest.entities.iter().collect::<Vec<_>>();
    entities.sort_by(|left, right| {
        apply_priority(&left.domain)
            .cmp(&apply_priority(&right.domain))
            .then(left.domain.cmp(&right.domain))
            .then(left.entity_id.cmp(&right.entity_id))
    });
    for entity in entities {
        let ready = ready_entity(config, &staged, entity);
        if !ready {
            continue;
        }
        let key_id = entity_key(entity);
        let logical_key = logical_entity_key(entity);
        if mutated_logical_keys.contains(&logical_key) {
            current = capture_for_apply(st, config, key)?;
            current_map = logical_manifest_map(Some(&current.manifest));
            mutated_logical_keys.clear();
        }
        if let Some(before) = local_map.get(&logical_key) {
            if entity.deleted && before.deleted && !current_map.contains_key(&logical_key) {
                // The local snapshot already represented this tombstone and
                // the live record is still absent. Acknowledge the deletion
                // without treating the missing record as a concurrent edit.
                applied.insert(key_id);
                continue;
            }
            let unchanged = if before.deleted {
                !current_map.contains_key(&logical_key)
            } else {
                current_map
                    .get(&logical_key)
                    .is_some_and(|current| merge::same_version(current, before))
            };
            if !unchanged {
                continue;
            }
            if merge::same_version(entity, before) {
                // The candidate already matches the coherent local snapshot.
                // Treat it as acknowledged without re-applying it; this is
                // important for path-bound entities whose local overlay is
                // valid but cannot be reconstructed from a portable payload.
                applied.insert(key_id);
                continue;
            }
        } else if current_map.contains_key(&logical_key) {
            continue;
        }
        if !instruction_target_unchanged(config, entity, &local_map, &current_map, &logical_key) {
            // The target file was edited after the batch capture. Skip this
            // entity so the local edit survives; it is not acknowledged, so
            // the next sync re-evaluates it against the edited state.
            continue;
        }
        match apply_entity(st, config, &staged, entity) {
            Ok(()) => {
                applied.insert(key_id);
                mutated_logical_keys.insert(logical_key);
            }
            Err(error) => {
                if let Some(reason) = deferred_apply_reason(&error) {
                    retain_deferred_entity(&mut staged, entity, reason);
                } else {
                    return Err(error);
                }
            }
        }
    }
    conflicts::record(config, bundle, &applied);
    let next_base = acknowledged_manifest(base, &bundle.manifest, &applied);
    let remaining: Vec<_> = staged
        .approvals
        .iter()
        .filter(|item| !item.approved)
        .cloned()
        .collect();
    let after = if mutated_logical_keys.is_empty() {
        current
    } else {
        capture_for_apply(st, config, key)?
    };
    let previous = baseline::load(st, key)?;
    let applied_logical = bundle
        .manifest
        .entities
        .iter()
        .filter(|entity| applied.contains(&entity_key(entity)))
        .map(logical_entity_key)
        .collect();
    let observed = baseline::advance_observed(
        previous.as_ref().map(|value| &value.observed),
        &after.manifest,
        &applied_logical,
    );
    baseline::store(st, key, &next_base, &observed)?;
    config.last_local_digest = Some(domains::snapshot_digest(&after));
    config.local_change_seen_at = None;
    config.last_success_at = Some(Utc::now().to_rfc3339());
    config.last_revision_id = Some(bundle.remote_revision_id.clone());
    clear_error(config);
    save_config(st, config)?;
    if remaining.is_empty() {
        clear_pending(st)?;
    } else {
        let mut next = staged;
        next.approvals = remaining;
        next.journal_state = "staged".into();
        store_pending(st, key, &next)?;
    }
    Ok(())
}

pub(crate) async fn apply_bundle(
    state: &Arc<Mutex<AppState>>,
    config: &mut StoredConfig,
    key: &VaultKey,
    base: Option<&RevisionManifest>,
    local_before: &RevisionManifest,
    bundle: &PendingBundle,
) -> Result<()> {
    let mut st = state.lock().await;
    apply_bundle_locked(&mut st, config, key, base, local_before, bundle)
}

fn empty_manifest() -> RevisionManifest {
    RevisionManifest {
        format: REVISION_FORMAT.into(),
        version: 1,
        revision_id: String::new(),
        parents: Vec::new(),
        created_at: String::new(),
        entities: Vec::new(),
        resource_ids: Vec::new(),
    }
}

pub(crate) fn recover_import_journal(
    st: &mut AppState,
    config: &mut StoredConfig,
    key: &VaultKey,
    bundle: &PendingBundle,
) -> Result<()> {
    let base = load_base(st, key)?;
    let local_before = bundle
        .local_before
        .clone()
        .or_else(|| base.clone())
        .unwrap_or_else(empty_manifest);
    apply_bundle_locked(st, config, key, base.as_ref(), &local_before, bundle)
}

#[cfg(test)]
mod tests {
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
}
