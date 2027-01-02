import { ErrorCodes } from "../errors.js";

// ---------------------------------------------------------------------------
// Errors (spec §13)
// ---------------------------------------------------------------------------

export type RacpErrorSpec = { retriable: boolean | "maybe" };

export const RACP_ERROR_CODES = {
  UNAUTHORIZED: { retriable: false },
  PAIRING_FAILED: { retriable: false },
  PAIRING_TOKEN_EXPIRED: { retriable: false },
  CAPABILITY_UNAVAILABLE: { retriable: false },
  REMOTE_PATH_NOT_FOUND: { retriable: false },
  REMOTE_PATH_FORBIDDEN: { retriable: false },
  FORBIDDEN: { retriable: false },
  PROTOCOL_MISMATCH: { retriable: false },
  METHOD_NOT_FOUND: { retriable: false },
  INVALID_ARGUMENT: { retriable: false },
  NOT_FOUND: { retriable: false },
  AGENT_UNAVAILABLE: { retriable: true },
  AGENT_BUSY: { retriable: false },
  CONFLICT: { retriable: true },
  IDEMPOTENCY_CONFLICT: { retriable: false },
  CURSOR_EXPIRED: { retriable: false },
  CLIENT_TOO_SLOW: { retriable: true },
  APPROVAL_EXPIRED: { retriable: false },
  APPROVAL_STALE: { retriable: false },
  PAYLOAD_TOO_LARGE: { retriable: false },
  RATE_LIMITED: { retriable: true },
  TOOL_FAILED: { retriable: false },
  INTERNAL: { retriable: "maybe" },
} as const satisfies Record<string, RacpErrorSpec>;
export type RacpErrorCode = keyof typeof RACP_ERROR_CODES;

/**
 * Local outcomes that surface remotely under a RACP code (spec §5.5 rule 5,
 * §13). Anything not listed keeps its shared `AppError` code.
 */
export const RACP_ERROR_CODE_ALIASES: Record<string, RacpErrorCode> = {
  PERMISSION_TIMEOUT: "APPROVAL_EXPIRED",
  PLAN_APPROVAL_TIMEOUT: "APPROVAL_EXPIRED",
  PLAN_APPROVAL_STALE: "APPROVAL_STALE",
  SESSION_NOT_FOUND: "NOT_FOUND",
  TURN_NOT_FOUND: "NOT_FOUND",
  HOST_UNAVAILABLE: "AGENT_UNAVAILABLE",
};

export function toRacpErrorCode(localCode: string): string {
  return RACP_ERROR_CODE_ALIASES[localCode] ?? localCode;
}

export function racpErrorIsRegistered(code: RacpErrorCode): boolean {
  return Object.values(ErrorCodes).includes(code);
}
