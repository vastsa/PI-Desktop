---
title: 组合模式 YAML 编写指南
description: 编写、校验与迁移 PI-Desktop 组合模式配置。
---

# 组合模式 YAML 编写指南

适用于支持组合模式的本地 PI-Desktop。[English](../../guide/mode-yaml-authoring.md)。旧预览版即使也写 `version: 3`，也不一定支持本页语法；请先确认实际运行的构建。

先记四条：**内置配方只读；需要正文就写 `output: reply`；需要自动重试就设预算和退出路径；实施要显式读 `approved:产物ID`，不能用普通文件或聊天同意代替审批。**

## 1. 新建、保存、试跑

1. 打开 **设置 → 模式 → 新建模式**，输入未使用的 ID，从空白、Agent、Plan 或 Goal 模板起步。不要使用 `agent`、`plan`、`goal`。只想调整新内置配方的提示词或预算，也应从模板创建自定义模式。
2. 粘贴完整 YAML，查看诊断。修改后可点 **模拟执行** 检查分支，但模拟不调用模型、工具，不读取真实产物，也不保存配置。诊断错误需修正后才能保存；引用文件读不到时先修复对应文件，不要用空内容覆盖。
3. 保存后到聊天输入框选择该模式，等切换确认再发送。已有会话可能绑定旧定义，修改后用新会话或重新选择模式验证。**运行开始后，阶段、预算规则和审批仍用冻结快照**；保存只影响后续使用新定义的任务。

最小配方：[下载只读核对](../../public/examples/modes/human-review.yaml)。用 ID `human-review` 创建，不改文件；`output: reply` 让报告可见，`next: finish` 是成功结束的简写。

```yaml
version: 3
id: human-review
label: 只读核对
ui: {icon: search, overlays: []}
entry: inspect
stages:
  inspect:
    permission: inspect
    prompt: 只核对用户指定材料，列出结论和来源，不修改文件。
    output: reply
    next: finish
```

手动放文件时，以设置页显示的根目录为准，通常是 `~/.pi/modes`。例如 `human-review/mode.yaml`；给模式引用的 `prompts/`、`agents/`、`templates/`、`skills/` 放在该模式目录。工作流产物在项目工作区或 Host 管理的快照中，不在配置目录。复制模式不会复制已运行任务、批准结果或工具授权。

## 2. 版本辨别与旧配置迁移

| 看到的文件 | 正确处理 |
|---|---|
| 数字 `version: 1`、`2` 或 `3` | 在此候选中都走同一套组合语法，编译为执行快照 v2。新文件推荐 `version: 3`。不要把旧预览版清单仅改版本号就投入使用。 |
| `version: '3'`、`null`、未知版本或无效 YAML | 不作为旧格式执行。`mode.yaml` 存在时优先处理它，错误不会回退到同目录 `mode.md`。 |
| 没有顶层 `version` 的官方 `mode.yaml`，或无 YAML 时的旧 `mode.md` | 走旧解析和运行机制。旧 YAML 用 `name`、`promptFile`、旧阶段语法，Markdown 提示词在正文。不能混写组合字段。 |
| 以前用官方格式覆盖了内置模式 | 合法旧覆盖默认继续有效，同一 ID 仍只有一个入口。迁移时比较并显式切换，不会自动改预算或提示词。无效的已选旧覆盖需修复，或显式改选随包定义。 |

**已有内置覆盖如何切换：** 设置 → 模式 → **比较**。保留旧版会确认当前文件，稍后只关本次提醒；选择使用内置版本并确认后，新任务才使用随包定义。例：旧 Goal 的 `maxTurns: 2` 保持 2；切换后新 Goal 为 20；恢复旧版后新 Goal 又为 2。期间运行不改额度，原文件也不改写。文件内容变化会重新提示；启用开关和选择来源是两件事。选择存放在 `.builtin-overrides/`，不写进 YAML。**新版带版本的同名文件不能覆盖任何内置 ID**，也不能借它创建第二个 Goal。

| 从旧配置迁移 | 新版写法或需要重新设计的地方 |
|---|---|
| `name`、按第一个阶段启动 | 用 `id` 和明确的 `entry`。建议模式、阶段、产物 ID 都用 `lower-kebab-case`。 |
| 旧 `permission: agent/contract` | 每个阶段明确 `work/inspect`。核对实际工具选择，不能把旧 `contract` 机械等同于新版只读。 |
| `loop`、`repeat`、旧 `next` | 用 `next.onPass/onUnmet/onInterrupt` 表达完成、补做、暂停。成功的单跳可简写。想循环必须留可达正常出口，另设有限额度。 |
| `exit` 中旧 `ask`、`run`、`require` | 不支持直接复制旧命令或通用问答门槛。用 `gates` 的 `require` / 注册检查 / `approve`；提需求问题用模型的 `asktool`，审批用快照。 |
| 旧 `on.enter`、`on.compaction` 或预览版 `context` | 改用 `inputs` 显式读原请求、目标、交接或产物。不等价于“每次压缩后注入”。 |
| 旧 `requiredHeadings`、旧产物路径 | 改成 `headings`，优先让编译器分配路径。需要审批就改用 `snapshot`；已有普通文件不会自动变成已审批版本。 |

清单 `version`、执行快照版本和 SQLite **Schema 42** 是三件事。换配方不是数据库迁移。测试升级前备份完整配置档；旧 Host 不会自动降级打开新版数据库。详见[数据库迁移与回退](../../spec/03-runtime/04-data-storage.md#schema-v37-to-v42-history)。

## 3. 字段速查

| 位置 | 写法与默认值 | 注意事项 |
|---|---|---|
| 顶层必填 | `version`、`id`、`ui.icon`、`entry`、`stages` | ID 1–40 位，首位小写英文字母，其后小写字母、数字、短横线。阶段另外允许 camelCase，但引用要和声明写法一致，`writePlan` 与 `write-plan` 不可同时定义。 |
| 顶层可选 | `label`、`description`、`objective`、`budget`、`artifacts`、`prompts`、`returnTo` | 显示名可用中文。`returnTo` 默认 `agent`，只影响后续输入选择，不启动目标模式。 |
| `ui` | `icon`: `terminal`、`clipboard`、`target`、`search`、`workflow`；`overlays`: `goal`、`todo`、`background` | 省略 `overlays` 默认待办和后台任务；`[]` 隐藏三种浮层。仅改变显示，不授予权限或自动续轮，也不隐藏独立的审批和 Start。 |
| `stages.<id>` 必填 | `permission: inspect` 或 `work`；`prompt` 输入正文或非空名称列表 | `inspect` 仅提供只读检查（Read、Glob、Grep）和阶段提交；符合审批条件的活跃只读阶段另可用 `asktool`。`work` 仍受会话、Host 与工具审批限制，不是全放行。 |
| `stages.<id>.inputs` | 省略时 `[request]`；可用单个值或列表，`[]` 不注入这组运行数据 | `inputs` 不是清空聊天上下文。所需数据要显式写进当前阶段。 |
| `stages.<id>.output` | 可省略或用 `[]`；支持 `reply`、`history` 和一个或多个 `'artifact:ID'` | **省略 `reply` 时普通模型正文不展示**，包括流式正文；问答、审批、工具和错误仍可见。`history` 和 `reply` 互不替代。 |
| `roundReplyFallback` | 默认为 `true` | 单阶段声明 `reply` 时，成功提交但没发正文，可使用已接受的 `CompleteStage.summary` 兜底。这不是第二次模型请求，不能给无 `reply` 的阶段打开显示。 |
| `stages.<id>.gates` / `next` | 最多 8 个门槛。见第 5 节 | 不在提示词中模拟审批。`next.onInterrupt` 只管用户点输入框停止。 |

### 输入和目标

- `request` 永远是初始请求；`objective` 是当前绑定的目标。顶层 `objective: fromRequest` 绑定初始目标；阶段 `objective` 可写 `fromRequest`、`'artifact:notes'`、`'approved:plan'` 或 `{text: 固定目标}`，不写则继承。阶段绑定在首次进入或跨阶段时生效，自跳和恢复不重新绑定。需要读目标的阶段还须声明 `inputs: [objective]`。
- `history` 只读明确输出的近期交接，不等于聊天全文。生产阶段声明 `output: [reply, history]`，消费阶段声明 `inputs: [request, history]`；交接只能帮助后续工作，不能当作验收证据。
- `'artifact:notes'` 读普通 `working` 文件；`'approved:plan'` 读已批准的 `snapshot` 原文和修订号；可写 `{artifact: notes}` / `{approved: plan}`。`approve: plan` 是门槛，不是输入。**审批通过不会自动注入计划**，实施阶段仍要写 `inputs: [request, 'approved:plan']`。所有能进入该阶段的路径都要有对应审批。

### 提示词和提醒

- `prompt: 核对说明` 是字面文本，`prompt: [核对说明]` 才引用顶层 `prompts.核对说明`。名称大小写精确，可用中文。列表按声明顺序拼接。`promptFile` 是所有阶段共用的模式提示词，不代替单阶段 `prompt`。
- `guidance: {firstTurn: 开始, hasHistory: 复核, lastStageTurn: 收尾}` 引用顶层已声明的名称。七种条件：`firstTurn` / `lastTurn`（全局轮次）、`firstStageTurn` / `lastStageTurn`（阶段累计轮次）、`hasHistory`（本轮有交接输入）、`afterOnPass` / `afterOnUnmet`（进入当前阶段的分支）。末轮条件需对应有限的轮次额度，仅限 Token 不够。也可写列表，元素为注册名、本地名或 `{when: firstTurn, text: 内联指令}`；注册名 `plan`、`review`、`completionAudit`、`blockerAudit`、`budgetInPrompt` 只是提示词。
- 提示词可用下面的变量。`run.id` 是运行 ID；`run.input` 优先取已声明输入的目标、否则取已声明的原始请求，条件提醒不可用；`artifacts.notes.path` 只给出工作产物路径。它们不同于产物路径里的 `{runId}` / `{revision}`。

```text
{{run.id}}
{{run.input}}
{{artifacts.notes.path}}
```

资源与容量：`subagents` 引用模式目录内 Markdown 角色文件；`includeGlobalSubagents: true` 可合并全局角色，默认不合并；`disabledSkills` 仅针对本模式私有技能，不改全局技能。角色和技能不扩张阶段授权；只读阶段必需的规则直接写 `prompt`。引用路径用 `/`，不要用绝对路径、`..` 或链接。源 `mode.yaml` 上限 64 KiB，展开后的快照上限 256 KiB（含资源元数据），单阶段展开提示词上限 16 KiB；最多 16 个阶段、16 个产物、32 个命名提示词。请使用空格缩进。冒号引用推荐加引号，如 `'approved:plan'`，避免 `approved: plan` 被当成对象。重复键、锚点、别名、合并键和显式标签均不接受。

## 4. 先定义产物，再决定怎么提交

| 类型 | 定义 | 如何用 |
|---|---|---|
| 普通工作产物 | `notes: {storage: working}`；`storage` 默认 `working` | 可用 `inputs: ['artifact:notes']` 读取。可用模式目录内 `templates/…​.md` 初始化，首次未写入可读取模板；不覆盖已有文件，也不把后续删除的文件重新建出来。 |
| 待审批快照 | `plan: {storage: snapshot}` | 草稿阶段 `output: ['artifact:plan', reply]`，提交完整正文后由 Host 绑定修订号。**直接 Write、普通回复、聊天中输入“同意”都不是审批**。快照不支持模板。 |

路径可省略，由编译器生成。例如 working 默认 `artifacts/{runId}/notes.md`，snapshot 默认 `artifacts/{runId}/plan/{revision}.md`。自定用工作区相对路径；必须有一个独立 `{runId}` 目录段，快照还必须有独立 `{revision}` 段（可带扩展名）。不得有绝对路径、Windows 保留名、同一路径或目录前缀冲突。多个产物可同时声明；在 `CompleteStage` 的 `artifacts` 按 ID 分别提交完整内容，不把 `summary` 当产物，也不要把内部 `summary` / `feedback` 当 YAML 输出字段。

`headings` 声明所需的 Markdown 标题，`require: notes` 查产物及标题；`check:nonempty` 查非空；`check:evidence` 查结构与证据行。例如，下列阶段片段先声明输出产物，再对它做检查。`name` 是检查器名称，`artifact` 是本模式已声明的产物 ID。

```yaml
output: [reply, {artifact: evidence}, history]
gates: [{check: {name: 'check:evidence', artifact: evidence}}]
```

验收建议用同级标题 `Objective`、`Acceptance criteria`、`Evidence`，验收逐条列项、证据逐条给具体观察，不用“已完成”等占位符。**结构检查通过不代表任务真实完成**；必要时实际运行测试或核查输出。

最小证据正文示例（内容换成你真正核对的结果）：

```markdown
## Objective
核对交付包里的只读模式。

## Acceptance criteria
- 示例文件可解析，入口为 inspect。

## Evidence
- 用当前模式解析器读取 human-review.yaml，返回入口 inspect。
```

## 5. 分支、澄清和审批

### 5.1 按门槛 ID 写分支

`gates` 按顺序检查。每项只能有一种动作：`require`、`check` 或 `approve`，可加本阶段唯一 `id`。`approve` 必须最后且引用当前阶段输出的 snapshot。**检查失败不一定停止往下检查**：如果没有匹配的 ID 分支，继续下一项，可能仍到审批；希望失败马上阻断，就给失败门槛单独写 `onUnmet`。

| `next` 写法 | 行为 |
|---|---|
| `next: finish` 或 `onPass: finish` | 通过后结束。无门槛且无产物时，正常回复可以直接走成功分支。省略 `onPass` 等同 `finish`。 |
| `onPass: work` 或 `onPass: {stage: work, start: automatic}` | 转到 `work`；若前面配置了审批，仍须先通过。`start: manual` 另等用户点开始。旧写法 `approval: none/manual` 仍可用，不和 `start` 同写。 |
| `onUnmet: {format: draft, review: draft, all: wait}` | `format` 或 `review` 的失败分支优先匹配。没有匹配时才按全部结果判定。 `wait` 留在当前阶段等待；`finish` 结束但不表示验收成功。 |
| `onPass/onUnmet: {all: …}` | 全部通过／全部不通过才走对应聚合分支；标量相当于对应 `all`。没有 ID 路由、结果有过有不过时不会派发下一阶段；没有 `default`。无门槛阶段的 `onUnmet` 只能省略或填 `none`。 |
| `onInterrupt: pause` / `stop` | 用户点输入框停止时，前者保留可恢复运行，后者结束，不增加成功轮次。错误、阻塞、进程中断、Goal 栏的显式停止不是这个分支。 |

每个阶段必须从 `entry` 可达。允许显式自跳或跨阶段循环，但循环必须有可达正常结束路径，`wait` 和有限预算不能替代正常出口。一个门槛的成功 ID 分支会提前跳转，不能借此跳过审批；不要把 `onPass` 的某个 ID 当成“其它门槛也必须通过”。

### 5.2 区分三种容易混淆的情况

| 情况 | 应该发生什么 | 推荐配置 |
|---|---|---|
| 起草时需要你补充 | `asktool` 在同一个模型轮等待；回答后继续起草，不产生批准记录 | 只读活跃阶段声明审批门槛；提示词要求用 `asktool` 问具体问题。不用一段普通文字冒充同轮提问。 |
| 本轮正常回复但没提交 | 没有待审批修订，不会评价任何门槛 ID | `onUnmet` 显式加 `all: wait`。别写单个 `onUnmet: draft`，那会把未提交也路由回草稿。未指定未通过分支时，组合阶段未提交可能结束而非等待。 |
| 用户拒绝已提交的修订 | 只对当前修订判未通过，回稿可读退回时的原文和意见 | `gates: [{id: review, approve: plan}]`，配 `onUnmet: {review: draft, all: wait}`。重提创建新修订。 |

[可运行示例：审批后手动开始](../../public/examples/modes/review-start.yaml)：只读草稿产出提案，格式不合格或拒绝后回稿；缺提交停下；批准后单独点 **Start**，实施只读取已批准版本。去掉 `start: manual` 才是批准后可自动接手。用 [两次审批示例](../../public/examples/modes/double-review.yaml) 时，给范围和实施提案使用两个产物 ID；两份都叫“修订 1”也不互相替代。拒绝意见限制为 4,096 UTF‑8 字节。审批过期后重新提交，不自动批准。待审批/Start 时不能在原会话编辑、重发、重新生成、删除或切换历史版本；独立分叉仍可用。

## 6. 预算、结束与恢复

- **两层限制同时生效。** 顶层 `budget` 是整项任务，`stages.<阶段>.budget` 仅该阶段；自跳和重新进入不会清零。`maxTurns` 接受整数 1–10,000，`maxTokens` 接受正安全整数；`null` 为该项不限。组合语法中省略 `budget`、写 `{}` 或只写 `maxTokens` 都不会附带默认 20 轮；20 是随包 Goal 的显式上限。整项 `budget: null` 无效。建议为所有自动回稿、补证据和跨阶段循环填适当上限，并为后续实施留出全局余额。
- **工作流一轮不是一次请求。** 模型回复、工具调用、同轮澄清和等待审批可以属于同一轮。以形成推进、未达标分支或终结的结算结果计轮；拒绝回稿会计入，没提交而停等、用户暂停、技术错误或阻塞不单独计为成功工作流轮。等待 Start 不再多扣一轮；Token 仍按实际 Host 归属记账，和轮次分开。
- **随包 Plan：仅草稿上限 5 轮。** 第五轮批准仍可实施，第五轮拒绝不再自动回稿；实施阶段没有额外的轮数限制。复制模板后可自己设限，不继承内置保护之外的魔法。随包 Goal 默认 20 轮、Token 不限，提交证据通过才结束。自定义使用 `goal` 浮层不等于拥有内置 Goal 的全部能力。
- **停用、切换、停止不同。** 停用阻止新入场，并在队列派发检查到不可用时提示跳过，不偷偷换模式；不删除或终止旧运行。切换输入模式不批准、不暂停也不中断旧任务；禁用 Plan 也会关闭 Agent 的 `EnterPlanMode`。内置两种来源跨新旧引擎时，不能同轮接管，下一轮手动选择 Plan。
- **每个会话最多排队 10 条。** 普通排队记住发送时选中的模式，切换输入框不会改变已排队消息。含阶段跳转（包括自跳）的任务属于多阶段任务。第一条多阶段任务入队后，移除、跳过或嵌套任务结束前，不能再发多阶段任务；单阶段消息仍可排队。
- **只嵌套一层。** 例如 Goal 本轮结束后让位给排队的多阶段任务。先处理审批和必要的 Start，不跳过任何决定。单阶段任务可在两者的轮次之间按自己的模式独立执行，不占用父任务预算。只有正常结束才自动回到因让位而暂停的任务；手动暂停、出错或停止后需手动恢复。
- **立即发送不是切换模式。** 单阶段消息直接追加到当前轮，不带新模式，沿用当前轮权限。多阶段任务请用普通发送。
- **重启不是重跑。** 保留已保存决定，暂停受中断的工作，撤销旧预约，不凭空补记没结算的进度。恢复前核对待审版本、当前阶段和余额。目标大改应另开工作流；旧的批准只对当时的内容。`GoalCheckpoint` 是运行工具，不是 YAML 键；预约不抢占审批，不能用备注替代交接。

## 7. 拿哪个示例起步

| 示例 | 想验证的行为 |
|---|---|
| [human-review.yaml](../../public/examples/modes/human-review.yaml) | 单轮只读，有可见回复；不创建产物。 |
| [review-start.yaml](../../public/examples/modes/review-start.yaml) | 格式门槛 → 第一次批准 → 单独 Start → 仅执行批准范围。 |
| [double-review.yaml](../../public/examples/modes/double-review.yaml) | 两份独立审批；第二份被拒只回第二阶段；比较两份准确正文。 |
| [verify-work.yaml](../../public/examples/modes/verify-work.yaml) | 4 轮验收、证据结构检查、前后轮交接。 |
| [plan-then-goal.yaml](../../public/examples/modes/plan-then-goal.yaml) | 一个组合运行先审批再迭代，保留原始目标并明确读取已批准计划。 |
| [approved-delivery.yaml](../../public/examples/modes/approved-delivery.yaml) | 批准后让工作阶段绑定已批计划为阶段目标；分开设置草稿、实施与总预算。 |

内置 Agent、Plan、Goal 的实际规则见[运行时规格](../../spec/03-runtime/mode-composition.md#built-in-modes-in-local-desktop-sessions)。要改提示词、额度或阶段，从模板以不同 ID 新建，不要把内置定义复制回保留目录。

保存前逐项检查：

1. **打不开或保存不了**：先看文件名和字段路径；检查字段重复、ID 撞名、版本写成字符串、引用文件路径或长度。补齐文件后重新打开并校验。不要删版本号“修报错”。
2. **看不到正常回复**：检查每个需要界面输出的阶段是否声明 `reply`，不要指望 `history` 或 `CompleteStage.summary` 代替。
3. **没提交却一直跑**：看 `onUnmet` 的聚合路由与 stage/run 额度，特别是普通回复是否被当成回稿。先用空提交分支、拒绝分支、预算最后一轮分别试。
4. **批准后不执行或读错文件**：核对当前修订、额外 Start、剩余全局额度及实施阶段的 `'approved:ID'`。提前路由不得绕过批准。试一次拒绝 r1、再批准 r2，确认实施只看到 r2。
5. **提示词、进度或计数不符**：查当前版本、会话实际绑定的模式、阶段 `inputs` 和 `output`；图标只管展示。普通回复、审批通过和模型请求数不是同一个计数。
6. **异常退出后产物写入失败**：例如收到 `MODE_ARTIFACT_WRITE`，先核对待审卡和修订是否实际保存、备份项目与配置，再用隔离会话排查。不要把磁盘同名文件当作已经提交的修订，也不要为解除报错直接删除历史或改数据库。

延伸阅读：[运行时规格](../../spec/03-runtime/mode-composition.md) · [验收场景](../../spec/06-delivery/e2e/plans-goals-automation.md#e2e-mode-builtin-source-selection)。
