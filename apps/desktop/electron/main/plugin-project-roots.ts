import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { PluginFsPolicy, PluginManifest } from "@pi-desktop/plugin-sdk";
import type { PluginHostServices } from "./plugin-runtime";
import { stripWinLongPrefix } from "./path-utils";

type Owner = { manifest: PluginManifest; fsPolicy: PluginFsPolicy };
type Grant = { path: string; identity: string; workspace: boolean };
const failure = (code: string, message: string) => Object.assign(new Error(message), { code });

export function pickPluginDirectory(services: PluginHostServices, manifest: PluginManifest) {
  if (!services.pickDirectory) throw failure("UNSUPPORTED", "no directory picker is available");
  return services.pickDirectory({ pluginId: manifest.id, pluginName: manifest.name });
}

function request(args: unknown[]) {
  const invalid = () => failure("INVALID_ARGUMENT", "Invalid project root request");
  const input = args[0];
  if (args.length !== 1 || !input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const { kind, id } = input as Record<string, unknown>;
  if (kind === "workspace" || kind === "choose") {
    if (Object.keys(input).length === 1) return { kind } as const;
  } else if ((kind === "check" || kind === "release") && typeof id === "string" &&
      /^[\w-]{1,128}$/.test(id) && Object.keys(input).length === 2) {
    return { kind, id } as const;
  }
  throw invalid();
}

function local(value: string | null | undefined) {
  if (!value) return null;
  const path = stripWinLongPrefix(value);
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) ||
      (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))) return null;
  return resolve(path);
}

async function identify(path: string, denied: (path: string) => boolean) {
  try {
    const before = await lstat(path, { bigint: true });
    if (!before.isDirectory() || !before.ino) return null;
    const canonical = await realpath(path);
    // A linked ancestor, junction or root replacement must not silently move a grant.
    if (relative(path, canonical) !== "" || denied(canonical)) return null;
    const after = await lstat(canonical, { bigint: true });
    if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino ||
        after.birthtimeNs !== before.birthtimeNs) return null;
    return { path: canonical, identity: `${after.dev}:${after.ino}:${after.birthtimeNs}` };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw failure("IO_ERROR", "Unable to verify project directory");
  }
}

/** One registry per loaded process, independent of the shared requestDirectory root. */
export class PluginProjectRoots {
  private readonly grants = new Map<string, Grant>();
  private workspace: string | null = null;
  private revision = 0;

  refresh(services: PluginHostServices) {
    const visible = local(services.getWorkspacePath());
    const selected = services.getActiveSession?.();
    const next = selected && local(selected.projectPath) !== visible ? null : visible;
    if (next !== this.workspace) {
      this.workspace = next;
      this.revision++;
      for (const [id, grant] of this.grants) if (grant.workspace) this.grants.delete(id);
    }
  }

  async invoke(args: unknown[], owner: Owner, services: PluginHostServices, verify: () => void,
    denied: (path: string) => boolean, toolSession?: string) {
    const pluginId = owner.manifest.id;
    const audit = (ok: boolean, errorCode?: string) => services.audit?.({
      pluginId, api: "fs.projectRoot", ok, errorCode, ts: Date.now(),
    });
    try {
      const authorize = () => {
        verify();
        if (owner.fsPolicy.read?.root !== "userSelected" || owner.fsPolicy.write?.root !== "userSelected" ||
            !services.isPluginActiveInProject?.(pluginId)) {
          throw failure("PERMISSION_DENIED", "Active plugin with userSelected read and write required");
        }
        this.refresh(services);
      };
      authorize();
      const input = request(args);
      if (input.kind === "release") {
        this.grants.delete(input.id);
        audit(true);
        return null;
      }
      const existing = input.kind === "check" ? this.grants.get(input.id) : undefined;
      if (input.kind === "check" && !existing) {
        audit(false, "NOT_FOUND");
        return null;
      }
      const workspace = existing?.workspace ?? (input.kind === "workspace");
      const revision = this.revision;
      const inScope = () => !workspace || (revision === this.revision && !!this.workspace &&
        (!toolSession || local(services.getWorkspacePathForSession?.(toolSession)) === this.workspace));
      const root = existing?.path ?? (workspace ? this.workspace : await pickPluginDirectory(services, owner.manifest));
      if (!root && !workspace) {
        audit(false, "CANCELLED");
        return null;
      }
      const path = local(root);
      const current = path && inScope() ? await identify(path, denied) : null;
      authorize();
      if (input.kind === "check") {
        if (!current || !inScope() || this.grants.get(input.id) !== existing ||
            current.identity !== existing?.identity || current.path !== existing.path) {
          this.grants.delete(input.id);
          audit(false, "NOT_FOUND");
          return null;
        }
        audit(true);
        return { id: input.id, path: current.path };
      }
      if (!current || !inScope()) throw failure("NOT_FOUND", "No eligible local project directory");
      if (this.grants.size >= 256) throw failure("LIMIT_EXCEEDED", "Release unused project roots first");
      const id = randomUUID();
      this.grants.set(id, { ...current, workspace });
      audit(true);
      return { id, path: current.path };
    } catch (error) {
      audit(false, (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
      throw error;
    }
  }
}
