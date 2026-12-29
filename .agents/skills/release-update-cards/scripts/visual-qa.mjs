#!/usr/bin/env node
// Node 22+, local Chromium. Own the browser; never attach to a desktop/profile.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,existsSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const [file,out]=process.argv.slice(2);if(!file||!out||!existsSync(file))throw new Error('usage: node visual-qa.mjs cards-review.html output-dir');
const candidates=[process.env.CHROME_BIN,process.env.PROGRAMFILES&&path.join(process.env.PROGRAMFILES,'Google/Chrome/Application/chrome.exe'),'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome'];
const bin=candidates.find(p=>p&&existsSync(p));if(!bin)throw new Error('Set CHROME_BIN to a local Chromium executable');
mkdirSync(out,{recursive:true});const profile=mkdtempSync(path.join(process.env.PI_SCRATCH_DIR??tmpdir(),'review-chrome-'));
const child=spawn(bin,['--headless=new','--remote-debugging-port=0','--user-data-dir='+profile,'--disable-background-networking','--disable-component-update','--no-first-run','--no-default-browser-check','--window-size=1080,860','about:blank'],{stdio:['ignore','ignore','pipe']});
const closed=once(child,'exit');const errors=[],findings=[],runs=[];let ws,seq=0;const calls=new Map();
function cmd(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;calls.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}))})}
async function js(expression){const res=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(res.exceptionDetails)throw new Error(res.exceptionDetails.exception?.description??res.exceptionDetails.text);return res.result.value}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(expression,ms=15000){const end=Date.now()+ms;while(Date.now()<end){if(errors.length)throw new Error(errors.at(-1));const value=await js('Boolean('+expression+')');if(value)return value;await delay(35)}throw new Error('Timeout: '+expression)}
const stage="document.querySelector('.review-performance')";
const btn=s=>js('document.querySelector('+JSON.stringify(s)+').click()');
const at=()=>js(stage+'?.dataset.card');
const screenshot=async name=>{const {data}=await cmd('Page.captureScreenshot',{format:'jpeg',quality:76});writeFileSync(path.join(out,name+'.jpg'),Buffer.from(data,'base64'))};
try {
 const endpoint=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Chrome launch timeout')),15000);let log='';child.stderr.on('data',s=>{log=(log+s).slice(-4096);const m=log.match(/DevTools listening on (ws:.+)/);if(m){clearTimeout(timer);resolve(m[1])}});child.once('error',reject);child.once('exit',()=>{clearTimeout(timer);reject(new Error('Chrome exited'))})});
 const port=new URL(endpoint).port;const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 ws=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);await once(ws,'open');
 ws.addEventListener('message',({data})=>{const m=JSON.parse(data);if(m.id){const p=calls.get(m.id);calls.delete(m.id);if(m.error)p.reject(new Error(m.error.message));else p.resolve(m.result)}else if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description??m.params.exceptionDetails.text)});
 ws.addEventListener('close',()=>{for(const p of calls.values())p.reject(new Error('Browser disconnected'));calls.clear()});
 for(const domain of ['Page','Runtime','Network'])await cmd(domain+'.enable');await cmd('Network.setBlockedURLs',{urls:['http://*','https://*','ws://*','wss://*']});
 await cmd('Emulation.setDeviceMetricsOverride',{width:1080,height:860,deviceScaleFactor:1,mobile:false});
 await cmd('Page.addScriptToEvaluateOnNewDocument',{source:"window.trace=[];window.addEventListener('review:progress',e=>{const {card,lang,phase,beat,at,message}=e.detail;window.trace.push({card,lang,phase,beat,at,message,text:document.querySelector('.update-card-stage')?.innerText?.slice(0,700)})});"});
 const url=pathToFileURL(path.resolve(file)).href;
 for(const reduce of [false,true]) {
  await cmd('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:reduce?'reduce':'no-preference'}]});
  await cmd('Page.navigate',{url});await until(stage);const count=await js("document.querySelectorAll('.update-card-segment').length");
  for(const lang of ['zh-CN','en']){
   await cmd('Emulation.setDeviceMetricsOverride',{width:lang==='en'?520:1080,height:lang==='en'?760:860,deviceScaleFactor:1,mobile:false});
   if(lang==='en'){await btn('[data-act=theme]');await btn('[data-act=lang]');await until(stage+"?.dataset.lang==='en'");for(let i=count-1;i>0;i--)await btn('.update-card-nav-btn:first-child')}
   for(let i=0;i<count;i++){
    const id=await at();console.log(lang,reduce?'reduced':'full',id);const name=[lang,reduce?'reduced':'full',String(i+1).padStart(2,'0')].join('-');
    // Capture the entire real-time performance, not merely its JSON or first frame.
    let lastBeat,deadline=Date.now()+180000;
    for(;;){if(errors.length)throw new Error(errors.at(-1));const info=await js('({...'+stage+'.dataset,msg:document.querySelector(".review-status")?.textContent})');
     if(info.phase==='error'){findings.push([id,lang,reduce?'reduced':'full',info.beat,info.msg].join(': '));console.error(findings.at(-1));break;}
     if(['done','static','reduced'].includes(info.phase))break;
     if(!reduce && info.phase==='hold' && info.beat && info.beat!==lastBeat){await screenshot(name+'-'+info.beat.replace(/[^a-zA-Z0-9_-]/g,'_'));lastBeat=info.beat}
     if(Date.now()>deadline)throw new Error('Scene did not finish: '+id);await delay(90);
    }
    await screenshot(name+'-end');const trace=await js('window.trace.splice(0)');runs.push({id,lang,reduce,viewport:await js('({width:innerWidth,height:innerHeight,theme:document.documentElement.dataset.theme})'),trace});
    if(i+1<count){await btn('.update-card-nav-btn:last-child');await until(stage+'.dataset.card!=='+JSON.stringify(id))}
   }
  }
 }
 if(findings.length)throw new Error(findings.join('\n'));
 // Interrupt a running performance twice. Old callbacks must not report after switching.
 await cmd('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
 await cmd('Page.navigate',{url});await until(stage);const count=await js("document.querySelectorAll('.update-card-segment').length");
 for(let i=0;i<count;i++){
   const original=await at();await until(stage+".dataset.phase!=='mount'");
   const phase=await js(stage+'.dataset.phase');if(phase!=='static'){
    await js('window.trace=[]');await btn('[data-act=replay]');await until('window.trace.some(e=>e.phase==="enter")');
    const first=await js('window.trace.find(e=>e.phase==="enter").beat');
    if(original!==await at()||!first)throw new Error('Replay did not restart current card');
    if(i+1<count){await btn('.update-card-nav-btn:last-child');await until(stage+'.dataset.card!=='+JSON.stringify(original));await js('window.trace=[]');await until(stage+".dataset.phase!=='mount'");await delay(250);if(await js('window.trace.some(e=>e.card==='+JSON.stringify(original)+')'))throw new Error('Stale playback after navigation')}
    break;
   }if(i+1<count)await btn('.update-card-nav-btn:last-child');
 }
 if(runs.some(run=>!run.trace.some(e=>e.card===run.id&&e.lang===run.lang&&['static','done','reduced'].includes(e.phase))))throw new Error('Missing terminal frame in trace');
 // A typing scene is the highest-risk interruption: restart after a visible prefix,
 // then navigate away while the replacement run is still typing.
 const typedRun=runs.find(r=>!r.reduce && r.lang==='zh-CN' && r.trace.some(e=>e.phase==='typed'));
 if(typedRun){
   await cmd('Page.navigate',{url});await until(stage);
   const pos=runs.filter(r=>!r.reduce&&r.lang==='zh-CN').indexOf(typedRun);
   for(let i=0;i<pos;i++)await btn('.update-card-nav-btn:last-child');
   const typed=typedRun.trace.find(e=>e.phase==='typed');
   const prefix='('+stage+'.dataset.beat==='+JSON.stringify(typed.beat)+' && '+stage+'.dataset.phase==="enter" && (document.querySelector(".update-card-stage [contenteditable=true]")?.textContent?.length ?? 0)>1)';
   // Some scene types render streamed Markdown, not a contenteditable. The
   // recorded enter/typed events still prove they actually completed above.
   if(await js('Boolean(document.querySelector(".update-card-stage [contenteditable=true]"))')){
     await until(prefix);await js('window.trace=[]');await btn('[data-act=replay]');
     await until('window.trace.some(e=>e.phase==="enter")');
     if(await js('document.querySelector(".update-card-stage [contenteditable=true]").textContent.length'))throw new Error('Old input survived replay');
     await until(prefix);
     if(count>1){await btn(pos+1<count?'.update-card-nav-btn:last-child':'.update-card-nav-btn:first-child');await until(stage+'.dataset.card!=='+JSON.stringify(typedRun.id));await js('window.trace=[]');
       const enter=typedRun.trace.find(e=>e.phase==='enter'&&e.beat===typed.beat);
       await delay(typed.at-enter.at+100);if(await js('window.trace.some(e=>e.card==='+JSON.stringify(typedRun.id)+')'))throw new Error('Old typing beat survived card switch');
     }
   }
 }
 console.log('Browser QA: '+runs.length+' complete card/locale/motion runs');
}catch(e){errors.push(e.message);process.exitCode=1;console.error(e.message)}finally{
 writeFileSync(path.join(out,'qa.json'),JSON.stringify({passed:!errors.length,errors,runs},null,2));ws?.close();child.kill();await closed.catch(()=>{});rmSync(profile,{recursive:true,force:true,maxRetries:15,retryDelay:150});
}
