import { expect, it } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

it("forwards private Skill identity from the execution envelope only", async () => {
  const source = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'ping') return console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));
      if (msg.method === 'probe') global.requestId = msg.id;
      if (msg.method === 'probe') return console.log(JSON.stringify({ id: 'reverse', method: 'host.proxy',
        params: { method: 'tools.execute', params: { toolName: 'Skill', sessionId: 's', toolCallId: 'call',
          args: { id: 'subagent:fixture', privateSkillOwner: 'worker', backgroundDelegationId: 'fake' }, ...msg.params } } }));
      if (msg.id === 'reverse') console.log(JSON.stringify({ id: global.requestId, result: msg.result }));
    });`;
  const sidecar = new AgentSidecar({ launch: { command: process.execPath, args: ["-e", source] }, onStderr: () => {} });
  sidecar.setLocalTool("Skill", async ({ privateSkill }) => ({ ok: true, content: privateSkill ?? null }));
  const identity = { backgroundSubagent: true, backgroundDelegationId: "d", turnId: "t", expertRole: "worker", privateSkillOwner: "worker" };
  try {
    expect(await sidecar.call("probe", {})).toEqual({ ok: true, content: null });
    expect(await sidecar.call("probe", { ...identity, expertRole: "other" })).toEqual({ ok: true, content: null });
    expect(await sidecar.call("probe", identity)).toEqual({ ok: true, content: { owner: "worker", delegationId: "d", turnId: "t" } });
  } finally { await sidecar.dispose(); }
});
