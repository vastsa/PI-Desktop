# 16. Tool Result Limits & Truncation

## 1. Goal

Keep agent context healthy and UI responsive by bounding tool outputs without silent data corruption.

## 2. Default limits

Budgets are per tool class, not one shared cap. A single 256KB cap governing
everything meant no cap in practice: measured sessions averaged 154KB per
`Read` and spent 56% of their whole context on read/search results, which
forced compaction and made the agent re-search what it had already found.

Read/Glob/Grep get a tighter budget than shell because their results are
re-fetchable on demand (narrow the pattern, advance the offset). 48KB was too
tight: a default window of ordinary source already overflowed, so almost every
Read reported `truncated` and the agent re-searched what it had.

Foreground Bash has separate limits for its in-memory capture and the preview
returned to the model. The larger capture window also serves runner diagnostics
and background handoff. Files receive raw pipe bytes independently of both
windows.

| channel | limit | action when exceeded |
|---|---|---|
| Read / Glob / Grep result (`BUDGET_SEARCH`) | 128 KB, 4000 lines | bound the window + `notice` naming the next step |
| Bash stdout (`BUDGET_SHELL`) | 96 KB, 4000 lines, head | truncate + marker + spill |
| Bash stderr (`BUDGET_SHELL_ERR`) | 96 KB, 4000 lines, **tail** | truncate + marker + spill |
| any single line (`MAX_LINE_CHARS`) | 16,384 chars | clip, count it in `notice` |
| Read window | 2000 lines default (max 4000), `offset`/`limit`; `totalLines` always reported | paginate; `truncated` only when this window was cut |
| Grep matches (`headLimit`) | 200 default | stop with `truncated: true` |
| Glob entries (`limit`) | 100 default, 1000 max | stop with `truncated: true` |
| Bash capture retention (`CAPTURE_MAX_BYTES` / `CAPTURE_MAX_LINES`) | 512 KB, 200000 lines | keep the stdout head and stderr tail, report omitted bytes and lines |
| foreground Bash spill | available Scratch space less 1 GiB and outstanding writes | report the saved prefix or failure |
| Bash output stream | per-stream sequence | preserve stdout/stderr separation |
| Bash timeout | 60s default; 1–21,600s override | kill process tree + error |
| `Edit.ops` payload | 256 KB, 200 ops | `INVALID_ARGUMENT`; further Edit caps in [18](18-line-anchored-edit-contract.md) §12 |

A clipped line is not a displayed line. `Read` excludes every line it cut at
`MAX_LINE_CHARS` from the provenance set the `Edit` contract validates against
([18-line-anchored-edit-contract](18-line-anchored-edit-contract.md) §4.3), so a
minified or generated line must be narrowed into view before it can be edited.
Clipping therefore bounds context *and* blocks blind edits on the part that was
cut, instead of only the first.

Limits are host-enforced. Tool descriptions in `builtin_tool_defs()` carry the
numbers and the scoping parameters verbatim: a tool that looks incapable of the
scoped thing gets routed around through Bash, and hand-rolled shell pipelines
are what exhausted context in the first place.

Read never refuses on file size. The former >512KB rejection told the model to
"use Grep or Bash to sample it", which is exactly how an unpaginated read became
a `sed`/`awk` pipeline whose output nothing bounded.

## 3. Truncation marker format

Implemented markers (host-core `truncate_to`), appended for a head cut and
prepended for a tail cut:

```text
[truncated: kept the first 4000 of 51234 lines; limit 4000 lines / 96KB. Full output saved to <path> — Grep it, or Read it with offset/limit.]
[truncated: kept the last 1200 of 51234 lines; limit 4000 lines / 96KB. Narrow the request to see more.]
[truncated: no complete line fits the 96KB limit; kept 98304 bytes of a single 4200000-byte line. Full output saved to <path> — Grep it, or Read it with offset/limit.]
```

A marker always states which end survived, how much was kept out of the total,
the limit that applied, and where to find any saved output. Select the
preview from stream text before adding the marker. For a tail cut, skip
trailing blank lines so an oversized final diagnostic still yields a UTF-8
suffix. If trailing blanks were skipped, report the one-based range of
complete lines shown within the captured text (for example, `kept lines
2-4001 of 4002`). When capture dropped data, report the omitted byte count,
which end was cut, and how many lines were affected. A cut through a line
affects that line even when only one byte was removed.

Read/Glob/Grep do not embed a marker in their payload: the window metadata
(`offset`, `lineCount`, `totalLines`, `truncated`) plus a `notice` string carry
the same information as sibling fields, which keeps the payload itself
mechanically parseable. `Read` content is line-numbered and headed by
`[path#TAG]` (ADR 0087); it is no longer byte-faithful, so a consumer copying it
into `Write` must strip the header and the `N:` prefixes, which `Write` also does
defensively.

Checkpoint-only aggregate truncation uses the distinct model-context marker in
§4 so diagnostics can distinguish where information was shortened.

## 3a. Spill files

For each foreground stream, crossing either result limit starts a writer at
`<data_dir>/scratch/<session_id>/tool-output/bash-<stream>-<uuid>.log`.
The first write includes the raw prefix and the crossing read exactly once.
Later reads append in order. Equal-to-budget output needs no file. Invalid UTF-8
can also exceed the preview budget after decoding. Files contain the original
bytes, including line endings, without preview markers. Text tools still apply
their usual encoding, binary and line limits.

Each stream queues at most 512 reads of up to 8 KiB plus the initial prefix.
The pipe loop never waits for disk. Before file creation and each subsequent
write, check available space on the Scratch filesystem against a 1 GiB reserve
plus all queued and in-flight spill bytes in the host process. This is a
best-effort safety margin, not a quota or a reservation against other processes.
A full queue, low space, probe error or write failure stops appends for that
stream. Continue draining and updating its preview.

The marker distinguishes memory omissions from the total bytes and lines
received. Only a complete, synced, closed file with the expected length gets
`Full output saved`. For a partial copy, identify the confirmed prefix length
and reason. If no bytes can be confirmed, explain the failure without a path.
A pipe error or drain timeout marks only affected streams incomplete, even
when the received bytes fit the preview. EOF on the other stream stays valid
unless its data was still queued.

Create the file relative to a pinned parent. After artifact collection, allow
up to two seconds for both writers and final identity checks together. Verify
the path still names the original file before reporting it or cleaning it up.
If identity cannot be established, omit the path and leave the entry alone.
Windows deletes by verified handle. On Unix, recheck the name relative to
the pinned parent immediately before unlinking. These two Unix operations
are separate, so a concurrent change to that final name remains possible.

Accept both files only once the tool result is ready. On runner failure,
abort (including during finalization), timeout or successful background
handoff, release the foreground channels. Writers discard abandoned files
once outstanding I/O returns and ownership can be verified.
The background ring still receives captured text in chunks and the truncation
flag separately. Session deletion and the existing startup sweep own cleanup.

Grep can read spill files, because an explicit `path` argument stops parent
ignore files from applying — the same rule that lets `path` reach into
`node_modules` or `dist`.

## 4. Model-facing vs UI-facing

- model receives truncated payload with marker
- Renderer receives ordered `stdout` and `stderr` chunks while Bash runs; the
  final model/UI result remains the bounded combined payload.
- UI may offer “open full output in viewer” for Bash/Read later (post-MVP optional)
- full raw output is not required to persist forever; session may store truncated form in MVP
- the per-result host cap does not bound a parallel batch in aggregate, and it
  does not need to during context compaction: an active-turn checkpoint retains
  only the latest user message while an active turn continues, and a
  completed-turn checkpoint retains none, so no tool result crosses the
  boundary at all (D203/D275). Completed turns carry no user message past the
  boundary; tool output reaches the next context solely through the checkpoint
  summary.
- the one active user message a checkpoint may truncate crosses the 20,000-token
  retention limit. It keeps a 75/25 head/tail share of its text with this marker
  in between, rather than being dropped:

```text
[checkpoint truncated: this message crossed the retained context budget]
```

- checkpoint-only truncation never rewrites the original transcript message
  or its UI/diagnostic result; it changes only future reconstructed model
  context

## 5. Partial result flags

Every bounded tool reports `truncated: boolean`. For Read, that flag is true
only when this window was cut short of what the caller asked for (the byte
budget stopped the scan, or a line was clipped). A Read that returned the
requested or default window of a longer file reports `truncated: false`;
`totalLines`, `offset`, `lineCount`, and a next-offset `notice` describe the
remainder. Grep and Glob set `truncated: true` when the match/entry cap hid
remaining hits.

Read/Glob/Grep additionally report what was bounded and how to continue:

```ts
type ReadResult = {
  path: string; root: "workspace" | "scratch" | "external"
  content: string          // "[path#TAG]" header + "N:"-prefixed window
  tag: string              // 4 hex, whole-file; the Edit anchor
  offset: number; lineCount: number
  totalLines: number       // always reported via fast pre-scan
  fileBytes: number
  truncated: boolean
  notice?: string          // next offset, budget stop, clipped-line count
}

type GrepResult =
  | { matches: { path: string; line: number; text: string }[]; tags: Record<string, string>; count: number; files: number; truncated: boolean; notice?: string }
  | { files: string[]; count: number; truncated: boolean; notice?: string }        // outputMode: filesWithMatches
  | { counts: { path: string; count: number }[]; count: number; truncated: boolean; notice?: string }  // outputMode: count

type GlobResult = { matches: string[]; count: number; truncated: boolean; notice?: string }
```

`tags` is present only in `content` mode, because only that mode displays lines.
The other two modes are searchable but not editable anchors.

For an approved external path, `path` is absolute; `Read` also reports
`root: "external"`. `Glob` and `Grep` use absolute paths for their external
matches. The sidecar emits `filesWithMatches`; host-core also normalizes the
common `files_with_matches` and `files-with-matches` provider spellings.

`notice` is model-facing prose, not a stable contract: it names the next offset,
the budget that stopped the scan, or how many lines were clipped. It does not
tell the model to Grep after a successful paged Read. `truncated` and the
counts are the stable signals. The UI truncated chip follows `truncated`.

## 6. Priority rules

1. never omit truncation marker when truncated
2. Bash stdout keeps its head; Bash stderr keeps its **tail**, because a failing
   command's actionable message is the last thing it printed and dropping it for
   96KB of progress noise is what makes the model retry blindly
3. binary files: do not dump raw binary into model; return metadata error
   `TOOL_BINARY_CONTENT`. Detected by extension blacklist plus a sniff of the
   first 4KB (any NUL byte, or >30% non-printable). Grep skips binary files
   silently rather than matching lossily-decoded bytes
4. a single line longer than the whole budget yields a char-boundary-safe prefix
   (or suffix, for a tail cut), never an empty payload
5. aggregate checkpoint truncation must preserve every provider-valid assistant
   tool-call/result pair and re-estimate the resulting tail before persistence
6. relevance ordering for Glob and Grep is file modification time, newest first,
   so a capped result keeps the half more likely to be asked about
7. Timeout and abort close both output streams only after the complete process
   tree has been shut down; no orphan process may continue writing output

## 7. Acceptance criteria

- [x] oversize Bash output truncates with marker and spills the fuller copy
- [x] Bash stderr retains its final diagnostic beyond either capture limit
- [x] Grep stops at `headLimit` with `truncated: true`
- [x] Grep and Read clip lines at 16,384 chars, and a clipped line is excluded
  from the `Edit` provenance set
- [x] Read paginates a multi-megabyte file instead of refusing it, reports the
  next offset, and does not set `truncated` when the requested window was filled
- [x] Read refuses binary content with `TOOL_BINARY_CONTENT`
- [x] an explicit `path` reaches into an ignored tree (`node_modules`, spill dir)
- [x] Glob and Grep order results by modification time, newest first
- [x] truncated results still valid UTF-8 text
- [x] a foreground spill preserves bytes beyond both capture ceilings while
  its preview and pending writes remain bounded
- [ ] stdout and stderr stream separately with stable per-tool sequence values
- [ ] Bash uses the 60s default and rejects an override outside 1–21,600s
- [ ] timeout/abort stops the complete process tree and emits no later chunks
- [ ] an oversized parallel result batch compacts to a bounded marked tail,
  survives restart, and leaves the original transcript results unchanged
