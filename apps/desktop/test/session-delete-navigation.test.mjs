import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { IPC } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { useAppStore: store } = await import("../src/stores/app-store.ts");

const get = store.getState;
const timestamp = "2026-10-01T00:00:00Z";
const session = (id, options = {}) => ({
  id, title: id, mode: "agent", source: "desktop", messageCount: 1,
  createdAt: timestamp, updatedAt: timestamp, ...options,
});
const message = (row) => ({
  id: `${row.id}-message`, role: "user", content: row.title,
  createdAt: timestamp, status: "complete",
});
const ok = (data) => ({ ok: true, data });
const error = (message) => ({ ok: false, error: { code: "INTERNAL", message } });

function setup(t, sessions, active, handlers = {}, state = {}) {
  const storage = new Map();
  const stubGlobal = (name, value) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  };
  stubGlobal("localStorage", {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  });
  let rows = sessions;
  const detail = (id) => {
    const row = rows.find((candidate) => candidate.id === id);
    return ok({ session: row ? { ...row, messages: row.messageCount ? [message(row)] : [] } : null });
  };
  const remove = (id) => {
    rows = rows.filter((row) => row.id !== id);
    return ok({ ok: true });
  };
  const insert = (row) => {
    rows = [row, ...rows];
    return ok({ session: row });
  };
  stubGlobal("window", { piDesktop: { platform: "darwin", async invoke(channel, input) {
    if (Object.hasOwn(handlers, channel)) return handlers[channel](input, { detail, remove, insert });
    switch (channel) {
      case IPC.invoke.sessionGet: return detail(input.id);
      case IPC.invoke.sessionList: return ok({ sessions: rows });
      case IPC.invoke.sessionDelete: return remove(input);
      case IPC.invoke.pluginViewClose: return ok({});
      case IPC.invoke.plansPending: return ok({ plans: [] });
      case IPC.invoke.pendingInteractive: return ok({ asks: [], permissions: [] });
      default: throw new Error(`Unexpected IPC: ${channel}`);
    }
  } } });
  store.setState({ ...store.getInitialState(), sessions, activeSessionId: active.id,
    messages: active.messageCount ? [message(active)] : [], ...state }, true);
}

function untilState(predicate) {
  if (predicate(get())) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = store.subscribe((state) => {
      if (!predicate(state)) return;
      unsubscribe();
      resolve();
    });
  });
}

test("a transcript that returns during deletion cannot take over the current conversation", { timeout: 5_000 }, async (t) => {
  const keep = session("keep-transcript");
  const remove = session("remove-transcript");
  const read = Promise.withResolvers();
  const deletion = Promise.withResolvers();
  setup(t, [keep, remove], keep, {
    [IPC.invoke.sessionGet]: async ({ id }, ipc) => {
      const response = ipc.detail(id);
      await read.promise;
      return response;
    },
    [IPC.invoke.sessionDelete]: async (id, ipc) => {
      await deletion.promise;
      return ipc.remove(id);
    },
  });

  const selecting = get().selectSession(remove.id);
  const deleting = get().deleteSessions([remove.id]);
  read.resolve();
  await selecting;
  const whilePending = get().activeSessionId;
  deletion.resolve();
  await deleting;

  assert.equal(whilePending, keep.id);
  assert.equal(get().activeSessionId, keep.id);
  assert.equal(get().messages[0].content, keep.title);
});

for (const target of ["/other-project", null]) {
  test(`deleting a pending selection preserves the workspace instead of switching to ${target ?? "Temporary"}`, { timeout: 5_000 }, async (t) => {
    const current = "/current-project";
    const keep = session(`keep-workspace-${target}`, { projectPath: current });
    const remove = session(`remove-workspace-${target}`, { projectPath: target });
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let hostPath = current;
    const changeProject = async (path) => {
      hostPath = path;
      if (path === target) {
        started.resolve();
        await finish.promise;
      }
      return path ? ok({ workspace: { path, name: path } }) : ok({ ok: true });
    };
    setup(t, [keep, remove], keep, {
      [IPC.invoke.projectSet]: changeProject,
      [IPC.invoke.projectClear]: () => changeProject(null),
      [IPC.invoke.appGetOnboarding]: () => ok({}),
    }, { activeProjectPath: current, workspace: { path: current, name: "Current" } });

    const selecting = get().selectSession(remove.id);
    await started.promise;
    await get().deleteSessions([remove.id]);
    finish.resolve();
    await selecting;

    assert.equal(get().activeSessionId, keep.id);
    assert.equal(get().activeProjectPath, current);
    assert.equal(hostPath, current, "the Host workspace must also be restored");
  });
}

for (const reopen of [false, true]) test(`deleting a cold selection restores its workspace after ${reopen ? "reopening the destination" : "an early activation reply"}`, { timeout: 5_000 }, async (t) => {
  const current = "/workspace-before-detail";
  const target = "/workspace-with-slow-detail";
  const keep = session("keep-late-detail", { projectPath: current });
  const remove = session("remove-late-detail", { projectPath: target });
  const detail = Promise.withResolvers();
  const activated = Promise.withResolvers();
  let hostPath = current;
  setup(t, [keep, remove], keep, {
    [IPC.invoke.sessionGet]: async ({ id }, ipc) => {
      const result = ipc.detail(id);
      if (id === remove.id) await detail.promise;
      return result;
    },
    [IPC.invoke.projectSet]: (path) => {
      hostPath = path;
      if (path === target) activated.resolve();
      return ok({ workspace: { path, name: path } });
    },
  }, { activeProjectPath: current, workspace: { path: current, name: "Current" } });

  const selecting = get().selectSession(remove.id);
  await activated.promise;
  await turn();
  const reopening = reopen ? get().selectSession(remove.id) : undefined;
  await get().deleteSessions([remove.id]);
  detail.resolve();
  await Promise.all([selecting, reopening]);

  assert.equal(get().activeSessionId, keep.id);
  assert.equal(get().activeProjectPath, current);
  assert.equal(hostPath, current);
});

test("switching projects cannot recreate an already removed project", { timeout: 5_000 }, async (t) => {
  const current = "/project-to-remove";
  const target = "/project-to-open";
  const active = session("project-removal-current", { projectPath: current });
  const projects = new Set([current, target]);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  setup(t, [active], active, {
    [IPC.invoke.projectSet]: async (path) => {
      projects.add(path);
      if (path === target) {
        started.resolve();
        await finish.promise;
      }
      return ok({ workspace: { path, name: path } });
    },
    [IPC.invoke.projectRemove]: ({ path }, ipc) => {
      projects.delete(path);
      ipc.remove(active.id);
      return ok({ removed: true, sessionsRemoved: 1 });
    },
    [IPC.invoke.projectClear]: () => ok({}),
    [IPC.invoke.appGetOnboarding]: () => ok({}),
  }, { activeProjectPath: current, workspace: { path: current, name: "Current" }, openProjectPaths: [current] });

  const opening = get().activateProject(target);
  await started.promise;
  const deleting = get().deleteProject(current);
  await turn();
  finish.resolve();
  await Promise.all([opening, deleting]);

  assert.equal(projects.has(current), false);
});

test("canceling a cold selection cannot reopen a concurrently removed project", { timeout: 5_000 }, async (t) => {
  const current = "/project-being-removed";
  const target = "/project-with-session-being-removed";
  const active = session("project-being-removed-session", { projectPath: current });
  const cold = session("concurrent-cold-selection", { projectPath: target });
  const detail = Promise.withResolvers();
  const activated = Promise.withResolvers();
  const removing = Promise.withResolvers();
  const removal = Promise.withResolvers();
  const projects = new Set([current, target]);
  setup(t, [active, cold], active, {
    [IPC.invoke.sessionGet]: async ({ id }, ipc) => {
      const response = ipc.detail(id);
      if (id === cold.id) await detail.promise;
      return response;
    },
    [IPC.invoke.projectSet]: (path) => {
      projects.add(path);
      if (path === target) activated.resolve();
      return ok({ workspace: { path, name: path } });
    },
    [IPC.invoke.projectRemove]: async ({ path }, ipc) => {
      removing.resolve();
      await removal.promise;
      projects.delete(path);
      ipc.remove(active.id);
      return ok({ removed: true, sessionsRemoved: 1 });
    },
    [IPC.invoke.projectClear]: () => ok({}),
  }, { activeProjectPath: current, workspace: { path: current, name: "Current" }, openProjectPaths: [current] });

  const selecting = get().selectSession(cold.id);
  await activated.promise;
  await turn();
  const deleting = get().deleteProject(current);
  await removing.promise;
  await get().deleteSessions([cold.id]);
  removal.resolve();
  detail.resolve();
  await Promise.all([selecting, deleting]);

  assert.equal(projects.has(current), false);
});

test("desktop removes an obsolete project even if the Host no longer has it", { timeout: 5_000 }, async (t) => {
  const path = "/obsolete-project";
  const obsolete = session("obsolete-session", { projectPath: path });
  const active = session("other-project-session");
  setup(t, [active, obsolete], active, {
    [IPC.invoke.projectRemove]: ({ path: removed }, ipc) => {
      assert.equal(removed, path);
      ipc.remove(obsolete.id);
      return ok({ removed: false, sessionsRemoved: 0 });
    },
  }, { fileManagerProjects: new Set([path, "/retained"]), openProjectPaths: [path], openProjects: [{ path, name: "Obsolete" }], projectMeta: { [path]: { archived: true } } });

  await get().deleteProject(path);

  assert.deepEqual(get().sessions.map(({ id }) => id), [active.id]);
  assert.deepEqual(get().openProjectPaths, []);
  assert.deepEqual(get().openProjects, []);
  assert.equal(get().projectMeta[path], undefined);
  assert.deepEqual([...get().fileManagerProjects], ["/retained"]);
});

for (const direction of ["Back", "Forward"]) {
  test(`${direction} skips a session awaiting deletion`, { timeout: 5_000 }, async (t) => {
    const current = session(`current-${direction}`);
    const queued = session(`queued-${direction}`);
    const destination = session(`destination-${direction}`);
    const deletion = Promise.withResolvers();
    const back = direction === "Back";
    const other = session(`untouched-history-${direction}`);
    const entries = back ? [destination, queued, current, other] : [current, queued, destination, other];
    setup(t, entries, current, {
      [IPC.invoke.sessionDelete]: async (id, ipc) => {
        await deletion.promise;
        return ipc.remove(id);
      },
    }, { navStack: entries.map(({ id }) => ({ page: "chat", sessionId: id })), navIndex: back ? 2 : 0 });

    const deleting = get().deleteSessions([queued.id]);
    get()[`nav${direction}`]();
    deletion.resolve();
    await deleting;

    await untilState((state) => state.activeSessionId === destination.id);
    assert.equal(get().navStack[get().navIndex]?.sessionId, destination.id);
  });
}

test("Back stays in place when the only earlier entry is being deleted", { timeout: 5_000 }, async (t) => {
  const current = session("current-only");
  const queued = session("queued-only");
  const deletion = Promise.withResolvers();
  setup(t, [current, queued], current, {
    [IPC.invoke.sessionDelete]: () => deletion.promise,
  }, { navStack: [queued, current].map(({ id }) => ({ page: "chat", sessionId: id })), navIndex: 1 });

  const deleting = get().deleteSessions([queued.id]);
  const couldGoBack = get().canNavBack();
  get().navBack();
  const index = get().navIndex;
  deletion.resolve(error("Deletion refused"));
  await deleting;

  assert.equal(couldGoBack, false);
  assert.equal(index, 1);
  assert.equal(get().canNavBack(), true);
});

test("deleting a cold Back destination does not consume the current history entry", { timeout: 5_000 }, async (t) => {
  const earlier = session("history-earlier");
  const remove = session("history-cold");
  const active = session("history-active");
  const reading = Promise.withResolvers();
  const detail = Promise.withResolvers();
  const entries = [earlier, remove, active];
  setup(t, entries, active, {
    [IPC.invoke.sessionGet]: async ({ id }, ipc) => {
      const result = ipc.detail(id);
      if (id === remove.id) {
        reading.resolve();
        await detail.promise;
      }
      return result;
    },
  }, { navStack: entries.map(({ id }) => ({ page: "chat", sessionId: id })), navIndex: 2 });

  get().navBack();
  await reading.promise;
  await get().deleteSessions([remove.id]);
  detail.resolve();

  assert.equal(get().activeSessionId, active.id);
  assert.equal(get().navStack[get().navIndex]?.sessionId, active.id);
  assert.equal(get().canNavBack(), true);
  get().navBack();
  await untilState((state) => state.activeSessionId === earlier.id);
});

test("rapid Back and Forward still use the history destination that is loading", { timeout: 5_000 }, async (t) => {
  const earlier = session("rapid-history-earlier");
  const cold = session("rapid-history-cold");
  const active = session("rapid-history-active");
  const detail = Promise.withResolvers();
  const entries = [earlier, cold, active];
  setup(t, entries, active, {
    [IPC.invoke.sessionGet]: async ({ id }, ipc) => {
      if (id === cold.id) await detail.promise;
      return ipc.detail(id);
    },
  }, { navStack: entries.map(({ id }) => ({ page: "chat", sessionId: id })), navIndex: 2 });

  get().navBack();
  assert.equal(get().canNavForward(), true);
  get().navForward();
  await untilState((state) => state.selectingSessionId === undefined);
  assert.equal(get().activeSessionId, active.id);

  get().navBack();
  get().navBack();
  await untilState((state) => state.selectingSessionId === undefined);
  detail.resolve();
  assert.equal(get().activeSessionId, earlier.id);
  assert.equal(get().navStack[get().navIndex]?.sessionId, earlier.id);
});

test("a message cannot start or queue while an earlier deletion holds the batch", { timeout: 5_000 }, async (t) => {
  const keep = session("batch-keep");
  const first = session("batch-first");
  const active = session("batch-active");
  const deletion = Promise.withResolvers();
  const submissions = [];
  setup(t, [keep, first, active], active, {
    [IPC.invoke.sessionDelete]: async (id, ipc) => {
      if (id === first.id) await deletion.promise;
      return ipc.remove(id);
    },
    [IPC.invoke.agentPrompt]: (input) => { submissions.push(input); return ok({}); },
    [IPC.invoke.agentQueuePush]: (input) => { submissions.push(input); return ok({ id: "queued", ...input }); },
  });
  const deleting = get().deleteSessions([first.id, active.id]);
  const accepted = await get().sendPrompt("Keep my draft");
  const queued = await get().enqueuePrompt("Keep my draft");
  deletion.resolve();
  await deleting;

  assert.deepEqual(submissions, []);
  assert.equal(accepted, false);
  assert.equal(queued, false);
  assert.deepEqual(get().sessions.map(({ id }) => id), [keep.id]);
});

for (const action of ["retry", "regenerate", "edit during preparation", "compact"]) {
  test(`a queued session cannot ${action} while an earlier deletion holds the batch`, { timeout: 5_000 }, async (t) => {
    const first = session(`first-${action}`);
    const active = session(`active-${action}`);
    const user = message(active);
    const reply = { ...user, id: "reply", role: "assistant" };
    const deletion = Promise.withResolvers();
    const read = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const requests = [];
    const isEdit = action.startsWith("edit");
    setup(t, [first, active], active, {
      [IPC.invoke.sessionGet]: async () => {
        read.resolve();
        await releaseRead.promise;
        return ok({ session: { ...active, messages: [user, reply] } });
      },
      [IPC.invoke.sessionDelete]: async (id, ipc) => {
        if (id === first.id) await deletion.promise;
        return ipc.remove(id);
      },
      [IPC.invoke.agentPrompt]: (input) => { requests.push(input); return ok({}); },
      [IPC.invoke.agentCompact]: (input) => { requests.push(input); return ok({}); },
    }, { messages: [user, reply], ...(isEdit ? { sessionHistory: { [active.id]: { contentLimited: true } } } : {}) });

    const editing = isEdit ? get().editUserMessage(user.id, "Edited prompt") : undefined;
    if (isEdit) await read.promise;
    const deleting = get().deleteSessions([first.id, active.id]);
    if (action === "retry") await get().retryLastPrompt();
    else if (action === "regenerate") await get().retryAssistantMessage(reply.id);
    else if (action === "compact") await get().compactContext();
    releaseRead.resolve();
    await editing;
    deletion.resolve();
    await deleting;

    assert.deepEqual(requests, []);
    assert.deepEqual(get().sessions, []);
  });
}

test("a rejected saved-line retry leaves the original conversation visible", async (t) => {
  const active = session("retry-saved-lines");
  const lineRange = { start: 2, end: 3, size: 18, mtimeMs: 1000, selectionSha256: "a".repeat(64) };
  const user = { ...message(active), attachments: [{ kind: "file", name: "note.txt", ref: "/project/note.txt", lineRange }] };
  const reply = { ...message(active), id: "previous-answer", role: "assistant" };
  setup(t, [active], active, {
    [IPC.invoke.agentPrompt]: (input) => {
      assert.deepEqual(input.attachments?.[0].lineRange, lineRange);
      return { ok: false, error: { code: "FILE_LINE_REFERENCE_INVALID", message: "Select the saved lines again." } };
    },
  }, { messages: [user, reply] });

  await get().retryLastPrompt();

  assert.deepEqual(get().messages, [user, reply]);
  assert.equal(get().isRunning, false);
  assert.equal(get().errorCode, "FILE_LINE_REFERENCE_INVALID");
});

test("an older inventory cannot restore a deleted row even if the fresh inventory fails", { timeout: 5_000 }, async (t) => {
  const keep = session("keep-inventory");
  const remove = session("remove-inventory");
  const oldList = Promise.withResolvers();
  let first = true;
  setup(t, [keep, remove], keep, {
    [IPC.invoke.sessionList]: () => {
      if (!first) return error("Host restarted");
      first = false;
      return oldList.promise;
    },
  });

  const refreshing = get().refreshSessions();
  const deleting = get().deleteSessions([remove.id]);
  await untilState((state) => state.sessions.every(({ id }) => id !== remove.id));
  oldList.resolve(ok({ sessions: [keep, remove] }));
  await Promise.all([refreshing, deleting]);

  assert.deepEqual(get().sessions.map(({ id }) => id), [keep.id]);
  assert.ok(get().toasts.some(({ message }) => message === "Host restarted"));
});

test("a pending provider refresh does not republish a confirmed deletion", { timeout: 5_000 }, async (t) => {
  const keep = session("keep-provider-inventory");
  const remove = session("remove-provider-inventory");
  const providers = Promise.withResolvers();
  setup(t, [keep, remove], keep, {
    [IPC.invoke.providersList]: () => providers.promise,
    [IPC.invoke.settingsGet]: () => ok({}),
    [IPC.invoke.appGetOnboarding]: () => ok({}),
  });
  const refresh = get().refreshProviders();
  await get().deleteSessions([remove.id]);
  providers.resolve(ok({ providers: [] }));
  await refresh;

  assert.deepEqual(get().sessions.map(({ id }) => id), [keep.id]);
});

for (const race of ["queued before New Task", "queued during the draft read", "gone before the draft read returns", "gone during selection's second read", "gone before Main routes the second read"]) {
  test(`New Task creates a remote conversation if its empty draft is ${race}`, { timeout: 5_000 }, async (t) => {
    const local = session(`local-${race}`);
    const draft = session(`remote:host:draft-${race}`, {
      source: "remote", remoteHostKey: "host", remoteProjectId: "project", messageCount: 0,
    });
    const created = { ...draft, id: `remote:host:new-${race}` };
    const resumeDelete = Promise.withResolvers();
    const resumeRead = Promise.withResolvers();
    const reading = Promise.withResolvers();
    let reads = 0;
    setup(t, [local, draft], draft, {
      [IPC.invoke.sessionDelete]: async (id, ipc) => {
        if (id === local.id) await resumeDelete.promise;
        return ipc.remove(id);
      },
      [IPC.invoke.sessionGet]: async ({ id }, ipc) => {
        if (id === draft.id) {
          if (race.includes("second read") && ++reads === 1) return ipc.detail(id);
          reading.resolve();
          await resumeRead.promise;
          if (race === "gone before Main routes the second read") {
            return { ok: false, error: { code: "AGENT_UNAVAILABLE", message: "Remote session is disconnected" } };
          }
          if (race === "gone during selection's second read") return ok({ session: null });
          if (race.startsWith("gone")) {
            return { ok: false, error: { code: "NOT_FOUND", message: "Session not found" } };
          }
        }
        return ipc.detail(id);
      },
      [IPC.invoke.remoteHostCreateSession]: (_, ipc) => ipc.insert(created),
    });

    const isReading = race !== "queued before New Task";
    const starting = isReading ? get().newSession() : null;
    if (isReading) await reading.promise;
    if (race.includes("second read")) await turn();
    const deleting = get().deleteSessions([local.id, draft.id]);
    if (race.startsWith("gone")) {
      resumeDelete.resolve();
      await deleting;
    }
    resumeRead.resolve();
    await (starting ?? get().newSession());
    resumeDelete.resolve();
    await deleting;

    assert.equal(get().activeSessionId, created.id);
  });
}

test("opening an archived project restores its sidebar visibility", { timeout: 5_000 }, async (t) => {
  const path = "/archived-project";
  const active = session("archive-other-project");
  const requests = [];
  setup(t, [active], active, {
    [IPC.invoke.projectSet]: (requested) => {
      requests.push(requested);
      return ok({ workspace: { path: requested, name: "Archived" } });
    },
  }, { projectMeta: { [path]: { archived: true } } });

  await get().activateProject(path);

  assert.deepEqual(requests, [path]);
  assert.equal(get().activeProjectPath, path);
  assert.equal(get().projectMeta[path].archived, false);
});
