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
  let holdBootstrap = false;
  let bootstrapStarted = Promise.withResolvers();
  let bootstrap = Promise.withResolvers();
  ipcMain.handle('pi-plugin-panel-invoke', (e, channel) => {
    assert.equal(host.pluginIdForSender(e.sender.id), req.pluginId);
    calls.push(channel);
    if (holdBootstrap && channel === 'bootstrap') {
      bootstrapStarted.resolve();
      return bootstrap.promise;
    }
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

    host.open({ ...req, location: 'notes/a.md', requestId: 'warm-first', restoreOnly: true }); visible(true);
    assert.equal(pageForView(), page);
    assert.equal(await within('first location after deferred bootstrap', page.executeJavaScript('window.firstLocation')), 'notes/a.md');
    assert.deepEqual(calls, ['bootstrap']);
    assert.equal(window.contentView.children.length, initialChildren + 1);
    await page.executeJavaScript('document.querySelector("textarea").value="unsaved"');
    visible(false); host.prewarm(req); host.open({ ...req, location: 'notes/b.md' }); visible(true);
    assert.equal(await within('next location', page.executeJavaScript('window.secondLocation')), 'notes/b.md');
    assert.equal(await page.executeJavaScript('document.querySelector("textarea").value'), 'unsaved');
    let navigations = 0;
    const navigated = () => { navigations++; };
    page.on('did-start-loading', navigated);
    const count = () => page.executeJavaScript('window.deliveries.length');
    const before = await count();
    host.open({ ...req, location: 'notes/b.md', requestId: 'click-one' });
    assert.equal(await count(), before + 1, 'fresh same-path command must arrive');
    host.open({ ...req, location: 'notes/b.md', requestId: 'click-one' });
    assert.equal(await count(), before + 1, 'duplicate identity must not arrive twice');
    host.open({ ...req, location: 'notes/a.md', requestId: 'click-two' });
    host.open({ ...req, location: 'notes/b.md', requestId: 'click-one' });
    assert.equal(await count(), before + 2, 'interleaved duplicate must stay consumed');
    host.open({ ...req, location: 'notes/b.md', requestId: 'click-three' });
    host.open({ ...req, location: 'notes/a.md', requestId: 'retained-A', restoreOnly: true });
    assert.equal(await count(), before + 3, 'restoration cannot command a live page');
    assert.equal(await page.executeJavaScript('window.deliveries.at(-1).requestId'), 'click-three');
    assert.equal(await page.executeJavaScript('document.querySelector("textarea").value'), 'unsaved');
    for (let i = 0; i < 300; i++) host.open({ ...req, location: 'notes/b.md', requestId: `burst-${i}` });
    host.open({ ...req, location: 'notes/b.md', requestId: 'click-one' });
    assert.equal(await count(), before + 303, 'an old duplicate stays consumed throughout the page lifetime');
    assert.equal(navigations, 0, 'live commands must never reload the page');
    page.off('did-start-loading', navigated);

    const gone = once(page, 'destroyed'); host.closePlugin(req.pluginId);
    await within('unload', gone);
    assert.equal(host.pluginIdForSender(sender), null);
    host.open({ ...req, location: '计划 #?& 空格.md', requestId: 'restore-cold', restoreOnly: true });
    const cold = pageForView(), loaded = once(cold, 'did-finish-load');
    visible(true); assert.equal(window.contentView.children.length, initialChildren);
    visible(false); await within('cold document load', loaded);
    const coldUrl = new URL(cold.getURL());
    assert.equal(coldUrl.searchParams.get('piViewOpen'), '计划 #?& 空格.md');
    assert.equal(coldUrl.searchParams.get('piViewOpenRequestId'), 'restore-cold');
    assert.equal(window.contentView.children.length, initialChildren);
    visible(true); assert.equal(window.contentView.children.length, initialChildren + 1);
    await host.dispose();
    host.open({ ...req, location: 'old.md', requestId: 'cold-old' });
    host.open({ ...req, location: 'latest.md', requestId: 'cold-latest' });
    const racing = pageForView();
    await within('latest loading request', once(racing, 'did-finish-load'));
    const latestUrl = new URL(racing.getURL());
    assert.equal(latestUrl.searchParams.get('piViewOpen'), 'latest.md');
    assert.equal(latestUrl.searchParams.get('piViewOpenRequestId'), 'cold-latest');

    await host.dispose();
    holdBootstrap = true;
    host.open({ ...req, location: 'notes/original.md', requestId: 'original-url' });
    const initializing = pageForView();
    await within('ordinary document load', once(initializing, 'did-finish-load'));
    await within('ordinary view begins bootstrap', bootstrapStarted.promise);
    host.open({ ...req, location: 'notes/superseded.md', requestId: 'plan:superseded' });
    host.open({ ...req, location: 'notes/a.md', requestId: 'plan:during-bootstrap' });
    // A renderer may acknowledge the IPC before the guest has subscribed.
    // Restoring that tab must still leave its first command deliverable.
    host.open({ ...req, location: 'notes/a.md', requestId: 'plan:during-bootstrap', restoreOnly: true });
    assert.equal(await initializing.executeJavaScript('window.deliveries.length'), 0, 'the page processed the open before bootstrap was released');
    bootstrap.resolve('fixture');
    assert.equal(await within('plan arrives before first location subscription', initializing.executeJavaScript('window.firstLocation')), 'notes/a.md');
    assert.equal(await initializing.executeJavaScript('window.deliveries.length'), 2);
    assert.equal(await initializing.executeJavaScript('window.deliveries.at(-1).requestId'), 'plan:during-bootstrap', 'the retained URL must not replace the newer plan');

    await host.dispose();
    bootstrapStarted = Promise.withResolvers();
    bootstrap = Promise.withResolvers();
    host.open(req);
    const cancelled = pageForView();
    await within('cancelled view load', once(cancelled, 'did-finish-load'));
    await within('cancelled view begins bootstrap', bootstrapStarted.promise);
    host.open({ ...req, location: 'notes/a.md', requestId: 'cancel-before-replay' });
    await cancelled.executeJavaScript('window.cancelFirstOpen = true');
    bootstrap.resolve('fixture');
    await within('subscription cancelled', cancelled.executeJavaScript('window.ready'));
    assert.equal(await cancelled.executeJavaScript('window.deliveries.length'), 0);
  } finally { await host.dispose(); window.destroy(); }
}

// Electron cannot become ready until its ESM entry returns to the event loop.
within('Electron readiness', app.whenReady()).then(run).then(() => {
  console.log('PASS BUILTIN STANDBY'); app.exit(0);
}, error => { console.error(error.stack || error); app.exit(1); });
