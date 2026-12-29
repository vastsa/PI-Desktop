import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type {
  GlobalPermissionMode,
  PlanFileModifiedDetail,
  PlanProposal,
  ProposalKind,
} from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { expertsApi } from "../features/experts/experts-api";
import { preferredFileWorkPanelTab } from "../lib/work-panel-tabs";
import { PLAN_APPROVAL_DEFAULT_MODE } from "../lib/plan-mode-state";
import { readPlanApprovalMode } from "../lib/plan-approval-preferences";
import {
  IconCheck,
  IconChevronDown,
  IconFileText,
} from "./icons";
import { Badge, Button, Panel, TooltipButton } from "./ui";
import { AnchoredMenu } from "./settings/AnchoredMenu";

const APPROVAL_MODES: readonly GlobalPermissionMode[] = [
  "ask",
  "accept-edits",
  "auto",
];

/**
 * Plan and Goal share this one approval bar; only the copy differs, so every
 * label is looked up under the proposal kind's i18n namespace (D198).
 */
const APPROVAL_MODE_LABELS: Record<GlobalPermissionMode, string> = {
  ask: "ask",
  "accept-edits": "acceptEdits",
  auto: "auto",
};

const APPROVE_LABELS: Record<GlobalPermissionMode, string> = {
  ask: "approveAsk",
  "accept-edits": "approveAcceptEdits",
  auto: "approveAuto",
};

function isApprovalMode(value: string | undefined): value is GlobalPermissionMode {
  return value === "ask" || value === "accept-edits" || value === "auto";
}

/** `plan.reject` or `goal.reject`, chosen by the approved contract kind. */
function copyKey(kind: ProposalKind, name: string): string {
  return `${kind}.${name}`;
}

async function exitPlan(sessionId: string) {
  await expertsApi.exitPlan(sessionId);
  const store = useAppStore.getState();
  await Promise.all([store.restorePendingPlan(sessionId), store.refreshSessions()]);
}

export function ExitWritingPlan({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const [exiting, setExiting] = useState(false);
  const showToast = useAppStore(state => state.showToast);
  const exit = async () => {
    if (exiting) return;
    setExiting(true);
    try {
      await exitPlan(sessionId);
      showToast(t(copyKey("plan", "exitedKeepFile")), { variant: "info" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setExiting(false);
    }
  };
  return <Button variant="ghost" size="sm" data-testid="plan-exit-writing" disabled={exiting} onClick={() => void exit()}>
    {t(copyKey("plan", "exitKeepFile"))}
  </Button>;
}

export function PlanApprovalBar({ proposal }: { proposal: PlanProposal }) {
  const { t } = useTranslation();
  const resolvePlan = useAppStore((state) => state.resolvePlan);
  const showToast = useAppStore((state) => state.showToast);
  const permissionMode = useAppStore((state) =>
    state.sessions.find((session) => session.id === proposal.sessionId)?.permissionMode,
  );
  const defaultPermissionMode = useAppStore(
    (state) => state.settings?.defaultPermissionMode,
  );
  const pluginViews = useAppStore((state) => state.pluginViews);
  const openWorkPanelTabForSession = useAppStore(
    (state) => state.openWorkPanelTabForSession,
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [exitingKeepFile, setExitingKeepFile] = useState(false);
  const [fileModifiedState, setFileModifiedState] = useState<{
    proposalId: string;
    sessionId: string;
    version: number;
    detail: PlanFileModifiedDetail;
  } | null>(null);
  const [approvalMode, setApprovalMode] = useState<GlobalPermissionMode>(
    readPlanApprovalMode(permissionMode, defaultPermissionMode),
  );
  const activeProposalRef = useRef({
    proposalId: proposal.id,
    sessionId: proposal.sessionId,
    version: proposal.version,
  });
  activeProposalRef.current = {
    proposalId: proposal.id,
    sessionId: proposal.sessionId,
    version: proposal.version,
  };
  const fileModified =
    fileModifiedState &&
    fileModifiedState.proposalId === proposal.id &&
    fileModifiedState.sessionId === proposal.sessionId &&
    fileModifiedState.version === proposal.version
      ? fileModifiedState.detail
      : null;
  const kind: ProposalKind = proposal.kind === "goal" ? "goal" : "plan";
  const copy = (name: string) => t(copyKey(kind, name));
  const artifactPath = proposal.artifact?.relativePath?.trim() || null;
  const isPending = proposal.status === "pending";
  const busy = resolving || exitingKeepFile;

  useEffect(() => {
    setApprovalMode(readPlanApprovalMode(permissionMode, defaultPermissionMode));
    setMenuOpen(false);
    setFileModifiedState(null);
  }, [proposal.id, permissionMode, defaultPermissionMode]);

  useEffect(() => {
    setResolving(false);
    setExitingKeepFile(false);
    setFileModifiedState(null);
  }, [proposal.id, proposal.sessionId, proposal.version]);

  const focusComposer = () => {
    if (useAppStore.getState().activeSessionId !== proposal.sessionId) return;
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
    });
  };

  const resolve = async (
    action: "approve" | "reject",
    targetPermissionMode?: GlobalPermissionMode,
    acknowledgeModifiedSha256?: string,
  ) => {
    if (busy || !isPending) return;
    setMenuOpen(false);
    if (action === "approve") {
      const selectedMode = targetPermissionMode ?? PLAN_APPROVAL_DEFAULT_MODE;
      setApprovalMode(selectedMode);
    }
    const target = {
      proposalId: proposal.id,
      sessionId: proposal.sessionId,
      version: proposal.version,
    };
    const isCurrentProposal = () =>
      activeProposalRef.current.proposalId === target.proposalId &&
      activeProposalRef.current.sessionId === target.sessionId &&
      activeProposalRef.current.version === target.version;
    setResolving(true);
    try {
      const identity = {
        proposalId: proposal.id,
        sessionId: proposal.sessionId,
        turnId: proposal.turnId,
        toolCallId: proposal.toolCallId,
        version: proposal.version,
      };
      const result = await resolvePlan(
        action === "approve"
          ? {
              ...identity,
              action,
              targetPermissionMode:
                targetPermissionMode ?? PLAN_APPROVAL_DEFAULT_MODE,
              ...(acknowledgeModifiedSha256 ? { acknowledgeModifiedSha256 } : {}),
            }
          : { ...identity, action },
      );
      if (!isCurrentProposal()) return;
      if (result && result.ok === false && result.fileModified) {
        setFileModifiedState({ ...target, detail: result.fileModified });
        return;
      }
      setFileModifiedState(null);
      focusComposer();
    } catch (error) {
      if (!isCurrentProposal()) return;
      showToast?.(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      if (isCurrentProposal()) setResolving(false);
    }
  };

  const exitPlanKeepFile = async () => {
    if (busy || !isPending || kind !== "plan") return;
    setMenuOpen(false);
    const target = {
      proposalId: proposal.id,
      sessionId: proposal.sessionId,
      version: proposal.version,
    };
    const isCurrentProposal = () =>
      activeProposalRef.current.proposalId === target.proposalId &&
      activeProposalRef.current.sessionId === target.sessionId &&
      activeProposalRef.current.version === target.version;
    setExitingKeepFile(true);
    try {
      await exitPlan(proposal.sessionId);
      if (!isCurrentProposal()) return;
      setFileModifiedState(null);
      showToast(copy("exitedKeepFile"), { variant: "info" });
      focusComposer();
    } catch (error) {
      if (!isCurrentProposal()) return;
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      if (isCurrentProposal()) setExitingKeepFile(false);
    }
  };

  const openArtifact = () => {
    if (!artifactPath) return;
    openWorkPanelTabForSession(
      proposal.sessionId,
      preferredFileWorkPanelTab(artifactPath, pluginViews),
    );
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      const target = event.target as HTMLElement;
      const mode = target.closest<HTMLButtonElement>(
        '[data-approval-mode]',
      )?.dataset.approvalMode;
      if (isApprovalMode(mode)) {
        event.preventDefault();
        setApprovalMode(mode);
        void resolve("approve", mode);
      }
      return;
    }
    if (!(["ArrowDown", "ArrowUp", "Home", "End"] as string[]).includes(event.key)) {
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]',
      ) ?? [],
    );
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = current;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "ArrowDown") {
      next = current < 0 ? 0 : (current + 1) % items.length;
    } else if (event.key === "ArrowUp") {
      next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
    }
    items[next]?.focus();
  };

  return (
    <section
      className="plan-approval-bar"
      role="region"
      aria-label={copy("approvalRegion")}
      aria-busy={busy}
      data-kind={kind}
      data-status={proposal.status}
      data-execution-state={proposal.executionState || ""}
      data-testid="plan-approval-bar"
    >
      <span className="sr-only" role="status" aria-live="polite">
        {copy("readyAnnouncement")}
      </span>
      <div className="plan-approval-copy">
        <h2 className="plan-approval-title">
          {proposal.title.trim() || copy("untitled")}
        </h2>
        <div className="plan-approval-details">
          {artifactPath ? (
            <button
              type="button"
              className="plan-approval-artifact"
              data-testid="plan-open-artifact"
              aria-label={t(copyKey(kind, "openArtifactLabel"), {
                path: artifactPath,
              })}
              title={artifactPath}
              onClick={openArtifact}
            >
              <IconFileText size={14} aria-hidden />
              <span className="plan-approval-artifact-label">
                {copy("openArtifact")}
              </span>
              <span className="plan-approval-artifact-path">
                {artifactPath}
              </span>
            </button>
          ) : null}
        </div>
      </div>
      {isPending && fileModified ? (
        <div role="alert" data-testid="plan-file-modified-banner" className="mt-2">
          <Panel className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <Badge tone="warning">{copy("fileModifiedBadge")}</Badge>
              <span>{t(copyKey(kind, "fileModifiedPrompt"), { path: fileModified.relativePath })}</span>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={openArtifact}>
                {copy("openArtifact")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                data-testid="plan-confirm-latest-file"
                onClick={() => void resolve("approve", approvalMode, fileModified.currentSha256)}
              >
                {copy("confirmLatestFile")}
              </Button>
            </div>
          </Panel>
        </div>
      ) : null}
      {isPending ? (
        <div className="plan-approval-actions">
          {kind === "plan" ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              data-testid="plan-exit-keep-file"
              onClick={() => void exitPlanKeepFile()}
            >
              {copy("exitKeepFile")}
            </Button>
          ) : null}
          <button
            type="button"
            className="plan-approval-reject"
            disabled={busy}
            onClick={() => void resolve("reject")}
          >
            {copy("reject")}
          </button>
          <AnchoredMenu
            className="plan-approval-split"
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            menuClassName="plan-approval-menu"
            label={copy("chooseApprovalMode")}
            role="menu"
            align="end"
            onMenuKeyDown={onMenuKeyDown}
            trigger={(ref) => (
              <>
                <button
                  type="button"
                  className="plan-approval-approve-main"
                  disabled={busy}
                  aria-label={copy(APPROVE_LABELS[approvalMode])}
                  onClick={() => void resolve("approve", approvalMode)}
                >
                  {resolving
                    ? copy("approving")
                    : copy(APPROVE_LABELS[approvalMode])}
                </button>
                <TooltipButton
                  ref={ref}
                  type="button"
                  className="plan-approval-approve-menu"
                  disabled={busy}
                  ariaLabel={copy("chooseApprovalMode")}
                  tooltip={copy("chooseApprovalMode")}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((open) => !open)}
                >
                  <IconChevronDown size={13} aria-hidden />
                </TooltipButton>
              </>
            )}
          >
            {APPROVAL_MODES.map((candidate) => (
              <button
                key={candidate}
                type="button"
                className="plan-approval-menu-item"
                role="menuitemradio"
                aria-checked={approvalMode === candidate}
                data-approval-mode={candidate}
                disabled={busy}
                onClick={() => {
                  setApprovalMode(candidate);
                  void resolve("approve", candidate);
                }}
              >
                <span>{copy(APPROVAL_MODE_LABELS[candidate])}</span>
                {approvalMode === candidate ? (
                  <IconCheck size={13} aria-hidden />
                ) : null}
              </button>
            ))}
          </AnchoredMenu>
        </div>
      ) : null}
    </section>
  );
}
