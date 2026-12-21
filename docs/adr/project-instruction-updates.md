# ADR: Deliver mid-session project instructions with tool results

- Status: Accepted
- Date: 2026-12-21
- Related: [ADR 0037](0037-project-instruction-chain.md), [ADR 0337](0337-stable-prompt-prefix-across-delegation.md), issue #80
- Amends: ADR 0037 (path-scoped instruction loading consequences)

## Context

ADR 0037 resolves a path-specific instruction chain before every file tool and
replaces the parent's project-instruction section. That section is part of the
system prompt. Providers cache a conversation by its exact request prefix, and
most replay a changed system message into the first request block. A nested
`AGENTS.md`, a move to a sibling directory, or a rule file edited during a turn
therefore changes the cached prefix and can invalidate the entire conversation.

## Decision

1. The parent's system prompt keeps the chain the runtime started with and
   defines how to interpret updates in tool results. It directs the model to
   apply the latest version of each source, scoped to the owning directory and
   its descendants, with the closest applicable directory taking precedence.
2. The runtime tracks the latest content the model has received for each
   instruction source. A resolved chain queues entries that are new or changed;
   reverting from `A` to `B` and back to `A` delivers each transition. The next
   parent tool result carries them once in a `<project-instructions>` block
   naming the accessed paths and referring to the system policy.
   On restore, runtime-owned delivery metadata carried by active tool results
   seeds the record, so rebuilding the runtime without compaction does not
   repeat exact entries. Text that merely resembles a marker is ignored.
   Codemode calls and Composer file prefetches queue chains without consuming
   them because the model does not read those results as direct tool output.
   A resolver fallback queues nothing.
3. Compaction resets the record to the system-prompt chain because it
   summarizes tool results that carried earlier updates. A new prompt drops
   undelivered chains; path-resolution claims are still per prompt.
4. Delegates keep their existing behavior: their own prompt switches to the
   chain of the path they touch, and those updates never reach the parent.
5. A changed root chain between prompts still recreates an idle runtime.

## Consequences

- File tools can discover or observe edited rules without rewriting the
  provider-cached request prefix.
- Nested rules stay in conversation after the model leaves their directory.
  The system policy instructs the model to ignore sibling rules. This is model
  guidance. The Host independently enforces file permissions.
- Root and global instructions present at session start remain in the system
  prompt. The system policy defines which tool-result updates supersede those
  project instructions.
- A deleted rule file is not retracted from existing context. Root-chain
  changes between prompts are handled by runtime rebuild as specified in
  ADR 0037.
- Restored context suppresses exact entries already carried by runtime delivery
  metadata; a checkpoint that removed the carrying result makes them eligible
  again when the path is next resolved.

## Alternatives

- Rewrite the system section only for providers that accept mid-conversation
  system messages: most providers collapse the change into the initial block
  and still invalidate the prefix.
- Append resolved chains to the next user message: turns without tool calls do
  not resolve a path chain, and user-message ownership is preserved.
- Load every nested file at startup: rejected by ADR 0037 because large
  workspaces would inject unrelated rules.
