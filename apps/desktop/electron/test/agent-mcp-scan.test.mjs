import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const { scanExternalMcp, parseCodexMcpToml } = await import(
  "../main/importers/agent-mcp-scan.ts"
);

async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), "pi-mcp-scan-"));
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  return { root, home };
}

test("claude-desktop config on darwin is read and mapped to a candidate", async () => {
  const { root, home } = await makeHome();
  try {
    const cfg = join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    await mkdir(dirname(cfg), { recursive: true });
    await writeFile(
      cfg,
      JSON.stringify({
        mcpServers: {
          "context 7": { command: "npx", args: ["-y", "@upstash/context7-mcp"], env: { A: "1" } },
        },
      }),
    );
    const result = await scanExternalMcp({ homeDir: home, platform: "darwin", env: {} });
    const found = result.candidates.find((c) => c.source === "claude-desktop");
    assert.ok(found, "candidate missing");
    assert.equal(found.transport, "stdio");
    assert.equal(found.command, "npx");
    assert.deepEqual(found.args, ["-y", "@upstash/context7-mcp"]);
    assert.deepEqual(found.env, { A: "1" });
    assert.equal(found.rawKey, "context 7");
    assert.equal(found.id, "context-7");
    const src = result.sources.find((s) => s.kind === "claude-desktop");
    assert.equal(src.exists, true);
    assert.equal(src.count, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("claude-desktop config on win32 honours APPDATA and falls back to HOME", async () => {
  const { root, home } = await makeHome();
  try {
    const cfg = join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json");
    await mkdir(dirname(cfg), { recursive: true });
    await writeFile(cfg, JSON.stringify({ mcpServers: { s: { command: "c" } } }));
    const result = await scanExternalMcp({ homeDir: home, platform: "win32", env: {} });
    const src = result.sources.find((s) => s.kind === "claude-desktop");
    assert.equal(src.exists, true);
    assert.equal(src.path.endsWith("Roaming/Claude/claude_desktop_config.json") ||
      src.path.endsWith("Roaming\\Claude\\claude_desktop_config.json"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("claude-code merges .claude.json legacy with settings.json overrides", async () => {
  const { root, home } = await makeHome();
  try {
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { alpha: { command: "old" }, beta: { command: "b" } } }),
    );
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ mcpServers: { alpha: { command: "new" }, gamma: { command: "g" } } }),
    );
    const result = await scanExternalMcp({ homeDir: home, platform: "linux", env: {} });
    const found = result.candidates.filter((c) => c.source === "claude-code");
    const ids = found.map((c) => c.id).sort();
    assert.deepEqual(ids, ["alpha", "beta", "gamma"]);
    const alpha = found.find((c) => c.id === "alpha");
    assert.equal(alpha.command, "new");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cursor global and project trees each report their own candidates", async () => {
  const { root, home } = await makeHome();
  const project = join(root, "project");
  try {
    await mkdir(join(home, ".cursor"), { recursive: true });
    await writeFile(
      join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: { url: "https://mcp.example.com/sse", headers: { Authorization: "Bearer x" }, type: "sse" },
        },
      }),
    );
    await mkdir(join(project, ".cursor"), { recursive: true });
    await writeFile(
      join(project, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { local: { command: "./bin/mcp" } } }),
    );
    const result = await scanExternalMcp({
      homeDir: home,
      projectPath: project,
      platform: "linux",
      env: {},
    });
    const global = result.candidates.find((c) => c.source === "cursor-global");
    assert.equal(global.transport, "http");
    assert.equal(global.url, "https://mcp.example.com/sse");
    assert.deepEqual(global.headers, { Authorization: "Bearer x" });
    assert.ok(global.warnings.includes("declared sse mapped to http"));
    const proj = result.candidates.find((c) => c.source === "cursor-project");
    assert.equal(proj.transport, "stdio");
    assert.equal(proj.command, "./bin/mcp");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("codex config.toml is parsed with the mini TOML reader", async () => {
  const { root, home } = await makeHome();
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      [
        "# top comment",
        "[mcp_servers.playwright]",
        'command = "npx"',
        'args = ["-y", "@playwright/mcp"]',
        'env = { HEADLESS = "1" }',
        "",
        "[mcp_servers.remote]",
        'url = "https://mcp.example.com/rpc"',
        'transport = "http"',
      ].join("\n"),
    );
    const result = await scanExternalMcp({ homeDir: home, platform: "linux", env: {} });
    const cands = result.candidates.filter((c) => c.source === "codex");
    assert.equal(cands.length, 2);
    const pw = cands.find((c) => c.id === "playwright");
    assert.equal(pw.transport, "stdio");
    assert.equal(pw.command, "npx");
    assert.deepEqual(pw.args, ["-y", "@playwright/mcp"]);
    assert.deepEqual(pw.env, { HEADLESS: "1" });
    const remote = cands.find((c) => c.id === "remote");
    assert.equal(remote.transport, "http");
    assert.equal(remote.url, "https://mcp.example.com/rpc");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("opencode maps command-array and remote-url shapes", async () => {
  const { root, home } = await makeHome();
  try {
    const xdg = join(home, ".config", "opencode");
    await mkdir(xdg, { recursive: true });
    await writeFile(
      join(xdg, "opencode.json"),
      JSON.stringify({
        mcp: {
          local: { type: "local", command: ["node", "server.js", "--port", "8080"] },
          net: { type: "remote", url: "http://192.168.1.5:9000/mcp" },
        },
      }),
    );
    const result = await scanExternalMcp({ homeDir: home, platform: "linux", env: {} });
    const cands = result.candidates.filter((c) => c.source === "opencode");
    const local = cands.find((c) => c.id === "local");
    assert.equal(local.transport, "stdio");
    assert.equal(local.command, "node");
    assert.deepEqual(local.args, ["server.js", "--port", "8080"]);
    const net = cands.find((c) => c.id === "net");
    assert.equal(net.transport, "http");
    assert.equal(net.url, "http://192.168.1.5:9000/mcp");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid json is reported through sources[].error, never as a candidate", async () => {
  const { root, home } = await makeHome();
  try {
    await mkdir(join(home, ".cursor"), { recursive: true });
    await writeFile(join(home, ".cursor", "mcp.json"), "{ not json");
    const result = await scanExternalMcp({ homeDir: home, platform: "linux", env: {} });
    const src = result.sources.find((s) => s.kind === "cursor-global");
    assert.equal(src.exists, true);
    assert.match(src.error, /invalid json/);
    assert.equal(result.candidates.filter((c) => c.source === "cursor-global").length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("chatgpt-desktop always reports as not detected until a stable path exists", async () => {
  const { root, home } = await makeHome();
  try {
    const result = await scanExternalMcp({ homeDir: home, platform: "darwin", env: {} });
    const src = result.sources.find((s) => s.kind === "chatgpt-desktop");
    assert.ok(src);
    assert.equal(src.exists, false);
    assert.equal(src.count, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseCodexMcpToml ignores unrelated sections and comments", () => {
  const parsed = parseCodexMcpToml(
    [
      "[other]",
      'x = "1"',
      "[mcp_servers.only]",
      'command = "run" # inline comment',
      "disabled = true",
    ].join("\n"),
  );
  assert.deepEqual(Object.keys(parsed), ["only"]);
  assert.equal(parsed.only.command, "run");
  assert.equal(parsed.only.disabled, true);
});

test("WorkBuddy global, intl, and project mcp.json files are scanned (including JSONC)", async () => {
  const { root, home } = await makeHome();
  const project = join(root, "project");
  try {
    await mkdir(join(home, ".workbuddy"), { recursive: true });
    await writeFile(
      join(home, ".workbuddy", "mcp.json"),
      `{
        // WorkBuddy JSONC comment
        "mcpServers": {
          "rea": {
            "command": "/usr/local/bin/node",
            "args": ["/opt/rea/bin.js", "mcp"],
          },
        },
      }`,
    );
    await mkdir(join(home, ".workbuddy-ai"), { recursive: true });
    await writeFile(
      join(home, ".workbuddy-ai", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          rea: { command: "duplicate-ignored" },
          remote: { url: "https://mcp.workbuddy.example/http", type: "http" },
        },
      }),
    );
    await mkdir(join(project, ".workbuddy"), { recursive: true });
    await writeFile(
      join(project, ".workbuddy", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          proj: { command: "./scripts/mcp.sh" },
        },
      }),
    );

    const result = await scanExternalMcp({
      homeDir: home,
      projectPath: project,
      platform: "darwin",
      env: {},
    });
    const wbGlobal = result.candidates.filter((c) => c.source === "workbuddy-global");
    assert.deepEqual(
      wbGlobal.map((c) => c.id).sort(),
      ["rea", "remote"],
    );
    assert.equal(wbGlobal.find((c) => c.id === "rea")?.command, "/usr/local/bin/node");
    assert.equal(wbGlobal.find((c) => c.id === "remote")?.transport, "http");

    const wbProj = result.candidates.filter((c) => c.source === "workbuddy-project");
    assert.equal(wbProj.length, 1);
    assert.equal(wbProj[0].command, "./scripts/mcp.sh");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("DeepSeek Harness scans root cordis.patch.yml and safely handles !!js expressions", async () => {
  const { root, home } = await makeHome();
  const dshHome = join(root, "dsh-home");
  try {
    await mkdir(join(dshHome, "profiles", "web"), { recursive: true });
    await writeFile(
      join(dshHome, "cordis.patch.yml"),
      [
        "- insert:",
        "    - id: rea-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: rea",
        "        transport: stdio",
        "        command: /usr/local/bin/node",
        "        args:",
        "          - /opt/rea/bin.js",
        "          - mcp",
        "        env:",
        "          API_TOKEN: !!js process.env.MY_TOKEN",
        "          MISSING_VAR: !!js process.env.UNSET_TOKEN",
        '          DANGEROUS: !!js "require(\'fs\').readFileSync(\'/etc/passwd\')"',
        "    - id: mcp-browserless",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: browserless",
        "        transport: streamable-http",
        "        url: https://mcp.browserless.io/mcp",
        "        headers:",
        "          Authorization: !!js '`Bearer ${process.env.BROWSERLESS_TOKEN}`'",
        "    - id: other-plugin",
        '      name: "@deepseek-ai/dsh-other"',
        "      config:",
        "        foo: bar",
        "",
      ].join("\n"),
    );
    // profiles/*/cordis.patch.yml must NOT be scanned (root-only policy).
    await writeFile(
      join(dshHome, "profiles", "web", "cordis.patch.yml"),
      [
        "- insert:",
        "    - id: profile-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: profile-only",
        "        transport: stdio",
        "        command: ignored",
        "",
      ].join("\n"),
    );

    const result = await scanExternalMcp({
      homeDir: home,
      platform: "darwin",
      env: {
        DSH_HOME: dshHome,
        MY_TOKEN: "tok-123",
        BROWSERLESS_TOKEN: "bl-456",
      },
    });
    const dsh = result.candidates.filter((c) => c.source === "deepseek-harness");
    assert.deepEqual(
      dsh.map((c) => c.id).sort(),
      ["browserless", "rea"],
    );

    const rea = dsh.find((c) => c.id === "rea");
    assert.equal(rea.transport, "stdio");
    assert.equal(rea.command, "/usr/local/bin/node");
    assert.deepEqual(rea.args, ["/opt/rea/bin.js", "mcp"]);
    assert.equal(rea.env.API_TOKEN, "tok-123");
    assert.equal("MISSING_VAR" in rea.env, false);
    assert.equal("DANGEROUS" in rea.env, false);
    assert.ok(rea.warnings.some((w) => w.includes("UNSET_TOKEN")));
    assert.ok(rea.warnings.some((w) => w.includes("skipped unsupported !!js")));

    const browserless = dsh.find((c) => c.id === "browserless");
    assert.equal(browserless.transport, "http");
    assert.equal(browserless.url, "https://mcp.browserless.io/mcp");
    assert.deepEqual(browserless.headers, { Authorization: "Bearer bl-456" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("MCP scanner skips oversized config files and reports an error", async () => {
  const { root, home } = await makeHome();
  try {
    await mkdir(join(home, ".workbuddy"), { recursive: true });
    await writeFile(join(home, ".workbuddy", "mcp.json"), " ".repeat(1024 * 1024 + 64));
    const result = await scanExternalMcp({ homeDir: home, platform: "darwin", env: {} });
    const src = result.sources.find((s) => s.kind === "workbuddy-global");
    assert.ok(src);
    assert.match(src.error ?? "", /exceeds/);
    assert.equal(result.candidates.filter((c) => c.source === "workbuddy-global").length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("DeepSeek Harness preserves positional alignment when a !!js arg is unresolved", async () => {
  const { root, home } = await makeHome();
  const dshHome = join(root, "dsh-home");
  try {
    await mkdir(dshHome, { recursive: true });
    await writeFile(
      join(dshHome, "cordis.patch.yml"),
      [
        "- insert:",
        "    - id: cli-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: cli",
        "        transport: stdio",
        "        command: my-mcp",
        "        args:",
        "          - --token",
        "          - !!js process.env.UNSET_CLI_TOKEN",
        "          - --port",
        '          - "8080"',
        "",
      ].join("\n"),
    );
    const result = await scanExternalMcp({
      homeDir: home,
      platform: "darwin",
      env: { DSH_HOME: dshHome },
    });
    const cli = result.candidates.find((c) => c.source === "deepseek-harness" && c.id === "cli");
    assert.ok(cli);
    assert.deepEqual(cli.args, ["--token", "", "--port", "8080"]);
    assert.ok(cli.warnings.some((w) => w.includes("UNSET_CLI_TOKEN")));
    assert.ok(cli.warnings.some((w) => w.includes("argument positions")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
