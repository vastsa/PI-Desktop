import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { IPC } from "@pi-desktop/shared";

test("sending the first prompt derives a replaceable title instead of renaming", async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const previousWindow = globalThis.window;
  try {
    const { createQueueSlice } = await server.ssrLoadModule("/src/stores/slices/queue-slice.ts");
    const invoked = [];
    let refreshed = 0;
    globalThis.window = { piDesktop: { invoke: async (channel, ...args) => {
      invoked.push([channel, ...args]);
      if (channel === IPC.invoke.agentPrompt) return { ok: true, data: { turnId: "turn-1" } };
      if (channel === IPC.invoke.sessionDeriveTitle) return { ok: true, data: { updated: true } };
      throw new Error(`Unexpected IPC: ${channel}`);
    } } };
    let state = {
      activeSessionId: "session-a",
      sessions: [{ id: "session-a", title: "New task", source: "desktop" }],
      messages: [],
      pendingPlans: {},
      runningSessions: {},
      latestTurnResults: {},
      sessionOutcomes: {},
      showToast: assert.fail,
      rememberModel() {},
      refreshSessions: async () => {
        refreshed += 1;
      },
    };
    const runtime = {
      submittedComposerDrafts: new Map(),
      sessionModeSelections: new Map(),
      sessionTranscriptCache: new Map(),
      insertOptimisticUserMessage() {},
      retractOptimisticUserMessage() {},
    };
    const slice = createQueueSlice({
      get: () => state,
      set: (update) => {
        const next = typeof update === "function" ? update(state) : update;
        state = { ...state, ...next };
      },
      runtime,
      promptAttachmentsFromDraft: () => [],
      withoutRecordKey: (record, key) => {
        const next = { ...record };
        delete next[key];
        return next;
      },
      viewingSessionIdForPrompt: () => "session-a",
      messageErrorFromUnknown: (error) => ({ code: "FAILED", message: String(error) }),
      assistantErrorMessage: () => ({ role: "assistant", content: "failed" }),
      materializeDraftSession: async () => null,
    });

    assert.equal(await slice.sendPrompt("Summarize the first turn", undefined, "session-a"), true);
    // The host, not the renderer, owns the title: the sidebar keeps the
    // placeholder until the derived title comes back, and the rename path stays
    // unused so an installed title plugin can still replace the derived text.
    assert.equal(state.sessions[0].title, "New task");
    assert.deepEqual(
      invoked.filter(([channel]) => channel === IPC.invoke.sessionDeriveTitle),
      [[IPC.invoke.sessionDeriveTitle, "session-a", "Summarize the first turn"]],
    );
    assert.equal(invoked.some(([channel]) => channel === IPC.invoke.sessionRename), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(refreshed, 1);
  } finally {
    globalThis.window = previousWindow;
    await server.close();
  }
});

test("Send now promotes queued input without stopping the running session", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const previousWindow = globalThis.window;
  try {
    const { createQueueSlice } = await server.ssrLoadModule("/src/stores/slices/queue-slice.ts");
    const invoked = [];
    let entries = [];
    globalThis.window = { piDesktop: { invoke: async (channel, payload) => {
      invoked.push([channel, payload]);
      if (channel === IPC.invoke.agentQueuePush) {
        const entry = { ...payload, id: "queued-correction", position: 1, createdAt: "2026-10-13T00:00:00Z" };
        entries = [entry];
        return { ok: true, data: entry };
      }
      if (channel === IPC.invoke.agentQueuePrioritize) return { ok: true, data: { ok: true } };
      if (channel === IPC.invoke.agentStop) return { ok: true, data: { requested: true } };
      if (channel === IPC.invoke.agentQueueList) return { ok: true, data: { entries } };
      throw new Error(`Unexpected IPC: ${channel}`);
    } } };
    let state = {
      activeSessionId: "session-a", sessions: [{ id: "session-a", source: "desktop" }],
      pendingPlans: {}, runningSessions: { "session-a": true }, queuedPrompts: {}, showToast: assert.fail,
    };
    const slice = createQueueSlice({
      runtime: { sessionModeSelections: new Map() },
      get: () => state,
      set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
      promptAttachmentsFromDraft: () => [],
    });
    Object.assign(state, slice);
    assert.equal(await slice.sendPrompt("Correct the plan now."), true);
    assert.equal(state.queuedPrompts["session-a"].length, 1);
    assert.equal(invoked.some(([channel]) => channel === IPC.invoke.agentQueuePrioritize), false);
    await slice.sendQueuedNow("queued-correction");
    assert.equal(invoked.filter(([channel]) => channel === IPC.invoke.agentQueuePrioritize).length, 1);
    assert.equal(invoked.some(([channel]) => channel === IPC.invoke.agentStop), false);
    assert.equal(state.runningSessions["session-a"], true);
    slice.applyQueueChanged({ sessionId: "session-a", entries: [] });
    assert.deepEqual(state.queuedPrompts["session-a"] ?? [], []);
  } finally {
    globalThis.window = previousWindow;
    await server.close();
  }
});

test("pending queue actions stay locked until admission succeeds", async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const previousWindow = globalThis.window;
  try {
    const { createQueueSlice } = await server.ssrLoadModule("/src/stores/slices/queue-slice.ts");
    const { ComposerStatus } = await server.ssrLoadModule("/src/features/chat/composer/ComposerStatus.tsx");
    for (const action of ["removeQueuedPrompt", "editQueuedPrompt"]) {
      await t.test(action, async () => {
        let resolvePush;
        const admission = new Promise((resolve) => { resolvePush = resolve; });
        let entries = [];
        const removed = [];
        globalThis.window = { piDesktop: { invoke: async (channel, payload) => {
          if (channel === IPC.invoke.agentQueuePush) {
            await admission;
            const entry = { ...payload, id: "durable-turn", createdAt: "2026-09-21T00:00:00Z" };
            entries = [entry];
            return { ok: true, data: entry };
          }
          if (channel === IPC.invoke.agentQueueList) return { ok: true, data: { entries } };
          if (channel === IPC.invoke.agentQueueRemove) {
            removed.push(payload.turnId);
            entries = entries.filter((entry) => entry.id !== payload.turnId);
            return { ok: true, data: {} };
          }
          throw new Error(`Unexpected IPC: ${channel}`);
        } } };
        let state = { activeSessionId: "session-a", sessions: [{ id: "session-a", source: "desktop" }], queuedPrompts: {}, showToast: assert.fail };
        const slice = createQueueSlice({
          runtime: { sessionModeSelections: new Map() },
          get: () => state,
          set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
          promptAttachmentsFromDraft: () => [],
        });
        Object.assign(state, slice);
        const draft = { text: "Please review this file", fileReferences: [{ path: "/test/example.ts", name: "example.ts" }] };
        const saving = slice.enqueuePrompt(draft.text, draft);
        const pending = state.queuedPrompts["session-a"][0];
        const renderButtons = () => renderToStaticMarkup(createElement(ComposerStatus, {
          t: (key) => key, queuedPrompts: state.queuedPrompts["session-a"] ?? [],
          ...slice, approvalPending: false, enhancementError: null, droppedDirectories: [],
        })).match(/<button\b[^>]*>/g) ?? [];
        const pendingButtons = renderButtons();
        assert.equal(pendingButtons.length, 5);
        assert.ok(pendingButtons.every((button) => / disabled=""/.test(button)), "all pending row actions must be disabled");
        assert.ok(pendingButtons.every((button) => /aria-label="[^"]*common.saving/.test(button)), "every pending action must explain that admission is still saving");
        const pendingMarkup = renderToStaticMarkup(createElement(ComposerStatus, {
          t: (key) => key, queuedPrompts: [pending], ...slice,
          approvalPending: false, enhancementError: null, droppedDirectories: [],
        }));
        assert.match(pendingMarkup, /class="composer-queued-prompt-send-now"[^>]*>common.saving<\/button>/);
        slice[action](pending.id);
        assert.deepEqual(state.queuedPrompts["session-a"], [pending], "pending row must not appear deleted");
        assert.equal(state.composerPrefill, undefined, "pending edit must not restore a second draft");
        assert.deepEqual(removed, []);
        resolvePush();
        assert.equal(await saving, true);
        await slice.refreshQueuedPrompts("session-a");
        assert.ok(renderButtons().every((button) => !/ disabled=""/.test(button)), "acknowledged row actions unlock");
        assert.ok(renderButtons().every((button) => !button.includes("common.saving")), "saving labels clear after acknowledgement");
        slice[action]("durable-turn");
        await slice.refreshQueuedPrompts("session-a");
        assert.deepEqual(removed, ["durable-turn"]);
        assert.deepEqual(entries, []);
        assert.deepEqual(state.queuedPrompts["session-a"] ?? [], []);
        if (action === "editQueuedPrompt") {
          assert.deepEqual(state.composerPrefill, { sessionId: "session-a", ...draft });
        }
      });
    }
    await t.test("failed admission clears the pending row and permits another submission", async () => {
      let rejectPush;
      const admission = new Promise((_, reject) => { rejectPush = reject; });
      const errors = [];
      let entries = [];
      globalThis.window = { piDesktop: { invoke: async (channel, payload) => {
        if (channel === IPC.invoke.agentQueuePush) {
          if (!errors.length) await admission;
          const entry = { ...payload, id: "retried-turn", createdAt: "2026-09-21T00:00:00Z" };
          entries = [entry];
          return { ok: true, data: entry };
        }
        if (channel === IPC.invoke.agentQueueList) return { ok: true, data: { entries } };
        throw new Error(`Unexpected IPC: ${channel}`);
      } } };
      let state = { activeSessionId: "session-a", sessions: [{ id: "session-a", source: "desktop" }], queuedPrompts: {}, showToast: (message) => errors.push(message) };
      const slice = createQueueSlice({
        runtime: { sessionModeSelections: new Map() },
        get: () => state,
        set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
        promptAttachmentsFromDraft: () => [],
      });
      Object.assign(state, slice);
      const saving = slice.enqueuePrompt("Retry this prompt");
      assert.equal(state.queuedPrompts["session-a"].length, 1);
      rejectPush(new Error("host RPC timeout: session.queuePush"));
      assert.equal(await saving, false, "composer must receive rejection so it can restore the draft");
      assert.deepEqual(state.queuedPrompts["session-a"] ?? [], []);
      assert.deepEqual(errors, ["host RPC timeout: session.queuePush"]);
      assert.equal(await slice.enqueuePrompt("Retry this prompt"), true);
      await slice.refreshQueuedPrompts("session-a");
      assert.equal(state.queuedPrompts["session-a"][0].id, "retried-turn");
    });
  } finally {
    globalThis.window = previousWindow;
    await server.close();
  }
});

test("promoted rows lock move, edit and Send now with the uncertain label", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ComposerStatus } = await server.ssrLoadModule("/src/features/chat/composer/ComposerStatus.tsx");
    const noop = () => {};
    const base = {
      id: "row-1",
      sessionId: "session-a",
      content: "Check this",
      draft: { text: "Check this", fileReferences: [] },
      createdAt: 1,
    };
    const markupFor = (item) => renderToStaticMarkup(createElement(ComposerStatus, {
      t: (key) => key,
      queuedPrompts: [item],
      removeQueuedPrompt: noop,
      moveQueuedPrompt: async () => {},
      editQueuedPrompt: noop,
      sendQueuedNow: async () => {},
      approvalPending: false,
      droppedDirectories: [],
      openDroppedFolderAsProject: async () => {},
      insertDroppedDirectoryPaths: noop,
      dismissDroppedDirectories: noop,
    }));
    const buttonsOf = (markup) => markup.match(/<button\b[^>]*>/g) ?? [];
    const actionState = (markup, action) => {
      const button = buttonsOf(markup).find((tag) => tag.includes(`composer-queued-prompt-${action}`));
      assert.ok(button, `missing ${action} action`);
      return { disabled: / disabled=""/.test(button), tag: button };
    };

    const uncertain = markupFor({ ...base, priority: 1, deliveryUncertain: true });
    for (const action of ["move-up", "move-down", "send-now", "edit"]) {
      assert.equal(actionState(uncertain, action).disabled, true, `uncertain row must lock ${action}`);
    }
    assert.equal(actionState(uncertain, "remove").disabled, false, "uncertain row keeps Remove available");
    assert.match(uncertain, /aria-label="chat\.sendNow · chat\.sendNowUncertain"/);
    assert.match(uncertain, /class="composer-queued-prompt-send-now"[^>]*>chat\.sendNowUncertain<\/button>/);
    assert.doesNotMatch(uncertain, /chat\.sendNowPending/);

    const promoted = markupFor({ ...base, priority: 1 });
    for (const action of ["move-up", "move-down", "send-now", "edit"]) {
      assert.equal(actionState(promoted, action).disabled, true, `promoted row must lock ${action}`);
    }
    assert.equal(actionState(promoted, "remove").disabled, false, "promoted row keeps Remove available");
    assert.match(promoted, /aria-label="chat\.sendNow · chat\.sendNowPending"/);
    assert.match(promoted, /class="composer-queued-prompt-send-now"[^>]*>chat\.sendNowPending<\/button>/);

    const waiting = markupFor(base);
    for (const action of ["move-up", "move-down", "send-now", "edit", "remove"]) {
      assert.equal(actionState(waiting, action).disabled, false, `waiting row keeps ${action} available`);
    }
    assert.match(waiting, /class="composer-queued-prompt-send-now"[^>]*>chat\.sendNow<\/button>/);
  } finally {
    await server.close();
  }
});

test("editing a restored queue preserves attachments when resubmitted", async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const previousWindow = globalThis.window;
  try {
    const { createQueueSlice } = await server.ssrLoadModule("/src/stores/slices/queue-slice.ts");
    const image = { path: "/scratch/icon.png", name: "icon.png", kind: "image", mimeType: "image/png" };
    const file = { path: "/scratch/notes.txt", name: "notes.txt", kind: "file", mimeType: "text/plain" };
    for (const [name, content, attachments] of [
      ["image and file", "Review @/scratch/notes.txt with the image", [image, file]],
      ["image only", "", [image]],
      ["text only", "Review the plan", undefined],
    ]) {
      await t.test(name, async () => {
        let entries = [{ id: "restored-turn", sessionId: "session-a", content, attachments,
          position: 1, createdAt: "2026-09-23T00:00:00Z" }];
        let submitted;
        globalThis.window = { piDesktop: { invoke: async (channel, payload) => {
          if (channel === IPC.invoke.agentQueueList) return { ok: true, data: { entries } };
          if (channel === IPC.invoke.agentQueueRemove) {
            entries = entries.filter((entry) => entry.id !== payload.turnId);
            return { ok: true, data: {} };
          }
          if (channel === IPC.invoke.agentQueuePush) {
            submitted = payload;
            const entry = { ...payload, id: "resubmitted-turn", position: 1, createdAt: "2026-09-23T00:00:01Z" };
            entries = [entry];
            return { ok: true, data: entry };
          }
          throw new Error(`Unexpected IPC: ${channel}`);
        } } };
        let state = { activeSessionId: "session-a", sessions: [{ id: "session-a", source: "desktop" }], queuedPrompts: {}, showToast: assert.fail };
        const slice = createQueueSlice({
          runtime: { sessionModeSelections: new Map() },
          get: () => state,
          set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
          promptAttachmentsFromDraft: (references) => references.map(({ path, name, kind, mimeType }) => ({ path, name, kind, mimeType })),
        });
        Object.assign(state, slice);
        await slice.refreshQueuedPrompts("session-a");
        slice.editQueuedPrompt("restored-turn");
        assert.deepEqual(entries, [], "editing removes the original queued entry");
        assert.deepEqual(state.composerPrefill, {
          sessionId: "session-a", text: content, fileReferences: (attachments ?? []).map((attachment) =>
            attachment.kind === "file" ? { ...attachment, token: "@/scratch/notes.txt" } : attachment),
        }, "restored draft retains the Host's text and attachments");
        assert.equal(await slice.enqueuePrompt(state.composerPrefill.text, state.composerPrefill), true);
        assert.equal(submitted.content, content, "resubmitting must not rewrite serialized file references");
        assert.deepEqual(submitted.attachments ?? [], attachments ?? [], "resubmitting must keep the same attachments");
      });
    }
  } finally {
    globalThis.window = previousWindow;
    await server.close();
  }
});

test("steering reconciles refusals, changed identities and lost receipts with authoritative rows", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const previousWindow = globalThis.window;
  try {
    const { createQueueSlice } = await server.ssrLoadModule("/src/stores/slices/queue-slice.ts");
    const { default: i18n } = await server.ssrLoadModule("i18next");
    const raw = "Skill \"review\" changed after this turn started. Send it again once the turn ends.";
    globalThis.window = { piDesktop: { invoke: async (channel) => {
      assert.equal(channel, IPC.invoke.agentSteer);
      return { ok: false, error: { code: "SKILL_SOURCE_CHANGED", message: raw } };
    } } };
    const toasts = [];
    const retracted = [];
    const state = {
      activeSessionId: "session-a",
      sessions: [{ id: "session-a", title: "Task", source: "desktop" }],
      agentStatuses: { "session-a": { currentTurnId: "turn-1" } },
      runningSessions: { "session-a": true },
      pendingPlans: {},
      showToast: (message, options) => toasts.push([message, options?.variant]),
    };
    const slice = createQueueSlice({
      get: () => state,
      set() {},
      runtime: {
        insertOptimisticUserMessage() {},
        retractOptimisticUserMessage: (_, message) => retracted.push(message.id),
      },
      promptAttachmentsFromDraft: () => [],
      withoutRecordKey: (record) => record,
      viewingSessionIdForPrompt: () => "session-a",
      messageErrorFromUnknown: (error) => ({ code: error.code, message: error.message }),
      assistantErrorMessage: () => ({ role: "assistant", content: "failed" }),
      materializeDraftSession: async () => null,
    });
    assert.equal(await slice.steerPrompt("/skill:review inspect"), false);
    assert.equal(retracted.length, 1, "the optimistic steering message is withdrawn");
    assert.deepEqual(toasts, [[i18n.t("chat.steeringSkillChanged"), "error"]]);
    globalThis.window.piDesktop.invoke = async () => ({ ok: true, data: { accepted: false, turnId: "turn-1" } });
    assert.equal(await slice.steerPrompt("keep this draft"), false);
    assert.equal(retracted.length, 2);
    globalThis.window.piDesktop.invoke = async () => ({ ok: true, data: { accepted: true, turnId: "turn-1", messageId: "reserved" } });
    assert.equal(await slice.steerPrompt("accepted with a new identity"), true);
    assert.equal(retracted.length, 3);
    assert.ok(!retracted.includes("reserved"));
    globalThis.window.piDesktop.invoke = async (_, request) => {
      state.messages = [{ id: request.messageId, turnId: "turn-1", steering: true, role: "user" }];
      throw new Error("lost receipt");
    };
    assert.equal(await slice.steerPrompt("already accepted"), true);
    assert.equal(retracted.length, 3);
  } finally {
    globalThis.window = previousWindow;
    await server.close();
  }
});
