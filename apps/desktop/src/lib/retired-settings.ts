const retiredKeys = [
  "radialMenu",
  "sidebarRunningRail",
  "sidebarRecentSessionsFoldable",
  "autoCollapseSettledGroups",
  "smoothStreaming",
  "scheduledTasksEnabled",
  "recentSessionsPageSize",
] as const;

export function withoutRetiredSettings<T extends object>(settings: T): T {
  const current = { ...settings };
  for (const key of retiredKeys) Reflect.deleteProperty(current, key);
  return current;
}

export function rejectRetiredSettings(settings: object): void {
  for (const key of retiredKeys) {
    if (Object.prototype.hasOwnProperty.call(settings, key)) {
      throw Object.assign(new Error(`${key} is invalid`), { errorCode: "INVALID_PARAMS" });
    }
  }
}
