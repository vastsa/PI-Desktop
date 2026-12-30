import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { LocalRequestError, type UserMessage } from "@earendil-works/pi-ai";
import type { ContextStrategy, ContextStrategyRequest, ContextStrategyScope } from "@pi-desktop/plugin-sdk";
import {
  CODEX_CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY, pluginStrategyKey,
  TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS, type TrustedExtensionSpec,
} from "@pi-desktop/shared";
import {
  automaticCompactionThresholdFor,
  codexAutoCompactionThreshold,
  piDesktopAutoCompactionThreshold,
  type ContextBudget,
  type ContextBudgetLimits,
} from "./context-budget.js";
import { applyContextPlan, contextUnits } from "./context-plan.js";
import { strategyContext, type StagedStrategyState } from "./context-strategy-state.js";
import { HandlerLifecycle } from "./extensions/handler-lifecycle.js";
import { isKnownExtensionEvent, TRUSTED_EXTENSION_EVENT_CAPABILITIES } from "./extensions/event-capabilities.js";
import type { RuntimeHost } from "./host-client.js";
import { userMessageTextForCheckpoint } from "./checkpoint-users.js";
import { CODEX_USER_TAIL_SHAPE } from "./compaction-tail.js";

export const STRATEGY_FAILURE_MESSAGE = "The selected context strategy failed or is unavailable. Check Conversation settings.";

function strategyFailure() {
  return new Error(`CONTEXT_COMPACTION_FAILED: ${STRATEGY_FAILURE_MESSAGE}`);
}

type Input = { messages: AgentMessage[]; reason: ContextStrategyRequest["reason"] };
type Projection = { messages: AgentMessage[]; summary?: string; strategyState?: StagedStrategyState };
type BudgetFor = (messages: AgentMessage[], basis: "history" | "projection") => ContextBudget;
type Policy = {
  checkpointDetails?: { retainedTailShape?: typeof CODEX_USER_TAIL_SHAPE };
  autoCompactAt?: (limits: Pick<ContextBudgetLimits, "inputLimit" | "hardLimit">) => number;
  project(input: Input, signal?: AbortSignal): Promise<Projection>;
  retain(users: UserMessage[], active: boolean): UserMessage[];
};

const builtinPolicies = new Map<string, Policy>([
  [DEFAULT_CONTEXT_STRATEGY, {
    checkpointDetails: {},
    autoCompactAt: (limits) =>
      Math.max(1, Math.min(piDesktopAutoCompactionThreshold(limits.inputLimit), limits.hardLimit)),
    project: async ({ messages }) => ({ messages }),
    retain: (users, active) => active ? users.slice(-1) : [],
  }],
  [CODEX_CONTEXT_STRATEGY, {
    checkpointDetails: { retainedTailShape: CODEX_USER_TAIL_SHAPE },
    autoCompactAt: (limits) =>
      Math.max(1, Math.min(codexAutoCompactionThreshold(limits.inputLimit), limits.hardLimit)),
    project: async ({ messages }) => ({ messages }),
    retain: (users) => users.map((user) => ({ ...user, content: userMessageTextForCheckpoint(user) })),
  }],
]);

type Registration = {
  extensionId: string;
  pluginId: string;
  strategyId: string;
  definition: ContextStrategy;
  api: Pick<ContextStrategyScope, "registerTool" | "on">;
};

export class ContextCoordinator {
  readonly id: string;
  private readonly host: RuntimeHost;
  private readonly sessionId: string;
  private readonly budgetFor: BudgetFor;
  private readonly policy: Policy;
  private readonly registrations: Registration[] = [];
  private readonly lifetime = new AbortController();
  private lifecycle = new HandlerLifecycle();
  private active?: Registration;
  private activating?: ContextStrategy;
  private prompt?: string;
  private sealed = false;

  constructor(id: string | undefined, host: RuntimeHost, sessionId: string, budgetFor: BudgetFor) {
    this.host = host;
    this.sessionId = sessionId;
    this.budgetFor = budgetFor;
    this.id = id ?? DEFAULT_CONTEXT_STRATEGY;
    const builtin = builtinPolicies.get(this.id);
    this.policy = builtin ?? {
      project: (input, signal) => this.projectExtension(input, signal),
      retain: () => [],
    };
  }

  get usesCheckpoints() {
    return this.policy.checkpointDetails !== undefined;
  }

  get checkpointDetails() {
    return this.policy.checkpointDetails;
  }

  matches(id?: string) {
    return this.id === (id ?? DEFAULT_CONTEXT_STRATEGY);
  }

  autoCompactThreshold(
    budget: Pick<ContextBudget, "hardLimit"> &
      Partial<Pick<ContextBudget, "inputLimit" | "autoCompactAt" | "contextWindow" | "requestHeadroom">>,
  ): number {
    if (this.policy.autoCompactAt && typeof budget.inputLimit === "number" && Number.isFinite(budget.inputLimit) && budget.inputLimit > 0) {
      return this.policy.autoCompactAt({ inputLimit: budget.inputLimit, hardLimit: budget.hardLimit });
    }
    return automaticCompactionThresholdFor(budget, this.usesCheckpoints ? this.id : undefined);
  }

  retain(messages: AgentMessage[], active: boolean) {
    return this.policy.retain(messages.filter((message): message is UserMessage => message.role === "user"), active);
  }

  register(spec: TrustedExtensionSpec, definition: ContextStrategy, api: Registration["api"]) {
    const strategyId = definition?.id;
    if (this.sealed || spec.source !== "plugin" || !spec.pluginId || typeof definition?.project !== "function" ||
        !spec.contextStrategies?.some((item) => item.apiVersion === 1 && item.id === strategyId)) {
      throw new Error("Undeclared context strategy");
    }
    if (pluginStrategyKey(spec.pluginId, strategyId) !== this.id) return;
    this.registrations.push({ pluginId: spec.pluginId, extensionId: spec.id, strategyId, definition, api });
  }

  async activate(loaded: ReadonlyMap<string, unknown>, lifecycle: HandlerLifecycle) {
    this.sealed = true;
    this.lifecycle = lifecycle;
    const selected = this.registrations.filter((item) => loaded.has(item.extensionId));
    const registration = selected[0];
    if (!registration || selected.length !== 1 || this.usesCheckpoints) return;
    const { definition, api } = registration;
    this.activating = definition;
    const staged: Array<() => void> = [];
    await lifecycle.run(async () => {
      const signal = lifecycle.operationSignal;
      const scope: ContextStrategyScope = {
        signal: this.lifetime.signal,
        setPrompt: (text) => {
          signal.throwIfAborted();
          if (typeof text !== "string" || Buffer.byteLength(text) > 8192) throw new Error("Invalid context prompt");
          this.prompt = text;
        },
        registerTool: (tool) => {
          signal.throwIfAborted();
          staged.push(() => api.registerTool(tool));
        },
        on: (event, handler) => {
          signal.throwIfAborted();
          if (!isKnownExtensionEvent(event) || TRUSTED_EXTENSION_EVENT_CAPABILITIES[event] !== "notification") {
            throw new Error("Strategy scope only accepts notification handlers");
          }
          staged.push(() => api.on(event, handler));
        },
      };
      await definition.activate?.(scope);
      signal.throwIfAborted();
      for (const install of staged) install();
    }, AbortSignal.any([lifecycle.signal, this.lifetime.signal]), TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS).catch(async (error: unknown) => {
      await this.dispose();
      throw error;
    });
    this.lifetime.signal.throwIfAborted();
    this.active = registration;
  }

  async dispose() {
    this.lifetime.abort();
    const definition = this.activating;
    this.active = undefined;
    this.prompt = undefined;
    this.activating = undefined;
    if (definition?.deactivate) await this.lifecycle.run(() => definition.deactivate?.(), this.lifecycle.signal, TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS);
  }

  project(input: Input, signal?: AbortSignal) {
    return this.policy.project(input, signal);
  }

  private async projectExtension({ messages, reason }: Input, signal?: AbortSignal) {
    const registration = this.active;
    if (!registration) throw strategyFailure();
    const { definition, pluginId, strategyId } = registration;
    const budget = this.budgetFor(messages, "history");
    const stop = AbortSignal.any([this.lifetime.signal, this.lifecycle.signal, ...(signal ? [signal] : [])]);
    const manual = reason === "manual";
    const units = contextUnits(messages, manual);
    const request: ContextStrategyRequest = {
      reason, entries: units.map((unit) => unit.view),
      budget: { tokens: budget.tokens, hardLimit: budget.hardLimit, compactAt: this.autoCompactThreshold(budget) },
    };
    try {
      return await this.lifecycle.run(async () => {
        const operation = this.lifecycle.operationSignal;
        const resources = await strategyContext(this.host, { sessionId: this.sessionId, pluginId, strategyId }, operation);
        const plan = structuredClone(await definition.project(request, resources.context));
        operation.throwIfAborted();
        const result = applyContextPlan(units, plan, manual);
        if (reason === "requested" && !plan.operations.length) throw new Error("Explicit compression returned an empty plan");
        if (this.prompt && !manual) {
          const index = result.messages.findIndex((message) => message.role !== "system");
          if (index >= 0) result.messages.splice(index, 0, {
            role: "user", timestamp: result.messages[index]!.timestamp,
            content: `Context strategy guidance (plugin):\n${JSON.stringify(this.prompt)}`,
          });
        }
        const projected = plan.operations.length || (this.prompt && !manual)
          ? this.budgetFor(result.messages, "projection") : budget;
        if (projected.tokens >= budget.hardLimit) throw new LocalRequestError("context-validation");
        const strategyState = resources.stage();
        if (manual) return { ...result, strategyState };
        await this.host.call(strategyState.values ? "contextStrategy.write" : "contextStrategy.validate", {
          sessionId: this.sessionId, ...strategyState,
        });
        operation.throwIfAborted();
        return result;
      }, stop, TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS);
    } catch {
      stop.throwIfAborted();
      throw strategyFailure();
    }
  }
}
