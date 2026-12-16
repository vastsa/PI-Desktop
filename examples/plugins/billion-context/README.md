# Billion Context for PI-Desktop

This sample uses [acp-kernel](https://github.com/ranxianglei/acp-kernel)
**0.0.101**, the compression engine from
[billion-context](https://github.com/ranxianglei/billion-context) by ranxianglei.
The kernel ships under MIT with an additional attribution term; see the
[upstream license](https://github.com/ranxianglei/acp-kernel/blob/HEAD/LICENSE).
Keep these credits and the package license when redistributing the sample.

The model supplies summaries. The real kernel assigns references, applies folds,
indexes original text and summaries for lexical search, and deactivates blocks
on restore. The adapter registers a native Desktop context strategy. It runs
in-process without a proxy, a second model, an updater, or CLI session files.
It is a small integration example, not the full `billion-context-pi` extension.

## Install

Use a build with `registerContextStrategy`, `getContextStrategy`, read-only
`sessionManager` history and `sessionStorage` (#2879). Review this code and its dependency before granting
`agent.extension`: trusted extensions run inside the Agent sidecar **outside the
plugin sandbox** and can read the active session.

1. From the repo root, install only the locked sample dependency:

   ```sh
   npm ci --prefix examples/plugins/billion-context --ignore-scripts --no-fund --no-audit
   ```

2. Add `examples/plugins/billion-context` as a local development plugin in
   Desktop, grant `agent.extension` and enable it for the intended project.
   Alternatively, import the entire folder via **Import pi extension**; this
   uses the `pi.extensions` entry and Desktop's own dependency installer.
   Do not import the standalone entry file or install both copies.
3. Start a session without another context strategy. If registration is rejected
   the sample installs neither tools nor prompt instructions. Native manual
   compaction is not intercepted. If a transform fails, Desktop retires the
   strategy for that runtime: the sample stops adding its instructions and its
   tools refuse to run until the extension reloads.

## Use

Ask the agent: "Check acp_status, fold the finished audit, then search the
folded history for traceAlpha and restore the matching block." The tools are
model calls, not slash commands. An example sequence in a synthetic session:

```text
acp_status({})
compress({"startRef":"m00002","endRef":"m00002","summary":"Verified shipment records and retained the timestamp of the matching entry."})
search_context({"query":"traceAlpha"})
decompress({"blockId":"b1"})
```

Use the refs returned by `acp_status` in your own session. It lists up to 80
eligible groups, their character counts, previews and current block IDs. A
complete assistant/tool exchange counts as **one** group, even with multiple
parallel calls. Users, the last two groups, incomplete tool transactions,
non-text results and indistinguishable duplicate groups are protected. If a
second copy arrives, run `acp_status` again before using an older reference.

Select at least 5,000 eligible characters and provide a summary of 50 to
20,000 characters. The summary including its `[Folded history ...]` marker
must be shorter than the text it replaces. Protected text does not count.
Rejected folds do not consume a block ID. This length check does not predict
provider token counts. Search returns at most five hits. Restoration affects
the next model request, so leave enough room in the context window.

The adapter stores block metadata and model-written summaries, never a second
copy of raw history. It limits this record to 220 KiB. Decompress older blocks
to free space. Summary content may itself contain sensitive information.
The adapter leaves a request untouched for any block whose original groups
are missing or ambiguous. In particular, decompress cannot bring back messages
already excluded by a native manual checkpoint. This example supports one
level of folding and does not implement background compaction or cache analytics.

## Offline verification

After installing the sample dependency and provisioning the existing workspace
dependencies, run from the repository root (POSIX shell):

```sh
sample="$PWD/examples/plugins/billion-context"
home="$(mktemp -d)"
env -i PATH="$PATH" HOME="$home" node --test "$sample/test/smoke.mjs"
(
  cd packages/agent-runtime || exit 1
  env -i PATH="$PATH" HOME="$home" PI_DESKTOP_TEST_BILLION_CONTEXT=1 \
    node node_modules/vitest/vitest.mjs run src/extensions/billion-context.integration.test.ts --no-cache
)
```

Both checks use synthetic history and the installed kernel, without external
requests, credentials or a running Desktop. The first covers multi-call groups,
history edits, manual checkpoints, timestamp drift, duplicate content, strategy
conflicts and sequential writes. The second uses `TrustedExtensionRunner` and
its production loader, reloads from JSON-backed test storage and verifies that
a new live message survives a fold and that the original returns after a search
and restore. It also drives the Desktop tool loop with a loopback provider.
The opt-in flag makes a missing dependency a failure instead of a skip.

## Verify across processes

From the repository root, with the locked sample dependency installed:

```sh
pnpm --filter @pi-desktop/host-runtime... build
cargo build -p host-core --locked
node scripts/e2e-billion-context.mjs
```

The test creates an isolated session and uses a local provider to trigger the
tools. It restarts both Host Core and the sidecar after compression, checks
that the next request contains the summary, then searches and restores the
exact source record. Disabling the extension must restore `new_context`.

## Verify the Desktop plugin lifecycle

With the sample dependency and Host Core built as above, run from the repository
root in a graphical environment with Electron installed:

```sh
pnpm --filter @pi-desktop/desktop... build
node scripts/e2e-trusted-extensions.mjs --billion-context
```

The runner launches Electron twice with the same temporary profile. It uses
the renderer's development-plugin permission confirmation IPC, not the OS
folder picker. A local provider drives tool calls and records requests so the
test can check which text actually reached the model boundary. It exercises
denied and granted access, rejected folds, session isolation, restart, search,
fork, disable and re-enable, restore, history replacement and uninstall.
This does not test a model's ability to choose when to compress.

## Paid Desktop E2E with DeepSeek

Build Desktop and Host Core as above. In a graphical terminal with a test
`DEEPSEEK_API_KEY` already provided, run from the repository root:

```sh
node scripts/e2e-trusted-extensions.mjs --billion-context --deepseek
```

Both flags are required. Without `--deepseek`, the Desktop scenario uses the
local fixture provider. Missing credentials stop the paid run before startup.
Do not set `E2E_ROOT`, `E2E_KEEP_ARTIFACTS=1` or `DEBUG_E2E=1` for a paid run.

An authenticated loopback relay keeps the official key out of Desktop and the
plugin. It forwards synthetic history, filtered instructions and the available
test tools to `api.deepseek.com` (`deepseek-v4-flash`, at most 12 requests
across both launches, at most 512 output tokens per request). The first turn
asks the model to find and fold a report. After Electron restarts, the second
asks it to search and restore the report and return a random code omitted from
the summary. The test checks the actual requests as well as the final answer.
It tests model-generated tool calls with explicit tasks, not autonomous timing.

## Paid runner-only check without Electron

After building the packages and host above, check the live path without a
credential or provider call. This loads the real extension, finds the synthetic
record via `acp_status`, checks the other three tools and stops before HTTP:

```sh
node scripts/e2e-billion-context.mjs --preflight
```

For the paid test, provide `DEEPSEEK_API_KEY` in the test environment:

```sh
node scripts/e2e-billion-context.mjs --deepseek
```

Alternatively, run the following in a local Bash or Zsh terminal. The subshell
keeps the key out of shell history and drops it on exit. Never paste a key in
the command, a test file or a chat.

```sh
(
  printf 'DeepSeek API key: ' >&2
  IFS= read -rs DEEPSEEK_API_KEY || exit 1
  printf '\n' >&2
  export DEEPSEEK_API_KEY
  node scripts/e2e-billion-context.mjs --deepseek
)
```

This mode bypasses the loopback server. It loads the sample via the Desktop
extension runner and uses an isolated Rust host. It sends at most two requests
to `api.deepseek.com` (`deepseek-v4-flash`, 256 output tokens each, no retries).
Each request contains one registered tool, test instructions and either a
synthetic record or its folded form. The first call supplies the summary and
range to `compress`. After restarting the host and reloading the extension,
the test checks search and requests a `decompress` call, then compares the
restored text with the source. The key is not stored in the session or supplied
to the extension. The test does not launch the Desktop UI.
