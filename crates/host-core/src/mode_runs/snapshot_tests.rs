//! Snapshot validation: the Host accepts what the shared parser produces and
//! refuses every security-relevant violation on its own.

use serde_json::{json, Value};

use super::snapshot::{self, valid_artifact_path};

/// The builtin Goal definition as `parseModeDocument` normalizes it.
pub(super) fn goal_snapshot() -> Value {
    json!({
        "version": 1,
        "id": "goal",
        "label": "Goal",
        "description": "Work across turns until the objective is verified",
        "permission": "agent",
        "prompt": "goal prompt",
        "source": "builtin",
        "artifacts": [{
            "id": "goal",
            "path": ".pi/goals/{{run.id}}.md",
            "requiredHeadings": ["Objective", "Acceptance criteria", "Evidence"]
        }],
        "budget": { "maxTurns": 20, "maxTokens": null },
        "returnTo": "agent",
        "stages": [{
            "id": "work",
            "prompt": "work prompt",
            "permission": "agent",
            "loop": true,
            "onEnter": [],
            "onCompaction": [{ "kind": "artifact", "artifact": "goal" }],
            "exit": [{ "kind": "require", "artifact": "goal", "onFail": { "retries": 2 } }]
        }]
    })
}

fn rejects(mutate: impl FnOnce(&mut Value)) -> String {
    let mut value = goal_snapshot();
    mutate(&mut value);
    let error = snapshot::validate(&value, "goal")
        .err()
        .map(|error| error.to_string())
        .unwrap_or_default();
    assert!(
        error.starts_with("MODE_SNAPSHOT_INVALID"),
        "expected MODE_SNAPSHOT_INVALID, got `{error}` for {value}"
    );
    error
}

#[test]
fn builtin_goal_shape_is_accepted_and_hashed_canonically() {
    let value = goal_snapshot();
    let parsed = snapshot::validate(&value, "goal").unwrap();
    assert!(parsed.definition.is_staged());
    assert_eq!(parsed.definition.budget.max_turns, Some(20));
    assert_eq!(parsed.definition.return_to, "agent");
    let again = snapshot::validate(&goal_snapshot(), "goal").unwrap();
    assert_eq!(parsed.hash, again.hash);
    assert_eq!(parsed.hash.len(), 64);
}

#[test]
fn simple_custom_mode_is_accepted() {
    let value = json!({
        "version": 1, "id": "review", "label": "Review", "description": "", "permission": "contract",
        "prompt": "", "source": "user", "artifacts": [], "budget": { "maxTurns": 20, "maxTokens": null },
        "returnTo": "agent", "stages": []
    });
    let parsed = snapshot::validate(&value, "review").unwrap();
    assert!(!parsed.definition.is_staged());
}

#[test]
fn each_invalid_rule_is_rejected() {
    rejects(|v| v["version"] = json!(2));
    rejects(|v| v["id"] = json!("other"));
    rejects(|v| v["permission"] = json!("root"));
    rejects(|v| v["returnTo"] = json!("goal"));
    rejects(|v| v["returnTo"] = json!("Bad Id"));
    rejects(|v| v["stages"][0]["id"] = json!("Work!"));
    rejects(|v| v["stages"][0]["permission"] = json!("admin"));
    rejects(|v| v["stages"][0]["loop"] = json!("yes"));
    rejects(|v| v["stages"][0]["next"] = json!("missing"));
    rejects(|v| v["stages"][0]["exit"][0]["kind"] = json!("deploy"));
    rejects(|v| v["stages"][0]["exit"][0]["artifact"] = json!("undeclared"));
    rejects(|v| v["stages"][0]["exit"][0]["onFail"]["retries"] = json!(11));
    rejects(|v| v["stages"][0]["exit"][0]["onFail"]["goto"] = json!("nowhere"));
    rejects(|v| {
        v["stages"][0]["exit"] = json!([{
            "kind": "run", "command": "x".repeat(2001), "timeoutMinutes": 5, "onFail": { "retries": 0 }
        }])
    });
    rejects(
        |v| v["stages"][0]["exit"] = json!([{ "kind": "run", "command": "true", "timeoutMinutes": 61, "onFail": { "retries": 0 } }]),
    );
    rejects(
        |v| v["stages"][0]["exit"] = json!([{ "kind": "run", "command": "true", "timeoutMinutes": 0, "onFail": { "retries": 0 } }]),
    );
    rejects(|v| {
        v["stages"][0]["exit"] = json!([
            { "kind": "ask" },
            { "kind": "require", "artifact": "goal", "onFail": { "retries": 0 } }
        ])
    });
    rejects(|v| {
        let gate = json!({ "kind": "require", "artifact": "goal", "onFail": { "retries": 0 } });
        v["stages"][0]["exit"] = Value::Array(vec![gate; 9]);
    });
    rejects(|v| {
        let stages: Vec<Value> = (0..17)
            .map(|i| json!({ "id": format!("s{i}"), "permission": "agent", "exit": [] }))
            .collect();
        v["stages"] = Value::Array(stages);
    });
    rejects(|v| {
        let artifacts: Vec<Value> = (0..17)
            .map(|i| json!({ "id": format!("a{i}"), "path": format!("a{i}.md"), "requiredHeadings": [] }))
            .collect();
        v["artifacts"] = Value::Array(artifacts);
    });
    rejects(|v| v["artifacts"][0]["id"] = json!("Goal"));
    for path in [
        "../escape.md",
        "/etc/passwd",
        "~/notes.md",
        "C:/notes.md",
        "a//b.md",
        "dir/",
        "a\\b.md",
        "{{run.input}}.md",
    ] {
        rejects(|v| v["artifacts"][0]["path"] = json!(path));
    }
    rejects(|v| v["prompt"] = json!("x".repeat(256 * 1024)));
    rejects(|v| *v = json!("not an object"));
}

#[test]
fn artifact_paths_follow_the_workspace_relative_rules() {
    assert!(valid_artifact_path(".pi/goals/{{run.id}}.md"));
    assert!(valid_artifact_path(".pi/goals/{{ run.id }}.md"));
    assert!(valid_artifact_path("notes.md"));
    assert!(!valid_artifact_path(""));
    assert!(!valid_artifact_path("a/../b.md"));
    assert_eq!(
        snapshot::substitute_run_id(".pi/{{ run.id }}/{{run.id}}.md", "r1"),
        ".pi/r1/r1.md"
    );
}

fn composed_plan_snapshot() -> Value {
    serde_json::from_str(include_str!(
        "../../../../packages/agent-runtime/test/fixtures/composed-plan-snapshot.json"
    ))
    .unwrap()
}

#[test]
fn composed_plan_snapshot_matches_the_bundle_compiler() {
    use super::composition_snapshot::{Destination, StartApproval};
    let source = composed_plan_snapshot();
    let parsed = snapshot::validate(&source, "reviewed-change").unwrap();
    let root = parsed.definition.composition.as_ref().unwrap();
    assert_eq!(root.entry, "draft");
    assert_eq!(parsed.definition.stages[0].id, "implement");
    let draft = parsed.definition.stage(&root.entry).unwrap();
    let Some(Destination::Stage(target)) = draft.composition.as_ref().map(|stage| &stage.on_pass)
    else {
        panic!("draft must lead to another stage");
    };
    assert_eq!(target.stage, "implement");
    assert_eq!(target.approval, StartApproval::Manual);
    assert_eq!(parsed.value, source);
}

#[test]
fn composed_snapshot_rejects_definitions_that_could_bypass_its_contract() {
    let rejects = |mutate: fn(&mut Value), expected: &str| {
        let mut value = composed_plan_snapshot();
        mutate(&mut value);
        let error = snapshot::validate(&value, "reviewed-change").unwrap_err();
        assert!(error.to_string().contains(expected), "{error}");
    };
    rejects(
        |v| v["stages"][1]["composition"]["onUnmet"]["stage"] = json!("implement"),
        "without approval",
    );
    rejects(
        |v| v["stages"][1]["exit"][0] = json!({"kind":"ask"}),
        "unsupported gate",
    );
    rejects(
        |v| {
            v["stages"][1]["exit"][0] = json!({"kind":"check","name":"arbitrary","artifact":"plan"})
        },
        "artifact:nonempty",
    );
    rejects(
        |v| v["stages"][1]["exit"] = json!([]),
        "conflicting transition",
    );
    rejects(
        |v| v["composition"]["entry"] = json!("missing"),
        "composition.entry",
    );
    rejects(
        |v| v["composition"]["ui"]["overlays"] = json!(["todo", "todo"]),
        "duplicate value",
    );
    rejects(
        |v| {
            v["budget"].as_object_mut().unwrap().remove("maxTurns");
        },
        "budget.maxTurns",
    );
    rejects(
        |v| v["artifacts"][0]["path"] = json!("plans/{{run.id}}/plan.md"),
        "artifacts.plan.path",
    );
    rejects(
        |v| v["artifacts"][0]["path"] = json!("plans/../{{run.id}}/{{artifact.revision}}.md"),
        "artifacts.plan.path",
    );
    rejects(
        |v| {
            v["artifacts"].as_array_mut().unwrap().push(json!({
                "id": "collision", "path": "PLANS/{{run.id}}/1.md/notes.md", "requiredHeadings": []
            }))
        },
        "artifacts.collision.path",
    );
    rejects(
        |v| v["stages"][0]["onEnter"] = json!([{"kind":"artifact", "artifact":"plan"}]),
        "snapshot source",
    );
}

#[test]
fn legacy_snapshot_keeps_but_never_interprets_new_metadata() {
    let mut source = goal_snapshot();
    source["composition"] = json!({"future": "opaque"});
    source["stages"][0]["composition"] = json!(true);
    source["artifacts"][0]["storage"] = json!("snapshot");
    let parsed = snapshot::validate(&source, "goal").unwrap();
    assert!(parsed.definition.composition.is_none());
    assert!(parsed.definition.stages[0].composition.is_none());
    assert!(parsed.definition.artifacts[0].storage.is_none());
    assert_eq!(parsed.value, source);
}

#[test]
fn resubmission_cannot_fall_back_to_an_earlier_approval() {
    let mut source = composed_plan_snapshot();
    let mut revise = source["stages"][1].clone();
    revise["id"] = json!("revise");
    revise["composition"]["onUnmet"] = json!({"stage":"implement", "approval":"none"});
    source["stages"][0]["composition"]["onPass"] = json!({"stage":"revise", "approval":"none"});
    source["stages"].as_array_mut().unwrap().push(revise);
    let error = snapshot::validate(&source, "reviewed-change").unwrap_err();
    assert!(error
        .to_string()
        .contains("approved:plan can be reached without approval"));
}

#[test]
fn composed_snapshot_accepts_only_text_or_builtin_guidance() {
    let mut value = composed_plan_snapshot();
    let guidance = |value: &mut Value, list| value["stages"][1]["composition"]["guidance"] = list;
    guidance(
        &mut value,
        json!([{"text":"Review this plan."}, "budgetInPrompt", "review", {"when":"firstTurn","text":"Start."}, {"when":"lastTurn","text":"Verify."}, {"when":"hasHistory","text":"Review."}]),
    );
    let parsed = snapshot::validate(&value, "reviewed-change").unwrap();
    assert_eq!(parsed.value, value);
    for invalid in [
        json!(["not-registered"]),
        json!([{"when":"grantAuto","text":"Verify."}]),
        json!([{"when":null,"text":"Verify."}]),
        json!([{"text":"", "permission":"agent"}]),
        json!([{"text":" "}]),
        json!([{"text":"界".repeat(3000)}, {"text":"界".repeat(3000)}]),
        json!(["budgetInPrompt", "budgetInPrompt"]),
    ] {
        guidance(&mut value, invalid);
        assert!(snapshot::validate(&value, "reviewed-change").is_err());
    }
}

#[test]
fn composed_v7_contract_is_stricter_for_incoming_than_frozen_snapshots() {
    use sha2::{Digest, Sha256};

    let fx = super::tests::fixture();
    let mut both = composed_plan_snapshot();
    both["stages"][1]["loop"] = json!(true);
    let mut manual_cycle = composed_plan_snapshot();
    manual_cycle["stages"][0]["composition"]["onPass"] =
        json!({"stage":"draft", "approval":"none"});
    let mut mixed_cycle = composed_plan_snapshot();
    mixed_cycle["stages"][0]["exit"] = json!([{"kind":"approve", "artifact":"plan"}]);
    mixed_cycle["stages"][0]["composition"]["output"]["artifact"] = json!("plan");
    mixed_cycle["stages"][0]["composition"]["onUnmet"] =
        json!({"stage":"draft", "approval":"none"});
    let mut text_context = composed_plan_snapshot();
    text_context["stages"][1]["onEnter"] = json!([{"kind":"text", "text":"A frozen note."}]);

    for (value, message) in [
        (both, "loop: cannot combine with composition.onUnmet"),
        (manual_cycle, "cycle"),
        (mixed_cycle, "cycle"),
        (text_context, "onEnter[0]: expected a working artifact"),
    ] {
        let error = snapshot::validate(&value, "reviewed-change").unwrap_err();
        assert!(error.to_string().contains(message), "{error}");
        let json = serde_json::to_string(&value).unwrap();
        let hash = hex::encode(Sha256::digest(json.as_bytes()));
        fx.db
            .conn()
            .execute(
                "INSERT INTO mode_snapshots (hash, json, created_at) VALUES (?1, ?2, 0)",
                [&hash, &json],
            )
            .unwrap();
        let frozen = snapshot::require(fx.db.conn(), &hash).unwrap();
        assert_eq!(frozen.value, value);
    }
}

#[test]
fn composed_snapshot_rejects_mixed_author_and_normalized_constraints() {
    let mut value = composed_plan_snapshot();
    value["stages"][1]["gates"] = json!([{"require":"plan"}]);
    let err = snapshot::validate(&value, "reviewed-change").unwrap_err();
    assert!(
        err.to_string().contains("stages.draft.gates: unknown key"),
        "{err}"
    );
}

#[path = "composition_graph_tests.rs"]
mod composition_graph_tests;
