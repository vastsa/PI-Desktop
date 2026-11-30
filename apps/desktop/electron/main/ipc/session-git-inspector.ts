import { ErrorCodes, IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

/** The shell may select a commit/file from the session checkout. No Git
 * executable, workspace root, arbitrary revision expression or flags cross IPC. */
export function registerSessionGitInspector(registrar: IpcRegistrar, getHost: () => HostProcess | null) {
  const invalid = () => Object.assign(new Error("Invalid session Git history request"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  const oid = (v: unknown): v is string => typeof v === "string" && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(v);
  for (const [channel, method] of [
    [IPC.invoke.sessionGitHistory, "worktree.sessionHistory"],
    [IPC.invoke.sessionGitCommit, "worktree.sessionCommit"],
    [IPC.invoke.sessionGitDiff, "worktree.sessionDiff"],
  ] as const) {
    registrar.handleWithEvent(channel, async (event, input: unknown) => {
      registrar.assertMainWindowSender(event);
      if (event.senderFrame !== event.sender.mainFrame) throw Object.assign(new Error("Main frame required"), { errorCode: ErrorCodes.PERMISSION_DENIED });
      if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
      const { sessionId, head, hash, path, offset } = input as Record<string, unknown>;
      const local = typeof sessionId === "string" && sessionId.trim();
      if (!local || local.length > 256 || /^(?:remote|native-pi|remote-project):/.test(local) || !oid(head)) throw invalid();
      if (offset !== undefined && (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 0xffffffff)) throw invalid();
      const args: Record<string, unknown> = { sessionId: local, head };
      if (method === "worktree.sessionHistory") {
        if (offset === undefined) throw invalid();
        args.offset = offset;
      } else {
        if (!oid(hash)) throw invalid();
        args.hash = hash;
        if (method === "worktree.sessionDiff") {
          if (typeof path !== "string" || !path || path.length > 4096 || /[\\\0]/.test(path) || /^[A-Za-z]:/.test(path) ||
            path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) throw invalid();
          args.path = path;
        }
      }
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      const result = await host.call(method, args);
      if (!result || getHost() !== host) throw new Error("Session Git history is no longer available");
      return result;
    });
  }
}
