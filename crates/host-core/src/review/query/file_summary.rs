//! The context rail needs an anchor, not a second copy of the Review diff.
use super::*;

struct FileFact {
    path: String,
    root: Option<String>,
    identity: String,
    snapshot: String,
    additions: u64,
    deletions: u64,
}

pub(super) fn session_files(db: &Database, session: &str) -> Result<Value> {
    let turns = collect_with(db, session, |record, _block, raw| {
        let Some(path) = field(raw, "path").filter(|p| !p.is_empty()) else {
            return Ok(None);
        };
        let Some(snapshot) = field(raw, "snapshotId").filter(|s| safe_component(s)) else {
            return Ok(None);
        };
        if raw["version"] != 1 {
            return Ok(None);
        }
        let (Some(additions), Some(deletions)) =
            (raw["additions"].as_u64(), raw["deletions"].as_u64())
        else {
            return Ok(None);
        };
        if additions == 0 && deletions == 0 {
            return Ok(None);
        }
        let saved_root = match read_meta(db.data_dir(), session, snapshot) {
            Ok(meta) => meta.root,
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|err| err.kind() == std::io::ErrorKind::NotFound) =>
            {
                None
            }
            Err(e) => return Err(e),
        };
        let root = saved_root.or_else(|| field(raw, "root").map(str::to_owned));
        let identity = root.clone().unwrap_or_else(|| {
            parent(record)
                .map(|p| format!("unknown:{p}"))
                .unwrap_or_else(|| "workspace".into())
        });
        Ok(Some((
            snapshot.into(),
            FileFact {
                path: path.into(),
                root,
                identity,
                snapshot: snapshot.into(),
                additions,
                deletions,
            },
        )))
    })?;
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    // Match the round that Review will open. An older edit cannot change the
    // counters of the selected round or take its navigation anchor away.
    for turn in turns.into_iter().rev() {
        let mut positions = HashMap::new();
        for fact in turn.changes.into_iter().rev() {
            let key = (fact.identity, fact.path.clone());
            if seen.insert(key.clone()) && files.len() < 64 {
                positions.insert(key.clone(), files.len());
                let mut row = json!({ "id": fact.snapshot, "path": fact.path, "additions": 0, "deletions": 0, "snapshotIds": [fact.snapshot] });
                if let Some(root) = fact.root {
                    row["root"] = json!(root);
                }
                files.push(row);
            }
            if let Some(&i) = positions.get(&key) {
                let row = &mut files[i];
                for (name, value) in [("additions", fact.additions), ("deletions", fact.deletions)]
                {
                    row[name] = json!(row[name]
                        .as_u64()
                        .unwrap_or(0)
                        .saturating_add(value)
                        .min(9_007_199_254_740_991));
                }
            }
        }
    }
    Ok(json!({ "files": files, "total": seen.len() }))
}
