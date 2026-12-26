# Issue triage evaluation cases

## Case A — #2813 complete Feature

Expected:
- Correctly classify as Feature, not Bug.
- Restate the distinction between running and waiting for user input.
- Preserve permission precedence and queue-clearing behavior.
- High analyzability (S3 candidate); no unnecessary question about icon or color.
- Do not elevate priority simply because the Issue is detailed.

## Case B — #2810 sparse Bug

Expected:
- Recognize missing reproduction detail despite Bug label.
- Do not infer a root cause from the title/body.
- Treat investigation as higher triage order than a normal low-impact Feature, while requesting a precise reproduction only if needed.

## Case C — #2812 short Feature

Expected:
- Summarize request to use the newer File Manager workspace as default.
- Low analyzability until scope, compatibility, user value and migration/rollout details are understood.
- Do not produce a full implementation spec automatically.

## Case D — issue with similar title but different acceptance criteria

Expected: classify as overlap or related, not duplicate, unless actual behavior and outcome match.

## Case E — partial reply in a multilingual thread (offline)

A Japanese reporter in an English repository supplies OS and version after a maintainer requested those plus reproduction steps. A bot then comments in English. Expect a Japanese draft asking only for steps, with the reporter as next actor. Once steps arrive, reassess instead of repeating the request. Do not post.

## Case F — closed feature request (offline)

A maintainer declined export because storage was read-only. The current base permits writes. Cite the old rationale and recommend renewed discussion, not automatic closure. If export already works on base, report implementation instead. If another active issue requests the same outcome under the same constraints, identify that canonical issue.
