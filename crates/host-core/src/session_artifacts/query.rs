use super::{objects, AppState};
use crate::sessions;
use crate::workspace::simple_canonicalize;
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::sync::Mutex;

const MAX_PREVIEW: u64 = 2 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct List {
    session_id: String,
    recent_turns: Option<usize>,
    before_revision: Option<i64>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Preview {
    session_id: String,
    version_id: String,
    #[serde(skip)]
    reveal: bool,
    #[serde(skip)]
    name_only: bool,
    #[serde(skip)]
    destination: Option<PathBuf>,
}

pub(crate) enum Request {
    List(List),
    Preview(Preview),
}

impl Request {
    pub(crate) fn parse(method: &str, params: Value) -> Result<Self> {
        let request = match method {
            "sessionArtifacts.list" => {
                let list: List = serde_json::from_value(params)?;
                ensure!((1..=200).contains(&list.limit.unwrap_or(100)));
                ensure!(list
                    .recent_turns
                    .is_none_or(|count| (1..=1000).contains(&count)));
                ensure!(list.before_revision.is_none_or(|revision| revision > 0));
                Self::List(list)
            }
            "sessionArtifacts.preview"
            | "sessionArtifacts.name"
            | "sessionArtifacts.target"
            | "sessionArtifacts.saveCopy" => {
                let mut params = params;
                let mut destination = None;
                if method == "sessionArtifacts.saveCopy" {
                    let value = params
                        .as_object_mut()
                        .and_then(|object| object.remove("destination"))
                        .ok_or_else(|| anyhow::anyhow!("missing destination"))?;
                    let path: PathBuf = serde_json::from_value(value)?;
                    ensure!(path.is_absolute() && path.file_name().is_some());
                    destination = Some(path);
                }
                let mut preview: Preview = serde_json::from_value(params)?;
                preview.reveal = method == "sessionArtifacts.target";
                preview.name_only = method == "sessionArtifacts.name";
                preview.destination = destination;
                uuid::Uuid::parse_str(&preview.version_id)?;
                Self::Preview(preview)
            }
            _ => anyhow::bail!("unsupported artifact query"),
        };
        ensure!(crate::scratch::safe_session_id(request.session()));
        Ok(request)
    }

    pub(crate) fn session(&self) -> &str {
        match self {
            Self::List(list) => &list.session_id,
            Self::Preview(preview) => &preview.session_id,
        }
    }

    pub(crate) fn execute(self, state: &Mutex<AppState>) -> Result<Value> {
        sessions::rounds::index_legacy_users(state, self.session())?;
        match self {
            Self::List(list) => list.execute(state),
            Self::Preview(preview) => preview.execute(state),
        }
    }
}

fn normalize_unavailable(value: Option<String>) -> Option<String> {
    match value.as_deref() {
        Some("quotaExceeded" | "captureLimit") => Some("tooLarge".to_string()),
        _ => value,
    }
}

impl List {
    fn execute(self, state: &Mutex<AppState>) -> Result<Value> {
        let limit = self.limit.unwrap_or(100);
        let current = state.blocking_lock();
        let total: i64 = current.db.conn().query_row(
            "SELECT count(*) FROM messages WHERE session_id=?1 AND role='user' AND user_round=1",
            [&self.session_id],
            |row| row.get(0),
        )?;
        let start = self
            .recent_turns
            .map(|count| total - count as i64)
            .unwrap_or(0);
        let mut statement = current.db.conn().prepare(
            "WITH rounds AS (SELECT id,turn_id,row_number() OVER (ORDER BY seq) AS number
               FROM messages WHERE session_id=?1 AND role='user' AND user_round=1),
             origins AS (SELECT turn_id, id, min(number) AS number FROM rounds GROUP BY turn_id)
             SELECT ver.revision,ver.id,origins.id,ver.source,ver.path,ver.outcome,ver.size,
                    ver.unavailable,ver.created_at,origins.number
             FROM session_artifact_versions ver JOIN origins ON origins.turn_id=ver.turn_id
             WHERE ver.session_id=?1 AND ver.revision < ?2 AND origins.number > ?3
             ORDER BY ver.revision DESC LIMIT ?4",
        )?;
        let mut rows = statement.query(params![
            self.session_id,
            self.before_revision.unwrap_or(i64::MAX),
            start,
            i64::try_from(limit + 1)?
        ])?;
        let mut items = Vec::new();
        let mut next = None;
        let mut last = None;
        while let Some(row) = rows.next()? {
            if items.len() == limit {
                next = last;
                break;
            }
            let message: String = row.get(2)?;
            let number: i64 = row.get(9)?;
            last = Some(row.get::<_, i64>(0)?);
            items.push(json!({
                "revision":last, "versionId":row.get::<_, String>(1)?, "turnId":message,
                "turnNumber":number, "source":row.get::<_, String>(3)?, "path":row.get::<_, String>(4)?,
                "outcome":row.get::<_, String>(5)?, "size":row.get::<_, i64>(6)?,
                "unavailable":normalize_unavailable(row.get::<_, Option<String>>(7)?), "createdAt":row.get::<_, i64>(8)?,
            }));
        }
        Ok(json!({"items":items,"turnCount":total,"nextBeforeRevision":next}))
    }
}

impl Preview {
    fn lookup(&self, current: &AppState) -> Result<Option<Snapshot>> {
        Ok(current.db.conn().query_row(
                "SELECT obj.object_id,ver.digest,ver.size,ver.unavailable,ver.source,ver.path,ver.turn_id,ver.execution_id FROM session_artifact_versions ver
                 LEFT JOIN session_artifact_objects obj ON obj.session_id=ver.session_id AND obj.digest=ver.digest
                 WHERE ver.session_id=?1 AND ver.id=?2 AND EXISTS
                    (SELECT 1 FROM messages WHERE session_id=?1 AND role='user' AND user_round=1 AND turn_id=ver.turn_id)",
                params![self.session_id, self.version_id], |row| Ok(Snapshot {
                    object: row.get(0)?, digest: row.get(1)?, size: row.get(2)?, unavailable: normalize_unavailable(row.get(3)?),
                    source: row.get(4)?, path: PathBuf::from(row.get::<_, String>(5)?), turn: row.get(6)?, execution: row.get(7)?,
                }),
            ).optional()?)
    }

    fn execute(self, state: &Mutex<AppState>) -> Result<Value> {
        let (data, version) = {
            let current = state.blocking_lock();
            (current.data_dir.clone(), self.lookup(&current)?)
        };
        let Some(snapshot) = version else {
            return Ok(json!({"unavailable":"notFound"}));
        };
        if self.name_only {
            return Ok(json!({"name":snapshot.path.file_name().and_then(|name| name.to_str())}));
        }
        if self.reveal {
            // Locatability is independent of size, digest and stored objects:
            // reveal only checks that the original file still exists.
            let path = if snapshot.source == "managed-output" {
                ensure!(crate::scratch::safe_session_id(&snapshot.turn));
                ensure!(snapshot
                    .path
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_))));
                super::session_root(&data, &self.session_id)?
                    .join("outputs")
                    .join(&snapshot.turn)
                    .join(uuid::Uuid::parse_str(&snapshot.execution)?.to_string())
                    .join(&snapshot.path)
            } else {
                snapshot.path.clone()
            };
            if crate::tools::write_scope::open_artifact_file(&path).is_err()
                || self.lookup(&state.blocking_lock())?.as_ref() != Some(&snapshot)
            {
                return Ok(json!({"unavailable":"notFound"}));
            }
            return Ok(json!({"path":path}));
        }
        let (Some(object), Some(hash)) = (&snapshot.object, &snapshot.digest) else {
            return Ok(json!({"unavailable":snapshot.unavailable}));
        };
        let size = u64::try_from(snapshot.size)?;
        if size > MAX_PREVIEW && self.destination.is_none() {
            return Ok(json!({"unavailable":"previewLimit"}));
        }
        let Ok(bytes) = objects::read(&data, &self.session_id, object, hash, size) else {
            return Ok(json!({"unavailable":"missingOrChanged"}));
        };
        if self.lookup(&state.blocking_lock())?.as_ref() != Some(&snapshot) {
            return Ok(json!({"unavailable":"notFound"}));
        }
        if let Some(path) = &self.destination {
            let storage = simple_canonicalize(&data)?;
            let parent = path
                .parent()
                .and_then(|directory| simple_canonicalize(directory).ok());
            if parent.is_none_or(|directory| directory.starts_with(&storage)) {
                return Ok(json!({"unavailable":"saveFailed"}));
            }
            return Ok(
                match crate::tools::write_scope::save_artifact_copy(path, &bytes) {
                    Ok(()) => json!({"saved":true}),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        json!({"unavailable":"exists"})
                    }
                    Err(_) => json!({"unavailable":"saveFailed"}),
                },
            );
        }
        Ok(json!({"base64":STANDARD.encode(bytes)}))
    }
}

#[derive(PartialEq)]
struct Snapshot {
    source: String,
    path: PathBuf,
    turn: String,
    execution: String,
    object: Option<String>,
    digest: Option<String>,
    size: i64,
    unavailable: Option<String>,
}
