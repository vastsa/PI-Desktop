import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { formatSessionLink, parseSessionLinks } = await import("@pi-desktop/shared");
const { formatSessionExcerpt, resolveSessionReferences, markComposerReferences, withReferenceStatus } = await import(
  "../electron/main/session-references.ts"
);

const PROJECT = "/Users/dev/project";

test("Windows drive path separators match without folding distinct roots", async () => {
  const host = fakeHost({
    source: { projectPath: "D:\\Repo", messages: [{ content: "marker" }] },
  });
  const attached = await resolveSessionReferences({
    host, logger: silentLogger, sessionId: "current", projectPath: "D:/Repo/",
    content: formatSessionLink("source"),
  });
  assert.match(attached[0]?.text, /marker/);
});

/** Record the bounded session reads separately from project membership checks. */
function fakeHost(sessions, groups = []) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      if (method === "project.groups.list") return { groups };
      calls.push([method, params]);
      const session = sessions[params.id];
      if (method === "session.getMetadata") return { session: session && { id: params.id, projectPath: session.projectPath } };
      assert.equal(method, "session.get");
      return { session: session && { id: params.id, ...session } };
    },
  };
}

const silentLogger = { app() {} };

test("only explicit local targets cross groups; references cannot chain or survive JSON", async () => {
  const id = "acf45b8e-c537-45f5-a447-456613651fde";
  const link = formatSessionLink(id);
  const host = fakeHost({
    [id]: { id, projectPath: "/other", messages: [{ content: formatSessionLink("nested") }] },
    remote: { id: "remote", projectPath: "remote-project:x", messages: [{ content: "private" }] },
    nested: { id: "nested", projectPath: "/other", messages: [{ content: "private" }] },
  }, [PROJECT, "/other"].map(path => ({ roots: [{ path }] })));
  const resolve = request => resolveSessionReferences({ host, logger: silentLogger, projectPath: PROJECT, ...request });
  for (const composerInputTargets of [undefined, ["different"], { id }]) {
    const rewritten = { sessionId: "current", content: link, composerInputTargets };
    markComposerReferences(rewritten);
    assert.deepEqual(await resolve(rewritten), []);
  }
  for (const content of [id, "读取会话 " + id, "Read " + link, link + " " + link]) {
    const request = { sessionId: "current", content, composerInputTargets: [id] };
    markComposerReferences(request);
    const result = await resolve(request);
    assert.deepEqual(result.map(a => a.ref), [id]);
    assert.equal(withReferenceStatus(content, request, result), content);
    assert.deepEqual(await resolve(JSON.parse(JSON.stringify(request))), []);
  }
  assert.ok(!host.calls.some(([, params]) => params.id === "nested"));
  for (const content of ["requestId=" + id, id.slice(0, 8), "> " + link, "~~~js\n" + link + "\n~~~", "/mcp:test " + link, formatSessionLink("remote")]) {
    const request = { sessionId: "current", content, composerInputTargets: [id, "remote"] };
    markComposerReferences(request);
    assert.deepEqual(await resolve(request), []);
  }
  const missing = { sessionId: "current", content: formatSessionLink("absent"), composerInputTargets: ["absent"] };
  markComposerReferences(missing);
  assert.match(withReferenceStatus(missing.content, missing, await resolve(missing)), /session_reference_unavailable/);
});

test("prose targets after examples keep priority within the four-reference budget", async () => {
  const { referenceInputFor } = await import("../src/lib/composer-reference-input.ts");
  const sample = ["a", "b", "c", "d"].map(formatSessionLink).join(" ");
  const wanted = ["first", "second", "third", "fourth"];
  const host = fakeHost(Object.fromEntries(wanted.map(id => [id, {
    id, projectPath: "/other", messages: [{ content: id }],
  }])), [PROJECT, "/other"].map(path => ({ roots: [{ path }] })));
  for (const prefix of ["> " + sample, "```log\n" + sample + "\n```"]) {
    const content = prefix + "\nRead " + [...wanted, "first", "extra"].map(formatSessionLink).join(" ");
    const request = { sessionId: "current", content, ...referenceInputFor({ text: content, fileReferences: [] }) };
    markComposerReferences(request);
    const result = await resolveSessionReferences({ host, logger: silentLogger, projectPath: PROJECT, ...request });
    assert.deepEqual(result.map(item => item.ref), wanted);
    assert.equal(withReferenceStatus(content, request, result), content);
  }
});

test("self references never read or report missing context, even beside a missing target", async () => {
  const sessionId = "acf45b8e-c537-45f5-a447-456613651fde";
  const host = fakeHost({});
  for (const content of [formatSessionLink(sessionId), sessionId, sessionId.toUpperCase()]) {
    const request = { sessionId, content, composerInputTargets: [sessionId] };
    markComposerReferences(request);
    assert.deepEqual(await resolveSessionReferences({ host, logger: silentLogger, projectPath: PROJECT, ...request }), []);
    assert.equal(withReferenceStatus(content, request, []), content);
  }
  assert.deepEqual(host.calls, []);
  const content = [sessionId, "missing"].map(formatSessionLink).join(" ");
  const status = withReferenceStatus(content, { sessionId, content }, []).slice(content.length);
  assert.match(status, /missing/);
  assert.ok(!status.includes(sessionId));
});

test("resubmitting a restored draft resolves its current targets without new input events", async () => {
  const { referenceInputFor } = await import("../src/lib/composer-reference-input.ts");
  const { submitWithLatestDraftRestore } = await import("../src/features/chat/composer/hooks/submit-with-latest-draft-restore.mjs");
  const id = "acf45b8e-c537-45f5-a447-456613651fde";
  const link = formatSessionLink(id);
  const draft = { text: "Read X", fileReferences: [{ token: "X", kind: "session", path: id }] };
  let restored;
  await submitWithLatestDraftRestore("current", async () => false, () => { restored = structuredClone(draft); });
  const host = fakeHost({ [id]: { id, projectPath: "/other", messages: [{ content: "marker" }] } },
    [PROJECT, "/other"].map(path => ({ roots: [{ path }] })));
  for (const snapshot of [restored, { text: id, fileReferences: [] }, { text: link, fileReferences: [] }]) {
    const request = { sessionId: "current", content: snapshot === restored ? "Read " + link : snapshot.text, ...referenceInputFor(snapshot) };
    markComposerReferences(request);
    const result = await resolveSessionReferences({ host, logger: silentLogger, projectPath: PROJECT, ...request });
    assert.deepEqual(result.map(item => item.ref), [id]);
  }
  assert.deepEqual(referenceInputFor({ ...draft, text: "removed" }), {});
  assert.deepEqual(referenceInputFor({ ...draft, fileReferences: [{ token: "X", plugin: { send: link } }] }), {});
});

test("replayed references report unavailable context without fetching cross-project messages", async () => {
  const id = "acf45b8e-c537-45f5-a447-456613651fde";
  const host = fakeHost({ [id]: { id, projectPath: "/other", messages: [{ content: "secret" }] } },
    [PROJECT, "/other"].map(path => ({ roots: [{ path }] })));
  for (const content of [formatSessionLink(id), id]) {
    const request = { sessionId: "current", content };
    const result = await resolveSessionReferences({ host, logger: silentLogger, projectPath: PROJECT, ...request });
    assert.deepEqual(result, []);
    assert.match(withReferenceStatus(content, request, result), /session_reference_unavailable/);
  }
  assert.ok(!host.calls.some(([method]) => method === "session.get"));
});

test("a reference changing project between metadata and transcript reads is discarded", async () => {
  const host = { async call(method) {
    return { session: { id: "changed", projectPath: method === "session.getMetadata" ? PROJECT : "/elsewhere",
      messages: [{ content: "must not be attached" }] } };
  } };
  assert.deepEqual(await resolveSessionReferences({
    host, logger: silentLogger, sessionId: "current", projectPath: PROJECT, content: formatSessionLink("changed"),
  }), []);
});

test("two sessions without a project do not share an excerpt", async () => {
  const host = fakeHost({ source: { messages: [{ content: "private" }] } });
  const attached = await resolveSessionReferences({
    host, logger: silentLogger, sessionId: "current", content: formatSessionLink("source"),
  });
  assert.deepEqual(attached, []);
});

test("normalize both Host roots before matching a Windows group", async () => {
  const host = fakeHost({
    source: { projectPath: "D:/Lib", messages: [{ content: "marker" }] },
    other: { projectPath: "D:/lib", messages: [{ content: "unregistered" }] },
  }, [{ roots: [{ path: "D:\\Repo" }, { path: "D:/Lib/" }] }]);
  const attached = await resolveSessionReferences({
    host, logger: silentLogger, sessionId: "current", projectPath: "D:/Repo/",
    content: ["source", "other"].map(formatSessionLink).join(" "),
  });
  assert.deepEqual(attached.map(item => item.ref), ["source"]);
  assert.match(attached[0].text, /marker/);
});

test("a session link follows current Host group roots, not directory ancestry or detached paths", async () => {
  const member = "/Users/dev/library";
  const groups = [{ roots: [{ path: PROJECT }, { path: member }], detachedPaths: ["/old"] }];
  const session = (id, projectPath) => ({ id, projectPath, messages: [{ role: "user", content: id }] });
  const host = fakeHost({
    member: session("member", member),
    nested: session("nested", member + "/nested"),
    detached: session("detached", "/old"),
    loose: session("loose", undefined),
  }, groups);
  const resolve = () => resolveSessionReferences({
    host, logger: silentLogger, sessionId: "current", projectPath: PROJECT,
    content: ["member", "nested", "detached", "loose"].map(formatSessionLink).join(" "),
  });
  const attached = await resolve();
  assert.deepEqual(attached.map(item => item.ref), ["member"]);
  assert.match(attached[0].text, /user: member/);
  groups[0].roots.pop();
  assert.deepEqual(await resolve(), []);
});

test("a group lookup failure never grants access or drops an unrelated same-root link", async () => {
  const host = fakeHost({
    other: { projectPath: "/other", messages: [{ content: "private" }] },
    local: { projectPath: PROJECT, messages: [{ content: "local" }] },
  });
  const call = host.call;
  host.call = async (method, params) => {
    if (method === "project.groups.list") throw new Error("unavailable");
    return call(method, params);
  };
  const attached = await resolveSessionReferences({
    host, logger: silentLogger, sessionId: "current", projectPath: PROJECT,
    content: ["other", "local"].map(formatSessionLink).join(" "),
  });
  assert.deepEqual(attached.map(item => item.ref), ["local"]);
});

test("a session excerpt is bounded, ordered, and states what it left out", () => {
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index}`,
  }));
  const text = formatSessionExcerpt(
    { id: "session-a", title: "Nightly review", messages },
    64,
  );
  assert.match(text, /Referenced conversation "Nightly review" \(session-a\)/);
  assert.match(text, /\(session-a\)\. \d+ messages? shown in order, newest last, \d+ earlier messages?/);
  assert.match(text, /omitted for length/);
  const lines = text.split("\n").filter((line) => /^[a-z][a-z ]*: /.test(line));
  assert.ok(lines.length > 0 && lines.length < messages.length, "the tail stays, the head is cut");
  assert.equal(lines.at(-1), "assistant: message 5", "newest message last");
  assert.ok(text.length <= 200, "the whole excerpt stays near the requested bound");
});

test("an empty reference never produces an excerpt", () => {
  assert.equal(formatSessionExcerpt({ id: "session-a", messages: [] }), "");
  assert.equal(
    formatSessionExcerpt({ id: "session-a", messages: [{ role: "user", content: "  " }] }),
    "",
  );
});

test("session links resolve against their own project only", async () => {
  const host = fakeHost({
    "same-project": {
      id: "same-project",
      title: "Dependency sweep",
      projectPath: PROJECT,
      messages: [
        { role: "user", content: "check the lockfile" },
        { role: "assistant", content: "two advisories" },
      ],
    },
    "other-project": {
      id: "other-project",
      title: "Elsewhere",
      projectPath: "/Users/dev/other",
      messages: [{ role: "user", content: "secret" }],
    },
  });

  const content = `please continue from ${formatSessionLink("same-project")} and ${formatSessionLink(
    "other-project",
  )}`;
  const attachments = await resolveSessionReferences({
    host,
    logger: silentLogger,
    sessionId: "current",
    projectPath: PROJECT,
    content,
  });

  assert.equal(attachments.length, 1, "only the same-project reference is attached");
  assert.deepEqual(
    { kind: attachments[0].kind, name: attachments[0].name, ref: attachments[0].ref },
    { kind: "session", name: "Dependency sweep", ref: "same-project" },
  );
  assert.match(attachments[0].text, /user: check the lockfile/);
  assert.match(attachments[0].text, /assistant: two advisories/);
  assert.deepEqual(
    host.calls.map(([method, params]) => [method, params.id]),
    [["session.getMetadata", "same-project"], ["session.get", "same-project"], ["session.getMetadata", "other-project"]],
    "an untrusted cross-project link never reads the transcript",
  );
  assert.ok(host.calls[1][1].messageLimit > 0 && host.calls[1][1].contentLimit > 0);
  assert.deepEqual(parseSessionLinks(content), ["same-project", "other-project"]);
});

test("the current session is never referenced and a missing one is skipped", async () => {
  const host = fakeHost({});
  const attachments = await resolveSessionReferences({
    host,
    logger: silentLogger,
    sessionId: "current",
    projectPath: PROJECT,
    content: `${formatSessionLink("current")} ${formatSessionLink("missing")}`,
  });
  assert.deepEqual(attachments, []);
  assert.deepEqual(
    host.calls.map(([, params]) => params.id),
    ["missing"],
    "a self-reference is dropped before any read",
  );
});

test("shared roots follow the primary owner and never leak across projects", async () => {
  const shared = "/Users/dev/shared";
  const ownerPrivate = "/Users/dev/owner-private";
  const borrowerDir = "/Users/dev/borrower";
  const ownerGroup = {
    id: "owner",
    primaryPath: shared,
    roots: [{ path: shared }, { path: ownerPrivate }],
  };
  const borrowerGroup = {
    id: "borrower",
    primaryPath: borrowerDir,
    roots: [{ path: borrowerDir }, { path: shared }],
  };
  const sessions = {
    "owner-shared": { id: "owner-shared", projectPath: shared, messages: [{ role: "user", content: "owner shared" }] },
    "owner-private": { id: "owner-private", projectPath: ownerPrivate, messages: [{ role: "user", content: "owner private" }] },
    "borrower-chat": { id: "borrower-chat", projectPath: borrowerDir, messages: [{ role: "user", content: "borrower secret" }] },
  };
  // Check both catalog orderings: borrower listed before owner must never hijack ownership.
  for (const groups of [[borrowerGroup, ownerGroup], [ownerGroup, borrowerGroup]]) {
    const host = fakeHost(sessions, groups);
    const fromOwner = await resolveSessionReferences({
      host,
      logger: silentLogger,
      sessionId: "current",
      projectPath: shared,
      content: ["owner-private", "borrower-chat"].map(formatSessionLink).join(" "),
    });
    assert.deepEqual(fromOwner.map((item) => item.ref), ["owner-private"]);

    const fromBorrower = await resolveSessionReferences({
      host,
      logger: silentLogger,
      sessionId: "current",
      projectPath: borrowerDir,
      content: ["owner-shared", "owner-private"].map(formatSessionLink).join(" "),
    });
    assert.deepEqual(fromBorrower, []);
  }
});

test("a resolved reference keeps the message text untouched", async () => {
  const host = fakeHost({
    "session-a": {
      id: "session-a",
      title: "A",
      projectPath: PROJECT,
      messages: [{ role: "user", content: "hi" }],
    },
  });
  const content = `see ${formatSessionLink("session-a")}`;
  await resolveSessionReferences({
    host,
    logger: silentLogger,
    sessionId: "current",
    projectPath: PROJECT,
    content,
  });
  assert.equal(content, `see ${formatSessionLink("session-a")}`);
});
