//! The context rail needs an anchor, not a second copy of the Review diff.
use super::*;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

const SESSION_FILES_CACHE_CAPACITY: usize = 32;

struct FileFact {
    path: String,
    root: Option<String>,
    identity: String,
    snapshot: String,
    additions: u64,
    deletions: u64,
}

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    mtime_nanos: u128,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime_secs: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

#[derive(Clone, PartialEq, Eq)]
struct CacheKey {
    data_dir: PathBuf,
    session_id: String,
    transcript_stamp: Option<FileStamp>,
    review_dir_stamp: Option<FileStamp>,
    indexed_hash: u64,
}

struct CacheEntry {
    key: CacheKey,
    meta_stamps: Vec<(PathBuf, Option<FileStamp>)>,
    value: Value,
}

fn cache() -> &'static Mutex<Vec<CacheEntry>> {
    static CACHE: OnceLock<Mutex<Vec<CacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn path_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(FileStamp {
        len: meta.len(),
        mtime_nanos,
        #[cfg(unix)]
        ino: std::os::unix::fs::MetadataExt::ino(&meta),
        #[cfg(unix)]
        ctime_secs: std::os::unix::fs::MetadataExt::ctime(&meta),
        #[cfg(unix)]
        ctime_nsec: std::os::unix::fs::MetadataExt::ctime_nsec(&meta),
    })
}

fn hash_indexed_turns(indexed: &HashMap<String, String>) -> u64 {
    let mut pairs: Vec<(&str, &str)> = indexed
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    pairs.sort_unstable();
    let mut hasher = DefaultHasher::new();
    pairs.len().hash(&mut hasher);
    for (k, v) in pairs {
        k.hash(&mut hasher);
        v.hash(&mut hasher);
    }
    hasher.finish()
}

fn lookup_cache(key: &CacheKey) -> Option<Value> {
    // Snapshot candidate stamps under the mutex and stat files outside it so a
    // slow disk never blocks cache lookups for other sessions.
    let candidate = {
        let guard = cache().lock().ok()?;
        let entry = guard.iter().find(|entry| entry.key == *key)?;
        (entry.meta_stamps.clone(), entry.value.clone())
    };
    let valid = candidate
        .0
        .iter()
        .all(|(path, expected)| path_stamp(path) == *expected);
    let mut guard = cache().lock().ok()?;
    let pos = guard.iter().position(|entry| entry.key == *key)?;
    if !valid {
        guard.remove(pos);
        return None;
    }
    let entry = guard.remove(pos);
    let value = entry.value.clone();
    guard.push(entry);
    Some(value)
}

fn store_cache(key: CacheKey, meta_stamps: Vec<(PathBuf, Option<FileStamp>)>, value: Value) {
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    guard.retain(|entry| {
        !(entry.key.data_dir == key.data_dir && entry.key.session_id == key.session_id)
    });
    if guard.len() >= SESSION_FILES_CACHE_CAPACITY {
        guard.remove(0);
    }
    guard.push(CacheEntry {
        key,
        meta_stamps,
        value,
    });
}

pub(super) fn session_files_detached(
    data_dir: &Path,
    indexed: &HashMap<String, String>,
    session: &str,
) -> Result<Value> {
    let transcript_stamp = transcripts::transcript_path(data_dir, session)
        .ok()
        .and_then(|path| path_stamp(&path));
    let review_dir_stamp = path_stamp(&data_dir.join(REVIEW_DIR).join(session));
    let key = CacheKey {
        data_dir: data_dir.to_path_buf(),
        session_id: session.to_owned(),
        transcript_stamp,
        review_dir_stamp,
        indexed_hash: hash_indexed_turns(indexed),
    };
    if let Some(cached) = lookup_cache(&key) {
        return Ok(cached);
    }

    let mut meta_stamps: Vec<(PathBuf, Option<FileStamp>)> = Vec::new();
    let mut stamped_paths: HashSet<PathBuf> = HashSet::new();
    let mut cacheable = true;
    let turns = collect_with_detached(data_dir, indexed, session, |record, _block, raw| {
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
        let meta_path = snapshot_dir(data_dir, session, snapshot)
            .ok()
            .map(|dir| metadata_path(&dir));
        let before_stamp = meta_path.as_deref().and_then(path_stamp);
        let saved_root = match read_meta(data_dir, session, snapshot) {
            Ok(meta) => meta.root,
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|err| err.kind() == std::io::ErrorKind::NotFound) =>
            {
                None
            }
            Err(e) => return Err(e),
        };
        if let Some(meta_path) = meta_path {
            let after_stamp = path_stamp(&meta_path);
            if before_stamp != after_stamp {
                cacheable = false;
            } else if stamped_paths.insert(meta_path.clone()) {
                meta_stamps.push((meta_path, after_stamp));
            }
        }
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
    let result = json!({ "files": files, "total": seen.len() });
    if cacheable {
        store_cache(key, meta_stamps, result.clone());
    }
    Ok(result)
}
