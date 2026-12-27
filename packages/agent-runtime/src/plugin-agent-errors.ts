import type { AssistantMessage } from "@earendil-works/pi-ai";
import { classifyAgentError } from "./agent-errors.js";
import { isRecord } from "./agent-messages.js";

export type PluginAgentError = {
  code: "MODEL_UNAVAILABLE" | "MODEL_AUTH_FAILED" | "MODEL_RATE_LIMITED" | "MODEL_NETWORK_ERROR" |
    "MODEL_RESPONSE_ERROR" | "CONTEXT_OVERFLOW" | "IMAGE_TOO_LARGE" | "IMAGE_UNSUPPORTED" |
    "TOOL_INVALID_ARGUMENTS" | "TOOL_EXECUTION_FAILED" | "TOOL_REPEATED_FAILURE" | "TOOL_OUTCOME_UNKNOWN" |
    "PERMISSION_DENIED" | "HOST_CHECK_FAILED";
  stage: "setup" | "context" | "model" | "validation" | "tool" | "finalize";
  retryable: boolean;
  toolName?: string;
  turn?: number;
};

export class PluginAgentContextError extends Error {
  constructor(readonly code: "IMAGE_TOO_LARGE" | "IMAGE_UNSUPPORTED" | "TOOL_INVALID_ARGUMENTS") {
    super(code);
  }
}

export function isPluginAgentDenied(error: unknown): boolean {
  return isRecord(error) && error.code === "DENIED";
}

export function pluginAgentModelError(
  reply: AssistantMessage | undefined,
  status: number | undefined,
  terminalRateLimit = false,
): Pick<PluginAgentError, "code" | "stage" | "retryable"> {
  if (status === 401 || status === 403) return { code: "MODEL_AUTH_FAILED", stage: "model", retryable: false };
  if (status === 404) return { code: "MODEL_UNAVAILABLE", stage: "model", retryable: false };
  const classified = reply && classifyAgentError(status === 429 ? { ...reply, status } : reply);
  if (status === 429) {
    if (terminalRateLimit || classified?.retriable === false) {
      return { code: "MODEL_RESPONSE_ERROR", stage: "model", retryable: false };
    }
    return { code: "MODEL_RATE_LIMITED", stage: "model", retryable: true };
  }
  if (status === 0 || classified?.code === "NETWORK_ERROR") {
    return { code: "MODEL_NETWORK_ERROR", stage: "model", retryable: classified?.code === "NETWORK_ERROR" && classified.retriable };
  }
  // Some adapters do not accept a fetch wrapper. Use their normalized error
  // classification, but expose only fixed codes, not diagnostics or causes.
  switch (classified?.code) {
    case "PROVIDER_UNAUTHORIZED": return { code: "MODEL_AUTH_FAILED", stage: "model", retryable: false };
    case "MODEL_NOT_CONFIGURED": return { code: "MODEL_UNAVAILABLE", stage: "model", retryable: false };
    case "PROVIDER_RATE_LIMITED": return { code: "MODEL_RATE_LIMITED", stage: "model", retryable: true };
    case "CONTEXT_TOO_LARGE": return { code: "CONTEXT_OVERFLOW", stage: "context", retryable: false };
  }
  return { code: "MODEL_RESPONSE_ERROR", stage: "model", retryable: false };
}
