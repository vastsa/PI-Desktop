//! Suffix cuts that keep the retained prefix byte for byte.
//!
//! Regenerating an answer discards the last few lines, so its cost must not
//! grow with the history in front of them. A transcript whose prefix cannot
//! stand on its own yields no plan; the caller then rewrites it in full.
use std::collections::hash_map::{Entry, HashMap};

use super::restore::{check_generation, PageRead};
use super::*;

/// The first discarded message, or the number of messages to keep.
#[derive(Clone, Copy)]
pub(crate) enum CutAt<'a> {
    Message(&'a str),
    Count(usize),
}

pub(crate) struct SuffixCut {
    /// Every message id in canonical order; the first `kept` survive.
    pub ids: Vec<String>,
    pub kept: usize,
    end: u64,
    /// Checkpoints stored behind the cut whose anchors are in front of it.
    checkpoints: Vec<CompactionRecord>,
}

impl CompactionRecord {
    /// Whether both anchors are among the messages `position` knows, in order.
    pub(crate) fn anchored_in(&self, position: impl Fn(&str) -> Option<usize>) -> bool {
        let Some(through) = position(&self.through_message_id) else {
            return false;
        };
        self.first_kept_message_id
            .as_ref()
            .is_none_or(|id| position(id).is_some_and(|index| index <= through))
    }
}

/// An unreadable record leaves the outcome to the full rewrite. Only a stale
/// layout is reported, so that `with_layout_recovery` can rebuild and retry.
fn readable<T>(record: Result<Option<T>>) -> Result<Option<T>> {
    match record {
        Err(error) if !error.is::<layout::InvalidLayoutBoundary>() => {
            tracing::warn!(%error, "transcript record needs a full rewrite");
            Ok(None)
        }
        record => record,
    }
}

/// Locate the cut without decoding the messages in front of it.
pub(crate) fn plan(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    at: CutAt,
) -> Result<Option<SuffixCut>> {
    let path = transcript_path(data_dir, session_id)?;
    // The gate every append passes: the kept bytes are verified or converted.
    let header = header_line(session_id, session_created_at)?;
    if binary_migration::prepare(&path, Some(&header))? {
        layout::invalidate(data_dir, session_id);
    }
    layout::with_layout_recovery(data_dir, session_id, |layout| {
        // A review state amends an earlier line, which only a rewrite can fold.
        if layout.message_offsets.is_empty() || !layout.tool_review_state_offsets.is_empty() {
            return Ok(None);
        }
        // Each id with its first line, which orders it, and its last, which
        // carries its content.
        let mut rows: Vec<(&str, usize, usize)> = Vec::new();
        let mut by_id: HashMap<&str, usize> = HashMap::new();
        for (position, id) in layout.message_ids.iter().enumerate() {
            let Some(id) = id.as_deref() else {
                return Ok(None);
            };
            match by_id.entry(id) {
                Entry::Occupied(row) => rows[*row.get()].2 = position,
                Entry::Vacant(row) => {
                    row.insert(rows.len());
                    rows.push((id, position, position));
                }
            }
        }
        let kept = match at {
            CutAt::Count(count) => count.min(rows.len()),
            CutAt::Message(id) => match by_id.get(id) {
                Some(&row) => row,
                None => return Ok(None),
            },
        };
        let cut = rows.get(kept).map_or(layout.message_count(), |row| row.1);
        if rows[..kept].iter().any(|row| row.2 >= cut) {
            return Ok(None);
        }
        let end = *layout.message_offsets.get(cut).unwrap_or(&layout.file_len);

        let reader = File::open(&path)?;
        check_generation(&reader, &path, layout)?;
        let mut read = PageRead {
            reader,
            bytes_read: 0,
        };
        if let Some(row) = rows.get(kept) {
            let editable = readable(read.message(layout, row.2))?.is_some_and(|record| {
                record
                    .meta
                    .is_none_or(|meta| meta.get("sessionMessage").is_none())
            });
            if !editable {
                return Ok(None);
            }
        }
        let position = |id: &str| by_id.get(id).copied().filter(|&row| row < kept);
        let mut checkpoints = Vec::new();
        for &offset in &layout.compaction_offsets {
            let record = readable(read.record::<CompactionRecord>(layout, offset, "compaction"))?;
            let Some(record) = record else {
                return Ok(None);
            };
            match (offset < end, record.anchored_in(position)) {
                (true, false) => return Ok(None),
                (false, true) => checkpoints.push(record),
                _ => {}
            }
        }
        Ok(Some(SuffixCut {
            ids: rows.iter().map(|row| row.0.to_owned()).collect(),
            kept,
            end,
            checkpoints,
        }))
    })
}

/// Atomically replace the transcript with its planned prefix.
///
/// The live file is never shortened in place: readers outside the Host state
/// lock keep the generation they opened, and a crash leaves one whole file.
/// `fs::copy` shares blocks where the filesystem supports it.
pub(crate) fn commit(data_dir: &Path, session_id: &str, cut: &SuffixCut) -> Result<()> {
    let path = transcript_path(data_dir, session_id)?;
    let tmp = path.with_extension("jsonl.tmp");
    match fs::remove_file(&tmp) {
        // A leftover file would turn the clone into a byte copy.
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(error).with_context(|| format!("remove {}", tmp.display()));
        }
        _ => {}
    }
    fs::copy(&path, &tmp).with_context(|| format!("copy {}", path.display()))?;
    {
        let mut file = OpenOptions::new().write(true).open(&tmp)?;
        file.set_len(cut.end)?;
        anyhow::ensure!(
            ends_with_newline(&tmp)?,
            "transcript cut is not on a line boundary"
        );
        file.seek(SeekFrom::End(0))?;
        for record in &cut.checkpoints {
            file.write_all(format!("{}\n", tagged("compaction", record)?).as_bytes())?;
        }
        file.sync_data()?;
    }
    swap_into_place(&tmp, &path)?;
    layout::invalidate(data_dir, session_id);
    binary_integrity::invalidate(&path);
    // `plan` verified the prefix and `tagged` encoded the rest. Losing this
    // proof only costs the next append a scan, so it cannot fail the cut.
    let proof = File::open(&path).map_err(anyhow::Error::from);
    if let Err(error) = proof.and_then(|file| binary_integrity::appended(&path, file)) {
        tracing::warn!(%error, "could not carry the storage proof across a cut");
    }
    Ok(())
}
