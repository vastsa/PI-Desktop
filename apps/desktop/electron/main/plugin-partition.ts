/** Persisted session partition shared by a plugin's panel window and views. */
export function pluginSessionPartition(pluginId: string): string {
  return `persist:pi-plugin-${pluginId.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
}
