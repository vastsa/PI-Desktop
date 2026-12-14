# PR risk and merge readiness

从以下方面评估风险：行为正确性、架构边界、状态/数据迁移、安全、平台、性能、资源生命周期、兼容性、发布回滚和测试覆盖。

用风险矩阵记录：风险、发生可能性、影响、证据、缓解方式和所需验证。区分已观察缺陷和合理但尚未证实的风险。

合并准备度建议：
- `READY_CANDIDATE`：未发现阻断项，证据和测试满足仓库约定；
- `NEEDS_CHANGES_CANDIDATE`：存在可复核问题；
- `NEEDS_EVIDENCE`：关键 Diff/测试/环境证据缺失；
- `DUPLICATE_OR_SUPERSEDED_CANDIDATE`：疑似重复或已被实现，仍需维护者确认。

CI 绿不等于可无条件合并；没有可信触发条件的纯假设也不应被夸大成阻断项。所有结论只是建议，不触发实际合并或 Review 操作。
