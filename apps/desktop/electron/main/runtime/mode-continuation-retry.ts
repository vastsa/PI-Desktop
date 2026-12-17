import { AsyncLocalStorage } from "node:async_hooks";
import type { ModeRun, ModeRunResult } from "@pi-desktop/shared";

const delays = [1000, 3000, 5000];
type Host = { call<T>(method: string, params: Record<string, unknown>): Promise<T> };
type Owner = Pick<ModeRun, "id" | "stageId" | "revision" | "sessionId">;
type Attempt = { owner: Owner; dispatched: boolean; valid: () => boolean };
const launching = new AsyncLocalStorage<Attempt>();

function matches(run: ModeRun | null, owner: Owner): boolean {
  return !!run && run.sessionId === owner.sessionId && run.id === owner.id && run.stageId === owner.stageId
    && run.revision === owner.revision && run.state === "running" && !run.activeTurnId && !run.workflowDecision;
}

/** Only the in-process continuation inherits this context, never a renderer request. */
export function ownsContinuation(run: ModeRun | null): boolean {
  const attempt = launching.getStore();
  return !attempt || (attempt.valid() && matches(run, attempt.owner));
}

/** A lost beginTurn response is ambiguous. Never repeat it as a fresh request. */
export function markContinuationDispatch(sessionId: string): void {
  const attempt = launching.getStore();
  if (!attempt) return;
  if (!attempt.valid() || attempt.owner.sessionId !== sessionId) {
    throw Object.assign(new Error("Continuation expired"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
  }
  attempt.dispatched = true;
}

function codeOf(error: unknown): string {
  const value = error as { errorCode?: string; code?: string; data?: { errorCode?: string } } | null;
  return value?.errorCode ?? value?.data?.errorCode ?? value?.code ?? "UNKNOWN";
}

export function createContinuationScheduler(deps: {
  getHost: () => Host | null;
  isQuitting: () => boolean;
  warn: (sessionId: string, code: string) => void;
  stopped: (run: ModeRun) => void;
}) {
  type Job = { timer?: ReturnType<typeof setTimeout>; retry: number; runId?: string };
  const jobs = new Map<string, Job>();
  function cancel(id: string, runId?: string) {
    const job = jobs.get(id);
    if (runId && job?.runId !== runId) return;
    if (job?.timer) clearTimeout(job.timer);
    jobs.delete(id);
  }
  function schedule(sessionId: string, target: ModeRun | undefined, launch: () => Promise<unknown>) {
    cancel(sessionId);
    const host = deps.getHost();
    if (!host || deps.isQuitting()) return;
    const job: Job = { retry: 0, runId: target?.id };
    jobs.set(sessionId, job);
    const valid = () => jobs.get(sessionId) === job && !deps.isQuitting();
    const read = async () => (await host.call<ModeRunResult>("modes.get", { sessionId })).run;
    let owner = target;
    const run = async () => {
      if (!valid()) return;
      if (!owner) {
        const goal = await read();
        if (goal?.modeId !== "goal" || !matches(goal, goal)) return;
        owner = goal;
      }
      if (!owner || !valid()) return;
      job.runId = owner.id;
      if (job.retry && (deps.getHost() !== host || !matches(await read(), owner) || !valid())) return;
      const attempt = { owner, dispatched: false, valid };
      try {
        await launching.run(attempt, launch);
      } catch (error) {
        const code = codeOf(error);
        deps.warn(sessionId, code);
        if (!valid() || attempt.dispatched || code === "AGENT_BUSY" || code === "MODE_CONTINUATION_SKIPPED"
          || code === "MODE_CLAIM_REJECTED" || code === "MODE_REVISION_CONFLICT" || deps.getHost() !== host) return;
        if (!matches(await read(), owner) || !valid()) return;
        const delay = delays[job.retry];
        if (delay !== undefined) {
          job.retry++;
          arm(delay);
          return;
        }
        // Compare-and-stop exactly the unchanged owner. Never abort another turn
        // or resume a parent as though this child completed successfully.
        const result = await host.call<ModeRunResult>("modes.control", {
          sessionId, runId: owner.id, expectedRevision: owner.revision, action: "stop",
        });
        if (result.run?.state === "stopped" && result.run.id === owner.id && valid()) {
          cancel(sessionId);
          deps.stopped(result.run);
        }
      }
    };
    function arm(delay: number) {
      job.timer = setTimeout(() => {
        job.timer = undefined;
        void run().catch(error => deps.warn(sessionId, codeOf(error))).finally(() => {
          if (!job.timer && jobs.get(sessionId) === job) jobs.delete(sessionId);
        });
      }, delay);
    }
    arm(0);
  }
  return { schedule, cancel, retrying: (id: string) => Boolean(jobs.get(id)?.retry) };
}
