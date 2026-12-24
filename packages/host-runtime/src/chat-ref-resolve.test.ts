import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";

const getWorkspaceFileListing = vi.hoisted(() => vi.fn());

vi.mock("./fs-index.js", () => ({ getWorkspaceFileListing }));

import { resolveChatFileRef } from "./chat-ref-resolve.js";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("does not resolve a shorthand from an incomplete workspace listing", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-ref-incomplete-listing-"));
  roots.push(root);
  const scratch = await mkdtemp(join(tmpdir(), "pi-chat-ref-incomplete-listing-scratch-"));
  roots.push(scratch);
  const candidate = "shallow/report.md";
  await mkdir(dirname(join(root, candidate)), { recursive: true });
  await writeFile(join(root, candidate), "report");
  await mkdir(dirname(join(scratch, candidate)), { recursive: true });
  await writeFile(join(scratch, candidate), "scratch report");
  getWorkspaceFileListing.mockResolvedValue({
    entries: [{ path: candidate, kind: "file" }],
    complete: false,
  });

  await expect(resolveChatFileRef("report.md", {
    project: [{ path: root, name: "project", primary: true }],
    scratch,
  })).resolves.toBeNull();
});
