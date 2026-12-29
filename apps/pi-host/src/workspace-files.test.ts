import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceFiles } from "./workspace-files.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const fixture = async () => {
  const path = await mkdtemp(join(await realpath(tmpdir()), "workspace-files-")); dirs.push(path);
  await mkdir(join(path, "src")); await writeFile(join(path, "src", "main.ts"), "remote source");
  return path;
};
describe("sessionless SSH file views", () => {
  it("routes only the canonical selected root and Skill id to dedicated Host RPCs", async () => {
    const path = await fixture(); const outside = await fixture();
    const calls: unknown[] = [];
    const files = createWorkspaceFiles({ browseRoot: path, getHost: () => ({ async call(method, params) {
      calls.push([method, params]);
      return method === "skills.workspaceList" ? { skills: [] } : { skill: null, body: null };
    } }) });
    expect(await files.read({ path, operation: "skills.list" })).toEqual({ skills: [] });
    expect(await files.read({ path, operation: "skills.read", id: "missing" })).toEqual({ skill: null, body: null });
    await expect(files.read({ path: outside, operation: "skills.list" })).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    const root = await realpath(path);
    expect(calls).toEqual([["skills.workspaceList", { path: root }], ["skills.workspaceRead", { path: root, id: "missing" }]]);
  });
  it("reads Skills from a registered project outside the browse root, never an unregistered one", async () => {
    const browse = await fixture(); const registered = await fixture(); const stray = await fixture();
    const call = vi.fn(async () => ({ skills: [] }));
    const canonical = await realpath(registered);
    const files = createWorkspaceFiles({
      browseRoot: browse,
      isRegisteredRoot: async (root) => root === canonical,
      getHost: () => ({ call }),
    });
    expect(await files.read({ path: registered, operation: "skills.list" })).toEqual({ skills: [] });
    await expect(files.read({ path: stray, operation: "skills.list" })).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("refuses a selected Skill root redirected to another browsable project", async () => {
    const browseRoot = await realpath(await fixture());
    const path = join(browseRoot, "selected");
    await mkdir(path);
    const call = vi.fn(async () => ({ skills: [] }));
    const files = createWorkspaceFiles({ browseRoot, getHost: () => ({ call }) });
    await files.read({ path, operation: "skills.list" });
    await rm(path, { recursive: true });
    await symlink(join(browseRoot, "src"), path, "junction");
    await expect(files.read({ path, operation: "skills.read", id: "deploy" }))
      .rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    await expect(files.read({ path, operation: "skills.list" }))
      .rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["Permission denied", "REMOTE_PATH_FORBIDDEN"],
    ["unknown method", "CAPABILITY_UNAVAILABLE"],
    ["SKILL_LIMIT_EXCEEDED", "PAYLOAD_TOO_LARGE"],
    ["unexpected", "INTERNAL"],
  ])("maps %s without exposing RPC diagnostics", async (reason, code) => {
    const path = await fixture();
    const files = createWorkspaceFiles({ browseRoot: path, getHost: () => ({ async call() {
      throw new Error(`${reason}: sensitive diagnostic`);
    } }) });
    await expect(files.read({ path, operation: "skills.list" })).rejects.toMatchObject({
      code, message: expect.not.stringContaining("sensitive diagnostic"),
    });
  });
  it("bounds the wait for an unresponsive Skill RPC", async () => {
    const path = await fixture();
    const started = Promise.withResolvers<void>();
    const files = createWorkspaceFiles({ browseRoot: path, getHost: () => ({ call() {
      started.resolve();
      return new Promise<never>(() => {});
    } }) });
    vi.useFakeTimers();
    try {
      const result = expect(files.read({ path, operation: "skills.list" })).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
      await started.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      await result;
    } finally { vi.useRealTimers(); }
  });
  it("lists, indexes, resolves shorthand and reads the chosen root with the local file contract", async () => {
    const path = await fixture(); const files = createWorkspaceFiles();
    expect(await files.read({ path, operation: "list" })).toMatchObject({ entries: [{ name: "src", kind: "dir" }] });
    expect(await files.read({ path, operation: "index" })).toMatchObject({ entries: [{ path: "src", kind: "dir" }, { path: "src/main.ts", kind: "file" }] });
    const resolved = await files.read({ path, operation: "resolve", ref: "main.ts" });
    expect(resolved).toMatchObject({ match: { relativePath: "src/main.ts", root: "workspace", absolutePath: join(await realpath(path), "src", "main.ts") } });
    expect(await files.read({ path, operation: "read", ref: "src/main.ts" })).toEqual({ kind: "text", content: "remote source", size: 13 });
  });
  it("distinguishes ambiguous shorthand from missing files without returning candidate paths", async () => {
    const path = await fixture();
    await mkdir(join(path, "other"));
    await writeFile(join(path, "other", "main.ts"), "another source");
    const files = createWorkspaceFiles();
    const resolve = (ref: string) => files.read({ path, operation: "resolve", ref });
    expect(await resolve("main.ts")).toEqual({ match: null, reason: "ambiguous" });
    expect(await resolve("absent.ts")).toEqual({ match: null });
    expect(await resolve("src/main.ts")).toMatchObject({ match: { relativePath: "src/main.ts" } });
  });
  it("does not fall back to this computer or cross symlink containment", async () => {
    const path = await fixture(); const outside = await fixture(); const files = createWorkspaceFiles();
    await symlink(join(outside, "src", "main.ts"), join(path, "escaped.ts"));
    await expect(files.read({ path, operation: "read", ref: join(outside, "src", "main.ts") })).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    await expect(files.read({ path, operation: "read", ref: "escaped.ts" })).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    expect(await files.read({ path, operation: "resolve", ref: join(outside, "src", "main.ts") })).toEqual({ match: null, reason: "outside-allowed-roots" });
  });
  it("supports canonical root aliases and refuses nonexistent/nonabsolute roots", async () => {
    const path = await fixture(); const link = `${path}-link`; dirs.push(link); await symlink(path, link);
    const files = createWorkspaceFiles();
    expect(await files.read({ path: link, operation: "read", ref: "src/main.ts" })).toMatchObject({ content: "remote source" });
    await expect(files.read({ path: "relative", operation: "list" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(files.read({ path: join(path, "missing"), operation: "list" })).rejects.toMatchObject({ code: "REMOTE_PATH_NOT_FOUND" });
  });
  it("loads repository instructions with precedence, no parent/global file, and bounded UTF-8 content", async () => {
    const path = await fixture(); const files = createWorkspaceFiles();
    expect(await files.read({ path, operation: "instructions" })).toEqual({ entries: [] });
    await writeFile(join(path, "CLAUDE.md"), "fallback");
    await writeFile(join(path, "AGENTS.md"), "repository");
    await writeFile(join(path, "AGENTS.override.md"), "override");
    expect(await files.read({ path, operation: "instructions" })).toEqual({ entries: [{ source: "AGENTS.override.md", content: "override" }] });
    await writeFile(join(path, "AGENTS.override.md"), "界".repeat(20_000));
    const loaded = await files.read({ path, operation: "instructions" }) as { entries: Array<{ source: string; content: string }> };
    expect(loaded.entries).toHaveLength(1);
    expect(loaded.entries[0]?.content).toContain("PI-Desktop truncated AGENTS.override.md");
    expect(Buffer.byteLength(loaded.entries[0]?.content ?? "")).toBeLessThan(33_000);
    expect(loaded.entries[0]?.content).not.toContain("�");
  });
  it("ignores repository instruction links escaping the explicit root", async () => {
    const path = await fixture(); const outside = await fixture();
    await writeFile(join(outside, "AGENTS.md"), "outside private instructions");
    await symlink(join(outside, "AGENTS.md"), join(path, "AGENTS.override.md"));
    await writeFile(join(path, "AGENTS.md"), "contained");
    expect(await createWorkspaceFiles().read({ path, operation: "instructions" })).toEqual({ entries: [{ source: "AGENTS.md", content: "contained" }] });
  });
});
