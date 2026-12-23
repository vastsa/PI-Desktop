import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { deliverPluginViewReveal } = await import(
  "../electron/main/plugin-view-reveal-delivery.ts"
);

test("a sidebar reveal raises the main window before its one delivery", async () => {
  const order = [];
  const pending = Promise.withResolvers();
  const delivery = deliverPluginViewReveal({
    placement: "sidebar",
    revealMainWindow: async () => {
      order.push("reveal:start");
      await pending.promise;
      order.push("reveal:ready");
      return true;
    },
    send: () => order.push("send"),
  });
  await Promise.resolve();
  assert.deepEqual(order, ["reveal:start"]);
  pending.resolve();
  assert.deepEqual(await delivery, { activated: true });
  assert.deepEqual(order, ["reveal:start", "reveal:ready", "send"]);
});

test("a failed reveal still delivers the sidebar reveal exactly once", async () => {
  const sends = [];
  const result = await deliverPluginViewReveal({
    placement: "sidebar",
    revealMainWindow: async () => {
      throw new Error("no main window");
    },
    send: () => sends.push("sent"),
  });
  assert.deepEqual(result, { activated: false });
  assert.deepEqual(sends, ["sent"]);
});

test("a work panel reveal stays focus-neutral and sends once", async () => {
  let reveals = 0;
  const sends = [];
  const result = await deliverPluginViewReveal({
    placement: "workPanel",
    revealMainWindow: async () => {
      reveals += 1;
      return true;
    },
    send: () => sends.push("sent"),
  });
  assert.deepEqual(result, { activated: false });
  assert.equal(reveals, 0);
  assert.deepEqual(sends, ["sent"]);
});

test("the reused lifecycle reveal handles minimized, hidden and closed main windows", async () => {
  const lifecycle = await readFile(
    join(here, "../electron/main/bootstrap/app-lifecycle.ts"),
    "utf8",
  );
  const start = lifecycle.indexOf("async function revealMainWindowForUserAction");
  assert.ok(start >= 0, "lifecycle defines revealMainWindowForUserAction");
  const end = lifecycle.indexOf("function createWindowForLifecycle", start);
  const reveal = lifecycle.slice(start, end);
  assert.match(reveal, /await ensureWindow\(\)/);
  assert.match(reveal, /await waitForMenuRenderer\(window\)/);
  assert.match(reveal, /if \(window\.isMinimized\(\)\) window\.restore\(\)/);
  assert.match(reveal, /window\.show\(\)/);
  assert.match(reveal, /window\.focus\(\)/);
});

test("plugin services deliver sidebar reveals through the lifecycle main-window reveal", async () => {
  const services = await readFile(
    join(here, "../electron/main/services/plugin-services.ts"),
    "utf8",
  );
  const main = await readFile(join(here, "../electron/main/index.ts"), "utf8");
  assert.match(services, /revealMainWindow: \(\) => Promise<unknown> \| unknown;/);
  assert.match(
    services,
    /deliverPluginViewReveal\(\{[\s\S]*?placement,[\s\S]*?revealMainWindow,[\s\S]*?send:/,
  );
  assert.match(
    main,
    /revealMainWindow: \(\) => applicationLifecycle\?\.revealMainWindowForUserAction\(\) \?\? false,/,
  );
});
