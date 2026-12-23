# ADR: Read pinned Git objects during automated PR inspection

- Status: Accepted
- Date: 2026-12-16

## Context

An inline patch budget omitted unchanged callers and much of large changes.
Giving a provider-backed reviewer shell or generic filesystem tools would
also expose runner state. Checking out a contributor's tree could replace
the tools, policy or configuration used by the privileged workflow.

## Decision

Keep the default-branch checkout and fetch only the base and pull head as
Git objects. Verify the pull ref against the event head before inference.
Allow one explicit trusted extension for inspectors, with no discovered
project configuration, MCP, shell or general-purpose file tools. Resolve
literal paths in a pinned tree and read regular blobs, not working-tree
paths. Use fixed Git operations without external diff or text conversion
and a child environment without provider credentials. Keep common credential
paths such as `.env` and private keys in the inventory but exclude their
contents from patch excerpts, reads, searches and diffs. This filename
filter is not a secret scanner for arbitrary source files. Treat all
repository content as untrusted evidence, including instructions in the PR.

Synthesis has no tools. Keep raw execution events on the originating runner;
only final review text, status and usage cross the stage boundary. The
publisher checks eligibility again and owns all artifact links.

## Consequences

Each inspection fetches two shallow revisions. Queries are bounded and
pageable; oversized and binary objects may remain unexamined. Reading a
file proves access, not exhaustive coverage. Missing reads must be visible.
No product runtime, plugin permission or persisted user data changes.
