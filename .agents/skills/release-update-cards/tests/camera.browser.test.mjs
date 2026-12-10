import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
const chrome=[process.env.CHROME_BIN,process.env.PROGRAMFILES&&join(process.env.PROGRAMFILES,'Google/Chrome/Application/chrome.exe'),'/usr/bin/chromium','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p=>p&&existsSync(p));
test('real DOM range is remeasured after wrapping; missing, malformed and clipped targets fail; teardown cancels pending work', {skip:!chrome&&'set CHROME_BIN to run the layout test'},()=>{
 const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR??tmpdir(),'review-layout-'));
 try {
 const source=readFileSync(new URL('../scripts/camera.mjs',import.meta.url),'utf8');
 const probe=async()=>{
  const stage=document.querySelector('section'),root=document.querySelector('article'),label=root.firstElementChild;
  const run=new AbortController(), wait=makeClock(run.signal),camera=createCamera(stage,root,run.signal,wait,e=>{throw e});
  const focus={select:'span',text:true,scale:1.6}, center=()=>{const r=document.createRange();r.selectNodeContents(label);const b=r.getBoundingClientRect(),s=stage.getBoundingClientRect();return {width:b.width,height:b.height,dx:Math.abs(b.left+b.width/2-s.left-s.width/2),dy:Math.abs(b.top+b.height/2-s.top-s.height/2)}};
  await camera.frame(focus,0);const first=center();label.textContent='先读完这一行，再看下面一行的完整结果。';await camera.frame(undefined,0);const second=center();
  label.style.height='4px';label.style.overflow='hidden';let clipped=false;try{await camera.frame(focus,0)}catch(e){clipped=e.message.includes('Cropped')}
  label.remove();let missing=false,syntax=false;try{await camera.frame(focus,0)}catch(e){missing=e.message.includes('Missing')}try{await camera.frame({select:'.oops['},0)}catch{syntax=true}
  const pending=wait(10000).then(()=>false,()=>true);run.abort();document.querySelector('output').textContent=JSON.stringify({first,second,missing,syntax,clipped,cancelled:await pending,clean:!root.style.transform&&!document.querySelector('.review-indicator')});
 };
 const file=join(dir,'probe.html');writeFileSync(file,'<meta charset="utf-8"><style>section{position:absolute;left:60px;top:25px;width:360px;height:200px;overflow:hidden}article{position:absolute;left:20px;top:36px;width:180px}span{display:block;width:130px;font:16px/22px sans-serif}</style><section><article><span>Hi</span></article></section><output></output><script type="module">'+source+';('+probe.toString()+')().catch(e=>document.querySelector("output").textContent=e.stack)</script>');
 const html=execFileSync(chrome,['--headless=new','--no-first-run','--disable-background-networking','--user-data-dir='+join(dir,'profile'),'--dump-dom',pathToFileURL(file).href],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','ignore']});
 const result=JSON.parse(html.match(new RegExp('<output>(.*?)</output>','s'))[1]);assert.ok(result.first.dx<1&&result.second.dx<1&&result.second.dy<1);assert.ok(result.second.height>result.first.height);for(const key of ['missing','syntax','clipped','cancelled','clean'])assert.equal(result[key],true,key);
 }finally{rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100})}
});
