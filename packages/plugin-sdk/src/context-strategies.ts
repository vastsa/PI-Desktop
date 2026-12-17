export interface ContextStrategyContribution {
  id: string;
  name: string;
  description?: string;
  apiVersion: 1;
}

export interface ContextEntry {
  readonly id: string;
  readonly kind: "user" | "assistant" | "transaction" | "protected";
  readonly removable: boolean;
  readonly text: string;
}

export type ContextOperation =
  | { kind: "omit"; ids: string[] }
  | { kind: "summarize"; ids: string[]; text: string };

export interface ContextPlan {
  operations: ContextOperation[];
}

export interface ContextStrategyRequest {
  readonly reason: "request" | "requested" | "manual";
  readonly entries: readonly ContextEntry[];
  readonly budget: { readonly tokens: number; readonly hardLimit: number; readonly compactAt: number };
}

export interface ContextStrategyContext {
  readonly signal: AbortSignal;
  readonly state: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string | undefined): Promise<void>;
  };
  readonly history: {
    read(beforeItemId?: string): Promise<{
      messages: readonly { id: string; role: string; text: string }[];
      hasMoreBefore: boolean;
    }>;
  };
  estimate(text: string): number;
}

export interface ContextStrategyScope {
  readonly signal: AbortSignal;
  setPrompt(text: string): void;
  registerTool(tool: {
    name: string; label: string; description: string; parameters: Record<string, unknown>;
    execute(callId: string, args: unknown, signal?: AbortSignal): Promise<{
      content: { type: "text"; text: string }[]; details: unknown;
    }>;
  }): void;
  on(event: string, handler: (event: unknown, context: unknown) => unknown): void;
}

export interface ContextStrategy {
  id: string;
  activate?(scope: ContextStrategyScope): void | Promise<void>;
  project(request: ContextStrategyRequest, context: ContextStrategyContext): ContextPlan | Promise<ContextPlan>;
  deactivate?(): void | Promise<void>;
}

export interface ContextStrategyAPI {
  registerContextStrategy(strategy: ContextStrategy): void;
}

export const MAX_AGENT_EXTENSIONS_PER_PLUGIN = 8;

export function validateAgentContributions(
  entries: string[], strategies: ContextStrategyContribution[] | undefined,
  pathError: (value: string, field: string) => string | undefined,
): string | undefined {
  if (!Array.isArray(entries)) return "contributes.agentExtensions must be an array";
  if (entries.length > MAX_AGENT_EXTENSIONS_PER_PLUGIN) {
    return `contributes.agentExtensions allows at most ${MAX_AGENT_EXTENSIONS_PER_PLUGIN} entries`;
  }
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.trim()) return "contributes.agentExtensions entries must be paths";
    const error = pathError(entry, "contributes.agentExtensions path");
    if (error) return error;
    if (!/\.(ts|mts|js|mjs)$/.test(entry)) return "contributes.agentExtensions entries must be .ts or .js files";
  }
  if (strategies === undefined) return;
  if (!Array.isArray(strategies) || strategies.length > 8 || (strategies.length && !entries.length)) {
    return "contributes.contextStrategies requires agentExtensions and allows up to 8 strategies";
  }
  const ids = new Set<string>();
  for (const item of strategies) {
    if (item?.apiVersion !== 1 || typeof item.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(item.id) ||
        ids.has(item.id) || typeof item.name !== "string" || !item.name.trim() || [...item.name].length > 80 ||
        (item.description !== undefined && (typeof item.description !== "string" || [...item.description].length > 512))) {
      return "Invalid or duplicate contributes.contextStrategies declaration";
    }
    ids.add(item.id);
  }
}
