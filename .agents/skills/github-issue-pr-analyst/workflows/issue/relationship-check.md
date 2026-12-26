# Issue relationship and duplicate check

搜索 open 与 closed Issues，并检查 open、closed、merged PR。按问题描述、预期行为、约束、涉及模块/符号、测试和状态比较。

关系分类：
- `DUPLICATE`：同一用户问题、实质相同的期望结果；通常只需一个主记录。
- `OVERLAPPING`：范围有实质交叉，但仍有独立需求。
- `UPSTREAM_DOWNSTREAM`：依赖、前置或后续事项。
- `COMPLEMENTARY`：相邻能力，可并存。
- `ALREADY_IMPLEMENTED`：相关结果可能已实现；确认当前 base 是否包含变更后再下结论。
- `FALSE_POSITIVE`：只是关键词相似。
- `UNCERTAIN`：证据不足。

输出候选链接、相同点、差异点、状态、证据、置信度和建议动作。不得只凭标题关闭 Issue；不得把 closed-unmerged PR 当作已实现。

## Historical decisions

Separate the relationship from the disposition. Verify delivery on the current base; for a duplicate, link the canonical request and compare outcomes and constraints. Closure alone proves neither. For a refusal, cite the maintainer's rationale and check whether its premise still holds. If it changed, recommend renewed discussion; if unchanged, explain its relevance. If the rationale or current constraint is unknown, report uncertainty instead of inferring a permanent policy.
