/**
 * Batch import handlers for third-party AI-tool skills and MCP servers.
 *
 * `*Scan` handlers wrap the on-disk scanners in the `importers/` directory and
 * translate their failures into a `sources[]` row so the panel never receives a
 * rejected promise. `*Run` handlers replay each candidate through the host RPC
 * one at a time and bucket the results into `imported / skipped / failed`, so a
 * single bad entry does not abort the batch.
 *
 * `runSkillImport` and `runMcpImport` are exported so the unit test can drive
 * them against a stub host without booting a real sidecar.
 */
import { IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import {
  scanExternalMcp,
  type McpCandidate,
  type McpScanResult,
  type McpSourceKind,
} from "../importers/agent-mcp-scan";
import {
  scanExternalSkills,
  type SkillCandidate,
  type SkillScanResult,
  type SkillSourceKind,
} from "../importers/agent-skill-scan";
import type { IpcRegistrar } from "./types";

export type HostCall = <T = unknown>(method: string, params?: unknown) => Promise<T>;

export type AgentImportIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  sendToRenderer: (channel: string, payload?: unknown) => void;
  refreshUserMcp?: (projectPath?: string | null) => Promise<unknown>;
  invalidateCacheWarming?: () => Promise<void>;
  currentWorkspacePath?: () => string | null;
  scanMcp?: typeof scanExternalMcp;
};

export interface SkillImportRunItem {
  source: SkillSourceKind;
  sourcePath: string;
  shape: "file" | "dir";
  rootDir?: string;
  id: string;
  name: string;
  description?: string;
}

export interface SkillImportRunPayload {
  level: "global" | "project";
  projectPath?: string;
  mode?: "copy" | "link";
  items: SkillImportRunItem[];
}

export interface SkillImportRunResult {
  imported: Array<{ item: SkillImportRunItem; skill: unknown }>;
  skipped: Array<{ item: SkillImportRunItem; reason: string }>;
  failed: Array<{ item: SkillImportRunItem; error: string }>;
}

export interface McpImportRunItem {
  source: McpSourceKind;
  sourcePath: string;
  id: string;
  rawKey: string;
  label?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface McpImportRunPayload {
  /** Defaults to global for existing callers. */
  level?: "global" | "project";
  projectPath?: string;
  items: McpImportRunItem[];
}

export interface McpImportRunResult {
  imported: Array<{ item: McpImportRunItem; server: unknown }>;
  skipped: Array<{ item: McpImportRunItem; reason: string }>;
  failed: Array<{ item: McpImportRunItem; error: string }>;
}

/** True when a host error message is the "same name/id already imported" case. */
function isExistsError(message: string): boolean {
  return /already exists/i.test(message);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

/**
 * Replay each skill candidate through `skills.import`. One failure never stops
 * the batch; anything that reads like "already at this level" is skipped, and
 * every other RPC error is captured with its message.
 */
export async function runSkillImport(
  hostCall: HostCall,
  payload: SkillImportRunPayload,
): Promise<SkillImportRunResult> {
  if (payload.projectPath?.trim().startsWith("remote-project:")) {
    throw new Error("Remote project skills are read-only");
  }
  const mode = payload.mode ?? "copy";
  const level = payload.level;
  const projectPath = payload.projectPath;
  const result: SkillImportRunResult = {
    imported: [],
    skipped: [],
    failed: [],
  };
  for (const item of payload.items) {
    // Directory shape: `rootDir` is the folder that contains SKILL.md, and the
    // scanner leaves it filled. Fall back to the source path only when it is
    // missing so a partly-formed candidate still reports through the failed
    // bucket rather than silently pointing at the SKILL.md file itself.
    const path = item.shape === "dir" ? item.rootDir ?? item.sourcePath : item.sourcePath;
    const params: Record<string, unknown> = {
      path,
      id: item.id,
      name: item.name,
      level,
      mode,
      shape: item.shape,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(projectPath !== undefined ? { projectPath } : {}),
    };
    try {
      const res = await hostCall<{ skill: unknown }>("skills.import", params);
      result.imported.push({ item, skill: res?.skill });
    } catch (error) {
      const message = describeError(error);
      if (isExistsError(message)) {
        result.skipped.push({ item, reason: "exists" });
      } else {
        result.failed.push({ item, error: message });
      }
    }
  }
  return result;
}

/**
 * Assemble each MCP candidate into an `mcp.upsert` server payload. `disabled`
 * is stripped from the payload — host-core's `McpConfig` does not accept it —
 * and applied separately through `mcp.setEnabled` after a successful import so
 * the runtime never briefly starts a server the user asked to keep off.
 */
export async function runMcpImport(
  hostCall: HostCall,
  payload: McpImportRunPayload,
  invalidateCacheWarming?: () => Promise<void>,
): Promise<McpImportRunResult> {
  const level = payload.level ?? "global";
  const projectPath = level === "project" ? payload.projectPath : undefined;
  const result: McpImportRunResult = {
    imported: [],
    skipped: [],
    failed: [],
  };
  for (const item of payload.items) {
    const server: Record<string, unknown> = {
      id: item.id,
      level,
      ...(projectPath ? { projectPath } : {}),
      transport: item.transport,
      ...(item.label !== undefined ? { label: item.label } : {}),
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.command !== undefined ? { command: item.command } : {}),
      ...(item.args !== undefined ? { args: item.args } : {}),
      ...(item.env !== undefined ? { env: item.env } : {}),
      ...(item.url !== undefined ? { url: item.url } : {}),
      ...(item.headers !== undefined ? { headers: item.headers } : {}),
    };
    try {
      const res = await hostCall<{ server: unknown }>("mcp.upsert", { server });
      await invalidateCacheWarming?.();
      if (item.disabled === true) {
        try {
          await hostCall("mcp.setEnabled", {
            id: item.id,
            level,
            ...(projectPath ? { projectPath } : {}),
            enabled: false,
          });
          await invalidateCacheWarming?.();
        } catch (error) {
          // Turning off failed after the server was written; report it as a
          // failure so the user is not left with an enabled server they did
          // not want, even though the write itself succeeded.
          result.failed.push({ item, error: describeError(error) });
          continue;
        }
      }
      result.imported.push({ item, server: res?.server });
    } catch (error) {
      const message = describeError(error);
      if (isExistsError(message)) {
        result.skipped.push({ item, reason: "exists" });
      } else {
        result.failed.push({ item, error: message });
      }
    }
  }
  return result;
}

/**
 * A synthetic `sources[]` row for a scan whose top-level call threw. The panel
 * knows how to render one; a rejected IPC promise it has nowhere to display.
 *
 * `kind: "error"` sits outside the scanners' own unions on purpose — no real
 * source ever emits it — so the row is distinguishable from a normal source
 * that happened to be missing on disk.
 */
type ScanErrorReport = {
  candidates: [];
  sources: [{ kind: "error"; path: string; exists: false; error: string; count: 0 }];
};

function scanErrorReport(error: unknown): ScanErrorReport {
  return {
    candidates: [],
    sources: [
      {
        kind: "error",
        path: "",
        exists: false,
        error: describeError(error),
        count: 0,
      },
    ],
  };
}

export function mcpCandidateCacheKey(
  candidate: Pick<McpCandidate, "source" | "id" | "sourcePath">,
): string {
  return `${candidate.source}\n${candidate.id}\n${candidate.sourcePath}`;
}

function sanitizePublicMcpUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.host) return undefined;
    // Expose only scheme + host across IPC; omit userinfo, path tokens,
    // query parameters, and fragments so secrets never reach the renderer.
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

/**
 * Strip secret-bearing fields (`env`, `headers`, `args`, URL credentials/paths/
 * queries) before returning MCP scan candidates across IPC to the renderer.
 * Full resolved configs stay in Electron main and are hydrated on `mcpImportRun`.
 */
export function publicMcpCandidate(candidate: McpCandidate): McpCandidate {
  return {
    source: candidate.source,
    sourcePath: candidate.sourcePath,
    id: candidate.id,
    rawKey: candidate.rawKey,
    ...(candidate.label !== undefined ? { label: candidate.label } : {}),
    ...(candidate.description !== undefined ? { description: candidate.description } : {}),
    transport: candidate.transport,
    ...(candidate.command !== undefined ? { command: candidate.command } : {}),
    ...(candidate.url !== undefined ? { url: sanitizePublicMcpUrl(candidate.url) } : {}),
    ...(candidate.disabled !== undefined ? { disabled: candidate.disabled } : {}),
    warnings: [...candidate.warnings],
  };
}

function publicMcpImportItem(item: McpImportRunItem): McpImportRunItem {
  return {
    source: item.source,
    sourcePath: item.sourcePath,
    id: item.id,
    rawKey: item.rawKey,
    ...(item.label !== undefined ? { label: item.label } : {}),
    ...(item.description !== undefined ? { description: item.description } : {}),
    transport: item.transport,
    ...(item.command !== undefined ? { command: item.command } : {}),
    ...(item.url !== undefined ? { url: sanitizePublicMcpUrl(item.url) } : {}),
    ...(item.disabled !== undefined ? { disabled: item.disabled } : {}),
  };
}

/** Register the four `*importScan` / `*importRun` handlers. */
export function registerAgentImportIpc({
  registrar,
  getHost,
  sendToRenderer,
  refreshUserMcp,
  invalidateCacheWarming,
  currentWorkspacePath,
  scanMcp = scanExternalMcp,
}: AgentImportIpcDependencies): void {
  let scannedMcpCandidates = new Map<string, McpCandidate>();

  registrar.handle(
    IPC.invoke.skillImportScan,
    async ({ projectPath }: { projectPath?: string } = {}) => {
      try {
        if (projectPath?.trim().startsWith("remote-project:")) {
          throw new Error("Remote project skills are read-only");
        }
        return await scanExternalSkills({ projectPath });
      } catch (error) {
        return scanErrorReport(error);
      }
    },
  );

  registrar.handle(IPC.invoke.skillImportRun, async (payload: SkillImportRunPayload) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const hostCall: HostCall = (method, params) => host.call(method, params);
    const result = await runSkillImport(hostCall, payload);
    if (result.imported.length) {
      sendToRenderer(IPC.event.pluginChanged, { reason: "skill" });
    }
    return result;
  });

  registrar.handle(
    IPC.invoke.mcpImportScan,
    async ({ projectPath }: { projectPath?: string } = {}) => {
      try {
        const scanned = await scanMcp({ projectPath });
        scannedMcpCandidates = new Map(
          scanned.candidates.map((cand) => [mcpCandidateCacheKey(cand), cand]),
        );
        return {
          candidates: scanned.candidates.map(publicMcpCandidate),
          sources: scanned.sources,
        };
      } catch (error) {
        scannedMcpCandidates = new Map();
        return scanErrorReport(error);
      }
    },
  );

  registrar.handle(IPC.invoke.mcpImportRun, async (payload: McpImportRunPayload) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const hostCall: HostCall = (method, params) => host.call(method, params);

    const hydratedItems: McpImportRunItem[] = [];
    const rejected: McpImportRunResult["failed"] = [];
    for (const item of payload.items ?? []) {
      const cached = scannedMcpCandidates.get(mcpCandidateCacheKey(item));
      if (!cached) {
        rejected.push({
          item: publicMcpImportItem(item),
          error: "candidate was not returned by the latest scan",
        });
        continue;
      }
      hydratedItems.push({
        source: cached.source,
        sourcePath: cached.sourcePath,
        id: cached.id,
        rawKey: cached.rawKey,
        label: cached.label,
        description: cached.description,
        transport: cached.transport,
        command: cached.command,
        args: cached.args,
        env: cached.env,
        url: cached.url,
        headers: cached.headers,
        disabled: cached.disabled,
      });
    }

    const runResult = await runMcpImport(
      hostCall,
      { ...payload, items: hydratedItems },
      invalidateCacheWarming,
    );
    const result: McpImportRunResult = {
      imported: runResult.imported.map((entry) => ({
        ...entry,
        item: publicMcpImportItem(entry.item),
      })),
      skipped: runResult.skipped.map((entry) => ({
        ...entry,
        item: publicMcpImportItem(entry.item),
      })),
      failed: [
        ...rejected,
        ...runResult.failed.map((entry) => ({
          ...entry,
          item: publicMcpImportItem(entry.item),
        })),
      ],
    };
    if (result.imported.length) {
      if (refreshUserMcp && currentWorkspacePath) {
        await refreshUserMcp(currentWorkspacePath()).catch(() => undefined);
      }
      sendToRenderer(IPC.event.pluginChanged, { reason: "mcp" });
    }
    return result;
  });
}

export type { McpCandidate, McpScanResult, SkillCandidate, SkillScanResult };
