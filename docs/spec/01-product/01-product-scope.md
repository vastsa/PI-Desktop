# 01. Product Scope

## 1. Positioning

PI-Desktop is for developers and power users who want a local agent that can read/modify projects with visible control.

It combines:

- strong desktop UX
- pi agent capabilities
- Rust-backed local host operations
- user-extensible plugins
- standalone MCP servers, Skills, and Subagents

## 2. Target users

### Primary
- Developers using coding agents daily
- Users who need local file/command execution
- Users in the pi ecosystem

### Secondary
- Teams needing custom providers/base URLs
- Plugin authors extending workflows

## 3. Core scenarios

### A. Project Q&A
Open a repository and ask architecture/code questions.

### B. Controlled edits
Request a code change, review tool calls, approve writes.

### C. Run and diagnose
Run tests/commands, inspect outputs, iterate.

### D. Multi-session work
Keep parallel sessions for refactor, debugging, docs, etc.

### E. Custom plugin extension
Install or develop local plugins for commands, panels, tools, skills, themes,
MCP servers, resident services, and message-bus integrations.

### F. Plan approval and staged goals
Use Plan to review a checkpoint before execution, or select Goal to pursue
an objective across turns and review the evidence for each criterion.

### G. Daily workflow support
Import sessions from other local agents, prepare file references in the
composer, use the work panel for review/browser/files, manage
notifications, and run scheduled prompts manually or on a remembered cadence.

### H. Portable configuration sync

Configure an encrypted S3 vault for portable preferences and user-owned
capabilities, review category and credential inclusion, and reconcile changes
across devices without synchronizing conversation history or source files.

## 4. Current shipped scope

- Electron desktop app for macOS arm64 and Intel x64, Windows x64, and Linux x64 and arm64 release lanes
- English default UI + i18n framework
- Session create/switch/restore
- Multi-provider configuration
- Secure API key storage
- Streaming output + abort
- Workspace binding
- Builtin tools: Read / Write / Edit / Glob / Bash (+ Grep)
- Tool-call visualization
- Permission confirmations
- JSONL transcript persistence with a SQLite index
- Agent / PTC / Plan / Goal operating modes on one agent runtime
- Work panel: Review artifacts, Browser previews, transcript-linked files, and the vendored file manager view
- Project archive, multi-project sidebar, session fork/import, and notifications
- Opt-in local MCP control for project, session, Agent, workspace, and reviewed
  desktop operations
- Extensions page: local plugins, marketplace packages, MCP, Skills, and
  Subagents with activation scopes
- Scheduled task records with manual execution and cadence metadata
- Host-owned encrypted S3 configuration backup/sync with category selection,
  conditional-write probing, three-way merge, and local activation review
- Rust host core skeleton for privileged operations

## 5. Out of scope (current phase)

- Remote Gateway / browser remote control; local loopback MCP control is the
  explicitly bounded exception described by ADR 0203
- Full IDE experience
- Trusted plugin provenance/signatures and a capability sandbox for raw plugin
  Node APIs
- Mobile clients
- Billing systems
- Computer Use browser takeover

## 6. Operating modes

| Product selector | Behavior |
|---|---|
| Agent | The pi Agent runs with the full execution tool set under the selected permission policy. |
| PTC | Select PTC in the Composer, use `/ptc-mode`, or set the session default. The provider sees `codemode` and explicit controls only. Ordinary task tools, including activated plugin and MCP tools, run through the sandbox SDK under the same per-call permissions and approvals as Agent. |
| Plan | Select Plan or use `EnterPlanMode` from Agent or PTC. The same agent inspects the workspace and calls `SubmitPlan(title, markdown, question)` for approval. Write/Edit are denied and only declared plan-safe plugin actions may run. |
| Goal | The user selects Goal and sends an objective. The Host starts a staged run. The shipped `work` stage uses Agent permissions and requires an evidence artifact for completion. Sending a Goal does not create a Plan approval. |

Plan is not a strict read-only security boundary: Bash under `ask` or
`accept-edits` prompts, while Bash under `auto` may mutate the workspace.
The approval card opens the Plan artifact and defaults to the session's
effective permission. Approval resumes in Agent; rejection leaves Plan editable.
Restart interrupts pending, queued or running Plan work without replay. Stored
legacy Goal proposals remain distinct from [staged runs](../../adr/mode-definitions.md).

Existing persisted `Chat` mode values migrate to `Plan`. New sessions and new
scheduled tasks default to Agent. The conversation surface may continue to use
the internal `page = "chat"` route value; that value is not an operating mode.

## 7. Success criteria

1. First useful chat in under 5 minutes
2. Complete one controlled local edit on a real project
3. Tool calls are readable and interruptible
4. Sessions survive restart
5. Renderer never has direct Node/FS privileges
6. UI is fully usable in English
7. A submitted Plan requires matching approval before execution; its exact
   Markdown bytes are preserved in a unique `.pi/plan/*.md` artifact and the
   approval row records its path, hash, size, title and question.
8. PTC cannot call ordinary task tools directly, and no script receives a
   blanket approval. Goal completion must satisfy the active run's gates.

## 8. Naming

- Product: `PI-Desktop`
- Package: `pi-desktop`
- Application ID: `net.aiuo.pi-desktop`
- Window title: `PI-Desktop`

## 9. Platform strategy

| Platform | MVP | Notes |
|---|---|---|
| macOS Apple Silicon | Published | Primary development and acceptance platform; signing/notarization remains credential-gated |
| macOS Intel | Published | Native x64 DMG/ZIP release lane; signing/notarization remains credential-gated |
| Windows x64 | Published | NSIS installer, portable ZIP, and in-app update lane for NSIS; native qualification continues |
| Linux x64 and arm64 | Published | AppImage, deb, and rpm packages; AppImage update lane; glibc 2.35+ (Ubuntu 22.04, Debian 12, Fedora 36+); native qualification continues |
