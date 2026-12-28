import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
export {
  createBackgroundContinuationCoordinator, createContinuationCircuitBreaker,
  backgroundBatchCompletionMessage, backgroundCompletionMessage, deliverContinuation,
  subagentBatchCompletionMessage, subagentBatchKey, MAX_CONSECUTIVE_IDENTICAL_FAILURES,
  type ContinuationCircuitBreaker,
} from "@pi-desktop/host-runtime";

const origins = new WeakMap<object, TrustedBackgroundContinuation>();
export function backgroundContinuationRequest<T extends object>(
  request: T,
  origin: TrustedBackgroundContinuation,
): T {
  origins.set(request, origin);
  return request;
}
export function backgroundContinuationOrigin(request: object) {
  return origins.get(request);
}
