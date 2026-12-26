//! Text-only file tools for a private plugin run directory. Never dispatches
//! through session tools, shells, project resolution, or external commands.
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Result};
use globset::GlobBuilder;
use regex::RegexBuilder;
use serde_json::Value;
use walkdir::WalkDir;

use super::write_scope;

pub(crate) const NAMES: &[&str] = &["Read", "Glob", "Grep", "Write", "Edit"];
const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_ENTRIES: usize = 4096;
const MAX_RESULTS: usize = 200;
const MAX_SCAN_BYTES: usize = 8 * 1024 * 1024;
const MAX_SEARCH_TEXT: usize = 64 * 1024;

fn invalid(field: &str) -> anyhow::Error {
    anyhow!("INVALID_PARAMS: invalid {field}")
}

fn string<'a>(args: &'a Value, field: &str, limit: usize) -> Result<&'a str> {
    args.get(field)
        .and_then(Value::as_str)
        .filter(|value| value.len() <= limit)
        .ok_or_else(|| invalid(field))
}

fn relative(path: &str, allow_root: bool) -> Result<PathBuf> {
    if path == "." && allow_root {
        return Ok(PathBuf::new());
    }
    let parts = path.split(['/', '\\']);
    if parts.clone().count() > 16 {
        return Err(invalid("path"));
    }
    let mut relative = PathBuf::new();
    for part in parts {
        // Portable relative names only: no traversal, drive/UNC prefix,
        // alternate stream, Windows device alias, or VCS metadata.
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || ["COM", "LPT"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|suffix| {
                    matches!(suffix, "¹" | "²" | "³")
                        || (suffix.len() == 1 && suffix.as_bytes()[0].is_ascii_digit())
                })
            });
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.eq_ignore_ascii_case(".git")
            || part.ends_with(['.', ' '])
            || part.len() > 255
            || device
            || part
                .chars()
                .any(|ch| ch.is_control() || ":<>\"|?*".contains(ch))
        {
            return Err(invalid("path"));
        }
        relative.push(part);
    }
    Ok(relative)
}

fn scoped_error(error: std::io::Error) -> anyhow::Error {
    match error.kind() {
        std::io::ErrorKind::NotFound => anyhow!("NOT_FOUND: file or directory not found"),
        _ => anyhow!(
            "PERMISSION_DENIED: cannot access the private run path ({:?})",
            error.kind()
        ),
    }
}

fn read(root: &Path, path: &Path) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    write_scope::open_workspace_file(root, path)
        .map_err(scoped_error)?
        .take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(scoped_error)?;
    if bytes.len() > MAX_FILE_BYTES {
        bail!("LIMIT_EXCEEDED: file exceeds the tool byte limit");
    }
    Ok(bytes)
}

fn utf8(bytes: &[u8]) -> Result<&str> {
    std::str::from_utf8(bytes).map_err(|_| invalid("UTF-8 file content"))
}

#[derive(Clone, serde::Deserialize, serde::Serialize)]
pub(crate) struct ProjectPrefix {
    path: PathBuf,
    directory: bool,
}

impl ProjectPrefix {
    pub(crate) fn permits(&self, path: &Path, directory: bool) -> bool {
        if self.directory {
            path.starts_with(&self.path)
        } else {
            !directory && path == self.path
        }
    }

    pub(crate) fn permits_prefix(&self, prefix: &Self) -> bool {
        self.permits(&prefix.path, prefix.directory)
    }
}
/// Freeze portable project-relative prefixes. Links and missing entries are
/// not accepted as scope roots; a permitted directory can contain new files.
pub(crate) fn project_prefixes(root: &Path, paths: &[String]) -> Result<Vec<ProjectPrefix>> {
    if paths.len() > 64 {
        return Err(invalid("scope.paths"));
    }
    paths
        .iter()
        .map(|input| {
            if input.len() > 1024 {
                return Err(invalid("scope.paths"));
            }
            let prefix = relative(input, true)?;
            let path = root.join(&prefix);
            let directory = std::fs::symlink_metadata(&path)
                .map_err(scoped_error)?
                .is_dir();
            if directory {
                write_scope::check_artifact_directory(&path, None).map_err(scoped_error)?;
            } else {
                write_scope::open_workspace_file(root, &path).map_err(scoped_error)?;
            }
            Ok(ProjectPrefix {
                path: prefix,
                directory,
            })
        })
        .collect()
}

fn check_prefix(
    path: &Path,
    prefixes: Option<&[ProjectPrefix]>,
    directory_search: bool,
) -> Result<()> {
    if prefixes.is_some_and(|prefixes| {
        !prefixes
            .iter()
            .any(|prefix| prefix.permits(path, directory_search))
    }) {
        bail!("PERMISSION_DENIED: path is outside the plugin agent project scope");
    }
    Ok(())
}

pub(crate) fn execute(
    root: &Path,
    name: &str,
    args: &Value,
    prefixes: Option<&[ProjectPrefix]>,
) -> Result<String> {
    if !args.is_object() {
        return Err(invalid("args"));
    }
    if matches!(name, "Glob" | "Grep") {
        let input = match args.get("path") {
            Some(_) => string(args, "path", 1024)?,
            None => ".",
        };
        let relative = relative(input, true)?;
        let base = root.join(&relative);
        let is_file =
            name == "Grep" && std::fs::symlink_metadata(&base).is_ok_and(|entry| entry.is_file());
        check_prefix(&relative, prefixes, !is_file)?;
        return search(root, &base, name, string(args, "pattern", 1024)?, is_file);
    }
    let relative = relative(string(args, "path", 1024)?, false)?;
    check_prefix(&relative, prefixes, false)?;
    let path = root.join(relative);
    match name {
        "Read" => Ok(utf8(&read(root, &path)?)?.to_owned()),
        "Write" => {
            let content = string(args, "content", MAX_FILE_BYTES)?;
            write_scope::write_private_file(root, &path, content.as_bytes(), true)
                .map_err(scoped_error)?;
            Ok("File written".into())
        }
        "Edit" => {
            let old = string(args, "old_string", MAX_FILE_BYTES)?;
            let new = string(args, "new_string", MAX_FILE_BYTES)?;
            let bytes = read(root, &path)?;
            let text = utf8(&bytes)?;
            if old.is_empty() || text.match_indices(old).take(2).count() != 1 {
                return Err(invalid("old_string (must match exactly once)"));
            }
            if text.len() - old.len() + new.len() > MAX_FILE_BYTES {
                bail!("LIMIT_EXCEEDED: file exceeds the tool byte limit");
            }
            write_scope::write_private_file(
                root,
                &path,
                text.replacen(old, new, 1).as_bytes(),
                false,
            )
            .map_err(scoped_error)?;
            Ok("File edited".into())
        }
        _ => bail!("PERMISSION_DENIED: unsupported file tool"),
    }
}

fn search(
    root: &Path,
    base: &Path,
    name: &str,
    pattern: &str,
    base_is_file: bool,
) -> Result<String> {
    if pattern.is_empty() {
        return Err(invalid("pattern"));
    }
    let glob = if name == "Glob" {
        Some(
            GlobBuilder::new(pattern)
                .literal_separator(true)
                .build()
                .map_err(|_| invalid("glob pattern"))?
                .compile_matcher(),
        )
    } else {
        None
    };
    let regex = if name == "Grep" {
        Some(
            RegexBuilder::new(pattern)
                .size_limit(1024 * 1024)
                .build()
                .map_err(|_| invalid("regex pattern"))?,
        )
    } else {
        None
    };
    // Grep also accepts a single regular file. Opening a file is always
    // handle-relative and rejects hard links, regardless of enumeration.
    if !base_is_file {
        write_scope::check_artifact_directory(base, None).map_err(scoped_error)?;
    }
    let mut output = String::new();
    let mut matches = 0;
    let mut scanned = 0;
    let scan = WalkDir::new(base)
        .follow_links(false)
        .follow_root_links(false)
        .min_depth(usize::from(!base_is_file))
        .max_depth(if base_is_file { 0 } else { 16 })
        .into_iter()
        .filter_entry(|entry| !entry.file_name().eq_ignore_ascii_case(".git"));
    for (index, entry) in scan.enumerate() {
        if index == MAX_ENTRIES || matches == MAX_RESULTS || scanned >= MAX_SCAN_BYTES {
            output.push_str("[Search limit reached]");
            break;
        }
        let entry =
            entry.map_err(|_| anyhow!("PERMISSION_DENIED: cannot enumerate the run directory"))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let relative = path
            .strip_prefix(root)?
            .to_string_lossy()
            .replace('\\', "/");
        if let Some(glob) = &glob {
            if glob.is_match(path.strip_prefix(base)?) {
                // Do not expose names of linked or swapped entries either.
                if write_scope::open_workspace_file(root, path).is_ok() {
                    output.push_str(&relative);
                    output.push('\n');
                    matches += 1;
                }
            }
        } else if let Some(regex) = &regex {
            let bytes = match read(root, path) {
                Ok(bytes) => bytes,
                Err(error) if base_is_file => return Err(error),
                Err(_) => continue,
            };
            scanned += bytes.len();
            let Ok(text) = utf8(&bytes) else { continue };
            for (i, line) in text.lines().enumerate() {
                if regex.is_match(line) {
                    let preview: String = line.chars().take(512).collect();
                    output.push_str(&format!("{relative}:{}: {preview}\n", i + 1));
                    matches += 1;
                    if matches == MAX_RESULTS || output.len() >= MAX_SEARCH_TEXT {
                        output.push_str("[Search limit reached]");
                        return Ok(output);
                    }
                }
            }
        }
        if output.len() >= MAX_SEARCH_TEXT {
            output.push_str("[Search limit reached]");
            break;
        }
    }
    Ok(output)
}
