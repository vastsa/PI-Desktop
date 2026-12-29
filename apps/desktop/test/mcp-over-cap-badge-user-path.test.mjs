import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * Which MCP row earns the over-cap warning when a project definition reuses a
 * global id (#2734).
 *
 * Host-side admission keeps only the project definition when the viewed
 * project reuses a global id, so `mcp.list` reports a single status per id —
 * the project definition's. With sixteen earlier active servers, that project
 * definition lands in slot 17 and is skipped over the cap; the shadowed
 * global definition never competed for admission and must not inherit the
 * warning, or the user is sent to edit the wrong configuration row.
 *
 * Rendered through the real page, store, and locale with the collection hook
 * stubbed, so the assertion is what the user actually sees.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const workspace = "/fixtures/proj-a";

const record = (id, level, label) => ({
  id,
  label,
  level,
  transport: "stdio",
  command: `cmd-${id}`,
  enabled: true,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  ...(level === "project" ? { projectPath: workspace } : {}),
});

const admitted = Array.from({ length: 16 }, (_, index) =>
  record(`server-${index + 1}`, "global", `Admitted ${index + 1}`),
);
const shadowedGlobal = record("server-17", "global", "Global Duplicate");
const projectCopy = record("server-17", "project", "Project Duplicate");
const statuses = [
  ...admitted.map((server) => ({
    serverId: server.id,
    state: "idle",
    toolCount: 0,
    updatedAt: 1,
  })),
  {
    // The project definition competed and lost to the cap; the shadowed
    // global definition has no status of its own in `mcp.list`.
    serverId: "server-17",
    state: "idle",
    toolCount: 0,
    updatedAt: 1,
    skippedOverCap: true,
  },
];

Object.assign(globalThis, {
  __mcpPageCollection: {
    global: [...admitted, shadowedGlobal],
    project: [projectCopy],
    statuses,
    globalOverrides: {},
  },
});

async function withMcpPage(run) {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [
      {
        // The collection fetch is the page's data source; stub it only. The
        // fixture rides on globalThis because the stub has no import graph.
        name: "mcp-page-collection-stub",
        enforce: "pre",
        resolveId(source) {
          return source.endsWith("hooks/use-host-collection")
            ? "\0mcp-page-collection-stub"
            : null;
        },
        load(id) {
          if (id !== "\0mcp-page-collection-stub") return null;
          return [
            "export function useHostCollection() {",
            "  return {",
            "    data: globalThis.__mcpPageCollection,",
            "    setData() {},",
            "    loading: false,",
            "    refreshing: false,",
            "    reload: async () => {},",
            "  };",
            "}",
          ].join("\n");
        },
      },
    ],
  });
  try {
    const { AgentMcpPage } = await server.ssrLoadModule(
      "/src/components/settings/AgentMcpPage.tsx",
    );
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    // Selecting the project in the picker seeds from the open workspace here;
    // the picker state itself needs no interaction for this path.
    Object.assign(useAppStore.getInitialState(), {
      workspace: { path: workspace },
      showToast: () => {},
    });
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = () =>
      renderToStaticMarkup(
        createElement(I18nextProvider, { i18n }, createElement(AgentMcpPage)),
      );
    await run({ render });
  } finally {
    await server.close();
  }
}

test("the over-cap warning lands on the project row that competed, not the shadowed global row", async () => {
  await withMcpPage(({ render }) => {
    const html = render();
    // Both saved definitions are on screen: the global one and its project copy.
    assert.ok(html.includes("Global Duplicate"), "the shadowed global row renders");
    assert.ok(html.includes("Project Duplicate"), "the project row renders");
    const warnings = html.match(/is-over-cap/g) ?? [];
    assert.equal(
      warnings.length,
      1,
      "exactly one row may carry the over-cap warning",
    );
    // The global section renders before the project one, so a warning after
    // the project group header sits on the project row.
    const projectHeader = html.indexOf(`${workspace}/.agents/servers`);
    const warningAt = html.indexOf("is-over-cap");
    assert.ok(
      warningAt > projectHeader,
      "the warning belongs to the project section, not the shadowed global row",
    );
  });
});
