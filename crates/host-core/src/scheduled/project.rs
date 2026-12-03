use crate::db::{canonical_project_path, Database};
use anyhow::Result;

pub(crate) fn bound_tasks(db: &Database, path: &str) -> Result<Vec<super::ScheduledTask>> {
    let path = canonical_project_path(path);
    Ok(super::list_tasks(db)?
        .into_iter()
        .filter(|task| {
            path.is_some()
                && task
                    .workspace_path
                    .as_deref()
                    .and_then(canonical_project_path)
                    == path
        })
        .collect())
}

/// Admission owns a task before its session has opened a turn.
pub fn has_running_tasks(db: &Database, path: &str) -> Result<bool> {
    for task in bound_tasks(db, path)? {
        if super::automation::running(db, &task.id)? {
            return Ok(true);
        }
    }
    Ok(false)
}
