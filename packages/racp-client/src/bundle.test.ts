import { build } from "esbuild";
import { expect, it } from "vitest";

it("bundles for browsers and React Native without Node or ws", async () => {
  const result = await build({
    entryPoints: [new URL("./index.ts", import.meta.url).pathname],
    bundle: true, write: false, metafile: true, minify: true, format: "esm", platform: "browser", logLevel: "silent",
  });
  const inputs = Object.keys(result.metafile.inputs);
  expect(inputs.filter((path) => /node_modules\/(?:\.pnpm\/)?ws[@/]|agent-host|host-runtime/.test(path))).toEqual([]);
  const { text } = result.outputFiles[0]!;
  expect(text).not.toMatch(/\bnode:|\bBuffer\b|\bprocess\./);
  expect(text).not.toMatch(/\brequire\(/);
});
