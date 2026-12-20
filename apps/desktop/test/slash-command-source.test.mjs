/**
 * Issue #795 ①: a slash command must never be degraded into prompt text.
 *
 * The composer resolves a typed `/name` against the merged command source
 * (builtin + plugin + extension + skill + template) at send time. When that IPC
 * read fails the old code returned `null`, which the submit path read as "not a
 * command" — so `/compact` was sent to the model as ordinary text and the model
 * acted on it as an instruction. These tests lock the three outcomes apart.
 */
import assert from "node:assert/strict";
import i18n from "i18next";
import { en } from "@pi-desktop/i18n";
import { register } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const load = (relative) =>
  import(pathToFileURL(join(here, relative)).href);

const { resolveComposerCommand } = await load("../src/hooks/use-composer-autocomplete.ts");
const { parseSlashSubmission, resolveSlashDispatch } = await load(
  "../src/features/chat/composer/slash-dispatch.ts",
);
const { api } = await load("../src/lib/api.ts");
const { runPaletteCommand } = await load("../src/lib/commands.ts");
const { useAppStore } = await load("../src/stores/app-store.ts");
const { useComposerSubmit } = await load("../src/features/chat/composer/hooks/useComposerSubmit.ts");
const { useModesStore } = await load("../src/features/modes/modes-store.ts");

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

/** Run `body` with `api.composerCommands` replaced, restoring it afterwards. */
async function withCommandSource(replacement, body) {
  const original = api.composerCommands;
  api.composerCommands = replacement;
  try {
    return await body();
  } finally {
    api.composerCommands = original;
  }
}

/** Point the store at a fresh workspace so the module-level TTL cache misses. */
function useWorkspace(path) {
  useAppStore.setState({ workspace: { path } });
}

test("the slash menu cannot reuse a migrated ptc session's private skill in builtin PTC", async context => {
  const initial = useAppStore.getState();
  context.after(() => useAppStore.setState(initial));
  useWorkspace("/ptc-scope");
  const sessions = ["saved", "builtin"].map(id => ({ id, mode: "ptc" }));
  const name = "skill:mode:ptc/visible";
  await withCommandSource(async query => ({ commands: query.sessionId === "saved"
    ? [{ name, kind: "skill", skillId: "mode:ptc/visible" }] : [] }), async () => {
    useAppStore.setState({ sessions, activeSessionId: "saved" });
    assert.equal((await resolveComposerCommand(name)).status, "resolved");
    useAppStore.setState({ activeSessionId: "builtin" });
    assert.equal((await resolveComposerCommand(name)).status, "unknown");
  });
});

function enableModeCommands(context) {
  const initial = useModesStore.getState();
  context.after(() => useModesStore.setState(initial));
  const modes = ["agent", "plan", "ptc"].map(id => ({ id, available: true, enabled: true }));
  useModesStore.setState({ catalog: { modes, diagnostics: [] } });
}

test("a mode alias queues its body before PTC settles and clears only an accepted draft", async context => {
  enableModeCommands(context);
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const initial = useAppStore.getState();
  context.after(() => useAppStore.setState(initial));
  const session = { id: "ptc-command", mode: "ptc", thinkingLevel: "off" };
  useWorkspace("/composer-ptc");
  useAppStore.setState({ activeSessionId: session.id, sessions: [session],
    runningSessions: { [session.id]: true }, isRunning: true });
  const effects = [];
  const warnings = [];
  context.mock.method(api, "abort", async id => { effects.push(["stop", id]); });
  context.mock.method(api, "configureSession", async (id, config) => {
    effects.push(["configure", id, config.mode]);
    return { session: { ...session, ...config } };
  });
  const queue = context.mock.method(api, "queuePrompt", async input => {
    effects.push(["queue", input.sessionId, input.queuedModeId, input.content]);
    return { ...input, id: "queued" };
  });
  context.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  const submit = value => useComposerSubmit({
    value, draftKey: session.id, activeSessionId: session.id, modelReady: true,
    sendBlocked: false, invalidateComposerTransforms() {}, activeFileReferences: [],
    showToast: message => warnings.push(message),
    sendPrompt: useAppStore.getState().sendPrompt,
    draft: {
      ref: { current: null }, draftRevision: () => 1,
      draftSnapshot: text => ({ text, fileReferences: [] }),
      clearDraftForKey: () => effects.push(["clear"]),
    },
  }).submit();
  await withCommandSource(async () => ({
    commands: [{ name: "agent-mode", kind: "builtin", title: "Agent", id: "builtin.mode.agent" }],
  }), async () => {
    const staged = Promise.withResolvers();
    context.after(useAppStore.subscribe(state => {
      if (state.pendingSessionModes[session.id] === "agent") staged.resolve();
    }));
    const submission = submit("/agent-mode read notes");
    await staged.promise;
    assert.equal(useAppStore.getState().sessions[0].mode, "ptc");
    await setImmediate();
    assert.deepEqual(effects, [["queue", session.id, "agent", "read notes"], ["clear"]]);
    await submission;
    assert.deepEqual(warnings, []);
    queue.mock.mockImplementation(async () => { throw new Error("queue unavailable"); });
    await submit("/agent-mode keep this");
    assert.equal(queue.mock.callCount(), 2);
    assert.equal(effects.length, 2);
    assert.equal(useAppStore.getState().sessions[0].mode, "ptc");
    await useAppStore.getState().abortSession(session.id);
    await setImmediate();
    assert.deepEqual(effects.slice(2), [["stop", session.id], ["configure", session.id, "agent"]]);
  });
});

for (const pending of [false, true]) {
  const scenario = pending ? "keeps a pending Plan" : "preselects PTC while Agent runs";
  test(`the palette ${scenario} through refresh`, async context => {
    enableModeCommands(context);
    await i18n.init({ lng: "en", resources: { en: { translation: en } } });
    const initial = useAppStore.getState();
    context.after(() => useAppStore.setState(initial));
    const sessionId = `palette-${pending ? "pending" : "running"}`;
    let session = { id: sessionId, mode: pending ? "plan" : "agent", thinkingLevel: "off" };
    const proposal = { id: "review", sessionId, status: "pending" };
    useAppStore.setState({ activeSessionId: sessionId, sessions: [session], isRunning: true,
      runningSessions: { [sessionId]: true }, pendingPlans: pending ? { [sessionId]: proposal } : {} });
    const writes = [];
    context.mock.method(api, "listSessions", async () => ({ sessions: [session] }));
    context.mock.method(api, "listProviders", async () => ({ providers: [] }));
    context.mock.method(api, "getSettings", async () => ({}));
    context.mock.method(api, "getOnboarding", async () => ({}));
    context.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
    context.mock.method(api, "configureSession", async (id, config) => {
      writes.push([id, config.mode]);
      session = { ...session, ...config };
      return { session };
    });
    await runPaletteCommand(pending ? "builtin.mode.agent" : "builtin.mode.plan");
    await useAppStore.getState().refreshSessions();
    await runPaletteCommand("builtin.mode.ptc");
    assert.equal(useAppStore.getState().pendingSessionModes[sessionId], pending ? undefined : "ptc");
    await useAppStore.getState().refreshProviders();
    assert.equal(useAppStore.getState().sessions[0].mode, pending ? "plan" : "agent");
    assert.deepEqual(writes, []);
    useAppStore.getState().handleAgentEvent({ sessionId, ts: 1, event: { type: "agent_end" } });
    await setImmediate();
    assert.deepEqual(writes, pending ? [] : [[sessionId, "ptc"]]);
    assert.equal(useAppStore.getState().sessions[0].mode, pending ? "plan" : "ptc");
    if (pending) assert.deepEqual(useAppStore.getState().pendingPlans[sessionId], proposal);
  });
}

test("standalone /compact clears its submitted draft before the compaction RPC settles", async (t) => {
  const sessionId = "compact-source";
  const initial = useAppStore.getState();
  const originalCompact = api.compact;
  const started = Promise.withResolvers();
  const completion = Promise.withResolvers();
  t.after(() => {
    api.compact = originalCompact;
    useAppStore.setState(initial);
  });
  useWorkspace("/composer-compact");
  useAppStore.setState({ activeSessionId: sessionId, isRunning: false });
  api.compact = (request) => {
    started.resolve(request);
    return completion.promise;
  };

  let text = "/compact ";
  const { submit } = useComposerSubmit({
    value: text,
    draftKey: sessionId,
    activeSessionId: sessionId,
    modelReady: true,
    sendBlocked: false,
    invalidateComposerTransforms() {},
    pasting: false,
    activeFileReferences: [],
    showToast: assert.fail,
    sendPrompt: () => assert.fail("compaction must dispatch locally"),
    draft: {
      ref: { current: null },
      draftRevision: () => 1,
      draftSnapshot: (value) => ({ text: value.trim(), fileReferences: [] }),
      clearDraftForKey: (key, revision, snapshot) => {
        assert.equal(key, sessionId);
        assert.equal(revision, 1);
        assert.equal(snapshot.text, "/compact");
        text = "";
      },
    },
  });

  await withCommandSource(
    async () => ({
      commands: [{ name: "compact", kind: "builtin", title: "Compact", id: "builtin.agent.compact" }],
    }),
    async () => {
      const pending = submit();
      try {
        const request = await Promise.race([started.promise, pending.then(() => undefined)]);
        assert.deepEqual(request, { sessionId });
        assert.equal(useAppStore.getState().isRunning, true);
        assert.equal(text, "");
        text = "Next prompt";
      } finally {
        completion.resolve();
        await pending;
      }
      assert.equal(text, "Next prompt");
    },
  );
});

test("an unreadable command source refuses the submission instead of sending it", async () => {
  useWorkspace("/pi-795-source-unavailable");
  await withCommandSource(
    async () => {
      throw new Error("composer/commands unavailable");
    },
    async () => {
      const resolution = await resolveComposerCommand("compact");
      assert.equal(
        resolution.status,
        "unavailable",
        "a failed source read is not an unknown command",
      );
      assert.equal(resolution.error.message, "composer/commands unavailable");

      const decision = resolveSlashDispatch(parseSlashSubmission("/compact"), resolution);
      assert.equal(decision.action, "blocked");
      assert.equal(decision.error, resolution.error);
    },
  );
});

test("a failed source read keeps every slash submission retriable", async () => {
  useWorkspace("/pi-795-source-retry");
  let attempts = 0;
  await withCommandSource(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("sidecar RPC timeout: composer.commands");
      return {
        commands: [
          { name: "compact", kind: "builtin", title: "Compact", id: "builtin.agent.compact" },
        ],
      };
    },
    async () => {
      // The failed attempt must leave the cache cold, so the retry re-reads.
      assert.equal((await resolveComposerCommand("compact")).status, "unavailable");
      const retried = await resolveComposerCommand("compact");
      assert.equal(retried.status, "resolved");
      assert.equal(retried.command.id, "builtin.agent.compact");
      assert.equal(attempts, 2);
    },
  );
});

test("an unknown alias and a template still travel as prompt text", async () => {
  useWorkspace("/pi-795-unknown");
  await withCommandSource(
    async () => ({
      commands: [
        { name: "skill:review", kind: "skill", title: "Review", skillId: "review" },
        { name: "plan", kind: "template", title: "Plan" },
      ],
    }),
    async () => {
      const skill = await resolveComposerCommand("skill:review");
      assert.equal(skill.status, "resolved");
      assert.equal(skill.command.skillId, "review");
      assert.equal(resolveSlashDispatch(parseSlashSubmission("/skill:review inspect"), skill).action, "prompt");

      const legacy = await resolveComposerCommand("review");
      assert.equal(legacy.status, "unknown");

      const unknown = await resolveComposerCommand("not-a-command");
      assert.equal(unknown.status, "unknown");
      assert.equal(
        resolveSlashDispatch(parseSlashSubmission("/not-a-command hello"), unknown).action,
        "prompt",
      );

      const template = await resolveComposerCommand("plan");
      assert.equal(template.status, "resolved");
      assert.equal(
        resolveSlashDispatch(parseSlashSubmission("/plan a release"), template).action,
        "prompt",
        "a prompt template is text, not a control command",
      );
    },
  );
});

test("a warm source keeps dispatching a builtin through a source blip", async () => {
  useWorkspace("/pi-795-warm");
  let calls = 0;
  await withCommandSource(
    async () => {
      calls += 1;
      return {
        commands: [
          { name: "compact", kind: "builtin", title: "Compact", id: "builtin.agent.compact" },
        ],
      };
    },
    async () => {
      const resolution = await resolveComposerCommand("compact");
      assert.equal(resolution.status, "resolved");
      const decision = resolveSlashDispatch(parseSlashSubmission("/compact now"), resolution);
      assert.equal(decision.action, "dispatch");
      assert.equal(decision.command.id, "builtin.agent.compact");
      assert.equal(decision.body, "now");
      assert.equal(calls, 1, "the first resolution fetches the source");

      await withCommandSource(
        async () => {
          throw new Error("composer/commands unavailable");
        },
        async () => {
          assert.equal((await resolveComposerCommand("compact")).status, "resolved");
          assert.equal(calls, 1, "a warm cache must not re-fetch per submission");
        },
      );
    },
  );
});

test("plain text and a bare slash stay on the prompt path", () => {
  assert.equal(parseSlashSubmission("hello"), null);
  assert.equal(parseSlashSubmission(""), null);
  assert.equal(parseSlashSubmission("/"), null);
  assert.deepEqual(parseSlashSubmission("/compact"), { name: "compact", body: "" });
  assert.deepEqual(parseSlashSubmission("/plan a release  "), {
    name: "plan",
    body: "a release",
  });
  assert.equal(resolveSlashDispatch(null, null).action, "prompt");
});

test("the submit path proves the blocked branch precedes the prompt path", async () => {
  const submit = await read(
    "../src/features/chat/composer/hooks/useComposerSubmit.ts",
  );
  assert.match(
    submit,
    /import \{[\s\S]*?parseSlashSubmission,[\s\S]*?resolveSlashDispatch,[\s\S]*?\} from "\.\.\/slash-dispatch";/,
  );
  assert.match(
    submit,
    /dispatch\.action === "blocked"[\s\S]*?showToast\(t\("chat\.slashCommandSourceUnavailable"\)[\s\S]*?return;[\s\S]*?if \(dispatch\.action === "dispatch"\)/,
  );
  const blocked = submit.indexOf('dispatch.action === "blocked"');
  const promptPath = submit.indexOf("if (!steering && !modelReady)");
  assert.ok(
    blocked > -1 && promptPath > blocked,
    "the refusal must return before the send path is reached",
  );
  assert.doesNotMatch(
    submit,
    /serializedContent\.startsWith\("\/"\)/,
    "slash detection belongs to parseSlashSubmission",
  );
});

test("the shipped locales carry the refusal copy", async () => {
  const [en, zhCN] = await Promise.all([
    read("../../../packages/i18n/src/locales/en/index.ts"),
    read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
  ]);
  assert.match(en, /slashCommandSourceUnavailable:\s*"[^"]+"/);
  assert.match(zhCN, /slashCommandSourceUnavailable:\s*"[^"]+"/);
});

test("a remote session's menu leaves out the local-only visualize skill", async () => {
  const { commandsForSession } = await load("../src/lib/composer-command-source.ts");
  const commands = [
    { name: "compact", kind: "builtin", title: "/compact" },
    { name: "skill:pi-desktop/visualize", kind: "skill", title: "Visualize", skillId: "pi-desktop/visualize" },
    { name: "skill:mine", kind: "skill", title: "Mine", skillId: "mine" },
  ];
  assert.deepEqual(commandsForSession(commands, { remote: false }), commands);
  assert.deepEqual(
    commandsForSession(commands, { remote: true }).map((command) => command.name),
    ["compact", "skill:mine"],
  );
});

for (const text of ["/goal-mode", "/goal-mode Check A"]) {
  test(`${text} does not configure or dispatch after a session switch during command lookup`, async t => {
    const initial = useAppStore.getState();
    t.after(() => useAppStore.setState(initial));
    const initialModes = useModesStore.getState();
    useModesStore.setState({ catalog: { modes: [{ id: "goal", available: true, enabled: true }], diagnostics: [] } });
    t.after(() => useModesStore.setState(initialModes));
    const entered = Promise.withResolvers();
    const source = Promise.withResolvers();
    const a = { id: "mode-a", title: "A", mode: "agent", thinkingLevel: "high" };
    const b = { ...a, id: "mode-b", title: "B" };
    useWorkspace(`/mode-scope-${text.length}`);
    useAppStore.setState({ activeSessionId: a.id, sessions: [a, b] });
    const writes = t.mock.method(api, "configureSession", async (id, config) => ({ session: { id, ...config } }));
    const sends = t.mock.fn(async () => true);
    const clears = t.mock.fn();
    const { submit } = useComposerSubmit({
      value: text, draftKey: a.id, activeSessionId: a.id, modelReady: true,
      sendBlocked: false, invalidateComposerTransforms() {}, pasting: false,
      activeFileReferences: [], showToast: assert.fail, sendPrompt: sends,
      draft: { ref: { current: null }, draftRevision: () => 1,
        draftSnapshot: value => ({ text: value, fileReferences: [] }), clearDraftForKey: clears },
    });
    await withCommandSource(() => { entered.resolve(); return source.promise; }, async () => {
      const pending = submit();
      await entered.promise;
      useAppStore.setState({ activeSessionId: b.id });
      // Returning to the same chat before the read finishes does not re-arm it.
      if (text.includes("Check A")) useAppStore.setState({ activeSessionId: a.id });
      source.resolve({ commands: [{ name: "goal-mode", kind: "builtin", title: "Goal", id: "builtin.mode.goal" }] });
      await pending;
    });
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(sends.mock.callCount(), 0);
    assert.equal(clears.mock.callCount(), 0);
  });
}

for (const result of ["accepted", "switched during write", "rejected"]) {
  test(`/goal-mode with input binds its write and send to one session: ${result}`, async t => {
    const initial = useAppStore.getState();
    const initialModes = useModesStore.getState();
    t.after(() => { useAppStore.setState(initial); useModesStore.setState(initialModes); });
    useModesStore.setState({ catalog: { modes: [{ id: "goal", available: true, enabled: true }], diagnostics: [] } });
    const a = { id: "write-a", title: "A", mode: "agent", thinkingLevel: "high" };
    const b = { ...a, id: "write-b", title: "B" };
    const entered = Promise.withResolvers();
    const confirmed = Promise.withResolvers();
    const writes = t.mock.method(api, "configureSession", (id, fields) => {
      if (fields.mode === "agent") return Promise.resolve({ session: { ...a, ...fields } });
      entered.resolve([id, fields.mode]);
      return confirmed.promise;
    });
    const prompts = t.mock.method(api, "prompt", async () => ({ accepted: true }));
    const clears = t.mock.fn();
    const toasts = t.mock.fn();
    useWorkspace(`/mode-ack-${result}`);
    useAppStore.setState({ activeSessionId: a.id, sessions: [a, b], runningSessions: {}, isRunning: false, rememberModel() {} });
    const { submit } = useComposerSubmit({
      value: "/goal-mode Check A", draftKey: a.id, activeSessionId: a.id, modelReady: true,
      sendBlocked: false, invalidateComposerTransforms() {}, pasting: false,
      activeFileReferences: [], showToast: toasts, sendPrompt: useAppStore.getState().sendPrompt,
      draft: { ref: { current: null }, draftRevision: () => 1,
        draftSnapshot: value => ({ text: value, fileReferences: [] }), clearDraftForKey: clears },
    });
    await withCommandSource(async () => ({ commands: [
      { name: "goal-mode", kind: "builtin", title: "Goal", id: "builtin.mode.goal" },
    ] }), async () => {
      const starting = submit();
      assert.deepEqual(await Promise.race([entered.promise, starting.then(() => null)]), [a.id, "goal"]);
      assert.equal(prompts.mock.callCount(), 0);
      if (result === "switched during write") useAppStore.setState({ activeSessionId: b.id });
      if (result === "rejected") confirmed.reject(new Error("Goal refused"));
      else confirmed.resolve({ session: { ...a, mode: "goal" } });
      await starting;
    });
    assert.equal(writes.mock.callCount(), 1);
    if (result === "accepted") {
      assert.equal(prompts.mock.callCount(), 1);
      const { sessionId, content, startGoal } = prompts.mock.calls[0].arguments[0];
      assert.deepEqual({ sessionId, content, startGoal }, { sessionId: a.id, content: "Check A", startGoal: true });
      assert.equal(clears.mock.callCount(), 1);
    } else {
      assert.equal(prompts.mock.callCount(), 0);
      assert.equal(clears.mock.callCount(), 0);
      assert.equal(toasts.mock.callCount(), result === "rejected" ? 1 : 0);
    }
    assert.equal(useAppStore.getState().sessions.find(row => row.id === b.id).mode, "agent");
  });
}
