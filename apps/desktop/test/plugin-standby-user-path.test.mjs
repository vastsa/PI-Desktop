import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { build } from 'esbuild';
import { repositoryRoot, resolveElectronBinary } from '../../../scripts/e2e/boot.mjs';

test('real sandbox: standby is inert; first open, drafts, unload and a late load respect visibility', {skip:process.platform==='linux'&&!process.env.DISPLAY}, async()=>{
  const root=repositoryRoot(),app=join(root,'apps/desktop'),temp=await mkdtemp(join(process.env.PI_SCRATCH_DIR||tmpdir(),'standby-'));
  try {
    const opts={bundle:true,platform:'node',external:['electron'],logLevel:'silent'};
    await mkdir(join(temp,'main'),{recursive:true}); await mkdir(join(temp,'preload'),{recursive:true});
    await build({...opts,entryPoints:[join(app,'test/fixtures/plugin-standby-electron.mjs')],outfile:join(temp,'main/run.mjs'),format:'esm'});
    await build({...opts,entryPoints:[join(app,'electron/preload/plugin-panel.ts')],outfile:join(temp,'preload/plugin-panel.js'),format:'cjs'});
    await writeFile(join(temp,'package.json'),JSON.stringify({name:'standby-probe',main:'main/run.mjs'}));
    await writeFile(join(temp,'view.html'),`<!doctype html><meta charset="utf-8"><textarea></textarea><script>
      window.leaked=false; window.deliveries=[]; pluginBridge.on('session:changed',()=>window.leaked=true);
      let first,second;window.firstLocation=new Promise(r=>first=r);window.secondLocation=new Promise(r=>second=r);
      window.ready=pluginBridge.invoke('bootstrap').then(()=>{
        const receive=v=>{window.deliveries.push(v);if(v.path==='notes/a.md')first(v.path);else second(v.path)};
        const unsubscribe=pluginBridge.on('view:open',receive);
        if(window.cancelFirstOpen)unsubscribe();
        const query=new URLSearchParams(location.search),path=query.get('piViewOpen');
        if(path)receive({path,requestId:query.get('piViewOpenRequestId')});
      });
    </script>`);
    const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
    const {stdout} = await promisify(execFile)(env.PI_TEST_ELECTRON||resolveElectronBinary(root).electronBinary,['.',`--user-data-dir=${join(temp,'profile')}`],{cwd:temp,env,timeout:25000}).catch(error => { throw new Error([error.message,error.stdout,error.stderr].filter(Boolean).join('\n')); });
    assert.match(stdout,/PASS BUILTIN STANDBY/);
  } finally {await rm(temp,{recursive:true,force:true,maxRetries:5});}
});
