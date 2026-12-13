/** A command and its receipt belong to the retained tab, never to a global view. */
export type PluginViewOpenIntent = {
  id: string;
  automatic?: boolean;
  handled?: boolean;
};

export function newPluginViewOpenIntent(): PluginViewOpenIntent {
  return { id: crypto.randomUUID() };
}
