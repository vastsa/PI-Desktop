import { readComposerSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const composerSource = await readComposerSource();

test("Composer permission menus present only effective selectable modes", () => {
  const permissionControlSource = composerSource.slice(
    composerSource.indexOf('className="composer-permission"'),
    composerSource.indexOf('<div className="composer-right">'),
  );

  assert.match(
    permissionControlSource,
    /\["ask", "accept-edits", "auto"\] as const/,
  );
  assert.match(
    permissionControlSource,
    /aria-checked=\{composerPermissionMode === candidate\}/,
  );
  assert.match(
    permissionControlSource,
    /\{t\(PERMISSION_MODE_I18N_KEYS\[candidate\]\)\}/,
  );
  assert.doesNotMatch(permissionControlSource, /permissionInherit/);
  assert.doesNotMatch(permissionControlSource, /\["inherit",/);
});

test("Goal uses the resolved session permission and the ordinary guarded menu", () => {
  assert.match(composerSource, /composerPermissionMode=\{effectivePermissionMode\}/);
  const picker = composerSource.slice(composerSource.indexOf('className="composer-permission"'),
    composerSource.indexOf('<div className="composer-right">'));
  assert.match(picker, /open=\{permissionOpen\}/);
  assert.match(picker, /disabled=\{controlsBlocked\}/);
  assert.match(picker, /aria-haspopup="menu"/);
});
