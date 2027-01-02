/**
 * PI Remote Agent Control Protocol (RACP) contract.
 *
 * Normative source: `docs/spec/03-runtime/19-remote-agent-control-protocol.md`.
 * These typebox schemas are the single source of the contract (frozen decision
 * 28): the JSON Schema fixture, documentation tables, and client types derive
 * from them. The module is transport-neutral and split by responsibility under
 * `racp/`; add an operation to its domain file in `racp/operations/`.
 */
export * from "./racp/core.js";
export * from "./racp/errors.js";
export * from "./racp/events.js";
export * from "./racp/http.js";
export * from "./racp/initialize.js";
export * from "./racp/operations/index.js";
export * from "./racp/permissions.js";
export * from "./racp/racp-error.js";
export * from "./racp/resources.js";
export * from "./racp/schemas.js";
export * from "./racp/wire.js";
export * from "./racp/workspace.js";
export * from "./racp-workspace-files.js";
