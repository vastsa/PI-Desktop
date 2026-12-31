/**
 * Read-only session context for the LAN WebUI context card: checkout branch,
 * files this session changed and the live checklist. Every value is a bounded
 * display projection; native paths and snapshot ids never cross to the browser.
 * Each host read fails independently, so a partial card still renders.
 */
import type {
  LanContextFile,
  LanContextTodo,
  LanContextTodoStatus,
  LanSessionContext,
} from "@pi-desktop/shared";

export type ContextHost = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

const MAX_TEXT = 500;
const MAX_ROOT = 80;
const MAX_BRANCH = 120;
const MAX_TODOS = 200;
const TODO_STATUSES = new Set<LanContextTodoStatus>(["pending", "in_progress", "completed", "cancelled"]);

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Display-only path: an absolute or escaping path keeps only its file name. */
function contextPath(raw: string): string {
  const posix = raw.replaceAll("\\", "/");
  // `C:..\secret` is drive-relative, not a workspace path; only its name is safe.
  const driveRelative = /^[a-z]:(?!\/)/i.test(posix);
  let outside = driveRelative || posix.startsWith("/") || /^[a-z]:\//i.test(posix);
  let depth = 0;
  for (const segment of posix.split("/")) {
    if (segment === "..") {
      if (--depth < 0) outside = true;
    } else if (segment && segment !== ".") {
      depth += 1;
    }
  }
  const last = posix.split("/").filter(Boolean).at(-1);
  const label = outside
    ? `.../${last && !/^\.+$/.test(last) ? last : "file"}`
    : posix.replace(/^\.\//, "");
  return clip(label, MAX_TEXT);
}

/** Provenance labels are names ("workspace"); never forward a native path. */
function contextRoot(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const posix = raw.trim().replaceAll("\\", "/");
  if (!posix) return undefined;
  // Roots arrive as labels, but legacy or damaged rows may carry a path in
  // any shape (`a/b`, `../secret`, `C:..\secret`). Only a safe last name leaves.
  const segments = posix.replace(/^[a-z]:/i, "").split("/").filter((segment) => segment && segment !== ".");
  const name = segments.at(-1) ?? "";
  return name && !/^\.+$/.test(name) ? clip(name, MAX_ROOT) : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function contextGit(raw: unknown): { branch: string | null; detached: boolean } {
  if (!raw || typeof raw !== "object") return { branch: null, detached: false };
  const record = raw as { branch?: unknown; head?: unknown };
  const branch = typeof record.branch === "string" && record.branch.trim()
    ? clip(record.branch.trim().replace(/\s+/g, " "), MAX_BRANCH)
    : null;
  const head = typeof record.head === "string" && record.head.trim().length > 0;
  return { branch, detached: branch === null && head };
}

function contextFiles(raw: unknown): { total: number; files: LanContextFile[] } {
  const record = (raw ?? {}) as { total?: unknown; files?: unknown };
  const files: LanContextFile[] = [];
  for (const entry of Array.isArray(record.files) ? record.files : []) {
    const row = (entry ?? {}) as Record<string, unknown>;
    if (typeof row.path !== "string" || !row.path.trim()) continue;
    const root = contextRoot(row.root);
    files.push({
      path: contextPath(row.path.trim()),
      ...(root ? { root } : {}),
      additions: count(row.additions),
      deletions: count(row.deletions),
    });
  }
  return { total: Math.max(count(record.total), files.length), files };
}

function contextTodos(raw: unknown): LanSessionContext["todos"] {
  const record = (raw ?? {}) as { revision?: unknown; todos?: unknown };
  if (count(record.revision) === 0 || !Array.isArray(record.todos)) return null;
  const items: LanContextTodo[] = [];
  for (const entry of record.todos) {
    if (items.length >= MAX_TODOS) break;
    const row = (entry ?? {}) as Record<string, unknown>;
    if (typeof row.content !== "string" || !row.content.trim()) continue;
    const status = typeof row.status === "string" && TODO_STATUSES.has(row.status as LanContextTodoStatus)
      ? (row.status as LanContextTodoStatus)
      : "pending";
    items.push({ content: clip(row.content.trim(), MAX_TEXT), status });
  }
  if (!items.length) return null;
  const done = items.filter((item) => item.status === "completed").length;
  const cancelled = items.filter((item) => item.status === "cancelled").length;
  return { items, done, total: Math.max(0, items.length - cancelled) };
}

/** A session that never wrote a checklist answers NOT_FOUND; that is not a failure. */
function missingChecklist(reason: unknown): boolean {
  if (!reason || typeof reason !== "object") return false;
  const record = reason as { errorCode?: unknown; code?: unknown };
  return record.errorCode === "NOT_FOUND" || record.code === "NOT_FOUND";
}

export async function readLanSessionContext(host: ContextHost, sessionId: string): Promise<LanSessionContext> {
  const [git, files, todos] = await Promise.allSettled([
    host.call<unknown>("worktree.sessionContext", { sessionId }),
    host.call<unknown>("review.sessionFiles", { sessionId }),
    host.call<unknown>("todos.get", { sessionId }),
  ]);
  const branch = git.status === "fulfilled" ? contextGit(git.value) : { branch: null, detached: false };
  const changes = files.status === "fulfilled" ? contextFiles(files.value) : { total: 0, files: [] };
  const checklist = todos.status === "fulfilled" ? contextTodos(todos.value) : null;
  const failed = git.status === "rejected" || files.status === "rejected" ||
    (todos.status === "rejected" && !missingChecklist(todos.reason));
  return {
    branch: branch.branch,
    detached: branch.detached,
    changes,
    todos: checklist,
    ...(failed ? { failed: true } : {}),
  };
}
