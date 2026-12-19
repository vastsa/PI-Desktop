//! Normalized wire fixtures assembled independently of the YAML compiler.

use serde_json::{json, Value};

use super::snapshot;

fn stage(id: &str, gates: Value, on_pass: Value) -> Value {
    json!({
        "id": id, "permission": "contract", "prompt": "Work on the selected stage.",
        "loop": false, "onEnter": [], "onCompaction": [], "exit": gates,
        "composition": {
            "inputs": [], "output": {"artifacts": [], "history": false, "reply": true},
            "guidance": [], "roundReplyFallback": true, "onPass": on_pass
        }
    })
}

fn target(id: &str) -> Value {
    json!({"stage": id, "approval": "none"})
}

fn graph(stages: Vec<Value>) -> Value {
    json!({
        "version": 2, "id": "ordered-review", "source": "user", "permission": "contract",
        "budget": {"maxTurns": null, "maxTokens": null},
        "composition": {"entry": stages[0]["id"], "rulesVersion": 2, "objective": true,
                        "ui": {"icon": "workflow", "overlays": []}},
        "artifacts": [
            {"id": "plan", "path": "artifacts/{{run.id}}/plan/{{artifact.revision}}.md", "storage": "snapshot"},
            {"id": "notes", "path": "artifacts/{{run.id}}/notes.md"}
        ],
        "stages": stages
    })
}

fn validates(value: &Value) -> snapshot::Snapshot {
    snapshot::validate(value, "ordered-review").unwrap()
}

fn rejects(value: &Value, reason: &str) {
    let error = snapshot::validate(value, "ordered-review").unwrap_err();
    assert!(
        error.to_string().contains(reason),
        "{error}; wanted {reason}"
    );
}

fn checks() -> Value {
    json!([{"kind":"check", "name":"artifact:nonempty", "artifact":"notes"}])
}

fn draft(on_pass: Value) -> Value {
    let mut stage = stage(
        "draft",
        json!([
            {"kind":"check", "name":"artifact:nonempty", "artifact":"notes"},
            {"kind":"approve", "artifact":"plan"}
        ]),
        on_pass,
    );
    stage["composition"]["output"]["artifacts"] = json!(["notes", "plan"]);
    stage["composition"]["gateIds"] = json!(["format", "sign-off"]);
    stage
}

#[test]
fn named_edges_are_ordered_and_shadow_an_aggregate_destination() {
    let mut draft = draft(target("shadowed"));
    let fix = stage("fixFormat", json!([]), json!("finish"));
    let safe = stage("review", json!([]), json!("finish"));
    draft["composition"]["passById"] = json!({"format": target("review")});
    draft["composition"]["unmetById"] = json!({"format": target("fixFormat")});
    let shadowed = stage("shadowed", json!([]), json!("finish"));
    rejects(
        &graph(vec![draft.clone(), fix.clone(), safe.clone(), shadowed]),
        "unreachable",
    );

    draft["composition"]["onPass"] = json!("finish");
    let parsed = validates(&graph(vec![draft, fix, safe]));
    assert!(super::super::composition_snapshot::has_stage_transition(
        &parsed.definition
    ));
    assert!(parsed.definition.stage("fixFormat").is_some());
}

#[test]
fn only_an_executed_approval_can_bind_an_approved_input_or_objective() {
    let mut draft = draft(json!("finish"));
    let mut work = stage("work", json!([]), json!("finish"));
    work["composition"]["inputs"] = json!(["approved:plan", "artifact:notes"]);
    draft["composition"]["passById"] = json!({"format": target("work")});
    rejects(
        &graph(vec![draft.clone(), work.clone()]),
        "inputs: approved:plan can be reached without approval",
    );

    work["composition"]["inputs"] = json!(["objective", "artifact:notes"]);
    work["composition"]["objective"] = json!("approved:plan");
    rejects(
        &graph(vec![draft.clone(), work.clone()]),
        "objective: approved:plan can be reached without approval",
    );

    draft["composition"]["passById"] = json!({"sign-off": {"stage":"work", "approval":"manual"}});
    validates(&graph(vec![draft.clone(), work.clone()]));
    draft["composition"]["unmetById"] = json!({"format": target("work")});
    rejects(
        &graph(vec![draft.clone(), work.clone()]),
        "objective: approved:plan can be reached without approval",
    );
    draft["composition"]["unmetById"] = json!({"sign-off": target("work")});
    rejects(
        &graph(vec![draft, work]),
        "objective: approved:plan can be reached without approval",
    );
}

#[test]
fn a_failed_gate_without_an_id_route_still_reaches_the_approval() {
    let mut draft = draft(json!("finish"));
    let mut work = stage("work", json!([]), json!("finish"));
    work["composition"]["inputs"] = json!(["approved:plan"]);
    draft["composition"]["passById"] = json!({"format": "finish", "sign-off": target("work")});
    // The only route to work is after a failed check followed by approval.
    validates(&graph(vec![draft, work]));
}

#[test]
fn resubmitting_invalidates_prior_approval_but_does_not_rebind_a_self_loop_objective() {
    let mut first = draft(target("revise"));
    let mut revise = draft(target("work"));
    revise["id"] = json!("revise");
    revise["composition"]["unmetById"] = json!({"format": target("work")});
    let mut work = stage("work", json!([]), json!("finish"));
    work["composition"]["objective"] = json!("approved:plan");
    rejects(
        &graph(vec![first.clone(), revise, work.clone()]),
        "approved:plan can be reached without approval",
    );

    first["composition"]["onPass"] = target("work");
    work["exit"] = checks();
    work["composition"]["output"]["artifacts"] = json!(["plan"]);
    work["composition"]["onUnmet"] = target("work");
    validates(&graph(vec![first.clone(), work.clone()]));
    work["composition"]["inputs"] = json!(["approved:plan"]);
    rejects(
        &graph(vec![first, work]),
        "inputs: approved:plan can be reached without approval",
    );
}

#[test]
fn cycles_need_a_reachable_normal_exit_not_merely_a_wait() {
    let mut work = stage("work", checks(), target("fixFormat"));
    let mut fix = stage("fixFormat", checks(), target("work"));
    fix["composition"]["gateIds"] = json!(["format"]);
    fix["composition"]["unmetById"] = json!({"format": "wait"});
    work["composition"]["unmetWait"] = json!(true);
    rejects(
        &graph(vec![work.clone(), fix.clone()]),
        "cycle without a reachable normal exit",
    );

    fix["composition"]["unmetById"]["format"] = json!("finish");
    validates(&graph(vec![work.clone(), fix]));
    work["composition"]["onPass"] = target("work");
    work["composition"]
        .as_object_mut()
        .unwrap()
        .remove("unmetWait");
    validates(&graph(vec![work])); // Missing aggregate failure route ends unsuccessfully.
}

#[test]
fn mixed_gate_results_end_without_using_either_aggregate_route() {
    let mut work = stage("work", checks(), target("work"));
    work["exit"]
        .as_array_mut()
        .unwrap()
        .push(json!({"kind":"require", "artifact":"notes", "onFail":{"retries":0}}));
    work["composition"]["unmetWait"] = json!(true);
    validates(&graph(vec![work])); // Mixed is an exit, although it is not a success.
}

#[test]
fn normalized_metadata_cannot_smuggle_in_old_behavior_or_ungated_routes() {
    let mut value = graph(vec![draft(json!("finish"))]);
    value["stages"][0]["composition"]["budget"] = json!({"maxTurns": 2, "maxTokens": 10});
    value["stages"][0]["composition"]["guidance"] = json!([
        {"when":"firstStageTurn", "text":"Begin."}, {"when":"lastStageTurn", "text":"Finish."},
        {"when":"afterOnPass", "text":"Passed."}, {"when":"afterOnUnmet", "text":"Retry."}
    ]);
    value["stages"][0]["composition"]["objective"] = json!({"text":"Inspect this."});
    validates(&value);

    for (pointer, replacement, reason) in [
        ("/composition/rulesVersion", json!(3), "rulesVersion"),
        ("/stages/0/loop", json!(true), "loop"),
        (
            "/stages/0/onEnter",
            json!([{"kind":"artifact", "artifact":"notes"}]),
            "injection",
        ),
        (
            "/stages/0/composition/gateIds",
            json!(["format"]),
            "gateIds",
        ),
        (
            "/stages/0/composition/gateIds",
            json!(["format", "format"]),
            "gateIds",
        ),
        (
            "/stages/0/composition/gateIds",
            json!(["format", "stage"]),
            "gateIds",
        ),
        (
            "/stages/0/composition/objective",
            json!("artifact:plan"),
            "objective",
        ),
        (
            "/stages/0/composition/budget/maxTurns",
            json!(0),
            "budget.maxTurns",
        ),
    ] {
        let mut malformed = value.clone();
        *malformed.pointer_mut(pointer).unwrap() = replacement;
        rejects(&malformed, reason);
    }
    let mut malformed = value.clone();
    malformed["stages"][0]["composition"]["output"]["artifact"] = json!("notes");
    rejects(&malformed, "output");
    let mut malformed = value.clone();
    malformed["stages"][0]["composition"]["passById"] = json!({"missing": "finish"});
    rejects(&malformed, "unknown gate");
    malformed["stages"][0]["composition"]["passById"] = json!({"format": "wait"});
    rejects(&malformed, "wait");
    let mut malformed = value;
    malformed["stages"][0]["exit"][0]["id"] = json!("format");
    rejects(&malformed, "id: unknown key");
    let mut ungated = stage("work", json!([]), json!("finish"));
    ungated["composition"]["unmetWait"] = json!(true);
    rejects(&graph(vec![ungated]), "conflicting transition");
}

#[test]
fn missing_submission_affects_approval_but_not_evaluated_reachability() {
    let mut start = stage("start", checks(), json!("finish"));
    let rework = stage("rework", json!([]), json!("finish"));
    start["composition"]["gateIds"] = json!(["format"]);
    start["composition"]["passById"] = json!({"format":"finish"});
    start["composition"]["unmetById"] = json!({"format":"finish"});
    start["composition"]["onUnmet"] = target("rework");
    // Submitted gate outcomes always take per-ID branches.
    rejects(&graph(vec![start, rework]), "unreachable from entry");

    let mut draft = draft(target("work"));
    let mut work = stage("work", json!([]), json!("finish"));
    work["composition"]["inputs"] = json!(["approved:plan"]);
    draft["composition"]["unmetById"] = json!({"format":"finish", "sign-off":"finish"});
    draft["composition"]["onUnmet"] = target("work");
    rejects(
        &graph(vec![draft, work]),
        "approved:plan can be reached without approval",
    );
}

#[test]
fn root_binding_is_available_without_a_stage_objective() {
    let mut work = stage("work", json!([]), json!("finish"));
    work["composition"]["inputs"] = json!(["objective"]);
    let mut value = graph(vec![work]);
    validates(&value);

    value["stages"][0]["composition"]["objective"] = json!("approved:plan");
    rejects(
        &value,
        "objective: approved:plan can be reached without approval",
    );
    value["stages"][0]["composition"]["objective"] = json!("fromRequest");
    validates(&value);
    value["composition"]["objective"] = json!(false);
    rejects(&value, "inputs: invalid source or missing binding");
}

#[test]
fn frozen_ordered_snapshot_round_trips_without_reinterpreting_its_shape() {
    let fx = super::super::tests::fixture();
    let parsed = validates(&graph(vec![stage("work", json!([]), json!("finish"))]));
    snapshot::store(fx.db.conn(), &parsed).unwrap();
    let loaded = snapshot::require(fx.db.conn(), &parsed.hash).unwrap();
    assert_eq!(loaded.value, parsed.value);
    assert_eq!(
        loaded.definition.composition.unwrap().rules_version,
        Some(2)
    );
    assert_eq!(
        loaded.definition.stages[0]
            .composition
            .as_ref()
            .unwrap()
            .output
            .reply,
        Some(true)
    );
}

#[test]
fn omitting_an_ungated_output_is_not_a_normal_cycle_exit() {
    let mut work = stage("work", json!([]), target("work"));
    work["composition"]["output"]["artifacts"] = json!(["notes"]);
    rejects(&graph(vec![work]), "cycle without a reachable normal exit");
}
