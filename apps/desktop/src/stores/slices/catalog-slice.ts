import { currentWorkPanelContext } from "./work-panel-slice";
import { receiveFileManagerEntry } from "../../lib/project-file-manager-tab";
import { desktopFeatures } from "../../../product-features.ts";
import { rememberModelInList, saveRecentModels } from "../../lib/recent-models";
import {
  OAUTH_AUTH_KIND,
  type AppNotification,
  type ModelInfo,
  type SessionSummary,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteSession, safeSessionSummary } from "../../lib/remote-session-safety";
import { latestSessionOutcomes } from "../../lib/sidebar-session-status";
import type { AppState } from "../app-state";
import { providerModelRetryDelayMs, type CatalogRuntime } from "../runtime/catalog-runtime";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

export type CatalogSliceDependencies = StoreAccess & {
  catalogRuntime: CatalogRuntime;
  allowLiveModelDiscovery?: boolean;
  sessionRuntime: SessionRuntime;
  decorateSessions: (
    sessions: SessionSummary[],
    meta: AppState["sessionMeta"],
  ) => SessionSummary[];
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
};

export function createCatalogSlice({
  get,
  set,
  catalogRuntime,
  allowLiveModelDiscovery = desktopFeatures.onlineServices,
  sessionRuntime,
  decorateSessions,
  withoutRecordKey,
}: CatalogSliceDependencies): Pick<
  AppState,
  | "rememberModel"
  | "refreshProviders"
  | "refreshProviderModelsFromCache"
  | "loadProviderModels"
  | "refreshPlugins"
  | "refreshPluginThemes"
  | "refreshPluginViews"
  | "refreshNotifications"
  | "receiveNotification"
  | "markNotificationRead"
  | "markAllNotificationsRead"
  | "clearNotifications"
  | "openNotification"
  | "acknowledgeSessionOutcome"
> {
  let pluginViewRefresh: object | undefined;
  const setProviderModels = (providerId: string, models: ModelInfo[]) => set((state) => ({
    providerModels: { ...state.providerModels, [providerId]: models },
  }));
  const currentLoad = (providerId: string, generation: number, load: Promise<void>) =>
    generation === catalogRuntime.providerGeneration() && catalogRuntime.providerModelLoads.get(providerId) === load;

  return {
    rememberModel: (model) => {
      const recentModels = rememberModelInList(get().recentModels, model);
      set({ recentModels });
      try {
        saveRecentModels(recentModels);
      } catch (error) {
        console.warn("Could not persist recent model selection", error);
      }
    },
    refreshProviders: async () => {
      const generation = catalogRuntime.beginProviderRefresh();
      const inventory = sessionRuntime.trackSessionInventory();
      try {
        const [providers, sessions, settings, onboarding] = await Promise.all([
          api.listProviders(),
          api.listSessions(),
          api.getSettings(),
          api.getOnboarding(),
        ]);
        if (generation !== catalogRuntime.providerGeneration()) return;
        set((state) => {
          const next = sessions.sessions.filter(({ id }) => !inventory.removed.has(id)).map(safeSessionSummary);
          const active = state.sessions.find(session => session.id === state.activeSessionId);
          if (active && isRemoteSession(active) && !next.some(session => session.id === active.id)) {
            next.push(safeSessionSummary(active));
          }
          return {
            providers: providers.providers,
            providerModels: {},
            sessions: decorateSessions(next, state.sessionMeta),
            settings,
            onboarding,
          };
        });
      } finally {
        inventory.finish();
      }
    },

    refreshProviderModelsFromCache: async (providerId) => {
      const provider = get().providers.find(({ id }) => id === providerId);
      if (!provider || provider.authKind === OAUTH_AUTH_KIND) return;
      const { providerModelLoads } = catalogRuntime;
      const generation = catalogRuntime.providerGeneration();
      const previous = providerModelLoads.get(providerId);
      const load: Promise<void> = Promise.resolve().then(async () => {
        // Supersede old cache reads, but wait for any live picker write to settle.
        if (allowLiveModelDiscovery && previous) await previous;
        if (!currentLoad(providerId, generation, load)) return;
        const { models } = await api.listProviderModels({ providerId, source: "cache" });
        if (currentLoad(providerId, generation, load)) setProviderModels(providerId, models);
      }).catch((error) => {
        console.warn("Could not reload saved provider models", error);
      });
      providerModelLoads.set(providerId, load);
      try {
        await load;
      } finally {
        if (providerModelLoads.get(providerId) === load) providerModelLoads.delete(providerId);
      }
    },

    loadProviderModels: async (providerId) => {
      const { refreshedProviderModels, providerModelLoads, providerModelRetry } = catalogRuntime;
      if (refreshedProviderModels.has(providerId)) return;
      // A failed discovery waits out its backoff; this also stops callers that
      // were coalesced onto the failed load from each starting another probe.
      const retry = providerModelRetry.get(providerId);
      if (retry && Date.now() < retry.retryAt) return;
      const generation = catalogRuntime.providerGeneration();
      const existing = providerModelLoads.get(providerId);
      if (existing) {
        await existing;
        if (providerModelLoads.get(providerId) === existing) {
          providerModelLoads.delete(providerId);
        }
        if (!refreshedProviderModels.has(providerId)) {
          await get().loadProviderModels(providerId);
        }
        return;
      }

      const load: Promise<void> = Promise.resolve().then(async () => {
        if (!currentLoad(providerId, generation, load)) return;
        let hydrated = (get().providerModels[providerId]?.length ?? 0) > 0;
        if (!hydrated) {
          try {
            const cached = await api.listProviderModels({
              providerId,
              source: "cache",
            });
            if (!currentLoad(providerId, generation, load)) return;
            hydrated = cached.models.length > 0;
            setProviderModels(providerId, cached.models);
          } catch {
            // Continue to live discovery when the local cache is unavailable.
            if (!currentLoad(providerId, generation, load)) return;
          }
        }

        // Opening the model picker must not probe every saved provider in Pie Code.
        if (!allowLiveModelDiscovery) {
          if (hydrated && generation === catalogRuntime.providerGeneration()) {
            refreshedProviderModels.add(providerId);
          }
          return;
        }

        let discovered = false;
        try {
          const refreshed = await api.listProviderModels({
            providerId,
            source: "refresh",
          });
          if (!currentLoad(providerId, generation, load)) return;
          // Main reports a failed live sweep as `error` beside whatever
          // fallback it could offer, rather than throwing.
          discovered = !refreshed.error;
          if (refreshed.models.length > 0 && (refreshed.source !== "fallback" || !hydrated)) {
            setProviderModels(providerId, refreshed.models);
          }
        } catch {
          // Keep the cached catalog; the menu already has a usable fallback.
        } finally {
          if (currentLoad(providerId, generation, load)) {
            if (discovered) {
              refreshedProviderModels.add(providerId);
              providerModelRetry.delete(providerId);
            } else {
              const failures = (providerModelRetry.get(providerId)?.failures ?? 0) + 1;
              providerModelRetry.set(providerId, {
                failures,
                retryAt: Date.now() + providerModelRetryDelayMs(failures),
              });
            }
          }
        }
      });
      providerModelLoads.set(providerId, load);
      try {
        await load;
      } finally {
        if (providerModelLoads.get(providerId) === load) {
          providerModelLoads.delete(providerId);
        }
      }
    },

    refreshPlugins: async () => {
      const existing = catalogRuntime.getPluginRefresh();
      if (existing) return existing;
      const load = (async () => {
        const plugins = await api.listPlugins();
        set({ plugins: plugins.plugins });
      })();
      catalogRuntime.setPluginRefresh(load);
      try {
        await load;
      } finally {
        if (catalogRuntime.getPluginRefresh() === load) {
          catalogRuntime.setPluginRefresh(null);
        }
      }
    },

    refreshPluginThemes: async () => {
      try {
        set({ pluginThemes: await api.listPluginThemes() });
      } catch {
        set({ pluginThemes: [] });
      }
    },

    refreshPluginViews: async () => {
      const request = {};
      pluginViewRefresh = request;
      const projectPath = get().activeProjectPath;
      try {
        const pluginViews = await api.listPluginViews();
        if (pluginViewRefresh !== request || get().activeProjectPath !== projectPath) return;
        const state = get();
        const id = state.activeSessionId;
        const context = id ? (state.workPanelContexts[id] ?? currentWorkPanelContext(state)) : null;
        const received = context && (!state.selectingSessionId || state.selectingSessionId === id)
          ? receiveFileManagerEntry({ ...state, pluginViews }, state.sessions.find((s) => s.id === id), context)
          : null;
        set({ pluginViews, ...(received && id ? {
          fileManagerTabReceipts: received.receipts,
          workPanelContexts: { ...state.workPanelContexts, [id]: received.context },
          workPanelTabs: received.context.tabs,
          activeWorkPanelTabId: received.context.activeTabId,
        } : {}) });
      } catch {
        if (pluginViewRefresh === request && get().activeProjectPath === projectPath) {
          set({ pluginViews: [] });
        }
      } finally {
        if (pluginViewRefresh === request) pluginViewRefresh = undefined;
      }
    },

    refreshNotifications: async () => {
      const generation = catalogRuntime.notificationGeneration();
      const result = await api.listNotifications({ limit: 200 });
      if (generation !== catalogRuntime.notificationGeneration()) return;
      const clearedAt = catalogRuntime.notificationClearedAt();
      const readBefore = catalogRuntime.notificationReadBefore();
      const readIds = catalogRuntime.notificationReadIds;
      const touchedSessionIds = new Set(
        result.notifications.map((notification) => notification.sessionId),
      );
      const notifications = result.notifications
        .filter((notification) => {
          const createdAt = Date.parse(notification.createdAt);
          return !(
            clearedAt !== null &&
            Number.isFinite(createdAt) &&
            createdAt <= clearedAt
          );
        })
        .map((notification) => {
          const createdAt = Date.parse(notification.createdAt);
          const acknowledgedById = readIds.has(notification.id);
          const acknowledgedByTime =
            readBefore !== null &&
            Number.isFinite(createdAt) &&
            createdAt <= readBefore;
          if (
            (acknowledgedById || acknowledgedByTime) &&
            !notification.readAt
          ) {
            const acknowledgedAt =
              acknowledgedByTime && readBefore !== null
                ? readBefore
                : Date.now();
            return {
              ...notification,
              readAt: new Date(acknowledgedAt).toISOString(),
            };
          }
          return notification;
        });
      const rawUnreadCount = result.notifications.reduce(
        (count, notification) => count + (notification.readAt ? 0 : 1),
        0,
      );
      const effectiveUnreadCount = notifications.reduce(
        (count, notification) => count + (notification.readAt ? 0 : 1),
        0,
      );
      set((state) => {
        const sessionOutcomes = { ...state.sessionOutcomes };
        for (const sessionId of touchedSessionIds) {
          delete sessionOutcomes[sessionId];
        }
        Object.assign(sessionOutcomes, latestSessionOutcomes(notifications));
        return {
          notifications,
          // Host count includes rows hidden by a local acknowledgement
          // watermark; adjust only for rows present in this response.
          unreadNotificationCount: Math.max(
            0,
            result.unreadCount - rawUnreadCount + effectiveUnreadCount,
          ),
          sessionOutcomes,
        };
      });
    },

    receiveNotification: (notification: AppNotification) => {
      const createdAt = Date.parse(notification.createdAt);
      const clearedAt = catalogRuntime.notificationClearedAt();
      const readBefore = catalogRuntime.notificationReadBefore();
      if (
        !Number.isFinite(createdAt) ||
        catalogRuntime.notificationReadIds.has(notification.id) ||
        (clearedAt !== null && createdAt <= clearedAt) ||
        (readBefore !== null && createdAt <= readBefore) ||
        get().notifications.some((item) => item.id === notification.id)
      ) {
        return false;
      }
      // A notification event is a state mutation too. Invalidate any list
      // request that was already in flight so its older snapshot cannot erase
      // this newly accepted row when it resolves.
      catalogRuntime.invalidateNotificationRefresh();
      set((state) => {
        const notifications = [notification, ...state.notifications].slice(0, 200);
        return {
          notifications,
          sessionOutcomes: {
            ...state.sessionOutcomes,
            [notification.sessionId]:
              notification.kind === "task.failed" ? "failed" : "completed",
          },
          unreadNotificationCount:
            state.unreadNotificationCount + (notification.readAt ? 0 : 1),
        };
      });
      return true;
    },

    markNotificationRead: async (id) => {
      const item = get().notifications.find((notification) => notification.id === id);
      if (!item || item.readAt) return;
      const generation = catalogRuntime.invalidateNotificationRefresh();
      try {
        await api.markNotificationRead(id);
      } catch (error) {
        if (generation === catalogRuntime.notificationGeneration()) {
          await get().refreshNotifications().catch(() => undefined);
        }
        throw error;
      }
      catalogRuntime.rememberNotificationRead(id);
      const readAt = new Date().toISOString();
      set((state) => {
        const notifications = state.notifications.map((notification) =>
          notification.id === id ? { ...notification, readAt } : notification,
        );
        const sessionId = state.notifications.find(
          (notification) => notification.id === id,
        )?.sessionId;
        const sessionOutcomes = { ...state.sessionOutcomes };
        if (sessionId) {
          delete sessionOutcomes[sessionId];
          Object.assign(
            sessionOutcomes,
            latestSessionOutcomes(
              notifications.filter(
                (notification) => notification.sessionId === sessionId,
              ),
            ),
          );
        }
        return {
          notifications,
          unreadNotificationCount: Math.max(
            0,
            state.unreadNotificationCount - 1,
          ),
          sessionOutcomes,
        };
      });
    },

    markAllNotificationsRead: async () => {
      if (get().unreadNotificationCount === 0) return;
      const acknowledgedIds = new Set(
        get()
          .notifications.filter((notification) => !notification.readAt)
          .map((notification) => notification.id),
      );
      const requestedAt = Date.now();
      const generation = catalogRuntime.invalidateNotificationRefresh();
      try {
        await api.markAllNotificationsRead();
      } catch (error) {
        if (generation === catalogRuntime.notificationGeneration()) {
          await get().refreshNotifications().catch(() => undefined);
        }
        throw error;
      }
      const readAtMs = requestedAt;
      const readAt = new Date(readAtMs).toISOString();
      for (const id of acknowledgedIds) {
        catalogRuntime.rememberNotificationRead(id);
      }
      catalogRuntime.setNotificationReadBefore(readAtMs);
      set((state) => {
        const notifications = state.notifications.map((notification) =>
          notification.readAt || !acknowledgedIds.has(notification.id)
            ? notification
            : { ...notification, readAt },
        );
        const acknowledgedSessionIds = new Set(
          state.notifications
            .filter((notification) => acknowledgedIds.has(notification.id))
            .map((notification) => notification.sessionId),
        );
        const sessionOutcomes = { ...state.sessionOutcomes };
        for (const sessionId of acknowledgedSessionIds) {
          delete sessionOutcomes[sessionId];
        }
        Object.assign(
          sessionOutcomes,
          latestSessionOutcomes(
            notifications.filter((notification) =>
              acknowledgedSessionIds.has(notification.sessionId),
            ),
          ),
        );
        return {
          notifications,
          unreadNotificationCount: notifications.reduce(
            (count, notification) => count + (notification.readAt ? 0 : 1),
            0,
          ),
          sessionOutcomes,
        };
      });
    },

    clearNotifications: async () => {
      const requestedAt = Date.now();
      const generation = catalogRuntime.invalidateNotificationRefresh();
      try {
        await api.clearNotifications();
      } catch (error) {
        // A failed clear must leave the local inbox usable. The generation
        // invalidation above intentionally discards any older list response;
        // fetch a current snapshot before surfacing the original error.
        if (generation === catalogRuntime.notificationGeneration()) {
          await get().refreshNotifications().catch(() => undefined);
        }
        throw error;
      }
      catalogRuntime.setNotificationClearedAt(requestedAt);
      catalogRuntime.setNotificationReadBefore(requestedAt);
      set({ notifications: [], unreadNotificationCount: 0, sessionOutcomes: {} });
      // A turn that completed after the clear began is a legitimate new result.
      // Reconcile once so it is not lost if its event raced the clear request.
      await get().refreshNotifications();
    },

    openNotification: async (id) => {
      const intent = sessionRuntime.beginNavigationIntent();
      const notification = get().notifications.find((item) => item.id === id);
      if (!notification) return;
      await get().markNotificationRead(id);
      if (!sessionRuntime.navigationIntentIsCurrent(intent)) return;
      await get().selectSession(notification.sessionId, {
        navigationIntent: intent,
      });
    },

    acknowledgeSessionOutcome: async (sessionId) => {
      set((state) =>
        state.sessionOutcomes[sessionId]
          ? { sessionOutcomes: withoutRecordKey(state.sessionOutcomes, sessionId) }
          : {},
      );
      const unread = get().notifications.filter(
        (item) => item.sessionId === sessionId && !item.readAt,
      );
      for (const item of unread) {
        await get().markNotificationRead(item.id);
      }
    },
  };
}
