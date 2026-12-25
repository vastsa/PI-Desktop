# Issue triage

## 获取数据

- 确认仓库、Issue 编号和用户要求的时间/状态范围。
- 读取正文、作者、标签、状态、创建/更新时间、评论数和关联项。
- 单个 Issue 通常读取评论；批量任务仅在评论可能改变意图/状态时继续读取。
- 搜索相似 Issue 与相关 PR 时同时考虑 open、closed、merged。
- 记录本次检索覆盖范围；数据不完整或分页中断时披露。

## 分诊步骤

1. 判断类型和用户影响。
2. 复述真实意图，保留明确约束和非目标。
3. 独立给出 Priority `P0-P4` 与 Analyzability `S0-S3`。
4. Bug 补充：实际/预期、复现、频率、版本、平台、影响面、绕过方案、数据/安全风险、回归线索。
5. Feature 补充：用户问题、预期收益、范围、非目标、依赖、替代方案和可验证性。
6. 查看可能重复/关联的 Issue、PR 和已合入实现。
   For closed matches, apply [historical decisions](relationship-check.md#historical-decisions). For prior exchanges, resolve follow-up below before choosing an action.
7. 推荐一个最合适的下一步：`INVESTIGATE`、`REQUEST_MINIMUM_INFO`、`DISCUSS_SCOPE`、`LINK_RELATED`、`DUPLICATE_CANDIDATE`、`DEFER`、`NOT_PLANNED_CANDIDATE`、`CLOSE_AS_COMPLETED_CANDIDATE`、`NO_ACTION`。

不要将建议动作直接执行为 GitHub 写操作。

## Follow-up

Separate follow-up from priority and analyzability. Match the last substantive request to subsequent answers by author and time, including edits. Report what is settled, what remains and who acts next. Bot reminders, timestamps and label changes alone are not reporter replies. Flag conflicting labels; use `UNKNOWN` if missing history prevents a conclusion.

Use a report-only state, never a label change: `NEW` before triage, `WAITING_REPORTER` for remaining reporter facts, `WAITING_MAINTAINER` for a decision, `NEEDS_REASSESSMENT` for unreviewed new evidence, `READY_FOR_INVESTIGATION` once sufficient, or `RESOLVED_CANDIDATE` for a likely resolution needing confirmation. After assessing a reply, update the state and request only remaining material facts.
