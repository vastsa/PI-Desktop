/**
 * Isolated Electron E2E for a trusted panel/docked-view gesture revealing a
 * plugin sidebar view (#3085 round 2). Uses the production preload, panel
 * host, runtime and reveal delivery against real Electron windows.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { build } from "esbuild";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

test(
  "real Electron: a trusted panel or docked-view click opens a sidebar page once and raises the main window",
  {
    timeout: 90_000,
    skip:
      process.platform === "linux" && !process.env.DISPLAY
        ? "Isolated Electron UI test requires a display"
        : false,
  },
  async () => {
    const root = repositoryRoot();
    const appDir = join(root, "apps/desktop");
    const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "sidebar-reveal-"));
    try {
      const options = {
        bundle: true,
        platform: "node",
        external: ["electron"],
        logLevel: "silent",
        banner: {
          js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
        },
      };
      await mkdir(join(temp, "main"), { recursive: true });
      await mkdir(join(temp, "preload"), { recursive: true });
      await build({
        ...options,
        entryPoints: [join(appDir, "test/fixtures/plugin-sidebar-reveal-electron.mjs")],
        outfile: join(temp, "main/run.mjs"),
        format: "esm",
      });
      await build({
        ...options,
        entryPoints: [join(appDir, "electron/preload/plugin-panel.ts")],
        outfile: join(temp, "preload/plugin-panel.js"),
        format: "cjs",
        banner: undefined,
      });
      await writeFile(
        join(temp, "package.json"),
        JSON.stringify({ name: "sidebar-reveal-probe", main: "main/run.mjs" }),
      );
      await mkdir(join(temp, "plugin", "views"), { recursive: true });
      await writeFile(
        join(temp, "plugin", "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "e2e.reveal",
          name: "Reveal E2E",
          version: "0.0.1",
          main: "main.js",
          permissions: ["ui.view"],
          contributes: {
            views: [
              { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
              { id: "changes", title: "Changes", entry: "views/changes.html" },
            ],
          },
        }),
      );
      await writeFile(
        join(temp, "plugin", "main.js"),
        "module.exports = { async onLoad() {} };",
      );
      await writeFile(
        join(temp, "plugin", "views", "board.html"),
        "<!doctype html><html><body>board</body></html>",
      );
      await writeFile(
        join(temp, "plugin", "views", "changes.html"),
        "<!doctype html><html><body>changes</body></html>",
      );
      await writeFile(
        join(temp, "main.html"),
        "<!doctype html><meta charset=\"utf-8\"><title>Main</title><body>main<script>window.__reveals = [];</script></body>",
      );
      await writeFile(
        join(temp, "panel.html"),
        `<!doctype html><meta charset="utf-8"><style>
          button { position: absolute; top: 80px; width: 120px; height: 40px; }
          #trusted { left: 10px; } #deferred { left: 150px; } #work { left: 290px; }
        </style><body>
          <button id="trusted">trusted</button>
          <button id="deferred">deferred</button>
          <button id="work">work</button>
          <script>
            window.lastResult = null;
            window.invokeReveal = (input) => window.pluginBridge.invoke("ui.revealView", input)
              .then(() => ({ ok: true }))
              .catch((error) => {
                const message = error && error.message ? String(error.message) : String(error);
                return {
                  ok: false,
                  code: message.includes("a sidebar view opens only from a user gesture")
                    ? "PERMISSION_DENIED"
                    : message,
                };
              });
            document.getElementById("trusted").addEventListener("click", () => {
              window.lastResult = null;
              window.invokeReveal({ viewId: "board" }).then((result) => { window.lastResult = result; });
            });
            document.getElementById("deferred").addEventListener("click", () => {
              window.lastResult = null;
              setTimeout(() => {
                window.invokeReveal({ viewId: "board" }).then((result) => { window.lastResult = result; });
              }, 0);
            });
            document.getElementById("work").addEventListener("click", () => {
              window.lastResult = null;
              window.invokeReveal({ location: "a.md" }).then((result) => { window.lastResult = result; });
            });
          </script>
        </body>`,
      );
      const env = {
        ...process.env,
        PI_PLUGIN_HOST_ENTRY: join(appDir, "electron/main/plugin-host-process.mjs"),
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const electronBinary =
        env.PI_TEST_ELECTRON || resolveElectronBinary(root).electronBinary;
      const { stdout } = await promisify(execFile)(
        electronBinary,
        [".", `--user-data-dir=${join(temp, "profile")}`],
        { cwd: temp, env, timeout: 75_000 },
      ).catch((error) => {
        throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join("\n"));
      });
      const match = stdout.match(/SIDEBAR_REVEAL_PROBE (\{.*\})/);
      assert.ok(match, `probe line missing in stdout:\n${stdout}`);
      assert.deepEqual(JSON.parse(match[1]), {
        detachedTrusted: 4,
        dockedTrusted: true,
        workPanelFocusNeutral: true,
        noGesture: "PERMISSION_DENIED",
        deferred: "PERMISSION_DENIED",
        dockedNoGesture: "PERMISSION_DENIED",
        deliveries: 5,
        perActionDeliveryDeltas: [1, 1, 1, 1, 1],
        mainRevealCalls: 4,
        finalMainVisible: true,
      });
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
