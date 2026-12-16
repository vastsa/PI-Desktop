# PTC local baseline — 2026-12-16

Measured on macOS 15.8.3 arm64, Node 26.13.0, debug Host. Uncommitted worktree
based on `f3da644c7`. Run `cargo build -p host-core --locked`, `pnpm build:js`,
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
| First Read on a fresh sidecar | 250.0 / 256.0 | 282.3 / 285.2 |
| Next Read | 8.4 / 11.8 | 24.7 / 27.2 |
| Glob + Grep over eight files | 31.5 / 40.6 | 51.9 / 62.3 |
| Glob + Grep + eight reads | 36.6 / 42.9 | 42.4 / 53.0 |
| 250 reads in groups of ten | 212.8 / 218.4 | 116.3 / 117.1 |
| Ask: wait 25 ms, allow Write once | 34.6 / 35.1 | 47.7 / 47.9 |
| Ask: wait 25 ms, deny | 33.8 / 34.6 | 47.6 / 48.1 |
| Ask: wait 25 ms, Stop | 34.0 / 34.9 | 45.9 / 46.5 |
| MCP: first call including discovery handshake | 14.5 / 15.8 | 30.5 / 31.9 |
| MCP: next call on the same connection | 7.8 / 8.3 | 21.0 / 21.3 |
| First Read after switching into this mode | 21.6 / 23.8 | 32.8 / 35.2 |
| Both workers busy; release after 20 ms | N/A | 35.1 / 35.8 |
| Both workers busy; admission expires | N/A | 60002.3 / 60002.3 |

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
