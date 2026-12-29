import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

async function runProbe(directory) {
  const { app, BrowserWindow, screen } = await import("electron");
  app.setPath("userData", join(directory, "profile"));
  app.on("window-all-closed", () => {});
  await app.whenReady();
  const { createComputerCursorOverlay } = await import(pathToFileURL(join(directory, "main/cursor.mjs")));
  const overlay = createComputerCursorOverlay({ log: (message, data) => {
    console.error(message, data);
    app.exit(1);
  } });
  const bounds = screen.getPrimaryDisplay().workArea;
  const target = { x: bounds.x + 160, y: bounds.y + 120 };
  const point = process.platform === "win32" ? screen.dipToScreenPoint(target) : target;
  const grantId = "fixture";
  const show = { kind: "show", grantId, bounds };
  const move = { kind: "move", grantId, ...point };
  overlay.apply(show);
  const [cursor] = BrowserWindow.getAllWindows();
  assert.ok(cursor && !cursor.isVisible(), "an observation alone must not show a window");
  assert.ok(cursor.getBounds().width <= 100 && cursor.getBounds().height <= 100);
  const loaded = once(cursor.webContents, "did-finish-load");
  overlay.apply({ ...move, action: "click" });
  await loaded;
  const evaluate = (code) => cursor.webContents.executeJavaScript(code);
  const policy = await evaluate(`document.querySelector('meta[http-equiv="Content-Security-Policy"]').content`);
  assert.match(policy, /script-src 'self';/);
  assert.match(policy, /connect-src 'none';/);
  const inspect = async (action, time) => {
    const state = await evaluate(`(async () => {
      const frame = () => new Promise(requestAnimationFrame);
      for (let index = 0; index < 90; index++) {
        await frame();
        const pointer = document.querySelector('.computer-cursor-pointer');
        const feedback = document.querySelector('[data-action]');
        if (!pointer || (feedback?.dataset.action ?? null) !== ${JSON.stringify(action)}) continue;
        for (const animation of document.getAnimations()) {
          animation.pause();
          animation.currentTime = ${time};
        }
        await frame();
        const tip = new DOMPoint(0, 0).matrixTransform(pointer.getScreenCTM());
        return {
          tip: [tip.x + screenX, tip.y + screenY],
          clear: [document.documentElement, document.body, document.getElementById('root')]
            .every(node => getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)'),
          opacity: feedback ? Number(getComputedStyle(feedback).opacity) : null,
          progress: feedback?.querySelector('.computer-cursor-hold')
            ? Number.parseFloat(getComputedStyle(feedback.querySelector('.computer-cursor-hold')).strokeDashoffset) : null,
          color: feedback && getComputedStyle(feedback).color,
          right: !!feedback?.querySelector('path'),
          circles: feedback?.querySelectorAll('circle').length,
          text: document.body.innerText.trim(),
        };
      }
      throw Error('Missing cursor feedback: ${action}');
    })()`);
    assert.ok(cursor.isVisible() && !cursor.isFocused());
    assert.deepEqual(state.tip, [target.x, target.y]);
    assert.ok(state.clear);
    assert.equal(state.text, "");
    const image = await cursor.webContents.capturePage();
    assert.equal(image.toBitmap()[3], 0, "the corner pixel must be transparent");
    if (process.env.PI_CURSOR_ARTIFACTS) {
      await writeFile(join(process.env.PI_CURSOR_ARTIFACTS, `${action}-${time}.png`), image.toPNG());
    }
    return state;
  };
  await inspect(null, 800);
  overlay.apply({ ...move, action: "long_press" });
  const holding = await inspect("holding", 325);
  assert.ok(holding.opacity > 0 && holding.progress >= 0 && holding.progress <= 0.51);
  assert.equal((await inspect("holding", 650)).progress, 0);
  overlay.apply(move);
  await inspect(null, 0);
  for (const action of ["click", "right_click", "double_click", "long_press"]) {
    overlay.apply({ ...move, kind: "press", action });
    const state = await inspect(action, 180);
    assert.ok(state.opacity > 0);
    assert.equal(state.right, action === "right_click");
    assert.equal(state.circles, action === "double_click" ? 2 : 1);
    assert.equal(state.color === holding.color, action === "long_press");
  }
  overlay.apply(show);
  assert.equal(cursor.isVisible(), false);
  overlay.apply({ ...move, grantId: "stale" });
  assert.equal(cursor.isVisible(), false);
  target.x += 320;
  target.y += 120;
  const next = process.platform === "win32" ? screen.dipToScreenPoint(target) : target;
  overlay.apply({ ...move, ...next, kind: "type", chars: 3 });
  await inspect("type", 180);
  overlay.apply({ kind: "hide", grantId });
  assert.ok(cursor.isDestroyed());
  overlay.apply(show);
  overlay.close();
  overlay.apply(move);
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  console.log("CURSOR_PROBE_OK");
}

if (process.versions.electron) {
  const { app } = await import("electron");
  void runProbe(process.env.PI_CURSOR_SCRATCH).then(() => app.exit(0)).catch((error) => {
    console.error(error);
    app.exit(1);
  });
} else {
  const root = repositoryRoot();
  const { appDir, electronBinary } = resolveElectronBinary(root);
  const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
  const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-cursor-"));
  try {
    await mkdir(join(scratch, "profile"));
    for (const name of ["preload", "renderer"]) {
      await symlink(join(appDir, "out", name), join(scratch, name), "junction");
    }
    await build({
      entryPoints: [join(appDir, "electron/main/computer-use/cursor-overlay.ts")],
      outfile: join(scratch, "main/cursor.mjs"),
      bundle: true, platform: "node", format: "esm", external: ["electron"],
    });
    const env = { ...process.env, PI_CURSOR_SCRATCH: scratch };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_RENDERER_URL;
    const { stdout, stderr } = await promisify(execFile)(electronBinary, [join(root, "scripts/e2e-computer-cursor.mjs")], { env, timeout: 20000 });
    assert.match(stdout, /CURSOR_PROBE_OK/, stdout + stderr);
    console.log("PASS computer cursor: transparent, aligned, distinct feedback, grant cleanup");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
