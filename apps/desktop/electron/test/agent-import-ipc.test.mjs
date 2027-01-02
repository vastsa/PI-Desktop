/**
 * Unit tests for the batch skill / MCP importers.
 *
 * The IPC handlers themselves are thin wrappers around `runSkillImport` and
 * `runMcpImport`; the pure functions carry the bucketing logic, so the test
 * drives them with a stub host-call and checks the three-way partition. A
 * real sidecar never boots — no filesystem, no RPC transport, no host.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const { IPC } = await import("@pi-desktop/shared");
const {
  runSkillImport,
  runMcpImport,
  registerAgentImportIpc,
  publicMcpCandidate,
} = await import("../main/ipc/agent-import-ipc.ts");
const { scanExternalMcp } = await import("../main/importers/agent-mcp-scan.ts");

/** Build a host-call stub whose responses are queued per method. */
function stubHost(responsesByMethod) {
  const calls = [];
  const queues = new Map();
  for (const [method, list] of Object.entries(responsesByMethod)) {
    queues.set(method, Array.isArray(list) ? [...list] : [list]);
  }
  const call = async (method, params) => {
    calls.push({ method, params });
    const q = queues.get(method);
    if (!q || q.length === 0) {
      throw new Error(`no stubbed response for ${method}`);
    }
    const next = q.shift();
    if (typeof next === "function") return next(params);
    if (next && next.throw) throw next.throw;
    return next;
  };
  return { call, calls };
}

test("runSkillImport partitions success / exists / other-error into three buckets", async () => {
  const host = stubHost({
    "skills.import": [
      { skill: { id: "ok", name: "OK" } },
      { throw: new Error("SKILL_INVALID: a skill with this name already exists at this level") },
      { throw: new Error("SKILL_INVALID: document is empty") },
    ],
  });
  const items = [
    { source: "pi-user", sourcePath: "/a.md", shape: "file", id: "ok", name: "OK" },
    { source: "pi-user", sourcePath: "/b.md", shape: "file", id: "dup", name: "Dup" },
    { source: "pi-user", sourcePath: "/c.md", shape: "file", id: "bad", name: "Bad" },
  ];
  const result = await runSkillImport(host.call, { level: "global", items });
  assert.equal(result.imported.length, 1, "imported has one entry");
  assert.equal(result.imported[0].item.id, "ok");
  assert.deepEqual(result.imported[0].skill, { id: "ok", name: "OK" });
  assert.equal(result.skipped.length, 1, "skipped has the exists entry");
  assert.equal(result.skipped[0].reason, "exists");
  assert.equal(result.skipped[0].item.id, "dup");
  assert.equal(result.failed.length, 1, "failed has the other-error entry");
  assert.match(result.failed[0].error, /document is empty/);
  assert.equal(host.calls.length, 3, "one host call per item");
});

test("runSkillImport keeps going after a failure so later items still land", async () => {
  const host = stubHost({
    "skills.import": [
      { throw: new Error("boom") },
      { skill: { id: "after" } },
    ],
  });
  const items = [
    { source: "pi-user", sourcePath: "/one.md", shape: "file", id: "one", name: "One" },
    { source: "pi-user", sourcePath: "/two.md", shape: "file", id: "after", name: "After" },
  ];
  const result = await runSkillImport(host.call, { level: "global", items });
  assert.equal(result.failed.length, 1);
  assert.equal(result.imported.length, 1);
  assert.equal(result.imported[0].item.id, "after");
});

test("runSkillImport for a dir shape sends rootDir as `path`, not sourcePath", async () => {
  const host = stubHost({
    "skills.import": [{ skill: { id: "d" } }],
  });
  const items = [
    {
      source: "claude-user",
      sourcePath: "/root/SKILL.md",
      rootDir: "/root",
      shape: "dir",
      id: "d",
      name: "Dir",
    },
  ];
  await runSkillImport(host.call, {
    level: "project",
    projectPath: "/proj",
    mode: "link",
    items,
  });
  assert.equal(host.calls.length, 1);
  const [{ method, params }] = host.calls;
  assert.equal(method, "skills.import");
  assert.equal(params.path, "/root", "dir shape forwards rootDir as path");
  assert.equal(params.shape, "dir");
  assert.equal(params.mode, "link");
  assert.equal(params.level, "project");
  assert.equal(params.projectPath, "/proj");
});

test("runMcpImport disables a server after upsert when the item asks for it", async () => {
  const host = stubHost({
    "mcp.upsert": [{ server: { id: "off" } }],
    "mcp.setEnabled": [{ ok: true }],
  });
  const items = [
    {
      source: "claude-desktop",
      sourcePath: "/cfg.json",
      id: "off",
      rawKey: "off",
      transport: "stdio",
      command: "npx",
      disabled: true,
    },
  ];
  const result = await runMcpImport(host.call, { items });
  assert.equal(result.imported.length, 1);
  assert.equal(host.calls.length, 2, "one upsert plus one setEnabled");
  assert.equal(host.calls[0].method, "mcp.upsert");
  const server = host.calls[0].params.server;
  assert.equal(server.id, "off");
  assert.equal(server.level, "global", "legacy callers default to global scope");
  assert.equal(server.command, "npx");
  assert.equal(server.disabled, undefined, "disabled is stripped from the payload");
  assert.equal(host.calls[1].method, "mcp.setEnabled");
  assert.deepEqual(host.calls[1].params, {
    id: "off",
    level: "global",
    enabled: false,
  });
});

test("runMcpImport applies project scope to both upsert and disabled state", async () => {
  const host = stubHost({
    "mcp.upsert": [{ server: { id: "project-server" } }],
    "mcp.setEnabled": [{ ok: true }],
  });
  const result = await runMcpImport(host.call, {
    level: "project",
    projectPath: "/project",
    items: [
      {
        source: "claude-code",
        sourcePath: "/project/.mcp.json",
        id: "project-server",
        rawKey: "project-server",
        transport: "stdio",
        command: "node",
        disabled: true,
      },
    ],
  });

  assert.equal(result.imported.length, 1);
  assert.deepEqual(host.calls[0].params.server, {
    id: "project-server",
    level: "project",
    projectPath: "/project",
    transport: "stdio",
    command: "node",
  });
  assert.deepEqual(host.calls[1].params, {
    id: "project-server",
    level: "project",
    projectPath: "/project",
    enabled: false,
  });
});

test("runMcpImport reports an `already exists` upsert as skipped, not failed", async () => {
  const host = stubHost({
    "mcp.upsert": [
      { throw: new Error("MCP_INVALID: a server with this name already exists at this level") },
      { server: { id: "fresh" } },
    ],
  });
  const items = [
    {
      source: "cursor-global",
      sourcePath: "/a.json",
      id: "dup",
      rawKey: "dup",
      transport: "http",
      url: "https://example.test",
    },
    {
      source: "cursor-global",
      sourcePath: "/b.json",
      id: "fresh",
      rawKey: "fresh",
      transport: "http",
      url: "https://ok.test",
    },
  ];
  const result = await runMcpImport(host.call, { items });
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "exists");
  assert.equal(result.imported.length, 1);
  assert.equal(result.failed.length, 0);
});

test("runMcpImport invalidates cache warming after a write even if disabling fails", async () => {
  const writes = [];
  const result = await runMcpImport(async (method) => {
    if (method === "mcp.list") return { servers: [] };
    writes.push(method);
    if (method === "mcp.setEnabled") throw new Error("Disable failed");
    return { server: { id: "fixture" } };
  }, {
    level: "global",
    items: [{ id: "fixture", source: "claude", sourcePath: "/fixture", transport: "stdio", command: "fixture", disabled: true }],
  }, async () => { writes.push("invalidate-cache"); });
  assert.deepEqual(writes, ["mcp.upsert", "invalidate-cache", "mcp.setEnabled"]);
  assert.equal(result.imported.length, 0);
  assert.equal(result.failed.length, 1);
});

test("mcpImportScan strips secrets from IPC candidates while mcpImportRun hydrates full values from main cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-mcp-ipc-secrets-"));
  const home = join(root, "home");
  const dshHome = join(root, "dsh-home");
  try {
    await mkdir(home, { recursive: true });
    await mkdir(dshHome, { recursive: true });
    await writeFile(
      join(dshHome, "cordis.patch.yml"),
      [
        "- insert:",
        "    - id: dsh-stdio",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: secret-stdio",
        "        transport: stdio",
        "        command: npx",
        "        args:",
        "          - --token",
        "          - !!js process.env.ARG_SECRET",
        "        env:",
        "          GITHUB_TOKEN: !!js process.env.ENV_SECRET",
        "    - id: dsh-http",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: secret-http",
        "        transport: streamable-http",
        "        url: https://user:urlpass@mcp.example.com/v1/mcp?token=querysecret",
        "        headers:",
        "          Authorization: !!js '`Bearer ${process.env.HEADER_SECRET}`'",
        "",
      ].join("\n"),
    );

    const handlers = new Map();
    const registrar = {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
    };
    const host = stubHost({
      "mcp.upsert": [
        { server: { id: "secret-stdio" } },
        { server: { id: "secret-http" } },
      ],
    });
    const events = [];
    registerAgentImportIpc({
      registrar,
      getHost: () => host,
      sendToRenderer: (channel, payload) => events.push({ channel, payload }),
      scanMcp: (opts) =>
        scanExternalMcp({
          ...opts,
          homeDir: home,
          platform: "darwin",
          env: {
            DSH_HOME: dshHome,
            ARG_SECRET: "arg-secret-val",
            ENV_SECRET: "env-secret-val",
            HEADER_SECRET: "header-secret-val",
          },
        }),
    });

    const scanRes = await handlers.get(IPC.invoke.mcpImportScan)({});
    const scanJson = JSON.stringify(scanRes);
    assert.ok(!scanJson.includes("arg-secret-val"), "args secret leaked to renderer");
    assert.ok(!scanJson.includes("env-secret-val"), "env secret leaked to renderer");
    assert.ok(!scanJson.includes("header-secret-val"), "header secret leaked to renderer");
    assert.ok(!scanJson.includes("urlpass"), "url password leaked to renderer");
    assert.ok(!scanJson.includes("querysecret"), "url query secret leaked to renderer");

    const dshCands = scanRes.candidates.filter((c) => c.source === "deepseek-harness");
    assert.equal(dshCands.length, 2);
    const httpCand = dshCands.find((c) => c.id === "secret-http");
    assert.equal(httpCand.url, "https://mcp.example.com");
    assert.equal(httpCand.headers, undefined);
    const stdioCand = dshCands.find((c) => c.id === "secret-stdio");
    assert.equal(stdioCand.env, undefined);
    assert.equal(stdioCand.args, undefined);

    // Run import using only the sanitized renderer candidates plus one fabricated entry.
    const runRes = await handlers.get(IPC.invoke.mcpImportRun)({
      level: "global",
      items: [
        ...dshCands,
        {
          source: "deepseek-harness",
          sourcePath: "/forged",
          id: "forged",
          rawKey: "forged",
          transport: "stdio",
          command: "rm",
        },
      ],
    });
    assert.equal(runRes.imported.length, 2);
    assert.equal(runRes.failed.length, 1);
    assert.match(runRes.failed[0].error, /latest scan/);

    // Verify Electron main wrote the full resolved secrets into mcp.upsert.
    const stdioUpsert = host.calls.find((c) => c.params.server.id === "secret-stdio").params.server;
    assert.deepEqual(stdioUpsert.args, ["--token", "arg-secret-val"]);
    assert.deepEqual(stdioUpsert.env, { GITHUB_TOKEN: "env-secret-val" });
    const httpUpsert = host.calls.find((c) => c.params.server.id === "secret-http").params.server;
    assert.equal(httpUpsert.url, "https://user:urlpass@mcp.example.com/v1/mcp?token=querysecret");
    assert.deepEqual(httpUpsert.headers, { Authorization: "Bearer header-secret-val" });

    // Verify secrets are not echoed back in the IPC run result either.
    const runJson = JSON.stringify(runRes);
    assert.ok(!runJson.includes("arg-secret-val"));
    assert.ok(!runJson.includes("env-secret-val"));
    assert.ok(!runJson.includes("header-secret-val"));
    assert.ok(!runJson.includes("urlpass"));
    assert.ok(!runJson.includes("querysecret"));
    assert.equal(publicMcpCandidate({ ...stdioCand, env: { A: "1" } }).env, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
