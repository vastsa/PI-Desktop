# ADR 0354: Localize Session Expert display text without changing runtime identity

- Status: Proposed
- Related: [ADR 0267](0267-plugin-labels-follow-the-app-language.md) ·
  [Session Experts and task slots](session-experts-and-task-slots.md) ·
  [Session Expert manifest contract](../spec/07-plugins/19-session-experts.md)

## Context

A plugin can contribute several Experts. Translating the plugin name does not
translate those Experts, and replacing the author's label in the manifest would
also change the label used to assemble runtime resources. A language switch
should change what the user sees, not what the agent receives.

## Decision

Keep an optional `i18n` map on each `contributes.experts[]` entry, shared by
all its versions. Each locale can supply `label`, `description`, or both.
Electron Main resolves display text for the catalog and the bound session
using the SDK's locale mapping: `zh`, `zh-CN`, `zh-Hans`, `zh-SG` and supported
Simplified Chinese variants select `zh-CN`; other locales, including `zh-TW`,
select `en`.

Resolve each Expert field independently. If the selected translation is absent
or blank, use the author's flat field, not the other locale's translation.
Otherwise, adding a translation for one audience could replace the original
text for another. The source plugin name still follows ADR 0267: try the
selected locale, then the other contract locale, then `manifest.name`.

## Consequences

The existing locale change event refreshes the catalog and the active session.
The picker, chip, monogram and hover card use the resolved text. Plugins without
translations keep their original copy and need no migration. A partial
translation can leave the description in the author's language.

No translated text is stored in the session binding. The plugin ID, Expert ID,
`boundVersion`, runtime label, prompts and permissions stay unchanged.
