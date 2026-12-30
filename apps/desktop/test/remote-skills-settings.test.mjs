import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { IPC } from "../../../packages/shared/src/protocol.ts";
import { slotSsr } from "./helpers/slot-ssr.mjs";

// Exercise the actual handlers without loading Electron or opening a native picker.
const stubs = new Map([
  ["electron", "export const app = {}, dialog = {}, shell = {}"],
  ["@pi-desktop/shared", `export const IPC = ${JSON.stringify(IPC)}, ErrorCodes = {}, isAgentLikeMode = null, isModeRunOpen = null, modePermissionFor = null`],
  ["@pi-desktop/host-runtime", "export const requireHostUpload = null"],
  ["@pi-desktop/agent-runtime", "export const loadSubagentDefinitions = null"],
  ["../runtime/legacy-ptc", "export const legacyPtcResources = null"],
  ["../runtime/mode-subagents", "export const currentModeBundle = null, sessionSubagents = null"],
  ["../builtin-skills", "export const builtinSkillCatalog = null"],
  ["../skill-market-scan", "export const skillMarketFailureDetail = null"],
  ["../skill-folder-import", "export const importSkillFolders = null, readLastSkillImportDirectory = null, writeLastSkillImportDirectory = null"],
  ["../importers/agent-mcp-scan", "export const scanExternalMcp = null"],
  ["../importers/agent-skill-scan", "export const scanExternalSkills = null"],
  ["../remote/remote-workspace-skills", "export const listRemoteProjectSkills = (host, path) => host.listRemote(path)"],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (!stubs.has(specifier)) return next(specifier, context);
    return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(stubs.get(specifier))}` };
  },
});
const { registerSkillsIpc } = await import("../electron/main/ipc/skills-ipc.ts");
const { registerAgentImportIpc } = await import("../electron/main/ipc/agent-import-ipc.ts");
hooks.deregister();
const remote = { level: "project", projectPath: "remote-project:alpha" };
const global = { level: "global" };
function fixture() {
  const handlers = new Map();
  const calls = [];
  const host = {
    call(method, query) { calls.push([method, query]); return { skills: [] }; },
    listRemote(path) {
      if (path !== remote.projectPath) throw new Error("REMOTE_SKILLS_UNSUPPORTED");
      return [{ id: "remote-only" }];
    },
  };
  const deps = { registrar: { handle: (key, fn) => handlers.set(key, fn) }, getHost: () => host, sendToRenderer() {} };
  registerSkillsIpc(deps);
  registerAgentImportIpc(deps);
  return { calls, invoke: (key, input) => handlers.get(IPC.invoke[key])(input) };
}

test("read-only Skills headers follow the remote directory, not the desktop OS", async t => {
  const ssr = await slotSsr(t);
  const { RemoteProjectSkills } = await ssr.load("/src/components/settings/RemoteProjectSkills.tsx");
  const render = directory => ssr.render(createElement(RemoteProjectSkills, {
    directory, visible: [], remote: { skills: [], busy: false },
  }));
  assert.ok(render("\\\\server\\share\\").includes('title="\\\\server\\share\\.agents\\skills"'));
  assert.ok(render("/srv/repo/").includes('title="/srv/repo/.agents/skills"'));
  assert.doesNotMatch(render(undefined), /\.agents/);
});

test("only remote project lists use the remote binding; old hosts never fall back", async () => {
  const { calls, invoke } = fixture();
  assert.deepEqual(await invoke("skillList", remote), { skills: [{ id: "remote-only" }] });
  await assert.rejects(invoke("skillList", { ...remote, projectPath: "remote-project:old" }), /REMOTE_SKILLS_UNSUPPORTED/);
  const local = { level: "project", projectPath: "/repo" };
  const scoped = { ...remote, level: "global" };
  for (const query of [global, scoped, local]) await invoke("skillList", query);
  assert.deepEqual(calls, [global, scoped, local].map(query => ["skills.list", query]));
  const override = { ...scoped, id: "global", enabled: false };
  await invoke("skillSetEnabled", override);
  assert.deepEqual(calls.at(-1), ["skills.setEnabled", override]);
});

test("remote settings never touch local documents, pickers, external tools or either transfer endpoint", async () => {
  const { calls, invoke } = fixture();
  for (const key of ["skillCreate", "skillRead", "skillUpdate", "skillRemove", "skillReveal", "skillImport", "skillSetEnabled", "skillImportRun"]) {
    await assert.rejects(invoke(key, { ...remote, id: "same", items: [] }), /read-only/, key);
  }
  const scan = await invoke("skillImportScan", remote);
  assert.match(JSON.stringify(scan.sources), /read-only/);
  for (const [from, to] of [[remote, global], [global, remote]]) {
    await assert.rejects(invoke("skillTransfer", { id: "same", from, to }), /read-only/);
  }
  assert.deepEqual(calls, []);
});

test("subagent writes send extension overrides unchanged through the existing Host RPC", async () => {
  const { calls, invoke } = fixture();
  const extensionLoading = {
    skills: { mode: "follow", include: ["global:Review/API"] },
    mcp: { mode: "auto", include: [] },
    plugins: { mode: "off" },
  };
  const subagent = { id: "worker", description: "Review", extensionLoading };
  await invoke("subagentCreate", subagent);
  await invoke("subagentUpdate", { id: "worker", extensionLoading });
  await invoke("subagentUpdate", { id: "worker", extensionLoading: {} });
  await invoke("subagentUpdate", { id: "worker", description: "Keep the overrides" });
  assert.deepEqual(calls, [
    ["agents.create", { subagent }],
    ["agents.update", { id: "worker", subagent: { extensionLoading } }],
    ["agents.update", { id: "worker", subagent: { extensionLoading: {} } }],
    ["agents.update", { id: "worker", subagent: { description: "Keep the overrides" } }],
  ]);
});
