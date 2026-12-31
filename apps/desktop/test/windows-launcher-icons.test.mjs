import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWindowsIconLoader } from "../electron/main/windows-launcher-icons.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

test("visible icons share extraction, reject invalid data and never probe UNC icon files", async () => {
  const calls = [];
  const load = createWindowsIconLoader("unused", async (key) => {
    calls.push(key);
    if (key === "missing") throw new Error("gone");
    return key === "invalid" ? Buffer.alloc(100000) : png;
  }, async () => "fallback");
  const entry = { shellKey: "good", launchTarget: "C:\\tool.exe" };
  const urls = await Promise.all([load(entry), load(entry)]);
  assert.equal(urls[0], urls[1]);
  assert.match(await load(entry), /^data:image\/png/);
  assert.equal(await load({ ...entry, iconPath: "\\\\server\\icon.ico" }), null);
  assert.equal(await load({ ...entry, shellKey: "invalid" }), "fallback");
  assert.equal(await load({ ...entry, shellKey: "missing" }), "fallback");
  assert.deepEqual(calls, ["good", "invalid", "missing"]);
});

test("Windows cache survives restart and invalidates on shortcut and icon index changes", { skip: process.platform !== "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "launcher-icons-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const entry = { shellKey: "app", shortcutPath: join(root, "Tool.lnk"), launchTarget: join(root, "tool.exe") };
  await writeFile(entry.shortcutPath, "original");
  await writeFile(entry.launchTarget, "target");
  const calls = [];
  const restart = () => createWindowsIconLoader(root, async key => { calls.push(key); return png; }, async () => null);
  await restart()(entry);
  assert.match(await restart()(entry), /^data:image\/png/);
  assert.equal(calls.length, 1);
  await restart()({ ...entry, iconIndex: 3 });
  await writeFile(entry.shortcutPath, "changed shortcut");
  await restart()(entry);
  assert.equal(calls.length, 3);
});
