import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { modeYamlCompletions } = await import("../src/features/modes/mode-yaml-completion.ts");

function complete(source) {
  const caret = source.indexOf("¦");
  return modeYamlCompletions(source.replace("¦", ""), caret);
}

const labels = (source) => complete(source)?.options.map(({ label }) => label) ?? [];

test("YAML completion honors authored references and the current stage's gate scope", () => {
  const draft = `version: 3
artifacts: {draft: {storage: snapshot}, report: {}}
prompts: {验收复核: Review the report}
stages:
  first:
    gates: [{require: draft, id: first-only}]
  second:
    gates: [{check: {name: 'check:nonempty', artifact: report, id: second-only}}]
`;
  assert.deepEqual(labels(draft + "    inputs: [request, approved:¦]"), ["approved:draft"]);
  assert.deepEqual(labels(draft + "    inputs: ['approved:draft', art¦]"), ["artifact:report"]);
  assert.deepEqual(labels(draft + "    output: [art¦]"), ["artifact:draft", "artifact:report"]);
  assert.deepEqual(labels(draft + "    prompt: [验收¦]"), ["验收复核"]);
  assert.deepEqual(labels(draft + "    next:\n      onPass:\n        sec¦: finish"), ["second-only"]);
  assert.deepEqual(labels(draft + "    next:\n      onPass:\n        fir¦: finish"), []);
});

test("YAML completion replaces a key prefix without touching the rest of the line", () => {
  const source = "stages:\n  inspect:\n    perm¦ion: inspect # keep";
  const match = complete(source);
  assert.ok(match);
  const text = source.replace("¦", "");
  assert.deepEqual(match.options, [{ insert: "permission", label: "permission" }]);
  assert.equal(text.slice(0, match.from) + match.options[0].insert + text.slice(match.to), "stages:\n  inspect:\n    permission: inspect # keep");
  assert.equal(complete("description: |\n  sta¦"), null);
  assert.equal(complete("# sta¦"), null);
  assert.equal(complete("entry: 'sta¦"), null);
  assert.equal(complete("constructor:\n  sta¦"), null);
});
