import Type from "typebox";

import type { ContextCardGroup, PluginViewMeta } from "../../types/plugins.js";
import { PageInput } from "./browser.js";
import { Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const side = Type.Integer({ minimum: 200, maximum: 4000 });
/** The size the page is laid out for, in CSS pixels. */
const size = { width: side, height: side };
const Opened = typed<{ pageId: string; title: string }>();
const read = { role: "owner", idempotency: "none" } as const;
const once = { role: "owner", idempotency: "key" } as const;

/**
 * Interfaces of installed plugins (ADR racp-plugin-ui). A view or panel opens as
 * a page of this device in the plugin's sandbox on the Host, and is used through
 * pictures and input like the embedded browser.
 */
export const pluginUiOperations = {
  "plugin/views": defineOperation({ ...read, params: Type.Object({ sessionId: Id }, strict), result: typed<{ views: PluginViewMeta[]; panels: Array<{ pluginId: string; title: string }> }>() }),
  "plugin/viewOpen": defineOperation({ ...once, params: Type.Object({ sessionId: Id, pluginId: Id, viewId: Id, ...size }, strict), result: Opened }),
  "plugin/openPanel": defineOperation({ ...once, params: Type.Object({ sessionId: Id, pluginId: Id, ...size }, strict), result: Opened }),
  "plugin/viewClose": defineOperation({ role: "owner", idempotency: "natural", params: Type.Object({ pageId: Id }, strict), result: OkResult }),
  "plugin/getFrame": defineOperation({
    ...read, params: Type.Object({ pageId: Id, after: Type.Optional(Id) }, strict), result: typed<{ title: string; tag?: string; picture?: { mimeType: string; data: string } }>(),
  }),
  "plugin/input": defineOperation({ ...once, params: Type.Object({ pageId: Id, input: PageInput }, strict), result: OkResult }),
  "plugin/contextCardsRead": defineOperation({ ...read, params: Type.Object({ sessionId: Id }, strict), result: typed<{ cards: ContextCardGroup[] }>() }),
  /** Only an action the device's last read offered, named by its `generation`. */
  "plugin/contextCardsAction": defineOperation({ ...once, params: Type.Object({ sessionId: Id, pluginId: Id, id: Id, generation: Id, itemId: Type.Optional(Id) }, strict), result: OkResult }),
  /** Text actions are listed as `composerTransforms` in `plugin/list`. */
  "plugin/composerTransform": defineOperation({
    ...once, params: Type.Object({ pluginId: Id, id: Id, text: Type.String({ minLength: 1, maxLength: 200_000 }), modelKey: Type.Optional(Id) }, strict), result: Type.Object({ text: Type.String() }),
  }),
};
