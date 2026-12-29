use super::workspace::{scan, Metadata};
use super::*;
use crate::agent_capabilities::test_support;
use tempfile::tempdir;

#[test]
fn remote_catalog_keeps_disabled_project_shadow_and_global_overrides() {
    let app = tempdir().unwrap();
    let global = app.path().join("global");
    fs::create_dir_all(global.join("skills")).unwrap();
    for id in ["shared", "other", "active"] {
        fs::write(global.join(format!("skills/{id}.md")), "local").unwrap();
    }
    test_support::with_global_agents(&global, || {
        let mut registry = UserSkillRegistry::new(app.path());
        let project = "remote-project:test";
        registry
            .state
            .set_enabled(
                SKILL_KIND,
                CapabilityLevel::Project,
                "shared",
                Some(project),
                false,
            )
            .unwrap();
        registry
            .set_enabled("other", false, Some(CapabilityLevel::Global), Some(project))
            .unwrap();
        assert_eq!(
            registry
                .read("shared", Some(CapabilityLevel::Global), Some(project))
                .unwrap()
                .unwrap()
                .1,
            "local"
        );
        assert!(registry.read("shared", None, Some(project)).is_err());
        registry.remote_catalog(project, vec![]).unwrap();
        let metadata = Metadata {
            id: "shared".into(),
            name: "Shared".into(),
            description: None,
            path: ".agents/skills/shared.md".into(),
            size_bytes: 6,
        };
        let (active, all) = registry
            .remote_catalog(project, vec![metadata.clone()])
            .unwrap();
        assert!(!all[0].enabled);
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "active");
        assert!(registry
            .remote_catalog(project, vec![metadata.clone(), metadata.clone()])
            .is_err());
        assert!(registry
            .remote_catalog(
                project,
                vec![Metadata {
                    path: ".agents/skills/../SKILL.md".into(),
                    ..metadata
                }]
            )
            .is_err());
    });
}

#[test]
fn workspace_skills_skip_oversized_documents_but_fail_catalog_limits() {
    let app = tempdir().unwrap();
    let root = crate::workspace::simple_canonicalize(app.path()).unwrap();
    let dir = root.join(".agents/skills");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("big.md"), vec![b'x'; MAX_SKILL_BYTES + 1]).unwrap();
    fs::write(dir.join("small.md"), "ok").unwrap();
    let (skills, body) = scan(&root, Some("big")).unwrap();
    assert_eq!(
        skills.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        ["small"]
    );
    assert_eq!(body, None);
    fs::remove_file(dir.join("big.md")).unwrap();
    fs::remove_file(dir.join("small.md")).unwrap();
    for i in 0..256 {
        fs::write(dir.join(format!("{i}.md")), "ok").unwrap();
    }
    assert_eq!(scan(&root, None).unwrap().0.len(), 256);
    fs::write(dir.join("extra.md"), "extra").unwrap();
    assert!(scan(&root, Some("1")).is_err());
}

#[cfg(unix)]
#[test]
fn workspace_skills_never_follow_links_or_hide_permission_errors() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let app = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let secret = outside.path().join("SKILL.md");
    fs::write(&secret, "private").unwrap();
    let root = crate::workspace::simple_canonicalize(app.path()).unwrap();
    let dir = root.join(".agents/skills");
    fs::create_dir_all(dir.join("nested")).unwrap();
    symlink(&root, outside.path().join("alias")).unwrap();
    assert!(scan(&outside.path().join("alias"), None).is_err());
    symlink(&secret, dir.join("link.md")).unwrap();
    symlink(&secret, dir.join("nested/SKILL.md")).unwrap();
    symlink(outside.path(), dir.join("redirect")).unwrap();
    assert!(scan(&root, None).unwrap().0.is_empty());
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(&dir).is_err() {
        assert!(scan(&root, None).is_err());
    }
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    symlink(outside.path(), &dir).unwrap();
    assert!(scan(&root, None).is_err());
}
