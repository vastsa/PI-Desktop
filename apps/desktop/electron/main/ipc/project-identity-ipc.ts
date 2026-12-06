import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  ErrorCodes,
  IPC,
  PROJECT_IDENTITY_MAX_INPUTS,
  type ProjectRecord,
} from "@pi-desktop/shared";

type IdentityRegistrar = {
  handle: (channel: string, fn: (...args: any[]) => Promise<any>) => void;
};

type IdentityHostGetter = () => { call: (method: string) => Promise<unknown> } | null;

/** Chunk cap: native lookups run at most this many spellings per chunk. */
export const PROJECT_IDENTITY_MAX_BATCH = 64;

/** Hard per-string cap; longer inputs are rejected before any filesystem work. */
export const PROJECT_IDENTITY_MAX_PATH_LENGTH = 4096;

/** Native row resolution cache lifetime; repeated sidebar calls reuse it. */
const PROJECT_ROW_CACHE_TTL_MS = 10_000;

/** Renderer-held remote identities never resolve onto local project rows. */
const REMOTE_IDENTITY_PREFIXES = ["remote-project:", "remote::"];

/**
 * Slash-normalized, caseless admission key. It is ONLY a membership precheck
 * that bounds native lookups to spellings that could name an approved
 * project row on a case-insensitive filesystem — never the identity itself.
 * Identity confirmation is always `realpath(raw)` matching a Host row's
 * `realpath(row.path)`; a caseless key match without a confirming realpath
 * (distinct directory on a case-sensitive volume, missing directory) stays
 * unconfirmed.
 */
function admissionKey(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

type ProjectRowCache = {
  signature: string;
  byReal: Map<string, ProjectRecord>;
  admissions: Set<string>;
};

/**
 * Resolve raw persisted spellings onto Host-confirmed project identities.
 *
 * The operation is scoped to the sidebar's approved project identities:
 * only paths that pass admission against the current `projects.list` rows
 * reach the filesystem, rejected inputs (relative, remote, oversized,
 * control characters, duplicates, no approved-row match) never touch it.
 * All remaining spellings resolve in bounded chunks. Alias confirmation remains native `realpath`
 * resolution plus the projects table, never renderer-side case folding:
 * two spellings of the same local directory realpath to identical strings
 * (the on-disk casing on Windows), while distinct case-sensitive directories
 * stay apart, and only a Host project row turns a resolution into an
 * identity. A spelling that cannot be resolved or matches no row stays
 * unconfirmed (null) and keeps its own sidebar entry.
 */
export function registerProjectIdentityIpc(
  registrar: IdentityRegistrar,
  getHost: IdentityHostGetter,
): void {
  let rowCache: ProjectRowCache | null = null;
  let rowCacheAt = 0;

  async function approvedRows(
    host: NonNullable<ReturnType<IdentityHostGetter>>,
  ): Promise<ProjectRowCache> {
    const { projects } = (await host.call("projects.list")) as {
      projects?: ProjectRecord[];
    };
    const rows = (projects ?? []).filter(
      (project) => typeof project?.path === "string" && isAbsolute(project.path),
    );
    const signature = JSON.stringify(rows.map((project) => [project.id, project.path]));
    if (
      rowCache &&
      rowCache.signature === signature &&
      Date.now() - rowCacheAt < PROJECT_ROW_CACHE_TTL_MS
    ) {
      return rowCache;
    }
    const byReal = new Map<string, ProjectRecord>();
    const admissions = new Set<string>();
    await Promise.all(rows.map(async (project) => {
      const real = await realpath(project.path).catch(() => null);
      if (!real) return;
      if (!byReal.has(real)) byReal.set(real, project);
      admissions.add(admissionKey(real));
    }));
    rowCache = { signature, byReal, admissions };
    rowCacheAt = Date.now();
    return rowCache;
  }

  registrar.handle(IPC.invoke.projectIdentities, async (input: { rawPaths?: unknown } = {}) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const rawInputs = Array.isArray(input.rawPaths) ? input.rawPaths : [];
    // Request-level admission (#2664 review, ipc-request-budget): the whole
    // request is refused BEFORE any traversal, admission precheck, or
    // `projects.list` when it carries more than the declared budget. Main's
    // validation and response size scale with the declared limit, never with
    // the caller's batch; the renderer batches larger input sets instead.
    if (rawInputs.length > PROJECT_IDENTITY_MAX_INPUTS) {
      throw Object.assign(
        new Error(
          `projectIdentities accepts at most ${PROJECT_IDENTITY_MAX_INPUTS} paths per request, got ${rawInputs.length}`,
        ),
        { errorCode: ErrorCodes.LIMIT_EXCEEDED },
      );
    }
    const seen = new Set<string>();
    const candidates: string[] = [];
    const rejected = new Set<string>();
    for (const raw of rawInputs) {
      if (
        typeof raw !== "string" ||
        !isAbsolute(raw) ||
        raw.length > PROJECT_IDENTITY_MAX_PATH_LENGTH ||
        /[\u0000-\u001f]/.test(raw) ||
        REMOTE_IDENTITY_PREFIXES.some((prefix) => raw.startsWith(prefix)) ||
        seen.has(raw)
      ) {
        // Over-limit strings are omitted from the response entirely (#2664
        // review, ipc-response-path-budget): echoing them as keys would let
        // the response scale with the length of rejected input. The renderer
        // treats an absent identity as unconfirmed, so omission is the
        // fixed-size refusal for these spellings.
        if (
          typeof raw === "string" &&
          raw.length <= PROJECT_IDENTITY_MAX_PATH_LENGTH
        ) {
          rejected.add(raw);
        }
        continue;
      }
      seen.add(raw);
      candidates.push(raw);
    }
    const { byReal, admissions } = await approvedRows(host);
    const identities: Record<string, { id: number; path: string } | null> = {};
    // The response carries only in-budget spellings: per-input refusals
    // (relative, remote, control characters, duplicates, no approved-row
    // match) plus every accepted candidate. Over-limit strings are omitted
    // entirely — the response never scales with rejected input's length —
    // and there is no beyond-budget bucket: an oversized request never
    // reaches this point.
    for (const raw of Array.from(rejected)) identities[raw] = null;
    // Every accepted spelling is resolved; the chunk cap bounds the native
    // lookup fan-out per chunk, while PROJECT_IDENTITY_MAX_INPUTS bounds the
    // total a single request accepts (#2664 review): the renderer batches
    // larger input sets, and an approved alias past the first request still
    // resolves in a later bounded chunk instead of staying unconfirmed.
    for (let i = 0; i < candidates.length; i += PROJECT_IDENTITY_MAX_BATCH) {
      await Promise.all(candidates.slice(i, i + PROJECT_IDENTITY_MAX_BATCH).map(async (raw) => {
      // Admission first: a spelling that cannot name an approved project row
      // is never sent to the filesystem.
      if (!admissions.has(admissionKey(raw))) {
        identities[raw] = null;
        return;
      }
      const real = await realpath(raw).catch(() => null);
      const hit = real ? byReal.get(real) : undefined;
      identities[raw] = hit ? { id: hit.id, path: hit.path } : null;
      }));
    }
    return { identities };
  });
}
