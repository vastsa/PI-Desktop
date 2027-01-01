/**
 * Module hooks for importing main-process lifecycle TypeScript under
 * `node --test`: resolve bundler-style `.js`/extensionless stack imports and
 * map `electron` to a test stub, so the real lifecycle code runs without a
 * live Electron process.
 *
 * Register with:
 *   register(pathToFileURL(join(here, "helpers/electron-main-stub-hook.mjs")));
 */
import { resolve as resolveTypeScriptSibling } from "./ts-import-hooks.mjs";

const electronStub = new URL("./electron-main-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier === "electron") {
    return next(electronStub, { ...context, parentURL: undefined });
  }
  return resolveTypeScriptSibling(specifier, context, next);
}
