# GitHub retrieval checklist

每次使用前先明确 `owner/repo`、Issue/PR number、state、sort 和结果上限。

## Issue

- Fetch 单条完整 Issue，读取 body、labels、state、timestamps、author、comments。
- “最近”要记录排序口径（updated 或 created）和状态过滤。
- 排除 `pull_request` 类型记录，避免把 PR 混入 Issue 计数。
- 需要重复检测时查 open/closed Issue 和 open/closed/merged PR。

## PR

- Fetch PR 元数据、base/head SHA、提交、changed file count、checks/reviews。
- 先取完整 changed file list，再使用精确路径取 patch。
- 记录 patch 不可用、截断或文件未检查的情况。
- 检查 linked Issues、其他 PR 和当前 base 是否包含候选修复。

## 搜索质量

- 至少用问题描述、同义表达、模块/符号和相关 Issue/PR 编号等不同线索检索。
- 标题命中只是候选；强结论需要读取正文、评论、Diff 或当前代码。
- “没有重复”只能在描述实际搜索覆盖范围后表达。

## 工具降级

优先使用连接的 GitHub 工具/API。若不可用，可使用网页公开信息；若需要完整 patch/受限数据而当前环境拿不到，应报告限制，不得猜测。
