# PR risk and merge readiness

从以下方面评估风险：行为正确性、架构边界、状态/数据迁移、安全、平台、性能、资源生命周期、兼容性、发布回滚和测试覆盖。

用风险矩阵记录：风险、发生可能性、影响、证据、缓解方式和所需验证。区分已观察缺陷和合理但尚未证实的风险。

Before recommending readiness, report three independent judgments:

1. **Evidence:** Compare the same scenario on base and head, with revisions and sources. Separate author claims, inspected behavior and reruns. For fixes, explain why the diff removes the cause. Masking a symptom while the failure persists requires `NEEDS_CHANGES_CANDIDATE`.
2. **Risk:** Identify affected users and data, reversibility and rollback limits. Require compatibility evidence for material migration risks.
3. **Eligibility:** Read current target repository policy (including `AGENTS.md` where applicable). Check draft status, change type, applicable contributor permissions and base freshness. Association badges alone do not establish write access. Report confirmed policy exclusions as ineligible, separately from code defects.

For each required validation stage, match the tested candidate and base SHAs to the current head and target. Distinguish task validation from integration validation: verify merge candidate provenance or documented executable-tree equivalence against the relevant base, not just a green head check. Recheck affected evidence after either revision changes. Missing or stale required proof means `NEEDS_EVIDENCE` unless a definite blocker already applies. Reserve `READY_CANDIDATE` for verified eligibility with all applicable gates satisfied.

合并准备度建议：
- `READY_CANDIDATE`：未发现阻断项，证据和测试满足仓库约定；
- `NEEDS_CHANGES_CANDIDATE`：存在可复核问题；
- `NEEDS_EVIDENCE`：关键 Diff/测试/环境证据缺失；
- `DUPLICATE_OR_SUPERSEDED_CANDIDATE`：疑似重复或已被实现，仍需维护者确认。

CI 绿不等于可无条件合并；没有可信触发条件的纯假设也不应被夸大成阻断项。所有结论只是建议，不触发实际合并或 Review 操作。
