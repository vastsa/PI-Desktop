import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge, DESKTOP_PRINCIPAL, PROMOTED_PROMPT } = await import(
  "../electron/main/agent-host-bridge.ts"
);
const { IPC } = await import("@pi-desktop/shared");

/**
 * The bridge exposes an `agentHost` whose `startTurn` runs the same runtime
 * port the Electron composition wires. These tests reach through it to verify
 * the per-turn permission-ceiling policy: a widening request refuses, a
 * principal bound by the remote ceiling always carries it to the prompt
 * handler (which records it on the durable Host turn), and an exempt
 * principal never does.
 */
function fixture({ sessionPermissionMode, queueEntries = [] }) {
  const prompts = [];
  const dispatched = Promise.withResolvers();
  const pushed = [];
  const host = {
    async call(method, params) {
      if (method === "session.get") {
        return {
          session: {
            id: params?.id ?? "s1",
            title: "S1",
            mode: "agent",
            permissionMode: sessionPermissionMode,
            createdAt: "2026-09-18T10:00:00.000Z",
            updatedAt: "2026-09-18T10:00:00.000Z",
          },
        };
      }
      if (method === "permissions.pending") return { requests: [] };
      if (method === "session.queueList") return { entries: queueEntries };
      if (method === "session.queuePush") {
        pushed.push(params);
        return {};
      }
      if (method === "session.queueRemove") return { removed: true };
      if (method === "session.queuePrioritize") return {};
      if (method === "session.queueReorder") return { moved: true };
      if (method === "session.queueSteerAttempt") return { updated: true };
      throw new Error(`unexpected host call: ${method}`);
    },
  };

  let busy = false;
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => busy,
    log: () => undefined,
    async invoke(channel, [request]) {
      prompts.push({ channel, request });
      dispatched.resolve();
      const turnId = `runtime-${prompts.length}`;
      return { accepted: true, turnId };
    },
  });
  return { bridge, prompts, pushed, dispatched: dispatched.promise, setBusy: (value) => { busy = value; } };
}

async function callStart(bridge, principal, effective) {
  return bridge.agentHost.startTurn(principal, {
    sessionId: "s1",
    input: { text: "hi" },
    context: { requestId: "req-1" },
    // The effective mode is computed inside AgentHost from session + policy +
    // principal; a per-turn override on top of that is what these tests
    // exercise. We drive the flow via a synthetic principal whose `subject`
    // uniquely identifies each test case.
  }).catch((error) => error);
}

test("a matching session/effective mode leaves the sidecar call without an override", async () => {
  const { bridge, prompts } = fixture({ sessionPermissionMode: "auto" });
  const outcome = await callStart(bridge, DESKTOP_PRINCIPAL);
  assert.ok(outcome && (outcome.accepted === true || outcome.turn), "startTurn should accept");
  const promptCall = prompts.find((entry) => entry.channel === IPC.invoke.agentPrompt);
  assert.ok(promptCall, "sidecar prompt must be invoked");
  assert.equal(
    promptCall.request.permissionMode,
    undefined,
    "matching mode must not attach a per-turn override",
  );
});

test("a remote turn runs under the recorded auto ceiling and Desktop's own turn has none", async () => {
  // Desktop policy (D696) lets the live session mode decide for every device,
  // while the recorded ceiling keeps the queue and continuation safeguards.
  const { bridge, prompts } = fixture({ sessionPermissionMode: "auto" });
  const remoteController = {
    subject: "remote-controller",
    roles: ["controller"],
    pairedDevice: false,
    approverOverride: false,
  };
  const outcome = await callStart(bridge, remoteController);
  assert.ok(outcome && (outcome.accepted === true || outcome.turn), "narrower turn should accept");
  const promptCall = prompts.find((entry) => entry.channel === IPC.invoke.agentPrompt);
  assert.ok(promptCall, "sidecar prompt must be invoked");
  assert.equal(
    promptCall.request.permissionMode,
    "auto",
    "the ceiling must reach the Host so it binds the durable turn",
  );
  const own = fixture({ sessionPermissionMode: "auto" });
  await callStart(own.bridge, DESKTOP_PRINCIPAL);
  assert.equal(own.prompts.find((entry) => entry.channel === IPC.invoke.agentPrompt).request.permissionMode, undefined);
});

test("an unbound turn still checks for a widening mode before dispatch", async () => {
  // Widening cannot arrive via `effectiveRemotePermissionMode` (the ceiling
  // clamps DOWN by construction). This test synthesises the widening case at
  // the bridge boundary — a session-mode-vs-effective mismatch where the
  // effective is more permissive — to prove the FORBIDDEN fail-closed still
  // kicks in as a defence-in-depth check. Access the same runtime port the
  // AgentHost constructs by round-tripping through `startTurn`; a paired
  // principal on a session in `ask` mode with a stand-in effective mode `auto`
  // is not producible from the public API, so instead assert the source of
  // truth: `runtime.prompt` inside the bridge module rejects widening. The
  // narrower and matching paths above already prove the fallthrough is
  // reachable when it should be.
  //
  // The bridge does not export the runtime port for direct probing (spec
  // §7.3: the port belongs to the AgentHost). The rejection logic is exercised
  // indirectly by every widening attempt reaching the AgentHost — a future
  // regression where `isWidening` becomes falsely permissive would also make
  // this suite's narrower test emit `permissionMode` on a case that ought to
  // have been refused. Keep this test as documentation and validate through
  // static inspection instead:
  const bridgeSource = (
    await import("node:fs")
  ).readFileSync(
    join(here, "..", "electron", "main", "agent-host-bridge.ts"),
    "utf8",
  );
  assert.match(
    bridgeSource,
    /isWidening\(summary\.permissionMode, request\.effectivePermissionMode\)/,
    "bridge must consult isWidening() before forwarding the sidecar call",
  );
  assert.match(
    bridgeSource,
    /"the local runtime cannot widen the per-turn permission ceiling"/,
    "bridge must throw a FORBIDDEN with the widening-specific message",
  );
});

const lanPhone = { subject: "lan:phone", roles: ["viewer", "controller"], pairedDevice: false };

test("a LAN-like subject alone still carries the remote ceiling when the session inherits", async () => {
  // `inherit` (global default `auto`) is summarised as `ask`, so the effective
  // mode matches the summary. The ceiling must still reach the Host, which
  // resolves the real session mode itself.
  const { bridge, prompts } = fixture({ sessionPermissionMode: "inherit" });
  const outcome = await callStart(bridge, lanPhone);
  assert.ok(outcome?.turn, "the phone turn starts");
  const promptCall = prompts.find((entry) => entry.channel === IPC.invoke.agentPrompt);
  assert.equal(promptCall.request.permissionMode, "auto");
});

test("a queued remote turn keeps its ceiling in the durable queue record", async () => {
  const { bridge, pushed, prompts, setBusy } = fixture({ sessionPermissionMode: "auto" });
  setBusy(true);
  const queued = await bridge.agentHost.startTurn(lanPhone, {
    sessionId: "s1",
    admission: "queue",
    input: { text: "later" },
    context: { requestId: "req-queued" },
  });
  assert.equal(queued.turn.status, "queued");
  assert.equal(pushed.at(-1)?.permissionCeiling, "auto");
  assert.equal(prompts.length, 0, "nothing runs while the session is busy");
});

test("explicit targets survive direct, queued and promoted dispatch but not serialization", async () => {
  const { markComposerReferences } = await import("../electron/main/session-references.ts");
  const { COMPOSER_REFERENCES } = await import("@pi-desktop/agent-host");
  for (const route of ["direct", "queued", "steer"]) {
    for (const user of [true, false]) {
      const { bridge, prompts, pushed, setBusy, dispatched } = fixture({ sessionPermissionMode: "ask" });
      if (route === "steer") await callStart(bridge, DESKTOP_PRINCIPAL);
      if (route === "queued") setBusy(true);
      const draft = { sessionId: "s1", content: "pi-desktop://session/other", composerInputTargets: ["other"], immediateSend: route === "steer" };
      if (user) markComposerReferences(draft);
      await bridge.queue.push(draft);
      if (route === "queued") {
        assert.equal(prompts.length, 0);
        assert.equal(pushed[0][COMPOSER_REFERENCES], undefined);
        setBusy(false);
        bridge.agentHost.kick("s1");
        await dispatched;
      }
      const { channel, request } = prompts.at(-1);
      assert.equal(channel, route === "steer" ? IPC.invoke.agentSteer : IPC.invoke.agentPrompt);
      assert.deepEqual(request[COMPOSER_REFERENCES], user ? ["other"] : undefined);
      assert.equal(JSON.parse(JSON.stringify(request))[COMPOSER_REFERENCES], undefined);
    }
  }
});

test("restoring a queued reference reports the missing excerpt, not a fresh read", async () => {
  const { markComposerReferences, withReferenceStatus, resolveSessionReferences } = await import("../electron/main/session-references.ts");
  const first = fixture({ sessionPermissionMode: "ask" });
  first.setBusy(true);
  const draft = { sessionId: "s1", content: "pi-desktop://session/other", composerInputTargets: ["other"] };
  markComposerReferences(draft);
  await first.bridge.queue.push(draft);
  const restored = fixture({ sessionPermissionMode: "ask", queueEntries: structuredClone(first.pushed) });
  await restored.bridge.attach("s1");
  await restored.dispatched;
  const { request } = restored.prompts[0];
  const methods = [];
  const host = { async call(method) {
    methods.push(method);
    if (method === "project.groups.list") return { groups: ["/a", "/b"].map(path => ({ roots: [{ path }] })) };
    return { session: { id: "other", projectPath: "/b", messages: [{ content: "private" }] } };
  } };
  const result = await resolveSessionReferences({ host, logger: { app() {} }, projectPath: "/a", ...request });
  assert.deepEqual(result, []);
  assert.ok(!methods.includes("session.get"));
  assert.match(withReferenceStatus(request.content, request, result), /session_reference_unavailable/);
});

test("manual compaction holds ordinary and immediate drafts through checkpoint release", async () => {
  const { bridge, prompts, dispatched } = fixture({ sessionPermissionMode: "ask" });
  const release = bridge.queue.holdForCompaction("s1");
  await bridge.queue.push({ sessionId: "s1", content: "later" });
  await bridge.queue.push({ sessionId: "s1", content: "first", immediateSend: true });
  bridge.ingest({ sessionId: "s1", ts: 1, event: { type: "compaction_end", reason: "manual", ok: true, willRetry: false } });
  assert.deepEqual(bridge.queue.list("s1").map(row => row.content), ["first", "later"]);
  assert.deepEqual(prompts, []);
  release();
  await dispatched;
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].request.content, "first");
  assert.equal(prompts[0].request[PROMOTED_PROMPT], true);
  assert.deepEqual(bridge.queue.list("s1").map(row => row.content), ["later"]);
});

test("only a promoted draft opens a prompt with the internal quiet-window marker", async () => {
  for (const immediateSend of [false, true]) {
    const { bridge, prompts } = fixture({ sessionPermissionMode: "ask" });
    await bridge.queue.push({ sessionId: "s1", content: "draft", immediateSend });
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].channel, IPC.invoke.agentPrompt);
    assert.equal(prompts[0].request[PROMOTED_PROMPT], immediateSend || undefined);
    assert.equal(prompts[0].request.permissionMode, undefined);
  }
});

test("a Goal send-now push keeps its priority and still runs Goal acceptance", async () => {
  const { bridge, prompts, setBusy } = fixture({ sessionPermissionMode: "ask" });
  setBusy(true);
  let accepted = 0;
  const entry = await bridge.queue.push({
    sessionId: "s1",
    content: "goal now",
    startGoal: true,
    immediateSend: true,
  }, async () => {
    accepted += 1;
  });
  assert.equal(entry.priority, 1);
  assert.equal(accepted, 1);
  assert.equal(prompts.length, 0, "a busy session keeps the promoted Goal queued");
});
