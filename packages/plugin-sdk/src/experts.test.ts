import { describe, expect, it } from "vitest";
import { validateExpertContributions, validateManifest } from "./index.js";

describe("plugin-sdk multi-version experts validation", () => {
  it("accepts a multi-version expert declaring role grants for both main and subagent", () => {
    const res = validateManifest({
      schemaVersion: 1,
      id: "acme.plugin-builder",
      name: "Plugin Builder",
      version: "2.0.0",
      main: "./dist/main.js",
      permissions: ["agent.tool.register"],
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
                privateMcpServers: [{ id: "perf", transport: "stdio", command: "node" }],
                subagents: {
                  inheritGlobal: false,
                  local: [{ name: "profiler", description: "Measures startup latency" }],
                },
                roles: {
                  main: { tools: ["build_plugin"], skills: ["./skills/plugin-dev"] },
                  profiler: {
                    tools: ["profile_boot"],
                    mcp: ["perf"],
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
    });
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
});
