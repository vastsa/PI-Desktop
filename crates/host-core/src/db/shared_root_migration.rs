use super::{create_migration_backup, Connection, Context, Path, Result};

/// Schema 39: shared project roots.
///
/// No table changes shape. The version records that one folder may be
/// registered as an additional root of a project that does not own it, so a
/// build that predates sharing refuses this database (`is newer than
/// supported`) instead of applying its own delete rules, which would remove the
/// owner's chats together with a borrowing project.
pub(crate) fn migrate_v38_to_v39(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 38)?;
    let tx = conn.unchecked_transaction()?;
    tx.pragma_update(None, "user_version", 39i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v38 to v39 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{migration_backup_path, Database, SCHEMA_VERSION};

    #[test]
    fn schema_38_opens_as_the_sharing_schema_and_keeps_its_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .pragma_update(None, "user_version", 38i64)
            .unwrap();
        drop(db);

        let db = Database::open(&path).expect("a v38 database upgrades to the sharing schema");
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert!(migration_backup_path(&path, 38).exists());
    }
}
