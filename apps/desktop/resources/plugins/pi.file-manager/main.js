"use strict";

/**
 * 文件管理器 — PI-Desktop 插件主进程
 *
 * 插件 id: pi.file-manager
 * 视图:    contributes.views[0] → views/index.html（右侧工作面板）
 *
 * 为什么用原生 node:fs：
 *   宿主的 pi.fs.* 网关做不到本插件的核心诉求——manifest.fs 的 write/delete
 *   在语法上就禁止整树通配（plugin-sdk fs-policy.ts isWholeTreePattern），任何
 *   一个能通过校验的窄 scope 都会让「保存」变成每次都弹权限确认；而 fs.list /
 *   fs.glob 还有条数上限、跳过 node_modules、屏蔽凭据路径，并且没有创建 /
 *   重命名 / 移动。官方文档也承认这个边界：brokered gate「约束不了插件进程里
 *   的直接 Node 访问」（docs/spec/05-security/01-security.md）。
 *
 * 因此本插件自己承担全部安全责任：
 *   ① 路径包含：规范化 + realpath 双重校验，拒绝 .. 与符号链接 / junction 逃逸
 *   ② 敏感路径黑名单：.ssh / .aws / .gnupg / .git/** / *.pem / id_rsa* 等读写全拒；
 *      `.env` 与 `.env.*` 自 0.14.0 起不再屏蔽（它们是项目自己的配置，见下）
 *   ③ 原子写：临时文件 → fsync → chmod → rename，中断不留半写文件
 *   ④ 冲突检测：mtimeMs + size 作为乐观锁，外部改动过的文件不静默覆盖
 *   ⑤ 写入审计：追加到插件数据目录 write-audit.jsonl（宿主审计不到这条路径）
 *   ⑥ 上限：文本预览 2 MiB / 图片 8 MiB / 音视频与 PDF 24 MiB / xlsx 8 MiB /
 *      写入 8 MiB /
 *      单目录 3000 条 / 搜索分页（二进制预览走 base64，所以单独设限）
 *   ⑦ 宿主请求打开：宿主可以要求视图打开项目之外的文件（会话临时目录 / 附件，
 *      路径由宿主自己选定）。视图带 external: true 时才放行绝对路径，这条路径
 *      不做根内包含校验（它本来就在根外），黑名单与 realpath 检查照旧全量生效。
 *   ⑧ 项目组（0.5.0）：宿主可以把一个项目注册成多个本地文件夹（roots）。本插件
 *      同一时刻**只认一个** root 作为包含基点——当前选中的那个（记忆在
 *      prefs.projectRoots，按 projectId 记忆、缺 projectId 时按主根路径）。基点
 *      绝不放大成「整个组的并集」：换基点只是换一扇门，门后的规则一条不变。
 *   ⑨ git 联动（0.7.0）：状态与差异来自工作区里真实存在的 git（只读子命令
 *      status / diff / rev-parse，见下面「git 状态」一节），不是自己解析 .git/**。
 *      git 缺失 / 非仓库 / 超时都只是「没有状态」，绝不牵连列目录与读写。
 *
 * 通道：视图 window.pluginBridge.invoke("fm.*", payload) → onPanelInvoke。
 *   宿主对自定义通道的转发超时是 30s（plugin-runtime.ts PLUGIN_PANEL_TIMEOUT_MS），
 *   所以任何遍历类操作都必须分页，绝不整树递归返回。
 */

const fs = require("node:fs/promises");
const { AsyncLocalStorage } = require("node:async_hooks");
const requestRoot = new AsyncLocalStorage();
const zlib = require("node:zlib");
const path = require("node:path");
const { isRemoteWorkspace, invokeRemote } = require("./remote-workspace.js");

// ── 上限 ────────────────────────────────────────────────────────────────────

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_MEDIA_BYTES = 24 * 1024 * 1024;
const MAX_PDF_BYTES = 24 * 1024 * 1024;
const MAX_XLSX_BYTES = 8 * 1024 * 1024;
/**
 * 解压后的单个部件上限。文件体积上限只管压缩包：8 MiB 的 xlsx 里一个 repeated
 * 字符的 sharedStrings 能膨胀到几 GB，不设这道闸门就是给内存留了个洞。
 */
const MAX_XLSX_PART_BYTES = 32 * 1024 * 1024;
const MAX_XLSX_SHEETS = 8;
const MAX_XLSX_ROWS = 5000;
const MAX_XLSX_COLS = 60;
const MAX_XLSX_CELLS = 80000;
/** 单格文字上限：一个长到几十 MB 的单元格会让整张表只剩它自己。 */
const MAX_XLSX_CELL_CHARS = 2000;
/** 整份预览文本上限，与文本预览的 2 MiB 对齐（这份文本还要走 IPC 到视图）。 */
const MAX_XLSX_TEXT_CHARS = 2 * 1024 * 1024;
/** 这些扩展名是工作簿容器：读出来的是派生文本，写回只会毁掉文件。 */
const WORKBOOK_EXT = /^\.(?:xlsx|xlsm|xltx|xltm)$/;
const MAX_WRITE_BYTES = 8 * 1024 * 1024;
const LIST_PAGE_SIZE = 512;
const listSessions = new Map();
const listingTickets = new Map();
function releaseTicket(id) {
  clearTimeout(listingTickets.get(id)?.expiry);
  listingTickets.delete(id);
}
function releaseListing(cursor) {
  const listing = listSessions.get(cursor);
  if (!listing) return;
  clearTimeout(listing.expiry);
  listSessions.delete(cursor);
}
const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
/** prefs.projectRoots 最多记多少个项目；超出按最久没用过的淘汰。 */
const MAX_PROJECT_ROOTS = 20;
const MAX_SEARCH_MATCHES = 60;
const SEARCH_BUDGET_MS = 100;
const MAX_SEARCH_SESSIONS = 4;
const AUDIT_MAX_BYTES = 1024 * 1024;

/**
 * 图片 / 音视频走 data URI 交给视图：面板是 file:// 的沙箱页，没有文件系统，
 * 相对路径只会指向视图自身，所以字节必须随响应带过去（base64 会膨胀约 1/3，
 * 这也是这两类各有独立上限的原因）。
 *
 * 只列 Chromium 真能解码的格式。TIFF 故意不在列——浏览器放不出来，硬认成
 * 图片只会得到一张破图，让它落到二进制分支、明确说「不支持预览」更诚实。
 * SVG 走 <img>，脚本不会执行（图片上下文是只读渲染，不是文档上下文）。
 */
const IMAGE_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"],
  [".svg", "image/svg+xml"],
]);

const MEDIA_MIME = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".mov", "video/quicktime"],
  [".webm", "video/webm"],
  [".ogv", "video/ogg"],
  [".mkv", "video/x-matroska"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".wav", "audio/wav"],
  [".flac", "audio/flac"],
  [".ogg", "audio/ogg"],
  [".oga", "audio/ogg"],
  [".opus", "audio/opus"],
  [".weba", "audio/webm"],
]);

// ── 敏感路径黑名单（读与写都拒绝） ──────────────────────────────────────────
//
// 0.14.0 起 `.env` 与 `.env.*` 不再屏蔽（issue #14）：它们是项目自己的配置，跟
// 编辑器里其它被 .gitignore 忽略的文件一样应该能看能改。真正装着凭据的东西照旧
// 全拒——私钥材料（id_rsa* / *.pem / *.key / *.p12 / *.pfx / *.keystore / *.jks）、
// 凭据目录（.ssh / .aws / .gnupg / .gpg）、凭据文件（.npmrc / .netrc / _netrc /
// .git-credentials）与 .git 内部。
const DENY_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".gpg",
  ".npmrc",
  ".git-credentials",
  ".netrc",
  "_netrc",
]);
const DENY_NAME_PREFIXES = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const DENY_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"]);

/** 写入额外拒绝：依赖目录体量巨大且几乎不可能手改。 */
const WRITE_DENY_SEGMENTS = new Set(["node_modules"]);

/** 忽略规则文件名；项目里一个都没有时不过滤任何条目。 */
const IGNORE_FILE_NAMES = [".gitignore", ".ignore"];

// ── 模块状态 ────────────────────────────────────────────────────────────────

/**
 * mdPreview / csvTable / jsonTree 的默认值不同，是刻意的：
 * CSV 基本是纯数据，打开就想看表格；JSON 多半是 package.json / tsconfig.json
 * 这类配置，打开就想改文本。两边都只需点一下切换器换到另一侧。
 */
let dataPath = null;
let prefs = {
  splitRatio: 0.32,
  sidebarWidth: null,
  sidebarPosition: "left",
  /** 侧栏文件列表是否收起；宿主请求打开文件时视图会强制收起并持久化。 */
  treeCollapsed: false,
  showIgnored: false,
  /**
   * 监听外部改动并自动刷新（0.8.0）。默认开；用户可以随时关掉回到「只手动刷新」。
   * 主进程那边的 fs.watch 与视图的轮询都跟着这个偏好走。
   */
  watchFiles: true,
  mdPreview: false,
  csvTable: true,
  jsonTree: false,
  wrapLines: true,
  previewTabs: false,
  tablePageSize: 1000,
  /**
   * 项目组里「当前在看哪个 folder root」的记忆：projectKey → 绝对路径。
   * projectKey = `p:<projectId>`（宿主给了 projectId）或 `r:<主根路径>`；
   * 值必须命中宿主当前给的 roots 才被信任（否则退回主根），最多
   * MAX_PROJECT_ROOTS 条，按最近写入做 LRU 淘汰。见下面「项目组与基点」。
   */
  projectRoots: {},
};
const searchSessions = new Map();

// ── 错误 ────────────────────────────────────────────────────────────────────

function fail(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function toFailure(error) {
  return {
    ok: false,
    code: typeof error?.code === "string" ? error.code : "INTERNAL",
    message: String(error?.message ?? error),
  };
}

// ── 路径安全 ────────────────────────────────────────────────────────────────

/**
 * child 是否严格位于 parent 之内（child === parent 返回 false）。
 * Windows 下 path.relative 已按大小写不敏感比较公共前缀。
 */
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  if (!rel) return false;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

function segmentsOf(relPath) {
  return String(relPath)
    .split("/")
    .filter((part) => part && part !== ".");
}

function isDenied(relPath, mode) {
  for (const segment of segmentsOf(relPath)) {
    const lower = segment.toLowerCase();
    if (DENY_SEGMENTS.has(lower)) return true;
    if (DENY_NAME_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
    if (DENY_EXTENSIONS.has(path.extname(lower))) return true;
    if (mode === "write" && WRITE_DENY_SEGMENTS.has(lower)) return true;
  }
  return false;
}

async function exists(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 当前基点：宿主给的组里**被选中**的那个 folder root。所有按相对路径解析的通道
 * （列表 / 读 / 写 / 新建 / 重命名 / 移动 / 搜索 / sqlite）都以它为包含基点。
 *
 * path / name 在 0.5.0 之前就是 workspace.path/name——那时只有一个根，也就是
 * 主根；现在多根时它是「当前选中的那个」。视图需要的组身份不在这里，见下面
 * projectGroup()：两者刻意分开，免得视图把「基点」当成「组的身份」来记忆。
 */
async function currentRoot() {
  const directory = requestRoot.getStore();
  if (directory) return directory;
  const workspace = await pi.workspace.get();
  if (!workspace?.path) return null;
  if (isRemoteWorkspace(workspace)) throw fail("REMOTE_UNSUPPORTED", "Remote files must use the Host read gateway");
  return rootPayload(workspace, selectedRootOf(workspace));
}

/**
 * The view identifies the group by its primary root, which can differ from
 * workspace.path when the active session still belongs to a secondary root.
 * The folder being browsed is tracked separately in prefs.projectRoots.
 */
async function projectGroup(workspace) {
  const project = workspace?.path ? rootPayload(workspace, projectPrimaryRoot(workspace)) : null;
  if (isRemoteWorkspace(workspace) || !pi.session?.getActiveDirectory) return project;
  let directory;
  try {
    directory = await pi.session.getActiveDirectory();
  } catch (error) {
    console.warn('Session directory unavailable:', /^[A-Z_]{1,32}$/.test(error?.code) ? error.code : 'INTERNAL');
    return project;
  }
  if (!directory?.sessionId || typeof directory.path !== "string" || !path.isAbsolute(directory.path)) return project;
  const sessionDirectory = { sessionId: directory.sessionId, path: directory.path };
  if (!directory.projectPath) return { path: directory.path, name: path.basename(directory.path), sessionDirectory };
  if (!project || !samePath(project.path, directory.projectPath)) return project;
  return { ...project, sessionDirectory };
}

/** 把一个 root 包成发给视图的形状（基点路径 + 名字 + 组信息）。 */
function rootPayload(workspace, root) {
  const group = groupRoots(workspace);
  return {
    path: root.path,
    name: root.name,
    ...(workspace.remote ? { remote: workspace.remote } : {}),
    ...(typeof workspace.projectId === "string" && workspace.projectId
      ? { projectId: workspace.projectId }
      : {}),
    ...(group ? { roots: group } : {}),
  };
}

/** 把相对根目录的正斜杠路径规范化；拒绝绝对路径与 `..` 段。 */
function normalizeRelative(relPath) {
  if (typeof relPath !== "string") throw fail("INVALID_PATH", "path must be a string");
  if (path.isAbsolute(relPath)) throw fail("ABSOLUTE_PATH", "absolute paths are not accepted");
  const rel = relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (segmentsOf(rel).some((part) => part === "..")) {
    throw fail("ESCAPE", "path escapes the project root");
  }
  return rel;
}

/**
 * 所有通道的唯一入口守卫。返回 { root, rootPath, abs, rel, isRoot }。
 */
async function resolveInsideRoot(relPath, { mode = "read", allowRoot = false } = {}) {
  const root = await currentRoot();
  if (!root) throw fail("NO_WORKSPACE", "no project is open");
  const rootPath = root.path;
  const rel = normalizeRelative(relPath);

  if (!rel) {
    if (!allowRoot) throw fail("INVALID_PATH", "the project root is not a valid target here");
    return { root, rootPath, abs: rootPath, rel: "", isRoot: true };
  }

  if (isDenied(rel, mode)) throw fail("DENIED_PATH", `refused path: ${rel}`);

  const abs = path.resolve(rootPath, rel);
  if (!isInside(rootPath, abs)) throw fail("ESCAPE", "path escapes the project root");

  let realRoot;
  try {
    realRoot = await fs.realpath(rootPath);
  } catch {
    realRoot = rootPath;
  }

  // 父目录必须真实存在且落在根内：这是符号链接 / junction 逃逸的主闸门。
  let realParent;
  try {
    realParent = await fs.realpath(path.dirname(abs));
  } catch {
    throw fail("NOT_FOUND", "parent directory does not exist");
  }
  if (realParent !== realRoot && !isInside(realRoot, realParent)) {
    throw fail("SYMLINK_ESCAPE", "parent directory resolves outside the project root");
  }

  if (await exists(abs)) {
    let realAbs;
    try {
      realAbs = await fs.realpath(abs);
    } catch {
      realAbs = abs;
    }
    if (realAbs !== realRoot && !isInside(realRoot, realAbs)) {
      throw fail("SYMLINK_ESCAPE", "path resolves outside the project root");
    }
  }

  return { root, rootPath, abs, rel, isRoot: false };
}

/** 绝对路径判定：POSIX 根、Windows 盘符、UNC（`\\server\share`）。 */
function isAbsolutePath(target) {
  return /^\//.test(target) || /^[A-Za-z]:[\\/]/.test(target) || target.startsWith("\\\\");
}

/** 黑名单按 POSIX 段切分，所以外部路径里的 `\` 先统一成 `/`。 */
function denyPathOf(target) {
  return String(target).replace(/\\/g, "/");
}

/**
 * 项目之外的绝对路径——宿主请求视图打开的文件（会话临时目录 / 附件），路径由
 * 宿主自己选定，本来就在项目根外。
 *
 * 与 resolveInsideRoot 的唯一区别是不做根内包含校验：对这条路径做包含校验没有
 * 意义。黑名单照旧全量生效，而且「原始字符串 / 规范化后 / realpath 之后」各查
 * 一遍，免得 `..` 折叠或符号链接把 .ssh 这类段藏起来。
 */
async function resolveExternal(rawPath, mode) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw fail("INVALID_PATH", "path must be a non-empty string");
  }
  if (!isAbsolutePath(rawPath)) {
    throw fail("INVALID_PATH", "external mode requires an absolute path");
  }

  const abs = path.resolve(rawPath);
  if (isDenied(denyPathOf(rawPath), mode) || isDenied(denyPathOf(abs), mode)) {
    throw fail("DENIED_PATH", `refused path: ${abs}`);
  }

  // 父目录必须真实存在（写新文件也一样），且真实路径不在黑名单里。
  let realParent;
  try {
    realParent = await fs.realpath(path.dirname(abs));
  } catch {
    throw fail("NOT_FOUND", "parent directory does not exist");
  }
  if (isDenied(denyPathOf(realParent), mode)) {
    throw fail("DENIED_PATH", `refused path: ${realParent}`);
  }

  if (await exists(abs)) {
    let realAbs;
    try {
      realAbs = await fs.realpath(abs);
    } catch {
      realAbs = abs;
    }
    if (isDenied(denyPathOf(realAbs), mode)) {
      throw fail("DENIED_PATH", `refused path: ${realAbs}`);
    }
  }

  // rel 直接取绝对路径：外部路径没有「相对根」的形态，响应里的 path 就是它，
  // 视图把这个字符串原样带回来读写。
  return { abs, rel: abs };
}

/**
 * 读 / 写共用的目标解析。三种形态：
 *   payload 带 `external: true` → 项目外绝对路径（宿主请求打开它自己选定的文件）
 *   绝对路径                    → 组内某个 root 下的绝对路径（0.5.0，可跨 folder）
 *   其余                        → 相对「当前选中的 root」的路径
 */
async function resolveTarget(payload, mode) {
  const rawPath = payload?.path ?? "";
  if (payload?.external === true) return resolveExternal(rawPath, mode);
  if (isAbsolutePath(rawPath)) return resolveGroupAbsolute(rawPath, mode);
  return resolveInsideRoot(rawPath, { mode });
}

/**
 * 绝对路径的「组内」形态：宿主给的绝对路径可能落在同一个项目的另一个 folder
 * root 里。找到包含它的 root 就切过去，再按「相对那个 root」的路径走原有守卫——
 * 绝对路径本身绝不当基点用，包含基仍然是单独一个 root。
 *
 * 落在组外的一律拒绝。组外只有一条合法入口：视图显式带 `external: true` 的
 * 项目外路径，那条路仍归 resolveExternal 管。
 */
async function resolveGroupAbsolute(rawPath, mode) {
  const directory = requestRoot.getStore();
  if (directory) {
    const abs = path.resolve(rawPath);
    if (!isInside(directory.path, abs)) throw fail("ESCAPE", "path escapes the selected directory");
    return resolveInsideRoot(relativeToRoot(directory.path, abs), { mode });
  }
  const workspace = await pi.workspace.get();
  if (!workspace?.path) throw fail("NO_WORKSPACE", "no project is open");

  const abs = path.resolve(rawPath);
  const roots = rootsOf(workspace);
  const exact = matchRoot(roots, abs);
  const hit = exact ?? roots.find((entry) => isInside(entry.path, abs)) ?? null;
  if (!hit) {
    throw fail("ABSOLUTE_PATH", "absolute paths are only accepted under a registered folder root");
  }

  await selectRoot(workspace, hit.path);
  if (exact) return resolveInsideRoot("", { mode, allowRoot: true });
  return resolveInsideRoot(relativeToRoot(hit.path, abs), { mode });
}

// ── 项目组与基点（0.5.0） ────────────────────────────────────────────────────
//
// 宿主可以把一个项目注册成多个本地文件夹（roots）。本插件同一时刻只以「当前
// 选中的那个 root」为包含基点：.. / 符号链接 / 凭据黑名单这些规则一条都没放松，
// 只是换了扇门（绝不放大成「整个组的并集」）。
//
// 选中的是哪个：prefs.projectRoots 是**唯一**真相 —— projectKey → 绝对路径。
// projectKey 是 `p:<projectId>`（宿主给了 projectId 时）或 `r:<主根路径>`。视图
// 与主进程都按它推导基点，所以切基点必须先把这份记忆落盘，再发下一个通道请求。
//
/**
 * 去尾部分隔符、把反斜杠统一成正斜杠后的比较形态。
 *
 * 宿主给的目录是正斜杠（`C:/Users/me/Docs`），而这里（`sanitizePrefs`）会用 Node 的
 * `path.resolve()` 把记忆里的值写成反斜杠（`C:\Users\me\Docs`）。同一个目录的这两种
 * 写法必须算同一个目录，否则「切到 B 之后记住」在写盘那一刻就自己失效了：视图用原样
 * 字符串还能匹配（头部名字会换），这里匹配不上就退回主目录（列表不换）。
 */
function canonicalPath(target) {
  const trimmed = String(target).replace(/[\\/]+$/, "");
  return (trimmed || String(target)).replace(/\\/g, "/");
}

/** 同一个目录的两种写法（Windows/macOS 大小写与末尾斜杠；Linux 保持大小写敏感）。 */
function samePath(left, right) {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  if (a === b) return true;
  if (process.platform === "win32" || process.platform === "darwin") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return false;
}

/** roots 里按路径命中一个 root：先精确比，再忽略大小写比一次。 */
function matchRoot(roots, target) {
  return (
    roots.find((entry) => entry.path === target) ??
    roots.find((entry) => samePath(entry.path, target)) ??
    null
  );
}

/** 相对某个 root 的 POSIX 相对路径（调用前必须已确认落在该 root 内）。 */
function relativeToRoot(rootPath, abs) {
  return path.relative(rootPath, abs).split(path.sep).join("/");
}

/**
 * 宿主给的 roots 规整结果；宿主没送（或送来的全是垃圾）时返回 null —— 绝不自己
 * 造一个假的 roots 去骗视图。名字缺失时退回目录名。
 */
function groupRoots(workspace) {
  const raw = workspace?.roots;
  if (!Array.isArray(raw)) return null;
  const roots = [];
  for (const entry of raw) {
    if (!entry || typeof entry.path !== "string" || !entry.path) continue;
    roots.push({
      path: entry.path,
      name:
        typeof entry.name === "string" && entry.name
          ? entry.name
          : path.posix.basename(entry.path.replace(/\\/g, "/")),
      primary: entry.primary === true,
    });
  }
  return roots.length > 0 ? roots : null;
}

/** 内部的 root 列表：宿主没给 roots 时退化成一个根（主根 = workspace.path）。 */
function rootsOf(workspace) {
  const roots = groupRoots(workspace);
  if (roots) return roots;
  return [
    {
      path: workspace.path,
      name:
        typeof workspace.name === "string" && workspace.name
          ? workspace.name
          : path.posix.basename(workspace.path.replace(/\\/g, "/")),
      primary: true,
    },
  ];
}

function primaryRootOf(roots) {
  return roots.find((entry) => entry.primary === true) ?? roots[0];
}

// Both view payloads and their receivers must use the same project identity.
function projectPrimaryRoot(workspace) {
  return primaryRootOf(rootsOf(workspace));
}

/** 记忆键：优先 projectId；宿主没给就退回主根路径（前缀让两种键不会互相撞上）。 */
function projectKeyOf(workspace) {
  return typeof workspace.projectId === "string" && workspace.projectId
    ? `p:${workspace.projectId}`
    : `r:${projectPrimaryRoot(workspace).path}`;
}

/**
 * 记忆一条「这个项目在看哪个 root」：重写一次就把这条挪到末尾，超过
 * MAX_PROJECT_ROOTS 条时丢最旧的。JS 对象保持字符串键的插入顺序，所以插入顺序
 * 本身就是最近使用顺序。
 */
function rememberProjectRoot(map, key, value) {
  const next = {};
  for (const [entryKey, entryValue] of Object.entries(map ?? {})) {
    if (entryKey === key || typeof entryValue !== "string") continue;
    next[entryKey] = entryValue;
  }
  next[key] = value;

  const keys = Object.keys(next);
  if (keys.length <= MAX_PROJECT_ROOTS) return next;
  const bounded = {};
  for (const entryKey of keys.slice(keys.length - MAX_PROJECT_ROOTS)) {
    bounded[entryKey] = next[entryKey];
  }
  return bounded;
}

/** 记忆里的 root 必须命中宿主当前给的 roots 才被信任，否则退回主根。 */
function selectedRootOf(workspace) {
  const roots = rootsOf(workspace);
  const remembered = (prefs.projectRoots ?? {})[projectKeyOf(workspace)];
  return (
    (typeof remembered === "string" ? matchRoot(roots, remembered) : null) ?? primaryRootOf(roots)
  );
}

/**
 * 换基点（绝对路径落在组里另一个 root 时用）。落盘是必须的：视图那边也按这份
 * 记忆推导基点，不写就会各说各话。返回基点是否真的变了。
 */
async function selectRoot(workspace, rootPath) {
  const key = projectKeyOf(workspace);
  const changed = !samePath((prefs.projectRoots ?? {})[key] ?? "", rootPath);
  prefs = { ...prefs, projectRoots: rememberProjectRoot(prefs.projectRoots, key, rootPath) };
  if (changed) dropRootScopedCaches();
  try {
    await pi.plugin.setSettings({ fmPrefs: prefs });
  } catch {
    /* 设置写不进去不影响本次请求：内存里的基点已经换了 */
  }
  return changed;
}

/**
 * 换基点后必须丢掉的两样按「相对路径」缓存的东西：SQLite 句柄与搜索会话——
 * 两个 root 下的同名相对路径根本不是同一个文件。
 */
function dropRootScopedCaches() {
  gitViewEpoch = gitEpoch();
  for (const cursor of listSessions.keys()) releaseListing(cursor);
  for (const id of listingTickets.keys()) releaseTicket(id);
  searchSessions.clear();
  invalidateSearch();
  for (const key of [...sqliteHandles.keys()]) closeSqliteHandle(key);
}

// ── 忽略规则（.gitignore / .ignore 语义子集） ────────────────────────────────
//
// 项目里存在忽略规则文件就按规则隐藏，一个都没有就全部展示。
// 子集支持：空行、# 注释、! 取反、末尾 / 仅目录、前导 / 锚定、* ? ** 通配、
// 无斜杠模式匹配任意层级。不支持 \ 转义与 [a-z] 字符类。

function compileIgnoreLine(rawLine, base) {
  let line = String(rawLine).replace(/\r$/, "");
  if (!line.trim() || line.startsWith("#")) return null;

  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1);
  }

  const dirOnly = line.endsWith("/");
  if (dirOnly) line = line.slice(0, -1);

  const anchored = line.startsWith("/");
  if (anchored) line = line.slice(1);
  if (!line) return null;
  const isAnchored = anchored || line.includes("/");

  let source = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "*") {
      if (line[index + 1] === "*") {
        index += 1;
        if (line[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }

  const pattern = isAnchored
    ? `^${source}(?:/.*)?$`
    : `^(?:.*/)?${source}(?:/.*)?$`;
  return { base, regex: new RegExp(pattern), negated, dirOnly };
}

async function readIgnoreFile(rootPath, relDir, onError, entries) {
  const dirAbs = relDir ? path.join(rootPath, relDir.split("/").join(path.sep)) : rootPath;
  const rules = [];
  for (const name of IGNORE_FILE_NAMES) {
    // Use the directory snapshot to avoid two failed opens per empty directory.
    if (entries && !entries.some(entry => entry.name.toLowerCase() === name)) continue;
    let text;
    try {
      const file = path.join(dirAbs, name);
      if (!(await fs.lstat(file)).isFile()) continue; // Never follow a rule-file symlink.
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if (entries || error.code !== "ENOENT") onError?.();
      continue;
    }
    for (const line of text.split("\n")) {
      const rule = compileIgnoreLine(line, relDir);
      if (rule) rules.push(rule);
    }
  }
  return rules;
}

/** 根 → 目标目录这一链上的全部规则（浅的在前，深的在后，深层优先）。 */
async function rulesForDirectory(rootPath, relDir) {
  const parts = segmentsOf(relDir);
  const chain = [""];
  for (let index = 1; index <= parts.length; index += 1) {
    chain.push(parts.slice(0, index).join("/"));
  }
  const rules = [];
  for (const base of chain) {
    rules.push(...(await readIgnoreFile(rootPath, base)));
  }
  return rules;
}

/**
 * 命中判定。祖先目录被忽略则整体忽略（与 git 一致，取反无法把文件从
 * 被排除的目录里救回来）；否则由最后一条匹配的规则决定。
 */
function matchesRules(relPath, isDirectory, rules) {
  const parts = segmentsOf(relPath);
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const target = parts.slice(0, depth).join("/");
    const targetIsDir = depth < parts.length || isDirectory;

    let verdict;
    for (const rule of rules) {
      let local = target;
      if (rule.base) {
        if (!target.startsWith(`${rule.base}/`)) continue;
        local = target.slice(rule.base.length + 1);
      }
      if (!local) continue;
      if (rule.dirOnly && !targetIsDir) continue;
      if (rule.regex.test(local)) verdict = !rule.negated;
    }

    if (verdict === undefined) continue;
    if (verdict) return true;
    if (depth === parts.length) return false;
  }
  return false;
}

// ── 审计 ────────────────────────────────────────────────────────────────────

async function audit(entry) {
  if (!dataPath) return;
  const file = path.join(dataPath, "write-audit.jsonl");
  const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
  try {
    const stat = await fs.stat(file).catch(() => null);
    if (stat && stat.size > AUDIT_MAX_BYTES) await fs.writeFile(file, line, "utf8");
    else await fs.appendFile(file, line, "utf8");
  } catch {
    /* 审计失败不应影响主流程 */
  }
}

// ── git 状态（0.7.0） ───────────────────────────────────────────────────────
//
// 文件列表里的「已修改 / 新增」标记，以及单个文件到底改了什么。
//
// 状态**不是自己解析 .git/** 得来的，而是跑工作区里真实存在的 git（只读子命令
// status / diff / rev-parse）。两条理由：
//   ① 索引格式（v2/v3/v4、扩展块、稀疏索引）、工作树状态、rename 检测、
//      .gitattributes 的内建换行归一化，都要复刻一遍。自己算出来的状态
//      迟早和 git 对不上——而「和 git 对不上」正是这个功能的全部价值所在。
//   ② 插件进程跑在宿主给的最小环境里（child-process-env.ts 只放行 PATH 等少量
//      变量），git 就在 PATH 上，spawn 得到；状态也因此跟着用户的 git 版本走。
//
// 边界：
//   · 徽标与差异只读；只有本地 Changes 面板的独立通道能修改暂存区和创建提交。GIT_OPTIONAL_LOCKS=0 让
//     status 不为了刷新索引去抢 .git/index.lock；GIT_TERMINAL_PROMPT=0 保证任何
//     意外的交互都变成一次立即失败，而不是把面板挂住。
//   · 每个子命令都有超时（5s）与输出上限，超了直接 kill。面板通道的总预算是 30s，
//     一次列表最多再叠一层 2s 的结果缓存。
//   · 差异与写操作检查凭据、符号链接、路径包含与 Git 路径类型；传给 git 的是
//     **根相对**路径，并配 GIT_LITERAL_PATHSPECS=1——文件名里带 ":(top)" 之类
//     也不会被当成 pathspec 魔法。git 在这里只是被问了一句「这些文件怎么样」。
//   · git 缺失 / 当前文件夹不是仓库 / 超时 / 任何意外，都只是「没有状态」：
//     全部降级成 null，绝不影响列目录与读写。
//   · 不进入子模块工作区，不运行仓库配置的 hooks、filters 或 textconv。

const GIT_TIMEOUT_MS = 5000;
/** 同一 root 的结果缓存：一次展开目录往往连带好几次列表调用。 */
const GIT_SNAPSHOT_TTL_MS = 2000;
const MAX_STATUS_BYTES = 8 * 1024 * 1024;
const MAX_DIFF_BYTES = 1024 * 1024;
/** 未跟踪文件的「全文都是新增」是自己读出来的，单独一个更紧的上限。 */
const MAX_UNTRACKED_DIFF_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 20000;
/** PATH 里没有 git 时的兜底（Windows 上 git 常不在 PATH 的前半段）。 */
const GIT_FALLBACK_BINARIES = [
  "/usr/bin/git",
  "/usr/local/bin/git",
  "/opt/homebrew/bin/git",
  "/opt/local/bin/git",
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
];

/** 状态严重度：目录汇总时取子树里最值得注意的那个（冲突 > 新增 > 删除 > …）。 */
const GIT_STATUS_RANK = {
  typechange: 1,
  modified: 2,
  renamed: 3,
  deleted: 4,
  added: 5,
  conflicted: 6,
};

let childSpawn = null;
/**
 * 惰性拿 child_process.spawn：万一这个运行时不给（非 Node 宿主、被裁剪的构建），
 * 用到它的功能各自静默降级（git 变「没有状态」、编辑器探测变「没有候选」），
 * 列目录、读写、保存一律照旧。
 */
function childSpawnFn() {
  if (childSpawn === null) {
    try {
      childSpawn = require("node:child_process").spawn;
    } catch {
      childSpawn = false;
    }
  }
  return childSpawn || null;
}

/** 探测成功的 git 可执行文件；null = 还没试过。 */
let gitBinary = null;

function runGit(rootPath, binary, args, { maxBytes, timeoutMs = GIT_TIMEOUT_MS, signal, consume } = {}) {
  const spawn = childSpawnFn();
  if (!spawn) return Promise.reject(fail("GIT_UNAVAILABLE", "child processes are unavailable"));
  if (signal?.aborted) {
    return Promise.resolve({ code: -1, stdout: Buffer.alloc(0), truncated: false, timedOut: false, aborted: true, stderr: "" });
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(binary, ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
        cwd: rootPath,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          // Never inherit an alternate index, work tree, git-dir, config or executable override.
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_PAGER: "cat",
          GIT_TERMINAL_PROMPT: "0",
          // 文件名里的 pathspec 魔法一律当普通字符。
          GIT_LITERAL_PATHSPECS: "1",
          LC_ALL: "C",
        },
      });
    } catch (error) {
      reject(error);
      return;
    }

    const chunks = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let stderr = "";
    let settled = false;

    const onAbort = () => {
      aborted = true;
      try { child.kill("SIGKILL"); } catch {}
    };

    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle(value);
    };

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // Inherited pipes can delay close; settle at the deadline instead.
      finish(reject, fail("GIT_TIMEOUT", "git command timed out"));
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      if (consume) {
        try { consume(chunk); } catch (error) {
          child.kill("SIGKILL");
          finish(reject, error);
        }
        return;
      }
      size += chunk.length;
      if (size > maxBytes) {
        // 超量就掐掉：面板里没人看得完 8 MiB 的状态，掐掉还少占内存。
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(reject, error));
    child.on("close", (code) => {
      finish(resolve, {
        code: code ?? -1,
        stdout: Buffer.concat(chunks),
        truncated,
        timedOut,
        aborted,
        stderr,
      });
    });
  });
}

/**
 * 跑一条 git 命令。第一次用 PATH 里的 `git`；ENOENT 就按常见安装位置挨个试，
 * 找到就记住（每个插件进程一次）。
 */
async function runGitCommand(rootPath, args, options = {}) {
  // An absolute executable also avoids Windows searching the repository for git.exe.
  const executable = process.platform === "win32" ? "git.exe" : "git";
  const candidates = gitBinary ? [gitBinary] : [...new Set([
    ...(process.env.PATH || "").split(path.delimiter).filter(dir => path.isAbsolute(dir) && path.relative(rootPath, dir) !== "" && !isInside(rootPath, dir)).map(dir => path.join(dir, executable)),
    ...GIT_FALLBACK_BINARIES.filter(file => path.isAbsolute(file)),
  ])];
  for (const binary of candidates) {
    let result;
    try {
      result = await runGit(rootPath, binary, args, options);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    gitBinary = binary;
    return result;
  }
  throw fail("GIT_UNAVAILABLE", "git was not found on PATH");
}

/**
 * `git status --porcelain=v1 -z` 的解析。两列状态 + 一个路径，NUL 分隔；重命名 /
 * 复制是**两条**记录：先「新路径」（带 XY 两列），紧跟一条只有原路径的裸记录。
 */
function parsePorcelainV1(stdout) {
  const records = [];
  const fields = stdout.toString("utf8").split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    // 空字段是结尾的 NUL；长度不足或第三位不是空格的都是裸路径（重命名的原路径）。
    if (!field || field.length < 4 || field[2] !== " ") continue;
    const x = field[0];
    const y = field[1];
    const renamed = x === "R" || x === "C";
    const origPath = renamed ? fields[index + 1] ?? "" : null;
    if (renamed) index += 1;
    records.push({ x, y, path: field.slice(3), origPath });
  }
  return records;
}

/** 两列状态 → 一个用来显示的状态 + 「暂存区里也有没有」+「是不是全新文件」。 */
function classifyRecord(record) {
  const { x, y } = record;
  if (x === "?" || y === "?") return { status: "added", staged: false, untracked: true };
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
    return { status: "conflicted", staged: true, untracked: false };
  }
  if (x === "R" || x === "C") return { status: "renamed", staged: true, untracked: false };
  if (x === "A") return { status: "added", staged: true, untracked: false };
  if (x === "D") return { status: "deleted", staged: true, untracked: false };
  if (y === "D") return { status: "deleted", staged: false, untracked: false };
  if (x === "T" || y === "T") return { status: "typechange", staged: x === "T", untracked: false };
  if (x === "M" || y === "M") return { status: "modified", staged: x === "M", untracked: false };
  return null;
}

/**
 * `git diff --numstat -z` 的解析：每条 `+行数\t-行数\t路径`，二进制是 `-\t-`。
 * 重命名在 -z 下是 `+行\t-行\t`（路径留空）后面跟两条裸路径，原路径在前、新路径在后。
 */
function parseNumstat(stdout) {
  const stats = new Map();
  const fields = stdout.toString("utf8").split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    const first = field.indexOf("\t");
    const second = first < 0 ? -1 : field.indexOf("\t", first + 1);
    if (second < 0) continue;
    const added = field.slice(0, first);
    const deleted = field.slice(first + 1, second);
    let filePath = field.slice(second + 1);
    if (!filePath) {
      // 重命名：紧跟的两条裸路径是 (原, 新)，统计挂在新路径上。
      filePath = fields[index + 2] ?? "";
      index += 2;
      if (!filePath) continue;
    }
    stats.set(filePath, {
      added: added === "-" ? 0 : Number(added) || 0,
      deleted: deleted === "-" ? 0 : Number(deleted) || 0,
      binary: added === "-" && deleted === "-",
    });
  }
  return stats;
}

/**
 * HEAD → 工作区的增删行数。一次 diff 就覆盖了「已暂存 + 未暂存」两层。
 * 仓库还没有任何提交（unborn HEAD）时 HEAD 不存在，退回「暂存区」与「工作区」
 * 两份再合并。
 */
async function gitNumstat(rootPath, flags) {
  const cmd = [...flags, "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--numstat", "-z"];
  const options = { maxBytes: MAX_STATUS_BYTES };
  const head = await runGitCommand(rootPath, [...cmd, "HEAD", "--"], options);
  if (head && head.code === 0) return parseNumstat(head.stdout);
  const [staged, worktree] = await Promise.all([
    runGitCommand(rootPath, [...cmd, "--cached", "--"], options),
    runGitCommand(rootPath, [...cmd, "--"], options),
  ]);
  const merged = new Map();
  for (const result of [staged, worktree]) {
    if (!result || result.code !== 0) continue;
    for (const [filePath, value] of parseNumstat(result.stdout)) merged.set(filePath, value);
  }
  return merged;
}

/**
 * 一次快照：这个工作区相对当前基点 root 的状态。
 *
 * files 的键是**根相对**路径（git 报的路径相对仓库根，而当前基点可能在仓库的
 * 子目录里，所以先减掉 `rev-parse --show-prefix` 给的前缀）；值是这一行要显示的
 * 状态与增删行数。快照为 null = 这里没有可用的状态（非仓库 / 没有 git / 出错）。
 */
async function buildGitSnapshot(rootPath) {
  const probe = await runGitCommand(rootPath, ["rev-parse", "--show-toplevel", "--show-prefix"], {
    maxBytes: 4096,
  });
  if (!probe || probe.code !== 0) return null;
  const probeLines = probe.stdout.toString("utf8").split("\n");
  if (!probeLines[0]) return null;
  const prefix = (probeLines[1] ?? "").trim();
  const flags = await gitFilterOptions({ root: rootPath });

  const [status, stats, branchResult] = await Promise.all([
    runGitCommand(
      rootPath,
      [
        ...flags,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=dirty",
      ],
      { maxBytes: MAX_STATUS_BYTES },
    ),
    gitNumstat(rootPath, flags),
    runGitCommand(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"], { maxBytes: 4096 }).catch(
      () => null,
    ),
  ]);
  if (!status || status.code !== 0) return null;

  const files = new Map();
  for (const record of parsePorcelainV1(status.stdout)) {
    if (prefix && !record.path.startsWith(prefix)) continue;
    const rel = prefix ? record.path.slice(prefix.length) : record.path;
    if (!rel || isDenied(rel, "read")) continue;
    const classified = classifyRecord(record);
    if (!classified) continue;
    const stat = stats.get(record.path);
    files.set(rel, {
      ...classified,
      added: stat?.added ?? 0,
      deleted: stat?.deleted ?? 0,
      // 未跟踪的文件没有 numstat（git 不知道它以前长什么样），行数留给差异视图去数。
      binary: Boolean(stat?.binary),
    });
  }

  return {
    rootPath,
    files,
    truncated: status.truncated,
    // unborn 仓库与游离 HEAD 都报 "HEAD"，那不是分支名。
    branch: branchResult?.code === 0 ? branchResult.stdout.toString("utf8").trim() : null,
  };
}

/** rootPath → { at, snapshot }；同一个 root 的并发请求共用一次 git。 */
let gitCache = new Map();
const historyInvalidators = [];

/** 本插件自己改过文件之后立刻作废缓存：状态必须跟着这次保存走。 */
function invalidateGitSnapshots() {
  gitCache = new Map();
  for (const fn of historyInvalidators) fn();
}

async function gitSnapshotFor(rootPath) {
  if (requestRoot.getStore()?.session) return null;
  const cached = gitCache.get(rootPath);
  if (cached?.pending) return cached.pending;
  if (cached && Date.now() - cached.at < GIT_SNAPSHOT_TTL_MS) return cached.snapshot;

  const cache = gitCache;
  const pending = buildGitSnapshot(rootPath)
    // 快照失败只等于「没有状态」：绝不让它把列目录 / 打开文件带崩。
    .catch(() => null)
    .then((snapshot) => {
      cache.set(rootPath, { at: Date.now(), snapshot });
      return snapshot;
    });
  gitCache.set(rootPath, { at: cached?.at ?? 0, snapshot: cached?.snapshot ?? null, pending });
  return pending;
}

/**
 * 把子树里的变化汇总到直接子目录上：列目录时每个子目录要一个徽标，不能对每个
 * 目录都重扫一遍全部变化（3000 个条目 × 几万条变化会卡住面板）。这里只把每条
 * 变化归到它**第一段**路径上，一次遍历就够。
 */
function rollupByChildDirectory(snapshot, rel) {
  const prefix = rel ? `${rel}/` : "";
  const groups = new Map();
  for (const [filePath, info] of snapshot.files) {
    if (prefix && !filePath.startsWith(prefix)) continue;
    const rest = filePath.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) continue; // 直接子文件：它自己那行有状态
    const name = rest.slice(0, slash);
    const current = groups.get(name);
    if (!current) {
      groups.set(name, { ...info, changed: 1 });
      continue;
    }
    current.changed += 1;
    current.added += info.added;
    current.deleted += info.deleted;
    current.staged = current.staged || info.staged;
    current.untracked = current.untracked || info.untracked;
    if ((GIT_STATUS_RANK[info.status] ?? 0) > (GIT_STATUS_RANK[current.status] ?? 0)) {
      current.status = info.status;
    }
  }
  // 目录的徽标只显示状态与合计行数，binary 是单文件才有的细节。
  for (const group of groups.values()) delete group.binary;
  return groups;
}

/** 列表响应里那一句「多少处改动」：只算当前基点这个 root 里的变化。 */
function summarizeGit(snapshot) {
  const counts = { modified: 0, added: 0, deleted: 0, renamed: 0, conflicted: 0 };
  let total = 0;
  for (const info of snapshot.files.values()) {
    if (info.status in counts) counts[info.status] += 1;
    total += 1;
  }
  return {
    available: true,
    branch: snapshot.branch,
    counts,
    total,
    truncated: snapshot.truncated,
  };
}

/** 打开一个文件时问一句「它有没有改动」：列表收起时右侧也要有「变更」可看。 */
async function gitInfoFor(abs, rel) {
  if (!rel) return null;
  const root = await currentRoot();
  // 项目外（宿主自选的会话临时文件 / 附件）没有根内基点，与 git 无关。
  if (!root || !isInside(root.path, abs)) return null;
  const snapshot = await gitSnapshotFor(root.path);
  return snapshot?.files.get(rel) ?? null;
}

/**
 * unified diff → 可直接渲染的段落。返回行类型（add/del/ctx）而不是原始文本，
 * 视图不必再解析一遍，也就能在这里单测。
 */
function parseUnifiedDiff(text) {
  const meta = [];
  const hunks = [];
  let binary = false;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;

  const rawLines = text.split("\n");
  // git 的输出以换行收尾：split 出来的最后一个空串不是一行内容，丢掉它，
  // 否则每个文件末尾都会多出一行「空白的上下文」。
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  for (const line of rawLines) {
    if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (!match) {
        hunk = null;
        continue;
      }
      oldLine = Number(match[1]);
      newLine = Number(match[3]);
      hunk = {
        header: line,
        section: (match[5] ?? "").trim(),
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      // hunk 之前是文件头：diff --git / index / 模式变化 / 二进制提示。
      if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) binary = true;
      else if (line) meta.push(line);
      continue;
    }
    if (line.startsWith("+")) {
      hunk.lines.push({ type: "add", text: line.slice(1), oldLine: null, newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      hunk.lines.push({ type: "del", text: line.slice(1), oldLine, newLine: null });
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      hunk.lines.push({ type: "note", text: line.slice(1).trim(), oldLine: null, newLine: null });
    } else {
      hunk.lines.push({ type: "ctx", text: line.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }
  return { meta, hunks, binary };
}

/**
 * 未跟踪文件的内容全是新增，git 自己不给差异（`--no-index` 还得造一个 /dev/null，
 * 跨平台不牢靠）。这里直接读文件、每行加前缀，语义与 git 的「新文件」一致。
 */
function untrackedDiff(text, truncated) {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const kept = lines.slice(0, MAX_DIFF_LINES);
  return {
    meta: ["--- /dev/null", truncated ? "+++ (truncated new file)" : "+++ (new file)"],
    binary: false,
    hunks: [
      {
        header: `@@ -0,0 +1,${kept.length} @@`,
        section: "",
        oldStart: 0,
        newStart: 1,
        lines: kept.map((line, index) => ({
          type: "add",
          text: line,
          oldLine: null,
          newLine: index + 1,
        })),
      },
    ],
  };
}

/**
 * 一个文件到底改了什么。已跟踪文件同时看「暂存区 → 工作区」与「HEAD → 暂存区」
 * 两段：只有一段有内容就只给这一段，两段都有就都列出来（标题写清楚哪来的）。
 */
async function handleGitDiff(payload) {
  const root = await currentRoot();
  if (!root) throw fail("NO_WORKSPACE", "No project is open.");
  const rootPath = root.path;
  if (payload?.expectedRoot && !samePath(rootPath, payload.expectedRoot)) throw staleGit();
  const rel = normalizeRelative(payload?.path);
  if (payload?.external || !(await gitFileAllowed(rootPath, rel, "read", (root.roots || []).map(r => r.path).filter(p => isInside(rootPath, p))))) throw fail("DENIED_PATH", "Select a regular, non-protected file.");
  const abs = path.join(rootPath, rel);
  const snapshot = await gitSnapshotFor(rootPath);
  if (!snapshot) throw fail("GIT_UNAVAILABLE", "git status is unavailable in this folder");

  const info = snapshot.files.get(rel) ?? null;
  return gitFileDiff(rootPath, abs, rel, info, await gitFilterOptions({ root: rootPath }));
}

async function gitFileDiff(rootPath, abs, rel, info, flags) {
  if (info?.untracked) {
    const stat = await fs.lstat(abs).catch(() => null);
    if (!stat?.isFile()) throw fail("NOT_FOUND", "file not found");
    if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
      return {
        ok: true,
        path: rel,
        kind: "tooLarge",
        untracked: true,
        limit: MAX_UNTRACKED_DIFF_BYTES,
        size: stat.size,
        addedLines: 0,
        deletedLines: 0,
        sections: [],
        truncated: true,
      };
    }
    const handle = await fs.open(abs, require("node:fs").constants.O_RDONLY | (require("node:fs").constants.O_NOFOLLOW || 0));
    let buffer;
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || !await gitFileAllowed(rootPath, rel, "read")) throw staleGit();
      const bytes = Buffer.alloc(stat.size);
      let pos = 0;
      while (pos < bytes.length) {
        const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos);
        if (!bytesRead) break;
        pos += bytesRead;
      }
      buffer = bytes.subarray(0, pos);
    } finally { await handle.close(); }
    // 含 NUL 字节 = 二进制：逐行加前缀毫无意义，直接说清楚。
    if (buffer.subarray(0, 4096).includes(0)) {
      return {
        ok: true,
        path: rel,
        kind: "binary",
        untracked: true,
        addedLines: 0,
        deletedLines: 0,
        sections: [],
        truncated: false,
      };
    }
    const parsed = untrackedDiff(buffer.toString("utf8"), buffer.length >= MAX_UNTRACKED_DIFF_BYTES);
    return {
      ok: true,
      path: rel,
      kind: "text",
      untracked: true,
      addedLines: parsed.hunks[0].lines.length,
      deletedLines: 0,
      sections: [{ scope: "worktree", ...parsed }],
      truncated: buffer.length >= MAX_UNTRACKED_DIFF_BYTES || parsed.hunks[0].lines.length === MAX_DIFF_LINES,
    };
  }

  // Even literal pathspecs match descendants of a deleted directory. Diff only a file.
  const ctx = { root: rootPath, options: flags };
  await gitCheckIndexPath(ctx, rel, "HEAD");
  const diffArgs = [...flags, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all", "-U3", "--", rel];
  const [worktree, staged] = await Promise.all([
    runGitCommand(rootPath, diffArgs, { maxBytes: MAX_DIFF_BYTES }),
    runGitCommand(
      rootPath,
      [...diffArgs.slice(0, -2), "--cached", "--", rel],
      { maxBytes: MAX_DIFF_BYTES },
    ),
  ]);
  if ([worktree, staged].some(result => result.timedOut || (result.code !== 0 && !result.truncated))) {
    throw fail("GIT_UNAVAILABLE", "Git could not read the diff. Refresh or inspect the repository in Git.");
  }

  const sections = [];
  let addedLines = 0;
  let deletedLines = 0;
  // 整个响应的行数预算：超了就把后面的 hunk 丢掉并说清楚「已截断」——界面上那句
  // 「输出已截断」必须名副其实，否则用户会以为差异就这么多。
  let budget = MAX_DIFF_LINES;
  let truncated = worktree.truncated || staged.truncated;

  for (const [scope, result] of [
    ["worktree", worktree],
    ["staged", staged],
  ]) {
    if (!result || result.stdout.length === 0) continue;
    const parsed = parseUnifiedDiff(result.stdout.toString("utf8"));
    if (!parsed.meta.length && !parsed.hunks.length && !parsed.binary) continue;

    if (parsed.binary) {
      sections.push({ scope, meta: parsed.meta, hunks: [], binary: true, truncated: false });
      continue;
    }

    const hunks = [];
    for (const hunk of parsed.hunks) {
      if (budget <= 0) {
        truncated = true;
        break;
      }
      const lines = hunk.lines.slice(0, budget);
      budget -= lines.length;
      if (lines.length < hunk.lines.length) truncated = true;
      for (const line of lines) {
        if (line.type === "add") addedLines += 1;
        else if (line.type === "del") deletedLines += 1;
      }
      hunks.push({ ...hunk, lines });
    }
    sections.push({
      scope,
      meta: parsed.meta,
      hunks,
      binary: false,
      truncated: truncated || result.truncated,
    });
  }

  return {
    ok: true,
    path: rel,
    kind:
      sections.length === 0
        ? "none"
        : sections.some((section) => section.binary)
          ? "binary"
          : "text",
    untracked: false,
    status: info,
    addedLines,
    deletedLines,
    sections,
    truncated,
  };
}

// Local Changes panel: a review token binds the host-selected folder, project/session,
// branch/HEAD and *all* index changes (including entries the view must never see).
const gitEpoch = () => require("node:crypto").randomUUID();
let gitViewEpoch; // Lazy: optional Git support must not affect ordinary file browsing.
const gitBusy = new Set();
const staleGit = () => fail("GIT_STALE", "The project, branch or index changed. Refresh Changes and review again.");
const unsafeIndex = () => fail("GIT_INDEX_BLOCKED", "The index contains a protected path, link, submodule or conflict. Review and unstage it in Git first.");

async function gitContext(payload) {
  const ws = await pi.workspace.get();
  gitViewEpoch ||= gitEpoch();
  if (!ws?.path || isRemoteWorkspace(ws) || payload.external) throw staleGit();
  const primaryPath = projectPrimaryRoot(ws).path;
  if (payload.workspacePath !== primaryPath || (payload.projectId || null) !== (ws.projectId || null) ||
      payload.rootPath !== selectedRootOf(ws).path) throw staleGit();
  return { root: payload.rootPath, nested: rootsOf(ws).map(r => r.path).filter(p => isInside(payload.rootPath, p)),
    key: JSON.stringify([gitViewEpoch, primaryPath, ws.path, ws.projectId, ws.sessionId, payload.rootPath, rootsOf(ws).map(r => r.path)]) };
}

// Git uses '/' on every OS. Do not normalize an unsafe spelling into a different file.
// Walk even missing parents: a deleted file may have vanished with its whole directory.
async function gitFileAllowed(root, rel, mode, nested = [], recordStamp) {
  if (typeof rel !== "string" || !rel || /[\\\x00-\x1f\ufffd]/.test(rel) || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) ||
      rel.split("/").some(s => !s || s === "." || s === "..") || isDenied(rel, mode)) return false;
  if (process.platform === "win32" && rel.split("/").some(s => /[:. ]$|:/.test(s) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) return false;
  const target = path.join(root, rel);
  if (!isInside(root, target) || nested.some(dir => !path.relative(dir, target) || isInside(dir, target))) return false;
  let part = root;
  for (const segment of rel.split("/")) {
    part = path.join(part, segment);
    let st;
    try { st = await fs.lstat(part); } catch (e) { return e.code === "ENOENT"; }
    if (st.isSymbolicLink() || (part === target ? !st.isFile() : !st.isDirectory())) return false;
    if (part === target && recordStamp) recordStamp(JSON.stringify([rel, st.ino, st.size, st.ctimeMs, st.mtimeMs]));
    if (part !== target && await exists(path.join(part, ".git"))) return false;
  }
  return true;
}

async function panelCommand(ctx, args, allowed = [0], consume) {
  if (ctx?.signal?.aborted) throw fail("GIT_ABORTED", "Git command cancelled.");
  const result = await runGitCommand(ctx.root, [...(ctx.options || []), ...args], { maxBytes: MAX_STATUS_BYTES, signal: ctx?.signal, consume });
  if (result.aborted || ctx?.signal?.aborted) throw fail("GIT_ABORTED", "Git command cancelled.");
  if (result.timedOut || result.truncated) throw fail("GIT_LIMIT", "Git exceeded the time or output limit. Use Git directly for this repository.");
  if (!allowed.includes(result.code)) throw fail("GIT_FAILED", result.stderr.trim().slice(0, 1000) || "Git failed. Check the repository and refresh Changes.");
  return result;
}

const gitText = r => r.stdout.toString("utf8").replace(/\r?\n$/, "");
const gitOid = s => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const RAW_DIFF = ["--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];

async function gitFilterOptions(ctx) {
  const filters = await panelCommand(ctx, ["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], [0, 1]);
  return [...new Set(filters.stdout.toString().split("\0").filter(Boolean).map(k => k.slice(0, k.lastIndexOf("."))))]
    .flatMap(k => ["-c", `${k}.clean=`, "-c", `${k}.smudge=`, "-c", `${k}.process=`, "-c", `${k}.required=false`]);
}

async function gitCheckIndexPath(ctx, rel, base) {
  const [index, previous] = await Promise.all([
    panelCommand(ctx, ["ls-files", "--stage", "-z", "--", rel]),
    base ? panelCommand(ctx, ["ls-tree", base, "--", rel], [0, 128]) : null,
  ]);
  if (index.stdout.toString().split("\0").some(row => row &&
    (!/^100(?:644|755) /.test(row) || row.slice(row.indexOf("\t") + 1) !== rel))) throw unsafeIndex();
  if (previous?.stdout.length && !/^100(?:644|755) /.test(gitText(previous))) throw unsafeIndex();
}

async function panelState(ctx) {
  const probe = await panelCommand(ctx, ["rev-parse", "--show-toplevel"], [0, 128]);
  if (probe.code || path.relative(await fs.realpath(ctx.root), gitText(probe))) throw fail("GIT_REPO_ROOT", "Open the repository root to manage Git changes.");
  // Do not write through .git indirections into another workspace or a shared index.
  const gd = path.join(ctx.root, ".git");
  const gitDir = await fs.lstat(gd);
  if (!gitDir.isDirectory() || gitDir.isSymbolicLink() || await exists(path.join(gd, "commondir"))) throw fail("GIT_LAYOUT", "Use Git directly to manage this linked worktree or submodule.");
  // Never execute an attribute-selected clean/process filter from repository config.
  // Filtered files cannot be staged here; never silently replace LFS pointers with bytes.
  ctx.options = await gitFilterOptions(ctx);
  const [status, index, branch, head] = await Promise.all([
    panelCommand(ctx, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty"]),
    panelCommand(ctx, ["diff", "--cached", ...RAW_DIFF, "--"]),
    panelCommand(ctx, ["symbolic-ref", "-q", "HEAD"], [0, 1]),
    panelCommand(ctx, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], [0, 1]),
  ]);
  const records = parsePorcelainV1(status.stdout);
  const entries = [], restricted = new Set();
  const fingerprint = require("node:crypto").createHash("sha256");
  // Both sides matter: a staged symlink may have been replaced by a regular disk file.
  const fields = index.stdout.toString().split("\0");
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (!/^:(?:100644|100755|000000) (?:100644|100755|000000) [a-f0-9]+ [a-f0-9]+ [ADMT]$/.test(fields[i])) restricted.add(fields[i + 1]);
  }
  const visibleStaged = new Set();
  const checked = await mapConcurrent(records, async rec => {
    let stamp;
    const allowed = !restricted.has(rec.path) && await gitFileAllowed(ctx.root, rec.path, "write", ctx.nested, value => { stamp = value; });
    return { rec, allowed, stamp };
  });
  for (const { rec, allowed, stamp } of checked) {
    if (!allowed) continue;
    if (stamp) fingerprint.update(stamp);
    const info = classifyRecord(rec);
    if (!info) continue;
    entries.push({ path: rec.path, index: rec.x, worktree: rec.y, status: info.status });
    if (rec.x !== " " && rec.x !== "?" && info.status !== "conflicted") visibleStaged.add(rec.path);
  }
  const blocked = fields.some((f, i) => i % 2 === 1 && (restricted.has(f) || !visibleStaged.has(f)));
  const ref = gitText(branch), parent = gitText(head);
  const revision = fingerprint.update(ctx.key).update(ref).update(parent).update(index.stdout).update(status.stdout).digest("hex");
  return { entries, revision, blocked, hidden: records.length !== entries.length, ref, parent, raw: index.stdout };
}

async function handleGitChanges(payload) {
  const ctx = await gitContext(payload);
  const s = await panelState(ctx);
  const refs = gitText(await panelCommand(ctx, ["for-each-ref", "--format=%(refname)", "refs/heads/"]));
  const branches = refs ? refs.split(/\r?\n/).map(ref => ref.slice("refs/heads/".length)) : [];
  if ((await gitContext(payload)).key !== ctx.key) throw staleGit();
  return { ok: true, entries: s.entries, revision: s.revision, branch: s.ref.replace(/^refs\/heads\//, "") || "HEAD", hidden: s.hidden,
    blocked: s.blocked, branches, branchesTruncated: false };
}

async function handleGitAction(action, payload) {
  const ctx = await gitContext(payload);
  const writesIndex = action !== "diff";
  if (writesIndex) {
    if (gitBusy.has(ctx.root)) throw fail("GIT_BUSY", "A Git operation is running. Refresh and retry.");
    gitBusy.add(ctx.root);
  }
  let committed = false;
  try {
    const state = await panelState(ctx);
    const checkContext = async () => { if ((await gitContext(payload)).key !== ctx.key) throw staleGit(); };
    if (payload.revision !== state.revision) throw staleGit();
    await checkContext();
    const rel = payload.path;
    if (action === "commit") {
      const msg = payload.message;
      if (typeof msg !== "string" || !msg.trim() || msg.includes("\0") || Buffer.byteLength(msg) > 4096) throw fail("GIT_MESSAGE", "Enter a commit message (up to 4096 bytes).");
      if (state.blocked) throw unsafeIndex();
      if (!state.raw.length) throw fail("GIT_EMPTY", "Stage at least one file before committing.");
      if (!state.ref.startsWith("refs/heads/")) throw fail("GIT_BRANCH", "Check out a local branch before committing.");
      for (const mark of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"]) {
        if (await exists(path.join(ctx.root, ".git", mark))) throw fail("GIT_IN_PROGRESS", "Finish the ongoing Git operation before committing here.");
      }
      // Commit an immutable Git tree, NOT the mutable live index. Compare its full raw
      // delta to the reviewed index (including old/new modes, blob IDs and literal paths).
      // An external stage between validation and publishing cannot enter this commit.
      const tree = gitText(await panelCommand(ctx, ["write-tree"]));
      const base = state.parent || gitText(await panelCommand(ctx, ["hash-object", "-w", "-t", "tree", "--stdin"]));
      if (!gitOid(tree) || !gitOid(base)) throw staleGit();
      const frozen = await panelCommand(ctx, ["diff-tree", "-r", ...RAW_DIFF, base, tree, "--"]);
      if (!frozen.stdout.equals(state.raw)) throw staleGit();
      const oid = gitText(await panelCommand(ctx, ["commit-tree", tree, ...(state.parent ? ["-p", state.parent] : []), "--no-gpg-sign", "-m", msg.trim()]));
      if (!gitOid(oid) || gitText(await panelCommand(ctx, ["symbolic-ref", "HEAD"])) !== state.ref) throw staleGit();
      await checkContext();
      await panelCommand(ctx, ["update-ref", "-m", "commit: File Manager", state.ref, oid, state.parent || "0".repeat(oid.length)]);
    } else {
      const entry = state.entries.find(e => e.path === rel && (action === "stage" ? e.worktree !== " " : action === "unstage" ? !["?", " "].includes(e.index) : true));
      if (!entry || entry.status === "conflicted" || !await gitFileAllowed(ctx.root, rel, "write", ctx.nested)) throw fail("GIT_PATH", "Select a changed regular file. Resolve conflicts and protected paths in Git.");
      if (action === "diff") {
        const response = await gitFileDiff(ctx.root, path.join(ctx.root, rel), rel, classifyRecord({ x: entry.index, y: entry.worktree }), ctx.options);
        await checkContext();
        return response;
      }
      if (action === "stage") {
        const attr = await panelCommand(ctx, ["check-attr", "-z", "filter", "--", rel]);
        if (!["unspecified", "unset"].includes(attr.stdout.toString().split("\0")[2])) throw fail("GIT_FILTER", "Stage files that use custom Git filters in Git directly.");
      }
      await gitCheckIndexPath(ctx, rel, state.parent);
      if (!await gitFileAllowed(ctx.root, rel, "write", ctx.nested)) throw staleGit();
      await checkContext();
      await panelCommand(ctx, action === "stage" ? ["update-index", "--add", "--remove", "--", rel] : state.parent ? ["reset", "-q", state.parent, "--", rel] : ["rm", "--cached", "-f", "--", rel]);
    }
    invalidateGitSnapshots();
    await audit({ op: `git.${action}`, root: ctx.root, ...(action === "commit" ? {} : { path: rel }) });
    committed = action === "commit";
  } finally { if (writesIndex) gitBusy.delete(ctx.root); }
  if (committed) notifyHistoryContextCard(ctx.root);
  return { ok: true };
}

// ── 文件监听（0.8.0） ───────────────────────────────────────────────────────
//
// 「文件在编辑器之外被改了」这条链路以前只能靠用户点刷新。现在主进程用 Node 的
// fs.watch 盯着**当前基点 root**（递归），把变化去抖成一串根相对路径，视图低频
// 轮询取走。为什么是「主进程 watch + 视图轮询」而不是别的形状：
//   · 宿主没有给插件「向视图推送」的通道（pi 上只有 ui.showToast / notify 这类
//     单向通知），视图只能自己来取；那就让主进程做监听、视图只取游标增量，
//     免得视图每秒在整棵树上 stat 一遍。
//   · fs.watch 是操作系统的原生通知（macOS FSEvents / Windows
//     ReadDirectoryChangesW / Linux inotify），比轮询便宜得多，也不占通道预算。
//
// 三件必须做对的事：
//   ① **不把自己的写当成外部改动**：保存走的是「临时文件 + rename」，监听一定会
//     报。照单全收的话，用户每按一次 Ctrl+S 就会把自己的文档重新装载一遍（光标
//     与滚动位置一起丢）。所以本插件每次写盘 / 新建 / 改名 / 移动 / 删除都先记一笔
//     （noteSelfWrite），这一笔在 SELF_WRITE_SUPPRESS_MS 内到达的事件被丢掉。
//   ② **不盯噪声**：.git/ 与 node_modules/ 的变化量极大且与本视图无关；凭据类路径
//     （.ssh / *.pem / id_rsa*…）照旧不报——监听不是绕过黑名单的后门。
//   ③ **不丢事件、也不无限增长**：去抖窗口内的事件合并成一次；增量历史有界，
//     视图拿着很旧的游标回来时只可能拿到「最近这些」，它据此做的是保守刷新，
//     不会因为少看到一次就出错。

const WATCH_DEBOUNCE_MS = 250;
const WATCH_HISTORY_LIMIT = 400;
/** 本插件自己的写在这段时间内到达的同名事件被忽略。 */
const SELF_WRITE_SUPPRESS_MS = 1500;
const WATCH_SELF_WRITE_CACHE_LIMIT = 200;
/** 一次轮询最多报多少条变化（再多，视图「刷新所在目录」已经覆盖到了）。 */
const WATCH_MAX_CHANGED = 200;

let watchSupported = true;
let watcher = null;
let watchRevision = 0;
/** 增量历史：{ revision, path }，超过上限丢最旧的。 */
let watchHistory = [];
/** 去抖窗口里收到的事件（路径去重）。 */
let watchPending = new Set();
let watchTimer = null;
/** 根相对路径 → 本插件自己写它的时间戳。 */
const selfWrites = new Map();

let fsWatch = null;
/**
 * 惰性拿 fs.watch：万一这个运行时不给（非 Node 宿主、被裁剪的构建），功能静默
 * 降级成「只有手动刷新」，与 git 缺失是同一种降级方式。
 */
function fsWatchFn() {
  if (fsWatch === null) {
    try {
      fsWatch = require("node:fs").watch;
    } catch {
      fsWatch = false;
    }
  }
  return fsWatch || null;
}

/** 噪声与不该看的东西：.git / node_modules / 凭据路径 / 本插件的临时文件。 */
function isWatchIgnored(rel) {
  if (!rel) return false;
  // 任意一层出现 .git / node_modules 都跳（只看第一段会漏掉嵌套的依赖目录）。
  if (rel.split("/").some((segment) => segment === ".git" || segment === "node_modules")) return true;
  // 原子写的临时文件：`.README.md.1730abcd.ef12.tmp`（见 atomicWrite）。
  if (/^\..+\.[a-z0-9]+\.[a-z0-9]+\.tmp$/i.test(rel.split("/").pop() ?? "")) return true;
  return isDenied(rel, "read");
}

/** 本插件自己写下的这个路径刚被监听到了？ */
function isSelfWrite(rel) {
  const at = selfWrites.get(rel);
  if (at === undefined) return false;
  if (Date.now() - at > SELF_WRITE_SUPPRESS_MS) {
    selfWrites.delete(rel);
    return false;
  }
  return true;
}

/**
 * 本插件自己动了这个路径：接下来这一小段时间里它引起的事件不算「外部改动」。
 *
 * 除了这个路径，还要把它**每一层祖先目录**一起记上：Windows 的递归监听在我们写一个
 * 文件时，会额外给「它所在的每一层目录」各报一次 `change <目录>`——文件名是给了的，
 * 只是名字是目录而不是文件（实测：写 `src/deep/x.ts` 会报 `change src/deep` 与
 * `change src`）。这几笔不记下来，自己按一次 Ctrl+S 就会被这些多余的目录事件判成
 * 「外部改动」，刚保存的文档被重装一遍——正是这一节要防的事。根目录自身不发这种
 * 目录事件（实测），所以只记到最外层目录为止。
 */
function noteSelfWrite(rel) {
  if (!rel) return;
  const stamp = Date.now();
  selfWrites.set(rel, stamp);
  for (let cut = rel.lastIndexOf("/"); cut > 0; cut = rel.lastIndexOf("/", cut - 1)) {
    selfWrites.set(rel.slice(0, cut), stamp);
  }
  if (selfWrites.size > WATCH_SELF_WRITE_CACHE_LIMIT) {
    const now = Date.now();
    for (const [key, at] of selfWrites) {
      if (now - at > SELF_WRITE_SUPPRESS_MS) selfWrites.delete(key);
    }
  }
}

function flushWatchChanges() {
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }
  if (watchPending.size === 0) return;
  const batch = [...watchPending];
  watchPending = new Set();
  for (const rel of batch) {
    if (isSelfWrite(rel)) continue;
    watchRevision += 1;
    watchHistory.push({ revision: watchRevision, path: rel });
  }
  if (watchHistory.length > WATCH_HISTORY_LIMIT) {
    watchHistory = watchHistory.slice(-WATCH_HISTORY_LIMIT);
  }
  // 磁盘变了，git 状态与增删行数也就变了：快照当场作废，下一次列表 / 差异现算。
  invalidateGitSnapshots();
}

function noteWatchChange(rel) {
  if (isSelfWrite(rel)) return;
  watchPending.add(rel);
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(flushWatchChanges, WATCH_DEBOUNCE_MS);
}

function stopWatching() {
  invalidateSearch();
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }
  watchPending = new Set();
  if (watcher) {
    try {
      const previous = watcher;
      watcher = null;
      previous.close();
    } catch {
      /* 已经关掉了 */
    }
  }
}

/** 对着基点 root 开一只递归监听。同一时刻只有一只——换基点就是换监听对象。 */
function startWatching(rootPath, scope) {
  if (watcher?.scope === scope) return true;
  stopWatching();
  watchHistory = [];
  selfWrites.clear();
  const watch = fsWatchFn();
  if (!watch) {
    watchSupported = false;
    return false;
  }
  try {
    const active = { rootPath, scope };
    const handle = watch(
      // Electron on Windows slices event names against the native long path;
      // an 8.3 alias otherwise leaves stray characters before the relative path.
      process.platform === "win32" ? require("node:fs").realpathSync.native(rootPath) : rootPath,
      // persistent: false —— 监听不该让插件进程一直活着；没有变化时它可以自然退出。
      { recursive: true, persistent: false },
      (eventType, filename) => {
        if (watcher !== active) return;
        // Search includes node_modules and self-writes; invalidate before UI filters/debounce.
        const rel = filename ? String(filename).replace(/\\/g, "/") : "";
        searchPathChanged(rel, eventType);
        // 有些平台不提供文件名：那就只知道「根底下有东西变了」，把根本身报出去，
        // 视图据此刷新当前目录——宁可多刷一次，也不要漏掉一次。
        if (!filename) {
          noteWatchChange("");
          return;
        }
        if (isWatchIgnored(rel)) return;
        noteWatchChange(rel);
      },
    );
    handle.on("error", () => {
      if (watcher !== active) return;
      // 监听器自己出错了（例如根目录被删了）：退回手动刷新，不把错误抛给任何通道。
      stopWatching();
      watchSupported = false;
    });
    handle.on("close", () => { if (watcher === active) stopWatching(); });
    active.close = () => handle.close();
    watcher = active;
    return true;
  } catch {
    // 老平台不支持 recursive watch：不假装能用，让视图把自动刷新关掉。
    watchSupported = false;
    return false;
  }
}

/**
 * 视图的轮询：拿「上次游标之后变了哪些路径」。
 *
 * 顺带做两件事——基点换了就换监听；去抖窗口快到点时把这一批现在就发出去（否则用户
 * 会多等一个去抖周期才看到刷新）。
 */
async function handleWatch(payload) {
  const root = await currentRoot();
  if (!root) {
    stopWatching();
    return { ok: true, available: false, revision: watchRevision, changed: [] };
  }

  if (watchSupported) startWatching(root.path, searchScope(root, payload));
  flushWatchChanges();

  const since = Number.isFinite(payload?.since) ? Number(payload.since) : 0;
  const changed = watchHistory
    .filter((entry) => entry.revision > since)
    .map((entry) => entry.path);

  return {
    ok: true,
    available: watchSupported && watcher !== null,
    revision: watchRevision,
    changed: changed.slice(0, WATCH_MAX_CHANGED),
    // 游标已经落到有界历史之外：视图据此也按「可能还有别的变化」做一次保守刷新。
    stale: changed.length > WATCH_MAX_CHANGED || (since > 0 && watchHistory.length > 0 && since < watchHistory[0].revision - 1),
  };
}

// ── 编辑器探测与「通过…打开」（0.9.0） ─────────────────────────────────────
//
// 树里的右键菜单要列出这台机器上**真实存在**的编辑器。探测刻意不遍历目录：
//   ① 注册表 App Paths（HKLM / WOW6432Node / HKCU）——安装器几乎都会在这里留一条
//      `<name>.exe` → 绝对路径，一次 reg query 就能批量读出来；
//   ② 注册表 StartMenuInternet 的 `shell\open\command`——浏览器（Chrome / Edge /
//      Firefox / Zen 这类）只在这里注册，而且这里给的是完整可执行文件；
//   ③ PATH 上按候选命令名找可执行文件（VS Code / Zed 会装 bin 目录）；
//   ④ 少量由用户主目录推导出来的固定安装位置，各一次 stat。
// 四者都是 O(候选数)，没有任何递归列目录——「遍历整个磁盘找软件」是这个功能最
// 容易写出来的那个错误版本，也是最慢的一个。
//
// 结果按**日期**缓存一天，写进插件数据目录（editors.json）：多个 PI-Desktop 实例
// 共享同一次探测，同一天里再打开菜单不会重复跑注册表。写盘失败只是退回「本进程内
// 缓存」，功能不受影响；探测不到时菜单里就只剩「默认应用」一项——绝不摆一个点了
// 没反应的编辑器上去。
//
// 只跑得到 .exe 的才算数（Windows）：.cmd / .bat 这类 shim 需要经 cmd.exe 执行，
// 而把用户项目里的路径拼进命令行是多余的注入面。App Paths 与 PATH 上的编辑器
// 几乎总能给出真正的 .exe，所以这条限制不会漏掉它们。

const EDITOR_CACHE_FILE = "editors.json";
const EDITOR_PROBE_TIMEOUT_MS = 4000;
const EDITOR_PROBE_MAX_BYTES = 512 * 1024;

/** 缓存按「日期」判定（本地时区），不是时间戳：一天只探测一次。 */
function todayStamp() {
  const now = new Date();
  const month = `${now.getMonth() + 1}`.padStart(2, "0");
  const day = `${now.getDate()}`.padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/** 惰性拿同步 fs（探测里只做几次 stat，异步反而更啰嗦）。 */
let fsSync = null;
function fsSyncFn() {
  if (fsSync === null) {
    try {
      fsSync = require("node:fs");
    } catch {
      fsSync = false;
    }
  }
  return fsSync || null;
}

function isFileSync(target) {
  const sync = fsSyncFn();
  if (!sync || !target) return false;
  try {
    return sync.statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * PATH 上查一个命令时尝试的文件名，按优先级排列（纯函数，verify-editors 直接断言）。
 * 只有 .exe 会被采纳：见文件头关于 shim 的说明。
 */
function pathLookupOrder(name, platform, pathext) {
  if (platform !== "win32") return [name];
  const extensions = String(pathext || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (!extensions.includes(".exe")) extensions.unshift(".exe");
  const ordered = [".exe", ...extensions.filter((entry) => entry !== ".exe")];
  return ordered.map((extension) => `${name}${extension}`);
}

/** PATH 目录列表 + 候选文件名 → 第一个真实存在的文件（不遍历目录，只 stat 候选）。 */
function findOnPath(name) {
  const dirs = String(process.env.PATH || "")
    .split(PLATFORM === "win32" ? ";" : ":")
    .map((entry) => entry.replace(/^"|"$/g, "").trim())
    .filter(Boolean);
  const names = pathLookupOrder(name, PLATFORM, process.env.PATHEXT);
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = path.join(dir, candidate);
      if (isFileSync(full)) return full;
    }
  }
  return null;
}

const PLATFORM = process.platform;

/**
 * 常见编辑器与浏览器。`appPaths` 是注册表里的键名（小写比较），`commands` 是 PATH
 * 上的命令名，`fixed` 是由用户主目录推导出来的固定安装位置。三者按顺序取第一个命中，
 * 命中后再 stat 一次确认文件真的还在（注册表常留下已经卸载的条目）。
 */
function editorCandidates() {
  if (PLATFORM === "darwin") return macEditorCandidates();
  if (PLATFORM === "win32") return windowsEditorCandidates();
  return linuxEditorCandidates();
}

function windowsEditorCandidates() {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const local = process.env.LOCALAPPDATA || (home ? path.join(home, "AppData", "Local") : "");
  const programs = process.env.ProgramFiles || "C:\\Program Files";
  const programsX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const inLocal = (...rest) => (local ? [path.join(local, ...rest)] : []);
  const inPrograms = (...rest) => [
    path.join(programs, ...rest),
    path.join(programsX86, ...rest),
  ];

  return [
    {
      id: "vscode",
      label: "Visual Studio Code",
      appPaths: ["code.exe"],
      commands: ["code"],
      fixed: [
        ...inLocal("Programs", "Microsoft VS Code", "Code.exe"),
        ...inPrograms("Microsoft VS Code", "Code.exe"),
      ],
    },
    {
      id: "vscode-insiders",
      label: "Visual Studio Code Insiders",
      appPaths: ["code - insiders.exe"],
      commands: ["code-insiders"],
      fixed: [...inLocal("Programs", "Microsoft VS Code Insiders", "Code - Insiders.exe")],
    },
    {
      id: "cursor",
      label: "Cursor",
      appPaths: ["cursor.exe"],
      commands: ["cursor"],
      fixed: [...inLocal("Programs", "cursor", "Cursor.exe")],
    },
    {
      id: "windsurf",
      label: "Windsurf",
      appPaths: ["windsurf.exe"],
      commands: ["windsurf"],
      fixed: [...inLocal("Programs", "Windsurf", "Windsurf.exe")],
    },
    {
      id: "trae",
      label: "Trae",
      appPaths: ["trae.exe"],
      commands: ["trae"],
      fixed: [...inLocal("Programs", "Trae", "Trae.exe")],
    },
    {
      id: "zed",
      label: "Zed",
      appPaths: ["zed.exe"],
      commands: ["zed"],
      fixed: [...inLocal("Programs", "Zed", "Zed.exe")],
    },
    {
      id: "sublime",
      label: "Sublime Text",
      appPaths: ["sublime_text.exe", "subl.exe"],
      commands: ["subl"],
      fixed: [...inPrograms("Sublime Text", "sublime_text.exe")],
    },
    {
      id: "notepadpp",
      label: "Notepad++",
      appPaths: ["notepad++.exe"],
      commands: ["notepad++"],
      fixed: [...inPrograms("Notepad++", "notepad++.exe")],
    },
    {
      id: "chrome",
      label: "Google Chrome",
      kind: "browser",
      appPaths: ["chrome.exe"],
      menus: ["google chrome"],
      commands: ["chrome"],
      fixed: [
        ...inPrograms("Google", "Chrome", "Application", "chrome.exe"),
        ...inLocal("Google", "Chrome", "Application", "chrome.exe"),
      ],
    },
    {
      id: "edge",
      label: "Microsoft Edge",
      kind: "browser",
      appPaths: ["msedge.exe"],
      menus: ["microsoft edge"],
      fixed: [...inPrograms("Microsoft", "Edge", "Application", "msedge.exe")],
    },
    {
      id: "firefox",
      label: "Firefox",
      kind: "browser",
      appPaths: ["firefox.exe"],
      menus: ["firefox", "firefox.exe"],
      fixed: [...inPrograms("Mozilla Firefox", "firefox.exe")],
    },
    {
      id: "zen",
      label: "Zen Browser",
      kind: "browser",
      appPaths: ["zen.exe"],
      menus: ["zen", "zen browser", "zen.exe"],
      commands: ["zen"],
      fixed: [
        ...inLocal("Zen", "zen.exe"),
        ...inLocal("Programs", "Zen", "zen.exe"),
        ...inPrograms("Zen Browser", "zen.exe"),
      ],
    },
  ];
}

function macEditorCandidates() {
  const home = process.env.HOME || "";
  const apps = "/Applications";
  return [
    {
      id: "vscode",
      label: "Visual Studio Code",
      commands: ["code", "code-insiders"],
      fixed: [
        path.join(apps, "Visual Studio Code.app", "Contents", "MacOS", "Electron"),
        path.join(home, ".local", "bin", "code"),
      ],
    },
    {
      id: "cursor",
      label: "Cursor",
      commands: ["cursor"],
      fixed: [path.join(apps, "Cursor.app", "Contents", "MacOS", "Cursor")],
    },
    {
      id: "windsurf",
      label: "Windsurf",
      commands: ["windsurf"],
      fixed: [path.join(apps, "Windsurf.app", "Contents", "MacOS", "Windsurf")],
    },
    {
      id: "zed",
      label: "Zed",
      commands: ["zed"],
      fixed: [
        path.join(apps, "Zed.app", "Contents", "MacOS", "zed"),
        path.join(home, ".local", "bin", "zed"),
      ],
    },
    {
      id: "sublime",
      label: "Sublime Text",
      commands: ["subl"],
      fixed: [path.join(apps, "Sublime Text.app", "Contents", "SharedSupport", "bin", "subl")],
    },
    {
      id: "nova",
      label: "Nova",
      commands: ["nova"],
      fixed: [path.join(apps, "Nova.app", "Contents", "MacOS", "nova")],
    },
    {
      id: "chrome",
      label: "Google Chrome",
      kind: "browser",
      commands: [],
      fixed: [path.join(apps, "Google Chrome.app", "Contents", "MacOS", "Google Chrome")],
    },
    {
      id: "firefox",
      label: "Firefox",
      kind: "browser",
      commands: [],
      fixed: [path.join(apps, "Firefox.app", "Contents", "MacOS", "firefox")],
    },
    {
      id: "zen",
      label: "Zen Browser",
      kind: "browser",
      commands: ["zen"],
      fixed: [
        path.join(apps, "Zen.app", "Contents", "MacOS", "zen"),
        path.join(apps, "Zen Browser.app", "Contents", "MacOS", "zen"),
      ],
    },
  ];
}

function linuxEditorCandidates() {
  const home = process.env.HOME || "";
  const bin = "/usr/bin";
  const share = [
    path.join(bin, "code"),
    "/usr/share/code/code",
    "/snap/bin/code",
    path.join(home, ".local", "bin", "code"),
  ];
  return [
    { id: "vscode", label: "Visual Studio Code", commands: ["code"], fixed: share },
    {
      id: "cursor",
      label: "Cursor",
      commands: ["cursor"],
      fixed: [path.join(bin, "cursor"), path.join(home, ".local", "bin", "cursor")],
    },
    {
      id: "zed",
      label: "Zed",
      commands: ["zed"],
      fixed: [path.join(bin, "zed"), "/usr/local/bin/zed", path.join(home, ".local", "bin", "zed")],
    },
    {
      id: "sublime",
      label: "Sublime Text",
      commands: ["subl"],
      fixed: [path.join(bin, "subl"), "/opt/sublime_text/sublime_text"],
    },
    {
      id: "notepadqq",
      label: "Notepadqq",
      commands: ["notepadqq"],
      fixed: [path.join(bin, "notepadqq")],
    },
    {
      id: "chrome",
      label: "Google Chrome",
      kind: "browser",
      commands: ["google-chrome", "chromium", "chromium-browser"],
      fixed: [],
    },
    {
      id: "firefox",
      label: "Firefox",
      kind: "browser",
      commands: ["firefox"],
      fixed: [path.join(bin, "firefox")],
    },
    {
      id: "zen",
      label: "Zen Browser",
      kind: "browser",
      commands: ["zen"],
      fixed: [path.join(bin, "zen")],
    },
  ];
}

/** 注册表 App Paths 的 `reg query /s` 输出 → `<name>.exe`（小写）→ 绝对路径。 */
function parseAppPathsRegistry(text) {
  const found = new Map();
  let current = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^HKEY_[^\r\n]*?\\App Paths\\([^\\]+)$/.exec(line);
    if (head) {
      current = head[1].toLowerCase();
      continue;
    }
    if (!current) continue;
    const value = /^\(Default\)\s+REG_SZ\s+(.+)$/.exec(line);
    if (value && !found.has(current)) found.set(current, value[1].trim());
  }
  return found;
}

/**
 * StartMenuInternet 的 `reg query /s` 输出 → 子键名（小写）→ 可执行文件路径。
 * 只认 `shell\open\command` 那一条，值形如 `"C:\…\chrome.exe" -- "%1"`。
 */
function parseStartMenuRegistry(text) {
  const found = new Map();
  let current = null;
  let inCommand = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^HKEY_[^\r\n]*?\\StartMenuInternet\\(.+)$/.exec(line);
    if (head) {
      const rest = head[1];
      current = rest.split("\\")[0].toLowerCase();
      inCommand = /\\shell\\open\\command$/i.test(rest);
      continue;
    }
    if (!current || !inCommand) continue;
    const value = /^\(Default\)\s+REG_SZ\s+(.+)$/.exec(line);
    if (!value) continue;
    const executable = executableFromCommand(value[1]);
    if (executable && !found.has(current)) found.set(current, executable);
  }
  return found;
}

/** 从 shell 命令行里剥出可执行文件：`"C:\a b\x.exe" -- "%1"` → `C:\a b\x.exe`。 */
function executableFromCommand(command) {
  const trimmed = String(command).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    if (end > 1) return trimmed.slice(1, end);
  }
  const match = /^(.*?\.exe)(?:\s|$)/i.exec(trimmed);
  if (match) return match[1].replace(/^"|"$/g, "").trim();
  return null;
}

/** 起一个只读子进程并收它的 stdout；拿不到任何东西就返回空串（探测静默降级）。 */
function runCapture(command, args, timeoutMs = EDITOR_PROBE_TIMEOUT_MS) {
  const spawn = childSpawnFn();
  if (!spawn) return Promise.resolve("");
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve("");
      return;
    }

    let out = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已经退出了 */
      }
      finish("");
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      out += chunk;
      if (out.length >= EDITOR_PROBE_MAX_BYTES) {
        try {
          child.kill();
        } catch {
          /* 已经退出了 */
        }
        finish(out.slice(0, EDITOR_PROBE_MAX_BYTES));
      }
    });
    child.on("error", () => finish(""));
    child.on("close", () => finish(out));
  });
}

/** reg.exe 的绝对路径（插件进程的 PATH 里通常没有 System32）。 */
function regExePath() {
  const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const native = path.join(systemRoot, "System32", "reg.exe");
  return isFileSync(native) ? native : "reg";
}

const REG_APP_PATH_KEYS = [
  "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
];

const REG_START_MENU_KEYS = [
  "HKLM\\SOFTWARE\\Clients\\StartMenuInternet",
  "HKLM\\SOFTWARE\\WOW6432Node\\Clients\\StartMenuInternet",
  "HKCU\\SOFTWARE\\Clients\\StartMenuInternet",
];

/**
 * 注册表两处 + PATH 的探测结果。注册表查询并行发起：6 次 reg.exe 一起跑，
 * 总耗时是一次进程启动的量级（实测 100ms 上下），而不是它们的和。
 * 非 Windows、没有 reg.exe、注册表读不到——一律返回空表，探测退化成 PATH + 固定路径。
 */
async function editorSources() {
  const empty = { appPaths: new Map(), menus: new Map() };
  if (PLATFORM !== "win32") return empty;

  const reg = regExePath();
  const outputs = await Promise.all([
    ...REG_APP_PATH_KEYS.map((key) => runCapture(reg, ["query", key, "/s"])),
    ...REG_START_MENU_KEYS.map((key) => runCapture(reg, ["query", key, "/s"])),
  ]);

  const appPaths = new Map();
  for (const text of outputs.slice(0, REG_APP_PATH_KEYS.length)) {
    for (const [key, value] of parseAppPathsRegistry(text)) {
      if (!appPaths.has(key)) appPaths.set(key, value);
    }
  }

  const menus = new Map();
  for (const text of outputs.slice(REG_APP_PATH_KEYS.length)) {
    for (const [key, value] of parseStartMenuRegistry(text)) {
      if (!menus.has(key)) menus.set(key, value);
    }
  }

  return { appPaths, menus };
}

/**
 * 一个候选的命中位置：注册表 App Paths → StartMenuInternet → PATH → 固定路径。
 *
 * 注册表两种键名都要试**前缀**：StartMenuInternet 下的浏览器子键常带客户端哈希后缀
 * （Firefox 是 `FIREFOX.EXE-308046b0af4a39cb`、Chromium 系是 `Chrome.HTM…`），
 * 精确匹配会一个都命中不了。前缀匹配只在没有精确命中时兜底，且取最短的那个键
 * （`chrome` 优先于 `chromehtml`），避免误配到同前缀的另一款软件。
 */
function lookupRegistryKey(map, key) {
  const wanted = String(key).toLowerCase();
  const exact = map.get(wanted);
  if (exact) return exact;
  let best = null;
  let bestLength = Infinity;
  for (const [name, value] of map) {
    if (!name.startsWith(wanted)) continue;
    if (name.length < bestLength) {
      best = value;
      bestLength = name.length;
    }
  }
  return best;
}

function locateEditor(candidate, sources) {
  for (const key of candidate.appPaths ?? []) {
    const hit = lookupRegistryKey(sources.appPaths, key);
    if (hit && isFileSync(hit)) return hit;
  }
  for (const key of candidate.menus ?? []) {
    const hit = lookupRegistryKey(sources.menus, key);
    if (hit && isFileSync(hit)) return hit;
  }
  for (const name of candidate.commands ?? []) {
    const hit = findOnPath(name);
    if (hit && isOnlyExtension(hit, ".exe")) return hit;
  }
  for (const fixed of candidate.fixed ?? []) {
    if (isFileSync(fixed)) return fixed;
  }
  return null;
}

/** PATH 命中必须是 .exe（Windows）；其它平台命令本身就是可执行文件。 */
function isOnlyExtension(target, extension) {
  if (PLATFORM !== "win32") return true;
  return target.toLowerCase().endsWith(extension);
}

/**
 * 全量探测一次；候选按表里的顺序，去重后返回 { id, label, kind, command }。
 *
 * kind 是「这是什么程序」（editor / browser），不是「能不能打开这个文件」——
 * 后者取决于被点的文件，由视图按扩展名判定（lib/editors.ts）。放在这里是因为
 * 只有探测侧知道 Chrome 是浏览器：一旦写成视图里的 id 名单，加一款浏览器就要改两处。
 */
async function probeEditors() {
  const sources = await editorSources();
  const found = [];
  const seen = new Set();
  for (const candidate of editorCandidates()) {
    const command = locateEditor(candidate, sources);
    if (!command) continue;
    const key = command.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({
      id: candidate.id,
      label: candidate.label,
      kind: candidate.kind === "browser" ? "browser" : "editor",
      command,
    });
  }
  return found;
}

/** 缓存文件形状：{ stamp, platform, editors }。任何形状不对都当没有缓存。 */
async function readEditorCacheFile(stamp) {
  if (!dataPath) return null;
  try {
    const raw = await fs.readFile(path.join(dataPath, EDITOR_CACHE_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.stamp !== stamp || parsed.platform !== PLATFORM) return null;
    if (!Array.isArray(parsed.editors)) return null;
    const editors = parsed.editors
      .filter(
        (entry) =>
          entry &&
          typeof entry.id === "string" &&
          typeof entry.label === "string" &&
          typeof entry.command === "string",
      )
      // 老缓存（0.9.0 之前的版本没写 kind）当作编辑器：宁可少一项「用浏览器打开」，
      // 也不把编辑器误判成浏览器而从普通文件上删掉。
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        kind: entry.kind === "browser" ? "browser" : "editor",
        command: entry.command,
      }));
    return { stamp, platform: PLATFORM, editors };
  } catch {
    return null;
  }
}

async function writeEditorCacheFile(value) {
  if (!dataPath) return;
  try {
    await fs.writeFile(
      path.join(dataPath, EDITOR_CACHE_FILE),
      `${JSON.stringify(value)}\n`,
      "utf8",
    );
  } catch {
    /* 写不进去只是下次重新探测 */
  }
}

/** 本进程内缓存 + 同一天的落盘缓存；并发调用共用同一次探测。 */
let editorCache = null;
let editorProbe = null;

async function detectEditors() {
  const stamp = todayStamp();
  if (editorCache && editorCache.stamp === stamp) return editorCache;

  if (!editorProbe) {
    editorProbe = (async () => {
      const cached = await readEditorCacheFile(stamp);
      if (cached) return cached;
      const editors = await probeEditors();
      const fresh = { stamp, platform: PLATFORM, editors };
      await writeEditorCacheFile(fresh);
      return fresh;
    })();
  }

  try {
    editorCache = await editorProbe;
  } finally {
    editorProbe = null;
  }
  return editorCache;
}

/**
 * 交给外部编辑器的环境变量。插件进程跑在宿主给的最小环境里（只有 PATH / SystemRoot /
 * USERPROFILE 等十来个变量），而编辑器启动时通常要读 APPDATA / LOCALAPPDATA 找自己的
 * 配置与扩展。这两个变量的位置在 Windows 上是固定的，直接从主目录推出来补上；
 * 其余保持沿袭，不伪造。
 */
function editorEnv() {
  const env = { ...process.env };
  const home = env.USERPROFILE || env.HOME || "";
  if (home) {
    if (!env.APPDATA) env.APPDATA = path.join(home, "AppData", "Roaming");
    if (!env.LOCALAPPDATA) env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  }
  return env;
}

/**
 * 用指定编辑器打开一个绝对路径。
 *
 * 走的是 spawn 而不是 shell：编辑器是可执行文件、参数是一个绝对路径，两者之间不需要
 * 命令行这一层（有 shell 就有注入面）。detached + stdio ignore + unref，编辑器是用户
 * 的窗口，不该随面板关闭而消失，也不该把插件进程拖住。
 */
function launchEditor(command, target) {
  const spawn = childSpawnFn();
  if (!spawn) throw fail("EDITOR_UNAVAILABLE", "child processes are unavailable");
  let child;
  try {
    child = spawn(command, [target], {
      cwd: path.dirname(target),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: editorEnv(),
    });
  } catch (error) {
    throw fail("EDITOR_UNAVAILABLE", String(error?.message ?? error));
  }
  child.on("error", () => {
    /* 编辑器起不来只是没反应，面板不该因此报错 */
  });
  child.unref();
}

async function handleEditors() {
  const cache = await detectEditors();
  return {
    ok: true,
    platform: PLATFORM,
    stamp: cache.stamp,
    // kind 一并给视图：它据此决定「这个程序要不要出现在这个文件上」（见 lib/editors.ts）。
    editors: cache.editors.map((entry) => ({ id: entry.id, label: entry.label, kind: entry.kind })),
  };
}

async function handleOpenWith(payload) {
  if (payload?.external === true) {
    // 编辑器 command 绝不由视图指定，只认 id；external 是「宿主自己选定的项目外路径」
    // 那条通道的标记，这里不该出现——与其放行，不如明确拒绝。
    throw fail("INVALID_PATH", "external paths are not accepted here");
  }
  const target = await resolveTarget(payload, "read");
  const cache = await detectEditors();
  const editor = cache.editors.find((entry) => entry.id === payload?.id);
  if (!editor) throw fail("UNKNOWN_EDITOR", "that editor is not available on this machine");

  launchEditor(editor.command, target.abs);
  await audit({ api: "fm.openWith", path: `${editor.id}: ${target.rel}`, result: "ok" });
  return { ok: true, editor: { id: editor.id, label: editor.label, kind: editor.kind } };
}

// ── 读 ──────────────────────────────────────────────────────────────────────

async function mapConcurrent(items, read) {
  const values = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      values[index] = await read(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, worker));
  return values;
}

// Only decorate entries which passed handleList's filesystem checks. Tickets are
// scoped, short-lived and consumed once, never an alternative path-reading API.
async function handleListGit(payload) {
  const { root, abs, rel } = await resolveInsideRoot(payload?.path ?? '', { allowRoot: true });
  const request = listingTickets.get(payload?.ticket);
  if (!request || request.scope !== searchScope(root, payload) || request.abs !== abs) {
    throw fail('WORKSPACE_CHANGED', 'The directory listing expired.');
  }
  releaseTicket(payload.ticket);
  // Reuse the in-flight probe unless a write invalidated it in the meantime.
  const snapshot = await gitSnapshotFor(root.path);
  const current = await currentRoot();
  if (!current || searchScope(current, payload) !== request.scope) throw staleGit();
  const badges = [];
  if (snapshot) {
    const groups = rollupByChildDirectory(snapshot, rel);
    for (const [file, directory] of request.items) {
      const badge = directory ? groups.get(path.posix.basename(file)) : snapshot.files.get(file);
      if (badge) badges.push([file, badge]);
    }
  }
  return { ok: true, git: snapshot ? summarizeGit(snapshot) : { available: false }, badges };
}

async function handleList(payload) {
  const { root, rootPath, abs, rel } = await resolveInsideRoot(payload?.path ?? "", {
    allowRoot: true,
  });

  const cursor = payload?.cursor;
  const session = listSessions.get(cursor);
  const scope = searchScope(root, payload);
  if (cursor != null && (!session || session.abs !== abs || session.scope !== scope)) {
    throw fail("WORKSPACE_CHANGED", "Directory listing expired. Refresh to read it again.");
  }
  releaseListing(cursor);
  const snapshotPromise = session?.snapshot ?? gitSnapshotFor(rootPath);
  const deferred = session ? session.deferred : payload?.deferGit && !root.session && gitCache.get(rootPath)?.pending
    ? { scope, abs, items: [] } : null;
  const rules = session?.rules ?? await rulesForDirectory(rootPath, rel);
  let dirents = session?.dirents;
  try {
    if (!dirents) {
      dirents = (await fs.readdir(abs, { withFileTypes: true })).filter(entry => entry.name !== ".git");
      dirents.sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || nameOrder.compare(left.name, right.name));
    }
  } catch (error) {
    if (error?.code === "ENOENT") throw fail("NOT_FOUND", "directory not found");
    if (error?.code === "ENOTDIR") throw fail("INVALID_PATH", "not a directory");
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      throw fail("DENIED_PATH", "permission denied");
    }
    throw error;
  }

  const start = session?.offset ?? 0;
  const end = payload?.paged || session ? start + LIST_PAGE_SIZE : dirents.length;
  const batch = await mapConcurrent(dirents.slice(start, end), async dirent => {
    const childRel = rel ? `${rel}/${dirent.name}` : dirent.name;
    if (isDenied(childRel, "read")) return null;

    const childAbs = path.join(abs, dirent.name);
    const isSymlink = dirent.isSymbolicLink();
    const isDirectory = dirent.isDirectory();

    let size;
    let mtimeMs;
    let directoryId;
    try {
      const stat = await fs.lstat(childAbs);
      if (stat.isSymbolicLink() !== isSymlink || stat.isDirectory() !== isDirectory) return null;
      mtimeMs = stat.mtimeMs;
      if (isDirectory) directoryId = directoryIdentity(stat);
      if (!isDirectory) size = stat.size;
    } catch {
      return null;
    }

    let escapes = false;
    if (isSymlink) {
      try {
        const real = await fs.realpath(childAbs);
        escapes = real !== rootPath && !isInside(rootPath, real);
      } catch {
        escapes = true;
      }
    }

    return {
      name: dirent.name,
      path: childRel,
      isDirectory: isDirectory && !isSymlink,
      ...(directoryId ? { directoryId } : {}),
      size,
      mtimeMs,
      ignored: rules.length > 0 && matchesRules(childRel, isDirectory, rules),
      isSymlink,
      outside: escapes,
    };
  });
  const entries = batch.filter(Boolean);

  // git 状态：整个工作区一次算完（2s 缓存），文件各取各的，目录取子树的汇总。
  // 非仓库 / 没有 git 时 snapshot 为 null，整列就是 null——树照旧，只是没有徽标。
  const snapshot = deferred ? null : await snapshotPromise;
  if (deferred) for (const e of entries) deferred.items.push([e.path, e.isDirectory]);
  const gitGroups = session?.gitGroups ?? (snapshot ? rollupByChildDirectory(snapshot, rel) : new Map());
  for (const entry of entries) {
    entry.git = snapshot
      ? entry.isDirectory
        ? gitGroups.get(entry.name) ?? null
        : snapshot.files.get(entry.path) ?? null
      : null;
  }

  if ((await currentRoot())?.path !== rootPath) throw fail("WORKSPACE_CHANGED", "The active directory changed.");
  const nextCursor = end < dirents.length ? gitEpoch() : null;
  let gitTicket;
  if (deferred && !nextCursor) {
    gitTicket = gitEpoch();
    deferred.expiry = setTimeout(() => releaseTicket(gitTicket), 30000);
    deferred.expiry.unref?.();
    listingTickets.set(gitTicket, deferred);
    while (listingTickets.size > 16) releaseTicket(listingTickets.keys().next().value);
  }
  if (nextCursor) {
    const expiry = setTimeout(() => releaseListing(nextCursor), 30000);
    expiry.unref?.();
    listSessions.set(nextCursor, { abs, scope, deferred, rules, dirents, offset: end, snapshot: snapshotPromise, gitGroups, expiry });
    while (listSessions.size > 16) releaseListing(listSessions.keys().next().value);
  }
  return {
    ok: true,
    path: rel,
    entries,
    nextCursor,
    truncated: false,
    ignoreActive: rules.length > 0,
    git: snapshot ? summarizeGit(snapshot) : { available: false },
    ...(gitTicket ? { gitTicket } : {}),
  };
}

/** base64 拼成 data URI——视图只能拿到字符串，不能拿到路径。 */
function asDataUri(mime, buffer) {
  return `data:${mime};base64,${buffer.toString("base64")}`;
}

/**
 * 只读 xlsx：解 zip 里的 workbook / sharedStrings / worksheet XML，转成制表符分隔文本。
 * 多张表用空行 + `# 表名` 隔开，现有表格视图会按文本显示。失败返回 null，调用方按二进制提示。
 *
 * 返回 { text, truncated, incomplete }：这里**不拼提示文案**——主进程不知道界面语言，
 * 「截断」与「有部件读不到」由视图按 i18n 渲染（连同上限数字一起）。
 */
function xlsxToDelimited(buffer) {
  let entries;
  try {
    entries = readZipEntries(buffer);
  } catch {
    return null;
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  if (!byName.has("xl/workbook.xml")) return null;

  let truncated = false;
  let incomplete = false;

  const workbookPart = inflateZipPart(buffer, byName.get("xl/workbook.xml"));
  if (!workbookPart) return null; // 连工作簿目录都读不到：按不支持预览处理
  const workbook = workbookPart.toString("utf8");

  const relsEntry = byName.get("xl/_rels/workbook.xml.rels");
  const relsPart = relsEntry ? inflateZipPart(buffer, relsEntry) : null;
  if (relsEntry && !relsPart) incomplete = true;
  const relTargets = new Map();
  // XML 属性顺序不属于语义：Id 与 Target 各扫一遍，不假设谁写在前面。
  for (const match of (relsPart ? relsPart.toString("utf8") : "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(match[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(match[0])?.[1];
    if (id && target) relTargets.set(id, target.replace(/^\/?xl\//, ""));
  }

  const stringsEntry = byName.get("xl/sharedStrings.xml");
  const stringsPart = stringsEntry ? inflateZipPart(buffer, stringsEntry) : null;
  if (stringsEntry && !stringsPart) incomplete = true;
  const strings = stringsPart ? parseSharedStrings(stringsPart.toString("utf8")) : [];

  const sheets = [];
  for (const match of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const tag = match[0];
    const name = /name="([^"]*)"/.exec(tag)?.[1] ?? `Sheet${sheets.length + 1}`;
    const rel = /r:id="([^"]+)"/.exec(tag)?.[1];
    const target = rel && relTargets.get(rel);
    sheets.push({
      name: decodeXml(name),
      path: target ? normalizeSheetPath(target) : `xl/worksheets/sheet${sheets.length + 1}.xml`,
    });
  }
  if (sheets.length === 0) {
    for (const entry of entries) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/.test(entry.name)) {
        sheets.push({ name: entry.name, path: entry.name });
      }
    }
  }

  const blocks = [];
  let rowsUsed = 0;
  let cellsUsed = 0;
  let textUsed = 0;
  for (const sheet of sheets.slice(0, MAX_XLSX_SHEETS)) {
    if (
      rowsUsed >= MAX_XLSX_ROWS ||
      cellsUsed >= MAX_XLSX_CELLS ||
      textUsed >= MAX_XLSX_TEXT_CHARS
    ) {
      truncated = true;
      break;
    }
    const entry = byName.get(sheet.path);
    const part = entry ? inflateZipPart(buffer, entry) : null;
    if (!part) {
      // 工作簿里列了这张表，部件却缺失 / 解压超限：这是「读不到」，不是「空表」。
      incomplete = true;
      continue;
    }
    const parsed = parseWorksheet(
      part.toString("utf8"),
      strings,
      MAX_XLSX_ROWS - rowsUsed,
      MAX_XLSX_CELLS - cellsUsed,
    );
    rowsUsed += parsed.rows.length;
    cellsUsed += parsed.cells;
    if (parsed.truncated) truncated = true;
    const lines = [];
    if (sheets.length > 1) {
      textUsed += sheet.name.length + 3;
      lines.push(`# ${sheet.name}`);
    }
    for (const row of parsed.rows) {
      const line = row.map(escapeDelimited).join("\t");
      if (textUsed + line.length + 1 > MAX_XLSX_TEXT_CHARS) {
        truncated = true;
        break;
      }
      textUsed += line.length + 1;
      lines.push(line);
    }
    blocks.push(lines.join("\n"));
  }
  if (sheets.length > MAX_XLSX_SHEETS) truncated = true;
  if (blocks.length === 0) return null;
  return { text: blocks.join("\n\n"), truncated, incomplete };
}

function readZipEntries(buffer) {
  let eocd = -1;
  const min = Math.max(0, buffer.length - 22 - 65535);
  for (let index = buffer.length - 22; index >= min; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip");
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("bad zip directory");
    const method = buffer.readUInt16LE(cursor + 10);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extra = buffer.readUInt16LE(cursor + 30);
    const comment = buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    const name = buffer.slice(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    entries.push({ name, method, compressed, local });
    cursor += 46 + nameLength + extra + comment;
  }
  return entries;
}

function inflateZipEntry(buffer, entry) {
  if (entry.name.includes("vbaProject")) throw new Error("macro part skipped");
  const nameLength = buffer.readUInt16LE(entry.local + 26);
  const extra = buffer.readUInt16LE(entry.local + 28);
  const start = entry.local + 30 + nameLength + extra;
  const data = buffer.subarray(start, start + entry.compressed);
  if (entry.method === 0) return data;
  // maxOutputLength 是这里最要紧的一个参数：deflate 的压缩比能到 1000:1 以上，
  // 只卡压缩包体积（MAX_XLSX_BYTES）挡不住内存被打穿。
  if (entry.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_XLSX_PART_BYTES });
  throw new Error(`unsupported zip method ${entry.method}`);
}

/**
 * 解压一个部件。超出单部件上限、是宏部件、或压缩方式不认识时返回 null——
 * 调用方按「这个部件读不到」处理（标记 incomplete），而不是让整次读取抛出去。
 */
function inflateZipPart(buffer, entry) {
  try {
    return inflateZipEntry(buffer, entry);
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") return null;
    if (error?.message === "macro part skipped") return null;
    if (/^unsupported zip method /.test(String(error?.message))) return null;
    throw error;
  }
}

function parseSharedStrings(xml) {
  const strings = [];
  for (const item of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const parts = [...item[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((match) => decodeXml(match[1]));
    strings.push(parts.join(""));
  }
  return strings;
}

function parseWorksheet(xml, strings, rowBudget, cellBudget) {
  const rows = [];
  let cells = 0;
  let truncated = false;
  const rowMatches = [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)];
  for (const rowMatch of rowMatches) {
    if (rows.length >= rowBudget || cells >= cellBudget) {
      truncated = true;
      break;
    }
    const row = [];
    for (const cell of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /\br="([A-Z]+)\d+"/.exec(cell[1]);
      const column = ref ? columnIndex(ref[1]) : row.length;
      if (column >= MAX_XLSX_COLS) {
        truncated = true;
        continue;
      }
      while (row.length < column) row.push("");
      const value = cellText(cell[1], cell[2] ?? "", strings);
      if (value.length > MAX_XLSX_CELL_CHARS) {
        row[column] = value.slice(0, MAX_XLSX_CELL_CHARS);
        truncated = true;
      } else {
        row[column] = value;
      }
      cells += 1;
      if (cells >= cellBudget) {
        truncated = true;
        break;
      }
    }
    rows.push(row);
  }
  return { rows, cells, truncated };
}

function cellText(attrs, inner, strings) {
  const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "";
  if (type === "inlineStr") {
    return [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((match) => decodeXml(match[1])).join("");
  }
  const value = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
  const decoded = decodeXml(value);
  if (type === "s") return strings[Number(decoded)] ?? "";
  if (type === "b") return decoded === "1" ? "TRUE" : "FALSE";
  return decoded;
}

function columnIndex(letters) {
  let index = 0;
  for (const char of letters) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

function decodeXml(value) {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

function escapeDelimited(value) {
  const text = String(value ?? "").replace(/\r\n|\r|\n/g, " ");
  return /[\t"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function normalizeSheetPath(target) {
  const cleaned = String(target).replace(/\\/g, "/").replace(/^\//, "");
  if (cleaned.startsWith("xl/")) return cleaned;
  if (cleaned.startsWith("../")) return `xl/${cleaned.replace(/^(\.\.\/)+/, "")}`;
  return `xl/${cleaned}`;
}


async function handleRead(payload) {
  const { abs, rel } = await resolveTarget(payload, "read");

  const stat = await fs.stat(abs).catch(() => null);
  if (!stat) throw fail("NOT_FOUND", "file not found");
  if (stat.isDirectory()) throw fail("INVALID_PATH", "path is a directory");
  // 打开文件时也问一句 git：这个文件有没有改动。左侧列表收起时（宿主请求打开就会
  // 收起）树里没有这一行，右侧的「变更」入口不能跟着一起消失。
  const base = {
    path: rel,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    git: await gitInfoFor(abs, rel),
  };
  let extension = path.extname(rel).toLowerCase();
  // Host attachment MIME only selects an existing bounded reader after path validation.
  // Never reinterpret ordinary project files or expand the supported MIME allowlist.
  if (!extension && payload?.external === true && typeof payload.mimeType === "string" && payload.mimeType.length <= 255) {
    const mime = payload.mimeType.split(";", 1)[0].trim().toLowerCase();
    extension = mime === "application/pdf" ? ".pdf" :
      [...IMAGE_MIME, ...MEDIA_MIME].find(([, type]) => type === mime)?.[0] ?? "";
  }

  // 数据库：只读 100 字节的头部就能认出它，所以这一支**不做体积限制**——
  // 几百 MB 的 .db 也会在这里秒开（真正的取数走 fm.sqlite.*，一次只拿一页）。
  // 扩展名像但魔数不对的（比如 Windows 的 thumbs.db 其实是 OLE 文件）继续按普通文件走。
  if (SQLITE_EXT.test(extension)) {
    const head = await readHead(abs, 100);
    if (isSqliteFile(head)) {
      return {
        ok: true,
        kind: "sqlite",
        available: loadSqlite() !== null,
        info: sqliteInfo(head, stat.size, await exists(`${abs}-wal`), await exists(`${abs}-journal`)),
        ...base,
      };
    }
  }

  // xlsx 是 zip，前 4 KiB 含 NUL，旧逻辑会把它当成「二进制、暂不支持预览」。
  // 这里只读工作表文本（共享字符串 / 内联文字 / 数字），交给现有 CSV 表格视图。
  // 不执行宏、不读 vbaProject.bin、不碰原文件。
  if (extension === ".xlsx") {
    if (stat.size > MAX_XLSX_BYTES) {
      return { ok: true, kind: "tooLarge", limit: MAX_XLSX_BYTES, ...base };
    }
    const buffer = await fs.readFile(abs);
    // stat 与 readFile 之间文件可能长大，PDF 那一支也是这么复核的。
    if (buffer.length > MAX_XLSX_BYTES) {
      return { ok: true, kind: "tooLarge", limit: MAX_XLSX_BYTES, ...base, size: buffer.length };
    }
    const preview = xlsxToDelimited(buffer);
    if (!preview) return { ok: true, kind: "binary", ...base };
    return {
      ok: true,
      kind: "text",
      text: preview.text,
      eol: "lf",
      bom: false,
      // 工作簿只读：这份文本是从工作簿里派生出来的，不是文件字节，写回会毁掉
      // 整个 xlsx。视图据此禁用保存并把「编辑」页签从表格视图外摘掉
      // （views-src/src/lib/viewers.ts）；fm.write 那边还有第二道闸门。
      readOnly: true,
      // 截断 / 部件读不到：主进程不拼中文文案，交给视图按界面语言渲染。
      ...(preview.truncated || preview.incomplete
        ? {
            workbook: {
              ...(preview.truncated
                ? {
                    truncated: true,
                    limits: {
                      sheets: MAX_XLSX_SHEETS,
                      rows: MAX_XLSX_ROWS,
                      cols: MAX_XLSX_COLS,
                    },
                  }
                : {}),
              ...(preview.incomplete ? { incomplete: true } : {}),
            },
          }
        : {}),
      ...base,
    };
  }

  // PDF 独立于文本 / 二进制判定；损坏或加密文档由 PDF.js 给出明确提示。
  // 沿用 resolveTarget 的根包含、凭据黑名单和宿主指定外部文件的检查。
  if (extension === ".pdf") {
    if (stat.size > MAX_PDF_BYTES) {
      return { ok: true, kind: "tooLarge", limit: MAX_PDF_BYTES, ...base };
    }
    const buffer = await fs.readFile(abs);
    if (buffer.length > MAX_PDF_BYTES) {
      return { ok: true, kind: "tooLarge", limit: MAX_PDF_BYTES, ...base, size: buffer.length };
    }
    return { ok: true, kind: "pdf", mime: "application/pdf", dataUri: asDataUri("application/pdf", buffer), ...base };
  }

  // 图片与音视频返回 data URI：视图在 file:// 下拿不到项目里的文件，
  // 只能把字节随响应带过去。两类各自先做体积检查，避免读进内存再拒绝。
  const imageMime = IMAGE_MIME.get(extension);
  if (imageMime) {
    if (stat.size > MAX_IMAGE_BYTES) {
      return { ok: true, kind: "tooLarge", limit: MAX_IMAGE_BYTES, ...base };
    }
    const buffer = await fs.readFile(abs);
    return { ok: true, kind: "image", mime: imageMime, dataUri: asDataUri(imageMime, buffer), ...base };
  }

  const mediaMime = MEDIA_MIME.get(extension);
  if (mediaMime) {
    if (stat.size > MAX_MEDIA_BYTES) {
      return { ok: true, kind: "tooLarge", limit: MAX_MEDIA_BYTES, ...base };
    }
    const buffer = await fs.readFile(abs);
    return { ok: true, kind: "media", mime: mediaMime, dataUri: asDataUri(mediaMime, buffer), ...base };
  }

  // 其余扩展名一律按内容判断：超过上限 → tooLarge，含 NUL 字节 → binary。
  // zip / apk / exe 这类二进制会落到这里，视图只提示「不支持预览」。
  if (stat.size > MAX_READ_BYTES) {
    return { ok: true, kind: "tooLarge", limit: MAX_READ_BYTES, ...base };
  }

  const buffer = await fs.readFile(abs);
  if (buffer.subarray(0, 4096).includes(0)) return { ok: true, kind: "binary", ...base };

  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  const text = (bom ? buffer.subarray(3) : buffer).toString("utf8");
  const eol = text.includes("\r\n") ? "crlf" : "lf";

  return {
    ok: true,
    kind: "text",
    text: eol === "crlf" ? text.split("\r\n").join("\n") : text,
    eol,
    bom,
    ...base,
  };
}

// ── 写 ──────────────────────────────────────────────────────────────────────

async function atomicWrite(abs, serialized, mode) {
  const dir = path.dirname(abs);
  const suffix = `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = path.join(dir, `.${path.basename(abs)}.${suffix}.tmp`);

  let handle = null;
  try {
    handle = await fs.open(tmp, "w");
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;

    // rename 会替换 inode，先把原文件权限位搬到临时文件上。
    if (mode != null) await fs.chmod(tmp, mode).catch(() => {});

    // Windows 上防病毒 / 索引器可能造成瞬态 EPERM / EBUSY。
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(tmp, abs);
        return;
      } catch (error) {
        const transient =
          error?.code === "EPERM" || error?.code === "EBUSY" || error?.code === "EACCES";
        if (!transient || attempt >= 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function handleWrite(payload) {
  const { abs, rel } = await resolveTarget(payload, "write");

  // 工作簿只读的第二道闸门：视图拿到的是从 xlsx 里派生出来的表格文本，不是文件
  // 字节，写回会把整个工作簿替换成纯文本（数据全丢）。视图已经不给「编辑」页签，
  // 这里再挡一次，免得日后有人加了个入口就把文件写坏。
  if (WORKBOOK_EXT.test(path.extname(rel).toLowerCase())) {
    throw fail("READ_ONLY", "workbook preview is read-only");
  }

  const text = typeof payload?.text === "string" ? payload.text : "";
  if (Buffer.byteLength(text, "utf8") > MAX_WRITE_BYTES) {
    throw fail("TOO_LARGE", "content exceeds the 8 MiB write limit");
  }

  const stat = await fs.stat(abs).catch(() => null);
  if (stat?.isDirectory()) throw fail("INVALID_PATH", "path is a directory");

  // 乐观锁：编辑器之外的改动绝不静默覆盖。
  if (stat && typeof payload?.expectedMtimeMs === "number") {
    const mtimeChanged = Math.abs(stat.mtimeMs - payload.expectedMtimeMs) > 0.5;
    const sizeChanged =
      typeof payload?.expectedSize === "number" && stat.size !== payload.expectedSize;
    if (mtimeChanged || sizeChanged) {
      return {
        ok: false,
        code: "CONFLICT",
        message: "the file changed on disk since it was opened",
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      };
    }
  }

  let serialized = text;
  if (payload?.eol === "crlf") serialized = serialized.split("\n").join("\r\n");
  if (payload?.bom) serialized = `\uFEFF${serialized}`;

  noteSelfWrite(rel); // Windows may report parent changes before rename/audit completes.
  await atomicWrite(abs, serialized, stat?.mode ?? null);
  invalidateSearch();

  const next = await fs.stat(abs);
  await audit({
    api: "fm.write",
    path: rel,
    bytes: Buffer.byteLength(serialized, "utf8"),
    result: "ok",
  });
  // 刚落盘的内容就是「工作区相对 HEAD 的改动」：状态缓存必须立刻作废，
  // 否则树里的徽标与右侧的差异要等 2s 之后才跟上。
  invalidateGitSnapshots();
  // 监听（0.8.0）会把「临时文件 + rename」报成一次外部改动；记一笔，视图就不会
  // 因为用户自己按的 Ctrl+S 而把文档重新装载一遍（那会丢光标与滚动位置）。
  noteSelfWrite(rel);

  return { ok: true, mtimeMs: next.mtimeMs, size: next.size };
}

// ── 新建 / 重命名 / 移动 / 删除 ────────────────────────────────────────────

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function assertValidName(rawName) {
  if (typeof rawName !== "string") throw fail("INVALID_NAME", "name is required");
  const name = rawName.trim();
  if (!name || name === "." || name === "..") throw fail("INVALID_NAME", "invalid name");
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name)) throw fail("INVALID_NAME", "name contains an illegal character");
  if (name.endsWith(".")) throw fail("INVALID_NAME", "name must not end with a dot");
  if (WINDOWS_RESERVED.test(name)) throw fail("INVALID_NAME", "name is reserved by the system");
  if (name.length > 200) throw fail("INVALID_NAME", "name is too long");
  return name;
}

function entryFromStat(name, rel, stat) {
  return {
    name,
    path: rel,
    isDirectory: stat.isDirectory(),
    size: stat.isDirectory() ? undefined : stat.size,
    mtimeMs: stat.mtimeMs,
    ignored: false,
    isSymlink: false,
    outside: false,
    // 新建 / 改名 / 移动之后这一行是全新的：状态由下一次列表调用现算。
    git: null,
  };
}

async function handleCreate(payload) {
  const parent = await resolveInsideRoot(payload?.parent ?? "", { allowRoot: true });
  const name = assertValidName(payload?.name);

  const childAbs = path.join(parent.abs, name);
  const childRel = parent.rel ? `${parent.rel}/${name}` : name;
  if (isDenied(childRel, "write")) throw fail("DENIED_PATH", `refused path: ${childRel}`);
  if (await exists(childAbs)) throw fail("EXISTS", "an entry with that name already exists");

  const isDirectory = Boolean(payload?.isDirectory);
  if (isDirectory) await fs.mkdir(childAbs);
  else await fs.writeFile(childAbs, "", { flag: "wx" });
  invalidateSearch();

  await audit({ api: "fm.create", path: childRel, result: "ok" });
  invalidateGitSnapshots(); // 新文件立刻就该有「新增」徽标。
  noteSelfWrite(childRel); // 监听别把这当成「外部新建」。
  return { ok: true, entry: entryFromStat(name, childRel, await fs.stat(childAbs)) };
}

async function handleRename(payload) {
  const source = await resolveInsideRoot(payload?.path ?? "", { mode: "write" });
  const name = assertValidName(payload?.newName);

  const parentRel = path.posix.dirname(source.rel);
  const dirPrefix = parentRel === "." ? "" : parentRel;
  const nextRel = dirPrefix ? `${dirPrefix}/${name}` : name;
  if (isDenied(nextRel, "write")) throw fail("DENIED_PATH", `refused path: ${nextRel}`);

  const nextAbs = path.join(path.dirname(source.abs), name);
  if (await exists(nextAbs)) throw fail("EXISTS", "an entry with that name already exists");

  await fs.rename(source.abs, nextAbs);
  invalidateSearch();
  await audit({ api: "fm.rename", path: `${source.rel} → ${nextRel}`, result: "ok" });
  invalidateGitSnapshots();
  noteSelfWrite(source.rel);
  noteSelfWrite(nextRel);
  return { ok: true, entry: entryFromStat(name, nextRel, await fs.stat(nextAbs)) };
}

function directoryIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

async function handleMove(payload) {
  const source = await resolveInsideRoot(payload?.from ?? "", { mode: "write" });
  const target = await resolveInsideRoot(payload?.toDir ?? "", { mode: "write", allowRoot: true });
  if (source.rootPath !== target.rootPath || (payload.expectedRoot !== undefined && path.relative(source.rootPath, payload.expectedRoot) !== "")) {
    throw fail("WORKSPACE_CHANGED", "The folder changed during the drag. Please try again.");
  }

  const targetStat = await (target.isRoot ? fs.stat(target.abs) : fs.lstat(target.abs)).catch(() => null);
  if (!targetStat?.isDirectory()) throw fail("INVALID_PATH", "the destination is not a directory");
  if (source.abs === target.abs) return { ok: true, entry: null };

  // 不能把目录移进它自己的子孙。
  if (isInside(source.abs, target.abs)) {
    throw fail("INVALID_PATH", "cannot move a directory into itself");
  }

  const name = path.posix.basename(source.rel);
  const nextAbs = path.join(target.abs, name);
  const nextRel = target.rel ? `${target.rel}/${name}` : name;
  if (nextAbs === source.abs) return { ok: true, entry: null };
  if (isDenied(nextRel, "write")) throw fail("DENIED_PATH", `refused path: ${nextRel}`);
  const sourceStat = await fs.lstat(source.abs);
  const expected = payload.expectedSource;
  if (sourceStat.isSymbolicLink() || (expected && (sourceStat.isDirectory() !== expected.isDirectory ||
      (expected.isDirectory ? directoryIdentity(sourceStat) !== expected.directoryId :
        sourceStat.mtimeMs !== expected.mtimeMs || sourceStat.size !== expected.size)))) {
    throw fail("STALE_MOVE", "The source changed. Refresh the folder and try again.");
  }
  if (await exists(nextAbs)) throw fail("EXISTS", "an entry with that name already exists");
  try {
    await fs.rename(source.abs, nextAbs);
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
    // 跨卷：复制 + 删除。
    await fs.cp(source.abs, nextAbs, { recursive: true, errorOnExist: true, force: false });
    await fs.rm(source.abs, { recursive: true });
  } finally {
    invalidateSearch(); // Cross-volume moves can partially succeed.
  }

  await audit({ api: "fm.move", path: `${source.rel} → ${nextRel}`, result: "ok" });
  invalidateGitSnapshots();
  noteSelfWrite(source.rel);
  noteSelfWrite(nextRel);
  return { ok: true, entry: entryFromStat(name, nextRel, await fs.stat(nextAbs)) };
}

/**
 * 删除文件或目录。目录整体递归删除，删之前由视图弹确认框。
 *
 * 路径限制与写 / 新建 / 重命名 / 移动完全一致：resolveTarget(payload, "write")
 * 覆盖了项目内相对路径、组内绝对路径与 external 项目外路径三种形态，凭据黑名单
 * 与 node_modules 拒绝都在里面。根目录本身绝不能删——右键空白处的菜单也能走到
 * 这里，rel 为空就是根。
 */
async function handleDelete(payload) {
  if (payload?.external === true) {
    throw fail("INVALID_PATH", "external files cannot be deleted from File Manager");
  }
  const target = await resolveTarget(payload, "write");
  // 根目录本身绝不能删：右键空白处的菜单也能走到这里。
  if (!target.rel) throw fail("INVALID_PATH", "refusing to delete the project root");

  let stat;
  try {
    stat = await fs.lstat(target.abs);
  } catch {
    throw fail("NOT_FOUND", "entry does not exist");
  }

  await fs.rm(target.abs, { recursive: stat.isDirectory(), force: false }).finally(invalidateSearch);

  await audit({ api: "fm.delete", path: target.rel, result: "ok" });
  invalidateGitSnapshots();
  noteSelfWrite(target.rel);
  return { ok: true };
}

// ── 搜索（分页 + 会话游标） ─────────────────────────────────────────────────

function pruneSessions() {
  while (searchSessions.size > MAX_SEARCH_SESSIONS) {
    const oldest = [...searchSessions.entries()].sort(
      (left, right) => left[1].createdAt - right[1].createdAt,
    )[0];
    if (!oldest) return;
    searchSessions.delete(oldest[0]);
  }
}

// A single watched scope, one published snapshot and at most one builder. Keep
// directory order, not a flattened result: page breaks affect the DFS stack.
const SEARCH_INDEX_TTL = 30000;
const SEARCH_INDEX_ENTRIES = 150000;
const SEARCH_INDEX_CHARS = 8000000;
let searchIndex = null;
let searchBuilder = null;

function searchScope(root, payload) {
  return JSON.stringify([root.path, root.projectId, root.workspacePath ?? root.roots?.map(r => r.path),
    root.session ? [payload.sessionDirectory.sessionId] : null]);
}

function invalidateSearch() {
  searchIndex = searchBuilder = null;
  for (const [id, session] of searchSessions) {
    if (session.index) searchSessions.delete(id);
  }
}

function searchPathChanged(rel, eventType) {
  searchBuilder = null;
  if (!searchIndex) return;
  // Never infer a rename pair from OS notifications. A rename in a tree,
  // ambiguous path, rule change or a second dirty directory means rescan.
  const parent = rel.slice(0, Math.max(0, rel.lastIndexOf("/")));
  if (!rel || searchIndex.hasRules || !searchIndex.dirs.has(parent) ||
      (eventType !== "change" && searchIndex.dirs.size !== 1) ||
      (searchIndex.dirty !== undefined && searchIndex.dirty !== parent) ||
      IGNORE_FILE_NAMES.includes(path.posix.basename(rel).toLowerCase())) return invalidateSearch();
  searchIndex.dirty = parent;
  for (const [id, session] of searchSessions) {
    if (session.index) searchSessions.delete(id);
  }
}

function indexEntry(index, rows, name, isDirectory, relative) {
  index.chars += relative.length;
  if (++index.count > SEARCH_INDEX_ENTRIES || index.chars > SEARCH_INDEX_CHARS) return false;
  rows.push({ name, isDirectory, folded: relative.toLowerCase() });
  return true;
}

// Re-enumerate one small leaf in its native order. No rule cache is needed:
// encountering a directory or a rule file forces a normal budgeted traversal.
async function repairSearchLeaf(index, rootPath) {
  const dir = index.dirty;
  const previous = index.dirs.get(dir);
  if (previous.length > 4096 || previous.some(row => row.isDirectory)) return invalidateSearch();
  index.dirty = undefined;
  index.repairing = true;
  const abs = path.join(rootPath, dir);
  const real = await fs.realpath(abs).catch(() => null);
  if (searchIndex !== index) return;
  if (!real || path.relative(path.join(index.realRoot, dir), real)) return invalidateSearch();
  const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => null);
  if (searchIndex !== index) return;
  if (!entries || entries.length > 4096 || index.dirty !== undefined) return invalidateSearch();
  const rows = [];
  const prefix = dir ? dir.length + 1 : 0;
  index.count -= previous.length;
  for (const row of previous) index.chars -= prefix + row.name.length;
  for (const entry of entries) {
    const relative = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.name === '.git' || isDenied(relative, 'read')) continue;
    if (entry.isDirectory() || IGNORE_FILE_NAMES.includes(entry.name.toLowerCase()) ||
        !indexEntry(index, rows, entry.name, false, relative)) return invalidateSearch();
  }
  index.dirs.set(dir, rows);
  index.repairing = false;
}

function freshIndex(index) {
  const age = Date.now() - index.createdAt;
  return age >= 0 && age < SEARCH_INDEX_TTL;
}

async function handleSearch(payload) {
  const root = await currentRoot();
  if (!root) throw fail("NO_WORKSPACE", "no project is open");
  const rootPath = root.path;

  const query = String(payload?.query ?? "").trim();
  if (!query) return { ok: true, matches: [], nextCursor: null, done: true, scanned: 0 };

  const cursor = typeof payload?.cursor === "string" ? payload.cursor : null;
  const limit = Math.min(Math.max(Number(payload?.limit) || MAX_SEARCH_MATCHES, 1), 200);
  const scope = searchScope(root, payload);
  const watched = prefs.watchFiles && watchSupported && watcher?.scope === scope;
  if (!watched || (searchIndex && !freshIndex(searchIndex))) invalidateSearch();
  if (searchIndex?.dirty !== undefined && !searchIndex.repairing) await repairSearchLeaf(searchIndex, rootPath);

  let session = cursor ? searchSessions.get(cursor) : null;
  if (cursor && (!session || session.busy || session.scope !== scope || session.needle !== query.toLowerCase())) {
    throw fail("WORKSPACE_CHANGED", "Search expired. Run the search again.");
  }
  if (!session) {
    // 栈里是「目录帧」而不是目录路径：帧被完整扫完才出栈，否则命中上限时
    // 该目录剩余条目会被永久丢掉（分页会漏结果）。
    session = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      scope,
      index: searchIndex?.scope === scope && !searchIndex.repairing ? searchIndex : null,
      needle: query.toLowerCase(),
      stack: [{ dir: "", entries: null, index: 0, rules: [] }],
      scanned: 0,
    };
    searchSessions.set(session.id, session);
    pruneSessions();
    if (watched && watcher?.scope === scope && !searchIndex) {
      searchBuilder = { id: session.id, scope, createdAt: session.createdAt, dirs: new Map(), chars: 0, count: 0 };
    }
  }

  session.busy = true;
  const builder = searchBuilder?.id === session.id ? searchBuilder : null;
  const abandon = () => { if (builder === searchBuilder) searchBuilder = null; };
  const matches = [];
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  const outOfBudget = () => matches.length >= limit || Date.now() > deadline;

  while (session.stack.length > 0) {
    if (outOfBudget()) break;

    const frame = session.stack.pop();
    if (!frame.entries) {
      const absDir = frame.dir
        ? path.join(rootPath, frame.dir.split("/").join(path.sep))
        : rootPath;
      if (session.index) {
        frame.entries = session.index.dirs.get(frame.dir);
      } else try {
        // A queued directory may have become a junction since its parent was read.
        if (!session.realRoot) session.realRoot = await fs.realpath(rootPath);
        if (frame.dir && path.relative(path.join(session.realRoot, frame.dir), await fs.realpath(absDir))) {
          abandon();
          continue;
        }
        frame.entries = await fs.readdir(absDir, { withFileTypes: true });
        const local = await readIgnoreFile(rootPath, frame.dir, abandon, frame.entries);
        if (local.length) frame.rules = frame.rules.concat(local);
        if (builder && builder === searchBuilder) {
          builder.realRoot = session.realRoot;
          if (local.length) builder.hasRules = true;
          builder.dirs.set(frame.dir, []);
        }
      } catch {
        abandon();
        frame.entries = [];
      }
      frame.index = 0;
    }

    // 子目录先收集，等本帧处理完再入栈：直接在循环里 push 会让后面的
    // `pop()` 把刚压入的子帧弹掉，父帧则被反复重扫（死循环）。
    const children = [];
    while (frame.index < frame.entries.length) {
      // A hot directory has no filesystem work. Amortize the clock read, but
      // keep the exact result limit and periodically yield for very wide folders.
      if (matches.length >= limit || ((!session.index || (frame.index & 255) === 0) && Date.now() > deadline)) break;

      const dirent = frame.entries[frame.index];
      frame.index += 1;
      if (session.index && !dirent.isDirectory && !dirent.folded.includes(session.needle)) {
        session.scanned++;
        continue;
      }

      if (dirent.name === ".git") continue;
      const childRel = frame.dir ? `${frame.dir}/${dirent.name}` : dirent.name;
      const isDirectory = session.index ? dirent.isDirectory : dirent.isDirectory() && !dirent.isSymbolicLink();
      if (!session.index) {
        if (isDenied(childRel, "read")) continue;
        if (frame.rules.length && matchesRules(childRel, isDirectory, frame.rules)) continue;
        if (builder && builder === searchBuilder &&
            !indexEntry(builder, builder.dirs.get(frame.dir), dirent.name, isDirectory, childRel)) abandon();
      }

      session.scanned += 1;
      if (isDirectory) {
        children.push({ dir: childRel, entries: null, index: 0, rules: frame.rules });
      }
      if (session.index ? (!isDirectory || dirent.folded.includes(session.needle)) : childRel.toLowerCase().includes(session.needle)) {
        matches.push({ name: dirent.name, path: childRel, isDirectory });
      }
    }

    // 未扫完则原样回栈，下次续扫；扫完才释放目录列表。
    if (frame.index < frame.entries.length) session.stack.push(frame);
    else frame.entries = null;

    for (const child of children) session.stack.push(child);
  }

  const current = await currentRoot();
  if (!current || searchScope(current, payload) !== scope || searchSessions.get(session.id) !== session) {
    abandon();
    throw fail("WORKSPACE_CHANGED", "The search folder changed.");
  }
  session.busy = false;
  const done = session.stack.length === 0;
  if (done) {
    searchSessions.delete(session.id);
    if (builder && builder === searchBuilder) {
      if (freshIndex(builder) && watcher?.scope === scope) searchIndex = builder;
      searchBuilder = null;
    }
  }

  return {
    ok: true,
    matches,
    nextCursor: done ? null : session.id,
    done,
    scanned: session.scanned,
  };
}

// ── SQLite（只读浏览 + 查询） ───────────────────────────────────────────────
//
// 用 Node 内置的 node:sqlite。宿主是 Electron 43 / Node 24，模块存在（实测），
// 零依赖规则不破——和用 node:fs 同级。
//
// 为什么不像图片那样把字节搬给视图：.db 动辄几十上百 MB，只能留在主进程里查，
// 每次只把一页行发给视图。这是本插件唯一能打开「大文件」的预览类型。
//
// 只读是三层钉住的：
//   ① 打开时 { readOnly: true }
//   ② 打开后立刻 PRAGMA query_only = 1（实测：DROP / INSERT 都被 SQLite 拒绝，
//      报 "attempt to write a readonly database"）
//   ③ 语句白名单：只放行 SELECT / WITH / VALUES / EXPLAIN 与只读 PRAGMA，且必须是
//      单条语句——node:sqlite 的 prepare 对多语句是**放行**的（实测 "select 1; select 2"
//      只执行第一条、不报错），所以多语句必须自己拦。

const SQLITE_EXT = /\.(?:db|db3|sqlite|sqlite3)$/i;
const SQLITE_MAGIC = "SQLite format 3\u0000";
const SQLITE_MAX_ROWS = 5000;
const SQLITE_MAX_CELL = 4096;
const SQLITE_MAX_SQL = 20000;
const SQLITE_MAX_OFFSET = 100000;
const SQLITE_HANDLE_LIMIT = 2;
const SQLITE_IDLE_MS = 60000;
const ROWID = "rowid";

/** 只放行这些只读 PRAGMA；写性的（journal_mode 带值、writable_schema 等）不进白名单。 */
const READ_ONLY_PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
  "database_list",
  "page_count",
  "page_size",
  "freelist_count",
  "encoding",
  "schema_version",
  "user_version",
  "compile_options",
  "collation_list",
]);

/** 这些词在 SQLite 里都是保留字，只能以关键字出现（列名同名必须加引号，而引号段会被跳过），
 *  所以扫到就是真的写语句，不会误伤。 */
const WRITE_VERBS = new Set([
  "insert",
  "update",
  "delete",
  "replace",
  "drop",
  "alter",
  "create",
  "attach",
  "detach",
  "vacuum",
  "reindex",
  "analyze",
  "begin",
  "commit",
  "rollback",
  "savepoint",
  "release",
]);

/**
 * 拆出语句结构：首个关键字、出现的全部关键字、以及是不是多语句。
 * 引号段（'…' / "…" / `…` / […]）与注释整段跳过——不然 SQL 里的分号和关键字会把判定带偏。
 */
function analyzeSql(sql) {
  const keywords = [];
  const length = sql.length;
  let index = 0;
  let multiple = false;

  while (index < length) {
    const char = sql[index];

    if (char === "-" && sql[index + 1] === "-") {
      while (index < length && sql[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && sql[index + 1] === "*") {
      index += 2;
      while (index < length && !(sql[index] === "*" && sql[index + 1] === "/")) index += 1;
      index += 2;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      index += 1;
      while (index < length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === "[") {
      while (index < length && sql[index] !== "]") index += 1;
      index += 1;
      continue;
    }
    if (char === ";") {
      index += 1;
      // 分号后面还有非空白内容 → 多语句
      if (sql.slice(index).replace(/[\s;]/g, "").length > 0) multiple = true;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index;
      while (end < length && /[A-Za-z0-9_$]/.test(sql[end])) end += 1;
      keywords.push(sql.slice(index, end).toLowerCase());
      index = end;
      continue;
    }
    index += 1;
  }

  return { head: keywords[0] ?? "", keywords, multiple };
}

function assertReadOnlySql(sql) {
  if (!sql.trim()) throw fail("SQLITE_SQL_EMPTY", "the query is empty");
  if (sql.length > SQLITE_MAX_SQL) throw fail("SQLITE_SQL_TOO_LONG", "the query is too long");

  const { head, keywords, multiple } = analyzeSql(sql);
  if (multiple) throw fail("SQLITE_SQL_MULTIPLE", "only a single statement is allowed");
  if (!head) throw fail("SQLITE_SQL_EMPTY", "the query is empty");

  if (head === "select" || head === "values" || head === "explain") return;

  if (head === "with") {
    // WITH 可以给 INSERT/UPDATE/DELETE 当前缀，得再看一遍整句有没有写动词
    if (keywords.some((word) => WRITE_VERBS.has(word))) {
      throw fail("SQLITE_SQL_NOT_READ_ONLY", "only read-only statements are allowed");
    }
    return;
  }

  if (head === "pragma") {
    const name = keywords[1] ?? "";
    if (!READ_ONLY_PRAGMAS.has(name)) {
      throw fail("SQLITE_SQL_NOT_READ_ONLY", `pragma ${name || "?"} is not on the read-only list`);
    }
    return;
  }

  throw fail("SQLITE_SQL_NOT_READ_ONLY", "only select / with / values / explain are allowed");
}

/** 标识符加引号。名字一律来自我们自己读出的 schema，仍然转义一次——不给自己留例外。 */
function quoteIdent(name) {
  return `"${String(name).split('"').join('""')}"`;
}

let sqliteModule;
function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    sqliteModule = require("node:sqlite");
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

/** rel 路径 → { db, mtimeMs, size, usedAt }；按 mtime + 体积判断句柄是否还新鲜。 */
const sqliteHandles = new Map();

function closeSqliteHandle(rel) {
  const entry = sqliteHandles.get(rel);
  if (!entry) return;
  sqliteHandles.delete(rel);
  try {
    entry.db.close();
  } catch {
    /* 关不上就算了，进程退出时会一并释放 */
  }
}

function pruneSqliteHandles() {
  while (sqliteHandles.size > SQLITE_HANDLE_LIMIT) {
    const oldest = [...sqliteHandles.entries()].sort(
      (left, right) => left[1].usedAt - right[1].usedAt,
    )[0];
    if (!oldest) return;
    closeSqliteHandle(oldest[0]);
  }
}

/** 读文件头（默认 100 字节）——只读这么点，所以 .db 再大也能秒开。 */
async function readHead(abs, bytes = 100) {
  let handle = null;
  try {
    handle = await fs.open(abs, "r");
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

const isSqliteFile = (head) =>
  head.length >= 16 && head.subarray(0, 16).toString("latin1") === SQLITE_MAGIC;

/** 100 字节头部 → 概览。页大小在偏移 16（大端 u16，值 1 表示 65536）。 */
function sqliteInfo(head, size, hasWal, hasJournal) {
  const u16 = (offset) => head.readUInt16BE(offset);
  const u32 = (offset) => head.readUInt32BE(offset);
  const encoding = u32(56);

  return {
    size,
    pageSize: head.length >= 18 ? (u16(16) === 1 ? 65536 : u16(16)) : 0,
    pageCount: head.length >= 32 ? u32(28) : 0,
    encoding: encoding === 2 ? "utf-16le" : encoding === 3 ? "utf-16be" : "utf-8",
    journalMode: head.length >= 19 && head[18] === 2 ? "wal" : "rollback",
    schemaVersion: head.length >= 44 ? u32(40) : 0,
    libraryVersion: head.length >= 100 ? u32(96) : 0,
    hasWal,
    hasJournal,
  };
}

async function sqliteFileInfo(abs, rel, stat) {
  const head = await readHead(abs, 100);
  if (!isSqliteFile(head)) return null;
  const hasWal = await exists(`${abs}-wal`);
  const hasJournal = await exists(`${abs}-journal`);
  return sqliteInfo(head, stat.size, hasWal, hasJournal);
}

/** 拿到（必要时打开）一个只读句柄。文件在外部被改过就重开，免得看到旧结构。 */
async function sqliteHandle(relPath) {
  const { abs, rel } = await resolveInsideRoot(relPath, { mode: "read" });

  const stat = await fs.stat(abs).catch(() => null);
  if (!stat) throw fail("NOT_FOUND", "file not found");
  if (stat.isDirectory()) throw fail("INVALID_PATH", "path is a directory");

  const head = await readHead(abs, 100);
  if (!isSqliteFile(head)) throw fail("NOT_SQLITE", "this file is not a SQLite database");

  const sqlite = loadSqlite();
  if (!sqlite) throw fail("SQLITE_UNAVAILABLE", "this runtime does not provide node:sqlite");

  // 闲置太久就松手：插件进程不该一直攥着别的程序的数据库文件
  const now = Date.now();
  for (const [key, entry] of [...sqliteHandles.entries()]) {
    if (now - entry.usedAt > SQLITE_IDLE_MS) closeSqliteHandle(key);
  }

  const cached = sqliteHandles.get(abs);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    cached.usedAt = Date.now();
    return { db: cached.db, rel, abs, stat };
  }
  if (cached) closeSqliteHandle(abs);

  const db = new sqlite.DatabaseSync(abs, { readOnly: true });
  try {
    db.exec("pragma query_only = 1");
    // SQLite 是懒打开：文件头合法但内容损坏时，直到第一次查询才报错。
    // 这里先踹一脚，让失败在 open 阶段就暴露出来。
    db.prepare("select count(*) as n from sqlite_master").get();
  } catch (error) {
    try {
      db.close();
    } catch {
      /* 打不开的句柄只能丢弃 */
    }
    if (error?.code === "ERR_SQLITE_ERROR") {
      throw fail("SQLITE_BROKEN", `SQLite could not read this file: ${error.message}`);
    }
    throw error;
  }

  sqliteHandles.set(abs, { db, mtimeMs: stat.mtimeMs, size: stat.size, usedAt: Date.now() });
  pruneSqliteHandles();
  return { db, rel, abs, stat };
}

function sqliteColumns(db, objectName) {
  const quoted = quoteIdent(objectName);
  let info;
  try {
    info = db.prepare(`pragma table_info(${quoted})`).all();
  } catch {
    return [];
  }
  return info.map((row) => ({
    name: String(row.name ?? ""),
    type: String(row.type ?? ""),
    pk: Number(row.pk ?? 0) > 0,
    notNull: Number(row.notnull ?? 0) > 0,
  }));
}

/** 客户端取到的一律是字符串或 null（null 才是 SQL 的 NULL，空字符串是真的空串）。 */
function formatCell(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    return value.length > SQLITE_MAX_CELL ? `${value.slice(0, SQLITE_MAX_CELL)}…` : value;
  }
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Uint8Array) return `[blob ${value.length} B]`;
  return String(value);
}

/** 用 iterate 只取需要的行——同步 API 没有中断接口，唯一能做的就是把取的行数掐死。 */
function takeRows(statement, limit) {
  const rows = [];
  let truncated = false;
  for (const row of statement.iterate()) {
    if (rows.length >= limit) {
      truncated = true;
      break;
    }
    rows.push(row.map(formatCell));
  }
  return { rows, truncated };
}

function statementColumns(statement) {
  try {
    const info = statement.columns() ?? [];
    return info.map((column) => ({
      name: String(column.name ?? ""),
      type: String(column.type ?? ""),
      pk: false,
      notNull: false,
    }));
  } catch {
    return [];
  }
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

async function handleSqliteOpen(payload) {
  const { db, rel, abs, stat } = await sqliteHandle(payload?.path ?? "");

  const rows = db
    .prepare("select type, name, tbl_name, sql from sqlite_master order by type, name")
    .all();

  const objects = rows.map((row) => ({
    type: String(row.type ?? ""),
    name: String(row.name ?? ""),
    tableName: String(row.tbl_name ?? ""),
    sql: typeof row.sql === "string" ? row.sql : null,
  }));

  return {
    ok: true,
    path: rel,
    info: sqliteInfo(
      await readHead(abs, 100),
      stat.size,
      await exists(`${abs}-wal`),
      await exists(`${abs}-journal`),
    ),
    objects,
  };
}

async function handleSqliteRows(payload) {
  const { db, rel } = await sqliteHandle(payload?.path ?? "");

  const requested = typeof payload?.object === "string" ? payload.object : "";
  const objects = db
    .prepare("select type, name from sqlite_master where type in ('table','view')")
    .all();
  // 对象名绝不直接进 SQL：先在 schema 清单里核对，再拼引号
  const target = objects.find((row) => String(row.name) === requested);
  if (!target) throw fail("SQLITE_NO_SUCH_OBJECT", `no such table or view: ${requested}`);

  const name = String(target.name);
  const columns = sqliteColumns(db, name);
  const known = new Set(columns.map((column) => column.name));

  let orderBy = typeof payload?.orderBy === "string" ? payload.orderBy : "";
  if (orderBy && orderBy !== ROWID && !known.has(orderBy)) orderBy = "";
  const direction = payload?.direction === "desc" ? "DESC" : "ASC";

  const pageSize = clampInt(payload?.pageSize, 1, SQLITE_MAX_ROWS, 1000);
  const page = clampInt(payload?.page, 1, 1e6, 1);
  const offset = (page - 1) * pageSize;
  if (offset > SQLITE_MAX_OFFSET) {
    throw fail("SQLITE_OFFSET_LIMIT", "this page is beyond the browsing limit");
  }

  const order = orderBy
    ? ` ORDER BY (${quoteIdent(orderBy)} IS NULL), ${quoteIdent(orderBy)} ${direction}`
    : "";
  const limit = pageSize + 1; // 多取一行，用来判断还有没有下一页

  let statement;
  let withRowid = true;
  try {
    statement = db.prepare(
      `SELECT ${ROWID}, * FROM ${quoteIdent(name)}${order} LIMIT ${limit} OFFSET ${offset}`,
    );
  } catch {
    // 视图或 WITHOUT ROWID 表没有 rowid，退回普通取数
    withRowid = false;
    statement = db.prepare(`SELECT * FROM ${quoteIdent(name)}${order} LIMIT ${limit} OFFSET ${offset}`);
  }
  statement.setReturnArrays(true);

  const { rows } = takeRows(statement, limit);
  const hasMore = rows.length > pageSize;

  let estimate = null;
  if (String(target.type) === "table") {
    try {
      const row = db.prepare(`SELECT max(rowid) AS m FROM ${quoteIdent(name)}`).get();
      estimate = typeof row?.m === "number" ? row.m : null;
    } catch {
      estimate = null;
    }
  }

  const resultColumns = withRowid
    ? [{ name: ROWID, type: "INTEGER", pk: true, notNull: true }, ...columns]
    : columns;

  return {
    ok: true,
    path: rel,
    object: name,
    kind: String(target.type),
    columns: resultColumns,
    rows: rows.slice(0, pageSize),
    page,
    pageSize,
    hasMore,
    estimate,
    hasRowid: withRowid,
  };
}

async function handleSqliteQuery(payload) {
  const { db, rel } = await sqliteHandle(payload?.path ?? "");

  const sql = typeof payload?.sql === "string" ? payload.sql.trim() : "";
  assertReadOnlySql(sql);

  const limit = clampInt(payload?.limit, 1, SQLITE_MAX_ROWS, 500);
  const started = Date.now();

  let statement;
  try {
    statement = db.prepare(sql);
  } catch (error) {
    throw fail("SQLITE_SQL_ERROR", String(error?.message ?? error));
  }

  statement.setReturnArrays(true);
  const columns = statementColumns(statement);

  let rows = [];
  let truncated = false;
  try {
    ({ rows, truncated } = takeRows(statement, limit));
  } catch (error) {
    throw fail("SQLITE_SQL_ERROR", String(error?.message ?? error));
  }

  return {
    ok: true,
    path: rel,
    columns,
    rows,
    truncated,
    elapsedMs: Date.now() - started,
  };
}

// ── 偏好 ────────────────────────────────────────────────────────────────────

function sanitizePrefs(partial) {
  const next = { ...prefs };
  if (partial && typeof partial === "object") {
    if (typeof partial.splitRatio === "number" && Number.isFinite(partial.splitRatio)) {
      next.splitRatio = Math.min(Math.max(partial.splitRatio, 0.15), 0.7);
    }
    if (typeof partial.sidebarWidth === "number" && Number.isFinite(partial.sidebarWidth)) {
      next.sidebarWidth = Math.round(Math.max(220, Math.min(520, partial.sidebarWidth)));
    }
    if (partial.sidebarPosition === "left" || partial.sidebarPosition === "right") {
      next.sidebarPosition = partial.sidebarPosition;
    }
    if (typeof partial.treeCollapsed === "boolean") next.treeCollapsed = partial.treeCollapsed;
    if (typeof partial.showIgnored === "boolean") next.showIgnored = partial.showIgnored;
    if (typeof partial.watchFiles === "boolean") next.watchFiles = partial.watchFiles;
    if (typeof partial.mdPreview === "boolean") next.mdPreview = partial.mdPreview;
    if (typeof partial.csvTable === "boolean") next.csvTable = partial.csvTable;
    if (typeof partial.wrapLines === "boolean") next.wrapLines = partial.wrapLines;
    if (typeof partial.previewTabs === 'boolean') next.previewTabs = partial.previewTabs;
    if (typeof partial.jsonTree === "boolean") next.jsonTree = partial.jsonTree;
    // 表格每页行数：夹到 100–5000 并对齐到 100。视图的下拉框只提供几档固定值，
    // 这里不跟着枚举走（main.js 不该知道视图的选项表），夹紧就够了。
    if (typeof partial.tablePageSize === "number" && Number.isFinite(partial.tablePageSize)) {
      const rounded = Math.round(partial.tablePageSize / 100) * 100;
      next.tablePageSize = Math.min(Math.max(rounded, 100), 5000);
    }
    // 项目组里「当前在看哪个 folder root」的记忆：projectKey → 绝对路径。
    // 只收字符串值（不做真值转换）、只收绝对路径，并保持有界（LRU，见上）。
    // 值是不是「宿主当前给的某个 root」不在这里判——那是推导基点时的事
    // （selectedRootOf），这里只保证形状。
    if (
      partial.projectRoots &&
      typeof partial.projectRoots === "object" &&
      !Array.isArray(partial.projectRoots)
    ) {
      for (const [key, value] of Object.entries(partial.projectRoots)) {
        if (!key || typeof value !== "string" || !isAbsolutePath(value)) continue;
        next.projectRoots = rememberProjectRoot(next.projectRoots, key, path.resolve(value));
      }
    }
  }
  return next;
}

let settingsQueue = Promise.resolve();

function handlePrefsSet(payload) {
  const result = settingsQueue.then(() => persistPrefs(payload));
  settingsQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function persistPrefs(payload) {
  const partial = payload?.partial;
  // 只有动了 root 记忆才需要知道当前项目是谁（并顺手丢掉按相对路径缓存的
  // 搜索会话与 SQLite 句柄——两个 root 下的同名相对路径不是同一个文件）。
  const touchesRoots = Boolean(partial && typeof partial === "object" && "projectRoots" in partial);
  let key = null;
  let workspacePath = null;
  let previous;
  if (touchesRoots) {
    const workspace = await pi.workspace.get().catch(() => null);
    workspacePath = workspace?.path ? projectPrimaryRoot(workspace).path : null;
    if (payload.workspacePath !== undefined &&
        (typeof workspacePath !== "string" || typeof payload.workspacePath !== "string" || !samePath(payload.workspacePath, workspacePath))) {
      throw fail('WORKSPACE_CHANGED', 'The workspace changed before the folder selection was saved.');
    }
    key = workspacePath ? projectKeyOf(workspace) : null;
    if (key) previous = (prefs.projectRoots ?? {})[key];
  }

  const next = sanitizePrefs(partial);
  await pi.plugin.setSettings({ fmPrefs: next });
  if (prefs.watchFiles !== next.watchFiles) invalidateSearch();
  prefs = next;

  const rootSwitched = Boolean(key && (prefs.projectRoots ?? {})[key] !== previous);
  if (rootSwitched) {
    dropRootScopedCaches();
    invalidateGitSnapshots();
  }

  if (rootSwitched) notifyHistoryContextCard(workspacePath);
  return { ok: true, prefs };
}

async function handleHello(workspace) {
  // The project identity is separate from the browse root selected in preferences.
  const root = await projectGroup(workspace);
  return {
    ok: true,
    root,
    limits: {
      maxReadBytes: MAX_READ_BYTES,
      maxWriteBytes: MAX_WRITE_BYTES,
      maxListEntries: LIST_PAGE_SIZE,
    },
    ignoreFiles: IGNORE_FILE_NAMES,
    // 这个运行时能不能监听：不能的话视图把「自动刷新」开关显示成不可用，
    // 而不是让用户开了却永远没反应。
    watch: { available: !isRemoteWorkspace(root) && watchSupported && fsWatchFn() !== null },
    // Older hosts may load this plugin before the built-in Browser action API exists.
    capabilities: { openHtmlInBrowser: !isRemoteWorkspace(root) && typeof pi.fs?.openInBrowser === "function" },
    prefs,
  };
}

/**
 * 预览里的链接交给系统浏览器（issue #2）。
 *
 * 视图是沙箱页，既不能导航也不能调起系统程序；宿主给了 `pi.shell.openExternal`，
 * 它会自己按 `shell.openExternal` 权限校验、只放行 http(s)/mailto 并写审计日志。
 * 这里再拦一次协议是纵深防御（视图递上来的东西一律当作不可信输入），失败按
 * rpc 的 Failure 形态回给视图，由视图降级成「把地址告诉用户」的提示。
 */
const SAFE_LINK = /^(?:https?:|mailto:)/i;

async function handleLinkOpen(payload) {
  const url = typeof payload?.url === "string" ? payload.url.trim() : "";
  if (!url) throw fail("INVALID_ARGUMENT", "no url");
  if (!SAFE_LINK.test(url)) throw fail("INVALID_ARGUMENT", "only http(s) and mailto links are opened");
  if (typeof pi?.shell?.openExternal !== "function") {
    throw fail("UNSUPPORTED", "this host cannot open external links");
  }
  try {
    await pi.shell.openExternal(url);
  } catch (error) {
    // 宿主拒绝（未授权 / 协议不收）与宿主缺这条 API 都只是「打不开」，不是内部错误。
    throw fail(typeof error?.code === "string" ? error.code : "UNSUPPORTED", String(error?.message ?? error));
  }
  return { ok: true };
}

// ── 通道路由 ────────────────────────────────────────────────────────────────

const CHANNELS = {
  "fm.list": handleList,
  "fm.listGit": handleListGit,
  "fm.read": handleRead,
  "fm.write": handleWrite,
  "fm.create": handleCreate,
  "fm.rename": handleRename,
  "fm.move": handleMove,
  "fm.delete": handleDelete,
  "fm.search": handleSearch,
  "fm.sqlite.open": handleSqliteOpen,
  "fm.sqlite.rows": handleSqliteRows,
  "fm.sqlite.query": handleSqliteQuery,
  ...require("./git-sync").createGitSync({ gitContext, gitBusy, invalidateGitSnapshots, onHistoryChanged: notifyHistoryContextCard, isDenied, audit }),
  ...require("./git-history").createGitHistory({ gitContext, panelCommand, gitFileAllowed, mapConcurrent, fail, onRegisterInvalidator: (fn) => historyInvalidators.push(fn) }),
  "fm.git.batch": require("./git-batch").createGitBatch({ gitContext, panelState, panelCommand, gitFileAllowed, gitCheckIndexPath, gitBusy, staleGit, invalidateGitSnapshots, audit, fail }),
  "fm.git.diff": handleGitDiff,
  "fm.git.changes": handleGitChanges,
  "fm.git.panelDiff": payload => handleGitAction("diff", payload),
  "fm.git.stage": payload => handleGitAction("stage", payload),
  "fm.git.unstage": payload => handleGitAction("unstage", payload),
  "fm.git.commit": payload => handleGitAction("commit", payload),
  "fm.watch": handleWatch,
  // 编辑器探测与「通过…打开」（0.9.0）。前者一天只真的探一次（落盘缓存，多开共享），
  // 后者只认探测结果里的 id，视图指定不了可执行文件。
  "fm.editors": handleEditors,
  "fm.openWith": handleOpenWith,
  // 链接：预览里的 http(s)/mailto 交给宿主开在系统浏览器（issue #2）。
  "fm.link.open": handleLinkOpen,
};

async function onPanelInvoke(channel, payload) {
  try {
    if (channel === 'fm.prefs.set') return await handlePrefsSet(payload);
    const workspace = await pi.workspace.get();
    if (channel === "fm.hello" || channel === "fm.prefs.get") return await handleHello(workspace);
    if (channel === "fm.workspace") return { ok: true, root: await projectGroup(workspace) };
    const handler = CHANNELS[channel];
    if (!handler) return { ok: false, code: "UNSUPPORTED", message: `unknown channel: ${channel}` };
    if (payload?.sessionDirectory !== undefined) {
      const group = await projectGroup(workspace);
      const directory = group?.sessionDirectory;
      if (!directory || directory.sessionId !== payload.sessionDirectory?.sessionId ||
          typeof directory.path !== "string" || typeof payload.sessionDirectory?.path !== "string" ||
          !samePath(directory.path, payload.sessionDirectory.path) ||
          (payload.workspacePath !== undefined &&
            (typeof payload.workspacePath !== "string" || !samePath(payload.workspacePath, group.path))) ||
          (payload.expectedRoot !== undefined &&
            (typeof payload.expectedRoot !== "string" || !samePath(payload.expectedRoot, directory.path)))) {
        throw fail("WORKSPACE_CHANGED", "The active session directory changed.");
      }
      if (channel.startsWith("fm.git.")) throw staleGit();
      return await requestRoot.run({ path: directory.path, name: path.basename(directory.path), session: true,
        projectId: workspace?.projectId, workspacePath: workspace?.path }, () => handler(payload));
    }
    if (payload?.workspacePath !== undefined &&
        (typeof workspace?.path !== "string" || typeof payload.workspacePath !== "string" ||
          !samePath(payload.workspacePath, projectPrimaryRoot(workspace).path))) {
      throw fail("WORKSPACE_CHANGED", "The workspace changed while the file was loading");
    }
    if (isRemoteWorkspace(workspace) && channel !== "fm.link.open") {
      return await invokeRemote(pi, workspace, channel, payload ?? {}, { isDenied });
    }
    if (payload?.expectedRoot !== undefined) {
      const selected = workspace?.path && selectedRootOf(workspace);
      if (!selected || typeof payload.expectedRoot !== 'string' || !samePath(selected.path, payload.expectedRoot)) {
        if (channel.startsWith('fm.git.')) throw staleGit();
        throw fail('WORKSPACE_CHANGED', 'The selected folder changed.');
      }
      return await requestRoot.run(rootPayload(workspace, selected), () => handler(payload));
    }
    return await handler(payload ?? {});
  } catch (error) {
    return toFailure(error);
  }
}

// ── 会话上下文卡片：提交历史（ui.contextCards） ──────────────────────────────
//
// 宿主右上角的会话上下文卡片只渲染数据行：这里交出当前分支最近的提交，点「全部」
// 或某一行时，用 pi.ui.revealView 把文件管理器打开到「源代码管理 → 历史」。
// 读与历史页同一条 fm.git.history 路径，因此根内包含、仓库形态与分支检查完全一致；
// 不是本地普通仓库、分离 HEAD 或读失败时整组不出现（返回 []），不额外报错。

const HISTORY_CARD = "history";
const HISTORY_CARD_ROWS = 10;
/** 视图位置：源代码管理的历史页。不是文件路径，见 views-src/src/lib/hostOpen.ts。 */
const GIT_HISTORY_LOCATION = "pi-file-manager:git/history";
const CARD_TITLE_BYTES = 256;
const CARD_DETAIL_BYTES = 1024;
let historyReveals = 0;

/** 卡片文本：单行、去控制字符、按 UTF-8 字节截断（宿主会拒绝越界的整组）。 */
function cardText(value, maxBytes) {
  const chars = Array.from(String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim());
  let bytes = 0;
  let end = 0;
  for (; end < chars.length; end++) {
    bytes += Buffer.byteLength(chars[end]);
    if (bytes > maxBytes) break;
  }
  return chars.slice(0, end).join("");
}

function cardDate(value, locale) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  try {
    return date.toLocaleDateString(locale || "en", { dateStyle: "medium" });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** Notify the host session context card when commits or the selected root change. */
function notifyHistoryContextCard(targetPath) {
  if (typeof pi?.ui?.refreshContextCard !== "function" || typeof pi?.session?.getActive !== "function") return;
  void Promise.all([
    Promise.resolve(pi.session.getActive()),
    typeof pi?.workspace?.get === "function" ? Promise.resolve(pi.workspace.get()).catch(() => null) : Promise.resolve(null),
  ])
    .then(([active, ws]) => {
      const sessionId = typeof active?.sessionId === "string" ? active.sessionId : "";
      if (!sessionId) return;
      if (typeof targetPath === "string" && targetPath) {
        const activePath = typeof active?.projectPath === "string" && active.projectPath ? active.projectPath : "";
        const matchesActive = activePath && (samePath(activePath, targetPath) || isInside(activePath, targetPath));
        const matchesWorkspaceRoot =
          ws?.path &&
          (!activePath || samePath(ws.path, activePath)) &&
          rootsOf(ws).some((entry) => samePath(entry.path, targetPath) || isInside(entry.path, targetPath));
        if ((activePath || ws?.path) && !matchesActive && !matchesWorkspaceRoot) return;
      }
      return pi.ui.refreshContextCard(HISTORY_CARD, sessionId);
    })
    .catch(() => {});
}

async function onContextCardItems(input, options) {
  if (input?.id !== HISTORY_CARD) return [];
  const signal = options?.signal;
  if (signal?.aborted) return [];
  const ws = await pi.workspace.get();
  // 卡片属于一个会话：工作区已经跟着另一个会话走了，就不拿它的历史冒充。
  if (signal?.aborted || !ws?.path || isRemoteWorkspace(ws) || (ws.sessionId && ws.sessionId !== input.sessionId)) return [];
  const root = selectedRootOf(ws);
  if (!root?.path) return [];
  let history;
  try {
    history = await CHANNELS["fm.git.history"]({
      workspacePath: projectPrimaryRoot(ws).path,
      projectId: ws.projectId,
      rootPath: root.path,
      limit: HISTORY_CARD_ROWS,
      signal,
    });
  } catch (error) {
    // 插件自己的 Git 状态（非仓库、链接工作树、分离 HEAD、超限、取消）只是「没有这一组」。
    if (typeof error?.code === "string" && error.code.startsWith("GIT_")) return [];
    if (error?.code === "WORKSPACE_CHANGED") return [];
    throw error;
  }
  return history.commits.slice(0, HISTORY_CARD_ROWS).map((commit) => ({
    id: commit.oid,
    title: cardText(commit.subject, CARD_TITLE_BYTES) || commit.oid.slice(0, 7),
    detail: cardText([commit.oid.slice(0, 7), commit.author, cardDate(commit.date, input.locale)].filter(Boolean).join(" · "), CARD_DETAIL_BYTES),
    onSelect: "openCommit",
  }));
}

/** 历史页的位置；每次请求都带新的 request，重复点击也会再次投递。 */
function historyLocation(commit) {
  const query = new URLSearchParams({ request: `${Date.now().toString(36)}.${++historyReveals}` });
  if (commit) query.set("commit", commit);
  return `${GIT_HISTORY_LOCATION}?${query}`;
}

async function onContextCardAction(input) {
  if (input?.id !== HISTORY_CARD) return;
  const commit = input.action === "openCommit" && typeof input.itemId === "string" && gitOid(input.itemId) ? input.itemId : null;
  if (input.action !== "openHistory" && !commit) return;
  await pi.ui.revealView({ viewId: "manager", sessionId: input.sessionId, location: historyLocation(commit) });
}

// ── 生命周期 ────────────────────────────────────────────────────────────────

async function onLoad() {
  try {
    dataPath = await pi.plugin.getDataPath();
  } catch {
    dataPath = null;
  }
  try {
    const settings = await pi.plugin.getSettings();
    prefs = sanitizePrefs(settings?.fmPrefs ?? {});
  } catch {
    /* 保持默认 */
  }
}

async function onUnload() {
  gitViewEpoch = undefined;
  for (const cursor of listSessions.keys()) releaseListing(cursor);
  for (const id of listingTickets.keys()) releaseTicket(id);
  searchSessions.clear();
  for (const key of [...sqliteHandles.keys()]) closeSqliteHandle(key);
  invalidateGitSnapshots();
  // 监听必须随插件一起走：漏关就是一只挂在别人项目上的眼睛（而且是 persistent 的）。
  stopWatching();
  // 编辑器探测的内存缓存跟着插件走；落盘的 editors.json 留着（今天之内别的实例还能用）。
  editorCache = null;
  editorProbe = null;
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  onContextCardItems,
  onContextCardAction,
  // 纯解析函数：verify-git.mjs 直接拿它们单测（porcelain / numstat / unified
  // diff 的形态很容易在 git 升级时悄悄变一次，解析必须能被断言）。
  internals: {
    parsePorcelainV1,
    classifyRecord,
    parseNumstat,
    parseUnifiedDiff,
    untrackedDiff,
    rollupByChildDirectory,
    GIT_STATUS_RANK,
    GIT_TIMEOUT_MS,
    GIT_SNAPSHOT_TTL_MS,
    MAX_DIFF_LINES,
    MAX_UNTRACKED_DIFF_BYTES,
    // 监听（0.8.0）的纯判定：噪声过滤与自己写入的抑制，verify-watch.mjs 直接断言。
    isWatchIgnored,
    isSelfWrite,
    noteSelfWrite,
    WATCH_DEBOUNCE_MS,
    SELF_WRITE_SUPPRESS_MS,
    WATCH_HISTORY_LIMIT,
    // 编辑器探测（0.9.0）：输出形态与缓存判定都是纯函数，verify-editors.mjs 直接断言
    // （注册表 / shell 命令行 / PATH 候选名这几种文本解析错了，菜单里就会多出一个
    // 点了没反应的编辑器，甚至漏掉机器上真实存在的那个）。
    parseAppPathsRegistry,
    parseStartMenuRegistry,
    executableFromCommand,
    pathLookupOrder,
    todayStamp,
    lookupRegistryKey,
    editorCandidates,
    detectEditors,
    EDITOR_CACHE_FILE,
  },
};
