use super::*;

pub(crate) const OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE: &str = "planApprovalPermissionMode";

pub(crate) fn strip_obsolete_plan_approval_permission_mode(value: &mut Value) -> bool {
    value
        .as_object_mut()
        .and_then(|object| object.remove(OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE))
        .is_some()
}

const PROJECT_MEMORY_NAMESPACE: &str = "projectMemory";
pub(crate) const MAX_PROJECT_MEMORY_BYTES: usize = 32 * 1024;

/// Strip a Windows extended-length prefix from an already separator-normalized
/// path: `//?/C:/dir` → `C:/dir` and `//?/UNC/server/share` →
/// `//server/share`. Both forms name the same folder as their plain spelling,
/// so path identity must not depend on which one reached the database.
fn strip_extended_length_prefix(normalized: String) -> String {
    let bytes = normalized.as_bytes();
    if bytes.len() < 5 || !bytes[..4].eq_ignore_ascii_case(b"//?/") {
        return normalized;
    }
    if bytes.len() > 8 && bytes[4..8].eq_ignore_ascii_case(b"UNC/") {
        return format!("//{}", &normalized[8..]);
    }
    if bytes.len() >= 7 && bytes[5] == b':' && bytes[6] == b'/' {
        return normalized[4..].to_string();
    }
    normalized
}

pub(crate) fn normalize_project_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut normalized = strip_extended_length_prefix(trimmed.replace('\\', "/"));
    while normalized.len() > 1
        && normalized.ends_with('/')
        && !normalized
            .strip_suffix('/')
            .is_some_and(|prefix| prefix.ends_with(':'))
    {
        normalized.pop();
    }
    Some(normalized)
}

/// Canonical storage spelling of a project path: resolve symlinks when the
/// directory exists (matching `WorkspaceState::set`), then normalize
/// separators, any Windows extended-length prefix (`\\?\C:\`, `\\?\UNC\`), and
/// trailing slashes.
pub(crate) fn canonical_project_path(path: &str) -> Option<String> {
    if path.starts_with(super::REMOTE_PROJECT_PREFIX) {
        return normalize_project_path(path);
    }
    let canonical = std::path::Path::new(path)
        .canonicalize()
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    normalize_project_path(canonical.as_deref().unwrap_or(path))
}

/// Identity key for comparing two stored project paths in ownership,
/// membership, and deletion decisions.
///
/// The key is the normalized stored spelling: separators, trailing slashes, and
/// any Windows extended-length prefix (`\\?\C:\`, `\\?\UNC\`) are unified, and
/// nothing else changes. Case is decided by the filesystem instead —
/// `canonical_project_path` returns the on-disk casing of a folder that exists,
/// so two spellings of one folder share a key while two case-sensitive
/// directories stay two projects (Windows can enable that per directory). It
/// also keeps this key free of filesystem probes, so ownership decisions never
/// block on an offline drive and never depend on whether the folder is mounted
/// at the moment of comparison.
pub(crate) fn project_path_key(path: &str) -> String {
    normalize_project_path(path).unwrap_or_default()
}

pub(crate) fn project_display_name(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace")
        .to_string()
}

/// Upsert a projects row by raw path on any connection (used by live code and
/// the v1 migration alike). Returns None for blank paths.
pub(crate) fn upsert_project_row(conn: &Connection, raw: &str, touch: bool) -> Result<Option<i64>> {
    let Some(path) = canonical_project_path(raw) else {
        return Ok(None);
    };
    let name = project_display_name(&path);
    let now = now_ms();
    let mut stmt = conn.prepare_cached(
        "INSERT INTO projects (path, name, created_at, last_opened_at)
         VALUES (?1, ?2, ?3, ?3)
         ON CONFLICT(path) DO UPDATE SET
           last_opened_at = CASE WHEN ?4 THEN excluded.last_opened_at
                                 ELSE projects.last_opened_at END
         RETURNING id",
    )?;
    let id: i64 = stmt.query_row(params![path, name, now, touch], |r| r.get(0))?;
    Ok(Some(id))
}

impl Database {
    pub fn open_in_dir(data_dir: &Path) -> Result<Self> {
        Self::open(&data_dir.join("pi.sqlite"))
    }

    /// Open a specific database file, bootstrapping the latest schema on a
    /// fresh file. A pre-v7 file is archived and replaced by a fresh one
    /// (D119 breaking reset — content moved to transcript files, no data
    /// migration); files with an unknown newer schema fail.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let data_dir = match path.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
            _ => std::path::PathBuf::from("."),
        };
        let conn = Connection::open(path).context("open sqlite")?;
        conn.execute_batch(
            r#"
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16000;
        PRAGMA trusted_schema = ON;
        "#,
        )?;
        // rusqlite's default plan cache is 16 statements and its eviction is
        // LRU, while this crate prepares well over a hundred distinct ones. The
        // write path alone runs four lookups per appended message, and an
        // evicted plan is a fresh `sqlite3_prepare` — a parse of the SQL text
        // and a query-plan search on the thread that holds the single
        // `Mutex<AppState>`. 128 keeps the hot paths resident with a bounded,
        // per-connection cost.
        conn.set_prepared_statement_cache_capacity(128);
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        match version {
            0 => {
                let has_tables: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'",
                    [],
                    |r| r.get(0),
                )?;
                if has_tables > 0 {
                    return Err(anyhow!(
                        "database {} has tables but no schema version; refusing to touch it",
                        path.display()
                    ));
                }
                // auto_vacuum must be set before the first table exists.
                conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")?;
                let tx = conn.unchecked_transaction()?;
                tx.execute_batch(SCHEMA_LATEST)?;
                tx.execute_batch(PLAN_APPROVALS_SCHEMA)?;
                tx.execute_batch(crate::session_collaboration::SCHEMA)?;
                tx.execute_batch(WORKTREE_DDL)?;
                tx.execute_batch(super::MODE_RUNS_SCHEMA)?;
                super::mode_run_elapsed_migration::initialize(&tx)?;
                super::completion_report_migration::initialize(&tx)?;
                super::turn_permission_ceiling_migration::initialize(&tx)?;
                super::session_collaboration_migration::initialize_batches(&tx)?;
                tx.execute_batch(super::SESSION_GOAL_SCHEMA)?;
                tx.execute_batch(super::context_strategy_migration::SCHEMA)?;
                // Epoch 2 adds the session columns and the expert/confirmation
                // tables; session artifacts add messages.user_round and the
                // retained-output ledger. Both initialize idempotently.
                super::epoch_migration::initialize(&tx)?;
                super::session_artifacts_migration::initialize(&tx)?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
                tx.commit()?;
            }
            7 => {
                // v7 is the oldest in-place migration; back it up like every
                // later step so a failed rewrite never leaves a file with no
                // pre-migration copy.
                let backup = create_migration_backup(&conn, path, 7)?;
                migrate_v7_to_v8(&conn).with_context(|| {
                    format!(
                        "apply schema v7 to v8 migration; backup {} remains",
                        backup.display()
                    )
                })?;
                migrate_v8_to_v15(&conn, path)?;
            }
            8 => {
                migrate_v8_to_v15(&conn, path)?;
            }
            9 => {
                migrate_v9_to_v15(&conn, path)?;
            }
            10 => {
                migrate_v10_to_v15(&conn, path)?;
            }
            11 => {
                migrate_v11_to_v15(&conn, path)?;
            }
            12 => {
                migrate_v12_to_v15(&conn, path)?;
            }
            13 => {
                migrate_v13_to_v15(&conn, path)?;
            }
            14 => {
                migrate_v14_to_v15(&conn, path)?;
            }
            15 => {}
            16 => {}
            17 => {
                migrate_v17_to_v18(&conn, path)?;
            }
            18 => {
                migrate_v18_to_v19(&conn, path)?;
            }
            19 => {
                migrate_v19_to_v20(&conn, path)?;
            }
            20 => {
                migrate_v20_to_v21(&conn, path)?;
            }
            21 => {
                crate::db::migrations::migrate_v21_to_v22(&conn, path)?;
            }
            22 => {
                migrate_v22_to_v23(&conn, path)?;
            }
            23 => {
                migrate_v23_to_v24(&conn, path)?;
            }
            24 => {
                super::model_discovery_migration::migrate(&conn, path)?;
            }
            25 => {
                super::tool_image_storage_migration::migrate(&conn, path)?;
            }
            26 => {
                migrate_v26_to_v27(&conn, path)?;
            }
            27..=46 => {}
            legacy @ 1..=6 => {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                drop(conn);
                archive_legacy_db(path, legacy)?;
                return Self::open(path);
            }
            SCHEMA_VERSION => {}
            other => {
                return Err(anyhow!(
                    "database schema version {other} is newer than supported {SCHEMA_VERSION}"
                ));
            }
        }
        // Each post-match step stamps the version it produces rather than the
        // latest constant, so a second step can follow it in the same launch.
        let mut migrated_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if migrated_version == 15 {
            super::session_collaboration_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 16 {
            super::plugin_providers_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 17 {
            migrate_v17_to_v18(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 18 {
            migrate_v18_to_v19(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 19 {
            migrate_v19_to_v20(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 20 {
            migrate_v20_to_v21(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 21 {
            crate::db::migrations::migrate_v21_to_v22(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 22 {
            migrate_v22_to_v23(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 23 {
            migrate_v23_to_v24(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 24 {
            super::model_discovery_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 25 {
            super::tool_image_storage_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 26 {
            migrate_v26_to_v27(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 27 {
            super::project_path_migration::migrate(&conn, path, 27)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 28 {
            super::mode_runs_migration::migrate(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 29 {
            super::mode_run_elapsed_migration::migrate(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 30 {
            super::completion_report_migration::migrate(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 31 {
            super::session_mode_migration::migrate(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 32 {
            super::legacy_goal_migration::migrate(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 33 {
            super::model_discovery_migration::migrate_reported_context_window(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 34 {
            super::turn_permission_ceiling_migration::migrate(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 35 {
            super::session_collaboration_migration::migrate_batches(&conn, path)?;
        }
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if (36..=37).contains(&version) {
            super::session_goal_migration::migrate(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 38 {
            super::context_strategy_migration::migrate(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 39 {
            super::ptc_migration::migrate(&conn, path)?;
        }
        // Turn steering columns and Epoch 2 both entered at v41 on their
        // respective branches; the combined migration backs up v40 once and
        // commits both halves atomically before the later steps run.
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 40 {
            super::epoch_migration::migrate(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 41 {
            super::session_artifacts_migration::migrate(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 42 {
            super::session_artifacts_migration::migrate_unavailable(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 43 {
            super::epoch_migration::migrate_v43_to_v44(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 44 {
            super::shared_root_migration::migrate_v44_to_v45(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 45 {
            super::session_goal_migration::migrate_v45_to_v46(&conn, path)?;
        }
        if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 46 {
            super::migrate_v46_to_v47(&conn, path)?;
        }
        let db = Self { conn, data_dir };
        db.boot_maintenance()?;
        crate::session_collaboration::recover(&db)?;
        Ok(db)
    }

    /// App data directory hosting the DB and the transcript file store.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    // ---- kv --------------------------------------------------------------

    pub fn kv_get(&self, ns: &str, key: &str) -> Result<Option<Value>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT value_json FROM kv WHERE ns = ?1 AND key = ?2")?;
        let mut rows = stmt.query(params![ns, key])?;
        if let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            Ok(Some(serde_json::from_str(&raw)?))
        } else {
            Ok(None)
        }
    }

    pub fn kv_set(&self, ns: &str, key: &str, value: &Value) -> Result<()> {
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO kv (ns, key, value_json, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(ns, key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at",
        )?;
        stmt.execute(params![ns, key, value.to_string(), now_ms()])?;
        Ok(())
    }

    pub fn kv_delete(&self, ns: &str, key: &str) -> Result<()> {
        let mut stmt = self
            .conn
            .prepare_cached("DELETE FROM kv WHERE ns = ?1 AND key = ?2")?;
        stmt.execute(params![ns, key])?;
        Ok(())
    }

    // ---- settings compatibility shims (kv ns='app') -----------------------

    pub fn get_setting(&self, key: &str) -> Result<Option<Value>> {
        let mut value = self.kv_get("app", key)?;
        if key == "app" {
            if let Some(value) = value.as_mut() {
                strip_obsolete_plan_approval_permission_mode(value);
            }
        }
        Ok(value)
    }

    pub fn set_setting(&self, key: &str, value: &Value) -> Result<()> {
        if key != "app" {
            return self.kv_set("app", key, value);
        }
        let mut sanitized = value.clone();
        strip_obsolete_plan_approval_permission_mode(&mut sanitized);
        self.kv_set("app", key, &sanitized)
    }

    // ---- projects ----------------------------------------------------------

    /// Upsert a project row by path, returning its id. Also bumps
    /// last_opened_at when `touch` is set. The path is canonicalized when it
    /// exists on disk (matching `WorkspaceState::set`) so symlinked spellings
    /// of the same directory share one row.
    pub fn ensure_project(&self, path: &str, touch: bool) -> Result<i64> {
        if path.starts_with(super::REMOTE_PROJECT_PREFIX) {
            self.remote_workspace_for_path(path)?;
            let id = self.conn.query_row(
                "SELECT id FROM projects WHERE path = ?1",
                params![path],
                |row| row.get::<_, i64>(0),
            )?;
            if touch {
                self.conn.execute(
                    "UPDATE projects SET last_opened_at = ?1 WHERE id = ?2",
                    params![now_ms(), id],
                )?;
            }
            return Ok(id);
        }
        let target = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        super::project_path_migration::reconcile_project_paths(&self.conn, Some(&target))?;
        upsert_project_row(&self.conn, &target, touch)?
            .ok_or_else(|| anyhow!("project path must not be blank"))
    }

    pub fn project_path(&self, id: i64) -> Result<Option<String>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path FROM projects WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        Ok(rows.next()?.map(|r| r.get(0)).transpose()?)
    }

    pub fn get_project(&self, id: i64) -> Result<Option<ProjectRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, path, name, pinned, created_at, last_opened_at
         FROM projects
         WHERE id = ?1",
        )?;
        stmt.query_row(params![id], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                pinned: row.get(3)?,
                created_at: row.get(4)?,
                last_opened_at: row.get(5)?,
            })
        })
        .optional()
        .map_err(Into::into)
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>> {
        super::project_path_migration::reconcile_project_paths(&self.conn, None)?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, path, name, pinned, created_at, last_opened_at
         FROM projects
         ORDER BY pinned DESC, last_opened_at DESC, name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                pinned: row.get(3)?,
                created_at: row.get(4)?,
                last_opened_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Session ids attached to a project row, including sessions already
    /// marked deleted. Callers delete each session so its transcript files follow.
    pub fn project_session_ids(&self, path: &str) -> Result<Vec<String>> {
        let path = self
            .stored_project_path(path)?
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT s.id FROM sessions s
             JOIN projects p ON p.id = s.project_id
             WHERE p.path = ?1",
        )?;
        let rows = stmt.query_map(params![path], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Live (non-deleted) session ids attached to a project row. Soft-deleted
    /// sessions are invisible in the UI and cannot be stopped by the user, so
    /// only live sessions may block project deletion with CONFLICT.
    pub fn active_project_session_ids(&self, path: &str) -> Result<Vec<String>> {
        let path = self
            .stored_project_path(path)?
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT s.id FROM sessions s
             JOIN projects p ON p.id = s.project_id
             WHERE p.path = ?1 AND s.deleted_at IS NULL",
        )?;
        let rows = stmt.query_map(params![path], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Delete only the durable session row without touching transcript files.
    /// Callers wrapping multiple deletions in one transaction defer file removal
    /// until after `commit()` succeeds.
    pub fn delete_session_row(&self, id: &str) -> Result<bool> {
        let deleted = self
            .conn
            .prepare_cached("DELETE FROM sessions WHERE id = ?1")?
            .execute(params![id])?;
        Ok(deleted > 0)
    }

    /// Delete a project row by canonical path. Returns whether a row existed so
    /// callers can report an idempotent removal.
    pub fn delete_project(&self, path: &str) -> Result<bool> {
        let path = self
            .stored_project_path(path)?
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let deleted = self
            .conn
            .prepare_cached("DELETE FROM projects WHERE path = ?1")?
            .execute(params![path])?;
        Ok(deleted > 0)
    }

    pub fn get_project_memory(&self, path: &str) -> Result<ProjectMemoryRecord> {
        let key = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        self.project_memory_by_registered_path(&key)
    }

    /// Read an already verified registry key without resolving the directory again.
    pub(crate) fn project_memory_by_registered_path(
        &self,
        path: &str,
    ) -> Result<ProjectMemoryRecord> {
        let key = normalize_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let value = self.kv_get(PROJECT_MEMORY_NAMESPACE, &key)?;
        let content = value
            .as_ref()
            .and_then(|item| item.get("content"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let updated_at = value
            .as_ref()
            .and_then(|item| item.get("updatedAt"))
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let entries = value.as_ref().and_then(parse_project_memory_entries);
        Ok(ProjectMemoryRecord {
            content,
            entries,
            updated_at,
        })
    }

    /// Drop the durable memory entry for a project path. A missing entry is
    /// ignored so removing a project stays idempotent.
    pub fn delete_project_memory(&self, path: &str) -> Result<()> {
        let path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        self.kv_delete(PROJECT_MEMORY_NAMESPACE, &path)
    }

    pub fn set_project_memory(&self, path: &str, content: &str) -> Result<ProjectMemoryRecord> {
        let project_path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        if content.len() > MAX_PROJECT_MEMORY_BYTES {
            return Err(anyhow!(
                "project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"
            ));
        }
        self.ensure_project(&project_path, false)?;
        let updated_at = now_ms();
        self.kv_set(
            PROJECT_MEMORY_NAMESPACE,
            &project_path,
            &serde_json::json!({ "content": content, "updatedAt": updated_at }),
        )?;
        Ok(ProjectMemoryRecord {
            content: content.to_string(),
            entries: None,
            updated_at,
        })
    }

    pub fn set_project_memory_entries(
        &self,
        path: &str,
        raw_entries: &Value,
    ) -> Result<ProjectMemoryRecord> {
        let project_path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let entries = normalize_project_memory_entries(raw_entries)?;
        let content = render_project_memory_entries(&entries);
        if content.len() > MAX_PROJECT_MEMORY_BYTES {
            return Err(anyhow!(
                "project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"
            ));
        }
        self.ensure_project(&project_path, false)?;
        let updated_at = now_ms();
        self.kv_set(
            PROJECT_MEMORY_NAMESPACE,
            &project_path,
            &serde_json::json!({
                "format": "entries-v1",
                "content": content,
                "entries": entries,
                "updatedAt": updated_at
            }),
        )?;
        Ok(ProjectMemoryRecord {
            content,
            entries: Some(entries),
            updated_at,
        })
    }
}

pub(crate) fn parse_project_memory_entries(value: &Value) -> Option<Vec<ProjectMemoryEntryRecord>> {
    let entries = value.get("entries")?.as_array()?;
    entries
        .iter()
        .map(|entry| {
            Some(ProjectMemoryEntryRecord {
                id: entry.get("id")?.as_str()?.to_string(),
                title: entry.get("title")?.as_str()?.to_string(),
                content: entry.get("content")?.as_str()?.to_string(),
            })
        })
        .collect()
}

pub(crate) fn normalize_project_memory_entries(
    value: &Value,
) -> Result<Vec<ProjectMemoryEntryRecord>> {
    let entries = value
        .as_array()
        .ok_or_else(|| anyhow!("project memory entries must be an array"))?;
    let mut normalized = Vec::with_capacity(entries.len());
    for entry in entries {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow!("project memory entry id required"))?;
        let title = entry
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let content = entry
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if content.is_empty() {
            continue;
        }
        normalized.push(ProjectMemoryEntryRecord {
            id: id.to_string(),
            title: title.to_string(),
            content: content.to_string(),
        });
    }
    Ok(normalized)
}

pub(crate) fn render_project_memory_entries(entries: &[ProjectMemoryEntryRecord]) -> String {
    entries
        .iter()
        .map(|entry| {
            if entry.title.is_empty() {
                entry.content.clone()
            } else {
                format!("## {}\n\n{}", entry.title, entry.content)
            }
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}
