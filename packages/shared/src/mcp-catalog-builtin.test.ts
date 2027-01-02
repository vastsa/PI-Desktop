import { describe, expect, it } from "vitest";
import { BUILTIN_MCP_CATALOG } from "./mcp-catalog-builtin.js";
import { validateMcpCatalogFile } from "./mcp-catalog.js";

describe("BUILTIN_MCP_CATALOG", () => {
  it("is valid with zero warnings and unique ids", () => {
    const { catalog, warnings } = validateMcpCatalogFile(BUILTIN_MCP_CATALOG);
    expect(warnings).toEqual([]);
    expect(catalog.servers).toHaveLength(17);
    expect(new Set(catalog.servers.map((entry) => entry.id)).size).toBe(17);
  });

  it("includes isolated Global and China Kling AI /mcp/plugin endpoints", () => {
    const globalEntry = BUILTIN_MCP_CATALOG.servers.find((entry) => entry.id === "kling-ai");
    const cnEntry = BUILTIN_MCP_CATALOG.servers.find((entry) => entry.id === "kling-ai-cn");
    expect(globalEntry?.transport).toBe("http");
    expect(globalEntry?.url).toBe("https://kling.ai/mcp/plugin");
    expect(cnEntry?.transport).toBe("http");
    expect(cnEntry?.url).toBe("https://klingai.com/mcp/plugin");
  });

  it("keeps the offline-first promise: at least five zero-config entries", () => {
    const zeroConfig = BUILTIN_MCP_CATALOG.servers.filter(
      (entry) => !(entry.requiredEnv?.length ?? 0),
    );
    expect(zeroConfig.length).toBeGreaterThanOrEqual(5);
  });

  it("uses a cwd-relative filesystem root instead of a shell-only tilde", () => {
    const filesystem = BUILTIN_MCP_CATALOG.servers.find((entry) => entry.id === "filesystem");
    expect(filesystem?.requiredEnv?.find((item) => item.name === "MCP_FS_ROOT")?.defaultValue).toBe(".");
  });
});
