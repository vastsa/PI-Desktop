# Desktop task indicators: macOS measurements

Measured 2026-12-31 UTC on Apple M3 Max, macOS 15.8.3, Electron 43.6.0,
120 Hz, 2x, dark theme, 1200 x 800 DIP. Baseline: `1e59afe7c10a98b39f5c20e2eb2b7cccf7cce946`.
Candidate: the working tree on that base with the shared 100 ms task-indicator
timeline, inactive pause, and `transparent: false` for macOS sidebar vibrancy.
The two changes were measured together, not independently.

## Mean of two runs, before → after

| Surface | Scene | Draws/s | Renderer CPU % | GPU process CPU % | Device GPU % |
| --- | --- | ---: | ---: | ---: | ---: |
| Sidebar glass | Idle | 0 → 0 | 0.01 → 0.02 | 0.19 → 0.25 | 26.50 → 27.00 |
| Sidebar glass | Projects | 120.17 → 9.99 | 3.70 → 2.73 | 5.85 → 3.82 | 25.25 → 23.88 |
| Sidebar glass | Tools | 120.18 → 9.99 | 19.42 → 7.74 | 23.09 → 5.21 | 50.63 → 26.50 |
| Sidebar glass | Inactive | 120.16 → 0 | 18.21 → 0.02 | 22.26 → 0.06 | 48.38 → 24.25 |
| Opaque | Idle | 0 → 0 | 0.02 → 0.02 | 0.14 → 0.16 | 25.13 → 23.00 |
| Opaque | Projects | 120.15 → 9.99 | 4.78 → 2.82 | 8.00 → 3.84 | 20.63 → 23.13 |
| Opaque | Tools | 119.92 → 9.99 | 19.63 → 8.36 | 24.89 → 5.33 | 34.50 → 25.38 |
| Opaque | Inactive | 119.88 → 0 | 20.61 → 0.01 | 25.84 → 0.03 | 36.38 → 23.13 |

Run order: baseline, candidate, candidate, baseline. Each run covers glass
then opaque. All samples have the expected visibility, focus and animation
counts. Projects shows eight project-level marks (four badges, four count
pips). Tools adds nine activity loops including Thinking, task text, a delegate
ring and a tool spinner. Inactive keeps the same scene visible and gives a
blank window focus. No real provider, live tool workload, typing or scroll.

Draws are Chromium `Display::DrawAndSwap` events over a separate 2 s trace,
not display refresh rate. CPU is per process as a percentage of one core.
Device GPU is **system-wide** `IOAccelerator` utilization, not process CPU or
power. Idle samples ranged from 18 to 45%; there is no reliable idle or
projects-only device GPU saving here. Both runs agree on fewer draws in the
active scenes and no sustained draws in the unfocused scene. This is not a
frame cap on scrolling, text updates, or the rest of the application.

## Device GPU samples (%)

Each cell lists four one-second samples per run, after a 1.5 s warmup.

| Surface | Scene | Before 1 | After 1 | After 2 | Before 2 |
| --- | --- | --- | --- | --- | --- |
| Sidebar glass | Idle | 38 26 33 19 | 45 27 27 28 | 30 19 20 20 | 36 19 19 22 |
| Sidebar glass | Projects | 24 23 24 25 | 28 27 27 27 | 20 20 21 21 | 26 27 27 26 |
| Sidebar glass | Tools | 45 52 54 51 | 29 30 29 30 | 23 23 24 24 | 45 53 53 52 |
| Sidebar glass | Inactive | 49 44 48 48 | 28 27 27 26 | 26 20 20 20 | 51 49 49 49 |
| Opaque | Idle | 40 21 21 20 | 27 26 27 26 | 20 19 20 19 | 43 19 19 18 |
| Opaque | Projects | 21 21 21 22 | 27 26 27 27 | 19 20 20 19 | 20 20 20 20 |
| Opaque | Tools | 34 39 38 34 | 32 29 29 27 | 20 22 22 22 | 29 34 34 34 |
| Opaque | Inactive | 34 47 39 34 | 27 26 26 26 | 21 19 20 20 | 34 34 34 35 |

## Reproduce

From the repository root with built workspace dependencies, run
`node scripts/bench-desktop-motion.mjs` for the lifecycle checks or
`node scripts/bench-desktop-motion.mjs /path/to/new-report.json` to record.
Keep the same display and leave window focus to the fixture. See the
[measurement notes](https://github.com/vastsa/PI-Desktop/blob/ba95b48691fe8c2d90477ba6edff7313dc88cddb/scripts/README.md#development). For the historical
base, use the same three benchmark files, omitting only the import and call
of `installStatusMotion` in the fixture; the original app had no such module.
