/** Experts, Plan and Goal, staged modes, extensions, speech and controlled machines for paired devices. */
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC, type SpeechSynthesizeResult } from "@pi-desktop/shared";
import type { HostUploads } from "./admin";
import type { LocalSessions } from "./conversations";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;
type InSession = { sessionId: string };

export function createAgentWorkOperations({ invoke, uploads, sessions: { local }, projectPath }: {
  invoke: Invoke; uploads: HostUploads; sessions: LocalSessions; projectPath(projectId: string): Promise<string>;
}) {
  const ok = async (work: Promise<unknown>) => { await work; return { ok: true }; };
  return {
    "expert/list": async ({ projectId }) => invoke(IPC.invoke.expertsList, { projectPath: projectId === undefined ? null : await projectPath(projectId) }),
    "expert/pendingConfirmations": local(({ sessionId }: InSession) => invoke(IPC.invoke.expertsPendingConfirmations, sessionId)),
    "mode/read": ({ id }) => invoke(IPC.invoke.modesRead, id),
    "mode/skills": ({ id }) => invoke(IPC.invoke.modesSkills, id),
    "mode/runGet": local(({ sessionId }: InSession) => invoke(IPC.invoke.modesRunGet, sessionId)),
    "expert/resolve": local((input) => invoke(IPC.invoke.expertsResolve, input)),
    "expert/confirmResolve": local((input) => invoke(IPC.invoke.expertsConfirmResolve, input)),
    "task/enterPlan": local((input) => invoke(IPC.invoke.taskEnterPlan, input)),
    "task/exitPlan": local((input) => invoke(IPC.invoke.taskExitPlan, input)),
    "task/startGoal": local((input) => invoke(IPC.invoke.taskStartGoal, input)),
    "mode/runControl": local((input) => invoke(IPC.invoke.modesRunControl, input)),
    "mode/runUpdate": local((input) => invoke(IPC.invoke.modesRunUpdate, input)),
    "mode/runResolve": local((input) => invoke(IPC.invoke.modesRunResolve, input)),
    "extension/commandRun": local((input) => invoke(IPC.invoke.extensionsCommandRun, input)),
    "session/retractPendingPrompt": local((input) => invoke(IPC.invoke.sessionRetractPendingPrompt, input)),
    "mode/validate": (input) => invoke(IPC.invoke.modesValidate, input),
    "extension/uiRespond": (input) => invoke(IPC.invoke.extensionsUiRespond, input),
    "remoteHost/projects": (input) => invoke(IPC.invoke.remoteHostProjects, input),
    "remoteHost/browseProjects": (input) => invoke(IPC.invoke.remoteHostBrowseProjects, input),
    "remoteHost/registerProject": (input) => invoke(IPC.invoke.remoteHostRegisterProject, input),
    "remoteHost/sessions": (input) => invoke(IPC.invoke.remoteHostSessions, input),
    "remoteHost/createSession": (input) => invoke(IPC.invoke.remoteHostCreateSession, input),
    "remoteHost/syncProviders": (input) => invoke(IPC.invoke.remoteHostSyncProviders, input),
    "projectGroup/createRemote": (input) => invoke(IPC.invoke.projectGroupCreateRemote, input),
    "mode/catalog": () => invoke(IPC.invoke.modesCatalog),
    "session/collaborationList": () => invoke(IPC.invoke.sessionCollaborationList),
    "speech/getStatus": () => invoke(IPC.invoke.speechGetStatus),
    "speech/transcribe": async ({ attachmentId, ...input }, { subject }) => {
      const [recording] = uploads.resolve([attachmentId], input.sessionId, subject);
      return invoke(IPC.invoke.speechTranscribe, { ...input, path: recording!.path });
    },
    // Where the recording is kept is this computer's business.
    "speech/synthesize": local(async (input: InSession) => {
      const { mimeType, dataUrl } = await invoke<SpeechSynthesizeResult>(IPC.invoke.speechSynthesize, input);
      return { mimeType, ...(dataUrl ? { dataUrl } : {}) };
    }),
    "voice/getModels": async () => ({ models: await invoke<unknown[]>(IPC.invoke.voiceGetModels) }),
    "voice/downloadModel": (input) => ok(invoke(IPC.invoke.voiceDownloadModel, input)),
    "voice/deleteModel": (input) => ok(invoke(IPC.invoke.voiceDeleteModel, input)),
    "voice/updateSettings": ({ settings }) => ok(invoke(IPC.invoke.voiceUpdateSettings, settings)),
  } satisfies RacpAdminAccess;
}
