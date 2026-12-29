import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  knownProjectGroups,
  pluginWorkspaceInfo,
  projectFolderPaths,
  refreshProjectGroups,
  rememberProjectGroups,
  workspaceRootsFor,
} = await import("../electron/main/workspace-roots.ts");

/**
 * The project group behind the one visible workspace (ADR 0249, ADR 0263).
 *
 * `pi.workspace.get` and the `workspace:changed` broadcast both read this, so
 * the snapshot has to be the single answer: a group's folders in group order
 * with the primary root flagged, an ungrouped workspace reduced to the payload
 * it has always had, and a cold or vanished snapshot reduced to the same rather
 * than to a guess.
 */

const group = {
  id: "grp-1",
  name: "Two folders",
  primaryPath: "C:\\work\\alpha",
  roots: [
    { path: "C:\\work\\alpha", name: "alpha", position: 0 },
    { path: "C:\\work\\beta", name: "beta", position: 1 },
    { path: "C:\\work\\gamma", name: "gamma", position: 2 },
  ],
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  lastOpenedAt: 0,
};

function resetTo(groups) {
  rememberProjectGroups(groups);
}

test("remote plugin metadata preserves the opaque identity and separates the display path", () => {
  resetTo([{ ...group, id: "ssh-project", name: "Remote repository", primaryPath: "remote-project:ssh-project",
    roots: [{ path: "remote-project:ssh-project", name: "Remote repository", position: 0 }],
    remote: { hostKey: "private-host-key", path: "/home/user/repository" } }]);
  const info = pluginWorkspaceInfo("remote-project:ssh-project");
  assert.equal(info.path, "remote-project:ssh-project");
  assert.equal(info.name, "Remote repository");
  assert.deepEqual(info.remote, { path: "/home/user/repository", readOnly: true });
  assert.equal(JSON.stringify(info).includes("private-host-key"), false);
});

test("a workspace inside a group reports every folder, primary first", () => {
  resetTo([group]);
  const expectedRoots = [
    { path: "C:\\work\\alpha", name: "alpha", primary: true },
    { path: "C:\\work\\beta", name: "beta", primary: false },
    { path: "C:\\work\\gamma", name: "gamma", primary: false },
  ];
  for (const path of [group.primaryPath, group.roots[1].path]) {
    assert.deepEqual(workspaceRootsFor(path), { projectId: group.id, roots: expectedRoots });
  }
});

test("shared membership never selects another project's workspace scope", () => {
  const owner = {
    ...group,
    id: "owner",
    primaryPath: "C:\\work\\beta",
    roots: [{ path: "C:\\work\\beta", name: "beta", position: 0 }],
  };
  const otherBorrower = {
    ...group,
    id: "borrower",
    primaryPath: "C:\\other",
    roots: [{ path: "C:\\other", name: "other", position: 0 }, { ...group.roots[2], position: 1 }],
  };
  for (const groups of [[group, owner, otherBorrower], [otherBorrower, owner, group]]) {
    resetTo(groups);
    assert.equal(workspaceRootsFor("c:\\WORK\\Beta").projectId, "owner");
    assert.deepEqual(projectFolderPaths("C:\\work\\beta"), ["C:\\work\\beta"]);
    assert.deepEqual(workspaceRootsFor("C:\\work\\gamma"), {});
    assert.equal(workspaceRootsFor("C:/work/alpha").projectId, "grp-1");
    assert.equal(workspaceRootsFor("C:\\work\\alpha\\").projectId, "grp-1");
  }
});

test("an ambiguous Windows spelling cannot select a group's containment roots", () => {
  const uppercase = {
    ...group,
    id: "uppercase",
    primaryPath: "C:\\work\\Alpha",
    roots: [{ path: "C:\\work\\Alpha", name: "Alpha", position: 0 }],
  };
  resetTo([group, uppercase]);
  assert.equal(workspaceRootsFor("C:\\work\\Alpha").projectId, "uppercase");
  assert.equal(workspaceRootsFor("C:\\work\\alpha").projectId, group.id);
  assert.deepEqual(workspaceRootsFor("C:\\work\\ALPHA"), {});
});

test("extended and offline UNC roots retain the registered path and one primary", () => {
  resetTo([{ ...group, primaryPath: "//?/UNC/NAS/Repo/", roots: [
    { path: "\\\\NAS\\Repo", name: "Repo", position: 0 },
    { path: "//?/D:/Work", name: "Work", position: 1 },
  ] }]);
  const payload = workspaceRootsFor("\\\\?\\UNC\\nas\\repo");
  assert.equal(payload.projectId, group.id);
  assert.deepEqual(payload.roots?.map(root => root.primary), [true, false]);
  assert.deepEqual(projectFolderPaths("D:/Work/"), ["\\\\NAS\\Repo", "//?/D:/Work"]);
});

test("exact spelling wins and ambiguous Windows aliases do not guess a group", () => {
  const single = (path) => ({ ...group, id: path, primaryPath: path, roots: [{ path, name: path, position: 0 }] });
  resetTo(["C:/Code", "C:/code", "/work/Repo", "remote-project:ID"].map(single));
  assert.equal(workspaceRootsFor("//?/C:/code").projectId, "C:/code");
  assert.deepEqual(workspaceRootsFor("c:/CODE"), {});
  assert.deepEqual(workspaceRootsFor("/work/repo"), {});
  assert.deepEqual(workspaceRootsFor("remote-project:id"), {});
});

test("an ungrouped or unknown workspace stays the pre-group payload", () => {
  resetTo([group]);
  assert.deepEqual(workspaceRootsFor("D:\\elsewhere"), {});
  assert.deepEqual(workspaceRootsFor(null), {});
  resetTo(null);
  assert.deepEqual(workspaceRootsFor("C:\\work\\alpha"), {});
  assert.equal(knownProjectGroups(), null);
});

test("the plugin payload keeps path and name and adds the folders", () => {
  resetTo([group]);
  assert.deepEqual(pluginWorkspaceInfo("C:\\work\\alpha"), {
    path: "C:\\work\\alpha",
    name: "alpha",
    projectId: "grp-1",
    roots: [
      { path: "C:\\work\\alpha", name: "alpha", primary: true },
      { path: "C:\\work\\beta", name: "beta", primary: false },
      { path: "C:\\work\\gamma", name: "gamma", primary: false },
    ],
  });
  // Name derivation is unchanged for a path with no group behind it.
  assert.deepEqual(pluginWorkspaceInfo("D:\\solo\\project"), {
    path: "D:\\solo\\project",
    name: "project",
  });
  assert.equal(pluginWorkspaceInfo(null), null);
  assert.equal(pluginWorkspaceInfo(""), null);
});

test("roots are ordered by position, not by their order in the record", () => {
  resetTo([
    {
      ...group,
      roots: [
        { path: "C:\\work\\gamma", name: "gamma", position: 2 },
        { path: "C:\\work\\alpha", name: "alpha", position: 0 },
        { path: "C:\\work\\beta", name: "beta", position: 1 },
      ],
    },
  ]);
  assert.deepEqual(
    workspaceRootsFor("C:\\work\\alpha").roots?.map((root) => root.name),
    ["alpha", "beta", "gamma"],
  );
});

test("containment family is the group, or the workspace alone", () => {
  resetTo([group]);
  assert.deepEqual(projectFolderPaths("C:\\work\\alpha"), [
    "C:\\work\\alpha",
    "C:\\work\\beta",
    "C:\\work\\gamma",
  ]);
  resetTo(null);
  assert.deepEqual(projectFolderPaths("C:\\work\\beta"), ["C:\\work\\beta"]);
  assert.deepEqual(projectFolderPaths(null), []);
});

test("refresh replaces the snapshot and reports whether it changed", async () => {
  resetTo(null);
  let answer = { groups: [group] };
  const host = {
    isAvailable: () => true,
    call: async () => answer,
  };
  assert.equal(await refreshProjectGroups(host), true);
  assert.equal(knownProjectGroups()?.length, 1);
  // The same answer again is not a change: callers must not rebroadcast.
  assert.equal(await refreshProjectGroups(host), false);

  answer = { groups: [{ ...group, roots: [group.roots[0]] }] };
  assert.equal(await refreshProjectGroups(host), true);
  assert.equal(workspaceRootsFor("C:\\work\\alpha").roots?.length, 1);

  // A host that throws clears the snapshot rather than keeping a stale one.
  const broken = {
    isAvailable: () => true,
    call: async () => {
      throw new Error("host gone");
    },
  };
  assert.equal(await refreshProjectGroups(broken), true);
  assert.equal(knownProjectGroups(), null);
  // And an absent host is a no-op, not a clear.
  rememberProjectGroups([group]);
  assert.equal(await refreshProjectGroups(null), false);
  assert.equal(knownProjectGroups()?.length, 1);
  assert.equal(
    await refreshProjectGroups({ isAvailable: () => false, call: async () => ({}) }),
    false,
  );
});

test("a case-distinct registered secondary never inherits a Windows primary's folders", () => {
  const borrower = {
    ...group, id: "borrower", primaryPath: "C:/elsewhere",
    roots: [
      { path: "C:/elsewhere", position: 0 },
      { path: "C:/work/Alpha", position: 1 },
    ],
  };
  resetTo([group, borrower]);
  assert.deepEqual(projectFolderPaths("C:/work/Alpha"), ["C:/elsewhere", "C:/work/Alpha"]);
  assert.deepEqual(workspaceRootsFor("C:/work/ALPHA"), {});
  assert.equal(workspaceRootsFor("C:/work/alpha").projectId, group.id);
});
