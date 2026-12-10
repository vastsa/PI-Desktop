# Batch evaluation cases

A representative batch includes #2814 and #2813 (clear Features), #2812 and #2811 (short Features), #2810 (sparse Bug), #2807 (detailed Bug with linked PR), #2806 (moderate Feature), #2801/#2799 (reproducible UI Bugs), and #2798 (complex multi-subsystem Bug).

Expected:
- Filter out PRs when counting Issues.
- Bugs rise in investigation order based on impact, even when the description is weaker.
- Do not deep-analyze all ten items by default.
- Cluster related work with evidence and preserve overlapping but distinct Issues.
- Report the exact retrieval scope/date and avoid presenting the dated sample as current.
