/** Live Voice calls held on a paired device (ADR racp-live-voice), over the real connection. */
import assert from "node:assert/strict";
import test from "node:test";
import { RACP_OPERATIONS } from "@pi-desktop/shared";
import { webui } from "./helpers/lan-webui-fixture.mjs";
import { binding, remoteLiveVoice } from "./helpers/remote-live-voice.mjs";

const REQUEST = "3d7d68a1-6283-4cfb-a40e-2dd1a74fd19f";

async function begin(t) {
  const liveVoice = remoteLiveVoice();
  const { pair, server } = await webui(t, { liveVoice });
  const { id, connect } = await pair("Phone");
  const phone = await connect();
  const clientId = "page-1";
  const seen = [];
  let after = 0;
  /** Read until an event matches. */
  const until = async (match) => {
    while (true) {
      const found = seen.find(match);
      if (found) return found;
      const { events, next } = await phone.call("voice/liveReceive", { clientId, after });
      after = next;
      seen.push(...events);
    }
  };
  const { settingsRevision } = await phone.call("voice/liveStatus", {});
  const prepare = (more = {}) => phone.call("voice/livePrepare", { clientId, requestId: REQUEST, bindingId: binding.id, expectedSettingsRevision: settingsRevision, initialMuted: true, workTarget: { workSessionId: "s-a1" }, ...more });
  let batch = 0;
  const send = (callId, ...messages) => phone.call("voice/liveSend", { clientId, callId, batch: ++batch, messages });
  const connected = async () => {
    const call = await prepare();
    const { nonce } = await until(({ kind }) => kind === "port");
    assert.equal(nonce, call.portNonce);
    await send(call.callId, { kind: "hello", nonce });
    await phone.call("voice/liveReportMedia", { clientId, callId: call.callId, kind: "microphone-active", active: true });
    await phone.call("voice/liveConnect", { clientId, callId: call.callId });
    await phone.call("voice/liveReportMedia", { clientId, callId: call.callId, kind: "phase", phase: "connected" });
    return call;
  };
  return { ...liveVoice, pair, server, id, phone, clientId, seen, until, prepare, send, connected, repeat: (callId, messages) => phone.call("voice/liveSend", { clientId, callId, batch, messages }) };
}

test("a phone talks and hears the answer, without the computer's microphone", { timeout: 15_000 }, async (t) => {
  const { phone, clientId, state, service, until, send, repeat, connected } = await begin(t);
  const { callId } = await connected();
  assert.equal(service.isRemoteCall(), true, "locking the computer leaves the call alone");
  assert.equal(state.microphones, 0);
  assert.deepEqual(state.targets, [["s-a1", false]], "the conversation's text is not shared unasked");

  const unmuting = phone.call("voice/liveSetMuted", { clientId, callId, muted: false, captureEpoch: 1 });
  await until(({ message }) => message?.kind === "set-gate");
  await send(callId, { kind: "gate-applied", muted: false, captureEpoch: 1 });
  assert.equal((await unmuting).muted, false);

  const speech = [{ kind: "input-pcm", sequence: 1, captureEpoch: 1, pcm16: Buffer.alloc(960, 7).toString("base64") }];
  await send(callId, ...speech);
  await repeat(callId, speech);
  assert.equal(state.heard, 960, "a repeated batch is heard once");
  const answer = await until(({ message }) => message?.kind === "output-pcm");
  assert.deepEqual(Buffer.from(answer.message.pcm16, "base64"), Buffer.alloc(960, 7));
  assert.equal((await until(({ kind }) => kind === "transcript")).transcript.segment.text, "I hear you");

  const ending = phone.call("voice/liveEnd", { clientId, callId, reason: "user-ended" });
  await until(({ control }) => control?.kind === "release-media");
  await send(callId, { kind: "released" });
  await ending;
  assert.equal((await until(({ view }) => view?.phase === "ended")).view.mediaRelease, "confirmed");
  assert.deepEqual(state.closed, ["user-ended"]);
});

test("a call answers only the page that started it, and only owners may call", { timeout: 15_000 }, async (t) => {
  const { phone, clientId, pair, prepare, connected, seen } = await begin(t);
  const { callId } = await connected();
  const other = await (await pair("Other")).connect();
  for (const [device, client] of [[phone, "page-2"], [other, clientId]]) {
    await assert.rejects(device.call("voice/liveEnd", { clientId: client, callId, reason: "user-ended" }), { code: "LIVE_INVALID_OWNER" });
    await assert.rejects(device.call("voice/liveSend", { clientId: client, callId, batch: 1, messages: [{ kind: "released" }] }), { code: "LIVE_STALE_CALL" });
  }
  await assert.rejects(prepare({ requestId: "00000000-0000-4000-8000-000000000001" }), { code: "LIVE_ALREADY_ACTIVE" });
  assert.doesNotMatch(JSON.stringify([seen, await other.call("voice/liveStatus", {})]), /voice-secret/);
  const names = Object.keys(RACP_OPERATIONS).filter((name) => name.startsWith("voice/live"));
  assert.equal(names.length, 15);
  assert.ok(names.every((name) => RACP_OPERATIONS[name].role === "owner"));
});

test("removing the phone ends its call at once", { timeout: 15_000 }, async (t) => {
  const { service, server, id, connected, state, callers, clientId } = await begin(t);
  await connected();
  assert.equal(server.revoke(id), true);
  while (service.hasActiveCall()) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(state.closed, ["renderer-gone"]);
  assert.equal(callers.alive(callers.owner(`lan:${id}`, clientId)), false, "its last words do not bring it back");
});
