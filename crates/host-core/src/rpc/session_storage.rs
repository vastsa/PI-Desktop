use super::{rpc_err, JsonRpcError};
use crate::db::Database;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const MAX_BYTES: usize = 256 * 1024;
const MAX_KEYS: usize = 128;

fn valid_depth(value: &Value, remaining: u8) -> bool {
    match value {
        Value::Array(array) => remaining > 0 && array.iter().all(|v| valid_depth(v, remaining - 1)),
        Value::Object(map) => remaining > 0 && map.values().all(|v| valid_depth(v, remaining - 1)),
        _ => true,
    }
}

fn internal(_: impl std::fmt::Display) -> JsonRpcError {
    rpc_err(1000, "Extension session storage unavailable", "INTERNAL")
}

pub(super) fn handle(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let field = |name: &str, limit: usize| {
        params
            .get(name)
            .and_then(Value::as_str)
            .filter(|s| {
                !s.trim().is_empty() && s.len() <= limit && !s.chars().any(char::is_control)
            })
            .ok_or_else(|| rpc_err(1002, format!("Invalid {name}"), "INVALID_PARAMS"))
    };
    let session_id = field("sessionId", 512)?;
    let extension_id = field("extensionId", 8192)?;
    let key = field("key", 128)?;
    let op = field("op", 6)?;
    if !matches!(op, "get" | "set" | "delete") || (op == "set") != params.get("value").is_some() {
        return Err(rpc_err(1002, "Invalid storage operation", "INVALID_PARAMS"));
    }
    // The host state lock serializes requests. Keep the liveness check and the
    // read-modify-write in the same snapshot even across host connections.
    let tx = db.conn().unchecked_transaction().map_err(internal)?;
    let live: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND deleted_at IS NULL)",
            [session_id],
            |row| row.get(0),
        )
        .map_err(internal)?;
    if !live {
        return Err(rpc_err(1007, "Session not found", "NOT_FOUND"));
    }

    let ns = Database::extension_storage_namespace(session_id);
    // A development module's id may be an absolute local path.
    let owner = hex::encode(Sha256::digest(extension_id.as_bytes()));
    let mut storage = db
        .kv_get(&ns, &owner)
        .map_err(internal)?
        .unwrap_or_else(|| json!({}));
    let entries = storage
        .as_object_mut()
        .ok_or_else(|| internal("invalid data"))?;
    if op == "get" {
        return Ok(match entries.get(key) {
            Some(value) => json!({"value":value}),
            None => json!({}),
        });
    }
    if op == "set" {
        let value = &params["value"];
        if !valid_depth(value, 32) {
            return Err(rpc_err(
                1002,
                "Maximum JSON nesting is 32",
                "LIMIT_EXCEEDED",
            ));
        }
        entries.insert(key.into(), value.clone());
        if entries.len() > MAX_KEYS
            || serde_json::to_vec(&storage).map_err(internal)?.len() > MAX_BYTES
        {
            return Err(rpc_err(
                1002,
                "Extension session storage quota exceeded",
                "LIMIT_EXCEEDED",
            ));
        }
        db.kv_set(&ns, &owner, &storage).map_err(internal)?;
    } else if entries.remove(key).is_some() {
        if entries.is_empty() {
            db.kv_delete(&ns, &owner).map_err(internal)?;
        } else {
            db.kv_set(&ns, &owner, &storage).map_err(internal)?;
        }
    }
    tx.commit().map_err(internal)?;
    Ok(json!({}))
}
