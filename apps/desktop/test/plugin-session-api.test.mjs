import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => child.connected && child.send(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function writePlugin({ id, permissions, main, sessionSources = [{ id: "legacy" }] }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      contributes: { sessionSources },
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

async function runCommand(runtime, id) {
  const command = runtime.getCommands().find((entry) => entry.id === id);
  assert.ok(command, `command not registered: ${id}`);
  await command.run();
}

test("plugin session API enforces own permissions and declared sources", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      list: async (pluginId, input) => {
        calls.push(["list", pluginId, input]);
        return { items: [] };
      },
      get: async () => ({ sessionId: "s1" }),
      listMessages: async () => ({ items: [] }),
      import: async (pluginId, input) => {
        calls.push(["import", pluginId, input]);
        return { sessionId: "host-generated", imported: true, skipped: false };
      },
      importBatch: async () => ({ results: [], imported: 0, skipped: 0, failed: 0 }),
      rename: async () => ({ updated: true }),
      delete: async () => ({ deleted: true }),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });

  const dir = writePlugin({
    id: "demo.session",
    permissions: ["session.import", "session.read.own"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "exercise",
            title: "Exercise",
            run: async () => {
              await pi.session.import({
                source: "legacy",
                externalId: "external-1",
                title: "Imported",
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:01Z",
                messages: [{ role: "user", content: "hello", createdAt: "2026-01-01T00:00:00Z" }]
              });
              await pi.session.list({ source: "legacy" });
              try { await pi.session.list({ source: "undeclared" }); }
              catch (error) { await pi.ui.showToast("source:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import", "session.read.own"]);
  await runCommand(runtime, "exercise");
  assert.equal(calls[0][0], "import");
  assert.equal(calls[0][1], "demo.session");
  assert.equal(calls[0][2].sourceLabel, "legacy");
  assert.deepEqual(calls[1], ["list", "demo.session", { source: "legacy", scope: "own" }]);
  assert.match(runtime.drainToasts().at(-1) ?? "", /source:PERMISSION_DENIED/);
});

test("plugin session payload validation rejects invalid roles before host dispatch", async (t) => {
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      import: async () => {
        throw new Error("host should not receive invalid input");
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.invalid-session",
    permissions: ["session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "invalid",
            title: "Invalid",
            run: async () => {
              try {
                await pi.session.import({
                  source: "legacy",
                  externalId: "bad",
                  title: "Bad",
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:01Z",
                  messages: [{ role: "system", content: "no", createdAt: "2026-01-01T00:00:00Z" }]
                });
              } catch (error) { await pi.ui.showToast(error.code); }
              try { await pi.session.import("not-an-object"); }
              catch (error) { await pi.ui.showToast("shape:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import"]);
  await runCommand(runtime, "invalid");
  assert.deepEqual(runtime.drainToasts(), ["INVALID_PARAMS", "shape:INVALID_PARAMS"]);
});

test("plugin can explicitly create a project id and import into it", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    project: {
      create: async (pluginId, input) => {
        calls.push(["project", pluginId, input]);
        return { projectId: 7, path: input.path, name: "Imported project" };
      },
    },
    session: {
      import: async (pluginId, input) => {
        calls.push(["import", pluginId, input]);
        return { sessionId: "bound-session", imported: true, skipped: false };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.project-import",
    permissions: ["project.create", "session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "bind",
            title: "Bind",
            run: async () => {
              const project = await pi.project.create({ path: "/tmp/imported-project" });
              await pi.session.import({
                source: "legacy",
                externalId: "bound-1",
                title: "Bound",
                projectId: project.projectId,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:01Z",
                messages: [{ role: "user", content: "hello", createdAt: "2026-01-01T00:00:00Z" }]
              });
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["project.create", "session.import"]);
  await runCommand(runtime, "bind");
  assert.deepEqual(calls.map(([kind, pluginId, input]) => [kind, pluginId, input.path ?? input.projectId]), [
    ["project", "demo.project-import", "/tmp/imported-project"],
    ["import", "demo.project-import", 7],
  ]);
});

test("project binding requires the project permission", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    project: {
      create: async () => calls.push("project"),
    },
    session: {
      import: async () => calls.push("import"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.project-permission",
    permissions: ["session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "denied",
            title: "Denied",
            run: async () => {
              try { await pi.project.create({ path: "/tmp/project" }); }
              catch (error) { await pi.ui.showToast("create:" + error.code); }
              try {
                await pi.session.import({
                  source: "legacy",
                  externalId: "bound-1",
                  title: "Bound",
                  projectId: 7,
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:01Z",
                  messages: [{ role: "user", content: "hello", createdAt: "2026-01-01T00:00:00Z" }]
                });
              } catch (error) { await pi.ui.showToast("import:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import"]);
  await runCommand(runtime, "denied");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), [
    "create:PERMISSION_DENIED",
    "import:PERMISSION_DENIED",
  ]);
});

test("plugin session read, update, and delete permissions are independent", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      list: async () => calls.push("list"),
      rename: async () => calls.push("rename"),
      delete: async () => calls.push("delete"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.session-permissions",
    permissions: ["session.import"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "permissions",
            title: "Permissions",
            run: async () => {
              for (const [name, call] of [
                ["read", () => pi.session.list()],
                ["update", () => pi.session.rename({ sessionId: "s1", title: "Renamed" })],
                ["archive", () => pi.session.setArchived({ sessionId: "s1", archived: true })],
                ["delete", () => pi.session.delete({ sessionId: "s1" })]
              ]) {
                try { await call(); }
                catch (error) { await pi.ui.showToast(name + ":" + error.code); }
              }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.import"]);
  await runCommand(runtime, "permissions");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), [
    "read:PERMISSION_DENIED",
    "update:PERMISSION_DENIED",
    "archive:PERMISSION_DENIED",
    "delete:PERMISSION_DENIED",
  ]);
});

test("session.setArchived requires session.update.all and forwards an explicit boolean", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      setArchived: async (pluginId, input) => {
        calls.push([pluginId, input]);
        return { ...input, updated: true };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.session-archive",
    permissions: ["session.update.all"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "archive",
            title: "Archive",
            run: async () => {
              const result = await pi.session.setArchived({ sessionId: "s1", archived: true });
              await pi.ui.showToast("archived:" + result.archived);
              try { await pi.session.setArchived({ sessionId: "s1", archived: "true" }); }
              catch (error) { await pi.ui.showToast("invalid:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.update.all"]);
  await runCommand(runtime, "archive");
  assert.deepEqual(calls, [["demo.session-archive", { sessionId: "s1", archived: true }]]);
  assert.deepEqual(runtime.drainToasts(), ["archived:true", "invalid:INVALID_PARAMS"]);
});

test("failed session.setArchived calls do not emit a success audit record", async (t) => {
  const audits = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    audit: entry => audits.push(entry),
    session: {
      setArchived: async () => { throw Object.assign(new Error("missing session"), { code: "NOT_FOUND" }); },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.session-archive-failure",
    permissions: ["session.update.all"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "archive",
            title: "Archive",
            run: async () => {
              try { await pi.session.setArchived({ sessionId: "missing", archived: true }); }
              catch (error) { await pi.ui.showToast("failed:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.update.all"]);
  await runCommand(runtime, "archive");
  assert.deepEqual(runtime.drainToasts(), ["failed:NOT_FOUND"]);
  assert.equal(audits.some(entry => entry.api === "session.setArchived" && entry.ok === true), false);
});

test("plugin auto-title APIs require the narrow permission and forward only bounded inputs", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      getAutoTitleContext: async (pluginId, input) => {
        calls.push(["context", pluginId, input]);
        return {
          sessionId: input.sessionId,
          expectedTitle: "New task",
          userPrompt: "Summarize this work",
          assistantReply: "Updated the session title flow",
        };
      },
      setAutoTitle: async (pluginId, input) => {
        calls.push(["set", pluginId, input]);
        return { updated: true };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.auto-title",
    permissions: ["session.autoTitle"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "title",
            title: "Title",
            run: async () => {
              const context = await pi.session.getAutoTitleContext({ sessionId: "s1" });
              await pi.ui.showToast("prompt:" + context.userPrompt);
              const result = await pi.session.setAutoTitle({
                sessionId: "s1", expectedTitle: context.expectedTitle, title: "Concise title"
              });
              await pi.ui.showToast("updated:" + result.updated);
              try {
                await pi.session.setAutoTitle({
                  sessionId: "s1", expectedTitle: "New task", title: "界".repeat(81)
                });
              } catch (error) { await pi.ui.showToast("long:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.autoTitle"]);
  await runCommand(runtime, "title");
  assert.deepEqual(calls, [
    ["context", "demo.auto-title", { sessionId: "s1" }],
    ["set", "demo.auto-title", {
      sessionId: "s1",
      expectedTitle: "New task",
      title: "Concise title",
    }],
  ]);
  assert.deepEqual(runtime.drainToasts(), [
    "prompt:Summarize this work",
    "updated:true",
    "long:LIMIT_EXCEEDED",
  ]);
});

test("plugin auto-title APIs are refused without session.autoTitle", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      getAutoTitleContext: async () => calls.push("context"),
      setAutoTitle: async () => calls.push("set"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.auto-title-denied",
    permissions: [],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "denied",
            title: "Denied",
            run: async () => {
              for (const [name, call] of [
                ["context", () => pi.session.getAutoTitleContext({ sessionId: "s1" })],
                ["set", () => pi.session.setAutoTitle({
                  sessionId: "s1", expectedTitle: "New task", title: "Title"
                })],
              ]) {
                try { await call(); }
                catch (error) { await pi.ui.showToast(name + ":" + error.code); }
              }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, []);
  await runCommand(runtime, "denied");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), [
    "context:PERMISSION_DENIED",
    "set:PERMISSION_DENIED",
  ]);
});

test("plugin usage listTurns requires usage.read and forwards the plugin id", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    usage: {
      listTurns: async (pluginId, input) => {
        calls.push(["listTurns", pluginId, input]);
        return { turns: [{ turnId: "t2", inputTokens: 100 }], nextCursor: null };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.usage",
    permissions: ["usage.read"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "read-usage",
            title: "Read usage",
            run: async () => {
              const page = await pi.usage.listTurns({ fromMs: 1, toMs: 2, limit: 7 });
              await pi.ui.showToast("rows:" + page.turns.length);
              await pi.usage.listTurns({ limit: 5, projectId: 3, sessionId: "s2", cursor: "abc" });
              for (const [name, call] of [
                ["badWindow", () => pi.usage.listTurns({ fromMs: 0, toMs: 1 + 365 * 86400000 })],
                ["badOrder", () => pi.usage.listTurns({ fromMs: 10, toMs: 1 })],
                ["badFromOnly", () => pi.usage.listTurns({ fromMs: 0 })],
                ["badLimit", () => pi.usage.listTurns({ limit: 0 })],
                ["badProject", () => pi.usage.listTurns({ projectId: "seven" })],
                ["badFrom", () => pi.usage.listTurns({ fromMs: -1 })]
              ]) {
                try { await call(); }
                catch (error) { await pi.ui.showToast(name + ":" + error.code); }
              }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["usage.read"]);
  await runCommand(runtime, "read-usage");
  // Authorized calls forward with the plugin id and only the normalized fields.
  assert.deepEqual(calls, [
    ["listTurns", "demo.usage", { fromMs: 1, toMs: 2, limit: 7 }],
    ["listTurns", "demo.usage", { limit: 5, projectId: 3, sessionId: "s2", cursor: "abc" }],
  ]);
  assert.deepEqual(runtime.drainToasts(), [
    "rows:1",
    "badWindow:INVALID_PARAMS",
    "badOrder:INVALID_PARAMS",
    "badFromOnly:INVALID_PARAMS",
    "badLimit:INVALID_PARAMS",
    "badProject:INVALID_PARAMS",
    "badFrom:INVALID_PARAMS",
  ]);
});

test("plugin usage listTurns is refused without the usage.read permission", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    usage: {
      listTurns: async () => calls.push("listTurns"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.usage-denied",
    permissions: ["session.read.own"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "peek",
            title: "Peek",
            run: async () => {
              try { await pi.usage.listTurns(); }
              catch (error) { await pi.ui.showToast("listTurns:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.read.own"]);
  await runCommand(runtime, "peek");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), ["listTurns:PERMISSION_DENIED"]);
});

test("session .all grants reach the host as scope all while .own stays own", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      get: async (pluginId, input) => {
        calls.push([pluginId, input]);
        return { sessionId: "s1" };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const main = `
    module.exports = {
      async onLoad() {
        await pi.commands.register({
          id: "read",
          title: "Read",
          run: async () => { await pi.session.get({ sessionId: "s1" }); }
        });
      }
    };
  `;
  const own = writePlugin({ id: "demo.own", permissions: ["session.read.own"], main });
  await runtime.loadFromPath(own, ["session.read.own"]);
  await runCommand(runtime, "read");
  await runtime.unload("demo.own");

  // Declaring both never widens `.own` by accident: `.all` simply wins.
  const both = writePlugin({
    id: "demo.both",
    permissions: ["session.read.own", "session.read.all"],
    main,
  });
  await runtime.loadFromPath(both, ["session.read.own", "session.read.all"]);
  await runCommand(runtime, "read");

  assert.deepEqual(calls, [
    ["demo.own", { sessionId: "s1", scope: "own" }],
    ["demo.both", { sessionId: "s1", scope: "all" }],
  ]);
});

test("a plugin cannot choose its own session scope", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      get: async (pluginId, input) => {
        calls.push([pluginId, input]);
        return { sessionId: "s1" };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.smuggle",
    permissions: ["session.read.own"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "smuggle",
            title: "Smuggle",
            run: async () => { await pi.session.get({ sessionId: "s1", scope: "all" }); }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.read.own"]);
  await runCommand(runtime, "smuggle");
  assert.deepEqual(calls, [["demo.smuggle", { sessionId: "s1", scope: "own" }]]);
});

test("message-level writes need an .all grant and forward the host scope", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      appendMessage: async (pluginId, input) => {
        calls.push(["append", pluginId, input]);
        return { messageId: "m1" };
      },
      replaceMessages: async (pluginId, input) => {
        calls.push(["replace", pluginId, input]);
        return { messageCount: 1 };
      },
      deleteMessage: async (pluginId, input) => {
        calls.push(["delete", pluginId, input]);
        return { deleted: true, deletedCount: 1 };
      },
      truncateFrom: async (pluginId, input) => {
        calls.push(["truncate", pluginId, input]);
        return { keptCount: 0, discardedCount: 1 };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.message-writer",
    permissions: ["session.update.all", "session.delete.all"],
    main: `
      const message = { role: "user", content: "hi", createdAt: "2026-01-01T00:00:01Z" };
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "write",
            title: "Write",
            run: async () => {
              await pi.session.appendMessage({ sessionId: "s1", message });
              await pi.session.replaceMessages({ sessionId: "s1", messages: [message] });
              await pi.session.deleteMessage({ sessionId: "s1", messageId: "m1" });
              await pi.session.truncateFrom({ sessionId: "s1", keepCount: 0 });
              // A retained scope field is dropped, never forwarded.
              await pi.session.appendMessage({ sessionId: "s1", scope: "own", message });
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.update.all", "session.delete.all"]);
  await runCommand(runtime, "write");

  const message = { role: "user", content: "hi", createdAt: "2026-01-01T00:00:01Z" };
  assert.deepEqual(calls, [
    ["append", "demo.message-writer", { sessionId: "s1", message, scope: "all" }],
    ["replace", "demo.message-writer", { sessionId: "s1", messages: [message], scope: "all" }],
    ["delete", "demo.message-writer", { sessionId: "s1", messageId: "m1", scope: "all" }],
    ["truncate", "demo.message-writer", { sessionId: "s1", keepCount: 0, scope: "all" }],
    ["append", "demo.message-writer", { sessionId: "s1", message, scope: "all" }],
  ]);
});

test("message-level writes are refused without an .all grant", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      appendMessage: async () => calls.push("append"),
      replaceMessages: async () => calls.push("replace"),
      deleteMessage: async () => calls.push("delete"),
      truncateFrom: async () => calls.push("truncate"),
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.reader",
    permissions: ["session.read.own"],
    main: `
      const message = { role: "user", content: "hi", createdAt: "2026-01-01T00:00:01Z" };
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "try-write",
            title: "Try write",
            run: async () => {
              for (const [name, call] of [
                ["append", () => pi.session.appendMessage({ sessionId: "s1", message })],
                ["replace", () => pi.session.replaceMessages({ sessionId: "s1", messages: [message] })],
                ["delete", () => pi.session.deleteMessage({ sessionId: "s1", messageId: "m1" })],
                ["truncate", () => pi.session.truncateFrom({ sessionId: "s1", keepCount: 0 })]
              ]) {
                try { await call(); }
                catch (error) { await pi.ui.showToast(name + ":" + error.code); }
              }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.read.own"]);
  await runCommand(runtime, "try-write");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), [
    "append:PERMISSION_DENIED",
    "replace:PERMISSION_DENIED",
    "delete:PERMISSION_DENIED",
    "truncate:PERMISSION_DENIED",
  ]);
});

test("message-level write bounds are rejected before host dispatch", async (t) => {
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    session: {
      appendMessage: async (pluginId, input) => {
        calls.push(["append", pluginId, input]);
        return { messageId: "m1" };
      },
      truncateFrom: async (pluginId, input) => {
        calls.push(["truncate", pluginId, input]);
        return { keptCount: 0, discardedCount: 0 };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    id: "demo.bounds",
    permissions: ["session.update.all", "session.delete.all"],
    main: `
      const ok = { role: "user", content: "hi", createdAt: "2026-01-01T00:00:01Z" };
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "bounds",
            title: "Bounds",
            run: async () => {
              const cases = [
                ["role", () => pi.session.appendMessage({ sessionId: "s1", message: { ...ok, role: "system" } })],
                ["content", () => pi.session.appendMessage({ sessionId: "s1", message: { ...ok, content: "x".repeat(512 * 1024 + 1) } })],
                ["time", () => pi.session.appendMessage({ sessionId: "s1", message: { ...ok, createdAt: "yesterday" } })],
                ["count", () => pi.session.replaceMessages({ sessionId: "s1", messages: Array.from({ length: 2001 }, () => ok) })],
                ["truncate", () => pi.session.truncateFrom({ sessionId: "s1" })],
                ["session", () => pi.session.appendMessage({ sessionId: "", message: ok })]
              ];
              for (const [name, call] of cases) {
                try { await call(); }
                catch (error) { await pi.ui.showToast(name + ":" + error.code); }
              }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["session.update.all", "session.delete.all"]);
  await runCommand(runtime, "bounds");
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.drainToasts(), [
    "role:INVALID_PARAMS",
    "content:LIMIT_EXCEEDED",
    "time:INVALID_PARAMS",
    "count:LIMIT_EXCEEDED",
    "truncate:INVALID_PARAMS",
    "session:INVALID_PARAMS",
  ]);
});
