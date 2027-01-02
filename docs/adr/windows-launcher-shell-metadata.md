# ADR: Windows launcher Shell metadata and icons

- Status: Accepted
- Date: 2026-12-31
- Related: [ADR 0343](0343-plugin-launcher-local-apps.md)

## Context

A Start Menu filename can be English even when Explorer displays a translated
name. A shortcut can specify a resource inside a module, and Electron's small
file icon lacks the resolution of a launcher tile. Packaged applications may
not have a filesystem launch target at all.

## Decision

Keep the launcher-only sender check and Main's opaque application IDs. On
Windows, host-core owns Shell calls on blocking workers: bounded known-folder
discovery, localized labels, AppsFolder package identities, icon extraction
and activation of previously enumerated packages. Main keeps existing
shortcut target validation and stable IDs, projects only display metadata and
search names, and serves visible icons independently of catalog enumeration.
No renderer can supply a Shell path, resource module, arguments or package ID.

## Consequences

The host holds a bounded snapshot and Main refreshes it after host replacement.
Partial discovery must not delete remembered applications. A filename-only
fallback still works if the native reader fails. Disk-cached shortcut icons are
disposable, local to the data root, and keyed by source file versions. A static
translation table would miss third-party apps; an external PowerShell scan
would add a startup process and a separate command execution boundary.
