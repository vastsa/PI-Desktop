# ADR: Keep an open File Manager editor with its session

- Status: Accepted

## Context

A local project shares its File Manager tab entry, but a cached plugin page also
contains the current file, selection and unsaved editor buffer. Reusing that page
for another session exposes the buffer there. Recreating it on each switch loses
unsaved work. The renderer cannot reconstruct editor state from a file path.

## Decision

Keep a native page for each session that actually opens the bundled manager.
Switching sessions detaches the page; closing its tab or deleting its session
releases it. These pages are excluded from ordinary plugin-view cache eviction:
retaining unsaved edits costs one live page per opened editor. Renderer reload or window close releases the pages with their tab contexts. Plugin teardown
and app shutdown still release all pages. Other views retain their existing
cache keys and limits; bridge permissions and storage partitions are unchanged.
