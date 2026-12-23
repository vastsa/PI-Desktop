use super::{anyhow, Context, Path, PathBuf, Result};
use rusqlite::Connection;

pub(crate) fn migration_backup_path(path: &Path, version: i64) -> PathBuf {
    path.with_extension(format!("sqlite.v{version}.bak"))
}

fn verify_migration_backup(path: &Path, expected_version: i64) -> Result<()> {
    let backup = Connection::open(path)
        .with_context(|| format!("open migration backup {}", path.display()))?;
    let version: i64 = backup
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .with_context(|| format!("read migration backup version {}", path.display()))?;
    if version != expected_version {
        return Err(anyhow!(
            "migration backup {} has schema version {version}, expected {expected_version}",
            path.display()
        ));
    }
    let integrity: String = backup
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .with_context(|| format!("check migration backup integrity {}", path.display()))?;
    if integrity != "ok" {
        return Err(anyhow!(
            "migration backup {} failed integrity check: {integrity}",
            path.display()
        ));
    }
    Ok(())
}

pub(crate) fn create_migration_backup(
    conn: &Connection,
    path: &Path,
    version: i64,
) -> Result<PathBuf> {
    let checkpoint: (i64, i64, i64) = conn
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .with_context(|| format!("checkpoint database before v{version} backup"))?;
    if checkpoint.0 != 0 {
        return Err(anyhow!(
            "database WAL is busy; cannot create v{version} migration backup"
        ));
    }

    let backup = migration_backup_path(path, version);
    let backup_name = backup
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| anyhow!("migration backup path is not valid UTF-8"))?;
    let temporary = backup.with_file_name(format!("{backup_name}.tmp"));
    if temporary.exists() {
        std::fs::remove_file(&temporary)
            .with_context(|| format!("remove stale migration backup {}", temporary.display()))?;
    }
    // Use SQLite's online Backup API instead of `std::fs::copy(path, ...)`:
    // on Linux, opening and closing a second file descriptor to `path` inside
    // the same process drops POSIX `fcntl` WAL locks held by `conn`, allowing
    // external connections to unlink `pi.sqlite-wal`/`-shm` out from under the
    // live connection and silently discard subsequent writes. The Backup API
    // also preserves exact pages and `sqlite_master` layout unlike `VACUUM INTO`.
    let backup_result: rusqlite::Result<()> = (|| {
        let mut dst = Connection::open(&temporary)?;
        let backup = rusqlite::backup::Backup::new(conn, &mut dst)?;
        backup.run_to_completion(128, std::time::Duration::from_millis(5), None)?;
        Ok(())
    })();
    if let Err(error) = backup_result {
        let _ = std::fs::remove_file(&temporary);
        return Err(error).with_context(|| {
            format!(
                "back up schema v{version} database {} to temporary backup {}",
                path.display(),
                temporary.display()
            )
        });
    }
    if let Err(error) = verify_migration_backup(&temporary, version) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    if backup.exists() {
        std::fs::remove_file(&backup)
            .with_context(|| format!("replace existing migration backup {}", backup.display()))?;
    }
    if let Err(error) = std::fs::rename(&temporary, &backup) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error).with_context(|| {
            format!(
                "install migration backup {} from {}",
                backup.display(),
                temporary.display()
            )
        });
    }
    Ok(backup)
}
