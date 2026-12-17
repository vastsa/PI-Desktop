import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { register, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const id = "recoverable";
const legacy = `---\nname: ${id}\n---\nDormant mode.\n`;
const role = "---\nname: reviewer\ndescription: Review the work\n---\n";
function bundle(generation) {
  return {
    source: `name: ${id}\nlabel: ${generation}\npromptFile: prompts/main.md\nsubagents: [agents/reviewer.md]\n`,
    prompt: `${generation} prompt.\n`,
    agents: { "agents/reviewer.md": `${role}${generation} role.\n` },
  };
}

async function catalog(dir) {
  register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
  const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
  return createModeCatalogService({ dir });
}

async function fixture(t) {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "pi-mode-recovery-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mode = join(root, id);
  await fs.mkdir(join(mode, "prompts"), { recursive: true });
  await fs.mkdir(join(mode, "agents"));
  await fs.writeFile(join(mode, "mode.yaml"), bundle("Original").source);
  await fs.writeFile(join(mode, "prompts/main.md"), bundle("Original").prompt);
  await fs.writeFile(join(mode, "agents/reviewer.md"), bundle("Original").agents["agents/reviewer.md"]);
  await fs.writeFile(join(mode, "mode.md"), legacy);
  await fs.writeFile(join(mode, "notes.txt"), "Unmanaged, keep this.\n");
  return { root, mode };
}

const child = promisify(execFile);
async function run(root, operation, fault, expectedCode, breakpoint = "") {
  const result = await child(process.execPath, [fileURLToPath(import.meta.url), "--recovery-worker", root, operation, fault, breakpoint])
    .catch((error) => error);
  assert.equal(result.code ?? 0, expectedCode, result.stderr || result.message);
  return result.stdout.trim();
}

async function worker(root, operation, fault, breakpoint) {
  const mode = join(root, id);
  const stopAt = join(mode, "agents/reviewer.md");
  const [matchCall, filename] = breakpoint.split(":");
  let hit = false;
  // All other calls go to the real filesystem in the isolated child process.
  for (const [name, systemCall] of Object.entries({ rename: fs.rename, unlink: fs.unlink, link: fs.link })) {
    fs[name] = async (...args) => {
      const matches = filename ? name === matchCall && basename(args.at(-1)) === filename
        : args.some((arg) => resolve(arg) === stopAt);
      if (!hit && fault !== "none" && matches) {
        hit = true;
        if (fault === "exit-after") {
          await systemCall(...args);
          process.exit(79);
        }
        if (fault === "exit") process.exit(79);
        throw Object.assign(new Error("Injected filesystem error"), { code: "EIO" });
      }
      return systemCall(...args);
    };
  }
  syncBuiltinESMExports();
  const service = await catalog(root);
  if (operation === "read") {
    console.log(JSON.stringify(await service.readBundle(id)));
  } else if (operation === "catalog") {
    console.log(JSON.stringify(await service.catalog()));
  } else {
    try {
      if (operation === "copy") await service.copy(id, "duplicate");
      else if (operation === "update") await service.writeBundle(id, bundle("Updated"));
      else await service.remove(id);
    } catch (error) {
      if (fault === "error" && hit && error.code === "EIO") return;
      throw error;
    }
    if (fault !== "none") throw new Error("Filesystem breakpoint was not reached");
  }
}

if (process.argv[2] === "--recovery-worker") {
  await worker(...process.argv.slice(3));
} else {
  for (const [fault, breakpoint] of [["exit-after", "link:main.md"], ["exit", "rename:duplicate"]]) {
    test(`a copy interrupted at ${breakpoint} leaves the name free and a fresh process can retry`, async t => {
      const { root, mode } = await fixture(t);
      const copy = join(root, "duplicate");
      await run(root, "copy", fault, 79, breakpoint);
      await assert.rejects(fs.stat(copy), { code: "ENOENT" });
      const listing = JSON.parse(await run(root, "catalog", "none", 0));
      assert.equal(listing.modes.some(entry => entry.id === "duplicate"), false);
      assert.deepEqual(await fs.readdir(root), [id]);
      await run(root, "copy", "none", 0);
      assert.equal(await fs.readFile(join(copy, "prompts/main.md"), "utf8"), bundle("Original").prompt);
      assert.equal(await fs.readFile(join(copy, "agents/reviewer.md"), "utf8"), bundle("Original").agents["agents/reviewer.md"]);
      assert.equal(await fs.readFile(join(mode, "mode.yaml"), "utf8"), bundle("Original").source);
      assert.deepEqual((await fs.readdir(root)).sort(), ["duplicate", id]);
    });
  }

  test("catalog discovery never cleans a directory by its copy prefix alone", async t => {
    const { root } = await fixture(t);
    const dir = join(root, ".mode-bundle-txn-copy-duplicate");
    await fs.mkdir(dir);
    await fs.writeFile(join(dir, "new-0"), "User file");
    await (await catalog(root)).catalog();
    assert.equal(await fs.readFile(join(dir, "new-0"), "utf8"), "User file");
  });

  test("an interrupted copy cannot erase external changes or occupy a user directory", async t => {
    const { root } = await fixture(t);
    await run(root, "copy", "exit", 79, "rename:duplicate");
    const staged = join(root, ".mode-bundle-txn-copy-duplicate", "bundle", "prompts/main.md");
    await fs.writeFile(staged, "External edit");
    const target = join(root, "duplicate");
    await fs.mkdir(target);
    await fs.writeFile(join(target, "mine.txt"), "Keep");
    const service = await catalog(root);
    await assert.rejects(service.copy(id, "duplicate"));
    assert.equal(await fs.readFile(staged, "utf8"), "External edit");
    assert.deepEqual(await fs.readdir(target), ["mine.txt"]);
    assert.equal(await fs.readFile(join(target, "mine.txt"), "utf8"), "Keep");
  });

  test("a committed copy survives exit before cleanup and cannot be overwritten", async t => {
    const { root } = await fixture(t);
    await run(root, "copy", "exit-after", 79, "rename:duplicate");
    const service = await catalog(root);
    assert.equal((await service.readBundle("duplicate")).prompt, bundle("Original").prompt);
    await assert.rejects(service.copy(id, "duplicate"), { errorCode: "MODE_ALREADY_EXISTS" });
    assert.deepEqual((await fs.readdir(root)).sort(), ["duplicate", id]);
  });

  test("a failed update restores the previous bundle before returning EIO", async (t) => {
    const { root, mode } = await fixture(t);
    await run(root, "update", "error", 0);
    assert.equal(await fs.readFile(join(mode, "prompts/main.md"), "utf8"), bundle("Original").prompt);
    assert.deepEqual(JSON.parse(await run(root, "read", "none", 0)), bundle("Original"));
  });

  test("after exit during delete a fresh catalog recovers the complete previous bundle", async (t) => {
    const { root, mode } = await fixture(t);
    await run(root, "delete", "exit", 79);
    for (const name of ["mode.md", "mode.yaml", "prompts/main.md"]) await assert.rejects(fs.stat(join(mode, name)), { code: "ENOENT" });
    assert.deepEqual(JSON.parse(await run(root, "read", "none", 0)), bundle("Original"));
    assert.equal(await fs.readFile(join(mode, "mode.md"), "utf8"), legacy);
    assert.equal(await fs.readFile(join(mode, "notes.txt"), "utf8"), "Unmanaged, keep this.\n");
  });

  test("restart recovers even when both installation and rollback exit between link and unlink", async (t) => {
    const { root, mode } = await fixture(t);
    await run(root, "update", "exit-after", 79, "link:reviewer.md");
    assert.equal(await fs.readFile(join(mode, "prompts/main.md"), "utf8"), bundle("Updated").prompt);
    assert.equal((await fs.stat(join(mode, "agents/reviewer.md"))).nlink, 2);
    await run(root, "read", "exit-after", 79, "link:reviewer.md");
    assert.equal((await fs.stat(join(mode, "agents/reviewer.md"))).nlink, 2);
    assert.deepEqual(JSON.parse(await run(root, "read", "none", 0)), bundle("Original"));
    assert.equal(await fs.readFile(join(mode, "mode.md"), "utf8"), legacy);
    assert.deepEqual(await fs.readdir(root), [id]);
  });

  test("exiting after both entry points move but before commit restores YAML and dormant Markdown", async (t) => {
    const { root, mode } = await fixture(t);
    await run(root, "delete", "exit", 79, "rename:settled.json");
    for (const name of ["mode.yaml", "mode.md"]) await assert.rejects(fs.stat(join(mode, name)), { code: "ENOENT" });
    assert.deepEqual(JSON.parse(await run(root, "read", "none", 0)), bundle("Original"));
    assert.equal(await fs.readFile(join(mode, "mode.md"), "utf8"), legacy);
  });

  for (const operation of ["update", "delete"]) {
    test(`restart after interruption during committed ${operation} cleanup never rolls it back`, async (t) => {
      const { root, mode } = await fixture(t);
      await run(root, operation, "exit-after", 79, "unlink:old-0");
      if (operation === "update") {
        assert.deepEqual(JSON.parse(await run(root, "read", "none", 0)), bundle("Updated"));
      } else {
        const current = JSON.parse(await run(root, "catalog", "none", 0));
        assert.equal(current.modes.some((entry) => entry.id === id), false);
        for (const name of ["mode.yaml", "prompts/main.md", "agents/reviewer.md"]) {
          await assert.rejects(fs.stat(join(mode, name)), { code: "ENOENT" });
        }
      }
      await assert.rejects(fs.stat(join(mode, "mode.md")), { code: "ENOENT" });
      assert.equal(await fs.readFile(join(mode, "notes.txt"), "utf8"), "Unmanaged, keep this.\n");
      assert.deepEqual(await fs.readdir(root), [id]);
    });
  }

  test("a restart keeps external edits and disables a conflicted bundle without activating mode.md", async (t) => {
    const { root, mode } = await fixture(t);
    await run(root, "update", "exit", 79);
    const prompt = join(mode, "prompts/main.md");
    await fs.writeFile(prompt, "External edit.\n");
    const service = await catalog(root);
    const state = await service.catalog();
    assert.equal(state.modes.find((entry) => entry.id === id)?.available, false);
    assert.match(state.diagnostics.find((item) => item.modeId === id).errors[0], /prompts\/main\.md.*changed outside/);
    await assert.rejects(service.read(id), { errorCode: "MODE_BUNDLE_UNREADABLE" });
    await assert.rejects(service.remove(id), { errorCode: "MODE_BUNDLE_UNREADABLE" });
    assert.equal(await fs.readFile(prompt, "utf8"), "External edit.\n");
    assert.equal(await fs.readFile(join(mode, "mode.md"), "utf8"), legacy);
    const journal = (await fs.readdir(root)).find((name) => name.startsWith(".mode-bundle-txn-"));
    assert.equal(await fs.readFile(join(root, journal, "old-0"), "utf8"), bundle("Original").prompt);
  });

  test("recovery does not follow a substituted junction or symlink", async (t) => {
    const { root, mode } = await fixture(t);
    await run(root, "delete", "exit", 79);
    const outside = join(root, "elsewhere");
    await fs.mkdir(outside);
    await fs.writeFile(join(outside, "main.md"), "Outside.\n");
    await fs.rmdir(join(mode, "prompts"));
    await fs.symlink(outside, join(mode, "prompts"), "junction");
    const service = await catalog(root);
    await assert.rejects(service.readBundle(id), /symbolic link or junction/);
    assert.equal(await fs.readFile(join(outside, "main.md"), "utf8"), "Outside.\n");
    await assert.rejects(fs.stat(join(mode, "mode.md")), { code: "ENOENT" });
  });

  test("a package-local imitation is never replayed, and an issued snapshot is not changed by save or delete", async (t) => {
    const { root, mode } = await fixture(t);
    await run(root, "update", "exit", 79);
    const name = (await fs.readdir(root)).find((entry) => entry.startsWith(".mode-bundle-txn-"));
    const imitation = join(mode, name);
    await fs.cp(join(root, name), imitation, { recursive: true });
    const forged = await fs.readFile(join(imitation, "pending.json"));
    const service = await catalog(root);
    assert.deepEqual(await service.readBundle(id), bundle("Original"));
    const frozen = await service.snapshotFor(id);
    await service.writeBundle(id, bundle("Updated"));
    assert.equal((await service.snapshotFor(id)).prompt, bundle("Updated").prompt.trim());
    await service.remove(id);
    assert.equal(frozen.prompt, bundle("Original").prompt.trim());
    assert.deepEqual(await fs.readFile(join(imitation, "pending.json")), forged);
  });
}
