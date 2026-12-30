/** The shipped call service and audio bridge for paired devices, over a voice service that repeats what it hears. */
import { register } from "node:module";

register(new URL("./ts-import-hooks.mjs", import.meta.url));
const { LiveCallService } = await import("../../electron/main/live-voice/call-service.ts");
const { LiveRemoteCallers } = await import("../../electron/main/live-voice/remote-callers.ts");
const { createLivePcmBridge } = await import("../../electron/main/live-voice/audio-port.ts");

export const binding = { id: "echo", adapterId: "openai-realtime", providerId: "voice-service", modelId: "echo-1", voice: "alloy", wireProfile: "realtime-ga" };

export function remoteLiveVoice() {
  const provider = { id: "voice-service", name: "Echo", vendorKey: "custom", enabled: true, authKind: "api_key", hasSecret: true, baseUrl: "https://voice.example/v1", models: [] };
  const callers = new LiveRemoteCallers();
  const state = { heard: 0, closed: [], microphones: 0, targets: [] };
  const service = new LiveCallService({
    loadSettings: async () => ({ liveVoice: { enabled: true, selectedBindingId: binding.id, bindings: [binding] } }),
    authResolver: { provider: async () => ({ provider }), resolve: async () => ({ provider, auth: { kind: "api-key", apiKey: "voice-secret", baseUrl: provider.baseUrl } }) },
    resolveWorkBinding: async ({ workSessionId, contextEnabled }) => { state.targets.push([workSessionId, contextEnabled]); return { workSessionId, workBindingRevision: 1, label: "Alpha / Fix login", contextEnabled }; },
    createAdapter: ({ onEvent }) => ({
      adapterId: "openai-realtime", mediaKind: "pcm", connect: async () => ({}),
      sendInputPcm(bytes) {
        const first = state.heard === 0;
        state.heard += bytes.length;
        onEvent({ kind: "audio", bytes: Uint8Array.from(bytes), responseId: "r", itemId: "i", contentIndex: 0 });
        if (first) onEvent({ kind: "transcript", id: "t", role: "assistant", text: "I hear you", final: true });
      },
      close: async (reason) => { state.closed.push(reason); },
    }),
    createPcmBridge: ({ owner, ...input }) => createLivePcmBridge({ ...input, remote: true, openPort: (nonce, receive) => callers.openPort(owner, input.callId, nonce, receive) }),
    sendView: (owner, view) => callers.view(owner, view),
    sendControl: (owner, event) => callers.control(owner, event),
    sendTranscript: (owner, event) => callers.transcript(owner, event),
    ownerAlive: (owner) => callers.alive(owner),
    acquireMicrophone: () => { state.microphones += 1; return () => undefined; },
  });
  callers.onGone = (owner) => void service.endForLifecycle("renderer-gone", owner, true);
  return { callers, service, state };
}
