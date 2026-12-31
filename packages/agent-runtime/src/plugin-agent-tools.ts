import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { isRecord, orderToolArguments, toJsonObject } from "./agent-messages.js";

const READ_ONLY_BUILTINS = new Set(["Read", "Glob", "Grep"]);
const WRITE_BUILTINS = new Set(["Write", "Edit"]);

const RECOVERY_HINTS = {
  TOOL_INVALID_ARGUMENTS: "Correct the arguments to match the declared tool schema.",
  FILE_NOT_FOUND: "The file was not found. Check the path before trying again.",
  INVALID_PATTERN: "Use a valid search pattern.",
  RESULT_TOO_LARGE: "Narrow the requested result before trying again.",
  EDIT_NO_MATCH: "Read the current text and supply exactly one matching occurrence.",
} as const;

export type PluginToolRecoveryCode = keyof typeof RECOVERY_HINTS;

export function pluginToolBatchError(
  calls: readonly ToolCall[],
  allowed: ReadonlyMap<string, unknown>,
  seen: ReadonlySet<string>,
): "PERMISSION_DENIED" | "MODEL_RESPONSE_ERROR" | undefined {
  if (calls.some(call => !allowed.has(call.name))) return "PERMISSION_DENIED";
  const ids = new Set<string>();
  for (const { id } of calls) {
    // Composite Responses identities include a separate item ID and can exceed
    // the ordinary call ID length. Do not normalize or truncate either part.
    if (typeof id !== "string" || !/^[^\s|\p{Cc}]+(?:\|[^\s|\p{Cc}]+)?$/u.test(id) || seen.has(id) || ids.has(id)) {
      return "MODEL_RESPONSE_ERROR";
    }
    ids.add(id);
  }
  return undefined;
}

/** Chat Completions can merge two wire indices with the same id into one Pi
 * call. Keep this evidence before normalization loses the duplicate. */
export function trackPluginChatToolBatch(allowed: ReadonlyMap<string, unknown>) {
  const indicesById = new Map<string, number>();
  let duplicate = false;
  let denied = false;
  return {
    observe(event: unknown) {
      if (!isRecord(event) || !Array.isArray(event.choices)) return;
      const choice: unknown = event.choices[0];
      if (!isRecord(choice) || !isRecord(choice.delta) || !Array.isArray(choice.delta.tool_calls)) return;
      const calls: unknown[] = choice.delta.tool_calls;
      for (const entry of calls) {
        if (!isRecord(entry)) continue;
        const { id, index } = entry;
        if (typeof id === "string" && id && typeof index === "number") {
          if (indicesById.has(id) && indicesById.get(id) !== index) duplicate = true;
          indicesById.set(id, index);
        }
        const definition = isRecord(entry.function) ? entry.function : entry.custom;
        if (isRecord(definition) && typeof definition.name === "string" && definition.name && !allowed.has(definition.name)) {
          denied = true;
        }
      }
    },
    error: (): ReturnType<typeof pluginToolBatchError> => denied ? "PERMISSION_DENIED" : duplicate ? "MODEL_RESPONSE_ERROR" : undefined,
  };
}

export function validatedPluginToolArguments(tool: Tool, call: ToolCall): Record<string, unknown> | undefined {
  try {
    const args: unknown = validateToolArguments(tool, call);
    return isRecord(args) ? args : undefined;
  } catch {
    // Pi's validation errors can embed the arguments and must not be reflected.
    return undefined;
  }
}

export function hasKnownPluginToolFailureOutcome(name: string): boolean {
  return READ_ONLY_BUILTINS.has(name);
}

export function recoverablePluginToolError(name: string, error: unknown): Exclude<PluginToolRecoveryCode, "TOOL_INVALID_ARGUMENTS"> | undefined {
  // These names are reserved by Main for its built-in file RPC, never bound to
  // external tools. Even on that path, only accept a host-attested safe error.
  if (!READ_ONLY_BUILTINS.has(name) && !WRITE_BUILTINS.has(name)) return undefined;
  if (!isRecord(error)) return undefined;
  switch (error.recoverableCode) {
    case "FILE_NOT_FOUND":
    case "INVALID_PATTERN":
    case "RESULT_TOO_LARGE":
    case "EDIT_NO_MATCH":
      return error.recoverableCode;
  }
  return undefined;
}

export function pluginToolErrorText(code: PluginToolRecoveryCode, repetitions: number): string {
  const hint = repetitions === 2 ? " This failed twice. Change the arguments or use a different approach." : "";
  return `${code}: ${RECOVERY_HINTS[code]}${hint}`;
}

export class PluginToolFailureStreak {
  private previous?: string;
  private count = 0;

  reset(): void {
    this.previous = undefined;
    this.count = 0;
  }

  record(name: string, args: Record<string, unknown> | string, code: PluginToolRecoveryCode): number {
    const canonical = typeof args === "string" ? args : orderToolArguments(toJsonObject(args));
    const signature = JSON.stringify([name, canonical, code]);
    this.count = signature === this.previous ? this.count + 1 : 1;
    this.previous = signature;
    return this.count;
  }
}
