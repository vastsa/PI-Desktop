# ADR: Keep an open File Manager editor with its session

- Status: Accepted

## Context

A local project shares its File Manager tab entry, but a cached plugin page also
contains the current file, selection and unsaved editor buffer. Reusing that page
for another session exposes the buffer there. Recreating it on each switch loses
unsaved work. The renderer cannot reconstruct editor state from a file path.

## Decision

Keep a native page for each session that actually opens the bundled manager.
Switching sessions or closing the tab detaches the page without dropping the
editor buffer. Reopening it in the same session restores that buffer. The page
is released when its session is deleted, including deletion through a plugin
or removal of its project. Renderer reload, window replacement, plugin
teardown, and app shutdown also release it.

Main resolves workspace metadata from the native page's owning session, not
the window selection. A folder choice can seed newly opened editors, but each
live editor supplies its own folder with each file request so a shared
preference cannot redirect a read or write. The bundled plugin still validates
paths against the workspace it was given.

## Consequences

Retaining drafts costs one live page per opened editor, outside ordinary
plugin-view cache eviction. Other views retain their existing cache keys and
limits; bridge permissions and storage partitions are unchanged.
