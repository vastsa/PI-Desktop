import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as shared from "@pi-desktop/shared";

function fixture() {
  const removed = [];
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isLoadingMainFrame: () => false,
    postMessage(channel, payload, [port]) {
      assert.equal(channel, shared.IPC.event.composerBrowserElement);
      this.port = port;
      this.offer = payload;
    },
  });
  class MessageChannelMain {
    port1 = Object.assign(new EventEmitter(), {
      start() {}, close() {}, postMessage: value => { contents.reply = value; },
    });
    port2 = { send: data => this.port1.emit("message", { data }), close() {} };
  }
  const writing = Promise.withResolvers();
  const imports = {
    electron: { MessageChannelMain }, "@pi-desktop/shared": shared,
    "node:fs/promises": { unlink: async path => removed.push(path) },
    "./composer-paste": { saveComposerPasteFiles: () => writing.promise },
  };
  const source = readFileSync(new URL("../electron/main/browser-element-delivery.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
  const exports = {};
  new Function("require", "exports", outputText)(id => imports[id], exports);
  const cancel = new AbortController();
  const delivered = exports.deliverBrowserElement({ isDestroyed: () => false, webContents: contents },
    { sessionId: "one", markup: "<p>test</p>" }, cancel.signal, "/fixture", () => true);
  const grant = async () => {
    writing.resolve([{ path: "/fixture/picked.html" }]);
    await writing.promise;
  };
  return { contents, grant, cancel, delivered, removed };
}

test("slow storage cannot consume the acknowledgement window", async context => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { contents, grant, delivered, removed } = fixture();
  contents.port.send("picked.html");
  context.mock.timers.tick(9998);
  await grant();
  context.mock.timers.tick(20);
  assert(Date.now() > contents.offer.expiresAt && Date.now() < contents.reply.expiresAt);
  contents.port.send(true);
  assert.equal(await delivered, true);
  assert.deepEqual(removed, []);
  assert.equal(contents.listenerCount("did-navigate"), 0);
});

test("unclaimed files are removed on refusal, reload, or cancellation before the grant", async () => {
  for (const reason of ["refuse", "reload", "cancel"]) {
    const { contents, grant, delivered, removed, cancel } = fixture();
    contents.port.send("picked.html");
    if (reason === "cancel") cancel.abort();
    await grant();
    if (reason === "reload") contents.emit("did-navigate");
    if (reason === "refuse") contents.port.send(false);
    assert.equal(await delivered, false);
    assert.deepEqual(removed, ["/fixture/picked.html"]);
  }
});

test("no receiver times out without assuming success", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { delivered, contents } = fixture();
  context.mock.timers.tick(10000);
  assert.equal(await delivered, false);
  assert.equal(contents.listenerCount("destroyed"), 0);
});
