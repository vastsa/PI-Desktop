//! Per-session snapshot store (spec 18 §4).
//!
//! Snapshot text, tags, and registers are in-memory only. Displayed-line
//! provenance is also persisted per session under
//! `<data_dir>/hashline-provenance/<session_id>.json` so resets that drop
//! in-memory state (workspace switch, process restart) do not forget lines the
//! session already displayed (#2931).

use super::tag::{split_lines, NormalizedFile};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

const MAX_PATHS_PER_SESSION: usize = 64;
const MAX_VERSIONS_PER_PATH: usize = 4;
const MAX_RETAINED_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_SINGLE_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_NAMED_REGISTERS: usize = 16;

const PROVENANCE_DIR: &str = "hashline-provenance";
const PROVENANCE_VERSION: u32 = 1;
const MAX_PERSISTED_ENTRIES: usize = MAX_PATHS_PER_SESSION * MAX_VERSIONS_PER_PATH;
const MAX_PERSISTED_LINES: usize = 1_000_000;
const MAX_PERSISTED_RANGES: usize = 65_536;
const MAX_PROVENANCE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Snapshot {
    pub text: String,
    pub tag: String,
    pub recorded_at: Instant,
    pub seen_lines: Option<BTreeSet<u32>>,
    pub retained: bool,
}

#[derive(Debug, Clone)]
pub struct Register {
    pub lines: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct PersistedFile {
    version: u32,
    entries: Vec<PersistedEntry>,
}

#[derive(Clone, Serialize, Deserialize)]
struct PersistedEntry {
    path: String,
    digest: String,
    /// Inclusive 1-based line ranges, sorted and non-overlapping.
    seen: Vec<[u32; 2]>,
}

struct PathHistory {
    versions: VecDeque<Snapshot>,
}

struct SessionData {
    paths: HashMap<String, PathHistory>,
    lru: VecDeque<String>,
    registers: HashMap<String, Register>,
    register_lru: VecDeque<String>,
    retained_bytes: usize,
    persisted: Vec<PersistedEntry>,
    persisted_dirty: bool,
}

impl SessionData {
    fn new(persisted: Vec<PersistedEntry>) -> Self {
        Self {
            paths: HashMap::new(),
            lru: VecDeque::new(),
            registers: HashMap::new(),
            register_lru: VecDeque::new(),
            retained_bytes: 0,
            persisted,
            persisted_dirty: false,
        }
    }

    fn touch_path(&mut self, key: &str) {
        self.lru.retain(|p| p != key);
        self.lru.push_back(key.to_string());
    }

    fn evict_while_over(&mut self) {
        while self.paths.len() > MAX_PATHS_PER_SESSION || self.retained_bytes > MAX_RETAINED_BYTES {
            let Some(cold) = self.lru.pop_front() else {
                break;
            };
            if let Some(history) = self.paths.remove(&cold) {
                for snap in history.versions {
                    if snap.retained {
                        self.retained_bytes = self.retained_bytes.saturating_sub(snap.text.len());
                    }
                }
            }
        }
    }

    fn persisted_lines(&self, path: &str, digest: &str) -> impl Iterator<Item = u32> + '_ {
        self.persisted
            .iter()
            .find(|entry| entry.path == path && entry.digest == digest)
            .into_iter()
            .flat_map(|entry| entry.seen.iter().flat_map(|[start, end]| *start..=*end))
    }

    /// Record displayed lines for `(path, digest)` and return whether the
    /// persisted set changed.
    fn record_persisted(&mut self, path: &str, digest: &str, seen: &BTreeSet<u32>) -> bool {
        if seen.is_empty() || seen.len() > MAX_PERSISTED_LINES {
            return false;
        }
        let ranges = encode_ranges(seen);
        if ranges.len() > MAX_PERSISTED_RANGES {
            return false;
        }
        let mut changed = false;
        match self
            .persisted
            .iter()
            .position(|entry| entry.path == path && entry.digest == digest)
        {
            Some(index) => {
                let entry = &mut self.persisted[index];
                if entry.seen != ranges {
                    entry.seen = ranges;
                    changed = true;
                }
            }
            None => {
                self.persisted.push(PersistedEntry {
                    path: path.to_string(),
                    digest: digest.to_string(),
                    seen: ranges,
                });
                changed = true;
            }
        }

        // Keep the touched path's versions grouped at the front, newest
        // digest first. Ordering only drives eviction, so reordering alone
        // must not rewrite the file on every read.
        let mut front = Vec::new();
        let mut rest = Vec::new();
        for entry in self.persisted.drain(..) {
            if entry.path == path {
                front.push(entry);
            } else {
                rest.push(entry);
            }
        }
        if let Some(index) = front.iter().position(|entry| entry.digest == digest) {
            if index != 0 {
                let entry = front.remove(index);
                front.insert(0, entry);
            }
        }
        let mut kept = Vec::with_capacity(front.len() + rest.len());
        for (index, entry) in front.into_iter().enumerate() {
            if index < MAX_VERSIONS_PER_PATH {
                kept.push(entry);
            } else {
                changed = true;
            }
        }
        let mut kept_paths: HashSet<String> = HashSet::new();
        kept_paths.insert(path.to_string());
        for entry in rest {
            if !kept_paths.contains(&entry.path) {
                if kept_paths.len() >= MAX_PATHS_PER_SESSION {
                    changed = true;
                    continue;
                }
                kept_paths.insert(entry.path.clone());
            }
            kept.push(entry);
        }
        self.persisted = kept;
        if changed {
            limit_entries(&mut self.persisted);
        }
        changed
    }
}

#[derive(Clone)]
pub struct HashlineStore {
    inner: Arc<Mutex<HashMap<String, SessionData>>>,
    data_dir: Option<PathBuf>,
}

impl Default for HashlineStore {
    fn default() -> Self {
        Self::new()
    }
}

impl HashlineStore {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            data_dir: None,
        }
    }

    pub fn with_data_dir(data_dir: &Path) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            data_dir: Some(data_dir.to_path_buf()),
        }
    }

    pub fn drop_session(&self, session_id: &str) {
        let mut map = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        map.remove(session_id);
        let Some(data_dir) = self.data_dir.as_deref() else {
            return;
        };
        let Some(path) = provenance_file(data_dir, session_id) else {
            return;
        };
        if let Err(error) = std::fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(
                    path = %path.display(),
                    %error,
                    "hashline provenance removal failed"
                );
            }
        }
    }

    pub fn drop_all(&self) {
        if let Ok(mut map) = self.inner.lock() {
            map.clear();
        }
    }

    pub fn invalidate_path(&self, session_id: &str, canonical_path: &str) {
        let Ok(mut map) = self.inner.lock() else {
            return;
        };
        let Some(session) = map.get_mut(session_id) else {
            return;
        };
        if let Some(history) = session.paths.remove(canonical_path) {
            for snap in history.versions {
                if snap.retained {
                    session.retained_bytes = session.retained_bytes.saturating_sub(snap.text.len());
                }
            }
            session.lru.retain(|p| p != canonical_path);
        }
    }

    /// Record a version. Returns the tag. `seen_lines == None` means unknown
    /// (skip provenance). `Some(empty)` means nothing seen.
    pub fn record(
        &self,
        session_id: &str,
        canonical_path: &str,
        file: &NormalizedFile,
        tag: &str,
        seen_lines: Option<BTreeSet<u32>>,
    ) -> String {
        self.record_snapshot(
            session_id,
            canonical_path,
            (file.text.len() <= MAX_SINGLE_FILE_BYTES).then_some(file.text.as_str()),
            tag,
            seen_lines,
        )
    }

    /// None means the normalized text exceeded the retention cap, not an empty file.
    pub(super) fn record_snapshot(
        &self,
        session_id: &str,
        canonical_path: &str,
        text: Option<&str>,
        tag: &str,
        seen_lines: Option<BTreeSet<u32>>,
    ) -> String {
        let Ok(mut map) = self.inner.lock() else {
            return tag.to_string();
        };
        let data_dir = self.data_dir.as_deref();
        let retain = text.is_some();
        let digest = data_dir.and(text).map(text_digest);

        let session = session_or_load(&mut map, data_dir, session_id);
        session.touch_path(canonical_path);

        if let Some(existing) = session.paths.get_mut(canonical_path).and_then(|history| {
            history
                .versions
                .iter_mut()
                .find(|snap| snap.retained && snap.tag == tag && Some(snap.text.as_str()) == text)
        }) {
            existing.recorded_at = Instant::now();
            let mut to_persist: Option<BTreeSet<u32>> = None;
            match (&mut existing.seen_lines, seen_lines) {
                (Some(set), Some(extra)) => {
                    set.extend(extra);
                    to_persist = Some(set.clone());
                }
                (None, Some(extra)) => {
                    existing.seen_lines = Some(extra.clone());
                    to_persist = Some(extra);
                }
                _ => {}
            }
            if let (Some(digest), Some(seen)) = (digest.as_deref(), to_persist.as_ref()) {
                if session.record_persisted(canonical_path, digest, seen) {
                    session.persisted_dirty = true;
                }
            }
            save_session(data_dir, session_id, session);
            return tag.to_string();
        }

        let stored_text = text.unwrap_or_default().to_owned();
        if retain {
            session.retained_bytes = session.retained_bytes.saturating_add(stored_text.len());
        }
        let mut snapshot_seen = seen_lines;
        if let (Some(digest), Some(seen)) = (&digest, &mut snapshot_seen) {
            seen.extend(session.persisted_lines(canonical_path, digest));
        }
        let history = session
            .paths
            .entry(canonical_path.to_string())
            .or_insert_with(|| PathHistory {
                versions: VecDeque::new(),
            });
        history.versions.push_front(Snapshot {
            text: stored_text,
            tag: tag.to_string(),
            recorded_at: Instant::now(),
            seen_lines: snapshot_seen.clone(),
            retained: retain,
        });
        while history.versions.len() > MAX_VERSIONS_PER_PATH {
            if let Some(dropped) = history.versions.pop_back() {
                if dropped.retained {
                    session.retained_bytes =
                        session.retained_bytes.saturating_sub(dropped.text.len());
                }
            }
        }
        if let (Some(digest), Some(seen)) = (digest.as_deref(), snapshot_seen.as_ref()) {
            if session.record_persisted(canonical_path, digest, seen) {
                session.persisted_dirty = true;
            }
        }
        session.evict_while_over();
        save_session(data_dir, session_id, session);
        tag.to_string()
    }

    pub fn latest_matching_text(
        &self,
        session_id: &str,
        canonical_path: &str,
        text: &str,
    ) -> Option<Snapshot> {
        let map = self.inner.lock().ok()?;
        let session = map.get(session_id)?;
        let history = session.paths.get(canonical_path)?;
        history
            .versions
            .iter()
            .find(|snap| snap.retained && snap.text == text)
            .cloned()
    }

    pub fn lookup_tag(
        &self,
        session_id: &str,
        canonical_path: &str,
        tag: &str,
    ) -> Option<Snapshot> {
        let map = self.inner.lock().ok()?;
        let session = map.get(session_id)?;
        let history = session.paths.get(canonical_path)?;
        history
            .versions
            .iter()
            .find(|snap| snap.tag.eq_ignore_ascii_case(tag))
            .cloned()
    }

    pub fn merge_seen_lines(
        &self,
        session_id: &str,
        canonical_path: &str,
        text: &str,
        extra: &BTreeSet<u32>,
    ) {
        let Ok(mut map) = self.inner.lock() else {
            return;
        };
        let data_dir = self.data_dir.as_deref();
        let Some(session) = map.get_mut(session_id) else {
            return;
        };
        let mut persisted_update = None;
        if let Some(snap) = session.paths.get_mut(canonical_path).and_then(|history| {
            history
                .versions
                .iter_mut()
                .find(|snap| snap.retained && snap.text == text)
        }) {
            match &mut snap.seen_lines {
                Some(set) => {
                    set.extend(extra.iter().copied());
                    if data_dir.is_some() {
                        persisted_update = Some(set.clone());
                    }
                }
                None => {
                    snap.seen_lines = Some(extra.clone());
                    if data_dir.is_some() {
                        persisted_update = Some(extra.clone());
                    }
                }
            }
        }
        if let Some(seen) = persisted_update {
            let digest = text_digest(text);
            if session.record_persisted(canonical_path, &digest, &seen) {
                session.persisted_dirty = true;
            }
        }
        save_session(data_dir, session_id, session);
    }

    pub fn put_register(&self, session_id: &str, name: &str, lines: Vec<String>) {
        let Ok(mut map) = self.inner.lock() else {
            return;
        };
        let data_dir = self.data_dir.as_deref();
        let session = session_or_load(&mut map, data_dir, session_id);
        session.register_lru.retain(|n| n != name);
        session.register_lru.push_back(name.to_string());
        session
            .registers
            .insert(name.to_string(), Register { lines });
        while session.registers.len() > MAX_NAMED_REGISTERS {
            if let Some(cold) = session.register_lru.pop_front() {
                session.registers.remove(&cold);
            } else {
                break;
            }
        }
    }

    pub fn get_register(&self, session_id: &str, name: &str) -> Option<Register> {
        let map = self.inner.lock().ok()?;
        map.get(session_id)?.registers.get(name).cloned()
    }

    #[allow(dead_code)]
    pub fn find_unique_basename_tag(
        &self,
        session_id: &str,
        basename: &str,
        tag: &str,
        exclude_path: &str,
    ) -> Option<String> {
        let map = self.inner.lock().ok()?;
        let session = map.get(session_id)?;
        let mut hits: Vec<&String> = session
            .paths
            .keys()
            .filter(|path| {
                path.as_str() != exclude_path
                    && path.rsplit('/').next() == Some(basename)
                    && session.paths[*path]
                        .versions
                        .iter()
                        .any(|snap| snap.tag.eq_ignore_ascii_case(tag))
            })
            .collect();
        if hits.len() == 1 {
            hits.pop().cloned()
        } else {
            None
        }
    }

    #[allow(dead_code)]
    pub fn line_count(text: &str) -> usize {
        split_lines(text).len()
    }
}

/// Startup sweep: drop persisted provenance files whose session no longer
/// exists, and any leftover temporary files.
pub fn sweep(data_dir: &Path, live_session_ids: &HashSet<String>) {
    let base = data_dir.join(PROVENANCE_DIR);
    let Ok(entries) = std::fs::read_dir(&base) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let remove = if let Some(stem) = name.strip_suffix(".json") {
            safe_session_id(stem) && !live_session_ids.contains(stem)
        } else {
            name.ends_with(".json.tmp")
        };
        if !remove {
            continue;
        }
        if let Err(error) = std::fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(path = %path.display(), %error, "hashline provenance sweep failed");
            }
        }
    }
}

fn text_digest(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn session_or_load<'a>(
    map: &'a mut HashMap<String, SessionData>,
    data_dir: Option<&Path>,
    session_id: &str,
) -> &'a mut SessionData {
    map.entry(session_id.to_string()).or_insert_with(|| {
        let persisted = data_dir
            .map(|dir| load_provenance(dir, session_id))
            .unwrap_or_default();
        SessionData::new(persisted)
    })
}

fn encode_ranges(lines: &BTreeSet<u32>) -> Vec<[u32; 2]> {
    let mut ranges = Vec::new();
    let mut iter = lines.iter().copied().filter(|line| *line >= 1);
    let Some(mut start) = iter.next() else {
        return ranges;
    };
    let mut end = start;
    for line in iter {
        if end.checked_add(1) == Some(line) {
            end = line;
        } else {
            ranges.push([start, end]);
            start = line;
            end = line;
        }
    }
    ranges.push([start, end]);
    ranges
}

fn range_count(ranges: &[[u32; 2]]) -> Option<usize> {
    let mut lines = 0usize;
    let mut previous_end = 0u32;
    for [start, end] in ranges {
        if *start == 0 || end < start || *start <= previous_end {
            return None;
        }
        lines = lines.checked_add((*end - *start) as usize + 1)?;
        previous_end = *end;
    }
    Some(lines)
}

fn limit_entries(entries: &mut Vec<PersistedEntry>) {
    let mut lines = MAX_PERSISTED_LINES;
    let mut ranges = MAX_PERSISTED_RANGES;
    let mut bytes = MAX_PROVENANCE_BYTES - 64;
    entries.retain(|entry| {
        if entry.seen.is_empty() || entry.seen.len() > ranges {
            return false;
        }
        let Some(count) = range_count(&entry.seen) else {
            return false;
        };
        let upper_bound = 128 + entry.path.len() * 6 + entry.seen.len() * 24;
        if count > lines || upper_bound > bytes {
            return false;
        }
        lines -= count;
        ranges -= entry.seen.len();
        bytes -= upper_bound;
        true
    });
}

/// Session ids come from our own DB (UUIDs), but stay defensive: an id that
/// could traverse out of the provenance base gets no file at all.
fn safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn provenance_file(data_dir: &Path, session_id: &str) -> Option<PathBuf> {
    if !safe_session_id(session_id) {
        return None;
    }
    Some(
        data_dir
            .join(PROVENANCE_DIR)
            .join(format!("{session_id}.json")),
    )
}

fn load_provenance(data_dir: &Path, session_id: &str) -> Vec<PersistedEntry> {
    let Some(path) = provenance_file(data_dir, session_id) else {
        return Vec::new();
    };
    let mut bytes = Vec::new();
    match std::fs::File::open(&path).and_then(|file| {
        file.take(MAX_PROVENANCE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
    }) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "hashline provenance read failed");
            return Vec::new();
        }
    };
    if bytes.len() > MAX_PROVENANCE_BYTES {
        tracing::warn!(path = %path.display(), "hashline provenance file is too large; ignoring");
        return Vec::new();
    }
    let file: PersistedFile = match serde_json::from_slice(&bytes) {
        Ok(file) => file,
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "hashline provenance parse failed");
            return Vec::new();
        }
    };
    if file.version != PROVENANCE_VERSION {
        tracing::warn!(
            path = %path.display(),
            version = file.version,
            "unsupported hashline provenance version; ignoring"
        );
        return Vec::new();
    }
    let mut entries: Vec<PersistedEntry> = Vec::new();
    let mut versions_for_path: HashMap<String, usize> = HashMap::new();
    for entry in file.entries {
        if entry.path.is_empty()
            || entry.digest.len() != 64
            || !entry.digest.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            continue;
        }
        if entries
            .iter()
            .any(|existing| existing.path == entry.path && existing.digest == entry.digest)
        {
            continue;
        }
        let known_path = versions_for_path.contains_key(&entry.path);
        if !known_path && versions_for_path.len() >= MAX_PATHS_PER_SESSION {
            continue;
        }
        let count = versions_for_path.entry(entry.path.clone()).or_insert(0);
        if *count >= MAX_VERSIONS_PER_PATH {
            continue;
        }
        *count += 1;
        entries.push(entry);
        if entries.len() >= MAX_PERSISTED_ENTRIES {
            break;
        }
    }
    limit_entries(&mut entries);
    entries
}

fn write_provenance(
    data_dir: &Path,
    session_id: &str,
    entries: &[PersistedEntry],
) -> std::io::Result<()> {
    let Some(path) = provenance_file(data_dir, session_id) else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "unsafe session id",
        ));
    };
    let file = PersistedFile {
        version: PROVENANCE_VERSION,
        entries: entries.to_vec(),
    };
    let bytes = serde_json::to_vec(&file).map_err(std::io::Error::other)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension(format!("{}.json.tmp", uuid::Uuid::new_v4()));
    let mut output = std::fs::File::create_new(&temp)?;
    let written = output.write_all(&bytes);
    drop(output);
    written
        .and_then(|()| std::fs::rename(&temp, &path))
        .inspect_err(|_| {
            if let Err(error) = std::fs::remove_file(&temp) {
                tracing::warn!(%error, "hashline temporary file cleanup failed");
            }
        })
}

fn save_session(data_dir: Option<&Path>, session_id: &str, session: &mut SessionData) {
    if !session.persisted_dirty {
        return;
    }
    let Some(data_dir) = data_dir else {
        return;
    };
    match write_provenance(data_dir, session_id, &session.persisted) {
        Ok(()) => session.persisted_dirty = false,
        Err(error) => {
            tracing::warn!(
                session_id = %session_id,
                %error,
                "hashline provenance save failed"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::hashline::tag::{normalize_file, tag_of_lf_text};

    #[test]
    fn record_unions_seen_lines_on_same_text() {
        let store = HashlineStore::new();
        let file = normalize_file(b"a\nb\nc\n");
        let tag = tag_of_lf_text(&file.text);
        store.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([1, 2])));
        store.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([2, 3])));
        let snap = store
            .latest_matching_text("s", "/ws/f.txt", &file.text)
            .unwrap();
        assert_eq!(snap.seen_lines.unwrap(), BTreeSet::from([1, 2, 3]));
    }

    #[test]
    fn drop_session_forgets_snapshots() {
        let store = HashlineStore::new();
        let file = normalize_file(b"x\n");
        let tag = tag_of_lf_text(&file.text);
        store.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([1])));
        store.drop_session("s");
        assert!(store.lookup_tag("s", "/ws/f.txt", &tag).is_none());
    }

    #[test]
    fn persisted_seen_lines_survive_restart_and_reset() {
        let dir = tempfile::tempdir().unwrap();
        let file = normalize_file(b"a\nb\nc\nd\n");
        let tag = tag_of_lf_text(&file.text);

        let store = HashlineStore::with_data_dir(dir.path());
        store.record(
            "s",
            "/ws/f.txt",
            &file,
            &tag,
            Some(BTreeSet::from([1, 2, 3])),
        );
        store.drop_all();

        let restarted = HashlineStore::with_data_dir(dir.path());
        restarted.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([4])));
        let snap = restarted
            .latest_matching_text("s", "/ws/f.txt", &file.text)
            .unwrap();
        assert_eq!(snap.seen_lines.unwrap(), BTreeSet::from([1, 2, 3, 4]));
    }

    #[test]
    fn persisted_seen_lines_do_not_transfer_to_different_text() {
        let dir = tempfile::tempdir().unwrap();
        let first = normalize_file(b"a\nb\n");
        let first_tag = tag_of_lf_text(&first.text);
        let store = HashlineStore::with_data_dir(dir.path());
        store.record(
            "s",
            "/ws/f.txt",
            &first,
            &first_tag,
            Some(BTreeSet::from([1, 2])),
        );

        let second = normalize_file(b"changed\nb\n");
        let second_tag = tag_of_lf_text(&second.text);
        let restarted = HashlineStore::with_data_dir(dir.path());
        restarted.record(
            "s",
            "/ws/f.txt",
            &second,
            &second_tag,
            Some(BTreeSet::from([2])),
        );
        let snap = restarted
            .latest_matching_text("s", "/ws/f.txt", &second.text)
            .unwrap();
        assert_eq!(snap.seen_lines.unwrap(), BTreeSet::from([2]));
    }

    #[test]
    fn merged_seen_lines_persist_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let file = normalize_file(b"a\nb\nc\n");
        let tag = tag_of_lf_text(&file.text);
        let store = HashlineStore::with_data_dir(dir.path());
        store.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([1])));
        store.merge_seen_lines("s", "/ws/f.txt", &file.text, &BTreeSet::from([2, 3]));

        let restarted = HashlineStore::with_data_dir(dir.path());
        restarted.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([1])));
        let snap = restarted
            .latest_matching_text("s", "/ws/f.txt", &file.text)
            .unwrap();
        assert_eq!(snap.seen_lines.unwrap(), BTreeSet::from([1, 2, 3]));
    }

    #[test]
    fn drop_session_removes_persisted_provenance() {
        let dir = tempfile::tempdir().unwrap();
        let file = normalize_file(b"a\n");
        let tag = tag_of_lf_text(&file.text);
        let store = HashlineStore::with_data_dir(dir.path());
        store.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([1])));
        let path = dir.path().join(PROVENANCE_DIR).join("s.json");
        assert!(path.exists());
        store.drop_session("s");
        assert!(!path.exists());
    }

    #[test]
    fn sweep_removes_orphans_and_keeps_live() {
        let dir = tempfile::tempdir().unwrap();
        let file = normalize_file(b"a\n");
        let tag = tag_of_lf_text(&file.text);
        let store = HashlineStore::with_data_dir(dir.path());
        store.record("live", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([1])));
        store.record(
            "orphan",
            "/ws/f.txt",
            &file,
            &tag,
            Some(BTreeSet::from([1])),
        );
        let base = dir.path().join(PROVENANCE_DIR);
        std::fs::write(base.join("live.json.tmp"), b"stale").unwrap();

        sweep(dir.path(), &HashSet::from(["live".to_string()]));

        assert!(base.join("live.json").exists());
        assert!(!base.join("orphan.json").exists());
        assert!(!base.join("live.json.tmp").exists());
    }

    #[test]
    fn range_roundtrip_compacts_consecutive_lines() {
        let lines = BTreeSet::from([1, 2, 3, 5, 7, 8]);
        let ranges = encode_ranges(&lines);
        assert_eq!(ranges, vec![[1, 3], [5, 5], [7, 8]]);
        assert_eq!(range_count(&ranges), Some(lines.len()));
        assert_eq!(range_count(&[[0, 1]]), None);
        assert_eq!(range_count(&[[1, 2], [2, 3]]), None);
    }

    #[test]
    fn persisted_entries_are_bounded_by_paths_and_versions() {
        let dir = tempfile::tempdir().unwrap();
        let store = HashlineStore::with_data_dir(dir.path());
        for version in 0..5u32 {
            let file = normalize_file(format!("version {version}\n").as_bytes());
            let tag = tag_of_lf_text(&file.text);
            store.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([1])));
        }
        let file_path = dir.path().join(PROVENANCE_DIR).join("s.json");
        let parsed: PersistedFile =
            serde_json::from_slice(&std::fs::read(&file_path).unwrap()).unwrap();
        assert_eq!(parsed.entries.len(), MAX_VERSIONS_PER_PATH);
        assert!(parsed.entries.iter().all(|e| e.path == "/ws/f.txt"));
        assert_eq!(
            parsed.entries[0].digest,
            text_digest(&normalize_file(b"version 4\n").text)
        );

        for index in 0..=MAX_PATHS_PER_SESSION {
            let file = normalize_file(format!("path {index}\n").as_bytes());
            let tag = tag_of_lf_text(&file.text);
            store.record(
                "s",
                &format!("/ws/f{index}.txt"),
                &file,
                &tag,
                Some(BTreeSet::from([1])),
            );
        }
        let parsed: PersistedFile =
            serde_json::from_slice(&std::fs::read(&file_path).unwrap()).unwrap();
        let paths: HashSet<&str> = parsed.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths.len(), MAX_PATHS_PER_SESSION);
        assert!(!paths.contains("/ws/f0.txt"));
        assert!(parsed.entries.len() <= MAX_PERSISTED_ENTRIES);
    }

    #[test]
    fn persisted_line_budget_is_shared_across_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = provenance_file(dir.path(), "s").unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let entries = ["first", "second"].map(|name| {
            serde_json::json!({
                "path": name, "tag": "abcd", "digest": text_digest(name),
                "seen": [[1, MAX_PERSISTED_LINES / 2 + 1]]
            })
        });
        std::fs::write(
            path,
            serde_json::json!({
                "version": PROVENANCE_VERSION, "entries": entries
            })
            .to_string(),
        )
        .unwrap();
        let loaded = load_provenance(dir.path(), "s");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].path, "first");
    }

    #[test]
    fn persisted_ranges_fit_the_session_budget_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let store = HashlineStore::with_data_dir(dir.path());
        let file = normalize_file("a\n".repeat(MAX_PERSISTED_RANGES + 2).as_bytes());
        let tag = tag_of_lf_text(&file.text);
        for path in ["first", "second"] {
            let seen = (1..=MAX_PERSISTED_RANGES as u32 + 2).step_by(2).collect();
            store.record("s", path, &file, &tag, Some(seen));
        }
        let bytes = std::fs::read(provenance_file(dir.path(), "s").unwrap()).unwrap();
        let parsed: PersistedFile = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(load_provenance(dir.path(), "s")[0].path, "second");
    }

    #[test]
    fn corrupt_provenance_file_degrades_to_empty() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join(PROVENANCE_DIR);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("s.json"), b"{not json").unwrap();

        let file = normalize_file(b"a\nb\n");
        let tag = tag_of_lf_text(&file.text);
        let store = HashlineStore::with_data_dir(dir.path());
        store.record("s", "/ws/f.txt", &file, &tag, Some(BTreeSet::from([2])));
        let snap = store
            .latest_matching_text("s", "/ws/f.txt", &file.text)
            .unwrap();
        assert_eq!(snap.seen_lines.unwrap(), BTreeSet::from([2]));
    }
}
