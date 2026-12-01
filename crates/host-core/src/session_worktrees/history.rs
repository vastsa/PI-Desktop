//! Bounded, local-only Git identity of a session checkout for the message
//! pane: its branch and tip. Commit history belongs to the File Manager
//! plugin. No diff, external helper, hook, network operation or
//! renderer-provided ref is needed.

use super::{git::GitRunner, WorktreeError};
use serde::Serialize;
use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;

#[derive(Serialize)]
pub struct Context {
    branch: Option<String>,
    head: Option<String>,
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
        return Ok(Some(Context { branch, head: None }));
    }
    let head = String::from_utf8_lossy(&tip.bytes).trim().to_owned();
    if tip.code != 0 || tip.overflow || !oid(&head) {
        return Err(WorktreeError::new(
            "WORKTREE_GIT_FAILED",
            "Cannot read the branch tip",
        ));
    }
    Ok(Some(Context {
        branch,
        head: Some(head),
    }))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_worktrees::test_support::{git_cmd, init_repo};

    #[tokio::test]
    async fn reads_branch_and_tip_without_history() {
        let dir = tempfile::tempdir().unwrap();
        let git = GitRunner::default();
        assert!(read(&git, dir.path()).await.unwrap().is_none());
        git_cmd(dir.path(), &["init", "-q", "-b", "main"]);
        let unborn = read(&git, dir.path()).await.unwrap().unwrap();
        assert_eq!(unborn.branch.as_deref(), Some("main"));
        assert!(unborn.head.is_none());
        let repo = init_repo(&dir.path().join("project"));
        git_cmd(&repo, &["commit", "--allow-empty", "-qm", "会话"]);
        let result = read(&git, &repo).await.unwrap().unwrap();
        assert_eq!(result.branch.as_deref(), Some("main"));
        let head = result.head.expect("branch tip");
        assert!(oid(&head));
        let json = serde_json::to_value(read(&git, &repo).await.unwrap()).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 2, "only branch and head");
        git_cmd(&repo, &["checkout", "-q", "--detach", "HEAD~1"]);
        let detached = read(&git, &repo).await.unwrap().unwrap();
        assert_eq!(detached.branch, None);
        assert!(detached.head.is_some_and(|tip| tip != head));
    }
}
