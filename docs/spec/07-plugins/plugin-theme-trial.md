# H06 — host theme trial guard

Create **one** `createThemeTrial({ sendToRenderer, currentTheme, commit, getLocale })`
per application theme service, not one per invocation or plugin. Call
`start(theme: string): Promise<{ confirmed: boolean }>` only after checking
`ui.theme` and resolving a currently registered full ID owned by the caller.
Recheck registration/ownership before writing if the registry can change.

- `currentTheme: () => string` reads `applicationAppearanceState.appThemePreference`
  in main, **not** the previewed renderer store or the resolved light/dark base.
- `getLocale?: () => string` should read `applicationAppearanceState.updaterLocale`;
  otherwise the guard uses Electron's locale. Guard copy supports Chinese and English.
- `sendToRenderer(channel: string, payload: unknown): void` receives
  `IPC.event.settingsChanged, { theme }`. The shell merges the in-memory patch.
  Trial events must not be persisted or treated as native preference changes.
- `commit(theme: string): Promise<void>` performs the ordinary theme preference
  write and appearance notifications. It is called once only on timely Keep.
  Resolve after success; reject on failure. No compensating persistence write
  is attempted. An accepted write cannot be cancelled by `dispose()`.

A sandboxed, always-on-top window has its own static document, no app preload,
no scripts and no plugin input. Main starts its 15-second timeout when showing
it, before sending the preview. Loading has a separate 15-second limit without
preview. Keep resolves true after commit. Revert, window close, expiration or
`dispose(): void` restore the latest committed preference and resolve false.
Dispose is terminal and idempotent. Busy or disposed starts resolve false
without replacing the guard or resetting its deadline. Failures reject after
cleanup and attempted restoration; if the preference cannot be reread, use the
pre-preview snapshot. Renderer delivery is not acknowledged. The integrating
owner must dispose the service on teardown.

A panel awaiting a trial keeps its own remaining 30-second execution budget.
Only the first nested trial may pause that budget, bounded by guard startup,
confirmation and one settings RPC plus delivery margin. Other calls, gesture
scope and the confirmation deadline are unchanged. The budget resumes when
the host answers; responses and unload cancel outstanding timers.

## Verification

Run `node --test test/plugin-theme-lifetime.test.mjs` in `apps/desktop`.
With a 14-second load, Keep after another 14 seconds and a 3-second write,
expect one confirmed write, while a concurrent stalled call expires at 30s.

Run `node --test test/plugin-theme-trial.test.mjs` in `apps/desktop`.
For integrated Electron acceptance use a disposable profile: select a baseline,
try a theme that obscures shell controls, and verify the independent guard stays
readable and clickable. Repeat with Revert, native close and 15 seconds of
inactivity; each must restore the baseline even after restart. Start a second
trial during the first: no second window or deadline extension. Finally Keep,
verify one settings write and restart into the chosen theme. Disable the calling
plugin during a trial and verify a removed theme cannot be committed.
