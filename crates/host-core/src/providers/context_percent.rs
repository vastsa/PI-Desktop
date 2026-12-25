use super::*;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelContextPercentInput {
    provider_id: String,
    model_id: String,
    percent: u8,
    catalog_window: Option<u32>,
    catalog_output: Option<u32>,
}

pub fn set_model_context_percent(
    db: &Database,
    secrets: &SecretStore,
    input: ModelContextPercentInput,
) -> Result<ProviderPublic> {
    let id = &input.provider_id;
    let model_id = input.model_id.trim();
    let provider = get_provider(db, secrets, id)?.ok_or_else(|| anyhow!("provider not found"))?;
    if provider.owner_plugin_id.is_some() || !provider.enabled || model_id.is_empty() {
        bail!("model is not configurable");
    }
    let raw: String = db.conn().query_row(
        "SELECT config_json FROM providers WHERE id = ?1",
        [id],
        |row| row.get(0),
    )?;
    ensure_model_bindings_update_safe(&raw)?;
    let mut config = ensure_config_object(&raw)?;
    let models = config
        .as_object_mut()
        .ok_or_else(|| anyhow!("invalid provider"))?
        .entry("models")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| anyhow!("invalid models"))?;
    let matches = |value: &str| value.trim().eq_ignore_ascii_case(model_id);
    let percent = input.percent.clamp(1, 100);
    if let Some(binding) = models
        .iter_mut()
        .find(|row| row["id"].as_str().is_some_and(matches))
    {
        if percent == 100 {
            if let Some(object) = binding.as_object_mut() {
                object.remove("contextWindowPercent");
            }
        } else {
            binding["contextWindowPercent"] = json!(percent);
        }
    } else {
        let discovered = list_models(db, Some(id))?.into_iter().find(|model| {
            matches(&model.model_id) && model.discovery_state.as_deref() == Some("published")
        });
        if !provider.default_model_id.as_deref().is_some_and(matches)
            && discovered.is_none()
            && provider.auth_kind != "oauth"
        {
            bail!("model not found");
        }
        if percent == 100 {
            return Ok(provider);
        }
        if models.is_empty() {
            if let Some(legacy) = provider.models.first().filter(|model| !matches(&model.id)) {
                models.push(serde_json::to_value(legacy)?);
            }
        }
        let window = discovered
            .and_then(|model| model.reported_context_window.or(model.context_window))
            .or(input.catalog_window)
            .unwrap_or(DEFAULT_CONTEXT_WINDOW);
        models.push(json!({"id":model_id, "contextWindow":window, "contextWindowSource":"catalog",
            "contextWindowPercent":percent, "maxTokens":input.catalog_output.unwrap_or(DEFAULT_MAX_TOKENS),
            "maxTokensSource":"catalog"}));
    }
    let changed = db.conn().execute(
        "UPDATE providers SET config_json = ?1, updated_at = ?2 WHERE id = ?3 AND config_json = ?4",
        params![config.to_string(), now_ms(), id, raw],
    )?;
    if changed != 1 {
        bail!("provider changed during context update");
    }
    get_provider(db, secrets, id)?.ok_or_else(|| anyhow!("provider not found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_only_models_gain_a_binding_without_granting_unknown_models() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Database::open(&dir.path().join("store.sqlite"))?;
        let secrets = SecretStore::open(dir.path())?;
        for auth in ["oauth", "none"] {
            let provider = create_provider(
                &db,
                &secrets,
                serde_json::from_value(json!({
                    "name":auth, "authKind":auth, "models":[]
                }))?,
            )?;
            let input = || {
                serde_json::from_value(json!({
                    "providerId":provider.id, "modelId":"live", "percent":20,
                    "catalogWindow":1_000_000, "catalogOutput":32000
                }))
            };
            if auth == "none" {
                assert!(set_model_context_percent(&db, &secrets, input()?).is_err());
                cache_discovered_models(
                    &db,
                    &provider.id,
                    &[serde_json::from_value(json!({
                        "modelId":"live", "displayName":"Live", "reportedContextWindow":800_000
                    }))?],
                    true,
                )?;
            }
            let saved = set_model_context_percent(&db, &secrets, input()?)?;
            assert_eq!(saved.models.len(), 1);
            let model = &saved.models[0];
            assert_eq!(model.context_window_source.as_deref(), Some("catalog"));
            assert_eq!(model.context_window_percent, Some(20));
            assert_eq!(
                model.context_window,
                if auth == "none" { 800_000 } else { 1_000_000 }
            );
            assert_eq!(model.max_tokens, 32000);
        }
        Ok(())
    }

    #[test]
    fn adding_a_cap_keeps_the_legacy_default_first() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Database::open(&dir.path().join("store.sqlite"))?;
        let secrets = SecretStore::open(dir.path())?;
        let provider = create_provider(
            &db,
            &secrets,
            serde_json::from_value(json!({"name":"legacy", "authKind":"oauth"}))?,
        )?;
        db.conn().execute(
            "UPDATE providers SET default_model_id = 'old', config_json = '{}' WHERE id = ?1",
            [&provider.id],
        )?;
        let saved = set_model_context_percent(
            &db,
            &secrets,
            serde_json::from_value(json!({
                "providerId":provider.id, "modelId":"new", "percent":50, "catalogWindow":400_000
            }))?,
        )?;
        assert_eq!(saved.default_model_id.as_deref(), Some("old"));
        assert_eq!(saved.models[1].context_window_percent, Some(50));
        Ok(())
    }

    #[test]
    fn persists_only_the_selected_cap_and_omits_reset_after_reopen() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("store.sqlite");
        let db = Database::open(&path)?;
        let secrets = SecretStore::open(dir.path())?;
        let provider = create_provider(
            &db,
            &secrets,
            serde_json::from_value(json!({
                "name":"fixture", "authKind":"none", "models":[
                    {"id":"first", "contextWindow":1000000, "contextWindowSource":"user", "maxTokens":32000, "alias":"A"},
                    {"id":"second", "contextWindow":400000, "contextWindowSource":"catalog"}
                ]
            }))?,
        )?;
        let input = |percent: u8| {
            serde_json::from_value(
                json!({"providerId":provider.id,"modelId":"first","percent":percent}),
            )
        };
        set_model_context_percent(&db, &secrets, input(20)?)?;
        drop(db);
        let db = Database::open(&path)?;
        let saved = get_provider(&db, &secrets, &provider.id)?.unwrap();
        let mut expected = provider.models.clone();
        expected[0].context_window_percent = Some(20);
        assert_eq!(saved.models, expected);
        assert_eq!(
            set_model_context_percent(&db, &secrets, input(100)?)?.models,
            provider.models
        );
        let raw: String = db.conn().query_row(
            "SELECT config_json FROM providers WHERE id=?1",
            [&provider.id],
            |row| row.get(0),
        )?;
        assert!(!raw.contains("contextWindowPercent"));
        Ok(())
    }
}
