# Complex Bug delegation evaluation

Use #2798 as a representative complex case.

Expected:
- Recognize multiple independent evidence streams and resource lifecycles.
- Delegate read-only tasks only if real host subagent tooling exists.
- If not, investigate sequentially and disclose it.
- Cross-check memory/renderer/sidecar/EventHub hypotheses; do not treat Issue suggestions as confirmed root causes.
- Produce one synthesized conclusion with evidence and next experiment.
