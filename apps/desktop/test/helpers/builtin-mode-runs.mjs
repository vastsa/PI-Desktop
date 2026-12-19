/** Mode service boundary for simple builtin IPC fixtures.
 * Staged-mode dispatch is covered by mode-runs-main.test.mjs.
 */
export const builtinModeRuns = {
  async assertEnabled() {},
  async queueSelection(_sessionId, queuedModeId) { return { queuedModeId, queuedStaged: false }; },
  async hasPendingDecision() { return false; },
  async definitionForPrompt(id) {
    if (!["agent", "ptc", "plan"].includes(id)) throw new Error(`Unsupported fixture mode: ${id}`);
    return undefined;
  },
  async canContinue() { return false; },
  async prepareTurn({ sessionMode }) {
    if (!["agent", "ptc", "plan"].includes(sessionMode)) {
      throw new Error(`Unsupported fixture mode: ${sessionMode}`);
    }
    return undefined;
  },
  async abandonTurn() {},
};
