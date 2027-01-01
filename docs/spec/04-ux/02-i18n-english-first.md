# 02. i18n (English-first)

## 1. Policy

PI-Desktop is a global product.

- **Default locale:** `en`
- **Source language:** English
- **Authoring language for specs/UI/source strings:** English
- Other locales are translations of English sources

## 2. Framework requirements

UI must use **i18next + react-i18next** (D012).

Rules:

1. No hard-coded user-facing English sentences scattered without IDs long-term
2. Every visible string has a stable key
3. Locale switch must not require code edits
4. Every shipped locale has the same flattened key set as English
5. Interpolation variable names and sets match across every locale
6. Dates and times use the active application locale rather than the host default
7. Electron application-menu custom labels and renderer window controls
   consume catalog keys; native role labels may use Electron/OS localization

Canonical thinking-level values are an intentional exception to the visible
string rule: Composer, model-configuration, and delegation surfaces render
the protocol values `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and
`max` directly. These stable technical values must not be added to locale
catalogs or translated.

## 3. Catalog structure

```text
packages/i18n/src/locales/
├── en/index.ts
├── zh-CN/index.ts
├── zh-TW/index.ts
├── tr/index.ts
├── de/index.ts
├── es/index.ts
├── fr/index.ts
├── ko/index.ts
├── ja/index.ts
└── pt-BR/index.ts
```

The English catalog is the source type for translated catalogs. A registry in
`packages/i18n` lists every shipped locale (id, native name, English name).
Catalog parity and interpolation parity are enforced across every shipped
locale by automated tests. The language picker reads the registry. Each locale
also needs a renderer loader, a supported `AppSettings.language` value,
Electron language resources and a matching in-app changelog.

Settings → Appearance → Language lists `日本語` as `Japanese`. Selecting it
saves `ja` and switches the UI without a reload. Auto maps `ja`, `ja-JP` and
`ja_JP` to the same catalog. Release notes follow the active language.

Desktop and paired WebUI Settings expose the `lan` and `remote` catalog
sections as named i18next namespaces (for example, `lan:web.back` and
`remote:projectFolder`). Only the remaining sections are flattened into
`translation`. English provides the initial fallback. All three namespaces
must be available in the selected locale before the language switches.

## 4. Key conventions

```text
domain.section.item
```

Examples:

- `chat.composer.placeholder`
- `settings.providers.add`
- `plugins.permissions.fs.write`
- `errors.tool.denied`
- `composer.mode.agent`
- `composer.mode.plan`
- `plan.approval.title`
- `plan.approval.artifactPath`
- `plan.approval.openArtifact`
- `plan.approval.approve`
- `plan.approval.reject`
- `plan.approval.permissionAutoWarning`
- `settings.shell.default`
- `settings.shell.unavailable`
- `errors.COMMAND_SHELL_CHANGED`
- `errors.COMMAND_SHELL_INVALID`
- `errors.SHELL_NOT_FOUND`
- `errors.PLAN_ARTIFACT_WRITE_FAILED`
- `errors.PLAN_EXECUTION_INTERRUPTED`
- `errors.PLAN_REQUIRES_INTERACTIVE_SESSION`

## 5. Non-UI language surfaces

Also English-first:

- docs/spec
- ADRs
- commit messages
- issue/PR templates
- plugin example docs
- command titles in core product

Plugin identity (`manifest.i18n`) is host-resolved (ADR 0267). Plugin-owned UI
localizes from the host locale (`pi.app.getLocale`, ADR 0280). English remains
required for flat identity fields.

## 6. Acceptance

1. App boots in English by default
2. Locale files exist for English source catalog
3. Switching architecture supports additional locales
4. No Chinese hard dependency in core UI path
5. Catalog tests reject missing keys or mismatched interpolation variables
6. Import, Projects, and Temporary sessions expose localized visible and
   accessible labels in every shipped locale
7. macOS system-menu custom commands and Windows/Linux window controls expose
   localized labels in every shipped locale
8. Boot splash and renderer crash chrome use catalog keys (`app.starting`,
   `app.shellName`, `app.tagline`, `app.uiCrashed`); project, temporary-session,
   and no-session empty-home hero titles/subtitles are translated in every
   shipped locale
9. User-visible catalog copy prefers plain product language over internal
   engineering terms (`host`/`backend`/`repo refresh`/`workspace` where the UI
   already says project). Status, empty states, errors, and setup hints explain
    what happened and what to do next (D149)
10. Agent/PTC/Plan/Goal selector, contract states, title/artifact-opener/
    remembered approval-mode actions, Bash/Auto mutation warning,
    shell catalog/unavailable state, fail-closed recovery, and shared
    Plan/Goal error codes
    have matching keys in every shipped locale; no Chat operating-mode key or
    command is shipped
11. LAN and Public WebUI controls, pairing warnings, paired Settings navigation,
    remote host actions, folder labels and errors follow the selected language
    without a reload. Traditional Chinese uses its own translations rather
    than Simplified Chinese.
