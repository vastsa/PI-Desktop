//! Persistence for composed workflow inputs and decisions. Callers own the
//! transaction and must establish the run/session/turn identity first.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::Serialize;

use super::mode_error;
use super::model::{tail, ModeRun};
use crate::db::{now_ms, PLAN_APPROVAL_TIMEOUT_MS};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRef {
    pub artifact_id: String,
    pub artifact_revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Decision {
    Approval {
        artifact_id: String,
        artifact_revision: i64,
        expires_at_ms: i64,
    },
    Start {
        #[serde(flatten)]
        approval: Option<ArtifactRef>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersion {
    pub artifact_id: String,
    pub revision: i64,
    pub content: String,
    #[serde(skip)]
    pub stage_id: String,
    #[serde(skip)]
    pub decision: String,
    #[serde(skip)]
    pub created_at: i64,
}

const VERSION_COLUMNS: &str = "artifact_id, revision, content, stage_id, decision, created_at";

fn version_from_row(row: &Row<'_>) -> rusqlite::Result<ArtifactVersion> {
    Ok(ArtifactVersion {
        artifact_id: row.get(0)?,
        revision: row.get(1)?,
        content: row.get(2)?,
        stage_id: row.get(3)?,
        decision: row.get(4)?,
        created_at: row.get(5)?,
    })
}

pub(super) fn insert(conn: &Connection, run: &ModeRun, request: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO mode_workflows(run_id, request) VALUES (?1, ?2)",
        params![run.id, request],
    )?;
    Ok(())
}

pub(super) fn request(conn: &Connection, run_id: &str) -> Result<String> {
    Ok(conn.query_row(
        "SELECT request FROM mode_workflows WHERE run_id=?1",
        [run_id],
        |row| row.get(0),
    )?)
}

pub(super) fn require_start(
    conn: &Connection,
    run_id: &str,
    approved: Option<&ArtifactVersion>,
) -> Result<Decision> {
    let approval = approved.map(|version| ArtifactRef {
        artifact_id: version.artifact_id.clone(),
        artifact_revision: version.revision,
    });
    update_start(conn, run_id, true, approval.as_ref())?;
    Ok(Decision::Start { approval })
}

pub(super) fn clear_start(conn: &Connection, run_id: &str) -> Result<()> {
    update_start(conn, run_id, false, None)
}

fn update_start(
    conn: &Connection,
    run_id: &str,
    required: bool,
    approval: Option<&ArtifactRef>,
) -> Result<()> {
    if conn.execute(
        "UPDATE mode_workflows SET start_required=?2, start_artifact_id=?3, start_artifact_revision=?4 WHERE run_id=?1",
        params![run_id, required, approval.map(|a| &a.artifact_id), approval.map(|a| a.artifact_revision)],
    )? != 1
    {
        return Err(mode_error("MODE_WORKFLOW_MISSING"));
    }
    Ok(())
}

pub(super) fn decision(conn: &Connection, run_id: &str) -> Result<Option<Decision>> {
    let start = conn.query_row(
        "SELECT start_artifact_id, start_artifact_revision FROM mode_workflows WHERE run_id=?1 AND start_required=1",
        [run_id],
        |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<i64>>(1)?)),
    ).optional()?;
    if let Some(start) = start {
        let approval = match start {
            (Some(artifact_id), Some(artifact_revision)) => Some(ArtifactRef {
                artifact_id,
                artifact_revision,
            }),
            (None, None) => None,
            _ => return Err(mode_error("MODE_ARTIFACT_REVISION_CONFLICT")),
        };
        return Ok(Some(Decision::Start { approval }));
    }
    Ok(conn.query_row(
        "SELECT artifact_id, revision, created_at FROM mode_workflow_artifacts WHERE run_id=?1 AND decision='pending'",
        [run_id], |row| Ok(Decision::Approval {
            artifact_id: row.get(0)?, artifact_revision: row.get(1)?,
            expires_at_ms: row.get::<_, i64>(2)?.saturating_add(PLAN_APPROVAL_TIMEOUT_MS),
        }),
    ).optional()?)
}

pub(super) fn submit(
    conn: &Connection,
    run: &ModeRun,
    turn_id: &str,
    id: &str,
    content: &str,
) -> Result<ArtifactVersion> {
    // A completion retry in the same claimed turn must not create a second
    // version or allow an existing submission's bytes to change.
    if let Some(version) = conn.query_row(
        &format!("SELECT {VERSION_COLUMNS} FROM mode_workflow_artifacts WHERE run_id=?1 AND artifact_id=?2 AND turn_id=?3"),
        params![run.id, id, turn_id], version_from_row,
    ).optional()? {
        if version.content != content || version.stage_id != run.stage_id {
            return Err(mode_error("MODE_ARTIFACT_IMMUTABLE"));
        }
        return Ok(version);
    }
    let created_at = now_ms();
    let revision = conn.query_row(
        "INSERT INTO mode_workflow_artifacts(run_id, artifact_id, revision, stage_id, turn_id, content, decision, created_at)
         SELECT ?1, ?2, COALESCE(MAX(revision), 0) + 1, ?3, ?4, ?5, 'submitted', ?6
           FROM mode_workflow_artifacts WHERE run_id=?1 AND artifact_id=?2 RETURNING revision",
        params![run.id, id, run.stage_id, turn_id, content, created_at], |row| row.get(0),
    )?;
    conn.execute(
        "UPDATE mode_workflow_artifacts SET revision_stage_id=NULL
         WHERE run_id=?1 AND artifact_id=?2 AND revision_stage_id IS NOT NULL",
        params![run.id, id],
    )?;
    Ok(ArtifactVersion {
        artifact_id: id.to_owned(),
        revision,
        content: content.to_owned(),
        stage_id: run.stage_id.clone(),
        decision: "submitted".into(),
        created_at,
    })
}

pub(super) fn latest(
    conn: &Connection,
    run_id: &str,
    artifact_id: &str,
) -> Result<Option<ArtifactVersion>> {
    Ok(conn.query_row(
        &format!("SELECT {VERSION_COLUMNS} FROM mode_workflow_artifacts WHERE run_id=?1 AND artifact_id=?2 ORDER BY revision DESC LIMIT 1"),
        params![run_id, artifact_id], version_from_row,
    ).optional()?)
}

pub(super) fn approved(
    conn: &Connection,
    run_id: &str,
    artifact_id: &str,
) -> Result<ArtifactVersion> {
    latest(conn, run_id, artifact_id)?
        .filter(|version| version.decision == "approved")
        .ok_or_else(|| mode_error("MODE_ARTIFACT_NOT_APPROVED"))
}

pub(super) fn change_decision(
    conn: &Connection,
    run_id: &str,
    version: &ArtifactVersion,
    next: &str,
) -> Result<()> {
    if conn.execute(
        "UPDATE mode_workflow_artifacts SET decision=?5
         WHERE run_id=?1 AND artifact_id=?2 AND revision=?3 AND decision=?4
           AND revision=(SELECT MAX(revision) FROM mode_workflow_artifacts WHERE run_id=?1 AND artifact_id=?2)",
        params![run_id, version.artifact_id, version.revision, version.decision, next],
    )? != 1 {
        return Err(mode_error("MODE_ARTIFACT_REVISION_CONFLICT"));
    }
    Ok(())
}

#[derive(Serialize)]
pub(super) struct RevisionContext {
    artifact: ArtifactVersion,
    #[serde(skip_serializing_if = "Option::is_none")]
    feedback: Option<String>,
}

pub(super) fn revision_context(
    conn: &Connection,
    run: &ModeRun,
) -> Result<Option<RevisionContext>> {
    Ok(conn
        .query_row(
            &format!(
                "SELECT {VERSION_COLUMNS}, rejection_feedback FROM mode_workflow_artifacts
                  WHERE run_id=?1 AND revision_stage_id=?2 AND decision='rejected'"
            ),
            params![run.id, run.stage_id],
            |row| {
                Ok(RevisionContext {
                    artifact: version_from_row(row)?,
                    feedback: row.get(6)?,
                })
            },
        )
        .optional()?)
}

pub(super) fn clear_revision_context(conn: &Connection, run_id: &str) -> Result<()> {
    conn.execute(
        "UPDATE mode_workflow_artifacts SET revision_stage_id=NULL WHERE run_id=?1 AND revision_stage_id IS NOT NULL",
        [run_id],
    )?;
    Ok(())
}

pub(super) fn record_rejection(
    conn: &Connection,
    run_id: &str,
    version: &ArtifactVersion,
    feedback: Option<&str>,
    revision_stage: Option<&str>,
) -> Result<()> {
    clear_revision_context(conn, run_id)?;
    if conn.execute(
        "UPDATE mode_workflow_artifacts SET rejection_feedback=?4, revision_stage_id=?5
         WHERE run_id=?1 AND artifact_id=?2 AND revision=?3 AND decision='rejected'",
        params![
            run_id,
            version.artifact_id,
            version.revision,
            feedback,
            revision_stage
        ],
    )? != 1
    {
        return Err(mode_error("MODE_ARTIFACT_REVISION_CONFLICT"));
    }
    Ok(())
}

pub(super) fn clear_decision(conn: &Connection, run_id: &str) -> Result<()> {
    clear_start(conn, run_id)?;
    clear_revision_context(conn, run_id)?;
    conn.execute("UPDATE mode_workflow_artifacts SET decision='rejected' WHERE run_id=?1 AND decision='pending'", [run_id])?;
    Ok(())
}

pub(super) fn append_handoff(
    conn: &Connection,
    run_id: &str,
    turn_id: &str,
    round: i64,
    content: &str,
) -> Result<()> {
    if content.trim().is_empty() {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO mode_workflow_handoffs(run_id, turn_id, round, content) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(run_id, turn_id) DO NOTHING",
        params![run_id, turn_id, round, tail(content, 8192)],
    )?;
    Ok(())
}

pub(super) fn history(conn: &Connection, run_id: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare_cached(
        "SELECT content FROM (SELECT rowid, round, content FROM mode_workflow_handoffs WHERE run_id=?1 ORDER BY round DESC, rowid DESC LIMIT 8) ORDER BY round, rowid",
    )?;
    let items = stmt
        .query_map([run_id], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(items)
}

pub(super) fn has_submissions(conn: &Connection, run_id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM mode_workflow_artifacts WHERE run_id=?1)",
        [run_id],
        |row| row.get(0),
    )?)
}

pub(super) fn record_claim(conn: &Connection, run_id: &str, turn_id: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO mode_workflow_turns(run_id, turn_id) VALUES (?1, ?2)",
        params![run_id, turn_id],
    )?;
    Ok(())
}

pub(super) fn already_claimed(conn: &Connection, run_id: &str, turn_id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM mode_workflow_turns WHERE run_id=?1 AND turn_id=?2)",
        params![run_id, turn_id],
        |row| row.get(0),
    )?)
}
