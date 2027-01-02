import assert from "node:assert/strict";
import { register } from "node:module";
import i18n from "i18next";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { catalogs } = await import("@pi-desktop/i18n");
const { applyAppLanguage } = await import("../src/lib/renderer-language.ts");
const { loadRendererCatalog, loadRendererResources } = await import("../src/lib/renderer-catalogs.ts");

test("renderer locale resources load English fallback and the selected catalog", async () => {
  const resources = await loadRendererResources("zh-CN");

  assert.equal(
    resources.en.translation["app.starting"],
    catalogs.en.app.starting,
  );
  assert.equal(
    resources["zh-CN"].translation["app.starting"],
    catalogs["zh-CN"].app.starting,
  );
  for (const [locale, resource] of Object.entries(resources)) {
    assert.ok(resource.lan && resource.remote, `missing namespaces for ${locale}`);
    assert.deepEqual(resource.lan, catalogs[locale].lan);
    assert.deepEqual(resource.remote, catalogs[locale].remote);
    assert.equal(resource.translation["lan.title"], undefined);
    assert.equal(resource.translation["remote.projectFolder"], undefined);
  }
  assert.deepEqual(await loadRendererCatalog("zh-CN"), catalogs["zh-CN"]);
});

test("changing the renderer language loads its catalog before switching", async (t) => {
  const previousDocument = globalThis.document;
  globalThis.document = { documentElement: { lang: "en" } };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  await i18n.init({
    lng: "en",
    fallbackLng: "en",
    resources: await loadRendererResources("en"),
    interpolation: { escapeValue: false },
  });

  for (const [locale, catalog] of Object.entries(catalogs)) {
    await applyAppLanguage(locale);
    assert.equal(i18n.language, locale);
    assert.equal(globalThis.document.documentElement.lang, locale);
    assert.equal(i18n.t("app.starting"), catalog.app.starting);
    assert.equal(i18n.t("lan:web.back", { returnDetails: true }).usedLng, locale);
    assert.equal(i18n.t("remote:projectFolder", { returnDetails: true }).usedLng, locale);
    assert.equal(i18n.t("remote:projectFolder"), catalog.remote.projectFolder);
    assert.equal(i18n.t("lan:web.back"), catalog.lan.web.back);
    assert.equal(i18n.t("lan:errors.INVALID_PORT"), catalog.lan.errors.INVALID_PORT);
    assert.equal(i18n.t("lan:statusOn", { count: 1 }), catalog.lan.statusOn_one.replace("{{count}}", "1"));
    assert.equal(i18n.t("lan:statusOn", { count: 2 }), catalog.lan.statusOn_other.replace("{{count}}", "2"));
    assert.equal(i18n.t("remote:openFolder", { name: "src" }), catalog.remote.openFolder.replace("{{name}}", "src"));
  }
});
