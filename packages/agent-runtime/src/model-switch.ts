import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { ModelSwitchStatus, SessionThinkingLevel } from "@pi-desktop/shared";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { clampThinkingLevel } from "./thinking-level.js";

/** One logical request owns this binding, including all transport/recovery retries. */
export type RequestModelBinding = {
  provider: RuntimeProviderConfig;
  model: Model<Api>;
  models: Models;
  thinkingLevel: SessionThinkingLevel;
  fastMode: boolean;
  selection?: ModelSwitchStatus;
};

export function requestModelBinding(
  provider: RuntimeProviderConfig,
  thinkingLevel: SessionThinkingLevel,
  fastMode: boolean,
): RequestModelBinding {
  const frozenProvider = { ...provider, headers: provider.headers ? { ...provider.headers } : undefined };
  const model = buildProviderModel(frozenProvider);
  return { provider: frozenProvider, model, models: createProviderModels(frozenProvider, model),
    thinkingLevel: clampThinkingLevel(frozenProvider, thinkingLevel), fastMode };
}

/** Staging never mutates a running request, tools, history or child agents. */
export class ModelSwitchLifecycle {
  private pending?: RequestModelBinding;
  private latest?: ModelSwitchStatus;
  private retry?: RequestModelBinding;
  private request?: RequestModelBinding;
  private release?: { turnId: string; settled: true };

  get status(): ModelSwitchStatus | undefined { return this.latest; }
  get active(): RequestModelBinding | undefined { return this.request; }
  get providerIds(): string[] { return [this.pending?.provider.id, this.request?.provider.id, this.retry?.provider.id]
    .filter((id): id is string => id !== undefined); }

  stage(turnId: string, version: number, binding: RequestModelBinding): ModelSwitchStatus {
    if (!Number.isSafeInteger(version) || version < 1) throw new Error("Invalid model selection version");
    if (this.latest?.turnId === turnId && version <= this.latest.version) {
      throw new Error("Stale model selection version");
    }
    const selection: ModelSwitchStatus = { turnId, version, providerId: binding.provider.id,
      modelId: binding.model.id, thinkingLevel: binding.thinkingLevel, state: "queued" };
    this.pending = { ...binding, selection };
    this.latest = selection;
    return selection;
  }

  /** Preparation may await; preview never consumes or acknowledges a selection. */
  preview(fallback: () => RequestModelBinding): RequestModelBinding {
    return this.retry ?? this.pending ?? fallback();
  }

  /** Called synchronously at the start of prepareRequest, before any await. */
  begin(fallback: () => RequestModelBinding): RequestModelBinding {
    const binding = this.preview(fallback);
    if (!this.retry) this.pending = undefined;
    this.retry = undefined;
    this.request = binding;
    return binding;
  }

  recover(): void { this.retry = this.request; }

  openTurn(): void { this.release = undefined; }

  settle(turnId: string): void {
    this.clear(turnId);
    this.release = { turnId, settled: true };
  }

  /** Late child cleanup can only reduce grants under the settled turn's identity. */
  bindingTarget(childrenPending: boolean): ModelSwitchStatus | { turnId: string; settled: true; childrenPending?: true } | undefined {
    return this.release ? { ...this.release, ...(childrenPending ? { childrenPending: true } : {}) } : this.latest;
  }

  dispatched(binding: RequestModelBinding): ModelSwitchStatus | undefined {
    return this.transition(binding, { state: "applied" });
  }

  failed(binding: RequestModelBinding, error: string): ModelSwitchStatus | undefined {
    return this.transition(binding, { state: "failed", error });
  }

  private transition(binding: RequestModelBinding, outcome: { state: "applied" } | { state: "failed"; error: string }): ModelSwitchStatus | undefined {
    const selection = binding.selection;
    if (!selection || this.latest?.version !== selection.version ||
        this.latest.turnId !== selection.turnId || this.latest.state !== "queued") return;
    this.latest = { ...selection, ...outcome };
    return this.latest;
  }

  clear(turnId?: string): void {
    if (!turnId || this.pending?.selection?.turnId === turnId) this.pending = undefined;
    if (!turnId || this.latest?.turnId === turnId) this.latest = undefined;
    this.retry = undefined;
    if (!turnId || this.request?.selection?.turnId === turnId) this.request = undefined;
  }
}
