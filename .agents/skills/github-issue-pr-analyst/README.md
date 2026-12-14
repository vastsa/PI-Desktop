# GitHub Issue & PR Analyst v1.0.0

这是一个**独立的 GitHub Issue / Pull Request 维护 Skill**，与 `Code Requirement Analyst` 分开安装、分开调用。

## 职责范围

- Issue：快速理解、分类、优先级、描述充分度、Feature 评估、Bug 调查、重复/关联检测、维护者回复草稿。
- PR：实际改动理解、Diff Review、重复 PR 检测、风险评估、合并准备度建议。
- 批量维护：最近 N 个 Issue/PR 筛选、聚类、排序和处理建议。

**不包含**通用代码需求澄清、独立需求规格设计、面向新需求的系统性代码分析或代码实现。必要的代码读取仅用于核实 Issue/PR 本身，例如验证 Bug 根因、审查 Diff、确认修复是否进入当前分支。

## 与 Code Requirement Analyst 的关系

| Skill | 负责什么 | 不负责什么 |
|---|---|---|
| Code Requirement Analyst | 代码现状调查、需求理解、歧义澄清、需求规格和验收标准 | GitHub Issue/PR 日常维护流程 |
| GitHub Issue & PR Analyst | Issue 分诊/维护、Bug 与 PR 审查、重复检测、批量维护 | 通用需求分析和新功能需求规格设计 |

二者是并列 Skill。此 Skill 不会自动调用或合并 Code Requirement Analyst。

## 安装

将 `github-issue-pr-analyst/` 文件夹安装到宿主应用支持的 Skills 目录。安装路径取决于具体宿主。不要将本目录合并进 Code Requirement Analyst 的目录。

默认仓库为 `vastsa/PI-Desktop`，可在请求中指定其他 `owner/repo`。

## 常用指令

### 最近 10 个 Issue

```text
分析 vastsa/PI-Desktop 最近 10 个仍开放的 Issue。
先复述每个 Issue 想解决什么，再判断类型、优先级和描述充分度。
Bug 优先，Feature 先做初步判断，不要全部深挖。
识别重复和关联项，给出维护者处理建议、现有标签建议和回复草稿。
不要实际发评论或修改标签。
```

### 单个 Feature Issue 初步分析

```text
初步分析 vastsa/PI-Desktop#2813。
用自己的话复述作者真正想解决的问题，判断描述是否足够清楚、范围和边界是否明确，
检查是否有相似 Issue/PR，给出维护者下一步建议。
不要生成完整实现方案，不要修改 GitHub。
```

### 单个 Bug 深度调查

```text
深度调查 vastsa/PI-Desktop#2807。
检查当前代码、复现证据、关联 PR 和当前分支是否已有修复。
区分作者判断、已验证事实和候选根因；复杂时拆分独立调查任务。
给出根因/假设、影响、验证方法和维护者回复草稿，不要提交评论。
```

### 最近 PR Review

```text
检查 vastsa/PI-Desktop 最近 10 个开放 PR。
先概述每个 PR 实际做了什么，再挑出高风险项阅读 Diff。
检查关联 Issue、是否与其他 open/closed/merged PR 重复、测试充分性和合并风险。
给出 Review 建议，不要提交 Review 或合并。
```

### 单个 PR Review

```text
Review vastsa/PI-Desktop#NNNN。
先读取完整文件列表和实际 Diff，再核对关联 Issue、当前 base、相关测试和既有 PR。
只报告有证据支撑且可定位的问题，按严重度排序；同时检查重复或功能重叠。
不要提交 GitHub Review。
```

## 重要限制

- GitHub 状态会变化；每次都要实时读取 Issue、PR、评论、标签和 Diff。
- 搜索结果不等于完整重复检测；需要覆盖 open/closed/merged 候选，必要时检查合入提交。
- 复杂 Bug 的子代理取决于宿主是否提供真实委派工具；否则顺序调查。
- 所有 GitHub 写操作均须逐项获得用户明确确认。

## 目录

- `SKILL.md`：职责边界、路由、评分、权限规则。
- `workflows/issue/`：Issue 阅读、分类、Feature 评估、Bug 调查、重复检测和回复草稿。
- `workflows/pr/`：PR 理解、Diff Review、重复检测和风险评估。
- `workflows/batch/`：批量 Issue/PR 和关联聚类。
- `workflows/agents/`：复杂 Bug 专项调查任务说明。
- `references/`：评分标准、检索策略、PI-Desktop 背景与报告模板。
- `evals/`：历史 Issue/PR 行为评测样例。
- `scripts/validate_skill.py`：结构校验。
