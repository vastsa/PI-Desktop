use super::*;
use crate::activation::ActivationMode;
use tempfile::tempdir;

/// Serializes tests that repoint `PI_DESKTOP_PLUGIN_MARKET_URL`.
///
/// The marketplace source is process-global, so two tests pointing it at
/// different catalogs — or one clearing it while another is mid-fetch —
/// read each other's value. Shared with the review RPC tests, which repoint
/// the same variable at an in-process fixture center.
pub(crate) static MARKET_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_market_env() -> std::sync::MutexGuard<'static, ()> {
    MARKET_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn with_local_market<T>(f: impl FnOnce() -> T) -> T {
    let _guard = lock_market_env();
    // Force offline/local fallback path for deterministic unit tests.
    // Safety: test-only process env mutation.
    unsafe {
        std::env::set_var(
            "PI_DESKTOP_PLUGIN_MARKET_URL",
            "file:///nope/does-not-exist-catalog.json",
        );
    }
    let out = f();
    unsafe {
        std::env::remove_var("PI_DESKTOP_PLUGIN_MARKET_URL");
    }
    out
}

#[test]
fn install_market_package_and_check_update_metadata() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let search = mgr.market_search(Some("hello"), None).unwrap();
        assert!(!search.is_empty());
        let installed = mgr
            .install_from_market("demo.hello", None, true, true, None)
            .unwrap();
        assert_eq!(installed.plugin.id, "demo.hello");
        assert!(installed.plugin.path.unwrap().contains("installed"));
        assert_eq!(installed.plugin.source, "marketplace");
        let listed = mgr.list();
        assert!(
            listed.iter().any(|plugin| plugin.id == "demo.hello"),
            "installed marketplace plugin must be present in the registry"
        );
    });
}

#[test]
fn market_search_preserves_catalog_order() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let mut catalog = built_in_catalog_at(dir.path());
        catalog.plugins.reverse();
        let catalog_path = dir.path().join("plugins/market/catalog.json");
        fs::create_dir_all(catalog_path.parent().unwrap()).unwrap();
        fs::write(&catalog_path, serde_json::to_string(&catalog).unwrap()).unwrap();

        let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let results = mgr.market_search(None, None).unwrap();
        let ids: Vec<_> = results.iter().map(|plugin| plugin.id.as_str()).collect();
        assert_eq!(ids, ["demo.workspace-notes", "demo.hello"]);
    });
}

#[test]
fn default_catalog_materializes_packages_under_manager_data_dir() {
    with_local_market(|| {
        let manager_dir = tempdir().unwrap();
        let env_dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", env_dir.path());
        }

        let _manager = PluginManager::new(manager_dir.path(), MarketChannel::Official, None);
        let expected = bundled_package_bytes("demo.workspace-notes", "0.1.0").unwrap();
        let package = manager_dir
            .path()
            .join("plugins/market/packages/demo.workspace-notes-0.1.0.piplug");
        let env_package = env_dir
            .path()
            .join("plugins/market/packages/demo.workspace-notes-0.1.0.piplug");

        assert_eq!(fs::read(package).unwrap(), expected);
        assert!(!env_package.exists());

        unsafe {
            std::env::remove_var("PI_DESKTOP_DATA_DIR");
        }
    });
}

#[test]
fn curl_diagnostic_decoding_preserves_utf8() {
    let diagnostic = "curl: (35) TLS handshake failed\n";
    assert_eq!(decode_curl_output(diagnostic.as_bytes()), diagnostic);
}

#[cfg(windows)]
#[test]
fn curl_diagnostic_decoding_handles_gbk() {
    // "你好" encoded as GBK, representative of localized curl output on
    // a Simplified Chinese Windows installation.
    let gbk = [0xC4, 0xE3, 0xBA, 0xC3];
    assert_eq!(decode_windows_code_page(&gbk, 936).as_deref(), Some("你好"));
}

#[test]
fn marketplace_install_refreshes_catalog_before_checksum_verification() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let package_bytes = bundled_package_bytes("demo.hello", "0.2.0").unwrap();
        let package_path = dir.path().join("fresh-demo.hello.piplug");
        fs::write(&package_path, &package_bytes).unwrap();

        let mut remote = built_in_catalog_at(dir.path());
        let remote_version = &mut remote.plugins[0].versions[0];
        remote_version.url = format!("file://{}", package_path.to_string_lossy());
        remote_version.shasum = sha256_hex(&package_bytes);
        let remote_catalog_path = dir.path().join("remote-catalog.json");
        fs::write(
            &remote_catalog_path,
            serde_json::to_string_pretty(&remote).unwrap(),
        )
        .unwrap();

        // Simulate the UI's still-fresh cache from before the publisher
        // replaced the package at the mutable marketplace URL.
        let mut cached = remote.clone();
        cached.plugins[0].versions[0].shasum = "stale-checksum".into();
        fs::write(
            mgr.catalog_path(),
            serde_json::to_string_pretty(&cached).unwrap(),
        )
        .unwrap();
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({
                "fetchedAt": Utc::now().to_rfc3339()
            }))
            .unwrap(),
        )
        .unwrap();
        unsafe {
            std::env::set_var(
                "PI_DESKTOP_PLUGIN_MARKET_URL",
                format!("file://{}", remote_catalog_path.to_string_lossy()),
            );
        }

        let installed = mgr
            .install_from_market("demo.hello", None, true, false, None)
            .expect("install should use the refreshed checksum");
        assert_eq!(installed.plugin.id, "demo.hello");
        assert_eq!(installed.plugin.version, "0.2.0");
    });
}

#[test]
fn marketplace_uses_highest_semver_when_catalog_versions_are_unsorted() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let entry = MarketCatalogEntry {
            id: "pi.todo".into(),
            name: "Fresh Todo".into(),
            description: "Todo plugin".into(),
            author: "PI-Desktop".into(),
            icon_url: None,
            categories: vec![],
            verified: true,
            downloads: None,
            homepage: None,
            repository: None,
            readme_markdown: None,
            safety_notes: None,
            versions: vec![
                MarketVersion {
                    version: "0.5.0".into(),
                    published_at: "2026-08-12T00:00:00Z".into(),
                    changelog: None,
                    min_pi_desktop: None,
                    shasum: "old".into(),
                    url: "old.piplug".into(),
                    size_bytes: 1,
                    permissions: vec!["ui.panel".into()],
                    ..Default::default()
                },
                MarketVersion {
                    version: "0.5.1".into(),
                    published_at: "2026-08-13T00:00:00Z".into(),
                    changelog: None,
                    min_pi_desktop: None,
                    shasum: "new".into(),
                    url: "new.piplug".into(),
                    size_bytes: 1,
                    permissions: vec!["ui.panel".into(), "notify".into()],
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let summary = mgr.to_market_summary(&entry);
        assert_eq!(summary.latest_version, "0.5.1");
        assert!(!summary.update_available);
        assert_eq!(
            latest_market_version(&entry.versions)
                .expect("latest version")
                .version,
            "0.5.1"
        );
        assert_eq!(compare_plugin_versions("0.5.1", "0.5.0"), Ordering::Greater);
        assert_eq!(
            compare_plugin_versions("0.5.1", "0.5.1-beta.1"),
            Ordering::Greater
        );
        assert_eq!(
            compare_plugin_versions("0.5.3-pi.1", "0.5.2"),
            Ordering::Greater
        );
        assert_eq!(
            compare_plugin_versions("0.5.3-pi.1", "0.5.3"),
            Ordering::Less
        );
        assert_eq!(
            compare_plugin_versions("0.5.3-pi.1", "0.6.0"),
            Ordering::Less
        );
        assert_eq!(
            compare_plugin_versions("0.9.1-pi.1", "0.9.0"),
            Ordering::Greater
        );
        assert_eq!(
            compare_plugin_versions("0.9.1-pi.1", "0.5.3-pi.1"),
            Ordering::Greater
        );
        assert_eq!(
            compare_plugin_versions("0.9.1-pi.1", "0.9.1"),
            Ordering::Less
        );
    });
}

#[test]
fn market_entry_offers_an_update_only_when_the_catalog_is_newer() {
    with_local_market(|| {
        let ship = tempdir().unwrap();
        write_plugin(
            &ship.path().join("pi.todo"),
            json!({
                "schemaVersion": 1,
                "id": "pi.todo",
                "name": "Todo",
                "version": "0.6.0",
                "main": "main.js",
                "permissions": ["ui.panel"],
            }),
            &[],
        );

        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        mgr.sync_builtin(Some(ship.path())).unwrap();
        assert_eq!(mgr.get("pi.todo").unwrap().version, "0.6.0");

        // Same catalog shape at three versions, so the only difference between
        // the assertions is which side the installed version sits on.
        let entry = |latest: &str| MarketCatalogEntry {
            id: "pi.todo".into(),
            name: "Todo".into(),
            description: "Todo plugin".into(),
            author: "PI-Desktop".into(),
            versions: vec![MarketVersion {
                version: latest.into(),
                published_at: "2026-08-12T00:00:00Z".into(),
                shasum: "a".repeat(64),
                url: "pi.todo.piplug".into(),
                size_bytes: 1,
                permissions: vec!["ui.panel".into()],
                ..Default::default()
            }],
            ..Default::default()
        };

        // A catalog that is behind the installed plugin must not present the
        // older version as an update: that would be a downgrade wearing the
        // update affordance.
        assert!(!mgr.to_market_summary(&entry("0.5.0")).update_available);
        assert!(mgr.to_market_summary(&entry("0.7.0")).update_available);
        // Same version is not an update either.
        assert!(!mgr.to_market_summary(&entry("0.6.0")).update_available);

        // The data directory is process-global; leaving it set would leak into
        // whichever test runs next.
        unsafe {
            std::env::remove_var("PI_DESKTOP_DATA_DIR");
        }
    });
}

#[test]
fn announced_version_without_a_package_is_visible_but_not_installable() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        mgr.install_from_market("demo.hello", None, true, true, None)
            .unwrap();

        // The publisher announced 0.9.0 but has not uploaded its package.
        let mut catalog = built_in_catalog_at(dir.path());
        let announced = MarketVersion {
            version: "0.9.0".into(),
            published_at: "2026-08-13T00:00:00Z".into(),
            changelog: None,
            min_pi_desktop: None,
            shasum: String::new(),
            url: String::new(),
            size_bytes: 0,
            permissions: catalog.plugins[0].versions[0].permissions.clone(),
            ..Default::default()
        };
        catalog.plugins[0].versions.push(announced);
        fs::write(
            mgr.catalog_path(),
            serde_json::to_string_pretty(&catalog).unwrap(),
        )
        .unwrap();

        // Discovery still shows the newest version, flagged as unbuyable.
        let summary = &mgr.market_search(Some("Hello"), None).unwrap()[0];
        assert_eq!(summary.latest_version, "0.9.0");
        assert!(!summary.installable);
        assert!(mgr
            .market_get("demo.hello")
            .unwrap()
            .versions
            .iter()
            .any(|v| v.version == "0.9.0"));

        // The install seam refuses it, and a batch update skips it instead
        // of failing the whole run.
        let err = mgr
            .market_download_info("demo.hello", Some("0.9.0"))
            .unwrap_err()
            .to_string();
        assert!(err.contains("PLUGIN_MARKET_INVALID"), "{err}");
        let updates = mgr.check_updates(false).unwrap();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].version, "0.9.0");
        assert!(mgr.apply_updates(false).unwrap().is_empty());
        assert_eq!(mgr.get("demo.hello").unwrap().version, "0.2.0");
    });
}

#[test]
fn silent_update_check_uses_cached_catalog_without_refreshing_remote() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        mgr.install_from_market("demo.hello", None, true, false, None)
            .unwrap();

        let mut cached = built_in_catalog_at(dir.path());
        cached.plugins[0].versions[0].version = "0.3.0".into();
        fs::write(
            mgr.catalog_path(),
            serde_json::to_string_pretty(&cached).unwrap(),
        )
        .unwrap();

        let mut remote = cached.clone();
        remote.plugins[0].versions[0].version = "0.9.0".into();
        let remote_path = dir.path().join("remote-catalog.json");
        fs::write(&remote_path, serde_json::to_string_pretty(&remote).unwrap()).unwrap();
        unsafe {
            std::env::set_var(
                "PI_DESKTOP_PLUGIN_MARKET_URL",
                format!("file://{}", remote_path.to_string_lossy()),
            );
        }

        let updates = mgr.check_updates(false).unwrap();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].version, "0.3.0");
        assert_eq!(
            mgr.market_search(Some("Hello"), None).unwrap()[0].latest_version,
            "0.3.0"
        );
        assert_eq!(
            mgr.market_get("demo.hello").unwrap().summary.latest_version,
            "0.3.0"
        );

        unsafe {
            std::env::remove_var("PI_DESKTOP_DATA_DIR");
            std::env::remove_var("PI_DESKTOP_PLUGIN_MARKET_URL");
        }
    });
}

#[test]
fn package_path_traversal_rejected() {
    // PI_DESKTOP_DATA_DIR is process-wide; hold the same lock the market
    // tests use so two tests cannot point it at each other's directory.
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    unsafe {
        std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
    }
    let bad = make_zip(&[("../evil.js", b"alert(1)")]);
    let pkg = dir.path().join("bad.piplug");
    fs::write(&pkg, bad).unwrap();
    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let err = mgr
        .install_from_package(
            pkg.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                enable: true,
                marketplace: None,
                expected_shasum: None,
                auto_update: false,
                granted_permissions: None,
            },
        )
        .unwrap_err()
        .to_string();
    assert!(err.contains("path traversal") || err.contains("PLUGIN_INVALID"));
    unsafe {
        std::env::remove_var("PI_DESKTOP_DATA_DIR");
    }
}

#[test]
fn high_risk_permissions_roundtrip_on_notes_plugin() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        // Clean up any existing packages to ensure fresh generation
        let packages_dir = dir.path().join("plugins/market/packages");
        if packages_dir.exists() {
            let _ = fs::remove_dir_all(&packages_dir);
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let installed = mgr
            .install_from_market("demo.workspace-notes", None, true, false, None)
            .unwrap();
        assert!(installed
            .plugin
            .permissions
            .iter()
            .any(|p| p == "fs.write.workspace"));
        assert!(installed
            .plugin
            .permissions
            .iter()
            .any(|p| p == "net.fetch"));
    });
}

#[test]
fn resolve_relative_package_urls_against_catalog() {
    let resolved = PluginManager::resolve_package_url(
        OFFICIAL_CHANNEL_CATALOG_URL,
        None,
        "packages/demo.hello-0.2.0.piplug",
    );
    assert_eq!(
        resolved,
        "https://plugins.aiuo.net/packages/demo.hello-0.2.0.piplug"
    );
}

/// The official channel's install path, against the live deployment.
///
/// This test is ignored by default because it contacts the plugin center. It
/// requires both explicit test opt-in and user authorization.
#[test]
#[ignore = "requires explicit live plugin marketplace authorization"]
fn the_plugin_center_resolves_a_published_package() {
    if std::env::var("PI_DESKTOP_RUN_LIVE_PLUGIN_MARKET_TESTS").as_deref() != Ok("1") {
        eprintln!(
            "Set PI_DESKTOP_RUN_LIVE_PLUGIN_MARKET_TESTS=1 after authorization to run this live test."
        );
        return;
    }
    let _guard = lock_market_env();
    let Ok(bytes) = download_url(OFFICIAL_CHANNEL_CATALOG_URL) else {
        return;
    };
    let catalog: MarketCatalogFile =
        serde_json::from_slice(&bytes).expect("the published catalog parses");
    // A device id of the shape the platform is sent, so a failure here is the
    // interface's and not the identifier's.
    let device = "0".repeat(64);
    for plugin in &catalog.plugins {
        for version in &plugin.versions {
            if version.shasum.trim().is_empty() {
                continue;
            }
            let Ok(resolved) = super::resolve::request(
                OFFICIAL_CHANNEL_CATALOG_URL,
                &device,
                &plugin.id,
                &version.version,
            ) else {
                // Not published yet, withdrawn since, or the deployment cannot
                // answer: none of those is what this test is about.
                continue;
            };
            assert_eq!(
                resolved.sha256.trim().to_ascii_lowercase(),
                version.shasum.trim().to_ascii_lowercase(),
                "the platform answers with the digest the catalog carries for {}",
                plugin.id
            );
            assert!(
                !resolved.downloads.is_empty(),
                "a 200 carries at least one mirror for {}",
                plugin.id
            );
            for mirror in &resolved.downloads {
                assert!(
                    mirror.url.starts_with("https://"),
                    "a mirror is fetched over https: {}",
                    mirror.url
                );
            }
            return;
        }
    }
}

#[test]
fn market_channel_from_settings_ignores_legacy_source_values() {
    assert_eq!(
        market_channel_from_settings(None).0,
        MarketChannel::Official
    );
    assert_eq!(
        market_channel_from_settings(Some(&json!({}))).0,
        MarketChannel::Official
    );
    assert_eq!(
        market_channel_from_settings(Some(&json!({"pluginMarketSource": "official"}))).0,
        MarketChannel::Official
    );
    for source in ["official", "github", "mirror", "custom", "nonsense"] {
        let (channel, custom_url) = market_channel_from_settings(Some(&json!({
            "pluginMarketSource": source,
            "pluginMarketCustomUrl": "https://example.test/catalog.json",
        })));
        assert_eq!(channel, MarketChannel::Official, "source {source}");
        assert_eq!(custom_url, None, "source {source}");
    }
}

#[test]
fn cached_catalog_is_scoped_to_the_source_that_fetched_it() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        // A bundled offline snapshot records no source and stays usable until
        // an official remote snapshot has been fetched.
        let _ = fs::remove_file(mgr.market_cache_meta_path());
        let previous_source = "https://legacy.example.test/catalog.json";
        // Without cache metadata, the bundled offline catalog has no
        // provider-specific URLs and remains usable for any active source.
        assert!(mgr.cached_catalog_matches_source(OFFICIAL_CHANNEL_CATALOG_URL));
        assert!(mgr.cached_catalog_matches_source(previous_source));

        fs::create_dir_all(dir.path().join("plugins/market")).unwrap();
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({"sourceUrl": previous_source})).unwrap(),
        )
        .unwrap();
        assert!(mgr.cached_catalog_matches_source(previous_source));
        assert!(!mgr.cached_catalog_matches_source(OFFICIAL_CHANNEL_CATALOG_URL));
    });
}

#[test]
fn catalog_cache_ignores_a_snapshot_from_another_source() {
    with_local_market(|| {
        let local_source = std::env::var("PI_DESKTOP_PLUGIN_MARKET_URL").unwrap();
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
        }
        let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);

        // A snapshot carrying a plugin the built-in catalog does not have,
        // left by an older catalog source.
        let mut foreign = built_in_catalog_at(dir.path());
        foreign.provider_id = "official".into();
        foreign.plugins.truncate(1);
        foreign.plugins[0].id = "legacy.only".into();
        foreign.plugins[0].name = "Legacy Only".into();
        fs::create_dir_all(dir.path().join("plugins/market")).unwrap();
        fs::write(mgr.catalog_path(), serde_json::to_string(&foreign).unwrap()).unwrap();
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({
                "sourceUrl": "https://legacy.example.test/catalog.json"
            }))
            .unwrap(),
        )
        .unwrap();

        // The old source no longer matches the active catalog, so search must
        // fall back to the built-in catalog.
        let results = mgr.market_search(None, None).unwrap();
        assert!(!results.iter().any(|p| p.id == "legacy.only"));
        assert!(results.iter().any(|p| p.id == "demo.hello"));

        // Re-record the snapshot against the active source and it is used.
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({"sourceUrl": local_source})).unwrap(),
        )
        .unwrap();
        let results = mgr.market_search(None, None).unwrap();
        assert!(results.iter().any(|p| p.id == "legacy.only"));
    });
}

fn write_plugin(root: &Path, manifest: Value, extra: &[(&str, &str)]) {
    fs::create_dir_all(root).unwrap();
    fs::write(root.join("main.js"), "export function onLoad() {}").unwrap();
    fs::write(
        root.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    for (rel, contents) in extra {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }
}

fn capability_manifest(contributes: Value, permissions: Value) -> Value {
    json!({
        "schemaVersion": 1,
        "id": "demo.caps",
        "name": "Caps",
        "version": "0.1.0",
        "main": "main.js",
        "contributes": contributes,
        "permissions": permissions,
    })
}

fn read_manifest_err(root: &Path) -> String {
    PluginManager::read_manifest(root)
        .expect_err("manifest should be rejected")
        .to_string()
}

#[test]
fn accepts_and_summarizes_new_contributions() {
    // PI_DESKTOP_DATA_DIR is process-wide; hold the same lock the market
    // tests use so two tests cannot point it at each other's directory.
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "demo.caps",
            "name": "Caps",
            "version": "0.1.0",
            "main": "main.js",
            "ui": { "panel": "renderer/index.html" },
            "contributes": {
                "commands": [{ "id": "a", "title": "A" }],
                "views": [{ "id": "changes", "title": "Changes", "entry": "views/changes.html" }],
                "settings": [{
                    "key": "openShortcut",
                    "title": "Open shortcut",
                    "type": "shortcut",
                    "default": "Mod+Shift+A",
                    "command": "a",
                    "scope": "plugin"
                }],
                "agentTools": [{ "name": "t", "description": "d" }],
                "skills": ["./skills/a.md", { "path": "skills/b.md", "id": "b" }],
                "themes": [{ "id": "midnight", "label": "Midnight", "path": "themes/m.css", "base": "dark" }],
                "mcpServers": [
                    { "id": "local", "transport": "stdio", "command": "mcp-files", "args": ["--root", "."] },
                    { "id": "remote", "transport": "http", "url": "https://example.com/mcp" }
                ],
                "services": [{ "id": "watcher" }],
                "bus": { "publish": ["notes.created"], "subscribe": ["notes.**"] }
            },
            "permissions": [
                "ui.panel",
                "ui.view",
                "ui.theme",
                "agent.tool.register",
                "mcp.server.local",
                "mcp.server.remote",
                "background.service",
                "bus.publish",
                "bus.subscribe"
            ],
        }),
        &[
            ("renderer/index.html", "<html></html>"),
            ("views/changes.html", "<html></html>"),
            ("skills/a.md", "---\nname: A\n---\nbody"),
            ("skills/b.md", "body"),
            ("themes/m.css", ":root { --ds-bg: #000; }"),
        ],
    );
    let manifest = PluginManager::read_manifest(&root).unwrap();
    assert_eq!(
        derive_capabilities(&manifest),
        vec!["panel", "commands", "views", "tools", "skills", "themes", "mcp", "services", "bus"]
    );

    let data = tempdir().unwrap();
    unsafe {
        std::env::set_var("PI_DESKTOP_DATA_DIR", data.path());
    }
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    let summary = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert!(summary.capabilities.contains(&"mcp".to_string()));
    assert!(summary.capabilities.contains(&"bus".to_string()));
    assert_eq!(summary.settings.len(), 1);
    assert_eq!(summary.settings[0].scope, "plugin");
    unsafe {
        std::env::remove_var("PI_DESKTOP_DATA_DIR");
    }
}

#[test]
fn missing_contributed_files_are_rejected() {
    let dir = tempdir().unwrap();
    let skill_root = dir.path().join("skill");
    write_plugin(
        &skill_root,
        capability_manifest(json!({ "skills": ["skills/gone.md"] }), json!([])),
        &[],
    );
    assert!(read_manifest_err(&skill_root).contains("skill file missing"));

    let theme_root = dir.path().join("theme");
    write_plugin(
        &theme_root,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/gone.css" }] }),
            json!(["ui.theme"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&theme_root).contains("theme css missing"));
}

#[test]
fn contributed_paths_must_stay_inside_the_plugin() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        capability_manifest(json!({ "skills": ["../outside.md"] }), json!([])),
        &[],
    );
    assert!(read_manifest_err(&root).contains("traversal"));
}

#[test]
fn theme_contributions_require_permission_and_css() {
    let dir = tempdir().unwrap();
    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.css" }] }),
            json!([]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    assert!(read_manifest_err(&no_perm).contains("ui.theme permission"));

    let wrong_ext = dir.path().join("wrong-ext");
    write_plugin(
        &wrong_ext,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.json" }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.json", "{}")],
    );
    assert!(read_manifest_err(&wrong_ext).contains(".css file"));
}

#[test]
fn theme_assets_accept_package_relative_and_absolute_whitelisted_paths() {
    let dir = tempdir().unwrap();

    let package = dir.path().join("package");
    write_plugin(
        &package,
        capability_manifest(
            json!({ "themes": [{
                "id": "a", "label": "A", "path": "themes/a.css",
                "assets": ["art/bg.png", "fonts/ui.woff2"]
            }] }),
            json!(["ui.theme"]),
        ),
        &[
            ("themes/a.css", ":root {}"),
            ("art/bg.png", "png"),
            ("fonts/ui.woff2", "woff"),
        ],
    );
    assert!(PluginManager::read_manifest(&package).is_ok());

    // Prefix and separator normalization produce one package-relative key.
    let duplicate = dir.path().join("duplicate");
    write_plugin(
        &duplicate,
        capability_manifest(
            json!({ "themes": [{
                "id": "a", "label": "A", "path": "themes/a.css",
                "assets": ["art/bg.png", ".\\art\\bg.png"]
            }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.css", ":root {}"), ("art/bg.png", "png")],
    );
    assert!(read_manifest_err(&duplicate).contains("twice"));

    // Absolute filesystem paths and their legacy file: spellings remain valid.
    let shared = dir.path().join("shared");
    fs::create_dir_all(&shared).unwrap();
    fs::write(shared.join("outside.png"), "png").unwrap();
    fs::write(shared.join("font.woff2"), "woff").unwrap();
    let image = shared
        .join("outside.png")
        .to_string_lossy()
        .replace('\\', "/");
    let font = shared
        .join("font.woff2")
        .to_string_lossy()
        .replace('\\', "/");
    let spaced_font = shared.join("font folder/ui font.woff2");
    fs::create_dir_all(spaced_font.parent().unwrap()).unwrap();
    fs::write(&spaced_font, "woff").unwrap();
    let encoded_font_url = format!(
        "FILE://{}",
        spaced_font
            .to_string_lossy()
            .replace('\\', "/")
            .replace(' ', "%20")
    );
    let absolute = dir.path().join("absolute");
    write_plugin(
        &absolute,
        capability_manifest(
            json!({ "themes": [{
                "id": "a", "label": "A", "path": "themes/a.css",
                "assets": [image, format!("file://{font}"), encoded_font_url]
            }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    assert!(PluginManager::read_manifest(&absolute).is_ok());

    for (name, asset, expected_error) in [
        ("missing", "art/missing.png".to_string(), "asset missing"),
        (
            "escape",
            "../outside.png".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "traversal",
            "art/../outside.png".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "absolute-traversal",
            format!("{image}/../outside.png"),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "node-modules",
            "node_modules/pkg/image.png".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "empty-segment",
            "art//bg.png".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "dot-segment",
            "art/./bg.png".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "scheme",
            "https://example.test/image.png".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "colon",
            "art:image.png".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
        (
            "wrong-ext",
            "art/bg.gif".to_string(),
            "package-relative or absolute image or font path on the whitelist",
        ),
    ] {
        let root = dir.path().join(name);
        write_plugin(
            &root,
            capability_manifest(
                json!({ "themes": [{
                    "id": "a", "label": "A", "path": "themes/a.css", "assets": [asset]
                }] }),
                json!(["ui.theme"]),
            ),
            &[("themes/a.css", ":root {}")],
        );
        let error = read_manifest_err(&root);
        assert!(error.contains(expected_error), "{name}: {error}");
    }
}

#[test]
fn package_relative_theme_asset_budget_is_enforced_across_files() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("budget");
    write_plugin(
        &root,
        capability_manifest(
            json!({ "themes": [{
                "id": "a", "label": "A", "path": "themes/a.css",
                "assets": ["art/first.webp", "art/second.webp"]
            }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    fs::create_dir_all(root.join("art")).unwrap();
    let first = root.join("art/first.webp");
    let second = root.join("art/second.webp");
    fs::write(&first, vec![b'x'; 2 * 1024 * 1024]).unwrap();
    fs::write(&second, vec![b'x'; 2 * 1024 * 1024]).unwrap();
    assert!(PluginManager::read_manifest(&root).is_ok());

    fs::write(&second, vec![b'x'; 2 * 1024 * 1024 + 1]).unwrap();
    assert!(read_manifest_err(&root).contains("assets exceed 4194304 bytes"));
}

#[cfg(unix)]
#[test]
fn package_relative_theme_assets_cannot_escape_through_symlinks() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        capability_manifest(
            json!({ "themes": [{
                "id": "a", "label": "A", "path": "themes/a.css", "assets": ["art/escape.webp"]
            }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    let art = root.join("art");
    fs::create_dir_all(&art).unwrap();
    let outside = dir.path().join("outside.webp");
    fs::write(&outside, "image").unwrap();
    std::os::unix::fs::symlink(&outside, art.join("escape.webp")).unwrap();

    assert!(read_manifest_err(&root).contains("resolves outside the plugin package"));
}

#[test]
fn install_from_package_accepts_a_package_relative_theme_asset() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let manifest = json!({
            "schemaVersion": 1,
            "id": "demo.theme-pack",
            "name": "Theme Pack",
            "version": "0.1.0",
            "main": "main.js",
            "contributes": {
                "themes": [{
                    "id": "sunset",
                    "label": "Sunset",
                    "path": "themes/sunset.css",
                    "assets": ["art/preview.png"]
                }]
            },
            "permissions": ["ui.theme"]
        });
        let package = make_zip(&[
            (
                "theme-pack/manifest.json",
                &serde_json::to_vec(&manifest).unwrap(),
            ),
            ("theme-pack/main.js", b"export function onLoad() {}"),
            ("theme-pack/themes/sunset.css", b":root {}"),
            ("theme-pack/art/preview.png", b"png"),
        ]);
        let package_path = dir.path().join("theme-pack.piplug");
        fs::write(&package_path, package).unwrap();

        let mut manager = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let installed = manager
            .install_from_package(
                package_path.to_str().unwrap(),
                InstallOptions {
                    source: "installed".into(),
                    enable: true,
                    marketplace: None,
                    expected_shasum: None,
                    auto_update: false,
                    granted_permissions: None,
                },
            )
            .unwrap();

        assert_eq!(installed.plugin.id, "demo.theme-pack");
        let install_root = Path::new(installed.plugin.path.as_deref().unwrap());
        assert!(install_root.join("art/preview.png").is_file());
    });
}

#[test]
fn window_appearance_requires_permission_and_a_hex_colour() {
    let dir = tempdir().unwrap();

    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            json!({ "windowAppearance": { "backgroundColor": { "dark": "#0d1424" } } }),
            json!([]),
        ),
        &[],
    );
    assert!(read_manifest_err(&no_perm).contains("ui.window.appearance permission"));

    let no_perm_radius = dir.path().join("no-perm-radius");
    write_plugin(
        &no_perm_radius,
        capability_manifest(
            json!({ "windowAppearance": { "cornerRadius": 4 } }),
            json!([]),
        ),
        &[],
    );
    assert!(read_manifest_err(&no_perm_radius).contains("ui.window.appearance permission"));

    let bad_colour = dir.path().join("bad-colour");
    write_plugin(
        &bad_colour,
        capability_manifest(
            json!({ "windowAppearance": { "backgroundColor": { "dark": "#0d1424ccc" } } }),
            json!(["ui.window.appearance"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&bad_colour).contains("#rrggbb or #rrggbbaa"));

    let bad_radius = dir.path().join("bad-radius");
    write_plugin(
        &bad_radius,
        capability_manifest(
            json!({ "windowAppearance": { "cornerRadius": 25 } }),
            json!(["ui.window.appearance"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&bad_radius).contains("cornerRadius"));

    let ok = dir.path().join("ok");
    write_plugin(
        &ok,
        capability_manifest(
            json!({ "windowAppearance": { "backgroundColor": { "light": "#f5f5f5", "dark": "#0d1424cc" }, "cornerRadius": 4 } }),
            json!(["ui.window.appearance"]),
        ),
        &[],
    );
    assert!(PluginManager::read_manifest(&ok).is_ok());
}

#[test]
fn view_contributions_require_permission_and_an_existing_entry() {
    let dir = tempdir().unwrap();
    let view = |extra: Value| json!({ "views": [extra] });

    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            view(json!({ "id": "a", "title": "A", "entry": "views/a.html" })),
            json!([]),
        ),
        &[("views/a.html", "<html></html>")],
    );
    assert!(read_manifest_err(&no_perm).contains("ui.view permission"));

    let missing_entry = dir.path().join("missing-entry");
    write_plugin(
        &missing_entry,
        capability_manifest(
            view(json!({ "id": "a", "title": "A", "entry": "views/a.html" })),
            json!(["ui.view"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&missing_entry).contains("view entry missing"));

    let no_title = dir.path().join("no-title");
    write_plugin(
        &no_title,
        capability_manifest(
            view(json!({ "id": "a", "title": "  ", "entry": "views/a.html" })),
            json!(["ui.view"]),
        ),
        &[("views/a.html", "<html></html>")],
    );
    assert!(read_manifest_err(&no_title).contains("requires a title"));

    // A localized title is accepted, and the entry may not escape the root.
    let escaping = dir.path().join("escaping");
    write_plugin(
        &escaping,
        capability_manifest(
            view(json!({
                "id": "a",
                "title": { "en": "A", "zh-CN": "甲" },
                "entry": "../outside.html"
            })),
            json!(["ui.view"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&escaping).contains("traversal"));
}

#[test]
fn view_contributions_validate_placement_and_scope() {
    let dir = tempdir().unwrap();
    let write_view = |name: &str, extra: Value| {
        let root = dir.path().join(name);
        let mut view = json!({ "id": "a", "title": "A", "entry": "views/a.html" });
        for (key, value) in extra.as_object().unwrap() {
            view[key] = value.clone();
        }
        write_plugin(
            &root,
            capability_manifest(json!({ "views": [view] }), json!(["ui.view"])),
            &[("views/a.html", "<html></html>")],
        );
        root
    };

    let sidebar = write_view("sidebar", json!({ "placement": "sidebar" }));
    assert!(PluginManager::read_manifest(&sidebar).is_ok());
    for scope in ["global", "project", "session"] {
        let root = write_view(
            &format!("scope-{scope}"),
            json!({ "placement": "sidebar", "scope": scope }),
        );
        assert!(PluginManager::read_manifest(&root).is_ok());
    }

    let bad_placement = write_view("bad-placement", json!({ "placement": "composer" }));
    assert!(read_manifest_err(&bad_placement).contains("placement must be"));
    let bad_scope = write_view("bad-scope", json!({ "scope": "window" }));
    assert!(read_manifest_err(&bad_scope).contains("scope must be global, project or session"));
    let sidebar_selection = write_view(
        "sidebar-selection",
        json!({ "placement": "sidebar", "acceptsTranscriptSelection": true }),
    );
    assert!(read_manifest_err(&sidebar_selection)
        .contains("cannot accept transcript selection in the sidebar"));
    let docked_selection = write_view(
        "docked-selection",
        json!({ "placement": "workPanel", "acceptsTranscriptSelection": true }),
    );
    assert!(PluginManager::read_manifest(&docked_selection).is_ok());
}

#[test]
fn view_contributions_validate_layout_and_sidebar_entry() {
    let dir = tempdir().unwrap();
    let write_view = |name: &str, extra: Value| {
        let root = dir.path().join(name);
        let mut view = json!({ "id": "a", "title": "A", "entry": "views/a.html" });
        for (key, value) in extra.as_object().unwrap() {
            view[key] = value.clone();
        }
        write_plugin(
            &root,
            capability_manifest(json!({ "views": [view] }), json!(["ui.view"])),
            &[("views/a.html", "<html></html>")],
        );
        root
    };

    for layout in ["focus", "wideSplit", "split"] {
        let default = write_view(&format!("layout-{layout}"), json!({ "layout": layout }));
        assert!(PluginManager::read_manifest(&default).is_ok());
        let work_panel = write_view(
            &format!("work-panel-{layout}"),
            json!({ "placement": "workPanel", "layout": layout, "sidebarEntry": true }),
        );
        assert!(PluginManager::read_manifest(&work_panel).is_ok());
        let sidebar_layout = write_view(
            &format!("sidebar-layout-{layout}"),
            json!({ "placement": "sidebar", "layout": layout }),
        );
        assert!(read_manifest_err(&sidebar_layout).contains("require workPanel placement"));
    }

    for (name, value) in [
        ("bad-layout", json!("wide")),
        ("typed-layout", json!(true)),
        ("number-layout", json!(1)),
        ("null-layout", json!(null)),
        ("object-layout", json!({})),
    ] {
        let root = write_view(name, json!({ "layout": value }));
        assert!(read_manifest_err(&root).contains("layout must be one of: focus, wideSplit, split"));
    }
    let bad_sidebar_entry = write_view("bad-sidebar-entry", json!({ "sidebarEntry": 1 }));
    assert!(read_manifest_err(&bad_sidebar_entry).contains("sidebarEntry must be a boolean"));
    let sidebar_entry = write_view(
        "sidebar-entry",
        json!({ "placement": "sidebar", "sidebarEntry": false }),
    );
    assert!(read_manifest_err(&sidebar_entry).contains("require workPanel placement"));
}

#[test]
fn view_dock_target_is_sidebar_only_and_a_local_view_id() {
    let dir = tempdir().unwrap();
    let write_views = |name: &str, views: Value| {
        let root = dir.path().join(name);
        write_plugin(
            &root,
            capability_manifest(json!({ "views": views }), json!(["ui.view"])),
            &[
                ("views/a.html", "<html></html>"),
                ("views/side.html", "<html></html>"),
            ],
        );
        root
    };
    let sidebar = |extra: Value| {
        let mut view = json!({
            "id": "side",
            "title": "Side",
            "entry": "views/side.html",
            "placement": "sidebar"
        });
        for (key, value) in extra.as_object().unwrap() {
            view[key] = value.clone();
        }
        view
    };
    let work = json!({ "id": "main", "title": "Main", "entry": "views/a.html" });

    for (name, extra) in [
        ("dock-ok", json!({ "dockTarget": "main" })),
        // The host resolves the target against available views at runtime.
        ("dock-missing", json!({ "dockTarget": "notDeclared" })),
    ] {
        let root = write_views(name, json!([work.clone(), sidebar(extra)]));
        assert!(PluginManager::read_manifest(&root).is_ok());
    }

    let work_panel = write_views(
        "dock-work-panel",
        json!([
            work.clone(),
            sidebar(json!({ "placement": "workPanel", "dockTarget": "main" }))
        ]),
    );
    assert!(read_manifest_err(&work_panel).contains("dockTarget is only supported in the sidebar"));
    let default_placement = write_views(
        "dock-default",
        json!([
            work.clone(),
            {
                "id": "side",
                "title": "Side",
                "entry": "views/side.html",
                "dockTarget": "main"
            }
        ]),
    );
    assert!(read_manifest_err(&default_placement)
        .contains("dockTarget is only supported in the sidebar"));
    for (name, value) in [
        ("dock-empty", json!("")),
        ("dock-bad", json!("1bad")),
        ("dock-slash", json!("other/view")),
        ("dock-cross", json!("pi.other/view")),
        ("dock-null", json!(null)),
        ("dock-number", json!(7)),
    ] {
        let root = write_views(
            name,
            json!([work.clone(), sidebar(json!({ "dockTarget": value }))]),
        );
        assert!(
            read_manifest_err(&root).contains("dockTarget must be a valid view id of this plugin")
        );
    }
    let self_target = write_views(
        "dock-self",
        json!([work.clone(), sidebar(json!({ "dockTarget": "side" }))]),
    );
    assert!(read_manifest_err(&self_target).contains("dockTarget cannot point to itself"));
}

#[test]
fn bundled_plugins_refresh_from_disk_but_keep_user_state() {
    let ship = tempdir().unwrap();
    let plugin_manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.files",
            "name": "Files",
            "version": version,
            "main": "main.js",
            "contributes": {
                "views": [{ "id": "tree", "title": "Files", "entry": "views/tree.html" }]
            },
            "permissions": ["ui.view"],
        })
    };
    let root = ship.path().join("pi.files");
    write_plugin(
        &root,
        plugin_manifest("1.0.0"),
        &[("views/tree.html", "<html></html>")],
    );

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();

    let listed = mgr.get("pi.files").expect("bundled plugin is registered");
    assert_eq!(listed.source, "builtin");
    assert_eq!(listed.version, "1.0.0");
    assert!(listed.enabled, "a bundled plugin is on by default");
    assert!(listed.capabilities.contains(&"views".to_string()));

    // A bundled plugin is part of the app, so it cannot be uninstalled.
    assert!(mgr
        .uninstall("pi.files")
        .unwrap_err()
        .to_string()
        .contains("cannot be uninstalled"),);

    // The user turning it off must survive the next launch, even though the
    // rest of the row is rebuilt from the shipped manifest.
    mgr.set_enabled("pi.files", false).unwrap();
    write_plugin(
        &root,
        plugin_manifest("2.0.0"),
        &[("views/tree.html", "<html></html>")],
    );
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.files").unwrap();
    assert_eq!(after.version, "2.0.0", "an app update refreshes the row");
    assert!(!after.enabled, "the user's choice is not overwritten");

    // A build that stops shipping it leaves no orphan row behind.
    fs::remove_dir_all(&root).unwrap();
    mgr.sync_builtin(Some(ship.path())).unwrap();
    assert!(mgr.get("pi.files").is_none());
}

#[test]
fn bundled_plugin_can_default_to_disabled_without_overwriting_user_state() {
    let ship = tempdir().unwrap();
    let root = ship.path().join("pi.opt-in");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "pi.opt-in",
            "name": "Opt In",
            "version": "1.0.0",
            "main": "main.js",
            "enabledByDefault": false,
            "permissions": ["ui.panel"],
        }),
        &[],
    );

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let listed = mgr.get("pi.opt-in").expect("bundled plugin is registered");
    assert!(!listed.enabled, "opt-in bundled plugins start disabled");
    assert_eq!(listed.status, "disabled");
    assert!(mgr
        .uninstall("pi.opt-in")
        .unwrap_err()
        .to_string()
        .contains("cannot be uninstalled"),);

    mgr.set_enabled("pi.opt-in", true).unwrap();
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.opt-in").unwrap();
    assert!(after.enabled, "an explicit enable survives the next launch");
}

/// The user updates a bundled plugin; the update must outlive the next launch
/// while the plugin stays uninstallable (ADR 0241).
#[test]
fn a_bundled_plugin_keeps_the_update_the_user_installed() {
    let ship = tempdir().unwrap();
    let shipped = ship.path().join("pi.view");
    let shipped_manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.view",
            "name": "View",
            "version": version,
            "main": "main.js",
            "permissions": ["ui.panel"],
        })
    };
    write_plugin(&shipped, shipped_manifest("1.0.0"), &[]);

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    assert!(mgr.get("pi.view").unwrap().bundled);

    let update = data.path().join("package");
    write_plugin(&update, shipped_manifest("1.1.0"), &[]);
    let installed = mgr
        .install_from_path(
            update.to_str().unwrap(),
            InstallOptions {
                source: "marketplace".into(),
                enable: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(installed.plugin.source, "marketplace");
    assert!(
        installed.plugin.bundled,
        "updating does not stop a plugin from being bundled"
    );

    // The next launch reconciles against the shipped 1.0.0 again.
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.view").unwrap();
    assert_eq!(
        after.version, "1.1.0",
        "the user's update is not rolled back"
    );
    assert_eq!(after.source, "marketplace");
    assert!(after.bundled);
    assert_eq!(after.path, installed.plugin.path);

    // Updating is allowed; removing is still not.
    assert!(mgr
        .uninstall("pi.view")
        .unwrap_err()
        .to_string()
        .contains("cannot be uninstalled"));
}

/// The other direction: an app update that ships a newer version than the one
/// the user installed must win, otherwise a stale install would pin the plugin
/// for good.
#[test]
fn a_newer_shipped_version_replaces_an_older_user_install() {
    let ship = tempdir().unwrap();
    let shipped = ship.path().join("pi.view");
    let manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.view",
            "name": "View",
            "version": version,
            "main": "main.js",
            "permissions": ["ui.panel"],
        })
    };
    write_plugin(&shipped, manifest("1.0.0"), &[]);

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();

    let update = data.path().join("package");
    write_plugin(&update, manifest("1.1.0"), &[]);
    mgr.install_from_path(
        update.to_str().unwrap(),
        InstallOptions {
            source: "marketplace".into(),
            enable: true,
            ..Default::default()
        },
    )
    .unwrap();

    // The app update ships 2.0.0.
    fs::remove_dir_all(&shipped).unwrap();
    write_plugin(&shipped, manifest("2.0.0"), &[]);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.view").unwrap();
    assert_eq!(after.version, "2.0.0");
    assert_eq!(after.source, "builtin");
    assert!(after.bundled);
}

/// A build that stops shipping the plugin stops protecting it: the user's
/// install is left alone, and it becomes theirs to remove.
#[test]
fn a_plugin_a_build_stops_shipping_is_no_longer_bundled() {
    let ship = tempdir().unwrap();
    let shipped = ship.path().join("pi.view");
    let manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.view",
            "name": "View",
            "version": version,
            "main": "main.js",
            "permissions": ["ui.panel"],
        })
    };
    write_plugin(&shipped, manifest("1.0.0"), &[]);

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();

    let update = data.path().join("package");
    write_plugin(&update, manifest("1.1.0"), &[]);
    mgr.install_from_path(
        update.to_str().unwrap(),
        InstallOptions {
            source: "marketplace".into(),
            enable: true,
            ..Default::default()
        },
    )
    .unwrap();

    fs::remove_dir_all(&shipped).unwrap();
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.view").expect("the user's install survives");
    assert_eq!(after.version, "1.1.0");
    assert!(
        !after.bundled,
        "a plugin this build does not ship is not advertised as bundled"
    );
    assert!(mgr.uninstall("pi.view").unwrap());
}

#[test]
fn stdio_mcp_commands_may_not_escape_the_plugin() {
    let dir = tempdir().unwrap();
    for (name, command, expected) in [
        ("absolute", "/usr/bin/evil", "absolute"),
        ("traversal", "../evil.js", "traversal"),
        ("shell", "sh -c evil", "executable name"),
    ] {
        let root = dir.path().join(name);
        write_plugin(
            &root,
            capability_manifest(
                json!({ "mcpServers": [{ "id": "s", "transport": "stdio", "command": command }] }),
                json!(["mcp.server.local"]),
            ),
            &[],
        );
        assert!(
            read_manifest_err(&root).contains(expected),
            "command {command} should be rejected"
        );
    }
}

#[test]
fn remote_mcp_urls_accept_non_loopback_http() {
    let dir = tempdir().unwrap();
    let remote = dir.path().join("remote");
    write_plugin(
        &remote,
        capability_manifest(
            json!({ "mcpServers": [{ "id": "s", "transport": "http", "url": "http://example.com/mcp" }] }),
            json!(["mcp.server.remote"]),
        ),
        &[],
    );
    assert!(PluginManager::read_manifest(&remote).is_ok());

    let credentials = dir.path().join("credentials");
    write_plugin(
        &credentials,
        capability_manifest(
            json!({ "mcpServers": [{ "id": "s", "transport": "http", "url": "https://u:p@example.com/mcp" }] }),
            json!(["mcp.server.remote"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&credentials).contains("credentials"));

    let loopback = dir.path().join("loopback");
    write_plugin(
        &loopback,
        capability_manifest(
            json!({ "mcpServers": [{ "id": "s", "transport": "http", "url": "http://127.0.0.1:8931/mcp" }] }),
            json!(["mcp.server.remote"]),
        ),
        &[],
    );
    assert!(PluginManager::read_manifest(&loopback).is_ok());
}

#[test]
fn services_and_bus_declarations_are_checked() {
    let dir = tempdir().unwrap();
    let service = dir.path().join("service");
    write_plugin(
        &service,
        capability_manifest(json!({ "services": [{ "id": "watcher" }] }), json!([])),
        &[],
    );
    assert!(read_manifest_err(&service).contains("background.service permission"));

    let topic = dir.path().join("topic");
    write_plugin(
        &topic,
        capability_manifest(
            json!({ "bus": { "publish": ["notes.*"] } }),
            json!(["bus.publish"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&topic).contains("not a valid topic"));

    let pattern = dir.path().join("pattern");
    write_plugin(
        &pattern,
        capability_manifest(
            json!({ "bus": { "subscribe": ["notes.**.x"] } }),
            json!(["bus.subscribe"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&pattern).contains("not valid"));
}

/// A scope is a user decision about reach, so it has to survive the two
/// things that rewrite a plugin record: a restart and a reinstall.
#[test]
fn a_project_scope_survives_a_reload_and_a_reinstall() {
    // PI_DESKTOP_DATA_DIR is process-wide; hold the same lock the market
    // tests use so two tests cannot point it at each other's directory.
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    unsafe {
        std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
    }

    let source = dir.path().join("src");
    write_plugin(
        &source,
        json!({
            "schemaVersion": 1,
            "id": "demo.scoped",
            "name": "Scoped",
            "version": "0.1.0",
            "main": "main.js",
        }),
        &[],
    );

    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let installed = mgr
        .install_from_path(
            source.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                enable: true,
                ..Default::default()
            },
        )
        .unwrap();
    // Anything installed before scopes existed reads as global, so that is
    // also what a fresh install has to be.
    assert_eq!(installed.plugin.scope.mode, ActivationMode::Global);

    let scoped = mgr
        .set_scope(
            "demo.scoped",
            ActivationScope {
                mode: ActivationMode::Projects,
                projects: vec!["/work/api".into()],
            },
        )
        .unwrap()
        .expect("plugin missing");
    assert_eq!(scoped.scope.projects, vec!["/work/api".to_string()]);

    // Off is a separate switch: it must not consume the project list.
    let disabled = mgr.set_enabled("demo.scoped", false).unwrap().unwrap();
    assert!(!disabled.enabled);
    assert_eq!(disabled.scope.projects, vec!["/work/api".to_string()]);

    let reloaded = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let after = reloaded.get("demo.scoped").expect("plugin missing");
    assert_eq!(after.scope.mode, ActivationMode::Projects);
    assert_eq!(after.scope.projects, vec!["/work/api".to_string()]);

    // Reinstalling over the top is an update, not a reset: widening a
    // project-scoped plugin back to everywhere would hand it reach the user
    // never granted.
    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let again = mgr
        .install_from_path(
            source.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                enable: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(again.plugin.scope.mode, ActivationMode::Projects);
    assert_eq!(again.plugin.scope.projects, vec!["/work/api".to_string()]);

    unsafe {
        std::env::remove_var("PI_DESKTOP_DATA_DIR");
    }
}

/// Build a manager whose catalog is already on disk.
///
/// `PluginManager::new` falls back to a built-in catalog when no catalog exists
/// and materializes its packages under the manager's own data directory. Tests
/// that build fixture catalogs use the same helper, so pre-writing this catalog
/// keeps those tests off the fallback materialization path entirely.
fn offline_manager(dir: &Path) -> PluginManager {
    let catalog_path = dir.join("plugins/market/catalog.json");
    fs::create_dir_all(catalog_path.parent().unwrap()).unwrap();
    fs::write(
        &catalog_path,
        serde_json::to_string(&json!({
            "schemaVersion": 2,
            "providerId": "official",
            "plugins": [],
        }))
        .unwrap(),
    )
    .unwrap();
    PluginManager::new(dir, MarketChannel::Official, None)
}

/// Build a catalog v2 entry with one live and one withdrawn version.
fn v2_entry() -> MarketCatalogEntry {
    MarketCatalogEntry {
        id: "acme.todo".into(),
        name: "Todo".into(),
        description: "Publisher-owned plugin".into(),
        author: "acme".into(),
        publisher_id: Some("acme".into()),
        trust: Some("verified".into()),
        repository: Some("https://github.com/acme/pi-plugin-todo".into()),
        versions: vec![
            MarketVersion {
                version: "1.0.0".into(),
                published_at: "2026-08-01T00:00:00Z".into(),
                shasum: "a".repeat(64),
                url: "acme.todo@1.0.0/acme.todo-1.0.0.piplug".into(),
                size_bytes: 2048,
                permissions: vec!["ui.panel".into()],
                ..Default::default()
            },
            MarketVersion {
                version: "1.1.0".into(),
                published_at: "2026-08-10T00:00:00Z".into(),
                shasum: "b".repeat(64),
                url: "acme.todo@1.1.0/acme.todo-1.1.0.piplug".into(),
                size_bytes: 2048,
                permissions: vec!["ui.panel".into()],
                yanked: true,
                yanked_reason: Some("leaked a token in the bundle".into()),
                ..Default::default()
            },
        ],
        ..Default::default()
    }
}

fn v2_catalog(entry: MarketCatalogEntry) -> MarketCatalogFile {
    MarketCatalogFile {
        schema_version: 2,
        provider_id: "official".into(),
        artifact_base_url: Some(
            "https://github.com/vastsa/pi-plugin-center/releases/download".into(),
        ),
        plugins: vec![entry],
        ..Default::default()
    }
}

#[test]
fn package_downloads_are_restricted_to_distribution_hosts() {
    let catalog = "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/catalog.json";
    // GitHub release entry point and the storage hosts it redirects to.
    for url in [
            "https://github.com/vastsa/pi-plugin-center/releases/download/acme.todo@1.0.0/acme.todo-1.0.0.piplug",
            "https://objects.githubusercontent.com/github-production-release-asset/1",
            "https://release-assets.githubusercontent.com/github-production-release-asset/1",
            "https://codeload.github.com/acme/pi-plugin-todo/zip/refs/tags/v1.0.0",
            "https://cnb.cool/aixk/pi-plugin-center/-/releases/download/x.piplug",
        ] {
            package_host_allowed(url, catalog).unwrap_or_else(|e| panic!("{url}: {e}"));
        }

    // A publisher-supplied URL cannot send the request anywhere else, and a
    // near-miss domain must not satisfy the suffix rule.
    for url in [
        "https://evil.test/acme.todo-1.0.0.piplug",
        "https://notgithub.com/x.piplug",
        "https://github.com.evil.test/x.piplug",
        "https://cnb.cool.evil.test/x.piplug",
    ] {
        let err = package_host_allowed(url, catalog).unwrap_err().to_string();
        assert!(err.contains("PLUGIN_MARKET_UNTRUSTED_HOST"), "{url}: {err}");
    }
}

#[test]
fn a_private_catalog_is_trusted_only_for_its_own_host() {
    let catalog = "https://plugins.company.local/catalog.json";
    package_host_allowed("https://plugins.company.local/a.piplug", catalog).unwrap();
    assert!(package_host_allowed("https://other.company.local/a.piplug", catalog).is_err());
}

#[test]
fn package_urls_reject_credentials_and_plain_http() {
    let catalog = "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/catalog.json";
    let err = package_host_allowed("https://user:pass@github.com/a.piplug", catalog)
        .unwrap_err()
        .to_string();
    assert!(err.contains("must not embed credentials"), "{err}");

    assert!(package_host_allowed("http://github.com/a.piplug", catalog).is_err());
    // A loopback development catalog stays usable.
    package_host_allowed(
        "http://127.0.0.1:8080/a.piplug",
        "http://127.0.0.1:8080/catalog.json",
    )
    .unwrap();
}

#[test]
fn relative_package_urls_resolve_against_the_declared_artifact_base() {
    let catalog = "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/catalog.json";
    // v2: the declared base wins, so a release asset is reachable even
    // though it does not live under the catalog directory.
    assert_eq!(
            PluginManager::resolve_package_url(
                catalog,
                Some("https://github.com/vastsa/pi-plugin-center/releases/download"),
                "acme.todo@1.0.0/acme.todo-1.0.0.piplug",
            ),
            "https://github.com/vastsa/pi-plugin-center/releases/download/acme.todo@1.0.0/acme.todo-1.0.0.piplug"
        );
    // v1: no declared base, so the catalog directory still anchors it.
    assert_eq!(
        PluginManager::resolve_package_url(catalog, None, "packages/x.piplug"),
        "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/packages/x.piplug"
    );
    // An absolute URL is passed through for the host allowlist to judge.
    assert_eq!(
        PluginManager::resolve_package_url(
            catalog,
            Some("https://base.test/"),
            "https://cnb.cool/x.piplug"
        ),
        "https://cnb.cool/x.piplug"
    );
}

/// The official platform can return package URLs on approved GitHub and CNB
/// hosts. The catalog's declared base keeps each package on its own host.
#[test]
fn official_catalog_package_bases_resolve_to_approved_mirror_hosts() {
    let relative = "packages/acme.todo-1.0.0.piplug";

    let github = PluginManager::resolve_package_url(
        OFFICIAL_CHANNEL_CATALOG_URL,
        Some("https://raw.githubusercontent.com/AIUO-Net/pi-desktop-plugins/main"),
        relative,
    );
    assert_eq!(
        github,
        "https://raw.githubusercontent.com/AIUO-Net/pi-desktop-plugins/main/packages/acme.todo-1.0.0.piplug"
    );

    let mirror = PluginManager::resolve_package_url(
        OFFICIAL_CHANNEL_CATALOG_URL,
        Some("https://cnb.cool/aixk/pi-desktop-plugins/-/git/raw/main"),
        relative,
    );
    assert_eq!(
        mirror,
        "https://cnb.cool/aixk/pi-desktop-plugins/-/git/raw/main/packages/acme.todo-1.0.0.piplug"
    );

    // Both package hosts are accepted while the catalog stays official.
    package_host_allowed(&github, OFFICIAL_CHANNEL_CATALOG_URL).unwrap();
    package_host_allowed(&mirror, OFFICIAL_CHANNEL_CATALOG_URL).unwrap();
    assert!(github.starts_with("https://raw.githubusercontent.com/AIUO-Net/"));
    assert!(mirror.starts_with("https://cnb.cool/"));
}

#[test]
fn a_yanked_version_is_never_offered_or_installed() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let mgr = offline_manager(dir.path());
        let entry = v2_entry();

        // 1.1.0 is newer but withdrawn, so the offered version is 1.0.0.
        assert_eq!(
            latest_market_version(&entry.versions)
                .expect("live version")
                .version,
            "1.0.0"
        );
        let summary = mgr.to_market_summary(&entry);
        assert_eq!(summary.latest_version, "1.0.0");

        // An explicit pick of the withdrawn version is refused with its reason.
        let catalog = v2_catalog(entry);
        let err = mgr
            .market_download_info_from_catalog(&catalog, "acme.todo", Some("1.1.0"))
            .unwrap_err()
            .to_string();
        assert!(err.contains("PLUGIN_MARKET_YANKED"), "{err}");
        assert!(err.contains("leaked a token"), "{err}");

        // The live version still resolves, carrying its source pin.
        let info = mgr
            .market_download_info_from_catalog(&catalog, "acme.todo", None)
            .unwrap();
        assert_eq!(info.version, "1.0.0");
        assert_eq!(info.publisher_id.as_deref(), Some("acme"));
    });
}

#[test]
fn a_version_requiring_a_newer_host_is_not_installable() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let mgr = offline_manager(dir.path());
        let mut entry = v2_entry();
        entry.versions.retain(|v| !v.yanked);
        entry.versions[0].min_pi_desktop = Some("999.0.0".into());

        assert!(!mgr.to_market_summary(&entry).installable);
        let catalog = v2_catalog(entry.clone());
        let err = mgr
            .market_download_info_from_catalog(&catalog, "acme.todo", None)
            .unwrap_err()
            .to_string();
        assert!(err.contains("PLUGIN_HOST_TOO_OLD"), "{err}");

        // A range expression is not a version bound this host can evaluate,
        // and an unreadable bound must not make a plugin uninstallable.
        entry.versions[0].min_pi_desktop = Some(">=0.2.0".into());
        assert!(mgr.to_market_summary(&entry).installable);
    });
}

#[test]
fn a_package_url_off_the_allowlist_is_not_offered_for_install() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let mgr = offline_manager(dir.path());
        let mut entry = v2_entry();
        entry.versions.retain(|v| !v.yanked);
        entry.versions[0].url = "https://evil.test/acme.todo-1.0.0.piplug".into();
        assert!(!mgr.to_market_summary(&entry).installable);
    });
}

#[test]
fn verified_trust_is_honoured_only_from_the_official_source() {
    let _guard = lock_market_env();
    let dir = tempdir().unwrap();

    // A catalog already on disk keeps manager construction offline. It is
    // written literally rather than from the built-in catalog: keeping this
    // test's snapshot self-contained avoids exercising package materialization.
    // Safety: test-only process env mutation, serialized by the market lock.
    unsafe {
        std::env::set_var("PI_DESKTOP_PLUGIN_MARKET_URL", OFFICIAL_CHANNEL_CATALOG_URL);
    }
    let official = offline_manager(dir.path());
    assert_eq!(official.resolve_trust(&v2_entry()), "verified");

    // A non-official development override cannot promote itself past community.
    unsafe {
        std::env::set_var(
            "PI_DESKTOP_PLUGIN_MARKET_URL",
            "https://plugins.company.local/catalog.json",
        );
    }
    let custom = offline_manager(dir.path());
    assert_eq!(custom.resolve_trust(&v2_entry()), "community");

    // An unrecognised tier is not trusted, and a v1 entry keeps its meaning.
    let mut odd = v2_entry();
    odd.trust = Some("platinum".into());
    assert_eq!(custom.resolve_trust(&odd), "unknown");
    let mut v1 = v2_entry();
    v1.trust = None;
    v1.verified = false;
    assert_eq!(custom.resolve_trust(&v1), "community");

    unsafe {
        std::env::remove_var("PI_DESKTOP_PLUGIN_MARKET_URL");
    }
}

#[test]
fn global_shortcuts_require_permission_and_a_declared_command() {
    let dir = tempdir().unwrap();
    let commands = || json!([{ "id": "voice.pushToTalk", "title": "Push to talk" }]);

    // Accepted, and the contribution survives parsing.
    let ok = dir.path().join("ok");
    write_plugin(
        &ok,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{
                    "id": "voice.pushToTalk",
                    "command": "voice.pushToTalk",
                    "default": "Alt+Space"
                }]
            }),
            json!(["keyboard.globalShortcut"]),
        ),
        &[],
    );
    let manifest = PluginManager::read_manifest(&ok).unwrap();
    let contributes = manifest.contributes.as_ref().expect("contributes parsed");
    assert_eq!(
        contributes["globalShortcuts"],
        json!([{
            "id": "voice.pushToTalk",
            "command": "voice.pushToTalk",
            "default": "Alt+Space"
        }])
    );

    // A shortcut declared without the permission would register silently.
    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{ "id": "voice.pushToTalk", "command": "voice.pushToTalk" }]
            }),
            json!([]),
        ),
        &[],
    );
    assert!(read_manifest_err(&no_perm)
        .contains("global shortcuts require the keyboard.globalShortcut permission"));

    // A shortcut may only reach a command this plugin declares.
    let undeclared = dir.path().join("undeclared");
    write_plugin(
        &undeclared,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{ "id": "voice.pushToTalk", "command": "voice.other" }]
            }),
            json!(["keyboard.globalShortcut"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&undeclared).contains("references an undeclared command"));
}

#[test]
fn global_shortcut_entries_are_validated() {
    let dir = tempdir().unwrap();
    let commands = || json!([{ "id": "voice.pushToTalk", "title": "Push to talk" }]);
    let grant = || json!(["keyboard.globalShortcut"]);

    let duplicate = dir.path().join("duplicate");
    write_plugin(
        &duplicate,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [
                    { "id": "voice.pushToTalk", "command": "voice.pushToTalk" },
                    { "id": "voice.pushToTalk", "command": "voice.pushToTalk" }
                ]
            }),
            grant(),
        ),
        &[],
    );
    assert!(read_manifest_err(&duplicate).contains("duplicate global shortcut id voice.pushToTalk"));

    let bad_id = dir.path().join("bad-id");
    write_plugin(
        &bad_id,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{ "id": "voice push", "command": "voice.pushToTalk" }]
            }),
            grant(),
        ),
        &[],
    );
    assert!(read_manifest_err(&bad_id).contains("global shortcut id is missing or invalid"));

    let bad_default = dir.path().join("bad-default");
    for (name, default) in [("text", json!("Ctrl+")), ("number", json!(42))] {
        let root = bad_default.join(name);
        write_plugin(
            &root,
            capability_manifest(
                json!({
                    "commands": commands(),
                    "globalShortcuts": [{
                        "id": "voice.pushToTalk",
                        "command": "voice.pushToTalk",
                        "default": default
                    }]
                }),
                grant(),
            ),
            &[],
        );
        assert!(read_manifest_err(&root)
            .contains("global shortcut voice.pushToTalk has an invalid default"));
    }

    let too_many = dir.path().join("too-many");
    write_plugin(
        &too_many,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": (0..9)
                    .map(|index| json!({ "id": format!("voice.slot{index}"), "command": "voice.pushToTalk" }))
                    .collect::<Vec<_>>()
            }),
            grant(),
        ),
        &[],
    );
    assert!(read_manifest_err(&too_many)
        .contains("contributes.globalShortcuts allows at most 8 entries"));

    let not_an_object = dir.path().join("not-an-object");
    write_plugin(
        &not_an_object,
        capability_manifest(json!({ "globalShortcuts": ["voice.pushToTalk"] }), grant()),
        &[],
    );
    assert!(read_manifest_err(&not_an_object)
        .contains("contributes.globalShortcuts entry must be an object"));
}

#[test]
fn launcher_triggers_are_accepted_and_preserved() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("launcher-triggers");
    let triggers = json!([
        {
            "id": "calculator",
            "pattern": "^[0-9+\\-*/(). ]+$",
            "title": { "en": "Calculator", "zh-CN": "计算器" }
        },
        {
            "id": "kilometres",
            "pattern": "^\\d+\\s*km$",
            "flags": "iu",
            "title": "Kilometres"
        },
        { "id": "handles", "pattern": "^@\\w+$" }
    ]);
    write_plugin(
        &root,
        capability_manifest(json!({ "launcherTriggers": triggers }), json!(["ui.panel"])),
        &[],
    );
    let manifest = PluginManager::read_manifest(&root).unwrap();
    let contributes = manifest.contributes.as_ref().expect("contributes parsed");
    assert_eq!(contributes["launcherTriggers"], triggers);

    // An empty list activates nothing, so it needs no permission.
    let empty = dir.path().join("launcher-triggers-empty");
    write_plugin(
        &empty,
        capability_manifest(json!({ "launcherTriggers": [] }), json!([])),
        &[],
    );
    PluginManager::read_manifest(&empty).unwrap();
}

#[test]
fn launcher_triggers_require_the_ui_panel_permission() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("launcher-triggers-no-permission");
    write_plugin(
        &root,
        capability_manifest(
            json!({ "launcherTriggers": [{ "id": "calc", "pattern": "^\\d+$" }] }),
            json!(["ui.view"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&root).contains("launcher triggers require the ui.panel permission"));
}

#[test]
fn launcher_trigger_patterns_are_rejected_when_unsafe() {
    let dir = tempdir().unwrap();
    let cases: Vec<(&str, String)> = vec![
        ("nested-quantifier", "(a+)+".to_string()),
        ("nested-wildcard", "(.*)*".to_string()),
        ("ambiguous-alternation", "(a|a)+".to_string()),
        ("unbalanced-parens", "^(\\d+".to_string()),
        ("unbalanced-brackets", "^[0-9+$".to_string()),
        ("empty", "   ".to_string()),
        ("over-long", format!("^{}$", "9".repeat(200))),
    ];
    for (name, pattern) in cases {
        let root = dir.path().join(name);
        write_plugin(
            &root,
            capability_manifest(
                json!({ "launcherTriggers": [{ "id": "calc", "pattern": pattern }] }),
                json!(["ui.panel"]),
            ),
            &[],
        );
        let error = read_manifest_err(&root);
        assert!(
            error.contains("launcher trigger calc pattern"),
            "{name} should be rejected, got: {error}"
        );
    }
}

#[test]
fn launcher_trigger_ids_and_flags_are_validated() {
    let dir = tempdir().unwrap();

    let duplicate = dir.path().join("launcher-triggers-duplicate");
    write_plugin(
        &duplicate,
        capability_manifest(
            json!({
                "launcherTriggers": [
                    { "id": "calc", "pattern": "^\\d+$" },
                    { "id": "calc", "pattern": "^[0-9]+$" }
                ]
            }),
            json!(["ui.panel"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&duplicate).contains("duplicate launcher trigger id calc"));

    let bad_id = dir.path().join("launcher-triggers-bad-id");
    write_plugin(
        &bad_id,
        capability_manifest(
            json!({ "launcherTriggers": [{ "id": "1calc", "pattern": "^\\d+$" }] }),
            json!(["ui.panel"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&bad_id).contains("launcher trigger id is missing or invalid"));

    for (name, flags) in [
        ("unknown", json!("x")),
        ("duplicate", json!("ii")),
        ("too-many", json!("ismuu")),
        ("not-a-string", json!(42)),
    ] {
        let root = dir.path().join(format!("launcher-triggers-flags-{name}"));
        write_plugin(
            &root,
            capability_manifest(
                json!({ "launcherTriggers": [{ "id": "calc", "pattern": "^\\d+$", "flags": flags }] }),
                json!(["ui.panel"]),
            ),
            &[],
        );
        let error = read_manifest_err(&root);
        assert!(
            error.contains("launcher trigger calc flags is invalid"),
            "{name} flags should be rejected, got: {error}"
        );
    }
}

#[test]
fn launcher_trigger_entries_are_capped_and_must_be_an_array() {
    let dir = tempdir().unwrap();

    let too_many = dir.path().join("launcher-triggers-too-many");
    write_plugin(
        &too_many,
        capability_manifest(
            json!({
                "launcherTriggers": (0..9)
                    .map(|index| json!({ "id": format!("slot{index}"), "pattern": "^\\d+$" }))
                    .collect::<Vec<_>>()
            }),
            json!(["ui.panel"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&too_many)
        .contains("contributes.launcherTriggers allows at most 8 entries"));

    let not_an_array = dir.path().join("launcher-triggers-not-an-array");
    write_plugin(
        &not_an_array,
        capability_manifest(json!({ "launcherTriggers": "^\\d+$" }), json!(["ui.panel"])),
        &[],
    );
    assert!(
        read_manifest_err(&not_an_array).contains("contributes.launcherTriggers must be an array")
    );

    let not_an_object = dir.path().join("launcher-triggers-not-an-object");
    write_plugin(
        &not_an_object,
        capability_manifest(json!({ "launcherTriggers": ["calc"] }), json!(["ui.panel"])),
        &[],
    );
    assert!(read_manifest_err(&not_an_object)
        .contains("contributes.launcherTriggers entry must be an object"));
}

#[test]
fn collaboration_sidebar_is_a_data_free_opt_in() {
    let dir = tempdir().unwrap();
    for value in [
        json!(true),
        json!(false),
        Value::Null,
        json!({"renderer": "custom"}),
    ] {
        let valid = value == json!(true);
        write_plugin(
            dir.path(),
            capability_manifest(json!({"sessionCollaborationSidebar": value}), json!([])),
            &[],
        );
        assert_eq!(PluginManager::read_manifest(dir.path()).is_ok(), valid);
    }
}

#[test]
fn composer_transforms_require_permission_and_localized_titles() {
    let dir = tempdir().unwrap();
    let transform = json!({
        "id": "enhance",
        "title": { "en": "Enhance prompt", "zh-CN": "增强提示词" },
        "undoTitle": { "en": "Undo enhancement", "zh-CN": "撤销增强" }
    });

    let valid = dir.path().join("valid");
    write_plugin(
        &valid,
        capability_manifest(
            json!({ "composerTransforms": [transform.clone()] }),
            json!(["composer.transform"]),
        ),
        &[],
    );
    let manifest = PluginManager::read_manifest(&valid).unwrap();
    assert!(derive_capabilities(&manifest).contains(&"composerTransform".to_string()));

    let no_permission = dir.path().join("no-permission");
    write_plugin(
        &no_permission,
        capability_manifest(
            json!({ "composerTransforms": [transform.clone()] }),
            json!([]),
        ),
        &[],
    );
    assert!(read_manifest_err(&no_permission)
        .contains("composer transforms require the composer.transform permission"));

    let malformed = dir.path().join("malformed");
    write_plugin(
        &malformed,
        capability_manifest(
            json!({ "composerTransforms": [{ "id": "enhance", "title": { "en": "Only English" } }] }),
            json!(["composer.transform"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&malformed).contains("has an invalid title"));
}

#[test]
fn model_context_contribution_requires_true_and_permission() {
    let dir = tempdir().unwrap();
    let valid = dir.path().join("valid");
    write_plugin(
        &valid,
        capability_manifest(
            json!({ "modelContext": true }),
            json!(["agent.modelContext"]),
        ),
        &[],
    );
    assert!(PluginManager::read_manifest(&valid).is_ok());

    let denied = dir.path().join("denied");
    write_plugin(
        &denied,
        capability_manifest(json!({ "modelContext": true }), json!(["session.observe"])),
        &[],
    );
    assert!(read_manifest_err(&denied)
        .contains("model context require the agent.modelContext permission"));

    let invalid = dir.path().join("invalid");
    write_plugin(
        &invalid,
        capability_manifest(
            json!({ "modelContext": false }),
            json!(["agent.modelContext"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&invalid).contains("contributes.modelContext must be true"));
}

#[test]
fn plugin_rows_read_the_i18n_block_for_the_active_locale() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.todo",
            "name": "小清新待办",
            "version": "0.1.0",
            "description": "作者原话",
            "main": "main.js",
            "i18n": {
                "en": { "name": "Todo List", "description": "A calm todo list" },
                "zh-CN": { "name": "小清新待办", "description": "轻盈的待办清单" }
            }
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("en");
    let row = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert_eq!(row.name, "Todo List");
    assert_eq!(row.description.as_deref(), Some("A calm todo list"));

    // Every reader resolves the same way: `list()` and `get()` are what the
    // Extensions page and the plugin launcher actually draw.
    mgr.set_locale("zh-CN");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "小清新待办");
    let listed = mgr
        .list()
        .into_iter()
        .find(|candidate| candidate.id == "acme.todo")
        .expect("row missing from the list");
    assert_eq!(listed.description.as_deref(), Some("轻盈的待办清单"));

    // `zh-Hans` is Simplified Chinese. `zh-TW` is not part of the plugin
    // contract, so it reads English rather than half a translation (ADR 0182).
    mgr.set_locale("zh-Hans");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "小清新待办");
    mgr.set_locale("zh-TW");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "Todo List");
    mgr.set_locale("de");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "Todo List");
}

#[test]
fn a_partial_translation_falls_back_per_field() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.partial",
            "name": "Author name",
            "version": "0.1.0",
            "description": "Author description",
            "main": "main.js",
            "i18n": { "en": { "name": "English name", "description": "   " } }
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("en");
    let row = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert_eq!(row.name, "English name");
    // A blank translation must not blank out a usable author description.
    assert_eq!(row.description.as_deref(), Some("Author description"));

    // A locale with no entry at all falls back to English, not to nothing.
    mgr.set_locale("fr");
    assert_eq!(mgr.get("acme.partial").unwrap().name, "English name");
}

#[test]
fn a_plugin_without_an_i18n_block_keeps_the_authors_strings() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.plain",
            "name": "Plain",
            "version": "0.1.0",
            "description": "Plain description",
            "main": "main.js"
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("zh-CN");
    let row = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert_eq!(row.name, "Plain");
    assert_eq!(row.description.as_deref(), Some("Plain description"));
}

#[test]
fn the_registry_never_persists_the_i18n_block() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.stored",
            "name": "Stored",
            "version": "0.1.0",
            "main": "main.js",
            "i18n": { "en": { "name": "Stored" }, "zh-CN": { "name": "已存" } }
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("zh-CN");
    mgr.load_dev(root.to_str().unwrap()).unwrap();

    // The registry keeps the author's own language; only reads are localized,
    // so switching language never rewrites persisted rows.
    let raw = fs::read_to_string(mgr.registry_path()).unwrap();
    assert!(!raw.contains("\"i18n\""), "registry persisted i18n: {raw}");
    assert!(raw.contains("Stored"));

    // A restart re-reads each manifest, so rows are localized again without
    // the registry having carried anything.
    let mut reloaded = PluginManager::new(dir.path(), MarketChannel::Official, None);
    reloaded.set_locale("zh-CN");
    assert_eq!(reloaded.get("acme.stored").unwrap().name, "已存");
}

#[test]
fn market_cards_and_details_read_the_catalog_i18n_block() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let mut mgr = offline_manager(dir.path());
    let mut entry = v2_entry();
    entry.safety_notes = Some("Reads nothing else".into());
    entry.i18n = Some(
        [
            (
                "en".to_string(),
                PluginDisplayI18n {
                    name: Some("Todo".into()),
                    description: Some("Publisher-owned plugin".into()),
                    safety_notes: Some("Reads nothing else".into()),
                },
            ),
            (
                "zh-CN".to_string(),
                PluginDisplayI18n {
                    name: Some("待办".into()),
                    description: Some("发布者自有的插件".into()),
                    safety_notes: Some("不读取其他内容".into()),
                },
            ),
        ]
        .into_iter()
        .collect(),
    );
    fs::write(
        mgr.catalog_path(),
        serde_json::to_string(&v2_catalog(entry)).unwrap(),
    )
    .unwrap();

    mgr.set_locale("zh-CN");
    let card = mgr.market_search(None, None).unwrap().remove(0);
    assert_eq!(card.name, "待办");
    assert_eq!(card.description, "发布者自有的插件");
    assert_eq!(
        mgr.market_get("acme.todo").unwrap().safety_notes.as_deref(),
        Some("不读取其他内容")
    );
    // Search matches either language: the card is drawn in one of them, and a
    // user typing the other must still find it.
    assert_eq!(
        mgr.market_search(Some("Publisher-owned"), None)
            .unwrap()
            .len(),
        1
    );

    mgr.set_locale("en");
    let card = mgr.market_search(None, None).unwrap().remove(0);
    assert_eq!(card.name, "Todo");
    assert_eq!(card.description, "Publisher-owned plugin");
    assert_eq!(
        mgr.market_get("acme.todo").unwrap().safety_notes.as_deref(),
        Some("Reads nothing else")
    );
}

/// An install reports the phases it passes through, and a user who cancels
/// stops it before anything is written.
#[test]
fn an_install_reports_progress_and_honours_a_cancel() {
    #[derive(Default)]
    struct InstallLog {
        phases: Vec<&'static str>,
        bytes: Vec<(u64, u64)>,
        errors: Vec<String>,
    }

    impl InstallObserver for InstallLog {
        fn progress(&mut self, event: InstallProgress) {
            self.phases.push(event.phase.as_str());
            if event.received_bytes > 0 {
                self.bytes.push((event.received_bytes, event.total_bytes));
            }
            if let Some(error) = event.error {
                self.errors.push(error);
            }
        }
    }

    struct CancelAfterFirstReport {
        seen: usize,
    }

    impl InstallObserver for CancelAfterFirstReport {
        fn progress(&mut self, _event: InstallProgress) {
            self.seen += 1;
        }

        fn stop_reason(&self) -> Option<InstallStop> {
            (self.seen > 0).then_some(InstallStop::Cancelled)
        }
    }

    with_local_market(|| {
        let dir = tempdir().unwrap();
        // The manager's directory owns its packages, even when another host
        // or test changes the process-wide default directory.
        let other = tempdir().unwrap();
        unsafe {
            std::env::set_var("PI_DESKTOP_DATA_DIR", other.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let catalog: MarketCatalogFile =
            serde_json::from_str(&fs::read_to_string(mgr.catalog_path()).unwrap()).unwrap();
        for plugin in &catalog.plugins {
            for version in &plugin.versions {
                let local = version.url.strip_prefix("file://").unwrap();
                assert!(Path::new(local).starts_with(dir.path()));
            }
        }

        let mut log = InstallLog::default();
        let installed = mgr
            .install_from_market_observed("demo.workspace-notes", None, true, false, None, &mut log)
            .expect("the fixture package installs");
        assert_eq!(installed.plugin.id, "demo.workspace-notes");
        // The fixture catalog serves a local package, so resolution is skipped
        // and the phases are the ones a download has: bytes, verify, install.
        for phase in ["download", "verify", "install"] {
            assert!(
                log.phases.contains(&phase),
                "{phase} missing from {:?}",
                log.phases
            );
        }
        assert!(
            log.bytes
                .iter()
                .any(|(received, total)| *received > 0 && *total >= *received),
            "bytes were reported against the announced size: {:?}",
            log.bytes
        );
        assert!(log.errors.is_empty(), "{:?}", log.errors);

        // A cancel that arrives while the bytes arrive stops the install before
        // it is verified, written or registered.
        let mut cancelling = CancelAfterFirstReport { seen: 0 };
        let error = mgr
            .install_from_market_observed("demo.hello", None, true, false, None, &mut cancelling)
            .unwrap_err()
            .to_string();
        assert!(error.contains("PLUGIN_CANCELLED"), "{error}");
    });
}

#[test]
fn plugin_ui_meta_parses_the_floating_widget_placement() {
    let widget: PluginUiMeta = serde_json::from_value(json!({
        "panel": "renderer/index.html",
        "width": 200,
        "height": 200,
        "shape": "widget",
        "alwaysOnTop": true,
        "resizable": false
    }))
    .unwrap();
    assert_eq!(widget.shape.as_deref(), Some("widget"));
    assert_eq!(widget.always_on_top, Some(true));
    assert_eq!(widget.resizable, Some(false));

    // A manifest that never heard of widgets keeps deserializing untouched, and
    // the camelCase keys stay the wire contract.
    let panel: PluginUiMeta =
        serde_json::from_value(json!({ "panel": "renderer/index.html" })).unwrap();
    assert!(panel.shape.is_none());
    assert!(panel.always_on_top.is_none());
    assert!(panel.resizable.is_none());
}

fn write_id_plugin(root: &Path, id: &str, marker: &str) {
    fs::create_dir_all(root).unwrap();
    fs::write(
        root.join("manifest.json"),
        json!({ "schemaVersion": 1, "id": id, "name": marker, "version": "1.0.0", "main": "main.js" })
            .to_string(),
    )
    .unwrap();
    fs::write(root.join("main.js"), format!("// {marker}\n")).unwrap();
}

fn local_install(source: &str) -> InstallOptions {
    InstallOptions {
        source: source.into(),
        enable: true,
        marketplace: None,
        expected_shasum: None,
        auto_update: false,
        granted_permissions: None,
    }
}

#[test]
fn an_id_differing_only_in_case_cannot_take_over_an_installed_plugin() {
    let dir = tempdir().unwrap();
    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let first = dir.path().join("src-first");
    write_id_plugin(&first, "e2e.foo", "first");
    mgr.install_from_path(first.to_str().unwrap(), local_install("installed"))
        .unwrap();
    let installed_main = mgr.installed_dir("e2e.foo").join("main.js");
    fs::write(mgr.data_dir_for("e2e.foo").join("owner.txt"), "first data").unwrap();

    let second = dir.path().join("src-second");
    write_id_plugin(&second, "e2e.Foo", "second");
    let install = mgr
        .install_from_path(second.to_str().unwrap(), local_install("installed"))
        .unwrap_err();
    let dev = mgr.load_dev(second.to_str().unwrap()).unwrap_err();
    for error in [install, dev] {
        assert_eq!(
            error.to_string(),
            "PLUGIN_INVALID: id e2e.Foo differs from installed plugin e2e.foo only in letter case"
        );
    }

    assert_eq!(fs::read_to_string(installed_main).unwrap(), "// first\n");
    assert_eq!(
        fs::read_to_string(mgr.data_dir_for("e2e.foo").join("owner.txt")).unwrap(),
        "first data"
    );
    let ids: Vec<_> = mgr
        .list()
        .into_iter()
        .map(|plugin| plugin.id)
        .filter(|id| id.starts_with("e2e."))
        .collect();
    assert_eq!(ids, ["e2e.foo"]);

    // Reinstalling the same id is still an ordinary upgrade.
    mgr.install_from_path(first.to_str().unwrap(), local_install("installed"))
        .unwrap();
}

#[test]
fn a_valid_id_cannot_take_over_a_legacy_plugin_stored_under_its_sanitized_name() {
    let dir = tempdir().unwrap();
    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let first = dir.path().join("src-first");
    write_id_plugin(&first, "e2e.foo_bar", "first");
    mgr.install_from_path(first.to_str().unwrap(), local_install("installed"))
        .unwrap();
    let installed_main = mgr.installed_dir("e2e.foo_bar").join("main.js");
    let owner_file = mgr.data_dir_for("e2e.foo_bar").join("owner.txt");
    fs::write(&owner_file, "legacy data").unwrap();

    // Rewrite the state into what an older build persisted for the id
    // `e2e.foo!bar`: the row and installed manifest keep the raw id, the
    // directories carry its sanitized name.
    let registry_path = dir.path().join("plugins/registry.json");
    let registry = fs::read_to_string(&registry_path)
        .unwrap()
        .replace("\"e2e.foo_bar\"", "\"e2e.foo!bar\"");
    fs::write(&registry_path, &registry).unwrap();
    let manifest_path = mgr.installed_dir("e2e.foo_bar").join("manifest.json");
    let manifest = fs::read_to_string(&manifest_path)
        .unwrap()
        .replace("\"e2e.foo_bar\"", "\"e2e.foo!bar\"");
    fs::write(&manifest_path, manifest).unwrap();

    // Restart on the new build.
    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let ids = |mgr: &PluginManager| -> Vec<String> {
        mgr.list()
            .into_iter()
            .map(|plugin| plugin.id)
            .filter(|id| id.starts_with("e2e."))
            .collect()
    };
    assert_eq!(ids(&mgr), ["e2e.foo!bar"]);
    // Startup reconciles bundled rows (including timestamps). The rejected
    // installs must not change any byte of the post-restart registry.
    let after_restart = fs::read_to_string(&registry_path).unwrap();
    let legacy = |text: &str| {
        serde_json::from_str::<Vec<serde_json::Value>>(text)
            .unwrap()
            .into_iter()
            .find(|row| row["id"] == "e2e.foo!bar")
            .unwrap()
    };
    assert_eq!(legacy(&registry), legacy(&after_restart));

    for alias in ["e2e.foo_bar", "e2e.Foo_Bar"] {
        let second = dir.path().join(format!("src-{alias}"));
        write_id_plugin(&second, alias, "second");
        let install = mgr
            .install_from_path(second.to_str().unwrap(), local_install("installed"))
            .unwrap_err();
        let dev = mgr.load_dev(second.to_str().unwrap()).unwrap_err();
        for error in [install, dev] {
            assert_eq!(
                error.to_string(),
                format!("PLUGIN_INVALID: id {alias} would share storage with installed plugin e2e.foo!bar")
            );
        }
    }

    assert_eq!(fs::read_to_string(installed_main).unwrap(), "// first\n");
    assert_eq!(fs::read_to_string(owner_file).unwrap(), "legacy data");
    assert_eq!(fs::read_to_string(&registry_path).unwrap(), after_restart);
    assert_eq!(ids(&mgr), ["e2e.foo!bar"]);
}

/// What the detail sheet reads comes from the catalog document, and the
/// document is camelCase. The parser used to accept snake_case only, so a
/// published readme, safety notes and publisher were recorded as null and the
/// sheet showed none of them.
#[test]
fn detail_carries_readme_safety_notes_and_publisher() {
    let _guard = lock_market_env();
    let dir = tempdir().unwrap();
    let catalog_path = dir.path().join("catalog.json");
    let catalog = r##"{
        "schemaVersion": 2,
        "providerId": "official",
        "catalogId": "pi-plugin-center",
        "plugins": [{
            "id": "pi.rich", "name": "Rich", "description": "has metadata", "author": "Rich Author",
            "publisherId": "tioit-wang",
            "readmeMarkdown": "# Rich\n\nA readme the sheet should render.",
            "safetyNotes": "Reads nothing outside its own folder.",
            "categories": ["themes"],
            "versions": [{
                "version": "1.0.0", "publishedAt": "2026-01-01T00:00:00Z",
                "shasum": "abababababababababababababababababababababababababababababababab",
                "url": "packages/pi.rich-1.0.0.piplug", "sizeBytes": 12,
                "permissions": [], "minPiDesktop": ">=0.2.0"
            }]
        }]
    }"##;
    fs::write(&catalog_path, catalog).unwrap();
    // Safety: test-only process env mutation, serialized by the market lock.
    unsafe {
        std::env::set_var(
            "PI_DESKTOP_PLUGIN_MARKET_URL",
            format!("file://{}", catalog_path.to_string_lossy()),
        );
        std::env::set_var("PI_DESKTOP_DATA_DIR", dir.path());
    }

    let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let detail = mgr.market_get("pi.rich").unwrap();
    unsafe {
        std::env::remove_var("PI_DESKTOP_PLUGIN_MARKET_URL");
        std::env::remove_var("PI_DESKTOP_DATA_DIR");
    }

    assert_eq!(
        detail.readme_markdown.as_deref(),
        Some("# Rich\n\nA readme the sheet should render.")
    );
    assert_eq!(
        detail.safety_notes.as_deref(),
        Some("Reads nothing outside its own folder.")
    );
    assert_eq!(detail.summary.publisher_id.as_deref(), Some("tioit-wang"));
}

fn write_expert_plugin(root: &Path, permissions: serde_json::Value, experts: serde_json::Value) {
    fs::create_dir_all(root).unwrap();
    fs::write(root.join("main.js"), "export function onLoad() {}\n").unwrap();
    let manifest = json!({
        "schemaVersion": 1,
        "id": "acme.experts",
        "name": "Acme Experts",
        "version": "1.0.0",
        "main": "main.js",
        "permissions": permissions,
        "contributes": {
            "experts": experts
        }
    });
    fs::write(root.join("manifest.json"), manifest.to_string()).unwrap();
}

#[test]
fn expert_contribution_requires_agent_expert_permission_and_derives_capability() {
    let dir = tempdir().unwrap();
    let pkg = dir.path().join("pkg");
    let experts = json!([{
        "id": "rust-reviewer",
        "label": "Rust Reviewer",
        "i18n": {"en": {"label": "Review"}, "zh-CN": {"description": "检查代码"}},
        "latest": "1.0.0",
        "versions": {
            "1.0.0": { "prompt": "Review Rust code" }
        }
    }]);
    write_expert_plugin(&pkg, json!([]), experts.clone());
    let err = PluginManager::read_manifest(&pkg).unwrap_err();
    assert!(
        err.to_string().contains("agent.expert"),
        "expected agent.expert error, got: {err}"
    );

    write_expert_plugin(&pkg, json!(["agent.expert"]), experts.clone());
    let manifest = PluginManager::read_manifest(&pkg).unwrap();
    let caps = permissions::derive_capabilities(&manifest);
    assert!(caps.iter().any(|c| c == "experts"));

    for invalid in [
        json!([]),
        json!({"en": null}),
        json!({"en": {"label": 42}}),
        json!({"fr": {"description": []}}),
        json!({"constructor": {}}),
    ] {
        let mut malformed = experts.clone();
        malformed[0]["i18n"] = invalid;
        write_expert_plugin(&pkg, json!(["agent.expert"]), malformed);
        let err = PluginManager::read_manifest(&pkg).unwrap_err();
        assert!(err.to_string().contains("i18n"), "{err}");
    }
}

#[test]
fn expert_private_mcp_servers_validate_stdio_and_http_without_extra_mcp_permissions() {
    let dir = tempdir().unwrap();
    let pkg = dir.path().join("pkg");
    fs::create_dir_all(pkg.join("bin")).unwrap();
    fs::write(pkg.join("bin/server.js"), "// mcp\n").unwrap();

    let valid = json!([{
        "id": "rust-reviewer",
        "label": "Rust Reviewer",
        "latest": "1.0.0",
        "versions": {
            "1.0.0": {
                "privateMcpServers": [
                    {
                        "id": "local-mcp",
                        "transport": "stdio",
                        "command": "bin/server.js",
                        "args": ["--stdio"],
                        "env": {
                            "API_KEY": { "setting": "apiKey" },
                            "LOG_LEVEL": "info"
                        }
                    },
                    {
                        "id": "bare-mcp",
                        "transport": "stdio",
                        "command": "npx",
                        "args": ["-y", "demo"]
                    },
                    {
                        "id": "remote-mcp",
                        "transport": "http",
                        "url": "https://mcp.example.com/rpc",
                        "headers": {
                            "Authorization": { "setting": "token" },
                            "X-Mode": "strict"
                        }
                    }
                ]
            }
        }
    }]);
    // agent.expert alone is sufficient; mcp.server.local/remote are NOT required.
    write_expert_plugin(&pkg, json!(["agent.expert"]), valid);
    assert!(PluginManager::read_manifest(&pkg).is_ok());

    // Invalid stdio/http privateMcpServers entries must be rejected.
    let invalid_cases = vec![
        // stdio with url
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "url": "https://a.com"}]),
        // stdio with shell metacharacters in bare command
        json!([{"id": "s1", "transport": "stdio", "command": "sh -c id"}]),
        // stdio with invalid env key
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "env": {"1BAD": "x"}}]),
        // stdio with bad setting ref
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "env": {"OK": {"setting": ""}}}]),
        // http with command
        json!([{"id": "h1", "transport": "http", "url": "https://a.com", "command": "npx"}]),
        // http with non-http scheme
        json!([{"id": "h1", "transport": "http", "url": "file:///etc/passwd"}]),
        // http with embedded credentials
        json!([{"id": "h1", "transport": "http", "url": "https://user:pass@a.com/mcp"}]),
        // http with invalid header key
        json!([{"id": "h1", "transport": "http", "url": "https://a.com", "headers": {"Bad Header": "x"}}]),
        // duplicate ids
        json!([
            {"id": "dup", "transport": "stdio", "command": "npx"},
            {"id": "dup", "transport": "http", "url": "https://a.com"}
        ]),
        // colliding normalized ids (my-db vs my_db)
        json!([
            {"id": "my-db", "transport": "stdio", "command": "npx"},
            {"id": "my_db", "transport": "http", "url": "https://a.com"}
        ]),
        // NUL/CRLF in command, args, url, env, headers
        json!([{"id": "s1", "transport": "stdio", "command": "npx\r\n"}]),
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "args": ["a\0b"]}]),
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "args": ["a\nb"]}]),
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "env": {"OK": "a\0b"}}]),
        json!([{"id": "h1", "transport": "http", "url": "https://a.com/mcp\0"}]),
        json!([{"id": "h1", "transport": "http", "url": "https://a.com/mcp", "headers": {"X-A": "a\r\nb"}}]),
        // protected/dangerous env keys (case-insensitive)
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "env": {"LD_PRELOAD": "/tmp/x.so"}}]),
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "env": {"node_options": "--require x"}}]),
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "env": {"PATH": "/tmp"}}]),
        json!([{"id": "s1", "transport": "stdio", "command": "npx", "env": {"PI_PLUGIN_ID": "spoof"}}]),
    ];
    for servers in invalid_cases {
        let experts = json!([{
            "id": "rust-reviewer",
            "label": "Rust Reviewer",
            "latest": "1.0.0",
            "versions": { "1.0.0": { "privateMcpServers": servers } }
        }]);
        write_expert_plugin(&pkg, json!(["agent.expert"]), experts);
        assert!(
            PluginManager::read_manifest(&pkg).is_err(),
            "expected invalid privateMcpServers to be rejected"
        );
    }
}

#[test]
fn expert_identifiers_reject_prototype_pollution_wire_collisions_and_reserved_roles() {
    let dir = tempdir().unwrap();
    let pkg = dir.path().join("pkg");

    let bad_versions = vec![
        // Forbidden JS key in privateTools
        json!({ "privateTools": [{ "name": "constructor", "description": "x" }] }),
        // Wire tool name collision (lint-check vs lint_check)
        json!({
            "privateTools": [
                { "name": "lint-check", "description": "a" },
                { "name": "lint_check", "description": "b" }
            ]
        }),
        // Reserved "main" in subagents.local
        json!({ "subagents": { "local": [{ "name": "main", "description": "x" }] } }),
        // Missing subagent promptFile
        json!({ "subagents": { "local": [{ "name": "auditor", "promptFile": "missing.md" }] } }),
        // Forbidden JS key in checks
        json!({ "checks": [{ "id": "prototype", "appliesTo": ["delivery"] }] }),
        // Forbidden JS key in roles
        json!({ "roles": { "constructor": {} } }),
        // Invalid privateTools risk / planSafeActions / schema
        json!({ "privateTools": [{ "name": "t1", "description": "ok", "risk": "critical" }] }),
        json!({ "privateTools": [{ "name": "t1", "description": "ok", "planSafeActions": [""] }] }),
        json!({ "privateTools": [{ "name": "t1", "description": "ok", "schema": [] }] }),
        // Invalid subagents.inheritGlobal, missing description, invalid builtinTools, undeclared inline grant
        json!({ "subagents": { "inheritGlobal": "yes" } }),
        json!({ "subagents": { "local": [{ "name": "auditor" }] } }),
        json!({ "subagents": { "local": [{ "name": "auditor", "description": "ok", "builtinTools": [123] }] } }),
        json!({ "subagents": { "local": [{ "name": "auditor", "description": "ok", "tools": ["missing_tool"] }] } }),
        json!({ "subagents": { "local": [{ "name": "auditor", "description": "ok", "mcp": ["missing_mcp"] }] } }),
        json!({ "subagents": { "local": [{ "name": "auditor", "description": "ok", "skills": ["missing.md"] }] } }),
        // Invalid checks required / timeoutMs / appliesTo
        json!({ "checks": [{ "id": "c1", "appliesTo": ["delivery"], "required": "yes" }] }),
        json!({ "checks": [{ "id": "c1", "appliesTo": ["delivery"], "timeoutMs": 0 }] }),
        json!({ "checks": [{ "id": "c1", "appliesTo": ["delivery"], "timeoutMs": -5 }] }),
        json!({ "checks": [{ "id": "c1", "appliesTo": [] }] }),
    ];
    for version_spec in bad_versions {
        let experts = json!([{
            "id": "rust-reviewer",
            "label": "Rust Reviewer",
            "latest": "1.0.0",
            "versions": { "1.0.0": version_spec }
        }]);
        write_expert_plugin(&pkg, json!(["agent.expert"]), experts);
        assert!(
            PluginManager::read_manifest(&pkg).is_err(),
            "expected invalid version spec to be rejected"
        );
    }
}

#[test]
fn expert_avatar_validates_magic_bytes_and_hardens_svg() {
    let dir = tempdir().unwrap();
    let pkg = dir.path().join("pkg");
    fs::create_dir_all(pkg.join("assets")).unwrap();

    // Valid PNG magic bytes accepted.
    let valid_png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
    fs::write(pkg.join("assets/ok.png"), valid_png).unwrap();
    write_expert_plugin(
        &pkg,
        json!(["agent.expert"]),
        json!([{
            "id": "rust-reviewer",
            "label": "Rust Reviewer",
            "avatar": "assets/ok.png",
            "latest": "1.0.0",
            "versions": { "1.0.0": {} }
        }]),
    );
    assert!(PluginManager::read_manifest(&pkg).is_ok());

    // Spoofed PNG (plain text) rejected.
    fs::write(pkg.join("assets/fake.png"), b"not a real png").unwrap();
    write_expert_plugin(
        &pkg,
        json!(["agent.expert"]),
        json!([{
            "id": "rust-reviewer",
            "label": "Rust Reviewer",
            "avatar": "assets/fake.png",
            "latest": "1.0.0",
            "versions": { "1.0.0": {} }
        }]),
    );
    assert!(PluginManager::read_manifest(&pkg).is_err());

    // Clean SVG accepted.
    fs::write(
        pkg.join("assets/ok.svg"),
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>"##,
    )
    .unwrap();
    write_expert_plugin(
        &pkg,
        json!(["agent.expert"]),
        json!([{
            "id": "rust-reviewer",
            "label": "Rust Reviewer",
            "avatar": "assets/ok.svg",
            "latest": "1.0.0",
            "versions": { "1.0.0": {} }
        }]),
    );
    assert!(PluginManager::read_manifest(&pkg).is_ok());

    // Malicious SVGs rejected.
    let bad_svgs = [
        r##"<svg><script>alert(1)</script></svg>"##,
        r##"<svg><svg:script>alert(1)</svg:script></svg>"##,
        r##"<svg><foreignObject><div>x</div></foreignObject></svg>"##,
        r##"<svg onload="alert(1)"></svg>"##,
        r##"<svg><animate attributeName="x" from="0" to="1"/></svg>"##,
        r##"<svg><a href="javascript:alert(1)">x</a></svg>"##,
        r##"<svg><a xlink:href="https://evil.example/x.png">x</a></svg>"##,
        r##"<svg><a href="&#106;avascript:alert(1)">x</a></svg>"##,
        r##"<svg><a href="//evil.example/x">x</a></svg>"##,
        r##"<div>not an svg</div>"##,
    ];
    for (idx, body) in bad_svgs.iter().enumerate() {
        let rel = format!("assets/bad_{idx}.svg");
        fs::write(pkg.join(&rel), body).unwrap();
        write_expert_plugin(
            &pkg,
            json!(["agent.expert"]),
            json!([{
                "id": "rust-reviewer",
                "label": "Rust Reviewer",
                "avatar": rel,
                "latest": "1.0.0",
                "versions": { "1.0.0": {} }
            }]),
        );
        assert!(
            PluginManager::read_manifest(&pkg).is_err(),
            "malicious SVG #{idx} must be rejected: {body}"
        );
    }
}

#[cfg(unix)]
#[test]
fn expert_assets_reject_symlink_escapes_outside_plugin_root() {
    use std::os::unix::fs::symlink;

    let dir = tempdir().unwrap();
    let outside = dir.path().join("secret.md");
    fs::write(&outside, "top secret").unwrap();
    let pkg = dir.path().join("pkg");
    fs::create_dir_all(&pkg).unwrap();
    symlink(&outside, pkg.join("prompt-link.md")).unwrap();

    write_expert_plugin(
        &pkg,
        json!(["agent.expert"]),
        json!([{
            "id": "rust-reviewer",
            "label": "Rust Reviewer",
            "latest": "1.0.0",
            "versions": {
                "1.0.0": {
                    "promptFile": "prompt-link.md"
                }
            }
        }]),
    );
    let err = PluginManager::read_manifest(&pkg).unwrap_err();
    assert!(
        err.to_string().contains("outside the plugin package"),
        "expected symlink escape error, got: {err}"
    );
}
