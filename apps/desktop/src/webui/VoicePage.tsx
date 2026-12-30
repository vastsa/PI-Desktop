/** A Live Voice call from a browser: this device's microphone and speaker, the computer's account and work. */
import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox } from "../components/ui";
import { IconMic, IconMicOff, IconPhoneOff, IconPlay, IconVolume, IconWaveform } from "../components/icons";
import { LiveWorkOperations } from "../features/voice/live/LiveWorkOperations";
import { getLiveCallController } from "../features/voice/live/live-call-controller";
import { liveVoiceApi } from "../features/voice/live/live-voice-api";
import { liveReadinessMessage, liveVoiceIssue, liveVoiceMode, selectedLiveBinding } from "../features/voice/live/live-voice-presentation";
import "../styles/voice.css";

const conversation = (sessionId: string) => `/#/s/${encodeURIComponent(sessionId)}`;

export function VoicePage({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const controller = getLiveCallController();
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [shareContext, setShareContext] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => { void controller.refreshStatus(); }, [controller]);

  const { call, status, transcripts } = snapshot;
  const mode = liveVoiceMode(snapshot);
  const issue = liveVoiceIssue(snapshot);
  // Browsers offer the microphone only to encrypted pages.
  const blocked = !window.isSecureContext ? "lan:web.voiceNeedsHttps" : status ? liveReadinessMessage(status) : null;
  const phase = mode === "stopping" ? "phase.closing" : mode === "connecting" ? "phase.connecting" : mode === "reconnecting" ? "phase.reconnecting"
    : call?.muted ? "muted" : call?.userSpeaking ? "userSpeaking" : call?.assistantSpeaking ? "assistantSpeaking" : "phase.connected";
  const target = call?.workBinding?.workSessionId;
  /** The controller reports what went wrong through its snapshot. */
  const run = (work: () => Promise<void>) => () => void work().catch(() => undefined);

  return (
    <main className="webui-voice" data-state={mode}>
      <p className="webui-voice-status" role="status">
        <IconWaveform size={20} aria-hidden="true" />
        {mode === "idle" ? selectedLiveBinding(status)?.providerLabel ?? t("liveVoice.title") : t(`liveVoice.${phase}`)}
      </p>
      {mode === "idle" && blocked ? <p className="webui-voice-note">{t(blocked)}</p> : null}
      {issue ? <p className="webui-voice-note" role={issue.warning ? "status" : "alert"}>{t(issue.message)} <code>{issue.code}</code></p> : null}
      {mode === "idle" ? (
        <>
          {sessionId ? <Checkbox checked={shareContext} label={t("liveVoice.shareContext")} onChange={(event) => setShareContext(event.currentTarget.checked)} /> : null}
          <Button variant="primary" className="webui-voice-start" disabled={Boolean(blocked) || !status}
            onClick={run(() => controller.start({ ...(sessionId ? { workTarget: { workSessionId: sessionId } } : {}), shareSelectedSessionContext: shareContext }))}>
            <IconPlay size={16} aria-hidden="true" />{t("liveVoice.start")}
          </Button>
        </>
      ) : (
        <div className="webui-voice-actions">
          {mode === "connected" ? (
            <Button variant="secondary" aria-pressed={call?.muted ?? true} onClick={run(() => controller.toggleMute())}>
              {call?.muted === false ? <IconMic size={18} aria-hidden="true" /> : <IconMicOff size={18} aria-hidden="true" />}
              {t(call?.muted === false ? "liveVoice.mute" : "liveVoice.unmute")}
            </Button>
          ) : null}
          {call?.playbackBlocked ? <Button variant="secondary" onClick={run(() => controller.resumePlayback())}><IconVolume size={18} aria-hidden="true" />{t("liveVoice.resumePlayback")}</Button> : null}
          <Button variant="primary" disabled={mode === "stopping"} onClick={run(() => (snapshot.starting ? controller.cancelStart() : controller.end()))}>
            <IconPhoneOff size={18} aria-hidden="true" />{t(snapshot.starting ? "common.cancel" : "liveVoice.end")}
          </Button>
        </div>
      )}
      {target ? <a className="webui-voice-target" href={conversation(target)}>{t("liveVoice.boundWorkSession", { label: call?.workBinding?.label || t("liveVoice.untitledWorkSession") })}</a> : null}
      {call ? (
        <LiveWorkOperations callId={call.callId} currentSessionId={target} operations={call.workOperations ?? []} t={t} busyOperationId={busy} setBusyOperationId={setBusy} setMessage={setMessage}
          onOpenSelection={async (callId, selectionRef) => {
            const found = await liveVoiceApi.resolveWorkSelection({ callId, selectionRef });
            if (found.kind !== "session") throw new Error("The selected item is not a session");
            window.open(conversation(found.sessionId), "_blank", "noopener");
          }}
          onCreateSession={async () => { throw new Error("Create the conversation from the conversation list"); }} />
      ) : null}
      {message ? <p className="webui-voice-note" role="status">{message}</p> : null}
      {transcripts.length ? (
        <div className="webui-voice-transcript" aria-live="polite" aria-label={t("liveVoice.transcript")}>
          {transcripts.map((segment) => <p key={`${segment.role}:${segment.id}`} data-role={segment.role}>{segment.text}</p>)}
        </div>
      ) : null}
    </main>
  );
}
