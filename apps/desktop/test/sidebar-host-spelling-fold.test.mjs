import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { normalizeProjectPath, resolveProjectIdentity } = await import(
  "../src/lib/project-path.ts"
);
const {
  buildProjectEntries,
  collectProjectIdentityInputs,
  parseHostProjectIdentities,
  projectEntryKey,
} = await import("../src/lib/sidebar-project-entries.ts");

/**
 * Issue #2663: `C:\Software\AI` and `C:\SoftWare\AI` showed as two sidebar
 * projects. The entrypoint is Sidebar's `projectEntries`, which mixes raw
 * persisted tab/workspace spellings (`openProjectPaths`, `workspace.path`)
 * with Host-resolved session `projectPath` spellings from the projects table.
 *
 * Round-4 review (#2664): neither matching nor case folding may happen in the
 * renderer. Restored persisted labels AND session paths both consume the
 * Host-confirmed project identity (Main resolves each spelling natively and
 * matches the projects table), and entries merge on the Host project id. An
 * unconfirmed spelling keeps its own entry, and drive-letter / UNC / WSL
 * prefixes are never lowercase-folded.
 */

/** Host identities Main would confirm for the raw sidebar spellings. */
const identitiesFor = (pairs) =>
  pairs.map(([raw, id, path]) => ({ raw, id, path: path ?? raw }));

test("two differently cased persisted spellings of one Host-confirmed project merge on the project id", () => {
  // Main resolved both spellings natively to the same on-disk directory and
  // matched the single projects-table row: one identity per raw spelling,
  // both carrying the same Host project id.
  const identities = identitiesFor([
    ["C:\\Software\\AI", 7, "C:/SoftWare/AI"],
    ["C:\\SoftWare\\AI", 7, "C:/SoftWare/AI"],
  ]);
  const first = resolveProjectIdentity("C:\\Software\\AI", identities);
  const second = resolveProjectIdentity("C:\\SoftWare\\AI", identities);
  assert.deepEqual(first, { raw: "C:/Software/AI", id: 7, path: "C:/SoftWare/AI" });
  assert.deepEqual(second, { raw: "C:/SoftWare/AI", id: 7, path: "C:/SoftWare/AI" });
  // The entry and the session share the id-derived key, so both differently
  // cased persisted spellings and the session path land on one entry.
  assert.equal(`host-project:${first.id}`, `host-project:${second.id}`);
  assert.equal(first.path, second.path);
});

test("an unconfirmed case-variant label resolves to nothing and keeps its own entry", () => {
  // Only the session path's spelling is Host-confirmed here; the persisted
  // label was never resolved (e.g. a distinct directory on a case-sensitive
  // volume), so it must not consume the other project's identity.
  const identities = identitiesFor([["C:/SoftWare/AI", 7]]);
  assert.equal(resolveProjectIdentity("C:/Software/AI", identities), null);
  assert.equal(resolveProjectIdentity("C:/Software/AI", []), null);
  assert.equal(resolveProjectIdentity("C:/SoftWare/AI", identities).id, 7);
});

test("case-sensitive NTFS and WSL directories confirm to different ids and stay distinct", () => {
  const identities = identitiesFor([
    ["//wsl.localhost/Ubuntu/home/demo/App", 11],
    ["//wsl.localhost/Ubuntu/home/demo/app", 12],
    ["C:/Projects/App", 13],
    ["C:/Projects/app", 14],
  ]);
  assert.equal(resolveProjectIdentity("//wsl.localhost/Ubuntu/home/demo/App", identities).id, 11);
  assert.equal(resolveProjectIdentity("//wsl.localhost/Ubuntu/home/demo/app", identities).id, 12);
  assert.equal(resolveProjectIdentity("C:/Projects/App", identities).id, 13);
  assert.equal(resolveProjectIdentity("C:/Projects/app", identities).id, 14);
  // A label matching no confirmed identity stays unconfirmed.
  assert.equal(resolveProjectIdentity("C:/Projects/Appt", identities), null);
});

test("remote identities and POSIX paths are never resolved", () => {
  const identities = identitiesFor([
    ["remote-project:Alpha", 1],
    ["remote::Alpha", 2],
    ["/srv/App", 3],
  ]);
  assert.equal(resolveProjectIdentity("remote-project:Alpha", identities), null);
  assert.equal(resolveProjectIdentity("remote::Alpha", identities), null);
  assert.equal(resolveProjectIdentity("/srv/App", identities), null);
  // …and a local spelling is never confirmed by a remote identity.
  assert.equal(
    resolveProjectIdentity("C:/SoftWare/AI", identitiesFor([["remote-project:c:/software/ai", 9]])),
    null,
  );
});

test("exact-spelling matching only: no prefix or case folding of any kind", () => {
  const identities = identitiesFor([["C:/Software/AI/sub", 7]]);
  assert.equal(resolveProjectIdentity("C:/Software/AI/sub/deeper", identities), null);
  assert.equal(resolveProjectIdentity("C:/SOFTWARE/AI", identities), null);
  assert.equal(resolveProjectIdentity("c:/software/ai", identities), null);
  assert.equal(resolveProjectIdentity("C:/Software/AI", identities), null);
});

/**
 * User-path reproduction of Sidebar's `projectEntries` merge: raw persisted
 * labels and Host-resolved session paths both consume the Host-confirmed
 * identity map, and entries merge on the Host project id (the
 * `host-project:<id>` key) with the Host-confirmed spelling as entry path.
 */
function sidebarProjectEntries({ labels, sessions, identities }) {
  const byKey = new Map();
  const identityOf = (rawPath) => resolveProjectIdentity(rawPath, identities ?? []);
  const add = (rawPath) => {
    const identity = identityOf(rawPath);
    const path = identity?.path ?? rawPath;
    const normalized = normalizeProjectPath(path);
    if (!normalized) return;
    const key = identity ? `host-project:${identity.id}` : normalized;
    if (byKey.has(key)) {
      byKey.get(key).open += 1;
      return;
    }
    byKey.set(key, { path, key: normalized, entryKey: key, sessions: 0, open: 1 });
  };
  for (const label of labels) add(label);
  for (const session of sessions) {
    const identity = identityOf(session.projectPath);
    const key = identity
      ? `host-project:${identity.id}`
      : normalizeProjectPath(session.projectPath);
    if (!key) continue;
    const entry = byKey.get(key);
    if (entry) entry.sessions += 1;
  }
  return [...byKey.values()];
}

test("both case-variant persisted spellings and the session show a single sidebar entry", () => {
  const identities = identitiesFor([
    ["C:\\Software\\AI", 7, "C:/SoftWare/AI"],
    ["C:\\SoftWare\\AI", 7, "C:/SoftWare/AI"],
    ["C:/SoftWare/AI", 7],
  ]);
  const entries = sidebarProjectEntries({
    labels: ["C:\\Software\\AI", "C:\\SoftWare\\AI"],
    sessions: [{ projectPath: "C:/SoftWare/AI" }],
    identities,
  });
  assert.equal(entries.length, 1);
  assert.deepEqual(
    [entries[0].key, entries[0].path, entries[0].sessions],
    ["C:/SoftWare/AI", "C:/SoftWare/AI", 1],
  );
  // The restored WSL label with the Host-confirmed spelling also stays one entry.
  const wsl = sidebarProjectEntries({
    labels: ["//wsl.localhost/Ubuntu/home/demo/app"],
    sessions: [{ projectPath: "//wsl.localhost/Ubuntu/home/demo/app" }],
    identities: identitiesFor([
      ["//wsl.localhost/Ubuntu/home/demo/app", 12],
      ["//wsl.localhost/Ubuntu/home/demo/app", 12],
    ]),
  });
  assert.equal(wsl.length, 1);
  assert.equal(wsl[0].sessions, 1);
});

test("independent directory with a session on only one spelling keeps both entries", () => {
  // Two restored tabs spell two case-sensitive WSL directories; only …/app has
  // a session and a project row. The …/App label resolves to nothing, so both
  // entries stay visible and the session stays under …/app.
  const wsl = sidebarProjectEntries({
    labels: [
      "//wsl.localhost/Ubuntu/home/demo/App",
      "//wsl.localhost/Ubuntu/home/demo/app",
    ],
    sessions: [{ projectPath: "//wsl.localhost/Ubuntu/home/demo/app" }],
    identities: identitiesFor([["//wsl.localhost/Ubuntu/home/demo/app", 12]]),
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
  // session only on C:/Projects/app; each confirmed directory keeps its own id.
  const ntfs = sidebarProjectEntries({
    labels: ["C:/Projects/App", "C:/Projects/app"],
    sessions: [{ projectPath: "C:/Projects/app" }],
    identities: identitiesFor([["C:/Projects/app", 14]]),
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

test("Main confirms identities by native resolution plus the projects table, bounded at the IPC boundary", async () => {
  const ipcSource = await readFile(
    new URL("../electron/main/ipc/project-identity-ipc.ts", import.meta.url),
    "utf8",
  );
  // Native resolution of both the project rows and each requested spelling;
  // confirmation is a realpath match against a Host row — never a fold.
  assert.match(ipcSource, /host\.call\("projects\.list"\)/);
  assert.match(ipcSource, /await fsp\.realpath\(row\.path\)/);
  assert.match(ipcSource, /await fsp\.realpath\(raw\)/);
  assert.match(ipcSource, /byReal\.get\(real\)/);
  // Renderer-side files never fold spellings; the handler's admission key is
  // a Main-side filesystem-work bound, not an identity (see handler test).
  const rendererEntriesSource = await readFile(
    new URL("../src/lib/sidebar-project-entries.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(rendererEntriesSource, /toLowerCase\(|toLocaleLowerCase\(/);
  // The operation is bounded at the IPC boundary: batch cap, per-string cap,
  // an approved-row admission precheck before any native lookup, and a row
  // cache so repeated sidebar calls do not re-resolve every project row.
  assert.match(ipcSource, /PROJECT_IDENTITY_MAX_BATCH = \d+/);
  assert.match(ipcSource, /PROJECT_IDENTITY_MAX_PATH_LENGTH = \d+/);
  assert.match(ipcSource, /admissions\.has\(admissionKey\(raw\)\)/);
  assert.match(ipcSource, /REMOTE_IDENTITY_PREFIXES\.some/);
  assert.match(ipcSource, /PROJECT_ROW_CACHE_TTL_MS/);
  const ipcModuleSource = await readFile(
    new URL("../src/lib/project-identities-ipc.ts", import.meta.url),
    "utf8",
  );
  // The renderer batches large input sets into sequential requests against the
  // handler's per-request cap instead of asking Main to lift its bound.
  assert.match(ipcModuleSource, /export async function resolveProjectIdentities/);
  assert.match(ipcModuleSource, /PROJECT_IDENTITY_MAX_INPUTS/);
  assert.match(ipcModuleSource, /inputs\.slice\(i, i \+ PROJECT_IDENTITY_MAX_INPUTS\)/);
  // workspace-ipc wires the domain module instead of inlining the handler.
  const workspaceSource = await readFile(
    new URL("../electron/main/ipc/workspace-ipc.ts", import.meta.url),
    "utf8",
  );
  assert.match(ipcSource, /registerProjectIdentityIpc\(/);
  const protocolSource = await readFile(
    new URL("../../../packages/shared/src/protocol.ts", import.meta.url),
    "utf8",
  );
  assert.match(protocolSource, /projectIdentities: "pi-desktop\/project\/identities"/);
});

test("Sidebar merges project entries on Host project identities, not renderer spelling folds", async () => {
  const entriesSource = await readFile(
    new URL("../src/lib/sidebar-project-entries.ts", import.meta.url),
    "utf8",
  );
  const block = entriesSource.match(
    /export function buildProjectEntries[\s\S]*?const result = \[\.\.\.byKey\.values\(\)\]/,
  )?.[0] ?? "";
  assert.match(block, /resolveProjectIdentity\(rawPath, hostIdentities\)/);
  const keyBlock = entriesSource.match(
    /export function projectEntryKey[\s\S]*?\n\}/,
  )?.[0] ?? "";
  assert.match(keyBlock, /host-project:\$\{identity\.id\}/);
  // No renderer-side case folding of prefixes: the key functions from
  // project-path.ts are the only folding-adjacent helpers, and they preserve case.
  assert.doesNotMatch(block + keyBlock, /toLowerCase\(|toLocaleLowerCase\(/);
  // The sidebar consumes the builder instead of inlining identity logic.
  const sidebarSource = await readFile(
    new URL("../src/components/Sidebar.tsx", import.meta.url),
    "utf8",
  );
  assert.match(sidebarSource, /buildProjectEntries\(\{/);
  assert.match(sidebarSource, /activeProjectKey/);
});

test("an alias-restored active project yields one entry that is still active", () => {
  // The persisted tab/label spelling and the Host session path differ only in
  // case; Main confirms one project id for both. The entry must merge on that
  // id AND the active comparison must resolve through the same identity, or
  // the restored project loses its active marker.
  const identities = identitiesFor([
    ["C:\\Software\\AI", 7, "C:/SoftWare/AI"],
    ["C:\\SoftWare\\AI", 7, "C:/SoftWare/AI"],
  ]);
  const session = { id: "s1", title: "t", projectPath: "C:\\SoftWare\\AI" };
  const entries = buildProjectEntries({
    openProjectPaths: ["C:\\Software\\AI"],
    openProjects: [{ path: "C:/SoftWare/AI", name: "AI" }],
    workspace: { path: "C:\\Software\\AI" },
    activeRawPath: "C:\\Software\\AI",
    sessions: [session],
    projectMeta: {},
    showArchived: false,
    displayProjectSort: "recent",
    compareSessions: () => 0,
    hostIdentities: identities,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].active, true);
  assert.equal(entries[0].sessions.length, 1);
  assert.equal(entries[0].path, "C:/SoftWare/AI");
  // Both spellings resolve to the same identity key: selection and grouping
  // never compare raw spellings against canonical ones.
  const keyFromTab = projectEntryKey(
    resolveProjectIdentity("C:\\Software\\AI", identities),
    "C:\\Software\\AI",
  );
  const keyFromSession = projectEntryKey(
    resolveProjectIdentity("C:\\SoftWare\\AI", identities),
    "C:\\SoftWare\\AI",
  );
  assert.equal(keyFromTab, keyFromSession);
  // Restoring the project through the session's canonical spelling keeps the
  // same single entry active.
  const restored = buildProjectEntries({
    openProjectPaths: ["C:\\SoftWare\\AI"],
    openProjects: [{ path: "C:/SoftWare/AI", name: "AI" }],
    workspace: { path: "C:\\SoftWare\\AI" },
    activeRawPath: "C:\\SoftWare\\AI",
    sessions: [session],
    projectMeta: {},
    showArchived: false,
    displayProjectSort: "recent",
    compareSessions: () => 0,
    hostIdentities: identities,
  });
  assert.equal(restored.length, 1);
  assert.equal(restored[0].active, true);
  assert.equal(restored[0].sessions.length, 1);
});

test("distinct NTFS/WSL directories stay separate and only the matching one is active", () => {
  const identities = identitiesFor([
    ["//wsl.localhost/Ubuntu/home/demo/App", 11, "//wsl.localhost/Ubuntu/home/demo/App"],
    ["//wsl.localhost/Ubuntu/home/demo/app", 12, "//wsl.localhost/Ubuntu/home/demo/app"],
  ]);
  const sessionOf = (projectPath) => ({ id: projectPath, title: "t", projectPath });
  const entries = buildProjectEntries({
    openProjectPaths: [
      "//wsl.localhost/Ubuntu/home/demo/App",
      "//wsl.localhost/Ubuntu/home/demo/app",
    ],
    openProjects: [],
    workspace: { path: "//wsl.localhost/Ubuntu/home/demo/App" },
    activeRawPath: "//wsl.localhost/Ubuntu/home/demo/App",
    sessions: [sessionOf("//wsl.localhost/Ubuntu/home/demo/App"), sessionOf("//wsl.localhost/Ubuntu/home/demo/app")],
    projectMeta: {},
    showArchived: false,
    displayProjectSort: "recent",
    compareSessions: () => 0,
    hostIdentities: identities,
  });
  assert.equal(entries.length, 2);
  const actives = entries.filter((entry) => entry.active);
  assert.equal(actives.length, 1);
  assert.equal(actives[0].key, normalizeProjectPath("//wsl.localhost/Ubuntu/home/demo/App"));
  assert.equal(entries[0].sessions.length, 1);
  assert.equal(entries[1].sessions.length, 1);
});

test("identity inputs are deduplicated, Windows-shaped only, and stable", () => {
  const inputs = collectProjectIdentityInputs(
    ["C:\\Software\\AI", "C:\\Software\\AI"],
    "C:\\Software\\AI",
    [{ projectPath: "C:/SoftWare/AI" }, { projectPath: null }, { projectPath: "/posix/path" }, { projectPath: "remote-project:Alpha" }],
  );
  // One entry per distinct Windows-shaped spelling: duplicates are dropped,
  // and POSIX / remote spellings (never Host-resolved) never reach the IPC.
  assert.deepEqual(inputs, ["C:\\Software\\AI", "C:/SoftWare/AI"]);
  const parsed = parseHostProjectIdentities({
    "C:\\Software\\AI": { id: 7, path: "C:/SoftWare/AI" },
    "C:/missing": null,
  });
  assert.deepEqual(parsed, [{ raw: "C:\\Software\\AI", id: 7, path: "C:/SoftWare/AI" }]);
  assert.deepEqual(parseHostProjectIdentities(undefined), []);
});

test("confirmed project preferences survive either tab order, with Host fields taking precedence", () => {
  const host = "C:/Software/AI";
  const alias = "C:/SoftWare/AI";
  for (const openProjectPaths of [[host, alias], [alias, host]]) {
    const entries = buildProjectEntries({
      openProjectPaths,
      openProjects: [{ path: host, name: "Workspace" }],
      sessions: [],
      projectMeta: {
        [host]: { archived: false },
        [alias]: { name: "Work", pinned: true, collapsed: true, order: 3, archived: true },
      },
      showArchived: false,
      displayProjectSort: "manual",
      compareSessions: () => 0,
      hostIdentities: identitiesFor([[host, 7], [alias, 7, host]]),
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "Work");
    assert.deepEqual(entries[0].meta, {
      name: "Work", pinned: true, collapsed: true, order: 3, archived: false,
    });
  }
});

test("project meta saved under the alias spelling still applies to the merged entry", () => {
  // #2664 review (saved project settings): a #2663 user saved pins, custom
  // names, order, collapsed and archived flags under the alias spelling
  // (`C:/Software/AI`) before the Host confirmed the canonical spelling
  // (`C:/SoftWare/AI`). The merged entry must carry that meta — the Host key
  // wins where it has a value, the alias fills the rest — otherwise the
  // saved settings silently stop applying and the old records are orphaned.
  const identities = identitiesFor([
    ["C:\\Software\\AI", 7, "C:/SoftWare/AI"],
    ["C:/SoftWare/AI", 7],
  ]);
  const entries = buildProjectEntries({
    openProjectPaths: ["C:\\Software\\AI"],
    openProjects: [{ path: "C:/SoftWare/AI", name: "AI" }],
    workspace: { path: "C:\\Software\\AI" },
    activeRawPath: "C:\\Software\\AI",
    sessions: [{ id: "s1", title: "t", projectPath: "C:/SoftWare/AI" }],
    projectMeta: {
      "C:/Software/AI": { name: "My AI", pinned: true, collapsed: true, order: 3 },
    },
    showArchived: false,
    displayProjectSort: "manual",
    compareSessions: () => 0,
    hostIdentities: identities,
  });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].meta, {
    name: "My AI", pinned: true, collapsed: true, order: 3,
  });
  assert.equal(entries[0].name, "My AI");

  // Meta saved under BOTH spellings: the confirmed path's value wins where
  // it has one, the alias fills every field the Host key does not carry.
  const both = buildProjectEntries({
    openProjectPaths: ["C:\\Software\\AI"],
    openProjects: [],
    workspace: null,
    activeRawPath: null,
    sessions: [],
    projectMeta: {
      "C:/Software/AI": { name: "Alias Name", pinned: true, order: 3 },
      "C:/SoftWare/AI": { name: "Host Name", archived: true },
    },
    showArchived: true,
    displayProjectSort: "recent",
    compareSessions: () => 0,
    hostIdentities: identities,
  });
  assert.equal(both.length, 1);
  assert.deepEqual(both[0].meta, {
    name: "Host Name", pinned: true, order: 3, archived: true,
  });

  // Meta only under the confirmed spelling still applies unchanged.
  const hostOnly = buildProjectEntries({
    openProjectPaths: ["C:\\Software\\AI"],
    openProjects: [],
    workspace: null,
    activeRawPath: null,
    sessions: [],
    projectMeta: { "C:/SoftWare/AI": { pinned: true } },
    showArchived: false,
    displayProjectSort: "recent",
    compareSessions: () => 0,
    hostIdentities: identities,
  });
  assert.deepEqual(hostOnly[0].meta, { pinned: true });
});
