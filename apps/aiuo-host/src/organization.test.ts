import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { createFileOrganization } from "./organization.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

it("keeps names, pins and archives across a restart and never replaces a damaged file", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "aiuo-host-org-"));
  dirs.push(dataDir);
  const store = createFileOrganization(dataDir);
  expect(store.read()).toEqual({ projectMeta: {}, sessionMeta: {} });
  store.patch({ kind: "session", key: "s1", patch: { pinned: true } });
  store.patch({ kind: "session", key: "s1", patch: { archived: true } });
  store.patch({ kind: "project", key: "\\\\?\\C:\\work\\", patch: { name: "Work" } });
  store.read().sessionMeta.s1!.pinned = false;
  const expected = { projectMeta: { "C:/work": { name: "Work" } }, sessionMeta: { s1: { pinned: true, archived: true } } };
  expect(store.read()).toEqual(expected);
  expect(createFileOrganization(dataDir).read()).toEqual(expected);

  const path = join(dataDir, "aiuo-host", "organization.json");
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o077).toBe(0);
  await writeFile(path, "{ damaged");
  const damaged = createFileOrganization(dataDir);
  expect(() => damaged.patch({ kind: "session", key: "s2", patch: { pinned: true } })).toThrow();
  expect(await readFile(path, "utf8")).toBe("{ damaged");
});
