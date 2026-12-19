use super::*;

#[test]
fn truncate_from_preserves_the_thread_and_run_at_approval_and_manual_start() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    let draft = start_run(&fx, &sid, &turn).run;
    append_draft_thread(&fx, &sid, &turn);
    let proposed = submit(&fx, &draft, &turn, &[("plan", "Reviewed scope.")]).run;
    let messages = || {
        let session = sessions::get_session(&fx.db, &sid).unwrap().unwrap();
        json!(session.messages)
    };
    let original = messages();
    assert_eq!(original.as_array().unwrap().len(), 2);
    let assert_refused = |run: &ModeRun, kind: &str| {
        assert_eq!(run.wire()["workflowDecision"]["kind"], kind);
        for (id, count) in [(Some("u1"), None), (None, Some(0))] {
            let error = sessions::truncate_from(&fx.db, &sid, id, count).unwrap_err();
            assert!(error.to_string().starts_with("MODE_CLAIM_REJECTED:"));
            assert_eq!(messages(), original);
            assert!(sessions::list_message_revisions(&fx.db, &sid, "u1")
                .unwrap()
                .is_empty());
            assert_eq!(open_run(&fx.db, &sid).unwrap().unwrap().wire(), run.wire());
        }
    };
    assert_refused(&proposed, "approval");
    assert!(
        sessions::running_turn(&fx.db, &sid).unwrap(),
        "must not abort the submitting turn"
    );
    sessions::end_turn(&fx.db, &turn, "completed", None, None, false).unwrap();
    let waiting = settle(&fx, &proposed, &turn, TurnOutcome::Completed).run;
    assert_refused(&waiting, "approval");
    let approved = decide(&fx, &waiting, Some(1), ResolveAction::Approve)
        .unwrap()
        .run;
    assert_refused(&approved, "start");

    // Same composed run, no outstanding decision: a rewrite is legitimate.
    let started = decide(&fx, &approved, Some(1), ResolveAction::Start).unwrap();
    assert!(started.run.workflow_decision.is_none());
    let cut = sessions::truncate_from(&fx.db, &sid, Some("u1"), None).unwrap();
    assert_eq!((cut.kept_count, cut.discarded_count), (0, 2));
    assert_eq!(cut.revision.unwrap().revision_count, 2);
    assert!(claim(&fx, &started.run, "replacement", Origin::User).claimed);
}

#[test]
fn history_mutations_wait_for_artifact_approval_and_manual_start() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let other = session(&fx, "agent");
    let prior = serde_json::from_value(json!({
        "id": "u1", "role": "user", "content": "Original request",
        "createdAt": "2025-05-01T00:00:00Z"
    }))
    .unwrap();
    let first = std::slice::from_ref(&prior);
    sessions::save_message_revision(&fx.db, &sid, "u1", first, false).unwrap();
    let mut other_prompt = prior.clone();
    other_prompt.id = "other-prompt".into();
    sessions::append_message(&fx.db, &other, &other_prompt, None).unwrap();
    let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    let draft = start_run(&fx, &sid, &turn).run;
    append_draft_thread(&fx, &sid, &turn);
    let mut pending = prior.clone();
    pending.id = "pending-prompt".into();
    sessions::append_message(&fx.db, &sid, &pending, Some(&turn)).unwrap();
    let proposed = submit(&fx, &draft, &turn, &[("plan", "Reviewed scope.")]).run;
    sessions::end_turn(&fx.db, &turn, "completed", None, None, false).unwrap();
    let waiting = settle(&fx, &proposed, &turn, TurnOutcome::Completed).run;
    let saved_history = || {
        let detail = sessions::get_session(&fx.db, &sid).unwrap().unwrap();
        let revisions = sessions::list_message_revisions(&fx.db, &sid, "u1").unwrap();
        json!([detail.messages, revisions])
    };
    let before = saved_history();
    assert_eq!(before[0][0]["content"], "ship it");
    let assert_refused = |run: &ModeRun| {
        for (action, result) in [
            (
                "delete",
                sessions::delete_message(&fx.db, &sid, "u1").map(|_| ()),
            ),
            (
                "retract",
                sessions::retract_pending_prompt(&fx.db, &sid, &pending.id, Some(&turn))
                    .map(|_| ()),
            ),
            (
                "canonical switch",
                sessions::activate_message_revision_canonical(&fx.db, &sid, "u1", 1).map(|_| ()),
            ),
            (
                "legacy switch",
                sessions::activate_message_revision(&fx.db, &sid, "u1", 1, &[]).map(|_| ()),
            ),
            ("replace", sessions::replace_messages(&fx.db, &sid, &[])),
            (
                "save",
                sessions::save_message_revision(&fx.db, &sid, "u1", first, true).map(|_| ()),
            ),
            (
                "refresh",
                sessions::refresh_message_revision(&fx.db, &sid, "u1", 1, first).map(|_| ()),
            ),
        ] {
            assert!(
                matches!(&result, Err(error) if error.to_string().starts_with("MODE_CLAIM_REJECTED:")),
                "{action}: {result:?}"
            );
        }
        assert_eq!(saved_history(), before);
        assert_eq!(open_run(&fx.db, &sid).unwrap().unwrap().wire(), run.wire());
    };
    assert_refused(&waiting);
    assert!(
        sessions::delete_message(&fx.db, &other, "other-prompt")
            .unwrap()
            .deleted
    );

    // A fork makes a separate session and gives it no pending decision.
    let sessions::ForkSessionResult::Created(child) =
        sessions::fork_session_through(&fx.db, &sid, None, Some("a1")).unwrap()
    else {
        panic!("expected a separate session");
    };
    assert!(open_run(&fx.db, &child.summary.id).unwrap().is_none());
    assert_eq!(saved_history(), before);

    let approved = decide(&fx, &waiting, Some(1), ResolveAction::Approve)
        .unwrap()
        .run;
    assert_eq!(approved.wire()["workflowDecision"]["kind"], "start");
    assert_refused(&approved);
    let started = decide(&fx, &approved, Some(1), ResolveAction::Start)
        .unwrap()
        .run;
    assert!(started.workflow_decision.is_none());
    let restored = sessions::activate_message_revision_canonical(&fx.db, &sid, "u1", 1).unwrap();
    assert_eq!(restored[0].content, "Original request");
    assert!(
        sessions::delete_message(&fx.db, &sid, "u1")
            .unwrap()
            .deleted
    );
}

#[test]
fn truncate_from_still_archives_a_legacy_ask_gate_thread() {
    let fx = fixture();
    let recipe = super::super::tests::definition(
        "review",
        "contract",
        json!([{ "id": "draft", "permission": "contract", "exit": [{ "kind": "ask" }] }]),
    );
    let sid = configure_recipe(&fx, &recipe);
    let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    let draft = start_run(&fx, &sid, &turn).run;
    append_draft_thread(&fx, &sid, &turn);
    let asked = super::super::tests::complete(&fx, &draft, &turn, None).unwrap();
    sessions::end_turn(&fx.db, &turn, "completed", None, None, false).unwrap();
    let waiting = settle(&fx, &asked.run, &turn, TurnOutcome::Completed).run;
    assert_eq!(waiting.wire()["waitReason"], "approval");
    assert!(waiting.workflow_decision.is_none());
    let cut = sessions::truncate_from(&fx.db, &sid, Some("u1"), None).unwrap();
    assert_eq!((cut.kept_count, cut.discarded_count), (0, 2));
    assert_eq!(cut.revision.unwrap().active_revision, 2);
    let revisions = sessions::list_message_revisions(&fx.db, &sid, "u1").unwrap();
    assert_eq!(revisions.len(), 1);
    assert!(claim(&fx, &waiting, "replacement", Origin::User).claimed);
}
