import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { DEVICE_ACCESS_LEVELS, RACP_ROLES, mayApprove, normalizePublicUrl, type LanDevice, type RacpRole } from "@pi-desktop/shared";
import type { PasswordVerifier } from "./public-auth";

/** One outstanding app pairing; only the hash of its single-use token is kept. */
export type AppPairing = { uri: string; tokenHash: string; expiresAt: number };

export const MAX_DEVICES = 16;
export const LABEL_MAX = 60;

export type LanBinding = { address: string; port: number };
export type LanPairedDevice = LanDevice & { tokenHash: string; expiresAt: number };
export type LanSavedState = {
  enabled: boolean;
  binding: LanBinding | null;
  devices: readonly LanPairedDevice[];
};

const emptyState: LanSavedState = { enabled: false, binding: null, devices: [] };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

function parseBinding(value: unknown): LanBinding | null {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.address !== "string" || !isIPv4(value.address)
    || !isSafeInteger(value.port) || value.port < 1 || value.port > 65_535) {
    throw new Error("Invalid saved LAN WebUI binding");
  }
  return { address: value.address, port: value.port };
}

export const isRoles = (value: unknown): value is RacpRole[] =>
  Array.isArray(value) && value.length > 0 && value.length <= RACP_ROLES.length && value.every((role) => RACP_ROLES.includes(role as RacpRole));

/** `toolApprovals` lets a build from before roles read the file after a downgrade. */
export const savedDevice = ({ id, label, lastActiveAt, tokenHash, expiresAt, kind, roles }: LanPairedDevice) =>
  ({ id, label, lastActiveAt, tokenHash, expiresAt, kind, roles, toolApprovals: mayApprove(roles) });

function parseDevice(value: unknown): LanPairedDevice {
  if (!isRecord(value) || typeof value.id !== "string" || !/^[0-9a-f-]{36}$/.test(value.id)
    || typeof value.label !== "string" || !value.label.length || value.label.length > LABEL_MAX
    || typeof value.tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(value.tokenHash)
    || (value.toolApprovals !== undefined && typeof value.toolApprovals !== "boolean")
    || (value.roles !== undefined && !isRoles(value.roles))
    || !isSafeInteger(value.lastActiveAt) || !isSafeInteger(value.expiresAt) || value.expiresAt <= value.lastActiveAt) {
    throw new Error("Invalid saved LAN WebUI device");
  }
  return {
    id: value.id, label: value.label, tokenHash: value.tokenHash,
    lastActiveAt: value.lastActiveAt, expiresAt: value.expiresAt,
    kind: value.kind === "app" ? "app" : "browser",
    // Pairings from before roles keep their approval preference as the nearest role.
    roles: value.roles ? [...value.roles] : [...DEVICE_ACCESS_LEVELS[value.toolApprovals === false ? "operate" : "approve"]],
  };
}

function decode(value: unknown): LanSavedState {
  if (!isRecord(value) || value.version !== 1 || typeof value.enabled !== "boolean"
    || !Array.isArray(value.devices) || value.devices.length > MAX_DEVICES) {
    throw new Error("Invalid saved LAN WebUI state");
  }
  const binding = parseBinding(value.binding);
  if (!value.enabled) return { enabled: false, binding, devices: [] };
  if (!binding) throw new Error("Missing saved LAN WebUI binding");
  const devices = value.devices.map(parseDevice);
  if (new Set(devices.map(({ id }) => id)).size !== devices.length
    || new Set(devices.map(({ tokenHash }) => tokenHash)).size !== devices.length) {
    throw new Error("Duplicate saved LAN WebUI devices");
  }
  return { enabled: true, binding, devices };
}

function localStore<State>(dataDir: string, name: string, initial: State, parse: (value: unknown) => State) {
  const path = join(dataDir, name);
  return {
    read(): State {
      let source: string;
      try {
        source = readFileSync(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return initial;
        throw error;
      }
      return parse(JSON.parse(source));
    },
    write(state: State): void {
      if (state === null) {
        rmSync(path, { force: true });
        return;
      }
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify({ version: 1, ...state }), { mode: 0o600, flag: "wx", flush: true });
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
}

export function createLanStateStore(dataDir: string) {
  return localStore(dataDir, "lan-webui.json", emptyState, decode);
}

export type PublicWebUiConfig = PasswordVerifier & {
  port: number;
  publicUrl?: string;
  devices?: readonly LanPairedDevice[];
};

export function createPublicStateStore(dataDir: string) {
  return localStore<PublicWebUiConfig | null>(dataDir, "public-webui.json", null, (value) => {
    if (!isRecord(value) || value.version !== 1 || !isSafeInteger(value.port) || value.port < 1024 || value.port > 65535 ||
        typeof value.salt !== "string" || !/^[a-f0-9]{32}$/.test(value.salt) ||
        typeof value.hash !== "string" || !/^[a-f0-9]{64}$/.test(value.hash)) {
      throw new Error("Invalid public WebUI configuration");
    }
    let publicUrl: string | undefined;
    if (value.publicUrl !== undefined) {
      const normalized = typeof value.publicUrl === "string" ? normalizePublicUrl(value.publicUrl) : null;
      if (!normalized || normalized !== value.publicUrl) throw new Error("Invalid public WebUI URL");
      publicUrl = normalized;
    }
    let devices: LanPairedDevice[] | undefined;
    if (value.devices !== undefined) {
      if (!Array.isArray(value.devices) || value.devices.length > MAX_DEVICES) throw new Error("Invalid saved public WebUI devices");
      devices = value.devices.map(parseDevice).filter(({ kind }) => kind === "app");
      if (new Set(devices.map(({ id }) => id)).size !== devices.length
        || new Set(devices.map(({ tokenHash }) => tokenHash)).size !== devices.length) {
        throw new Error("Duplicate saved public WebUI devices");
      }
    }
    return {
      port: value.port,
      salt: value.salt,
      hash: value.hash,
      ...(publicUrl ? { publicUrl } : {}),
      ...(devices?.length ? { devices } : {}),
    };
  });
}
