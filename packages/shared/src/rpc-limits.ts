/**
 * Largest single NDJSON request line host-core accepts on stdin.
 *
 * Must stay equal to `MAX_STDIN_LINE_BYTES` in `crates/host-core/src/rpc/mod.rs`.
 * Electron rejects a larger payload before writing so the caller gets
 * `LIMIT_EXCEEDED` instead of waiting out the 130 s RPC deadline.
 */
export const MAX_HOST_STDIN_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Most distinct paths one `pi-desktop/project/identities` request may carry.
 *
 * The Main-process handler resolves every accepted spelling natively, so the
 * number of paths accepted by ONE request is capped at the handler: beyond
 * this many distinct inputs the excess are refused (null) without any
 * filesystem work. The renderer batches larger input sets into sequential
 * requests instead of lifting this cap (#2664 review); the handler's chunk
 * cap bounds simultaneous lookups, not total work.
 */
export const PROJECT_IDENTITY_MAX_INPUTS = 256;
