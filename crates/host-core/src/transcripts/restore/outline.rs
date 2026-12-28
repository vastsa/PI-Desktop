use super::{check_generation, layout, transcript_path, File, HashMap, PageRead, Path, Result};
use crate::sessions::{display_preview::source_details, record_to_ui, UiMessage};
use serde_json::{json, Value};

fn without_commentary(message: &UiMessage) -> Option<String> {
    let replay = message.provider_replay.as_ref()?;
    if replay["version"] != 1 {
        return None;
    }
    let mut remaining = message.content.as_str();
    let mut answer = String::new();
    let mut removed = false;
    for block in replay["blocks"].as_array()? {
        let mut units = block["length"].as_u64()?;
        let signature = block.get("signature").map_or(Some(""), Value::as_str)?;
        match block["type"].as_str()? {
            "thinking" => continue,
            "text" => {}
            _ => return None,
        }
        let mut chars = remaining.chars();
        while units > 0 {
            units = units.checked_sub(chars.next()?.len_utf16() as u64)?;
        }
        let length = remaining.len() - chars.as_str().len();
        let commentary = signature.starts_with('{')
            && serde_json::from_str::<Value>(signature).is_ok_and(|item| {
                item["v"] == 1
                    && item["id"].as_str().is_some_and(|id| !id.is_empty())
                    && item["phase"] == "commentary"
            });
        if commentary {
            removed |= length > 0;
        } else {
            answer.push_str(&remaining[..length]);
        }
        remaining = chars.as_str();
    }
    (removed && remaining.is_empty()).then_some(answer)
}

fn project(message: UiMessage, turn_id: &Option<String>) -> Option<Value> {
    if message.parent_tool_call_id.is_some() || message.nested_parent_tool_call_id.is_some() {
        return None;
    }
    let mut row = json!({"id": message.id, "role": message.role, "createdAt": message.created_at});
    if let Some(turn_id) = turn_id {
        row["turnId"] = json!(turn_id);
    }
    if message.role == "tool" {
        let details = source_details(&message.tool_result?["details"])?;
        if message.tool_call_id.as_ref() != Some(&message.id) {
            return None;
        }
        row["toolName"] = json!(message.tool_name);
        row["toolCallId"] = json!(message.id);
        row["toolResult"] = json!({"details": details});
        row["content"] = json!("");
        return Some(row);
    }
    if !matches!(message.role.as_str(), "user" | "assistant") || message.steering == Some(true) {
        return None;
    }
    let answer = without_commentary(&message);
    let text = answer
        .as_deref()
        .or_else(|| {
            message
                .command
                .as_deref()
                .filter(|text| !text.trim().is_empty())
        })
        .unwrap_or(&message.content)
        .trim();
    if message.role == "assistant" && text.is_empty() {
        return None;
    }
    row["content"] = json!(text.chars().take(280).collect::<String>());
    Some(row)
}

pub(crate) fn read(
    data_dir: &Path,
    session_id: &str,
    candidates: &HashMap<String, Option<String>>,
) -> Result<Vec<Value>> {
    let path = transcript_path(data_dir, session_id)?;
    layout::with_layout_recovery(data_dir, session_id, |layout| {
        if layout.message_offsets.is_empty() {
            return Ok(Vec::new());
        }
        let mut page = PageRead {
            reader: File::open(&path)?,
            bytes_read: 0,
        };
        check_generation(&page.reader, &path, layout)?;
        let mut rows = Vec::<Value>::new();
        for &position in layout.canonical_positions() {
            let Some(turn_id) = layout.message_ids[position]
                .as_ref()
                .and_then(|id| candidates.get(id))
            else {
                continue;
            };
            let Some(record) = page.message(layout, position)? else {
                continue;
            };
            let Some(row) = project(record_to_ui(record), turn_id) else {
                continue;
            };
            if row["role"] == "assistant"
                && rows.last().is_some_and(|last| {
                    last["role"] == "assistant" && last["turnId"] == row["turnId"]
                })
            {
                rows.pop();
            }
            rows.push(row);
        }
        check_generation(&page.reader, &path, layout)?;
        Ok(rows)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::Database, sessions};

    #[test]
    fn outline_only_previews_the_answer_after_signed_progress() {
        let mut message = json!({
            "id": "reply", "role": "assistant", "createdAt": "2026-11-01T00:00:00Z",
            "content": "🔎Done", "providerReplay": {"version": 1, "blocks": [
                {"type":"text", "length":2, "signature":r#"{"v":1,"id":"step","phase":"commentary"}"#},
                {"type":"text", "length":4}
            ]}
        });
        let row = project(serde_json::from_value(message.clone()).unwrap(), &None).unwrap();
        assert_eq!(row["content"], "Done");
        message["content"] = json!("🔎");
        message["providerReplay"]["blocks"]
            .as_array_mut()
            .unwrap()
            .pop();
        assert!(project(serde_json::from_value(message).unwrap(), &None).is_none());
    }

    #[test]
    fn outline_reads_the_whole_session_but_only_projects_bounded_navigation_text() {
        let directory = tempfile::tempdir().unwrap();
        let db = Database::open(&directory.path().join("db.sqlite")).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let mut candidates = HashMap::new();
        for index in 0..55 {
            for (role, suffix) in [
                ("user", "ask"),
                ("assistant", "progress"),
                ("assistant", "final"),
                ("assistant", "child"),
            ] {
                let id = format!("{index}-{suffix}");
                let mut value = json!({"id":id,"role":role,"content":"好".repeat(350),"thinking":"private", "createdAt":"2026-11-01T00:00:00Z"});
                if suffix == "child" {
                    value["parentToolCallId"] = json!("task");
                }
                sessions::append_message(
                    &db,
                    &session.id,
                    &serde_json::from_value(value).unwrap(),
                    None,
                )
                .unwrap();
                candidates.insert(id, Some(index.to_string()));
            }
        }
        let rows = read(db.data_dir(), &session.id, &candidates).unwrap();
        assert_eq!(rows.len(), 110);
        assert_eq!(rows[0]["id"], "0-ask");
        assert_eq!(rows[109]["id"], "54-final");
        assert_eq!(rows[109]["content"].as_str().unwrap().chars().count(), 280);
        assert!(rows.iter().all(|row| row.get("thinking").is_none()));
    }
}
