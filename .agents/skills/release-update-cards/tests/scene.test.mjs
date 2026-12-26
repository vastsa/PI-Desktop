import test from 'node:test';
import assert from 'node:assert/strict';
import { validateScene, validateSpec } from '../scripts/validate.mjs';
import { plan, perform } from '../scripts/timeline.mjs';
const beat = {id:'input',label:'Input',enter:'Empty composer',exit:'Complete text visible',moveMs:30,holdMs:100,
  type:{field:'draft',unit:'grapheme',text:{'zh-CN':'好👩‍💻',en:'Hi'},intervalMs:{en:10,'zh-CN':20}}};
const scene = {version:1,purpose:'Read the input before sending',beats:[beat],reducedMotion:{state:{draft:'Result'}}};
test('timeline reserves the whole move, localized input and reading hold',()=>{
  assert.equal(plan(scene,'zh-CN')[0].end,170); assert.equal(plan(scene,'en')[0].end,150);
  for(const at of [0,50,169]) assert.throws(()=>validateScene({...scene,beats:[beat,{...beat,id:'next',at}]}),/overlap|order/);
  assert.doesNotThrow(()=>validateScene({...scene,beats:[beat,{...beat,id:'next',at:170}]}));
});
test('reject legacy scenes, invalid selectors, duplicate ids and ambiguous actions',()=>{
  for(const extra of [{shots:[]},{reducedMotion:'result'},{beats:[beat,beat]}, {beats:[{...beat,activate:'button'}]}, {beats:[{...beat,camera:{select:'body, [',scale:1}}]}]) assert.throws(()=>validateScene({...scene,...extra}));
});
const record=()=>{const log=[]; return {log,wait:async ms=>log.push(['wait',ms]),set:obj=>log.push(['state',{...obj}]),frame:async(c,ms)=>log.push(['frame',ms]),activate:s=>log.push(['click',s]),event:(phase,beat)=>log.push([phase,beat?.id]),check:()=>{},checkText:()=>{}}};
test('typed prefixes preserve graphemes; completion precedes hold and next action',async()=>{
  const io=record(); await perform(scene,'zh-CN',false,io);
  assert.deepEqual(io.log.filter(x=>x[0]==='state').map(x=>x[1].draft).filter(Boolean),['好','好👩‍💻']);
  const i=io.log.findIndex(x=>x[0]==='typed'); assert.ok(i>0); assert.deepEqual(io.log.slice(i+1,i+3),[['hold','input'],['wait',100]]);
});
test('reduced motion uses explicit state and camera, never inputs or activates',async()=>{
  const io=record(); await perform(scene,'en',true,io); assert.deepEqual(io.log.filter(x=>['state','frame','click','wait','typed'].includes(x[0])),[['state',{draft:'Result'}],['frame',0]]);
});
test('reject locale shape drift, including duplicate card ids',()=>{
 const card={id:'demo',tag:'New',title:'Example',preview:'none',paragraphs:['First','Second']};
 const spec={version:'demo',locales:{en:{cards:[card],preview:{}},'zh-CN':{cards:[card],preview:{}}}};
 assert.doesNotThrow(()=>validateSpec(spec));
 assert.throws(()=>validateSpec({...spec,locales:{...spec.locales,en:{cards:[{...card,paragraphs:['First']}],preview:{}}}}));
 for(const loc of Object.values(spec.locales)) loc.cards.push(card);assert.throws(()=>validateSpec(spec));
});
