# Batch recent Issue maintenance

1. 明确仓库、状态和排序范围。未指定时取最近更新的 10 个开放 Issue；“最近创建”按创建时间。
2. 排除 PR 记录，逐项读取 Issue 正文、标签、状态和时间；仅在需要时读取评论。
3. 首轮只做摘要和分诊，不逐个深读源码。
4. 表格至少包括：编号/标题、类型、意图复述、Priority、S0-S3、信息缺口、重复/关联、推荐动作。
5. 排序：安全/数据丢失/严重崩溃，其次高影响 Bug，再到其他 Bug，然后 Feature/Enhancement，最后 Question/小修饰。
6. 识别批次内相互重复、重叠和上下游关系。
7. 只选择少数高价值事项深挖，并说明选择理由。严重 Bug 即使描述差也先进行必要检查。
8. 回复草稿、标签建议与实际写操作分开；不发布、不改标签。

批量分析不是每个 Issue 的根因分析。对范围外或无法获取的记录明确说明。

Within the original filter, apply [follow-up](../issue/triage.md#follow-up) to pending threads. Flag new substantive replies for reassessment; include the next actor and remaining gap without expanding the batch or changing labels.
