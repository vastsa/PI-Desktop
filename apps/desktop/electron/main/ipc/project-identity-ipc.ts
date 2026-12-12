import fsp from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  ErrorCodes,
  IPC,
  PROJECT_IDENTITY_MAX_INPUTS,
  type ProjectRecord,
} from "@pi-desktop/shared";
import type { IpcRegistrar } from "./types";

type IdentityRegistrar = Pick<IpcRegistrar, "handle">;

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
  /** Approved rows, in `projects.list` order. */
  rows: ProjectRecord[];
  /** Case-folded admission key of every approved row (no filesystem work). */
  admissions: Set<string>;
  /** Rows already probed natively: row index → realpath. */
  realByIndex: Map<number, string>;
};

/**
 * Natively probe only the approved rows whose case-folded path matches one of
 * the requested spellings' folded keys (#2664 review): offline UNC / network
 * roots the sidebar never asked about are never touched, so Main's libuv pool
 * cannot be stalled by unrelated rows. `realpath` results are cached for the
 * row-cache TTL, and the first approved row in `projects.list` order to claim
 * a realpath wins deterministically (never `Promise.all` completion order).
 */
async function probeRows(
  cache: ProjectRowCache,
  requestedKeys: Set<string>,
): Promise<Map<string, ProjectRecord>> {
  await Promise.all(cache.rows.map(async (row, index) => {
    // Probe only rows whose folded path matches a requested folded key;
    // cache the realpath per row index (distinct case-sensitive directories
    // can fold onto one key and must be probed independently).
    if (!requestedKeys.has(admissionKey(row.path)) || cache.realByIndex.has(index)) return;
    const real = await fsp.realpath(row.path).catch(() => null);
    if (real && !cache.realByIndex.has(index)) cache.realByIndex.set(index, real);
  }));
  const byReal = new Map<string, ProjectRecord>();
  // Deterministic: rows iterate in projects.list order, so two rows sharing
  // a realpath always resolve to the first one, not a race winner.
  cache.rows.forEach((row, index) => {
    const real = cache.realByIndex.get(index);
    if (real && !byReal.has(real)) byReal.set(real, row);
  });
  return byReal;
}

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
    requestedKeys: Set<string>,
  ): Promise<{ cache: ProjectRowCache; byReal: Map<string, ProjectRecord> }> {
    const { projects } = (await host.call("projects.list")) as {
      projects?: ProjectRecord[];
    };
    const rows = (projects ?? []).filter(
      (project) => typeof project?.path === "string" && isAbsolute(project.path),
    );
    const signature = JSON.stringify(rows.map((project) => [project.id, project.path]));
    let cache: ProjectRowCache;
    if (
      rowCache &&
      rowCache.signature === signature &&
      Date.now() - rowCacheAt < PROJECT_ROW_CACHE_TTL_MS
    ) {
      cache = rowCache;
    } else {
      // Admission membership is computed from the approved rows' own folded
      // paths — no filesystem work. Only rows a request actually asks about
      // are natively probed below (#2664 review), so an offline UNC root that
      // the sidebar never mentions never reaches the filesystem.
      cache = {
        signature,
        rows,
        admissions: new Set(rows.map((project) => admissionKey(project.path))),
        realByIndex: new Map(),
      };
      rowCache = cache;
      rowCacheAt = Date.now();
    }
    const byReal = await probeRows(cache, requestedKeys);
    return { cache, byReal };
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
    // Admission precheck is computed from the folded request keys BEFORE any
    // row probing: only approved rows a request actually names are resolved
    // natively (#2664 review).
    const requestedKeys = new Set(candidates.map((raw) => admissionKey(raw)));
    const { cache, byReal } = await approvedRows(host, requestedKeys);
    const { admissions } = cache;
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
      const real = await fsp.realpath(raw).catch(() => null);
      const hit = real ? byReal.get(real) : undefined;
      identities[raw] = hit ? { id: hit.id, path: hit.path } : null;
      }));
    }
    return { identities };
  });
}
