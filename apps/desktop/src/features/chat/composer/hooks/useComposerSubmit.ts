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
  parseSlashSubmission,
  resolveSlashDispatch,
} from "../slash-dispatch";
import { readEditorValue, type ComposerFileReference } from "../editor";
import { isPendingQueuedPrompt, nextSendableQueuedPrompt, type QueuedPrompt } from "../../../../lib/queued-prompts";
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
  invalidateComposerTransforms,
  pasting,
  activeFileReferences,
  t,
  sendPrompt,
  steerPrompt,
  sendQueuedNow,
  queuedPrompts,
  showToast,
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
      const waiting = steering && !sendBlocked ? nextSendableQueuedPrompt(queuedPrompts) : undefined;
      if (waiting) await sendQueuedNow(waiting.id);
      else if (steering && !sendBlocked && queuedPrompts.some((item) => item.queuedStaged && !isPendingQueuedPrompt(item))) {
        showToast(t("chat.sendNowStagedUnavailable"), { variant: "warning" });
      }
      return;
    }
    if (sendBlocked || (steering && !steeringAllowed)) {
      if (pasting) showToast(t("chat.pasteInProgress"), { variant: "info" });
      return;
    }
    invalidateComposerTransforms();
    const submittedDraftKey = draftKey;
    const submittedDraftRevision = draft.draftRevision(submittedDraftKey);
    const submittedDraft = draft.draftSnapshot(rawText);
    // Recall keeps what the user typed, in the conversation that submitted it.
    // For a mode command that is the whole `/agent …` text rather than its body,
    // so re-submitting re-runs it; every other recorded path stores exactly the
    // accepted payload. A send from the empty home has no session yet, so the id
    // is resolved after the submission materialized it.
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
      const workspacePath = useAppStore.getState().workspace?.path;
      const stillInOrigin = (state = useAppStore.getState()) => {
        return (state.activeSessionId ?? null) === (activeSessionId ?? null) &&
          (!state.selectingSessionId || state.selectingSessionId === activeSessionId) &&
          state.workspace?.path === workspacePath;
      };
      const trackOrigin = async <T>(action: () => Promise<T>) => {
        let left = !stillInOrigin();
        const unsubscribe = useAppStore.subscribe((state) => {
          if (!stillInOrigin(state)) { left = true; unsubscribe(); }
        });
        try {
          const result = await action();
          return { result, left };
        } finally {
          unsubscribe();
        }
      };
      const slashSubmission = parseSlashSubmission(serializedContent);
      const lookup = slashSubmission
        ? await trackOrigin(() => resolveComposerCommand(slashSubmission.name))
        : null;
      const dispatch = resolveSlashDispatch(slashSubmission, lookup?.result ?? null);
      if (dispatch.action === "blocked") {
        showToast(t("chat.slashCommandSourceUnavailable"), {
          variant: "error",
        });
        return;
      }
      if (dispatch.action === "dispatch") {
        const command = dispatch.command;
        const commandBody = dispatch.body;
        const isModeCommand =
          command.id === "builtin.mode.agent" ||
          command.id === "builtin.mode.ptc" ||
          command.id === "builtin.mode.plan" ||
          command.id === "builtin.mode.goal";
        if (isModeCommand) {
          if (lookup?.left || !stillInOrigin()) return;
          try {
            const { left } = await trackOrigin(() => runPaletteCommand(command.id, {
              sessionId: activeSessionId ?? null, withPrompt: Boolean(commandBody),
            }));
            if (left || !stillInOrigin()) return;
            if (!commandBody) {
              draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
              remember();
              return;
            }
            const visibleDraft = rawText.trim();
            const visibleCommandEnd = visibleDraft.search(/\s/);
            const visibleCommandBody =
              visibleCommandEnd === -1
                ? ""
                : visibleDraft.slice(visibleCommandEnd).trim();
            const accepted = await sendPrompt(
              serializeInlineComposerFileReferences(
                visibleCommandBody,
                activeFileReferences,
              ),
              draft.draftSnapshot(visibleCommandBody),
              activeSessionId ?? undefined,
              captureAcceptedSession,
            );
            if (accepted) draft.clearDraftForKey(submittedDraftKey, submittedDraftRevision, submittedDraft);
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
            const isCompaction = command.kind === "builtin" && command.id === "builtin.agent.compact";
            if (isCompaction) {
              const active = useAppStore.getState();
              if (!activeSessionId || active.activeSessionId !== activeSessionId || active.isRunning) return;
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

  return { submit };
}
