//! Line-anchored Edit contract (ADR 0087).
//!
//! Tags, the session snapshot store, the op parser, and apply live here so
//! `tools::mod` can keep Read/Write/Grep/Edit as thin adapters.

mod apply;
mod parse;
#[cfg(test)]
mod provenance_tests;
mod scan;
mod store;
mod tag;

pub use apply::{apply_edit, canonical_key, encode_success, record_post_write, ToolError};
#[allow(unused_imports)]
pub use parse::{mv_dest, parse_ops};
pub use store::{sweep, HashlineStore};
pub use tag::{
    normalize_file, section_header, split_lines, strip_write_markup, tag_of_lf_text, NormalizedFile,
};

use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::path::Path;

pub struct HashlineContext<'a> {
    pub session_id: &'a str,
    pub store: &'a HashlineStore,
}

#[derive(Default)]
pub(super) struct ReadWindow {
    pub content: String,
    pub tag: String,
    pub file_bytes: u64,
    pub total: usize,
    pub line_count: usize,
    pub clipped_lines: usize,
    pub budget_capped: bool,
    pub has_more: bool,
    /// The window ends with a last line that has no line ending.
    pub open_end: bool,
}

pub(super) fn read_window(
    ctx: Option<&HashlineContext<'_>>,
    path: &Path,
    display: &str,
    offset: usize,
    limit: usize,
    cancelled: &dyn Fn() -> bool,
) -> std::io::Result<Option<ReadWindow>> {
    use super::{BUDGET_SEARCH, MAX_LINE_CHARS};
    let mut window = ReadWindow::default();
    let mut seen = BTreeSet::new();
    let mut line = String::new();
    let mut chars = 0;
    let mut clipped = false;
    // The final tag has fixed width and is only available after EOF.
    let header_bytes = section_header(display, "0000").len() + 1;
    let scan = scan::file(path, cancelled, |number, part, end| {
        if number <= offset || window.line_count >= limit || window.budget_capped {
            return;
        }
        if !clipped {
            let room = MAX_LINE_CHARS - chars;
            if let Some((at, _)) = part.char_indices().nth(room) {
                line.push_str(&part[..at]);
                clipped = true;
            } else {
                line.push_str(part);
                chars += part.chars().count();
            }
        }
        if !end {
            return;
        }
        let separator = if window.line_count == 0 { "" } else { "\n" };
        let rendered = format!("{separator}{number}:{line}");
        if header_bytes + window.content.len() + rendered.len() > BUDGET_SEARCH.max_bytes {
            window.budget_capped = true;
            return;
        }
        if clipped {
            window.clipped_lines += 1;
        } else if let Ok(n) = u32::try_from(number) {
            seen.insert(n);
        }
        window.content.push_str(&rendered);
        window.line_count += 1;
        line.clear();
        chars = 0;
        clipped = false;
    })?;
    let Some(scan) = scan else { return Ok(None) };
    window.content = format!("{}\n{}", section_header(display, &scan.tag), window.content);
    window.has_more = window.line_count < scan.total.saturating_sub(offset);
    window.open_end = scan.open_end && window.line_count > 0 && !window.has_more;
    window.total = scan.total;
    window.file_bytes = scan.bytes;
    window.tag = scan.tag;
    if let Some(ctx) = ctx {
        ctx.store.record_snapshot(
            ctx.session_id,
            &canonical_key(path),
            scan.snapshot.as_deref(),
            &window.tag,
            Some(seen),
        );
    }
    Ok(Some(window))
}

pub fn record_write(
    ctx: Option<&HashlineContext<'_>>,
    canonical_path: &str,
    file: &NormalizedFile,
    tag: &str,
) {
    record_post_write(
        ctx.map(|c| c.store),
        ctx.map(|c| c.session_id),
        canonical_path,
        file,
        tag,
    );
}

pub(super) fn record_grep_file(
    ctx: Option<&HashlineContext<'_>>,
    path: &Path,
    mut hits: std::collections::BTreeMap<usize, &str>,
    cancelled: &dyn Fn() -> bool,
) -> Option<String> {
    let mut seen = BTreeSet::new();
    // Both search backends may clip a hit. Only grant provenance if the
    // displayed text matches the entire normalized line of this version.
    let scan = scan::file(path, cancelled, |number, part, end| {
        if let Some(rest) = hits.get_mut(&number) {
            if let Some(suffix) = rest.strip_prefix(part) {
                *rest = suffix;
                if end && suffix.is_empty() {
                    if let Ok(n) = u32::try_from(number) {
                        seen.insert(n);
                    }
                }
            } else {
                hits.remove(&number);
            }
        }
    })
    .ok()??;
    if let Some(ctx) = ctx {
        ctx.store.record_snapshot(
            ctx.session_id,
            &canonical_key(path),
            scan.snapshot.as_deref(),
            &scan.tag,
            Some(seen),
        );
    }
    Some(scan.tag)
}

pub fn attach_tags(mut out: Value, tags: Map<String, Value>) -> Value {
    if !tags.is_empty() {
        out["tags"] = json!(tags);
    }
    out
}

pub fn invalidate_path(ctx: Option<&HashlineContext<'_>>, canonical_path: &str) {
    if let Some(ctx) = ctx {
        ctx.store.invalidate_path(ctx.session_id, canonical_path);
    }
}
