import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { resolveChatFileRef } from "./chat-ref-resolve.js";
import {
  FS_INDEX_MAX_ENTRIES,
  getWorkspaceFileIndex,
  searchWorkspaceFiles,
} from "./fs-index.js";

const DEEP_SCRIPT = "Assets/_Game/Scripts/Gameplay/Player/Controllers/FeatureController.cs";

const temps: string[] = [];
afterAll(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeFiles(root: string, paths: string[]): Promise<void> {
  for (let at = 0; at < paths.length; at += 500) {
    await Promise.all(
      paths.slice(at, at + 500).map(async (path) => {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), "x");
      }),
    );
  }
}

/** A Unity-like tree: more shallow assets than the snapshot holds, one deep script. */
async function largeTree(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temps.push(root);
  const assets = Array.from(
    { length: FS_INDEX_MAX_ENTRIES + 100 },
    (_, index) => `Assets/Art/Group${Math.floor(index / 300)}/asset_${index}.png`,
  );
  await writeFiles(root, [...assets, DEEP_SCRIPT, "node_modules/pkg/FeatureController.cs"]);
  return root;
}

function gitAvailable(): boolean {
  return spawnSync("git", ["--version"]).status === 0;
}

it("finds a deep file that the truncated snapshot leaves out", async () => {
  const root = await largeTree("pi-fs-search-walk-");

  const index = await getWorkspaceFileIndex(root);
  expect(index.truncated).toBe(true);
  expect(index.entries).toHaveLength(FS_INDEX_MAX_ENTRIES);
  expect(index.entries.some((entry) => entry.path === DEEP_SCRIPT)).toBe(false);

  const reference = await resolveChatFileRef("FeatureController.cs", {
    project: [{ path: root, name: "project", primary: true }],
  });
  expect(reference?.relativePath).toBe(DEEP_SCRIPT);

  const found = await searchWorkspaceFiles(root, "FeatureController");
  expect(found.truncated).toBe(false);
  expect(found.entries[0]).toEqual({ path: DEEP_SCRIPT, kind: "file" });
  expect(found.entries.some((entry) => entry.path.startsWith("node_modules/"))).toBe(false);
});

it("searches a git repository's full listing and keeps its ignore rules", async (ctx) => {
  if (!gitAvailable()) ctx.skip();
  const root = await largeTree("pi-fs-search-git-");
  const deepReport = "deep/nested/reports/archive/report.md";
  await writeFiles(root, ["Generated/FeatureController.cs", "shallow/report.md", deepReport]);
  await writeFile(join(root, ".gitignore"), "Generated/\n");
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);

  const index = await getWorkspaceFileIndex(root);
  expect(index.truncated).toBe(true);
  expect(index.entries.some((entry) => entry.path === DEEP_SCRIPT)).toBe(false);

  const roots = { project: [{ path: root, name: "project", primary: true }] };
  expect(index.entries.some((entry) => entry.path === "shallow/report.md")).toBe(true);
  expect(index.entries.some((entry) => entry.path === deepReport)).toBe(false);
  expect(await resolveChatFileRef("report.md", roots)).toBeNull();
  expect((await resolveChatFileRef("FeatureController.cs", roots))?.relativePath).toBe(DEEP_SCRIPT);
  expect((await resolveChatFileRef("archive/report.md", roots))?.relativePath).toBe(deepReport);

  const found = await searchWorkspaceFiles(root, "FeatureController");
  expect(found.truncated).toBe(false);
  expect(found.entries.map((entry) => entry.path)).toEqual([DEEP_SCRIPT]);
});

it("returns directories and honors the result limit", async () => {
  const root = await largeTree("pi-fs-search-limit-");

  const dirs = await searchWorkspaceFiles(root, "Controllers");
  expect(dirs.entries[0]).toEqual({
    path: "Assets/_Game/Scripts/Gameplay/Player/Controllers",
    kind: "dir",
  });

  const limited = await searchWorkspaceFiles(root, "asset_", 5);
  expect(limited.entries).toHaveLength(5);
});

it("indexes and searches non-primary folders of a project group with unambiguous absolute paths", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-fs-group-"));
  temps.push(base);
  const primary = join(base, "frontend");
  const secondary = join(base, "backend");
  await writeFiles(primary, ["src/index.ts", "README.md"]);
  await writeFiles(secondary, ["src/index.ts", "src/server/handler.ts", "docs/api.md"]);

  const roots = [
    { path: primary, name: "frontend", primary: true },
    { path: secondary, name: "backend", primary: false },
  ];

  const index = await getWorkspaceFileIndex(roots);
  expect(index.truncated).toBe(false);
  expect(index.entries).toContainEqual({ path: "src/index.ts", kind: "file" });
  expect(index.entries).toContainEqual({
    path: "backend/src/index.ts",
    kind: "file",
    absolutePath: join(secondary, "src", "index.ts"),
  });
  expect(index.entries).toContainEqual({
    path: "backend/src/server/handler.ts",
    kind: "file",
    absolutePath: join(secondary, "src", "server", "handler.ts"),
  });
  expect(index.entries).toContainEqual({
    path: "backend/src/server",
    kind: "dir",
    absolutePath: join(secondary, "src", "server"),
  });

  const found = await searchWorkspaceFiles(roots, "handler");
  expect(found.truncated).toBe(false);
  expect(found.entries[0]).toEqual({
    path: "backend/src/server/handler.ts",
    kind: "file",
    absolutePath: join(secondary, "src", "server", "handler.ts"),
  });

  // Accepted secondary file and directory paths resolve through host containment.
  const chatRoots = { project: roots };
  const fileMatch = await resolveChatFileRef(found.entries[0]!.absolutePath!, chatRoots);
  expect(fileMatch?.root).toBe("workspace");
  expect(fileMatch?.matchedBy).toBe("exact-absolute");
  expect(fileMatch?.projectRoot?.primary).toBe(false);

  const dirEntry = index.entries.find((entry) => entry.path === "backend/src/server");
  const dirMatch = await resolveChatFileRef(dirEntry!.absolutePath!, chatRoots, { allowDirectory: true });
  expect(dirMatch?.root).toBe("workspace");
  expect(dirMatch?.target).toBe("directory");
  expect(dirMatch?.matchedBy).toBe("exact-absolute");
  expect(dirMatch?.projectRoot?.primary).toBe(false);
});

it("disambiguates secondary project-group folders with identical basenames and finds deep secondary files past truncation", async () => {
  const primary = await largeTree("pi-fs-group-primary-");
  const base = await mkdtemp(join(tmpdir(), "pi-fs-group-same-"));
  temps.push(base);
  const alphaShared = join(base, "alpha", "shared");
  const betaShared = join(base, "beta", "shared");
  await writeFiles(alphaShared, ["top.ts", "deep/nested/unique-alpha.ts"]);
  await writeFiles(betaShared, ["top.ts", "deep/nested/unique-beta.ts"]);

  const roots = [
    { path: primary, name: "primary", primary: true },
    { path: alphaShared, name: "shared", primary: false },
    { path: betaShared, name: "shared", primary: false },
  ];

  const index = await getWorkspaceFileIndex(roots);
  expect(index.truncated).toBe(true);
  // Shallow top-level files from secondary folders survive primary truncation.
  expect(index.entries).toContainEqual({
    path: "alpha/shared/top.ts",
    kind: "file",
    absolutePath: join(alphaShared, "top.ts"),
  });
  expect(index.entries).toContainEqual({
    path: "beta/shared/top.ts",
    kind: "file",
    absolutePath: join(betaShared, "top.ts"),
  });

  const found = await searchWorkspaceFiles(roots, "unique-beta");
  expect(found.truncated).toBe(false);
  expect(found.entries[0]).toEqual({
    path: "beta/shared/deep/nested/unique-beta.ts",
    kind: "file",
    absolutePath: join(betaShared, "deep", "nested", "unique-beta.ts"),
  });
});
