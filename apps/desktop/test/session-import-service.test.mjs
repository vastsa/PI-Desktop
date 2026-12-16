import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

register(new URL("helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionImportService } = await import(
  "../electron/main/importers/session-import-service.ts"
);
const { materializeImportedImages } = await import("../electron/main/importers/imported-images.ts");

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/V0AAAAASUVORK5CYII=", "base64",
);
const inlineImage = { dataUrl: `data:image/png;base64,${png.toString("base64")}` };

const make = (externalId, projectPath = null, archived = false) => ({
  source: "codex", externalId, title: externalId, projectPath, archived,
  model: null, createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z", messageCount: 1,
  filePath: "private/session.jsonl.zst", codexSource: { root: "private" },
});
const select = (externalId, targetProjectPath) => ({
  source: "codex", externalId,
  ...(targetProjectPath === undefined ? {} : { targetProjectPath }),
});

test("rejects unscanned selections, skips absent explicit folders, and continues the batch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-import-batch-"));
  try {
    const existing = join(root, "dir");
    const missing = join(root, "missing");
    await mkdir(existing);
    const candidates = [
      make("broken"), make("override"), make("missing", null), make("archive", missing, true),
    ];
    const saved = [];
    const service = createSessionImportService({
      dataDir: root,
      scan: async () => ({ sessions: candidates, truncated: {} }),
      convert: async (candidate) => {
        if (candidate.externalId === "broken") throw new Error("private diagnostic");
        return { session: { id: candidate.externalId, projectPath: candidate.projectPath }, messages: [] };
      },
    });
    const listing = await service.scan();
    assert.equal(listing.sessions.find(({externalId}) => externalId === "archive").archived, true);
    assert.ok(listing.sessions.every((x) => !("filePath" in x) && !("codexSource" in x)));
    const write = async (item) => { saved.push(item.session); return true; };
    const result = await service.run([
      select("broken"), select("unknown"), select("missing", missing),
      select("override", existing), select("archive"),
    ], write);
    assert.equal(result.imported, 2);
    assert.equal(result.failed, 3);
    assert.deepEqual(result.entries.map((x) => x.code), [
      "IMPORT_FAILED", "INVALID_SELECTION", "PROJECT_PATH_UNAVAILABLE", undefined, "PROJECT_PATH_UNAVAILABLE",
    ]);
    assert.deepEqual(saved.map((x) => x.id), ["override", "archive"]);
    assert.equal(saved[1].projectPath, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports per-chat attachment counts and keeps importing valid media", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-import-partial-images-"));
  try {
    const workspace = join(root, "project");
    const valid = join(workspace, "valid.png");
    const untrusted = join(root, "untrusted.png");
    const unsupported = join(workspace, "unsupported.svg");
    const missing = join(workspace, "missing.png");
    await mkdir(workspace);
    await Promise.all([writeFile(valid, png), writeFile(untrusted, png), writeFile(unsupported, png)]);
    const candidates = [make("partial", workspace), make("complete", workspace), make("pathless", missing)];
    const saved = new Map();
    const service = createSessionImportService({
      dataDir: root,
      scan: async () => ({ sessions: candidates, truncated: {} }),
      convert: async ({ externalId, projectPath }) => ({
        session: { id: externalId, projectPath },
        messages: [{ id: "message", sourceImages: externalId === "partial"
          ? [{ path: valid }, { path: missing }, { path: unsupported }, { path: untrusted }, inlineImage]
          : externalId === "pathless" ? [{ path: missing }] : [inlineImage] }],
      }),
      prepareAttachments: materializeImportedImages,
    });
    await service.scan();
    const result = await service.run(candidates.map(({ externalId }) => select(externalId)), async ({ session, messages }) => {
      saved.set(session.id, messages[0]);
      return true;
    });

    assert.equal(result.imported, 3);
    assert.deepEqual(result.entries.map(({ code, missingAttachments, attachmentWarnings }) => ({
      code, missingAttachments, attachmentWarnings,
    })), [
      { code: "ATTACHMENTS_PARTIAL", missingAttachments: 3, attachmentWarnings: { missing: 1, unsupported: 2, unreadable: 0 } },
      { code: undefined, missingAttachments: undefined, attachmentWarnings: undefined },
      { code: "PROJECT_PATH_UNAVAILABLE", missingAttachments: 1, attachmentWarnings: { missing: 1, unsupported: 0, unreadable: 0 } },
    ]);
    assert.equal(saved.get("partial").attachments.length, 1);
    assert.ok(!("sourceImages" in saved.get("partial")));
    assert.deepEqual(await readFile(join(root, saved.get("partial").attachments[0].ref)), png);
    assert.equal(saved.get("complete").attachments.length, 1);
    assert.equal(saved.get("pathless").attachments, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("counts an attachment store failure separately from an absent source", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-import-unwritable-images-"));
  try {
    await writeFile(join(root, "attachments"), "not a directory");
    const session = {
      session: { projectPath: root },
      messages: [{ sourceImages: [inlineImage, { path: join(root, "missing.png") }] }],
    };
    assert.deepEqual(await materializeImportedImages(root, session), { missing: 1, unsupported: 0, unreadable: 1 });
    assert.ok(!("sourceImages" in session.messages[0]));
    assert.equal(session.messages[0].attachments, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("moving an imported chat preserves attachments in the source project", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-import-destination-"));
  try {
    const source = join(root, "source");
    const destination = join(root, "destination");
    await Promise.all([mkdir(source), mkdir(destination)]);
    const imagePath = join(source, "screenshot.png");
    await writeFile(imagePath, png);
    const candidate = make("move", source);
    const service = createSessionImportService({
      dataDir: root,
      scan: async () => ({ sessions: [candidate], truncated: {} }),
      convert: async ({ externalId, projectPath }) => ({
        session: { id: externalId, projectPath },
        messages: [{ id: "message", sourceImages: [{ path: imagePath }] }],
      }),
      prepareAttachments: materializeImportedImages,
    });
    await service.scan();
    let saved;
    const result = await service.run([select("move", destination)], async (session) => {
      saved = session;
      return true;
    });
    assert.equal(result.imported, 1);
    assert.equal(saved.session.projectPath, destination);
    assert.equal(saved.messages[0].attachments[0].name, "screenshot.png");
    assert.equal(result.entries[0].missingAttachments, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rechecks existing Codex chats once per batch and reports the actual branch", async () => {
  const candidates = [make("known"), make("new")];
  const prepared = [];
  const saved = [];
  let listAvailable = true;
  const service = createSessionImportService({
    dataDir: "unused",
    scan: async () => ({ sessions: candidates, truncated: {} }),
    existingSessions: async () => {
      if (!listAvailable) throw new Error("host session list unavailable");
      return new Set(["import-codex-known"]);
    },
    convert: async ({ externalId }) => ({ session: { id: `import-codex-${externalId}` }, messages: [] }),
    prepareAttachments: async (_dataDir, { session }) => {
      prepared.push(session.id);
      return { missing: 0, unsupported: 0, unreadable: 0 };
    },
  });
  const save = async ({ session }) => {
    saved.push(session.id);
    return session.id === "import-codex-new"
      ? true
      : { imported: false, sessionId: "import-codex-branch" };
  };
  await service.scan();
  const result = await service.run([select("known"), select("new"), select("new")], save);
  assert.deepEqual(result.entries.map(({ status, sessionId }) => [status, sessionId]), [
    ["skipped", "import-codex-branch"], ["imported", "import-codex-new"], ["skipped", "import-codex-new"],
  ]);
  assert.deepEqual(prepared, ["import-codex-known", "import-codex-new"]);
  assert.deepEqual(saved, prepared);

  listAvailable = false;
  const fallback = await service.run([select("known")], save);
  assert.equal(fallback.skipped, 1);
  assert.deepEqual(prepared, ["import-codex-known", "import-codex-new", "import-codex-known"]);
  assert.deepEqual(saved, prepared);
});
