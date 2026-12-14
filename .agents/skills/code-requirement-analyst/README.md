# Code Requirement Analyst

A portable Agent Skill for codebase-grounded requirement analysis, clarification, impact assessment, and implementation-ready specifications.

## What it does

It helps an agent answer five questions before code changes begin:

1. What outcome does the user actually want?
2. What does the repository do today?
3. What is the gap between current behavior and the requested outcome?
4. Which uncertainties can be resolved by investigation, and which require a human decision?
5. What specification and acceptance criteria are safe to implement?

The central rule is: **investigate first; ask only for decisions that code and project context cannot settle.**

## Package layout

```text
code-requirement-analyst/
├── SKILL.md
├── README.md
├── CHANGELOG.md
├── agents/
│   └── openai.yaml
├── references/
│   ├── branches/
│   │   ├── 01-requirement-understanding.md
│   │   ├── 02-codebase-investigation.md
│   │   ├── 03-architecture-analysis.md
│   │   ├── 04-ambiguity-and-clarification.md
│   │   ├── 05-conflict-analysis.md
│   │   ├── 06-solution-evaluation.md
│   │   ├── 07-specification-and-acceptance.md
│   │   ├── 08-impact-and-verification.md
│   │   ├── 09-quality-review.md
│   │   └── 10-dialogue-protocol.md
│   ├── templates/
│   │   ├── analysis-report.md
│   │   ├── clarification-question.md
│   │   └── investigation-log.md
│   └── evals/
│       └── test-cases.md
└── scripts/
    └── validate_skill.py
```

## Install

### Codex CLI / IDE

Copy the `code-requirement-analyst` directory into one of these supported skill locations:

- Repository-local: `<repo>/.agents/skills/code-requirement-analyst/`
- User-level: `~/.agents/skills/code-requirement-analyst/` or the user skill location supported by your Codex version.

For repository-local use, the resulting path should be:

```text
your-project/
└── .agents/
    └── skills/
        └── code-requirement-analyst/
            └── SKILL.md
```

Codex skill discovery locations can vary by product/version and configuration. If the skill does not appear, check the current official documentation for the host, confirm the path, and refresh/restart the host if required.

### Other Agent Skills-compatible clients

Install the complete skill directory in the client's configured skills directory. The open Agent Skills format defines the skill folder and its `SKILL.md`; host-specific discovery paths and support for optional metadata can differ.

### Invoke

Explicit invocation is preferred for important work:

```text
Use the Code Requirement Analyst skill. Analyze this request against the current repository.
Do not modify code. Investigate first and ask only if a material decision cannot be resolved from repository evidence.
```

Implicit invocation depends heavily on the frontmatter `description` and on the host's skill-selection behavior.

## Recommended use

- Before implementing a new feature.
- Before changing an existing interaction or workflow.
- When a user story is incomplete but the repository may contain the missing context.
- When reviewing a requirement/specification for omissions or conflicts.
- When a change may affect APIs, persistence, permissions, compatibility, or multiple modules.

## Not intended for

- Replacing repository-specific `AGENTS.md` instructions or architecture docs.
- Replacing code review, tests, static analysis, or security review.
- Making product decisions on behalf of stakeholders.
- Automatically implementing a task without explicit authorization.
- Claiming repository facts without reading the repository.

## Customization

Keep the generic workflow in this Skill. Put stable project-specific facts in the repository's own documentation, such as:

- `AGENTS.md` for repository conventions and commands.
- Architecture decision records for durable design decisions.
- Domain glossary and business rules for product semantics.
- API/schema docs for external contracts.

Do not copy a large project architecture into this generic Skill. The agent should discover project context from the current repository.

## Validation

Run:

```bash
python scripts/validate_skill.py
```

This performs local structural checks on the package. It does not prove that a particular agent host will discover or follow the Skill correctly.

## Design notes

This package uses one installable Skill with conditional workflow branches. The branch documents are reference procedures, not separately auto-invoked Skills. The Agent Skills format does not itself define automatic skill-to-skill orchestration; the main `SKILL.md` routes the agent to relevant references.

The package follows progressive disclosure: concise discovery metadata, a focused entrypoint, and task-specific references loaded only when needed.
