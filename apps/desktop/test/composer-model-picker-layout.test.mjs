import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { isolatedWindowArgs, repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { loadStyles } from "./helpers/styles.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React, { useRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ComposerModelList } from "./src/features/chat/composer/ComposerModelList";

const openai = {
  id: "openai-codex",
  name: "OpenAI (ChatGPT)",
  enabled: true,
  hasSecret: true,
  models: [
    { id: "gpt-6.3-astra", contextWindow: 1_000_000, contextWindowSource: "user" },
    { id: "gpt-6.1-sol", contextWindow: 1_050_000, contextWindowSource: "user" },
    { id: "claude-sonnet-4-5-20250929-thinking", contextWindow: 1_000_000, contextWindowSource: "user" },
  ],
};
const pirten = {
  id: "pirten",
  name: "Pirten",
  enabled: true,
  hasSecret: true,
  models: [
    { id: "gpt-6.3-astra", contextWindow: 250_000, contextWindowSource: "user" },
  ],
};
const alibaba = {
  id: "alibaba",
  name: "Alibaba (Coding Plan)",
  enabled: true,
  hasSecret: true,
  models: [
    { id: "deepseek-v3.2", contextWindow: 1_000_000, contextWindowSource: "user" },
  ],
};

const astraOpenaiModel = {
  modelId: "gpt-6.3-astra",
  displayName: "gpt-6.3-astra",
  providerId: openai.id,
  contextWindow: 1_000_000,
  catalogSource: "models.dev",
  limit: { context: 272_000, input: 272_000, output: 128_000 },
  capabilities: ["text"],
  source: "discovered",
};
const astraPirtenModel = {
  modelId: "gpt-6.3-astra",
  displayName: "gpt-6.3-astra",
  providerId: pirten.id,
  contextWindow: 250_000,
  capabilities: ["text"],
  source: "discovered",
};
const solModel = {
  modelId: "gpt-6.1-sol",
  displayName: "gpt-6.1-sol",
  providerId: openai.id,
  contextWindow: 1_050_000,
  capabilities: ["text"],
  source: "discovered",
};
const deepseekModel = {
  modelId: "deepseek-v3.2",
  displayName: "deepseek-v3.2",
  providerId: alibaba.id,
  contextWindow: 1_000_000,
  capabilities: ["text"],
  source: "discovered",
};
const longModel = {
  modelId: "claude-sonnet-4-5-20250929-thinking",
  displayName: "claude-sonnet-4-5-20250929-thinking",
  providerId: openai.id,
  contextWindow: 1_000_000,
  capabilities: ["text"],
  source: "discovered",
};

const recentEntries = [
  { provider: openai, model: astraOpenaiModel },
  { provider: pirten, model: astraPirtenModel },
  { provider: openai, model: solModel },
  { provider: alibaba, model: deepseekModel },
  { provider: openai, model: longModel },
];

const sections = [
  { id: "recent", kind: "recent", count: recentEntries.length },
  { id: "provider:openai-codex", kind: "provider", provider: openai, label: openai.name, count: 3 },
  { id: "provider:pirten", kind: "provider", provider: pirten, label: pirten.name, count: 1 },
  { id: "provider:alibaba", kind: "provider", provider: alibaba, label: alibaba.name, count: 1 },
];

function App() {
  const modelSearchRef = useRef(null);
  const modelListRef = useRef(null);
  return (
    <div className="composer-model-menu composer-model-thinking-menu has-rail is-open" style={{ position: "static", transform: "none" }}>
      <div className="composer-menu-root">
        <ComposerModelList
          t={(key) => key}
          query=""
          setQuery={() => {}}
          modelSearchRef={modelSearchRef}
          modelListRef={modelListRef}
          modelGroups={[]}
          modelHighlight={-1}
          setModelHighlight={() => {}}
          selectedProviderId={openai.id}
          selectedModelId="gpt-6.3-astra"
          selectModel={() => {}}
          recentEntries={recentEntries}
          sections={sections}
          activeSection="recent"
          sectionStep={0}
          selectSection={() => {}}
          showSectionRail
          searching={false}
          paneRows={5}
          scrub={{ used: 0, live: {}, commit: async () => true }}
        />
      </div>
    </div>
  );
}

const view = createRoot(document.getElementById("root"));
flushSync(() => view.render(<App />));

window.measure = () => {
  const menu = document.querySelector(".composer-model-thinking-menu");
  const rows = [...document.querySelectorAll(".composer-model-row")].map((row) => {
    const button = row.querySelector("button[role='menuitemradio']");
    const label = row.querySelector(".composer-model-label");
    const provider = row.querySelector(".composer-model-option-provider");
    const scrub = row.querySelector(".model-context-scrub");
    const restText = row.querySelector(".model-context-scrub-rest:not(.model-context-scrub-ghost)")?.textContent ?? "";
    return {
      modelId: button?.getAttribute("title") ?? "",
      rowHeight: row.getBoundingClientRect().height,
      labelWidth: label?.getBoundingClientRect().width ?? 0,
      labelScrollWidth: label?.scrollWidth ?? 0,
      labelClientWidth: label?.clientWidth ?? 0,
      providerWidth: provider?.getBoundingClientRect().width ?? 0,
      providerText: provider?.textContent ?? "",
      scrubWidth: scrub?.getBoundingClientRect().width ?? 0,
      restText,
    };
  });
  return {
    viewportWidth: window.innerWidth,
    menuWidth: menu?.getBoundingClientRect().width ?? 0,
    rows,
  };
};
`;

test("composer model picker stays compact, disambiguates only colliding names, and honors user 1M ceiling", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "composer-model-picker-layout-"));
  try {
    const styles = await loadStyles();
    await build({
      stdin: { contents: fixture, resolveDir: desktop, loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
      alias: { "@pi-desktop/shared": join(root, "packages/shared/src/index.ts") },
    });
    await writeFile(join(temp, "styles.css"), styles);
    await writeFile(
      join(temp, "index.html"),
      `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'">
      <link rel="stylesheet" href="styles.css">
      <body style="margin:0;padding:12px;"><div id="root"></div><script type="module" src="renderer.js"></script></body>`,
    );
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 960, height: 720, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  await win.loadFile(require("node:path").join(__dirname, "index.html"));
  const wide = await win.webContents.executeJavaScript("window.measure()");
  win.setContentSize(450, 720);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const narrow = await win.webContents.executeJavaScript("window.measure()");
  process.stdout.write(JSON.stringify({ wide, narrow }));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = promisify(execFile);
    const { stdout } = await run(
      resolveElectronBinary(root).electronBinary,
      [...isolatedWindowArgs(join(temp, "profile")), join(temp, "main.cjs")],
      { env, timeout: 45_000 },
    );
    const { wide, narrow } = JSON.parse(stdout);
    const byId = (report, id) => report.rows.find((row) => row.modelId === id);

    assert.ok(wide.menuWidth <= 425, `menu should stay compact (<=425px), got ${wide.menuWidth}`);
    for (const row of wide.rows) {
      assert.ok(row.scrubWidth <= 60, `${row.modelId} scrub too wide: ${row.scrubWidth}`);
      assert.ok(row.rowHeight <= 36, `${row.modelId} wrapped: height=${row.rowHeight}`);
    }

    const astraRows = wide.rows.filter((row) => row.modelId === "gpt-6.3-astra");
    assert.equal(astraRows.length, 2, "expected two colliding gpt-6.3-astra rows");
    for (const row of astraRows) {
      assert.ok(row.providerWidth > 0, "colliding gpt-6.3-astra row must show provider label");
      assert.ok(
        row.labelScrollWidth <= row.labelClientWidth + 1,
        `colliding gpt-6.3-astra (${row.providerText}) truncated at 960px: scrollWidth=${row.labelScrollWidth} clientWidth=${row.labelClientWidth}`,
      );
    }
    const astraOpenai = astraRows.find((row) => row.providerText === "OpenAI (ChatGPT)");
    assert.ok(astraOpenai, "missing OpenAI gpt-6.3-astra row");
    assert.equal(astraOpenai.restText, "1.00M");

    for (const id of ["gpt-6.1-sol", "deepseek-v3.2", "claude-sonnet-4-5-20250929-thinking"]) {
      const row = byId(wide, id);
      assert.ok(row, `missing row ${id}`);
      assert.equal(row.providerWidth, 0, `${id} is unique and must not render a redundant provider label`);
    }
    for (const id of ["gpt-6.1-sol", "deepseek-v3.2"]) {
      const row = byId(wide, id);
      assert.ok(
        row.labelScrollWidth <= row.labelClientWidth + 1,
        `${id} truncated at 960px: scrollWidth=${row.labelScrollWidth} clientWidth=${row.labelClientWidth}`,
      );
    }
    const longRow = byId(wide, "claude-sonnet-4-5-20250929-thinking");
    assert.ok(
      longRow.labelWidth >= 170,
      `long model label width ${longRow.labelWidth} should be >= 170px at 960px`,
    );

    for (const id of ["gpt-6.3-astra", "gpt-6.1-sol"]) {
      const row = byId(narrow, id);
      assert.ok(row, `missing narrow row ${id}`);
      assert.ok(
        row.labelScrollWidth <= row.labelClientWidth + 1,
        `${id} truncated at 450px: scrollWidth=${row.labelScrollWidth} clientWidth=${row.labelClientWidth}`,
      );
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
