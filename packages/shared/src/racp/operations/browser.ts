import Type from "typebox";

import { BROWSER_ACTIONS, type BrowserAction, type BrowserState } from "../../types/workpanel.js";
import { Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

/** Keys a page receives by name; everything else is typed as text. */
export const RACP_BROWSER_KEYS = ["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"] as const;
export type RacpBrowserKey = (typeof RACP_BROWSER_KEYS)[number];

/** Positions and distances are fractions of the picture, whatever size it is shown at. */
export type RacpBrowserInput =
  | { type: "tap"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; dx: number; dy: number }
  | { type: "text"; text: string }
  | { type: "key"; key: RacpBrowserKey };

/** `picture` is absent when nothing changed since `after`, or when there is nothing to show. */
export type RacpBrowserFrame = { state: BrowserState; tag?: string; picture?: { mimeType: string; data: string } };

const at = Type.Number({ minimum: 0, maximum: 1 });
const by = Type.Number({ minimum: -10, maximum: 10 });
const page = { sessionId: Id, tabId: Id };
const owner = { role: "owner", idempotency: "natural" } as const;

/** What a user may do to a page of the Host. */
export const PageInput = Type.Union([
  Type.Object({ type: Type.Literal("tap"), x: at, y: at }, strict),
  Type.Object({ type: Type.Literal("scroll"), x: at, y: at, dx: by, dy: by }, strict),
  Type.Object({ type: Type.Literal("text"), text: Type.String({ minLength: 1, maxLength: 10_000 }) }, strict),
  Type.Object({ type: Type.Literal("key"), key: Type.Unsafe<RacpBrowserKey>({ type: "string", enum: [...RACP_BROWSER_KEYS] }) }, strict),
]);

/** The Host's embedded browser as pictures and input (ADR racp-embedded-browser). */
export const browserOperations = {
  "browser/getPages": defineOperation({ role: "owner", idempotency: "none", params: Type.Object({ sessionId: Id }, strict), result: typed<{ pages: BrowserState[] }>() }),
  "browser/getFrame": defineOperation({ role: "owner", idempotency: "none", params: Type.Object({ ...page, after: Type.Optional(Id) }, strict), result: typed<RacpBrowserFrame>() }),
  /** Without `tabId` the address opens in a new tab. */
  "browser/navigate": defineOperation({
    role: "owner", idempotency: "key", params: Type.Object({ sessionId: Id, tabId: Type.Optional(Id), url: Type.String({ minLength: 1, maxLength: 8192 }) }, strict), result: typed<{ tabId: string; state: BrowserState | null }>(),
  }),
  "browser/action": defineOperation({ ...owner, params: Type.Object({ ...page, action: Type.Unsafe<BrowserAction>({ type: "string", enum: [...BROWSER_ACTIONS] }) }, strict), result: OkResult }),
  "browser/input": defineOperation({
    role: "owner", idempotency: "key",
    params: Type.Object({
      ...page,
      input: PageInput,
    }, strict),
    result: OkResult,
  }),
};
