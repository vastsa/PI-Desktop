import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

const source = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map();rl.on('line',line=>{const m=JSON.parse(line);
if(m.method==='probe'){pending.set('r'+m.id,m.id);console.log(JSON.stringify({id:'r'+m.id,method:'host.proxy',params:m.params}));}
else if(pending.has(m.id)){console.log(JSON.stringify({...m,id:pending.get(m.id)}));pending.delete(m.id);}});`;
let sidecar: AgentSidecar | undefined;
afterEach(async () => { await sidecar?.dispose(); });

/**
 * Every `host.call("x.y", …)` / `host.call<T>("x.y", …)` literal in the agent
 * runtime's production sources, with one location per method.
 */
function runtimeHostCalls(): Map<string, string> {
  const root = fileURLToPath(new URL("../../agent-runtime/src/", import.meta.url));
  const calls = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry) || entry.endsWith(".d.ts")) continue;
      const text = readFileSync(path, "utf8");
      for (const match of text.matchAll(/host\.call(?:<.*?>)?\(\s*"([a-z]+\.[A-Za-z.]+)"/gs)) {
        const line = text.slice(0, match.index).split("\n").length;
        calls.set(match[1], `${path.slice(root.length)}:${line}`);
      }
    }
  };
  walk(root);
  return calls;
}

// The runtime tests mock `host.call`, and the proxy rejects an unlisted method
// before host-core runs with a bare -32601 that the runtime reports as a
// generic failure (#3301). Proxying every literal call through the real bridge
// is the only check that ties the two lists together.
it("proxies every host method the agent runtime calls", async () => {
  const calls = runtimeHostCalls();
  // The scan must not pass vacuously.
  expect(calls.size).toBeGreaterThan(10);
  expect(calls.has("tools.execute")).toBe(true);
  expect(calls.has("worktree.delegate.create")).toBe(true);

  sidecar = new AgentSidecar({ launch: { command: process.execPath, args: ["-e", source] }, onStderr: () => {} });
  const host: SidecarHostLink = {
    call: async <T>() => ({ ok: true }) as T,
    onNotification: () => () => {}, onExit: () => () => {},
  };
  sidecar.setHost(host);
  const rejected: string[] = [];
  for (const [method, location] of calls) {
    const rejection = await sidecar.call("probe", { method, params: {} }).then(
      () => null,
      (error: { code?: number }) => error,
    );
    // Only the allowlist verdict matters here; a listed method may still fail
    // for want of a host-side handler this test does not register.
    if (rejection?.code === -32601) rejected.push(`${method} (${location})`);
  }
  expect(rejected).toEqual([]);
});
