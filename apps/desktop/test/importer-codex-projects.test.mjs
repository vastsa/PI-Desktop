import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

test("reads current Desktop project assignments and respects standalone chats", async () => {
  const { applyCodexDesktopProjects } = await import("../electron/main/importers/codex-desktop-projects.ts");
  const root = await mkdtemp(join(tmpdir(), "pi-codex-projects-"));
  const file = join(root, ".codex-global-state.sqlite");
  try {
    const newPath = join(root, "current-project");
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE settings (scope TEXT, key TEXT, value TEXT)");
      const insert = db.prepare("INSERT INTO settings VALUES ('local', ?, ?)");
      insert.run("local-projects", JSON.stringify({ "local-id": { name: "Named project", rootPaths: [newPath] } }));
      insert.run("thread-project-assignments", JSON.stringify({ assigned: { projectKind: "local", projectId: "local-id" } }));
      insert.run("projectless-thread-ids", JSON.stringify(["assigned", "standalone"]));
    } finally {
      db.close();
    }
    const sessions = new Map([
      ["assigned", { projectPath: join(root, "deleted-folder") }],
      ["standalone", { projectPath: join(root, "generated-workspace") }],
    ]);
    await applyCodexDesktopProjects(root, sessions);
    assert.deepEqual(sessions.get("assigned"), { projectPath: newPath, projectLabel: "Named project" });
    assert.deepEqual(sessions.get("standalone"), { projectPath: null });
  } finally {
    await rm(file, { force: true });
    await rmdir(root);
  }
});
