import { existsSync } from "node:fs";
import { join } from "node:path";
import { builtinModeDefinition } from "@pi-desktop/agent-runtime";
import { ErrorCodes, type SessionSummary } from "@pi-desktop/shared";
import {
  AgentSidecar as RuntimeAgentSidecar,
  type StderrHandler,
} from "@pi-desktop/host-runtime";
import { redactValue } from "./logger";
import { getModuleDirectory } from "./module-path";
import { createModeCatalogService, modeDefinitionsDir } from "./runtime/mode-catalog";
import { modeEnablement } from "./runtime/mode-enablement";
import { toSidecarModeDefinition } from "./runtime/mode-sidecar-definition";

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
  readonly #invalidSessionRuntimes = new Map<string, Promise<void> | "retry">();

  constructor(onStderr?: StderrHandler) {
    const dir = modeDefinitionsDir();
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
      assertModeEnabled: modeEnablement(dir).assertEnabled,
      resolvePlanEntryDefinition: async (sessionId, host) => {
        // Resolve the official Plan directly; unrelated catalog entries and
        // settings caches cannot affect this invocation.
        const catalog = createModeCatalogService({ dir, composedBuiltins: true });
        const definition = await catalog.definition("plan");
        if (!definition?.composition) return definition && toSidecarModeDefinition(definition);
        // This desktop's paired workspaces use the legacy protocol; consult
        // the owning Host rather than accepting a workspace hint from a tool.
        const { session } = await host.call<{ session: Pick<SessionSummary, "remoteWorkspace"> | null }>("session.getMetadata", { id: sessionId });
        if (!session) return undefined;
        return session.remoteWorkspace ? builtinModeDefinition("plan") : definition;
      },
    });
  }

  async invalidateSessionRuntime(sessionId: string): Promise<void> {
    this.clearProjectInstructionRoot(sessionId);
    this.clearVendorAuthBindings(sessionId);
    await this.#resetSession(sessionId);
  }

  #resetSession(sessionId: string): Promise<void> {
    const pending = this.#invalidSessionRuntimes.get(sessionId);
    if (pending && pending !== "retry") return pending;
    // Publish one in-flight reset before calling the transport. A failed
    // acknowledgement leaves this session isolated until a later retry.
    const reset = Promise.resolve().then(async () => {
      try {
        const result = await super.call<{ ok: boolean }>("agent.disposeSession", { sessionId });
        if (result?.ok !== true) throw new Error("Session runtime disposal was not acknowledged");
        this.#invalidSessionRuntimes.delete(sessionId);
      } catch (error) {
        this.#invalidSessionRuntimes.set(sessionId, "retry");
        throw error;
      }
    });
    this.#invalidSessionRuntimes.set(sessionId, reset);
    return reset;
  }

  override async call<T = unknown>(method: string, params?: unknown, timeoutOverride?: number): Promise<T> {
    // Keep teardown and cancellation available. All other session calls,
    // including extension commands, must wait for confirmed invalidation.
    if (method === "agent.disposeSession" || method === "agent.invalidateCacheWarming" ||
        method === "agent.abort" || method === "agent.stop" || method === "agent.stopSubagents" ||
        !params || typeof params !== "object" || !("sessionId" in params) || typeof params.sessionId !== "string") {
      return super.call<T>(method, params, timeoutOverride);
    }
    const sessionId = params.sessionId;
    while (this.#invalidSessionRuntimes.has(sessionId)) {
      try {
        await this.#resetSession(sessionId);
      } catch {
        throw Object.assign(new Error("Session runtime could not be reset."), {
          errorCode: ErrorCodes.AGENT_UNAVAILABLE,
        });
      }
    }
    return super.call<T>(method, params, timeoutOverride);
  }
}
