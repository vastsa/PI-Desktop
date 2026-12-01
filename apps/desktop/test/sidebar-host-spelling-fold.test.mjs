import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { foldToHostSpelling } = await import("../src/lib/project-path.ts");

/**
 * Issue #2663: `C:\Software\AI` and `C:\SoftWare\AI` showed as two sidebar
 * projects. The entrypoint is Sidebar's `projectEntries.add()`, which mixes
 * raw persisted tab/workspace spellings (`openProjectPaths`, `workspace.path`)
 * with Host-resolved session `projectPath` spellings from the projects table.
 * A raw Windows spelling must fold onto the Host-resolved spelling of the same
 * directory — and only when the Host confirms it, never by drive-letter or
 * UNC prefix guessing.
 */

test("a raw tab spelling folds onto the Host-resolved spelling of a case-insensitive Windows directory", () => {
  const hostResolved = ["C:/Software/AI"];
  assert.equal(
    foldToHostSpelling("C:\\SoftWare\\AI", hostResolved),
    "C:/Software/AI",
  );
  assert.equal(
    foldToHostSpelling("C:\\SOFTWARE\\ai\\", hostResolved),
    "C:/Software/AI",
  );
  // Exact spellings are kept as-is.
  assert.equal(foldToHostSpelling("C:/Software/AI", hostResolved), "C:/Software/AI");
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
