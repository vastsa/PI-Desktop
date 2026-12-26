import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const source = (path) =>
  readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

const ui = await source("components/ui.tsx");
const primitives = await source("features/settings/primitives.tsx");
const settingsPage = await source("features/settings/SettingsPage.tsx");
// Destination pages own the rows since the D684 split; the shell only routes.
const destinationPages = (
  await Promise.all(
    [
      "AboutSettings",
      "AgentBehaviorSettings",
      "AppearanceSettings",
      "ConversationSettings",
      "SystemSettings",
    ].map((file) => source(`features/settings/pages/${file}.tsx`)),
  )
).join("\n");
const importWorkbench = await source("features/settings/import-workbench.tsx");
const modelImport = await source("features/settings/imports/ModelConfigImportPanel.tsx");
const skillImport = await source("features/settings/imports/AgentSkillImportPanel.tsx");
const networkProxy = await source("components/settings/NetworkProxySection.tsx");
const styles = await loadStyles();

/** One rule body out of the composed stylesheet, by exact selector. */
function cssRule(selector) {
  const start = styles.indexOf(`${selector} {`);
  assert.ok(start >= 0, `missing CSS rule ${selector}`);
  return styles.slice(start, styles.indexOf("}", start));
}

/*
  A settings page is a list of decisions. Explanatory prose used to sit in a
  permanent second line under every title, which buried the decisions it was
  explaining; it now lives behind a question mark and shows up on hover or
  focus (D601).
*/
test("a settings row explains itself from a help icon, not a second line", () => {
  // The copy travels as a string, because that is what a tooltip can carry.
  assert.match(
    primitives,
    /\/\*\* Explanatory copy, revealed on demand from the help icon\. \*\/\n {2}description\?: string;/,
  );
  assert.match(primitives, /\{description \? <HelpIcon label=\{description\} \/> : null\}/);
  // A card heading follows the same rule as a row.
  assert.match(primitives, /export function SettingsCard\(\{/);
  assert.match(primitives, /\n {2}description\?: string;\n/);
  // The retired always-on line must not come back through the renderers.
  assert.doesNotMatch(primitives, /settings-row-desc">\{description\}/);
  // The heading's mark is a sibling, not a child: a nested button joins the
  // heading's accessible name, and a screen reader's heading list would then
  // read out the explanation instead of the title.
  assert.match(primitives, /<div className="settings-card-heading-help">/);
  assert.match(
    primitives,
    /<h3 className="settings-card-heading">\{title\}<\/h3>/,
  );
});

/*
  D684 adds the one exception: a card may carry a single visible line that says
  what the group is for. It is orientation for a whole card, not an
  explanation of a row, so it does not reopen the retired second line.
*/
test("a card may orient with one visible caption; a row still may not", () => {
  assert.match(primitives, /\/\*\* One visible line of orientation under the heading\. \*\/\n {2}caption\?: string;/);
  assert.match(
    primitives,
    /\{caption \? <p className="settings-card-caption">\{caption\}<\/p> : null\}/,
  );
  // The caption belongs to the card: SettingsRow keeps title, help mark and
  // live detail only.
  const rowStart = primitives.indexOf("export function SettingsRow(");
  const rowEnd = primitives.indexOf("export function SettingsCard(");
  assert.ok(rowStart >= 0 && rowEnd > rowStart);
  assert.doesNotMatch(primitives.slice(rowStart, rowEnd), /caption\?: string/);
  const caption = cssRule(".settings-card-caption");
  assert.match(caption, /color:\s*var\(--ds-text-secondary\)/);
});

test("the help icon is a focusable button whose name is the sentence", () => {
  const start = ui.indexOf("export function HelpIcon(");
  assert.ok(start >= 0, "ui.tsx should export HelpIcon");
  const helpIcon = ui.slice(start, ui.indexOf("export function Button(", start));
  assert.match(helpIcon, /<TooltipButton/);
  assert.match(helpIcon, /className=\{cx\("ui-help-icon", className\)\}/);
  assert.match(helpIcon, /tooltip=\{label\}/);
  assert.match(helpIcon, /tooltipClassName="ui-tooltip-help"/);
  assert.match(helpIcon, /ariaLabel=\{label\}/);
  assert.match(helpIcon, /<IconHelp size=\{13\} \/>/);
});

test("the help tooltip wraps instead of running off its anchor", () => {
  const tooltip = cssRule(".ui-tooltip-help");
  assert.match(tooltip, /white-space:\s*normal/);
  assert.match(tooltip, /overflow-wrap:\s*anywhere/);

  const icon = cssRule(".ui-help-icon");
  assert.match(icon, /cursor:\s*help/);
  assert.match(icon, /color:\s*var\(--ds-text-muted\)/);
  // Hover and focus share one selector group, so the rule starts at the
  // first of them rather than at a selector of its own.
  const hover = styles.slice(styles.indexOf(".ui-help-icon:hover"));
  assert.ok(hover.length > 0, "missing the .ui-help-icon hover state");
  assert.match(
    hover.slice(0, hover.indexOf("}")),
    /color:\s*var\(--ds-text-secondary\)/,
  );
});

test("explanations stay on complex settings while direct controls need no extra help", () => {
  assert.match(destinationPages, /description=\{t\("settings\.permissionModeDesc"\)\}/);
  assert.match(destinationPages, /<SettingsRow title=\{t\("settings\.mode"\)\}>\s*<SegmentedControl/);
  assert.match(destinationPages, /<SettingsRow title=\{t\("settings\.feedback"\)\}>\s*<Button/);
  assert.match(destinationPages, /<SettingsRow title=\{t\("settings\.enterToSend"\)\}>\s*<SegmentedControl/);
  assert.match(destinationPages, /value=\{settings\.enterToSend \? "enter" : "mod-enter"\}/);
  assert.match(destinationPages, /saveSettings\(\{ enterToSend: value === "enter" \}\)/);
  assert.match(
    primitives,
    /description=\{t\("settings\.largePasteThresholdDesc"\)\}/,
  );
});

test("one settings row renderer owns the layout", () => {
  // The proxy section used to carry its own copy of the row skeleton, which
  // would have kept the retired second line alive.
  assert.doesNotMatch(networkProxy, /function SettingsRow\(/);
  assert.match(
    networkProxy,
    /import \{ SettingsRow \} from "\.\.\/\.\.\/features\/settings\/primitives";/,
  );
});

test("empty import states show scan scope inline while result options keep help", () => {
  // Scan scope is readable before starting a scan. Result-specific mode
  // guidance remains available from its existing help control.
  assert.doesNotMatch(importWorkbench, /className="import-hint"/);
  assert.match(importWorkbench, /hint\?: string;/);
  assert.match(skillImport, /hint=\{t\("settings\.importAgentScanModeHint"\)\}/);
  assert.doesNotMatch(modelImport, /codexCap|importCodexCapped/);
  const idleStart = importWorkbench.indexOf("export function ImportIdle(");
  const idleEnd = importWorkbench.indexOf("export function ImportResults(", idleStart);
  const importIdle = importWorkbench.slice(idleStart, idleEnd);
  assert.match(
    importIdle,
    /<p className="import-idle-description">\{copy\}<\/p>/,
  );
  assert.doesNotMatch(importIdle, /<HelpIcon/);
  assert.match(importWorkbench, /\{hint \? <HelpIcon label=\{hint\} \/> : null\}/);
  assert.match(cssRule(".import-idle-description"), /color:\s*var\(--ds-text-muted\)/);
});
