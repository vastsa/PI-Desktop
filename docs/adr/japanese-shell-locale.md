# ADR: Japanese shell locale

- Status: Proposed
- Related: [Issue #3344](https://github.com/vastsa/PI-Desktop/issues/3344), ADR 0160, ADR 0306

## Context

On a Japanese system, Auto selected English. The translation in #3344 covers
shell strings, but release notes use a separate catalog.

## Decision

Use one `ja` catalog for Japanese, including `ja-JP` and `ja_JP`. Ship the
shell and release history together. Check the Japanese catalog against the
English source type rather than merging English strings into it at runtime:
a missing translation should fail the build, not go unnoticed in the UI.

## Consequences

The picker shows 日本語. Future releases need Japanese highlights alongside
the other translations. Plugins can still fall back to English; their
manifests do not need a Japanese entry.
