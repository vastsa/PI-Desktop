/** Non-serializable origin for calls routed through the internal control gateway. */
const automationRequests = new WeakSet<object>();
const internalPrompts = new WeakSet<object>();
export function markInternalPrompt(request: object) {
  internalPrompts.add(request);
}
export function isInternalPrompt(request: object) {
  return internalPrompts.has(request);
}
export function markAutomationRequest(request: unknown): void {
  if (request && typeof request === "object") automationRequests.add(request);
}
export function isAutomationRequest(request: object): boolean {
  return automationRequests.has(request);
}
