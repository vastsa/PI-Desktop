"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FIRST_FILES = 128;
const FILE_PAGE_SIZE = 1024;
const DIFF_WINDOW_BYTES = 2 * 1024 * 1024;
const PATCH_BYTES = 96 * 1024;
const MAX_HISTORY_CACHE = 16;
const LOG = ["log", "--no-patch", "--no-color", "--no-notes", "--no-decorate", "--no-show-signature", "-z",
  "--format=%H%x00%P%x00%an%x00%aI%x00%s"];
const safeModes = new Set(["000000", "100644", "100755"]);
const clean = (s, n) => s.slice(0, n).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ");
const line = r => r.stdout.toString("utf8").replace(/\r?\n$/, "");

function createGitHistory({ gitContext, panelCommand, gitFileAllowed, mapConcurrent, fail, onRegisterInvalidator }) {
  const stale = () => fail("GIT_STALE", "The selected folder or branch changed. Refresh history.");
  const invalid = () => fail("GIT_COMMIT", "Select a commit on the current branch.");
  const layout = () => fail("GIT_LAYOUT", "Open an ordinary local repository to view its history.");
  const aborted = () => fail("GIT_ABORTED", "Git history request was cancelled.");
  const historyCache = new Map();
  const diffs = new Map();
  onRegisterInvalidator?.(() => { historyCache.clear(); diffs.clear(); });

  const checkAborted = ctx => { if (ctx?.signal?.aborted) throw aborted(); };
  const command = async (ctx, args, codes, consume) => {
    checkAborted(ctx);
    try { return await panelCommand(ctx, args, codes, consume); }
    catch (err) {
      if (err.code === "GIT_ABORTED") throw err;
      // Do not return Git diagnostics containing an unreviewed filename or repository data.
      if (err.code === "GIT_FAILED") throw fail("GIT_FAILED", "Git could not read this history.");
      throw err;
    }
  };
  const stat = async p => { try { return await fs.lstat(p); } catch (e) { if (e.code === "ENOENT") return null; throw layout(); } };
  const stampOf = async p => {
    const st = await stat(p);
    if (!st) return "missing";
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  };
  async function verifyGitDirLayout(ctx) {
    const gd = path.join(ctx.root, ".git");
    const dir = await stat(gd);
    if (!dir) throw fail("GIT_REPO_ROOT", "Select the root of a local Git repository.");
    if (!dir.isDirectory() || (await stat(ctx.root))?.isSymbolicLink()) throw layout();
    // No linked worktrees, external object stores, grafts or indirection of primary metadata.
    for (const name of ["commondir", "shallow", "objects/info/alternates", "objects/info/http-alternates", "info/grafts"]) {
      if (await stat(path.join(gd, name))) throw layout();
    }
    for (const name of ["HEAD", "config", "packed-refs", "objects", "objects/info", "objects/pack", "refs", "refs/heads"]) {
      if ((await stat(path.join(gd, name)))?.isSymbolicLink()) throw layout();
    }
    return gd;
  }
  async function headStamp(gd) {
    const headPath = path.join(gd, "HEAD");
    const headMeta = await stampOf(headPath);
    if (!headMeta || headMeta === "missing") return null;
    let raw;
    try { raw = (await fs.readFile(headPath, "utf8")).trim(); } catch { return null; }
    if (!raw.startsWith("ref: refs/heads/")) return null;
    const ref = raw.slice(5).trim();
    if (!ref || ref.includes("\\") || /[\u0000-\u001f\u007f]/.test(ref)) return null;
    const segments = ref.split("/");
    if (segments.length < 3 || segments.some(s => !s || s === "." || s === "..")) return null;
    // Walk intermediate directories under refs/heads/ to reject symlinks before reading the ref file.
    let cursor = gd;
    for (let i = 0; i < segments.length - 1; i++) {
      cursor = path.join(cursor, segments[i]);
      const st = await stat(cursor);
      if (!st) break;
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    }
    const refPath = path.join(gd, ...segments);
    const refMeta = await stampOf(refPath);
    if (!refMeta) return null;
    const packedMeta = await stampOf(path.join(gd, "packed-refs"));
    if (!packedMeta) return null;
    const configMeta = await stampOf(path.join(gd, "config"));
    if (!configMeta) return null;
    return `${headMeta}|${ref}|${refMeta}|${packedMeta}|${configMeta}`;
  }
  async function open(payload) {
    const ctx = await gitContext(payload);
    if (payload?.signal) ctx.signal = payload.signal;
    checkAborted(ctx);
    const gd = await verifyGitDirLayout(ctx);
    const top = line(await command(ctx, ["rev-parse", "--show-toplevel"]));
    if (path.relative(await fs.realpath(ctx.root), top)) throw layout();
    ctx.gitDir = gd;
    ctx.options = [`--git-dir=${gd}`, `--work-tree=${ctx.root}`, "-c", "log.showSignature=false", "-c", "color.ui=false"];
    return ctx;
  }
  async function branchHead(ctx) {
    const [branch, tip] = await Promise.all([
      command(ctx, ["symbolic-ref", "-q", "HEAD"], [0, 1]),
      command(ctx, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], [0, 1]),
    ]);
    const ref = line(branch);
    if (!ref.startsWith("refs/heads/")) throw fail("GIT_BRANCH", "Check out a local branch to view its history.");
    const head = line(tip);
    if (head && !OID.test(head)) throw invalid();
    return { ref, head };
  }
  async function checked(payload, read) {
    const ctx = await open(payload);
    const start = await branchHead(ctx);
    const data = await read(ctx, start);
    const end = await branchHead(ctx);
    if ((await gitContext(payload)).key !== ctx.key || end.ref !== start.ref || end.head !== start.head) throw stale();
    return { ok: true, ...data };
  }
  function rememberHistory(cacheKey, stamp, value) {
    historyCache.delete(cacheKey);
    historyCache.set(cacheKey, { stamp, value });
    while (historyCache.size > MAX_HISTORY_CACHE) {
      const oldest = historyCache.keys().next().value;
      if (oldest === undefined) break;
      historyCache.delete(oldest);
    }
  }
  async function commits(ctx, head, limit, offset = 0, graph = false) {
    if (!head) return [];
    const fields = (await command(ctx, [...LOG, "--topo-order", `--skip=${offset}`, `-${limit}`, graph ? "--branches" : head, "--"])).stdout.toString("utf8").split("\0");
    if (fields.pop() !== "" || fields.length % 5 || fields.length > limit * 5) throw invalid();
    const rows = [];
    for (let i = 0; i < fields.length; i += 5) {
      const [oid, parents, author, date, subject] = fields.slice(i, i + 5);
      if (!OID.test(oid) || (parents && !parents.split(" ").every(p => OID.test(p)))) throw invalid();
      rows.push({ commit: { oid, parents: parents ? parents.split(" ") : [], author: clean(author, 160), date: clean(date, 40), subject: clean(subject, 512) }, parent: parents.split(" ")[0] });
    }
    return rows;
  }
  async function graphPage(payload, ctx, { ref, head }, limit) {
    const all = payload.graph === true;
    const readRefs = async () => line(await command(ctx, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/"]));
    const refs = all ? await readRefs() : `${head} ${ref}`;
    const revision = require("node:crypto").createHash("sha256").update(JSON.stringify([ctx.key, all, refs, ref, head])).digest("hex");
    const offset = payload.cursor?.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || (payload.cursor && payload.cursor.revision !== revision)) throw stale();
    const labels = new Map();
    for (const record of refs.split("\n")) {
      const [oid, name] = record.split(" ");
      if (!oid) continue;
      if (!OID.test(oid) || !name?.startsWith("refs/heads/")) throw invalid();
      const names = labels.get(oid) ?? [];
      names.push(clean(name.slice(11), 256));
      labels.set(oid, names);
    }
    const rows = await commits(ctx, head, limit + 1, offset, all);
    if (all && refs !== await readRefs()) throw stale();
    return {
      branch: clean(ref.slice(11), 256),
      commits: rows.slice(0, limit).map(({ commit }) => ({ ...commit, refs: labels.get(commit.oid) ?? [], head: commit.oid === head })),
      nextCursor: rows.length > limit ? { revision, offset: offset + limit } : null,
    };
  }
  // Anchor content to blob ids from a -z raw diff. Even literal pathspecs would expand a
  // former file into all its descendants across a file→directory transition.
  async function readDiff(ctx, oid, start, selected) {
    const key = JSON.stringify([ctx.key, oid]);
    const cached = diffs.get(key);
    if (cached && start >= cached.start && start < cached.start + cached.entries.length &&
        (selected === undefined || cached.entries.some(file => file.path === selected))) return cached;
    const row = cached ?? (await commits(ctx, oid, 1))[0];
    if (!row || row.commit.oid !== oid) throw invalid();
    const entries = [];
    let omitted = false;
    let count = 0;
    let retained = 0;
    let pending = Buffer.alloc(0);
    let selection;
    const consume = chunk => {
      const raw = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let offset = 0;
      while (offset < raw.length) {
        const header = raw.indexOf(0, offset);
        const end = header < 0 ? -1 : raw.indexOf(0, header + 1);
        if (end < 0) break;
        const match = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([A-Z])$/.exec(raw.toString("ascii", offset, header));
        const rel = end - header <= 4097 ? raw.toString("utf8", header + 1, end) : "";
        const bytes = end + 1 - offset;
        offset = end + 1;
        if (!match || !OID.test(match[3]) || !OID.test(match[4])) throw invalid();
        if (!safeModes.has(match[1]) || !safeModes.has(match[2]) || !/^[ADM]$/.test(match[5]) || !rel || /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(rel) ||
            rel.split("/").length > 64) { omitted = true; continue; }
        const file = { path: rel, status: match[5], before: match[3], after: match[4] };
        if (rel === selected) selection = file;
        if (count++ >= start && retained < DIFF_WINDOW_BYTES) {
          entries.push(file);
          retained += bytes;
        }
      }
      pending = raw.subarray(offset);
      if (pending.length > 65536) throw invalid();
    };
    await command(ctx, ["diff-tree", "--root", "--no-commit-id", "-r", "--raw", "--no-abbrev", "-z", "--no-renames",
      "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", ...(row.parent ? [row.parent] : []), oid, "--"], [0], consume);
    if (pending.length || start > count) throw invalid();
    const diff = { commit: row.commit, parent: row.parent, entries, omitted, start, count };
    if (selected !== undefined) return { ...diff, selection };
    diffs.set(key, diff);
    while (diffs.size > 3) diffs.delete(diffs.keys().next().value);
    return diff;
  }
  async function patch(ctx, file, paged) {
    const ids = [file.before, file.after].filter(x => !/^0+$/.test(x));
    const metadata = await Promise.all(ids.map(id => Promise.all([command(ctx, ["cat-file", "-t", id]), command(ctx, ["cat-file", "-s", id])])));
    if (metadata.some(([type]) => line(type) !== "blob")) return { kind: "unavailable" };
    if (metadata.some(([, size]) => !/^\d+$/.test(line(size)) || Number(line(size)) > PATCH_BYTES)) return { kind: "limit" };
    if (file.before === file.after) return { kind: "mode" };
    let text;
    if (ids.length === 1) {
      const bytes = (await command(ctx, ["cat-file", "blob", ids[0]])).stdout;
      if (bytes.includes(0)) return { kind: "binary" };
      const rows = bytes.toString("utf8").split("\n");
      if (rows.at(-1) === "") rows.pop();
      const add = file.status === "A";
      const hunk = add ? `@@ -0,0 +${rows.length ? 1 : 0},${rows.length} @@` : `@@ -${rows.length ? 1 : 0},${rows.length} +0,0 @@`;
      text = [hunk, ...rows.map(s => (add ? "+" : "-") + s)].join("\n");
      if (bytes.length && bytes.at(-1) !== 10) text += "\n\\ No newline at end of file";
    } else {
      const out = (await command(ctx, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--unified=3", ...ids, "--"])).stdout;
      text = out.toString("utf8");
      if (out.includes(0) || /^Binary files /m.test(text)) return { kind: "binary" };
      // Omit synthetic filenames (git diff <blob> <blob> uses the hashes as labels).
      const hunk = text.indexOf("\n@@ ");
      if (hunk < 0) return { kind: "unavailable" };
      text = text.slice(hunk + 1);
    }
    if (paged) return { kind: "text", text, truncated: false };
    const limited = Buffer.from(text).subarray(0, PATCH_BYTES).toString("utf8").split("\n", 1500).join("\n");
    return { kind: "text", text: limited, truncated: limited !== text };
  }
  return {
    "fm.git.history": async payload => {
      const requestedLimit = Number(payload?.limit);
      const limit = Number.isInteger(requestedLimit) && requestedLimit >= 1 && requestedLimit <= 50 ? requestedLimit : 50;
      if (payload?.paged || payload?.graph || payload?.cursor) return checked(payload, (ctx, start) => graphPage(payload, ctx, start, limit));
      // Fast path: verify layout and HEAD/ref file stamps without spawning git.
      const preCtx = await gitContext(payload);
      if (payload?.signal?.aborted) throw aborted();
      const cacheKey = JSON.stringify([preCtx.key, limit]);
      const cached = historyCache.get(cacheKey);
      if (cached) {
        let gd;
        try {
          gd = await verifyGitDirLayout(preCtx);
        } catch (err) {
          historyCache.delete(cacheKey);
          throw err;
        }
        if (payload?.signal?.aborted) throw aborted();
        let stamp;
        try {
          stamp = await headStamp(gd);
        } catch (err) {
          historyCache.delete(cacheKey);
          throw err;
        }
        if (payload?.signal?.aborted) throw aborted();
        if (stamp && stamp === cached.stamp) {
          historyCache.delete(cacheKey);
          historyCache.set(cacheKey, cached);
          return cached.value;
        }
        historyCache.delete(cacheKey);
      }
      let capturedStamp = null;
      const result = await checked(payload, async (ctx, { ref, head }) => {
        const beforeStamp = ctx.gitDir ? await headStamp(ctx.gitDir) : null;
        const data = {
          branch: clean(ref.slice(11), 256),
          commits: (await commits(ctx, head, limit)).map(row => row.commit),
        };
        const afterStamp = beforeStamp && ctx.gitDir ? await headStamp(ctx.gitDir) : null;
        capturedStamp = beforeStamp && beforeStamp === afterStamp ? afterStamp : null;
        return data;
      });
      if (capturedStamp) rememberHistory(cacheKey, capturedStamp, result);
      return result;
    },
    "fm.git.commitDetail": payload => checked(payload, async (ctx, { head }) => {
      const { oid } = payload;
      if (typeof oid !== "string" || !OID.test(oid) || !head || oid.length !== head.length) throw invalid();
      const reachable = async () => line(await command(ctx, ["for-each-ref", "--count=1", `--contains=${oid}`, "--format=%(refname)", "refs/heads/"], [0, 128])).startsWith("refs/heads/");
      if (payload.graph === true) {
        if (!await reachable()) throw invalid();
      } else if ((await command(ctx, ["merge-base", "--is-ancestor", oid, head], [0, 1, 128])).code) throw invalid();
      const offset = payload.cursor ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw invalid();
      const { commit, parent, entries, omitted, start, count, selection } = await readDiff(ctx, oid, offset, payload.path);
      const size = payload.paged ? (offset ? FILE_PAGE_SIZE : FIRST_FILES) : entries.length;
      const batch = payload.patchOnly ? [] : entries.slice(offset - start, offset - start + size);
      const allowed = file => gitFileAllowed(ctx.root, file.path, "read", ctx.nested);
      const visible = (await mapConcurrent(batch, async file => await allowed(file) ? file : null)).filter(Boolean);
      const files = visible.map(({ path, status }) => ({ path, status }));
      const result = { commit, parent: parent || null, files, omitted: omitted || visible.length !== batch.length,
        nextCursor: !payload.patchOnly && offset + batch.length < count ? offset + batch.length : null };
      const file = payload.path === undefined ? (offset ? undefined : visible[0]) : selection ?? entries.find(entry => entry.path === payload.path);
      if (!file && payload.path !== undefined) throw fail("GIT_PATH", "Select a visible regular file in this commit.");
      if (file) {
        if (!await allowed(file)) throw fail("GIT_PATH", "Select a visible regular file in this commit.");
        result.selectedPath = file.path;
        try { result.patch = await patch(ctx, file, payload.paged || payload.patchOnly); } catch (err) { if (err.code !== "GIT_LIMIT") throw err; result.patch = { kind: "limit" }; }
        if (!await gitFileAllowed(ctx.root, file.path, "read", ctx.nested)) throw stale();
      }
      if (payload.graph === true && !await reachable()) throw stale();
      return result;
    }),
  };
}
module.exports = { createGitHistory };
