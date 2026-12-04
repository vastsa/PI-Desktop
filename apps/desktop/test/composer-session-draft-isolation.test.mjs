import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

test("switching to a remote conversation does not move the local draft into it", async () => {
  const app = fileURLToPath(new URL("..", import.meta.url));
  const { outputFiles } = await build({
    stdin: { resolveDir: app, contents: `
      import assert from "node:assert/strict";
      import React from "react";
      import { flushSync } from "react-dom";
      import { createRoot } from "react-dom/client";
      import { useComposerDraft } from "./src/features/chat/composer/hooks/useComposerDraft.ts";
      import { nextChipToken } from "./src/features/chat/composer/editor.ts";
      import { readComposerDraft, writeComposerDraft } from "./src/lib/composer-draft-cache.ts";

      const document = Object.assign(new EventTarget(), { nodeType: 9, activeElement: null });
      globalThis.window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} });
      globalThis.document = document;
      const container = Object.assign(new EventTarget(), { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: document });
      const root = createRoot(container);
      const token = nextChipToken();
      const lineRange = { start: 1, end: 1, size: 4, mtimeMs: 1000, selectionSha256: "a".repeat(64) };
      const localText = "Local draft" + token;
      const sessions = [{ id: "local" }, { id: "remote:fixture" }];
      writeComposerDraft("local", { text: localText, fileReferences: [{ path: "/project/note.txt", name: "note.txt", kind: "file", token, lineRange }] }, "/project");
      writeComposerDraft("remote:fixture", { text: "Remote draft", fileReferences: [] }, "");
      let current;
      function Composer({ activeSessionId, workspacePath }) {
        current = useComposerDraft({ variant: "docked", activeSessionId, workspacePath, sessions, t: key => key,
          invalidateComposerTransforms() {}, clearComposerPrefill() {}, inputBlocked: false });
        return null;
      }
      const open = (activeSessionId, workspacePath) => flushSync(() => root.render(React.createElement(Composer, { activeSessionId, workspacePath })));
      try {
        open("local", "/project");
        assert.equal(current.value, localText);
        open("remote:fixture", "");
        assert.equal(current.value, "Remote draft");
        assert.deepEqual(current.activeFileReferences, []);
        assert.equal(readComposerDraft("remote:fixture").text, "Remote draft");
        open("local", "/project");
        assert.equal(current.value, localText);
        assert.deepEqual(current.activeFileReferences[0].lineRange, lineRange);
        open("remote:fixture", "");
        open("local", "/moved-project");
        assert.equal(current.value, "Local draft");
        assert.deepEqual(current.activeFileReferences, []);
      } finally {
        flushSync(() => root.unmount());
      }
    ` },
    bundle: true, write: false, format: "cjs", platform: "node",
    external: ["react", "react-dom", "react-dom/client"],
    plugins: [{ name: "fixture-store", setup(builder) {
      builder.onResolve({ filter: /stores\/app-store$/ }, () => ({ path: "store", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
        const state = { sessions: [], activeSessionId: null, workspace: null };
        export const useAppStore = Object.assign(selector => selector(state), { subscribe: () => () => {}, getState: () => state });
      ` }));
    } }],
  });
  new Function("require", outputFiles[0].text)(createRequire(import.meta.url));
});
