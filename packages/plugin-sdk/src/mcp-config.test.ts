import { describe, expect, it } from "vitest";
import { isLoopbackHost, resolveMcpRefs, validateMcpServer } from "./mcp-config.js";

function error(raw: unknown): string {
  const result = validateMcpServer(raw);
  if (result.ok) throw new Error("expected the server entry to be rejected");
  return result.error;
}

describe("validateMcpServer (stdio)", () => {
  it("accepts a bare command with args and env", () => {
    const result = validateMcpServer({
      id: "files",
      transport: "stdio",
      command: "mcp-files",
      args: ["--root", "."],
      env: { TOKEN: { setting: "token" }, MODE: "read" },
    });
    expect(result.ok).toBe(true);
  });

  it("accepts a plugin-relative command", () => {
    expect(validateMcpServer({ id: "a", transport: "stdio", command: "bin/server.js" }).ok).toBe(
      true,
    );
  });

  it("rejects absolute paths and parent traversal", () => {
    expect(error({ id: "a", transport: "stdio", command: "/usr/bin/x" })).toMatch(/absolute/);
    expect(error({ id: "a", transport: "stdio", command: "C:\\x.exe" })).toMatch(/absolute/);
    expect(error({ id: "a", transport: "stdio", command: "../x" })).toMatch(/\.\./);
  });

  it("rejects shell-shaped commands", () => {
    expect(error({ id: "a", transport: "stdio", command: "x && y" })).toMatch(/executable name/);
  });

  it("rejects http-only fields", () => {
    expect(
      error({ id: "a", transport: "stdio", command: "x", url: "https://example.com" }),
    ).toMatch(/must not set url/);
  });

  it("rejects bad env keys and reference shapes", () => {
    expect(error({ id: "a", transport: "stdio", command: "x", env: { "BAD-KEY": "1" } })).toMatch(
      /not allowed/,
    );
    expect(error({ id: "a", transport: "stdio", command: "x", env: { A: { setting: "" } } })).toMatch(
      /must be a string/,
    );
  });
});

describe("validateMcpServer (http)", () => {
  it("accepts https endpoints with header references", () => {
    const result = validateMcpServer({
      id: "remote",
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: { setting: "apiKey" } },
    });
    expect(result.ok).toBe(true);
  });

  it("allows plain http endpoints, including LAN servers", () => {
    expect(validateMcpServer({ id: "a", transport: "http", url: "http://127.0.0.1:3000" }).ok).toBe(
      true,
    );
    expect(validateMcpServer({ id: "a", transport: "http", url: "http://192.168.1.20:8080/mcp" }).ok).toBe(
      true,
    );
    expect(validateMcpServer({ id: "a", transport: "http", url: "http://example.com" }).ok).toBe(
      true,
    );
  });

  it("rejects unsupported protocols, bad urls and stdio-only fields", () => {
    expect(error({ id: "a", transport: "http", url: "file:///etc/passwd" })).toMatch(
      /http or https/,
    );
    expect(error({ id: "a", transport: "http", url: "not a url" })).toMatch(/valid absolute url/);
    expect(error({ id: "a", transport: "http", url: "https://x", command: "y" })).toMatch(
      /must not set command/,
    );
  });
});

describe("validateMcpServer (shape)", () => {
  it("rejects bad ids and transports", () => {
    expect(error({ id: "9bad", transport: "stdio", command: "x" })).toMatch(/id must match/);
    expect(error({ id: "a", transport: "ws" })).toMatch(/transport must be/);
    expect(error(null)).toMatch(/must be an object/);
  });
});

describe("isLoopbackHost", () => {
  it("recognises loopback forms", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.9.9.9")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });
});

describe("resolveMcpRefs", () => {
  it("resolves literals and settings references", () => {
    expect(resolveMcpRefs({ A: "1", B: { setting: "b" } }, { b: 42 })).toEqual({
      ok: true,
      values: { A: "1", B: "42" },
    });
  });

  it("fails when a referenced setting is missing or not scalar", () => {
    const missing = resolveMcpRefs({ A: { setting: "a" } }, {});
    expect(missing).toEqual({ ok: false, error: 'setting "a" is not configured' });
    const object = resolveMcpRefs({ A: { setting: "a" } }, { a: { nested: true } });
    expect(object.ok).toBe(false);
  });

  it("returns an empty map for no declarations", () => {
    expect(resolveMcpRefs(undefined, {})).toEqual({ ok: true, values: {} });
  });

  it("ignores prototype properties and rejects NUL/CRLF/protected env keys", () => {
    expect(resolveMcpRefs({ A: { setting: "constructor" } }, {})).toEqual({
      ok: false,
      error: 'setting "constructor" is not configured',
    });
    expect(resolveMcpRefs({ A: { setting: "toString" } }, {})).toEqual({
      ok: false,
      error: 'setting "toString" is not configured',
    });
    expect(resolveMcpRefs({ A: { setting: "val" } }, { val: "ok\0bad" }, "env").ok).toBe(false);
    expect(resolveMcpRefs({ "X-Tok": { setting: "val" } }, { val: "a\r\nb" }, "headers").ok).toBe(false);
    expect(resolveMcpRefs({ LD_PRELOAD: "x" }, {}, "env").ok).toBe(false);
    expect(resolveMcpRefs({ node_options: "--require x" }, {}, "env").ok).toBe(false);
  });
});

describe("validateMcpServer hardening", () => {
  it("rejects NUL/CRLF in stdio command, args, env, and http headers", () => {
    expect(error({ id: "a", transport: "stdio", command: "node\r\n-e 1" })).toMatch(/NUL, CR, or LF/);
    expect(error({ id: "a", transport: "stdio", command: "node", args: ["a\0b"] })).toMatch(/NUL, CR, or LF/);
    expect(error({ id: "a", transport: "stdio", command: "node", args: ["a\nb"] })).toMatch(/NUL, CR, or LF/);
    expect(error({ id: "a", transport: "stdio", command: "node", env: { FOO: "a\0b" } })).toMatch(/NUL/);
    expect(error({ id: "a", transport: "http", url: "https://example.com", headers: { "X-A": "a\rb" } })).toMatch(/CR\/LF/);
    expect(error({ id: "a", transport: "http", url: "https://example.com", headers: { "X-A": "a\0b" } })).toMatch(/NUL/);
  });

  it("rejects protected env keys and prototype keys", () => {
    for (const key of ["LD_PRELOAD", "ld_library_path", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PATH", "COMSPEC", "SYSTEMROOT", "PI_PLUGIN_ID"]) {
      expect(error({ id: "a", transport: "stdio", command: "node", env: { [key]: "bad" } })).toMatch(/protected/);
    }
    for (const key of ["__proto__", "constructor", "prototype", "toString", "valueOf"]) {
      expect(error({ id: "a", transport: "http", url: "https://example.com", headers: { [key]: "bad" } })).toMatch(/not allowed/);
    }
  });

  it("rejects raw @ in URL authority", () => {
    expect(error({ id: "a", transport: "http", url: "http://@127.0.0.1/mcp" })).toMatch(/@/);
    expect(error({ id: "a", transport: "http", url: "https://user:pass@example.com/mcp" })).toMatch(/@/);
  });
});
