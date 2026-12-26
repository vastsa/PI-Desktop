/**
 * The host turn one session is running right now (spec 07-plugins/03 §session).
 *
 * `turnId` is the durable identity the host opened for that turn, so a plugin
 * can scope its own work by turn instead of guessing from the previous turn's
 * end event or from draft changes. `startedAt` is the host's clock in epoch ms.
 */
export type PluginActiveTurn = {
  readonly turnId: string;
  readonly startedAt: number;
};

/**
 * The session the user is looking at, as the host shows it.
 *
 * `projectPath` is the working directory of the session's project (`null` for a
 * session without one). `activeTurn` is `null` while the session is idle. The
 * snapshot is a value, not a handle: the session can change or stop between two
 * calls, so a plugin must compare `sessionId` instead of assuming it held.
 */
export type PluginActiveSession = {
  readonly sessionId: string;
  readonly projectPath: string | null;
  readonly activeTurn: PluginActiveTurn | null;
};
