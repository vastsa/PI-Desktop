import type Type from "typebox";

import type { RacpRole } from "../core.js";
import { adminOperations } from "./admin.js";
import { catalogOperations } from "./catalog.js";
import { connectionOperations } from "./connection.js";
import type { RacpOperationDefinition } from "./define.js";
import { sessionOperations, turnOperations } from "./session.js";
import { terminalOperations, workspaceOperations } from "./workspace.js";

export type { RacpLiveAudioMessage, RacpLiveEvent } from "./live-voice.js";
export { RACP_BROWSER_KEYS, type RacpBrowserFrame, type RacpBrowserInput, type RacpBrowserKey } from "./browser.js";
export { adminOperations } from "./admin.js";
export type { RacpModelCatalogStatus, RacpModelList } from "./admin.js";
export type { RacpImportCandidate, RacpImportResult, RacpImportScan } from "./capabilities.js";
export { catalogOperations } from "./catalog.js";
export { defineOperation } from "./define.js";
export type { RacpIdempotency, RacpOperationDefinition, RacpOperationRole } from "./define.js";

/** The operation catalog (spec §6): one entry per operation, no profiles. */
export const RACP_OPERATIONS = {
  ...connectionOperations,
  ...workspaceOperations,
  ...catalogOperations,
  ...sessionOperations,
  ...turnOperations,
  ...terminalOperations,
  ...adminOperations,
} satisfies Record<string, RacpOperationDefinition>;
export type RacpOperation = keyof typeof RACP_OPERATIONS;
export type RacpParams<K extends RacpOperation> = Type.Static<(typeof RACP_OPERATIONS)[K]["params"]>;
export type RacpResult<K extends RacpOperation> = Type.Static<(typeof RACP_OPERATIONS)[K]["result"]>;

export function isRacpOperation(method: string): method is RacpOperation {
  return Object.hasOwn(RACP_OPERATIONS, method);
}

const ROLE_RANK: Record<RacpRole, number> = { viewer: 0, controller: 1, approver: 2, owner: 3 };

/**
 * Whether a principal's roles admit an operation. Roles are additive
 * (spec §6.2): `owner` implies every other role, `approver` and
 * `controller` imply `viewer`, but `approver` does not imply `controller`
 * and vice versa.
 */
export function rolesAllowOperation(roles: readonly RacpRole[], operation: RacpOperation): boolean {
  const required = RACP_OPERATIONS[operation].role;
  if (required === "authenticated") return true;
  if (roles.includes("owner")) return true;
  if (required === "viewer") return roles.length > 0;
  return roles.includes(required);
}

export { ROLE_RANK as RACP_ROLE_RANK };
