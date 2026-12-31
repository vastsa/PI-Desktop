import { describe, expect, it } from "vitest";
import {
  extractCordisPatchPlugins,
  isYamlJsExpression,
  parseYamlSubset,
  resolveYamlJsExpression,
} from "./yaml-subset.js";

describe("parseYamlSubset", () => {
  it("parses Cordis patch YAML with nested insert sequences, scalars, and flow arrays", () => {
    const doc = parseYamlSubset(`
# User MCP configuration
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: /usr/local/bin/node
        args:
          - /opt/rea/bin.js
          - mcp
        toolCallTimeoutMs: 450000
    - id: mcp-github
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: github
        transport: stdio
        command: npx
        args: ['-y', '@modelcontextprotocol/server-github']
        env:
          GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN
`);
    const plugins = extractCordisPatchPlugins(doc);
    expect(plugins).toHaveLength(2);
    expect(plugins[0]).toMatchObject({
      id: "rea-mcp",
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        serverName: "rea",
        transport: "stdio",
        command: "/usr/local/bin/node",
        args: ["/opt/rea/bin.js", "mcp"],
        toolCallTimeoutMs: 450000,
      },
    });
    const ghEnv = plugins[1]?.config?.env as Record<string, unknown>;
    expect(isYamlJsExpression(ghEnv.GITHUB_TOKEN)).toBe(true);
    if (isYamlJsExpression(ghEnv.GITHUB_TOKEN)) {
      expect(ghEnv.GITHUB_TOKEN.expression).toBe("process.env.GITHUB_TOKEN");
    }
  });

  it("handles Cordis !!js quoted template expressions and zero-indent sequences", () => {
    const doc = parseYamlSubset(`
llm-pi-ai:
  providers:
    gw:
      baseURL: https://api.example.com/v1
      headers:
        Authorization: !!js '\`Bearer \${process.env.GW_TOKEN}\`'
      models:
      - id: model-a
      - id: model-b
`) as Record<string, unknown>;
    const gw = ((doc["llm-pi-ai"] as Record<string, unknown>).providers as Record<string, unknown>)
      .gw as Record<string, unknown>;
    expect(gw.baseURL).toBe("https://api.example.com/v1");
    expect(gw.models).toEqual([{ id: "model-a" }, { id: "model-b" }]);
    const auth = (gw.headers as Record<string, unknown>).Authorization;
    expect(isYamlJsExpression(auth)).toBe(true);
    if (isYamlJsExpression(auth)) {
      expect(resolveYamlJsExpression(auth.expression, { GW_TOKEN: "secret123" })).toEqual({
        ok: true,
        value: "Bearer secret123",
        missingVars: [],
      });
    }
  });

  it("supports patch update, disable, and remove semantics in extractCordisPatchPlugins", () => {
    const doc = parseYamlSubset(`
- insert:
    - id: a
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: alpha
        command: old-cmd
    - id: b
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: beta
        command: b-cmd
    - id: c
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: gamma
        command: c-cmd
- update:
    - id: a
      config:
        command: new-cmd
- disable:
    - b
- remove:
    - c
`);
    const plugins = extractCordisPatchPlugins(doc);
    expect(plugins).toHaveLength(2);
    expect(plugins[0]).toMatchObject({
      id: "a",
      name: "@deepseek-ai/dsh-mcp-client",
      config: { serverName: "alpha", command: "new-cmd" },
    });
    expect(plugins[1]).toMatchObject({
      id: "b",
      disabled: true,
    });
  });

  it("applies disable/enable/remove/re-insert operations in strict sequential order", () => {
    const doc = parseYamlSubset(`
- insert:
    - id: a
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: alpha
        command: v1
    - id: b
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: beta
        command: b1
- disable:
    - a
- enable:
    - a
- remove:
    - b
- insert:
    - id: b
      name: "@deepseek-ai/dsh-mcp-client"
      disabled: false
      config:
        serverName: beta
        command: b2
`);
    const plugins = extractCordisPatchPlugins(doc);
    expect(plugins).toHaveLength(2);
    expect(plugins[0]).toMatchObject({ id: "a", disabled: false });
    expect(plugins[1]).toMatchObject({
      id: "b",
      disabled: false,
      config: { serverName: "beta", command: "b2" },
    });
  });
});

describe("resolveYamlJsExpression", () => {
  it("statically resolves process.env references and template strings", () => {
    expect(resolveYamlJsExpression("process.env.API_KEY", { API_KEY: "sk-1" })).toEqual({
      ok: true,
      value: "sk-1",
      missingVars: [],
    });
    expect(resolveYamlJsExpression('process.env["API_KEY"]', { API_KEY: "sk-2" })).toEqual({
      ok: true,
      value: "sk-2",
      missingVars: [],
    });
    expect(
      resolveYamlJsExpression("`Bearer ${process.env.TOKEN}`", { TOKEN: "abc" }),
    ).toEqual({
      ok: true,
      value: "Bearer abc",
      missingVars: [],
    });
    expect(resolveYamlJsExpression("process.env.MISSING", {})).toEqual({
      ok: true,
      value: "",
      missingVars: ["MISSING"],
    });
  });

  it("refuses arbitrary JavaScript expressions without executing them", () => {
    expect(resolveYamlJsExpression("require('fs').readFileSync('/etc/passwd')", {})).toEqual({
      ok: false,
      unsupported: true,
    });
    expect(resolveYamlJsExpression("`Bearer ${getToken()}`", {})).toEqual({
      ok: false,
      unsupported: true,
    });
    expect(resolveYamlJsExpression("1 + 2", {})).toEqual({
      ok: false,
      unsupported: true,
    });
  });
});
