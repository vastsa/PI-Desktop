import { existsSync } from "node:fs";
import { join } from "node:path";
import { ErrorCodes } from "@pi-desktop/shared";
import {
  AgentSidecar as RuntimeAgentSidecar,
  type StderrHandler,
} from "@pi-desktop/host-runtime";
import { redactValue } from "./logger";
import { getModuleDirectory } from "./module-path";
import { modeDefinitionsDir } from "./runtime/mode-catalog";
import { modeEnablement } from "./runtime/mode-enablement";

export type {
  LocalToolHandler,
  LocalToolResult,
  ProjectInstructionResolver,
  SidecarNotificationHandler,
  TrustedExtensionSidecarBridge,
  VendorAuthResolver,
} from "@pi-desktop/host-runtime";

function resolveSidecarEntry(): string {
  const candidates = [
    join(process.resourcesPath || "", "agent-runtime/sidecar.js"),
    join(
      getModuleDirectory(import.meta.url),
      "../../../agent-runtime/dist/sidecar.js",
    ),
    join(
      getModuleDirectory(import.meta.url),
      "../../../../packages/agent-runtime/dist/sidecar.js",
    ),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return join(
    getModuleDirectory(import.meta.url),
    "../../../../packages/agent-runtime/dist/sidecar.js",
  );
}

function fallbackStderrLogger(text: string): void {
  console.error(
    `[agent/runtime] ${JSON.stringify({
      ts: new Date().toISOString(),
      level: "info",
      channel: "agent",
      category: "runtime",
      event: "child.process.stderr",
      message: "child process stderr",
      data: { output: redactValue(text.trimEnd()) },
    })}`,
  );
}

/**
 * The desktop's agent sidecar: the shared stdio transport from
 * `@pi-desktop/host-runtime`, launched the only way Electron can run Node
 * code out of process — its own executable with `ELECTRON_RUN_AS_NODE` — on
 * the sidecar bundle this build ships.
 */
export class AgentSidecar extends RuntimeAgentSidecar {
  readonly #invalidSessionRuntimes = new Map<string, "disposing" | "retry">();

  constructor(onStderr?: StderrHandler) {
    super({
      launch: {
        command: process.execPath,
        // Keep the OS trust store available to the sidecar. On macOS the
        // Electron 43 build applies `--use-system-ca` by replacing the
        // bundled roots instead of adding them (its keychain enumeration
        // misses public anchors like GlobalSign Root CA - R3, issue #1187),
        // so there the sidecar merges bundled + system + extra CAs itself
        // (agent-runtime system-ca) and this launcher omits the flag. On
        // Windows and Linux the flag behaves as documented and stays.
        // Never bypass TLS verification.
        args: [
          "--max-old-space-size=2048",
          ...(process.platform === "darwin" ? [] : ["--use-system-ca"]),
          resolveSidecarEntry(),
        ],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
      onStderr: onStderr ?? fallbackStderrLogger,
      assertModeEnabled: modeEnablement(modeDefinitionsDir()).assertEnabled,
    });
  }

  async invalidateSessionRuntime(sessionId: string): Promise<void> {
    this.#invalidSessionRuntimes.set(sessionId, "retry");
    this.clearProjectInstructionRoot(sessionId);
    this.clearVendorAuthBindings(sessionId);
    await this.#resetSession(sessionId);
  }

  async #resetSession(sessionId: string): Promise<void> {
    if (this.#invalidSessionRuntimes.get(sessionId) !== "disposing") {
      this.#invalidSessionRuntimes.set(sessionId, "disposing");
      try {
        const result = await super.call<{ ok: boolean }>("agent.disposeSession", { sessionId });
        if (result?.ok === true) {
          this.#invalidSessionRuntimes.delete(sessionId);
          return;
        }
      } finally {
        if (this.#invalidSessionRuntimes.has(sessionId)) this.#invalidSessionRuntimes.set(sessionId, "retry");
      }
    }
    throw new Error("Session runtime disposal was not acknowledged");
  }

  override async call<T = unknown>(method: string, params?: unknown): Promise<T> {
    // Gate every RPC that can reuse an idle runtime, including non-IPC callers.
    if (
      (method === "agent.prompt" || method === "agent.compact" || method === "agent.executeApprovedPlan") &&
      params !== null && typeof params === "object" && "sessionId" in params &&
      typeof params.sessionId === "string" && this.#invalidSessionRuntimes.has(params.sessionId)
    ) {
      try {
        await this.#resetSession(params.sessionId);
      } catch {
        throw Object.assign(new Error("Session runtime could not be reset."), {
          errorCode: ErrorCodes.AGENT_UNAVAILABLE,
        });
      }
    }
    return super.call<T>(method, params);
  }
}
