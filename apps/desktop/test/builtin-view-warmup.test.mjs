import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { prewarmBuiltinViews } = await import('../electron/main/builtin-view-warmup.ts');
const root = fileURLToPath(new URL('../resources/plugins/', import.meta.url));
const id = 'pi.file-manager', browser = 'pi.browser';
const installed = (id, view, entry) => ({ ready:true, permissions:new Set(['ui.view', 'fs.read']), path:join(root,id), manifest:{ id, contributes:{views:[{id:view,entry}]} } });
test('startup only prewarms loaded, authorized built-in entries without navigation or session data', () => {
  const files = installed(id,'manager','views/index.html');
  const plugins = new Map([[id,files],[browser,installed(browser,'browser','views/browser.html')],['other',files]]);
  const warm = (allowed = () => true) => { const requests=[]; prewarmBuiltinViews({getLoaded:id=>plugins.get(id)}, {prewarm:r=>requests.push(r)},allowed,{updaterLocale:'de',pluginPanelTheme:'dark'},root); return requests; };
  assert.deepEqual(warm().map(r=>r.pluginId),[id,browser]);
  for(const r of warm()) {assert.equal(r.locale,'de'); for(const k of ['location','sessionId','selection']) assert.equal(k in r,false);}
  for(const patch of [{ready:false},{disposing:true},{development:true},{permissions:new Set(['fs.read'])},{path:join(root,'copy')},{manifest:{id,contributes:{views:[]}}}]) {
    plugins.set(id,{...files,...patch}); assert.deepEqual(warm().map(r=>r.pluginId),[browser]);
  }
  plugins.set(id,files); assert.deepEqual(warm(x=>x!==id).map(r=>r.pluginId),[browser]);
  plugins.delete(id); assert.deepEqual(warm().map(r=>r.pluginId),[browser]);
});
