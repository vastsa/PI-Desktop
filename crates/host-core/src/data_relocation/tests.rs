use super::*;
use crate::{db::Database, secrets::SecretStore, sessions};
use serde_json::json;

fn copy_directory(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_directory(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn moved_portable_profile_rebases_once_without_access_to_the_old_drive() {
    let dir = tempfile::tempdir().unwrap();
    let previous = dir.path().join("gone/data");
    let current = dir.path().join("new/data");
    fs::create_dir_all(&current).unwrap();
    let sidebar = current.join("sidebar-preferences.json");
    let old = previous.join("projects/default");
    let external = dir.path().join("external");
    let before = json!({"openProjectPaths": [old, external], "text": old});
    fs::write(&sidebar, before.to_string()).unwrap();
    assert!(rebase_portable(&previous, &current).is_err());
    assert_eq!(read_json(&sidebar), before);
    fs::write(current.join(".pi-portable-origin.json"), "{}").unwrap();
    for _ in 0..2 {
        rebase_portable(&previous, &current).unwrap();
        let expected =
            json!({"openProjectPaths": [current.join("projects/default"), external], "text": old});
        assert_eq!(read_json(&sidebar), expected);
        assert!(!previous.exists());
    }
}

#[test]
fn sidebar_backup_relocates_internal_project_paths_without_rewriting_labels_or_external_projects() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    let internal = source
        .join("projects/default")
        .to_string_lossy()
        .into_owned();
    let external = temporary
        .path()
        .join("external")
        .to_string_lossy()
        .into_owned();
    let original = json!({
        "openProjectPaths": [internal, external],
        "projectMeta": {internal.clone(): {"name": internal, "collapsed": true}, external.clone(): {"pinned": true}},
        "sessionMeta": {"session": {"pinned": true}}
    });
    fs::write(
        source.join("sidebar-preferences.json"),
        original.to_string(),
    )
    .unwrap();
    copy_directory(&source, &destination);
    relocate(&source, &destination).unwrap();
    let moved = destination
        .join("projects/default")
        .to_string_lossy()
        .into_owned();
    let restored = read_json(&destination.join("sidebar-preferences.json"));
    assert_eq!(restored["openProjectPaths"], json!([moved, external]));
    assert_eq!(restored["projectMeta"][&moved]["name"], internal);
    assert_eq!(restored["projectMeta"][&external]["pinned"], true);
    assert_eq!(
        read_json(&source.join("sidebar-preferences.json")),
        original
    );
}

#[test]
fn relocated_project_memory_remains_readable_through_the_repository() {
    // Keep the synthetic profile for inspection; no user data is involved.
    let temporary = tempfile::tempdir().unwrap().keep();
    let source = temporary.join("old profile");
    let destination = temporary.join("new profile");
    let project = source.join("projects").join("saved project");
    fs::create_dir_all(&project).unwrap();
    let database = Database::open_in_dir(&source).unwrap();
    database
        .set_project_memory(&project.to_string_lossy(), "Keep project memory")
        .unwrap();
    drop(database);
    copy_directory(&source, &destination);
    // A picker can return different case from the canonical spelling stored by
    // project repositories. Windows canonicalize also adds a verbatim prefix.
    #[cfg(windows)]
    let source = temporary.join("OLD PROFILE");
    relocate(&source, &destination).unwrap();
    let moved_project = destination.join("projects").join("saved project");
    let database = Database::open_in_dir(&destination).unwrap();
    assert_eq!(
        database
            .get_project_memory(&moved_project.to_string_lossy())
            .unwrap()
            .content,
        "Keep project memory"
    );
    let stored: String = database
        .conn()
        .query_row("SELECT path FROM projects", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        stored,
        crate::db::canonical_project_path(&moved_project.to_string_lossy()).unwrap()
    );
}

#[test]
fn relocates_a_real_copied_profile_without_recovery_or_changing_user_content() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    let attachment = source.join("scratch/chat/pasted/input.txt");
    fs::create_dir_all(attachment.parent().unwrap()).unwrap();
    fs::write(&attachment, "user file bytes").unwrap();
    let project = source.join("project");
    fs::create_dir_all(&project).unwrap();
    let external = temporary.path().join("external-project");
    fs::create_dir_all(&external).unwrap();
    let database = Database::open_in_dir(&source).unwrap();
    let session =
        sessions::create_session(&database, Some("Saved chat".into()), None, None, None, None)
            .unwrap();
    database.conn().execute("INSERT INTO projects(path,name,created_at,last_opened_at) VALUES(?1,'inside',0,0), (?2,'outside',0,0)", params![project.to_string_lossy(), external.to_string_lossy()]).unwrap();
    database
        .conn()
        .execute(
            "INSERT INTO turns(id,session_id,status,started_at) VALUES ('live',?1,'running',0)",
            params![session.id],
        )
        .unwrap();
    database
        .conn()
        .execute(
            "INSERT INTO artifacts(session_id,path,op,updated_at) VALUES (?1,?2,'write',0)",
            params![session.id, attachment.to_string_lossy()],
        )
        .unwrap();
    database.conn().execute("INSERT INTO turn_queue(id,session_id,principal,input_hash,content,attachments_json,permission_mode,position,created_at) VALUES ('queued',?1,'user','hash',?2,?3,'ask',0,0)", params![session.id, attachment.to_string_lossy(), json!([{"ref":attachment}]).to_string()]).unwrap();
    database.conn().execute("INSERT INTO kv(ns,key,value_json,updated_at) VALUES ('projectMemory',?1,?2,0),('projectGroups','group',?3,0)", params![project.to_string_lossy(), json!({"content":attachment.to_string_lossy()}).to_string(), json!({"primaryPath":project,"roots":[{"path":project}],"detachedPaths":[source.join("removed")]}).to_string()]).unwrap();
    drop(database);
    let secrets = SecretStore::open(&source).unwrap();
    secrets.set("secret:test", "fixture-credential").unwrap();
    drop(secrets);
    let line = json!({"type":"message","id":"m1","blocks":[
        {"type":"text","text":attachment},
        {"type":"attachment","ref":attachment},
        {"type":"tool_call","args":{"path":attachment,"command":attachment,"content":attachment},"result":{"scratchReportPath":attachment,"text":attachment}}
    ]}).to_string();
    let compaction = json!({"type":"compaction","summary":attachment,"retainedTail":[{"blocks":[{"type":"attachment","ref":attachment}]}]}).to_string();
    let transcript = source.join("sessions/chat.jsonl");
    fs::create_dir_all(source.join("sessions")).unwrap();
    fs::create_dir_all(source.join("plugins")).unwrap();
    fs::write(&transcript, format!("{line}\n{compaction}\n{{\"type\":")).unwrap();
    fs::write(
        source.join("sessions/chat.revisions.jsonl"),
        format!(
            "{}\n",
            json!({"type":"revision","messages":[serde_json::from_str::<Value>(&line).unwrap()]})
        ),
    )
    .unwrap();
    fs::write(
        source.join("sessions/chat.inflight.json"),
        json!({"message":{"blocks":[{"ref":attachment}]}}).to_string(),
    )
    .unwrap();
    fs::write(
        source.join("session-message-outbox.json"),
        json!([{"message":{"attachments":[{"ref":attachment}],"content":attachment}}]).to_string(),
    )
    .unwrap();
    fs::write(
        source.join("plugins/registry.json"),
        json!([
            {"source":"installed","path":source.join("plugins/installed/example")},
            {"source":"dev","path":source.join("dev-source")},
            {"source":"builtin","path":external},
            {"source":"marketplace","path":format!("{}-other/plugins", source.display())}
        ])
        .to_string(),
    )
    .unwrap();
    copy_directory(&source, &destination);
    let original = fs::read(&transcript).unwrap();
    let key_before = fs::read(source.join("secrets/.machine-key")).unwrap();
    relocate(&source, &destination).unwrap();
    let moved_attachment = destination.join("scratch/chat/pasted/input.txt");
    let new_transcript = fs::read_to_string(destination.join("sessions/chat.jsonl")).unwrap();
    let lines: Vec<_> = new_transcript.lines().collect();
    let message: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(message["blocks"][1]["ref"], json!(moved_attachment));
    assert_eq!(message["blocks"][0]["text"], json!(attachment));
    assert_eq!(
        message["blocks"][2]["args"]["path"],
        json!(moved_attachment)
    );
    assert_eq!(message["blocks"][2]["args"]["command"], json!(attachment));
    assert_eq!(message["blocks"][2]["args"]["content"], json!(attachment));
    assert_eq!(
        message["blocks"][2]["result"]["scratchReportPath"],
        json!(moved_attachment)
    );
    let compacted: Value = serde_json::from_str(lines[1]).unwrap();
    assert_eq!(compacted["summary"], json!(attachment));
    assert_eq!(
        compacted["retainedTail"][0]["blocks"][0]["ref"],
        json!(moved_attachment)
    );
    assert_eq!(lines[2], "{\"type\":");
    let revision: Value = serde_json::from_str(
        fs::read_to_string(destination.join("sessions/chat.revisions.jsonl"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    assert_eq!(
        revision["messages"][0]["blocks"][1]["ref"],
        json!(moved_attachment)
    );
    assert_eq!(
        read_json(&destination.join("sessions/chat.inflight.json"))["message"]["blocks"][0]["ref"],
        json!(moved_attachment)
    );
    assert_eq!(
        read_json(&destination.join("session-message-outbox.json"))[0]["message"]["attachments"][0]
            ["ref"],
        json!(moved_attachment)
    );
    let plugins = read_json(&destination.join("plugins/registry.json"));
    assert_eq!(
        plugins[0]["path"],
        json!(destination.join("plugins/installed/example"))
    );
    assert_eq!(plugins[1]["path"], json!(source.join("dev-source")));
    assert_eq!(plugins[2]["path"], json!(external));
    assert_eq!(
        plugins[3]["path"],
        json!(format!("{}-other/plugins", source.display()))
    );
    let connection = Connection::open(destination.join("pi.sqlite")).unwrap();
    let inside: String = connection
        .query_row("SELECT path FROM projects WHERE name='inside'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        inside,
        crate::db::canonical_project_path(&destination.join("project").to_string_lossy()).unwrap()
    );
    let outside: String = connection
        .query_row(
            "SELECT path FROM projects WHERE name='outside'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(outside, external.to_string_lossy());
    let status: String = connection
        .query_row("SELECT status FROM turns WHERE id='live'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        status, "running",
        "offline relocation must not execute startup recovery"
    );
    let queued: String = connection
        .query_row("SELECT attachments_json FROM turn_queue", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&queued).unwrap()[0]["ref"],
        json!(moved_attachment)
    );
    let memory_key: String = connection
        .query_row("SELECT key FROM kv WHERE ns='projectMemory'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        memory_key,
        crate::db::canonical_project_path(&destination.join("project").to_string_lossy()).unwrap()
    );
    let group: String = connection
        .query_row(
            "SELECT value_json FROM kv WHERE ns='projectGroups'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&group).unwrap()["roots"][0]["path"],
        json!(destination.join("project"))
    );
    assert_eq!(
        SecretStore::open(&destination)
            .unwrap()
            .get("secret:test")
            .unwrap()
            .as_deref(),
        Some("fixture-credential")
    );
    assert_eq!(
        fs::read(destination.join("secrets/.machine-key")).unwrap(),
        key_before
    );
    assert_eq!(fs::read(&transcript).unwrap(), original);
    assert_eq!(fs::read(moved_attachment).unwrap(), b"user file bytes");
    drop(connection);
    // A retry is harmless even when the previous relocation finished fully.
    relocate(&source, &destination).unwrap();
}

#[test]
fn exact_path_boundaries_preserve_prose_prefix_neighbors_and_traversal() {
    let temporary = tempfile::tempdir().unwrap();
    let roots = Roots {
        source: temporary.path().join("old"),
        canonical_source: temporary.path().join("old"),
        project_source: temporary.path().join("old"),
        destination: temporary.path().join("new"),
    };
    let inside = roots.source.join("nested/file");
    let neighbor = format!("{}-other/file", roots.source.display());
    let traversal = roots.source.join("../external/file");
    let prose = format!("cat {}", inside.display());
    let mut value = json!({"path":inside, "ref":neighbor, "args":{"command":prose, "path":traversal}, "text":inside, "userCode":{"content":{"path":inside}}});
    assert!(roots.structured(&mut value));
    assert_eq!(value["path"], json!(roots.destination.join("nested/file")));
    assert_eq!(value["ref"], json!(neighbor));
    assert_eq!(value["args"]["path"], json!(traversal));
    assert_eq!(value["userCode"]["content"]["path"], json!(inside));
    assert_eq!(value["text"], json!(inside));
}

#[test]
fn refuses_overlapping_roots_and_malformed_complete_records() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(source.join("nested")).unwrap();
    assert!(relocate(&source, &source.join("nested")).is_err());
    fs::create_dir_all(destination.join("sessions")).unwrap();
    fs::write(destination.join("sessions/chat.jsonl"), b"not json\n").unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(
        fs::read(destination.join("sessions/chat.jsonl")).unwrap(),
        b"not json\n"
    );
}

#[cfg(unix)]
#[test]
fn refuses_symlinked_host_metadata_without_touching_external_files() {
    use std::os::unix::fs::symlink;
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&destination).unwrap();
    let external = temporary.path().join("external");
    fs::write(&external, "private fixture").unwrap();
    symlink(&external, destination.join("pi.sqlite")).unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(fs::read(external).unwrap(), b"private fixture");
}

#[test]
fn handles_legacy_schema_without_upgrading_or_creating_missing_tables() {
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&destination).unwrap();
    let database = Connection::open(destination.join("pi.sqlite")).unwrap();
    database.execute_batch("PRAGMA user_version=6; CREATE TABLE projects(id INTEGER PRIMARY KEY,path TEXT UNIQUE);").unwrap();
    database
        .execute(
            "INSERT INTO projects(path) VALUES (?1)",
            params![source.join("project").to_string_lossy()],
        )
        .unwrap();
    drop(database);
    relocate(&source, &destination).unwrap();
    let database = Connection::open(destination.join("pi.sqlite")).unwrap();
    let version: i64 = database
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 6);
    let path: String = database
        .query_row("SELECT path FROM projects", [], |row| row.get(0))
        .unwrap();
    assert_eq!(path, destination.join("project").to_string_lossy());
    let tables: i64 = database
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(tables, 1);
    assert!(!destination.join("sessions").exists());
    assert!(!destination.join("secrets").exists());
}

#[test]
fn project_capability_overrides_follow_the_moved_project_without_changing_globals() {
    use crate::agent_capabilities::{CapabilityLevel, CapabilityState};
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    let project = source.join("project").to_string_lossy().into_owned();
    let mut original = CapabilityState::new(&source, "skills");
    original
        .set_enabled(
            "skills",
            CapabilityLevel::Project,
            "analysis",
            Some(&project),
            false,
        )
        .unwrap();
    original
        .set_enabled(
            "skills",
            CapabilityLevel::Global,
            "global-analysis",
            None,
            false,
        )
        .unwrap();
    copy_directory(&source, &destination);
    relocate(&source, &destination).unwrap();
    let moved_project = destination.join("project").to_string_lossy().into_owned();
    let restored = CapabilityState::new(&destination, "skills");
    assert!(!restored.enabled(
        "skills",
        CapabilityLevel::Project,
        "analysis",
        Some(&moved_project)
    ));
    assert!(!restored.enabled("skills", CapabilityLevel::Global, "global-analysis", None));
    assert!(restored.enabled(
        "skills",
        CapabilityLevel::Project,
        "analysis",
        Some(&project)
    ));
    assert!(!original.enabled(
        "skills",
        CapabilityLevel::Project,
        "analysis",
        Some(&project)
    ));
}

#[test]
fn refuses_colliding_project_capability_keys_without_losing_an_override() {
    use crate::agent_capabilities::{CapabilityLevel, CapabilityState};
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(&source).unwrap();
    let mut original = CapabilityState::new(&source, "skills");
    for project in [source.join("project"), destination.join("project")] {
        original
            .set_enabled(
                "skills",
                CapabilityLevel::Project,
                "analysis",
                Some(&project.to_string_lossy()),
                false,
            )
            .unwrap();
    }
    copy_directory(&source, &destination);
    let file = destination.join("agent-capabilities/skills.json");
    let before = fs::read(&file).unwrap();
    assert!(relocate(&source, &destination).is_err());
    assert_eq!(fs::read(file).unwrap(), before);
}

/// CapabilityState keys on `normalize_project_path`. A remapped identity
/// written in any other spelling is never looked up again, and it no longer
/// compares equal to an identity that already exists for the destination.
#[test]
fn relocated_capability_identities_keep_the_capability_key_spelling() {
    use crate::agent_capabilities::{CapabilityLevel, CapabilityState};
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    fs::create_dir_all(&source).unwrap();
    let project = source.join("project");
    let mut original = CapabilityState::new(&source, "skills");
    original
        .set_enabled(
            "skills",
            CapabilityLevel::Project,
            "analysis",
            Some(&project.to_string_lossy()),
            false,
        )
        .unwrap();
    // Roots::remap answers in the destination's native spelling. On Windows
    // that spelling uses backslashes while the key uses forward slashes;
    // elsewhere a backslash in the synthetic destination reproduces the same
    // difference, so the check holds on every platform.
    let destination = PathBuf::from(format!(
        "{}\\new profile",
        temporary.path().join("unused").to_string_lossy()
    ));
    let canonical_source = source.canonicalize().unwrap();
    let roots = Roots {
        source: source.clone(),
        project_source: PathBuf::from(
            crate::db::normalize_project_path(&canonical_source.to_string_lossy()).unwrap(),
        ),
        canonical_source,
        destination: destination.clone(),
    };
    let file = destination.join("agent-capabilities").join("skills.json");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::copy(source.join("agent-capabilities").join("skills.json"), &file).unwrap();

    rewrite_capability_state(&file, &roots).unwrap();

    let moved_project = destination.join("project").to_string_lossy().into_owned();
    assert!(!CapabilityState::new(&destination, "skills").enabled(
        "skills",
        CapabilityLevel::Project,
        "analysis",
        Some(&moved_project)
    ));
}

#[test]
fn encoded_tool_images_remain_lossless_in_all_relocated_file_kinds() {
    use crate::transcripts::binary_storage::{decode, encode};
    let temporary = tempfile::tempdir().unwrap();
    let source = temporary.path().join("old");
    let destination = temporary.path().join("new");
    fs::create_dir_all(source.join("sessions")).unwrap();
    let old = source
        .join("scratch/screenshot.png")
        .to_string_lossy()
        .into_owned();
    let new = destination
        .join("scratch/screenshot.png")
        .to_string_lossy()
        .into_owned();
    let image = json!({"type":"image","data":"YWJjLw==","mimeType":"image/png"});
    let result =
        json!({"content":[image.clone()],"details":{"content":[image],"path":old},"note":"last"});
    let text =
        serde_json::to_string_pretty(&result)
            .unwrap()
            .replacen("{", "{\n  \"note\":\"first\",", 1);
    let record = json!({"type":"message","id":"m","role":"tool","blocks":[{"type":"tool_call","result":result,"text":text}],"createdAt":"2026-10-24T00:00:00Z"});
    let ui = json!({"id":"m","role":"tool","content":text,"toolResult":result});
    let line_files = [
        ("sessions/s.jsonl", record.clone()),
        (
            "sessions/s.revisions.jsonl",
            json!({"type":"revision","rootUserId":"u","revisionIndex":1,"messages":[record.clone()]}),
        ),
    ];
    for (name, value) in &line_files {
        fs::write(
            source.join(name),
            format!("{}\n", encode(value.clone()).unwrap()),
        )
        .unwrap();
    }
    fs::write(
        source.join("sessions/s.inflight.json"),
        encode(json!({"schema":1,"message":record}))
            .unwrap()
            .to_string(),
    )
    .unwrap();
    let outbox =
        json!([encode(json!({"key":"message:s:m","sessionId":"s","message":ui})).unwrap()]);
    for name in [
        "session-message-outbox.json",
        "session-message-outbox.dead-letter.json",
    ] {
        fs::write(source.join(name), outbox.to_string()).unwrap();
    }
    copy_directory(&source, &destination);
    relocate(&source, &destination).unwrap();
    let expected_text = text.replace(
        &serde_json::to_string(&old).unwrap(),
        &serde_json::to_string(&new).unwrap(),
    );
    for name in [
        "sessions/s.jsonl",
        "sessions/s.revisions.jsonl",
        "sessions/s.inflight.json",
        "session-message-outbox.json",
        "session-message-outbox.dead-letter.json",
    ] {
        let stored = fs::read_to_string(destination.join(name)).unwrap();
        assert_eq!(
            stored.matches("YWJjLw==").count(),
            1,
            "{name} must retain one physical image"
        );
        let raw: Value = serde_json::from_str(&stored).unwrap();
        let decoded = decode(if raw.is_array() { raw[0].clone() } else { raw }).unwrap();
        let (actual_result, actual_text) = if name.contains("outbox") {
            (
                &decoded["message"]["toolResult"],
                &decoded["message"]["content"],
            )
        } else {
            let message = if name.contains("revisions") {
                &decoded["messages"][0]
            } else if name.contains("inflight") {
                &decoded["message"]
            } else {
                &decoded
            };
            (
                &message["blocks"][0]["result"],
                &message["blocks"][0]["text"],
            )
        };
        assert_eq!(actual_result["details"]["path"], new, "{name}");
        assert_eq!(actual_result["content"][0]["data"], "YWJjLw==");
        assert_eq!(actual_text, &Value::String(expected_text.clone()), "{name}");
        assert_eq!(
            fs::read_to_string(source.join(name))
                .unwrap()
                .matches("YWJjLw==")
                .count(),
            1
        );
    }
}
