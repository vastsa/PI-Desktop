use super::*;
use serde_json::json;

fn new_test_db() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    (dir, db)
}

fn new_session(db: &Database, title: &str) -> crate::sessions::SessionSummary {
    crate::sessions::create_session(db, Some(title.into()), None, None, None, None).unwrap()
}

#[test]
fn controlled_session_state_crud_fork_legacy_import_and_post_delete_rejection() {
    let (_dir, db) = new_test_db();
    let s1 = new_session(&db, "S1");
    let s2 = new_session(&db, "S2");

    // Seed a legacy kv.json to verify automatic one-time SQLite migration.
    let legacy_path = legacy_kv_file_path(db.data_dir(), &s1.id).unwrap();
    fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
    fs::write(&legacy_path, r#"{"legacyKey":"migrated"}"#).unwrap();
    assert_eq!(
        state_get(&db, &s1.id, "legacyKey").unwrap(),
        Some(json!("migrated"))
    );
    assert!(!legacy_path.exists(), "legacy kv.json removed after import");

    state_set(&db, &s1.id, "attempts", json!(3)).unwrap();
    state_write_file(&db, &s1.id, "report.md", "# OK").unwrap();
    assert_eq!(state_get(&db, &s1.id, "attempts").unwrap(), Some(json!(3)));
    assert_eq!(
        state_list(&db, &s1.id).unwrap(),
        vec!["attempts".to_string(), "legacyKey".to_string()]
    );
    assert_eq!(
        state_read_file(&db, &s1.id, "report.md")
            .unwrap()
            .as_deref(),
        Some("# OK")
    );
    assert!(state_write_file(&db, &s1.id, "../escape.txt", "x").is_err());

    // Fork copies both SQLite KV and files independently.
    fork_session_state(&db, &s1.id, &s2.id).unwrap();
    state_set(&db, &s2.id, "attempts", json!(4)).unwrap();
    assert_eq!(state_get(&db, &s1.id, "attempts").unwrap(), Some(json!(3)));
    assert_eq!(state_get(&db, &s2.id, "attempts").unwrap(), Some(json!(4)));
    assert_eq!(
        state_read_file(&db, &s2.id, "report.md")
            .unwrap()
            .as_deref(),
        Some("# OK")
    );
    assert!(state_delete_file(&db, &s2.id, "report.md").unwrap());
    assert_eq!(state_read_file(&db, &s2.id, "report.md").unwrap(), None);

    // Hard delete cleans SQLite KV (via CASCADE) and disk files, and prevents resurrection.
    assert!(crate::sessions::delete_session(&db, &s1.id).unwrap());
    let kv_left: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM session_expert_kv WHERE session_id = ?1",
            params![s1.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(kv_left, 0);
    assert!(!session_root_dir(db.data_dir(), &s1.id).unwrap().exists());
    let err = state_set(&db, &s1.id, "resurrect", json!(true)).unwrap_err();
    assert!(err.to_string().contains("SESSION_NOT_FOUND"));
    let err = state_get(&db, &s1.id, "attempts").unwrap_err();
    assert!(err.to_string().contains("SESSION_NOT_FOUND"));

    // Soft-deleted session also rejects state access.
    db.conn()
        .execute(
            "UPDATE sessions SET deleted_at = 1 WHERE id = ?1",
            params![s2.id],
        )
        .unwrap();
    let err = state_get(&db, &s2.id, "attempts").unwrap_err();
    assert!(err.to_string().contains("SESSION_NOT_FOUND"));
}

#[test]
fn safe_state_file_name_blocks_windows_devices_and_cap_enforced() {
    for bad in [
        "",
        ".",
        "..",
        "a/b",
        "a\\b",
        "CON",
        "con.txt",
        "PRN",
        "aux.md",
        "NUL.json",
        "COM1",
        "com9.log",
        "LPT1",
        "lpt9.txt",
        "trailing.",
        "trailing ",
        "bad\x07name",
    ] {
        assert!(
            safe_state_file_name(bad).is_err(),
            "expected {bad:?} to be rejected"
        );
    }
    for ok in ["report.md", "console.txt", "com10.txt", "notes_v2.json"] {
        assert!(safe_state_file_name(ok).is_ok(), "expected {ok:?} allowed");
    }

    let (_dir, db) = new_test_db();
    let s = new_session(&db, "Cap");
    for i in 0..MAX_SESSION_STATE_FILES {
        state_write_file(&db, &s.id, &format!("f_{i}.txt"), "x").unwrap();
    }
    // Updating an existing file is still allowed at the cap.
    state_write_file(&db, &s.id, "f_0.txt", "updated").unwrap();
    // Creating a 257th distinct file is rejected with LIMIT_EXCEEDED.
    let err = state_write_file(&db, &s.id, "overflow.txt", "x").unwrap_err();
    assert!(err.to_string().contains("LIMIT_EXCEEDED"));
}

#[test]
fn binding_validation_enforces_strict_identifier_rules() {
    let valid = SessionExpertBinding {
        plugin_id: "acme.rust-tools_1".into(),
        expert_id: "rust-reviewer.v2".into(),
        bound_version: "2.1.0-rc1".into(),
    };
    assert!(validate_binding(&valid).is_ok());

    for bad in [
        SessionExpertBinding {
            plugin_id: "../escape".into(),
            ..valid.clone()
        },
        SessionExpertBinding {
            plugin_id: "trailing.".into(),
            ..valid.clone()
        },
        SessionExpertBinding {
            expert_id: "UpperCase".into(),
            ..valid.clone()
        },
        SessionExpertBinding {
            expert_id: "1starts-digit".into(),
            ..valid.clone()
        },
        SessionExpertBinding {
            bound_version: "-bad".into(),
            ..valid.clone()
        },
        SessionExpertBinding {
            bound_version: "v1/../../x".into(),
            ..valid
        },
    ] {
        assert!(validate_binding(&bad).is_err(), "should reject {bad:?}");
    }
}

#[test]
fn legacy_kv_json_preserved_on_corrupt_non_object_or_invalid_key() {
    let (_dir, db) = new_test_db();

    // 1. Corrupt JSON must fail and preserve kv.json on disk.
    let s1 = new_session(&db, "CorruptKV");
    let p1 = legacy_kv_file_path(db.data_dir(), &s1.id).unwrap();
    fs::create_dir_all(p1.parent().unwrap()).unwrap();
    fs::write(&p1, "{not-valid-json").unwrap();
    assert!(state_get(&db, &s1.id, "any").is_err());
    assert!(p1.exists(), "corrupt kv.json must be preserved");

    // 2. Non-object JSON must fail and preserve kv.json on disk.
    let s2 = new_session(&db, "ArrayKV");
    let p2 = legacy_kv_file_path(db.data_dir(), &s2.id).unwrap();
    fs::create_dir_all(p2.parent().unwrap()).unwrap();
    fs::write(&p2, "[1, 2, 3]").unwrap();
    assert!(state_list(&db, &s2.id).is_err());
    assert!(p2.exists(), "non-object kv.json must be preserved");

    // 3. Oversized or empty key must fail atomically and preserve kv.json on disk.
    let s3 = new_session(&db, "OversizedKeyKV");
    let p3 = legacy_kv_file_path(db.data_dir(), &s3.id).unwrap();
    fs::create_dir_all(p3.parent().unwrap()).unwrap();
    let long_key = "k".repeat(MAX_SESSION_STATE_KEY_CHARS + 1);
    fs::write(
        &p3,
        serde_json::to_string(&json!({ "okKey": 1, long_key: 2 })).unwrap(),
    )
    .unwrap();
    assert!(state_list(&db, &s3.id).is_err());
    assert!(p3.exists(), "kv.json with oversized key must be preserved");
    let imported: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM session_expert_kv WHERE session_id = ?1",
            params![s3.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(imported, 0, "failed import must not partially write rows");
}

#[test]
fn confirmation_create_resolve_and_list_filters_are_strictly_validated() {
    let (_dir, db) = new_test_db();
    let mut s = new_session(&db, "Confirm");
    let binding = SessionExpertBinding {
        plugin_id: "acme.rust".into(),
        expert_id: "rust-reviewer".into(),
        bound_version: "1.0.0".into(),
    };
    bind_created_session(&db, &mut s, Some(&binding)).unwrap();

    let make = |title: &str, summary: &str, preview: Option<&str>, actions: &Value| {
        create_confirmation(
            &db,
            CreateConfirmationInput {
                session_id: &s.id,
                turn_id: "t1",
                check_id: "perf",
                plugin_id: "acme.rust",
                expert_id: "rust-reviewer",
                expert_label: "Rust Reviewer",
                expert_version: "1.0.0",
                kind: "expert_confirmation",
                title,
                summary,
                preview_file_path: preview,
                actions,
            },
        )
    };

    let valid_actions = json!([
        { "id": "approve", "label": "Approve" },
        { "id": "revise", "label": "Request changes", "allowNote": true }
    ]);

    // Invalid previewFilePath values must be rejected.
    for bad_path in [
        "",
        "/etc/passwd",
        "\\\\server\\share\\x",
        "C:\\Windows\\win.ini",
        "../outside.md",
        "dir/../../outside.md",
        "bad\0path.md",
        "bad\npath.md",
    ] {
        let err = make("Confirm", "summary", Some(bad_path), &valid_actions).unwrap_err();
        assert!(
            err.to_string().contains("INVALID_ARGUMENT"),
            "previewFilePath {bad_path:?} must fail"
        );
    }

    // Invalid titles, summaries, and actions must be rejected.
    assert!(make("   ", "ok", None, &valid_actions).is_err());
    assert!(make(&"a".repeat(257), "ok", None, &valid_actions).is_err());
    assert!(make("ok", &"s".repeat(8_193), None, &valid_actions).is_err());
    assert!(make("ok", "ok", None, &json!([])).is_err());
    assert!(make(
        "ok",
        "ok",
        None,
        &json!([
            { "id": "dup", "label": "One" },
            { "id": "dup", "label": "Two" }
        ])
    )
    .is_err());

    // Create valid confirmation.
    let created = make(
        "Review diff",
        "Benchmarks passed",
        Some("reports/bench.md"),
        &valid_actions,
    )
    .unwrap();
    assert_eq!(created.status, "pending");

    // Unknown actionId rejected with INVALID_ARGUMENT.
    let err =
        resolve_confirmation(&db, &created.confirmation_id, &s.id, "forged", None).unwrap_err();
    assert!(err.to_string().contains("INVALID_ARGUMENT"));

    // Note on an action without allowNote: true rejected with INVALID_ARGUMENT.
    let err = resolve_confirmation(
        &db,
        &created.confirmation_id,
        &s.id,
        "approve",
        Some("sneaky note"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("INVALID_ARGUMENT"));

    // Oversized note rejected even when allowNote is true.
    let huge_note = "n".repeat(4_097);
    let err = resolve_confirmation(
        &db,
        &created.confirmation_id,
        &s.id,
        "revise",
        Some(&huge_note),
    )
    .unwrap_err();
    assert!(err.to_string().contains("INVALID_ARGUMENT"));

    // Valid resolve with allowNote: true succeeds.
    let resolved = resolve_confirmation(
        &db,
        &created.confirmation_id,
        &s.id,
        "revise",
        Some("Please add a benchmark for cold cache"),
    )
    .unwrap();
    assert_eq!(resolved.status, "resolved");
    assert_eq!(resolved.selected_action_id.as_deref(), Some("revise"));
    assert_eq!(
        resolved.note.as_deref(),
        Some("Please add a benchmark for cold cache")
    );

    // Status filter works and validates values.
    assert!(list_confirmations(&db, &s.id, Some(&["pending".into()]))
        .unwrap()
        .is_empty());
    assert_eq!(
        list_confirmations(&db, &s.id, Some(&["resolved".into()]))
            .unwrap()
            .len(),
        1
    );
    assert_eq!(list_confirmations(&db, &s.id, None).unwrap().len(), 1);
    assert!(list_confirmations(&db, &s.id, Some(&["bogus".into()])).is_err());
}

#[test]
fn confirmation_create_rejects_missing_deleted_unbound_and_mismatched_sessions() {
    let (_dir, db) = new_test_db();
    let valid_actions = json!([{ "id": "ok", "label": "OK" }]);

    // 1. Nonexistent session -> SESSION_NOT_FOUND
    let err = create_confirmation(
        &db,
        CreateConfirmationInput {
            session_id: "does-not-exist",
            turn_id: "t1",
            check_id: "c1",
            plugin_id: "acme.rust",
            expert_id: "rust-reviewer",
            expert_label: "Rust Reviewer",
            expert_version: "1.0.0",
            kind: "expert_confirmation",
            title: "Confirm",
            summary: "ok",
            preview_file_path: None,
            actions: &valid_actions,
        },
    )
    .unwrap_err();
    assert!(err.to_string().contains("SESSION_NOT_FOUND"));

    // 2. Unbound session -> INVALID_ARGUMENT
    let unbound = new_session(&db, "Unbound");
    let err = create_confirmation(
        &db,
        CreateConfirmationInput {
            session_id: &unbound.id,
            turn_id: "t1",
            check_id: "c1",
            plugin_id: "acme.rust",
            expert_id: "rust-reviewer",
            expert_label: "Rust Reviewer",
            expert_version: "1.0.0",
            kind: "expert_confirmation",
            title: "Confirm",
            summary: "ok",
            preview_file_path: None,
            actions: &valid_actions,
        },
    )
    .unwrap_err();
    assert!(err.to_string().contains("INVALID_ARGUMENT"));

    // 3. Mismatched expert identity -> INVALID_ARGUMENT and does not cancel valid pending confirmation.
    let mut bound = new_session(&db, "Bound");
    bind_created_session(
        &db,
        &mut bound,
        Some(&SessionExpertBinding {
            plugin_id: "acme.rust".into(),
            expert_id: "rust-reviewer".into(),
            bound_version: "1.0.0".into(),
        }),
    )
    .unwrap();
    let pending = create_confirmation(
        &db,
        CreateConfirmationInput {
            session_id: &bound.id,
            turn_id: "t1",
            check_id: "c1",
            plugin_id: "acme.rust",
            expert_id: "rust-reviewer",
            expert_label: "Rust Reviewer",
            expert_version: "1.0.0",
            kind: "expert_confirmation",
            title: "Original",
            summary: "ok",
            preview_file_path: None,
            actions: &valid_actions,
        },
    )
    .unwrap();
    let err = create_confirmation(
        &db,
        CreateConfirmationInput {
            session_id: &bound.id,
            turn_id: "t1",
            check_id: "c1",
            plugin_id: "acme.other",
            expert_id: "other-expert",
            expert_label: "Other",
            expert_version: "1.0.0",
            kind: "expert_confirmation",
            title: "Spoofed",
            summary: "ok",
            preview_file_path: None,
            actions: &valid_actions,
        },
    )
    .unwrap_err();
    assert!(err.to_string().contains("INVALID_ARGUMENT"));
    assert_eq!(
        get_confirmation(&db, &pending.confirmation_id)
            .unwrap()
            .unwrap()
            .status,
        "pending"
    );

    // 4. Soft-deleted session -> SESSION_NOT_FOUND
    db.conn()
        .execute(
            "UPDATE sessions SET deleted_at = 1 WHERE id = ?1",
            params![bound.id],
        )
        .unwrap();
    let err = create_confirmation(
        &db,
        CreateConfirmationInput {
            session_id: &bound.id,
            turn_id: "t2",
            check_id: "c1",
            plugin_id: "acme.rust",
            expert_id: "rust-reviewer",
            expert_label: "Rust Reviewer",
            expert_version: "1.0.0",
            kind: "expert_confirmation",
            title: "Deleted",
            summary: "ok",
            preview_file_path: None,
            actions: &valid_actions,
        },
    )
    .unwrap_err();
    assert!(err.to_string().contains("SESSION_NOT_FOUND"));
}

#[test]
fn startup_fence_interrupts_pending_confirmations_and_pauses_goal() {
    let (_dir, db) = new_test_db();
    let mut s = new_session(&db, "S");
    bind_created_session(
        &db,
        &mut s,
        Some(&SessionExpertBinding {
            plugin_id: "acme.rust".into(),
            expert_id: "rust-reviewer".into(),
            bound_version: "1.0.0".into(),
        }),
    )
    .unwrap();
    let sid = s.id;
    let (_slot, started_goal) =
        crate::task_slot::start_goal(&db, &sid, "Finish release".to_string(), None, None).unwrap();
    let rev_before = started_goal.revision;
    let created = create_confirmation(
        &db,
        CreateConfirmationInput {
            session_id: &sid,
            turn_id: "t1",
            check_id: "perf",
            plugin_id: "acme.rust",
            expert_id: "rust-reviewer",
            expert_label: "Expert",
            expert_version: "1.0.0",
            kind: "expert_confirmation",
            title: "Confirm?",
            summary: "230ms",
            preview_file_path: None,
            actions: &json!([{ "id": "accept", "label": "Accept" }]),
        },
    )
    .unwrap();
    assert_eq!(created.status, "pending");

    let count = interrupt_pending_on_startup(&db).unwrap();
    assert_eq!(count, 1);

    let after = get_confirmation(&db, &created.confirmation_id)
        .unwrap()
        .unwrap();
    assert_eq!(after.status, "interrupted");
    assert!(resolve_confirmation(&db, &created.confirmation_id, &sid, "accept", None).is_err());

    let phase: String = db
        .conn()
        .query_row(
            "SELECT task_phase FROM sessions WHERE id = ?1",
            [&sid],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(phase, "paused");

    let goal_after = crate::session_goals::read_goal(&db, &sid).unwrap().unwrap();
    assert_eq!(goal_after.status, crate::session_goals::GoalStatus::Paused);
    assert_eq!(
        goal_after.revision,
        rev_before + 1,
        "pausing active Goal on startup fence must increment CAS revision"
    );
}

#[test]
fn fork_inherits_expert_copies_state_resets_task_and_delete_cleans_state() {
    let (_dir, db) = new_test_db();
    let mut parent = crate::sessions::create_session(
        &db,
        Some("Parent".into()),
        Some("ptc".into()),
        None,
        None,
        None,
    )
    .unwrap();
    let binding = SessionExpertBinding {
        plugin_id: "acme.expert".into(),
        expert_id: "rust-reviewer".into(),
        bound_version: "1.2.0".into(),
    };
    bind_created_session(&db, &mut parent, Some(&binding)).unwrap();
    crate::task_slot::enter_plan(&db, &parent.id, Some(".pi/plan/p.md")).unwrap();
    state_set(&db, &parent.id, "cursor", json!(42)).unwrap();
    state_write_file(&db, &parent.id, "notes.md", "hello").unwrap();

    // Verify single-session O(1) lookup hydrates orthogonal metadata directly.
    let parent_summary = crate::sessions::session_summary(&db, &parent.id)
        .unwrap()
        .unwrap();
    assert_eq!(parent_summary.epoch, Some(2));
    assert_eq!(parent_summary.base_mode.as_deref(), Some("ptc"));
    assert_eq!(parent_summary.expert, Some(binding.clone()));
    assert!(matches!(
        parent_summary.task,
        Some(SessionTaskSlot::Plan {
            file_path: Some(ref p),
            ref phase,
            ..
        }) if p == ".pi/plan/p.md" && phase == "writing"
    ));

    let crate::sessions::ForkSessionResult::Created(forked) =
        crate::sessions::fork_session_through(&db, &parent.id, None, None).unwrap()
    else {
        panic!("expected forked session");
    };
    assert_eq!(forked.summary.base_mode.as_deref(), Some("ptc"));
    assert_eq!(forked.summary.expert, Some(binding.clone()));
    assert_eq!(forked.summary.task, Some(SessionTaskSlot::None));
    assert_eq!(
        read_binding(&db, &forked.summary.id).unwrap(),
        Some(binding)
    );
    assert_eq!(
        state_get(&db, &forked.summary.id, "cursor").unwrap(),
        Some(json!(42))
    );
    assert_eq!(
        state_read_file(&db, &forked.summary.id, "notes.md").unwrap(),
        Some("hello".into())
    );

    // Mutating child state does not affect parent, and deleting child cleans only child state.
    state_set(&db, &forked.summary.id, "cursor", json!(99)).unwrap();
    assert_eq!(
        state_get(&db, &parent.id, "cursor").unwrap(),
        Some(json!(42))
    );
    assert!(crate::sessions::delete_session(&db, &forked.summary.id).unwrap());
    assert!(!session_root_dir(db.data_dir(), &forked.summary.id)
        .unwrap()
        .exists());
    assert!(session_root_dir(db.data_dir(), &parent.id)
        .unwrap()
        .exists());

    // plugin_sessions purge must also remove on-disk expert state.
    crate::plugin_sessions::delete(
        &db,
        "acme.admin",
        crate::plugin_sessions::SessionScope::All,
        &json!({ "sessionId": parent.id, "mode": "purge" }),
    )
    .unwrap();
    assert!(!session_root_dir(db.data_dir(), &parent.id)
        .unwrap()
        .exists());
}
