import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const LOCALE_IDS = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "tr", "pt-BR", "ru"];

/** Every catalog key the delete-project flow adds to `project`. */
const DELETE_KEYS = [
  "delete",
  "deleteTitle",
  "deleteDescription",
  "deleteSessions_one",
  "deleteSessions_other",
  "deleteFolderKept",
  "deleteRunningBlocked",
  "deleteSharedRoot",
  "deleteRunning_one",
  "deleteRunning_other",
  "deleteRunningConfirm",
  "deleteConfirm",
  "deleteMenuConfirm",
  "deleteCancel",
  "deleting",
  "deleted",
];

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [dialogSource, projectsSource, sidebarSource, ...localeSources] = await Promise.all([
  read("../src/components/ProjectDeleteDialog.tsx"),
  read("../src/pages/ProjectsPage.tsx"),
  read("../src/components/Sidebar.tsx"),
  ...LOCALE_IDS.map((id) => read(`../../../packages/i18n/src/locales/${id}/index.ts`)),
]);

const catalogs = new Map(LOCALE_IDS.map((id, index) => [id, localeSources[index]]));

function placeholders(value) {
  return [...value.matchAll(/{{\s*([^},\s]+)[^}]*}}|{([A-Za-z_][A-Za-z0-9_]*)}/g)]
    .map((match) => match[1] ?? match[2])
    .sort();
}

/**
 * Only the `project` block: `delete` and `deleteTitle` also exist in other
 * blocks of the same catalog, so a file-wide lookup would match the wrong key.
 */
function projectBlock(source) {
  const start = source.search(/^  "?project"?: \{/m);
  assert.ok(start >= 0, "project block starts");
  const rest = source.slice(start + 1);
  const end = rest.search(/^  "?scheduled"?: \{/m);
  assert.ok(end > 0, "project block ends");
  return rest.slice(0, end);
}

function projectValue(block, key) {
  const match = block.match(new RegExp(`^    "?${key}"?:\\s*"([^"]*)"`, "m"));
  assert.ok(match, `${key} is defined in the project block`);
  return match[1];
}

/**
 * The delete menu item from its action attribute to the end of its opening
 * tag, so a guard inside that handler is checked without matching sibling
 * menus of the same surface.
 */
function deleteHandler(source) {
  const start = source.indexOf('data-action="delete-project"') >= 0
    ? source.indexOf('data-action="delete-project"')
    : source.indexOf('id: "delete-project"');
  assert.ok(start >= 0, "the delete action is present");
  const rest = source.slice(start);
  const end = rest.search(/\n\s+>\n/);
  assert.ok(end > 0, "the delete action button closes");
  return rest.slice(0, end);
}

/** The props `<ProjectDeleteDialog>` receives on a surface, up to `onClose`. */
function dialogProps(source) {
  const start = source.indexOf("<ProjectDeleteDialog");
  assert.ok(start >= 0, "the dialog is rendered");
  const rest = source.slice(start);
  const end = rest.indexOf("onClose=");
  assert.ok(end > 0, "the dialog receives props");
  return rest.slice(0, end);
}

/**
 * The project delete request handler, through its closing brace.
 * Both project surfaces must route every delete through the modal.
 */
function requestBlock(source) {
  const start = source.indexOf("const requestDeleteProject");
  assert.ok(start >= 0, "the project delete handler is present");
  const rest = source.slice(start);
  const end = rest.indexOf("\n  };");
  assert.ok(end > 0, "the project delete handler closes");
  return rest.slice(0, end);
}

test("the delete dialog is a real confirmation backed by the store action", () => {
  assert.match(dialogSource, /export function ProjectDeleteDialog/);
  assert.match(dialogSource, /const deleteProject = useAppStore\(\(s\) => s\.deleteProject\)/);
  assert.match(dialogSource, /deleteProject\(\s*project\.path/);
  assert.match(dialogSource, /onDeleted/);
  assert.match(dialogSource, /onError\(localizeProjectDeleteError\(error, t\)\)/);
});

test("the delete dialog names the sessions and keeps the folder on disk", () => {
  assert.match(dialogSource, /t\("project\.deleteSessions", \{ count: project\.sessionCount \}\)/);
  assert.match(dialogSource, /t\("project\.deleteDescription", \{ name: project\.name \}\)/);
  assert.match(dialogSource, /t\("project\.deleteFolderKept"\)/);
  assert.match(dialogSource, /useBlockingOverlay\(\)/);
  assert.match(dialogSource, /portalToBody\(dialog\)/);
});

test("the delete dialog is a labelled modal that blocks cancel while busy", () => {
  assert.match(dialogSource, /role="dialog"/);
  assert.match(dialogSource, /aria-labelledby="project-delete-dialog-title"/);
  assert.match(dialogSource, /id="project-delete-dialog-title"/);
  // The running-session line joins the description by id only while rendered.
  assert.match(dialogSource, /aria-describedby=\{`project-delete-dialog-description/);
  for (const id of [
    "project-delete-dialog-description",
    "project-delete-dialog-sessions",
    "project-delete-dialog-folder-kept",
  ]) {
    assert.match(dialogSource, new RegExp(`id="${id}"`));
  }
  assert.match(dialogSource, /event\.key === "Escape"/);
  assert.match(dialogSource, /disabled=\{busy\}/);
  assert.match(
    dialogSource,
    /busy\s*\?\s*t\("project\.deleting"\)\s*:\s*runningCount > 0\s*\?\s*t\("project\.deleteRunningConfirm"\)\s*:\s*t\("project\.deleteConfirm"\)/,
  );
});

test("both project menus expose a destructive delete action", () => {
  for (const [surface, source] of [
    ["ProjectsPage", projectsSource],
    ["Sidebar", sidebarSource],
  ]) {
    // The destructive style stays on the menu action until confirmation.
    assert.match(source, /className="danger"|danger: true/, surface);
    assert.match(
      source,
      surface === "Sidebar" ? /id: "delete-project"/ : /data-action="delete-project"/,
      surface,
    );
    assert.match(source, /<ProjectDeleteDialog/, surface);
  }

  // The delete item follows the archive/restore item and opens the dialog.
  assert.ok(
    projectsSource.indexOf('data-action="delete-project"') >
      projectsSource.indexOf("toggleProjectArchive(project)"),
    "ProjectsPage orders delete after archive",
  );
  assert.ok(
    sidebarSource.indexOf('id: "delete-project"') >
      sidebarSource.indexOf('id: "toggle-project-archive"'),
    "Sidebar orders delete after archive",
  );
  assert.match(projectsSource, /sessionCount: deleteSessions\.length/);
  assert.match(projectsSource, /setDeleteFor\(\{/);
  assert.match(
    projectsSource,
    /setRecents\(loadRecentProjects\(\)\);\s+showToast\(t\("project\.deleted", \{ name: deleteFor\.name \}\), \{ variant: "success" \}\)/,
  );

  assert.doesNotMatch(projectsSource, /t\("project\.close"\)/);
  assert.doesNotMatch(sidebarSource, /t\("project\.close"\)/);
  assert.match(sidebarSource, /sessionCount: deleteProjectFor\.sessions\.length/);
  assert.match(sidebarSource, /onError=\{reportError\}/);
});

test("both project delete menus require an explicit confirmation dialog", () => {
  for (const [surface, source] of [
    ["ProjectsPage", projectsSource],
    ["Sidebar", sidebarSource],
  ]) {
    const handler = deleteHandler(source);
    assert.match(handler, /requestDeleteProject\(/, `${surface} routes the menu action`);

    const request = requestBlock(source);
    assert.doesNotMatch(
      request,
      /armedDelete|setArmedDelete/,
      `${surface} does not arm a second menu click`,
    );
    assert.doesNotMatch(
      request,
      /deleteProjectAction\(|deleteProject\(/,
      `${surface} never deletes from the menu handler`,
    );
    assert.match(request, /setDelete(?:Project)?For\(/, `${surface} opens the dialog`);
    assert.match(source, /<ProjectDeleteDialog/, `${surface} renders the dialog`);
  }

  assert.match(requestBlock(projectsSource), /roots: project\.roots/);
  assert.match(requestBlock(sidebarSource), /setDeleteProjectFor\(entry\)/);
});

test("the dialog X and cancel action dismiss without deleting", () => {
  const closeButton = dialogSource.match(/<TooltipButton[\s\S]*?<\/TooltipButton>/)?.[0] ?? "";
  assert.match(closeButton, /onClick=\{onClose\}/, "the X button only closes the dialog");
  assert.match(
    dialogSource,
    /<Button type="button" variant="ghost" disabled=\{busy\} onClick=\{onClose\}>/,
    "the cancel button only closes the dialog",
  );

  const confirmBlock =
    dialogSource.match(/const confirm = async \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? "";
  assert.match(confirmBlock, /const remove = \(\) =>\s*deleteProject\(\s*project\.path/);
  assert.equal((confirmBlock.match(/deleteProject\(/g) ?? []).length, 1);
});

test("the delete dialog names the running sessions and asks for an explicit confirmation", () => {
  assert.match(dialogSource, /runningSessionIds: string\[\]/);
  assert.match(dialogSource, /const runningCount = runningSessionIds\.length/);
  assert.match(dialogSource, /id="project-delete-dialog-running"/);
  assert.match(dialogSource, /t\("project\.deleteRunning", \{ count: runningCount \}\)/);
  // The description lists the line only while the line is actually rendered.
  assert.match(dialogSource, /runningCount > 0 \? " project-delete-dialog-running" : ""/);
  assert.match(dialogSource, /t\("project\.deleteRunningConfirm"\)/);
  assert.ok(
    dialogSource.indexOf('t("project.deleteRunningConfirm")') <
      dialogSource.indexOf('t("project.deleteConfirm")'),
    "the running label is offered instead of the plain confirm label",
  );
});

test("the delete dialog stops running sessions only for a busy refusal, then asks again", () => {
  assert.match(dialogSource, /const abortSession = useAppStore\(\(s\) => s\.abortSession\)/);
  const confirmBlock =
    dialogSource.match(/const confirm = async \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? "";
  assert.ok(confirmBlock, "confirm handler exists");
  const firstAttempt = confirmBlock.indexOf("await remove();");
  const busyGuard = confirmBlock.indexOf("if (!isBusyProjectDeleteError(error)) throw error;");
  const loop = confirmBlock.indexOf("for (const sessionId of runningSessionIds)");
  const abortCall = confirmBlock.indexOf("await abortSession(sessionId)");
  const retry = confirmBlock.lastIndexOf("await remove();");
  assert.ok(firstAttempt >= 0, "the host is asked before anything is stopped");
  assert.ok(busyGuard > firstAttempt, "only a busy refusal is handled here");
  assert.ok(loop > busyGuard, "the listed sessions are stopped inside that branch");
  assert.ok(abortCall > loop, "each running session is aborted");
  assert.ok(retry > abortCall, "the delete is asked again only after every stop");
});

test("deleting a project still explains a host-side running-task refusal", () => {
  const englishBlock = projectBlock(catalogs.get("en"));
  assert.equal(
    projectValue(englishBlock, "deleteRunningBlocked"),
    "Stop this project's running tasks before deleting it.",
  );
  assert.deepEqual(placeholders(projectValue(englishBlock, "deleteRunningBlocked")), []);
  assert.equal(
    projectValue(projectBlock(catalogs.get("zh-CN")), "deleteRunningBlocked"),
    "请先停止该项目中正在运行的任务，再删除项目。",
  );
  assert.equal(
    projectValue(projectBlock(catalogs.get("zh-TW")), "deleteRunningBlocked"),
    "請先停止該專案中正在執行的任務，再刪除專案。",
  );
  for (const id of LOCALE_IDS) {
    const value = projectValue(projectBlock(catalogs.get(id)), "deleteRunningBlocked");
    assert.notEqual(value.trim(), "", `${id} deleteRunningBlocked`);
    assert.deepEqual(placeholders(value), [], `${id} deleteRunningBlocked placeholders`);
    if (id !== "en") {
      assert.notEqual(
        value,
        projectValue(englishBlock, "deleteRunningBlocked"),
        `${id} deleteRunningBlocked is translated`,
      );
    }
  }
});

test("the running-session copy is translated in every shipped catalog", () => {
  const englishBlock = projectBlock(catalogs.get("en"));
  assert.equal(
    projectValue(englishBlock, "deleteRunning_one"),
    "{{count}} session in this project is still running. Deleting the project stops it.",
  );
  assert.equal(projectValue(englishBlock, "deleteRunningConfirm"), "Stop tasks and delete");
  assert.deepEqual(placeholders(projectValue(englishBlock, "deleteRunning_other")), ["count"]);
  assert.deepEqual(placeholders(projectValue(englishBlock, "deleteRunningConfirm")), []);
  assert.equal(
    projectValue(projectBlock(catalogs.get("zh-CN")), "deleteRunningConfirm"),
    "停止任务并删除",
  );
  assert.deepEqual(
    placeholders(projectValue(projectBlock(catalogs.get("zh-TW")), "deleteRunning_one")),
    ["count"],
  );
});

test("every shipped catalog defines the delete keys with matching placeholders", () => {
  const englishBlock = projectBlock(catalogs.get("en"));
  assert.equal(projectValue(englishBlock, "delete"), "Delete project");
  assert.equal(projectValue(englishBlock, "deleteTitle"), "Delete project");
  assert.equal(projectValue(englishBlock, "deleteConfirm"), "Delete project");
  assert.equal(projectValue(englishBlock, "deleteFolderKept"), "The folder on disk is not deleted.");
  assert.deepEqual(placeholders(projectValue(englishBlock, "deleteSessions_one")), ["count"]);
  assert.deepEqual(placeholders(projectValue(englishBlock, "deleteDescription")), ["name"]);

  for (const id of LOCALE_IDS) {
    const block = projectBlock(catalogs.get(id));
    for (const key of DELETE_KEYS) {
      const value = projectValue(block, key);
      assert.notEqual(value.trim(), "", `${id} ${key}`);
      assert.deepEqual(
        placeholders(value),
        placeholders(projectValue(englishBlock, key)),
        `${id} ${key} placeholders`,
      );
      if (id !== "en") {
        assert.notEqual(value, projectValue(englishBlock, key), `${id} ${key} is translated`);
      }
    }
  }
});

test("translated delete copy stays recognizable in the shipped locales", () => {
  assert.equal(projectValue(projectBlock(catalogs.get("zh-CN")), "deleteConfirm"), "删除项目");
  assert.equal(
    projectValue(projectBlock(catalogs.get("zh-CN")), "deleteFolderKept"),
    "磁盘上的文件夹不会被删除。",
  );
  assert.equal(projectValue(projectBlock(catalogs.get("zh-TW")), "deleteConfirm"), "刪除專案");
  assert.equal(projectValue(projectBlock(catalogs.get("de")), "deleteCancel"), "Abbrechen");
  assert.equal(projectValue(projectBlock(catalogs.get("fr")), "deleteCancel"), "Annuler");
  assert.equal(projectValue(projectBlock(catalogs.get("ko")), "deleteCancel"), "취소");
});

test("a project the host does not know is still removed from the desktop", async () => {
  const storeSource = await read("../src/stores/slices/project-slice.ts");
  const helperSource = await read("../src/stores/slices/project-delete.ts");
  const storeBlock =
    storeSource.match(/deleteProject: async[\s\S]*?\n    \},/)?.[0] ?? "";
  assert.ok(storeBlock, "deleteProject action exists");
  // A missing host row must not read as a failure, so the host result never
  // gates the renderer-local removal.
  assert.doesNotMatch(storeBlock, /removed === true/);
  assert.match(storeBlock, /await api\.removeProject\(path/);
  assert.match(storeBlock, /delete projectMeta\[deletedKey\]/);
  assert.match(storeBlock, /clearRecentProjectPaths\(/);
  assert.match(helperSource, /removeRecentProject\(/);
  assert.match(storeBlock, /clearLocalSessionState\(/);
  assert.doesNotMatch(dialogSource, /project\.notFound/);
});

test("Settings ProjectsPage deletes multi-folder project groups and refreshes durable list", () => {
  assert.match(projectsSource, /deleteGroup:\s*!deleteFor\.legacy && deleteFor\.roots\.length > 1/);
  assert.match(projectsSource, /projectDeletionPaths\(deleteFor, durableProjects\)/);
  assert.match(projectsSource, /setDurableProjects\(\(current\) =>/);
  assert.match(projectsSource, /setDurableRefreshNonce\(\(nonce\) => nonce \+ 1\)/);
});

test("the delete dialog reports success once and localizes the busy refusal", () => {
  const confirmBlock =
    dialogSource.match(/const confirm = async \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? "";
  assert.ok(confirmBlock, "confirm handler exists");
  // A duplicated success call would fire two cleanup paths and two toasts.
  assert.equal(
    (confirmBlock.match(/await onDeleted\(\)/g) ?? []).length,
    1,
    "onDeleted is awaited exactly once",
  );
  assert.match(confirmBlock, /onError\(localizeProjectDeleteError\(error, t\)\)/);
});

test("delete conflicts distinguish ownership, shared membership and running work", async () => {
  const { isBusyProjectDeleteError, localizeProjectDeleteError } = await import(
    "../src/lib/project-group-errors.ts"
  );
  const t = (key, values) => values ? key + "/" + values.name : key;
  const message = (details) => localizeProjectDeleteError({ code: "CONFLICT", details }, t).message;
  assert.equal(message({ ownerName: "Alpha" }), "project.primaryFolderInUse/Alpha");
  // Only a conflict with no owner and no shared-folder detail means running
  // work, which is the one refusal the dialog answers by stopping its sessions.
  assert.equal(isBusyProjectDeleteError({ code: "CONFLICT", details: {} }), true);
  assert.equal(isBusyProjectDeleteError({ code: "CONFLICT" }), true);
  assert.equal(isBusyProjectDeleteError({ code: "CONFLICT", details: { ownerName: "Alpha" } }), false);
  assert.equal(isBusyProjectDeleteError({ code: "CONFLICT", details: { reason: "SHARED_ROOT" } }), false);
  assert.equal(isBusyProjectDeleteError(new Error("offline")), false);
  assert.equal(message({ reason: "SHARED_ROOT" }), "project.deleteSharedRoot");
  // A folder that is still an independent project keeps its chats, so the
  // refusal names that project instead of a primary-folder remedy.
  assert.equal(
    message({ reason: "INDEPENDENT_OWNER", ownerName: "Alpha" }),
    "project.secondaryFolderIndependentOwner/Alpha",
  );
  // A folder that is only another project's additional folder has no owner of
  // its own, so the remedy is to promote it there first.
  assert.equal(
    message({ reason: "SECONDARY_WITHOUT_OWNER", ownerName: "Alpha" }),
    "project.secondaryFolderNeedsPrimaryOwner/Alpha",
  );
  // A root another project still registers keeps its chats here.
  assert.equal(
    message({ reason: "SHARED_ROOT_IN_USE", ownerName: "Alpha" }),
    "project.sharedRootStillOwnsChats/Alpha",
  );
  assert.equal(message({}), "project.deleteRunningBlocked");
  const failure = new Error("offline");
  assert.equal(localizeProjectDeleteError(failure, t), failure);
});

test("the project editor localizes every ownership reason and leaves other errors alone", async () => {
  const { localizeProjectGroupError } = await import("../src/lib/project-group-errors.ts");
  const t = (key, values) => (values ? `${key}/${values.name}` : key);
  const message = (details) =>
    localizeProjectGroupError({ code: "CONFLICT", details }, t).message;
  // A folder that is still a standalone project keeps its chats.
  assert.equal(
    message({ reason: "INDEPENDENT_OWNER", ownerName: "Alpha" }),
    "project.secondaryFolderIndependentOwner/Alpha",
  );
  // A folder another project uses as an additional root has no owner of its own.
  assert.equal(
    message({ reason: "SECONDARY_WITHOUT_OWNER", ownerName: "Alpha" }),
    "project.secondaryFolderNeedsPrimaryOwner/Alpha",
  );
  // A folder another project still registers keeps its chats here.
  assert.equal(
    message({ reason: "SHARED_ROOT_IN_USE", ownerName: "Alpha" }),
    "project.sharedRootStillOwnsChats/Alpha",
  );
  // A stored primary owner is the fallback when no reason picks the remedy.
  assert.equal(message({ ownerName: "Alpha" }), "project.primaryFolderInUse/Alpha");
  // Errors without an owner or without details are passed through unchanged.
  for (const error of [
    new Error("offline"),
    { code: "CONFLICT", details: { reason: "SHARED_ROOT" } },
    { code: "CONFLICT", details: {} },
  ]) {
    assert.equal(localizeProjectGroupError(error, t), error);
  }
});
