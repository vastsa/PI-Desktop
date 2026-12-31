# ADR 0089: Proactive Background Subagent Delegation

- Status: Superseded in part by
  [async-background-task-and-subagent-scheduling](async-background-task-and-subagent-scheduling.md)
  (within-turn subagent lifetime, `TaskWait`, and shared Bash wait controls
  replaced; the proactive triggers in §2 are superseded by user-directed
  delegation per runtime spec §5f; builtin `explorer`/`fixer`, permission
  scope, and the per-session cap in §5 remain in effect; resumable delegations
  amended by ADR 0279)
- Date: 2026-08-16
- Related: D201, D202, ADR 0062, ADR 0063, ADR 0048, ADR 0100, ADR 0279,
  E2E-142

## Context

ADR 0062 shipped delegation as context economy, and in practice the main agent
almost never delegates: the system prompt said nothing positive about it,
`Task` blocked the parent's tool loop, every builtin delegate was read-only,
and a per-batch concurrency cap of four left no room for orchestration patterns
such as reviewing a change before commit or exploring directions in parallel.

## Decision

Make delegation a first-class, proactive orchestration capability while keeping
every containment boundary ADR 0062 established.

### 1. The delegate lifecycle is non-blocking and tool-driven

`Task` starts a delegate in the background and returns a `delegationId`, and
three core tools drive the rest: `TaskWait` converges on running delegations and
returns their reports, `TaskList` reports the session's delegations with
status, and `TaskStop` stops them and reads as `stopped`. The runtime keeps a
delegation registry of id, agent, status, timings, result, completion promise,
and abort handle, retains settled records for the session so reports can be
re-read, and aborts anything still running when the run ends.

### 2. The system prompt names positive trigger patterns

The base prompt gains a `## Delegation` section, present only when the catalog
is non-empty, that lists the situations worth delegating and the convergence
rules for ending a turn.

### 3. New builtins: a faster `explorer` and a write-capable `fixer`

`explorer` was rewritten around tool selection and a structured report shape,
and a fourth builtin `fixer` implements multi-file changes from a complete spec
with a summary/changes/verification report; the other three stay read-only.

### 4. Definitions may declare a permission scope

Frontmatter accepts `permission: inherit | ask | accept-edits | auto`, default
`inherit`, and an explicit non-`inherit` scope is resolved by host-core for the
delegate's `tools.execute` calls instead of the session's effective mode. It is
a permission-mode override only: the hard deny rules and the external-path gate
stay in force, and `accept-edits` auto-allows `Write`/`Edit` inside the
workspace and scratch roots while Bash keeps the session's behavior.

### 5. Concurrency

As amended on 2026-12-27, the running cap is 64 delegates per session, up
from 10. The cap applies across batches. At capacity, `Task` returns a tool
error until a running delegate settles or is stopped.

## Consequences

- Delegation becomes background orchestration: the parent implements while
  `explorer` searches and `code-reviewer` reviews, then converges with
  `TaskWait`.
- The original positive triggers have been superseded. Lifecycle guidance
  explains how to coordinate delegates without prescribing when to use them.
- A write-capable delegate is bounded by its definition's `permission` scope
  while host-core stays the authority, and old transcripts keep rendering
  through the existing delegate presentation.

## Alternatives

- Delegates running across turns: rejected, it would require reworking the turn
  lifecycle, completion semantics, and renderer idle handling for parallelism
  the within-turn model already delivers.
- Keeping `Task` blocking with a `wait` flag: rejected, a flag the model must
  remember to set is one it forgets.

## Amendment — session-owned job controls (2026-11-05)

`TaskWait`, `TaskList`, and `TaskStop` share explicit typed job references, so
the model's controls resolve both runtime delegations and session-owned
background Bash, whose RPC checks ownership and keeps process supervision in
Host. Bash waits are bounded and completion-aware, cancelling a wait does not
signal the process, and output tails are repeatable and independently bounded
for stdout and stderr; completion notifications stay deferred, and unsupported
Bash controls are reported explicitly. This decision moves no delegation
reports or resumption chains into Rust.
