import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { compile } from 'tailwindcss';
import { repositoryRoot, resolveElectronBinary } from '../../../scripts/e2e/boot.mjs';

// Starts a standalone Chromium renderer with an isolated profile and demo IPC.
// Optional evidence stays in PI_SCRATCH_DIR, never in the repository.
test('session context: native and contributed navigation, layout, focus and session ownership', {
  skip: process.platform === 'linux' && !process.env.DISPLAY,
}, async () => {
  const root = repositoryRoot(), app = join(root,'apps/desktop');
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(),'session-context-ui-'));
  const evidence = !!process.env.PI_SCRATCH_DIR && process.env.PI_CONTEXT_SCREENSHOTS === '1';
  try {
    await build({ entryPoints:[join(app,'test/helpers/session-context-renderer.tsx')],outfile:join(temp,'renderer.js'),bundle:true,
      platform:'browser',format:'esm',jsx:'automatic',minify:true,
      define:{'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},
      // The profiling client runs the header Profiler that counts its commits.
      alias:{'@pi-desktop/shared':join(root,'packages/shared/src/index.ts'),'react-dom/client':'react-dom/profiling'},
      plugins:[{ name:'url-assets', setup(b) {
        b.onResolve({filter:/\?url$/}, args=>({path:join(args.resolveDir,args.path.slice(0,-4)),namespace:'url-asset'}));
        b.onLoad({filter:/.*/,namespace:'url-asset'}, async args=>({contents:await readFile(args.path),loader:'file'}));
      } }],
      loader:{'.png':'dataurl','.gif':'dataurl','.svg':'dataurl','.woff':'file','.woff2':'file','.ttf':'file'},
      nodePaths:[join(app,'node_modules')],
    });
    const styles = await Promise.all(['tokens','base','chrome','chat-shell','composer','ui-kit','messages','prose','work-panel','overlays'].map(s=>readFile(join(app,'src/styles',s+'.css'),'utf8')));
    const shell = await compile(styles.join('\n') + '\n@tailwind utilities;');
    await writeFile(join(temp,'shell.css'),shell.build(['sr-only'])+`
      .demo-workspace {display:flex;height:100%}
      .demo-dock {display:flex;flex-direction:column;min-height:0;flex:0 0 360px;min-width:0;background:var(--ds-bg-secondary)}
    `);
    await writeFile(join(temp,'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"><link rel="stylesheet" href="shell.css"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`);
    await writeFile(join(temp,'package.json'), JSON.stringify({ name:'session-context-fixture', version:'1.0.0', main:'main.cjs' }));
    await writeFile(join(temp,'main.cjs'), `
      const { app, BrowserWindow } = require('electron');
      const { join } = require('node:path');
      const { writeFileSync } = require('node:fs');
      app.disableHardwareAcceleration();
      app.setPath('userData', join(__dirname, 'profile'));
      let phase = 'Electron readiness';
      const deadline = setTimeout(() => { console.error('Timed out: ' + phase); app.exit(1); }, 150_000);
      app.whenReady().then(async () => {
        const window = new BrowserWindow({ show: false, width: 1480, height: 720, useContentSize: true,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
        const contents = window.webContents;
        contents.on('console-message', event => console.log('[renderer:' + event.level + '] ' + event.message));
        await window.loadFile(join(__dirname, 'index.html'));
        contents.debugger.attach();
        await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        contents.focus();
        await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        const key = async (name, code, number) => {
          for (const type of ['keyDown', 'keyUp']) await contents.debugger.sendCommand('Input.dispatchKeyEvent', {
            type, key: name, code, windowsVirtualKeyCode: number,
            ...(type === 'keyDown' && name === 'Enter' ? { text: String.fromCharCode(13) } : {}) });
        };
        for (const [name, screenshot] of [['begin', 'before'], ['wide', 'wide'], ['delegates', 'delegates'], ['streamingQuiet'], ['collaboration', 'collaboration'], ['contributions'],
          ['reviewAndDelegate'], ['narrowBaseline'], ['narrow', 'compact'], ['dismissal'], ['externalPanel'], ['widePanel'], ['ownership'], ['autoReveal'], ['switchClose'], ['maximizeSwitch'], ['composerSubmit'], ['goalDock', 'goal-dock']]) {
          phase = name;
          if (name === 'narrowBaseline') window.setContentSize(720, 560);
          if (name === 'widePanel') window.setContentSize(1480, 720);
          if (name === 'wide' || name === 'narrow') await key('Enter', 'Enter', 13);
          if (name === 'dismissal') await key('Tab', 'Tab', 9);
          console.log('PHASE ' + name);
          try { await contents.executeJavaScript('window.contextProbe.' + name + '()'); }
          catch (error) { throw new Error(name + ': ' + error.message); }
          console.log('PASS_PHASE ' + name);
          if (screenshot && process.env.PI_CONTEXT_SCREENSHOTS === '1' && process.env.PI_SCRATCH_DIR) {
            await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            const image = await contents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true });
            writeFileSync(join(process.env.PI_SCRATCH_DIR, 'session-context-' + screenshot + '.png'), Buffer.from(image.data, 'base64'));
          }
        }
        clearTimeout(deadline);
        console.log('PASS SESSION CONTEXT');
        window.destroy();
        app.exit(0);
      }).catch(error => { console.error(error.stack || error); app.exit(1); });
    `);
    const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
    const binary=env.PI_TEST_ELECTRON || resolveElectronBinary(root).electronBinary;
    const {stdout}=await promisify(execFile)(binary,['.',`--user-data-dir=${join(temp,'profile')}`],{cwd:temp,env,timeout:170_000,maxBuffer:500000})
      .catch(error=>{ throw new Error([error.message,error.stdout,error.stderr].filter(Boolean).join('\n')); });
    assert.match(stdout,/PASS SESSION CONTEXT/);
    if(evidence) console.log(`Session context screenshots: ${process.env.PI_SCRATCH_DIR}`);
  } finally { await rm(temp,{recursive:true,force:true,maxRetries:5}); }
});
