/**
 * Largest single NDJSON request line host-core accepts on stdin.
 *
 * Must stay equal to `MAX_STDIN_LINE_BYTES` in `crates/host-core/src/rpc/mod.rs`.
 * Electron rejects a larger payload before writing so the caller gets
 * `LIMIT_EXCEEDED` instead of waiting out the 130 s RPC deadline.
 */
export const MAX_HOST_STDIN_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Most paths one `pi-desktop/project/identities` request may carry.
 *
 * The Main-process handler enforces this at entry: a request carrying more
 * than this many paths is refused whole (`LIMIT_EXCEEDED`) before any
 * traversal, admission precheck, or `projects.list` — validation and response
 * size scale with the declared limit, never with the caller's batch (#2664
 * review). The renderer batches larger input sets into sequential requests
 * instead of lifting this cap; the handler's chunk cap bounds simultaneous
 * native lookups, not total work.
 */
export const PROJECT_IDENTITY_MAX_INPUTS = 256;
