// Exercise the sample via the permission-confirmation IPC, not a hand-built extension spec.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectControl, connectRenderer } from "../plugin-ui-slots/clients.mjs";

const root = process.env.E2E_ROOT;
const projectPath = process.env.E2E_PROJECT;
const folder = resolve("examples/plugins/billion-context");
assert(existsSync(join(folder, "node_modules/acp-kernel/package.json")), "Install the sample dependency first");
const id = "demo.billion-context";
const stateFile = join(root, "acp-session.json");
const log = join(root, "requests.jsonl");
const summary = "Verified all shipment records. Retain the original audit for future inspection.";
const folded = `[Folded history b1]\n${summary}`;
const tag = "TraceAlpha";
const original = `${tag}: ${"shipment checked. ".repeat(340)}`.trim();
const control = await connectControl(join(root, "data"));
const page = await connectRenderer(Number(process.env.E2E_CDP_PORT));
async function invoke(operation, ...args) {
  const result = await page.run(([op, values]) => window.piDesktop.invoke(`pi-desktop/${op}`, ...values), [operation, args]);
  if (!result.ok) throw new Error(`${operation}: ${result.error.code}: ${result.error.message}`);
  return result.data;
}
const plugin = async () => (await invoke("plugin/list")).plugins.find(row => row.id === id);
const load = grantedPermissions => invoke("plugin/loadDevConfirm", { path: folder, grantedPermissions });
const create = async title => {
  const result = await control.tool("pi_session_create", { title, projectPath, mode: "agent" });
  return result.session?.id ?? result.id;
};
let passed = 0;
function check(name, condition) {
  assert(condition, name);
  console.log(`PASS ${name}`);
  passed++;
}
function requests() {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).payload) : [];
}
const assistant = payload => payload.messages.filter(m => m.role === "assistant").map(m => m.content?.trim());
const tools = payload => payload.tools.map(t => t.function.name);
const active = payload => !tools(payload).includes("new_context") &&
  payload.messages.some(m => m.role === "system" && m.content.includes("Use acp_status")) &&
  !JSON.stringify(payload.messages).includes("<context_budget>");
const native = payload => tools(payload).includes("new_context") &&
  !payload.messages.some(m => m.role === "system" && m.content.includes("Use acp_status"));
const hasFold = payload => assistant(payload).includes(folded) && !assistant(payload).includes(original);
const hasSource = payload => assistant(payload).includes(original) && !assistant(payload).includes(folded);

async function turn(sessionId, content) {
  const start = requests().length;
  const { turnId } = await control.tool("pi_agent_prompt", { sessionId, content });
  assert(turnId, "prompt was not accepted");
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const result = await control.tool("pi_agent_status", { sessionId });
    const status = result.status ?? result;
    if (status.currentTurnId === turnId && status.isRunning === false) {
      const sent = requests().slice(start);
      assert(sent.length, `No model request for ${content}`);
      return sent;
    }
    await delay(100);
  }
  throw new Error(`Turn did not finish: ${content}`);
}

async function action(sessionId, name, args = {}) {
  const sent = await turn(sessionId, `[ACP-TEST ${name} ${JSON.stringify(args)}]`);
  assert(sent.every(active), `Lost strategy during ${name}`);
  if (name === "record") return;
  const last = sent.at(-1);
  const current = last.messages.slice(last.messages.findLastIndex(m => m.role === "user") + 1);
  const call = current.flatMap(m => m.tool_calls ?? []).findLast(c => c.function.name === name);
  const result = current.find(m => m.role === "tool" && m.tool_call_id === call?.id);
  assert(call && sent.some(p => tools(p).includes(name)) && result, `Missing ${name} result`);
  return { first: sent[0], last, result: result.content };
}

async function duplicateHistory(sessionId) {
  await action(sessionId, "record", { tag });
  await turn(sessionId, "Close the first report");
  const before = await action(sessionId, "acp_status");
  const ref = JSON.parse(before.result).candidates.find(c => c.preview.startsWith(tag))?.ref;
  assert(ref, "The first copy must be eligible before the duplicate arrives");
  await action(sessionId, "record", { tag });
  await turn(sessionId, "Close the second report");
  const after = await action(sessionId, "acp_status");
  check("identical reports are no longer offered", !JSON.parse(after.result).candidates.some(c => c.preview.startsWith(tag)));
  const stale = await action(sessionId, "compress", { startRef: ref, endRef: ref, summary });
  const status = await action(sessionId, "acp_status");
  check("stale duplicate ref leaves both copies and no stored block", !stale.result.includes('"blockId"') &&
    !JSON.parse(status.result).blocks.length && [stale.last, status.first].every(payload =>
      assistant(payload).filter(content => content === original).length === 2));
}

async function fold() {
  await control.tool("pi_project_open", { path: projectPath });
  const sessionId = await create("Shipment audit");
  await load([]);
  check("no extension before permission grant", !(await plugin())?.agentExtension &&
    (await turn(sessionId, "Permission check")).every(native));
  await load(["agent.extension"]);
  await action(sessionId, "record", { tag });
  await turn(sessionId, "Finish audit");
  const row = await plugin();
  check("loaded all four tools without diagnostics", row?.enabled && row.agentExtension?.state === "loaded" &&
    !row.agentExtension.diagnostics.length && row.agentExtension.toolNames.slice().sort().join() === "acp_status,compress,decompress,search_context");
  const status = await action(sessionId, "acp_status");
  const ref = JSON.parse(status.result).candidates.find(c => c.preview.startsWith(tag))?.ref;
  check("model can discover an eligible record", ref && hasSource(status.last));
  const args = { startRef: ref, endRef: ref, summary };
  const oversized = await action(sessionId, "compress", { ...args, summary: "X".repeat(original.length + 1) });
  const unchanged = await action(sessionId, "acp_status");
  check("oversized summary is rejected without hiding the audit or allocating a block", oversized.result.includes("shorter") &&
    hasSource(oversized.last) && hasSource(unchanged.first) && !JSON.parse(unchanged.result).blocks.length);
  const compressed = await action(sessionId, "compress", args);
  check("tool continuation replaces only the original assistant record", hasSource(compressed.first) &&
    JSON.parse(compressed.result).blockId === "b1" && hasFold(compressed.last));
  check("source transcript is unchanged", (await control.messages(sessionId)).some(m => m.role === "assistant" && m.content?.trim() === original));
  const other = await create("Independent audit");
  const isolated = await action(other, "acp_status");
  check("second session has no block or source", !JSON.parse(isolated.result).blocks.length &&
    !JSON.stringify(isolated.last.messages).includes(tag));
  await duplicateHistory(other);
  check("switching back retains the original fold", hasFold((await turn(sessionId, "Verify summary"))[0]));
  writeFileSync(stateFile, JSON.stringify({ sessionId, args }));
}

async function recover() {
  const { sessionId, args } = JSON.parse(readFileSync(stateFile, "utf8"));
  const search = await action(sessionId, "search_context", { query: tag });
  check("cold restart and search recover the fold", hasFold(search.first) && search.result.includes("b1") && search.result.includes(tag));
  const fork = await invoke("session/fork", { sessionId, title: "Fork of audit" });
  const child = await action(fork.session.id, "acp_status");
  check("fork sees original messages but no parent storage", hasSource(child.first) && !JSON.parse(child.result).blocks.length);
  await invoke("plugin/disable", id);
  const disabled = await turn(sessionId, "Disabled check");
  check("disable restores native context and source", disabled.every(native) && hasSource(disabled[0]));
  await invoke("plugin/enable", id);
  const unknown = await action(sessionId, "decompress", { blockId: "b999" });
  check("unknown block cannot remove a persisted fold", hasFold(unknown.first) && hasFold(unknown.last) && unknown.result.includes("Unknown active block"));
  const restore = await action(sessionId, "decompress", { blockId: "b1" });
  check("decompress restores the complete original", hasFold(restore.first) && hasSource(restore.last));
  const again = await action(sessionId, "compress", args);
  check("new fold gets a distinct id", JSON.parse(again.result).blockId === "b2" && assistant(again.last).includes(`[Folded history b2]\n${summary}`));
  const messages = await control.messages(sessionId);
  const index = messages.findIndex(m => m.role === "assistant" && m.content?.trim() === original);
  assert(index >= 0);
  await invoke("session/replaceMessages", { sessionId, messages: messages.slice(0, index) });
  const edited = await action(sessionId, "acp_status");
  check("rewriting history removes stale blocks", !JSON.parse(edited.result).blocks.length &&
    !JSON.stringify(edited.last.messages).includes(summary) && !assistant(edited.last).includes(original));
  await invoke("plugin/uninstall", id);
  check("uninstall removes the plugin and restores native context", !(await plugin()) &&
    (await turn(sessionId, "After uninstall")).every(native));
}

try {
  if (process.argv[2] === "fold") await fold();
  else if (process.argv[2] === "recover") await recover();
  else throw new Error("Expected fold or recover phase");
  console.log(`SUMMARY ${passed}/${passed} passed`);
} finally {
  page.close();
}
