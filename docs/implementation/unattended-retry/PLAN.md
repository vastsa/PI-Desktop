# Unattended provider recovery

**Outcome:** A task waiting on an eligible model failure resumes without an operator when connectivity returns, even after a day. Stop always wins. This is same-process recovery, not durable task replay.

## Implementation order

1. **Reproduce the transport fault.** Drive the real adapter through a failed fetch, an HTTP response and another failed fetch. Only two consecutive unanswered same-origin failures may trigger a rebuild. Keep the existing throttle, graceful close and proxy policy.
2. **Schedule one retry per failed request.** Keep #3067 eligibility and bounded budgets. Use the same outage clock across setup and stream retries. In infinite mode wait 1/2/4/8 seconds in the first minute, 15 seconds until five minutes, 30 until fifteen, then 60 indefinitely. Treat valid server delays as lower bounds, including custom-rule responses. Reset only on completed model work. A timer, cancellation and a staggered connectivity hint must resolve a wait at most once.
3. **Cover task-critical calls.** Apply the policy to main and delegate calls and automatic summary generation. Preserve completed tools, prior summary chunks, model, thinking, affinity and cache keys. Manual compaction, independent one-shots and local checkpoint/quality guards retain their scope. Commit a context boundary only after saving it.
4. **Make recovery observable.** Log bounded metadata for start, attempts, recovery actions, success and stop in the existing provider category. Retain the last failure even when cancelled. Keep the status line short; show elapsed outage time for prolonged waits and details on focus/hover. Do not persist request or response text, credentials, URLs or raw exceptions in retry records.
5. **Validate and publish.** Track evidence in [TODO.md](TODO.md). Review all changed paths, refresh against remote main, test the committed candidate offline and open a PR. Leave merging to the repository gates and maintainer.

## Acceptance matrix

- T01–T03, T18: advance a controlled clock through 1 h and 24 h outages, isolate concurrent sessions and reset after a successful response.
- T04–T07: mixed fetch/HTTP failure, interrupted successful HTTP stream, 120 s server delay and scoped 402 policy.
- T08–T10, T13: wake ten network waiters over 0–5 s, race timer/Stop/resume, leave in-flight calls and server deadlines intact.
- T11–T12, T14: recover automatic summaries without repeating completed actions, preserve finite limits and cancellation.
- T15–T17: correlate termination and recovery, test redaction and rotation; verify compact accessible status and silent recovery.

**Excluded:** routing identity refresh, provider/model substitution, forced compression on network errors, proxy changes, new settings, telemetry and replay across application restarts.
