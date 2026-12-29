import Type from "typebox";

import type { BrowserCookieImportResult, BrowserCookieImportStatus } from "../../browser-cookies.js";
import type { StorageInfo } from "../../storage.js";
import type { UpdateState } from "../../types/platform.js";
import { EmptyParams, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const read = { role: "owner", idempotency: "none", params: EmptyParams } as const;
const write = { role: "owner", idempotency: "natural", params: EmptyParams } as const;
/** The Host restarts after this answer: reconnect, then read the state again. */
const Accepted = Type.Object({ accepted: Type.Literal(true) });
/** Language of the progress window the Host shows while it works. */
const Language = Type.Object({ language: Type.String({ minLength: 1, maxLength: 32 }) }, strict);

/** The installation itself, for the owner: its updates, stored data and work browser. */
export const systemOperations = {
  "update/getState": defineOperation({ ...read, result: typed<UpdateState>() }),
  "update/check": defineOperation({ ...write, result: typed<UpdateState>() }),
  /** Answers when the download ends; its progress is in `update/getState` after an `update` notice. */
  "update/download": defineOperation({ ...write, result: typed<UpdateState>() }),
  "update/install": defineOperation({ ...write, result: Accepted }),
  "update/dismiss": defineOperation({ ...write, result: OkResult }),
  "storage/get": defineOperation({ ...read, result: typed<StorageInfo>() }),
  "storage/clearCache": defineOperation({ ...write, params: Language, result: Accepted }),
  "storage/removeBackup": defineOperation({ ...write, params: Language, result: Accepted }),
  /** Profile names and counts only; a cookie never leaves the Host. */
  "browserCookie/status": defineOperation({ ...read, result: typed<BrowserCookieImportStatus>() }),
  "browserCookie/import": defineOperation({
    role: "owner", idempotency: "key", params: Type.Object({ profile: Type.String({ minLength: 1, maxLength: 64 }) }, strict),
    result: typed<BrowserCookieImportResult>(),
  }),
  "browserCookie/clear": defineOperation({ ...write, result: OkResult }),
};
