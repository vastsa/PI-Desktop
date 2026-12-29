import { afterEach, expect, it } from "vitest";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

const source = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map();rl.on('line',line=>{const m=JSON.parse(line);
if(m.method==='probe'){pending.set('r'+m.id,m.id);console.log(JSON.stringify({id:'r'+m.id,method:'host.proxy',params:m.params}));}
else if(pending.has(m.id)){console.log(JSON.stringify({...m,id:pending.get(m.id)}));pending.delete(m.id);}});`;
let sidecar: AgentSidecar | undefined;
afterEach(async () => { await sidecar?.dispose(); });

/**
 * The two host calls runtime.ts makes for a Write/Edit subagent of an isolated
 * session (ADR 0329): `worktree.delegate.create` before the run, and
 * `worktree.delegate.settle` to merge its commits back or keep them for a
 * resume. The runtime tests mock `host.call`, so only this bridge can catch a
 * method missing from the allowlist: the run then fails before any git with
 * SUBAGENT_INITIALIZATION_FAILED, and a settle rejection silently keeps the
 * subagent's changes unmerged (#3301).
 */
const delegateCalls = [
  {
    method: "worktree.delegate.create",
    params: { sessionId: "session", delegationId: "delegation" },
    result: { worktree: { branch: "pi-desktop/session-delegation", status: "active" } },
  },
  {
    method: "worktree.delegate.settle",
    params: { sessionId: "session", delegationId: "delegation", merge: true },
    result: { settlement: { result: "merged", commits: 1 } },
  },
];

it("forwards the delegate worktree methods through the production sidecar bridge", async () => {
  sidecar = new AgentSidecar({ launch: { command: process.execPath, args: ["-e", source] }, onStderr: () => {} });
  const calls: Array<{ method: string; params: unknown }> = [];
  const host: SidecarHostLink = {
    call: async <T>(method: string, params?: unknown) => {
      calls.push({ method, params });
      return (delegateCalls.find((entry) => entry.method === method)?.result ?? { ok: true }) as T;
    },
    onNotification: () => () => {}, onExit: () => () => {},
  };
  sidecar.setHost(host);
  for (const { method, params, result } of delegateCalls) {
    await expect(sidecar.call("probe", { method, params })).resolves.toEqual(result);
    expect(calls.at(-1)).toEqual({ method, params });
  }
  // Only the two delegate methods cross the bridge: creating, removing,
  // merging or configuring session worktrees stays with the renderer.
  for (const method of [
    "worktree.probe", "worktree.sessionContext", "worktree.preview", "worktree.merge",
    "worktree.behind", "worktree.sync", "worktree.pendingWork", "worktree.setupLog",
    "worktree.location", "worktree.setupCommand.get", "worktree.setupCommand.set",
  ]) {
    await expect(sidecar.call("probe", { method, params: { sessionId: "session" } })).rejects.toMatchObject({ code: -32601 });
  }
  expect(calls).toHaveLength(delegateCalls.length);
});
