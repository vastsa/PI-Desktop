/**
 * Dedicated non-blocking Bash background job control tools.
 *
 * Completely decoupled from Subagent (`Task*`) tools:
 * - `BashOutput`: immediate 0ms snapshot of state, exitCode, and bounded stdout/stderr.
 * - `BashList`: lists this session's active and recently finished background Bash jobs.
 * - `BashStop`: requests termination of a running background Bash job.
 *
 * Blocking wait (`BashWait`) is intentionally not exposed to the model: finite
 * background Bash commands deliver their final results automatically when they settle.
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import {
  BACKGROUND_JOBS_VERSION,
  type BackgroundJobSnapshot,
  type BackgroundJobSummary,
} from "@pi-desktop/shared";
import type { RuntimeHost } from "./host-client.js";
import { BACKGROUND_HANDOFF } from "./background-handoff.js";

export const BASH_OUTPUT_TOOL_NAME = "BashOutput";
export const BASH_LIST_TOOL_NAME = "BashList";
export const BASH_STOP_TOOL_NAME = "BashStop";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractBashJobId(params: unknown): string {
  if (!isRecord(params)) {
    throw new Error("id is required and must be a non-empty string");
  }
  if (typeof params.id === "string" && params.id.trim().length > 0) {
    return params.id.trim();
  }
  if (isRecord(params.job) && params.job.kind === "bash" && typeof params.job.id === "string" && params.job.id.trim().length > 0) {
    return params.job.id.trim();
  }
  throw new Error("id is required and must be a non-empty backgroundTaskId");
}

function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () =>
      reject(Object.assign(new Error("Bash job control aborted"), { errorCode: "TOOL_ABORTED" }));
    signal?.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
    if (signal?.aborted) {
      signal.removeEventListener("abort", abort);
      abort();
    }
  });
}

export type BashJobToolsOptions = {
  host: RuntimeHost;
  sessionId: string;
  remote: boolean;
};

type Result = AgentToolResult<unknown>;

function snapshotResult(snapshot: BackgroundJobSnapshot, status: string): Result {
  const message = status === "running" && snapshot.delivery === "on_settle" ? BACKGROUND_HANDOFF : undefined;
  return {
    content: [{ type: "text", text: JSON.stringify({ status, ...snapshot, message }) }],
    details: { status, job: snapshot },
  };
}

export function buildBashJobTools(options: BashJobToolsOptions): AgentTool[] {
  let capability: Promise<boolean> | undefined;
  const supported = () =>
    (capability ??= (async () => {
      if (options.remote) return false;
      try {
        const response = await options.host.call("backgroundJobs.capabilities", {
          sessionId: options.sessionId,
        });
        return (
          isRecord(response) &&
          response.version === BACKGROUND_JOBS_VERSION &&
          response.supported === true
        );
      } catch (error) {
        if (
          isRecord(error) &&
          (error.code === -32601 ||
            error.errorCode === "METHOD_NOT_FOUND" ||
            (isRecord(error.rpc) && error.rpc.code === -32601))
        ) {
          return false;
        }
        capability = undefined;
        throw error;
      }
    })());

  const requireSupported = async () => {
    if (!(await supported())) {
      throw new Error("This Host/workspace does not support background Bash job controls.");
    }
  };

  const call = <T>(method: string, params: Record<string, unknown> = {}) =>
    options.host.call<T>(method, { ...params, sessionId: options.sessionId });

  const bashOutput: AgentTool = {
    name: BASH_OUTPUT_TOOL_NAME,
    label: "Bash Output",
    description:
      "Inspect state, exitCode and bounded stdout/stderr once for a user status request or an actionable diagnostic (0ms non-blocking snapshot). Do not poll or use this to wait. For delivery=on_settle, continue independent work or end this turn for automatic delivery.",
    parameters: Type.Object({
      id: Type.String({
        minLength: 1,
        description: "The backgroundTaskId returned by Bash or BashList.",
      }),
    }),
    execute: async (_toolCallId, input, signal) => {
      const id = extractBashJobId(input);
      await abortable(requireSupported(), signal);
      const snapshot = await abortable(
        call<BackgroundJobSnapshot>("backgroundJobs.output", { id }),
        signal,
      );
      const status = snapshot.state === "running" ? "running" : "completed";
      return snapshotResult(snapshot, status);
    },
  };

  const bashList: AgentTool = {
    name: BASH_LIST_TOOL_NAME,
    label: "Bash List",
    description:
      "List background Bash commands once for a user request or to find an ID for diagnosis or BashStop. Do not poll or alternate with BashOutput to wait.",
    parameters: Type.Object({}),
    execute: async (_toolCallId, _input, signal) => {
      const available = await abortable(supported(), signal);
      const tasks = available
        ? (await abortable(call<{ tasks: BackgroundJobSummary[] }>("backgroundJobs.list"), signal))
            .tasks
        : [];
      const message = tasks.some(task => task.state === "running" && task.delivery === "on_settle")
        ? BACKGROUND_HANDOFF : undefined;
      return {
        content: [
          {
            type: "text",
            text: available
              ? JSON.stringify({ supported: true, tasks, message })
              : "Background Bash job controls are unavailable on this Host/workspace.",
          },
        ],
        details: { backgroundJobs: { supported: available, tasks } },
      };
    },
  };

  const bashStop: AgentTool = {
    name: BASH_STOP_TOOL_NAME,
    label: "Bash Stop",
    description:
      "Stop a running background Bash command by its backgroundTaskId. Returns the acknowledged stop state and latest bounded output.",
    parameters: Type.Object({
      id: Type.String({
        minLength: 1,
        description: "The backgroundTaskId returned by Bash or BashList.",
      }),
    }),
    execute: async (_toolCallId, input, signal) => {
      const id = extractBashJobId(input);
      await abortable(requireSupported(), signal);
      const snapshot = await abortable(
        call<BackgroundJobSnapshot>("backgroundJobs.stop", { id }),
        signal,
      );
      const status = snapshot.state === "running" ? "stop_requested" : "completed";
      return snapshotResult(snapshot, status);
    },
  };

  return [bashOutput, bashList, bashStop];
}
