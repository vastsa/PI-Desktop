# PI-Desktop 插件开发：从零到一

> **翻译说明：** 本页是与 [英文源页面](/plugin-development) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


本指南提供从空文件夹到经过测试的 `.piplug` 安装包的最短完整路径，介绍 PI-Desktop 当前
交付的插件运行时。SDK 类型、宿主校验器、运行时分发代码和可执行测试是实现依据。
当本指南与规格不一致时，以 [`docs/spec/07-plugins`](/spec/07-plugins/README)
中的规范性契约为准。

## 1. 插件可以添加什么

插件可以提供以下一项或多项功能：

| 能力 | 用途 | 主要 API 与声明 |
|---|---|---|
| 命令 | 全局搜索中由用户明确触发的操作 | `contributes.commands`、`pi.commands.register` |
| 独立面板 | 小型、隔离的 HTML 界面 | `ui.panel`、`ui.panel` 权限、`window.pluginBridge` |
| 悬浮挂件 | 透明无边框的伴随窗口，例如圆形悬浮球，而非矩形面板 | `ui.panel` 权限、`"ui": { "shape": "widget" }`、`window.pluginBridge` |
| 工作面板视图 | 停靠在应用右侧工作面板中的界面 | `contributes.views`、`ui.view` 权限、`window.pluginBridge` |
| Agent 工具 | Agent 可以调用的函数 | `contributes.agentTools`、`pi.agent.registerTool` |
| OAuth Provider | 由宿主管理登录与加密凭据的 Provider 条目 | `contributes.providers`、`provider.oauth`、`onProviderOAuth` |
| 单次补全 | 由宿主使用用户已配置模型执行的补全 | `pi.models.list`、`pi.session.getLlmContext`、`pi.agent.complete` |
| 后台智能体运行 | 使用显式上下文、可按需调用工具的有界后台任务 | `pi.agent.run`、`agent.run` 权限 |
| 技能 | Agent 按需加载的指令 | `contributes.skills`、`agent.prompt.inject` 权限 |
| 主题 | 覆盖设计令牌 | `contributes.themes`、`ui.theme` 权限 |
| MCP 服务器 | 从本地或远程 MCP 服务器发现工具 | `contributes.mcpServers`、相应 MCP 权限 |
| 常驻服务 | 由宿主监督运行的常驻任务 | `contributes.services`、`background.service` 权限 |
| 消息总线 | 插件之间按约定定义类型的事件 | `contributes.bus`、总线权限 |
| 渲染器插槽 | 应用窗口内的界面：输入框控件、消息操作栏、回复下方区块、工具卡片、代码块渲染器、角落浮层 | `renderer`、`renderer.extension` 权限、`packages/plugin-sdk/src/renderer.ts` |
| 输入框建议 | 可用 Tab 接受、也可忽略或关闭的单行输入建议 | `pi.composer.suggest`、`composer.suggest` 权限 |
| 模型 Provider | 使用 API key、无需认证或通过 OAuth 认证的模型服务 | `contributes.providers`、`provider.register`；OAuth 还需 `provider.oauth` |
| 会话导入 | 导入、读取、重命名和删除本插件自己的历史记录 | `contributes.sessionSources`、相应 `session.*` 授权 |
| 用量事实 | 计算插件自己的用量看板 | `pi.usage.listTurns`、`usage.read` |
| 输入框转换 | 用户明确触发、支持撤销的草稿文本操作 | `contributes.composerTransforms`、`onComposerTransform`、`composer.transform` |
| 会话上下文卡片 | 为当前本地会话提供由宿主渲染的文本条目 | `contributes.contextCards`、`ui.contextCards` |
| 系统快捷键 | 应用未聚焦时也能调用插件命令 | `contributes.globalShortcuts`、`pi.keyboard`、`keyboard.globalShortcut` |
| 受信任 Agent 扩展 | pi ExtensionAPI 的 Hook、工具、命令和自定义 Agent | `contributes.agentExtensions`、`agent.extension` |
| 会话专家 | 多版本、会话级专精运行时，含私有工具/MCP/技能、角色授权、`beforeTurnFinish` 检查、`requestConfirmation` 卡片与 `ctx.state` | `contributes.experts`、`agent.expert`、`defineExpert` |
| 实时连接 | 由宿主管理并施加资源上限的 WebSocket | `pi.net.websocket`、`net.websocket` |
| 浏览器与桌面控制 | 经过审核的浏览器或应用操作 | `pi.browser`、`browser.cdp`；`pi.desktop`、`desktop.control` |
| 语音适配器 | 添加由插件进程处理的语音协议 | `pi.speech`、`speech.adapter.register` |

插件入口代码在专用的 Node 进程中运行。面板运行在启用沙箱和上下文隔离、禁用 Node 集成的
Electron 窗口中。来自这两种运行环境的调用都经过宿主管理的权限网关。

> **信任边界：** 权限模型约束 `pi.*` 宿主 API 和面板桥；它尚不能在操作系统层面隔离
> 插件入口进程直接使用的原始 Node API。只有信任其来源时才应加载开发插件和第三方包；
> 应使用宿主 API，而不是通过 Node 直接访问文件或网络。
> 参见[安全规范](/spec/07-plugins/04-plugin-security)。

## 2. 先决条件

对于推荐的应用优先路径，您需要：

- 正在运行的 PI-Desktop 版本；
- 插件的空文件夹；和
- 文本编辑器。
- 若要导入带 npm 依赖的 pi 扩展目录，`PATH` 中必须有系统 `npm` 可执行文件。发布版不附带独立 Node/npm；缺少 npm 时，PI-Desktop 会报告警告，导入扩展的依赖无法加载。

仓库 CLI 路径使用根目录 `package.json` 中 `engines` 和 `packageManager`
声明的 Node.js、pnpm 版本，并需要检出本仓库。devkit 和 SDK 目前是私有工作区包，
不能假设 `npm install @pi-desktop/plugin-devkit` 在本仓库之外可用。

## 3. 创建第一个插件

### 选项 A：在 PI-Desktop 中创建它

1. 打开 **插件**（扩展页面）。
2. 打开标题溢出菜单并选择 **从模板新建插件**。
3. 选择 `panel-basic`。
4. 选择一个空文件夹。

PI-Desktop 编写起始文件，加载文件夹作为开发插件，
并将该文件夹作为活动项目打开。该插件立即生效。

四个内置模板是：

| 模板 | 开始于 | 权限 |
|---|---|---|
| `panel-basic` | 命令和 HTML 面板 | `ui.panel` |
| `agent-tool-basic` | 代理可调用的 echo 工具 | `agent.tool.register` |
| `skill-pack` | 一份技能文件 | `agent.prompt.inject` |
| `full-demo` | 命令、面板、工具、技能和设置 | 这些功能使用的权限 |

脚手架拒绝非空目的地，因此它不能默默地覆盖
现有项目。

### 选项 B：使用存储库 CLI 创建它

从 PI-Desktop 存储库根目录：

```bash
pnpm install
pnpm --filter @pi-desktop/plugin-devkit... build
pnpm pi-plugin init panel-basic ../my-first-plugin \
  --id local.my-first-plugin \
  --name "My First Plugin"
```

然后打开PI-Desktop，进入**插件**，选择**加载开发插件**，然后
选择 `../my-first-plugin`。

发布插件时使用反向域名形式的 ID，例如 `com.example.workspace-summary`。私有插件可约定
使用 `local.` 前缀。ID 应保持稳定，因为设置、数据、授权、更新和安装包名称都以它为标识。

## 4. 了解生成的文件

`panel-basic` 模板生成：

```text
my-first-plugin/
├── manifest.json
├── main.js
├── README.md
└── renderer/
    └── index.html
```

- `manifest.json` 声明身份、入口点、贡献和请求
  权限。
- `main.js` 在插件进程中运行并导出生命周期挂钩。
- `renderer/index.html` 在隔离面板窗口中运行。
- `README.md` 解释了如何开发和打包这个特定的插件。

分发包必须包含可直接执行的 JavaScript、HTML、CSS 和资源。PI-Desktop 加载插件时不会
安装依赖或编译 TypeScript。使用 TypeScript 或第三方包时，应先将其打包或编译到插件目录，
再执行检查和打包。

## 5. 手动构建最小插件

以下三个文件显示了完整的命令到面板路径。

### `manifest.json`

```json
{
  "schemaVersion": 1,
  "id": "local.my-first-plugin",
  "name": "My First Plugin",
  "version": "0.1.0",
  "description": "Opens a panel and shows a greeting.",
  "main": "main.js",
  "ui": {
    "panel": "renderer/index.html",
    "title": "My First Plugin",
    "width": 480,
    "height": 360
  },
  "contributes": {
    "commands": [
      {
        "id": "my-first-plugin.open",
        "title": "My First Plugin: Open Panel",
        "keywords": ["hello", "panel"]
      }
    ]
  },
  "permissions": ["ui.panel"],
  "engines": {
    "piDesktop": ">=0.1.0"
  },
  "activationEvents": [
    "onCommand:my-first-plugin.open",
    "onStartup"
  ]
}
```

`schemaVersion`、`id`、`name`、`version` 和 `main` 为必填项。入口、视图和技能路径相对于
插件根目录，且必须位于该目录内；主题资源另有单独校验的外部路径机制（§6.7）。
开发工具的 `pi-plugin check` 和 `pi-plugin pack` 要求插件 ID 匹配 `^[a-z0-9]+(\.[a-z0-9_-]+)+$`，大写字符或不含点号的 ID 会被拒绝。
直接加载开发目录时不会强制校验该格式：运行时清单校验目前只要求 ID 非空。
`activationEvents` 目前是描述性元数据，不是延迟激活调度器；已启用插件在启动时或显式启用、
加载时运行。仅声明插件实际需要的权限。

### `main.js`

```js
async function onLoad() {
  await pi.commands.register({
    id: "my-first-plugin.open",
    title: "My First Plugin: Open Panel",
    keywords: ["hello", "panel"],
    run: async () => {
      await pi.ui.openPanel({ title: "My First Plugin" });
      await pi.ui.showToast("Hello from My First Plugin");
    },
  });
}

async function onUnload() {
  await pi.commands.unregister("my-first-plugin.open");
}

module.exports = { onLoad, onUnload };
```

宿主将 `pi` 注入为全局对象。`onLoad` 和 `onUnload` 不接收参数。CommonJS 是最简单的入口
格式；入口为 ES 模块时也支持 ESM。模块求值与 `onLoad` 共用 15 秒预算；`onUnload` 的预算
为 5 秒，并仅尽力执行，因此应及时释放定时器和订阅。

目前只有 `onLoad` 和 `onUnload` 是生命周期 Hook，应从入口模块导出；不存在 manifest
`entrypoints` 分发器。`onPanelInvoke`、`onRendererCall`、`onComposerTransform` 和
`onProviderOAuth` 是操作回调；`onInstall`、`onEnable`、`onDisable` 和 `onUninstall` 不会被调用。
应用退出时，卸载预算缩短到 1.5 秒。

`onProviderOAuth` 是 OAuth Provider 贡献的独立操作回调，不是生命周期 Hook；它只处理自己
声明的 Provider 的登录与刷新。宿主加密保存回调返回的凭据，仅将访问令牌传给模型请求。
回调还可用 `pi.providers.oauth.prompt` 和 `.notify` 展示宿主渲染的登录步骤。
`provider.oauth` 是高风险权限；令牌请求出网仍需要 `net.fetch` 和 manifest 声明的网络域名。
参见 [Plugin API](/spec/07-plugins/03-plugin-api) 的 Provider OAuth 小节。

### `renderer/index.html`

PI-Desktop 在 macOS、Windows 和 Linux 上都使用无边框窗口承载面板。
主机精确保留透明的 46 CSS 像素拖拽带，并只在右上角渲染最简胶囊，
其中包含最小化、最大化/还原和关闭三个按钮。面板标题、工具栏、背景
以及其他可见界面都由插件实现。新页面应声明 `<meta name="pi-plugin-chrome" content="v2">`，
并用 `var(--pi-plugin-titlebar-height, 0px)` 自行添加一次顶部间距。没有此标记的旧页面
由宿主自动偏移，不要再加第二份 46px 间距。拖拽带除胶囊外不可点击，开发面板会提示。

如果面板使用 `position: fixed` 或 `position: sticky` 实现顶部界面，
不要使用 `top: 0`，而应使用主机变量：

```css
.panel-toolbar {
  position: sticky;
  top: var(--pi-plugin-titlebar-height, 46px);
  -webkit-app-region: drag;
}

.panel-toolbar button {
  -webkit-app-region: no-drag;
}
```

宿主不会注入面板标题。计算视口高度时也要考虑同一个 46px 拖拽带：
`height: calc(100dvh - var(--pi-plugin-titlebar-height, 46px))`。

### 悬浮挂件

如果一个插件的全部界面就是一个小小的悬浮形状——语音球、计时器、状态灯——
就在清单里声明 `"ui": { "shape": "widget" }`，而不是接受一个带工具栏条的矩形。
面板此时会以透明、无边框的窗口打开：

- 没有 46px 拖拽带，也没有胶囊；`--pi-plugin-titlebar-height` 为 `0px`
- 空白处拖动窗口；标准控件或任何带 `data-pi-plugin-no-drag` 标记的元素保持可点击
- 在挂件上右键打开宿主菜单：关闭、最小化、始终置顶
- `ui.width` / `ui.height` 最小可到 120×120，`ui.alwaysOnTop` 让挂件浮在其他窗口之上
- 页面可读取 `document.documentElement.dataset.piPluginPanelShape`
  （`panel` | `widget` | `view`），让同一份 HTML 适配三种位置

自己绘制轮廓——`border-radius: 50%`、自定义阴影、溢出到形状之外的辉光——并让
页面背景在轮廓之外保持透明，窗口就会隐没在形状之后。其余部分（`window.pluginBridge`、
权限、设置）与面板完全一致。

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="pi-plugin-chrome" content="v2" />
    <title>My First Plugin</title>
    <style>body { padding-top: var(--pi-plugin-titlebar-height, 0px); }</style>
  </head>
  <body>
    <h1>My First Plugin</h1>
    <button id="hello">Show toast</button>
    <script>
      document.getElementById("hello").addEventListener("click", async () => {
        await window.pluginBridge.invoke("ui.showToast", {
          message: "Hello from the panel",
        });
      });
    </script>
  </body>
</html>
```

面板不接收全局 `pi` 对象，只接收 `window.pluginBridge`，不能访问任意 Electron IPC 通道。

## 6. 添加功能

### 6.1 Agent 工具

声明该工具及其权限：

```json
{
  "contributes": {
    "agentTools": [
      {
        "name": "summarize_text",
        "description": "Summarize text supplied by the agent.",
        "risk": "low",
        "schema": {
          "type": "object",
          "properties": {
            "text": { "type": "string" }
          },
          "required": ["text"]
        }
      }
    ]
  },
  "permissions": ["agent.tool.register"]
}
```

在 `onLoad` 期间注册匹配的处理程序：

```js
await pi.agent.registerTool({
  name: "summarize_text",
  description: "Summarize text supplied by the agent.",
  risk: "low",
  schema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  execute: async (args, context) => {
    context.log("summarize_text called");
    const text = String(args?.text ?? "");
    return { summary: text.slice(0, 120) };
  },
});
```

在 `onUnload` 中注销工具。宿主使用命名空间名称、正常权限策略和审计，插件侧超时为 110 秒。
工具通过 `ToolSearch` 按需加载，默认在 Plan/Goal 中隐藏并拒绝。
只有运行时注册描述符明确提供 `planSafeActions`，且 `args.action` 在该列表中时，才允许在这些
模式执行。声明应只列只读操作，并与清单保持一致；有 schema action enum 时会校验取值。
`risk: "low"`、会话授权和 `auto` 都不能代替该声明。
详见 [API 契约](/spec/07-plugins/03-plugin-api)中的 Agent 小节。
通过 `context.signal` 处理取消，用 `context.sessionId` / `turnId` 关联发起调用的会话和轮次，
不能替换成当前可见会话。

### 6.2 技能

添加一个文件，例如 `skills/release-notes.md`：

```markdown
---
name: Release notes
description: Use when the user asks for release notes or a changelog entry.
---

# Release notes

Write one line per user-visible change. Use imperative mood and put the newest
change first.
```

使用所需的权限声明它：

```json
{
  "contributes": {
    "skills": ["skills/release-notes.md"]
  },
  "permissions": ["agent.prompt.inject"]
}
```

提示词中只注入简短的技能目录，完整正文按需读取。每个插件最多贡献 32 个技能，每个文件
上限为 128 KiB，描述上限为 240 个字符。缺少 `agent.prompt.inject` 的技能会被忽略，不会加载。

### 6.3 设置和私有数据

在清单中声明默认值：

```json
{
  "contributes": {
    "settings": [
      {
        "key": "greeting",
        "title": "Greeting",
        "type": "string",
        "default": "Hello"
      }
    ]
  }
}
```

从插件进程中读取并更新它们：

```js
const settings = await pi.plugin.getSettings();
await pi.plugin.setSettings({ greeting: "Welcome" });
const dataPath = await pi.plugin.getDataPath();
```

设置和数据路径是插件 ID 私有的。插件页面会为 `string`、`number`、`boolean`、
`select`、`json` 和 `shortcut` 字段生成控件。快捷键字段必须关联一个已声明的命令：

```json
{
  "key": "openShortcut",
  "title": "Open panel shortcut",
  "type": "shortcut",
  "default": "Mod+Shift+H",
  "command": "hello.open",
  "scope": "plugin"
}
```

插件快捷键只在聚焦的 PI-Desktop 窗口中生效，并会避让应用快捷键；系统级快捷键使用独立的 `contributes.globalShortcuts`、`pi.keyboard` 和
`keyboard.globalShortcut` 权限（§6.17）。
用户编辑后插件会收到 `plugin:settingsChanged`。请勿将凭据放入 `manifest.json` 或源代码管理。

### 6.4 工作区文件、剪贴板、网络和通知

这些 API 需要明确的权限：

| 许可 | 插件进程 API | 面板桥通道 |
|---|---|---|
| `fs.read` | `pi.fs.readText`、`stat`、`readRange`、`readPreview`、`openDefault`、`openInBrowser`、`reveal`、`glob`、`list`、`requestDirectory` | 同名的 `fs.*` 通道；拖放文件授权使用 `fs.registerDropped` |
| `fs.write` | `pi.fs.writeText` | `fs.writeText` |
| `fs.delete` | `pi.fs.remove` | 没有暴露 |
| `clipboard.read` | `pi.clipboard.readText`、`pi.clipboard.getHistory` | `clipboard.readText`、`clipboard.getHistory` |
| `clipboard.write` | `pi.clipboard.writeText` | `clipboard.writeText` |
| `net.fetch` | `pi.net.fetch` | `net.fetch` |
| `shell.openExternal` | `pi.shell.openExternal` | `shell.openExternal` |
| `notify` | `pi.ui.notify`、`pi.ui.getNotificationPermission`、`pi.ui.requestNotificationPermission`、`pi.ui.showNativeNotification` | `ui.notify`、`ui.getNotificationPermission`、`ui.requestNotificationPermission`、`ui.showNativeNotification` |

显示文件树时应使用 `fs.list`，而不是 `fs.glob`：前者每次只返回一个目录的内容，按名称排序
并包含目录条目，用户可以按需展开，无需等待遍历整个仓库，也不受 glob 最多 500 条匹配的
结果上限影响。两者遵循相同的读取范围。

文件权限只是声明的一半：`manifest.fs` 说明每种模式可以访问哪些路径（见 §6.5）。路径相对于
该模式的根目录。Agent 工具使用调用它的会话的项目根目录；面板使用可见工作区，或其视图正在
浏览的文件夹。已登记的项目组根目录支持经过审核的绝对路径文件操作，但这不代表通用文件 I/O
可以接受任意绝对路径。绝对路径、`..` 逃逸和离开根目录的符号链接会被拒绝。`fs.remove`
不递归，将路径移入系统回收站，且不能删除根目录本身。`net.fetch` 接受 HTTP(S)，只能访问
`manifest.net.domains` 或另行审核的 `net.anyHost` 授权允许的主机；`openExternal` 接受
HTTP(S) 和 `mailto:` URL。

`pi.ui.notify` 显示应用内 Toast。原生通知需主动请求授权：先调用
`pi.ui.requestNotificationPermission()`，再调用 `pi.ui.showNativeNotification(...)`。
返回的权限状态仅尽力反映实际情况，因为 Electron 没有跨平台的只读操作系统权限查询 API；
`unknown` 表示平台尚未上报结果，且
`unsupported` 表示桌面通知不可用。原生插件
通知不会添加到 PI-Desktop 的持久任务通知收件箱中。点击已交付的通知会恢复并聚焦主窗口，
但不会激活会话。

面板桥还暴露 `ui.showToast`、`ui.closePanel`、
`plugin.getSettings`、`workspace.get` 和 `projects.list`。主机自己没有实现的通道会被转发到
你的 `onPanelInvoke(channel, payload)`，因此面板可以通过你自定义的通道和自己
的插件通信；没有导出 `onPanelInvoke` 的插件会收到 `UNSUPPORTED`。

`pi.projects.list()` 支持项目选择器，无需活动会话或 manifest 权限。条目以十进制的
`projects.id` 作为 `projectId`，包含未分组项目，始终提供 `primaryPath` 和主路径优先的
`roots`。Host 停止或不可用时返回 `[]`。参见[项目 API 契约](/spec/07-plugins/03-plugin-api#projects-workspace-fs)。

### 6.5 文件范围

`fs.read` / `fs.write` / `fs.delete` 说明你的插件能不能碰文件，
`manifest.fs` 说明能碰哪些：

```json
{
  "permissions": ["fs.read", "fs.write", "fs.delete"],
  "fs": {
    "read": { "scope": ["**/*"] },
    "write": { "scope": ["docs/**", "*.md"] },
    "delete": { "own": true, "scope": ["dist/**"] }
  }
}
```

- `scope` 里的 glob 相对 root。`*` 匹配一个路径段，`**` 跨分隔符匹配。
- **读取**可以声明整棵树，**写入和删除不行** —— 整棵树的模式无法通过校验：
  让宽松读取变得安全的是出网白名单，而没有任何东西能让宽松写入变得安全。
- 声明范围之外的访问不是错误：PI-Desktop 会问用户（拒绝 / 允许一次 /
  本会话允许）。请把需要的范围声明出来，别让插件每次调用都打断用户；
  同时要预期拒绝会以 `PERMISSION_DENIED` 的形式返回。
- 有些路径无论你声明什么都会被拒绝：`.env*`、SSH 与云凭证、`*.pem`、
  `.git/**`，以及 PI-Desktop 自己的数据目录。它们也不会出现在 `fs.glob`
  的结果里。

**删除。** `own: true` 允许你删除插件自己写过的文件，不需要 scope、不需要
弹窗 —— 清理自己产物的正确默认值。（如果用户在你写入之后改过这个文件，
它就不再算你的了。）删别的东西需要 `scope`。每次删除都不递归、进系统回收站，
并在一分钟内超过 50 次后被打断，所以批量清理应当按节奏进行，
而不是 `glob` 加一个循环。

**在工作区之外工作。** 在某个模式上设置 `"root": "userSelected"` 并调用
`pi.fs.requestDirectory()`：用户选一个目录，你在里面拥有完整可达范围，
不需要声明任何 scope。句柄存在内存里，插件进程退出即消失，所以每个会话都要
重新问一次。

**旧权限名。** `fs.read.workspace`、`fs.write.workspace`、
`fs.delete.workspace` 仍然能加载，但会被削减 —— 写入什么都到不了，删除只能
到自己的产物 —— 直到清单声明 `fs`。插件页面会把这件事告诉用户。

### 6.6 网络访问

`net.fetch` 让插件可以发请求，`manifest.net.domains` 说明能发到哪里：

```json
{
  "permissions": ["net.fetch"],
  "net": { "domains": ["api.example.com", "*.githubusercontent.com"] }
}
```

条目是裸主机名 —— 没有 scheme、没有端口、没有路径 —— 前缀 `*.` 同时覆盖
该域名及其子域名。裸 `*` 在安装时被拒绝。

这份列表是主机掌握的**每一条**出网路径的唯一白名单，不只是 `pi.net.fetch`：
面板自己的 `fetch`、`<img>`、`<script>` 和样式表加载同样听它的
（沙箱面板依然有网络栈），你声明的远程 HTTP MCP 服务器也一样。
面板里的 `window.open` 一律拒绝。

没有 `net.anyHost` 时，缺失或空的 `net.domains` 不提供出网权限，即使已授予 `net.fetch`；
非法声明会校验失败。重定向由宿主手工跟随并逐跳检查，不能跳到授权范围之外。请把资源打进插件包，而不是从一个你还得额外声明的 CDN
上加载。

`fetch` 返回服务器实际给出的内容，`429` 和 `Retry-After` 都在内：宿主从不重试
你的插件发出的请求，所以遇到限流之后的退避是你自己的策略，而不是主机隐藏的
行为。返回 `>= 400` 的调用依然会进审计，记为 `ok: false` 并带上它通告的延迟。

`net.anyHost` 是用于用户输入端点的安装时高风险例外授权，不是请求时的权限提示。
它放宽域名列表，覆盖 fetch、WebSocket、面板和远端 MCP，但仍拒绝云元数据地址，
也不会单独授予 fetch 或 socket API。

### Fetch 重定向策略

依赖重定向策略前，必须先查询能力。旧宿主可能忽略未知字段，不能回退到原始网络请求。

```js
if (typeof pi.net.getCapabilities !== "function") throw new Error("Upgrade PI-Desktop");
const capabilities = await pi.net.getCapabilities();
if (!capabilities.fetchRedirectModes.includes("error")) throw new Error("Unsupported host");
const response = await pi.net.fetch({ url: endpoint, redirect: "error" });
```

`error` 在访问 Location 前拒绝所有 3xx，错误为 `REDIRECT_DISALLOWED`。
`manual` 返回原始状态码、响应头和正文；省略或使用 `follow` 时，保留现有的有界重定向行为，
逐跳重新校验出网策略。非法模式在 I/O 前拒绝，所有模式都不会扩大网络授权。
参见[完整契约](/spec/07-plugins/03-plugin-api#net)及仓库中的本地测试插件
`examples/plugins/fetch-redirect/README.md`。

### 6.7 主题

声明 CSS 文件和 `ui.theme`：

```json
{
  "contributes": {
    "themes": [
      {
        "id": "midnight",
        "label": "Midnight",
        "path": "themes/midnight.css",
        "base": "dark",
        "assets": ["themes/background.svg"]
      }
    ],
    "windowAppearance": {
      "backgroundColor": { "dark": "#141a24", "light": "#f5f7fa" }
    }
  },
  "permissions": ["ui.theme", "ui.window.appearance"]
}
```

`base` 选择底层的 `light` 或 `dark` 调色板，省略时为 `dark`。用户在设置中选择主题。
覆盖设计令牌时，应匹配宿主调色板选择器：

```css
:root[data-theme="dark"] { --ds-bg-primary: #141a24; }
:root[data-theme="light"] { --ds-bg-primary: #f5f7fa; }
```

样式表在宿主样式之后追加，但后写的声明只有在特异度相同时才胜出。单独的 `:root`
特异度低于 `:root[data-theme="dark"]` 和 `:root[data-theme="light"]`，因此不足以覆盖这些声明。
对于以浅色为基底的主题，应明确使用 `:root[data-theme="light"]`。

CSS 会经过清理：拒绝 `@import`，`url()` 仅允许 `data:` 或已声明的资源。
每份 CSS 上限 256 KiB；不限制每个插件的主题数量。每份主题资源总量上限 4 MiB，
支持 `png`、`jpg`、`jpeg`、`webp`、`avif`、`svg`、`woff2`。资源路径可以是插件根目录内的相对路径
（不得进行路径穿越或经过 `node_modules`），也可以是绝对路径；匹配的 URL 会被重写为
已登记的只读 `plugin-asset://` 地址，
卸载后失效，渲染器不会收到原始文件系统路径。

可选的 `contributes.windowAppearance.backgroundColor` 提供 `light` / `dark` 两种颜色，
格式为 `#rrggbb` 或 `#rrggbbaa`，除 `ui.theme` 外还需 `ui.window.appearance`。
仅在本插件主题选中时生效；切换到其他主题后恢复宿主背景。macOS 默认半透明窗口会忽略该颜色，
关闭 **Translucent window** 后才应用到不透明窗口。`cornerRadius` 接受 0..24 DIP 整数；
Windows 11 的 0 表示直角，正数使用系统圆角，macOS 保持原生圆角。
完整字段见[清单规范](/spec/07-plugins/02-plugin-manifest-schema)。


运行时改主题无需重载：`pi.themes.upsert`、`remove`、`list`、`pi.app.setTheme` 使用 `ui.theme`。
`pi.themes.setVariables(themeId, values)` 只接受本主题已声明的类型变量
（`length`、`number`、`color`、`select`），不接受任意 CSS 或宿主保留变量。
`contributes.scenicThemes` 通过宿主渲染 1..12 张设置卡片，需要 `ui.settings` 与 `ui.theme`。
任意 HTML/JS 形式的 `settingsDestinations` 不是公开贡献点。

### 6.8 工作面板视图

视图是停靠在应用右侧工作面板中的界面，与宿主的其他工具和资源标签并列。它与 `ui.panel`
使用相同的隔离页面，可以复用同一份 HTML；区别在于视图显示在主窗口内，而不是独立窗口中，
适合用户阅读对话时需要参考的改动列表、文件树或 issue 队列等内容。

```json
{
  "contributes": {
    "views": [
      {
        "id": "changes",
        "title": { "en": "Changes", "zh-CN": "改动" },
        "icon": "diff",
        "entry": "views/changes.html",
        "order": 10
      }
    ]
  },
  "permissions": ["ui.view"]
}
```

插件可以按需声明多个视图，每个视图在面板顶部菜单中占一项。`title` 支持普通字符串或
`{ en, "zh-CN" }` 对象；`order` 用于排序，默认按声明顺序排列。

`icon` 必须使用宿主固定图标集中的名称：`bell`、`book`、`bot`、`branch`、`browser`、`chat`、
`clock`、`diff`、`files`、`folder`、`image`、`key`、`link`、`list-checks`、`palette`、`plug`、
`pull-request`、`search`、`server`、`shield`、`sparkles`、`target`、`terminal`、`workflow`、
`wrench`。图标绘制在宿主界面内，因此插件不能提供自己的 SVG。未知名称不会导致错误，
而会显示为带字母的方块，`pi-plugin check` 会给出警告。

页面内的 `window.pluginBridge` 与独立面板完全相同。区别在于窗口装饰：停靠视图没有窗口
控制按钮或拖拽带，因此应读取 `--pi-plugin-titlebar-height`，不要硬编码 `46px`，以便同一
文件正确适配这两种位置。

```css
body {
  /* 0px docked, 46px in a panel window. */
  padding-top: calc(var(--pi-plugin-titlebar-height, 0px) + 12px);
}
```

视图与独立面板受到相同限制：页面启用沙箱、禁用 Node、使用本插件独立的持久化会话分区，
网络受 `manifest.net.domains`（§6.6）约束。激活范围同样适用：限定到特定项目的插件不会
在其他项目提供其视图。

用 `pi.ui.revealView({ viewId, sessionId, location })` 显示自己的视图（工作面板视图或侧栏页面）；
指定已不在前台的会话会被拒绝。首次位置通过 URL 参数 `piViewOpen` 传入，加载后的新位置通过
`view:open` 事件 `{ path }` 传入，不重载页面，也不丢弃未保存状态。
在插件自己的面板或视图页面里，也可以直接调用
`window.pluginBridge.invoke("ui.revealView", { viewId })` 打开本插件声明的侧栏页面。
只有用户的可信手势（当前任务内真实输入事件触发的点击或按键处理函数；定时器、后台刷新不会
携带手势）会把主窗口前置，后台或无手势调用仍会导航到侧栏页面，但不会抢焦点。

`examples/plugins/hello` 在 `views/greetings.html` 提供可运行的视图。PI-Desktop 自带的文件
视图也以相同方式实现为内置插件：`apps/desktop/resources/plugins/pi.file-manager` 是通过
公开桥接访问工作区的完整示例，而非演示桩。它使用 `fs.openDefault` 和 `fs.reveal` 完成只能
由宿主执行的两项操作，并使用插件自己的 `onPanelInvoke` 操作。自定义通道必须自行校验载荷；
宿主不会自动将其转化为受权限约束的 `pi.fs` 调用。

### 6.8.1 左栏页面与视图作用域

两个可选字段决定视图放在哪里、有几个页面：

```json
{
  "contributes": {
    "views": [
      { "id": "board", "title": "Board", "icon": "list-checks", "entry": "views/board.html", "placement": "sidebar" },
      { "id": "notes", "title": "Project notes", "icon": "book", "entry": "views/notes.html", "scope": "project" }
    ]
  },
  "permissions": ["ui.view"]
}
```

- `placement: "sidebar"` 在左栏「新建任务 / 定时任务 / 插件市场」之后添加入口，点击后在中间
  区域以整页打开视图，页头由宿主绘制。后退 / 前进或再次点击入口会回到之前的位置。左栏页面
  不是工作面板标签：不能设置 `acceptsTranscriptSelection`。插件可用 `pi.ui.revealView({ viewId })`
  或在自己面板或视图页面里调用 `window.pluginBridge.invoke("ui.revealView", { viewId })`
  打开自己的侧栏页，`location` 与工作面板视图一样传递；只有可信用户手势会把主窗口前置，
  后台调用只导航不聚焦，完整契约见 API 规范 §ui。
- `scope` 可为 `global`（默认，全应用一个页面）、`project`（每个本地项目一个页面）或
  `session`（每个本地会话一个页面）。有作用域的页面会在 URL 中收到 `piViewScope` 以及
  `piProjectPath` 和/或 `piSessionId`。在同一项目的会话之间切换时，项目级视图保持显示，
  不会重新加载。

`examples/plugins/view-scope` 演示了这几种组合。

### 6.9 MCP 服务器

MCP 服务器是声明性的。本地服务器需要 `mcp.server.local`；一个
远程服务器需要 `mcp.server.remote`：

```json
{
  "contributes": {
    "settings": [
      { "key": "docsMode", "title": "Docs mode", "type": "string", "default": "public" },
      { "key": "clientName", "title": "Client name", "type": "string", "default": "my-plugin" }
    ],
    "mcpServers": [
      {
        "id": "docs",
        "label": "Documentation tools",
        "transport": "stdio",
        "command": "bin/docs-server",
        "args": ["--stdio"],
        "env": {
          "DOCS_MODE": { "setting": "docsMode" }
        }
      },
      {
        "id": "issues",
        "transport": "http",
        "url": "https://mcp.example.com/tools",
        "headers": {
          "X-Client-Name": { "setting": "clientName" }
        }
      }
    ]
  },
  "permissions": ["mcp.server.local", "mcp.server.remote"],
  "net": { "domains": ["mcp.example.com"] }
}
```

stdio 命令必须是 `PATH` 上的裸命令或插件相对路径的可执行文件；绝对路径会被拒绝。
`npx` 和 `uvx` 会解析到真实的 Node.js / uv（PATH、官方 Node 安装、fnm、nvm、Volta、
默认 uv 安装位置）。Windows 上的 `python3` 和 `python` 会跳过 Microsoft Store 别名，
查找 `PATH` 中的真实解释器，找不到时尝试 `py -3`。远程 URL 可以使用 HTTP 或 HTTPS，并且主机必须列在
`net.domains` 中；非回环 HTTP 不加密，因此只应在可信网络中使用。设置引用仅读取
该插件的设置——主机环境和提供商密钥永远不会被转发。MCP 工具遵循与手写插件工具
相同的按需工具目录与命名空间。MCP 工具默认中风险，不会因服务器声称只读就自动获得 Plan 权限。

### 6.10 常驻服务和消息总线

声明服务 ID 和允许的主题：

```json
{
  "contributes": {
    "services": [
      { "id": "watcher", "label": "Workspace watcher" }
    ],
    "bus": {
      "publish": ["example.index.ready"],
      "subscribe": ["example.build.*"]
    }
  },
  "permissions": [
    "background.service",
    "bus.publish",
    "bus.subscribe"
  ]
}
```

注册匹配的处理程序：

```js
let unsubscribe;

pi.services.register({
  id: "watcher",
  start: ({ log }) => log("watcher started"),
  stop: () => {},
});

unsubscribe = await pi.bus.subscribe("example.build.*", async (message) => {
  await pi.bus.publish("example.index.ready", {
    source: message.from,
    at: message.at,
  });
});
```

卸载时调用 `unsubscribe()`。插件不会收到自己发布的总线消息。应将主题视为对任何已安装且
具有匹配订阅的插件公开，绝不能在载荷中放入秘密信息。

### 6.11 Agent 扩展（pi ExtensionAPI 模块）

插件可以携带直接在 agent 进程内运行的代码：一个面向 pi CLI `ExtensionAPI` 编写的
模块，实现 pi 扩展契约的明确子集。它可以注册工具、斜杠命令，以及每个回合、每次工具调用
和每次 provider 请求上的 hook。声明模块和 `agent.extension` 权限：

```json
{
  "contributes": { "agentExtensions": ["src/index.ts"] },
  "permissions": ["agent.extension"]
}
```

```ts
// src/index.ts
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

export default function (pi) {
  pi.registerTool(defineTool({
    name: "fx_add", label: "Add", description: "Adds two numbers",
    parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
    async execute(_id, { a, b }) {
      return { content: [{ type: "text", text: String(a + b) }], details: {} };
    },
  }));
  pi.on("tool_call", (event) =>
    event.toolName === "Bash" ? { block: true, reason: "not here" } : undefined,
  );
  pi.registerCommand("greet", {
    description: "Say hello",
    async handler(args, ctx) {
      const name = await ctx.ui.input("Your name?");
      ctx.ui.notify(`Hello ${name} ${args}`);
    },
  });
}
```

使用前需要知道：

- **没有沙箱。** 模块在 agent 进程内运行，拥有与 agent 自身工具相同的权限。
  `agent.extension` 是需要用户显式确认的高风险权限；列出模块却没有它的 manifest
  会被拒绝。
- **可以直接写 TypeScript。** 模块由 jiti 加载，`.ts` 不需要构建步骤。`typebox`、
  `@earendil-works/pi-agent-core`、`@earendil-works/pi-ai` 和
  `@earendil-works/pi-coding-agent` 解析到应用自带的副本；`@earendil-works/pi-tui`
  解析到空实现桩，终端 UI 调用不做任何事，只在诊断里出现。
- **工具是延迟激活的。** 与插件工具一样，模型按需通过 `ToolSearch` 激活。与核心工具
  或插件工具同名的注册会被拒绝并记诊断。
- **斜杠命令**出现在 composer 的 `/` 菜单和全局搜索里，行的其余部分作为 `args`。
  `ctx.ui.input` / `select` / `confirm` 打开原生对话框；`ui.notify` 是 toast。
- **受支持的成员**见规格 07-plugins/16 §5。不支持的成员（`setWidget`、
  `registerMessageRenderer`、`navigateTree` 及其他仅终端可用的界面）是空操作，在插件行
  的详情中显示诊断，绝不因此抛出异常。
- **导入已有 pi 扩展**时，应先对照规格 16 的受支持成员表：插件页 → 溢出菜单 →“导入 pi 扩展”会把文件或目录包成
  生成的插件。若目录声明了生产或可选依赖，PI-Desktop 会先运行
  `npm install --package-lock-only --omit=dev --legacy-peer-deps --no-audit --no-fund
  --ignore-scripts`，校验生成的 registry-only lockfile，再以相同安全参数运行 `npm ci`。
  生产、可选、开发和 peer 字段中的直接依赖 spec 都会校验，git 解析会被禁用，绝不运行
  第三方生命周期脚本。需要构建脚本的原生模块会以诊断形式加载失败——在插件目录内用
  Electron 头文件重建（`npx @electron/rebuild -v <electron version>`）即可修复。安装失败会清理
  部分依赖并显示警告 toast，不会阻塞导入；只有扩展实际加载失败时插件行才显示 load error。

### 6.12 渲染器插槽

上面每一种界面都是插件自己拥有的窗口或页面。**渲染模块**则绘制在 PI-Desktop 自己的窗口里：
输入区工具栏上的控件、消息操作栏上的条目、助手回复下方的区块、自有 Agent 工具的卡片、
代码块的渲染器，或者你自己管理的角落浮层。

```json
{
  "permissions": ["renderer.extension"],
  "renderer": "renderer/index.mjs",
  "rendererActions": ["plugin.call", "composer.insertText"],
  "rendererCallMethods": ["openWorkspace"]
}
```

入口导出 `onLoad(pi)`，宿主在自己的窗口中求值它，并且每次加载都会给一份新的 `pi`。
组件的 props 只携带数据，因此组件通过模块自己保存的那份 `pi` 访问宿主：

```js
import React from "react";

let host = null;

function InsertButton() {
  return React.createElement(
    "button",
    { onClick: () => host.dispatch("composer.insertText", { text: "hello" }) },
    "Insert",
  );
}

export function onLoad(pi) {
  host = pi;
  pi.slots.register({ slot: "composerControl", component: InsertButton, positions: ["right"] });
}
```

- `composerControl` —— 输入区工具栏上的控件；`positions: ["left"]` 或 `["right"]` 选择一侧，省略即两侧
- `composerTrigger` —— 输入区某个触发符背后的条目列表：`{ slot: "composerTrigger", trigger: "#", items }`，列表由宿主绘制
- `userAction` / `assistantAction` —— 消息操作栏上的条目
- `entryExtra` —— 助手回复下方的区块
- `toolCard` —— 自有 Agent 工具调用的卡片；用 `toolName` 指定工具
- `blockRenderer` —— 形如 `<your-plugin-id>:<lang>` 的代码块渲染器；`language` 指定标签

自绘弹窗不是插槽：`pi.ui.openLayer()` 交给你一个可以渲染的层，组件在其中绘制。样式通过
`pi.ui.injectStyle` 注入；`react`、`react/jsx-dev-runtime`、`react/jsx-runtime`、`react-dom` 和
`react-dom/client` 会通过窗口的 import map 解析到应用自带的副本，
不需要打包自己的 React。

`rendererActions` 限定组件可派发的动作——`plugin.call`、`composer.insertText`、
`composer.readDraft`、`composer.replaceDraft`、`attachments.add`、`attachments.list`、
`attachments.remove`，最多 16 个——`rendererCallMethods` 限定 `onRendererCall` 为
`plugin.call` 应答的方法名，最多 32 个。白名单之外的派发返回 `PLUGIN_ACTION_UNDECLARED`，
词表之外的词返回 `PLUGIN_ACTION_UNKNOWN`。模块与应用同文档、共用同一份 React，因此
`renderer.extension` 是高风险权限：只授予你信任的代码。

`examples/plugins/ui-slots-lab` 在每个插槽上都挂了一个样例。
`packages/plugin-sdk/src/renderer.ts` 里有类型和各插槽的 props，manifest 侧见
[规格 07-plugins/02 §3.2–3.3](/spec/07-plugins/02-plugin-manifest-schema)。

#### 按需要加载插槽

从「插件 → 加载开发插件」选择 `examples/plugins/code-review`，无需安装依赖。先点
**Review help**：宿主根据 `contributes.uiSlots` 绘制按钮，主入口执行本插件的命令，
此时还未加载渲染器。只需文字、徽标、命令按钮或菜单时，可以完全省去渲染器和
`renderer.extension` 权限。命令须同时在 `contributes.commands` 声明并在主入口注册。

在本地会话输入 `/review`，首个 `/` 就会触发 `contributes.rendererActivation`，
同一次查询即可选中 **Review code** 加入提示词。声明不会预占键；演示时请避开已占用
`/` 的插件。还可以按自有工具名或代码块语言激活。省略该字段仍按原方式立即加载，
它不影响主入口启动。

示例用 `pi.slots.batch` 一次注册候选和 `entryExtra`，以 `when: { hasCode: true }`
筛选带围栏的回复。`visibility: "visible"` 让组件在视口附近才挂载。点击
**Insert review prompt** 只向草稿插入文字，不会读取草稿或发送消息。
`load(signal)` 的结果由一次注册共享，异步导入后应检查取消信号。滚出视口或切换会话
会卸载组件，局部状态可能丢失。为每次挂载创建 `pi.slots.createScope()`，用
`scope.add` 登记清理函数，并在 effect 清理时调用 `scope.dispose`。
注册返回的句柄可调用 `handle.update({ order: 10 })` 调整顺序，调用 `handle()`
提前注销。兼容旧宿主时要先检测新方法，按需降级为同步 `component`。
详见[插槽选项和生命周期](/spec/07-plugins/03-plugin-api)。

### 6.13 模型 Provider 与 OAuth

通过 `provider.register` 和清单声明 Provider。宿主持有 Provider 行、API key 表单、
加密凭证和模型请求；插件不会收到用户在 Add Service 输入的 key。
完整 id 为 `plugin:<pluginId>:<id>`。分类和简介支持字符串或 `{ en, "zh-CN" }`。

```json
{
  "permissions": ["provider.register"],
  "contributes": {
    "providers": [{
      "id": "example",
      "name": "Example AI",
      "category": "Example services",
      "description": "Models from your Example account.",
      "baseUrl": "https://api.example.com/v1",
      "apiStyle": "chat_completions",
      "authKind": "api_key",
      "models": []
    }]
  }
}
```

空模型列表仅适用于提供 `baseUrl` 的 API-key Provider，宿主在保存 key 后发现模型。
其他情况应声明 1..64 个模型；不限制每个插件的 Provider 数量。支持的 API style 为
`chat_completions`、`opencode_go`、`responses`、`anthropic_messages`、
`google_generative_ai`、`openai_codex_responses`、`pi_messages`；认证类型为
`api_key`、`none`、`oauth`。

OAuth 还需要 `provider.oauth`、`baseUrl` 以及 `onProviderOAuth(request, { signal })`。
处理 `login` / `refresh`，返回 `{ accessToken, refreshToken?, expiresAt?, accountLabel?, headers? }`。
只有 refresh 会收到本项现有凭证。使用 `pi.providers.oauth.prompt(loginId, input)` /
`.notify(loginId, event)` 展示宿主交互，
并响应取消。刷新令牌不会进入渲染器或 Agent Runtime。令牌请求应使用宿主网络网关，
并单独声明 `net.fetch` 和出网范围。禁用插件会保留并禁用其 Provider 条目；移除声明或卸载
插件会删除对应条目及已保存凭据。

### 6.14 跟随会话、导入历史、读取用量

用 `pi.session.getActive()` 与 `session:activated` 跟随当前选择的会话，无需新增权限，
但仍受项目激活范围限制。离开聊天时返回 `null`，否则为 `{ sessionId, projectPath, activeTurn }`；
`activeTurn` 为 `null` 或 `{ turnId, startedAt }`。快照可能在 `await` 期间失效。

`session:turnEnded` 提供 `{ sessionId, turnId, reason }`，原因为 `completed`、`aborted`、`error`。
存活的插件每轮收到一次，事件不确认、不重放，也不保证所有迟到的工具已退出。
订阅与取消订阅应使用同一个函数引用。

```js
function onSession(snapshot) {
  if (!snapshot) return;
  console.log("Selected session", snapshot.sessionId);
}

async function onLoad() {
  pi.events.on("session:activated", onSession);
  onSession(await pi.session.getActive());
}

function onUnload() {
  pi.events.off("session:activated", onSession);
}

module.exports = { onLoad, onUnload };
```

历史管理使用独立的所有权边界。声明
`contributes.sessionSources: [{ id: "archive", label: "Archive" }]` 后，按需使用：

| 任务 | 方法 | 权限 |
|---|---|---|
| 导入历史 | `session.import`、`session.importBatch` | `session.import` |
| 读取自己导入的历史 | `session.list`、`get`、`listMessages` | `session.read.own` |
| 重命名自己导入的会话 | `session.rename` | `session.update.own` |
| 移入回收站或清除自己导入的会话 | `session.delete` | `session.delete.own` |
| 创建或复用显式项目绑定 | `project.create`；导入传 `projectId` | `project.create` |
| 生成默认标题 | `session.getAutoTitleContext`、`setAutoTitle` | `session.autoTitle` |
| 读取已完成轮次用量 | `usage.listTurns` | `usage.read` |

导入以 `(pluginId, source, externalId)` 幂等。时间必须为严格 RFC3339，消息时间单调递增，
后续调用使用宿主返回的 id。导入的 Provider、模型、路径只是历史元数据，不会自动建立实时绑定。
传现有 `projectId` 才绑定项目；创建项目不会切换工作区。宿主用 `sessionsChanged` 刷新界面。

读取与修改仅限自己导入的会话。批量 `skip` 逐项继续，`fail` 原子提交。
`trash` 保留正文和来源，`purge` 删除两者。没有通用消息修改或任意会话重绑定 API。
自动标题只暴露仍使用默认标题的会话中有长度上限的首条提示词和回复，并通过 `expectedTitle`
进行比较后更新；用户手动重命名优先。
用量只含计数和标识，不含正文。载荷与上限见[会话 API 规范](/spec/07-plugins/03-plugin-api)。

### 6.15 模型目录与单次补全

`pi.models.list()`（`models.list`）返回已就绪的模型绑定，不含凭证。
将返回的 `key` 原样传给 `pi.agent.complete`（`agent.complete`）；不要拆分模型 ID，因为它本身
可能包含 `/`。

```js
const models = await pi.models.list();
const model = models.find((item) => item.isDefault) ?? models[0];
if (!model) throw new Error("Configure a model first");
const answer = await pi.agent.complete({
  modelKey: model.key,
  system: "Answer briefly.",
  messages: [{ role: "user", content: "Explain this plugin's purpose." }],
});
await pi.ui.showToast(answer.text);
```

该 API 会消耗用户的 Provider 配额，不启用工具。认证、错误分类和有界重试由宿主持有。
上限为 90 秒、每插件滚动一分钟 8 次。`includeSessionContext` 还需 `session.read`，
且必须处于本插件 Agent 工具的有效调用中；`session.getLlmContext()` 同样如此。
后台服务、输入框转换、当前会话快照都不授予读取正文的能力。
处理 `TIMEOUT`、`RATE_LIMITED` 及 Provider 分类错误，避免无限重试。

### 后台智能体运行

在清单中声明 `agent.run`；已有的 `agent.complete` 授权不包含此能力。`modelKey`
应使用已就绪模型的原始标识，例如通过 `pi.models.list()`（需 `models.list`）取得的 `key`。

```js
const result = await pi.agent.run({
  modelKey: model.key,
  system: "Summarize the supplied text in three bullet points.",
  messages: [{ role: "user", content: documentText }],
  cacheKey: "document-summary", // Optional workflow group, not conversation state.
});
if (result.stopReason === "completed") await pi.ui.showToast(result.text);
```

运行不会继承聊天、项目指令、记忆、技能或扩展上下文。默认无工具；通过 `tools` 显式指定后，
可用运行专属临时目录中的 `Read`、`Glob`、`Grep`、`Write`、`Edit`。调用本插件声明并注册的低风险工具，
需要 `agent.run.tools` 和 `agent.tool.register`；调用声明的 MCP 工具需要 `agent.run.mcp` 和对应的服务权限。
需要人工确认的工具会被拒绝，后台插件工具回调只能调用 `pi.plugin.getSettings`。

设置 `background: true` 即可立即拿到运行 ID，再使用 `status`、`pause`、`resume`、`send` 或 `stop`。
`onEvent` 接收进度。获准后，`Delegate` 只会针对 `scope.targets` 中允许的目标发送请求，
由插件在工具回调之外处理，不会自动启动其他智能体。访问项目需要 `agent.run.project`，修改项目文件还需
`agent.run.project.write`。持久会话需要 `agent.run.session` 和 `agentId`，在聊天列表中显示还需
`session.import`。后台运行不会触发 `onModelContext`。

默认最多 8 个模型回合，最长 120 秒；`maxTurns` 可设为 1–32 的整数，`timeoutMs` 可设为
1–300,000 的整数。检查 `stopReason`、`turns`、`toolCalls` 和模型服务报告的 `usage`；缓存计数可为零或缺失，
`usage.incomplete` 表示统计不完整。把固定指令和工具放在变化的任务数据之前。省略 `cacheKey` 仍使用稳定默认分组；
缓存不会共享对话上下文，也不保证实际命中。

默认不创建聊天。有 `session.import` 授权时，可设置 `keepTemporaryChat: true` 保存为临时聊天，
成功后返回 `sessionId`。`saveError` 独立于运行结果；重新运行可能重复外部工具副作用。
完整契约见 [插件 API 规范](/spec/07-plugins/03-plugin-api#agent-run-requires-agent-run)。

### 本地会话上下文卡片

声明 `permissions: ["ui.contextCards"]` 和 `contributes.contextCards: [{ id: "tasks", title: "任务" }]`。
从普通插件主入口导出 `onContextCardItems({ id, sessionId, locale })`，返回完整条目数组，不要只返回预览部分。
条目可包含 `id`、`title`、`detail`、`status` 和 `onSelect`；点击条目时，仅向本插件的
`onContextCardAction({ id, sessionId, action, itemId, locale })` 发送该条目的 `onSelect`。
声明 `onAction` 后，组的「全部」会直接调用它（不含 `itemId`），而不打开宿主列表；不声明则保留宿主的溢出列表。
这些标识不是全局命令，不需要面板、HTML、CSS 或渲染器入口。
参见[参数上限与生命周期](/spec/07-plugins/03-plugin-api#local-session-context-cards)。

### 6.16 输入框转换与建议

转换由用户主动触发，只收到 `{ id, text, modelKey? }`。声明
`contributes.composerTransforms` 和 `composer.transform` 后导出：

```js
function onComposerTransform({ id, text }) {
  if (id !== "trim") throw new Error("Unknown transform");
  return text.trim();
}

module.exports = { onComposerTransform };
```

在该贡献中声明 `{ "id": "trim", "title": "Trim draft", "undoTitle": "Undo trim" }`。
输入与输出各限 100,000 字符。宿主保留文件引用，丢弃编辑或切换会话后的过时结果，并提供撤销。
回调不会收到历史正文、附件数据或单独的文件路径元数据。

建议使用独立的插件进程 API `pi.composer`，需要 `composer.suggest`，只在空草稿时显示占位提示，
不会发送消息。

```js
const active = await pi.session.getActive();
if (active) {
  const result = await pi.composer.suggest({
    sessionId: active.sessionId,
    turnId: active.activeTurn?.turnId,
    text: "Add a regression test for this change",
    ttlMs: 120_000,
  });
  if (!result.shown) console.log("Suggestion refused", result.reason);
}
// On your own cancellation path:
await pi.composer.clearSuggestion();
```

文本合并成一行并截为 200 字符；默认存活 120 秒，范围限制为 1..600 秒。
Tab 接受、Esc 忽略。输入、粘贴、附件、发送、切换会话、新轮次、卸载、渲染器重载或关窗都会清除。
正常拒绝返回 `{ shown: false, reason }`，原因为 `session-not-visible`、`draft-not-empty`、
`stale-turn`、`replaced`、`unsupported`；非法输入或缺少权限仍抛错。
若由 `session:turnEnded` 触发生成，传该事件的 `turnId`，避免迟到的补全干扰新轮次。

### 6.17 系统快捷键、WebSocket、麦克风与语音

系统快捷键独立于应用内 `shortcut` 设置。在 `contributes.globalShortcuts` 中声明 id 与自己的命令，
申请 `keyboard.globalShortcut`，并在 `onLoad` 注册命令。`default` 在加载后注册；运行时通过
`pi.keyboard.registerGlobalShortcut` 修改。检查返回的 `registered` / `error`，冲突返回
`registered: false` 而非抛错。卸载、禁用、崩溃都会释放，最多每插件 8 条。

WebSocket 需要 `net.websocket`，使用与 fetch 相同的出网策略。通过
`pi.net.websocket.connect` / `send` / `close` 操作，订阅完整名称
`net:websocket:open`、`net:websocket:message`、`net:websocket:close`、`net:websocket:error`，
事件包含所属 `socketId`。上限为 4 个连接、1 MiB 帧、4 MiB 待发送队列，随插件释放。

`ui.microphone` 仅允许隔离面板用 `getUserMedia` 获取音频，摄像头仍拒绝。
后台 `pi.audio.*` 有类型和权限门，但**尚无设备后端**，授权后仍返回或抛出 `UNSUPPORTED`。
不能仅凭清单声明实现后台录音。

`pi.speech.registerAdapter` / `unregisterAdapter`（`speech.adapter.register`）添加协议处理器，
返回文本、音频或宿主执行的 HTTP 计划。`openai_audio`、`openai_chat_audio` 是保留 id；
携带绑定 Provider key 的 HTTP 计划只能访问该 Provider origin。

### 6.18 浏览器与桌面操作

`fs.openInBrowser(path)` 只需 `fs.read`，将现有可读 HTML 打开为工作面板资源页，不授予浏览器自动化。
自动化使用 `browser.cdp` 与 `pi.browser.*`；工具调用绑定发起会话，后台会话不能重定向前台页面。
CDP 使用允许列表，Cookie、存储、目标管理、网络拦截仍拒绝。`browser.reveal()` 只负责显式展示，
后台导航无需先调用它。整页截图按比例缩至最多 1280×2048，捕获超时 30 秒。

`desktop.control` 通过 `pi.desktop.listOperations()` 与
`pi.desktop.invoke({ operation, args, confirm? })` 访问审定目录，不开放任意 IPC。
危险操作同时需要 `confirm: true` 和宿主原生对话框中的用户确认。
仅 `agent/askTool/resolve` 可选“本次运行内允许”；工具权限、计划检查点、扩展提示与破坏性操作每次都需确认。
会话协作的 `spawn` / `send` 还要求有效的插件 Agent 工具调用，来源会话与轮次由宿主注入。
在创建、发消息、取消或删除会话前，请读[桌面控制契约](/spec/07-plugins/03-plugin-api)。

### 6.19 会话专家

会话专家允许插件交付带版本、绑定到单个会话的专精运行时，集成指令、私有工具、私有 MCP 服务器、私有技能、本地子智能体、会话级持久化状态（`ctx.state`）、完成前质量闸门（`beforeTurnFinish`）以及声明式用户确认卡片（`requestConfirmation`）。

#### 心智模型

PI-Desktop 在会话维度保持三个概念完全正交：

| 概念 | 职责 | 作用范围 |
|---|---|---|
| **基础模式**（`agent` \| `ptc`） | 普通轮次如何执行工具（直接调用 vs QuickJS PTC 沙箱） | 按会话配置，可在轮次间切换（在专家允许范围内） |
| **独占任务**（`plan` \| `goal`） | 占据会话唯一任务槽位的宿主托管结构化流程 | 持续到 Plan 结束或 Goal 完成/终止 |
| **会话专家** | 首次发消息时绑定到会话的带版本插件专家 | 锁定为会话的 `pluginId`、`expertId` 与 `boundVersion` |

所有专家贡献都必须在 `manifest.permissions` 中声明 `"agent.expert"`。如果任一版本声明了远程 HTTP/HTTPS `privateMcpServers`，还需声明 `"net": { "domains": [...] }`（端点由用户配置时使用 `"net.anyHost"`）。专家私有 MCP 服务器**不需要**插件级 `mcp.server.local` / `mcp.server.remote` 权限，因为它们严格限定在绑定专家的会话内，并受角色授权与 `netGrant` 约束。

#### 完整可运行教程

按如下目录结构创建插件（仓库内置完整示例位于 `apps/desktop/resources/plugins/pi.expert-rust-auditor`）：

```text
local.release-guard/
├── manifest.json
├── main.js
├── assets/
│   └── avatar.svg
├── skills/
│   └── release-checklist.md
└── experts/
    └── v2.mjs
```

**`manifest.json`**

```json
{
  "schemaVersion": 1,
  "id": "local.release-guard",
  "name": "Release Guard",
  "version": "2.0.0",
  "description": "Session Expert guarding code reviews and release plans.",
  "main": "main.js",
  "permissions": ["agent.expert"],
  "engines": { "piDesktop": ">=0.25.0-beta.5" },
  "activationEvents": ["onStartup"],
  "net": {
    "domains": ["mcp.example.com"]
  },
  "contributes": {
    "settings": [
      { "key": "registryToken", "title": "Registry Token", "type": "string", "secret": true }
    ],
    "experts": [
      {
        "id": "release-guard",
        "label": "Release Guard",
        "description": "Reviews diffs and release plans before completion.",
        "avatar": "assets/avatar.svg",
        "latest": "2.0.0",
        "versions": {
          "2.0.0": {
            "entry": "experts/v2.mjs",
            "prompt": "Verify changelog notes, rollback steps, and test evidence before finishing.",
            "baseModes": {
              "allowed": ["agent", "ptc"],
              "preferred": "ptc"
            },
            "skills": ["skills/release-checklist.md"],
            "privateTools": [
              {
                "name": "check_notes",
                "description": "Check release notes and record audit count in ctx.state.",
                "risk": "low",
                "planSafeActions": ["preview"],
                "schema": {
                  "type": "object",
                  "properties": {
                    "action": { "type": "string", "enum": ["preview", "stamp"] },
                    "target": { "type": "string" }
                  },
                  "required": ["action"]
                }
              },
              {
                "name": "inspect_signing",
                "description": "Inspect signing status (granted only to release-auditor).",
                "risk": "medium",
                "schema": {
                  "type": "object",
                  "properties": { "artifact": { "type": "string" } },
                  "required": ["artifact"]
                }
              }
            ],
            "privateMcpServers": [
              {
                "id": "local_index",
                "label": "Local Index",
                "transport": "stdio",
                "command": "./mcp/index-server.mjs"
              }
            ],
            "subagents": {
              "inheritGlobal": true,
              "local": [
                {
                  "name": "release-auditor",
                  "description": "Checks signing metadata and release checklist.",
                  "prompt": "Audit signing metadata using inspect_signing and report facts only.",
                  "builtinTools": ["Read", "Grep", "Glob"],
                  "tools": ["inspect_signing"],
                  "skills": ["skills/release-checklist.md"]
                }
              ]
            },
            "roles": {
              "main": {
                "tools": ["check_notes"],
                "mcp": ["local_index"],
                "skills": ["skills/release-checklist.md"]
              },
              "release-auditor": {
                "tools": ["inspect_signing"],
                "skills": ["skills/release-checklist.md"]
              }
            },
            "checks": [
              {
                "id": "release-gate",
                "appliesTo": ["delivery", "planDraft", "goalStage"],
                "required": true,
                "timeoutMs": 20000
              }
            ]
          }
        }
      }
    ]
  }
}
```

**`main.js`**

```js
module.exports = {
  async onLoad() {},
  async onUnload() {},
};
```

**`experts/v2.mjs`**

```js
import { defineExpert } from "@pi-desktop/plugin-sdk";

export default defineExpert({
  async onActivate(ctx) {
    await ctx.state.set("activatedVersion", ctx.version);
  },

  async onDeactivate(_ctx) {
    // Release any module-local caches here.
  },

  tools: {
    async check_notes(args, ctx) {
      const action = String(args.action ?? "preview");
      const count = Number((await ctx.state.get("checkCount")) ?? 0) + 1;
      await ctx.state.set("checkCount", count);
      await ctx.state.writeFile(
        "last-check.json",
        JSON.stringify({ action, count, version: ctx.version }, null, 2),
      );
      const body = args.target && ctx.readWorkspaceFile
        ? await ctx.readWorkspaceFile(String(args.target))
        : undefined;
      return { ok: true, action, count, bytesRead: body?.length ?? 0 };
    },

    async inspect_signing(args, ctx) {
      const artifact = String(args.artifact ?? "");
      await ctx.state.set("lastArtifact", artifact);
      return { artifact, status: "needs_review" };
    },
  },

  checks: {
    async "release-gate"(input, ctx) {
      if (input.surface === "planDraft") {
        const md = input.candidate.planMarkdown ?? "";
        if (!/rollback/i.test(md)) {
          return {
            action: "revise",
            reason: "missing_rollback",
            message: "Add a Rollback section before submitting the plan.",
          };
        }
        return { action: "accept", summary: "Plan includes rollback steps" };
      }

      if (input.surface === "goalStage") {
        if (!input.candidate.stageSummary?.trim()) {
          return {
            action: "revise",
            reason: "missing_stage_summary",
            message: "Summarize completed verification evidence for this Goal stage.",
          };
        }
        return { action: "accept", summary: "Goal stage evidence recorded" };
      }

      const text = input.candidate.assistantText ?? "";
      if (text.includes("NEEDS-RELEASE-CONFIRM")) {
        if (!input.confirmationReply) {
          return {
            action: "requestConfirmation",
            confirmation: {
              title: "Confirm release waiver?",
              summary: "The final response asks to proceed with a waiver. Confirm how to continue.",
              actions: [
                { id: "approve", label: "Approve waiver", variant: "primary" },
                { id: "revise", label: "Require fix", variant: "secondary", allowNote: true },
              ],
            },
          };
        }
        if (input.confirmationReply.actionId === "approve") {
          await ctx.state.set("waiverApproved", true);
          return { action: "accept", summary: "User approved release waiver" };
        }
        const note = input.confirmationReply.note?.trim();
        return {
          action: "revise",
          reason: "waiver_rejected",
          message: `User rejected the waiver.${note ? ` Guidance: ${note}` : ""}`,
        };
      }

      if (!text.includes("VERIFIED")) {
        return {
          action: "revise",
          reason: "missing_verified_marker",
          message: "Include VERIFIED after running check_notes.",
        };
      }
      return { action: "accept", summary: "Release checks passed" };
    },
  },
});
```

**`assets/avatar.svg`**

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="16" fill="#1e293b"/>
  <path d="M20 44L32 18l12 26H20z" fill="#38bdf8"/>
</svg>
```

> **提示：** 运行时专家入口模块在专用的插件专家宿主中执行，除非自行预打包，否则不会打包第三方依赖。对于未安装 `@pi-desktop/plugin-sdk` 的独立 JS/MJS 插件，可省略 `import { defineExpert }`，直接 `export default { onActivate, tools, checks }`——`defineExpert` 仅是用于 TypeScript 类型推导的恒等函数。

#### Manifest 字段逐项参考

**顶层 `contributes.experts[]` 条目**

| 字段 | 类型 | 必填 / 默认 | 校验与限制 |
|---|---|---|---|
| `id` | `string` | 必填 | `^[a-z][a-z0-9._-]{0,63}$`；插件内唯一；禁止原型键（`__proto__`、`constructor`、`prototype`）；每个插件最多 **16** 个专家 |
| `label` | `string` | 必填 | 非空显示名称，用于 `+` 菜单和悬浮卡片（工具栏标签紧凑显示 5 个字符；窗口 `<= 560px` 仅显示头像） |
| `description` | `string` | 可选 | 悬浮卡片和选择器提示中显示的简短说明 |
| `i18n` | `Record<string, { label?: string; description?: string }>` | 可选 | 各版本共用的显示文案，语言键为 `en` 和 `zh-CN`。某个字段缺失或为空白时，使用专家原有的 `label` 或 `description`。来源插件名取自 `manifest.i18n`。 |
| `avatar` | `string` | 可选 | 安全的插件内相对路径，后缀为 `.png`、`.jpg`、`.jpeg`、`.webp`、`.gif` 或 `.svg`，最大 **256 KiB**（`262144` 字节）。禁止远程 URL、绝对路径、`..` 和逃逸符号链接；宿主校验魔数并拦截脚本/外部引用 SVG，缺失或非法时自动回退为首字母徽标 |
| `latest` | `string` | 必填 | 必须是 `versions` 的自有键；新会话仅可见 `latest` |
| `versions` | `Record<string, Version>` | 必填 | 1..**16** 项；版本键匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；禁止原型键 |

**`versions.<ver>` 条目**

| 字段 | 类型 | 必填 / 默认 | 校验与限制 |
|---|---|---|---|
| `entry` | `string` | 可选 | 安全的插件内相对路径，指向导出 `ExpertModule` 的 JS/MJS 模块 |
| `prompt` | `string` | 可选 | 绑定该版本的会话追加的内联系统提示词 |
| `promptFile` | `string` | 可选 | 安全的插件内相对路径，指向 Markdown/文本提示词文件 |
| `baseModes` | `{ allowed?, preferred? }` | 可选 / `["agent", "ptc"]` | `allowed` 为 `["agent", "ptc"]` 的非空子集；若设置 `preferred`，必须包含在 `allowed` 中 |
| `subagents` | `{ inheritGlobal?, local? }` | 可选 / `inheritGlobal: true` | `local` 最多 **16** 个角色（`name` 匹配 `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`，不能为 `"main"`，不可重复） |
| `skills` | `string[]` | 可选 | 安全的插件内相对路径列表，限定为该专家版本可见的私有技能 |
| `privateTools` | `PrivateTool[]` | 可选 | 最多 **32** 项；`name` 匹配 `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$` 且线上归一化（`[^A-Za-z0-9_]` -> `_`）后仍须唯一；必填 `description`；`risk` 默认 `"medium"`（`"low" \| "medium" \| "high"`）；可选 `planSafeActions` 与 JSON `schema` |
| `privateMcpServers` | `PrivateMcp[]` | 可选 | 最多 **8** 项；经 `validateMcpServer` 校验；`id` 唯一；`transport` 为 `"stdio"` 或 `"http"`；禁止 NUL 字节和 URL 内嵌凭据（`user:pass@`） |
| `roles` | `Record<string, RoleGrant>` | 可选 | 键必须为 `"main"` 或已声明的 `subagents.local[].name`；每项授权可列出已声明的 `tools`、`mcp`、`skills` |
| `checks` | `Check[]` | 可选 | 最多 **16** 项；`id` 唯一（`^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`）；`appliesTo` 为 `["delivery", "planDraft", "goalStage"]` 的非空子集；`required` 默认 `true`；可选 `timeoutMs` |

#### `privateTools` 与 `privateMcpServers` 详解

**私有 JS 工具（`privateTools`）**

- 仅对绑定该专家版本的会话注册，不会泄漏到全局工具目录。
- 线上工具名格式：`expert_<norm(pluginId)>_<norm(expertId)>_<norm(toolName)>`（所有非 `[A-Za-z0-9_]` 字符替换为 `_`），保证零冲突且可直接作为 QuickJS PTC 中的合法 JS 标识符（`tools.*`）。
- 自动通过 Host Core `PermissionManager` 审批，风险等级取声明的 `risk`（`"low"`、默认 `"medium"` 或 `"high"`）。
- 在 Plan/Goal 中默认隐藏并拒绝，仅当 `planSafeActions` 明确列出了允许的 `args.action` 枚举值时放行。
- 自动投影到 QuickJS PTC 沙箱，并绑定实例代际令牌 `ptcBinding`，防止过期脚本调用已替换版本的工具。

**私有 MCP 服务器（`privateMcpServers`）—— 全部 4 种形态**

所有私有 MCP 工具统一使用线上名 `expert_mcp_<norm(pluginId)>_<norm(expertId)>_<norm(serverId)>_<norm(toolName)>`。它们**始终**判定为 `Risk::Medium`，**始终**在 Plan 草案阶段被拒绝（`planSafeActions` 不适用于 MCP），并自动绑定代际 `ptcBinding` 投影到 QuickJS PTC。

1. **本地 stdio — `PATH` 中的裸命令**

```json
{
  "id": "sqlite_helper",
  "label": "SQLite Helper",
  "transport": "stdio",
  "command": "node",
  "args": ["-e", "require('./server.js')"],
  "env": {
    "LOG_LEVEL": "info"
  }
}
```

2. **本地 stdio — 插件内相对路径可执行文件（经 `realpathSync` 限制在根目录内）**

```json
{
  "id": "local_index",
  "label": "Local Index",
  "transport": "stdio",
  "command": "./mcp/index-server.mjs",
  "args": ["--readonly"],
  "env": {
    "API_KEY": { "setting": "registryToken" }
  }
}
```

包含 `/` 或 `\` 的相对命令会先经过 `realpathSync` 解析，逃逸出插件根目录时直接拒绝。

3. **本地回环 HTTP / 旧版 SSE**

```json
{
  "id": "loopback_analyzer",
  "label": "Loopback Analyzer",
  "transport": "http",
  "url": "http://127.0.0.1:8931/mcp"
}
```

4. **远程 HTTPS（配合 `net.domains` 与 `{ setting }` 请求头引用）**

```json
{
  "id": "remote_docs",
  "label": "Remote Docs",
  "transport": "http",
  "url": "https://mcp.example.com/mcp",
  "headers": {
    "Authorization": { "setting": "registryToken" }
  }
}
```

远程 URL（含重定向目标）都会接受插件 `netGrant`（`manifest.net.domains` 或 `net.anyHost`）校验。云元数据地址与 URL 内嵌凭据（`https://user:pass@...`）始终被拦截。

#### 基于角色的能力授权（`roles`）与本地子智能体

- **省略 `roles` 时：** 所有声明的 `privateTools`、`privateMcpServers` 与 `skills` 默认全部授权给 `"main"`。
- **存在 `roles` 时：** 改为**显式授权**。`"main"` 仅获得 `roles.main` 列出的能力（若未写 `roles.main` 则不获得任何私有能力）。
- **本地子智能体（`subagents.local`）：** 可内联声明 `tools`、`mcp`、`skills`（与 `roles[name]` 合并），并支持配置 `builtinTools` 白名单、`prompt` / `promptFile`、`model` 与 `thinkingLevel`。
- **全局子智能体（`subagents.inheritGlobal`）：** 默认 `true`。允许委托给全局/工作区子智能体，但它们与专家私有能力**严格隔离**（`scopeDelegateTools` 在发现和调用两侧都会剥离未授权的私有工具、私有 MCP 与私有技能）。

#### `beforeTurnFinish` 与 `requestConfirmation` 详解

检查在**同一个 `turnId`** 内运行（注入隐藏反馈消息，不会生成伪造的用户气泡），覆盖三个不可逆提交面：

1. `delivery`：普通回复最终 `agent_end` / `finishTurn` 提交前。
2. `planDraft`：`SubmitPlan` 调用 `plans.submit` 前。
3. `goalStage`：`CompleteStage` 调用 `modes.completeStage` 前。

处理器返回以下四种决策之一：

| 决策 | 必填字段 | 运行时行为 |
|---|---|---|
| `accept` | `action: "accept"`（可选 `summary`、`evidence`） | 放行该提交面 |
| `revise` | `action: "revise"`、`message`（可选 `reason`、`evidence`） | 注入隐藏专家反馈并在同一轮要求模型修订 |
| `requestConfirmation` | `action: "requestConfirmation"`、`confirmation: { title, summary, actions, previewFilePath? }` | 将卡片持久化到 Host SQLite（`expert_confirmations`），暂停轮次等待用户操作后携带 `context.confirmationReply` 重新进入检查 |
| `blocked` | `action: "blocked"`、`reason`（可选 `details`） | 立即以 `EXPERT_CHECK_BLOCKED` 阻断该提交面 |

运行时不变量与上限：

- **默认失败关闭：** `required` 默认为 `true`。抛出异常、超时或返回非法决策结构时阻断完成，而不是静默放行。
- **确认卡片上限：** `title` <= 256 字符、`summary` <= 8,192 字符、`actions` 1..8 项（`id` <= 64 字符、`label` <= 128 字符、JSON 总长 <= 16,384 字节）、可选 `note` <= 4,096 字节、`previewFilePath` 必须为不含 `..` 与控制字符的相对路径。
- **8 轮确认上限：** 单次检查评估最多触发 **8** 轮 `requestConfirmation`（`MAX_EXPERT_CONFIRMATION_ROUNDS = 8`）。
- **256 轮修订循环保护：** 正常修订次数由专家自行决定；当连续修订达到 **256** 的整数倍时，宿主弹出 `revision_loop_guard` 确认卡片，防止无人值守场景下出现死循环。
- **去重与历史：** `candidate.candidateDigest` 提供候选内容的 SHA-256 摘要用于去重；`context.history` 最多保留 **32** 条最近尝试摘要（每个文本字段截断到 **512** 字符）。
- **阻止 Steer：** 确认卡片待处理期间，用户 Steer 会被同步拒绝并返回 `EXPERT_CONFIRMATION_PENDING`。
- **重启恢复：** 待处理确认卡片持久化在 SQLite 中，应用重启后自动标记为 `interrupted`（置灰不可点击）。

#### `ctx.state` 持久化指南

每个专家实例拥有独立于工作区的会话级状态存储，由 Host Core 托管（SQLite 表 `session_expert_kv` + 扁平文件目录 `<dataDir>/session-experts/<sessionId>/state/files/`）：

| 方法 | 签名 | 行为 |
|---|---|---|
| `get` | `get<T = unknown>(key: string): Promise<T \| undefined>` | 按键读取可 JSON 序列化值 |
| `set` | `set(key: string, value: unknown): Promise<void>` | 持久化可 JSON 序列化值 |
| `delete` | `delete(key: string): Promise<void>` | 删除指定键（不存在时为空操作） |
| `list` | `list(): Promise<string[]>` | 列出当前会话的全部键名 |
| `readFile` | `readFile(name: string): Promise<string \| undefined>` | 读取 UTF-8 扁平文件 |
| `writeFile` | `writeFile(name: string, content: string): Promise<void>` | 写入 UTF-8 扁平文件 |
| `deleteFile` | `deleteFile(name: string): Promise<void>` | 删除 UTF-8 扁平文件 |

限制与生命周期：

- **仅支持扁平文件名：** `name` 不能包含 `/` 或路径穿越片段（直接保存在 `state/files/<name>`）。
- **配额上限：** 最多 **512** 个 KV 键（键名 <= **128** 字符）、最多 **256** 个文件、KV 与文件合计上限 **10 MiB**；单条超过 10 MiB 的载荷会被拒绝。
- **会话生命周期：** Fork 会话时会复制专家绑定与 `ctx.state` 快照到新会话（同时重置进行中的 Plan/Goal 任务）；删除会话时清理对应 KV 行与状态目录。
- **安全红线：** 绝不要把 API Key、Token、Cookie 等密钥写入 `ctx.state`。密钥应存入插件设置（`"secret": true`），并通过 `{ "setting": "<key>" }` 引用传递给私有 MCP 服务器。

#### 多版本演进手册

- **平滑升级（默认）：** 替换版本键（例如仅保留 `"2.0.0"` 并设 `"latest": "2.0.0"`）。绑定 `"1.0.0"` 的历史会话会在下次发送消息时自动懒升级，并在悬浮卡片展示升级提示。
- **破坏性升级（版本共存）：** 在 `versions` 中同时保留 `"1.0.0"` 与 `"2.0.0"`，并将 `"latest"` 设为 `"2.0.0"`。新会话在 `+` 菜单中只看到 `"2.0.0"`，历史会话继续运行 `"1.0.0"` 的原始提示词、工具和检查。
- **禁用或卸载：** 已绑定该专家的历史会话显示不可用状态（`EXPERT_UNAVAILABLE`），不会静默退化为普通会话或其他专家。重新启用或重装插件后会话立即恢复。

#### 开发加载、测试与排查清单

1. 通过 **插件 → 加载本地插件** 加载目录（或运行 `PluginCheck` / `pi-plugin check`）。
2. 确认已授予 `"agent.expert"`，且在本地**新任务草稿**的输入框左下角 **`+` → 召唤专家** 子菜单中可见（v1 远程工作区中隐藏）。
3. 验证 `baseModes`：当专家的 `allowed` 不包含当前草稿基础模式时，会自动切换到 `preferred`（或第一个允许的模式）。
4. 验证 **PTC 模式**：确认 `expert_*` 与 `expert_mcp_*` 可在脚本内调用，并在版本切换后拒绝旧令牌。
5. 验证 **Plan 模式**：确认未声明 `planSafeActions` 的私有工具与全部私有 MCP 工具在 Plan 草案阶段被拒绝，且 `beforeTurnFinish` 会在 `planDraft` 触发。
6. 按 `pluginId` 过滤日志，检查是否存在 `expert.mcp.skipped` 告警（命令逃逸、缺失 `{ setting }`、重定向被拦或缺少 `net.domains`）。

## 7. 权限设计

权限均在 `manifest.json` 中声明并由用户授予。
未声明或未授予的 API 调用失败并显示 `PERMISSION_DENIED`。

| 风险 | 权限 |
|---|---|
| 低 | `ui.panel`, `ui.view`, `ui.theme`, `ui.settings`, `ui.window.appearance`, `notify` |
| 中等 | `ui.microphone`, `clipboard.read`, `clipboard.write`, `fs.read`, `composer.transform`, `composer.suggest`, `models.list`, `session.read.own`, `session.update.own`, `usage.read`, `shell.openExternal`, `background.service`, `bus.publish`, `bus.subscribe`, `audio.playback.background`, `keyboard.globalShortcut` |
| 高 | `fs.write`, `fs.delete`, `agent.tool.register`, `agent.prompt.inject`, `agent.complete`, `agent.run`, `agent.run.mcp`, `agent.run.session`, `agent.run.project`, `agent.run.project.write`, `agent.run.tools`, `agent.run.delegate`, `agent.extension`, `agent.expert`, `renderer.extension`, `provider.register`, `provider.oauth`, `desktop.control`, `project.create`, `session.read`, `session.import`, `session.delete.own`, `session.autoTitle`, `net.fetch`, `net.anyHost`, `mcp.server.local`, `mcp.server.remote`, `browser.cdp`, `audio.capture.background`, `speech.adapter.register`, `net.websocket` |

`keyboard.globalShortcut` 与 `net.websocket` 已实现。`pi.audio.*` 已经存在并且
可以调用，其方法仍由权限把关，但当前宿主还没有设备后端：获得授权的调用会以
带错误码的 `UNSUPPORTED` 拒绝并记入审计，`onInputFrame` / `offInputFrame` 则
同步抛出同一个错误码，直到设备服务落地并用真实的采集与播放取代这个拒绝。

有两个权限除了名字之外还带一个声明出来的范围，并且两者都会展示给用户：
文件模式看 `manifest.fs`（§6.5），出网看 `manifest.net.domains`（§6.6）。
若没有另行审核的 `net.anyHost` 例外授权，未声明网络范围就不能出网。未声明文件范围时，
插件没有持续生效的文件访问授权；范围外的文件操作仍需通过宿主管理的用户确认。

只申请必要的最小权限集。向已加载的开发插件添加权限不会通过热重载生效：PI-Desktop 会
停止自动重载，以便用户审核新增授权。使用插件行的 **更多 → 重新加载（More → Reload）**
显式审核并重新加载已登记的文件夹，或再次加载开发目录。扩大 `manifest.fs` 范围也视为添加
权限。删除权限在重新加载后生效。

完整的映射和策略位于
[权限矩阵](/spec/07-plugins/13-plugin-permissions-matrix)。

## 8. 开发和调试

### 热重载

首次加载开发插件文件夹后，应用会监视其文件，重启后也会恢复监视。文件变更经过 300 毫秒
防抖后触发重新加载；`.git`、`node_modules`、`dist`、`target` 及常见编辑器临时文件会被忽略。

重新加载依次执行 `unload → validate → load`，不保留面板内存状态。语法或 manifest 错误会
卸载有问题的版本，但文件监视器继续运行；保存修正后的文件即可恢复。同时最多监视 16 个开发插件。

### 验证每个贡献

- 从全局搜索运行命令（`Cmd/Ctrl+K` 或 `Cmd/Ctrl+Shift+P`）。
- 从命令或插件行打开面板。
- 要求 Agent 在 Agent 模式下调用贡献的工具。
- 请求与技能描述相匹配的任务，然后检查是否
  技能被选择。
- 在“设置”中选择贡献的主题。
- 检查插件行的服务状态和重新启动计数。

### 日志和失败

加载、崩溃、权限、工具、网络、服务和总线活动都记录在应用日志中。打开 **设置 → 信息 → 日志**，
搜索插件 ID。用户可见的加载和热重载失败也会显示 Toast；加载错误已持久化时，还会显示在插件行。

宿主 API 失败会抛出带 `code` 的 `Error`，常见错误码为
`PERMISSION_DENIED`、`NOT_FOUND`、`INVALID_ARGUMENT`、`TIMEOUT`、`UNSUPPORTED`、
`LIMIT_EXCEEDED` 或 `RATE_LIMITED`。对可选操作捕获错误，在诊断中包含错误码，避免记录秘密信息。

## 9. 检查、打包、安装

从存储库根运行验证：

```bash
pnpm pi-plugin check ../my-first-plugin
```

`check` 报告阻塞错误和非阻塞警告，在打包前校验 manifest、引用文件、权限、路径是否越界、
符号链接、包大小及文件数量。检查通过不代表运行时加载、版本兼容、权限授权或插件中心审核
一定成功，因此还必须测试打包产物。也要审阅警告，尤其是未使用权限和高风险权限。

仅使用 devkit 打包：

```bash
pnpm pi-plugin pack ../my-first-plugin
```

结果是：

```text
../my-first-plugin/dist/local.my-first-plugin-0.1.0.piplug
```

该命令输出包的 SHA-256。`.piplug` 是仅使用存储模式（不压缩）的 ZIP；普通 `zip` 工具的
默认压缩方式通常会生成安装器拒绝的归档。devkit 排除 `.git`、`node_modules` 和根目录的
`dist`，跳过凭据文件（`.env`、`.env.*`、`.npmrc`、`*.pem`、`*.key`）并给出警告。
它拒绝符号链接，包内文件数上限为 2,000，总大小上限为 50 MiB。

要测试用户收到的确切工件：

1. 打开**插件**。
2. 从标题溢出菜单中选择“**安装插件包**”。
3. 选择生成的`.piplug`。
4. 审核权限并安装。
5. 重复上一节中的贡献检查。
6. 禁用并重新启用它以验证清理和启动行为。
7. 卸载插件，确认其贡献全部移除。

Agent 还可以在每种操作模式下运行 `PluginCheck`。 `PluginScaffold`
和 `PluginPack` 是代理模式工具，仅限于当前
工作区。

### 用 `pi-plugin publish` 准备插件中心提交

`publish` 会打包插件，并把包固定到构建它的 git 提交上，
以便插件中心能够重新构建并比对工件：

`publish` 仅在本地准备包和提交 JSON，不会上传或发布。先将 `dist/` 加入插件仓库的
`.gitignore`，因为打包发生在干净工作区检查之前。

```bash
pnpm pi-plugin publish ../my-first-plugin [--out <dir>] [--ref <ref>] [--channel stable|beta] [--allow-dirty]
```

该命令先执行与 `check`、`pack` 相同的步骤，然后读取插件仓库的 `origin`
远程和 `HEAD`。SSH 远程会被改写为规范的 `https://` 形式；内嵌凭据或
非 HTTPS 协议的远程会被拒绝。除非传入 `--allow-dirty`，否则工作树必须干净；
传入后生成的提交无法被插件中心复现，并会打印警告。固定的 `ref` 优先取
`--ref`，否则取指向 `HEAD` 的标签（写成 `refs/tags/<tag>`）；没有标签时提交裸
commit 并给出警告。插件相对仓库根目录的路径也会被记录，因此插件可以位于子目录中。

结果是 `dist/<id>-<version>.submission.json`（或 `--out` 指定的目录），一个
`schemaVersion: 1` 的载荷，包含 `pluginId`、`version`、`channel`、`source`
固定信息（`repository`、`ref`、`commit`、`path`）、`artifact`（`publisher-release`
模式、文件名、SHA-256、大小）、声明的 `permissions`，以及按插件、版本、提交和工件
稳定的 `idempotencyKey`，因此重试提交不会成为新的发布。把 `.piplug` 附到该提交
的 release 上，再把载荷提交给插件中心。插件中心会从代码托管平台重新解析来源，
不信任载荷中记录的值。

## 10. 准备发布

共享包之前：

1. 使用稳定的反向域插件id。
2. 使用语义版本控制更新 `version`。
3. 将 `engines.piDesktop` 设置为您实际支持的版本。
4. 在插件 README 中记录每个命令、设置、工具输入、权限和外部服务。
5. 添加变更日志和许可证。
6. 将所有生成的 JavaScript 和资源构建到插件文件夹中。
7. 运行 `pi-plugin check` 并解决每个错误和意外警告。
8. 运行 `pi-plugin pack` 并以干净的应用程序状态安装生成的包。
9. 在发布工件旁边记录打印的 SHA-256。

官方市场的发布走插件中心 [plugins.aiuo.net](https://plugins.aiuo.net)：创建插件、绑定插件所在的仓库、
给版本打标签并提交——可以在控制台操作，也可以用发布 skill 走 MCP。平台负责打包、审查源码、记录
SHA-256 并发布该版本，再把目录与安装包同步到
[AIUO-Net/pi-desktop-plugins](https://github.com/AIUO-Net/pi-desktop-plugins) 作为 GitHub 备用通道。
分发仓库不托管插件源码，向它提交「新增插件源码」的 PR 会被关闭。

签名目前不是信任机制。已实现的基线是安装包 SHA-256 校验和显式权限审核；
后续路线图见[签名与更新规范](/spec/07-plugins/08-plugin-signing-updates)。

## 11. 故障排除

| 症状 | 可能的原因 | 修复 |
|---|---|---|
| `manifest.json is missing` | 选择了错误的目录 | 选择根目录包含 `manifest.json` 的目录 |
| `main entry missing` | `main` 指向未构建的源文件 | 先编译或打包，或修正相对路径 |
| 面板打不开 | 缺少文件、`ui.panel` 或权限 | 声明面板路径和 `ui.panel`；重新加载以审核新增授权 |
| 工作面板菜单中没有视图 | 缺少 `ui.view`、入口文件不存在，或插件激活范围不包含当前项目 | 声明 `ui.view`，确认 `views[].entry` 存在，将范围设为全局或当前项目 |
| 视图显示字母方块而不是图标 | `views[].icon` 名称不在支持列表中 | 使用支持的图标名称；`pi-plugin check` 会警告未知名称 |
| `pluginBridge` 不可用 | 在普通浏览器中打开的 HTML | 在 PI-Desktop 面板内测试桥接调用 |
| 工具没有出现 | 缺少贡献声明、注册或授权 | 对齐 `agentTools`、`registerTool` 和 `agent.tool.register`；使用 Agent 模式 |
| 技能未被选用 | 缺少权限或元数据不够明确 | 添加 `agent.prompt.inject` 和具体的 `name` / `description` front matter |
| 保存时报 `PERMISSION_DENIED` | manifest 扩大了权限或文件范围 | 使用更多 → 重新加载，或再次加载文件夹，审核新增授权 |
| 语法错误后热重载停止 | 损坏的插件已卸载 | 保存修正后的文件；观察者保持活跃状态 |
| 包安装拒绝压缩 | 存档是使用通用 ZIP 工具制作的 | 使用 `pi-plugin pack` 重建它 |
| MCP 服务器未启动 | 传输字段、命令、URL、设置或权限无效 | 运行 `pi-plugin check`，然后通过插件 ID 检查日志 |
| 服务反复重启 | `start` 抛出异常或插件进程退出 | 使 `start` 幂等，在 `stop` 中进行清理，并检查重新启动日志 |
| 专家未出现在 `+` 菜单中 | 缺少 `agent.expert`、处于已有会话或远程工作区 | 授予 `agent.expert`，打开本地新任务草稿，并确保 `latest` 存在于 `versions` |
| 专家头像回退为首字母徽标 | 路径非法、文件超过 256 KiB、魔数不匹配或含活动 SVG | 使用安全相对路径 `.png/.jpg/.jpeg/.webp/.gif/.svg`（<= 256 KiB），移除脚本与外部引用 |
| `main` 或子智能体缺少私有工具/MCP | 声明了 `roles` 但未给该角色授权 | 在 `roles.main` 或对应本地子智能体的 `tools`/`mcp`/`skills` 中显式授权 |
| 日志出现 `expert.mcp.skipped` | stdio 路径逃逸、缺少 `{ setting }`、访问元数据地址或缺少 `net.domains` | 将相对命令限制在插件根目录内，填写密钥设置，并在 `manifest.net.domains` 声明远程域名 |
| Steer 提示 `EXPERT_CONFIRMATION_PENDING` | 当前有待用户处理的声明式确认卡片 | 先处理确认卡片或停止当前轮次后再使用 Steer |
| 历史会话提示 `EXPERT_UNAVAILABLE` | 提供专家的插件被禁用/卸载或专家 ID 已移除 | 重新启用或重装插件即可恢复该会话 |

## 12. 参考索引

- [示例插件](https://github.com/vastsa/PI-Desktop/tree/main/examples/plugins)
- [插件系统概述](/spec/07-plugins/01-plugin-system)
- [Manifest Schema](/spec/07-plugins/02-plugin-manifest-schema)
- [主机 API](/spec/07-plugins/03-plugin-api)
- [生命周期](/spec/07-plugins/05-plugin-lifecycle)
- [包装](/spec/07-plugins/06-plugin-packaging)
- [开发者体验](/spec/07-plugins/10-plugin-devex)
- [权限](/spec/07-plugins/13-plugin-permissions-matrix)
- [Hello 参考插件](https://github.com/vastsa/PI-Desktop/tree/main/examples/plugins/hello)
- [Rust Auditor 会话专家参考插件](https://github.com/vastsa/PI-Desktop/tree/main/apps/desktop/resources/plugins/pi.expert-rust-auditor)
- [会话专家用户指南](/zh-CN/guide/session-experts)

## 13. 完整 SDK 接口与源码索引

下表逐项对应 `packages/plugin-sdk/src/index.ts` 的 `PluginHostApi`，是方法索引，不代表已授权。
权限、调用上下文和可用性限制仍适用，`pi.audio` 仍未实现设备后端。
面板桥是较小的接口集合，见 API 规范 §6。

| 命名空间 | 方法 |
|---|---|
| `pi.app` | `getVersion`, `getLocale`, `getAppearance`, `setTheme` |
| `pi.themes` | `upsert`, `remove`, `list`, `setVariables` |
| `pi.plugin` | `getId`, `getManifest`, `getSettings`, `setSettings`, `getDataPath` |
| `pi.commands` | `register`, `unregister` |
| `pi.speech` | `registerAdapter`, `unregisterAdapter` |
| `pi.composer` | `suggest`, `clearSuggestion` |
| `pi.ui` | `openPanel`, `closePanel`, `showToast`, `notify`, `getNotificationPermission`, `requestNotificationPermission`, `showNativeNotification`, `revealView` |
| `pi.project` | `create` |
| `pi.providers.oauth` | `prompt`, `notify` |
| `pi.workspace` | `get` |
| `pi.projects` | `list` |
| `pi.desktop` | `listOperations`, `invoke` |
| `pi.audio` | `getInputDevices`, `openInput`, `closeInput`, `getCaptureState`, `onInputFrame`, `offInputFrame`, `openOutput`, `writeOutput`, `stopOutput`, `closeOutput` |
| `pi.keyboard` | `registerGlobalShortcut`, `unregisterGlobalShortcut`, `listGlobalShortcuts` |
| `pi.fs` | `readText`, `stat`, `readRange`, `readPreview`, `openDefault`, `openInBrowser`, `reveal`, `writeText`, `glob`, `list`, `remove`, `requestDirectory` |
| `pi.agent` | `registerTool`, `unregisterTool`, `complete` |
| `pi.models` | `list` |
| `pi.session` | `getLlmContext`, `getActive`, `getAutoTitleContext`, `setAutoTitle`, `list`, `get`, `listMessages`, `import`, `importBatch`, `rename`, `delete` |
| `pi.usage` | `listTurns` |
| `pi.services` | `register`, `unregister` |
| `pi.bus` | `publish`, `subscribe` |
| `pi.clipboard` | `readText`, `writeText`, `getHistory` |
| `pi.shell` | `openExternal` |
| `pi.browser` | `reveal`, `navigate`, `action`, `setBounds`, `setVisible`, `getState`, `openExternal`, `snapshot`, `screenshot`, `click`, `fill`, `evaluate`, `console`, `cdp` |
| `pi.net` | `getCapabilities`, `fetch` |
| `pi.net.websocket` | `connect`, `send`, `close` |
| `pi.events` | `on`, `off` |

渲染器模块的 `pi` 是另一套接口：`plugin.id` / `version`、`slots.register`、
`slots.batch`、`slots.createScope`、`ui.injectStyle`、`ui.openLayer`、`composer.subscribeDraft`、`dispatch`。
订阅草稿需要在 `rendererActions` 声明 `composer.readDraft`；替换草稿需使用捕获的
`generation` 作为 `expectedGeneration` 防止过时写入，要求用户输入事件、Composer 未聚焦，并保留全部宿主 chip。应查阅 `renderer-composer.ts`，不要直接写入宿主 store 状态。
没有用于直接发送消息的 renderer action。

| 代码 / 测试 | 核对内容 |
|---|---|
| `packages/plugin-sdk/src/index.ts`、`experts.ts`、`renderer.ts`、`renderer-composer.ts` | 公开类型、贡献点、会话专家契约（`defineExpert` 与校验器）、权限词表、渲染器动作 |
| `packages/shared/src/session-experts.ts` | 正交基础模式、任务槽位、专家线上名称、循环保护与确认类型 |
| `apps/desktop/electron/main/experts/*` | 专家注册表、头像加载器、私有 MCP 管理器、实例管理器、确认代理 |
| `crates/host-core/src/session_experts.rs`、`session_experts_confirmations.rs` | SQLite 绑定、`ctx.state` KV/文件配额与持久化确认卡片 |
| `apps/desktop/resources/plugins/pi.expert-rust-auditor` | 多版本会话专家参考插件（`v1`/`v2` 共存与平滑升级） |
| `packages/plugin-sdk/src/{fs-policy,net-policy,theme-css,theme-variables,mcp-config}.ts` | 范围、出网、CSS、变量及 MCP 校验 |
| `packages/plugin-devkit/src/{templates,check,walk,pack,publish,cli}.ts` | 模板文件、检查、排除项、归档格式、提交准备 |
| `crates/host-core/src/plugins/{manifest,validation,install,registry}.rs` | 实际安装、持久化、兼容性与卸载规则 |
| `apps/desktop/electron/main/plugin-runtime.ts`、`plugin-host-process.mjs` | 代理分发、进程回调、生命周期、事件、审计及限制 |
| `apps/desktop/electron/preload/plugin-panel.ts` | 实际面板桥与页面自有的窗口装饰 |
| `apps/desktop/test/plugin-*.test.mjs` | 宿主 API、生命周期、调用上下文与代表性插件路径 |
| `examples/plugins/hello`、`ui-slots-lab`、`code-review`、`fetch-redirect`、`roundtable` | 可运行的贡献示例与针对性验证 |

`docs/plugin-plan` 包含评审材料和规划中的运行时钩子，draft 页面不是已实现的 SDK 导出。
判断能力是否存在时，以 SDK 与实际运行时为准。应用内置开发说明位于
`apps/desktop/resources/skills/plugin-development.md`。

### Reopening a file in a docked view

The initial subject is `piViewOpen` in the entry URL; its optional request id
is `piViewOpenRequestId`. Later `view:open` events carry
`{ path: string, requestId?: string }`. If an id is present, deduplicate by id
instead of path: two clicks can ask to show the same closed or background
document. Without an id, preserve legacy path deduplication. Register the
listener during initial bootstrap, preserve unsaved drafts, and activate an
existing document rather than reloading the page. Request identity grants no
additional file or plugin permissions.
