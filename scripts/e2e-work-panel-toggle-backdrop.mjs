import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("./e2e-window-controls.mjs", import.meta.url));

for (const scale of [1, 1.75]) {
  test(`collapsed work-panel toggle at ${scale * 100}%`, () => {
    execFileSync(process.execPath, [runner, `--backdrop-scale=${scale}`], { stdio: "inherit" });
  });
}
