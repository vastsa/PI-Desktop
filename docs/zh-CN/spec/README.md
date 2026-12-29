# PI-Desktop 规格

> **翻译说明：** 本页是与 [英文源规格](/spec/README) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

> **说明：** 中文站只保留首页、指南、插件开发和本索引；各规格正文仅提供英文版，下表链接直接进入英文页面。


> 冻结基线：`0.4.16` · 当前应用版本线：`0.13.3`
> 更新：`2026-09-05`
> 语言： **英语优先**
> 堆栈：Electron + **Rust 主机核心** + pi Agent 线束 + 用户可安装的插件

基线是一个冻结的决策工件，而不是每个的完整列表
当前应用程序中的功能。当前的实现添加了正交基础模式（Agent | PTC）、
独占任务槽位（Plan | Goal）、多版本会话专家（Session Experts）、
独立 MCP/Skills/Subagents、插件市场和启动器流程、会话
导入、计划任务和下一轮输入框配置。主机线材
协议为 v11；存储架构为 [v46](/spec/03-runtime/04-data-storage)。

## 快速进入

| 医生 | 描述 |
|---|---|
| [NAV.md](/spec/NAV) | 单页完整导航 |
| [00-基线.md](/spec/00-baseline) | 冻结基线 |
| [08-meta/decisions-log.md](/spec/08-meta/decisions-log) | 冻结细节决策 |
| [01-product/00-overview.md](/spec/01-product/00-overview) | 概述 |
| [01-product/01-product-scope.md](/spec/01-product/01-product-scope) | 目前的产品范围和运营模式 |
| [02-architecture/01-architecture.md](/spec/02-architecture/01-architecture) | 建筑 |
| [02-architecture/05-remote-agent-control.md](/spec/02-architecture/05-remote-agent-control) | 远程 Agent Host 和 Gateway 目标架构 |
| [03-runtime/05-host-core-rust.md](/spec/03-runtime/05-host-core-rust) | Rust 主机核心 |
| [03-runtime/19-remote-agent-control-protocol.md](/spec/03-runtime/19-remote-agent-control-protocol) | 远程控制协议 |
| [05-security/02-remote-control-security.md](/spec/05-security/02-remote-control-security) | 远程控制安全 |
| [04-ux/02-i18n-english-first.md](/spec/04-ux/02-i18n-english-first) | 国际化政策 |
| [04-ux/07-ui-design-system.md](/spec/04-ux/07-ui-design-system) | 设计系统（令牌、运动、密度） |
| [04-ux/01-ui-ia.md](/spec/04-ux/01-ui-ia) | 已发货的外壳和目的地地图 |
| [../project/plan-mode-implementation-plan.md](/project/plan-mode-implementation-plan) | Plan 运行状态实施计划 |
| [07-plugins/01-plugin-system.md](/spec/07-plugins/01-plugin-system) | 插件系统 |
| [06-delivery/03-ai-development-workflow.md](/spec/06-delivery/03-ai-development-workflow) | AI开发工作流程规则 |
| [06-delivery/04-e2e-test-plan.md](/spec/06-delivery/04-e2e-test-plan) | E2E 测试计划和场景 |
| [06-delivery/05-change-checklist.md](/spec/06-delivery/05-change-checklist) | 更改清单 |
| [../guide/session-experts.md](/guide/session-experts) | 基础模式、独占任务槽位与会话专家 |
| [07-plugins/19-session-experts.md](/spec/07-plugins/19-session-experts) | 会话专家插件契约 |
| [../adr/session-experts-and-task-slots.md](/adr/session-experts-and-task-slots) | Epoch 2 运行模型决策 |
| [../adr/session-artifacts.md](/adr/session-artifacts) | 会话文件版本与托管命令输出 |
| [../adr/remove-answer-revisions.md](/adr/remove-answer-revisions) | 移除回答版本与破坏性重发确认 |

## 目录映射

```text
docs/spec/
├── 00-baseline.md
├── 01-product/
├── 02-architecture/
├── 03-runtime/
├── 04-ux/
├── 05-security/
├── 06-delivery/
├── 07-plugins/
└── 08-meta/
```

## 阅读路径

### 产品
1.`00-baseline.md`
2.`01-product/00-overview.md`
3.`01-product/01-product-scope.md`
4.`06-delivery/01-mvp-milestones.md`

### 实施
1.`00-baseline.md`
2.`02-architecture/01-architecture.md`
3.`03-runtime/05-host-core-rust.md`
4.`03-runtime/02-agent-runtime.md`
5.`03-runtime/01-ipc-protocol.md`
6.`03-runtime/11-provider-model-system.md`
7.`07-plugins/01-plugin-system.md`

### 插件作者
1. [`../plugin-development.md`](/zh-CN/plugin-development)
2.`07-plugins/01-plugin-system.md`
3.`07-plugins/02-plugin-manifest-schema.md`
4.`07-plugins/03-plugin-api.md`
5.`07-plugins/10-plugin-devex.md`
6.`examples/plugins/hello`

## 冻结的决定（短）

1.Electron外壳
2. 英文优先的product/docs
3.Rust主机后端核心
4. Node sidecar 中的 pi 代理引擎
5. 主机 RPC = stdio JSON-RPC NDJSON
6. SQLite 仅由 Rust 拥有
7. 正交三维度模型：基础模式（默认 `Agent`，可选 `Agent | PTC`）、独占任务槽位（`Plan | Goal`，通过 `+`、命令面板或 `/plan` `/goal` 启动）与带版本会话专家（`Session Experts`，首次发消息时锁定到会话）。
   Agent 和 [PTC](/adr/ptc-mode) 共用 Agent 工具权限策略，PTC 通过脚本执行普通任务。
   Plan 使用合约策略，提交计划后等待审批；Goal 启动分阶段任务，权限由当前阶段决定。
8. SubmitPlan 将精确的 Markdown 字节写入主机拥有的
   `.pi/plan/*.md` 文件；title/question 保持结构化于
   `plan_approvals`，批准时核对磁盘上的 SHA-256（`PLAN_FILE_MODIFIED`），支持保留文件退出
   （`task.exitPlan`、`PLAN_EXITED_KEEP_FILE`），仅限 approve/reject，并且
   `PLAN_APPROVAL_TIMEOUT` 在 30 绝对分钟后过期。
9. 协议 v11 和存储架构 v45（含 Epoch 2 升级）对正交基础模式、任务槽位、会话专家绑定/状态/确认卡片、
   Plan/Goal 检查点、`plan_approvals` 执行字段、启动中断、外壳身份、主机拥有的会话协作、
   轮次队列 Steering 与会话文件版本历史具有权威性。
   v11 撤回 v10 添加的 A2A 方法域。
10、本地权限确认无自动截止时间；Bash 超时默认 60 秒
11.本地用户可安装的插件（稍后上市）
12. 标签版本 = macOS arm64、Intel x64、Windows x64 和 Linux x64 及 arm64 (D126/D285、D638/ADR 0318)
13. 通用 provider/model 覆盖范围（原生 + OpenAI 兼容 + 定制）
