# ADR: Windows native SSH askpass

- Status: Accepted (amends [ADR 0293](0293-ssh-password-authentication.md))
- Date: 2026-12-20

## Context

Settings offered password login on Windows, but the transport refused it before
starting OpenSSH. Windows cannot run the POSIX helper or enforce Unix file modes.
Sending a password through a shell, argv, environment or SSH stdin would expose
it or conflict with bootstrap and artifact input.

## Decision

Keep system OpenSSH and the existing credential lifetime. On Windows point
`SSH_ASKPASS` at the same native host-core executable Desktop already ships.
In askpass mode it exits before normal startup, database access or logging.
It accepts only a local, app-prefixed random pipe name, rejects notification
and confirmation prompts, and presents an independent random per-material
token. The Main-owned pipe checks the token before returning one line. The
password never goes through a shell or a temporary file. The pipe and pending
clients close when the last authenticating child releases the material or
the transport is disposed.

## Consequences

No new installer asset, persistent format, remote API or permission is required.
The pipe name alone must not authorize access: local pipe names are discoverable.
The token is a short-lived capability inherited by the trusted SSH process and
its helpers, not the login password. A compatible OpenSSH build is required;
failure does not fall back to an insecure credential channel. POSIX askpass,
key/agent mode, host-key checks and OS-protected storage remain unchanged.
