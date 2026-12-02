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
    require_agent_permission(db, session_id)
}

/// Collaboration is allowed only when the session's tool policy is Agent:
/// a custom mode with `permission: agent` qualifies, while contract modes
/// and unknown sessions stay fail-closed.
pub(super) fn has_agent_permission(db: &Database, session_id: &str) -> Result<bool> {
    Ok(matches!(
        crate::mode_runs::tool_policy(db, session_id)?,
        Some(crate::mode_runs::ToolPolicy::Agent)
    ))
}

pub(super) fn require_agent_permission(db: &Database, session_id: &str) -> Result<()> {
    if !has_agent_permission(db, session_id)? {
        return Err(anyhow!(
            "PERMISSION_DENIED: session communication requires a mode with permission: agent"
        ));
    }
    Ok(())
}
