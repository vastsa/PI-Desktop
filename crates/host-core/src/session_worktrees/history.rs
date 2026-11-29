//! Bounded, local-only Git metadata for the message pane. No diff, external
//! helper, hook, network operation or renderer-provided ref is needed.

use super::{git::GitRunner, WorktreeError};
use serde::Serialize;
use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;

const MAX_COMMITS: usize = 30;
const MAX_LOG_BYTES: usize = 256 * 1024;

#[derive(Serialize)]
pub struct Context {
    branch: Option<String>,
    head: Option<String>,
    commits: Vec<Commit>,
    truncated: bool,
}

#[derive(Serialize)]
struct Commit {
    hash: String,
    subject: String,
    author: String,
    date: String,
    body: String,
}

struct Output {
    code: i32,
    bytes: Vec<u8>,
    overflow: bool,
}

async fn output(git: &GitRunner, root: &Path, args: &[&str], limit: usize) -> io::Result<Output> {
    let mut child = git
        .history_command(root, args)
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("missing Git stdout"))?;
    let mut bytes = Vec::new();
    stdout
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > limit {
        bytes.truncate(limit);
        // kill_on_drop also handles the deadline and cancellation paths.
        return Ok(Output {
            code: 0,
            bytes,
            overflow: true,
        });
    }
    Ok(Output {
        code: child.wait().await?.code().unwrap_or(-1),
        bytes,
        overflow: false,
    })
}

fn field(bytes: &[u8], max: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut chars = text.trim().chars();
    let mut result: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        result.push('…');
    }
    result
}

fn oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

async fn snapshot(git: &GitRunner, root: &Path) -> Result<Option<Context>, WorktreeError> {
    let info = output(git, root, &["rev-parse", "--is-inside-work-tree"], 32).await?;
    if info.code != 0 || info.bytes.trim_ascii() != b"true" {
        return Ok(None);
    }
    let symbolic = output(git, root, &["symbolic-ref", "--quiet", "HEAD"], 4096).await?;
    let reference = match symbolic.code {
        0 if !symbolic.overflow => String::from_utf8_lossy(&symbolic.bytes).trim().to_owned(),
        1 => "HEAD".into(), // detached
        _ => {
            return Err(WorktreeError::new(
                "WORKTREE_GIT_FAILED",
                "Cannot read the current branch",
            ))
        }
    };
    let branch = reference.strip_prefix("refs/heads/").map(str::to_owned);
    let tip = output(
        git,
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ],
        128,
    )
    .await?;
    if tip.code == 1 && branch.is_some() {
        return Ok(Some(Context {
            branch,
            head: None,
            commits: vec![],
            truncated: false,
        }));
    }
    let head = field(&tip.bytes, 64);
    if tip.code != 0 || !oid(&head) {
        return Err(WorktreeError::new(
            "WORKTREE_GIT_FAILED",
            "Cannot read the branch tip",
        ));
    }
    let HistoryPage { commits, truncated } = history_page(git, root, &head, 0).await?;
    Ok(Some(Context {
        branch,
        head: Some(head),
        commits,
        truncated,
    }))
}

#[derive(Serialize)]
pub struct HistoryPage {
    commits: Vec<Commit>,
    truncated: bool,
}

async fn history_page(
    git: &GitRunner,
    root: &Path,
    head: &str,
    offset: u32,
) -> Result<HistoryPage, WorktreeError> {
    let count = format!("--max-count={}", MAX_COMMITS + 1);
    let log = output(
        git,
        root,
        &[
            "log",
            &format!("--skip={offset}"),
            &count,
            "--no-patch",
            "--no-notes",
            "--no-show-signature",
            "--no-decorate",
            "--encoding=UTF-8",
            "-z",
            "--format=tformat:%H%x00%an%x00%aI%x00%s%x00%b",
            head,
            "--",
        ],
        MAX_LOG_BYTES,
    )
    .await?;
    if log.code != 0 {
        return Err(WorktreeError::new(
            "WORKTREE_GIT_FAILED",
            "Cannot read commit history",
        ));
    }
    let mut fields = log.bytes.split(|&b| b == 0);
    let mut commits = Vec::new();
    let mut truncated = log.overflow;
    while let Some(hash) = fields.next().filter(|v| !v.is_empty()) {
        if commits.len() == MAX_COMMITS {
            truncated = true;
            break;
        }
        let hash = field(hash, 64);
        if !oid(&hash) {
            break;
        }
        let (Some(author), Some(date), Some(subject)) =
            (fields.next(), fields.next(), fields.next())
        else {
            break;
        };
        commits.push(Commit {
            hash,
            author: field(author, 200),
            date: field(date, 40),
            subject: field(subject, 240),
            body: field(fields.next().unwrap_or_default(), 1500),
        });
    }
    Ok(HistoryPage { commits, truncated })
}

async fn with_deadline<T>(
    operation: impl std::future::Future<Output = Result<T, WorktreeError>>,
) -> Result<T, WorktreeError> {
    tokio::time::timeout(Duration::from_secs(5), operation)
        .await
        .map_err(|_| WorktreeError::new("WORKTREE_GIT_TIMEOUT", "Git history read timed out"))?
}

pub async fn read(git: &GitRunner, root: &Path) -> Result<Option<Context>, WorktreeError> {
    with_deadline(snapshot(git, root)).await
}

mod inspect;
pub use inspect::{inspect_commit, inspect_diff, read_more};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_worktrees::test_support::{git_cmd, init_repo};

    #[tokio::test]
    async fn shows_branch_then_detached_history_with_bounded_commit_details() {
        let dir = tempfile::tempdir().unwrap();
        let git = GitRunner::default();
        assert!(read(&git, dir.path()).await.unwrap().is_none());
        git_cmd(dir.path(), &["init", "-q", "-b", "main"]);
        let unborn = read(&git, dir.path()).await.unwrap().unwrap();
        assert_eq!(unborn.branch.as_deref(), Some("main"));
        assert!(unborn.head.is_none() && unborn.commits.is_empty());
        let repo = init_repo(&dir.path().join("project"));
        git_cmd(
            &repo,
            &[
                "commit",
                "--allow-empty",
                "-qm",
                "会话",
                "-m",
                &"x".repeat(5000),
            ],
        );
        let result = read(&git, &repo).await.unwrap().unwrap();
        assert_eq!(result.branch.as_deref(), Some("main"));
        assert_eq!(result.commits.len(), 2);
        assert_eq!(
            result.head.as_deref(),
            Some(result.commits[0].hash.as_str())
        );
        assert_eq!(result.commits[0].subject, "会话");
        assert_eq!(result.commits[0].author, "PI Test");
        assert!(result.commits[0].body.ends_with('…'));
        assert!(!result.truncated);
        git_cmd(&repo, &["checkout", "-q", "--detach", "HEAD~1"]);
        let detached = read(&git, &repo).await.unwrap().unwrap();
        assert_eq!(detached.branch, None);
        assert_eq!(detached.commits[0].subject, "init");
    }
}
