import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { foldToHostSpelling, projectPathKey } = await import(
  "../src/lib/project-path.ts"
);

/**
 * Issue #2663: `C:\Software\AI` and `C:\SoftWare\AI` showed as two sidebar
 * projects. The entrypoint is Sidebar's `projectEntries.add()`, which mixes
 * raw persisted tab/workspace spellings (`openProjectPaths`, `workspace.path`)
 * with Host-resolved session `projectPath` spellings from the projects table.
 *
 * Round-3 review (#2664): Host resolving one session path does not confirm
 * that a case-variant persisted label names the same directory — on
 * case-sensitive NTFS/WSL volumes it can be an unrelated project, and merging
 * hides a separately saved project entry. A raw spelling is therefore folded
 * onto a Host-resolved spelling only when the Host confirmed that exact
 * spelling (projects-table identity); drive-letter and UNC prefixes are never
 * lowercase-folded by the renderer.
 */

test("a Host-confirmed spelling anchors the entry; a case-variant persisted label stays independent", () => {
  const hostResolved = ["C:/Software/AI"];
  // Host confirmed this exact spelling (projects-table identity).
  assert.equal(
    foldToHostSpelling("C:\\Software\\AI", hostResolved),
    "C:/Software/AI",
  );
  // A case-variant persisted label is not Host-confirmed: keep it.
  assert.equal(
    foldToHostSpelling("C:\\SoftWare\\AI", hostResolved),
    "C:/SoftWare/AI",
  );
});

test("case-sensitive NTFS and WSL identities with two Host-resolved spellings stay distinct", () => {
  const hostResolved = [
    "//wsl.localhost/Ubuntu/home/demo/App",
    "//wsl.localhost/Ubuntu/home/demo/app",
  ];
  assert.equal(
    foldToHostSpelling("//wsl.localhost/Ubuntu/home/demo/App", hostResolved),
    "//wsl.localhost/Ubuntu/home/demo/App",
  );
  assert.equal(
    foldToHostSpelling("//wsl.localhost/Ubuntu/home/demo/app", hostResolved),
    "//wsl.localhost/Ubuntu/home/demo/app",
  );
  assert.equal(
    foldToHostSpelling("C:/Projects/App", ["C:/Projects/app", "C:/PROJECTS/APP"]),
    "C:/Projects/App",
  );
});

test("remote identities and POSIX paths are never folded", () => {
  assert.equal(
    foldToHostSpelling("remote-project:Alpha", ["remote-project:alpha"]),
    "remote-project:Alpha",
  );
  assert.equal(
    foldToHostSpelling("remote::Alpha", ["remote::alpha"]),
    "remote::Alpha",
  );
  assert.equal(foldToHostSpelling("/srv/App", ["/srv/app"]), "/srv/App");
});

test("a raw spelling without Host confirmation keeps its identity", () => {
  assert.equal(foldToHostSpelling("C:/SoftWare/AI", []), "C:/SoftWare/AI");
  assert.equal(
    foldToHostSpelling("C:/SoftWare/AI", ["C:/Other/Path"]),
    "C:/SoftWare/AI",
  );
  // Remote anchors cannot confirm a local directory.
  assert.equal(
    foldToHostSpelling("C:/SoftWare/AI", ["remote-project:C:/software/ai"]),
    "C:/SoftWare/AI",
  );
});

/**
 * User-path reproduction of Sidebar's `projectEntries` merge: raw persisted
 * labels and Host-resolved session paths enter the same map, keyed by the
 * Host-confirmed spelling of each entry.
 */
function sidebarProjectEntries({ labels, sessions }) {
  const hostSpellings = sessions.flatMap((session) =>
    session.projectPath ? [session.projectPath] : [],
  );
  const byPath = new Map();
  const add = (rawPath) => {
    const path = foldToHostSpelling(rawPath, hostSpellings) ?? rawPath;
    const normalized = projectPathKey(path);
    if (!normalized) return;
    const existing = byPath.get(normalized);
    if (existing) {
      existing.open += 1;
      return;
    }
    byPath.set(normalized, { path, key: normalized, sessions: 0, open: 1 });
  };
  for (const label of labels) add(label);
  for (const session of sessions) {
    const sessionPath = projectPathKey(session.projectPath);
    if (!sessionPath) continue;
    const entry = byPath.get(sessionPath);
    if (entry) entry.sessions += 1;
  }
  return [...byPath.values()];
}

test("restored label with Host-confirmed same directory shows a single sidebar entry", () => {
  // Host resolved the project row under this exact spelling; the restored
  // tab label uses the Host-confirmed spelling (and its separator variants).
  assert.deepEqual(
    sidebarProjectEntries({
      labels: ["//wsl.localhost/Ubuntu/home/demo/app"],
      sessions: [{ projectPath: "//wsl.localhost/Ubuntu/home/demo/app" }],
    }).map((entry) => [entry.key, entry.sessions]),
    [["//wsl.localhost/Ubuntu/home/demo/app", 1]],
  );
  assert.deepEqual(
    sidebarProjectEntries({
      labels: ["C:\\Software\\AI\\"],
      sessions: [{ projectPath: "C:/Software/AI" }],
    }).map((entry) => [entry.key, entry.sessions]),
    [["C:/Software/AI", 1]],
  );
});

test("independent directory with a session on only one spelling keeps both entries", () => {
  // Two restored tabs spell the two case-sensitive WSL directories, but only
  // …/app has a session. Neither label was Host-confirmed as the other's
  // alias, so both entries stay visible and the session stays under …/app.
  const wsl = sidebarProjectEntries({
    labels: [
      "//wsl.localhost/Ubuntu/home/demo/App",
      "//wsl.localhost/Ubuntu/home/demo/app",
    ],
    sessions: [{ projectPath: "//wsl.localhost/Ubuntu/home/demo/app" }],
  });
  assert.equal(wsl.length, 2);
  assert.deepEqual(
    wsl.map((entry) => [entry.key, entry.sessions]).sort(),
    [
      ["//wsl.localhost/Ubuntu/home/demo/App", 0],
      ["//wsl.localhost/Ubuntu/home/demo/app", 1],
    ],
  );

  // Case-sensitive NTFS: tabs C:/Projects/App and C:/Projects/app restored,
  // session only on C:/Projects/app.
  const ntfs = sidebarProjectEntries({
    labels: ["C:/Projects/App", "C:/Projects/app"],
    sessions: [{ projectPath: "C:/Projects/app" }],
  });
  assert.equal(ntfs.length, 2);
  assert.deepEqual(
    ntfs.map((entry) => [entry.key, entry.sessions]).sort(),
    [
      ["C:/Projects/App", 0],
      ["C:/Projects/app", 1],
    ],
  );
});

test("Sidebar folds only raw tab/workspace spellings against Host-resolved session paths", async () => {
  const sidebarSource = await readFile(
    new URL("../src/components/Sidebar.tsx", import.meta.url),
    "utf8",
  );
  const block = sidebarSource.match(
    /const projectEntries = useMemo\(\(\) => \{[\s\S]*?for \(const path of openProjectPaths\)/,
  )?.[0] ?? "";
  assert.match(block, /hostSpellings = filtered\.flatMap/);
  assert.match(block, /foldToHostSpelling\(rawPath, hostSpellings\)/);
});
