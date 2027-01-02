import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { sessionWorkspaceAccess } from "./workspace-access.js";

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "pi-ws-access-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("sessionWorkspaceAccess", () => {
  it("reads a temporary session's own scratch generated images while blocking other sessions", async () => {
    const dataDir = await tempDir();
    const ownScratch = join(dataDir, "scratch", "sess_1");
    const otherScratch = join(dataDir, "scratch", "sess_2");
    await mkdir(ownScratch, { recursive: true });
    await mkdir(otherScratch, { recursive: true });
    const ownImg = join(ownScratch, "generated-1.png");
    const otherImg = join(otherScratch, "generated-2.png");
    await writeFile(ownImg, PNG);
    await writeFile(otherImg, PNG);

    const access = sessionWorkspaceAccess(
      async (id) => ({ id }),
      { dataDir },
    );

    const result = await access.read("sess_1", ownImg);
    expect(result).toMatchObject({ kind: "image", size: PNG.length });
    expect((result as { dataUrl?: string }).dataUrl).toMatch(/^data:image\/png;base64,/);

    await expect(access.read("sess_1", otherImg)).rejects.toMatchObject({
      code: "REMOTE_PATH_FORBIDDEN",
    });
  });

  it("reads both workspace files and session scratch images when a project root exists", async () => {
    const base = await tempDir();
    const dataDir = join(base, "data");
    const workspace = join(base, "project");
    const ownScratch = join(dataDir, "scratch", "sess_proj");
    await mkdir(ownScratch, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const scratchImg = join(ownScratch, "generated-1.png");
    await writeFile(scratchImg, PNG);
    await writeFile(join(workspace, "note.txt"), "hello");

    const access = sessionWorkspaceAccess(
      async (id) => ({ id, projectPath: workspace }),
      { dataDir },
    );

    expect(await access.read("sess_proj", "note.txt")).toMatchObject({ kind: "text", content: "hello" });
    expect(await access.read("sess_proj", scratchImg)).toMatchObject({ kind: "image", size: PNG.length });
  });
});
