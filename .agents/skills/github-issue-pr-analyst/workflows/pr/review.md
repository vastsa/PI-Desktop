# Pull Request code review

先理解 PR 目标，再审查实际 Diff 与当前 base。关注真实缺陷，不以风格偏好替代问题。

重点检查：正确性、状态迁移、异步竞态、取消/清理、边界输入、错误处理、重试、权限/隐私、安全边界、资源/内存生命周期、跨平台、协议/API 兼容、迁移、可访问性、本地化和测试用户路径。

每条 finding 必须包含：
- 严重度：`BLOCKER` / `HIGH` / `MEDIUM` / `LOW`；
- 精确文件和行号/patch 位置（只用实际可见位置）；
- 触发条件；
- 具体后果；
- 推荐修正方向；
- 证据和置信度。

区分 `Finding`、`Question` 和 `Optional suggestion`。没有发现时写“在已检查范围内未发现可操作的问题”，不要写“绝对没有 Bug”。不要自行提交 GitHub Review。
