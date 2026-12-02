# ADR: Bundled File Manager uses the desktop SSH agent

- Status: Accepted
- Date: 2026-12-02

## Context

The packaged File Manager performs explicit Git sync through a fixed,
noninteractive Git runner. The runner can use an existing SSH agent, but the
desktop's minimal plugin environment previously dropped its socket address.

## Decision

Electron main passes a nonempty `SSH_AUTH_SOCK` only to the File Manager
utility process when its resolved directory is the File Manager under the
packaged application's resources. The host checks the plugin ID and the
resolved path so a replacement using the same ID or a path redirected outside
the bundle does not gain agent access. The shared minimal environment,
development plugins, and MCP subprocesses do not inherit this capability.

The agent owns the identities and performs authentication. File Manager keeps
its existing fixed SSH command, strict host verification, and noninteractive
authentication. It does not load SSH aliases or credential helpers.
