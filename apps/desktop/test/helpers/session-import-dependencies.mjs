export const sessionImportDependencies = {
  "../importers/session-import-service": { createSessionImportService: () => ({}) },
  "../importers/codex-history": { attachHistoricalCodexWindows: async (_id, messages) => messages },
  "../importers/imported-images": {},
  "../lan-webui/organization": {},
  "../sidebar-preferences": {},
};
