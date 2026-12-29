import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * What the release update cards actually render.
 *
 * The stack is drawn from the real content module and the real component tree,
 * so a broken preview, a missing affordance, or a throw inside any card
 * surfaces here instead of on a user's screen — these cards appear on their own
 * at launch, and an exception in one of them would take the shell down with it.
 *
 * Assertions match structure and the i18n keys the component asks for, not
 * translated prose: the shell resolves those keys through its catalogs, while
 * this test only needs the component's own contract.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function withCardsRender(run, releaseId) {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { UpdateCardsStack } = await server.ssrLoadModule(
      "/src/features/updates/UpdateCardsStack.tsx",
    );
    const { RELEASE_UPDATE_CARDS, resolveUpdateCards } = await server.ssrLoadModule(
      "/src/features/updates/update-card-content.ts",
    );
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: {} } } });
    const resolved = resolveUpdateCards(releaseId ? { id: releaseId } : RELEASE_UPDATE_CARDS[0], "en");
    assert.ok(resolved, "the shipped release resolves in English");

    const render = ({ index }) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(UpdateCardsStack, {
            cards: resolved.copy.cards,
            preview: resolved.copy.preview,
            index,
            onIndexChange: () => undefined,
            onClose: () => undefined,
            onAction: () => undefined,
          }),
        ),
      );

    const frame = async (topic, step, zh = false) => {
      const { StableExampleFrame } = await server.ssrLoadModule("/src/features/updates/StableExamples.tsx");
      return renderToStaticMarkup(createElement(I18nextProvider, { i18n },
        createElement(StableExampleFrame, { topic, step, zh })));
    };
    await run({ render, resolved, frame });
  } finally {
    await server.close();
  }
}

test("every card renders its preview without throwing", async () => {
  await withCardsRender(({ render, resolved }) => {
    const total = resolved.copy.cards.length;
    assert.ok(total > 0);
    for (let index = 0; index < total; index += 1) {
      const html = render({ index });
      assert.ok(html.includes(`>${index + 1}/${total}<`), `card ${index} shows its position`);
      assert.match(html, /update-card-stage/, "the preview stage is there");
      const stage = html.slice(html.indexOf("update-card-stage"), html.indexOf("update-card-copy"));
      assert.ok(stage.includes(`data-topic="${resolved.copy.cards[index].id}"`));
      assert.match(stage, /inert=""/);
      assert.match(html, /update-card-tag/, "the category chip is there");
      assert.doesNotMatch(html, />undefined</, `card ${index} renders no placeholder text`);
      assert.doesNotMatch(html, /NaN/, `card ${index} renders no broken number`);
    }
  });
});

test("stable previews show choices, selection and result without a live session", async () => {
  await withCardsRender(async ({ frame }) => {
    const tasks = await frame("tasks", 1);
    assert.match(tasks, /\/plan/);
    assert.match(tasks, /\/goal/);
    assert.match(await frame("tasks", 2), /stable-plan/);
    assert.match(await frame("experts", 1), /experts.summonExpert/);
    const menu = await frame("experts", 2, true);
    assert.match(menu, /安全审计专家/);
    assert.match(menu, /Release Checklist.*v1\.2\.0/);
    assert.equal(menu.match(/data-avatar-kind="image"/g)?.length, 4);
    assert.match(menu, /data-avatar-kind="fallback"/);
    const chip = await frame("experts", 3);
    assert.match(chip, /Relea…/);
    assert.doesNotMatch(chip, /composer-plus-menu|composer-expert-hover-card/);
    const card = await frame("experts", 4);
    assert.match(card, /Release Checklist/);
    assert.match(card, /experts.cardDraftHint/);
    assert.match(card, /settings.modeAgent/);
    assert.doesNotMatch(card, /settings.modePtc/);
    for (const [zh, word] of [[true, "周报"], [false, "report"]]) {
      assert.doesNotMatch(await frame("find", 0, zh), /<mark|autofocus/i);
      assert.match(await frame("find", 1, zh), /role="status">2\/2/);
      const previous = await frame("find", word.length + 1, zh);
      assert.ok(previous.includes(`value="${word}"`));
      assert.match(previous, /role="status">1\/2/);
      assert.ok(previous.includes(`>${word}</mark>`));
    }
    assert.match(await frame("budget", 0), /aria-valuenow="100".*256K/);
    assert.match(await frame("budget", 1), /aria-valuenow="75".*192K/);
    assert.match(await frame("budget", 2), /aria-valuenow="50".*128K.*Atlas Mini.*aria-valuenow="100".*256K/);
    assert.match(await frame("schedule", 0), /scheduled.targetSessionAuto/);
    assert.match(await frame("schedule", 1), /settings-menu-select-menu.*Daily report/);
    assert.match(await frame("schedule", 2), /settings-menu-select-trigger.*Daily report/);
  }, "0.25.2");
});

test("beta 5 shows read-only examples and keeps actions outside the preview", async () => {
  await withCardsRender(({ render }) => {
    const examples = [/6,420/, /settings.sessionAutoArchiveDays/, /settings.contextCodex/, /updates.programJoinedBadge/, /settings.browserCookies.clearTitle/];
    for (const [index, expected] of examples.entries()) {
      const html = render({ index });
      const stage = html.slice(html.indexOf("update-card-stage"), html.indexOf("update-card-copy"));
      assert.match(stage, /inert=""/);
      assert.match(stage, expected);
      assert.match(html, /update-card-action/);
    }
  }, "0.25.0-beta.5");
});

test("the previews are slices of the real surfaces", async () => {
  await withCardsRender(({ render, resolved }) => {
    const kinds = resolved.copy.cards.map((card) => card.preview);

    // The composer slice keeps the real shell: the add-files chip, the send
    // button and the placeholder slot the runtime metrics take over.
    if (kinds.includes("composer")) {
      const composer = render({ index: kinds.indexOf("composer") });
      assert.match(composer, /update-card-composer-shell/);
      assert.match(composer, /update-card-chip/);
      assert.match(composer, /update-card-composer-send/);
    }

    if (kinds.includes("thinking")) {
      const thinking = render({ index: kinds.indexOf("thinking") });
      assert.match(thinking, /update-card-thinking-row/);
      assert.match(thinking, /update-card-thinking-excerpt/);
      assert.match(thinking, /update-card-thinking-body/);
      // The two real switches ride on top of the slice.
      assert.equal(
        (thinking.match(/role="switch"/g) || []).length,
        2,
        "both settings switches are switches",
      );
      assert.match(thinking, /update-card-tools/);
      // Both bodies exist with their fold state, so the frame never resizes.
      assert.match(thinking, /data-folded="(true|false)"/);
    }

    if (kinds.includes("goal")) {
      const goal = render({ index: kinds.indexOf("goal") });
      assert.match(goal, /update-card-goal-bar/, "the goal bar is the point");
      assert.match(goal, /update-card-goal-code/, "the code-font line is shown");
      assert.match(goal, /data-phase="active"/);
      assert.match(goal, /update-card-goal-objective/);
    }

    if (kinds.includes("recent")) {
      const recent = render({ index: kinds.indexOf("recent") });
      assert.match(recent, /update-card-recent-sidebar/, "the sidebar slice is drawn");
      assert.match(recent, /update-card-recent-list/);
      assert.match(recent, /update-card-recent-row/, "the real 28px rows are there");
      assert.match(recent, /update-card-recent-disclosure" aria-expanded="true"/);
      assert.doesNotMatch(recent, /role="switch"/);
      assert.doesNotMatch(recent, /settings-menu-select/, "the retired page-size control is gone");
      assert.match(recent, /class="update-card-recent-resizer" role="separator"/, "a drag handle");
      // The roomy card asks the stage for the taller crop.
      assert.match(recent, /update-card-stage is-roomy/);
    }

    if (kinds.includes("browser")) {
      const browser = render({ index: kinds.indexOf("browser") });
      assert.match(browser, /update-card-browser-mute/, "the per-tab mute button is the point");
      assert.match(browser, /aria-pressed="false"/, "a fresh tab is not muted");
    }

    if (kinds.includes("files")) {
      const files = render({ index: kinds.indexOf("files") });
      assert.ok(files.includes(".env.local"), "the row that changed is shown");
    }

    if (kinds.includes("memoryNew")) {
      const memory = render({ index: kinds.indexOf("memoryNew") });
      assert.match(memory, /update-card-memory-list/);
      assert.match(memory, /update-card-memory-entry is-active/, "one entry is selected");
      assert.match(memory, /update-card-memory-detail/);
      assert.match(memory, /update-card-memory-edit/);
    }

    if (kinds.includes("memoryBuiltin")) {
      const policy = render({ index: kinds.indexOf("memoryBuiltin") });
      assert.match(policy, /update-card-compaction-bar/);
      assert.match(policy, /update-card-compaction-fill/);
      assert.match(policy, /update-card-compaction-step/);
      assert.match(policy, /data-phase="fill"/);
      // The bar is a real value, not a decorative stripe.
      assert.match(policy, /width:\s*\d+%/);
    }
  }, "0.25.0-beta.3");
});

test("the rail cannot dismiss a stack early", async () => {
  await withCardsRender(({ render, resolved }) => {
    const last = resolved.copy.cards.length - 1;

    const first = render({ index: 0 });
    assert.match(
      first,
      /disabled="" aria-disabled="true" aria-label="updateCards\.previous"/,
      "the first card has nothing above it",
    );
    assert.match(first, /aria-label="updateCards\.next"/);
    assert.doesNotMatch(first, /aria-label="updateCards\.close"/, "no close affordance yet");

    const middle = render({ index: Math.min(1, last) });
    if (last > 0) {
      assert.doesNotMatch(middle, /aria-label="updateCards\.close"/, "a card below means no close");
    }

    const end = render({ index: last });
    assert.match(end, /aria-label="updateCards\.close"/, "the down button is Close at the end");
    assert.doesNotMatch(end, /aria-label="updateCards\.next"/);
  });
});

test("a card is a dialog over the shell, and one card at a time", async () => {
  await withCardsRender(({ render }) => {
    const html = render({ index: 0 });
    assert.match(html, /update-cards-scrim/, "the shell underneath is blocked");
    assert.match(html, /role="dialog"/);
    assert.match(html, /aria-modal="true"/);
    assert.doesNotMatch(html, /update-cards-peek/, "no stacked-card peek");
    assert.doesNotMatch(html, /data-motion/, "no slide between cards");
    assert.equal(
      (html.match(/class="update-card-main"/g) || []).length,
      1,
      "exactly one card is mounted",
    );
    // The live region reports the position for keyboard and screen-reader users.
    assert.match(html, /aria-live="polite"/);
  });
});

test("the card frame does not move between cards", async () => {
  await withCardsRender(({ render }) => {
    const first = render({ index: 0 });
    const second = render({ index: 1 });
    const frame = /<article class="update-card">[\s\S]*?<div class="update-card-rail">/;
    assert.match(first, frame);
    assert.match(second, frame);
    assert.equal(
      (first.match(/<article class="update-card">/g) || []).length,
      1,
      "the frame is a single element, not a stack of cards",
    );
  });
});
