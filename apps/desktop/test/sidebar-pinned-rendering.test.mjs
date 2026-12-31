import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";

test("sidebar renders global pins once, outside project folding and history limits", async () => {
  const previousDocument = globalThis.document;
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { Sidebar } = await server.ssrLoadModule("/src/components/Sidebar.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const old = "2020-01-01T00:00:00Z";
    const session = (id, projectPath, updatedAt = old) => ({
      id,
      title: id === "normal-00" ? `${id} with a deliberately long session title that must not crowd its project` : id,
      projectPath,
      createdAt: old,
      updatedAt,
    });
    const pins = [
      session("open-pin", "/open"),
      session("collapsed-pin", "/collapsed"),
      session("closed-pin", "/closed"),
      session("temporary-pin", null),
      session("blank-path-pin", "   "),
      session("archived-pin", "/open"),
      session("archived-project-pin", "/archived"),
    ];
    const now = Date.now();
    const normal = Array.from({ length: 11 }, (_, index) =>
      session(`normal-${String(index).padStart(2, "0")}`, "/open", new Date(now - index * 1_000).toISOString()),
    );
    const meta = Object.fromEntries(pins.map(({ id }) => [id, { pinned: true }]));
    meta["archived-pin"].archived = true;
    const seed = {
      sessions: [
        ...pins,
        ...normal,
        session("minutes-row", "/dated", new Date(now - 5 * 60_000).toISOString()),
        session("date-row", "/dated"),
        session("temporary-normal", null),
      ],
      sessionMeta: meta,
      projectMeta: {
        "/closed": { name: "Closed project" },
        "/collapsed": { collapsed: true },
        "/archived": { archived: true },
      },
      openProjectPaths: ["/open", "/collapsed", "/dated"],
      openProjects: [],
      workspace: null,
      activeProjectPath: null,
      activeSessionId: null,
      selectingSessionId: null,
      page: "chat",
      settings: { sidebarSessionTime: true },
      projectCollapsed: {},
      sessionView: { sort: "recent", archived: false },
    };
    const render = (overrides = {}) => {
      Object.assign(useAppStore.getInitialState(), seed, overrides);
      globalThis.document = { documentElement: { dataset: { theme: "light" } } };
      return renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(Sidebar, {
            collapsed: false,
            onToggle() {},
            sidebarWidth: 275,
            onWidthChange() {},
            onWidthCommit() {},
          }),
        ),
      );
    };
    const rows = (html) =>
      [...html.matchAll(/data-sidebar-session-row="([^"]+)"/g)].map((match) => match[1]);
    const pinnedSection = (html) =>
      html.match(/<section[^>]*data-sidebar-session-section="pinned"[\s\S]*?<\/section>/)?.[0] ??
      "";
    const recentSection = (html) =>
      html.match(/<section[^>]*data-sidebar-session-section="temporary"[\s\S]*?<\/section>/)?.[0] ??
      "";
    const html = render();
    const expectedPins = [
      "blank-path-pin",
      "closed-pin",
      "collapsed-pin",
      "open-pin",
      "temporary-pin",
    ];
    assert.deepEqual(rows(pinnedSection(html)), expectedPins);
    assert.match(pinnedSection(html), />Closed project<\/span>/);
    assert.ok(pinnedSection(html).includes(catalogs.en.nav.hoverCardTemporarySpace));
    const pinnedHtml = pinnedSection(html);
    const blankPathStart = pinnedHtml.indexOf('data-sidebar-session-row="blank-path-pin"');
    const nextRow = pinnedHtml.indexOf("data-sidebar-session-row=", blankPathStart + 1);
    const blankPathRow = pinnedHtml.slice(blankPathStart, nextRow === -1 ? undefined : nextRow);
    assert.ok(blankPathRow.includes(catalogs.en.nav.hoverCardTemporarySpace));
    assert.doesNotMatch(pinnedSection(html), /sidebar-time-group/);
    assert.ok(
      html.indexOf('data-sidebar-session-section="pinned"') <
        html.indexOf('data-sidebar-session-section="temporary"'),
    );
    for (const id of expectedPins) {
      assert.equal(rows(html).filter((row) => row === id).length, 1, `${id} renders once`);
    }
    const recentRows = rows(recentSection(html));
    assert.equal(recentRows.length, 10, "Recent opens with ten roots");
    assert.ok(recentRows.every((id) => !expectedPins.includes(id)), "Recent skips pins");
    assert.deepEqual(recentRows.slice(0, 3), ["normal-00", "normal-01", "normal-02"]);
    assert.match(recentSection(html), /data-action="recent-sessions-load-more"/);
    assert.match(
      recentSection(html),
      /class="thread-item[^\"]*recent-project-session[^\"]*" data-sidebar-session-row="normal-00"/,
    );
    const normalRowStart = recentSection(html).indexOf('data-sidebar-session-row="normal-00"');
    const normalRowNext = recentSection(html).indexOf("data-sidebar-session-row=", normalRowStart + 1);
    const normalRow = recentSection(html).slice(normalRowStart, normalRowNext === -1 ? undefined : normalRowNext);
    assert.match(
      normalRow,
      /class="thread-item-title">normal-00 with a deliberately long session title that must not crowd its project<\/span><\/button><div class="thread-item-meta(?: is-menu-open)?"><span class="thread-item-project" title="[^"]+">[^<]+<\/span>[\s\S]*?data-action="session-menu"/,
    );
    const openPinStart = pinnedHtml.indexOf('data-sidebar-session-row="open-pin"');
    const openPinNext = pinnedHtml.indexOf("data-sidebar-session-row=", openPinStart + 1);
    const openPinRow = pinnedHtml.slice(openPinStart, openPinNext === -1 ? undefined : openPinNext);
    assert.match(
      openPinRow,
      /<div class="thread-item-meta(?: is-menu-open)?"><span class="thread-item-project">[^<]+<\/span>[\s\S]*?data-action="session-menu"/,
    );
    assert.match(
      blankPathRow,
      /<div class="thread-item-meta(?: is-menu-open)?"><span class="thread-item-project">Temporary<\/span>[\s\S]*?data-action="session-menu"/,
    );
    assert.doesNotMatch(normalRow, /data-project-label/);
    assert.doesNotMatch(pinnedHtml, /data-project-label/);
    assert.doesNotMatch(blankPathRow, /data-project-label/);
    assert.doesNotMatch(pinnedSection(html), /recent-project-session/);
    assert.doesNotMatch(recentSection(html), /recent-project-session[^\"]*" data-sidebar-session-row="temporary-normal"/);
    const openProject =
      html.match(/data-sidebar-project-group="\/open"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.equal(rows(openProject).filter((id) => id.startsWith("normal-")).length, 10);
    // 11 normal + minutes-row + date-row + temporary-normal: four wait behind
    // Load more.
    assert.ok(!recentRows.includes("temporary-normal"));
    assert.ok(recentSection(html).includes(
      catalogs.en.nav.loadMoreCount.replace("{{count}}", "4"),
    ));
    assert.ok(!rows(html).includes("archived-pin"));
    const temporaryOnly = render({
      sessionMeta: {},
      sessions: [session("temporary-only", null)],
    });
    const temporaryOnlyRows = recentSection(temporaryOnly);
    assert.deepEqual(rows(temporaryOnlyRows), ["temporary-only"]);
    assert.doesNotMatch(temporaryOnlyRows, /recent-project-session/);
    assert.match(
      temporaryOnlyRows,
      /<div class="thread-item-meta(?: is-menu-open)?"><span class="thread-item-project">Temporary<\/span>[\s\S]*?data-action="session-menu"/,
    );
    assert.doesNotMatch(temporaryOnlyRows, /data-project-label/);
    assert.ok(!rows(html).includes("archived-project-pin"));

    const unpinned = render({ sessionMeta: {} });
    assert.equal(pinnedSection(unpinned), "");
    assert.ok(!rows(unpinned).includes("closed-pin"), "unpin respects closed project tabs");
    // Unpinned rows return to Recent; a closed or archived project stays out.
    const unpinnedRecent = rows(recentSection(render({ sessionMeta: {}, sessions: pins })));
    assert.deepEqual(
      [...unpinnedRecent].sort(),
      ["archived-pin", "blank-path-pin", "collapsed-pin", "open-pin", "temporary-pin"],
    );
    const collapsedGroup =
      unpinned.match(/data-sidebar-project-group="\/collapsed"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(
      collapsedGroup,
      /class="sidebar-session-group-body project collapsed"[^>]*aria-hidden="true"/,
    );
    assert.match(collapsedGroup, /inert=""/);
    assert.deepEqual(rows(collapsedGroup), [], "folded history has no mounted session rows");
    assert.doesNotMatch(collapsedGroup, /sidebar-load-more|sidebar-session-empty/);

    // The same three layers carry an expanded group, which is neither hidden
    // from AT nor inert.
    const openGroup =
      html.match(/data-sidebar-project-group="\/open"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(
      openGroup,
      /class="sidebar-session-group-body project "[^>]*aria-hidden="false"/,
    );
    assert.doesNotMatch(openGroup, /inert/);
    assert.match(
      openGroup,
      /<div class="sidebar-session-group-clip"><div class="sidebar-session-group-list">/,
    );
    assert.ok(rows(openGroup).length > 0, "an expanded group renders its rows");
    assert.doesNotMatch(openGroup, /sidebar-time-group-header/);
    assert.doesNotMatch(openGroup, /recent-project-session/);
    assert.match(openGroup, /class="sidebar-load-more"/);

    const datedGroup =
      unpinned.match(/data-sidebar-project-group="\/dated"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.deepEqual(rows(datedGroup), ["minutes-row", "date-row"]);
    assert.match(datedGroup, /class="thread-item-meta(?: is-menu-open)?"[\s\S]*?class="thread-item-last-reply">Jan 1<\/span>/);
    // A session updated minutes ago renders the minute tier through the real
    // row wiring. With the old midnight-clock wiring this showed "Just now",
    // so the assertion fails on the pre-fix code (#3230).
    assert.match(datedGroup, /class="thread-item-last-reply">5 minutes ago</);

    // A retained project with no sessions is the empty state, and it has to sit
    // in the same list layer so the fold animates it away too.
    const withEmptyProject = render({
      openProjectPaths: [...seed.openProjectPaths, "/empty"],
    });
    const emptyGroup =
      withEmptyProject.match(/data-sidebar-project-group="\/empty"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(
      emptyGroup,
      /<div class="sidebar-session-group-clip"><div class="sidebar-session-group-list"><div class="sidebar-session-empty">/,
    );
    assert.deepEqual(rows(emptyGroup), [], "an empty project renders no session rows");
    const restored = render({ sessionView: { sort: "recent", archived: true } });
    assert.equal(rows(pinnedSection(restored)).length, pins.length);
    for (const { id } of pins) {
      assert.equal(rows(restored).filter((row) => row === id).length, 1, `${id} renders once`);
    }

    // A project session can show in Recent and in its project at once; both
    // copies mark the same selection, so compare the distinct ids.
    const selectedRows = (markup) => [...new Set([...markup.matchAll(
      /class="thread-item active[^"]*" data-sidebar-session-row="([^"]+)"/g,
    )].map((match) => match[1]))];
    // `temporary-normal` is older than the first Recent page, so render it
    // with only the pins around it to keep its row on screen.
    for (const id of ["normal-00", "open-pin", "temporary-normal", "temporary-pin"]) {
      const selected = render({
        activeProjectPath: "/open",
        activeSessionId: id,
        ...(id === "temporary-normal" ? { sessions: [...pins, session(id, null)] } : {}),
      });
      assert.deepEqual(selectedRows(selected), [id]);
      assert.match(selected, /data-sidebar-project-group="\/open" data-current-workspace="true"/);
      assert.match(selected, /sidebar-project-active-dot/);
      assert.doesNotMatch(selected, /class="sidebar-session-group project-group [^"]*\bactive\b/);
    }
    const selecting = render({
      activeProjectPath: "/open", activeSessionId: "normal-00", selectingSessionId: "open-pin",
    });
    assert.deepEqual(selectedRows(selecting), ["open-pin"]);
    const foldedSelection = render({
      activeProjectPath: "/open", activeSessionId: "normal-00",
      projectMeta: { ...seed.projectMeta, "/open": { collapsed: true } },
    });
    assert.deepEqual(selectedRows(foldedSelection), ["normal-00"]);
    assert.match(foldedSelection, /data-current-workspace="true"[\s\S]*?aria-hidden="true" inert=""/);
    assert.doesNotMatch(foldedSelection, /class="sidebar-session-group project-group [^"]*\bactive\b/);
    for (const overrides of [
      { activeSessionId: null },
      { activeSessionId: "normal-00", page: "settings" },
    ]) {
      const withoutSelection = render({ activeProjectPath: "/open", ...overrides });
      assert.deepEqual(selectedRows(withoutSelection), []);
      assert.match(withoutSelection, /data-current-workspace="true"/);
      assert.doesNotMatch(withoutSelection, /class="sidebar-session-group project-group [^"]*\bactive\b/);
    }
  } finally {
    globalThis.document = previousDocument;
    await server.close();
  }
});
