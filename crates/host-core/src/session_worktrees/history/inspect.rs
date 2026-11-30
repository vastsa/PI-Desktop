//! Fixed read-only operations for the native history browser. Object IDs are
//! bound to this checkout's HEAD; path selection is by a returned diff entry.
use super::{
    history_page, oid, output, with_deadline, GitRunner, HistoryPage, Path, WorktreeError,
};
use serde::Serialize;
use std::{path::Component, str};

const MAX_FILES: usize = 128;
const OUTPUT_BYTES: usize = 128 * 1024;

fn invalid(detail: &str) -> WorktreeError {
    WorktreeError::new("INVALID_ARGUMENT", detail)
}
fn stale() -> WorktreeError {
    WorktreeError::new(
        "CONFLICT",
        "The session checkout changed. Reopen its history.",
    )
}

async fn check_head(git: &GitRunner, root: &Path, head: &str) -> Result<(), WorktreeError> {
    if !oid(head) {
        return Err(invalid("Expected a full Git commit ID"));
    }
    let current = output(git, root, &["rev-parse", "--verify", "HEAD^{commit}"], 128).await?;
    if current.code != 0 || current.bytes.trim_ascii() != head.as_bytes() {
        return Err(stale());
    }
    Ok(())
}

pub async fn read_more(
    git: &GitRunner,
    root: &Path,
    head: &str,
    offset: u32,
) -> Result<HistoryPage, WorktreeError> {
    with_deadline(async {
        check_head(git, root, head).await?;
        let page = history_page(git, root, head, offset).await?;
        check_head(git, root, head).await?;
        Ok(page)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_path: Option<String>,
    status: String,
    can_locate: bool,
}
#[derive(Serialize)]
pub struct FileList {
    files: Vec<ChangedFile>,
    truncated: bool,
}
#[derive(Serialize)]
pub struct Patch {
    text: String,
    truncated: bool,
}

fn relative_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 4096
        && !name.contains(['\\', '\0'])
        && name
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != ".." && !s.eq_ignore_ascii_case(".git"))
        && Path::new(name)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
}

async fn first_parent(
    git: &GitRunner,
    root: &Path,
    head: &str,
    hash: &str,
) -> Result<Option<String>, WorktreeError> {
    if !oid(hash) {
        return Err(invalid("Expected a full Git commit ID"));
    }
    check_head(git, root, head).await?;
    if hash != head
        && output(git, root, &["merge-base", "--is-ancestor", hash, head], 32)
            .await?
            .code
            != 0
    {
        return Err(invalid("Commit is not in this checkout's history"));
    }
    let parents = output(
        git,
        root,
        &["rev-list", "--parents", "-n1", hash, "--"],
        8192,
    )
    .await?;
    let mut words = str::from_utf8(&parents.bytes)
        .unwrap_or_default()
        .split_ascii_whitespace();
    if parents.code != 0 || words.next() != Some(hash) {
        return Err(invalid("Commit is not available"));
    }
    let parent = words.next();
    if parent.is_some_and(|id| !oid(id)) {
        return Err(invalid("Invalid parent commit"));
    }
    if parent.is_none() {
        // Git omits shallow-boundary parents from rev-list, but the commit
        // header still has the parent immediately after the tree.
        let commit = output(git, root, &["cat-file", "commit", hash], 256).await?;
        if commit.code != 0 {
            return Err(invalid("Commit is not available"));
        }
        if commit
            .bytes
            .split(|&byte| byte == b'\n')
            .nth(1)
            .is_some_and(|line| line.starts_with(b"parent "))
        {
            return Err(WorktreeError::new(
                "WORKTREE_SHALLOW_BOUNDARY",
                "Commit changes are unavailable because the parent is missing from this shallow clone",
            ));
        }
    }
    Ok(parent.map(str::to_owned))
}

async fn diff(
    git: &GitRunner,
    root: &Path,
    hash: &str,
    parent: Option<&str>,
    selection: Option<&ChangedFile>,
) -> Result<super::Output, WorktreeError> {
    let mut args = vec![
        "--literal-pathspecs",
        "diff-tree",
        "--no-commit-id",
        "--root",
        "--relative",
        "-r",
        "-M",
        "-l128",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--submodule=short",
    ];
    if selection.is_some() {
        args.push("-p");
    } else {
        args.extend(["--name-status", "-z"]);
    }
    if let Some(parent) = parent {
        args.push(parent);
    }
    args.extend([hash, "--"]);
    if let Some(selected) = selection {
        if let Some(old) = selected.previous_path.as_deref() {
            args.push(old);
        }
        args.push(&selected.path);
    } else {
        args.push(".");
    }
    let out = output(git, root, &args, OUTPUT_BYTES).await?;
    if out.code != 0 {
        return Err(WorktreeError::new(
            "WORKTREE_GIT_FAILED",
            "Cannot read this commit's changes",
        ));
    }
    Ok(out)
}

async fn file_list(
    git: &GitRunner,
    root: &Path,
    hash: &str,
    parent: Option<&str>,
) -> Result<FileList, WorktreeError> {
    let out = diff(git, root, hash, parent, None).await?;
    let mut tokens = out
        .bytes
        .split_inclusive(|&byte| byte == 0)
        .map_while(|s| s.strip_suffix(&[0]));
    let mut files = Vec::new();
    let mut truncated = out.overflow;
    while let Some(status) = tokens.next() {
        if files.len() == MAX_FILES {
            truncated = true;
            break;
        }
        let code = status.first().copied().unwrap_or(0);
        let Some(first) = tokens.next() else { break };
        let (name, old) = if code == b'R' || code == b'C' {
            let Some(new) = tokens.next() else { break };
            (new, Some(first))
        } else {
            (first, None)
        };
        let Some(name) = str::from_utf8(name).ok().filter(|s| relative_name(s)) else {
            truncated = true;
            continue;
        };
        let previous_path = old
            .and_then(|s| str::from_utf8(s).ok())
            .filter(|s| relative_name(s))
            .map(str::to_owned);
        let can_locate = code != b'D'
            && crate::workspace::resolve_in_workspace(root, name).is_ok_and(|p| p.is_file());
        files.push(ChangedFile {
            path: name.to_owned(),
            previous_path,
            status: char::from(code).to_string(),
            can_locate,
        });
    }
    Ok(FileList { files, truncated })
}

pub async fn inspect_commit(
    git: &GitRunner,
    root: &Path,
    head: &str,
    hash: &str,
) -> Result<FileList, WorktreeError> {
    with_deadline(async {
        let parent = first_parent(git, root, head, hash).await?;
        let files = file_list(git, root, hash, parent.as_deref()).await?;
        check_head(git, root, head).await?;
        Ok(files)
    })
    .await
}

pub async fn inspect_diff(
    git: &GitRunner,
    root: &Path,
    head: &str,
    hash: &str,
    path: &str,
) -> Result<Patch, WorktreeError> {
    if !relative_name(path) {
        return Err(invalid("Invalid checkout-relative filename"));
    }
    with_deadline(async {
        let parent = first_parent(git, root, head, hash).await?;
        let files = file_list(git, root, hash, parent.as_deref()).await?;
        let selection = files
            .files
            .iter()
            .find(|f| f.path == path)
            .ok_or_else(|| invalid("File is not in this commit's change list"))?;
        let out = diff(git, root, hash, parent.as_deref(), Some(selection)).await?;
        check_head(git, root, head).await?;
        Ok(Patch {
            text: String::from_utf8_lossy(&out.bytes).into_owned(),
            truncated: out.overflow,
        })
    })
    .await
}

#[cfg(test)]
mod tests;
