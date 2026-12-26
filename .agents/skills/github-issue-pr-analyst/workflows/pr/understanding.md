# Pull Request understanding

必须查看实际 PR 内容，不得只根据标题/描述总结。

检查：PR 元数据、base/head、Draft 状态、提交、完整变更文件列表、Diff/patch、关联 Issue、评论、review threads、checks/CI、合并状态。

报告：
1. PR 想解决什么；
2. 实际实现了什么，按行为/模块分组；
3. 关键设计选择和行为变化；
4. 修改文件及影响的接口/状态/生命周期；
5. 新增/修改测试；区分作者声称通过与独立验证；
6. 是否有超出目标的无关改动；
7. 与关联 Issue 的对齐情况；
8. 是否有相似 PR，以及是否已在当前 base 落地。

大 PR 需明确未检查文件/patch。Patch 不完整时不得声称完成全量 Review。获取单文件 patch 时，只能使用该 PR 文件列表返回的精确路径。
