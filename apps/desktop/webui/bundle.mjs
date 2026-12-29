import { fileURLToPath } from "node:url";
import { build } from "vite";

const entry = fileURLToPath(new URL("./racp.ts", import.meta.url));

/** The WebUI's RACP client as one classic script defining `LanRacp`. */
export async function bundleLanWebUiClient() {
  const result = await build({
    configFile: false, logLevel: "error", define: { "process.env.NODE_ENV": '"production"' },
    build: { write: false, minify: "esbuild", target: "es2022", lib: { entry, formats: ["iife"], name: "LanRacp", fileName: "racp" } },
  });
  const [{ output }] = [result].flat();
  return output[0].code;
}
