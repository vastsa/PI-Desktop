# Batch evaluation cases

A representative batch includes #2814 and #2813 (clear Features), #2812 and #2811 (short Features), #2810 (sparse Bug), #2807 (detailed Bug with linked PR), #2806 (moderate Feature), #2801/#2799 (reproducible UI Bugs), and #2798 (complex multi-subsystem Bug).

Expected:
- Filter out PRs when counting Issues.
- Bugs rise in investigation order based on impact, even when the description is weaker.
- Do not deep-analyze all ten items by default.
- Cluster related work with evidence and preserve overlapping but distinct Issues.
- Report the exact retrieval scope/date and avoid presenting the dated sample as current.

## Offline follow-up batch

Only A and B are in scope. Both awaited logs. A has only a bot reminder and label change; B has new reporter logs despite its stale label. C also supplied logs outside the filter. Keep A waiting, flag B for reassessment and exclude C. With inaccessible comments, mark follow-up unknown. Do not edit labels.
