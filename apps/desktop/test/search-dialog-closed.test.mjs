import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { listableSessions } from "../src/lib/session-origin.ts";

function dialogProbe(size) {
  const counts = { lists: 0, titles: 0, timestamps: 0, settings: 0, searches: 0 };
  const times = Array.from({ length: size }, (_, i) => new Date(1000 * i).toISOString());
  const sessions = Array.from({ length: size }, (_, i) => ({
    id: "s" + i,
    get title() { counts.titles++; return i === size - 3 ? "" : "Session " + i; },
    get updatedAt() { counts.timestamps++; return times[i]; },
    scheduledRun: i === size - 1,
  }));
  const state = {
    sessions, sessionMeta: { ["s" + (size - 2)]: { archived: true } },
    openProjects: [], runningSessions: {}, settings: {},
  };
  let results;
  let query = "";
  let hits = [];
  const imports = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "react-i18next": { useTranslation: () => ({ t: key => key }) },
    "./ui": { OverlayBackdrop: ({ children }) => children },
    "../lib/api": { api: {} },
    "../lib/session-origin": {
      listableSessions: rows => { counts.lists++; return listableSessions(rows); },
    },
    "../lib/commands": {},
    "../stores/app-store": { useAppStore: selector => selector(state), isDefaultSessionTitle: t => !t },
    "../lib/sidebar-session-groups": { normalizeProjectPath: path => path },
    "../lib/settings-search": { searchSettings: () => { counts.settings++; return []; } },
    "../hooks/use-session-search": {
      useSessionSearchState: selector => selector({ query }),
      useSessionSearch: () => { counts.searches++; return { hits, nextOffset: null }; },
    },
    "./SearchHighlight": { SearchHighlight: ({ text }) => text },
    "./SearchSessionResults": {
      SearchSessionResults: props => { results = props; return null; },
    },
    "@pi-desktop/shared": { sidebarModuleVisible: () => true },
    "./icons": new Proxy({}, { get: () => () => null }),
  };
  const file = new URL("../src/components/SearchDialog.tsx", import.meta.url);
  const source = readFileSync(file, "utf8").replaceAll("import.meta.env.DEV", "false");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
    },
    fileName: file.pathname,
  });
  const mod = { exports: {} };
  new Function("require", "exports", "module", outputText)(id => {
    assert.ok(Object.hasOwn(imports, id), "unmocked search dependency " + id);
    return imports[id];
  }, mod.exports, mod);
  return {
    counts,
    render(open, text = "", matches = []) {
      state.sessions = sessions.slice();
      query = text;
      hits = matches.map(([i, count]) => ({ session: sessions[i], matches: Array(count).fill({}) }));
      results = undefined;
      const html = renderToStaticMarkup(React.createElement(mod.exports.SearchDialog, { open, onClose() {} }));
      return { html, results };
    },
  };
}

for (const size of [128, 256, 512]) {
  test("closed search reads no list data across four fresh arrays of " + size, () => {
    const probe = dialogProbe(size);
    for (let i = 0; i < 4; i++) assert.equal(probe.render(false).html, "");
    assert.deepEqual(probe.counts, { lists: 0, titles: 0, timestamps: 0, settings: 0, searches: 0 });
  });
}

test("a retained query does no work while closed", () => {
  const probe = dialogProbe(128);
  assert.equal(probe.render(false, "needle", [[1, 2]]).html, "");
  assert.deepEqual(probe.counts, { lists: 0, titles: 0, timestamps: 0, settings: 0, searches: 0 });
});

test("opening shows the newest 30 ordinary named recents and preserves option order", () => {
  const probe = dialogProbe(512);
  const { results } = probe.render(true);
  assert.equal(results.active, 0);
  assert.deepEqual(results.groups.map(g => g.key), ["earlier"]);
  const rows = results.groups.flatMap(g => g.rows);
  assert.deepEqual(rows.map(r => r.session.id), Array.from({ length: 30 }, (_, i) => "s" + (508 - i)));
  assert.deepEqual(rows.map(r => r.optionIndex), Array.from({ length: 30 }, (_, i) => i + 1));
});

test("opening with a query includes archived hits, reserves match positions and filters scheduled runs", () => {
  const probe = dialogProbe(128);
  const { results } = probe.render(true, "needle", [[3, 1], [127, 2], [126, 2]]);
  assert.equal(results.query, "needle");
  const rows = results.groups.flatMap(g => g.rows);
  assert.deepEqual(rows.map(r => [r.session.id, r.archived, r.optionIndex]), [
    ["s126", true, 1], ["s3", false, 4],
  ]);
});
