# ADR: Deliver mid-session project instructions with tool results

- Status: Accepted
- Date: 2026-12-07
- Related: [ADR 0037](0037-project-instruction-chain.md), [ADR 0044](0044-session-bound-project-instruction-preflight.md), [ADR 0337](0337-stable-prompt-prefix-across-delegation.md), issues #2795, #1926
- Amends: ADR 0037 (consequences of path-scoped loading)

## Context

ADR 0037 resolved a path-specific instruction chain before every file tool and
replaced the parent's project-instruction section with it. The section sits in
the system prompt. Only a narrow DeepSeek route accepts mid-conversation system
messages; every other model replays all system changes into the first message
(`collapseSystemMessages`). Each new chain, whether a nested rule file, a sibling
directory, or a root `AGENTS.md` created or edited during the session, therefore
rewrote the head of the request and re-billed the whole cached conversation.
Issue #2795 measured a drop from 99.9% to 3.2% cache hits and a 101-second
prefill at 126K tokens after one such rewrite inside a turn.

## Decision

1. The parent's system prompt keeps the chain the runtime was created with.
   Path-specific resolution no longer recomposes it.
2. The runtime tracks, per instruction source file, the content the model has
   received. A chain resolved for a file tool is queued. The agent's next tool
   result carries every queued entry whose source is new or whose content
   changed, once, in a `<project-instructions>` block that names the accessed
   paths and states that an entry replaces an earlier version of the same source
   file and that entries closer to the file take precedence. Calls made inside
   codemode and Composer file-line prefetches queue their chains but do not
   carry them, because the model does not read their results as they are.
   A resolver fallback is the chain already in the system prompt and queues
   nothing.
3. Compaction resets the record to the system-prompt chain, since it summarizes
   the results that carried earlier updates. A new prompt drops queued chains
   that no result carried; claims are still per prompt, so edits are re-read.
4. Delegates keep their own behavior: a subagent's prompt still switches to the
   chain of the path it touches, and those chains never reach the parent.
5. A changed root chain between prompts still recreates the idle runtime
   (ADR 0037); this decision covers changes observed by file tools.

## Consequences

- Moving between directories, or discovering or editing rule files during a
  turn, no longer changes the request prefix, so long sessions keep their
  provider cache.
- Nested rules now stay in the conversation after the model leaves their
  directory. Their scope is stated in the block rather than enforced by removing
  them, so sibling rules can remain visible; the model is told which
  directories they apply to.
- Instructions delivered in a tool result carry tool-result authority rather
  than system-prompt authority. Root and global rules present at session start
  stay in the system prompt.
- Idle cache warming validates only the system-prompt chain, so editing a
  nested rule file no longer blocks warming.
- A rule file deleted mid-session, or a nested `AGENTS.md` superseded by a new
  `AGENTS.override.md` in the same directory, is not retracted from the
  conversation; the newer source arrives as an additional entry. Root-chain
  changes still rebuild the runtime on the next prompt, which resets this.
- The cost of a root-chain change between prompts is unchanged: the rebuilt
  runtime sends a new prefix once (#1926).

## Alternatives

- Keep rewriting the system section only for providers that support
  mid-conversation system messages: leaves every collapsing provider, which is
  most of them, with the regression.
- Append the chain to the next user message: turns without tool calls never
  resolve a path chain, and the transcript owns user content.
- Load every nested file at startup: rejected by ADR 0037 for monorepos.
