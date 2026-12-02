//! Lossless pages of active model context, independent of compacted bodies.
use std::fs::File;
use std::path::Path;

use anyhow::{ensure, Context, Result};
use serde::Serialize;

use super::restore::{check_generation, PageRead};
use super::{
    binary_storage, layout, transcript_path, CompactionRecord, MessageRecord, TranscriptLayout,
};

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

fn read_message(
    read: &mut PageRead,
    layout: &TranscriptLayout,
    position: usize,
) -> Result<MessageRecord> {
    let (line, invalid) = read.line(layout, layout.message_offsets[position], "message")?;
    ensure!(!invalid, "invalid active context UTF-8");
    let record = binary_storage::read::<MessageRecord>(line.trim_end())?;
    if layout.message_ids[position].as_deref() != Some(record.id.as_str()) {
        return Err(layout::invalid_boundary());
    }
    Ok(record)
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
        let reader = File::open(&path)?;
        check_generation(&reader, &path, layout)?;
        let mut read = PageRead {
            reader,
            bytes_read: 0,
        };
        let checkpoint = if let Some(&offset) = layout
            .compaction_offsets
            .last()
            .filter(|_| expected_generation.is_none() || !excluded.is_empty())
        {
            let (line, invalid) = read.line(layout, offset, "compaction")?;
            if invalid {
                return Err(anyhow::anyhow!("invalid checkpoint UTF-8"));
            }
            Some(
                binary_storage::read::<CompactionRecord>(line.trim_end())
                    .context("decode active checkpoint")?,
            )
        } else {
            None
        };
        let ordered = layout.canonical_positions()?;
        let mut start = position;
        let mut checkpoint = checkpoint;
        let mut first_record = None;
        if expected_generation.is_none() {
            if let Some(boundary) = checkpoint.as_ref().and_then(|checkpoint| {
                ordered.iter().position(|&position| {
                    layout.message_ids[position].as_deref()
                        == Some(checkpoint.through_message_id.as_str())
                })
            }) {
                // Preserve the nearest assistant carrier for tool groups crossing the boundary.
                start = boundary;
                while start > 0 {
                    let record = read_message(&mut read, layout, ordered[start])?;
                    if record.role == "assistant"
                        && !record
                            .meta
                            .as_ref()
                            .is_some_and(|meta| meta.get("parentToolCallId").is_some())
                    {
                        first_record = Some(record);
                        break;
                    }
                    start -= 1;
                }
            } else {
                checkpoint = None;
            }
        }
        ensure!(start <= ordered.len(), "invalid context cursor");
        let end = start
            .saturating_add(limit.unwrap_or(DEFAULT_PAGE_ROWS))
            .min(ordered.len());
        let mut messages = Vec::new();
        let mut excluded_checkpoint_anchor = None;
        for (position, &entry) in ordered[start..end].iter().enumerate() {
            let id = layout.message_ids[entry]
                .as_deref()
                .ok_or_else(layout::invalid_boundary)?;
            if !excluded.iter().any(|excluded_id| excluded_id == id) {
                let cached = if position == 0 {
                    first_record.take()
                } else {
                    None
                };
                messages.push(match cached {
                    Some(record) => record,
                    None => read_message(&mut read, layout, entry)?,
                });
            } else if checkpoint
                .as_ref()
                .is_some_and(|checkpoint| checkpoint.through_message_id == id)
            {
                excluded_checkpoint_anchor = Some(messages.len());
            }
        }
        check_generation(&read.reader, &path, layout)?;
        Ok(ContextRead {
            messages,
            compaction: checkpoint.filter(|_| expected_generation.is_none()),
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
    use crate::transcripts::{append_compaction, append_message};
    use serde_json::json;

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
