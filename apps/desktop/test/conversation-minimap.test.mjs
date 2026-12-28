import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
  buildConversationMinimapMarkers,
  shouldRenderConversationMinimap,
} = await import("../src/lib/conversation-minimap.ts");

function message(id, role, content) {
  return {
    id,
    role,
    content,
    createdAt: "2026-07-28T00:00:00.000Z",
  };
}

test("never replaces an empty outline with an earlier-history button", () => {
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 0,
      overflows: false,
      hasEarlier: true,
    }),
    false,
  );
});

test("keeps the completed one-page outline hidden", () => {
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 4,
      overflows: false,
      hasEarlier: false,
    }),
    false,
  );
});

test("shows a completed outline only with enough markers and overflow", () => {
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 2,
      overflows: true,
      hasEarlier: false,
    }),
    true,
  );
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 1,
      overflows: true,
      hasEarlier: false,
    }),
    false,
  );
});

test("pairs each request with its last answer, not progress or tools", () => {
  const markers = buildConversationMinimapMarkers([
    message("user-1", "user", "First question"),
    message("assistant-1a", "assistant", "First sentence."),
    message("tool-1", "tool", "tool output"),
    message("assistant-1b", "assistant", "Second sentence."),
    message("user-2", "user", "Second question"),
    message("assistant-2", "assistant", "Second response."),
  ]);

  assert.deepEqual(markers, [
    { id: "user-1", role: "user", preview: "First question" },
    { id: "assistant-1b", role: "assistant", preview: "Second sentence." },
    { id: "user-2", role: "user", preview: "Second question" },
    { id: "assistant-2", role: "assistant", preview: "Second response." },
  ]);
});

test("a continuation revises its original reply across a later question", async () => {
  const { backgroundBatchCompletionMessage } = await import("../electron/main/runtime/background-continuations.ts");
  const row = (id, role, turnId) => ({ ...message(id, role, id), turnId });
  const markers = buildConversationMinimapMarkers([
    row("first", "user", "one"), row("progress", "assistant", "one"),
    { ...row("steer", "user", "one"), steering: true },
    row("second", "user", "two"), row("second-answer", "assistant", "two"),
    backgroundBatchCompletionMessage(["job"], "resume", [{ exitCode: 0 }], "one", "one"),
    row("final", "assistant", "resume"),
    { ...row("child", "assistant", "resume"), parentToolCallId: "delegate" },
    { ...row("thinking", "assistant", "resume"), content: "", thinking: "internal" },
  ]);
  assert.deepEqual(markers.map(marker => marker.id), ["first", "final", "second", "second-answer"]);
});

test("a partial tail overlays a complete outline without deleting unseen requests", async () => {
  const { mergeOutlineMessages } = await import("../src/lib/conversation-minimap.ts");
  const history = Array.from({ length: 100 }, (_, index) => [
    message(`u${index}`, "user", `Question ${index}`), message(`a${index}`, "assistant", `Answer ${index}`),
  ]).flat();
  const tail = [...history.slice(-8, -1), message("a99", "assistant", "revised"), message("u100", "user", "new")];
  const markers = buildConversationMinimapMarkers(mergeOutlineMessages(history, tail));
  assert.equal(markers.length, 201);
  assert.equal(markers[0].id, "u0");
  assert.equal(markers.at(-2).preview, "revised");
  assert.equal(markers.at(-1).id, "u100");
});

test("a disjoint live tail preserves historical requests and collapses repeated completions", async () => {
  const { mergeOutlineMessages } = await import("../src/lib/conversation-minimap.ts");
  const { backgroundBatchCompletionMessage } = await import("../electron/main/runtime/background-continuations.ts");
  const history = [{ ...message("ask", "user", "request"), turnId: "root" }];
  const live = Array.from({ length: 10 }, (_, index) => [
    backgroundBatchCompletionMessage([`job-${index}`], `resume-${index}`, [{ exitCode: 0 }], "root", "root"),
    { ...message(`reply-${index}`, "assistant", "done"), turnId: `resume-${index}` },
  ]).flat();
  const markers = buildConversationMinimapMarkers(mergeOutlineMessages(history, live));
  assert.deepEqual(markers.map(marker => marker.id), ["ask", "reply-9"]);
});

test("caps the user preview", () => {
  const markers = buildConversationMinimapMarkers([
    message("user-1", "user", "a".repeat(400)),
  ]);

  assert.equal(
    markers[0].preview.length,
    CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
  );
});
