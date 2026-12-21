#!/usr/bin/env node
/**
 * E2E-MCP-HTTP-session-expiry: real registry RPC -> user MCP runtime -> HTTP.
 * Run after desktop build:deps and cargo build -p host-core.
 * No model provider, running Desktop, or user's MCP configuration is used.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UserMcpRuntime } from "../apps/desktop/electron/main/user-mcp.ts";
import {
  McpServerClient,
  describeMcpContent,
} from "../apps/desktop/electron/main/plugin-mcp.ts";
import { startSessionServer } from "../apps/desktop/test/helpers/mcp-session-server.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

test(
  "E2E-MCP-HTTP-session-expiry: a registered tool recovers without Test connection",
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(
      join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "mcp-expiry-e2e-"),
    );
    const home = join(dir, "home");
    const project = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(project)]);
    let fixture;
    let runtime;
    let host;
    t.after(async () => {
      runtime?.disposeAll();
      const cleanup = await Promise.allSettled([fixture?.close(), host?.stop()]);
      await rm(dir, { recursive: true, force: true });
      for (const result of cleanup) {
        if (result.status === "rejected") throw result.reason;
      }
    });
    fixture = await startSessionServer();
    host = new Host(resolveHostBinary(), join(dir, "data"), {
      quiet: true,
      env: {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        PI_DESKTOP_AGENTS_DIR: join(dir, "agents"),
        PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
      },
    });
    await host.start();
    await host.call("mcp.upsert", {
      server: {
        id: "expiry-e2e",
        label: "Session expiry fixture",
        level: "global",
        transport: "http",
        url: fixture.url,
        enabled: true,
        scope: { mode: "global", projects: [] },
      },
    });
    const saved = await host.call("mcp.list", { level: "global" });
    assert.equal(saved.servers.length, 1);
    runtime = new UserMcpRuntime({
      createClient: (config) =>
        new McpServerClient({
          ...config,
          connectTimeoutMs: 2_000,
          callTimeoutMs: 5_000,
        }),
    });
    async function refresh() {
      const { servers } = await host.call("mcp.active", { projectPath: project });
      runtime.setRecords(servers, project);
    }
    await refresh();
    const descriptors = await runtime.toolsForProject(project);
    assert.equal(descriptors.length, 1);
    const name = descriptors[0].fullName;
    const first = await runtime.callTool(name, { beforeExpiry: true }, project);
    assert.equal(describeMcpContent(first.content), '{"beforeExpiry":true}');
    fixture.expire();
    fixture.tools = [{ name: "echo" }, { name: "new_tool" }];
    await assert.rejects(
      runtime.callTool(name, { expiredCall: true }, project),
      { code: "HTTP_ERROR", status: 404 },
    );
    assert.equal(
      fixture.executions.length,
      1,
      "the failed invocation must not be replayed",
    );
    const recovered = await runtime.callTool(
      name,
      { afterExpiry: true },
      project,
    );
    assert.equal(describeMcpContent(recovered.content), '{"afterExpiry":true}');
    assert.equal(fixture.executions.length, 2);
    assert.equal(runtime.statusFor("expiry-e2e").state, "ready");
    assert.equal(runtime.statusFor("expiry-e2e").toolCount, 2);
    const initializes = () =>
      fixture.requests.filter(({ message }) => message.method === "initialize");
    assert.equal(initializes().length, 2);
    assert.ok(
      initializes().every(({ headers }) => headers["mcp-session-id"] === undefined),
    );
    assert.deepEqual(
      fixture.executions.map(({ headers }) => headers["mcp-session-id"]),
      ["session-1", "session-2"],
    );

    fixture.expire();
    fixture.initializeStatus = 503;
    await assert.rejects(
      runtime.callTool(name, {}, project),
      { code: "HTTP_ERROR", status: 404 },
    );
    assert.equal(initializes().length, 3, "one failed call repairs the session once");
    assert.equal(runtime.statusFor("expiry-e2e").state, "failed");
    assert.deepEqual(
      (await runtime.toolsForProject(project)).map((tool) => tool.toolName),
      ["echo", "new_tool"],
      "offline declarations remain available for explicit retry",
    );
    assert.equal(initializes().length, 3, "assembly does not retry failed recovery");
    assert.equal(fixture.executions.length, 2);
    fixture.initializeStatus = 200;
    await runtime.callTool(name, { laterExplicitCall: true }, project);
    assert.equal(initializes().length, 4);
    assert.equal(fixture.executions.length, 3);

    let replacedResponse = false;
    fixture.onRequest = (request, res) => {
      if (request.message.method !== "tools/call" || replacedResponse) return false;
      replacedResponse = true;
      fixture.executions.push(request);
      res.writeHead(404, { "content-type": "text/plain" }).end("Not Found");
      return true;
    };
    await assert.rejects(
      runtime.callTool(name, { outcomeUnknown: true }, project),
      { status: 404 },
    );
    assert.equal(
      fixture.executions.length,
      4,
      "an executed call followed by a generic 404 is not replayed",
    );
    assert.equal(initializes().length, 5);
    await runtime.callTool(name, { nextSeparateCall: true }, project);
    assert.equal(fixture.executions.length, 5);
    assert.equal(initializes().length, 5);

    await host.call("mcp.setEnabled", {
      id: "expiry-e2e",
      level: "global",
      enabled: false,
    });
    await refresh();
    const requestsBeforeDisabledCall = fixture.requests.length;
    await assert.rejects(
      runtime.callTool(name, {}, project),
      { errorCode: "TOOL_NOT_FOUND" },
    );
    assert.equal(fixture.requests.length, requestsBeforeDisabledCall);
  },
);
