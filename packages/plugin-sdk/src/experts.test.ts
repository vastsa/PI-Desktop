import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PLUGIN_PERMISSIONS,
  defineExpert,
  validateExpertContributions,
  validateManifest,
  type ExpertModule,
  type PluginPermission,
} from "./index.js";

function baseManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: "acme.plugin-builder",
    name: "Plugin Builder",
    version: "2.0.0",
    main: "./dist/main.js",
    permissions: ["agent.expert"],
    ...overrides,
  };
}

describe("plugin-sdk multi-version experts validation", () => {
  it("registers agent.expert in PLUGIN_PERMISSIONS and enforces it for non-empty contributes.experts", () => {
    expect(PLUGIN_PERMISSIONS).toContain("agent.expert");
    const perm: PluginPermission = "agent.expert";
    expect(perm).toBe("agent.expert");

    const experts = [
      {
        id: "plugin-builder",
        label: "Plugin Builder Expert",
        latest: "1.0.0",
        versions: { "1.0.0": {} },
      },
    ];

    expect(
      validateManifest(baseManifest({ permissions: [], contributes: { experts } })),
    ).toEqual({
      ok: false,
      error: "contributes.experts requires the agent.expert permission",
    });

    expect(
      validateManifest(
        baseManifest({ permissions: ["agent.tool.register"], contributes: { experts } }),
      ),
    ).toEqual({
      ok: false,
      error: "contributes.experts requires the agent.expert permission",
    });

    expect(
      validateManifest(baseManifest({ permissions: [], contributes: { experts: [] } })).ok,
    ).toBe(true);

    expect(
      validateManifest(baseManifest({ permissions: ["agent.expert"], contributes: { experts } })).ok,
    ).toBe(true);
  });

  it("accepts partial Expert translations but rejects malformed locale entries", () => {
    const expert = { id: "audit", label: "Audit", latest: "1", versions: { "1": {} } };
    const validate = (i18n: unknown) => validateExpertContributions([{ ...expert, i18n }]);
    expect(validate({ en: { label: "Audit" }, "zh-CN": { description: "检查代码" } })).toBeUndefined();
    for (const invalid of [[], { en: null }, { en: { label: 42 } }, { fr: { description: [] } }, { constructor: {} }]) {
      expect(validate(invalid)).toContain("i18n");
    }
  });

  it("exports defineExpert identity helper from the SDK root", () => {
    const mod = defineExpert({
      async onActivate() {},
      tools: {
        scan: async (args) => ({ scanned: args }),
      },
      checks: {
        verify: () => ({ action: "accept", summary: "ok" }),
      },
    });
    const typed: ExpertModule = mod;
    expect(typed).toBe(mod);
    expect(typeof typed.tools?.scan).toBe("function");
    expect(typeof typed.checks?.verify).toBe("function");
  });

  it("accepts a multi-version expert declaring role grants for both main and subagent", () => {
    const res = validateManifest(
      baseManifest({
        permissions: ["agent.expert", "agent.tool.register"],
        contributes: {
          experts: [
            {
              id: "plugin-builder",
              label: "Plugin Builder Expert",
              latest: "2.0.0",
              versions: {
                "2.0.0": {
                  entry: "./dist/v2/expert.js",
                  skills: ["./skills/plugin-dev"],
                  privateTools: [
                    { name: "build_plugin", description: "Build plugin package" },
                    { name: "profile_boot", description: "Measure startup time" },
                  ],
                  privateMcpServers: [
                    {
                      id: "perf",
                      label: "Perf MCP",
                      transport: "stdio",
                      command: "node",
                      args: ["./mcp/perf.js"],
                      env: { API_TOKEN: { setting: "perfToken" }, MODE: "strict" },
                    },
                    {
                      id: "telemetry",
                      label: "Telemetry MCP",
                      transport: "http",
                      url: "https://mcp.example.com/v1",
                      headers: { Authorization: { setting: "apiKey" } },
                    },
                  ],
                  subagents: {
                    inheritGlobal: false,
                    local: [
                      {
                        name: "profiler",
                        description: "Measures startup latency",
                        promptFile: "./prompts/profiler.md",
                      },
                    ],
                  },
                  roles: {
                    main: { tools: ["build_plugin"], skills: ["./skills/plugin-dev"] },
                    profiler: {
                      tools: ["profile_boot"],
                      mcp: ["perf", "telemetry"],
                      skills: ["./skills/plugin-dev"],
                    },
                  },
                  checks: [
                    { id: "delivery-checklist", appliesTo: ["delivery", "goalStage"], required: true },
                  ],
                },
                "1.0.0": {
                  entry: "./dist/v1/expert.js",
                },
              },
            },
          ],
        },
      }),
    );
    expect(res.ok).toBe(true);
  });

  it("rejects missing latest version, path traversal, and undeclared role grants", () => {
    expect(
      validateExpertContributions([
        { id: "bad", label: "Bad", latest: "2.0.0", versions: { "1.0.0": {} } },
      ]),
    ).toContain("latest");

    expect(
      validateExpertContributions([
        {
          id: "bad-path",
          label: "Bad Path",
          latest: "1.0.0",
          versions: { "1.0.0": { entry: "../escape.js" } },
        },
      ]),
    ).toContain("safe relative path");

    expect(
      validateExpertContributions([
        {
          id: "bad-role",
          label: "Bad Role",
          latest: "1.0.0",
          versions: {
            "1.0.0": {
              privateTools: [{ name: "t1", description: "d1" }],
              roles: { main: { tools: ["nonexistent"] } },
            },
          },
        },
      ]),
    ).toContain("undeclared private tool");
  });

  it("rejects prototype-pollution keys and invalid identifiers across tools, subagents, checks, and roles", () => {
    for (const forbidden of ["__proto__", "constructor", "prototype"]) {
      expect(
        validateExpertContributions([
          {
            id: "proto-tool",
            label: "Proto Tool",
            latest: "1.0.0",
            versions: {
              "1.0.0": {
                privateTools: [{ name: forbidden, description: "bad" }],
              },
            },
          },
        ]),
      ).toMatch(/invalid tool identifier/);

      expect(
        validateExpertContributions([
          {
            id: "proto-sub",
            label: "Proto Sub",
            latest: "1.0.0",
            versions: {
              "1.0.0": {
                subagents: { local: [{ name: forbidden, description: "bad" }] },
              },
            },
          },
        ]),
      ).toMatch(/invalid role identifier/);

      expect(
        validateExpertContributions([
          {
            id: "proto-check",
            label: "Proto Check",
            latest: "1.0.0",
            versions: {
              "1.0.0": {
                checks: [{ id: forbidden, appliesTo: ["delivery"] }],
              },
            },
          },
        ]),
      ).toMatch(/invalid check identifier/);

      const roles = JSON.parse(`{"${forbidden}": {}}`);
      expect(
        validateExpertContributions([
          {
            id: "proto-role-key",
            label: "Proto Role Key",
            latest: "1.0.0",
            versions: {
              "1.0.0": { roles },
            },
          },
        ]),
      ).toMatch(/invalid role key/);
    }

    expect(
      validateExpertContributions([
        {
          id: "bad-id-shape",
          label: "Bad Tool",
          latest: "1.0.0",
          versions: {
            "1.0.0": {
              privateTools: [{ name: "9starts_with_digit", description: "bad" }],
            },
          },
        },
      ]),
    ).toMatch(/invalid tool identifier/);

    expect(
      validateExpertContributions([
        {
          id: "bad-check-shape",
          label: "Bad Check",
          latest: "1.0.0",
          versions: {
            "1.0.0": {
              checks: [{ id: "has space", appliesTo: ["delivery"] }],
            },
          },
        },
      ]),
    ).toMatch(/invalid check identifier/);
  });

  it("rejects colliding normalized private tool wire names within the same version", () => {
    expect(
      validateExpertContributions([
        {
          id: "wire-collision",
          label: "Wire Collision",
          latest: "1.0.0",
          versions: {
            "1.0.0": {
              privateTools: [
                { name: "foo-bar", description: "Dash tool" },
                { name: "foo_bar", description: "Underscore tool" },
              ],
            },
          },
        },
      ]),
    ).toMatch(/colliding wire tool name/);

    expect(
      validateExpertContributions([
        {
          id: "wire-across-versions",
          label: "Wire Across Versions",
          latest: "2.0.0",
          versions: {
            "1.0.0": {
              privateTools: [{ name: "foo-bar", description: "v1 dash tool" }],
            },
            "2.0.0": {
              privateTools: [{ name: "foo_bar", description: "v2 underscore tool" }],
            },
          },
        },
      ]),
    ).toBeUndefined();
  });

  it("rejects unsafe subagent promptFile paths including traversal, absolute paths, and NUL bytes", () => {
    for (const badPath of [
      "../escape.md",
      "prompts/../../escape.md",
      "/etc/passwd",
      "C:\\Windows\\prompt.md",
      "file:///etc/passwd",
      "prompts/sub.md\0.txt",
      "   ",
    ]) {
      expect(
        validateExpertContributions([
          {
            id: "bad-sub-prompt",
            label: "Bad Sub Prompt",
            latest: "1.0.0",
            versions: {
              "1.0.0": {
                subagents: {
                  local: [{ name: "auditor", description: "Audits code", promptFile: badPath }],
                },
              },
            },
          },
        ]),
      ).toContain("promptFile must be a safe relative path");
    }
  });

  it("validates privateMcpServers via validateMcpServer including stdio, http, creds, mixed fields, duplicates, and cap", () => {
    const withMcps = (privateMcpServers: unknown[]) =>
      validateExpertContributions([
        {
          id: "mcp-test",
          label: "MCP Test",
          latest: "1.0.0",
          versions: { "1.0.0": { privateMcpServers } },
        },
      ]);

    // Valid stdio bare command & relative path
    expect(
      withMcps([
        { id: "bare", transport: "stdio", command: "npx", args: ["-y", "demo-mcp"], env: { TOKEN: { setting: "tok" } } },
        { id: "rel", label: "Local bin", transport: "stdio", command: "bin/server.js" },
        { id: "remote", transport: "http", url: "https://mcp.example.com/sse", headers: { "X-Key": { setting: "k" } } },
      ]),
    ).toBeUndefined();

    // Invalid stdio: absolute path, parent traversal, shell syntax, NUL byte
    expect(withMcps([{ id: "abs", transport: "stdio", command: "/usr/bin/node" }])).toMatch(/absolute/);
    expect(withMcps([{ id: "win", transport: "stdio", command: "C:\\node.exe" }])).toMatch(/absolute/);
    expect(withMcps([{ id: "trav", transport: "stdio", command: "../server.js" }])).toMatch(/\.\./);
    expect(withMcps([{ id: "shell", transport: "stdio", command: "node && sh" }])).toMatch(/executable name/);
    expect(withMcps([{ id: "nul", transport: "stdio", command: "bin/a\0b.js" }])).toMatch(/NUL/);

    // Invalid http: non-http protocol, bad URL, embedded credentials / authority "@"
    expect(withMcps([{ id: "file", transport: "http", url: "file:///etc/passwd" }])).toMatch(/http or https/);
    expect(withMcps([{ id: "bad", transport: "http", url: "not-a-url" }])).toMatch(/valid absolute url/);
    expect(withMcps([{ id: "creds", transport: "http", url: "https://user:secret@example.com/mcp" }])).toMatch(
      /"@" in authority/,
    );
    expect(withMcps([{ id: "useronly", transport: "http", url: "https://token@example.com/mcp" }])).toMatch(
      /"@" in authority/,
    );
    expect(withMcps([{ id: "bareat", transport: "http", url: "http://@127.0.0.1/mcp" }])).toMatch(
      /"@" in authority/,
    );

    // Mixed stdio/http fields
    expect(
      withMcps([{ id: "mixed1", transport: "stdio", command: "node", url: "https://example.com" }]),
    ).toMatch(/must not set url/);
    expect(
      withMcps([{ id: "mixed2", transport: "http", url: "https://example.com", command: "node" }]),
    ).toMatch(/must not set command/);

    // Forbidden identifier, duplicate IDs, and colliding normalized IDs
    expect(withMcps([{ id: "constructor", transport: "stdio", command: "node" }])).toMatch(/forbidden identifier/);
    expect(
      withMcps([
        { id: "dup", transport: "stdio", command: "node" },
        { id: "dup", transport: "http", url: "https://example.com/mcp" },
      ]),
    ).toMatch(/duplicate id/);
    expect(
      withMcps([
        { id: "my-db", transport: "stdio", command: "node" },
        { id: "my_db", transport: "http", url: "https://example.com/mcp" },
      ]),
    ).toMatch(/colliding server id/);

    // Max 8 servers cap
    const nineServers = Array.from({ length: 9 }, (_, i) => ({
      id: `srv_${i}`,
      transport: "stdio",
      command: "node",
    }));
    expect(withMcps(nineServers)).toMatch(/exceeds limit of 8/);
  });

  it("validates optional expert avatar paths strictly", () => {
    expect(
      validateExpertContributions([
        {
          id: "with-png",
          label: "With PNG",
          avatar: "assets/avatar.png",
          latest: "1.0.0",
          versions: { "1.0.0": {} },
        },
        {
          id: "with-svg",
          label: "With SVG",
          avatar: "./icons/badge.svg",
          latest: "1.0.0",
          versions: { "1.0.0": {} },
        },
      ]),
    ).toBeUndefined();

    for (const badAvatar of [
      "../escape.png",
      "/abs/icon.png",
      "https://example.com/a.png",
      "data:image/png;base64,AAAA",
      "assets/not-image.txt",
      "assets/avatar.png\0.svg",
      "",
    ]) {
      expect(
        validateExpertContributions([
          {
            id: "bad-avatar",
            label: "Bad Avatar",
            avatar: badAvatar,
            latest: "1.0.0",
            versions: { "1.0.0": {} },
          },
        ]),
      ).toContain("avatar");
    }
  });

  it("enforces full privateTools, subagents.local, and checks contract alignment with Host validator", () => {
    const version = (spec: Record<string, unknown>) =>
      validateExpertContributions([
        { id: "aligned", label: "Aligned", latest: "1.0.0", versions: { "1.0.0": spec } },
      ]);

    // privateTools: risk, planSafeActions, schema
    expect(
      version({ privateTools: [{ name: "t1", description: "ok", risk: "critical" }] }),
    ).toContain("risk");
    expect(
      version({ privateTools: [{ name: "t1", description: "ok", planSafeActions: ["ok", ""] }] }),
    ).toContain("planSafeActions");
    expect(
      version({ privateTools: [{ name: "t1", description: "ok", schema: ["not-an-object"] }] }),
    ).toContain("schema");

    // subagents: inheritGlobal, description, builtinTools, inline tools/mcp/skills
    expect(version({ subagents: { inheritGlobal: "true" } })).toContain("inheritGlobal");
    expect(version({ subagents: { local: [{ name: "auditor" }] } })).toContain("description");
    expect(
      version({
        subagents: { local: [{ name: "auditor", description: "Audit", builtinTools: [""] }] },
      }),
    ).toContain("builtinTools");
    expect(
      version({
        subagents: { local: [{ name: "auditor", description: "Audit", tools: ["undeclared"] }] },
      }),
    ).toContain("undeclared private tool");
    expect(
      version({
        subagents: { local: [{ name: "auditor", description: "Audit", mcp: ["undeclared"] }] },
      }),
    ).toContain("undeclared private MCP");
    expect(
      version({
        subagents: { local: [{ name: "auditor", description: "Audit", skills: ["./missing.md"] }] },
      }),
    ).toContain("undeclared private skill");

    // checks: required, timeoutMs
    expect(
      version({ checks: [{ id: "c1", appliesTo: ["delivery"], required: "yes" }] }),
    ).toContain("required");
    expect(
      version({ checks: [{ id: "c1", appliesTo: ["delivery"], timeoutMs: 0 }] }),
    ).toContain("timeoutMs");
    expect(
      version({ checks: [{ id: "c1", appliesTo: ["delivery"], timeoutMs: -10 }] }),
    ).toContain("timeoutMs");
    expect(
      version({ checks: [{ id: "c1", appliesTo: ["delivery"], timeoutMs: Number.NaN }] }),
    ).toContain("timeoutMs");

    // Valid combined declaration passes.
    expect(
      version({
        skills: ["./skills/s1.md"],
        privateTools: [
          {
            name: "scan",
            description: "Run scan",
            risk: "low",
            planSafeActions: ["read"],
            schema: { type: "object" },
          },
        ],
        privateMcpServers: [{ id: "mcp1", transport: "stdio", command: "node" }],
        subagents: {
          inheritGlobal: false,
          local: [
            {
              name: "auditor",
              description: "Audit code",
              builtinTools: ["Read", "Grep"],
              tools: ["scan"],
              mcp: ["mcp1"],
              skills: ["./skills/s1.md"],
              model: "claude",
              thinkingLevel: "medium",
            },
          ],
        },
        checks: [{ id: "c1", appliesTo: ["delivery"], required: true, timeoutMs: 15000 }],
      }),
    ).toBeUndefined();
  });

  it("validates all bundled and example Session Expert plugin manifests and avatar assets", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const pluginDirs = [
      "apps/desktop/resources/plugins/pi.expert-rust-auditor",
      "apps/desktop/resources/plugins/pi.expert-release-guard",
      "apps/desktop/resources/plugins/pi.expert-cn-studio",
      "examples/plugins/expert-rust-auditor",
      "examples/plugins/expert-release-guard",
    ];
    for (const relDir of pluginDirs) {
      const dir = resolve(repoRoot, relDir);
      const manifest = JSON.parse(readFileSync(resolve(dir, "manifest.json"), "utf8")) as {
        permissions?: string[];
        contributes?: { experts?: Array<{ id: string; avatar?: string }> };
      };
      const result = validateManifest(manifest);
      expect(result.ok, `${relDir}: ${result.error ?? ""}`).toBe(true);
      expect(manifest.permissions).toContain("agent.expert");
      for (const expert of manifest.contributes?.experts ?? []) {
        if (expert.avatar) {
          expect(
            existsSync(resolve(dir, expert.avatar)),
            `${relDir} missing avatar ${expert.avatar}`,
          ).toBe(true);
        }
      }
    }
    // Verify example plugins specifically declare SVG avatars matching bundled plugins.
    const exRust = JSON.parse(
      readFileSync(resolve(repoRoot, "examples/plugins/expert-rust-auditor/manifest.json"), "utf8"),
    ) as { contributes: { experts: Array<{ id: string; avatar?: string }> } };
    expect(exRust.contributes.experts.map((e) => e.avatar)).toEqual([
      "assets/rust-reviewer.svg",
      "assets/cargo-release.svg",
    ]);
    const exRel = JSON.parse(
      readFileSync(resolve(repoRoot, "examples/plugins/expert-release-guard/manifest.json"), "utf8"),
    ) as { contributes: { experts: Array<{ id: string; avatar?: string }> } };
    expect(exRel.contributes.experts.map((e) => e.avatar)).toEqual(["assets/release-checklist.svg"]);
  });
});
