# PTC local baseline — 2026-12-17

Measured on macOS 15.8.3 arm64, Node 26.13.0, debug Host at `71124de16`,
with Host file-batch admission enabled. Run `cargo build -p host-core --locked`, `pnpm build:js`,
then `node scripts/e2e-ptc.mjs --benchmark`. Set `PI_DESKTOP_HOST_BIN` when
the binary is outside the default target directory. The default run without
`--benchmark` performs the functional journey only.

Times in ms, nearest-rank P50 / P95, 20 pairs alternating which mode goes
first. Each pair uses separate sessions and fresh sidecars per mode. Timing
starts at `agent.prompt` and ends at `agent_end`, excluding session setup and
the renderer. The Host, file operations, sidecar, QuickJS, MCP HTTP endpoint
and approval broker run locally. The provider streams deterministic synthetic
calls on loopback. No paid requests; real token costs, model generation time,
task quality and provider cache-hit rates are **not measured**.

| Workload | Agent | PTC |
|---|---:|---:|
| First Read on a fresh sidecar | 251.1 / 254.6 | 284.5 / 289.8 |
| Next Read | 8.4 / 8.6 | 25.0 / 26.5 |
| Glob + Grep over eight files | 31.7 / 49.7 | 51.6 / 56.9 |
| Glob + Grep + eight reads | 42.0 / 51.7 | 45.1 / 54.9 |
| 250 reads in groups of ten | 214.7 / 220.3 | 150.7 / 153.8 |
| Ask: wait 25 ms, allow Write once | 34.9 / 35.6 | 48.1 / 50.1 |
| Ask: wait 25 ms, deny | 34.4 / 35.0 | 47.8 / 49.1 |
| Ask: wait 25 ms, Stop | 34.3 / 35.6 | 46.4 / 47.2 |
| MCP: first call including discovery handshake | 14.6 / 15.7 | 30.5 / 31.1 |
| MCP: next call on the same connection | 8.1 / 8.9 | 21.0 / 21.4 |
| First Read after switching into this mode | 25.0 / 28.7 | 38.6 / 40.2 |
| Both workers busy; release after 20 ms | N/A | 35.1 / 36.3 |
| Both workers busy; admission expires | N/A | 60003.2 / 60003.2 |

All measured runs met their expected outcomes, including deliberate denials,
cancellations and timeouts. The last two cases use the production sandbox
admission path directly, without a provider. Timeout observations share one
saturation interval (20 concurrent waiters, not 20 independent trials); a
subsequent probe verified slot recovery. Agent direct calls do not use slots.

The first MCP measurement includes reconnection and listing; both calls include
ToolSearch. The 250-read case uses one small repeated file: 25 synthetic batches
for Agent versus 25 groups within one PTC program. A single 250-call direct
batch exceeds Host's 128-registration limit and was excluded, not worked around
by changing admission limits. The PTC aggregate returns lengths rather than raw
contents. These are execution-path comparisons, not general performance claims.
