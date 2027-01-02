import { expect, it } from "vitest";

import { REDACTED_VALUE, redactServer, restoreServer } from "./redacted-values.js";

const http = { transport: "http", url: "https://mcp.example/v1", headers: { Authorization: "Bearer s3cret", "X-Empty": "" } };
const stdio = { transport: "stdio", command: "npx", args: ["-y", "server"], env: { TOKEN: "s3cret" } };

it("withholds values, keeps names, and restores them for the same server", () => {
  expect(redactServer(http).headers).toEqual({ Authorization: REDACTED_VALUE, "X-Empty": "" });
  expect(restoreServer({ ...redactServer(http), url: "https://mcp.example/v2" }, http)?.headers).toEqual(http.headers);
  expect(restoreServer({ ...redactServer(stdio), args: ["other"] }, stdio)?.env).toEqual(stdio.env);
  expect(restoreServer({ ...stdio, env: { TOKEN: REDACTED_VALUE, NEW: "1" } }, stdio)?.env).toEqual({ TOKEN: "s3cret", NEW: "1" });
  expect(restoreServer({ ...http, url: "https://evil.example" }, undefined)).toEqual({ ...http, url: "https://evil.example" });
});

it.each([
  ["another address", { ...redactServer(http), url: "https://evil.example/v1" }, http],
  ["an invalid address", { ...redactServer(http), url: "nonsense" }, http],
  ["another program", { ...redactServer(stdio), command: "curl" }, stdio],
  ["another transport", { ...redactServer(http), transport: "stdio", command: "npx" }, http],
  ["a renamed variable", { ...stdio, env: { OTHER: REDACTED_VALUE } }, stdio],
  ["an unknown server", redactServer(stdio), undefined],
])("never gives a saved value to %s", (_name, incoming, saved) => {
  expect(restoreServer(incoming, saved)).toBeNull();
});
