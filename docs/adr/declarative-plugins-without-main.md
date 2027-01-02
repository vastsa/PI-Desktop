# ADR — Omit the desktop entry for skills and agent extensions

## Status

Proposed in [#2897](https://github.com/vastsa/PI-Desktop/issues/2897).

## Context

The importer generates an empty desktop module for each Pi package. Loading
six skill packages starts six processes even though the desktop indexes the
files itself. The agent sidecar already owns extension execution.

## Decision

Use the absence of `main` to opt into a closed set of contributions. Share
the allowed fields and required permissions between the installer and SDK.
Preserve the plugin as the unit of ownership, authorization and unloading.
Keep process isolation for every declared desktop entry (ADR 0008) and the
existing extension trust model (ADR 0215).

## Consequences

New imports avoid a process per package. Existing entries continue to run,
including empty wrappers. Inspecting module text to infer intent would risk
skipping side effects. Older hosts require a desktop entry, so authors
targeting them must keep one. Adding another contribution requires reviewing
its lifecycle and permission needs before extending the shared policy.
