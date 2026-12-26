//! Lossless pages of active model context, independent of compacted bodies.
use std::fs::File;
use std::path::Path;

use anyhow::{ensure, Context, Result};
use serde::Serialize;

use super::restore::{check_generation, PageRead};
use super::{layout, transcript_path, CompactionRecord, MessageRecord, TranscriptLayout};

const DEFAULT_PAGE_ROWS: usize = 32;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContextRead {
    pub messages: Vec<MessageRecord>,
    pub compaction: Option<CompactionRecord>,
    pub next_position: Option<usize>,
    pub excluded_checkpoint_anchor: Option<usize>,
    pub generation: String,
    pub read_bytes: u64,
}

fn latest_checkpoint(
    read: &mut PageRead,
    layout: &TranscriptLayout,
    ordered: &[usize],
) -> Result<Option<(CompactionRecord, usize)>> {
    for &offset in layout.compaction_offsets.iter().rev() {
        let Some(checkpoint) = read
            .record::<CompactionRecord>(layout, offset, "compaction")
            .context("decode active checkpoint")?
        else {
            continue;
        };
        let boundary = ordered.iter().position(|&position| {
            layout.message_ids[position].as_deref() == Some(checkpoint.through_message_id.as_str())
        });
        // A complete checkpoint with no surviving anchor requires a full restore.
        return Ok(boundary.map(|position| (checkpoint, position)));
    }
    Ok(None)
}

fn open_page(path: &Path, layout: &TranscriptLayout) -> Result<PageRead> {
    let reader = File::open(path)?;
    check_generation(&reader, path, layout)?;
    Ok(PageRead {
        reader,
        bytes_read: 0,
    })
}

pub(crate) fn active_window(data_dir: &Path, session_id: &str) -> Result<String> {
    layout::with_layout_recovery(data_dir, session_id, |layout| {
        if layout.compaction_offsets.is_empty() {
            return Ok(String::new());
        }
        let path = transcript_path(data_dir, session_id)?;
        let mut read = open_page(&path, layout)?;
        Ok(
            latest_checkpoint(&mut read, layout, layout.canonical_positions())?
                .map(|(checkpoint, _)| checkpoint.id)
                .unwrap_or_default(),
        )
    })
}

pub(crate) fn read_context(
    data_dir: &Path,
    session_id: &str,
    excluded: &[String],
    position: usize,
    expected_generation: Option<&str>,
    limit: Option<usize>,
) -> Result<ContextRead> {
    let path = transcript_path(data_dir, session_id)?;
    layout::with_layout_recovery(data_dir, session_id, |layout| {
        let generation = format!(
            "{:?}:{}:{:?}",
            layout.identity, layout.file_len, layout.modification_stamp
        );
        ensure!(
            expected_generation.is_none_or(|expected| expected == generation),
            "transcript changed during context restore"
        );
        if layout.message_offsets.is_empty() {
            return Ok(ContextRead {
                messages: vec![],
                compaction: None,
                next_position: None,
                excluded_checkpoint_anchor: None,
                generation,
                read_bytes: 0,
            });
        }
        let mut read = open_page(&path, layout)?;
        let ordered = layout.canonical_positions();
        let mut checkpoint = if expected_generation.is_none() {
            latest_checkpoint(&mut read, layout, ordered)?
        } else {
            None
        };
        let mut start = position;
        let mut first_record = None;
        if let Some((_, boundary)) = checkpoint.as_ref() {
            // Preserve the nearest assistant carrier for tool groups crossing the boundary.
            start = *boundary;
            while start > 0 {
                let carrier = read.message(layout, ordered[start])?.filter(|record| {
                    record.role == "assistant"
                        && record
                            .meta
                            .as_ref()
                            .is_none_or(|meta| meta.get("parentToolCallId").is_none())
                });
                if carrier.is_some() {
                    first_record = carrier;
                    break;
                }
                start -= 1;
            }
        }
        ensure!(start <= ordered.len(), "invalid context cursor");
        let end = start
            .saturating_add(limit.unwrap_or(DEFAULT_PAGE_ROWS))
            .min(ordered.len());
        let page = &ordered[start..end];
        let is_excluded = |entry: usize| {
            layout.message_ids[entry]
                .as_ref()
                .is_some_and(|id| excluded.contains(id))
        };
        // Continuations only need the checkpoint when this page omits a row
        // that could be its structural anchor.
        if expected_generation.is_some() && page.iter().copied().any(is_excluded) {
            checkpoint = latest_checkpoint(&mut read, layout, ordered)?;
        }
        let mut messages = Vec::new();
        let mut excluded_checkpoint_anchor = None;
        for (position, &entry) in page.iter().enumerate() {
            if is_excluded(entry) {
                if checkpoint.as_ref().is_some_and(|(checkpoint, _)| {
                    layout.message_ids[entry].as_deref()
                        == Some(checkpoint.through_message_id.as_str())
                }) {
                    excluded_checkpoint_anchor = Some(messages.len());
                }
                continue;
            }
            let cached = if position == 0 {
                first_record.take()
            } else {
                None
            };
            if let Some(record) = match cached {
                Some(record) => Some(record),
                None => read.message(layout, entry)?,
            } {
                messages.push(record);
            }
        }
        check_generation(&read.reader, &path, layout)?;
        Ok(ContextRead {
            messages,
            compaction: checkpoint
                .filter(|_| expected_generation.is_none())
                .map(|(checkpoint, _)| checkpoint),
            excluded_checkpoint_anchor,
            next_position: (end < ordered.len()).then_some(end),
            generation,
            read_bytes: read.bytes_read,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcripts::{append_compaction, append_message, binary_storage};
    use serde_json::json;

    const CREATED_AT: &str = "2026-11-26T00:00:00Z";

    fn message(id: &str) -> MessageRecord {
        MessageRecord {
            id: id.into(),
            role: "assistant".into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type": "text", "text": id }]),
            meta: None,
            created_at: CREATED_AT.into(),
        }
    }

    fn checkpoint(id: &str, through: &str) -> CompactionRecord {
        serde_json::from_value(json!({
            "id": id,
            "summary": "Fixture summary",
            "throughMessageId": through,
            "tokensBefore": 10,
            "createdAt": CREATED_AT,
        }))
        .unwrap()
    }

    fn append_fixture_bytes(data_dir: &Path, bytes: &[u8]) {
        use std::io::Write;

        File::options()
            .append(true)
            .open(transcript_path(data_dir, "s").unwrap())
            .unwrap()
            .write_all(bytes)
            .unwrap();
    }

    #[test]
    fn cold_context_pages_over_a_terminated_torn_message() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        append_message(root, "s", CREATED_AT, &message("before")).unwrap();
        append_fixture_bytes(root, br#"{"type":"message","id":"torn","role":"assistant""#);
        append_message(root, "s", CREATED_AT, &message("after")).unwrap();

        let mut page = read_context(root, "s", &[], 0, None, Some(1)).unwrap();
        let mut ids = Vec::new();
        loop {
            ids.extend(page.messages.into_iter().map(|message| message.id));
            let Some(next) = page.next_position else {
                break;
            };
            page = read_context(root, "s", &[], next, Some(&page.generation), Some(1)).unwrap();
        }
        assert_eq!(ids, ["before", "after"]);
    }

    #[test]
    fn cold_context_uses_the_latest_complete_checkpoint_after_a_torn_append() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        append_message(root, "s", CREATED_AT, &message("before")).unwrap();
        let mut anchor = message("boundary");
        anchor.role = "user".into();
        append_message(root, "s", CREATED_AT, &anchor).unwrap();
        append_compaction(root, "s", CREATED_AT, &checkpoint("valid", &anchor.id)).unwrap();
        append_fixture_bytes(
            root,
            br#"{"type":"compaction","id":"torn","summary":"interrupted"#,
        );
        append_message(root, "s", CREATED_AT, &message("after")).unwrap();
        let page = read_context(root, "s", &[], 0, None, None).unwrap();

        assert_eq!(page.compaction.unwrap().id, "valid");
        assert_eq!(
            page.messages
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            ["before", "boundary", "after"],
        );

        let excluded = [anchor.id];
        let first = read_context(root, "s", &excluded, 0, None, Some(1)).unwrap();
        assert_eq!(first.compaction.unwrap().id, "valid");
        let boundary_page = read_context(
            root,
            "s",
            &excluded,
            first.next_position.unwrap(),
            Some(&first.generation),
            Some(1),
        )
        .unwrap();
        assert!(boundary_page.compaction.is_none());
        assert!(boundary_page.messages.is_empty());
        assert_eq!(boundary_page.excluded_checkpoint_anchor, Some(0));
    }

    #[test]
    fn cold_context_reads_full_history_when_latest_checkpoint_has_no_anchor() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        append_message(root, "s", CREATED_AT, &message("before")).unwrap();
        append_message(root, "s", CREATED_AT, &message("boundary")).unwrap();
        append_compaction(root, "s", CREATED_AT, &checkpoint("old", "boundary")).unwrap();
        append_compaction(root, "s", CREATED_AT, &checkpoint("latest", "missing")).unwrap();

        let page = read_context(root, "s", &[], 0, None, Some(1)).unwrap();
        assert!(page.compaction.is_none());
        assert_eq!(page.messages[0].id, "before");
    }

    #[test]
    fn cold_context_still_reports_complete_binary_storage_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        append_message(root, "s", CREATED_AT, &message("before")).unwrap();
        let mut corrupt = serde_json::to_value(message("corrupt")).unwrap();
        corrupt["type"] = json!("message");
        corrupt["binaryStorage"] = json!({"version": 999, "data": [], "refs": [], "texts": []});
        append_fixture_bytes(root, format!("{corrupt}\n").as_bytes());
        let error = read_context(root, "s", &[], 0, None, None)
            .err()
            .expect("the complete encoded row must be reported");

        assert!(binary_storage::is_error(&error), "{error:#}");
    }

    #[test]
    fn builds_one_canonical_index_for_one_thousand_pages() {
        let dir = tempfile::tempdir().unwrap();
        let date = "2026-11-26T00:00:00Z";
        let rows = (0..32_000)
            .map(|i| MessageRecord {
                id: format!("m{i}"),
                role: "user".into(),
                tool_name: None,
                is_error: false,
                blocks: json!([{ "type": "text", "text": "fixture" }]),
                meta: None,
                created_at: date.into(),
            })
            .collect::<Vec<_>>();
        crate::transcripts::write_transcript(dir.path(), "many", date, &rows).unwrap();
        layout::CANONICAL_INDEX_BUILDS.with(|builds| builds.set(0));
        let shared = layout::session_layout(dir.path(), "many").unwrap();
        let mut page = read_context(dir.path(), "many", &[], 0, None, Some(32)).unwrap();
        for i in 0..1000 {
            assert_eq!(page.messages.len(), 32);
            assert_eq!(page.messages[0].id, rows[i * 32].id);
            if let Some(next) = page.next_position {
                assert!(i < 999);
                page = read_context(
                    dir.path(),
                    "many",
                    &[],
                    next,
                    Some(&page.generation),
                    Some(32),
                )
                .unwrap();
            } else {
                assert_eq!(i, 999);
            }
        }
        assert!(std::sync::Arc::ptr_eq(
            &shared,
            &layout::session_layout(dir.path(), "many").unwrap()
        ));
        layout::CANONICAL_INDEX_BUILDS.with(|builds| assert_eq!(builds.get(), 1));
    }

    #[test]
    fn increasing_compacted_prefix_does_not_increase_context_body_reads() {
        let root = tempfile::tempdir().unwrap();
        let date = "2026-11-26T00:00:00Z";
        let row = |id: String, text: String| MessageRecord {
            id,
            role: "assistant".into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type":"text", "text":text }]),
            meta: None,
            created_at: date.into(),
        };
        let mut sizes = Vec::new();
        for (session, count) in [("short", 8), ("long", 80)] {
            for i in 0..count {
                append_message(
                    root.path(),
                    session,
                    date,
                    &row(format!("old-{i}"), "x".repeat(128 * 1024)),
                )
                .unwrap();
            }
            append_compaction(
                root.path(),
                session,
                date,
                &CompactionRecord {
                    id: "cp".into(),
                    summary: "summary".into(),
                    first_kept_message_id: None,
                    through_message_id: format!("old-{}", count - 1),
                    tokens_before: 100000,
                    usage: None,
                    retained_tail: None,
                    details: None,
                    provider_id: None,
                    model_id: None,
                    created_at: date.into(),
                },
            )
            .unwrap();
            append_message(
                root.path(),
                session,
                date,
                &row("recent".into(), "recent".into()),
            )
            .unwrap();
            let context = read_context(root.path(), session, &[], 0, None, None).unwrap();
            assert_eq!(context.next_position, None);
            assert_eq!(context.messages.len(), 2);
            assert_eq!(
                context.messages[0].blocks[0]["text"]
                    .as_str()
                    .unwrap()
                    .len(),
                128 * 1024
            );
            assert_eq!(context.messages[1].id, "recent");
            sizes.push(context.read_bytes);
        }
        assert!(sizes[0].abs_diff(sizes[1]) < 128);
    }
}
