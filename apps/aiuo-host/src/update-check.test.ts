import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { FetchLike } from "./model-discovery.js";
import { checkAiuoHostUpdate, createAiuoHostUpdateOperations } from "./update-check.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("aiuo-host update detection", () => {
  it("finds the newest published release with a matching host asset on beta and stable channels", async () => {
    const fetchFn: FetchLike = async (url) => {
      if (url.endsWith("/releases/latest")) {
        return jsonResponse({
          tag_name: "v0.26.0",
          draft: false,
          prerelease: false,
          html_url: "https://github.com/vastsa/PI-Desktop/releases/tag/v0.26.0",
          assets: [{ name: "aiuo-host-0.26.0-linux-x64.tar.gz" }],
        });
      }
      return jsonResponse([
        {
          tag_name: "v0.26.0-beta.9",
          draft: true,
          prerelease: true,
          assets: [{ name: "aiuo-host-0.26.0-beta.9-linux-x64.tar.gz" }],
        },
        {
          tag_name: "v0.26.0-beta.8",
          draft: false,
          prerelease: true,
          html_url: "https://github.com/vastsa/PI-Desktop/releases/tag/v0.26.0-beta.8",
          assets: [{ name: "aiuo-host-0.26.0-beta.8-linux-x64.tar.gz" }],
        },
        {
          tag_name: "v0.26.0-beta.7",
          draft: false,
          prerelease: true,
          assets: [{ name: "aiuo-host-0.26.0-beta.7-linux-x64.tar.gz" }],
        },
      ]);
    };

    const beta = await checkAiuoHostUpdate({ currentVersion: "0.26.0-beta.7", arch: "x64", fetchFn });
    expect(beta).toMatchObject({
      status: "available",
      channel: "beta",
      availableVersion: "0.26.0-beta.8",
      releasesUrl: "https://github.com/vastsa/PI-Desktop/releases/tag/v0.26.0-beta.8",
    });

    const upToDate = await checkAiuoHostUpdate({ currentVersion: "0.26.0-beta.8", arch: "x64", fetchFn });
    expect(upToDate).toMatchObject({ status: "up-to-date", channel: "beta" });

    const stable = await checkAiuoHostUpdate({ currentVersion: "0.25.1", arch: "x64", fetchFn });
    expect(stable).toMatchObject({ status: "available", channel: "stable", availableVersion: "0.26.0" });

    const missingArch = await checkAiuoHostUpdate({ currentVersion: "0.26.0-beta.7", arch: "arm64", fetchFn });
    expect(missingArch).toMatchObject({ status: "up-to-date" });
  });

  it("exposes RACP update/getState, update/check, and persists update/dismiss across restarts", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "aiuo-host-update-"));
    dirs.push(dataDir);
    let changes = 0;
    const fetchFn: FetchLike = async () =>
      jsonResponse([
        {
          tag_name: "v0.26.0-beta.8",
          draft: false,
          prerelease: true,
          html_url: "https://github.com/vastsa/PI-Desktop/releases/tag/v0.26.0-beta.8",
          assets: [
            { name: "aiuo-host-0.26.0-beta.8-linux-x64.tar.gz" },
            { name: "aiuo-host-0.26.0-beta.8-linux-arm64.tar.gz" },
          ],
        },
      ]);

    const ops = createAiuoHostUpdateOperations({
      currentVersion: "0.26.0-beta.7",
      dataDir,
      changed: () => { changes += 1; },
      fetchFn,
    });
    expect(await ops["update/getState"]()).toMatchObject({
      mode: "manual",
      status: "idle",
      currentVersion: "0.26.0-beta.7",
      channel: "beta",
    });

    const checked = await ops["update/check"]();
    expect(checked).toMatchObject({
      status: "available",
      availableVersion: "0.26.0-beta.8",
      manual: true,
    });
    expect(checked.dismissed).toBeUndefined();
    expect(changes).toBeGreaterThanOrEqual(2);

    expect(await ops["update/dismiss"]()).toEqual({ ok: true });
    expect((await ops["update/getState"]()).dismissed).toBe(true);

    const restarted = createAiuoHostUpdateOperations({
      currentVersion: "0.26.0-beta.7",
      dataDir,
      fetchFn,
    });
    expect((await restarted["update/check"]()).dismissed).toBe(true);
  });
});
