import assert from "node:assert/strict";
import test from "node:test";
import {
  isAbsoluteReviewPath,
  isOutsideReviewPath,
  reviewChangeAbsolutePath,
} from "../src/lib/review-path.ts";

const BS = String.fromCharCode(92);

test("workspace-relative review paths resolve against the recorded root", () => {
  assert.equal(
    reviewChangeAbsolutePath({ path: "src/app.ts", root: "F:/PI-Desktop" }),
    "F:/PI-Desktop/src/app.ts",
  );
  assert.equal(
    reviewChangeAbsolutePath({ path: "src" + BS + "app.ts", root: "F:" + BS + "PI-Desktop" + BS }),
    "F:" + BS + "PI-Desktop" + BS + "src" + BS + "app.ts",
  );
});

test("review labels use the recorded root's separators throughout nested paths", () => {
  for (const [root, path, expected] of [
    ["F:\\Python\\sample_server", "src/app.ts", "F:\\Python\\sample_server\\src\\app.ts"],
    ["D:\\", "src/app.ts", "D:\\src\\app.ts"],
    ["D:/repo", "src\\app.ts", "D:/repo/src/app.ts"],
    ["\\\\host\\share/project/", "src/app.ts", "\\\\host\\share\\project\\src\\app.ts"],
    ["/", "src/app.ts", "/src/app.ts"],
    ["/home/a\\b/", "src/a\\b.ts", "/home/a\\b/src/a\\b.ts"],
  ]) {
    assert.equal(reviewChangeAbsolutePath({ root, path }), expected);
  }
});

test("absolute review paths are returned untouched for every root kind", () => {
  const windows = "C:" + BS + "temp" + BS + "out.txt";
  for (const path of ["D:/ACE_Data/season.yaml", windows, "/etc/hosts"]) {
    assert.equal(reviewChangeAbsolutePath({ path, root: "F:/PI-Desktop" }), path);
  }
});

test("a missing recorded root never invents a location", () => {
  assert.equal(reviewChangeAbsolutePath({ path: "src/app.ts" }), "src/app.ts");
  assert.equal(reviewChangeAbsolutePath({ path: "src/app.ts", root: "" }), "src/app.ts");
  assert.equal(
    reviewChangeAbsolutePath({ path: "src" + BS + "app.ts", root: "F:" + BS + "PI-Desktop" }),
    "F:" + BS + "PI-Desktop" + BS + "src" + BS + "app.ts",
  );
});

test("outside-workspace spellings are recognised as having no internal open", () => {
  assert.equal(isOutsideReviewPath({ path: "src/app.ts" }), false);
  assert.equal(isOutsideReviewPath({ path: "D:/ACE_Data/season.yaml" }), true);
  assert.equal(isOutsideReviewPath({ path: "../sibling/file.ts" }), true);
  assert.equal(isAbsoluteReviewPath("src/app.ts"), false);
  assert.equal(isAbsoluteReviewPath("C:" + BS + "temp"), true);
  assert.equal(isAbsoluteReviewPath(BS + "Users" + BS + "someone" + BS + "a.ts"), true);
  assert.equal(isOutsideReviewPath({ path: BS + "Users" + BS + "someone" + BS + "a.ts" }), true);
});
