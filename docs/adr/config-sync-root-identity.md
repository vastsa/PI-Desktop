# ADR: Bind portable root content to the registered project

- Status: Proposed (amends ADR 0300; issue #2932)
- Date: 2026-12-20

## Context

A root's slot changes when the primary changes. A receiver can then write or
delete the wrong folder's content even though both devices have valid mappings.
Hashing a lowercased path instead conflates case-sensitive siblings. Identical
instructions cannot prove which folder an old record belongs to.

## Decision

Reuse the host's persistent per-project UUID for registered group roots and
the existing single-project mapping flow. Keep group content separate. Omit
the optional group and slot on folder records so even older readers cannot
prefer a positional group binding over the selected directory.

## Consequences

Previously mapped groups may need individual folder confirmations. Retain
unresolved legacy keys as acknowledged history, not deletions. Do not apply
updates or tombstones from an old slot using only a group mapping. This costs
some retained metadata but avoids guessing an irreversible migration and
does not require new vault fields or a database migration.
