#!/usr/bin/env python3
from pathlib import Path
import re, sys

ROOT = Path(__file__).resolve().parents[1]
errors = []
required = ["SKILL.md", "README.md", "CHANGELOG.md", "agents/openai.yaml"]
for rel in required:
    if not (ROOT / rel).is_file(): errors.append(f"missing required file: {rel}")

skill = (ROOT / "SKILL.md").read_text(encoding="utf-8") if (ROOT / "SKILL.md").exists() else ""
if not re.search(r"(?m)^name:\s*github-issue-pr-analyst\s*$", skill):
    errors.append("SKILL.md frontmatter name must be github-issue-pr-analyst")
for forbidden in ["references/branches/", "通用代码需求分析工作流", "REVIEW_SPEC", "IMPLEMENT_AFTER_APPROVAL"]:
    if forbidden in skill:
        errors.append(f"unexpected code-analysis scope in main Skill: {forbidden}")
for rel in ["workflows/issue/triage.md", "workflows/issue/bug-investigation.md", "workflows/pr/review.md", "workflows/batch/recent-issues.md", "workflows/batch/recent-prs.md"]:
    if not (ROOT / rel).is_file(): errors.append(f"missing workflow: {rel}")

md_files = list(ROOT.rglob("*.md"))
for p in md_files:
    text = p.read_text(encoding="utf-8")
    if not text.strip(): errors.append(f"empty markdown file: {p.relative_to(ROOT)}")
    if "TODO: fill" in text: errors.append(f"placeholder text: {p.relative_to(ROOT)}")

if errors:
    print("VALIDATION FAILED")
    for e in errors: print("-", e)
    sys.exit(1)
print(f"VALIDATION PASSED: {len(md_files)} Markdown files, independent Issue/PR scope")
