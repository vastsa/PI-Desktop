# 文件管理器（File Manager）

## 0.17 快捷操作

- 在已展开的树中筛选时保留祖先路径；没有命中可转到全项目搜索。方向键左右进入子项或回到父项。F2 行内重命名，新建也在目标目录内输入；Enter 确认、Esc 取消。Ctrl/Cmd 或 Shift 多选本地普通文件，可复制相对路径或批量打开。
- Ctrl/Cmd+P 按最近访问、文件名和路径快速打开（最多 40 个候选；全项目搜索仍可翻到所有结果）。Ctrl/Cmd+Tab 切回最近的文件，Ctrl/Cmd+Shift+T 从磁盘重新打开关闭的文件，不恢复已放弃的草稿。焦点不在文本输入区时按 Alt+←/→ 前后导航。文档标签可拖动排序，中键关闭仍有草稿确认。快捷键需要宿主将按键传入工作面板。
- 筛选下方可打开「单击预览，双击固定」，默认关闭。预览标签用斜体显示，编辑后自动固定；仅在下一个文件读取成功后替换未修改的预览。
- 仅本地监听可用时复用完整搜索得到的文件名索引，不持久化、不索引正文。文件操作、监听事件和目录切换会触发修复或重新扫描；单次索引最长 30 秒，未命中、过大或监听不可用时使用分页扫描。目录先显示，Git 徽标随后补齐。长会话产物按视口渲染，键盘可到首尾。

## Session artifacts

Choose the box in the activity bar to see the selected conversation's artifacts
in the file manager workbench. The view shares the top bar, sidebar width and
collapse controls, and reuses the file manager's document tabs, turn grouping
and preview surfaces for text, Markdown, tables, images, media, PDF, JSON and
Git-style comparison.

Artifacts are shown as a file/folder tree with Git-style `A` / `M` status for
the first retained version and later revisions. Use the tree/list switch beside
the sidebar refresh button to choose a flat list; tree layout adds an
expand-all/collapse-all button for roots, folders and turn groups. List rows
keep root-qualified paths when roots are shown. Group by file or turn; clear the
last-N input for all turns. When every artifact belongs to the current directory
or workspace root the tree has no root headers; when an artifact lives outside
it, the tree adds root folders for each workspace root or external location.
Select a retained version to compare it with the preceding one, reveal the
current original, or save a new copy. The preview never substitutes the current
disk file. Git and editor drafts are independent.

The host captures native writes, command deliveries under `PI_OUTPUT_DIR`
and explicitly presented local files. It does not scan the project. The
`session.artifacts.read` and `session.artifacts.preview` grants are required;
older hosts and remote projects cannot supply these snapshots.

## Desktop file locations (0.14.0-pi.2)

Desktop can open a file at a 1-based source line and column through either the
cold `piViewOpen` URL query or a warm `view:open` payload's `path`. The location is
`pi-file-open:v1:` followed by `encodeURIComponent(JSON.stringify({ version: 1,
path, requestId, line?, column?, mimeType? }))`, bounded to 8192 characters.
Paths must be nonblank and contain no NUL. Request IDs are nonblank strings of
at most 128 characters; MIME hints are nonblank strings of at most 255 characters.
Lines and columns are positive safe integers, and columns require a line.
Unknown or malformed envelopes display an error without reading a file.
Legacy literal paths and pi.1 request-ID deduplication remain supported.

Positioned text opens in source mode without changing ordinary Markdown preview
preferences. Positions clamp to the loaded document, including empty files.
Fresh requests relocate existing tabs, preserving dirty buffers and undo history;
late requests cannot replace the latest file or cross a workspace change.
For extensionless external attachments, an allowlisted MIME hint selects an
existing bounded image, media or PDF reader after normal path checks. A new MIME
hint can refresh a clean untyped attachment; drafts typed during that read and
their undo history are preserved. Host-selected external documents and errors
remain accessible without an open project. Superseded root switches restore the
committed runtime root before newer reads and cannot reset newer documents.
Credential exclusions and SSH read-only behavior remain in force.

## SSH workspaces

Remote directory browsing and text/image previews use the Host's scoped
`pi.fs.list` / `pi.fs.readPreview` service, rather than this computer's Node
filesystem. The panel labels remote projects as read-only. Text previews are
limited to 512 KiB and images to 5 MiB; unsupported and oversized files report
their status explicitly. Search, Git, watch, editing and local application
actions are unavailable remotely. Returning to a local project restores the
ordinary local features. Failed directory requests show their error and a Retry
button instead of remaining on Loading.

This requires Desktop remote workspace metadata and the paired Host's
`workspacePluginFiles` capability from the companion fix for
[PI-Desktop #1711](https://github.com/vastsa/PI-Desktop/issues/1711). Older Hosts
report an upgrade error; remote requests never substitute local files. Local
projects remain compatible with the existing minimum Desktop version.

Run `pnpm verify:remote` and `pnpm verify:tree` in `views-src` for isolated
regressions. Cross-repository Electron validation runs the production view and
plugin process through Desktop's broker, a loopback RACP server and the real
Host filesystem service; see `scripts/e2e-remote-file-manager.mjs` in the
companion Desktop branch. It does not connect to user SSH servers or profiles.

### Paired release for #1711

Version 0.9.1 keeps this repair distinct from the existing v0.9.0 tag. The
companion [Desktop PR #1824](https://github.com/vastsa/PI-Desktop/pull/1824)
merged on 2026-10-27 as `467bc517` and adopted this source as the bundled
hotfix `0.9.1-pi.1`, so the Desktop repair no longer depends on this repository
being released. Merging and publishing this branch is a source-synchronisation
step for the maintainer: tag the accepted commit and publish the same runtime
bytes to the marketplace, preserving the existing v0.9.0 tag.

Prepare the runtime with `node scripts/prepare-package.mjs`, then run the
official `pi-plugin check dist/runtime` and `pi-plugin pack dist/runtime`.
The runtime includes `remote-workspace.js` and
`views/assets/pdfjs-LICENSES.txt` as well as the main process, manifest,
built view, README and changelog; omitting either new runtime file makes the
vendored update incomplete.

If this repository publishes a release later, Desktop must copy that runtime, preserve its local
MIT license and CommonJS marker, and update `UPSTREAM.md` and the bundled
provenance tests using the real tag, commit, marketplace artifact checksum
and per-file checksums. Run the cross-repository Electron journey against
`apps/desktop/resources/plugins/pi.file-manager` on the updated Desktop PR
integration candidate. A separate development-plugin run does not validate
the shipped bundle.

在 PI-Desktop 的**右侧工作面板**里浏览、查看并编辑当前项目的文件：完整目录树（图标随文件类型变化）、左右分栏（侧栏可停靠在左或右并可整块收起）、代码高亮编辑与保存、PDF 预览、图片与音视频查看、CSV/JSON 结构化查看、在项目组注册了多个本地文件夹时切换当前浏览的那个 folder（按项目记住），以及新建、重命名/移动、右键复制路径、**通过…打开**（二级子菜单列出这台机器上真的装了的程序，按文件类型过滤，选中即用那个程序打开）、按文件名搜索、**git 联动**（文件列表里直接标出哪些文件被修改、哪些是新增，并能逐行查看它相对上次提交的具体变更）、**文件监听**（文件在编辑器之外被改动会自动重新读取并刷新列表）；宿主还可以让视图直接打开某个文件——包括它自己选定的项目外路径（会话临时目录 / 附件）。

## 功能

- **加载反馈**：首次读取时按列表、正文、差异、表格或页面显示对应的骨架。快速请求不播放动效；系统启用「减少动态效果」时使用静态占位。同一目录、文件或数据集后台刷新时优先保留已显示的内容，失败时显示错误而不是持续播放动画。

- **Document tabs**: Reopening a file selects its tab. Files with matching names show their parent directory. Each tab keeps its own draft and view mode. Right-click a tab to save that draft, locate the file in Explorer, copy its path or close tabs. Git diffs share the same strip without replacing drafts; commit tabs offer **Copy commit SHA**. See [tab menus and moves](#tab-menus-and-moves).

- **完整目录树**：懒加载、可按层展开、目录在前。每一行的图标随文件类型变化——文件夹、代码、JSON、Markdown、样式、HTML/Vue/Svelte、YAML/TOML、Shell、SQL、图片、压缩包、字体、锁文件等各有自己的字形与配色；`package.json`、`Dockerfile`、`LICENSE`、`.gitignore` 这类特殊文件名优先于扩展名判定。
- **选中态与悬停态明确区分**：悬停是淡淡的中性底色（只表示鼠标位置）；选中是强调色底 + 左侧强调色竖条 + 前景色文字 + 中等字重，鼠标移开也保持，悬停到选中行上还会再加深一档，不会让人误以为选中丢了。
- **右键菜单**：文件、目录和列表空白处只显示各自适用的操作，删除放在末尾。HTML、HTM 与 XHTML 可在「通过…打开」里选择内置浏览器；菜单保留方向键、Enter 与 Esc 导航。
- **复制相对路径 / 复制绝对路径**：右键任一文件或文件夹即可。相对路径以当前浏览的文件夹为基准（正斜杠）；绝对路径是能直接贴到别处的完整路径（基点不是主文件夹时按那个文件夹拼）。成功与失败都给一条 toast 并带上复制的内容，不会静默地什么都没发生。
- **通过…打开（二级子菜单）**：鼠标停在菜单项上即展开，列出**这台机器上真的装了的**程序：系统默认应用，以及 VS Code、Zed、Chrome、Edge 等（装了哪几个就列哪几个），选中就用那个程序打开当前条目。**按文件类型过滤**——编辑器什么都能打开（文件与文件夹都行），浏览器只出现在它真能渲染的网页类文件上（`.html` / `.htm` / `.shtml` / `.xhtml` / `.mhtml` / `.svg` / `.pdf` / `.xml`）：拿 Chrome 打开 `App.tsx` 只会看到一个纯文本加载页，那是噪音，所以干脆不列。探测只在启动时做一次、**按天缓存**（同一台机器同一天里，第二个窗口、第二次启动都直接读那份缓存），并且**不遍历目录**：只读注册表 `App Paths` 与 `StartMenuInternet`、在 `PATH` 上按候选命令名找可执行文件、再对少数固定安装位置各做一次 `stat`，每条都是 O(候选数)。一个程序都没探到时只留「系统默认应用」这一项，不放点了没反应的条目。
- **底部活动栏 + 单侧栏**：活动栏横向收在底部，不占用面板横向宽度；视图切换（资源管理器、全项目文件名搜索、源代码管理）与侧栏左右停靠/收起按钮归为紧凑一组，并随侧栏停靠方向自动整体靠左或靠右对齐（持久化保存）。资源管理器的筛选只匹配已加载条目。拖动分隔条（或聚焦后按方向键）可调整宽度，拖拽与键盘方向随侧栏所在位置自动适配；更窄的面板自动为内容留出空间，不覆盖记住的宽度。点击当前活动图标、底部收起按钮或 `Ctrl/Cmd+B` 可收起侧栏。支持会话目录的宿主保留当前侧栏开关状态，旧宿主打开文件时仍自动收起。
- **项目组里的多文件夹切换**：宿主把一个项目注册成多个本地文件夹（`workspace.get` / 首次握手的 `roots`、`projectId`）时，面板左上角的文件夹名就是切换器——点开是这组 folder 的菜单，标出主文件夹、当前在看的那个打勾；键盘可达（`aria-haspopup` / `aria-expanded`，Escape 与点到外面都能关），树收起时也照常能用。**没有其他可切换目录时，顶部只显示当前目录名**，不留一个点了没反应的入口。切换会把树、展开、选中、搜索与已打开的文件整体重来，并照旧先过「未保存改动」确认——取消就什么都不换。看的是哪个 folder **按项目记住**（宿主给了 `projectId` 就按项目 id，否则按主文件夹路径；记忆里的路径必须命中当前的 `roots` 才被信任，否则退回主文件夹；最多记 20 个项目、按最近写入淘汰），新项目从主文件夹开始。
- **代码高亮编辑**：CodeMirror 6，行号、查找替换、多光标、括号匹配、代码折叠；查找 / 替换面板与「跳转到行」对话框的输入框、占位文本与按钮显式跟随插件的亮 / 暗调色板，不会退回 CodeMirror 的白底默认样式。按文件名加载对应语言的语法高亮，覆盖 TypeScript/TSX、JavaScript/JSX、JSON、Markdown、CSS/SCSS/Sass/Less、HTML、Vue、XML、YAML、TOML、Properties、Python、Go、Rust、Java、C/C++、C#、Kotlin、Scala、Dart、Objective-C、PHP、Ruby、Lua、Shell、PowerShell、SQL、Dockerfile、Diff。全部随包内置、离线可用，不请求网络。`Ctrl/Cmd+S` 或工具栏按钮保存；**没有改动时不写盘**，保存后光标与滚动位置留在原处（不会跳回开头），界面显示的始终是磁盘上那份内容。焦点不在编辑器里（刚点过工具栏、或停在预览 / 表格 / 树视图）时 `Ctrl/Cmd+S` 同样有效。
- **Markdown 预览 / 编辑切换**：打开 `.md` / `.markdown` / `.mdx` 时，工具栏出现「编辑 / 预览」切换。预览支持标题、围栏代码块（带同样的语法高亮）、引用、分隔线、有序/无序/任务列表（按缩进嵌套）、表格（含对齐）、行内 code / 粗体 / 斜体 / 删除线 / 链接 / 图片。切换会记住。
- **PDF 预览（只读）**：打开 `.pdf` 即可连续上下滚动阅读，支持「单页 / 双页 / 双页（封面单独）」布局、上一页 / 下一页、输入页码跳转、缩放（10%–400%）、适应宽度与 100% 实际大小；适应宽度会跟随面板和分栏尺寸，按当前布局中已知最宽页面组的实际尺寸计算。滚动切页保持比例，封面和末尾落单页不会自动放大；惰性加载发现更宽页面时扩展宽度依据。点击「导航」展开侧栏：**缩略图**定位页面并标记当前页，**目录**展示 PDF 内置的嵌套书签并跳转，**文档信息**展示文件名、体积、页数、标题、作者与日期等元数据；没有内置书签时明确提示。有文字层的 PDF 可以选择并复制文字，并可全文查找（中英文命中高亮与计数、上一个 / 下一个匹配，支持区分大小写、全字匹配和正则表达式三种开关组合；无效正则会提示并清除命中，修正后恢复；Enter / Shift+Enter 跳转、Escape 关闭）；清空查询或关闭后清除高亮。焦点位于 PDF 阅读区时 Ctrl/Cmd+F 打开查找。扫描件显示原始图像，不提供 OCR。PDF.js、Worker、字体映射与图像 / 色彩解码资源全部随包内置，离线可用。主视图缓存邻近页面，缩略图按可见范围渲染并释放不再使用的页资源；窄面板的导航侧栏覆盖显示，跳转后自动收起，也可按 Escape 关闭。切换文件后释放文档与 Worker；单文件上限 **24 MiB**。

  正则查找按页在独立 Worker 中执行，不重复解析 PDF；单页运算超过 1 秒或命中超过 10 万个时停止、清除本次命中并显示提示，可简化表达式后继续查找。清空、关闭、切换查找模式或文档会取消旧任务。Worker 无回应时，文档销毁也有 1 秒等待上限，并清理该文档的字体、滤镜和监听。
- **图片查看**：png / jpg / jpeg / gif / webp / avif / bmp / ico / svg。默认适应窗口，可切「实际大小」；底部显示像素尺寸与文件体积，舞台铺棋盘格，透明区域一眼可见。
- **界面字号联动**：预览区的字号不再写死，而是走一组 `--fm-type-*` 变量，并按宿主「界面字号」（`fontScale`）选档：Markdown 正文 13 / 14 / 15px，代码、表格、JSON、Git 差异与 PDF 工具栏同步微调。宿主已经把 docked 面板整页按 `fontScale × windowZoom` 缩放，插件这边只做离散档位、绝不再乘一次 `fontScale`，所以不会双重放大。宿主改字号后面板跟着变，不用重开。老宿主还没有这个字段时按 1 处理，字号保持原样。
- **音视频播放**：mp4 / m4v / mov / webm / ogv / mkv 用播放器，mp3 / m4a / aac / wav / flac / ogg / opus / weba 用音频条。**不自动播放**；编码或封装不被支持时给明确提示，而不是留一块黑框。
- **CSV / TSV / xlsx 表格（分页）**：打开 `.csv` / `.tsv` 就是表格；`.xlsx` 先在主进程里按只读方式解包，转成同样的表格文本（多张表用表名隔开；不执行宏、不读 `vbaProject.bin`、绝不写回原文件。上限 8 MiB 压缩包、单个部件解压 32 MiB、8 张表、5000 行、60 列、单格 2000 字，超出会在表格上方按界面语言说明，不再往数据里塞一行提示）。工作簿只有**表格**这一种看法：它显示的是派生文本、不是文件字节，所以既没有编辑页签，主进程也拒绝对 `xlsx` / `xlsm` 写入——保存不可能覆盖原文件。日期单元格显示的是 Excel 的序列号，公式单元格显示缓存值（没有缓存值的显示为空）。默认**每页 1000 行**；底部工具条可以翻页（首页/上一页/下一页/末页）、看「当前范围 / 总行数」，也能改每页行数（100–5000，选择会记住）。首行当表头且吸顶，最左一列是行号且吸左，整行悬停高亮，整列都是数字时自动右对齐，被省略号截断的值悬停可看全。**点表头排序**：升序 → 降序 → 取消（回到文件原序）；整列都是数字按数值比，否则按自然序文本比，空值永远沉底。解析支持引号包裹、`""` 转义、字段内换行、CRLF 与参差的行；列数上限 60、解析上限 20 万行，超出会在底部说明。工具栏可切回源码编辑（`.xlsx` 除外，它只有表格）。
- **JSON 折叠树**：`.json` / `.jsonc` / `.json5` 可切树视图，默认展开两层、单节点最多直接铺 100 个键，长字符串截断（完整值在悬停提示里）。`//` 注释、尾逗号这类非严格 JSON 不会炸面板，只显示「解析失败 + 原因」，源码视图照常可编辑。
- **SQLite 数据库（只读）**：`.db` / `.sqlite` / `.sqlite3` / `.db3` 打开即用——顶部概览（体积、页大小 × 页数、编码、SQLite 库版本、WAL 提示），「浏览」页签里选表或视图看数据（分页、点表头排序、最左 `rowid`、`NULL` 灰显、BLOB 只显示体积）、「结构」按钮看列与类型/索引/触发器/`CREATE` 原文，以及「SQL」页签里的**只读查询框**（`Ctrl/Cmd+Enter` 运行，可选行数上限，显示耗时与截断提示）。
  这是插件里**唯一能打开大文件**的预览类型：数据库的字节根本不进视图，主进程每次只取一页。
- **二进制说清楚**：zip / apk / exe 这类没有可预览形态的文件，提示「二进制文件（zip、apk、exe 等），暂不支持预览」，不做魔法识别，也不假装能解压。
- **文件操作**：右键新建或重命名，把文件或文件夹拖到目标目录即可移动；拖回根目录无需输入路径。目标同名时不覆盖。搜索框旁的「全部展开 / 全部收起」作用于目录层级，不会关闭正在编辑的文件。
- **用默认应用打开 / 在文件夹中显示**：文件右键即可（`fs.openDefault` / `fs.reveal`）。这两个动作由宿主执行，权限与范围同内置的 Files 视图。项目里换过文件夹之后，基点不是主文件夹时改送绝对路径——宿主这两条通道只接受工作区相对路径，送相对路径会被按主文件夹解析，两个文件夹里有同名文件就会打开另一个；宿主对「本项目已注册文件夹根」下的绝对路径有对应的窄放行（ADR 0253）。
- **按文件名搜索**：整个项目范围内分页搜索，点击结果直接跳转并展开到该文件。
- **宿主请求打开文件**：宿主可以要求视图打开某个文件，两条投递路径（视图入口 URL 的 `?piViewOpen=` 载荷、`view:open` 推送）都已接住，同一条请求重复投递只处理一次。支持 `pi.session.getActiveDirectory()` 的宿主上，临时会话默认浏览会话目录，项目会话默认浏览项目目录，可在左上角下拉菜单切换。点击聊天中的会话文件会自动切到会话目录；点击项目文件则切回对应项目目录。切换后目录名短暂高亮并显示提示。会话目录不写入项目偏好，Git 操作仅用于项目目录。**项目内相对路径**以主文件夹为基准（当前看的若不是主文件夹，会先切回主文件夹再打开）；**落在同项目另一个 root 下的绝对路径**会先切到包含它的那个 root、再按「相对该 root」打开（祖先目录照旧展开、行照旧高亮，效果与点击搜索结果一致）；**其他绝对路径**（如附件或旧宿主指名的会话文件）照旧走 0.4.0 的外部行为——不进树、不高亮任何行、基点不动。打开前照旧走「未保存改动」确认，不会静默丢弃编辑。
- **git 联动（状态 + 变更内容）**：文件列表里每一行带一个 git 徽标——**绿 `A` 新增**（含未跟踪的新文件）、**琥珀 `M` 已修改**、**红 `D` 已删除**、**蓝 `R` 已重命名**、**紫 `U` 冲突**——文件行尾再给出相对上次提交的增删行数（`+N` / `−N`）；**目录上给的是整棵子树的汇总**（取子树里最值得注意的那个状态 + 受影响文件数），所以不展开也能看出「哪个目录脏了」。悬停能看到完整说法（是否已暂存、是不是未跟踪）。左侧列表顶部一句话概览当前分支与各类变化的文件数（干净时显示「工作区干净」）。
  打开一个有改动的文件后，工具栏出现「变更」按钮（右键菜单里也有「查看变更」），点开是**逐行对照的 unified diff**：新增行绿底、删除行红底、两侧行号、hunk 头保留所在函数名，**已暂存（HEAD → 暂存区）与未暂存（暂存区 → 磁盘）分段标注**；未跟踪的新文件按「全文都是新增」展示，被删除的文件仍能看它删掉了什么。保存之后徽标与差异立刻跟上（主进程那边的状态快照被当场作废）。
  源代码管理侧栏可切换「更改 / 历史 / 分支」；分支列表只读，切换分支请使用 Git。更改按已暂存、工作树和未跟踪分组，单文件和批量暂存/取消暂存均可用。提交说明在切换侧栏时保留，提交成功后清空；可点击提交或按 `Ctrl/Cmd+Enter`。差异按文件、提交详情按 SHA 打开独立标签，与编辑标签共用内容区。顶栏同步菜单支持 Fetch / Fetch From、Pull（仅快进）/ Pull (Rebase)、Push / Push To 和需明确确认的 Force Push（带租约）。底部状态栏显示分支、基于本地跟踪引用的领先/落后，以及当前内容类型和源码光标位置。使用仓库配置的标准 HTTPS/SSH 远端；交互式凭据、特殊配置或冲突仍请用外部 Git。
- **文件监听（自动刷新）**：本地项目默认开启。外部应用新增或删除文件后，可见目录会自动更新；正常情况下每 400ms 检查一次系统事件。批量改动分批消化，返回面板时重新核对，系统不支持递归监听时改为定期读取可见目录。未展开的目录在展开时读取最新内容。
  打开的文件如有未保存改动，只提示外部更改，不覆盖编辑器。工具栏显示自动刷新的开关状态，也可随时手动刷新。
- **编辑 / 预览 / 变更 是一组互斥页签**：打开有 git 变化的文件时，工具栏是同一个 tablist——「变更」与「编辑 / 预览」同组，因此从任何一侧都能点进去、再点回来，内容区**一次只会有一种视图**（0.8.0 时「变更」是 tablist 之外的独立开关，于是「预览 + 变更」能同时成立，两个整块高的视图会压在一起；0.8.1 把判定收进 `lib/pane.ts` 的单值 `contentKind()` 后不可能再发生）。变更页签只对文本文件给出。
- **忽略规则**：项目里有 `.gitignore` / `.ignore` 就按规则隐藏条目（可用工具栏的眼睛按钮切回显示）；**一个规则文件都没有时，目录树展示全部条目**。
- **显示偏好**：亮/暗配色与界面语言（中文 / English）默认跟随 PI-Desktop。顶栏可切换当前视图的亮/暗配色，也可为源码开启或关闭软换行（持久化，不重置撤销历史）。

## 源码选区加入对话

在当前项目的源码编辑器中选中一段文字。复制时会保留原始纯文本，并附带项目路径、文件路径和行号，供支持行引用的宿主识别。宿主支持时，选区右键菜单也会提供「加入对话」。行号从 1 开始，包含起止行。选区刚好结束在下一行开头时，该行不计入。

行引用要求编辑器内容与已保存的文件一致。保存或重新加载后可引用行范围。改动未保存时，复制仍保留普通文本。

宿主通过 `window.pluginBridge.capabilities.composerFileLines` 声明支持右键入口。插件将 `{ workspace, path, start, end }` 传给 `composer.addFileLines`，也将同样的 JSON 写入剪贴板格式 `application/x-pi-desktop-file-lines`。`workspace` 是当前项目路径，`path` 是文件绝对路径。宿主负责验证来源、渲染标签，以及发送后按行读取已保存的文件。

Line references require the host bridge in [PI-Desktop #2129](https://github.com/vastsa/PI-Desktop/pull/2129).
An eligible view advertises support; each action still checks the active session,
project, permissions and installed plugin registration. Host rejection reasons
are shown in the failure toast. `path` may belong to another registered folder
in the project group and does not have to start with `workspace`.
Unsaved or externally changed documents show a save/reload hint. If clipboard
metadata cannot be attached, a toast explains the plain-text fallback.

## Tab menus and moves

Right-clicking a background tab does not switch editors. Close the clicked tab,
other tabs, tabs to its right, saved tabs (including read-only Git views), or
all tabs. A single confirmation lists the affected drafts. Cancel leaves the
whole selection open; a failed save also stops the close. Earlier successful
saves are not rolled back. Escape dismisses a menu and restores focus.

In Explorer, right-click a file to open it or a folder to expand, collapse or
refresh it. To move a local file, drag its row or open document tab onto a
folder. Hover to expand a nested destination, or use the root drop zone to
move a nested item back to the top level. Folder rows can also be dragged.
Alternatively, choose **Cut** and then **Paste here** on a destination folder
or the blank root area. Cut stays inside the current workspace and does not
use the system clipboard. Choose **Cancel cut** on the source to clear it.

Moves keep open drafts and their save paths together. Existing destinations
are rejected. Save or close affected drafts before deleting a file or folder.
These operations do not import OS files, move across projects, move symbolic
links or write to SSH workspaces. Dragging from the tree into the Composer
still creates a reference rather than moving the file.

## Drag a file into the Composer

On a supporting Host, drag a regular local file from the tree to the current
session's Composer to add a removable file reference to its draft. The view
calls `pluginBridge.startComposerFileDrag({ workspace, path })` during
`dragstart`, with the project identity and an absolute path from the active
folder. The Host owns drop admission and the draft. When the method is absent
or declines the drag, the tree still supports its ordinary internal move.
Remote files, directories and symbolic links do not start Composer drags.
The view can still reference a visible file while tree moves are unavailable,
for example under `node_modules` or while saving an editor tab.
See [PI-Desktop #2579](https://github.com/vastsa/PI-Desktop/issues/2579).

## Large workspaces and Git history

Open **Source Control → History** or **Branches → Branch graph**. The graph
follows local branch tips in topological order. Choose the current branch to
restrict it to HEAD's ancestry. The double ring marks HEAD, hollow nodes are
merges, and branch labels identify tips. Hover for the full ref list and SHA.
Scrolling near the end loads older commits; the button also works by keyboard.
If a branch moves during pagination, refresh instead of mixing histories.
This view never checks out a branch, contacts a remote or changes the index.

Opening a commit compares it with its first parent. The first file page and
patch appear together; remaining file names load automatically and can be
filtered by path. Selecting a file fetches only its patch. Long text patches
page in the view. On narrow panels the file list sits above the patch.

The Explorer reads sorted directory snapshots in batches of 512. Search
resumes until its traversal is complete. Large lists mount only a window
around the viewport. SSH still shows only entries supplied by the read-only
Host gateway. Path protection, command timeouts, the byte budget on buffered
Git commands, the 96 KiB per-blob history preview budget and index-write
safeguards remain in effect. A protected or unsupported file is not a cutoff
for subsequent files. See [desktop checks](tests/electron/README.md) for the
large-repository fixture.

## Session context card

On PI-Desktop hosts with session context cards (`ui.contextCards`, 0.24.0-beta.7
or later), the card lists the latest commits of the selected session's branch.
The card uses the current-branch mode of `fm.git.history`, not the all-local
graph. The same root and layout checks apply: a folder without Git, a
linked worktree, a detached HEAD or a failed read leaves the group out.

**All** opens Source Control → History in this view; a row also opens its commit.
The main process asks the Host with `pi.ui.revealView` and the location
`pi-file-manager:git/history?request=<nonce>[&commit=<oid>]`. The view treats only
that exact prefix as a navigation request; every other location is still a
file path. Hosts without context cards ignore the contribution.

## 安装

在 PI-Desktop 的 Plugins 页面：

1. **Load development plugin** → 选择本目录；或
2. 用 `.piplug` 安装包走 **Install plugin package**。安装更新后关闭并重新打开整个「文件管理器」页签，或重启 PI-Desktop，让视图载入新代码；PDF 文件的刷新按钮只重读文档。

装好后打开一个项目，在**右侧工作面板头部的切换菜单 → “Plugin views / 插件视图”** 分组里点击「文件管理器」。

> 这个插件没有命令面板入口，也不注册面板窗口——它只提供一个停靠在右侧栏的视图（`contributes.views`）。宿主没有提供「用命令打开视图」的通道，所以这里也不声明误导性的命令。

### Markdown previews

Preview follows CommonMark with GitHub Flavored Markdown via `react-markdown`
and `remark-gfm`, including 4-space indented code blocks. Bare HTTP/HTTPS and
`www.` URLs, bare email addresses, angle-bracket autolinks, and named and
reference links open through the host's external-link permission. URLs in code
remain literal. Raw HTML is displayed as text.

### Markdown image previews

Project-relative Markdown images render inline through the existing bounded
`fm.read` bridge, relative to the Markdown document's directory. Parent segments
may reach another directory inside the selected root. Root escapes, credential
paths, symlink escapes and oversized files remain denied by the file reader.
Missing, unreadable, invalid and unsupported images retain their alt-text
placeholder. Remote URLs, absolute paths and images beside external documents
remain placeholders; previewing a document grants no new filesystem or network
access. Reload the document to refresh its images.

Run `pnpm verify:markdown` in `tests/electron` for the isolated production-view
journey: decoded relative/encoded images, placeholder fallbacks, document switching,
reload and external-document isolation. See `tests/electron/README.md` for dependency
reuse and temporary-profile setup. This is a plugin capability proposal for #11;
Desktop adoption follows an accepted plugin release.

## 开发

```bash
cd views-src
pnpm install
pnpm typecheck
pnpm build      # 产物输出到 ../views（入库，宿主加载 views/index.html）
```

`views-src` 是源码（React + TypeScript + Tailwind + CodeMirror 6）；`views` 是构建产物，直接入库。构建为 **IIFE 单文件**并内联全部动态 import——宿主的视图用 `file://` 加载页面，`type="module"` 与 `crossorigin` 会被 Chromium 拦掉，所以 `vite.config.ts` 里有一个 `fileProtocolCompat` 插件负责改写 `index.html`。

PDF 使用 `pdfjs-dist` 的兼容构建与 `PDFViewer` 多页组件，并由 `pdf-assets-plugin.ts` 将 classic Worker、CMaps、标准字体、WASM 与 ICC 资源嵌入产物。`lib/pdfViewer.ts` 负责连续滚动、双页布局、缩放与页面缓存；`lib/pdfFit.ts` 独立记录各布局的已知最宽页面组，使适应宽度不依赖滚动页码，仅收集 PDF.js 已经初始化的页面尺寸，避免为了计算宽度额外预取整篇。`PdfSidebar.tsx` 提供虚拟化缩略图、书签与元数据，复用主视图的清理事件避免释放正在显示的页面。Worker 内的资源读取映射到 data URL，因此无需 CDN、本地服务器或 `file://` 下的模块加载；源码中的 `https://pi-file-manager.invalid/pdfjs/` 仅是包内资源标识，不会访问该地址。

`pdf-find-plugin.ts` 对固定 PDF.js 版本的查找接口加入异步等待和过期结果保护，正则 Worker 随 IIFE 内置；`pdf-lifecycle-plugin.ts` 为主 API 的启动、页面取消和销毁加入有限等待与前端资源清理。两者都检查版本与唯一源码锚点，库升级后必须重新核对。

桌面 PDF 与文件监听回归检查见 `tests/electron/README.md`，运行隔离的 Electron 实例与合成文档，检查实际生产 `file://` 界面及资源释放。后续修改相关行为时需要一并执行。

`main.js` 是手写、零依赖的 CommonJS，插件的依赖不会被安装，所以不要往它里面 `require` 第三方包。

### 打包

完成构建与桌面检查后，在仓库根目录运行 `node scripts/prepare-package.mjs`。脚本生成 `dist/runtime`，只复制 `manifest.json`、`main.js`、生产 `views/`（含第三方许可）、README 与 CHANGELOG；源码、测试夹具、QA 脚本和依赖均不进入运行包。

再对 **`dist/runtime`** 使用 PI-Desktop 官方 `PluginCheck` 和 `PluginPack`。开发加载仍可选择仓库根目录；正式安装包使用准备好的运行目录，避免将整个测试目录打进包内。

### 校验

```bash
cd views-src
pnpm typecheck
pnpm verify        # 项目组 / 路径限制 + 高亮 + Markdown + 查看器 + git + 监听 + PDF
```

`pnpm verify` 跑无需 DOM 的校验；生产 `file://` 工作台的交互回归另见 `tests/electron/README.md`：

- **`verify-roots.mjs`**：断言 `lib/roots.ts` 里那套纯规则——组形状（老宿主退化成单根、名字按
  路径末段补、`primary` 标记与顺序）、记忆键（`p:` / `r:`）、选中的 root（记忆命中才信，指向已被移出
  `Beta-old` 这种「名字有前缀关系」的目录不算命中）、记忆的 LRU 有界与「重写挪到末尾」。最后回头核对
  `Beta-old` 这种「名字有前缀关系」的目录不算命中）、记忆的 LRU 有界与「重写挪到末尾」。最后回头核对
  `main.js` 里那份同名常量与记忆键前缀：视图与主进程是两份独立实现，漂移了就会界面和越狱各按一个
  基点解析。
- **`verify-jail.mjs`**：桩宿主驱动**真实的 `main.js`**，在「项目组里选中的不是主根」的两文件夹项目上
  把包含基点当观测量断言：切到兄弟文件夹后目录树与根相对读取都跟着换、主根的文件从兄弟文件夹根相对
  读不到、`..` 与凭据文件照旧被拒、另一个已注册根下的绝对路径按组内归一化而不是当外部文件、淘汰与
  单键写入之后基点仍然是记住的那个文件夹、以及不带 `roots` 的老宿主照旧。
- **`verify-highlight.mjs`**：对 17 种真实文件走完整的
  `文件名 → 语言解析 → 载入 → 语法树 → 高亮 token` 链路，断言每种都产出足够多的
  不同高亮 class，并反向断言 `.txt` / `.bin` / `.zip` / `.png` / `LICENSE` 不会被误认领。
  CodeMirror 的高亮是「解析不出来就什么都不报」的典型——只 grep 产物字符串会漏掉
  运行时问题（本插件第一版就踩过：`basicSetup` 自带的 fallback 高亮器把自己的样式盖住了）。
- **`verify-markdown.mjs`**：断言预览真实产出的元素树（标题/列表/表格/任务列表/嵌套
  强调），链接协议白名单，以及**不存在 `dangerouslySetInnerHTML`**、原始 HTML 被转义。
  It also checks GFM autolinks (`http(s)://`, `www.`, email, angle-bracket,
  trailing punctuation) and verifies clicking a bare URL in a project document reaches the host.
- **`verify-viewers.mjs`**：断言 CSV 解析的 12 个用例（引号包裹、`""` 转义、字段内换行、
  CRLF、参差的行、截断与列数封顶）、分页切片（页码越界夹紧、末页不满、空表也有 1 页）、
  数字列识别、JSON 合法/非法两条路径，以及「哪个文件有哪几种看法、默认落在哪一侧」的判定。
  表格与树都是「把文件内容变成界面」的路径，解析器错了不会抛异常、只会静默显示错。
- **`verify-git.mjs`**：两层。① 用固定夹具钉住 git 三种输出格式的**解析**——`status --porcelain=v1 -z`（含重命名在 `-z` 下是「新路径 + 一条裸的原路径」两条记录）、`diff --numstat -z`（含二进制是 `-\t-`、重命名把路径留空再补两条裸路径）、unified diff（hunk 头、两侧行号、多个 hunk、二进制提示）；解析错了界面上就是「已修改」显示成「已新增」这种静默的错。② 起一个**真的临时仓库**，用桩宿主驱动**真实的 `main.js`**，断言 `fm.list` 的徽标（已修改 / 新增 / 已暂存 / 目录汇总 / 未改动的行是 `null`）、`fm.read` 带回来的状态、`fm.git.diff` 给出的具体改动行（替换、未跟踪文件的全文新增、已暂存分段、已删除文件）、凭据与越界路径照旧被拒、保存后状态立刻作废缓存、以及**非仓库目录下降级成「没有状态」而读文件照旧**。
  本机没装 git 时整层跳过（第一层仍然跑）。
- **`verify-editors.mjs`**：三层。① 解析夹具钉住编辑器探测的几种文本形态——注册表 `App Paths` 的 `(Default)` 取值、`StartMenuInternet` 的 `shell\open\command`（`"C:\…\chrome.exe" -- "%1"` 这种带引号带参数的写法要剥得干净）、`PATH` 上候选文件名的顺序（Windows 只认 `.exe`，排在第一位且只出现一次），以及注册表键名的精确优先 / 前缀兜底（Firefox 的子键带客户端哈希后缀，`FIREFOX.EXE-308046b0af4a39cb` 得能命中）。② 端到端：桩宿主驱动**真实的 `main.js`**，断言 `fm.editors` 的形状、落盘缓存的路径与内容、以及**视图拿不到可执行文件路径**（只给 id 与显示名）这条边界；再起**第二个真进程**读同一份缓存，断言结果一致且缓存文件没有被重写——这就是「一天只探一次、多开共享」要保证的东西。③ 路径守卫：未知编辑器 id、越出根的相对路径、凭据文件、`external` 形态、缺参数全部被拒。最后还有一条**真的启动一次**的用例：把「编辑器」设成 `node` 自己、被打开的是一段小脚本，断语由那个真实子进程写出来——它收到的参数正是被点开那个文件的绝对路径。
- **`verify-watch.mjs`**：三层。① 噪声与抑制的纯判定：`.git/`、任意层级的 `node_modules/`、凭据路径、本插件原子写的临时文件（`.README.md.<ts>.<rand>.tmp`）都不上报，而同名的真实文件照报；「这是我自己写的吗」这条抑制的记一笔 / 判定。② 端到端：临时目录 + 桩宿主驱动**真实的 `main.js`**，断言**操作系统真的把事件送到了**——外部改 / 外部建 / 外部删都出现在游标增量里、同一游标重复问幂等、`.git/` 与 `node_modules/` 的变化不进增量、**插件自己的保存不进增量**、抑制窗口过后同名改动照旧上报（监听不会慢慢失灵）、换文件夹后监听跟着换、没有项目时报告不可用而不抛错、`onUnload` 之后监听真的停了。③ 视图的判定（`lib/watch.ts` 纯函数）：变化在别处只刷目录、打开的文件被改且无未保存改动才自动重读、有未保存改动只提示不覆盖、刷新目录数有上限、游标落到历史之外时保守处理。
- **`verify-pdf.mjs`**：桩宿主驱动真实 `main.js`，验证 `.PDF` 大小写识别、base64 字节无损传递、24 MiB 边界与超限处理、空 / 损坏文件进入 PDF 查看器的路径，以及根外路径、符号链接、凭据限制与多文件夹切换；同时校验双页封面 / 末页的稳定宽度、混合尺寸分组、惰性 / 乱序加载及文档间隔离。PDF 的内容路由与只读行为还由 `verify-viewers.mjs` 覆盖；渲染和交互需使用真实浏览器验证。
- **`verify-context-menu.mjs`**：断言右键菜单的分组、顺序、适用文件类型与内置浏览器入口，不让新增操作静默挤乱已有动作。
- **`verify-theme.mjs`**：断言 CodeMirror 查找 / 替换面板与「跳转到行」对话框的输入框、占位文本与按钮显式使用插件主题变量，并且**连构建产物 `views/assets/index.js` 一起校验**——防止暗色外观退回白底白字的默认样式，也防止改了 CSS 忘了 `pnpm build`。同时断言预览字号阶梯：`body` / `.md-body` / `.cm-scroller` / 表格 / JSON / Git 差异 / PDF 工具栏与状态栏都走 `--fm-type-*` 变量、两个样式表里不再残留硬编码的预览字号（只有 PDF 加载占位的「…」是装饰性 24px），且构建产物里带着这套变量与规则。
- **`verify-type-scale.mjs`**：用 esbuild 把 `lib/typeScale.ts` 打进内存再断言——宿主 `fontScale` 的缺字段 / 非数字 / 非正值都退回默认档，0.8–1.5 映射到 compact / default / large / xl 四档且单调，档位只写 ±2px 以内的位移（不是乘法，避免叠在宿主整页缩放上），默认档位清掉内联变量、回落到 `:root` 的 `0px`。

PDF 浏览器验收应使用生产构建和离线 `file://` 页面：长文档连续滚动与页面底部可达、页码同步、三种布局与混合横竖页适应宽度、在封面 / 末页的单与双页交界处往返滚动和拖动后缩放不变且渲染事件停止、惰性加载新尺寸后比例稳定、缩略图与嵌套 / 命名书签跳转、无目录提示、页码标签与 Info / XMP 元数据、真实鼠标文字选择、旋转页与特殊页面单位、中文字体映射与扫描件 / CMYK 解码、360px 窄面板、主题与语言、快速切页后缩放、快速切换文件，以及加载 / Worker 失败后的恢复。关闭 PDF 后确认 Worker 和 Blob URL 均释放；浏览器模拟宿主桥通过后，仍需在 PI-Desktop 安装包中检查实际面板交互。

冒烟测试（在仓库根目录运行）：

```bash
node ../pi-file-manager-smoke-test.cjs
```

## 数据与安全

**这个插件用自己的 Node `fs` 读写当前项目里的文件，而不是宿主的 `pi.fs` 网关。**

为什么必须这样：宿主的 `manifest.fs` 在语法上就**禁止整树写入**（写入 scope 不能是 `**`），任何一个能通过校验的窄 scope 都会让「保存」变成每次都弹权限确认；而且 `pi.fs.*` 没有创建/重命名/移动，`fs.glob` 与 `fs.list` 还有条数上限、会跳过 `node_modules`、屏蔽凭据路径。与之对应的代价是：**宿主的权限网关不介入这些调用**，所以安全责任由插件自己承担。manifest 里因此没有申报 `fs.write`（写权限根本无法诚实申报），只申报了 `ui.view`（视图本身）、`ui.contextCards`（会话右上角的提交历史卡片）、`shell.openExternal`（预览里的链接交给系统浏览器，宿主只放行 http(s)/mailto 并写审计日志）与 `fs.read`——**后者用于查询当前会话目录，以及「用默认应用打开」与「在文件夹中显示」这两个只能由宿主代为执行的动作**（`fs.openDefault` / `fs.reveal`，权限与范围同内置的 Files 视图：root `workspace`、scope `**`）。这些通道由宿主按声明的范围校验，越界会被宿主自己拒掉。

插件自己实施的全部限制：

| 限制 | 说明 |
|---|---|
| 路径包含 | 相对路径只接受相对**当前选中的项目文件夹或宿主确认的当前会话目录**（folder root）的路径；绝对路径、`..`、以及 realpath 后落到该根之外的**符号链接 / junction** 一律拒绝。项目注册了多个文件夹时，包含基点仍然是**其中一个** root、绝不放大成整个组的并集（换基点只是换一扇门，门后的规则一条不变）；宿主请求打开的绝对路径若落在同项目的另一个 root 下，会先把基点切到包含它的那个 root、再按「相对该 root」解析，包含校验照旧全量生效。唯一的例外是宿主请求打开的其他外部绝对路径（如附件）：视图带 `external: true` 时才放行，**不做根内包含校验**（它本来就在根外），黑名单与 realpath 检查照旧全量生效 |
| 敏感路径 | `.ssh`、`.aws`、`.gnupg`、`.gpg`、`.git/**`、`.npmrc`、`.netrc`、`_netrc`、`.git-credentials`、`id_rsa*`、`*.pem`、`*.key`、`*.p12` 等读写全拒；`node_modules` 可读不可写。`.env` 与 `.env.*` 自 0.14.0 起不再屏蔽，是普通的可编辑项目文件（issue #14） |
| 原子写 | 先写同目录临时文件 → `fsync` → 保留原文件权限位 → `rename` 覆盖，中断不会留下半写文件 |
| 冲突检测 | 以 `mtimeMs` + 文件大小作为乐观锁；文件在编辑器之外被改动过时**不会静默覆盖**，会先弹对话框让你选择覆盖 / 放弃 / 重新加载 |
| 写入审计 | 每次写入追加一行到插件数据目录的 `write-audit.jsonl`（约 1 MiB 后轮转），因为宿主审计不到这条路径 |
| 数据库只读 | 以 `readOnly` 打开 + `PRAGMA query_only = 1`（实测 `DROP`/`INSERT` 会被 SQLite 自己拒绝），再叠一层语句白名单：只放行 `select` / `with` / `values` / `explain` 与只读 `pragma`，且必须是**单条**语句——`node:sqlite` 的 prepare 对多语句是放行的（实测 `select 1; select 2` 只执行第一条、不报错），所以必须自己拦。表名/列名先与 `sqlite_schema` 核对再拼引号，绝不直接插值 |
| 体积上限 | 文本预览 2 MiB、图片 8 MiB、音视频与 PDF 各 24 MiB、写入 8 MiB。图片、音视频与 PDF 的字节要以 base64 随响应发给视图（膨胀约 1/3），因此单独设限；超限时提示里会带上具体上限 |
| 外部编辑器 | 「通过…打开」由插件主进程 `spawn` 目标程序：可执行文件**只能来自插件自己探测出来的列表**（视图只递 id，递不了路径），被打开的条目先过与其它通道同一套根内包含校验与凭据黑名单；`spawn` 不经 shell、参数只有一条绝对路径，子进程 `detached` + `stdio: ignore` + `unref`，编辑器不随面板关闭而消失、也不吊住插件进程；每次打开记一条写入审计。Windows 上只认真正的 `.exe`（`.cmd` / `.bat` shim 要经 `cmd.exe`，那是多余的注入面）。浏览器只对网页类文件出现（`lib/editors.ts` 纯函数按扩展名过滤）。探测只读注册表与 `PATH`、不写任何东西，结果按天缓存在插件数据目录的 `editors.json` |

行为上的两点说明：

- `.git` 目录**不会出现在树里**（体量巨大且永远无用）。
- 忽略规则来自 `.gitignore` 与 `.ignore`（支持 `!` 取反、末尾 `/`、前导 `/` 锚定、`*` / `?` / `**`）。这是 gitignore 的一个子集，不支持 `\` 转义和 `[a-z]` 字符类；偏差只影响「显不显示」，且随时可以用工具栏的眼睛按钮翻盘。

**Markdown 预览的安全做法**：预览**不使用** `dangerouslySetInnerHTML`，而是把 Markdown 解析成 React 元素——节点由 React 转义，结构上不存在注入面，因此也不需要额外的 sanitizer。原因很直接：这个视图的 bridge 通向一个能读写项目文件的插件主进程，预览里的 XSS 就等于任意文件写入。预览中的链接也**不会让视图导航**（点一下就离开插件页面回不来了）：点击时由主进程调宿主的 `pi.shell.openExternal`，在系统浏览器里打开，宿主只放行 http(s)/mailto 并写审计日志；`javascript:` / `data:` / `vbscript:` 这类协议在插件侧就直接挡掉，宿主拒绝或旧宿主没有这条 API 时降级成把地址显示出来（issue #2）。

**网络边界**：浏览、预览与历史查询无需网络。显式执行 Git 获取、拉取或推送时，本机 Git 子进程可连接仓库中配置的远端；这不是宿主 `net.fetch` 通道，不会自动同步。插件数据目录里只放设置（分栏宽度、侧栏停靠方向、侧栏是否收起、显示开关、Markdown 默认视图、每个项目在看哪个 folder）、上面那份审计日志，以及编辑器探测的当日缓存（`editors.json`，只存探测到的程序路径，一天一份）。

## 已知限制

- **删除会先弹确认框**：目录整体递归删除，路径限制与写操作一致（限在当前选中的 folder root 内、拒绝根目录本身与凭据类路径），并记入写入审计；删除不可撤销。
- **「用默认应用打开」与「在文件夹中显示」只对文件有效**（宿主对目录返回 `INVALID_ARGUMENT`），入口在文件树的右键菜单里。
- **Markdown 预览里的图片只加载当前文件夹根内的相对路径**：项目内相对路径图片走 `fm.read` 通道内联渲染；远程 URL、绝对路径、越界路径与项目外文档旁的图片仍保留为占位块，不额外开放网络或跨目录读取。
- **会话目录不是项目文件夹**：每次会话目录操作都核对宿主返回的会话标识和目录路径。项目和当前会话目录之外的文件仍需由宿主指名并显式声明 `external`，不会把其父目录加入目录树。
- **跨会话草稿**：切换聊天时，会话目录中未保存的修改只暂存在当前面板内存中。回到原会话即可继续编辑、保存；即使另一会话中有同名文件也不会覆盖它。关闭面板、重载插件或退出应用前请先保存。手动切换目录、从会话目录跳到项目提交历史时仍会询问是否保存。
- **一次只看一个文件夹根**：项目注册了多个 folder 时，目录树、搜索、SQLite 与所有路径校验都是相对**当前选中的那个 root** 解析的——要看另一个 folder 就在左上角切过去（切换会重建视图状态）。组里的文件夹不会合并成一棵树：包含基点任何时候都只有一个。
- **二进制不可预览**：zip / apk / exe / tiff 只给提示——不解压、不列归档内容、不做十六进制查看。TIFF 单独说明：Chromium 解不了它，所以按二进制处理，而不是显示一张破图。
- **图片、音视频与 PDF 只读**：只做查看，不进编辑器、不能改（不影响其它文件的编辑）。
- **大文件不预览**：图片超过 8 MiB、音视频或 PDF 超过 24 MiB 只提示上限。
- **PDF 密码与扫描件**：需要密码的 PDF 提示改用默认应用解锁，本版不提供密码输入。扫描件可以查看，但不会进行 OCR，也不会凭空生成可选择的文字；损坏或不支持的 PDF 会明确报错。
- **`.avi` 这类按二进制处理**（Chromium 放不了）；`.mkv` / `.mov` 能不能播放取决于里面的编码，放不了会明确提示。
- **SQLite 只读**：不写入、不 VACUUM、不建 `-shm`。**WAL 模式下尚未合并回主文件的内容看不到**（顶部有提示）；加密库（SQLCipher）与损坏文件都明确报「读不了」，不会静默空白。
- **数据库深翻页有上限**（OFFSET ≤ 10 万行）：`node:sqlite` 是同步 API、没有中断接口，只能让查询天生有界——要看更远就在 SQL 框里加条件收窄。
- **表清单里的行数是估算**（`max(rowid)`）：精确 `COUNT(*)` 在大表上是全表扫描，请按需在 SQL 框里执行。
- **需要宿主运行时带 `node:sqlite`**（Node ≥ 22.5；当前宿主 Electron 43 / Node 24 满足）。探测不到时插件不会崩，只显示概览并说明原因。

## 许可

MIT。PDF.js 与随附字体、解码资源的许可声明见构建产物 `views/assets/pdfjs-LICENSES.txt`。
