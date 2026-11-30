use super::*;
use crate::session_worktrees::test_support::{git_cmd, init_repo};
use std::fs;

#[tokio::test]
async fn inspect_session_checkout_pages_files_and_historical_patch() {
    let temp = tempfile::tempdir().unwrap();
    let repo = init_repo(&temp.path().join("repo"));
    let git = GitRunner::default();
    let base = git_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_owned();
    let sub = repo.join("sub");
    fs::create_dir(&sub).unwrap();
    fs::write(repo.join("private-to-parent.txt"), "outside\n").unwrap();
    fs::write(sub.join("literal [1].txt"), "one\n").unwrap();
    fs::write(sub.join("old.txt"), "old\n").unwrap();
    git_cmd(&repo, &["add", "."]);
    git_cmd(&repo, &["commit", "-qm", "add files"]);
    fs::write(sub.join("literal [1].txt"), "two\n").unwrap();
    fs::remove_file(sub.join("old.txt")).unwrap();
    git_cmd(&repo, &["add", "-u"]);
    git_cmd(&repo, &["commit", "-qm", "change files"]);
    let head = git_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_owned();
    assert_eq!(
        read_more(&git, &sub, &head, 1).await.unwrap().commits[0].subject,
        "add files"
    );
    let details = inspect_commit(&git, &sub, &head, &head).await.unwrap();
    assert_eq!(details.files.len(), 2);
    assert!(details
        .files
        .iter()
        .any(|f| f.path == "old.txt" && !f.can_locate));
    assert!(details
        .files
        .iter()
        .any(|f| f.path == "literal [1].txt" && f.can_locate));
    assert!(inspect_diff(&git, &sub, &head, &head, "literal [1].txt")
        .await
        .unwrap()
        .text
        .contains("+two"));
    assert!(inspect_diff(&git, &sub, &head, &head, "old.txt")
        .await
        .unwrap()
        .text
        .contains("-old"));
    for p in [
        "../private-to-parent.txt",
        "*.txt",
        ":(glob)*",
        "not-changed",
    ] {
        assert!(inspect_diff(&git, &sub, &head, &head, p).await.is_err());
    }
    assert!(
        inspect_commit(&git, &repo, &base, &base).await.is_err(),
        "stale branch snapshot"
    );
    let initial = inspect_commit(&git, &repo, &head, &base).await.unwrap();
    assert!(initial
        .files
        .iter()
        .any(|f| f.path == "README.md" && f.status == "A"));
    git_cmd(&repo, &["checkout", "-qb", "side", &base]);
    git_cmd(&repo, &["commit", "--allow-empty", "-qm", "side history"]);
    let side = git_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_owned();
    git_cmd(&repo, &["checkout", "-q", "main"]);
    assert!(
        inspect_commit(&git, &repo, &head, &side).await.is_err(),
        "unreachable commit"
    );
    git_cmd(&repo, &["merge", "--no-ff", "-qm", "merge side", "side"]);
    let merged = git_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_owned();
    let full = read_more(&git, &repo, &merged, 0).await.unwrap();
    let next = read_more(&git, &repo, &merged, 1).await.unwrap();
    assert_eq!(
        next.commits.iter().map(|c| &c.hash).collect::<Vec<_>>(),
        full.commits[1..]
            .iter()
            .map(|c| &c.hash)
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn shallow_boundary_has_no_change_list_or_patch_until_history_is_deepened() {
    let temp = tempfile::tempdir().unwrap();
    let repo = init_repo(&temp.path().join("repo"));
    fs::write(repo.join("unchanged.txt"), "unchanged\n").unwrap();
    git_cmd(&repo, &["add", "unchanged.txt"]);
    git_cmd(&repo, &["commit", "-qm", "add unchanged file"]);
    fs::write(repo.join("README.md"), "modified\n").unwrap();
    git_cmd(&repo, &["commit", "-qam", "modify readme"]);
    let head = git_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_owned();
    git_cmd(
        temp.path(),
        &["clone", "-q", "--no-local", "--depth=1", "repo", "shallow"],
    );
    let shallow = temp.path().join("shallow");
    let git = GitRunner::default();
    assert_eq!(
        read_more(&git, &shallow, &head, 0)
            .await
            .unwrap()
            .commits
            .len(),
        1
    );
    assert_eq!(
        inspect_commit(&git, &shallow, &head, &head)
            .await
            .err()
            .map(|err| err.code),
        Some("WORKTREE_SHALLOW_BOUNDARY")
    );
    assert_eq!(
        inspect_diff(&git, &shallow, &head, &head, "unchanged.txt")
            .await
            .err()
            .map(|err| err.code),
        Some("WORKTREE_SHALLOW_BOUNDARY")
    );

    git_cmd(&shallow, &["fetch", "-q", "--deepen=1"]);
    let changes = inspect_commit(&git, &shallow, &head, &head).await.unwrap();
    assert_eq!(changes.files.len(), 1);
    assert_eq!(changes.files[0].path, "README.md");
    assert_eq!(changes.files[0].status, "M");
    let patch = inspect_diff(&git, &shallow, &head, &head, "README.md")
        .await
        .unwrap();
    assert!(patch.text.contains("-init\n+modified\n"));
}
