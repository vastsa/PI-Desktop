use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, ts_to_ms, Database};
use crate::sessions;

pub mod automation;
pub mod project;
pub mod timing;

/// Wire format matches the legacy Electron `scheduled-tasks.json` records so
/// the renderer keeps working unchanged (camelCase, RFC3339 timestamps).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTask {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub cadence: String,
    pub mode: String,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schedule: Option<timing::Schedule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    /// Whether each run continues one conversation or opens its own.
    #[serde(default = "default_session_mode")]
    pub session_mode: String,
    /// Existing conversation a `reuse` task writes into instead of opening a
    /// scheduler-owned one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    /// Presence distinguishes a saved project (including null) from legacy tasks.
    #[serde(skip)]
    pub(crate) workspace_bound: bool,
    /// Calendar intent is independent from Hourly's compatibility schedule.
    #[serde(skip)]
    pub(crate) calendar_configured: bool,
}

fn default_session_mode() -> String {
    "perRun".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRun {
    pub id: String,
    pub task_id: String,
    pub session_id: Option<String>,
    pub status: String,
    pub error_code: Option<String>,
    pub started_at: String,
    pub ended_at: Option<String>,
}

const CADENCES: [&str; 5] = ["manual", "hourly", "interval", "daily", "weekly"];

fn normalize_cadence(value: Option<&str>) -> String {
    match value {
        Some(v) if CADENCES.contains(&v) => v.to_string(),
        _ => "manual".to_string(),
    }
}

fn normalize_mode(value: Option<&Value>) -> String {
    sessions::normalize_builtin_mode(value.and_then(Value::as_str))
}

fn config_input(value: &Value) -> Option<&Value> {
    value
        .get("configJson")
        .or_else(|| value.get("config_json"))
        .or_else(|| value.get("config"))
}

fn explicit_mode(value: &Value) -> Option<&Value> {
    value.get("mode").or_else(|| value.get("operatingMode"))
}

fn config_value(value: Option<&Value>) -> Value {
    match value {
        Some(Value::Object(object)) => Value::Object(object.clone()),
        Some(Value::String(raw)) => serde_json::from_str(raw)
            .ok()
            .filter(|parsed: &Value| parsed.is_object())
            .unwrap_or_else(|| json!({})),
        _ => json!({}),
    }
}

fn config_json_value(raw: &str) -> Value {
    config_value(Some(&Value::String(raw.to_string())))
}

fn mode_from_config(config: &Value) -> String {
    normalize_mode(config.get("mode").or_else(|| config.get("operatingMode")))
}

fn task_mode(value: &Value) -> String {
    if let Some(mode) = explicit_mode(value) {
        return normalize_mode(Some(mode));
    }
    mode_from_config(&config_value(config_input(value)))
}

pub(crate) fn preserve_legacy_mode(task: &mut Value) {
    if task_mode(task) == "ptc" {
        task["mode"] = json!("agent");
    }
}

fn config_with_mode(mut config: Value, mode: &str) -> String {
    if !config.is_object() {
        config = json!({});
    }
    config
        .as_object_mut()
        .expect("config_json is an object")
        .insert("mode".into(), Value::String(mode.into()));
    config.to_string()
}

fn task_config_json(value: &Value) -> String {
    let mut config = config_value(config_input(value));
    if automation::validate_execution_input(value).is_ok() {
        automation::configure_execution(&mut config, value);
    }
    config_with_mode(config, &task_mode(value))
}

fn merge_config(base: &mut Value, incoming: &Value) {
    let Some(base_object) = base.as_object_mut() else {
        *base = json!({});
        return merge_config(base, incoming);
    };
    let Some(incoming_object) = incoming.as_object() else {
        return;
    };
    for (key, value) in incoming_object {
        base_object.insert(key.clone(), value.clone());
    }
}

fn updated_config_json(db: &Database, id: &str, params_json: &Value) -> Result<Option<String>> {
    let raw: Option<String> = db
        .conn()
        .query_row(
            "SELECT config_json FROM scheduled_tasks WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(None);
    };

    if explicit_mode(params_json).is_none() && config_input(params_json).is_none() {
        return Ok(Some(raw));
    }

    let mut config = config_json_value(&raw);
    if let Some(input) = config_input(params_json) {
        merge_config(&mut config, &config_value(Some(input)));
    }
    let mode = explicit_mode(params_json)
        .map(|value| normalize_mode(Some(value)))
        .unwrap_or_else(|| mode_from_config(&config));
    Ok(Some(config_with_mode(config, &mode)))
}

fn task_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduledTask> {
    let config = config_json_value(&row.get::<_, String>(4)?);
    let cadence: String = row.get(3)?;
    let calendar_configured = config
        .get("calendarConfigured")
        .and_then(Value::as_bool)
        .unwrap_or(matches!(cadence.as_str(), "daily" | "weekly"));
    let provider_id = config
        .get("providerId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string);
    let model_id = config
        .get("modelId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string);
    let (provider_id, model_id) = match (provider_id, model_id) {
        (Some(provider), Some(model)) => (Some(provider), Some(model)),
        _ => (None, None),
    };
    Ok(ScheduledTask {
        id: row.get(0)?,
        title: row.get(1)?,
        prompt: row.get(2)?,
        cadence,
        mode: mode_from_config(&config_json_value(&row.get::<_, String>(4)?)),
        enabled: row.get::<_, i64>(5)? != 0,
        created_at: ms_to_ts(row.get(6)?),
        updated_at: ms_to_ts(row.get(7)?),
        last_run_at: row.get::<_, Option<i64>>(8)?.map(ms_to_ts),
        schedule: config
            .get("schedule")
            .and_then(|value| serde_json::from_value(value.clone()).ok()),
        next_run_at: config
            .get("nextRunAt")
            .and_then(Value::as_i64)
            .map(ms_to_ts),
        workspace_bound: config.get("workspacePath").is_some(),
        calendar_configured,
        workspace_path: config
            .get("workspacePath")
            .and_then(Value::as_str)
            .and_then(crate::db::canonical_project_path),
        permission_mode: config
            .get("permissionMode")
            .and_then(Value::as_str)
            .filter(|mode| matches!(*mode, "ask" | "accept-edits" | "auto"))
            .map(str::to_string),
        provider_id,
        model_id,
        thinking_level: config
            .get("thinkingLevel")
            .and_then(Value::as_str)
            .filter(|level| sessions::is_valid_thinking_level(level))
            .map(str::to_string),
        // Absent or unrecognized config keeps the historical shape: one
        // conversation per run.
        session_mode: config
            .get("sessionMode")
            .and_then(Value::as_str)
            .filter(|mode| automation::TASK_SESSION_MODES.contains(mode))
            .unwrap_or("perRun")
            .to_string(),
        target_session_id: config
            .get("targetSessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
    })
}

const TASK_SELECT: &str =
    "SELECT id, title, prompt, cadence, config_json, enabled, created_at, updated_at, last_run_at
     FROM scheduled_tasks";

pub fn list_tasks(db: &Database) -> Result<Vec<ScheduledTask>> {
    let sql = format!("{TASK_SELECT} ORDER BY created_at DESC");
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt.query_map([], task_from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn get_task(db: &Database, id: &str) -> Result<Option<ScheduledTask>> {
    let sql = format!("{TASK_SELECT} WHERE id = ?1");
    db.conn()
        .prepare_cached(&sql)?
        .query_row(params![id], task_from_row)
        .optional()
        .map_err(Into::into)
}

pub fn create_task(db: &Database, params_json: &Value) -> Result<ScheduledTask> {
    let prompt = params_json
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let title: String = params_json
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if prompt.is_empty() {
            "Scheduled task"
        } else {
            &prompt
        })
        .chars()
        .take(80)
        .collect();
    let cadence = normalize_cadence(params_json.get("cadence").and_then(|v| v.as_str()));
    let mode = task_mode(params_json);
    let mut config = config_value(config_input(params_json));
    automation::configure(&mut config, params_json, &cadence, now_ms())?;
    let config_json = config_with_mode(config, &mode);
    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    let enabled = params_json
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    db.conn()
        .prepare_cached(
            "INSERT INTO scheduled_tasks
                (id, title, prompt, cadence, config_json, enabled, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?7, ?6, ?6)",
        )?
        .execute(params![
            id,
            title,
            prompt,
            cadence,
            config_json,
            now,
            enabled
        ])?;
    Ok(get_task(db, &id)?.expect("task just inserted"))
}

pub fn update_task(db: &Database, params_json: &Value) -> Result<Option<ScheduledTask>> {
    let Some(id) = params_json.get("id").and_then(|v| v.as_str()) else {
        return Ok(None);
    };
    let cadence = params_json
        .get("cadence")
        .and_then(|v| v.as_str())
        .map(|c| normalize_cadence(Some(c)));
    let Some(config_json) = updated_config_json(db, id, params_json)? else {
        return Ok(None);
    };
    let mut config = config_json_value(&config_json);
    let existing = get_task(db, id)?;
    if config.get("calendarConfigured").is_none() {
        config["calendarConfigured"] = json!(existing
            .as_ref()
            .is_some_and(|task| task.calendar_configured));
    }
    let effective_cadence = cadence
        .as_deref()
        .or_else(|| existing.as_ref().map(|task| task.cadence.as_str()))
        .unwrap_or("manual");
    automation::configure(&mut config, params_json, effective_cadence, now_ms())?;
    let config_json = config.to_string();
    let n = db
        .conn()
        .prepare_cached(
            "UPDATE scheduled_tasks SET
                title = COALESCE(?1, title),
                prompt = COALESCE(?2, prompt),
                cadence = COALESCE(?3, cadence),
                config_json = ?4,
                enabled = COALESCE(?5, enabled),
                updated_at = ?6
             WHERE id = ?7",
        )?
        .execute(params![
            params_json.get("title").and_then(|v| v.as_str()),
            params_json.get("prompt").and_then(|v| v.as_str()),
            cadence,
            config_json,
            params_json
                .get("enabled")
                .and_then(|v| v.as_bool())
                .map(|b| if b { 1 } else { 0 }),
            now_ms(),
            id
        ])?;
    if n == 0 {
        return Ok(None);
    }
    get_task(db, id)
}

pub fn delete_task(db: &Database, id: &str) -> Result<bool> {
    if automation::running(db, id)? {
        anyhow::bail!("cannot delete a running task");
    }
    let n = db
        .conn()
        .prepare_cached("DELETE FROM scheduled_tasks WHERE id = ?1")?
        .execute(params![id])?;
    Ok(n > 0)
}

/// One-shot import from the legacy Electron JSON store. Existing ids are
/// left untouched, making re-imports a no-op. Returns the imported count.
pub fn import_tasks(db: &Database, tasks: &[Value]) -> Result<usize> {
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    let mut imported = 0;
    for task in tasks {
        let Some(id) = task.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(prompt) = task.get("prompt").and_then(|v| v.as_str()) else {
            continue;
        };
        let title = task
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Scheduled task");
        let cadence = normalize_cadence(task.get("cadence").and_then(|v| v.as_str()));
        let config_json = task_config_json(task);
        let enabled = task
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let created = task
            .get("createdAt")
            .and_then(|v| v.as_str())
            .map(ts_to_ms)
            .unwrap_or_else(now_ms);
        let updated = task
            .get("updatedAt")
            .and_then(|v| v.as_str())
            .map(ts_to_ms)
            .unwrap_or(created);
        let last_run = task.get("lastRunAt").and_then(|v| v.as_str()).map(ts_to_ms);
        let n = tx
            .prepare_cached(
                "INSERT OR IGNORE INTO scheduled_tasks
                    (id, title, prompt, cadence, enabled, config_json, last_run_at, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?
            .execute(params![
                id,
                title,
                prompt,
                cadence,
                if enabled { 1 } else { 0 },
                config_json,
                last_run,
                created,
                updated
            ])?;
        imported += n;
    }
    tx.commit()?;
    Ok(imported)
}

/// Record a run start: stamps the task's last_run_at and opens a task_runs row.
pub fn begin_run(db: &Database, task_id: &str, session_id: Option<&str>) -> Result<String> {
    begin_run_with_ownership(db, task_id, session_id, true)
}

/// Record a run start, recording whether the scheduler owns the session (`true`)
/// or targeted an existing user session (`false`).
pub fn begin_run_with_ownership(
    db: &Database,
    task_id: &str,
    session_id: Option<&str>,
    owns_session: bool,
) -> Result<String> {
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    let now = now_ms();
    tx.prepare_cached(
        "UPDATE scheduled_tasks SET last_run_at = ?1, updated_at = ?1 WHERE id = ?2",
    )?
    .execute(params![now, task_id])?;
    let run_id = Uuid::new_v4().to_string();
    let owns_flag: i64 = if owns_session { 1 } else { 0 };
    tx.prepare_cached(
        "INSERT INTO task_runs (id, task_id, session_id, started_at, owns_session)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?
    .execute(params![run_id, task_id, session_id, now, owns_flag])?;
    tx.commit()?;
    Ok(run_id)
}

/// Resolve an explicitly configured target session if it still exists, matches
/// the task's mode, and belongs to the same workspace.
pub fn targeted_session(
    db: &Database,
    session_id: &str,
    project_path: Option<&str>,
    task_mode: &str,
) -> Result<Option<String>> {
    let found: Option<String> = db
        .conn()
        .prepare_cached(
            "SELECT s.id FROM sessions s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.id = ?1
               AND s.deleted_at IS NULL AND s.mode = ?3
               AND ((?2 IS NULL AND s.project_id IS NULL) OR p.path = ?2)",
        )?
        .query_row(params![session_id, project_path, task_mode], |row| {
            row.get(0)
        })
        .optional()?;
    let Some(session_id) = found else {
        return Ok(None);
    };
    if task_mode == "ptc" && !crate::mode_runs::allows_builtin_agent_tools(db, &session_id)? {
        return Ok(None);
    }
    Ok(Some(session_id))
}

/// The conversation a `reuse` task should continue: the session its newest
/// scheduler-owned run used, while that session still exists and still belongs
/// to the same project. A deleted conversation — or a task re-pointed at
/// another folder — starts a new one instead of replaying into the wrong
/// workspace.
pub fn reusable_session(
    db: &Database,
    task_id: &str,
    project_path: Option<&str>,
    task_mode: &str,
) -> Result<Option<String>> {
    let found: Option<String> = db
        .conn()
        .prepare_cached(
            "SELECT s.id FROM sessions s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.id = (SELECT session_id FROM task_runs
                           WHERE task_id = ?1 AND COALESCE(owns_session, 1) = 1
                           ORDER BY started_at DESC, rowid DESC LIMIT 1)
               AND s.deleted_at IS NULL AND s.mode = ?3
               AND s.expert_plugin_id IS NULL
               AND ((?2 IS NULL AND s.project_id IS NULL) OR p.path = ?2)",
        )?
        .query_row(params![task_id, project_path, task_mode], |row| row.get(0))
        .optional()?;
    let Some(session_id) = found else {
        return Ok(None);
    };
    if task_mode == "ptc" && !crate::mode_runs::allows_builtin_agent_tools(db, &session_id)? {
        return Ok(None);
    }
    Ok(Some(session_id))
}

pub fn finish_run(
    db: &Database,
    run_id: &str,
    status: &str,
    error_code: Option<&str>,
) -> Result<bool> {
    let status = match status {
        "completed" | "aborted" | "error" => status,
        _ => "completed",
    };
    let n = db
        .conn()
        .prepare_cached(
            "UPDATE task_runs SET status = ?1, error_code = ?2, ended_at = ?3
             WHERE id = ?4 AND status = 'running'",
        )?
        .execute(params![status, error_code, now_ms(), run_id])?;
    Ok(n > 0)
}

fn run_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskRun> {
    Ok(TaskRun {
        id: row.get(0)?,
        task_id: row.get(1)?,
        session_id: row.get(2)?,
        status: row.get(3)?,
        error_code: row.get(4)?,
        started_at: ms_to_ts(row.get(5)?),
        ended_at: row.get::<_, Option<i64>>(6)?.map(ms_to_ts),
    })
}

/// Newest first. `task_id` scopes the read to one task's history; without it the
/// window spans every task and is bounded by `limit` (1..200).
pub fn list_runs(db: &Database, task_id: Option<&str>, limit: i64) -> Result<Vec<TaskRun>> {
    let limit = limit.clamp(1, 200);
    let mut out = Vec::new();
    if let Some(task_id) = task_id {
        let mut stmt = db.conn().prepare_cached(
            "SELECT id, task_id, session_id, status, error_code, started_at, ended_at
             FROM task_runs WHERE task_id = ?1 ORDER BY started_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![task_id, limit], run_from_row)?;
        out.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    } else {
        let mut stmt = db.conn().prepare_cached(
            "SELECT id, task_id, session_id, status, error_code, started_at, ended_at
             FROM task_runs ORDER BY started_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit], run_from_row)?;
        out.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    }
    Ok(out)
}

/// The newest run of every task, whatever the size of the history table. The
/// task column reads this rather than a global window, so a task that has been
/// idle while other tasks produced hundreds of runs still reports its own last
/// outcome instead of "never run". Ties on `started_at` resolve the way the run
/// history orders them: by id, descending.
pub fn latest_run_per_task(db: &Database) -> Result<Vec<TaskRun>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, task_id, session_id, status, error_code, started_at, ended_at
         FROM task_runs
         WHERE rowid = (
             SELECT rowid FROM task_runs AS newer
             WHERE newer.task_id = task_runs.task_id
             ORDER BY newer.started_at DESC, newer.id DESC
             LIMIT 1
         )
         ORDER BY started_at DESC",
    )?;
    let rows = stmt.query_map([], run_from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn test_db() -> Database {
        let dir = std::env::temp_dir().join(format!("pi-desktop-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Database::open(&dir.join("test.sqlite")).unwrap()
    }

    #[test]
    fn crud_and_run_lifecycle() {
        let db = test_db();
        let task = create_task(&db, &json!({ "prompt": "run tests", "cadence": "daily" })).unwrap();
        assert_eq!(task.cadence, "daily");
        assert_eq!(task.mode, "agent");
        let config: String = db
            .conn()
            .query_row(
                "SELECT config_json FROM scheduled_tasks WHERE id = ?1",
                params![&task.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&config).unwrap()["mode"],
            "agent"
        );
        assert!(task.enabled);
        assert_eq!(task.title, "run tests");

        let updated = update_task(&db, &json!({ "id": task.id.clone(), "enabled": false }))
            .unwrap()
            .unwrap();
        assert!(!updated.enabled);

        let run = begin_run(&db, &task.id, None).unwrap();
        assert!(finish_run(&db, &run, "completed", None).unwrap());
        assert!(!finish_run(&db, &run, "completed", None).unwrap());
        let runs = list_runs(&db, Some(&task.id), 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "completed");
        let after = get_task(&db, &task.id).unwrap().unwrap();
        assert!(after.last_run_at.is_some());

        assert!(delete_task(&db, &task.id).unwrap());
        assert!(list_runs(&db, Some(&task.id), 10).unwrap().is_empty());
    }

    #[test]
    fn import_is_idempotent_and_preserves_fields() {
        let db = test_db();
        let legacy = json!([{
            "id": "t1",
            "title": "Nightly",
            "prompt": "nightly check",
            "cadence": "daily",
            "enabled": false,
            "permissionMode": "auto",
            "providerId": "provider-imported",
            "modelId": "model-imported",
            "createdAt": "2025-06-01T00:00:00Z",
            "updatedAt": "2025-06-02T00:00:00Z",
            "lastRunAt": "2025-06-03T00:00:00Z"
        }]);
        let arr = legacy.as_array().unwrap().clone();
        assert_eq!(import_tasks(&db, &arr).unwrap(), 1);
        assert_eq!(import_tasks(&db, &arr).unwrap(), 0);
        let task = get_task(&db, "t1").unwrap().unwrap();
        assert_eq!(task.title, "Nightly");
        assert!(!task.enabled);
        assert_eq!(task.mode, "agent");
        assert_eq!(task.permission_mode.as_deref(), Some("auto"));
        assert_eq!(task.provider_id.as_deref(), Some("provider-imported"));
        assert_eq!(task.model_id.as_deref(), Some("model-imported"));
        assert_eq!(
            ts_to_ms(&task.last_run_at.unwrap()),
            ts_to_ms("2025-06-03T00:00:00Z")
        );
    }

    #[test]
    fn mode_roundtrips_crud_and_import_in_config_json() {
        let db = test_db();
        let created = create_task(
            &db,
            &json!({
                "prompt": "plan this",
                "mode": "chat",
                "configJson": { "cron": "0 * * * *" }
            }),
        )
        .unwrap();
        assert_eq!(created.mode, "plan");
        let created_id = created.id.clone();
        let config: String = db
            .conn()
            .query_row(
                "SELECT config_json FROM scheduled_tasks WHERE id = ?1",
                params![&created_id],
                |row| row.get(0),
            )
            .unwrap();
        let config: Value = serde_json::from_str(&config).unwrap();
        assert_eq!(config["mode"], "plan");
        assert_eq!(config["cron"], "0 * * * *");

        let updated = update_task(&db, &json!({ "id": created_id.clone(), "mode": "agent" }))
            .unwrap()
            .unwrap();
        assert_eq!(updated.mode, "agent");
        let config: String = db
            .conn()
            .query_row(
                "SELECT config_json FROM scheduled_tasks WHERE id = ?1",
                params![&created_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&config).unwrap()["mode"],
            "agent"
        );

        let imported = json!([{
            "id": "legacy-plan",
            "prompt": "legacy",
            "configJson": { "mode": "chat", "notify": true }
        }]);
        assert_eq!(import_tasks(&db, imported.as_array().unwrap()).unwrap(), 1);
        assert_eq!(get_task(&db, "legacy-plan").unwrap().unwrap().mode, "plan");
        let config: String = db
            .conn()
            .query_row(
                "SELECT config_json FROM scheduled_tasks WHERE id = 'legacy-plan'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let config: Value = serde_json::from_str(&config).unwrap();
        assert_eq!(config["mode"], "plan");
        assert_eq!(config["notify"], true);
    }

    #[test]
    fn the_task_column_reads_each_tasks_own_newest_run() {
        let db = test_db();
        let idle = create_task(&db, &json!({ "prompt": "idle", "cadence": "daily" })).unwrap();
        let busy = create_task(&db, &json!({ "prompt": "busy", "cadence": "daily" })).unwrap();
        let insert = |id: &str, task: &str, started: i64| {
            db.conn()
                .execute(
                    "INSERT INTO task_runs
                       (id, task_id, session_id, status, error_code, started_at, ended_at)
                     VALUES (?1, ?2, NULL, 'completed', NULL, ?3, ?4)",
                    params![id, task, started, started + 500],
                )
                .unwrap();
        };
        // The idle task ran first; afterwards the busy one piled up 120 runs.
        insert("run-idle-1", &idle.id, 1_000);
        insert("run-idle-2", &idle.id, 2_000);
        for index in 0..120 {
            insert(
                &format!("run-busy-{index:03}"),
                &busy.id,
                10_000 + i64::from(index) * 1_000,
            );
        }

        // A global window drops the idle task entirely — the defect the task
        // column used to inherit from the shared read.
        let window = list_runs(&db, None, 100).unwrap();
        assert_eq!(window.len(), 100);
        assert!(
            window.iter().all(|run| run.task_id == busy.id),
            "the newest 100 rows all belong to the busy task"
        );

        // One newest run per task reports both tasks, newest first.
        let latest = latest_run_per_task(&db).unwrap();
        assert_eq!(
            latest.iter().map(|run| run.id.as_str()).collect::<Vec<_>>(),
            vec!["run-busy-119", "run-idle-2"]
        );
        assert_eq!(latest[1].started_at, ms_to_ts(2_000));
    }
}
