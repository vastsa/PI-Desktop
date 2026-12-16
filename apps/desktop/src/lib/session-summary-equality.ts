import type { SessionCapabilities, SessionSummary } from "@pi-desktop/shared";

/** Sidebar decoration flags decorateSessions adds without changing the wire type. */
export type DecoratedSessionSummary = SessionSummary & {
  pinned?: boolean;
  archived?: boolean;
};

function sameCapabilities(
  a: SessionCapabilities | undefined,
  b: SessionCapabilities | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.canPrompt === b.canPrompt &&
    a.canStop === b.canStop &&
    a.canRefresh === b.canRefresh &&
    a.canConfigureModel === b.canConfigureModel &&
    a.canAttach === b.canAttach &&
    a.canSteer === b.canSteer &&
    a.canEditMessages === b.canEditMessages &&
    a.canUseLocalTools === b.canUseLocalTools &&
    a.canUseTerminal === b.canUseTerminal &&
    a.canReadWorkspace === b.canReadWorkspace
  );
}

/**
 * Compares every field a session list can change, including nested objects
 * recreated by each host read, so unchanged rows keep their object identity.
 */
export function sameSessionSummary(a: SessionSummary, b: SessionSummary): boolean {
  if (a === b) return true;
  const aRemote = a.remoteWorkspace;
  const bRemote = b.remoteWorkspace;
  if (aRemote !== bRemote) {
    if (!aRemote || !bRemote) return false;
    if (aRemote.hostKey !== bRemote.hostKey || aRemote.path !== bRemote.path) return false;
  }
  const aLevels = a.supportedThinkingLevels;
  const bLevels = b.supportedThinkingLevels;
  if (aLevels !== bLevels) {
    if (!aLevels || !bLevels) return false;
    if (aLevels.length !== bLevels.length) return false;
    for (let index = 0; index < aLevels.length; index += 1) {
      if (aLevels[index] !== bLevels[index]) return false;
    }
  }
  const aWorktree = a.worktree;
  const bWorktree = b.worktree;
  if (aWorktree !== bWorktree) {
    if (!aWorktree || !bWorktree) return false;
    if (
      aWorktree.branch !== bWorktree.branch ||
      aWorktree.status !== bWorktree.status ||
      aWorktree.setupStatus !== bWorktree.setupStatus
    ) {
      return false;
    }
  }
  return (
    a.id === b.id &&
    a.source === b.source &&
    a.remoteHostKey === b.remoteHostKey &&
    a.remoteHostLabel === b.remoteHostLabel &&
    a.remoteProjectId === b.remoteProjectId &&
    a.remoteWorkspaceLabel === b.remoteWorkspaceLabel &&
    sameCapabilities(a.capabilities, b.capabilities) &&
    a.readOnlyReason === b.readOnlyReason &&
    a.title === b.title &&
    a.messageCount === b.messageCount &&
    a.projectPath === b.projectPath &&
    a.modelId === b.modelId &&
    a.providerId === b.providerId &&
    a.mode === b.mode &&
    a.thinkingLevel === b.thinkingLevel &&
    a.permissionMode === b.permissionMode &&
    a.fastMode === b.fastMode &&
    a.supportsReasoning === b.supportsReasoning &&
    a.supportsVision === b.supportsVision &&
    a.scheduledRun === b.scheduledRun &&
    a.updatedAt === b.updatedAt &&
    a.createdAt === b.createdAt
  );
}
