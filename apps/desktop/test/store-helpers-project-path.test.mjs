import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  promoteProjectPath,
  removeProjectPath,
  upsertWorkspace,
} = await import("../src/stores/helpers/store-helpers.ts");

test("promote and remove collapse local Windows path case variants", () => {
  const opened = promoteProjectPath(["C:\\Software\\AI"], "C:\\SoftWare\\AI");
  assert.deepEqual(opened, ["C:\\SoftWare\\AI"]);
  assert.deepEqual(removeProjectPath(opened, "c:/software/ai/"), []);
});

test("upsertWorkspace replaces a local case variant instead of appending", () => {
  const merged = upsertWorkspace(
    [{ path: "C:\\Software\\AI", name: "Software" }],
    { path: "C:\\SoftWare\\AI", name: "SoftWare", branch: "main" },
  );
  assert.deepEqual(merged, [
    { path: "C:\\SoftWare\\AI", name: "SoftWare", branch: "main" },
  ]);
});

test("promote and upsert keep case-sensitive remote identities distinct", () => {
  const paths = promoteProjectPath(["remote-project:alpha"], "remote-project:Alpha");
  assert.deepEqual(paths, ["remote-project:alpha", "remote-project:Alpha"]);
  assert.deepEqual(removeProjectPath(paths, "remote-project:Alpha"), ["remote-project:alpha"]);

  const workspaces = upsertWorkspace(
    [{ path: "remote-project:alpha", name: "alpha" }],
    { path: "remote-project:Alpha", name: "Alpha" },
  );
  assert.deepEqual(
    workspaces.map((workspace) => workspace.path),
    ["remote-project:alpha", "remote-project:Alpha"],
  );
});

test("promote and upsert keep case-sensitive local paths distinct", () => {
  const opened = promoteProjectPath(["/srv/App"], "/srv/app");
  assert.deepEqual(opened, ["/srv/App", "/srv/app"]);
  assert.deepEqual(removeProjectPath(opened, "/srv/app"), ["/srv/App"]);

  const workspaces = upsertWorkspace(
    [{ path: "/srv/App", name: "App" }],
    { path: "/srv/app", name: "app" },
  );
  assert.deepEqual(
    workspaces.map((workspace) => workspace.path),
    ["/srv/App", "/srv/app"],
  );
});
