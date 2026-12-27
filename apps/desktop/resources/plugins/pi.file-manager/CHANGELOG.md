# Changelog

## 0.17.0-pi.1

- Rebuild from upstream `v0.17.0` (`5fbfd67`) with the existing Desktop
  file-location, primary-root, filename validation and Git deadline fixes.
- Keep directory opens on the newest listing when a watch refresh supersedes
  a pending read. Deferred Git badges remain scoped to the selected folder.
- Open a session file without waiting for a superseded project folder change.
  Keep project preferences separate and accept legacy path opens after a
  session or workspace change.

## 0.17.0

- Reuse bounded, watched filename metadata after a complete search. Fall back to scanning when invalidated, unsupported or over budget. Return directory rows before slow Git decorations and reconcile visible folders with bounded concurrency.
- Keep matching ancestors when filtering, edit names inline, navigate with arrows and F2, and Ctrl/Shift-select local files to copy paths or open together. Support Ctrl/Cmd+P, recently closed files, navigation history, reordering and optional preview tabs. Dirty tabs remain pinned.
- Window long artifact lists and trees, preserve the selected snapshot on layout changes and reconcile retained pages. Animate folder and toolbar state without delaying actions; honor reduced motion.

## 0.16.0-pi.2

- Fix project folder switching in existing sessions after another folder
  becomes primary (#3091).

## 0.16.0-pi.1

- Re-vendor upstream commit `14bdb838647c3b5821b4d3d85e376579d4f117b4` (upstream 0.16.0): Session artifacts workbench with tree/list layouts and expand/collapse all, session directory routing, tab menus and moves, large-list windowing, Git branch graph, and stale-workspace refresh fixes.
- Replay Desktop runtime and position-location patches on the new upstream: trailing-dot filename rejection, immediate Git timeout handling, positioned host opens, MIME hints, draft preservation, external documents without a project, and superseded root-write repair.
- Refresh bundled provenance checksums and Desktop regression coverage.

## 0.16.0

- Add a tree/list layout switch for Session artifacts beside the sidebar refresh button. List layout keeps flat file paths, A/M status, version selection and previews.
- Add an expand-all/collapse-all toggle to the Session artifacts sidebar header in tree layout; it coordinates root folders, nested folders and turn groups, and disables when nothing can collapse. Cover both layouts and the tree-only control in the Electron session-artifact E2E.

## 0.15.0

- Add Session artifacts: per-conversation history, recent turns, snapshot previews, comparison, reveal and Save As.
- Present Session artifacts inside the workbench layout: a folder tree with Git-style A/M status, root headers only when artifacts live outside the current directory, shared sidebar collapse and the file manager's viewers.
- Refresh the file tree silently when a chat switch races an in-flight read or listing, instead of leaving the stale "workspace changed" error in the panel. Update the Electron session-routing and session-artifact checks for the new workbench layout.
- Browse a temporary chat's own session folder. In project chats, switch between project folders and the session folder from the top bar or by opening a file in chat. A brief highlight and status popup confirm the new location. Unsaved session edits stay in the open panel when switching chats; return to the original chat to save them. Requires Desktop's optional `pi.session.getActiveDirectory()` API.
- Right-click document and Git tabs to manage open views, save a background draft or copy its path or commit ID. Bulk close checks affected drafts before closing any tabs.
- Drag document tabs or tree rows into folders, hover to expand a destination, or use Cut and Paste here. Folder menus also support expanding, collapsing and refreshing the selected folder.
- Browse large directories, search results, Git changes and local branches without fixed result-count cutoffs. Large lists render only the visible window and nearby rows.
- Explore the local branch graph and older commits, filter all eligible files in a commit, and read long text patches in pages without reloading the file list.

## 0.14.0-pi.5

- Add Session artifacts with per-conversation version history, recent turns,
  comparison, reveal and Save As. Declare the two selection-bound grants.

## 0.14.0-pi.4

- Re-vendor upstream commit `ffabf503ebcde305da8c89a5dee89d15edceddeb`
  (includes host interface type-scale support, context-card workspace sync and
  history caching, left/right sidebar docking with compact bottom activity bar,
  and upstream `react-markdown` + `remark-gfm` Markdown previews).
- Replay Desktop runtime and position-location patches; drop the separate
  Markdown GFM patch now that it is upstreamed.

## 0.14.0-pi.3

- Render Markdown with CommonMark and GitHub Flavored Markdown, including
  clickable bare URLs and reference links.

## 0.14.0-pi.2

- Open Desktop file locations at their source line and column, clamping to the
  loaded document and preserving cached drafts and Markdown preferences.
- Share strict parsing and request identity between cold and warm delivery; show
  malformed locations and discard superseded or cross-workspace results.
- Preview extensionless external attachments with bounded, allowlisted MIME
  classification, retaining credential exclusions and remote read-only behavior.
- Preserve drafts created during MIME reads, show external files without a
  project, and prevent obsolete root-switch responses from resetting newer tabs.

## 0.14.0-pi.1

- Reactivate the cached document for each fresh Host open request, including when
  its tab is inactive, and deduplicate cold-URL and live-event deliveries by
  their optional request ID while keeping consecutive-path deduplication for
  older hosts and preserving unsaved drafts.
- Keep PI-Desktop's directory locations, trailing-dot filename rejection and
  immediate Git timeout handling.

## 0.13.0

- Show lightweight skeletons shaped for the directory tree, document, diff, page or table being loaded. Keep existing content during background refresh. Respect reduced motion and distinguish loading from empty and error states.

## 0.12.0

- Open, edit and preview multiple documents in one tab strip. Keep drafts, editor state and view modes per file. Save or discard individual tabs without affecting their neighbors.

## 0.11.0

- Keep Files and Git in the bottom bar. Offer repository initialization or installation guidance when needed.
- Browse changes and history above a docked branch/sync toolbar and commit editor. Add batch index actions and explicit remote synchronization.

## 0.14.0

- Render CommonMark block structure: ATX headings and fenced code blocks accept
  up to three spaces of indentation, and the fence info string may contain
  spaces (`js title`, `ts twoslash`). A closing fence must reuse the opening
  marker, be at least as long, and carry no info string, so a ```` ```js ````
  line inside a code block no longer ends it early. Four or more leading spaces
  remain unsupported (indented code block semantics). Fixes #7.
- Open `http(s)` / `mailto` links in the Markdown preview through the Host's
  `shell.openExternal` gate after declaring the permission. The view still never
  navigates; unsafe schemes stay blocked in the plugin, and a refused or
  unavailable host API falls back to showing the address. Fixes #2.
- Stop refusing `.env` and `.env.*`. They are ordinary project configuration and
  now list, read, write, watch and show up in Git surfaces like any other file.
  Credential material — private keys, `.ssh` / `.aws` / `.gnupg`, `.npmrc` /
  `.netrc` / `.git-credentials`, `.git` internals — stays denied. Fixes #14.
- Show the branch's recent commits in PI-Desktop's session context card. All
  opens Source Control → History, and a commit row opens that commit.
- Drag a regular local file from the tree into a supporting Host's Composer
  to add a draft reference. Dragging within the tree still moves the entry.
- Streamline context menus, label the toolbar and add recursive expand/collapse.
  Move files and folders by dragging them within the local tree. Visible folders
  track external additions and removals without a manual refresh.
- Manage local Git changes in the panel: inspect diffs, stage or unstage a file,
  and commit staged changes without running a terminal command.
- Follow the Host's Appearance font scale in the preview area. Preview text now
  comes from a `--fm-type-*` ramp instead of hard-coded sizes, and the ramp picks
  one of four discrete tiers from `fontScale` (Markdown body 13 / 14 / 15px).
  The Host already zooms the docked page by `fontScale × windowZoom`, so the
  plugin never multiplies `fontScale` again; a Host without the field keeps the
  current sizes. Fixes #2014.
- Render Markdown previews with `react-markdown` and GitHub Flavored Markdown.
  Bare `http(s)://` and `www.` URLs, bare emails, angle-bracket autolinks,
  reference links and link targets with balanced parentheses open through the
  existing Host link gate; four-space indented code blocks now render as code.
  URLs in code stay literal, raw HTML stays text, unsafe schemes stay blocked,
  and images still use the scoped project reader. Toggling the palette no
  longer re-reads preview images or re-highlights code blocks.
- Dock the sidebar on the left or right (persisted as `sidebarPosition`,
  default left) and move the activity rail into a compact bottom bar aligned
  with the sidebar side, returning 46px of width to the content. Pointer and
  arrow-key resizing follow the docked side.

- The editor's find / replace panel and the "Go to line" dialog (Ctrl/Cmd+Alt+G)
  follow the plugin palette: fields, placeholders, carets and buttons stay
  readable in dark and light appearances instead of falling back to CodeMirror's
  white light-theme defaults. `pnpm verify` now checks the rule in the source CSS
  and in the shipped `views/assets/index.js`.
- Fix SSH workspaces remaining on Loading: remote directories and text/image
  previews now use the paired Host's scoped SDK reads, with explicit read-only
  controls, upgrade/errors and retry. Local file operations never receive an
  opaque remote project identity.
- Discard late previews, ancestor-directory opens and refresh loops after a
  workspace change. Restore local editor detection, Browser and watch
  capabilities when returning from a remote project.
- Show root and nested directory failures with their actual error and Retry
  action, rather than incorrectly showing Loading indefinitely.

- Explain line-reference clipboard fallback, show Host rejection reasons, and
  indicate when saving or reloading is required before referencing source lines.

- Copying saved source selections includes file paths and line ranges while
  retaining plain text. Supporting Hosts can enable Add to chat; unsaved
  selections continue to copy plain text only.
- HTML、HTM 与 XHTML 文件的「通过…打开」菜单新增「在内置浏览器中打开」，仅在宿主提供 Browser API 时显示；与宿主声明的 `fs.read` 文件范围一致。
- 新增 **xlsx 只读预览**：`.xlsx` 不再被当成二进制。主进程只读取工作表里的共享字符串、内联文字和数字，转成制表符文本后复用现有表格视图；多张表用表名隔开。不改原文件、不执行宏。
  工作簿只有表格这一种看法，主进程也拒绝对 `xlsx` / `xlsm` 写入——它显示的是派生文本，不是文件字节，过去那种「编辑页签 + 保存」会把整个工作簿替换成纯文本。
  上限：压缩包 8 MiB、单个部件解压 32 MiB（防压缩炸弹）、8 张表、5000 行、60 列、单格 2000 字、整份预览 2 MiB；超出与「部件读不到」都在表格上方按界面语言说明（视图本地化，主进程只回标志与上限）。损坏文件和老的 `.xls` 仍显示不支持预览。
- 重新整理目录树右键菜单的分组与顺序，并补齐右键刷新；空白区域只显示新建和刷新，文件与文件夹按类型显示操作。
- 新增 **PDF 只读预览**：连续上下滚动，支持「单页 / 双页 / 双页（封面单独）」布局、上一页 / 下一页、输入页码跳转、10%–400% 手动缩放、适应宽度、100% 实际大小，以及有文字层时的选择与复制。
- 新增可收起的 **导航侧栏**：按可见范围渲染的缩略图与当前页标记、可展开的嵌套目录 / 书签（支持显式与命名目标）、文件名 / 体积 / 页数及 PDF Info / XMP 元数据；无内置目录时明确提示，PDF 页码标签与物理页码同时显示。窄面板中侧栏覆盖显示，跳转后自动收起，Escape 可关闭；界面跟随中英文与亮暗主题。
- PDF.js 兼容构建、Worker、CMaps、标准字体、WASM 解码器与 ICC 色彩资源全部随包内置，支持离线 `file://` 视图；随构建输出第三方许可声明。PDF 独立设置 **24 MiB** 上限，需要密码、损坏、空文件与超限文件均显示明确提示。
- 适应宽度按当前布局中已知最宽页面组的实际尺寸计算，兼容横竖混排、旋转与特殊页面单位；滚动切页保持比例，独立封面和末尾落单页不会触发反复缩放与渲染。面板或侧栏尺寸变化时重新适应，仅收集已经初始化页面的尺寸，兼容惰性加载。
- 主视图由 PDF.js 管理邻近页面渲染与缓存，缩略图复用其清理事件释放主缓存外的页资源；限制画布像素，切换文件、加载失败或离开查看器时清理文档、监听器、Worker 与 Blob URL。返回缓存页时同步加载状态，快速切页后缩放保留最新阅读位置。
- 新增 `verify:pdf` 并纳入 `verify`，覆盖二进制传递、大小边界、路径限制、切换文件夹、稳定页面组宽度、混合尺寸和惰性 / 乱序加载；查看器路由校验补充 PDF 只读类型。浏览器验收覆盖导航与内容显示、交界滚动和拖动稳定性，以及错误恢复和资源释放。
- PDF 全文查找复用匹配版本的 `PDFFindController`，支持中英文命中高亮、计数、前后匹配、Enter / Shift+Enter 与阅读区内 Ctrl/Cmd+F；清空、关闭、重载或切换文档时重置查找。输入法组合按键保留候选词操作，普通输入沿用 PDF.js 的防抖。
- PDF 查找按钮使用 SVG 放大镜，明确图标尺寸并随工具栏字号缩放；保留窄面板换行与可访问标签，避免字体字符过小或因系统字体而改变外观。
- PDF 全文查找新增区分大小写、全字匹配与正则表达式开关，可组合使用；无效或不支持的表达式会清除高亮并给出可访问提示，修正后恢复。
- PDF 三种查找开关使用界面内的悬停与键盘聚焦提示，搜索框为空或清空后也能显示；中英文说明不再依赖宿主的原生 title 提示。
- 正则匹配移入离线独立 Worker，按页串行执行，单页超时（1 秒）或超过 10 万个命中时停止并提示；清空、关闭、切换模式与文档时取消旧任务，丢弃过期结果，空闲 Worker 自动释放。
- 修复 PDF Worker 故障及无响应时的销毁：有限等待后清理文档所属字体、滤镜、页面任务与消息监听，再终止端口和撤销 Blob URL；启动和渲染取消的等待同样受限。
- 修复重复书签导航的文字层监听累积：每个文档只保留一个导航监听，已完成目标直接聚焦，新跳转或销毁取消旧目标。
- 修复嵌入字体 PDF 的文字层横向度量：优先使用 PDF.js 已加载的嵌入字体，并保留词间空白的独立几何项；普通正文的选区与画布对齐得到改善，Type3 / 缺失字体继续使用 fallback。
- 有效后续页加载失败进入既有错误与资源释放流程；打开文件的监听判断使用当前路径，恢复 PDF / 普通文本自动重读，有未保存文本时仅提示并保留编辑。
- 新增隔离 Electron 桌面回归检查，使用临时项目与 profile、合成 PDF 和生产 `file://` 视图，覆盖查找、监听、损坏页与 Worker 故障恢复。

## 0.9.0

- **右键菜单新增三项**：**复制相对路径**、**复制绝对路径**，以及二级子菜单
  **「通过…打开」**——鼠标停在它上面就展开，列出这台机器上真的装了的程序，
  选中即用那个程序打开当前条目（文件或文件夹都行）。
- **按文件类型过滤**：编辑器什么都能打开，**浏览器只出现在它真能渲染的网页类文件上**
  （`.html` / `.htm` / `.shtml` / `.xhtml` / `.mhtml` / `.svg` / `.pdf` / `.xml`）。
  拿 Chrome 打开 `App.tsx` 只会看到一个纯文本加载页——那是噪音，所以干脆不列；
  文件夹同理（浏览器打开文件夹只是一个目录列表）。这条判定是 `lib/editors.ts` 的纯函数：
  主进程只标注「这是什么程序」（`kind`：editor / browser，它才知道 Chrome 是浏览器），
  视图拿「正在右键的是哪个文件」去过滤——两边各管一半，加一款浏览器不用改两处。
- **编辑器探测不做目录遍历。** 四类来源，每类都是 O(候选数)：注册表 App Paths
  （HKLM / WOW6432Node / HKCU，安装器几乎都会在这里留一条 `<name>.exe` → 绝对路径）、
  注册表 StartMenuInternet 的 `shell\open\command`（Chrome / Edge / Firefox / Zen
  这类浏览器只在这里注册）、PATH 上按候选命令名找可执行文件、以及少数由用户主目录
  推导出来的固定安装位置各一次 `stat`。「遍历磁盘找软件」是这个需求最容易写出来的
  错误版本，也正好是最慢的那个。
- **一天只探一次，多开共享。** 结果按**日期**（本地时区）缓存到插件数据目录的
  `editors.json`：同一台机器同一天里，第二个窗口、第二次启动都直接读这份缓存，
  不会再跑一遍注册表。写盘失败只是退回进程内缓存；并发调用共用同一次探测。
  注册表那几条查询并行发起，冷启实测 600ms 上下，之后都是 0ms。
- **找不到就诚实。** 探测不到任何编辑器时，二级菜单里只留「系统默认应用」，
  绝不放一个点了没反应的条目；探测本身不可用时也只是少一层菜单。
- **可执行文件不出主进程。** 视图只拿到 `id` 与显示名，递回来也只能是 `id`——
  编辑器路径由主进程从自己探测的结果里查，视图指定不了要跑什么。被打开的路径先过
  与其它通道同一套根内包含校验与凭据黑名单（`.env*` / `.ssh/` / `*.pem` / `.git/**`
  照旧拒绝）；`spawn` 不经 shell，参数只有一条绝对路径；子进程 `detached` +
  `stdio: ignore` + `unref`，编辑器不随面板关闭而消失，也不会吊住插件进程；
  每次打开记一条写入审计。
- **只认真正的 `.exe`（Windows）。** `.cmd` / `.bat` shim 要经 `cmd.exe` 执行，
  把用户项目里的路径拼进命令行是多余的注入面；App Paths 与 PATH 上的编辑器几乎总能
  给出真正的 `.exe`，所以这条限制不漏掉它们。
- **子菜单是一等交互**：hover 展开，`→` 进入、`←` 返回上一层、`↑↓` / `Home` / `End`
  在本层移动、`Escape` 整个关掉；超出视口时翻到触发器左侧，不会跑到屏幕外。
- 新增离线校验 `pnpm verify:editors`（注册表 / 命令行 / PATH 候选名的文本解析夹具 +
  真 `main.js` 端到端 + 第二个进程读同一份缓存的「一天一次」断言 + 视图拿不到可执行
  文件路径的边界 + **真的启动一次编辑器进程** + 适用面纯函数 + 「`kind` 确实一路传到
  视图、且视图走的就是那个过滤器」的接线断言）。

## 0.8.2

- **修掉「自己保存（`Ctrl+S`）仍被判成外部改动」**：0.8.0 已经记下「这个文件是我自己写的」，
  但 Windows 的递归监听在我们写盘时，还会额外给它**所在的每一层目录**各报一次 `change <目录>`
  （实测：写 `src/deep/x.ts` 会报 `change src/deep` 与 `change src`；文件名并没有丢，只是名字是目录）。
  这几笔没有进抑制表，于是每按一次 `Ctrl+S` 都可能被其中一条判成「外部改动」，刚保存的文档被重装
  一遍——光标与滚动位置一起丢，正是 0.8.0 想防的那件事。
  现在 `noteSelfWrite` 除了文件路径，连它每一层祖先目录一并记上（根目录自身不发这种目录事件，
  所以只记到最外层目录为止）；`pnpm verify:watch` 补上这条回归（单元层 + 嵌套路径端到端）：
  **修复前这两条断言稳定失败，修复后连续 6 次全绿**。
- **顺带修掉 `verify:watch` 里一处时序竞争**：上一段（外部新建 / 删除）迟到的目录事件会落进
  本次保存的窗口，让断言偶尔红一次（实测 5 次里红 1 次）。取游标前先静默到「连着两轮都没有新变化」，
  断言从此只反映它自己要测的那一次操作。
- 非 Windows 上这次改动是空操作（那些平台不会发出祖先目录事件），行为与 0.8.1 完全一致。

## 0.8.1

- **修掉「文件在预览模式下打开变更时，预览与差异视图重叠」**：两处结构问题合起来才让这件事
  发生——① 「变更」原本是 tablist **之外**的独立开关（用 `aria-pressed`），与「编辑 / 预览」不互斥，
  「预览开着 + 变更开着」因此是合法组合；② 内容区按各自的布尔条件各渲染各的，Markdown 预览与
  差异视图两个整块高的视图会同时挂载、压在一起。
- **现在收成一处判定**（`views-src/src/lib/pane.ts`）：`contentKind()` 给出内容区**唯一**该渲染的
  那一种（变更优先级高于预览 > 字节类），`tabs()` / `activeTabKey()` 给出头部那组互斥页签。
  `EditorPane` 只按这个单值渲染——「两个整块视图同时在场」不是靠渲染层记得加条件挡住的，
  而是结构上根本没有第二个 true。
- **「变更」现在是 tablist 里的第三个页签**（编辑 / 预览 / 变更同组）：从任何一侧都能点进去，
  点「编辑」或「预览」即等于关掉变更并回到原先那一种看法；选中项由 `activeTabKey()` 保证唯一。
- 顺带两处收口：变更页签只对**文本文件**给出（图片 / 音视频 / 数据库各自占住内容区，逐行差异
  对它们没有意义）；`tabs()` 自己会去重 mode——重复的 key 会让 React 复用出错的节点，而这种问题
  只在某个 mode 恰好重复时才出现。
- **回归钉在 `verify-viewers.mjs`**：全输入组合扫描断言内容视图恒为单值、十种视图都可达、
  「变更压过预览 / 关掉变更后预览照旧」、页签组内选中项唯一。

## 0.8.0

- **文件监听（自动刷新）**：文件在本视图之外被改动——外部编辑器、`git checkout`、构建产物、另一个窗口——
  在一秒多内被自动发现并**重新读取**，树与列表一起刷新（体积、mtime、git 徽标、新建与删除），不必再点「刷新」。
  主进程用 `fs.watch` 对**当前基点 root** 开一只递归监听（`persistent: false`），变化去抖 250ms 后并入有界
  游标历史（上限 400 条），视图每 1.2 秒取一次增量——宿主没有给插件「向视图推送」的通道，视图只能自己来取；
  面板不可见时跳过这一轮。
- **三条边界**：① **没有未保存改动时**才自动重新读取打开的文件；**有未保存改动时只亮一条提示条、绝不覆盖**，
  提示条上的「重新加载」仍走既有的未保存确认框；② 本插件自己的保存（临时文件 + rename）先记一笔，
  同名事件在 1.5 秒内不算「外部改动」——否则每按一次 `Ctrl+S` 都会把自己的文档重装一遍，光标与滚动位置一起丢；
  ③ 一次外部改动最多顺手刷新 8 个目录，剩下的留给下一次或手动刷新，不把面板打满。
- **噪声与生命周期**：`.git/`、任意层级的 `node_modules/`、凭据类路径（`.env*` / `.ssh` / `*.pem`…）与本插件的
  原子写临时文件都不上报；换基点时监听跟着换；插件卸载时监听一并关闭；运行时不支持递归 `fs.watch` 时
  只是关掉自动刷新，手动刷新与其它功能一律不受影响。
- **界面**：顶部新增「自动刷新」开关（可关；监听不可用时整颗按钮禁用并说明原因，不给永远没反应的入口），
  有未保存改动时的外部改动提示条；**两个手动刷新按钮原样保留**——监听只是省掉那一下点击。
- **新增离线校验 `pnpm verify:watch`**（已挂进 `pnpm verify`）：噪声过滤与自己写入的抑制、真实 `fs.watch`
  的端到端（改 / 建 / 删、幂等、抑制时限、换基点、无项目、`onUnload`），以及视图侧「重读还是提示」判定纯函数。

## 0.7.0

- **文件列表接入 git 状态**：每一行按 git 自己的心智模型给一个徽标——绿 `A` 新增（含未跟踪的新文件）、
  琥珀 `M` 已修改、红 `D` 已删除、蓝 `R` 已重命名、紫 `U` 冲突——文件行尾再给相对上次提交的 `+N` / `−N`；
  **目录上给的是整棵子树的汇总**（最值得注意的状态 + 受影响文件数），所以不展开也能看出哪个目录脏了。
  悬停补全「是否已暂存 / 是否未跟踪」，左侧列表顶部一句话概览当前分支与各类变化的文件数。
- **逐行查看变更内容**：打开有改动的文件后工具栏出现「变更」按钮（右键菜单里是「查看变更」），点开是
  逐行对照的 unified diff——新增绿底、删除红底、两侧行号、hunk 头保留所在函数名；**已暂存（HEAD → 暂存区）
  与未暂存（暂存区 → 磁盘）分段标注**，未跟踪的新文件按「全文都是新增」展示，被删除的文件仍能看它删掉了什么。
  差异视图自带刷新与「回到文件」，保存后徽标与差异立刻跟上。
- **状态与差异来自工作区里真实的 git**：只读子命令 `status` / `diff` / `rev-parse`，不写索引、不联网、
  不碰 `.git/**`（`GIT_OPTIONAL_LOCKS=0` / `GIT_TERMINAL_PROMPT=0` / `GIT_LITERAL_PATHSPECS=1`），
  每个子命令 5s 超时并有输出上限，结果缓存 2s 并在插件自己保存后立刻作废。`porcelain` / `numstat` /
  `unified diff` 三种输出形态由插件自己解析。
- **降级是完整的**：没有 git、不是仓库、git 超时或缺失时，所有标记与入口整体消失，列目录 / 读 / 写 /
  保存 / 删除与 0.6.0 完全一致；路径限制与凭据黑名单一条没放松（`fm.git.diff` 同样先过根内包含校验）。
- **新增离线校验 `pnpm verify:git`**（已挂进 `pnpm verify`）：纯函数夹具钉住 git 三种输出格式，加临时真仓库
  的端到端（`fm.list` 徽标 / `fm.read` 状态 / `fm.git.diff` 具体改动行 / 越界与凭据被拒 / 保存后立刻更新 /
  非仓库降级）。本机没装 git 时端到端那层跳过。

## 0.6.1

- **修掉「Markdown 预览过窄且不随侧边栏拖动变化」**：预览正文被 `.md-body` 残留的 `max-width: 78ch`
  钉在约 78 字符的固定列宽上，拖动分栏分隔条时也纹丝不动；现改为 `max-width: 100%`，预览占满
  编辑区全宽并实时跟随分栏宽度（无头浏览器实测：预览容器 1081px 全宽、拖动后布局正确）。
 
## 0.5.2

- **修掉「切了文件夹但列表没跟着换」**：宿主报的目录是正斜杠（`C:/Users/…`），而插件把记忆写盘时用 Node 的
  `path.resolve()` 存成了反斜杠（`C:\Users\…`）；两边比较只做「原样」与「忽略大小写」两次比对，没有统一
  分隔符，于是记忆匹配不上任何一个 root，包含基点退回主文件夹——视图用自己那份原样字符串还能匹配，所以
  头部名字换了、列表与编辑器却停在主文件夹，关掉重开也记不住。现在路径比较与分隔符无关（`samePath` /
  `matchRoot`，`main.js` 与 `lib/roots.ts` 同步改），**已经写坏的旧记忆也一并救回**，无需用户重新切一次。
- 用例补上这条链路：`verify-roots.mjs` 断言分隔符不同的同一个目录算命中；`verify-jail.mjs` 的桩宿主改成
  **正斜杠**（跟真实宿主一致）并断言切换后列的是兄弟文件夹自己的文件——修复前这一节必然失败。

## 0.5.1

- **修掉换文件夹后「用默认应用打开」/「在文件夹中显示」打开错文件**：这两条通道由宿主执行、只接受
  工作区相对路径，基点切到项目组里的兄弟文件夹时，相对路径会被宿主按**主文件夹**解析——两个文件夹
  里有同名文件就会打开另一个（0.5.0 的缺陷）。现在基点不是主文件夹时改送绝对路径，宿主对「本项目
  已注册文件夹根」下的绝对路径有对应的窄放行（ADR 0253）；基点仍是主文件夹时行为与 0.5.0 / 0.4
  完全一致。
- **换文件夹会把编辑器一起清干净**：树、展开、选中、搜索与已打开的文件整体重来，编辑器缓冲区也随
  文件关闭而清空（面板显示空态时不再留着上一个文件夹的文档），未保存的改动照旧先问过才切。

## 0.5.0

- **项目组多文件夹**：宿主可以把一个项目注册成多个本地文件夹（`workspace.get()` 与首次握手带上 `roots` /
  `projectId`）。面板左上角的文件夹名成了切换器：组的文件夹多于一个时点开就是这组 folder 的菜单
  （标出主文件夹、当前在看的那个打勾），键盘可达、带 `aria-haspopup` / `aria-expanded`，Escape 与点到
  外面都能关；只有一个文件夹（或老宿主不送组信息）时头部与 0.4.0 完全一样，不留点了没反应的入口。
- **看的是哪个 folder 按项目记住**：键 `p:<projectId>`（宿主没给 projectId 时用 `r:<主根路径>`），值必须
  命中当前 roots 才被信任、否则退回主根，最多 20 条、按最近写入淘汰；新项目从主文件夹开始。
- **包含基点始终只有一个 root**：树 / 读 / 写 / 新建 / 重命名 / 移动 / 搜索 / SQLite 一律相对当前选中的
  那个 root 解析，`..`、符号链接与 junction 逃逸、凭据黑名单一条都没放松；落在同项目另一个 root 下的
  绝对路径会先把基点切过去，再按「相对该 root」解析。
- **切换会重建视图状态**（树、展开、选中、搜索、已打开的文件），并照旧先过「未保存改动」确认——取消就
  什么都不换。

## 0.4.0

- **宿主驱动的打开请求**：入口 URL 的 `?piViewOpen=` 载荷与 `view:open` 推送两条路径都接住（挂载时同步读
  一次，加载完成后用于实时更新；加载完成前宿主改写 URL 重新加载），同一条请求重复投递只处理一次。项目
  内路径照旧展开并加载祖先目录，脏缓冲守卫照旧生效。
- **项目外的绝对路径也能打开与保存**：宿主自己选定的会话临时目录 / 附件路径带 `external` 标记，插件对它
  不做根内包含校验——它本来就在根外——凭据类黑名单照旧在原始、规范化与 realpath 三态全量生效。
- **左侧文件列表可整块收起**：宿主请求打开文件时自动收起并持久化，分栏宽度保留、展开即恢复，工具栏新增
  键盘可达的切换按钮。

## 0.3.1

- **「用默认应用打开」与「在文件夹中显示」**：文件右键即可（走宿主的 `fs.openDefault` / `fs.reveal`）。
  这两个动作只能由宿主代为执行，因此 manifest 首次声明 `fs.read`（root `workspace`、scope `**`）
  ——与内置 Files 视图逐项相同；插件自身的读写仍走自己进程内的 Node fs，网关不介入。
  目录对这两个动作无效（宿主返回 `INVALID_ARGUMENT`），所以只对文件提供。

## 0.3.0

**从「只能编辑文本」扩到「看得见各种文件」**：图片、音视频、分隔符文本、JSON 各自有了
自己的查看方式；剩下的二进制（zip / apk / exe）明确说「不支持预览」，不再含糊成
「疑似二进制」。

- **图片查看**：png / jpg / jpeg / gif / webp / avif / bmp / ico / svg。默认适应窗口，
  可切「实际大小」（超出即滚动），底部显示像素尺寸与体积，舞台铺棋盘格让透明区域可见。
  字节由主进程读成 **data URI** 随响应带过来——面板是 `file://` 的沙箱页，没有文件系统，
  相对路径只会指回视图自己，这也是本插件以前「检测得到图片但显示不出来」的根因。
- **音视频播放**：mp4 / m4v / mov / webm / ogv / mkv 用 `<video>`，mp3 / m4a / aac /
  wav / flac / ogg / opus / weba 用 `<audio>`。不自动播放（面板可能在用户没留意时切到
  媒体文件上，出声是越界的）；编码或封装不被支持时给出明确提示，而不是留一块黑框。
- **分隔符文本表格视图**：`.csv` / `.tsv` 打开即表格，首行当表头，表头吸顶、悬停整行。
  手写解析器支持引号包裹、`""` 转义、字段内换行、CRLF、参差的行；行数封顶 1000、
  列数封顶 60，超出时在表下说明。
- **JSON 折叠树**：`.json` / `.jsonc` / `.json5` 可切换树视图。默认展开两层，单节点
  最多直接渲染 100 个键，超长字符串截断显示（完整值在 title 里）。解析失败不是崩溃
  而是结果——`//` 注释、尾逗号这类非严格 JSON 会显示「解析失败 + 原因」，源码视图照常可编辑。
- **二进制文件说清楚**：zip / apk / exe 这类没有可预览形态的文件，提示改为
  「二进制文件（zip、apk、exe 等），暂不支持预览」，并给出该类型是否超限的具体数字。
- **体积上限分档**：文本 2 MiB、图片 8 MiB、音视频 24 MiB（后两类要走 base64，
  膨胀约 1/3，所以单独设限）。超限时提示里带上具体上限值。

### SQLite：只读浏览 + 结构 + 自定义 SQL 查询

- **新预览类型 `kind: "sqlite"`**：`.db` / `.sqlite` / `.sqlite3` / `.db3`，扩展名 + 文件头
  `SQLite format 3\0` 双重判定（Windows 的 `thumbs.db` 其实是 OLE 文件，只看扩展名会误判；
  魔数不对就退回普通文件处理）。fm.read 只读 100 字节的头部就返回概览，**因此不做体积限制**
  ——这是插件里唯一能打开大文件（几百 MB 的库）的预览类型。
- **字节不进视图**：数据库留在主进程里查，新增 `fm.sqlite.open` / `.rows` / `.query` 三个通道，
  每次只把一页行发给视图。分页与排序因此必须下推到 SQL。
- **浏览**：表/视图清单（`sqlite_schema`），分页取数（每页行数沿用表格那档偏好）、点表头排序、
  最左 `rowid` 列（视图与 WITHOUT ROWID 表自动退回普通取数）、`NULL` 灰显、BLOB 只显示体积、
  列类型与 PK/NOT NULL 放在表头悬停里。
- **结构面板**：列与类型、索引、触发器，以及 `CREATE` 原文（都在 schema 里，顺手就能给）。
- **只读 SQL 查询框**：`Ctrl/Cmd+Enter` 运行，可选行数上限（100–5000），显示耗时与截断提示；
  结果网格复用同一套表格（本地分页 + 本地排序，因为结果已被上限截断）。
- **只读是三层钉的**：`readOnly: true` 打开 → `PRAGMA query_only = 1`（实测 `DROP`/`INSERT`
  被 SQLite 拒绝）→ 语句白名单（只放行 `select`/`with`/`values`/`explain` 与只读 `pragma`，
  并强制**单条**语句：`node:sqlite` 的 prepare 对多语句是放行的，实测 `select 1; select 2`
  只执行第一条且不报错）。表名/列名先与 schema 核对再拼引号，排序方向只认 `asc`/`desc`。
- **性能与边界**：句柄 LRU（最多 2 个、闲置 60 秒关闭、文件被外部改动后自动重开）、
  单次取数上限 5000 行、单元格 4 KB 截断、OFFSET ≤ 10 万行（同步 API 没有中断接口，
  只能让查询天生有界）、行数用 `max(rowid)` 估算而非精确 `COUNT(*)`。
- **优雅降级**：运行时探测 `node:sqlite`，拿不到就只显示概览并说明原因，绝不让插件崩。

### CSV / TSV：分页 + 排序 + 布局重做

- **分页取代截断**。以前是「只显示前 1000 行」——第 1001 行往后就永远看不到了。现在整份
  文件一次解析、按页渲染，默认**每页 1000 行**；底部工具条给出「当前范围 / 总行数」
  「第几页 / 共几页」与前五页翻页，并能改每页行数（100 / 200 / 500 / 1000 / 2000 / 5000，
  选择会记住）。分页同时也是性能上限：文件再大，一次也只铺一页的单元格。
- **点击表头排序**：整格是按钮，一下升序、两下降序、**三下回到文件原序**（行号列会把原序
  显出来，所以「取消排序」是有意义的一档，不只是复位）。排序只重排数据行，表头不动，
  翻页自动回到第 1 页。
  - 整列都是数字 → 按数值比：`10` 排在 `2` 后面、`-10` 排在 `-5` 前面、`9.25` 排在 `9.5` 前面。
  - 否则按自然序文本比：`file2` 排在 `file10` 前面，大小写不敏感。
  - **空值永远沉底**，升序降序都一样（不然一按降序，空行全飘到最前面）。
  - 数字位与右对齐共用「整列都是数字」这一条判据，不会出现「右对齐却按文本排」的错位。
  - 排序键先算一遍再排（O(n) + 排序），并复用单个 `Intl.Collator` 实例——比较函数会被
    调用几十万次，每次新建 collator 会让大文件卡住。
- **布局改成「滚动区 + 钉在底部的工具条」**。以前行数说明写在表格后面，得滚到最底下才
  看得见；现在工具条固定，翻页、范围、每页行数一直在。
- **最左一列行号**（吸左）：横向滚动和翻页时都知道自己在第几行，序号跨页连续。
- **表头吸顶 + 行号吸左同时生效**：宽表两个方向都固定得住。吸顶/吸左的格子用不透明底色，
  不会透出下层内容。
- **斑马纹 + 整行悬停**：横向扫一行时不串行。
- **数字列自动右对齐**：整列（当前页、允许空值）都是数字才右对齐，小数点对得齐、量级一
  眼看得出来；混进一个非数字就退回左对齐。
- **单元格补 `title`**：被省略号截断的值，悬停可看全。
- 列数上限仍是 60，超出在工具条说明；解析上限改为 200,000 行（文件本身已被 2 MiB 限制，
  这里只是内存兜底）。

### 保存链路：深度检查后修掉的问题

- **保存后编辑器内容会退回旧版本（严重）**。保存成功时 `openFile` 必须换新对象——要把
  新的 `mtime` / `size` 作为下一次乐观锁的期望值——而 `EditorPane` 的 effect 依赖
  `[file]`，于是重新执行 `setDocument(file.text, …)`，把整个文档换成了**打开时那份旧文本**：
  光标归零、滚动回顶，界面却同时显示「已保存」。更糟的是紧接着再按一次 `Ctrl+S`
  （保存当时没有脏检查），会把这份旧文本写回磁盘，真的丢改动。
  现在「从磁盘装载」单独带一个 `loadToken`：换文件 / 重新加载 → 新 token；保存 →
  token 不变，编辑器据此跳过重装。
- **没有改动也会写盘**：习惯性按一下 `Ctrl+S` 就会抬一次 `mtime`、写一行审计；如果文件
  正好在别处被改过，还会莫名弹出冲突框。现在没有改动直接返回（冲突框里的「覆盖」是
  显式意图，照写）。
- **连按两下 `Ctrl+S` 会自己撞出冲突**：第二次用的是同一个 `mtime` 期望值。现在同一个
  文件的重复请求复用正在进行的那次保存，不发出第二次写。
- **保存回来时用户可能已经切走**：元数据、脏标记、冲突框会落到新打开的文件上，导致
  下一次保存必然误报冲突。现在只在目标文件仍是当前文件时才应用结果。
- **`Ctrl+S` 只在编辑器有焦点时有效**：点了工具栏按钮、或停在预览 / 表格 / 树视图上就按
  不动。现在窗口级也监听（编辑器内部照旧，已 `preventDefault` 的会跳过，不会存两次）。
- **「从磁盘重新加载」在干净文件上是灰的**：外部改了文件反而拉不进来。现在一直可用
  （有未保存改动时仍先弹确认）。

### 顺带修掉的两个真问题

- **长 Markdown 预览被裁掉且滚不动**：`.md-scroll` 是普通流里的子块（`height:auto`），
  父级又是定高 + `overflow:hidden`，于是内容一旦超过一屏就被裁掉，而 `overflow:auto`
  因为高度没被约束根本不出现滚动条。现改为四种查看器统一绝对定位铺满内容区。
- **预览渲染的是「打开时」的文本**：改了内容再切到预览，看到的是磁盘上的旧版本。现改为
  读编辑器里的当前文本（文件刚换、编辑器还没装载新内容时退回文件内容，不会串文件）。

### 校验

- 新增 **`pnpm verify:viewers`**（已并入 `pnpm verify`）：CSV 解析的 12 个用例、
  JSON 合法/非法、「哪个文件有哪几种看法、默认落在哪一侧」的判定，以及**保存不得更换
  `loadToken`** 这条不变式（它一旦被破，上面那个「保存后内容回退」就会回来），全部离线断言。
- 冒烟测试补 `[4b]`：用保存返回的 `mtimeMs` / `size` 紧接着保存第二次（视图正是这么做的，
  有偏差用户就会吃到假冲突）、CRLF 转换后的 `size` 与磁盘一致、外部删掉文件后保存会重建。

## 0.2.0

- **修复代码没有语法高亮**：根因是 `codemirror` 的 `basicSetup` 内部注册了
  `syntaxHighlighting(defaultHighlightStyle, { fallback: true })`，与插件自己的高亮样式
  形成两个 fallback 高亮器，谁生效并不确定。现改为显式组装扩展列表，高亮器只有一个。
- **语言解析改为显式注册表**：不再用 `@codemirror/language-data` 的启发式匹配
  （它会让 `.ts` 匹配到错误的语言，并且把 Angular/Jinja/Liquid/Wast 等一堆用不到的语言
  也打进包里）。现在按扩展名/文件名精确映射，产物同时从 1.87 MB 降到 1.30 MB，
  并新增 C#、Kotlin、Scala、Dart、Objective-C 支持。
- **新增 `pnpm verify`**：两个离线校验脚本，覆盖「静默失败」的两条链路——语法高亮
  （跑完整的解析→高亮 token 链路）与 Markdown 预览（断言真实元素树、链接白名单、
  无 `dangerouslySetInnerHTML`）。
- **文件列表选中态与悬停态明确区分**：悬停是淡中性底色；选中是强调色底 + 左侧强调色竖条
  + 前景色文字 + 中等字重，鼠标移开保持、悬停到选中行上再加深一档。
- **新增右键菜单**：文件/文件夹上右键可新建文件、新建文件夹、重命名、移动、打开、刷新；
  列表空白处右键提供「在此新建」与刷新。支持 ↑↓ / Home / End / Enter / Esc。
- **新增 Markdown 预览 / 编辑切换**：`.md` / `.markdown` / `.mdx` 工具栏出现切换按钮，选择会记住。
  预览支持标题、围栏代码块（复用编辑器的语法高亮）、引用、分隔线、有序/无序/任务列表
  （按缩进嵌套）、表格（含对齐）、行内 code / 粗体 / 斜体 / 删除线 / 链接 / 图片。
  预览渲染为 React 元素而非 `innerHTML`，结构上不存在注入面；链接不导航。

### 开发期修掉的两个真问题

- Markdown 行内解析在递归处理嵌套强调时共享了同一个带 `g` 的正则，内层调用破坏外层的
  `lastIndex`，导致预览卡死并吃光内存。现改为每次调用新建正则。
- 右键菜单的副作用依赖了每次渲染都新建的数组，会让方向键导航时焦点不断被拽回第一项。
  现改为用 ref 取最新值、副作用只在挂载时建立。

## 0.1.0

首个版本。

- **右侧工作面板视图**（`contributes.views` + `ui.view`）：完整目录树、左右分栏、内容可编辑保存。
- **目录树**：懒加载、目录优先、键盘导航（↑↓ Home End ←→ Enter）；行图标随文件类型变化，覆盖代码、配置、样式、标记、数据、脚本、图片、压缩包、字体、锁文件等常见类型，并对 `package.json` / `Dockerfile` / `LICENSE` 等特殊文件名单独判定。
- **编辑器**：CodeMirror 6，行号、查找替换、多光标、括号匹配、代码折叠。
- **文件操作**：新建文件、新建文件夹、重命名、移动。
- **按文件名搜索**：项目级分页搜索，结果可直接跳转并展开定位。
- **忽略规则**：按 `.gitignore` / `.ignore` 隐藏条目，可一键切回显示；没有规则文件时展示全部条目。
- **安全护栏**：路径包含校验（拒绝 `..` 与符号链接/junction 逃逸）、敏感路径黑名单、原子写（临时文件 + fsync + rename）、`mtimeMs` + size 乐观锁的冲突检测、写入审计日志、预览与写入体积上限。
- **跟随宿主外观**：亮/暗与中英文跟随 PI-Desktop 主体。
