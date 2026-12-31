const electron = require("electron");

if (process.type === "renderer") {
  const { contextBridge, ipcRenderer } = electron;
  contextBridge.exposeInMainWorld("piDesktop", {
    platform: "win32",
    locale: "zh-CN",
    invoke: (channel, request) => ipcRenderer.invoke("fixture", channel, request),
    on: () => () => {},
  });
} else {
  const { app, BrowserWindow, ipcMain, nativeImage } = electron;
  const assert = require("node:assert/strict");
  const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
  const { join } = require("node:path");
  const root = join(__dirname, "..");
  const cache = join(root, ".cache", "launcher-e2e");
  mkdirSync(cache, { recursive: true });
  const scratch = mkdtempSync(join(cache, "run-"));
  app.setPath("userData", scratch);
  const names = ["远程桌面连接", "记事本", "计算器", "画图", "截图工具", "任务管理器", "终端", "日历", "照片", "邮件"];
  const apps = names.map((name, index) => ({
    kind: "app", source: "start-menu", id: `app:${index}`, name,
    ...(index === 0 ? { executableName: "mstsc", searchNames: ["Remote Desktop Connection"] } : {}),
  }));
  const opened = [];
  const requests = new Set();
  const timer = setTimeout(() => { console.error("Launcher probe timed out"); app.exit(1); }, 30000);
  app.whenReady().then(async () => {
    const icon = nativeImage.createFromPath(join(root, "apps/desktop/build/icon.png")).resize({ width: 96 }).toDataURL();
    ipcMain.handle("fixture", (_event, channel, request) => {
      let data = {};
      if (channel.endsWith("/catalog")) data = { plugins: [], apps, appsScanning: false };
      if (channel.endsWith("/contentHeight")) win.setContentSize(900, Math.ceil(request.height));
      if (channel.endsWith("/settings/get")) data = { theme: "light", language: "zh-CN" };
      if (channel.endsWith("/icon")) { requests.add(request.appId); data = icon; }
      if (channel.endsWith("/openApp")) opened.push(request.appId);
      return { ok: true, data };
    });
    const win = new BrowserWindow({
      show: false, width: 900, height: 500, useContentSize: true, frame: false,
      backgroundColor: "#00000000", transparent: true,
      webPreferences: { preload: __filename, sandbox: true, contextIsolation: true, backgroundThrottling: false },
    });
    const page = win.webContents;
    const evaluate = (code) => page.executeJavaScript(code);
    const wait = (condition) => evaluate(`new Promise(resolve => {
      const check = () => { if (${condition}) resolve(true); else requestAnimationFrame(check); };
      check();
    })`);
    const search = async (query) => {
      await evaluate(`{
        const input = document.querySelector('input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input, ${JSON.stringify(query)});
        input.dispatchEvent(new Event('input',{bubbles:true}));
      }`);
      await wait(`document.querySelector('input').value === ${JSON.stringify(query)} && document.querySelectorAll('[role=option]').length === 1 && document.querySelector('[role=option]').textContent.includes('远程桌面连接')`);
    };
    await win.loadFile(join(root, "apps/desktop/out/renderer/index.html"), { query: { surface: "plugin-launcher", material: "acrylic" } });
    await wait("document.querySelector('input')");
    await evaluate(`localStorage.setItem('pi.desktop.launcher.state', JSON.stringify({
      recents:['app:1','app:0'], pins:Array.from({length:9},(_,index)=>'app:'+index)
    }));window.dispatchEvent(new Event('storage'))`);
    await wait("document.querySelectorAll('.plugin-launcher-pin-group [role=option]').length === 8 && document.querySelectorAll('img').length === 10 && document.querySelector('img')?.naturalWidth === 96");
    assert.equal(requests.has("app:8"), false);
    const layout = await evaluate(`(()=>{
      const tile = document.querySelector('img');
      const surface = getComputedStyle(document.querySelector('.plugin-launcher-surface'));
      return { size: tile.offsetWidth, color: surface.backgroundColor, columns: getComputedStyle(document.querySelector('.plugin-launcher-grid')).gridTemplateColumns.split(' ').length };
    })()`);
    assert.equal(layout.size, 40);
    assert.equal(layout.columns, 8);
    assert.match(layout.color, /0\.72/);
    writeFileSync(join(scratch, "launcher.png"), (await page.capturePage()).toPNG());
    await evaluate(`document.querySelector('.plugin-launcher-pin-group .plugin-launcher-group-action').click()`);
    await wait("document.querySelectorAll('.plugin-launcher-pin-group img').length === 9");
    await evaluate(`{
      const tiles = document.querySelectorAll('.plugin-launcher-pin-group [role=option]');
      const transfer = new DataTransfer();
      for(const [type,index] of [['dragstart',8],['dragover',0],['drop',0],['dragend',8]]) {
        tiles[index].dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:transfer}));
      }
    }`);
    await wait(`document.querySelector('.plugin-launcher-pin-group [role=option]').textContent.includes('照片')`);
    for (const term of ["远程", "yuancheng", "yczm", "rdc", "mstsc.exe"]) await search(term);
    await evaluate(`document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
    await wait(`JSON.parse(localStorage.getItem('pi.desktop.launcher.state')).recents[0] === 'app:0' && document.querySelector('[role=option]').disabled`);
    assert.deepEqual(opened, ["app:0"]);
    assert.equal(await evaluate(`JSON.parse(localStorage.getItem('pi.desktop.launcher.state')).pins[0]`), "app:8");
    console.log("Launcher journey passed:", layout, scratch);
    clearTimeout(timer);
    app.exit(0);
  }).catch((error) => { console.error(error); app.exit(1); });
}
