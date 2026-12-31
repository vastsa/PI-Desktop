/** Live Voice calls held on a paired owner's device (ADR racp-live-voice). */
import type { RacpAdminAccess } from "@pi-desktop/racp";
import type { LiveCallService } from "../live-voice/call-service";
import type { LiveRemoteCallers } from "../live-voice/remote-callers";
import { wireError } from "./operations";

export type RemoteLiveVoice = {
  callers: Pick<LiveRemoteCallers, "owner" | "attach" | "read" | "take" | "drop">;
  service: Pick<LiveCallService, "status" | "prepare" | "connect" | "setMuted" | "reportMedia" | "reportPlayback" | "reportDelegation" | "reportControlApplied" | "heartbeat" | "end"
    | "resolveWorkSelection" | "stopWorkOperation" | "cancelQueuedWorkOperation">;
};

/** `Omit` that keeps the members of a union apart. */
type WithoutClient<Input> = Input extends unknown ? Omit<Input, "clientId"> : never;

export function createLiveVoiceOperations({ callers, service }: RemoteLiveVoice) {
  type Owner = ReturnType<typeof callers.owner>;
  /** Run as this page of this device; the call checks that it is the page's own. */
  const as = <Input extends { clientId: string }, Result>(run: (owner: Owner, input: WithoutClient<Input>) => Result | Promise<Result>) =>
    async ({ clientId, ...input }: Input, { subject }: { subject: string }): Promise<Result> => {
      try {
        return await run(callers.owner(subject, clientId), input as WithoutClient<Input>);
      } catch (error) {
        return wireError(error);
      }
    };
  const ok = <Input>(run: (owner: Owner, input: Input) => void) => (owner: Owner, input: Input) => { run(owner, input); return { ok: true }; };
  return {
    "voice/liveStatus": () => service.status(),
    "voice/livePrepare": as((owner, input) => {
      callers.attach(owner);
      return service.prepare(owner, input);
    }),
    "voice/liveConnect": as((owner, input) => service.connect(owner, input)),
    "voice/liveReceive": as((owner, { after }) => callers.read(owner, after)),
    "voice/liveSend": as(ok((owner, input) => callers.take(owner, input))),
    "voice/liveSetMuted": as((owner, input) => service.setMuted(owner, input)),
    "voice/liveReportMedia": as((owner, input) => service.reportMedia(owner, input)),
    "voice/liveReportPlayback": as(ok((owner, input) => service.reportPlayback(owner, input))),
    "voice/liveReportDelegation": as((owner, input) => service.reportDelegation(owner, input)),
    "voice/liveReportControlApplied": as(ok((owner, input) => service.reportControlApplied(owner, input))),
    "voice/liveHeartbeat": as((owner, { callId }) => service.heartbeat(owner, callId)),
    "voice/liveEnd": as((owner, input) => service.end(owner, input)),
    "voice/liveWorkResolveSelection": as((owner, input) => service.resolveWorkSelection(owner, input)),
    "voice/liveWorkStopOperation": as((owner, input) => service.stopWorkOperation(owner, input)),
    "voice/liveWorkCancelQueuedOperation": as((owner, input) => service.cancelQueuedWorkOperation(owner, input)),
  } satisfies RacpAdminAccess;
}
