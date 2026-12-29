use super::*;

fn no_grants() -> HashMap<String, Vec<String>> {
    HashMap::new()
}

#[test]
fn expert_and_expert_mcp_are_desktop_dispatched() {
    assert!(crate::tools::is_desktop_dispatched("expert_acme_rust_lint"));
    assert!(crate::tools::is_desktop_dispatched("expert_mcp_srv_query"));
    assert!(crate::tools::is_desktop_dispatched("plugin_demo_run"));
    assert!(crate::tools::is_desktop_dispatched("mcp_srv_query"));
    assert!(!crate::tools::is_desktop_dispatched("Read"));
}

#[test]
fn expert_private_tools_honor_declared_risk_and_default_to_medium() {
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("expert_acme_rust_lint", Some("low")),
        Risk::Low
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("expert_acme_rust_lint", Some("medium")),
        Risk::Medium
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("expert_acme_rust_lint", Some("high")),
        Risk::High
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("expert_acme_rust_lint", None),
        Risk::Medium
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("expert_acme_rust_lint", Some("bogus")),
        Risk::Medium
    ));
}

#[test]
fn expert_mcp_tools_ignore_declared_risk_and_stay_medium() {
    for declared in [
        None,
        Some("low"),
        Some("medium"),
        Some("high"),
        Some("invalid"),
    ] {
        assert!(
            matches!(
                PermissionManager::tool_risk_with_declared("expert_mcp_srv_query", declared),
                Risk::Medium
            ),
            "expert_mcp_ tool with declared {declared:?} must remain medium"
        );
    }
    let pm = PermissionManager::default();
    for mode in ["ask", "accept-edits"] {
        let decision = pm.evaluate_auto_with_permission_mode_and_risk(PermissionEvaluationParams {
            session_id: "s",
            tool_name: "expert_mcp_srv_query",
            mode: "agent",
            permission_mode: mode,
            session_grants: &no_grants(),
            declared_risk: Some("low"),
            requires_external_path_permission: false,
            plan_safe_actions: None,
        });
        assert!(
            decision.is_none(),
            "expert_mcp_ must prompt under {mode} even when self-declaring low risk"
        );
    }
    let auto = pm.evaluate_auto_with_permission_mode(
        "s",
        "expert_mcp_srv_query",
        "agent",
        "auto",
        &no_grants(),
    );
    assert_eq!(auto, Some(PermissionDecision::AllowOnce));
}

#[test]
fn contract_mode_handles_expert_and_expert_mcp_distinctly() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert(
        "s".to_string(),
        vec![
            "expert_acme_rust_lint".to_string(),
            "expert_mcp_srv_query".to_string(),
        ],
    );
    let safe = vec!["inspect".to_string()];

    for contract in ["plan", "goal"] {
        // Without plan_safe_actions, expert_ is denied even with auto + grant.
        assert_eq!(
            pm.evaluate_auto_with_permission_mode_and_risk(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "expert_acme_rust_lint",
                mode: contract,
                permission_mode: "auto",
                session_grants: &grants,
                declared_risk: Some("low"),
                requires_external_path_permission: false,
                plan_safe_actions: None,
            }),
            Some(PermissionDecision::Deny),
            "expert_ without plan_safe_actions must be denied in {contract}"
        );
        // With non-empty plan_safe_actions, expert_ is admitted.
        assert_eq!(
            pm.evaluate_auto_with_permission_mode_and_risk(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "expert_acme_rust_lint",
                mode: contract,
                permission_mode: "ask",
                session_grants: &no_grants(),
                declared_risk: Some("low"),
                requires_external_path_permission: false,
                plan_safe_actions: Some(&safe),
            }),
            Some(PermissionDecision::AllowOnce),
            "expert_ with plan_safe_actions should be admitted in {contract}"
        );
        // expert_mcp_ is ALWAYS hard-denied in contract mode even with plan_safe_actions.
        assert_eq!(
            pm.evaluate_auto_with_permission_mode_and_risk(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "expert_mcp_srv_query",
                mode: contract,
                permission_mode: "auto",
                session_grants: &grants,
                declared_risk: Some("low"),
                requires_external_path_permission: false,
                plan_safe_actions: Some(&safe),
            }),
            Some(PermissionDecision::Deny),
            "expert_mcp_ must ALWAYS be denied in {contract}"
        );
    }
}

#[test]
fn expert_approval_reasons_and_contract_denial_codes_are_distinct() {
    assert_eq!(
        PermissionManager::approval_reason("expert_mcp_srv_query", false),
        "Expert private MCP tool requires approval"
    );
    assert_eq!(
        PermissionManager::approval_reason("expert_acme_rust_lint", false),
        "Expert private tool requires approval"
    );
    assert_eq!(
        PermissionManager::approval_reason("mcp_srv_query", false),
        "MCP server tool requires approval"
    );
    assert_eq!(
        PermissionManager::approval_reason("plugin_demo_run", false),
        "Plugin-provided tool requires approval"
    );
    assert_eq!(
        PermissionManager::contract_denial_code("expert_acme_rust_lint"),
        "PLUGIN_DISABLED_IN_PLAN"
    );
    assert_eq!(
        PermissionManager::contract_denial_code("expert_mcp_srv_query"),
        "PLUGIN_DISABLED_IN_PLAN"
    );
}
