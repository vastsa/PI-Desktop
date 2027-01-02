import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

/**
 * The production receiver the directory-location hotfix (issue #2113) builds
 * on, executed for real: the bundled plugin main process answers the channels
 * the rebuilt view relies on when a host location names a directory.
 *
 * The chat open flow used to send directories into `fm.read`, which refuses
 * them (`INVALID_PATH "path is a directory"`) — the failure the PR review
 * reproduced against this exact handler. The rebuilt view classifies the
 * target from the loaded parent listing (`fm.list`) and never dispatches the
 * read for a directory, so the contract pinned here is the production shape
 * both sides of that decision depend on: reads refuse directories in every
 * addressing mode, lists answer directories and refuse files, and ordinary
 * files are untouched.
 */

const FILE_MANAGER = resolve("resources/plugins/pi.file-manager");

function tempWorkspace(name) {
  const root = mkdtempSync(join(tmpdir(), `pi-fm-dir-${name}-`));
  mkdirSync(join(root, "examples"), { recursive: true });
  writeFileSync(join(root, "examples", "child.txt"), "child\n");
  writeFileSync(join(root, "test.ts"), "const visible = true;\n");
  return root;
}

function withPi(workspace, dataPath, run) {
  const previous = globalThis.pi;
  globalThis.pi = {
    workspace: { get: async () => workspace },
    plugin: {
      getDataPath: async () => dataPath,
      getSettings: async () => ({}),
      setSettings: async () => ({}),
    },
    // handleHello probes this with a bare typeof; an absent fs would throw.
    fs: {},
  };
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (previous === undefined) delete globalThis.pi;
      else globalThis.pi = previous;
    });
}

test("fm.read refuses directories in every addressing mode", async () => {
  const workspacePath = tempWorkspace("read");
  const outsideDir = mkdtempSync(join(tmpdir(), "pi-fm-dir-outside-"));
  mkdirSync(join(outsideDir, "run"), { recursive: true });
  try {
    await withPi({ path: workspacePath, name: "ws" }, join(outsideDir, "data"), async () => {
      const require = createRequire(import.meta.url);
      const plugin = require(join(FILE_MANAGER, "main.js"));

      const inProject = await plugin.onPanelInvoke("fm.read", {
        path: "examples",
        workspacePath,
      });
      assert.deepEqual(
        { ok: inProject.ok, code: inProject.code, message: inProject.message },
        { ok: false, code: "INVALID_PATH", message: "path is a directory" },
      );

      const scratch = await plugin.onPanelInvoke("fm.read", {
        path: join(outsideDir, "run"),
        external: true,
        workspacePath,
      });
      assert.deepEqual(
        { ok: scratch.ok, code: scratch.code, message: scratch.message },
        { ok: false, code: "INVALID_PATH", message: "path is a directory" },
      );
    });
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("fm.list answers for directories and refuses files", async () => {
  const workspacePath = tempWorkspace("list");
  try {
    await withPi({ path: workspacePath, name: "ws" }, join(workspacePath, "data"), async () => {
      const require = createRequire(import.meta.url);
      const plugin = require(join(FILE_MANAGER, "main.js"));

      const listing = await plugin.onPanelInvoke("fm.list", {
        path: "examples",
        workspacePath,
      });
      assert.equal(listing.ok, true, listing.message);
      assert.deepEqual(
        listing.entries.map((entry) => [entry.path, entry.isDirectory]),
        [["examples/child.txt", false]],
      );

      const fileListing = await plugin.onPanelInvoke("fm.list", {
        path: "test.ts",
        workspacePath,
      });
      assert.equal(fileListing.ok, false);
      assert.equal(fileListing.code, "INVALID_PATH");
    });
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("ordinary files still read through the same channels", async () => {
  const workspacePath = tempWorkspace("file");
  const outsideDir = mkdtempSync(join(tmpdir(), "pi-fm-file-outside-"));
  writeFileSync(join(outsideDir, "report.txt"), "external report\n");
  try {
    await withPi({ path: workspacePath, name: "ws" }, join(outsideDir, "data"), async () => {
      const require = createRequire(import.meta.url);
      const plugin = require(join(FILE_MANAGER, "main.js"));

      const inProject = await plugin.onPanelInvoke("fm.read", {
        path: "test.ts",
        workspacePath,
      });
      assert.equal(inProject.ok, true, inProject.message);
      assert.equal(inProject.kind, "text");
      assert.match(inProject.text, /const visible/);

      const external = await plugin.onPanelInvoke("fm.read", {
        path: join(outsideDir, "report.txt"),
        external: true,
        workspacePath,
      });
      assert.equal(external.ok, true, external.message);
      assert.match(external.text, /external report/);
    });
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("a session on the previous primary can browse and switch project folders", async () => {
  // Git actions refuse a root behind a symlink, and the macOS temp directory is one.
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "pi-fm-primary-")));
  try {
    const previous = join(temp, "previous");
    const primary = join(temp, "primary");
    const outside = join(temp, "outside");
    for (const folder of [previous, primary, outside]) mkdirSync(folder);
    writeFileSync(join(previous, "previous.txt"), "previous\n");
    writeFileSync(join(primary, "primary.txt"), "primary\n");
    const projectId = "promoted-root";
    const workspace = {
      path: previous,
      name: "previous",
      projectId,
      roots: [
        { path: previous, name: "previous", primary: false },
        { path: primary, name: "primary", primary: true },
      ],
    };
    await withPi(workspace, join(temp, "data"), async () => {
      const plugin = createRequire(import.meta.url)(join(FILE_MANAGER, "main.js"));
      const { root } = await plugin.onPanelInvoke("fm.hello", {});
      assert.equal(root.path, primary);
      const list = (expectedRoot, workspacePath = root.path) =>
        plugin.onPanelInvoke("fm.list", { path: "", expectedRoot, workspacePath });
      const select = (target, workspacePath = root.path) =>
        plugin.onPanelInvoke("fm.prefs.set", {
          workspacePath,
          partial: { projectRoots: { [`p:${projectId}`]: target } },
        });
      const assertListing = async (folder, file) => {
        const listing = await list(folder);
        assert.equal(listing.ok, true, listing.message);
        assert.deepEqual(listing.entries.map((entry) => entry.path), [file]);
      };

      // Use the first cold listing: a warm Git snapshot needs no ticket.
      const deferred = await plugin.onPanelInvoke("fm.list", {
        path: "", expectedRoot: primary, workspacePath: root.path, paged: true, deferGit: true,
      });
      assert.equal(deferred.ok, true, deferred.message);
      assert.deepEqual(deferred.entries.map(entry => entry.path), ["primary.txt"]);
      assert.ok(deferred.gitTicket);
      const search = async expectedRoot => {
        const page = await plugin.onPanelInvoke("fm.search", {
          query: ".txt", expectedRoot, workspacePath: root.path,
        });
        assert.equal(page.ok, true, page.message);
        assert.equal(page.done, true);
        return page.matches.map(match => match.path);
      };
      assert.deepEqual(await search(primary), ["primary.txt"]);
      const switched = await select(previous);
      assert.equal(switched.ok, true, switched.message);
      await assertListing(previous, "previous.txt");
      assert.deepEqual(await search(previous), ["previous.txt"]);
      const staleBadges = await plugin.onPanelInvoke("fm.listGit", {
        path: "", workspacePath: root.path, expectedRoot: previous, ticket: deferred.gitTicket,
      });
      assert.equal(staleBadges.code, "WORKSPACE_CHANGED", "a badge ticket cannot cross roots");
      const git = { workspacePath: root.path, projectId, rootPath: previous };
      const sync = await plugin.onPanelInvoke("fm.git.syncInfo", git);
      assert.equal(sync.ok, true, sync.message);
      assert.equal((await plugin.onPanelInvoke("fm.git.syncInfo", { ...git, rootPath: primary })).code, "GIT_STALE");
      assert.equal((await plugin.onPanelInvoke("fm.git.syncInfo", { ...git, projectId: "other" })).code, "GIT_STALE");
      assert.equal((await list(primary)).code, "WORKSPACE_CHANGED", "stale selected root");
      assert.equal((await list(previous, previous)).code, "WORKSPACE_CHANGED", "stale project identity");
      assert.equal((await select(primary, previous)).code, "WORKSPACE_CHANGED", "stale folder selection");
      const escaped = await plugin.onPanelInvoke("fm.read", {
        workspacePath: root.path,
        expectedRoot: previous,
        path: "../primary/primary.txt",
      });
      assert.equal(escaped.ok, false, "a registered sibling is still outside the selected root");

      assert.equal((await select(primary)).ok, true);
      await assertListing(primary, "primary.txt");
      // Preferences are hints: only the current host roots can be selected.
      await select(outside);
      assert.equal((await list(outside)).code, "WORKSPACE_CHANGED");
      await assertListing(primary, "primary.txt");
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("the main.js identity the boundary tests exercise is the vendored one", () => {
  // The receiver above is loaded from the resource directory shipped in the
  // app; a stray development copy would silently test something else.
  const require = createRequire(import.meta.url);
  const mainPath = join(FILE_MANAGER, "main.js");
  assert.ok(
    require.resolve(mainPath).includes(join("resources", "plugins", "pi.file-manager")),
  );
  assert.equal(dirname(mainPath), FILE_MANAGER);
});
