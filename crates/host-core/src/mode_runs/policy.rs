//! Tool policy: which hard deny governs a session's tool calls. The Host
//! derives it from persisted state only — the run, the session snapshot and
//! the builtin mode names — never from the mode a runtime reports.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};

use super::model::RunState;
use super::repository;
use super::snapshot::{self, ModePermission};
use crate::db::Database;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolPolicy {
    /// Agent: the session permission mode decides.
    Agent,
    /// Plan's allowlist and hard deny.
    Contract,
    /// Composed inspect stage; only native read operations are admitted.
    Inspect,
}

impl ToolPolicy {
    fn from_permission(permission: ModePermission) -> Self {
        match permission {
            ModePermission::Agent => Self::Agent,
            ModePermission::Contract => Self::Contract,
        }
    }

    /// The builtin mode name `PermissionManager` evaluates for this policy,
    /// so the manager itself keeps its builtin-only vocabulary.
    pub fn permission_mode(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Contract | Self::Inspect => "plan",
        }
    }
}

/// Everything `tools.execute` needs to authorize one call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authorization {
    /// Host-resolved execution mode; the input preference may already be Agent.
    pub mode: String,
    pub policy: ToolPolicy,
    /// A Host-started continuation turn holds the session's run claim.
    pub host_turn: bool,
}

impl Authorization {
    pub fn permission_mode(&self) -> &'static str {
        self.policy.permission_mode()
    }

    /// Mode handed to the plugin runtime's plan-safe gate: builtin contract
    /// names keep their own spelling, custom contract modes read as `plan`.
    pub fn plugin_mode(&self) -> &str {
        match self.policy {
            ToolPolicy::Agent if self.mode == "ptc" => "ptc",
            ToolPolicy::Agent => "agent",
            ToolPolicy::Contract if matches!(self.mode.as_str(), "plan" | "goal") => &self.mode,
            ToolPolicy::Contract | ToolPolicy::Inspect => "plan",
        }
    }

    /// A builtin Goal keeps the user's session permission across its turns.
    /// Other unattended staged modes retain their existing permission ceiling.
    pub fn cap_permission_mode(&self, effective: String) -> String {
        if self.host_turn && self.mode != "goal" && effective == "auto" {
            "accept-edits".into()
        } else {
            effective
        }
    }
}

fn session_row(conn: &Connection, session_id: &str) -> Result<Option<(String, Option<String>)>> {
    Ok(conn
        .prepare_cached("SELECT mode, mode_snapshot_hash FROM sessions WHERE id = ?1")?
        .query_row(params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?)
}

/// Resolution order: the open run of the session's mode (its stage's
/// permission), then the session snapshot of that mode, then the builtin
/// names. Any other id fails closed to `Contract`.
fn resolve(
    conn: &Connection,
    session_id: &str,
    mode: &str,
    hash: Option<&str>,
) -> Result<ToolPolicy> {
    // Policy-only consumers (including Todo) do not receive a workflow
    // claim. Never fall back to Agent while an interrupted turn drains.
    let revoked: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM mode_runs WHERE session_id=?1 AND active_turn_id IS NOT NULL
            AND (state='stopped' OR (state='paused' AND pause_after_turn=1)))",
        [session_id],
        |row| row.get(0),
    )?;
    if revoked {
        return Ok(ToolPolicy::Inspect);
    }
    if let Some(run) = repository::open_run(conn, session_id)? {
        if run.mode_id == mode {
            let snapshot = snapshot::require(conn, &run.snapshot_hash)?;
            if snapshot.definition.composition.is_some() {
                return Ok(match snapshot.definition.stage(&run.stage_id) {
                    Some(stage) if stage.permission == ModePermission::Agent => ToolPolicy::Agent,
                    _ => ToolPolicy::Inspect,
                });
            }
            return Ok(snapshot
                .definition
                .stage(&run.stage_id)
                .map(|stage| ToolPolicy::from_permission(stage.permission))
                .unwrap_or(ToolPolicy::Contract));
        }
    }
    if let Some(hash) = hash {
        if let Some(snapshot) = snapshot::load(conn, hash)? {
            if snapshot.definition.id == mode {
                if snapshot.definition.composition.is_some() {
                    return Ok(ToolPolicy::Inspect);
                }
                return Ok(ToolPolicy::from_permission(snapshot.definition.permission));
            }
        }
        if mode == "ptc" {
            return Ok(ToolPolicy::Contract);
        }
    }
    Ok(if crate::sessions::is_agent_like_mode(mode) {
        ToolPolicy::Agent
    } else {
        ToolPolicy::Contract
    })
}

pub fn ptc_session_snapshot(db: &Database, session_id: &str) -> Result<Option<serde_json::Value>> {
    let Some((mode, hash)) = session_row(db.conn(), session_id)? else {
        return Err(super::mode_error("MODE_SESSION_NOT_FOUND"));
    };
    if mode != "ptc" {
        return Err(super::mode_error("MODE_SESSION_CHANGED"));
    }
    let Some(hash) = hash else {
        return Ok(None);
    };
    let saved = snapshot::require(db.conn(), &hash)?;
    if saved.definition.id != mode {
        return Err(super::mode_error("MODE_SNAPSHOT_INVALID"));
    }
    Ok(Some(saved.value))
}

pub fn allows_builtin_agent_tools(db: &Database, session_id: &str) -> Result<bool> {
    let Some((mode, hash)) = repository::session_mode_row(db.conn(), session_id)? else {
        return Ok(false);
    };
    if let Some(run) = repository::open_run(db.conn(), session_id)? {
        if run.active_turn_id.is_some() {
            if run.state != RunState::Running || run.advanced_in_turn {
                return Ok(false);
            }
            let saved = snapshot::require(db.conn(), &run.snapshot_hash)?;
            return Ok(crate::sessions::is_agent_like_mode(&run.mode_id)
                && saved.definition.id == run.mode_id
                && saved.definition.composition.is_some()
                && saved.value["source"] == "builtin"
                && saved
                    .definition
                    .stage(&run.stage_id)
                    .is_some_and(|stage| stage.permission == ModePermission::Agent));
        }
        if run.mode_id == mode {
            return Ok(false);
        }
    }
    Ok(crate::sessions::is_agent_like_mode(&mode) && hash.is_none())
}

/// An active composed claim executes its frozen snapshot, not the input preference.
fn execution_mode(conn: &Connection, session_id: &str, mode: String) -> Result<String> {
    if let Some(run) = repository::open_run(conn, session_id)? {
        let composed_claim = run.composition.is_some() && run.state == RunState::Running;
        let goal_input_reset = mode == "agent" && run.mode_id == "goal";
        if run.active_turn_id.is_some() && (composed_claim || goal_input_reset) {
            return Ok(run.mode_id);
        }
    }
    Ok(mode)
}

/// Tool policy of a session, or `None` for an unknown session.
pub fn tool_policy(db: &Database, session_id: &str) -> Result<Option<ToolPolicy>> {
    tool_policy_conn(db.conn(), session_id)
}

/// `tool_policy` on a connection or open transaction.
pub fn tool_policy_conn(conn: &Connection, session_id: &str) -> Result<Option<ToolPolicy>> {
    let Some((mode, hash)) = session_row(conn, session_id)? else {
        return Ok(None);
    };
    let mode = execution_mode(
        conn,
        session_id,
        crate::sessions::normalize_mode(Some(&mode)),
    )?;
    resolve(conn, session_id, &mode, hash.as_deref()).map(Some)
}

/// Authorization inputs for one tool call, or `None` for an unknown session.
pub fn authorization(db: &Database, session_id: &str) -> Result<Option<Authorization>> {
    let conn = db.conn();
    let Some((mode, hash)) = session_row(conn, session_id)? else {
        return Ok(None);
    };
    let mode = execution_mode(
        conn,
        session_id,
        crate::sessions::normalize_mode(Some(&mode)),
    )?;
    let policy = resolve(conn, session_id, &mode, hash.as_deref())?;
    let host_turn = repository::host_turn_active(conn, session_id)?;
    Ok(Some(Authorization {
        mode,
        policy,
        host_turn,
    }))
}

/// Do not let a stale, undecided or superseded composed turn fall back to
/// the currently selected session mode's (potentially broader) tool policy.
pub fn authorize_workflow_tool(
    db: &Database,
    authorization: &Authorization,
    session_id: &str,
    turn_id: Option<&str>,
    tool: &str,
) -> Result<()> {
    let conn = db.conn();
    let (stale, active, workflow_mode): (bool, bool, bool) = conn.query_row(
        "SELECT
          EXISTS(SELECT 1 FROM mode_workflow_turns t JOIN mode_runs r ON r.id=t.run_id
            WHERE r.session_id=?1 AND t.turn_id=?2),
          EXISTS(SELECT 1 FROM mode_runs r JOIN mode_workflows w ON w.run_id=r.id
            WHERE r.session_id=?1 AND r.active_turn_id=?2 AND r.mode_id=?3 AND r.state='running' AND r.advanced_in_turn=0),
          EXISTS(SELECT 1 FROM mode_runs r JOIN mode_workflows w ON w.run_id=r.id
            WHERE r.session_id=?1 AND r.mode_id=?3 AND r.state IN ('running','waiting','paused','budget_exhausted'))",
        params![session_id, turn_id, authorization.mode], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if (stale || workflow_mode || authorization.policy == ToolPolicy::Inspect) && !active {
        return Err(super::mode_error("MODE_CLAIM_MISMATCH"));
    }
    if authorization.policy == ToolPolicy::Inspect && !matches!(tool, "Read" | "Glob" | "Grep") {
        return Err(super::mode_error("MODE_INSPECT_READ_ONLY"));
    }
    Ok(())
}
