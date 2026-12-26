import React, {useState,useLayoutEffect,useEffect,useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync,createPortal} from 'react-dom';
import {createInstance} from 'i18next';
import {I18nextProvider} from 'react-i18next';
import {en} from '@pi-desktop/i18n/locales/en';
import {zhCN} from '@pi-desktop/i18n/locales/zh-CN';
import {flattenCatalog} from '@pi-desktop/i18n/locale-info';
import {UpdateCardsStack} from '@renderer/features/updates/UpdateCardsStack';
import {resolveUpdateCards} from '@renderer/features/updates/update-card-content';
import {useAppStore} from '@renderer/stores/app-store';
import {api,validateSettingsWrite} from '@renderer/lib/api';
import '@renderer/styles/globals.css';
import './review.css';
import data from 'virtual:review-data';
import {DemoStage,ReviewStage} from 'virtual:demo-stage';
import {perform,plan} from './timeline.mjs';
import {createCamera,makeClock} from './camera.mjs';
const {version,spec,scenes}=data, meta=spec?.meta?.cards??{};
const locales={};const translations={};
for(const [lang,catalog] of Object.entries({en,'zh-CN':zhCN})){
  const shipped=resolveUpdateCards({id:spec?.demoPreviewRelease??version},lang)?.copy;
  const copy=spec?.locales[lang]??shipped;
  if(!copy)throw new Error('Unknown release: '+version);
  locales[lang]={...copy,preview:{...shipped?.preview,...copy.preview}};
  for(const id of Object.keys(scenes))if(!copy.cards.some(c=>c.id===id))throw new Error('Unknown scene card: '+id);
  const i18n=createInstance();i18n.init({lng:lang,initImmediate:false,resources:{[lang]:{translation:flattenCatalog(catalog)}},interpolation:{escapeValue:false}});translations[lang]=i18n;
}
// No IPC, provider or persisted settings are mounted in a review file.
useAppStore.setState({settings:{defaultMode:'agent',theme:'system',enterToSend:true,onboardingDismissed:true}});
api.setSettings=async settings=>{useAppStore.setState({settings:validateSettingsWrite(settings)})};
function Notes({lang,close}){return <aside className="review-notes"><button onClick={close}>×</button><h2>{version}</h2>{locales[lang].cards.map(card=>{const m=meta[card.id]??{},s=scenes[card.id];return <section key={card.id}><h3>{card.title}</h3><p>{m.why}</p>{(m.sources??[]).map(n=><a key={n} href={'https://github.com/vastsa/PI-Desktop/pull/'+n} target="_blank" rel="noreferrer">#{n} </a>)}{s&&<><p>{s.purpose}</p><ol>{plan(s,lang).map(({beat:b,start,end})=><li key={b.id}><b>{b.label}</b> · {start}–{end} ms<br/>{b.enter} → {b.camera?.select??'wide / hold'} → {b.exit}<br/><small>{b.moveMs} ms move · {b.holdMs} ms read</small></li>)}</ol></>}</section>})}<h3>OUT</h3>{(spec?.meta?.excluded??[]).map(e=><p key={e.number}>#{e.number} {e.title} — {e.reason}</p>)}</aside>}
function Performance({copy,index,lang,change,close,reduced}){
 const card=copy.cards[index],scene=scenes[card.id],custom=meta[card.id]?.stageKey??meta[card.id]?.demoStage;
 const Stage=meta[card.id]?.stageKey?ReviewStage:DemoStage;
 const [stage,setStage]=useState(null),[state,setState]=useState(reduced?scene?.reducedMotion.state??{}:{}),[status,setStatus]=useState('');
 const host=useRef(null),camera=useRef(null);
 useLayoutEffect(()=>{setStage(host.current.querySelector('.update-card-stage'))},[]);
 useEffect(()=>{
  if(!stage)return;
  const run=new AbortController(),start=performance.now(),wait=makeClock(run.signal);
  const el=host.current;
  function event(phase,beat,message){if(run.signal.aborted)return;Object.assign(el.dataset,{phase,beat:beat?.id??'',card:card.id,lang});
   const detail={card:card.id,lang,phase,beat:beat?.id??'',at:Math.round(performance.now()-start),message};window.dispatchEvent(new CustomEvent('review:progress',{detail}));
   setStatus(message??(beat?beat.label:''));}
  function fail(e){if(run.signal.aborted)return;event('error',{id:el.dataset.beat},String(e.message??e));run.abort()}
  async function play(){await document.fonts.ready;await wait(0);
   if(!scene){event('static');return}
   const root=camera.current??[...stage.children].find(el=>!el.classList.contains('update-card-state'));
   if(!root)throw new Error('Scene has no product stage');
   // Product fades are real CSS animations. A committed element may still be at opacity zero.
   const arrival=el.getAnimations({subtree:true}).filter(a=>a.effect?.getTiming().iterations!==Infinity);
   await Promise.allSettled(arrival.map(a=>a.finished));run.signal.throwIfAborted();
   if(!custom && (scene.beats.some(b=>b.type||b.state)||Object.keys(scene.reducedMotion.state).length))throw new Error('Driven state needs a real stage adapter, not an ignored story prop');
   const cam=createCamera(stage,root,run.signal,wait,fail);
   await perform(scene,lang,reduced,{...cam,wait,event,set:s=>{run.signal.throwIfAborted();flushSync(()=>setState(s))},check:async ex=>{if(!ex)return;const end=performance.now()+1200;for(;;){try{return cam.check(ex,lang)}catch(error){if(performance.now()>=end)throw error;await wait(16)}}},activate:sel=>flushSync(()=>cam.activate(sel))});
  }
  play().catch(fail);return ()=>run.abort();
 },[stage]);
 return <div ref={host} className="review-performance" data-card={card.id} data-lang={lang} data-phase="mount"><UpdateCardsStack cards={custom?copy.cards.map(c=>c.id===card.id?{...c,preview:'none'}:c):copy.cards} preview={copy.preview} index={index} onIndexChange={change} onAction={()=>{}} onClose={close}/>{stage&&custom&&createPortal(<div className="review-camera" ref={camera}><Stage id={typeof custom==='string'?custom:card.id} lang={lang} state={state}/></div>,stage)}<output className="review-status">{status}</output></div>
}
function App(){const [lang,setLang]=useState('zh-CN'),[index,setIndex]=useState(0),[epoch,rerun]=useState(0),[closed,setClosed]=useState(false),[notes,setNotes]=useState(false),[dark,setDark]=useState(true);
 const media=matchMedia('(prefers-reduced-motion:reduce)'),[reduce,setReduce]=useState(media.matches);
 const replay=()=>{if(closed)setIndex(0);setClosed(false);rerun(v=>v+1)};
 const language=()=>setLang(l=>l==='en'?'zh-CN':'en');
 useEffect(()=>{const cb=e=>setReduce(e.matches);media.addEventListener('change',cb);return()=>media.removeEventListener('change',cb)},[]);
 useEffect(()=>{document.documentElement.lang=lang;document.documentElement.dataset.theme=dark?'dark':'light'},[lang,dark]);
 useEffect(()=>{const fn=e=>{if(e.ctrlKey||e.metaKey||e.altKey||e.target.closest?.('input,textarea,[contenteditable=true]'))return;switch(e.key.toLowerCase()){case 'r':replay();break;case 't':setDark(v=>!v);break;case 'i':setNotes(v=>!v);break;case 'l':language();break}};window.addEventListener('keydown',fn);return()=>window.removeEventListener('keydown',fn)},[closed]);
 return <I18nextProvider i18n={translations[lang]}><nav className="review-toolbar"><small>{version}</small><button data-act="lang" onClick={language}>中 / EN</button><button data-act="theme" onClick={()=>setDark(v=>!v)}>◐</button><button data-act="notes" onClick={()=>setNotes(v=>!v)}>{lang==='en'?'Notes':'说明'}</button><button data-act="replay" onClick={replay}>{lang==='en'?'Replay':'重播'}</button></nav>{closed?<p className="review-end">{lang==='en'?'End of stack':'已看完'}</p>:<Performance key={[lang,index,epoch,reduce].join(':')} copy={locales[lang]} index={index} lang={lang} change={setIndex} close={()=>setClosed(true)} reduced={reduce}/>} {notes&&<Notes lang={lang} close={()=>setNotes(false)}/>}</I18nextProvider>
}
createRoot(document.getElementById('review-root')).render(<App/>);
