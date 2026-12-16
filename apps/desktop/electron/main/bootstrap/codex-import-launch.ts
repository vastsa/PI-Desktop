import { normalize } from "node:path";
import { IPC } from "@pi-desktop/shared";
import { stripWinLongPrefix } from "../path-utils";
import {
  handleCodexImportArguments,
  hasCodexImportArgument,
  type CodexImportCommandRequest,
} from "../importers/codex-import-command";

type Invoke = (channel: string, args?: readonly unknown[]) => Promise<unknown>;
type Candidate = {
  source: string;
  externalId: string;
  projectPath: string | null;
  archived?: boolean;
};
type Entry = { source?: string; externalId?: string; sessionId?: string; status: string; code?: string };
type Result = { imported: number; skipped: number; failed: number; entries: Entry[] };
type OnImported = (sessionIds: string[]) => void;

let dispatch: ((argv: readonly string[]) => void) | undefined;
const queued: Array<readonly string[]> = [];

export function queueCodexImportLaunch(argv: readonly string[]): boolean {
  if (!hasCodexImportArgument(argv)) return false;
  if (dispatch) dispatch(argv);
  else queued.push(argv);
  return true;
}

function pathKey(value: string) {
  const clean = stripWinLongPrefix(normalize(value)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

async function runCommand(request: CodexImportCommandRequest, invoke: Invoke, onImported: OnImported) {
  const scan = await invoke(IPC.invoke.sessionImportScan) as {
    sessions: Candidate[]; truncated?: Record<string, number>;
  };
  const ids = new Set(request.chatIds ?? []);
  const project = request.projectPath ? pathKey(request.projectPath) : null;
  const sessions = scan.sessions.filter((candidate) =>
    candidate.source === "codex" &&
    (request.includeArchived || !candidate.archived) &&
    (!project || (candidate.projectPath && pathKey(candidate.projectPath) === project)) &&
    (!ids.size || ids.has(candidate.externalId)));
  if (request.operation === "list") return { ...scan, sessions };

  const available = new Set(sessions.map(({ externalId }) => externalId));
  const invalid = [...ids].filter((id) => !available.has(id)).map((externalId) => ({
    source: "codex", externalId, status: "failed", code: "INVALID_SELECTION",
  }));
  const selection = sessions.map(({ source, externalId }) => ({
    source, externalId,
    ...(request.targetProjectPath ? { targetProjectPath: request.targetProjectPath } : {}),
  }));
  const result = await invoke(IPC.invoke.sessionImportRun, [selection]) as Result;
  const sessionIds = result.entries.flatMap((entry) =>
    entry.status !== "failed" && entry.sessionId ? [entry.sessionId] : []);
  if (sessionIds.length) onImported(sessionIds);
  return { ...result, failed: result.failed + invalid.length, entries: [...result.entries, ...invalid] };
}

export function startCodexImportCommands(tempDir: string, invoke: Invoke, onImported: OnImported): void {
  let pending = Promise.resolve();
  dispatch = (argv) => {
    pending = pending.then(async () => {
      await handleCodexImportArguments(argv, tempDir, (request) => runCommand(request, invoke, onImported));
    }).catch(() => undefined);
  };
  for (const argv of queued.splice(0)) dispatch(argv);
}
