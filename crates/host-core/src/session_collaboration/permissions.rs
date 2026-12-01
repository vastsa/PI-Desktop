use crate::{db::Database, sessions};
use anyhow::{anyhow, Result};

pub(super) fn effective_mode(db: &Database, session_id: &str) -> Result<String> {
    let mode = sessions::session_permission_mode(db, session_id)?
        .ok_or_else(|| anyhow!("NOT_FOUND: session {session_id}"))?;
    if mode != "inherit" {
        return Ok(mode);
    }
    Ok(db
        .get_setting("app")?
        .and_then(|settings| {
            settings
                .get("defaultPermissionMode")
                .and_then(|value| value.as_str())
                .map(str::to_owned)
        })
        .filter(|mode| sessions::is_valid_permission_mode(mode) && mode != "inherit")
        .unwrap_or_else(|| "ask".into()))
}

/// Whether a session's mode grants agent-level communication rights.
/// Authoritative check: run stage permission, then the mode definition
/// snapshot's `permission`, then the builtin id. Custom modes with
/// `permission: agent` participate; everything else fails closed.
pub(super) fn may_communicate(db: &Database, session_id: &str) -> Result<bool> {
    use crate::sessions::{tool_policy, ToolPolicy};
    Ok(matches!(
        tool_policy(db, session_id)?,
        Some(ToolPolicy::Agent)
    ))
}

fn require_communicable(db: &Database, session_id: &str) -> Result<()> {
    if !may_communicate(db, session_id)? {
        return Err(anyhow!(
            "PERMISSION_DENIED: session communication requires a mode with permission: agent"
        ));
    }
    Ok(())
}

pub(super) fn check_target(db: &Database, session_id: &str, ceiling: &str) -> Result<()> {
    fn rank(mode: &str) -> u8 {
        match mode {
            "auto" => 2,
            "accept-edits" => 1,
            _ => 0,
        }
    }
    if rank(&effective_mode(db, session_id)?) > rank(ceiling) {
        return Err(anyhow!(
            "PERMISSION_DENIED: target permission mode exceeds the sending session's authorization"
        ));
    }
    require_communicable(db, session_id)
}
