//! Optional system `rg` backend for the Grep tool.
//!
//! Codex prefers `rg` when the machine has it. PI-Desktop keeps Grep as the
//! model-facing contract (budgets, newest-first, scoped ignore) and uses a
//! direct `rg` exec as the fast path when a binary is on the user PATH.
//! Spawn failures and `rg` exit 2 fall back to the in-process searcher so a
//! missing or broken install never changes the tool's public shape.

use super::{
    clip_chars, display_tool_path, glob_matches, grep_output,
    ignore_rules::{rg_args, ToolIgnoreFiles},
    GrepHit, GrepOutput, BUDGET_SEARCH, MAX_LINE_CHARS,
};
use crate::workspace::ToolRoot;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use globset::GlobSet;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

/// Cap on a single `rg --json` record and on the records retained for results.
const RG_STDOUT_CAP: usize = 8 * 1024 * 1024;

pub struct SystemGrep<'a> {
    pub pattern: &'a str,
    pub search_dir: &'a Path,
    pub workspace_root: &'a Path,
    /// Root whose `.pi-desktopignore` applies (workspace root, or the search
    /// root for scratch/external searches).
    pub ignore_root: &'a Path,
    pub root_kind: ToolRoot,
    pub scoped: bool,
    pub include: Option<&'a GlobSet>,
    pub mode: &'a str,
    pub case_insensitive: bool,
    pub head_limit: usize,
}

#[cfg(test)]
thread_local! {
    static TEST_RG: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub struct TestRgGuard;

#[cfg(test)]
pub fn current_test_rg() -> Option<PathBuf> {
    TEST_RG.with(|rg| rg.borrow().clone())
}

#[cfg(test)]
pub fn install_test_rg(path: PathBuf) -> TestRgGuard {
    TEST_RG.with(|rg| *rg.borrow_mut() = Some(path));
    TestRgGuard
}

#[cfg(test)]
impl Drop for TestRgGuard {
    fn drop(&mut self) {
        TEST_RG.with(|rg| *rg.borrow_mut() = None);
    }
}

pub(super) fn try_system_rg(req: SystemGrep<'_>) -> Option<GrepOutput> {
    let rg = resolve_rg()?;
    grep_with_rg(&rg, req)
}

fn resolve_rg() -> Option<PathBuf> {
    #[cfg(test)]
    {
        TEST_RG.with(|rg| rg.borrow().clone())
    }
    #[cfg(not(test))]
    {
        if std::env::var_os("PI_DESKTOP_DISABLE_RG").is_some() {
            return None;
        }
        if let Some(overridden) = std::env::var_os("PI_DESKTOP_RG") {
            let path = PathBuf::from(overridden);
            return path.is_file().then_some(path);
        }
        crate::tools::shell::find_user_program("rg")
    }
}

fn grep_with_rg(rg: &Path, req: SystemGrep<'_>) -> Option<GrepOutput> {
    let mut args: Vec<String> = vec![
        "--json".into(),
        "--no-config".into(),
        "--hidden".into(),
        "--crlf".into(),
    ];
    // Per-file cap: content never needs more than headLimit hits from one file.
    // count mode needs the real per-file total, so it is left unbounded.
    if req.mode == "filesWithMatches" {
        args.push("--max-count".into());
        args.push("1".into());
    } else if req.mode == "content" {
        // One extra match lets the host set `truncated` the same way the
        // in-process path peeks past headLimit.
        args.push("--max-count".into());
        args.push(req.head_limit.saturating_add(1).to_string());
    }
    if req.case_insensitive {
        args.push("-i".into());
    }
    if req.scoped {
        args.push("--no-ignore-parent".into());
    }
    args.extend(rg_args(req.scoped));
    let ignore_files = ToolIgnoreFiles::load(req.ignore_root, req.scoped);
    let mut command = Command::new(rg);
    command.args(&args);
    for file in ignore_files.paths() {
        command.arg("--ignore-file").arg(file);
    }
    let mut child = command
        .args(["-e", req.pattern, "--"])
        .arg(req.search_dir)
        // `--ignore-file` patterns are matched relative to the working
        // directory, so anchor it at the ignore root.
        .current_dir(req.ignore_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let mut reader = BufReader::with_capacity(64 * 1024, stdout);
    let mut raw = Vec::new();
    let mut total = 0_usize;
    let mut capped = false;
    let mut parsed: BTreeMap<PathBuf, FileHits> = BTreeMap::new();
    loop {
        raw.clear();
        let n = match reader
            .by_ref()
            .take((RG_STDOUT_CAP + 1) as u64)
            .read_until(b'\n', &mut raw)
        {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        };
        if n > RG_STDOUT_CAP {
            capped = true;
            break;
        }
        let event = serde_json::from_slice::<Value>(&raw).ok();
        let data = event
            .as_ref()
            .filter(|event| event.get("type").and_then(Value::as_str) == Some("match"))
            .and_then(|event| event.get("data"));
        // Reuse the walker's native-path handling rather than dropping a hit
        // when rg reports a path that is not representable as text.
        if data.is_some_and(|data| data.pointer("/path/bytes").is_some()) {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        // An include glob passed to rg would override its credential type
        // filter. Keep filtering by the host's include instead.
        let matched = data.and_then(|data| parse_rg_match(data, req.search_dir, req.include));
        if req.include.is_none() || matched.is_some() {
            total += n;
            if total > RG_STDOUT_CAP {
                capped = true;
                break;
            }
        }
        if let Some((path, hit)) = matched {
            let entry = parsed.entry(path).or_insert_with_key(|path| FileHits {
                mtime: std::fs::metadata(path)
                    .ok()
                    .and_then(|meta| meta.modified().ok())
                    .unwrap_or(UNIX_EPOCH),
                lines: Vec::new(),
            });
            entry.lines.push(hit);
        }
    }
    if capped {
        let _ = child.kill();
    }
    let status = child.wait().ok()?;
    // 0 = matches, 1 = no matches. Anything else is an rg failure: fall back.
    if !capped && !status.success() && status.code() != Some(1) {
        return None;
    }

    Some(build_result(req, parsed, capped))
}

struct MatchLine {
    number: usize,
    text: String,
    clipped: bool,
    lossy: bool,
}

struct FileHits {
    mtime: SystemTime,
    lines: Vec<MatchLine>,
}

fn parse_rg_match(
    data: &Value,
    search_dir: &Path,
    include: Option<&GlobSet>,
) -> Option<(PathBuf, MatchLine)> {
    let path_text = data.get("path")?.get("text")?.as_str()?;
    if path_text.is_empty() {
        return None;
    }
    let mut path = PathBuf::from(path_text);
    if path.is_relative() {
        path = search_dir.join(path);
    }
    // Do not return any path the host denies, even after rg glob filtering.
    if super::ignore_rules::is_sensitive_path(&path) {
        return None;
    }
    if include.is_some_and(|set| {
        let relative = path
            .strip_prefix(search_dir)
            .ok()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(&path);
        !glob_matches(set, relative)
    }) {
        return None;
    }
    let number = usize::try_from(data.get("line_number")?.as_u64()?).ok()?;
    let lines = data.get("lines")?;
    let (mut text, lossy) = if let Some(text) = lines.get("text").and_then(Value::as_str) {
        (text.to_string(), false)
    } else {
        let bytes = B64.decode(lines.get("bytes")?.as_str()?).ok()?;
        (String::from_utf8_lossy(&bytes).into_owned(), true)
    };
    text.truncate(text.trim_end_matches(['\n', '\r']).len());
    let (text, clipped) = clip_chars(text, MAX_LINE_CHARS);
    Some((
        path,
        MatchLine {
            number,
            text,
            clipped,
            lossy,
        },
    ))
}

fn build_result(
    req: SystemGrep<'_>,
    parsed: BTreeMap<PathBuf, FileHits>,
    stdout_capped: bool,
) -> GrepOutput {
    let mut files: Vec<(PathBuf, FileHits)> = parsed.into_iter().collect();
    files.sort_by(|a, b| b.1.mtime.cmp(&a.1.mtime).then_with(|| a.0.cmp(&b.0)));

    let mut hits = Vec::new();
    let mut counts: Vec<Value> = Vec::new();
    let mut matched_files: Vec<String> = Vec::new();
    let mut total_matches = 0_usize;
    let mut clipped_lines = 0_usize;
    let mut bytes = 0_usize;
    let mut truncated = stdout_capped;

    'files: for (path, file) in files {
        let shown = display_tool_path(req.root_kind, req.workspace_root, &path);
        let file_matches = file.lines.len();
        if file_matches == 0 {
            continue;
        }
        match req.mode {
            "content" => {
                for MatchLine {
                    number,
                    text,
                    clipped,
                    lossy,
                } in file.lines
                {
                    if clipped {
                        clipped_lines += 1;
                    }
                    bytes += shown.len() + text.len() + 48;
                    if hits.len() >= req.head_limit || bytes > BUDGET_SEARCH.max_bytes {
                        truncated = true;
                        break 'files;
                    }
                    hits.push(GrepHit {
                        path: shown.clone(),
                        line: number,
                        text,
                        fully_shown: !clipped && !lossy,
                    });
                    total_matches += 1;
                }
                matched_files.push(shown);
            }
            "filesWithMatches" => {
                total_matches += file_matches;
                matched_files.push(shown);
                if matched_files.len() >= req.head_limit {
                    truncated = true;
                    break;
                }
            }
            _ => {
                total_matches += file_matches;
                matched_files.push(shown.clone());
                counts.push(json!({ "path": shown, "count": file_matches }));
                if matched_files.len() >= req.head_limit {
                    truncated = true;
                    break;
                }
            }
        }
    }

    let mut out = grep_output(
        req.mode,
        hits,
        counts,
        matched_files,
        total_matches,
        clipped_lines,
        truncated,
    );
    if stdout_capped {
        out.add_notice("rg output reached its 8 MiB budget; some matches were not returned".into());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_match_line_is_clipped_and_crlf_stripped() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.txt");
        std::fs::write(&file, "x").unwrap();
        let long = format!("needle{}\r\n", "!".repeat(MAX_LINE_CHARS + 8));
        let event = json!({
            "type": "match",
            "data": {
                "path": { "text": file.to_string_lossy() },
                "line_number": 3,
                "lines": { "text": long },
            }
        });
        let (path, line) = parse_rg_match(&event["data"], dir.path(), None).expect("file recorded");
        assert_eq!(path, file);
        assert_eq!(line.number, 3);
        assert_eq!(line.text.chars().count(), MAX_LINE_CHARS);
        assert!(line.clipped);
        assert!(!line.text.contains('\r'));
    }
}
