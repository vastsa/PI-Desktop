import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

export const MAX_MUTATION_RECOVERY_FAILURES = 3;
export const BASH_PATCH_FAILURE_KEY = "__bash_patch_command__";
/**
 * Edit failures the line-anchored contract expects and already answers: each
 * one hands back the live tag, or the content of the lines it refused to write
 * blind (spec 18-line-anchored-edit-contract §9.3). One honest retry is the designed response, so each of
 * these codes gets a single free attempt per path before it counts toward the
 * recovery guard. Everything else — malformed ops, bad ranges, a no-op apply —
 * counts immediately, because a second one is the model guessing.
 */
export const RECOVERABLE_MUTATION_ERROR_CODES = new Set([
  "EDIT_TAG_MISMATCH",
  "EDIT_TAG_UNKNOWN",
  "EDIT_LINES_UNSEEN",
]);

export function mutationTerminationAdvice(
  kind: "edit" | "patch-command",
  errorCode?: string,
): string {
  if (kind === "patch-command") {
    return "Use Edit on the specific lines instead of repeating a shell patch command.";
  }
  if (errorCode === "EDIT_PARSE_FAILED") {
    return "Fix the Edit ops syntax and retry with a corrected payload; do not repeat the same ops. A PUT with body rows must end its header with `:`, for example `PUT 48.=48:`.";
  }
  if (errorCode === "EDIT_RANGE_INVALID") {
    return "Correct the Edit range or operation overlap before retrying; re-reading is not needed unless the file changed.";
  }
  if (errorCode === "EDIT_NO_CHANGE") {
    return "Send only changed body rows, or use CUT when the intended result is deletion.";
  }
  if (RECOVERABLE_MUTATION_ERROR_CODES.has(errorCode ?? "")) {
    return errorCode === "EDIT_LINES_UNSEEN"
      ? "Use the revealed lines for one unchanged retry when the reveal is complete; otherwise re-read the range and regenerate the Edit."
      : "Re-read the live file and regenerate the Edit with the fresh tag and narrower anchors.";
  }
  return "Re-read the live file, regenerate a narrower Edit, and avoid repeating the same payload.";
}
/** Bookkeeping identity only; Host still resolves and authorizes the original path. */
export async function mutationFailureKey(path: string, projectPath?: string): Promise<string> {
  const absolute = resolve(projectPath ?? process.cwd(), path);
  try {
    // The runtime and Host run on the same machine, including headless hosts.
    // Keep the filesystem's canonical spelling: lowercasing would merge distinct
    // files on POSIX and on case-sensitive Windows directories.
    return await realpath(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EINVAL", "ELOOP"].includes(code ?? "")) throw error;
    // Missing or inaccessible targets have no usable canonical spelling. Keep
    // their lexical identity, and let the Host report the actual tool error.
    return absolute;
  }
}

/**
 * Split a command into segments at shell operators (`||`, `&&`, `|`, `;`, `&`,
 * newline). Quote-aware: an operator inside a quoted span never splits, so
 * `printf "%s" "hello; patch notes"` stays one segment and its quoted `patch`
 * stays inert text. Heredoc bodies and comments are excluded too: the data
 * lines after `<<tag` and everything behind an unquoted `#` are payload, not
 * command positions, so `cat <<'EOF'\npatch notes\nEOF` and
 * `printf x # ; patch notes` cannot invent a patch (#2016 review round two).
 * Every check runs on a segment after splitting: tokens behind a pipe, `&&`,
 * `;`, or a newline belong to a different process, so `git log | grep apply`
 * is not a patch and `kubectl apply` after `git pull` is not a git patch
 * (#1985).
 *
 * Heredoc bookkeeping follows the shell's ordering, not the tag's: every `<<`
 * on the opening line is queued, and the queue is drained in tag order only
 * once that line ends. So `cat <<A <<B` consumes both bodies instead of
 * treating `<<B` as payload, and `cat <<EOF; git apply p.diff` still counts
 * the patch on its opening line. A closing delimiter must be the whole line;
 * `<<-` strips leading tabs from it and nothing else, so a space-prefixed
 * ` EOF` stays payload (#2016 review round three).
 *
 * This is best-effort segmentation for the recovery guard, not a shell
 * parser: quotes, backslash escapes, comments and heredocs are modeled,
 * shell grammar like command substitution is not — an unmodeled construct
 * must never invent a patch invocation, so in doubt the text is treated as
 * inert. The failure mode stays asymmetric: a missed patch only skips
 * recovery, and widening this into real shell parsing is never worth the
 * false positives.
 */
type HeredocBody = { tag: string; stripTabs: boolean };

function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  /** Tags found on the open line whose bodies follow it, in tag order. */
  const queued: HeredocBody[] = [];
  /** When set, whole lines are this heredoc's payload until its delimiter. */
  let body: HeredocBody | null = null;
  let index = 0;
  while (index < command.length) {
    const char = command[index]!;
    if (body !== null) {
      // Body lines and the closing delimiter line are data, never commands.
      // An unmatched tag consumes the rest: a real shell would read the same
      // lines as stdin, and inventing a patch from them is the failure this
      // guard exists to avoid.
      const lineEnd = command.indexOf("\n", index);
      const line = lineEnd === -1 ? command.slice(index) : command.slice(index, lineEnd);
      const delimiter = body.stripTabs ? line.replace(/^\t+/, "") : line;
      if (delimiter === body.tag) body = queued.shift() ?? null;
      index = lineEnd === -1 ? command.length : lineEnd + 1;
      continue;
    }
    if (quote) {
      current += char;
      // Inside double quotes a backslash escapes the next character; inside
      // single quotes everything is literal until the closing quote.
      if (quote === '"' && char === "\\" && index + 1 < command.length) {
        current += command[++index]!;
      } else if (char === quote) {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      index += 1;
      continue;
    }
    if (char === "\\") {
      current += char;
      if (index + 1 < command.length) current += command[++index]!;
      index += 1;
      continue;
    }
    if (char === "#" && (current === "" || /\s$/.test(current))) {
      // A word-boundary `#` comments out the rest of the line; the newline
      // itself stays a segment boundary.
      const lineEnd = command.indexOf("\n", index);
      index = lineEnd === -1 ? command.length : lineEnd;
      continue;
    }
    if (char === "<" && command[index + 1] === "<") {
      if (command[index + 2] === "<") {
        // Here-string: the word after it is an argument, not a body.
        current += "<<<";
        index += 3;
        continue;
      }
      const tag = parseHeredocTag(command, index + 2);
      if (tag !== null) {
        // Collect only: the body starts after this whole line ends, so a
        // second redirect on the same line (`cat <<A <<B`) is queued instead
        // of being swallowed as A's payload.
        queued.push({ tag: tag.text, stripTabs: tag.stripTabs });
        index = tag.end;
        continue;
      }
    }
    if (char === "|" || char === ";" || char === "&" || char === "\n") {
      if ((char === "|" || char === "&") && command[index + 1] === char) index += 1;
      segments.push(current);
      current = "";
      index += 1;
      // The opening line is complete: its heredoc bodies follow, in tag order.
      if (char === "\n" && queued.length > 0) body = queued.shift()!;
      continue;
    }
    current += char;
    index += 1;
  }
  segments.push(current);
  return segments;
}

/**
 * Read the redirection word after `<<` (or `<<-`). Null when there is none.
 *
 * The word is resolved the way the shell resolves it, because that spelling is
 * what a closing line must match: spaces or tabs may separate it from `<<`,
 * quotes and backslashes are removed (`<<\EOF` and `<<'EOF'` both mean `EOF`),
 * and an empty quoted word (`<<""`) is still a word — its body ends at an
 * empty line. Whether a word exists is tracked apart from its text for exactly
 * that case (#2016 review round five).
 *
 * `stripTabs` reports the `<<-` form, whose delimiter line may carry leading
 * tabs; every other form requires the delimiter to be the whole line.
 */
function parseHeredocTag(
  command: string,
  start: number,
): { text: string; stripTabs: boolean; end: number } | null {
  let index = start;
  let stripTabs = false;
  if (command[index] === "-") {
    stripTabs = true;
    index += 1;
  }
  // `<< EOF` is the same redirection as `<<EOF`; only spaces and tabs, since a
  // word cannot start on the next line.
  while (index < command.length && (command[index] === " " || command[index] === "\t")) {
    index += 1;
  }
  let text = "";
  /** Whether a redirection word exists; an empty quoted word still counts. */
  let hasWord = false;
  let quote: '"' | "'" | null = null;
  while (index < command.length) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") {
        quote = null;
        index += 1;
        continue;
      }
      hasWord = true;
      text += char;
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (
        char === "\\" &&
        index + 1 < command.length &&
        (command[index + 1] === '"' || command[index + 1] === "\\")
      ) {
        hasWord = true;
        text += command[++index]!;
        index += 1;
        continue;
      }
      if (char === '"') {
        quote = null;
        index += 1;
        continue;
      }
      hasWord = true;
      text += char;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasWord = true;
      index += 1;
      continue;
    }
    // An unquoted backslash escapes the next character and is dropped, so
    // `<<\EOF` names the delimiter `EOF` and its closing line is `EOF`.
    if (char === "\\") {
      hasWord = true;
      if (index + 1 < command.length) text += command[++index]!;
      index += 1;
      continue;
    }
    if (/\s/.test(char) || ";|&<>".includes(char)) break;
    hasWord = true;
    text += char;
    index += 1;
  }
  return hasWord ? { text, stripTabs, end: index } : null;
}

/**
 * Shell-style tokens for one segment, quotes resolved the way the shell
 * resolves them for the child process: a quoted span (single or double) is
 * one argument regardless of the whitespace and operators it contains, and
 * the quote characters themselves are not part of the argument. An unquoted
 * backslash escapes the next character; inside double quotes only `\"` and
 * `\\` are escapes. An empty quoted argument still yields a token — `git -C
 * "" apply` passes an empty `-C` value, so token existence is kept separate
 * from token text. Same best-effort contract as the splitter above.
 */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let token = "";
  /** Whether anything entered the current token, quotes included. */
  let started = false;
  let quote: '"' | "'" | null = null;
  const endToken = () => {
    if (started) tokens.push(token);
    token = "";
    started = false;
  };
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (quote === "'") {
      // A closing single quote ends the span; the quote itself is not part of
      // the argument the shell hands over.
      if (char === "'") quote = null;
      else token += char;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (
        char === "\\" &&
        index + 1 < segment.length &&
        (segment[index + 1] === '"' || segment[index + 1] === "\\")
      ) {
        token += segment[++index]!;
        started = true;
        continue;
      }
      if (char === '"') quote = null;
      else token += char;
      started = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < segment.length) token += segment[++index]!;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      endToken();
      continue;
    }
    token += char;
    started = true;
  }
  endToken();
  return tokens;
}

/**
 * Global git flags that consume the following token as their value; every
 * other flag stands alone. This keeps `git -C repo apply` a patch while
 * `git grep apply` (whose subcommand is `grep`) stays a search.
 */
const GIT_FLAGS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
]);

/**
 * Whether one command segment invokes `git apply`: `git` at the command
 * position (optionally after a path prefix, an `env`/`command` wrapper, or
 * leading `VAR=value` assignments), only git's own global flags between it
 * and the subcommand, and `apply` as that subcommand. Tokens come from the
 * quote-aware tokenizer, so an option value with spaces or quotes
 * (`-C "/tmp/my project"`, `-c core.sshCommand="ssh -i /tmp/key"`) is
 * consumed whole instead of leaving its tail to masquerade as the
 * subcommand (#2016 review).
 */
function segmentInvokesGitApply(segment: string): boolean {
  const prepared = segment.replace(/^\s*[({]+/, "").replace(/[)}\s]+$/, "");
  const candidates = tokenizeSegment(prepared);
  while (
    candidates.length > 1 &&
    (/^(?:env|command)$/.test(candidates[0]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(candidates[0]!))
  ) {
    candidates.shift();
  }
  if (!/^(?:\S+\/)?git$/.test(candidates[0] ?? "")) return false;
  let index = 1;
  while (index < candidates.length && candidates[index]!.startsWith("-")) {
    if (GIT_FLAGS_WITH_VALUE.has(candidates[index]!)) index += 1;
    index += 1;
  }
  return candidates[index] === "apply";
}

/**
 * Whether one command segment's own command word is `apply_patch` or `patch`
 * (with the same optional `env`/`command` wrapper and path prefix the old
 * head regex allowed). Token-based so a quoted command word counts and a
 * quoted operator cannot smuggle one in.
 */
function segmentInvokesPatcher(tokens: readonly string[]): boolean {
  let index = 0;
  if (index < tokens.length && /^(?:env|command)$/.test(tokens[index]!)) index += 1;
  const head = tokens[index] ?? "";
  return (
    head === "apply_patch" ||
    head === "patch" ||
    head.endsWith("/apply_patch") ||
    head.endsWith("/patch")
  );
}

export function isPatchCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  return splitCommandSegments(command).some((segment) => {
    const prepared = segment.replace(/^\s*[({]+/, "").replace(/[)}\s]+$/, "");
    const tokens = tokenizeSegment(prepared);
    return segmentInvokesPatcher(tokens) || segmentInvokesGitApply(prepared);
  });
}

export function mutationTerminationMessage(
  kind: "edit" | "patch-command",
  target: string,
  errorCode?: string,
): string {
  const recovery = mutationTerminationAdvice(kind, errorCode);
  const lastError = errorCode ? ` Last error: ${errorCode}.` : "";
  return kind === "edit"
    ? `Stopped after ${MAX_MUTATION_RECOVERY_FAILURES} failed Edit attempts on ${target}.${lastError} ${recovery}`
    : `Stopped after ${MAX_MUTATION_RECOVERY_FAILURES} failed patch commands.${lastError} ${recovery}`;
}

/**
 * Per-prompt bookkeeping for the repeat guard. One assistant message is one
 * blind batch: every call it carries was issued before the model saw any tool
 * results, so the batch spends at most one strike and one grace per failure
 * key. Reaching the limit marks the whole batch for termination.
 */
export class MutationRecoveryGuard {
  private pending?: PendingMutationTermination;
  private counts = new Map<string, number>();
  private graces = new Set<string>();
  private countedBatches = new Map<string, object | symbol>();
  private terminatedBatches = new WeakMap<object, string>();
  private callBatches = new Map<string, object>();

  get pendingTermination(): PendingMutationTermination | undefined {
    return this.pending;
  }

  takeTermination(): PendingMutationTermination | undefined {
    const pending = this.pending;
    this.pending = undefined;
    return pending;
  }

  settleCall(
    owner: string | undefined,
    callId: string,
    toolName: string,
    mutationPath: string | undefined,
    params: Record<string, unknown> | undefined,
    result: { ok: boolean; denied?: boolean; errorCode?: string },
  ): PendingMutationTermination | undefined {
    const batch = this.takeCallBatch(owner ?? "parent", callId);
    const patch = toolName === "Bash" && isPatchCommand(params?.command);
    const targetKey = patch ? BASH_PATCH_FAILURE_KEY : mutationPath;
    if (!targetKey) return undefined;
    const key = `${owner ?? "parent"}\0${targetKey}`;
    if (result.ok) {
      this.recordSuccess(key, batch);
      return undefined;
    }
    if (result.denied || (!patch && toolName !== "Edit") ||
        !this.countFailure(key, result.errorCode, batch)) return undefined;
    const termination: PendingMutationTermination = {
      kind: patch ? "patch-command" : "edit",
      target: typeof params?.path === "string" ? params.path : "the patch command",
      lastErrorCode: result.errorCode,
      key,
    };
    this.terminateBatch(batch, key);
    if (owner === undefined) this.pending = termination;
    return termination;
  }

  /** Records which assistant batch a prepared call belongs to. */
  recordCallBatch(owner: string, toolCallId: string, batch: object): void {
    this.callBatches.set(`${owner}\0${toolCallId}`, batch);
  }

  /** Takes the prepared batch once, so its entry never outlives the call. */
  takeCallBatch(owner: string, toolCallId: string): object | undefined {
    const key = `${owner}\0${toolCallId}`;
    const batch = this.callBatches.get(key);
    this.callBatches.delete(key);
    return batch;
  }

  /**
   * Counts one failed mutation attempt. A direct call without a prepared batch
   * keeps its own identity and counts alone. True when this attempt exhausts
   * the budget.
   */
  countFailure(
    failureKey: string,
    errorCode: string | undefined,
    batch: object | undefined,
  ): boolean {
    const token: object | symbol = batch ?? Symbol(failureKey);
    if (this.countedBatches.get(failureKey) === token) return false;
    this.countedBatches.set(failureKey, token);
    if (errorCode !== undefined && RECOVERABLE_MUTATION_ERROR_CODES.has(errorCode)) {
      const graceKey = `${failureKey}\0${errorCode}`;
      if (!this.graces.has(graceKey)) {
        this.graces.add(graceKey);
        return false;
      }
    }
    const attempt = (this.counts.get(failureKey) ?? 0) + 1;
    this.counts.set(failureKey, attempt);
    return attempt >= MAX_MUTATION_RECOVERY_FAILURES;
  }

  /** Marks the batch that reached the budget; every sibling result stops too. */
  terminateBatch(batch: object | undefined, failureKey: string): void {
    if (batch !== undefined) this.terminatedBatches.set(batch, failureKey);
  }

  /** Whether this assistant batch already exhausted the mutation budget. */
  batchTerminated(batch: unknown): boolean {
    return typeof batch === "object" && batch !== null && this.terminatedBatches.has(batch);
  }

  /** A landed write clears that key's history and any stop armed for it. */
  recordSuccess(succeededKey: string, batch: object | undefined): void {
    if (this.pending?.key === succeededKey) this.pending = undefined;
    this.counts.delete(succeededKey);
    this.countedBatches.delete(succeededKey);
    for (const key of this.graces) {
      if (key.startsWith(`${succeededKey}\0`)) this.graces.delete(key);
    }
    if (batch !== undefined && this.terminatedBatches.get(batch) === succeededKey) {
      this.terminatedBatches.delete(batch);
    }
  }

  /** Releases one owner's state: parent prompt reset or delegate settlement. */
  clearOwner(owner: string): void {
    if (owner === "parent") this.pending = undefined;
    const prefix = `${owner}\0`;
    for (const key of this.counts.keys()) {
      if (key.startsWith(prefix)) this.counts.delete(key);
    }
    for (const key of this.graces) {
      if (key.startsWith(prefix)) this.graces.delete(key);
    }
    for (const key of this.countedBatches.keys()) {
      if (key.startsWith(prefix)) this.countedBatches.delete(key);
    }
    for (const key of this.callBatches.keys()) {
      if (key.startsWith(prefix)) this.callBatches.delete(key);
    }
  }

  dispose(): void {
    this.pending = undefined;
    this.counts.clear();
    this.graces.clear();
    this.countedBatches.clear();
    this.callBatches.clear();
    this.terminatedBatches = new WeakMap<object, string>();
  }
}

type PendingMutationTermination = {
  kind: "edit" | "patch-command";
  target: string;
  lastErrorCode?: string;
  key: string;
};
