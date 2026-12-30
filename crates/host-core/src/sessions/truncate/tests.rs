use super::*;

struct Fixture {
    _dir: tempfile::TempDir,
    db: Database,
    session: String,
}

fn message(id: &str, role: &str, text: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id, "role": role, "content": text, "createdAt": "2026-12-22T00:00:00Z"
    }))
    .unwrap()
}

fn checkpoint(id: &str, through: &str) -> CompactionRecord {
    serde_json::from_value(json!({
        "id": id, "summary": format!("summary through {through}"),
        "firstKeptMessageId": through, "throughMessageId": through,
        "tokensBefore": 1000, "createdAt": "2026-12-22T00:00:00Z"
    }))
    .unwrap()
}

/// Three turns, a message stored on two adjacent lines, and checkpoints on
/// both sides of every interesting cut.
fn history() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
    let session = create_session(&db, None, None, None, None, None)
        .unwrap()
        .id;
    let turn = |rows: &[UiMessage]| {
        let turn = begin_turn(&db, &session, None, None).unwrap();
        for row in rows {
            append_message(&db, &session, row, Some(&turn)).unwrap();
        }
        end_turn(&db, &turn, "completed", None, None, false).unwrap();
    };
    turn(&[
        message("u0", "user", "alpha question"),
        message("a0", "assistant", "alpha answer"),
    ]);
    append_compaction(&db, &session, &checkpoint("c0", "a0")).unwrap();
    let mut partial = message("a1", "assistant", "bravo part");
    partial.status = Some("streaming".into());
    turn(&[
        message("u1", "user", "bravo question"),
        partial,
        message("a1", "assistant", "bravo answer"),
        message("t1", "tool", "bravo tool"),
    ]);
    turn(&[message("u2", "user", "charlie question")]);
    append_compaction(&db, &session, &checkpoint("c1", "t1")).unwrap();
    turn(&[message("a2", "assistant", "charlie answer")]);
    append_compaction(&db, &session, &checkpoint("c2", "a2")).unwrap();
    Fixture {
        _dir: dir,
        db,
        session,
    }
}

fn ids(fx: &Fixture) -> Vec<String> {
    let detail = get_session(&fx.db, &fx.session).unwrap().unwrap();
    detail.messages.into_iter().map(|row| row.id).collect()
}

fn raw(fx: &Fixture) -> Vec<u8> {
    std::fs::read(transcripts::transcript_path(fx.db.data_dir(), &fx.session).unwrap()).unwrap()
}

/// Everything a reader can observe, with random turn ids reduced to presence.
fn projection(fx: &Fixture) -> Value {
    let detail = get_session(&fx.db, &fx.session).unwrap().unwrap();
    let mut stmt = fx
        .db
        .conn()
        .prepare(
            "SELECT json_array(id, seq, role, text, streaming, user_round, turn_id IS NOT NULL)
             FROM messages WHERE session_id = ?1 ORDER BY seq",
        )
        .unwrap();
    let index: Vec<String> = stmt
        .query_map([&fx.session], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    let last_seq: i64 = fx
        .db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            [&fx.session],
            |row| row.get(0),
        )
        .unwrap();
    let hits = |word: &str| -> i64 {
        fx.db
            .conn()
            .query_row(
                "SELECT count(*) FROM messages_fts WHERE messages_fts MATCH ?1",
                [word],
                |row| row.get(0),
            )
            .unwrap()
    };
    json!({
        "messages": detail.messages, "compactions": detail.compactions,
        "index": index, "lastSeq": last_seq,
        "hits": [hits("alpha"), hits("bravo"), hits("charlie")],
    })
}

#[test]
fn a_cut_at_any_message_matches_a_full_rewrite() {
    let all = ids(&history());
    assert_eq!(all, ["u0", "a0", "u1", "a1", "t1", "u2", "a2"]);
    for (keep, id) in all.iter().enumerate() {
        let (cut, rewritten) = (history(), history());
        let result = truncate_from(&cut.db, &cut.session, Some(id), None).unwrap();
        assert_eq!(result.kept_count, keep as i64);
        assert_eq!(result.discarded_count, (all.len() - keep) as i64);
        let kept = get_session(&rewritten.db, &rewritten.session)
            .unwrap()
            .unwrap()
            .messages;
        replace_messages(&rewritten.db, &rewritten.session, &kept[..keep]).unwrap();
        assert_eq!(projection(&cut), projection(&rewritten), "cut at {id}");
        // The cut file must stay appendable.
        let next = message("next", "user", "delta question");
        append_message(&cut.db, &cut.session, &next, None).unwrap();
        assert_eq!(ids(&cut).last().unwrap(), "next");
    }
}

#[test]
fn a_cut_leaves_the_kept_bytes_and_index_rows_alone() {
    let fx = history();
    let before = raw(&fx);
    fx.db
        .conn()
        .execute_batch(
            "CREATE TEMP TABLE touched(op TEXT, id TEXT);
             CREATE TEMP TRIGGER touched_delete AFTER DELETE ON messages
             BEGIN INSERT INTO touched VALUES ('delete', old.id); END;
             CREATE TEMP TRIGGER touched_insert AFTER INSERT ON messages
             BEGIN INSERT INTO touched VALUES ('insert', new.id); END;",
        )
        .unwrap();
    truncate_from(&fx.db, &fx.session, Some("a2"), None).unwrap();
    let touched: Vec<String> = fx
        .db
        .conn()
        .prepare("SELECT op || ' ' || id FROM touched")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(touched, ["delete a2"]);
    let after = raw(&fx);
    assert!(after.len() < before.len());
    assert!(before.starts_with(&after));
}

#[test]
fn a_failed_index_delete_leaves_the_transcript_intact() {
    let fx = history();
    let (bytes, seen) = (raw(&fx), projection(&fx));
    fx.db
        .conn()
        .execute_batch(
            "CREATE TEMP TRIGGER fail_index BEFORE DELETE ON messages
             BEGIN SELECT RAISE(ABORT, 'failed index delete'); END;",
        )
        .unwrap();
    assert!(truncate_from(&fx.db, &fx.session, Some("u2"), None).is_err());
    assert_eq!(raw(&fx), bytes);
    assert_eq!(projection(&fx), seen);
}

#[test]
fn a_cut_repairs_an_index_that_disagrees_with_the_transcript() {
    let fx = history();
    let (record, _) = ui_to_record(&message("lost", "assistant", "delta answer"));
    // The process died after the transcript append and before the index commit.
    transcripts::append_message(
        fx.db.data_dir(),
        &fx.session,
        "2026-12-22T00:00:00Z",
        &record,
    )
    .unwrap();
    let after = message("after", "user", "echo question");
    append_message(&fx.db, &fx.session, &after, None).unwrap();
    truncate_from(&fx.db, &fx.session, Some("after"), None).unwrap();
    let indexed: Vec<String> = fx
        .db
        .conn()
        .prepare("SELECT id FROM messages ORDER BY seq")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(indexed, ["u0", "a0", "u1", "a1", "t1", "u2", "a2", "lost"]);
    assert_eq!(indexed, ids(&fx));

    // The process died after a cut replaced the file, before its index commit.
    let stale = history();
    std::fs::write(
        transcripts::transcript_path(stale.db.data_dir(), &stale.session).unwrap(),
        {
            let cut = history();
            truncate_from(&cut.db, &cut.session, Some("u2"), None).unwrap();
            raw(&cut)
        },
    )
    .unwrap();
    truncate_from(&stale.db, &stale.session, Some("u1"), None).unwrap();
    let expected = history();
    truncate_from(&expected.db, &expected.session, Some("u1"), None).unwrap();
    assert_eq!(projection(&stale), projection(&expected));
}

#[test]
fn a_cut_ends_history_pages_opened_before_it() {
    let fx = history();
    let layout = session_layout(&fx.db, &fx.session).unwrap();
    let (revision, _) = layout.window_revision(None).unwrap();
    assert!(layout.window_revision(Some(&revision)).is_ok());
    truncate_from(&fx.db, &fx.session, Some("a2"), None).unwrap();
    for id in ["n1", "n2", "n3", "n4"] {
        let row = message(id, "user", "long enough to pass the old end of file");
        append_message(&fx.db, &fx.session, &row, None).unwrap();
    }
    let layout = session_layout(&fx.db, &fx.session).unwrap();
    assert!(layout.window_revision(Some(&revision)).is_err());
}

#[test]
fn a_kept_message_with_a_later_copy_keeps_its_latest_content() {
    let fx = history();
    let (record, _) = ui_to_record(&message("a0", "assistant", "alpha revised"));
    let date = "2026-12-22T00:00:00Z";
    transcripts::append_message(fx.db.data_dir(), &fx.session, date, &record).unwrap();
    truncate_from(&fx.db, &fx.session, Some("u2"), None).unwrap();
    let detail = get_session(&fx.db, &fx.session).unwrap().unwrap();
    assert_eq!(detail.messages[1].content, "alpha revised");
    assert_eq!(ids(&fx), ["u0", "a0", "u1", "a1", "t1"]);
}

#[test]
fn a_cut_classifies_user_rows_from_before_user_round() {
    let (legacy, current) = (history(), history());
    legacy
        .db
        .conn()
        .execute("UPDATE messages SET user_round = NULL", [])
        .unwrap();
    for fx in [&legacy, &current] {
        truncate_from(&fx.db, &fx.session, Some("a2"), None).unwrap();
    }
    assert_eq!(projection(&legacy), projection(&current));
}

#[test]
fn a_cut_at_a_session_message_is_refused_without_changes() {
    let fx = history();
    let mut delivery = message("delivery", "user", "agent input");
    delivery.session_message = Some(json!({"messageId": "delivery", "sourceSessionId": "source"}));
    let created = session_created_at(&fx.db, &fx.session).unwrap();
    let (record, text) = ui_to_record(&delivery);
    append_record(
        &fx.db,
        &fx.session,
        &created,
        &record,
        text.as_deref(),
        None,
    )
    .unwrap();
    let (bytes, seen) = (raw(&fx), projection(&fx));
    let error = truncate_from(&fx.db, &fx.session, Some("delivery"), None).unwrap_err();
    assert!(error.to_string().starts_with("PERMISSION_DENIED"));
    assert_eq!(raw(&fx), bytes);
    assert_eq!(projection(&fx), seen);
}

/// The settled reply reached the transcript; its index update did not.
fn interrupted_settlement() -> Fixture {
    let fx = history();
    let mut partial = message("a3", "assistant", "delta part");
    partial.status = Some("streaming".into());
    append_message(&fx.db, &fx.session, &partial, None).unwrap();
    let mut settled = message("a3", "assistant", "echo answer");
    settled.status = Some("complete".into());
    let (record, _) = ui_to_record(&settled);
    assert!(transcripts::update_message(fx.db.data_dir(), &fx.session, &record).unwrap());
    let next = message("u4", "user", "foxtrot question");
    append_message(&fx.db, &fx.session, &next, None).unwrap();
    fx
}

fn indexed_reply(fx: &Fixture) -> (String, i64) {
    fx.db
        .conn()
        .query_row(
            "SELECT text, streaming FROM messages WHERE id = 'a3'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
}

#[test]
fn a_cut_refreshes_a_reply_whose_settlement_missed_the_index() {
    let fx = interrupted_settlement();
    truncate_from(&fx.db, &fx.session, Some("u4"), None).unwrap();
    assert_eq!(indexed_reply(&fx), ("echo answer".into(), 0));
}
