import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const model = await import("../src/features/updates/update-card-model.ts");
const content = await import("../src/features/updates/update-card-content.ts");
const prefs = await import("../src/features/updates/update-card-preferences.ts");
const request = await import("../src/features/updates/update-cards-request.ts");

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const card = (id) => ({ id, tag: "", title: id, paragraphs: [], preview: "none" });

function stack(id, count = 3) {
  return { id, cards: Array.from({ length: count }, (_, index) => card(`${id}-${index}`)) };
}

/** The newest release this build ships. */
const newest = content.RELEASE_UPDATE_CARDS[0];

test("the rail walks forward and only the last card offers Close", () => {
  const first = model.updateCardNav(0, 3);
  assert.deepEqual(
    {
      up: first.canGoUp,
      down: first.canGoDown,
      close: first.canClose,
      remaining: first.remaining,
    },
    { up: false, down: true, close: false, remaining: 2 },
    "nothing above the first card, and it cannot be dismissed yet",
  );

  const middle = model.updateCardNav(1, 3);
  assert.equal(middle.canGoUp, true, "going back is always allowed from the second card");
  assert.equal(middle.canClose, false, "a card below means the stack is not finished");

  const last = model.updateCardNav(2, 3);
  assert.equal(last.canGoDown, false, "the down button is Close here, not Next");
  assert.equal(last.canClose, true);
  assert.equal(last.remaining, 0);
});

test("a single card is already the end of the stack", () => {
  const only = model.updateCardNav(0, 1);
  assert.equal(only.canGoUp, false);
  assert.equal(only.canGoDown, false);
  assert.equal(only.canClose, true);
  assert.equal(model.updateCardNav(0, 0).canClose, false, "an empty stack has nothing to close");
});

test("stepping clamps instead of wrapping", () => {
  assert.equal(model.stepUpdateCard(0, 3, 1), 1);
  assert.equal(model.stepUpdateCard(2, 3, 1), 2, "the end does not wrap to the first card");
  assert.equal(model.stepUpdateCard(1, 3, -1), 0);
  assert.equal(model.stepUpdateCard(0, 3, -1), 0, "the top does not wrap to the last card");
  assert.equal(model.clampUpdateCardIndex(9, 3), 2);
  assert.equal(model.clampUpdateCardIndex(-4, 3), 0);
  assert.equal(model.clampUpdateCardIndex(Number.NaN, 3), 0);
  assert.equal(model.clampUpdateCardIndex(1.8, 3), 1);
  assert.equal(model.clampUpdateCardIndex(1, 0), 0);
});

test("a release shows its cards once and the record stays bounded", () => {
  const empty = { shownIds: [] };
  assert.equal(model.shouldShowUpdateCards(null, empty), false, "off when no release ships cards");
  assert.equal(
    model.shouldShowUpdateCards({ id: "0.25.0", cards: [] }, empty),
    false,
    "a release without cards never pops anything up",
  );

  const release = stack("0.25.0-beta.3");
  assert.equal(model.shouldShowUpdateCards(release, empty), true);

  const shown = model.updateCardsShown(release, empty);
  assert.deepEqual(shown.shownIds, ["0.25.0-beta.3"]);
  assert.equal(
    model.shouldShowUpdateCards(release, shown),
    false,
    "seen once per release, no matter how many launches follow",
  );
  assert.strictEqual(model.updateCardsShown(release, shown), shown, "recording twice is a no-op");
  assert.equal(model.shouldShowUpdateCards(stack("0.26.0"), shown), true, "the next release starts fresh");

  let history = empty;
  for (let i = 0; i < 30; i += 1) history = model.updateCardsShown(stack(`v${i}`), history);
  assert.equal(history.shownIds.length, model.UPDATE_CARD_HISTORY_LIMIT, "history stays bounded");
  assert.equal(history.shownIds.at(-1), "v29", "the newest release is what remains recorded");
});

test("the seen record keeps the key the announcement record used", () => {
  assert.equal(
    prefs.UPDATE_CARDS_STORAGE_KEY,
    "pi.desktop.announcement",
    "an announced release is not repeated as cards after upgrading",
  );
});

test("only https links leave the app", () => {
  const pr = "https://github.com/vastsa/PI-Desktop/pull/2816";
  assert.equal(model.safeExternalUrl(pr), pr);
  assert.equal(model.safeExternalUrl("http://github.com/vastsa/PI-Desktop"), null);
  assert.equal(model.safeExternalUrl("javascript:alert(1)"), null);
  assert.equal(model.safeExternalUrl("file:///etc/passwd"), null);
  assert.equal(model.safeExternalUrl("not a url"), null);
  assert.equal(model.safeExternalUrl(""), null);
});

test("the shipped registry lists only releases that have cards, newest first", () => {
  const registry = content.RELEASE_UPDATE_CARDS;
  assert.ok(Array.isArray(registry), "the registry is a list, so versions coexist");
  assert.ok(registry.length > 0, "this build ships at least one release");
  assert.deepEqual(
    content.updateCardReleaseList(registry, "en").map((entry) => entry.id),
    registry.map((entry) => entry.id),
    "every entry in the shipped registry has copy",
  );
  assert.deepEqual(
    content.updateCardReleaseList([{ id: "9.9.9" }], "en"),
    [],
    "a release without cards is skipped instead of listed empty",
  );
  assert.deepEqual(content.updateCardReleaseList([], "en"), [], "nothing shipped lists nothing");
  assert.deepEqual(
    content.updateCardReleaseList([{ id: "9.9.9" }, newest], "en").map((entry) => entry.id),
    [newest.id],
    "skipping does not reorder the rest",
  );
});

test("the About list is capped at five releases", () => {
  const many = Array.from({ length: 7 }, () => ({ id: newest.id }));
  assert.equal(
    content.updateCardReleaseList(many, "en").length,
    content.UPDATE_CARD_LIST_LIMIT,
    "only the most recent five rows",
  );
  assert.equal(content.UPDATE_CARD_LIST_LIMIT, 5);
  assert.equal(
    content.updateCardReleaseList(many, "en", 2).length,
    2,
    "the cap is a parameter, so a caller can ask for fewer",
  );
});

test("the launch decision picks the newest release nobody has seen", () => {
  const registry = content.RELEASE_UPDATE_CARDS;
  assert.equal(content.nextUpdateCardRelease([], [], "en"), null, "an empty registry shows nothing");
  assert.equal(
    content.nextUpdateCardRelease([{ id: "9.9.9" }], [], "en"),
    null,
    "an id without copy cannot be shown",
  );

  const first = content.nextUpdateCardRelease(registry, [], "en");
  assert.equal(first.id, registry.find((entry) => !entry.upcoming).id, "the first launch shows the newest release");
  assert.equal(
    content.nextUpdateCardRelease(registry, registry.map((release) => release.id), "en"),
    null,
    "seen once means it never opens by itself again",
  );
  assert.equal(
    content.nextUpdateCardRelease([{ id: newest.id }, { id: newest.id }], [newest.id], "en"),
    null,
    "a repeated id cannot sneak the same stack in twice",
  );
});

test("the upcoming flag comes from the registry, not from the content", () => {
  assert.equal(content.resolveUpdateCards(newest, "en").upcoming, newest.upcoming === true);
  assert.equal(
    content.resolveUpdateCards({ id: newest.id }, "en").upcoming,
    false,
    "a release that does not declare itself upcoming stays neutral",
  );
});

test("a replay target resolves to one release or to nothing", () => {
  assert.equal(content.updateCardRequestTarget(null, "en"), null, "no request, nothing to open");
  assert.equal(content.updateCardRequestTarget(newest.id, "en").id, newest.id);
  assert.equal(
    content.updateCardRequestTarget("9.9.9", "en"),
    null,
    "an id this build no longer ships ends the request instead of looping",
  );
});

test("a replay request is one id and one clear settles it", () => {
  const store = request.useUpdateCardsRequest;
  store.getState().clear();
  store.getState().request(newest.id);
  assert.equal(store.getState().requested, newest.id);
  store.getState().request(newest.id);
  assert.equal(store.getState().requested, newest.id, "two clicks on one row are one request");

  // The host clears before resolving, so this loop can only run once.
  let cycles = 0;
  while (store.getState().requested && cycles < 5) {
    store.getState().clear();
    cycles += 1;
  }
  assert.equal(store.getState().requested, null);
  assert.equal(cycles, 1, "one clear settles the request");
});

test("beta 5 follows beta 3 and replays the same five destinations in both languages", () => {
  for (const language of ["en", "zh-CN"]) {
    const release = content.nextUpdateCardRelease(content.RELEASE_UPDATE_CARDS, ["0.25.2", "0.25.0-beta.3"], language);
    assert.equal(release?.id, "0.25.0-beta.5");
    const replay = content.updateCardRequestTarget(release.id, language);
    assert.deepEqual(replay.copy.cards.map(({ id, action, credit }) => [id, action.target.tab ?? action.target.url, credit.label]), [
      ["usage", "https://github.com/vastsa/PI-Desktop/pull/2949", "PR #2949"],
      ["archive", "behavior", "PR #2972"],
      ["context", "chat", "PR #2981"],
      ["preview", "about", "PR #2855"],
      ["cookies", "system", "PR #2155"],
    ]);
  }
});

test("About previews one bilingual stack without consuming the stable launch", () => {
  const preview = content.stableRelease("0.25.2-beta.4");
  const stable = content.stableRelease("0.25.2");
  assert.equal(content.stableRelease("0.25.3-beta.1").upcoming, false);
  for (const language of ["zh-CN", "en"]) {
    const [entry] = content.updateCardReleaseList([preview], language);
    assert.equal(entry.upcoming, true);
    assert.equal(content.nextUpdateCardRelease([preview], [], language), null);
    const replay = content.updateCardRequestTarget(entry.id, language);
    assert.equal(replay.upcoming, newest.upcoming);
    assert.deepEqual(replay.copy.cards.map((card) => card.id), [
      "tasks", "find", "experts", "budget", "schedule",
    ]);
    assert.deepEqual(replay.copy.cards.map(({ credit }) => credit.label), [
      "PR #3009", "PR #3210", "PR #3009", "PR #3184", "PR #3023",
    ]);
    assert.deepEqual(replay.copy.cards.at(-1).action.target, { kind: "page", page: "scheduled" });
    assert.equal(content.nextUpdateCardRelease([stable], [], language).id, entry.id);
    assert.equal(content.nextUpdateCardRelease([stable], [entry.id], language), null);
  }
});

test("beta 3 retains its eight cards in the original order", () => {
  const copy = content.updateCardRequestTarget("0.25.0-beta.3", "en").copy;
  assert.deepEqual(
    copy.cards.map((card) => card.id),
    [
      "composer-metrics",
      "thinking-excerpt",
      "session-goal",
      "recent-sessions-shape",
      "browser-tab-mute",
      "file-manager-0-14",
      "memory-page-read-first",
      "memory-compaction",
    ],
  );
  // Only the sidebar slice needs the taller crop.
  assert.deepEqual(
    copy.cards.filter((card) => card.roomy).map((card) => card.id),
    ["recent-sessions-shape"],
  );
});

test("the shipped release resolves in the requested locale and falls back", () => {
  const english = content.resolveUpdateCards(newest, "en");
  assert.ok(english);
  assert.ok(english.copy.cards.length > 0);

  assert.deepEqual(content.updateCardLocaleCandidates("zh-TW"), ["zh-TW", "zh", "en"]);
  assert.deepEqual(content.updateCardLocaleCandidates(undefined), ["en"]);

  const chinese = content.resolveUpdateCards(newest, "zh-CN");
  assert.ok(chinese);
  assert.notEqual(chinese.copy.cards[0].title, english.copy.cards[0].title, "zh-CN ships its own copy");

  const fallback = content.resolveUpdateCards(newest, "zh-TW");
  assert.ok(fallback, "a locale without its own cards falls back to English");
  assert.equal(fallback.copy.cards[0].title, english.copy.cards[0].title);

  assert.equal(content.resolveUpdateCards(null, "en"), null, "no release, no surface");
  assert.equal(content.resolveUpdateCards({ id: "9.9.9" }, "en"), null, "content must exist for the id");
});

test("cards carry prose, a destination, and the credit for what landed them", () => {
  const copy = content.resolveUpdateCards(newest, "en").copy;
  for (const entry of copy.cards) {
    assert.ok(entry.title.trim(), "every card needs a title");
    assert.ok(entry.paragraphs.length > 0, "every card explains itself");
    for (const paragraph of entry.paragraphs) {
      assert.doesNotMatch(paragraph, /```|(^|\n)\s{4}\S/, "cards never show code");
    }

    const credit = entry.credit;
    assert.ok(credit, "the card names the change author");
    assert.match(credit.author, /^@[\w-]+$/, "the author is a GitHub handle");
    assert.match(
      credit.label,
      /(PR|Issue) #\d+|\d+\.\d+\.\d+/,
      "the credit points at the pull request, the issue, or the plugin version",
    );
    assert.equal(model.safeExternalUrl(credit.authorUrl), credit.authorUrl);
    assert.equal(model.safeExternalUrl(credit.url), credit.url);

    const target = entry.action?.target;
    assert.ok(target, "every card says where to look next");
    if (target.kind === "external") {
      assert.equal(model.safeExternalUrl(target.url), target.url, "external links are https only");
    }
    if (target.kind === "plugin") assert.match(target.ref, /^[\w.-]+\/[\w.-]+$/);
    if (target.kind === "settings") assert.ok(target.tab.trim());
  }
});

test("cards that carry switches write the real settings", async () => {
  const previews = await read("../src/features/updates/UpdateCardPreviews.tsx");
  const liveSettings = await read("../src/features/updates/use-live-card-settings.ts");

  // One writer, optimistic with a rollback: a card must never invent a copy of
  // the setting or swallow a failed save.
  assert.match(liveSettings, /useAppStore\.setState\(\{ settings: next \}\)/);
  assert.match(liveSettings, /useAppStore\.setState\(\{ settings: previous \}\)/);
  assert.match(liveSettings, /await api\.setSettings\(next\)/);

  // The reasoning card flips both shipped switches and replays its run.
  assert.match(previews, /writeSettings\(\{ showThinking: !showThinking \}\)/);
  assert.match(previews, /writeSettings\(\{ autoCollapseThinking: !foldFinished \}\)/);
  assert.match(previews, /t\("settings\.showThinking"\)/);
  assert.match(previews, /t\("settings\.autoCollapseThinking"\)/);

  // The two controls live where they are exported: the build caught this once.
  assert.match(
    previews,
    /import \{ SettingsMenuSelect \} from "\.\.\/\.\.\/components\/settings\/SettingsMenuSelect"/,
  );
  assert.match(previews, /import \{ SettingsToggle \} from "\.\.\/\.\.\/components\/ui"/);

  assert.doesNotMatch(previews, /recentSessionsPageSize/);
  assert.match(previews, /t\("nav\.resizeRecentSessions"\)/);

  // A running turn turns the composer's send affordance into the stop button.
  assert.match(previews, /update-card-composer-send\$\{running \? " is-stop" : ""\}/);
  assert.match(previews, /running \? <IconStop size=\{14\} \/> : <IconArrowUp size=\{14\} \/>/);
});

test("no locale exposes retired presentation or scheduling controls", async () => {
  const locales = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ja", "ko", "pt-BR", "tr"];
  for (const locale of locales) {
    const catalog = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    assert.doesNotMatch(catalog, /sidebarRecentSessionsFoldable|sidebarRunningRail|radialMenu|autoCollapseSettledGroups|smoothStreaming|transcriptDisplayModeFlat|scheduledTasksDesc/, locale);
    assert.doesNotMatch(
      catalog,
      /sidebarRecentSessionsCollapsed/,
      `${locale} dropped the old folded-by-default key`,
    );
  }
});

test("the shell mounts the cards and the announcement dialog is gone", async () => {
  const [shell, overlay, host] = await Promise.all([
    read("../src/features/app/AppShell.tsx"),
    read("../src/features/startup/AppOverlayHost.tsx"),
    read("../src/features/updates/UpdateCardsHost.tsx"),
  ]);
  assert.match(shell, /<UpdateCardsHost active=\{!showSplash\} \/>/);
  assert.doesNotMatch(overlay, /[Aa]nnouncement/, "the modal announcement surface is replaced");
  await assert.rejects(
    stat(new URL("../src/features/startup/AnnouncementDialog.tsx", import.meta.url)),
    "the announcement dialog file is deleted",
  );

  // The cards own the screen while they are up, and they step aside for the
  // startup guide or Settings (see the modal test below).
  assert.match(host, /useAppDialogLayer/);
  assert.match(host, /dialogOpen/);

  const settingsCase = host.slice(host.indexOf('case "settings"'), host.indexOf('case "page"'));
  assert.ok(settingsCase.length > 0);
  assert.match(settingsCase, /setSettingsTab\(target\.tab\)/);
  assert.doesNotMatch(
    settingsCase,
    /setShownId\(null\)/,
    "opening Settings must not cost the user their place in the stack",
  );

  const pageCase = host.slice(host.indexOf('case "page"'), host.indexOf('case "external"'));
  assert.match(pageCase, /setShownId\(null\)/, "navigating to another page retires the stack");
});

test("nothing the cards do can re-arm themselves", async () => {
  const host = await read("../src/features/updates/UpdateCardsHost.tsx");
  // The launch decision is ref-guarded, so a re-render cannot re-open it.
  assert.match(host, /if \(!active \|\| decided\.current\) return;/);
  assert.match(host, /decided\.current = true;/);
  // A replay clears the request before it resolves an unknown id.
  assert.match(
    host,
    /clearRequest\(\);\s*\n\s*const next = updateCardRequestTarget\(requested, language\);/,
  );
  // Seen is recorded once per release id, and writing it changes no state.
  assert.match(host, /recordedIds\.current\.has\(shown\.id\)/);
  const recordEffect = host.slice(
    host.indexOf("recordedIds.current.has"),
    host.indexOf("const close ="),
  );
  assert.ok(recordEffect.length > 0);
  assert.doesNotMatch(
    recordEffect,
    /setShownId\(/,
    "recording a release as seen must not change what is on screen",
  );
});

test("Settings → About lists versions and reopens the one that was clicked", async () => {
  const about = await read("../src/features/settings/pages/AboutSettings.tsx");
  assert.match(about, /updateCardReleaseList\(RELEASE_UPDATE_CARDS, language\)/);
  assert.match(about, /data-action=\{`open-update-cards-\$\{release\.id\}`\}/);
  assert.match(about, /useUpdateCardsRequest\.getState\(\)\.request\(release\.id\)/);
  assert.match(about, /closeSettings\(\)/, "the cards need the dialog layer, so Settings closes");
  assert.match(about, /release\.upcoming \? t\("updateCards\.listUpcoming"\)/);
  assert.ok(
    about.indexOf("updateCards.listTitle") < about.indexOf("<UpdatesRow"),
    "the version list sits above the update-method row",
  );
});

test("beta 3 carries every card the demo shows", () => {
  const copy = content.updateCardRequestTarget("0.25.0-beta.3", "en").copy;
  const kinds = copy.cards.map((card) => card.preview);
  for (const kind of [
    "composer",
    "thinking",
    "goal",
    "recent",
    "browser",
    "files",
    "memoryNew",
    "memoryBuiltin",
  ]) {
    assert.ok(kinds.includes(kind), `the release ships a ${kind} card`);
  }
  const ids = copy.cards.map((card) => card.id);
  assert.equal(new Set(ids).size, ids.length, "card ids are unique");
});

test("the cards are a modal over the shell, not a strip beside it", async () => {
  const [host, stack] = await Promise.all([
    read("../src/features/updates/UpdateCardsHost.tsx"),
    read("../src/features/updates/UpdateCardsStack.tsx"),
  ]);
  // The shell underneath is blocked: scrim, dialog semantics, focus trap.
  assert.match(stack, /update-cards-scrim/);
  assert.match(stack, /role="dialog"/);
  assert.match(stack, /aria-modal="true"/);
  assert.match(stack, /useModalDialog\(sectionRef\)/);
  // One card at a time: no peek, no slide, and only the content column fades.
  assert.doesNotMatch(stack, /update-cards-peek|data-motion/);
  assert.match(stack, /className="update-card-main" key=\{card\.id\}/);
  // A dialog in the app layer (guide, Settings) wins over the cards.
  assert.match(host, /useAppDialogLayer\(\(state\) => state\.dialogOpen\)/);
  assert.match(host, /\|\| dialogOpen\) return null;/);
});

test("the guide owns the screen before the cards do", async () => {
  const overlay = await read("../src/features/startup/AppOverlayHost.tsx");
  assert.match(overlay, /setDialogOpen\(overlay !== null\)/);
  assert.match(overlay, /resolveAppOverlay\(\{ guide: guide !== null, settings: settingsOpen \}\)/);
});
