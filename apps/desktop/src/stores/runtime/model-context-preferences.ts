import { modelWireIdsEqual, type ModelBinding } from "@pi-desktop/shared";
import { createLatestCommitQueue } from "../../features/chat/composer/thinking-commit-queue";
import { api } from "../../lib/api";
import { composerModelBinding } from "../../lib/composer-models";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import type { StoreAccess } from "../slices/types";

type Change = { percent: number; sessionId?: string; turnId?: string };
const keyFor = (providerId: string, modelId: string) => JSON.stringify([providerId, modelId.trim().toLowerCase()]);

export function createModelContextPreferences({ get, set }: StoreAccess) {
  function writer(providerId: string, modelId: string, initial?: ModelBinding) {
    let saved = initial;
    let latest: Change;
    let pending: Promise<boolean>;
    const key = keyFor(providerId, modelId);
    const publish = (percent?: number | null) => set(state => ({
      providers: state.providers.map(provider => {
        if (provider.id !== providerId) return provider;
        const binding = composerModelBinding(provider, modelId);
        if (!binding) return !initial && saved ? { ...provider, models: [...provider.models, saved] } : provider;
        return { ...provider, models: provider.models.map(model => model === binding
          ? { ...model, contextWindowPercent: percent === 100 ? undefined : percent } : model) };
      }),
    }));
    const report = (error: unknown) => get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    const queue = createLatestCommitQueue<Change>({
      async send(change) {
        try {
          const result = await api.setModelContextPercent({ providerId, modelId, percent: change.percent });
          saved = composerModelBinding(result.provider, modelId);
        } catch (error) {
          if (change === latest) throw error;
          report(error);
          return;
        }
        if (change !== latest) return;
        publish(saved?.contextWindowPercent);
        const state = get();
        const provider = state.providers.find(item => item.id === providerId);
        if (!provider?.enabled || provider.ownerPluginId || !composerModelBinding(provider, modelId)) return;
        const id = change.sessionId;
        if (!id || id !== state.activeSessionId || !state.runningSessions[id] ||
            state.agentStatuses[id]?.currentTurnId !== change.turnId) return;
        const session = state.sessions.find(item => item.id === id);
        if (!session || isRemoteSession(session) || session.source === "pi-native" ||
            session.providerId !== providerId || !modelWireIdsEqual(session.modelId ?? "", modelId)) return;
        try {
          await state.configureActiveSession({ mode: session.mode, providerId, modelId, thinkingLevel: session.thinkingLevel }, id);
        } catch (error) {
          report(error);
        }
      },
      onError(error) {
        publish(saved?.contextWindowPercent);
        report(error);
      },
    });
    return {
      get pending() { return pending; },
      commit(change: Change) {
        latest = change;
        publish(change.percent);
        pending = queue.commit(change).finally(() => {
          if (change === latest) writers.delete(key);
        });
        return pending;
      },
    };
  }
  const writers = new Map<string, ReturnType<typeof writer>>();
  return {
    setModelContextPercent(providerId: string, modelId: string, percent: number) {
      const state = get();
      const sessionId = state.activeSessionId;
      const session = state.sessions.find(item => item.id === sessionId);
      const provider = state.providers.find(item => item.id === providerId);
      if (!provider || provider.ownerPluginId || !provider.enabled || (sessionId && (!session ||
          session.source === "pi-native" || isRemoteSession(session) || !sessionAllows(session, "canConfigureModel") ||
          state.pendingPlans[sessionId]?.status === "pending"))) return Promise.resolve(false);
      const key = keyFor(providerId, modelId);
      const target = writers.get(key) ?? writer(providerId, modelId, composerModelBinding(provider, modelId));
      writers.set(key, target);
      return target.commit({ percent, sessionId, turnId: sessionId ? state.agentStatuses[sessionId]?.currentTurnId : undefined });
    },
    pendingModelContextSave(sessionId: string) {
      if (!writers.size) return;
      const state = get();
      const session = state.sessions.find(item => item.id === sessionId);
      const providerId = session?.providerId ?? state.settings?.defaultProviderId;
      const modelId = session?.modelId ?? state.settings?.defaultModelId;
      if (providerId && modelId) return writers.get(keyFor(providerId, modelId))?.pending;
    },
  };
}
