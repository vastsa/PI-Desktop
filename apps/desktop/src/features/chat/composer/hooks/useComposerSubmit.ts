import type { TFunction } from "i18next";
import {
  serializeComposerFileReferences,
  serializeInlineComposerFileReferences,
} from "@pi-desktop/shared";
import { useAppStore, type AppState } from "../../../../stores/app-store";
import { api } from "../../../../lib/api";
import { runExtensionCommand, runPaletteCommand } from "../../../../lib/commands";
import { resolveComposerCommand } from "../../../../hooks/use-composer-autocomplete";
import {
  HOME_DRAFT_KEY,
  draftKeyForSession,
  isDraftAttachmentPath,
} from "../../../../lib/composer-draft-cache";
import {
  parseSlashSubmission,
  resolveSlashDispatch,
} from "../slash-dispatch";
import { readEditorValue, type ComposerFileReference } from "../editor";
import { nextSendableQueuedPrompt, type QueuedPrompt } from "../../../../lib/queued-prompts";
import type { ComposerDraftSnapshot } from "../../../../lib/composer-smart-stop";
import type { ComposerDraftController } from "./useComposerDraft";
import { submitWithLatestDraftRestore } from "./submit-with-latest-draft-restore.mjs";

type UseComposerSubmitOptions = {
  value: string;
  draftKey: string;
  activeSessionId: string | null | undefined;
  modelReady: boolean;
  sendBlocked: boolean;
  localCommandsAllowed?: boolean;
  steeringAllowed?: boolean;
  expertConfirmationPending?: boolean;
  invalidateComposerTransforms: () => void;
  pasting: boolean;
  activeFileReferences: ComposerFileReference[];
  t: TFunction;
  sendPrompt: AppState["sendPrompt"];
  steerPrompt: AppState["steerPrompt"];
  sendQueuedNow: AppState["sendQueuedNow"];
  /** This session's follow-ups; the steer shortcut promotes the first one. */
  queuedPrompts: readonly QueuedPrompt[];
  showToast: AppState["showToast"];
  /** Convert bare `/plan` or `/goal` into the fixed row-1 col-1 task chip. */
  onActivateTaskChip?: (taskKind: "plan" | "goal", override?: { value: string; cursor: number }) => void;
  /** Record an accepted submission for ArrowUp recall. */
  recordHistory?: (snapshot: ComposerDraftSnapshot, sessionId: string) => void;
  draft: Pick<
    ComposerDraftController,
    | "ref"
    | "draftSnapshot"
    | "draftRevision"
    | "clearDraftForKey"
    | "restoreDraftForKey"
  >;
};

export type ComposerSubmitController = { submit: (steering?: boolean) => Promise<void> };

const inFlightSubmitKeys = new Set<string>();

/**
 * Own send orchestration. It receives the draft controller as a narrow
 * dependency so command dispatch and optimistic draft clearing remain
 * independent from editor rendering.
 */

export function useComposerSubmit({
  value,
  draftKey,
  activeSessionId,
  modelReady,
  sendBlocked,
  localCommandsAllowed = true,
  steeringAllowed = true,
  expertConfirmationPending = false,
  invalidateComposerTransforms,
  pasting,
  activeFileReferences,
  t,
  sendPrompt,
  steerPrompt,
  sendQueuedNow,
  queuedPrompts,
  showToast,
  onActivateTaskChip,
  recordHistory,
  draft,
}: UseComposerSubmitOptions): ComposerSubmitController {
  const submit = async (steering = false) => {
    const rawText = draft.ref.current ? readEditorValue(draft.ref.current) : value;
    // An image chip keeps its place in the prompt: main resolves the `@path` it
    // serializes to against the attachment it prepared, so the image block
    // arrives where the user put it instead of trailing the text.
    const inlineContent = serializeInlineComposerFileReferences(rawText, activeFileReferences);
    const serializedContent = serializeComposerFileReferences(rawText, activeFileReferences);
    // A follow-up that was queued during the turn has already left the editor,
    // so the steer shortcut would otherwise find no draft and do nothing. With
    // the composer empty it sends the first waiting row now instead, which is
    // the same promotion its own Send now button performs.
    if (!serializedContent) {
      if (steering && expertConfirmationPending) {
        showToast(t("errors.EXPERT_CONFIRMATION_PENDING"), { variant: "info" });
        return;
      }
      const waiting = steering && !sendBlocked ? nextSendableQueuedPrompt(queuedPrompts) : undefined;
      if (waiting) await sendQueuedNow(waiting.id);
      return;
    }
    if (sendBlocked || (steering && !steeringAllowed)) {
      if (pasting) showToast(t("chat.pasteInProgress"), { variant: "info" });
      else if (steering && expertConfirmationPending) {
        showToast(t("errors.EXPERT_CONFIRMATION_PENDING"), { variant: "info" });
      }
      return;
    }
    invalidateComposerTransforms();
    const submittedDraftKey = draftKey;
    const submittedDraftRevision = draft.draftRevision(submittedDraftKey);
    const submittedDraft = draft.draftSnapshot(rawText);
    // Recall keeps the whole input so submitting it again re-runs the command.
    // A send from the empty home resolves its session after creation.
    let acceptedSessionId = activeSessionId ?? undefined;
    const remember = () => {
      if (acceptedSessionId) recordHistory?.(submittedDraft, acceptedSessionId);
    };
    const captureAcceptedSession = (sessionId: string) => {
      acceptedSessionId = sessionId;
    };
    // Slash dispatch stays local for builtin and extension commands, while
    // templates, skills, and unknown aliases continue as normal prompt text. A
    // command source that cannot be read is a third case: the composer cannot
    // prove `/compact` is not a builtin, so it refuses the submission and keeps
    // the text out of the model's input (issue #795).
    if (!steering && localCommandsAllowed) {
      const slashSubmission = parseSlashSubmission(serializedContent);
      const resolution = slashSubmission
        ? await resolveComposerCommand(slashSubmission.name)
        : null;
      const dispatch = resolveSlashDispatch(slashSubmission, resolution);
      if (dispatch.action === "blocked") {
        showToast(t("chat.slashCommandSourceUnavailable"), {
          variant: "error",
        });
        return;
      }
      if (dispatch.action === "dispatch") {
        const command = dispatch.command;
        const commandBody = dispatch.body;
        const isCompaction = command.kind === "builtin" && command.id === "builtin.agent.compact";
        if (isCompaction) {
          const active = useAppStore.getState();
          if (!activeSessionId || active.activeSessionId !== activeSessionId || active.isRunning) return;
        }
        if (isCompaction && commandBody) {
          if (!modelReady) {
            showToast(t("errors.MODEL_NOT_CONFIGURED"), { variant: "error" });
            return;
          }
          try {
            if (!(await useAppStore.getState().compactContext())) return;
            if (useAppStore.getState().activeSessionId !== activeSessionId) return;
            const visibleDraft = rawText.trim();
            const visibleCommandEnd = visibleDraft.search(/\s/);
            const visibleCommandBody =
              visibleCommandEnd === -1 ? "" : visibleDraft.slice(visibleCommandEnd).trim();
            const accepted = await sendPrompt(
              serializeInlineComposerFileReferences(visibleCommandBody, activeFileReferences),
              draft.draftSnapshot(visibleCommandBody),
              activeSessionId ?? undefined,
              captureAcceptedSession,
            );
            if (accepted) draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
            if (accepted) remember();
          } catch (error) {
            showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
          }
          return;
        }
        const isTaskSlashCommand =
          command.id === "builtin.task.plan" || command.id === "builtin.task.goal";
        if (isTaskSlashCommand && !commandBody && onActivateTaskChip) {
          onActivateTaskChip(command.id === "builtin.task.goal" ? "goal" : "plan", {
            value: "",
            cursor: 0,
          });
          return;
        }
        if (isTaskSlashCommand && commandBody) {
          if (!modelReady) {
            showToast(t("errors.MODEL_NOT_CONFIGURED"), { variant: "error" });
            return;
          }
          try {
            const taskKind = command.id === "builtin.task.goal" ? "goal" : "plan";
            const visibleDraft = rawText.trim();
            const visibleCommandEnd = visibleDraft.search(/\s/);
            const visibleCommandBody =
              visibleCommandEnd === -1
                ? ""
                : visibleDraft.slice(visibleCommandEnd).trim();
            const baseSnapshot = draft.draftSnapshot(visibleCommandBody);
            const taskSnapshot: ComposerDraftSnapshot = {
              ...baseSnapshot,
              fileReferences: [
                {
                  path: taskKind,
                  name: taskKind === "goal" ? t("settings.modeGoal") : t("settings.modePlan"),
                  kind: "task",
                },
                ...baseSnapshot.fileReferences.filter((ref) => ref.kind !== "task"),
              ],
            };
            const staged = taskSnapshot.fileReferences.some(ref => !ref.plugin && isDraftAttachmentPath(ref.path));
            const sendTask = async () => {
              const accepted = await sendPrompt(
                serializeInlineComposerFileReferences(
                  visibleCommandBody,
                  activeFileReferences,
                ),
                taskSnapshot,
                activeSessionId ?? undefined,
                captureAcceptedSession,
              );
              if (staged) {
                submittedDraft.fileReferences = taskSnapshot.fileReferences.filter(ref => ref.kind !== "task");
              } else if (accepted) {
                draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
                if (submittedDraftKey === HOME_DRAFT_KEY && acceptedSessionId) {
                  draft.clearDraftForKey(draftKeyForSession(acceptedSessionId));
                }
              }
              return accepted;
            };
            if (staged) draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
            const accepted = staged
              ? await submitWithLatestDraftRestore(submittedDraftKey, sendTask, () => draft.restoreDraftForKey(submittedDraftKey, submittedDraft))
              : await sendTask();
            if (accepted) remember();
          } catch (error) {
            showToast(error instanceof Error ? error.message : String(error), {
              variant: "error",
            });
          }
          return;
        }
        if (command.kind === "extension") {
          try {
            await runExtensionCommand(command.name, commandBody);
            draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
            remember();
          } catch (error) {
            showToast(error instanceof Error ? error.message : String(error), {
              variant: "error",
            });
          }
          return;
        }
        if (!commandBody) {
          try {
            if (isCompaction) {
              // The compaction RPC settles after the checkpoint has finished.
              draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
            }
            if (command.kind === "builtin") await runPaletteCommand(command.id);
            else await api.executeCommand(command.id);
            if (!isCompaction) draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
            remember();
          } catch (error) {
            showToast(error instanceof Error ? error.message : String(error), {
              variant: "error",
            });
          }
          return;
        }
      }
    }
    if (!steering && !modelReady) {
      showToast(t("errors.MODEL_NOT_CONFIGURED"), { variant: "error" });
      return;
    }
    draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
    const accepted = await submitWithLatestDraftRestore(
      submittedDraftKey,
      () => steering
        ? steerPrompt(inlineContent, submittedDraft)
        : sendPrompt(
            inlineContent,
            submittedDraft,
            activeSessionId ?? undefined,
            captureAcceptedSession,
          ),
      () => draft.restoreDraftForKey(submittedDraftKey, submittedDraft),
    );
    if (accepted) remember();
  };

  const guardedSubmit = async (steering = false) => {
    if (inFlightSubmitKeys.has(draftKey)) return;
    inFlightSubmitKeys.add(draftKey);
    try {
      await submit(steering);
    } finally {
      inFlightSubmitKeys.delete(draftKey);
    }
  };

  return { submit: guardedSubmit };
}
