#[path = "private_recovery_tests.rs"]
mod recovery;

use super::*;
use crate::agent_capabilities::test_support::with_global_agents;
use crate::user_skills::{UserSkillRegistry, MAX_SKILL_BYTES, MAX_SKILL_RESOURCE_BYTES};
use serde_json::{json, Value};
use std::path::PathBuf;

fn tempdir() -> std::io::Result<tempfile::TempDir> {
    // macOS may report /var/... even though /var is a system symlink.
    tempfile::tempdir_in(crate::workspace::simple_canonicalize(&std::env::temp_dir())?)
}

fn input(value: Value) -> UserSubagentInput {
    serde_json::from_value(value).unwrap()
}

#[test]
fn private_import_rejects_unissued_tickets_without_saving() {
    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        let request = input(json!({
            "name": "worker", "description": "Review changes",
            "privateSkillImports": [format!("subagent:{}", uuid::Uuid::new_v4())]
        }));
        assert!(registry.create(request).is_err());
        assert!(registry.list().unwrap().is_empty());
    });
}

fn role(name: &str) -> Value {
    json!({ "name": name, "description": "A custom role", "body": "Delegate instructions" })
}

fn install(role: &str, skill: &PrivateSkill) -> UserSubagentInput {
    let mut value = self::role(role);
    value["privateSkillImports"] = json!([skill.id]);
    value["extensionLoading"] = json!({ "skills": { "mode": "all", "include": [skill.id] }});
    input(value)
}

fn live(registry: &mut UserSubagentRegistry, role: &str, skill: &PrivateSkill) -> Value {
    serde_json::to_value(registry.read_private_skill(role, &skill.id).unwrap()).unwrap()
}

#[test]
fn private_import_create_append_restart_rename_delete_and_recreate() {
    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    let source = tempdir().unwrap();
    let package = source.path().join("custom-review");
    fs::create_dir_all(package.join("references/nested")).unwrap();
    fs::write(package.join("SKILL.md"), "---\nname: Review Package\ndescription: Package guidance\n---\n\nUse the bundled reference.").unwrap();
    let reference = package.join("references/nested/example.bin");
    fs::write(&reference, [0, 7, 255]).unwrap();
    let markdown = source.path().join("Checklist.markdown");
    fs::write(&markdown, "Separate checklist").unwrap();
    let root = data.path().join("subagent-private-skills");
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        let private = registry
            .preview_private_skill(&package, SourceKind::Dir)
            .unwrap();
        let document = registry
            .preview_private_skill(&markdown, SourceKind::File)
            .unwrap();
        let uuid = uuid::Uuid::parse_str(private.id.strip_prefix("subagent:").unwrap()).unwrap();
        assert_eq!(uuid.get_version_num(), 4);
        assert_eq!(
            serde_json::to_value(&private).unwrap(),
            json!({ "id": private.id, "name": "Review Package", "description": "Package guidance" })
        );
        assert_eq!(document.name, "Checklist");
        assert!(document.description.is_none());
        assert!(!root.exists());
        assert!(registry.list().unwrap().is_empty());

        fs::write(&reference, [99]).unwrap();
        fs::remove_file(&markdown).unwrap();
        let created = registry.create(install("reviewer", &private)).unwrap();
        let first = live(&mut registry, "reviewer", &private);
        let base = PathBuf::from(first["baseDir"].as_str().unwrap());
        assert_eq!(first["id"], private.id);
        assert_eq!(first["body"], "Use the bundled reference.");
        assert!(base.starts_with(&root));
        assert!(base.join("SKILL.md").is_file());
        assert_eq!(
            fs::read(base.join("references/nested/example.bin")).unwrap(),
            [0, 7, 255]
        );
        assert_eq!(created.private_skills, vec![private.clone()]);
        assert!(registry.create(install("wrong-owner", &private)).is_err());
        registry.create(input(role("other"))).unwrap();
        assert!(registry.read_private_skill("other", &private.id).is_err());
        assert_eq!(
            registry
                .active_for(None)
                .unwrap()
                .into_iter()
                .find(|r| r.id == "reviewer")
                .unwrap()
                .private_skills,
            vec![private.clone()]
        );
        let global = UserSkillRegistry::new(data.path())
            .list(CapabilityLevel::Global, None)
            .unwrap();
        assert!(global.is_empty());

        let append = input(json!({
            "privateSkillImports": [document.id],
            "extensionLoading": { "skills": { "mode": "auto", "exclude": [] }}
        }));
        let updated = registry.update("reviewer", append).unwrap().unwrap();
        let updated_json = serde_json::to_value(&updated).unwrap();
        assert_eq!(updated_json["privateSkills"], json!([private, document]));
        assert!(!updated_json.to_string().contains("baseDir"));
        assert!(!updated_json.to_string().contains("Separate checklist"));
        assert_eq!(
            registry
                .read("reviewer")
                .unwrap()
                .unwrap()
                .0
                .private_skills
                .len(),
            2
        );
        assert_eq!(
            live(&mut registry, "reviewer", &document)["body"],
            "Separate checklist"
        );

        let mut registry = UserSubagentRegistry::new(data.path());
        let renamed = registry
            .update("reviewer", input(json!({"name": "renamed"})))
            .unwrap()
            .unwrap();
        assert!(!Path::new(&created.path).exists());
        assert_eq!(renamed.private_skills, updated.private_skills);
        assert_eq!(live(&mut registry, "renamed", &private), first);
        assert!(registry
            .read_private_skill("reviewer", &private.id)
            .is_err());
        let owner_dir = base.parent().unwrap();
        assert!(registry.remove("renamed").unwrap());
        assert!(!owner_dir.exists());
        assert!(registry.read_private_skill("renamed", &private.id).is_err());
        assert!(registry
            .create(input(role("renamed")))
            .unwrap()
            .private_skills
            .is_empty());
        assert!(registry.read_private_skill("renamed", &private.id).is_err());
    });
}

#[test]
fn copied_definition_cannot_rebind_read_or_delete_private_packages() {
    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    let source = tempdir().unwrap();
    let path = source.path().join("skill.md");
    fs::write(&path, "Owner-only body").unwrap();
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        let private = registry
            .preview_private_skill(&path, SourceKind::File)
            .unwrap();
        let owner = registry.create(install("worker", &private)).unwrap();
        let original = live(&mut registry, "worker", &private);
        let forged = fs::read_to_string(&owner.path)
            .unwrap()
            .replace("name: worker\n", "name: copy\n")
            .replace("\"role\":\"worker\"", "\"role\":\"copy\"");
        let copied = Path::new(&owner.path).with_file_name("copy.md");
        fs::write(&copied, forged).unwrap();
        assert!(registry
            .read("copy")
            .unwrap()
            .unwrap()
            .0
            .private_skills
            .is_empty());
        assert!(registry.read_private_skill("copy", &private.id).is_err());
        assert!(registry.remove("copy").unwrap());
        assert!(!copied.exists());
        assert_eq!(live(&mut registry, "worker", &private), original);
    });
}

#[test]
fn private_body_requires_explicit_current_owner_selection() {
    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    let source = tempdir().unwrap();
    let path = source.path().join("skill.md");
    fs::write(&path, "Instructions").unwrap();
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        let private = registry
            .preview_private_skill(&path, SourceKind::File)
            .unwrap();
        let mut draft = role("worker");
        draft["privateSkillImports"] = json!([private.id]);
        let owner = registry.create(input(draft)).unwrap();
        assert!(registry.read_private_skill("worker", &private.id).is_err());
        for loading in [
            json!({"mcp": {"mode": "auto"}}),
            json!({"skills": {"mode": "off", "include": [private.id]}}),
            json!({"skills": {"mode": "all", "include": []}}),
            json!({"skills": {"mode": "follow", "exclude": [private.id]}}),
            json!({}),
        ] {
            registry
                .update("worker", input(json!({"extensionLoading": loading})))
                .unwrap();
            assert!(registry.read_private_skill("worker", &private.id).is_err());
        }
        registry.update("worker", input(json!({"extensionLoading": {"skills": {"mode": "follow", "include": [private.id]}}}))).unwrap();
        assert_eq!(
            live(&mut registry, "worker", &private)["body"],
            "Instructions"
        );
        registry.set_enabled("worker", false).unwrap();
        assert!(registry.active_for(None).unwrap().is_empty());
        assert!(registry.read_private_skill("worker", &private.id).is_err());
        registry
            .update("worker", input(json!({"name":"still-disabled"})))
            .unwrap();
        assert!(registry
            .read_private_skill("still-disabled", &private.id)
            .is_err());
        registry.set_enabled("still-disabled", true).unwrap();
        let renamed = Path::new(&owner.path).with_file_name("still-disabled.md");
        fs::write(renamed, "not a valid role").unwrap();
        assert!(registry
            .read_private_skill("still-disabled", &private.id)
            .is_err());
    });
}

#[test]
fn private_import_rolls_back_definition_packages_and_enablement_on_failure() {
    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    let source = tempdir().unwrap();
    let path = source.path().join("skill.md");
    fs::write(&path, "Instructions").unwrap();
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        let private = registry
            .preview_private_skill(&path, SourceKind::File)
            .unwrap();
        let root = data.path().join("subagent-private-skills");
        let worker = registry.create(input(role("worker"))).unwrap();
        let before = fs::read(&worker.path).unwrap();
        let state_dir = data.path().join("agent-capabilities");
        fs::write(&state_dir, "blocks state directory").unwrap();
        let update = input(json!({"enabled": false, "privateSkillImports": [private.id]}));
        assert!(registry.update("worker", update.clone()).is_err());
        assert_eq!(fs::read(&worker.path).unwrap(), before);
        assert_eq!(registry.active_for(None).unwrap().len(), 1);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_file(state_dir).unwrap();
        let updated = registry.update("worker", update).unwrap().unwrap();
        assert_eq!(updated.private_skills, vec![private.clone()]);
        assert!(!updated.enabled);
        assert!(registry.create(install("second", &private)).is_err());

        let occupied = Path::new(&worker.path).with_file_name("occupied.md");
        fs::write(&occupied, "existing unregistered Markdown").unwrap();
        let rename = input(json!({"name": "occupied"}));
        assert!(registry.update("worker", rename).is_err());
        assert_eq!(
            fs::read_to_string(&occupied).unwrap(),
            "existing unregistered Markdown"
        );
        assert_eq!(
            registry.read("worker").unwrap().unwrap().0.private_skills,
            vec![private]
        );
    });
}

#[test]
fn private_preview_rejects_bad_inputs_and_never_creates_storage() {
    let data = tempdir().unwrap();
    let source = tempdir().unwrap();
    let mut registry = UserSubagentRegistry::new(data.path());
    let document = source.path().join("SKILL.md");
    assert!(registry
        .preview_private_skill(source.path(), SourceKind::Dir)
        .is_err());
    fs::write(&document, [255]).unwrap();
    assert!(registry
        .preview_private_skill(&document, SourceKind::File)
        .is_err());
    fs::write(&document, vec![b'x'; MAX_SKILL_BYTES + 1]).unwrap();
    assert!(registry
        .preview_private_skill(&document, SourceKind::File)
        .is_err());
    fs::write(&document, "Valid body").unwrap();
    let traversal = source.path().join("../SKILL.md");
    assert!(registry
        .preview_private_skill(&traversal, SourceKind::File)
        .is_err());
    let huge = source.path().join("resource.bin");
    fs::File::create(&huge)
        .unwrap()
        .set_len(MAX_SKILL_RESOURCE_BYTES as u64 + 1)
        .unwrap();
    assert!(registry
        .preview_private_skill(source.path(), SourceKind::Dir)
        .is_err());
    assert!(registry
        .preview_private_skill(&document, SourceKind::File)
        .is_ok());
    assert_eq!(fs::read_dir(data.path()).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn private_preview_rejects_linked_files_directories_and_resources() {
    use std::os::unix::fs::symlink;
    let data = tempdir().unwrap();
    let source = tempdir().unwrap();
    let external = tempdir().unwrap();
    let document = source.path().join("SKILL.md");
    fs::write(&document, "Valid body").unwrap();
    let linked = source.path().join("linked.md");
    symlink(&document, &linked).unwrap();
    let mut registry = UserSubagentRegistry::new(data.path());
    assert!(registry
        .preview_private_skill(&linked, SourceKind::File)
        .is_err());
    assert!(registry
        .preview_private_skill(source.path(), SourceKind::Dir)
        .is_err());
    fs::remove_file(&linked).unwrap();
    let reference = source.path().join("references");
    symlink(external.path(), &reference).unwrap();
    assert!(registry
        .preview_private_skill(source.path(), SourceKind::Dir)
        .is_err());
    assert_eq!(fs::read_dir(data.path()).unwrap().count(), 0);
}

#[test]
fn config_sync_keeps_private_admission_local_and_never_consumes_tickets() {
    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    let source = tempdir().unwrap();
    let allowed = source.path().join("allowed.md");
    let denied = source.path().join("denied.md");
    let pending = source.path().join("pending.md");
    for path in [&allowed, &denied, &pending] {
        fs::write(path, "Only local instructions").unwrap();
    }
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        let allowed = registry
            .preview_private_skill(&allowed, SourceKind::File)
            .unwrap();
        let denied = registry
            .preview_private_skill(&denied, SourceKind::File)
            .unwrap();
        let pending = registry
            .preview_private_skill(&pending, SourceKind::File)
            .unwrap();
        let mut seed = role("worker");
        seed["privateSkillImports"] = json!([allowed.id, denied.id]);
        seed["extensionLoading"] =
            json!({"skills":{"mode":"all", "exclude":["global:hidden", denied.id]}});
        let mut saved = registry.create(input(seed)).unwrap();
        saved.redact_private_skills();
        let captured = serde_json::to_value(saved).unwrap();
        assert!(captured.get("privateSkills").is_none());
        assert_eq!(
            captured["extensionLoading"]["skills"]["exclude"],
            json!(["global:hidden"])
        );

        for (remote, expected) in [
            (
                json!({"mode":"auto", "exclude":["global:new-hidden", allowed.id]}),
                json!({"mode":"auto", "exclude":["global:new-hidden", denied.id]}),
            ),
            (
                json!({"mode":"follow", "include":["global:selected", denied.id]}),
                json!({"mode":"follow", "include":["global:selected", allowed.id]}),
            ),
        ] {
            let mut remote = input(
                json!({"description":"Updated elsewhere", "extensionLoading":{"skills":remote}, "privateSkillImports":[pending.id]}),
            );
            registry
                .prepare_config_sync_input("worker", &mut remote)
                .unwrap();
            let result = registry.update("worker", remote).unwrap().unwrap();
            assert_eq!(
                serde_json::to_value(result.extension_loading).unwrap()["skills"],
                expected
            );
            assert_eq!(result.private_skills, vec![allowed.clone(), denied.clone()]);
            assert!(registry.read_private_skill("worker", &allowed.id).is_ok());
            assert!(registry.read_private_skill("worker", &denied.id).is_err());
        }
        registry
            .update(
                "worker",
                input(json!({"extensionLoading":{"skills":{"mode":"off"}}})),
            )
            .unwrap();
        let mut remote = input(json!({"extensionLoading":{"skills":{"mode":"all"}}}));
        registry
            .prepare_config_sync_input("worker", &mut remote)
            .unwrap();
        registry.update("worker", remote).unwrap();
        assert!(registry.read_private_skill("worker", &allowed.id).is_err());
        assert!(registry.read_private_skill("worker", &denied.id).is_err());
        assert!(registry.create(install("other", &pending)).is_ok());
    });
}

#[cfg(windows)]
#[test]
fn private_preview_and_read_reject_directory_junctions() {
    fn junction(path: &Path, target: &Path) {
        let output = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(path)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "junction fixture failed: {output:?}"
        );
    }

    let data = tempdir().unwrap();
    let agents = tempdir().unwrap();
    let source = tempdir().unwrap();
    let external = tempdir().unwrap();
    fs::write(source.path().join("SKILL.md"), "Valid body").unwrap();
    fs::write(external.path().join("SKILL.md"), "Outside body").unwrap();
    let link = source.path().join("junction");
    junction(&link, external.path());
    with_global_agents(agents.path(), || {
        let mut registry = UserSubagentRegistry::new(data.path());
        assert!(registry
            .preview_private_skill(&link, SourceKind::Dir)
            .is_err());
        assert!(registry
            .preview_private_skill(source.path(), SourceKind::Dir)
            .is_err());
        fs::remove_dir(&link).unwrap();
        let private = registry
            .preview_private_skill(source.path(), SourceKind::Dir)
            .unwrap();
        registry.create(install("worker", &private)).unwrap();
        let read = live(&mut registry, "worker", &private);
        let base = Path::new(read["baseDir"].as_str().unwrap());
        junction(&base.join("junction"), external.path());
        assert!(registry.read_private_skill("worker", &private.id).is_err());
        assert!(registry.remove("worker").unwrap());
        assert_eq!(
            fs::read_to_string(external.path().join("SKILL.md")).unwrap(),
            "Outside body"
        );
    });
}
