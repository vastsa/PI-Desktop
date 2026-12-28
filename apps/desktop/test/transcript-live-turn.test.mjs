import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";
import { readTranscriptModule } from "./helpers/source-contracts.mjs";
import { slotSsr } from "./helpers/slot-ssr.mjs";

const [transcript, assistantTurn] = await Promise.all([
  readTranscriptModule("ChatTranscript.tsx"),
  readTranscriptModule("AssistantTurn.tsx"),
]);

test("the history list keeps a non-tail live turn active", () => {
  // A steering message or system row can render after the running turn, so
  // tail position cannot decide liveness (#1949): the transcript resolves the
  // live turn from row state, and only while the live tail is in view, so the
  // reading window keeps #1900's semantics and hung rows keep #1965's
  // unsettled reading.
  assert.match(transcript, /liveTurnId = useMemo\(/);
  assert.match(
    transcript,
    /transcriptRunning \? liveHistoryTurnId\(historyEntries, tailEntry\) : undefined/,
  );
  assert.match(transcript, /liveTurnId=\{liveTurnId\}/);
  assert.match(
    assistantTurn,
    /isActive=\{entry\.kind === "assistant-turn" && \(activeEntries\?\.has\(entry\.id\) \?\? entry\.id === liveTurnId\)\}/,
  );
  // The bail-out comparator must hear the same signal, or a settled list would
  // keep a turn that just went live frozen in its inactive rendering.
  assert.match(assistantTurn, /previous\.liveTurnId !== next\.liveTurnId/);
});

test("a non-tail live turn renders running and open until its rows settle", async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { TranscriptHistory } = await vite.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { buildTranscriptEntries } = await vite.ssrLoadModule("/src/lib/assistant-turns.ts");
    const { liveHistoryTurnId } = await vite.ssrLoadModule("/src/lib/turn-process.ts");
    const { SlotSessionProvider } = await vite.ssrLoadModule("/src/plugins/renderer-slots/use-slots.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const message = (id, role, content, extra = {}) => ({
      id, role, content, createdAt: "2026-10-29T00:00:00.000Z", ...extra,
    });
    const { entries } = buildTranscriptEntries([
      message("user", "user", "Inspect"),
      message("intro", "assistant", "Checking", { status: "complete" }),
      message("read", "tool", "", { toolName: "Read", status: "streaming" }),
      message("steer", "user", "also check the config", { steering: true }),
    ]);
    const history = entries.slice(0, -1);
    const tail = entries.at(-1);
    const liveId = liveHistoryTurnId(history, tail);
    assert.equal(tail.kind, "message");
    assert.notEqual(liveId, undefined);
    const render = (liveTurnId, activeEntries) => renderToStaticMarkup(createElement(I18nextProvider, { i18n },
      createElement(SlotSessionProvider, { sessionId: "fixture" },
        createElement(TranscriptHistory, { entries: history, isRunning: true, liveTurnId, activeEntries }))));
    assert.match(render(undefined, new Set([liveId])), /class="turn-process open active"/);
    assert.doesNotMatch(render(liveId, new Set(["other"])), /class="turn-process open active"/);
    const live = render(liveId);
    assert.match(live, /Running/);
    assert.match(live, /class="turn-process open active"/);
    assert.match(live, /aria-expanded="true"/);
    assert.doesNotMatch(live, /Outcome unknown/);
    // Without the id the same rows keep #1965's unsettled reading and the
    // untouched process closes, which is the collapse half of #1949.
    const idle = render(undefined);
    assert.match(idle, /Outcome unknown/);
    assert.match(idle, /class="turn-process"/);
    assert.doesNotMatch(idle, /turn-process open/);
    assert.match(idle, /aria-expanded="false"/);
    // Memo invalidation: identical entries with a changed liveTurnId must
    // re-render, and a fully equal props object must bail.
    const base = { entries: history, isRunning: true, liveDelegations: undefined, liveTurnId: liveId };
    assert.equal(TranscriptHistory.compare(base, base), true);
    assert.equal(
      TranscriptHistory.compare(base, { ...base, liveTurnId: undefined }),
      false,
    );
  } finally {
    await vite.close();
  }
});

test("the live retry row counts down separately from the outage and clears on recovery", async (t) => {
  const ssr = await slotSsr(t);
  const { ChatTranscript } = await ssr.load("/src/features/chat/transcript/ChatTranscript.tsx");
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");
  const sessionId = "retry";
  const now = Date.parse("2026-10-29T00:15:00Z");
  t.mock.method(Date, "now", () => now);
  const messages = [{ id: "ask", role: "user", content: "Inspect", createdAt: "2026-10-29T00:00:00Z" }];
  const render = (activity) => {
    Object.assign(useAppStore.getInitialState(), { agentStatuses: { [sessionId]: { sessionId, activity, isRunning: true } } });
    return ssr.render(createElement(ChatTranscript, { sessionId, isRunning: true, messages }));
  };
  const retry = { phase: "retrying", attempt: 3, since: now, retryDelayMs: 8000 };
  const legacy = render(retry);
  assert.match(legacy, /Retrying in 8s · attempt 3\/10/);
  assert.doesNotMatch(legacy, /role="tooltip"|working-elapsed/);
  const infinite = { ...retry, infinite: true, outageSince: now - 59_999 };
  assert.match(render(infinite), />Retrying in 8s · attempt 3<\/span>/);
  assert.match(render({ ...infinite, outageSince: now - 60_000 }), /attempt 3 · 1 min elapsed/);
  const waiting = render({
    ...infinite, attempt: 37, outageSince: now - 840_000, since: now - 18_000, retryDelayMs: 60_000,
    lastAttemptMs: 350, error: { code: "PROVIDER_RATE_LIMITED", providerStatus: 429, message: "Slow down" },
  });
  assert.match(waiting, />Retrying in 42s · attempt 37 · 14 min elapsed<\/span>/);
  assert.doesNotMatch(waiting, /working-elapsed|∞/);
  const description = waiting.match(/tabindex="0" aria-describedby="([^"]+)"/i)?.[1];
  assert.ok(description && waiting.includes(`id="${description}"`));
  assert.match(waiting, /role="tooltip"[\s\S]*rate-limiting requests[\s\S]*PROVIDER_RATE_LIMITED · HTTP 429[\s\S]*Elapsed: 14m · Last attempt: 350 ms[\s\S]*Slow down/);
  const recovered = render({ phase: "waiting-model", since: now });
  assert.doesNotMatch(recovered, /role="tooltip"|Retrying|Slow down/);
  assert.match(recovered, /working-elapsed/);
});

test("a single untimed wait follows the latest accepted steering, not a newer optimistic message", async (t) => {
  const ssr = await slotSsr(t);
  const { ChatTranscript } = await ssr.load("/src/features/chat/transcript/ChatTranscript.tsx");
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");
  const sessionId = "pending";
  const createdAt = "2026-10-29T00:00:00Z";
  const messages = ["first", "second"].map(id => ({ id, role: "user", content: id, steering: true, createdAt }));
  const tool = { id: "tool", role: "tool", content: "", toolName: "Bash", toolStatus: "running", createdAt };
  const render = (activity, props = {}) => {
    Object.assign(useAppStore.getInitialState(), { agentStatuses: { [sessionId]: { sessionId, activity, isRunning: true } } });
    return ssr.render(createElement(ChatTranscript, { sessionId, isRunning: true, messages, ...props }));
  };
  for (const transcriptDisplayMode of ["command-first", "fully-folded"]) {
    Object.assign(useAppStore.getInitialState(), { settings: { transcriptDisplayMode } });
    const first = { phase: "steering-pending", messageId: "first", since: 1 };
    const second = { ...first, messageId: "second", since: 2 };
    const hint = catalogs.en.chat.steeringWaitingReply;
    const history = render(first);
    assert.equal(history.split(hint).length, 2);
    assert.ok(history.indexOf(hint) < history.indexOf('data-message-id="second"'));
    for (const rows of [messages, [...messages, tool]]) {
      const current = render(second, { messages: rows });
      assert.equal(current.split(hint).length, 2);
      assert.ok(current.indexOf(hint) > current.indexOf('data-message-id="second"'));
      assert.doesNotMatch(current, /working-elapsed/);
    }
    // A temporarily unmounted anchor keeps one stable tail fallback instead of
    // duplicating the hint or attaching it to another message.
    const unmounted = render({ ...second, messageId: "not-mounted" });
    assert.equal(unmounted.split(hint).length, 2);
    assert.ok(unmounted.indexOf(hint) > unmounted.indexOf('data-message-id="second"'));
    assert.doesNotMatch(unmounted, /working-elapsed/);
    for (const props of [{ askPending: true }, { isRunning: false }, { readingWindow: true }]) {
      assert.ok(!render(second, props).includes(hint));
    }
    assert.ok(!render({ phase: "waiting-model", since: 3 }).includes(hint));
  }
});
