use super::*;
use crate::user_skills::workspace;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    path: PathBuf,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    path: PathBuf,
    id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
    project_path: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Catalog {
    project_path: String,
    skills: Vec<workspace::Metadata>,
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(params)
        .map_err(|_| rpc_err(1002, "invalid skill request", "INVALID_PARAMS"))
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "skills.list" => {
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let skills = st
                .user_skills
                .list(level, project_path.as_deref())
                .map_err(skill_err)?;
            Ok(json!({ "skills": skills }))
        }
        "skills.active" => {
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            let skills = st.user_skills.active_for(project_path).map_err(skill_err)?;
            Ok(json!({ "skills": skills }))
        }
        "skills.workspaceList" | "skills.workspaceRead" => {
            let (path, id) = if method == "skills.workspaceRead" {
                let Read { path, id } = parse(params)?;
                (path, Some(id))
            } else {
                (parse::<List>(params)?.path, None)
            };
            let params_id = id.clone();
            let (skills, body) =
                tokio::task::spawn_blocking(move || workspace::scan(&path, id.as_deref()))
                    .await
                    .map_err(skill_err)?
                    .map_err(skill_err)?;
            if let Some(id) = params_id {
                let skill = skills.into_iter().find(|s| s.id == id);
                Ok(json!({"skill":skill,"body":body}))
            } else {
                Ok(json!({"skills":skills}))
            }
        }
        "skills.remoteBinding" => {
            let Binding { project_path } = parse(params)?;
            let remote = state
                .lock()
                .await
                .db
                .remote_workspace_for_path(&project_path)
                .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?
                .ok_or_else(|| rpc_err(1002, "remote project required", "INVALID_PARAMS"))?;
            Ok(json!({"remote":remote}))
        }
        "skills.remoteCatalog" => {
            let Catalog {
                project_path,
                skills,
            } = parse(params)?;
            let (active, project) = state
                .lock()
                .await
                .user_skills
                .remote_catalog(&project_path, skills)
                .map_err(skill_err)?;
            Ok(json!({"active":active,"project":project}))
        }
        _ => Err(rpc_err(-32601, "unknown skill method", "NOT_FOUND")),
    }
}
