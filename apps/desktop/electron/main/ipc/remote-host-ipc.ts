/**
 * Renderer IPC for paired RACP-WS Hosts (another PI-Desktop or a headless
 * `aiuo-host`).
 *
 * The renderer never sees a device token: pairing over the Noise channel (or
 * loopback), encrypted storage in `<dataDir>/remote-hosts.json`, and every live
 * RACP-WS connection stay inside Electron main.
 */
import {
  ErrorCodes,
  IPC,
  type RemoteHostPairRequest,
  type RemoteHostPairResult,
  type RemoteHostRemoveRequest,
  type RemoteHostSummary,
  type RemoteHostUpdateRequest,
  type RemoteHostUpdateResult,
} from "@pi-desktop/shared";
import { parsePairingUri } from "@pi-desktop/racp-client";
import { app } from "electron";
import {
  getActiveRemoteHostsBoot,
  noiseMetadataOf,
  type RemoteHostsBoot,
} from "../bootstrap/remote-hosts";
import { pairDirectHost } from "../remote/direct-pairing";
import { exchangePairingToken } from "../remote/racp-remote-host-client";
import type { IpcRegistrar } from "./types";
import { registerRemoteSessionIpc } from "./remote-session-ipc.js";

export type RegisterRemoteHostIpcOptions = {
  registrar: IpcRegistrar;
  getRemoteHostsBoot?: () => RemoteHostsBoot | null;
  clientInfo?: { name: string; version: string };
  log?: (level: "info" | "warn" | "error", message: string, data?: unknown) => void;
};

function requireBoot(boot: RemoteHostsBoot | null): RemoteHostsBoot {
  if (!boot) {
    throw Object.assign(new Error("remote hosts are not ready yet"), {
      errorCode: ErrorCodes.AGENT_UNAVAILABLE,
    });
  }
  return boot;
}

function trim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function invalid(message: string, field?: string): Error {
  return Object.assign(new Error(message), {
    errorCode: ErrorCodes.INVALID_ARGUMENT,
    ...(field ? { field } : {}),
  });
}

function synthesizeHostKey(url: string, label: string): string {
  let hostname = "host";
  try {
    hostname = new URL(url).hostname || hostname;
  } catch {
    /* keep the fallback */
  }
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return slug ? `${hostname}-${slug}` : hostname;
}

/** Extract an `aiuo://pair#...` code even when pasted with surrounding text. */
function extractPairingCode(text: string): ReturnType<typeof parsePairingUri> {
  const match = /aiuo:\/\/pair#[A-Za-z0-9_-]+/.exec(text);
  return match ? parsePairingUri(match[0]) : null;
}

export function registerRemoteHostIpc(options: RegisterRemoteHostIpcOptions): void {
  const { registrar } = options;
  const getRemoteHostsBoot = options.getRemoteHostsBoot ?? getActiveRemoteHostsBoot;
  const clientInfo =
    options.clientInfo ?? { name: app.getName(), version: app.getVersion() };
  const log = options.log ?? (() => undefined);
  registerRemoteSessionIpc(registrar, () => requireBoot(getRemoteHostsBoot()));

  registrar.handle(
    IPC.invoke.remoteHostList,
    async (): Promise<{ hosts: RemoteHostSummary[] }> => {
      const boot = requireBoot(getRemoteHostsBoot());
      return { hosts: await boot.list() };
    },
  );

  registrar.handle(
    IPC.invoke.remoteHostPair,
    async (request: RemoteHostPairRequest): Promise<RemoteHostPairResult> => {
      const boot = requireBoot(getRemoteHostsBoot());
      const url = trim(request?.url);
      const pairingToken = trim(request?.pairingToken);
      const requestedLabel = trim(request?.label);
      const requestedKey = trim(request?.hostKey);
      if (requestedKey.includes(":")) {
        throw invalid("hostKey must not contain ':'", "hostKey");
      }

      const code = extractPairingCode(url);
      if (code) {
        const existing = (await boot.registry.list()).find((entry) => {
          try { return noiseMetadataOf(entry)?.hostId === code.hostId; }
          catch { return false; }
        });
        const label = requestedLabel || existing?.label || "desktop";
        const record = await pairDirectHost(code, { label, clientInfo });
        const hostKey = requestedKey || existing?.hostKey || synthesizeHostKey(record.url, label);
        return { host: await boot.addHost({ ...record, hostKey }) };
      }

      if (!url || !pairingToken) {
        throw invalid("pairing code or url and pairingToken are required");
      }
      const label = requestedLabel || "desktop";
      const hostKey = requestedKey || synthesizeHostKey(url, label);

      const { deviceToken, deviceId } = await exchangePairingToken({
        url,
        pairingToken,
        label,
        clientInfo,
        log: (level, message, data) => log(level, message, data),
      });

      const summary = await boot.addHost({
        hostKey,
        label,
        url,
        deviceToken,
        metadata: {
          transport: "direct",
          endpoints: [url],
          ...(deviceId ? { deviceId } : {}),
        },
      });
      return { host: summary };
    },
  );

  registrar.handle(
    IPC.invoke.remoteHostUpdate,
    async (request: RemoteHostUpdateRequest): Promise<RemoteHostUpdateResult> => {
      const boot = requireBoot(getRemoteHostsBoot());
      const hostKey = trim(request?.hostKey);
      if (!hostKey || hostKey.includes(":")) {
        throw invalid("hostKey is required", "hostKey");
      }
      const label = request?.label === undefined ? undefined : trim(request.label);
      const endpoint = request?.endpoint === undefined ? undefined : trim(request.endpoint);
      if (label === undefined && endpoint === undefined) {
        throw invalid("label or endpoint is required");
      }
      const host = await boot.updateHost({
        hostKey,
        ...(label !== undefined ? { label } : {}),
        ...(endpoint !== undefined ? { endpoint } : {}),
      });
      return { host };
    },
  );

  registrar.handle(
    IPC.invoke.remoteHostRemove,
    async (request: RemoteHostRemoveRequest): Promise<{ ok: true }> => {
      const boot = requireBoot(getRemoteHostsBoot());
      const hostKey = trim(request?.hostKey);
      if (!hostKey) {
        throw invalid("hostKey is required", "hostKey");
      }
      await boot.removeHost(hostKey);
      return { ok: true };
    },
  );
}
