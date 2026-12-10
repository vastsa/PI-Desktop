# Gallery acceptance

Product base: `96e9b0f3a715ccc10a162b468233f3982534c4db`. Standalone renderer build, isolated local Chrome, external requests blocked. No provider, host IPC, native plugin session or persisted user settings were exercised.

- 8 cards × zh-CN/en × normal/reduced = 32 complete browser runs. Normal/reduced were both exercised at 1080×860 (zh-CN, dark) and 520×760 (English, light). This is not all permutations of themes and window sizes.
- The output fixture appears after a real local send-button activation. A distinct prefix is visible before the complete answer. Six editorial shots span eight executable beats: wide; type/read; find/press send; partial/complete output; read TTFT; finish wide. The ring leaves the icon visible and anchorX 0.77 keeps the composer to its left in frame. Full question hold: 1.5 s. Complete answer: 1.9 s. Metric: 2.15 s. These are reference holds, not global defaults.
- Interrupting typing and replaying clears the draft; switching cards mid-input leaves no old completion event. Reduced playback uses the prescribed result directly. The file-list and text-only examples remain static.
- The independent Chrome geometry probe covers multiline layout, cropping, invalid/vanished targets and cleanup. The skill test suite passed 64/64; the unchanged desktop update-card tests passed 28/28. GitHub membership/selection tests use offline fixtures, not a production API audit.
- Earlier cuts revealed an occluded icon, truncated slider labels, unrelated shortcut rows, a premature state transition and asynchronous recorder readiness. These were corrected before this sign-off. The launcher-to-browser example shows the real bundled idle document, **not** direct plugin-to-plugin navigation.

The [gallery instructions](README.md) regenerate the standalone page and the browser trace outside the source tree. Approval of this gallery does not authorize shipping any release card.
