import { currentWorkPanelContext } from "./work-panel-slice";
import { createModelContextPreferences } from "../runtime/model-context-preferences";
import { receiveFileManagerEntry } from "../../lib/project-file-manager-tab";
import { rememberModelInList, saveRecentModels } from "../../lib/recent-models";
import type { AppNotification, LiveContextWindowEntry } from "@pi-desktop/shared";
import { canonicalEndpointUrl, isLocalEngineBaseUrl, modelWireIdsEqual } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { reconcileSessionList } from "../helpers/store-helpers";
import { latestSessionOutcomes } from "../../lib/sidebar-session-status";
import type { AppState } from "../app-state";
import { providerModelRetryDelayMs, type CatalogRuntime } from "../runtime/catalog-runtime";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";
import { liveContextEvidenceStartedAt, liveContextKey, reconcileLiveContextWindows } from "../../lib/live-context";

export type CatalogSliceDependencies = StoreAccess & {
  catalogRuntime: CatalogRuntime;
  sessionRuntime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
};

export function createCatalogSlice({
  get,
  set,
  catalogRuntime,
  sessionRuntime,
  withoutRecordKey,
}: CatalogSliceDependencies): Pick<
  AppState,
  | "rememberModel"
  | "refreshProviders"
  | "setModelContextPercent"
  | "pendingModelContextSave"
  | "loadProviderModels"
  | "setLiveContextWindow"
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
  return {
    ...createModelContextPreferences({ get, set }),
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
      const refreshStartedAt = Date.now();
      const generation = catalogRuntime.beginProviderRefresh();
      const [providers, sessions, settings, onboarding] = await Promise.all([
        api.listProviders(),
        api.listSessions(),
        api.getSettings(),
        api.getOnboarding(),
      ]);
      if (generation !== catalogRuntime.providerGeneration()) return;
      catalogRuntime.completeLiveContextRefresh(undefined, refreshStartedAt);
      set(state => ({
        providers: providers.providers,
        providerModels: {},
        liveContextWindows: {},
        sessions: reconcileSessionList(sessions.sessions, state, sessionRuntime),
        settings,
        onboarding,
      }));
      if (get().ready) get().scanSessionAutoArchive({ runningSessionIds: sessions.runningSessionIds });
    },

    setLiveContextWindow: (providerId, modelId, contextWindow, metadata, probeStartedAt) => {
      const rounded = Math.round(contextWindow);
      if (!Number.isSafeInteger(rounded) || rounded <= 0) return;
      set((state) => {
        const provider = state.providers?.find((candidate) => candidate.id === providerId);
        const binding = provider?.models?.find((candidate) =>
          modelWireIdsEqual(candidate.id, modelId));
        if (binding?.contextWindowSource === "user") return {};
        const metadataObject = typeof metadata === "object" && metadata !== null
          ? metadata
          : undefined;
        const metadataBaseUrl = typeof metadata === "string"
          ? metadata
          : typeof metadataObject?.baseUrl === "string"
            ? metadataObject.baseUrl
            : "";
        const baseUrl = metadataBaseUrl.trim();
        const rawProbeStartedAt = probeStartedAt ?? metadataObject?.probeStartedAt;
        const hasProbeStartedAt = rawProbeStartedAt !== undefined;
        if (hasProbeStartedAt && (
          typeof rawProbeStartedAt !== "number" ||
          !Number.isFinite(rawProbeStartedAt) ||
          rawProbeStartedAt < 0
        )) return {};
        const providerBaseUrl = provider?.baseUrl?.trim() ?? "";
        if (baseUrl && (
          !providerBaseUrl ||
          canonicalEndpointUrl(baseUrl) !== canonicalEndpointUrl(providerBaseUrl)
        )) return {};
        const key = liveContextKey(providerId, modelId);
        const current = state.liveContextWindows?.[key];
        const currentEvidenceAt = liveContextEvidenceStartedAt(current);
        const cutoff = catalogRuntime.liveContextRefreshCutoff(providerId);
        if (rawProbeStartedAt !== undefined) {
          if (cutoff !== null && rawProbeStartedAt <= cutoff) return {};
          if (currentEvidenceAt !== undefined && rawProbeStartedAt <= currentEvidenceAt) return {};
        } else {
          // Unversioned legacy calls are not fresh probe evidence. Preserve the
          // three-argument API only when it agrees with the latest catalog.
          if (currentEvidenceAt !== undefined) return {};
          if (cutoff !== null) {
            const known = state.providerModels?.[providerId]?.find((candidate) =>
              modelWireIdsEqual(candidate.modelId, modelId))?.contextWindow;
            if (known !== rounded) return {};
          }
        }
        const hasMetadata = typeof metadata === "string" || metadataObject !== undefined;
        const ownerBaseUrl = baseUrl || providerBaseUrl;
        const entry: LiveContextWindowEntry = ownerBaseUrl || hasMetadata
          ? {
              contextWindow: rounded,
              ...(ownerBaseUrl ? { baseUrl: ownerBaseUrl } : {}),
              ...(hasProbeStartedAt ? { probeStartedAt: rawProbeStartedAt } : {}),
            }
          : rounded;
        return {
          liveContextWindows: {
            ...(state.liveContextWindows ?? {}),
            [key]: entry,
          },
        };
      });
    },
    loadProviderModels: async (providerId) => {
      const { refreshedProviderModels, providerModelLoads, providerModelRetry } = catalogRuntime;
      const provider = get().providers.find((candidate) => candidate.id === providerId);
      const requestedEndpoint = canonicalEndpointUrl(provider?.baseUrl);
      const endpointIsCurrent = () => {
        const currentProvider = get().providers.find((candidate) => candidate.id === providerId);
        if (!currentProvider && provider) return false;
        return canonicalEndpointUrl(currentProvider?.baseUrl) === requestedEndpoint;
      };
      const isLocalEngine = isLocalEngineBaseUrl(provider?.baseUrl);
      if (refreshedProviderModels.has(providerId) && !isLocalEngine) return;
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

      const load = (async () => {
        let hydrated = (get().providerModels[providerId]?.length ?? 0) > 0;
        if (!hydrated) {
          try {
            const cached = await api.listProviderModels({
              providerId,
              source: "cache",
            });
            if (generation !== catalogRuntime.providerGeneration() || !endpointIsCurrent()) return;
            hydrated = cached.models.length > 0;
            set((state) => ({
              providerModels: {
                ...state.providerModels,
                [providerId]: cached.models,
              },
            }));
          } catch {
            // Continue to live discovery when the local cache is unavailable.
          }
        }

        let discovered = false;
        let endpointChanged = false;
        try {
          const refreshStartedAt = Date.now();
          const refreshed = await api.listProviderModels({
            providerId,
            source: "refresh",
          });
          if (generation !== catalogRuntime.providerGeneration()) return;
          if (!endpointIsCurrent()) {
            endpointChanged = true;
            return;
          }
          // Main reports a failed live sweep as `error` beside whatever
          // fallback it could offer, rather than throwing.
          discovered = !refreshed.error;
          const remoteDiscovered = refreshed.source === "remote" && !refreshed.error;
          if (remoteDiscovered) {
            catalogRuntime.completeLiveContextRefresh(providerId, refreshStartedAt);
          }
          const shouldSetModels = remoteDiscovered || (
            refreshed.models.length > 0 &&
            (refreshed.source === "remote" || refreshed.source === "catalog" || !hydrated)
          );
          if (shouldSetModels) {
            set((state) => ({
              providerModels: {
                ...state.providerModels,
                [providerId]: refreshed.models,
              },
              ...(remoteDiscovered ? {
                liveContextWindows: reconcileLiveContextWindows(
                  state.liveContextWindows ?? {},
                  providerId,
                  state.providers.find((candidate) => candidate.id === providerId),
                  refreshed.models,
                  refreshStartedAt,
                  refreshed.effectiveBaseUrl,
                ),
              } : {}),
            }));
          }
        } catch {
          // Keep the cached catalog; the menu already has a usable fallback.
        } finally {
          if (generation === catalogRuntime.providerGeneration() && !endpointChanged) {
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
      })();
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
