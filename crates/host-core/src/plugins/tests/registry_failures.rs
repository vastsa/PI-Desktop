use super::*;

#[test]
fn malformed_registry_survives_startup_and_later_writes() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("plugins/registry.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let original = br#"[{"id":"fixture.incomplete"}]"#;
    fs::write(&path, original).unwrap();
    let mut mgr = offline_manager(dir.path());
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(mgr.check_updates(false).is_err());
    assert_eq!(fs::read(&path).unwrap(), original);
    fs::write(&path, "[]").unwrap();
    mgr.reload_from_disk().unwrap();
    mgr.check_updates(false).unwrap();
}

#[test]
fn read_failure_blocks_writes_even_when_path_becomes_writable() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("plugins/registry.json");
    fs::create_dir_all(&path).unwrap();
    let mut mgr = offline_manager(dir.path());
    fs::remove_dir(&path).unwrap();
    fs::write(&path, "[ ]").unwrap();
    assert!(mgr.sync_builtin(None).is_err());
    assert_eq!(fs::read_to_string(path).unwrap(), "[ ]");
}

#[test]
fn failed_changes_preserve_the_loaded_registry() {
    let dir = tempdir().unwrap();
    let mut mgr = offline_manager(dir.path());
    let id = "fixture.rollback";
    let source = dir.path().join("original");
    write_id_plugin(&source, id, "original");
    mgr.install_from_path(source.to_str().unwrap(), local_install("installed"))
        .unwrap();
    let registry = mgr.registry_path();
    fs::rename(&registry, registry.with_extension("before.json")).unwrap();
    fs::create_dir(&registry).unwrap();
    let before = json!(mgr.list());
    assert!(mgr.set_enabled(id, false).is_err());
    assert_eq!(json!(mgr.list()), before);
    assert!(mgr.grant_permissions(id, vec!["test".into()]).is_err());
    assert_eq!(json!(mgr.list()), before);
    assert!(mgr.uninstall(id).is_err());
    assert_eq!(json!(mgr.list()), before);
    assert!(mgr.installed_dir(id).join("main.js").is_file());
}
