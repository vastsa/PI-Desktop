# ADR: Saved file selections in session drafts

- Status: Accepted

## Context

A file selection originates in a plugin view. The renderer owns the draft, and
only the host can authorize a file read for a session. Copying the selection
into the draft would retain text after access is revoked; treating it as an
ordinary file attachment could send unselected lines.

## Decision

Only the visible app-bundled File Manager gets a private bridge for adding
range metadata to the active draft. Reusing its ID is not enough. The clipboard
stays plain text. The bridge neither submits a turn nor grants access to the
file. At submission the runtime uses the existing Read
permission path with the session's local project as its only allowed workspace.
The host compares the saved file size and modification time, then checks the
selected lines against the digest supplied by the editor. A same-size rewrite
on a filesystem with coarse timestamps can otherwise return different text for
the same line numbers; a Git revision cannot identify uncommitted file contents.
The digest covers UTF-8 text from complete selected lines joined by LF. A
stopped, failed, or clipped read sends no file contents to the model.
