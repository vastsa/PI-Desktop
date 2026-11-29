import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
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
      alias:{'@pi-desktop/shared':join(root,'packages/shared/src/index.ts')},
      loader:{'.png':'dataurl','.gif':'dataurl','.svg':'dataurl','.woff':'file','.woff2':'file','.ttf':'file'},
      nodePaths:[join(app,'node_modules')],
    });
    const styles = await Promise.all(['tokens','base','chat-shell','ui-kit','messages','prose','work-panel','overlays'].map(s=>readFile(join(app,'src/styles',s+'.css'),'utf8')));
    await writeFile(join(temp,'shell.css'),styles.join('\n')+`
      .demo-window,.demo-dock { display:flex; flex-direction:column; min-height:0; height:100%; }
      .demo-bar,.demo-dock>header {display:flex; align-items:center; gap:12px; padding:12px 16px; background:var(--ds-bg-secondary); }
      .demo-bar span {font-size:var(--text-sm); color:var(--ds-text-muted)} .demo-bar button,.demo-dock header button {margin-left:auto; color:var(--ds-text-secondary);}
      .demo-workspace {display:flex; flex:1; min-height:0;} .demo-dock {flex:0 0 360px; min-width:0; background:var(--ds-bg-secondary)}
    `);
    await writeFile(join(temp,'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"><link rel="stylesheet" href="shell.css"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`);
    await writeFile(join(temp,'package.json'), JSON.stringify({ name:'session-context-fixture', version:'1.0.0', main:'main.cjs' }));
    await writeFile(join(temp,'main.cjs'),`
      const {app,BrowserWindow}=require('electron'),{join}=require('node:path'),{writeFileSync}=require('node:fs');
      app.disableHardwareAcceleration();app.setPath('userData',join(__dirname,'profile'));
      app.whenReady().then(async()=>{const w=new BrowserWindow({show:false,width:1160,height:720,useContentSize:true,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false}});
        const c=w.webContents;c.on('console-message',e=>{if(e.level==='error')console.error(e.message)});
        await w.loadFile(join(__dirname,'index.html'));
        c.debugger.attach();await c.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
        w.showInactive();
        await c.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
        const key=async (key,code,number)=>{for(const type of ['keyDown','keyUp'])await c.debugger.sendCommand('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:number,...(type==='keyDown' && key==='Enter' ? {text:String.fromCharCode(13)} : {})});};
        for(const [phase,name] of [['begin','before'],['wide','wide'],['navigate',null],['opened','compact'],['compact',null]]){
          if(phase==='opened')await key('Enter','Enter',13);
          if(phase==='compact'){
            await key('Tab','Tab',9);
            const ring=await c.executeJavaScript("document.activeElement?.matches('.session-context-surface button:focus-visible') && getComputedStyle(document.activeElement).outlineStyle !== 'none'");
            if(!ring)throw Error('Keyboard focus in popover must be visible');
          }
          await c.executeJavaScript('window.contextProbe.'+phase+'()');
          if(name && process.env.PI_CONTEXT_SCREENSHOTS==='1' && process.env.PI_SCRATCH_DIR){
            await c.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            const image=await c.debugger.sendCommand('Page.captureScreenshot',{format:'png',fromSurface:true});
            writeFileSync(join(process.env.PI_SCRATCH_DIR,'session-context-'+name+'.png'),Buffer.from(image.data,'base64'));
          }
        }
        console.log('PASS SESSION CONTEXT');w.destroy();app.exit(0);
      }).catch(e=>{console.error(e.stack||e);app.exit(1)});`);
    const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
    const binary=env.PI_TEST_ELECTRON || resolveElectronBinary(root).electronBinary;
    const {stdout}=await promisify(execFile)(binary,['.',`--user-data-dir=${join(temp,'profile')}`],{cwd:temp,env,timeout:28000,maxBuffer:500000});
    assert.match(stdout,/PASS SESSION CONTEXT/);
    if(evidence) console.log(`Session context screenshots: ${process.env.PI_SCRATCH_DIR}`);
  } finally { await rm(temp,{recursive:true,force:true,maxRetries:5}); }
});
