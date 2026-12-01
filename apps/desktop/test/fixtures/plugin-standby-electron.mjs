import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, webContents } from 'electron';
import { PluginViewHost } from '../../electron/main/plugin-view-host';

async function within(stage, promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(`Timed out: ${stage}`)), 6000);
    })]);
  } finally { clearTimeout(timer); }
}

async function run() {
  const window = new BrowserWindow({ show: false });
  const host = new PluginViewHost();
  host.setWindow(window);
  const initialChildren = window.contentView.children.length;
  const htmlPath = fileURLToPath(new URL('../view.html', import.meta.url));
  const req = { pluginId: 'pi.file-manager', viewId: 'manager', htmlPath, locale: 'en', theme: 'dark', composerFileLines: true };
  const calls = [];
  ipcMain.handle('pi-plugin-panel-invoke', (e, channel) => {
    assert.equal(host.pluginIdForSender(e.sender.id), req.pluginId);
    calls.push(channel);
    return 'fixture';
  });
  const pageForView = () => webContents.getAllWebContents().find(w => w !== window.webContents && !w.isDestroyed());
  const visible = value => host.setVisible(req.pluginId, req.viewId, value);
  try {
    host.prewarm(req);
    const page = pageForView(), sender = page.id;
    await within('standby document load', once(page, 'did-finish-load'));
    assert.match(page.getURL(), /piViewStandby/);
    assert.equal(host.pluginIdForSender(sender), null);
    visible(true);
    host.broadcast('session:changed', { sessionId: 'never-send' });
    assert.equal(window.contentView.children.length, initialChildren);
    assert.equal(await page.executeJavaScript('window.leaked'), false);
    assert.deepEqual(calls, []);

    host.open({ ...req, location: 'notes/a.md' }); visible(true);
    assert.equal(pageForView(), page);
    assert.equal(await within('first location after deferred bootstrap', page.executeJavaScript('window.firstLocation')), 'notes/a.md');
    assert.deepEqual(calls, ['bootstrap']);
    assert.equal(window.contentView.children.length, initialChildren + 1);
    await page.executeJavaScript('document.querySelector("textarea").value="unsaved"');
    visible(false); host.prewarm(req); host.open({ ...req, location: 'notes/b.md' }); visible(true);
    assert.equal(await within('next location', page.executeJavaScript('window.secondLocation')), 'notes/b.md');
    assert.equal(await page.executeJavaScript('document.querySelector("textarea").value'), 'unsaved');

    const gone = once(page, 'destroyed'); host.closePlugin(req.pluginId);
    await within('unload', gone);
    assert.equal(host.pluginIdForSender(sender), null);
    host.open(req);
    const cold = pageForView(), loaded = once(cold, 'did-finish-load');
    visible(true); assert.equal(window.contentView.children.length, initialChildren);
    visible(false); await within('cold document load', loaded);
    assert.equal(window.contentView.children.length, initialChildren);
    visible(true); assert.equal(window.contentView.children.length, initialChildren + 1);
  } finally { await host.dispose(); window.destroy(); }
}

// Electron cannot become ready until its ESM entry returns to the event loop.
within('Electron readiness', app.whenReady()).then(run).then(() => {
  console.log('PASS BUILTIN STANDBY'); app.exit(0);
}, error => { console.error(error.stack || error); app.exit(1); });
