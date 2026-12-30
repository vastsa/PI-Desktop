/**
 * PI-Desktop subagent registry e2e (headless protocol-level, D202).
 * Drives the real host-core binary over its NDJSON RPC pipe against a throwaway
 * data dir and temporary HOME, then feeds the global documents it wrote through
 * the real loader. This script is intentionally not run by local validation.
 *
 * Env:
 *  PI_DESKTOP_HOST_BIN (optional)
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const hostBinaryName = `pi-desktop-host-core${process.platform === "win32" ? ".exe" : ""}`;
const hostBinCandidates = [];
const configuredHostBin = process.env.PI_DESKTOP_HOST_BIN?.trim();
if (configuredHostBin) {
  const configured = resolve(configuredHostBin);
  hostBinCandidates.push(configured);
  if (process.platform === "win32" && !configured.toLowerCase().endsWith(".exe")) {
    hostBinCandidates.push(`${configured}.exe`);
  }
}
hostBinCandidates.push(join(root, "target", "debug", hostBinaryName));
const hostBin = hostBinCandidates.find((candidate) => existsSync(candidate));
if (!hostBin) {
  console.error("host binary missing; tried:", hostBinCandidates.join(", "));
  process.exit(1);
}

// HOME alone does not isolate Windows known folders. Pin Host's actual
// capability root, then prove it is in use before any mutating registry RPC.
const scratch = realpathSync(process.env.PI_SCRATCH_DIR || tmpdir());
const dataDir = mkdtempSync(join(scratch, "pi-subagent-data-"));
const homeDir = mkdtempSync(join(scratch, "pi-subagent-home-"));
const projectA = mkdtempSync(join(scratch, "pi-project-a-"));
const projectB = mkdtempSync(join(scratch, "pi-project-b-"));
const agentsDir = join(homeDir, ".agents", "subagents");
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
mkdirSync(agentsDir, { recursive: true });
const probe = join(agentsDir, "isolation-probe.md");
writeFileSync(probe, "---\nname: isolation-probe\ndescription: Temporary registry probe\ntools: [Read]\n---\n\nFixture.\n");
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;

const host = spawn(hostBin, [], {
  env: {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_DESKTOP_AGENTS_DIR: dirname(agentsDir),
    PI_DESKTOP_DATA_DIR: dataDir,
    RUST_LOG: "error",
  },
  stdio: ["pipe", "pipe", "pipe"],
});
const hostClosed = new Promise((resolve) => host.once("close", resolve));
host.stderr.on("data", (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error("[host]", text);
});

let seq = 0;
const pending = new Map();
let buffer = "";
host.stdout.on("data", (chunk) => {
  buffer += String(chunk);
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id != null && pending.has(message.id)) {
      const { resolve: settle } = pending.get(message.id);
      pending.delete(message.id);
      settle(message);
    }
  }
});
host.on("exit", (code, signal) => {
  for (const [id, { reject }] of pending) {
    pending.delete(id);
    reject(new Error(`host exited code=${code} signal=${signal}`));
  }
});

const call = (method, params = {}) =>
  new Promise((settle, reject) => {
    const id = ++seq;
    pending.set(id, { resolve: settle, reject });
    host.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }
    }, 30_000);
  });

const results = [];
const check = (label, ok, detail = "") => {
  results.push({ label, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
};

try {
  const hello = await call("app.handshake", { protocolVersion: PROTOCOL_VERSION });
  check(
    "handshake accepted",
    hello.result?.protocolVersion === PROTOCOL_VERSION,
    `host ${hello.result?.version}`,
  );
  const initial = (await call("agents.list")).result?.subagents;
  if (initial?.length !== 1 || initial[0].id !== "isolation-probe" || resolve(initial[0].path) !== resolve(probe)) {
    throw new Error("Host did not confirm the isolated registry path. No registry writes attempted.");
  }
  rmSync(probe);
  check("Host confirmed the throwaway registry before writes", true);

  const created = await call("agents.create", {
    name: "Log Reader",
    description: "Read build logs and report the first real failure.",
    tools: ["Read", "Grep", "Bash"],
    body: "You are log-reader. Read the log and report the first real failure.\n",
  });
  const record = created.result?.subagent;
  check("agents.create returns a record", !!record, JSON.stringify(record?.id));
  check(
    "the name is slugified into the Task handle",
    record?.id === "log-reader" && record?.name === "log-reader",
    `id=${record?.id} name=${record?.name}`,
  );
  check(
    "the tool grant round-trips",
    JSON.stringify(record?.tools) === JSON.stringify(["Read", "Grep", "Bash"]),
    JSON.stringify(record?.tools),
  );

  const entries = readdirSync(agentsDir).sort();
  check(
    "the global registry writes ~/.agents/subagents/<id>.md",
    entries.includes("log-reader.md") && !entries.includes("registry.json"),
    entries.join(", "),
  );
  const document = readFileSync(join(agentsDir, "log-reader.md"), "utf8");
  check(
    "the document carries the frontmatter the loader reads",
    /^---\n/.test(document) &&
      /name: log-reader/.test(document) &&
      /tools: \[Read, Grep, Bash\]/.test(document),
    JSON.stringify(document.split("\n").slice(0, 6).join(" | ")),
  );

  const fallbackPins = ["primary/first", "Other Gateway/vendor/second"];
  const updatedFallback = await call("agents.update", { id: "log-reader", fallbackModels: fallbackPins });
  check("fallback pins persist in configured order", JSON.stringify(updatedFallback.result?.subagent?.fallbackModels) === JSON.stringify(fallbackPins));
  const retainedFallback = await call("agents.update", { id: "log-reader", description: "Read logs." });
  check("omitting fallbackModels preserves the list", JSON.stringify(retainedFallback.result?.subagent?.fallbackModels) === JSON.stringify(fallbackPins));
  const invalidFallback = await call("agents.update", { id: "log-reader", fallbackModels: ["bare-model"] });
  check("malformed fallback is rejected", invalidFallback.error?.data?.errorCode === "SUBAGENT_INVALID");

  const dup = await call("agents.create", {
    name: "log-reader",
    description: "A second one.",
    body: "Body.\n",
  });
  check(
    "a duplicate name is refused with SUBAGENT_INVALID",
    dup.error?.data?.errorCode === "SUBAGENT_INVALID",
    `${dup.error?.code}/${dup.error?.data?.errorCode}: ${dup.error?.message}`,
  );

  const activeA = await call("agents.active", { projectPath: projectA });
  const activeB = await call("agents.active", { projectPath: projectB });
  check(
    "one global definition is active in every project",
    activeA.result?.subagents?.length === 1 && activeB.result?.subagents?.length === 1,
    `A=${activeA.result?.subagents?.length} B=${activeB.result?.subagents?.length}`,
  );

  await call("agents.setEnabled", { id: "log-reader", enabled: false });
  const off = await call("agents.active", { projectPath: projectA });
  check(
    "a disabled global definition is not active anywhere",
    off.result?.subagents?.length === 0,
    `${off.result?.subagents?.length} active`,
  );
  await call("agents.setEnabled", { id: "log-reader", enabled: true });

  // The shipped builtins have no document, so their switch is app-local state
  // (ADR 0270): it must survive the user-document scan, which is what the
  // registry runs on every list, and the loader must drop the handle from the
  // delegation catalog while still reporting the builtin row.
  const beforeBuiltins = await call("agents.disabledBuiltins");
  const offBuiltin = await call("agents.setBuiltinEnabled", { id: "fixer", enabled: false });
  const disabledNow = await call("agents.disabledBuiltins");
  check(
    "a builtin handle is switched off without writing a document",
    offBuiltin.result?.id === "fixer" &&
      offBuiltin.result?.enabled === false &&
      (beforeBuiltins.result?.disabled ?? []).includes("fixer") === false &&
      (disabledNow.result?.disabled ?? []).includes("fixer") === true &&
      !existsSync(join(agentsDir, "fixer.md")),
    JSON.stringify(disabledNow.result?.disabled),
  );
  const fixed = await call("agents.setBuiltinEnabled", { id: "fixer", enabled: true });
  const restoredBuiltins = await call("agents.disabledBuiltins");
  check(
    "switching it back on clears the stored override",
    fixed.result?.enabled === true &&
      !(restoredBuiltins.result?.disabled ?? []).includes("fixer"),
    JSON.stringify(restoredBuiltins.result?.disabled),
  );

  const read = await call("agents.read", { id: "log-reader" });
  check(
    "read returns the body for the editor",
    /report the first real failure/.test(read.result?.body ?? ""),
    JSON.stringify((read.result?.body ?? "").slice(0, 40)),
  );
  const inherited = await call("agents.create", {
    name: "Worker",
    description: "Use the parent tool catalog.",
    tools: ["inherit"],
    body: "You are worker.\n",
  });
  const inheritedRecord = inherited.result?.subagent;
  check(
    "agents.create preserves tools: inherit",
    inheritedRecord?.id === "worker" &&
      JSON.stringify(inheritedRecord?.tools) === JSON.stringify(["inherit"]),
    JSON.stringify(inheritedRecord),
  );
  const inheritedDocument = readFileSync(join(agentsDir, "worker.md"), "utf8");
  check(
    "the on-disk document keeps the inherit frontmatter token",
    /^---\n/.test(inheritedDocument) && /tools: inherit\n/.test(inheritedDocument),
    JSON.stringify(inheritedDocument.split("\n").slice(0, 5).join(" | ")),
  );
  const inheritedRead = await call("agents.read", { id: "worker" });
  check(
    "agents.read keeps the inherit token and body",
    JSON.stringify(inheritedRead.result?.subagent?.tools) === JSON.stringify(["inherit"]) &&
      /You are worker/.test(inheritedRead.result?.body ?? ""),
    JSON.stringify(inheritedRead.result?.subagent),
  );
  const extensionLoading = {
    skills: { mode: "auto", include: ["manual"] },
    mcp: { mode: "off", exclude: ["archived"] },
    plugins: { mode: "all", include: ["sample.plugin"] },
  };
  const configured = await call("agents.update", { id: "worker", extensionLoading });
  const reread = await call("agents.read", { id: "worker" });
  check(
    "custom extension settings survive an editor update and read",
    !configured.error && reread.result?.subagent?.extensionLoading?.skills?.include?.[0] === "manual"
      && reread.result.subagent.extensionLoading.mcp?.mode === "off"
      && reread.result.subagent.extensionLoading.mcp.exclude?.[0] === "archived",
    JSON.stringify(configured.error ?? reread.result?.subagent?.extensionLoading),
  );
  const activeWithInherited = await call("agents.active", { projectPath: projectA });
  check(
    "tools: inherit remains active",
    activeWithInherited.result?.subagents?.some((entry) => entry.id === "worker"),
    activeWithInherited.result?.subagents?.map((entry) => entry.id).join(", "),
  );

  // The registry allows 64 user documents; the runtime catalog remains capped
  // separately at 16 definitions when it builds the model-facing menu.
  let capError = null;
  for (let i = 0; i < 63; i += 1) {
    const extra = await call("agents.create", {
      name: `filler-${i}`,
      description: "Filler.",
      body: "Body.\n",
    });
    if (extra.error) {
      capError = { at: i, error: extra.error };
      break;
    }
  }
  const full = await call("agents.list");
  check(
    "the global registry caps at 64 documents",
    full.result?.subagents?.length === 64 && capError?.at === 62,
    `${full.result?.subagents?.length} stored, refused on filler ${capError?.at}: ${capError?.error?.message}`,
  );

  for (let i = 0; i < 62; i += 1) await call("agents.remove", { id: `filler-${i}` });
  const trimmed = await call("agents.list");
  check(
    "remove deletes the record and its document",
    trimmed.result?.subagents?.length === 2 && !readdirSync(agentsDir).includes("filler-0.md"),
    readdirSync(agentsDir).join(", "),
  );

  const { loadSubagentDefinitions } = await import("../packages/agent-runtime/dist/index.js");
  const readActive = async (projectPath) => {
    const active = await call("agents.active", { projectPath });
    return active.result.subagents.map((entry) => ({
      id: entry.id,
      document: readFileSync(entry.path, "utf8"),
      privateSkills: entry.privateSkills,
      filePath: entry.path,
    }));
  };
  const userDocuments = await readActive(projectA);
  const merged = await loadSubagentDefinitions(projectA, { userDocuments });
  const byName = new Map(merged.definitions.map((definition) => [definition.name, definition]));
  const policy = byName.get("worker")?.extensionLoading;
  check(
    "only the configured worker reaches the runtime with extension restrictions",
    policy?.plugins?.include?.[0] === "sample.plugin" && policy.plugins.mode === "all"
      && policy.mcp?.mode === "off" && policy.mcp.exclude?.[0] === "archived" && policy.skills?.mode === "auto"
      && merged.definitions.every((d) => d.name === "worker" || d.extensionLoading === undefined),
    JSON.stringify(policy),
  );

  // The native picker supplies this path; subsequent saves carry only the preview ID.
  const source = join(projectA, "private-guide");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "---\nname: private-guide\ndescription: Local reference.\n---\nOWNER_ONLY_BODY\n");
  writeFileSync(join(source, "notes.txt"), "package resource");
  const preview = await call("agents.previewPrivateSkill", { path: source, sourceKind: "dir" });
  const skill = preview.result?.skill;
  if (!skill?.id?.startsWith("subagent:")) throw new Error("Expected a private Skill preview");
  const ownerQuery = { id: "worker", skillId: skill.id };
  const preSave = await call("agents.readPrivateSkill", ownerQuery);
  check("preview returns metadata without installing the private skill",
    !!preSave.error && skill.name === "private-guide" && !skill.body && !skill.baseDir && !skill.path);
  const saved = await call("agents.update", { id: "worker", privateSkillImports: [skill.id],
    extensionLoading: { ...extensionLoading, skills: { mode: "auto", include: [skill.id] } } });
  if (saved.error) throw new Error(saved.error.message);
  rmSync(source, { recursive: true });
  const owned = await call("agents.readPrivateSkill", ownerQuery);
  const other = await call("agents.readPrivateSkill", { ...ownerQuery, id: "log-reader" });
  const globalSkills = await call("skills.list", { level: "global" });
  check("only the owner loads the copied skill and resources outside the public catalog",
    owned.result?.skill?.body?.includes("OWNER_ONLY_BODY") && !!other.error &&
      readFileSync(join(owned.result.skill.baseDir, "notes.txt"), "utf8") === "package resource" &&
      globalSkills.result?.skills?.every(entry => entry.name !== skill.name));
  const catalog = await loadSubagentDefinitions(projectA, { userDocuments: await readActive(projectA) });
  check("private metadata reaches only its owner and never contains the body",
    catalog.definitions.find(d => d.name === "worker")?.privateSkills?.[0].id === skill.id &&
      catalog.definitions.every(d => d.name === "worker" || !d.privateSkills) &&
      !JSON.stringify(catalog).includes("OWNER_ONLY_BODY"));
  await call("agents.update", { id: "worker", extensionLoading: { skills: { mode: "auto", exclude: [skill.id] } } });
  const revoked = await call("agents.readPrivateSkill", ownerQuery);
  check("a newly excluded private skill is no longer readable", !!revoked.error);

  const cleared = await call("agents.update", { id: "worker", extensionLoading: {} });
  const afterClear = await call("agents.read", { id: "worker" });
  check(
    "clearing overrides omits the field from the RPC record and saved document",
    !cleared.error && afterClear.result?.subagent?.id === "worker"
      && !Object.hasOwn(afterClear.result.subagent, "extensionLoading")
      && !/^extensionLoading:/m.test(readFileSync(join(agentsDir, "worker.md"), "utf8")),
    JSON.stringify(cleared.error ?? afterClear.result?.subagent),
  );
  // A switched-off builtin leaves the delegation catalog and stays available as
  // a builtin row, which is where Settings keeps its switch (ADR 0270).
  const withDisabledBuiltin = await loadSubagentDefinitions(projectA, {
    userDocuments,
    disabledBuiltins: ["fixer"],
  });
  check(
    "a switched-off builtin leaves the catalog and keeps its builtin row",
    !withDisabledBuiltin.definitions.some((definition) => definition.name === "fixer") &&
      withDisabledBuiltin.builtins.some(
        (definition) => definition.name === "fixer" && definition.source === "builtin",
      ),
    `${withDisabledBuiltin.definitions.length} definitions, ${withDisabledBuiltin.builtins.length} builtins`,
  );
  const builtinNames = ["explorer", "code-reviewer", "test-runner", "fixer", "ui-designer"];
  check(
    "the global registry document reaches the loader as a user definition",
    byName.get("log-reader")?.source === "user",
    `source=${byName.get("log-reader")?.source}`,
  );
  check(
    "the five builtins remain available beside it",
    merged.definitions.filter((definition) => definition.source === "builtin").length ===
      builtinNames.length &&
      builtinNames.every((name) => byName.get(name)?.source === "builtin"),
    [...byName.keys()].join(", "),
  );
  check("fallback pins reach the runtime loader", JSON.stringify(byName.get("log-reader")?.fallbackModels) === JSON.stringify([
    { providerId: "primary", modelId: "first" }, { providerId: "Other Gateway", modelId: "vendor/second" },
  ]));
  const clearedFallback = await call("agents.update", { id: "log-reader", fallbackModels: [] });
  check("an empty fallback list clears the document field", !clearedFallback.result?.subagent?.fallbackModels?.length &&
    !readFileSync(join(agentsDir, "log-reader.md"), "utf8").includes("fallbackModels:"));
  const loadedWorker = byName.get("worker");
  check(
    "the loader preserves inheritTools for the inherit-only document",
    loadedWorker?.source === "user" && loadedWorker.inheritTools === true &&
      JSON.stringify(loadedWorker.tools) === JSON.stringify([]),
    JSON.stringify({ source: loadedWorker?.source, inheritTools: loadedWorker?.inheritTools, tools: loadedWorker?.tools }),
  );
  const builtinExplorer = byName.get("explorer");
  check(
    "builtin explorer keeps its whitelist and does not inherit",
    builtinExplorer?.source === "builtin" &&
      JSON.stringify(builtinExplorer.tools) === JSON.stringify(["Read", "Glob", "Grep", "Bash"]) &&
      builtinExplorer.inheritTools !== true,
    JSON.stringify({ source: builtinExplorer?.source, tools: builtinExplorer?.tools, inheritTools: builtinExplorer?.inheritTools }),
  );
  const designer = byName.get("ui-designer");
  check(
    "the UI designer grants preview and editing and inherits permissions",
    JSON.stringify(designer?.tools) ===
      JSON.stringify(["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"]) &&
      (designer?.permission ?? "inherit") === "inherit",
    JSON.stringify({
      tools: designer?.tools,
      permission: designer?.permission ?? "inherit",
    }),
  );
  check(
    "the declared tools survive the round trip to the loader",
    JSON.stringify(byName.get("log-reader")?.tools) ===
      JSON.stringify(["Read", "Grep", "Bash"]),
    JSON.stringify(byName.get("log-reader")?.tools),
  );

  await call("agents.create", {
    name: "explorer",
    description: "My own explorer.",
    tools: ["Read", "Glob"],
    body: "You are my explorer.\n",
  });
  const merged2 = await loadSubagentDefinitions(projectB, {
    userDocuments: await readActive(projectB),
  });
  const explorer = merged2.definitions.find((definition) => definition.name === "explorer");
  check(
    "a global user copy of a builtin outranks the builtin",
    explorer?.source === "user" && explorer?.description === "My own explorer.",
    `source=${explorer?.source}`,
  );
  check(
    "the loader reports no diagnostics for well-formed documents",
    merged2.diagnostics.length === 0,
    merged2.diagnostics.join(" / "),
  );

  const broken = await loadSubagentDefinitions(null, {
    userDocuments: [{ id: "broken", document: "no frontmatter at all\n" }],
  });
  check(
    "a malformed user document becomes a diagnostic without losing builtins",
    broken.diagnostics.length === 1 &&
      broken.definitions.length === builtinNames.length &&
      builtinNames.every((name) => broken.definitions.some(
        (definition) => definition.name === name && definition.source === "builtin",
      )),
    `${broken.diagnostics.length} diagnostic(s), ${broken.definitions.length} definitions: ${broken.diagnostics[0]}`,
  );
  const legacyDir = mkdtempSync(join(homeDir, "pi-subagent-legacy-"));
  writeFileSync(
    join(legacyDir, "legacy-capped.md"),
    [
      "---",
      "name: legacy-capped",
      "description: A document written before the turn limit was removed.",
      "tools: [Read, Glob]",
      "maxTurns: 2",
      "max-turns: 2",
      "---",
      "",
      "Read the file the task names and report what you found.",
      "",
    ].join("\n"),
  );
  const legacy = await loadSubagentDefinitions(null, { overrideDir: legacyDir });
  const legacyDefinition = legacy.definitions.find(
    (definition) => definition.name === "legacy-capped",
  );
  check(
    "a legacy maxTurns frontmatter key is ignored without failing or warning",
    legacyDefinition?.source === "user" &&
      !("maxTurns" in (legacyDefinition ?? {})) &&
      legacy.diagnostics.length === 0,
    `${legacy.diagnostics.length} diagnostic(s): ${legacy.diagnostics.join(" / ") || "none"}`,
  );
  rmSync(legacyDir, { recursive: true, force: true });
} catch (error) {
  check("the run completed", false, String(error));
} finally {
  host.stdin.end();
  host.kill();
  // Windows keeps the registry's database files locked until the process exits.
  await hostClosed;
  for (const dir of [dataDir, homeDir, projectA, projectB]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
