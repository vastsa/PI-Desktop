# ADR 0354: Opt-in Windows portable profile

- Status: Accepted (D696)
- Date: 2026-12-26
- Related: [ADR 0197](0197-windows-portable-exe.md), [Custom storage location](custom-storage-location.md), issues #817 and #2317, E2E-211

## Context

The Windows ZIP and standalone EXE can run without installation. Both have
historically used the local profile. Changing that default on upgrade would
hide existing conversations, while automatically copying the profile could
put credentials on removable media without consent. The standalone EXE also
runs Electron from a temporary directory that is not the launcher directory.

## Decision

Use `portable-data/` beside the actual launcher as an opt-in. A fresh profile
can start there directly. For an existing profile, reuse the confirmed cold
migration in Settings. Finish or recover any outstanding local maintenance
before enrolling the destination. Do not copy global agent configuration from
the user's home directory.

Separate location from authority. A v2 `storage-location.json` beside the
launcher identifies a data/browser pair, using relative paths on the medium.
Keep Electron's lock and maintenance journal local to `userData`. A copied
pointer cannot schedule a job, authorize an external destination or carry
backup deletion rights to another machine. Protect pairs still used by the
other launcher during cleanup.

After a whole-folder move, Host Core treats the last data root as a path
prefix, not a directory to open. It rewrites only recognized structured
references before normal startup. Update the origin record only on success
so an interrupted rewrite can be retried.

## Alternatives

- Redirecting `HOME` would also move unrelated tools and their credentials.
- Moving `userData` would change lock ownership and allow competing writers.
- Keeping only absolute paths would bind the profile to a drive letter.

## Consequences

Users must keep `portable-data/` and `storage-location.json` together when
replacing the app. The data includes encrypted secrets and the key that
protects them. Protect the entire medium. A new account or device may require
sign-in again. External projects, explicit directory overrides and arbitrary
plugin-private references do not automatically move with the app.
