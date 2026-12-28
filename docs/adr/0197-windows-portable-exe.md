# ADR 0197: Publish a Windows Portable Package

- Status: Accepted (D603, amended after `63d518dbb`)
- Date: 2026-09-22
- Related: D120, D126, D364, D603, ADR 0022, E2E-211

## Context

Some Windows environments block installers or allow only a single executable.
D603 replaced the self-extracting executable with a ZIP to avoid wrapper
prompts and preserve the normal taskbar identity. Commit `63d518dbb` restored
the single-file option alongside the ZIP, not in place of it.

## Decision

Build each Windows x64 target separately. The installed NSIS package is
`installed`, `PI-Desktop-Portable-${version}.zip` is `zip`, and the standalone
`PI-Desktop-Portable-${version}.exe` is `portable`. Set `piDistribution` in
the packaged `package.json`, not just the build configuration. A forwarded
`--` previously hid these overrides and left the installer default in place.

Only NSIS publishes `latest.yml`. Both portable formats use notify-and-link
updates by default. `PORTABLE_EXECUTABLE_FILE` also identifies older wrappers.

## Consequences

- Extracting the ZIP lets users launch `PI-Desktop.exe` directly, with no
  wrapper and the normal taskbar identity. The single EXE still extracts to
  a temporary directory on launch.
- The two portable packages are replaced manually. Neither provides an
  installer suitable for updating the other in place.

## Alternatives

- Shipping only the wrapper would reintroduce the original taskbar issues.
- Shipping only the ZIP would drop the single-file option for existing users.
