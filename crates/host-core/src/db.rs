#![allow(unused_imports)]

pub(crate) use anyhow::{anyhow, Context, Result};
pub(crate) use rusqlite::{params, Connection, OptionalExtension};
pub(crate) use serde::Serialize;
pub(crate) use serde_json::Value;
pub(crate) use std::path::{Path, PathBuf};

// v43 shipped as a stable release while Epoch 2 entered at v41 on the
// development branch, so v44 upgrades existing v43 databases to Epoch 2 and
// v45 records that shared project roots may exist (ADR 0249). v47 adds the
// session speed tier (#2507).
/// Current SQLite schema version.
pub const SCHEMA_VERSION: i64 = 47;

/// Absolute approval deadline for a newly submitted Plan or Goal proposal.
pub const PLAN_APPROVAL_TIMEOUT_MS: i64 = 30 * 60 * 1000;

/// Durable notification rows kept globally.
pub const NOTIFICATION_KEEP: i64 = 200;

mod backup;
mod completion_report_migration;
mod context_strategy_migration;
mod epoch_migration;
mod legacy_goal_migration;
mod migrations;
mod mode_run_elapsed_migration;
mod mode_runs_migration;
mod model;
mod model_discovery_migration;
mod plugin_providers_migration;
mod project_groups;
mod project_ownership;
mod project_path_migration;
mod ptc_migration;
mod repositories;
mod schema;
mod schema_rebuild;
mod session_artifacts_migration;
mod session_collaboration_migration;
mod session_fast_mode_migration;
mod session_goal_migration;
mod session_mode_migration;
mod session_title_source_migration;
mod shared_root_migration;
mod tool_image_storage_migration;
mod turn_permission_ceiling_migration;
mod turn_steering_migration;
mod worktree_migration;
pub(crate) use backup::{create_migration_backup, migration_backup_path};
pub(crate) use migrations::{
    archive_legacy_db, migrate_and_validate_top_level_mode, migrate_app_settings,
    migrate_v10_to_v15, migrate_v11_to_v15, migrate_v12_to_v15, migrate_v13_to_v15,
    migrate_v14_to_v15, migrate_v17_to_v18, migrate_v18_to_v19, migrate_v19_to_v20,
    migrate_v20_to_v21, migrate_v7_to_v8, migrate_v8_to_v15, migrate_v9_to_v15,
    validate_session_modes,
};
pub(crate) use mode_runs_migration::MODE_RUNS_SCHEMA;
pub(crate) use model::PlanWorkRow;
pub use model::{Database, ProjectMemoryEntryRecord, ProjectMemoryRecord, ProjectRecord};
pub(crate) use project_groups::ProjectPrimaryConflict;
pub use project_groups::{
    ProjectGroupContextRecord, ProjectGroupRecord, ProjectGroupRoot, RemoteWorkspace,
    REMOTE_PROJECT_PREFIX,
};
pub(crate) use project_ownership::ProjectFolderOwnerConflict;
pub(crate) use repositories::{
    canonical_project_path, normalize_project_path, project_display_name, project_path_key,
    strip_obsolete_plan_approval_permission_mode, upsert_project_row, MAX_PROJECT_MEMORY_BYTES,
    OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE,
};
pub(crate) use schema::{PLAN_APPROVALS_SCHEMA, SCHEMA_LATEST, SESSION_TODO_DDL};
pub(crate) use session_fast_mode_migration::{migrate_v26_to_v27, migrate_v46_to_v47};
pub(crate) use session_goal_migration::SESSION_GOAL_SCHEMA;
pub(crate) use session_title_source_migration::migrate_v22_to_v23;
pub(crate) use worktree_migration::{migrate_v23_to_v24, WORKTREE_DDL};

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Parse an RFC3339 timestamp into epoch ms, falling back to `now`.
pub fn ts_to_ms(value: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|_| now_ms())
}

/// Epoch ms -> RFC3339 (UTC, `Z` suffix) for the wire format.
pub fn ms_to_ts(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "db/project_path_tests.rs"]
mod project_path_tests;

#[cfg(test)]
#[path = "db/completion_report_migration_tests.rs"]
mod completion_report_migration_tests;
