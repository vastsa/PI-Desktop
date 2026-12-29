import assert from "node:assert/strict";
import test from "node:test";
import { accessibleReviewColor } from "../src/lib/review-syntax-contrast.ts";

test("Review keeps compliant foregrounds and leaves unrelated CSS colors untouched", () => {
  assert.equal(accessibleReviewColor("#383a42", [245, 245, 245]), "#383a42");
  assert.equal(accessibleReviewColor("#98c379", [35, 55, 44]), "#98c379");
  assert.equal(accessibleReviewColor("currentColor", [245, 245, 245]), "currentColor");
});

test("Review darkens washed-out light tokens and brightens dim dark tokens without changing their hue family", () => {
  const channels = color => color.slice(1).match(/../g).map(c => Number.parseInt(c, 16));
  const light = channels(accessibleReviewColor("#50a14f", [209, 233, 219]));
  assert.ok(light[1] < 161 && light[1] > light[0] && light[1] > light[2]);
  const dark = channels(accessibleReviewColor("#7f848e", [45, 45, 45]));
  assert.ok(dark[2] > 142 && dark[2] > dark[1] && dark[1] > dark[0]);
});
