use super::*;
use crate::turn_queue::{self, QueuedTurnInput};

fn task(db: &Database, parent: &str, worker: &str, plugin: &str) -> Message {
    send_record(
        db,
        &json!({"sourceSessionId":parent,"pluginId":plugin,"content":"Inspect",
        "idempotencyKey":Uuid::new_v4().to_string()}),
        worker,
        "task",
    )
    .unwrap()
}

fn complete(db: &Database, task: &Message, report: &str) -> Message {
    let worker = &task.target_session_id;
    let turn = begin_turn(db, worker, &task.id, None, None).unwrap();
    sessions::append_message(db, worker, &ui("user", &task.content), Some(&turn)).unwrap();
    sessions::append_message(db, worker, &ui("assistant", report), Some(&turn)).unwrap();
    sessions::end_turn(db, &turn, "completed", None, None, false).unwrap();
    let receipt = settle_turn(db, &turn).unwrap().unwrap();
    assert_eq!(settle_turn(db, &turn).unwrap().unwrap().id, receipt.id);
    assert_eq!(receipt.reply_to_message_id.as_ref(), Some(&task.id));
    assert!(!receipt.notify_on_completion);
    receipt
}

fn receipt(db: &Database, parent: &str, worker: &str, report: &str) -> Message {
    complete(db, &task(db, parent, worker, "plugin"), report)
}

fn admission(session: &str, id: Option<&str>, text: &str) -> QueuedTurnInput {
    serde_json::from_value(json!({"id":Uuid::new_v4().to_string(),"sessionId":session,"principal":"desktop",
        "idempotencyKey":Uuid::new_v4().to_string(),"inputHash":format!("admitted:{text}"),"content":text,
        "sessionMessageId":id,"permissionMode":"ask"})).unwrap()
}

fn pending(db: &Database, session: &str) -> Vec<Message> {
    repository::pending_callbacks(db, Some(session)).unwrap()
}

fn status(db: &Database, message: &Message) -> String {
    get(db, &message.id).unwrap().unwrap().status
}

#[test]
fn queued_reports_get_one_claim_one_persisted_input_and_individual_results() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let parent = session(&db, "Parent");
    let a = session(&db, "Worker");
    let b = session(&db, "Worker"); // Same title is not the same sender.
    let ta = task(&db, &parent, &a, "plugin");
    let tb = task(&db, &parent, &b, "plugin");
    let later = task(&db, &parent, &b, "plugin");
    let ra = complete(&db, &ta, "first\nwith details");
    let req = admission(&parent, Some(&ra.id), "stale untrusted queue text");
    let q = turn_queue::push(&db, req.clone()).unwrap();
    assert_eq!(q.content, ra.content);
    let user = turn_queue::push(&db, admission(&parent, None, &ra.content)).unwrap();
    let rb = complete(&db, &tb, "second");
    assert_ne!(ra.id, rb.id);
    assert_eq!(rb.dispatch_id.as_ref(), Some(&ra.id));
    assert_eq!(pending(&db, &parent).len(), 1);
    assert!(
        begin_delivery(&db, &parent, &rb.id, None, None, None).is_err(),
        "a member cannot start a second turn"
    );
    let preview = format!("{}\n\n{}", ra.content, rb.content);
    let rows = turn_queue::list(&db, Some(&parent)).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].content, preview);
    assert_eq!(rows[0].input_hash, q.input_hash);
    assert_eq!(turn_queue::push(&db, req).unwrap(), rows[0]);
    assert_eq!(rows[1], user);
    let (turn, frozen, ceiling) =
        begin_delivery(&db, &parent, &ra.id, None, None, Some("auto")).unwrap();
    assert_eq!(ceiling, "ask");
    assert_eq!(turn_count(&db, &parent), 1);
    assert_eq!(turn_queue::list(&db, Some(&parent)).unwrap(), vec![user]);
    assert_eq!(frozen.content, preview);
    assert_eq!(frozen.origin["messageId"], ra.id);
    assert_eq!(
        frozen.origin["completionSources"],
        json!([
            {"sourceSessionId":a,"sourceTitle":"Worker","messageId":ra.id,"replyToMessageId":ta.id},
            {"sourceSessionId":b,"sourceTitle":"Worker","messageId":rb.id,"replyToMessageId":tb.id}
        ])
    );
    assert!(begin_delivery(&db, &parent, &ra.id, None, None, None).is_err());
    let rc = complete(&db, &later, "after the claim");
    assert_eq!(rc.dispatch_id.as_ref(), Some(&rc.id));
    assert_eq!(pending(&db, &parent)[0].id, rc.id);
    assert!(sessions::append_message(&db, &parent, &ui("user", &ra.content), Some(&turn)).is_err());
    let mut msg = ui("user", &frozen.content);
    msg.session_message = Some(json!({"kind":"task","completionSources":[]}));
    sessions::append_message(&db, &parent, &msg, Some(&turn)).unwrap();
    let persisted = sessions::get_session(&db, &parent)
        .unwrap()
        .unwrap()
        .messages;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0].content, preview);
    assert_eq!(persisted[0].session_message.as_ref(), Some(&frozen.origin));
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(settle_turn(&db, &turn).unwrap().is_none());
    for r in [&ra, &rb] {
        let result = handle(
            &db,
            "session.collaboration.result",
            &json!({"sessionId":parent,"messageId":r.id}),
        )
        .unwrap();
        assert_eq!(result["ready"], true);
        assert_eq!(result["message"]["turnId"], turn);
        assert_eq!(result["message"]["content"], r.content);
        assert_eq!(
            result["message"]["replyToMessageId"],
            json!(r.reply_to_message_id)
        );
    }
    assert_eq!(
        get(&db, &ta.id).unwrap().unwrap().result.as_deref(),
        Some("first\nwith details")
    );
    let (_, single, _) = begin_delivery(&db, &parent, &rc.id, None, None, None).unwrap();
    assert!(single.origin.get("completionSources").is_none());
    assert_eq!(single.content, rc.content);
}

#[test]
fn permissions_plugins_hops_and_targets_bound_batches_without_affecting_explicit_input() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let p = session(&db, "Parent");
    let other = session(&db, "Other");
    let worker = session(&db, "Worker");
    let plain = task(&db, &p, &worker, "plugin");
    let ra = complete(&db, &plain, "same");
    for kind in ["task", "message"] {
        let m = send_record(
            &db,
            &json!({"sourceSessionId":worker,"pluginId":"plugin","content":ra.content,
            "idempotencyKey":kind,"notifyOnCompletion":false}),
            &p,
            kind,
        )
        .unwrap();
        assert!(m.dispatch_id.is_none());
        assert_eq!(
            turn_queue::push(&db, admission(&p, Some(&m.id), "x"))
                .unwrap()
                .session_message_id,
            Some(m.id)
        );
    }
    let other_target = receipt(&db, &other, &worker, "same");
    assert_eq!(other_target.dispatch_id.as_ref(), Some(&other_target.id));
    assert!(begin_delivery(&db, &p, &other_target.id, None, None, None).is_err());
    let plugin = complete(&db, &task(&db, &p, &worker, "different"), "same");
    assert_eq!(plugin.dispatch_id.as_ref(), Some(&plugin.id));
    // An inbound turn consumes one extra hop. Its task has a different budget
    // even though it comes from the same plugin, session and ceiling.
    let incoming = task(&db, &other, &p, "different");
    let incoming_turn = begin_turn(&db, &p, &incoming.id, None, None).unwrap();
    let bounded = complete(&db, &task(&db, &p, &worker, "different"), "same");
    assert_eq!(bounded.remaining_hops, plugin.remaining_hops - 1);
    assert_eq!(bounded.dispatch_id.as_ref(), Some(&bounded.id));
    sessions::end_turn(&db, &incoming_turn, "completed", None, None, false).unwrap();
    let previous = complete(&db, &task(&db, &p, &worker, "different"), "same");
    sessions::configure_session_with_thinking(&db, &p, "agent", None, None, None, Some("auto"))
        .unwrap();
    let cap = complete(&db, &task(&db, &p, &worker, "different"), "same");
    assert_ne!(cap.permission_ceiling, previous.permission_ceiling);
    assert_eq!(cap.dispatch_id.as_ref(), Some(&cap.id));
    assert!(begin_delivery(&db, &p, &ra.id, None, None, None)
        .unwrap_err()
        .to_string()
        .starts_with("PERMISSION_DENIED"));
    assert!(handle(
        &db,
        "session.collaboration.send",
        &json!({"sessionId":p,"kind":"completion"})
    )
    .is_err());
    let mut queued = admission(&p, Some(&cap.id), "preview");
    queued.permission_ceiling = Some("ask".into());
    turn_queue::push(&db, queued).unwrap();
    let (_, _, actual) = begin_delivery(&db, &p, &cap.id, None, None, Some("auto")).unwrap();
    assert_eq!(
        actual, "ask",
        "a stored controller ceiling survives a wider dispatch request"
    );
}

#[test]
fn cancelling_first_receipt_preserves_the_queue_key_and_only_claims_survivors() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let p = session(&db, "Parent");
    let a = session(&db, "A");
    let b = session(&db, "B");
    let first = receipt(&db, &p, &a, "one");
    let q = turn_queue::push(&db, admission(&p, Some(&first.id), "one")).unwrap();
    let second = receipt(&db, &p, &b, "two");
    let third = receipt(&db, &p, &a, "three");
    let cancel = |source: &str| {
        handle(
            &db,
            "session.collaboration.cancel",
            &json!({"sessionId":p,
        "messageId":first.id,"sourceSessionId":source,"pluginId":"plugin"}),
        )
    };
    assert!(cancel(&b).is_err());
    assert_eq!(cancel(&a).unwrap()["messageIds"], json!([first.id]));
    assert_eq!(cancel(&a).unwrap()["messageIds"], json!([]));
    let pending = pending(&db, &p);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, second.id);
    assert_eq!(pending[0].dispatch_id.as_ref(), Some(&first.id));
    let rows = turn_queue::list(&db, Some(&p)).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, q.id);
    assert_eq!(rows[0].session_message_id.as_ref(), Some(&first.id));
    assert!(!rows[0].content.contains("one"));
    let (turn, input, _) = begin_delivery(&db, &p, &first.id, None, None, None).unwrap();
    assert_eq!(input.content, rows[0].content);
    assert_eq!(input.origin["messageId"], second.id);
    assert_eq!(input.origin["completionSources"][1]["messageId"], third.id);
    assert_eq!(status(&db, &first), "cancelled");
    let sender_cancel = handle(
        &db,
        "session.collaboration.cancel",
        &json!({"sessionId":p,
        "messageId":second.id,"sourceSessionId":b,"pluginId":"plugin"}),
    )
    .unwrap_err();
    assert!(sender_cancel.to_string().starts_with("CONFLICT"));
    assert!(handle(
        &db,
        "session.collaboration.cancel",
        &json!({"sessionId":p,"messageId":second.id})
    )
    .unwrap_err()
    .to_string()
    .starts_with("CONFLICT"));
    let all = handle(&db, "session.collaboration.cancel", &json!({"sessionId":p})).unwrap();
    assert_eq!(all["runningTurnIds"], json!([turn]));
    sessions::end_turn(&db, &turn, "aborted", None, None, false).unwrap();
    assert!(settle_turn(&db, &turn).unwrap().is_none());
    assert_eq!(status(&db, &second), "cancelled");
    assert_eq!(status(&db, &third), "cancelled");
}

#[test]
fn dispatch_failure_or_queue_removal_resolves_the_batch_not_the_worker_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let p = session(&db, "Parent");
    let w = session(&db, "Worker");
    let first = receipt(&db, &p, &w, "first");
    let second = receipt(&db, &p, &w, "second");
    let third = receipt(&db, &p, &w, "third");
    let q = turn_queue::push(&db, admission(&p, Some(&first.id), "one")).unwrap();
    let fail = |target: &str, id: &str, reason: &str| {
        handle(
            &db,
            "session.collaboration.fail",
            &json!({"sessionId":target,"messageId":id,"error":reason}),
        )
    };
    assert!(fail(&w, &second.id, "wrong target").is_err());
    assert!(fail(&p, &second.id, "not a dispatch key").is_err());
    handle(
        &db,
        "session.collaboration.fail",
        &json!({"sessionId":p,"scope":"receipt",
        "messageId":first.id,"error":"member failure"}),
    )
    .unwrap();
    let rows = turn_queue::list(&db, Some(&p)).unwrap();
    assert_eq!(rows[0].id, q.id);
    assert_eq!(
        rows[0].content,
        format!("{}\n\n{}", second.content, third.content)
    );
    fail(&p, &first.id, "dispatch failure").unwrap();
    fail(&p, &first.id, "retry").unwrap();
    assert!(turn_queue::list(&db, Some(&p)).unwrap().is_empty());
    assert_eq!(
        get(&db, &first.id).unwrap().unwrap().error.as_deref(),
        Some("member failure")
    );
    assert_eq!(
        get(&db, &second.id).unwrap().unwrap().error.as_deref(),
        Some("dispatch failure")
    );
    assert_eq!(
        get(&db, &third.id).unwrap().unwrap().error.as_deref(),
        Some("dispatch failure")
    );
    let a = receipt(&db, &p, &w, "a");
    let b = receipt(&db, &p, &w, "b");
    let q = turn_queue::push(&db, admission(&p, Some(&a.id), "a")).unwrap();
    assert!(turn_queue::remove(&db, &q.id).unwrap());
    assert!(!turn_queue::remove(&db, &q.id).unwrap());
    assert!(pending(&db, &p).is_empty());
    assert_eq!(status(&db, &a), "cancelled");
    assert_eq!(status(&db, &b), "cancelled");
    for r in [a, b, first, second, third] {
        assert_eq!(
            get(&db, r.reply_to_message_id.as_deref().unwrap())
                .unwrap()
                .unwrap()
                .status,
            "completed"
        );
    }
    assert_eq!(turn_count(&db, &p), 0);
}

#[test]
fn overflow_starts_an_ordered_batch_without_dropping_an_oversized_report() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let p = session(&db, "Parent");
    let w = session(&db, "Worker");
    let small: Vec<_> = (0..10)
        .map(|i| receipt(&db, &p, &w, &i.to_string()))
        .collect();
    for (index, r) in small.iter().enumerate() {
        assert_eq!(
            r.dispatch_id.as_ref(),
            Some(&small[if index < 8 { 0 } else { 8 }].id)
        );
    }
    assert_eq!(pending(&db, &p).len(), 2);
    // The ledger inbox counts executable units, not original receipts.
    // Each pending batch occupies one delivery slot, regardless of receipt count.
    for _ in 2..turn_queue::MAX_QUEUED_TURNS_PER_SESSION {
        task(&db, &w, &p, "plugin");
    }
    assert!(send_record(
        &db,
        &json!({"sourceSessionId":w,"pluginId":"plugin",
        "content":"full","idempotencyKey":"one too many"}),
        &p,
        "message"
    )
    .unwrap_err()
    .to_string()
    .starts_with("AGENT_BUSY"));
    let p = session(&db, "Other parent");
    let large = "🦀".repeat(9000); // Each fits the 12,000 character report limit, two exceed 64 KiB.
    let a = receipt(&db, &p, &w, &large);
    let b = receipt(&db, &p, &w, &large);
    let c = receipt(&db, &p, &w, "small");
    let entries = pending(&db, &p);
    assert_eq!(
        entries.iter().map(|r| &r.id).collect::<Vec<_>>(),
        vec![&a.id, &b.id]
    );
    assert_eq!(c.dispatch_id.as_ref(), Some(&b.id));
    assert!(a.content.ends_with(&large));
    assert!(b.content.ends_with(&large));
}

#[test]
fn recovery_holds_all_queued_members_and_interrupts_an_entire_claim_without_replay() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let p = session(&db, "Parent");
    let w = session(&db, "Worker");
    let a = receipt(&db, &p, &w, "A");
    let b = receipt(&db, &p, &w, "B");
    let q = turn_queue::push(&db, admission(&p, Some(&a.id), "preview")).unwrap();
    let orphan_parent = session(&db, "Unadmitted");
    let orphan = receipt(&db, &orphan_parent, &w, "no queue");
    let orphan2 = receipt(&db, &orphan_parent, &w, "no queue either");
    drop(db);
    let db = Database::open_in_dir(dir.path()).unwrap();
    recover(&db).unwrap();
    assert_eq!(turn_queue::list(&db, Some(&p)).unwrap(), vec![q]);
    assert_eq!(turn_count(&db, &p), 0);
    assert_eq!(status(&db, &a), "queued");
    assert_eq!(status(&db, &b), "queued");
    assert_eq!(status(&db, &orphan), "interrupted");
    assert_eq!(status(&db, &orphan2), "interrupted");
    let (turn, frozen, _) = begin_delivery(&db, &p, &a.id, None, None, None).unwrap();
    sessions::append_message(&db, &p, &ui("user", &frozen.content), Some(&turn)).unwrap();
    drop(db);
    let db = Database::open_in_dir(dir.path()).unwrap();
    recover(&db).unwrap();
    for r in [&a, &b] {
        let record = get(&db, &r.id).unwrap().unwrap();
        assert_eq!(record.status, "interrupted");
        assert_eq!(record.turn_id.as_ref(), Some(&turn));
    }
    assert!(turn_queue::list(&db, None).unwrap().is_empty());
    assert!(repository::pending_callbacks(&db, None).unwrap().is_empty());
    let persisted = sessions::get_session(&db, &p).unwrap().unwrap().messages;
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0].session_message.as_ref(), Some(&frozen.origin));
    assert_eq!(turn_count(&db, &p), 1);
}

#[test]
fn schema_v35_upgrade_preserves_independent_old_receipts_transcript_and_queue_order() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let p = session(&db, "Existing parent");
    let w = session(&db, "Existing worker");
    let done = receipt(&db, &p, &w, "historical");
    let (turn, input, _) = begin_delivery(&db, &p, &done.id, None, None, None).unwrap();
    sessions::append_message(&db, &p, &ui("user", &input.content), Some(&turn)).unwrap();
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    settle_turn(&db, &turn).unwrap();
    let a = receipt(&db, &p, &w, "legacy queued A");
    let b = complete(&db, &task(&db, &p, &w, "other"), "legacy queued B");
    let q1 = turn_queue::push(&db, admission(&p, Some(&a.id), "old A")).unwrap();
    let q2 = turn_queue::push(&db, admission(&p, Some(&b.id), "old B")).unwrap();
    let q2 = turn_queue::prioritize(&db, &q2.id).unwrap().unwrap();
    // Recreate the actual v35 ledger shape in this isolated migration fixture.
    db.conn().execute_batch("DROP TABLE completion_batch_members;
        DROP INDEX idx_collaboration_single_turn; DROP INDEX idx_collaboration_bound_turn;
        DROP INDEX idx_collaboration_queued_receipts;
        CREATE UNIQUE INDEX idx_session_collaboration_turn ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
        PRAGMA user_version=35;").unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    assert!(crate::db::migration_backup_path(&path, 35).exists());
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert_eq!(turn_queue::list(&db, Some(&p)).unwrap(), vec![q2, q1]);
    assert_eq!(
        pending(&db, &p)
            .iter()
            .map(|r| r.dispatch_id.as_ref().unwrap())
            .collect::<Vec<_>>(),
        vec![&a.id, &b.id]
    );
    let history = sessions::get_session(&db, &p).unwrap().unwrap().messages;
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].session_message.as_ref(), Some(&input.origin));
    assert!(history[0]
        .session_message
        .as_ref()
        .unwrap()
        .get("completionSources")
        .is_none());
    assert_eq!(status(&db, &done), "completed");
    assert_eq!(turn_count(&db, &p), 1);
}

#[test]
fn a_lost_member_claim_rolls_back_the_entire_turn_and_keeps_the_queue_entry() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let p = session(&db, "Parent");
    let w = session(&db, "Worker");
    let a = receipt(&db, &p, &w, "A");
    let b = receipt(&db, &p, &w, "B");
    let q = turn_queue::push(&db, admission(&p, Some(&a.id), "A")).unwrap();
    // Simulate a competing cancellation while the Host binds the first row.
    // A partial claim must never consume the entry or start its own turn.
    db.conn().execute_batch("CREATE TEMP TRIGGER lose_member AFTER UPDATE OF status ON session_collaboration_messages
        WHEN NEW.status='running' AND NEW.kind='completion' BEGIN
            UPDATE session_collaboration_messages SET status='cancelled' WHERE id<>NEW.id
            AND status='queued' AND kind='completion' AND target_session_id=NEW.target_session_id;
        END;").unwrap();
    assert!(begin_delivery(&db, &p, &a.id, None, None, None)
        .unwrap_err()
        .to_string()
        .starts_with("CONFLICT"));
    assert_eq!(turn_count(&db, &p), 0);
    assert_eq!(status(&db, &a), "queued");
    assert_eq!(status(&db, &b), "queued");
    assert_eq!(turn_queue::list(&db, Some(&p)).unwrap(), vec![q]);
}
