use super::*;

fn with_role(test: impl FnOnce(&mut UserSubagentRegistry, &Path, &PrivateSkill, &Path, &Path)) {
    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    let source = tempdir().unwrap();
    let path = source.path().join("notes.md");
    fs::write(&path, "Private notes").unwrap();
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        let first = registry.create(input(role("worker"))).unwrap();
        let doc = Path::new(&first.path).with_file_name("alias.md");
        fs::rename(&first.path, &doc).unwrap();
        let skill = registry
            .preview_private_skill(&path, SourceKind::File)
            .unwrap();
        registry
            .update("worker", install("worker", &skill))
            .unwrap()
            .unwrap();
        let result = live(&mut registry, "worker", &skill);
        let base = Path::new(result["baseDir"].as_str().unwrap());
        test(&mut registry, data.path(), &skill, &doc, base);
    });
}

#[test]
fn private_role_rename_to_existing_filename_keeps_ownership() {
    with_role(|registry, data, skill, doc, _| {
        registry
            .update("worker", input(json!({"name":"alias"})))
            .unwrap()
            .unwrap();
        let mut reopened = UserSubagentRegistry::new(data);
        assert_eq!(
            reopened.read("alias").unwrap().unwrap().0.path,
            doc.to_string_lossy()
        );
        assert!(reopened.read_private_skill("alias", &skill.id).is_ok());
    });
}

#[test]
fn private_role_unreadable_owner_preserves_the_document() {
    with_role(|registry, _, skill, doc, base| {
        let marker = base.parent().unwrap().join("owner.json");
        let hidden = marker.with_extension("offline");
        let original = fs::read(doc).unwrap();
        fs::rename(&marker, &hidden).unwrap();
        assert!(registry.read_private_skill("worker", &skill.id).is_err());
        assert!(registry
            .update("worker", input(json!({"body":"New instructions"})))
            .is_err());
        assert!(registry.remove("worker").is_err());
        assert_eq!(fs::read(doc).unwrap(), original);
        fs::rename(hidden, marker).unwrap();
        assert!(registry.read_private_skill("worker", &skill.id).is_ok());
    });
}

#[cfg(windows)]
#[test]
fn private_role_busy_package_does_not_lose_a_definition_on_failed_delete() {
    use std::os::windows::fs::OpenOptionsExt;
    with_role(|registry, data, _, doc, base| {
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(base.join("SKILL.md"))
            .unwrap();
        let removed = registry.remove("worker");
        assert_eq!(doc.exists(), removed.is_err());
        drop(lock);
        let mut reopened = UserSubagentRegistry::new(data);
        if removed.is_err() {
            assert!(reopened.remove("worker").unwrap());
        }
        assert!(reopened.list().unwrap().is_empty());
        assert_eq!(
            fs::read_dir(data.join("subagent-private-skills"))
                .unwrap()
                .count(),
            0
        );
    });
}

#[test]
fn private_role_interrupted_rename_keeps_only_the_committed_role() {
    for committed in [false, true] {
        with_role(|registry, data, skill, doc, _| {
            let current = registry.find("worker").unwrap().unwrap();
            let from = current.binding.as_ref().unwrap();
            let mut next = current.clone();
            next.id = "renamed".into();
            next.name = next.id.clone();
            next.binding = registry
                .private_skills
                .prepare(&next.id, Some(from), &[])
                .unwrap();
            let target = doc.with_file_name("renamed.md");
            let old = fs::read_to_string(doc).unwrap();
            let new = render_document(&next, "Changed instructions").unwrap();
            registry
                .private_skills
                .begin_rename(from, doc, &old, &target, &new)
                .unwrap();
            fs::write(&target, &new).unwrap();
            if committed {
                registry
                    .private_skills
                    .rename_owner(from, doc, next.binding.as_ref().unwrap(), &target)
                    .unwrap();
            }
            let mut reopened = UserSubagentRegistry::new(data);
            let roles = reopened.list().unwrap();
            assert_eq!(roles.len(), 1);
            let expected = if committed { "renamed" } else { "worker" };
            assert_eq!(roles[0].id, expected);
            assert!(reopened.read_private_skill(expected, &skill.id).is_ok());
            assert_eq!(doc.exists(), !committed);
            assert_eq!(target.exists(), committed);
        });
    }
}

#[test]
fn private_role_interrupted_rename_preserves_external_edits() {
    with_role(|registry, data, _, doc, _| {
        let current = registry.find("worker").unwrap().unwrap();
        let from = current.binding.as_ref().unwrap();
        let target = doc.with_file_name("copy.md");
        let old = fs::read_to_string(doc).unwrap();
        let intended = old.replace("worker", "copy");
        registry
            .private_skills
            .begin_rename(from, doc, &old, &target, &intended)
            .unwrap();
        let edited = format!("{intended}\nUser edit");
        fs::write(&target, &edited).unwrap();
        let mut reopened = UserSubagentRegistry::new(data);
        assert_eq!(reopened.list().unwrap().len(), 2);
        assert_eq!(fs::read_to_string(target).unwrap(), edited);
    });
}

#[test]
fn private_role_interrupted_delete_restores_staged_packages_before_commit() {
    with_role(|_, data, skill, _, base| {
        let owner = base.parent().unwrap();
        let staged = owner.with_file_name(format!(
            ".retiring-{}",
            owner.file_name().unwrap().to_str().unwrap()
        ));
        fs::rename(owner, staged).unwrap();
        let mut reopened = UserSubagentRegistry::new(data);
        assert!(reopened.read_private_skill("worker", &skill.id).is_ok());
        assert!(owner.is_dir());
    });
}

#[test]
fn private_role_bad_recovery_marker_does_not_hide_unrelated_roles() {
    with_role(|registry, data, skill, _, base| {
        let invalid = data
            .join("subagent-private-skills")
            .join(format!(".retiring-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&invalid).unwrap();
        fs::write(invalid.join("owner.json"), "incomplete").unwrap();
        assert!(registry.read_private_skill("worker", &skill.id).is_ok());
        assert!(base.exists() && invalid.exists());
    });
}
