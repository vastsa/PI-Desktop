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
const { subscribeComposerTaskChipRequest } = await load(
  "../src/features/chat/composer/task-chip-intent.ts",
);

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

test("base mode aliases are no longer builtin commands and /plan + /goal dispatch as tasks", async context => {
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const initial = useAppStore.getState();
  context.after(() => useAppStore.setState(initial));
  const session = { id: "task-cmd-session", mode: "agent", thinkingLevel: "off" };
  useWorkspace("/composer-tasks");
  useAppStore.setState({ activeSessionId: session.id, sessions: [session], runningSessions: {}, isRunning: false });
  const effects = [];
  const submit = value => useComposerSubmit({
    value, draftKey: session.id, activeSessionId: session.id, modelReady: true,
    sendBlocked: false, invalidateComposerTransforms() {}, activeFileReferences: [],
    t: key => key,
    onActivateTaskChip: (kind) => effects.push(["chip", kind]),
    showToast: message => effects.push(["toast", message]),
    sendPrompt: async (body, snapshot) => {
      effects.push(["send", body, snapshot.fileReferences.map((r) => `${r.kind}:${r.path}`)]);
      return true;
    },
    draft: {
      ref: { current: null }, draftRevision: () => 1,
      draftSnapshot: text => ({ text, fileReferences: [] }),
      clearDraftForKey: () => effects.push(["clear"]),
    },
  }).submit();
  await withCommandSource(async () => ({
    commands: [
      { name: "plan", kind: "builtin", title: "Plan", id: "builtin.task.plan" },
      { name: "goal", kind: "builtin", title: "Goal", id: "builtin.task.goal" },
    ],
  }), async () => {
    assert.equal((await resolveComposerCommand("agent-mode")).status, "unknown");
    assert.equal((await resolveComposerCommand("ptc-mode")).status, "unknown");
    assert.equal((await resolveComposerCommand("plan-mode")).status, "unknown");
    assert.equal((await resolveComposerCommand("goal-mode")).status, "unknown");
    assert.equal((await resolveComposerCommand("plan")).status, "resolved");
    assert.equal((await resolveComposerCommand("goal")).status, "resolved");

    await submit("/plan");
    await submit("/goal ship release");
    assert.deepEqual(effects, [
      ["chip", "plan"],
      ["send", "ship release", ["task:goal"]],
      ["clear"],
    ]);
  });
});

test("the palette rejects task commands while running and pins the leading chip without changing base mode", async context => {
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const initial = useAppStore.getState();
  context.after(() => useAppStore.setState(initial));
  const sessionId = "palette-task-running";
  const session = { id: sessionId, mode: "agent", thinkingLevel: "off" };
  useAppStore.setState({
    activeSessionId: sessionId,
    sessions: [session],
    isRunning: true,
    runningSessions: { [sessionId]: true },
    pendingPlans: {},
  });
  const writes = [];
  context.mock.method(api, "listSessions", async () => ({ sessions: [session] }));
  context.mock.method(api, "listProviders", async () => ({ providers: [] }));
  context.mock.method(api, "getSettings", async () => ({}));
  context.mock.method(api, "getOnboarding", async () => ({}));
  context.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  context.mock.method(api, "configureSession", async (id, config) => {
    writes.push([id, config.mode]);
    return { session: { ...session, ...config } };
  });

  // A running session cannot start or stage another exclusive task.
  await assert.rejects(runPaletteCommand("builtin.task.plan"), {
    message: en.experts.taskSlotBusyHint,
  });
  await assert.rejects(runPaletteCommand("builtin.task.goal"), {
    message: en.experts.taskSlotBusyHint,
  });

  // Once idle, the palette pins the leading task chip instead of mutating
  // the session's orthogonal Base Mode.
  useAppStore.setState({ isRunning: false, runningSessions: {} });
  subscribeComposerTaskChipRequest(() => undefined)();
  const requests = [];
  const unsubscribe = subscribeComposerTaskChipRequest((kind) => requests.push(kind));
  try {
    await runPaletteCommand("builtin.task.plan");
    await runPaletteCommand("builtin.task.goal");
  } finally {
    unsubscribe();
  }
  assert.deepEqual(requests, ["plan", "goal"]);
  assert.deepEqual(writes, []);
  assert.equal(useAppStore.getState().sessions[0].mode, "agent");

  // A Plan Task Slot still blocks Goal.
  useAppStore.setState({
    sessions: [{ ...session, task: { kind: "plan", phase: "writing" } }],
  });
  await assert.rejects(runPaletteCommand("builtin.task.goal"), {
    errorCode: "TASK_SLOT_OCCUPIED",
  });
});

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
        completion.resolve({ accepted: true });
        await pending;
      }
      assert.equal(text, "Next prompt");
    },
  );
});

for (const outcome of ["success", "edited", "failed", "timeout", "checkpoint rejected", "switched", "send rejected"]) {
  test(`/compact with a prompt waits for the checkpoint and handles ${outcome}`, async (t) => {
    const sessionId = "compact-source";
    const initial = useAppStore.getState();
    const originalCompact = api.compact;
    const started = Promise.withResolvers();
    const completion = Promise.withResolvers();
    t.after(() => {
      api.compact = originalCompact;
      useAppStore.setState(initial);
    });
    useWorkspace(`/composer-compact-follow-up/${outcome}`);
    useAppStore.setState({ activeSessionId: sessionId, isRunning: false });
    api.compact = (request) => {
      started.resolve(request);
      return completion.promise;
    };

    const prompt = "Continue the remaining validation checks";
    const combined = outcome === "success" ? `/compact ${prompt}` : `/compact\n${prompt}`;
    let text = combined;
    const sent = [];
    const history = [];
    const { submit } = useComposerSubmit({
      value: combined,
      draftKey: sessionId,
      activeSessionId: sessionId,
      modelReady: true,
      sendBlocked: false,
      invalidateComposerTransforms() {},
      pasting: false,
      activeFileReferences: [],
      showToast: assert.fail,
      recordHistory: (snapshot, session) => history.push({ snapshot, session }),
      sendPrompt: async (content, draft, target) => {
        sent.push({ content, draft, target });
        return outcome !== "send rejected";
      },
      draft: {
        ref: { current: null },
        draftRevision: () => 1,
        draftSnapshot: (value) => ({ text: value.trim(), fileReferences: [] }),
        clearDraftForKey: (key, revision, snapshot) => {
          assert.equal(key, sessionId);
          assert.equal(revision, 1);
          assert.equal(snapshot.text, combined);
          if (text === snapshot.text) text = "";
        },
        restoreDraftForKey: (_key, snapshot) => { text = snapshot.text; },
      },
    });

    await withCommandSource(
      async () => ({
        commands: [{ name: "compact", kind: "builtin", title: "Compact", id: "builtin.agent.compact" }],
      }),
      async () => {
        const pending = submit();
        const request = await Promise.race([started.promise, pending.then(() => undefined)]);
        try {
          assert.deepEqual(request, { sessionId });
          assert.deepEqual(sent, []);
          assert.deepEqual(history, [], "history cannot record before the checkpoint");
          assert.equal(text, combined);
          if (outcome === "edited") text = "New draft";
          if (outcome === "switched") useAppStore.setState({ activeSessionId: "other" });
        } finally {
          if (outcome === "failed" && request) {
            completion.reject(Object.assign(new Error("No checkpoint"), { code: "CONTEXT_COMPACTION_FAILED" }));
          } else if (outcome === "timeout") {
            completion.reject(new Error("sidecar RPC timeout: agent.compact"));
          } else {
            completion.resolve({ accepted: outcome !== "checkpoint rejected" });
          }
          await pending;
        }
      },
    );

    const sendsFollowUp = !["failed", "timeout", "checkpoint rejected", "switched"].includes(outcome);
    assert.deepEqual(sent, sendsFollowUp
      ? [{ content: prompt, draft: { text: prompt, fileReferences: [] }, target: sessionId }]
      : []);
    assert.deepEqual(history, sendsFollowUp && outcome !== "send rejected"
      ? [{ snapshot: { text: combined, fileReferences: [] }, session: sessionId }]
      : [], "only an accepted follow-up records the original command once");
    assert.equal(text, outcome === "success" ? "" : (outcome === "edited" ? "New draft" : combined));
  });
}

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
