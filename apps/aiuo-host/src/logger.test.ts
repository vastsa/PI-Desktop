import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { createLogger } from "./logger.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("createLogger", () => {
  it("rotates aiuo-host.log when exceeding maxLogBytes and redacts secrets", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "aiuo-host-logger-"));
    dirs.push(dataDir);
    let stderr = "";
    const logger = createLogger({
      dataDir,
      minLevel: "info",
      maxLogBytes: 180,
      stderr: new Writable({
        write(chunk, _encoding, done) {
          stderr += String(chunk);
          done();
        },
      }),
    });

    logger("info", "first entry", { apiKey: "sk-hidden-1", note: "a".repeat(80) });
    logger("info", "second entry", { note: "b".repeat(80) });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(stderr).not.toContain("sk-hidden-1");
    expect(stderr).toContain("***");
    const rotated = await readFile(join(dataDir, "logs", "aiuo-host.log.1"), "utf8");
    const current = await readFile(join(dataDir, "logs", "aiuo-host.log"), "utf8");
    expect(rotated).toContain("first entry");
    expect(rotated).not.toContain("sk-hidden-1");
    expect(current).toContain("second entry");
  });
});
