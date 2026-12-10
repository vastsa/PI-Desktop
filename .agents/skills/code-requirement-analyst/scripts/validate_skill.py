#!/usr/bin/env python3
"""Lightweight structural validator for this Agent Skill package.

This script checks package structure and required frontmatter fields.
It is not a full Agent Skills specification validator and cannot test host discovery.
"""
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
errors = []
warnings = []

skill_md = ROOT / "SKILL.md"
if not skill_md.is_file():
    errors.append("Missing required SKILL.md")
else:
    content = skill_md.read_text(encoding="utf-8")
    if not content.startswith("---\n"):
        errors.append("SKILL.md must begin with YAML frontmatter delimited by ---")
    else:
        end = content.find("\n---", 4)
        if end < 0:
            errors.append("Could not find closing frontmatter delimiter")
            front = ""
        else:
            front = content[4:end]
            name = re.search(r"(?m)^name:\s*([a-z0-9-]+)\s*$", front)
            desc = re.search(r"(?m)^description:\s*(.+)$", front)
            if not name:
                errors.append("Frontmatter requires a lowercase hyphenated name")
            else:
                skill_dir_name = ROOT.name
                if name.group(1) != skill_dir_name:
                    warnings.append(
                        f"Skill name '{name.group(1)}' differs from directory '{skill_dir_name}'"
                    )
                if len(name.group(1)) > 64:
                    errors.append("Skill name exceeds 64 characters")
            if not desc:
                errors.append("Frontmatter requires a non-empty description")
            elif len(desc.group(1)) > 1024:
                warnings.append("Description is unusually long; check host/spec limits")

required = [
    "references/branches/01-requirement-understanding.md",
    "references/branches/02-codebase-investigation.md",
    "references/branches/04-ambiguity-and-clarification.md",
    "references/templates/analysis-report.md",
    "references/templates/clarification-question.md",
    "scripts/validate_skill.py",
]
for rel in required:
    if not (ROOT / rel).is_file():
        errors.append(f"Missing required package file: {rel}")

# Verify that local reference links in SKILL.md resolve.
if skill_md.is_file():
    for rel in re.findall(r"`((?:references|scripts)/[^`]+)`", skill_md.read_text(encoding="utf-8")):
        if not (ROOT / rel).exists():
            errors.append(f"Broken local reference in SKILL.md: {rel}")

for warning in warnings:
    print(f"WARNING: {warning}")
for error in errors:
    print(f"ERROR: {error}")

if errors:
    print(f"FAILED: {len(errors)} error(s), {len(warnings)} warning(s)")
    sys.exit(1)

print(f"PASS: package structure looks valid ({len(warnings)} warning(s))")
print("Note: this is a lightweight structural check, not a host compatibility or behavior test.")
