import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "../../../../packages/i18n/src/locales/en";
import { IPC, type UiMessage } from "@pi-desktop/shared";
import { SessionPane } from "../../src/components/SessionPane";
import { ReviewTab } from "../../src/components/workpanel/ReviewTab";
import { SubagentTranscriptTab } from "../../src/components/workpanel/SubagentTranscriptTab";
import { useAppStore } from "../../src/stores/app-store";
import { currentReviewFocusRequest } from "../../src/lib/review-focus-request";
import { ConversationWidthHandles } from "../../src/components/ConversationWidthHandles";

const demo = 'demo-session', empty = 'empty-session', slow = 'slow-session';
const when = '2026-10-12T10:12:00Z';
const talk: UiMessage[] = [
  {id:'prompt',role:'user',content:'Can you review the search index changes?',createdAt:when},
  {id:'reply',role:'assistant',content:'The search index now keeps the original file paths. I checked how the reader handles moved files and added a regression test for the new behavior.',createdAt:when},
];
const task: UiMessage = {id:'task-1',role:'tool',toolCallId:'call-1',toolName:'Task',toolStatus:'success',toolArgs:{agent:'reviewer',task:'Check index ordering'},toolResult:{details:{agent:'reviewer',delegationId:'worker-1',status:'completed'}},createdAt:when,content:''};
const delegateReply: UiMessage = {id:'delegate-reply',parentToolCallId:'call-1',agentName:'reviewer',role:'assistant',content:'Checked the ordering regression.',createdAt:when};
const demoMessages = [talk[0],task,delegateReply,talk[1]];
const subjects = ['Keep original paths in the index','Read moved files from the cache','Add a regression test','Document index ordering','Track deleted paths','Initialize the search index'];
const commits = subjects.map((subject,n)=>({hash:(0x92c874a0 - n*0x532f98).toString(16).repeat(5),subject,author:'Demo author',date:when,body:`Details for ${subject}.\n\nThis commit belongs to the isolated checkout.`}));
const git = { branch:'feature/search-index', head:commits[0].hash, commits, truncated:true };
const hunks = [{header:'@@ -1 +1 @@',lines:[{type:'add',text:'preserveOriginalPath()'}]}];
function recorded(id: string,path: string) {
  return { root:'/demo/worktree', message:{id,role:'tool',toolName:'Edit',toolStatus:'success',createdAt:when,content:'',toolResult:{details:{root:'workspace',review:{version:1,snapshotId:id,messageId:id,path,operation:'edit',state:'active',status:'modified',additions:2,deletions:1,hunks,reversible:false}}}}};
}
const latest = [recorded('snap-1','src/index.ts'),recorded('snap-2','src/index.ts'),recorded('snap-3','test/index.test.ts')];
const earlier = [recorded('snap-4','docs/search.md'), recorded('snap-5','src/index.ts')];
const groups = [{ pluginId:'demo.checks',id:'checks',generation:'generation-1',title:'Checks',previewCount:1,onAction:'openChecks',items:[
  { id:'unit',title:'Index tests',detail:'Search indexing suite',status:'completed',onSelect:'openCheck' },
  { id:'lint',title:'Style checks',status:'completed' },
  { id:'long',title:'long-unbroken-plugin-title'.repeat(18),status:'idle' },
] }];
let groupActions=true;
let withPlugin = false, failGit = false, failPlugin = false, failReview = false;
let manyFiles = false;
let slowResolve: ((value: unknown)=>void) | null = null;
const calls: { channel:string; id:string }[] = [];
const actions: unknown[] = [];
let failedAction = false;
Object.defineProperty(window,'piDesktop',{value:{ on:()=>()=>{}, invoke:async(channel:string,arg: { sessionId?:string; turnId?:string; snapshotId?:string; before?:number; offset?:number }|string)=>{
  const input = typeof arg === 'string' ? {sessionId:arg} : arg || {};
  const id = input.sessionId || '';
  const ok = (data:unknown)=>({ok:true,data});
  const failure = ()=>({ok:false,error:{code:'FIXTURE_ERROR',message:'Demo source unavailable'}});
  calls.push({channel,id});
  switch(channel){
    case IPC.invoke.sessionGitContext:
      if(id===slow)return new Promise(resolve=>{slowResolve=resolve});
      return failGit ? failure() : ok(id===demo?git:null);
    case IPC.invoke.sessionContextFiles:
      if(failReview)return failure();
      if(id!==demo)return ok({total:0,files:[]});
      const anchors=[['src/index.ts','snap-1','snap-2'],['test/index.test.ts','snap-3'],['docs/search.md','snap-4']];
      if(manyFiles)for(let n=anchors.length;n<64;n++)anchors.push([`src/file-${n}.ts`,`snap-file-${n}`]);
      return ok({total:manyFiles ? 87 : anchors.length,files:anchors.map(([path,...snapshotIds])=>({id:path,path,root:'/demo/worktree',snapshotIds,additions:2*snapshotIds.length,deletions:snapshotIds.length}))});
    case IPC.invoke.pluginContextCardsRead: return failPlugin ? failure() : ok(id===demo && withPlugin ? groups.map(group=>({ ...group, onAction:groupActions ? group.onAction : undefined })) : []);
    case IPC.invoke.pluginContextCardAction: actions.push(arg); return failedAction ? failure() : ok(undefined);
    case IPC.invoke.workspaceReviewTurns:
      if(failReview)return failure();
      if(id!==demo)return ok({turns:[]});
      return input.before===undefined ? ok({turns:[{id:'new',title:'Update the index',changeCount:3,createdAt:when}],nextBefore:10})
        : ok({turns:[{id:'old',title:'Document search',changeCount:2,createdAt:when}]});
    case IPC.invoke.workspaceReviewChanges:{
      const old = input.turnId==='old'||input.snapshotId==='snap-4';
      const rows = old ? earlier : latest;
      return ok(input.offset ? {turnId:old?'old':'new', changes:rows.slice(1)} : {turnId:old?'old':'new',changes:rows.slice(0,1),nextOffset:1});
    }
    case IPC.invoke.workspaceReviewContext:return ok({hunks});
    default: return failure();
  }
} }});

function select(id:string) {
  const ids = [id, ...(id===demo ? [empty] : [demo])];
  flushSync(()=>useAppStore.setState({activeSessionId:id,selectingSessionId:undefined,retainedSessionIds:ids,
    sessions:ids.map(value=>({id:value,title:'Demo search project',createdAt:when,updatedAt:when,mode:'agent',messageCount:4,thinkingLevel:'off',permissionMode:'inherit',projectPath:'/demo/project',
      ...(value==='native' ? {source:'pi-native' as const} : {}) })),messages:id===demo?demoMessages:talk,
    isRunning:false,workPanelOpen:false,workPanelTabs:[],activeWorkPanelTabId:null}));
}
function Harness(){
  const ids=useAppStore(s=>s.retainedSessionIds);
  const open=useAppStore(s=>s.workPanelOpen);
  const tab=useAppStore(s=>s.workPanelTabs.find(item=>item.id===s.activeWorkPanelTabId));
  return <div className="demo-window"><header className="demo-bar"><strong>Search index</strong><span>Demo session</span><button id="outside">Conversation</button></header>
    <div className="demo-workspace"><main className="main-pane"><div className="chat-surface"><ConversationWidthHandles/><div className="session-panes">{ids.map((id,n)=><SessionPane key={id} sessionId={id} visible={n===0}/>)}</div></div></main>
    {open && <aside className="demo-dock"><header><b>{tab?.label || 'Review'}</b><button id="close-dock" onClick={()=>useAppStore.getState().collapseWorkPanel()}>Close panel</button></header>
      {tab?.kind==='review' ? <ReviewTab/> : tab?.kind==='subagent' ? <SubagentTranscriptTab delegationId={tab.resource!}/> : null}</aside>}
    </div></div>;
}
const all=(selector:string)=>[...document.querySelectorAll<HTMLElement>(selector)];
const first=(selector:string)=>document.querySelector<HTMLElement>(selector);
const tick=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
async function until(predicate:()=>unknown,msg:string){const end=performance.now()+6000;while(!predicate()){if(performance.now()>end)throw Error(msg);await tick()}}
function check(value:unknown, message:string): asserts value{if(!value)throw Error(message)}
function group(title:string){return all('.session-context-group').find(el=>el.querySelector('h3')?.textContent===title)}
function button(parent: Element | undefined | null, text:string){return [...(parent?.querySelectorAll<HTMLButtonElement>('button')||[])].find(el=>(el.textContent || el.getAttribute('aria-label'))?.includes(text))}
function press(el:HTMLElement|undefined|null){check(el,'Missing control');el.focus();flushSync(()=>el.click())}
function bumpPlugins(){flushSync(()=>useAppStore.setState(s=>({plugins:[...s.plugins]})))}
const esc=()=>document.activeElement?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));

async function begin(){await i18n.use(initReactI18next).init({lng:'en',resources:{en:{translation:en}},interpolation:{escapeValue:false}});
  select(empty);flushSync(()=>createRoot(document.getElementById('root')!).render(<Harness/>));await tick();
  check(!first('.session-context-slot'),'No card or reserved rail when all sources are empty');
  check(!calls.some(c=>c.id===demo),'Hidden retained pane must not query');
  await until(()=>!first('[data-visible="true"] [data-transcript-settling="true"]') && first('[data-visible="true"] .thread-scroll')?.textContent?.includes(talk[1].content),'Baseline transcript painted');
}
async function wide(){select(demo);await until(()=>all('.session-context-group').length===4,'Four native groups without registration');
  check(all('.session-context-card').length===1,'Only one card');
  const card=first('.session-context-surface')!, transcript=first('[data-visible="true"] .thread-wrap')!;
  check(transcript.getBoundingClientRect().right<=card.getBoundingClientRect().left,'Wide transcript/card may not overlap');
  check(group('Current session changes')?.querySelectorAll('li').length===3,'Three recorded root/path entries');
  check(!calls.some(call=>call.channel===IPC.invoke.workspaceReviewChanges || call.channel===IPC.invoke.workspaceReviewTurns),'Metadata only until Review is opened');
  check(group('Subagents')?.querySelectorAll('li').length===1,'Only the recorded Task, not the sibling project session');
  await until(()=>Number(first('.chat-width-handle')?.getAttribute('aria-valuemax'))<transcript.clientWidth,'Width handles respect the inline card');
  await until(()=>!first('[data-visible="true"] [data-transcript-settling="true"]'),'Transcript settled');
}
async function navigate(){const history=group('Commit history');check(history?.querySelectorAll('li').length===3,'Default preview');
  press(button(history,'All 6'));check(history.querySelectorAll('li').length===6 && history.textContent?.includes('latest 6'),'All commits and truncation');
  press(button(history,'Preview'));check(history.querySelectorAll('li').length===3,'Collapse to preview');
  press(button(group('Branch'),'feature/search-index'));await until(()=>first('.session-context-history'),'Native branch history');
  press(button(first('.session-context-history'),'Read moved files'));check(first('.session-context-commit')?.textContent?.includes(commits[1].hash),'Full hash');
  check(first('.session-context-commit')?.textContent?.includes(commits[1].body),'Commit body');esc();await until(()=>!first('.session-context-dialog'),'Close modal');
  press(button(history,'Add a regression'));check(first('.session-context-commit')?.textContent?.includes(commits[2].hash),'Direct commit destination');
  press(button(first('.session-context-dialog footer'),'Commit history'));check(first('.session-context-history'),'Back to history');esc();await tick();
  withPlugin=true;bumpPlugins();await until(()=>group('Checks'),'Contributed group');check(group('Checks')?.querySelectorAll('li').length===1,'Plugin preview count');
  let checks=group('Checks')!;
  press(button(checks,'Index tests'));await until(()=>actions.length===1 && !button(checks,'All 3')?.disabled,'Item action');
  press(button(checks,'All 3'));await until(()=>actions.length===2 && !button(checks,'All 3')?.disabled,'All N runs the group action');
  check(checks.querySelectorAll('li').length===1 && JSON.stringify(actions)===JSON.stringify([{sessionId:demo,pluginId:'demo.checks',id:'checks',generation:'generation-1',itemId:'unit'},{sessionId:demo,pluginId:'demo.checks',id:'checks',generation:'generation-1'}]),'Declared actions navigate and never expand');
  groups[0].previewCount=3;bumpPlugins();await until(()=>group('Checks')?.querySelectorAll('li').length===3,'Fully visible group');
  checks=group('Checks')!;press(button(checks,'All 3'));await until(()=>actions.length===3 && !button(checks,'All 3')?.disabled,'Group action still available when all items fit');
  failedAction=true;press(button(checks,'Index tests'));await until(()=>useAppStore.getState().toasts.some(item=>item.message===en.chat.contextCard.actionFailed),'Action failure reported');failedAction=false;
  check(!group('Checks') && group('Branch'),'A failed plugin action retires only its own generation');
  groups[0].previewCount=1;groupActions=false;bumpPlugins();await until(()=>group('Checks')?.querySelectorAll('li').length===1,'Passive-group preview');
  checks=group('Checks')!;press(button(checks,'All 3'));
  check(checks.querySelectorAll('li').length===3 && button(checks,'Preview')?.textContent?.includes('3') && checks.scrollWidth<=checks.clientWidth,'All N expands without an action; total remains visible and long text reflows');
  check(!button(checks,'Style checks'),'Passive items do not pretend to be actions');press(button(checks,'Preview'));
  const width=window.innerWidth;press(button(group('Current session changes'),'src/index.ts'));await until(()=>first('.session-context-trigger') && first('.review-history-file.open [data-snapshot-id="snap-2"]'),'Review focus and pane-driven collapse');
  check(window.innerWidth===width && currentReviewFocusRequest()?.snapshotIds.join(',')==='snap-1,snap-2','Real latest-round snapshots and same viewport');
  first('.session-context-trigger')!.focus();
}
async function opened(){await until(()=>first('.session-context-surface[role="dialog"]'),'Enter opens the anchored popover');
  const trigger=first('.session-context-trigger')!, popover=first('.session-context-surface')!;
  const anchor=trigger.getBoundingClientRect(), box=popover.getBoundingClientRect();
  check(document.activeElement===popover && trigger.getAttribute('aria-controls')===popover.id,'Named, linked popover takes focus');
  check(Math.abs(anchor.right-box.right)<2 && box.top>=anchor.bottom && box.right<=first('.main-pane')!.getBoundingClientRect().right,'Anchored to actual pane');
  check(getComputedStyle(popover).animationName==='none','Reduced motion');
}
async function compact(){const trigger=first('.session-context-trigger')!;
  press(button(group('Checks'),'All 3'));const surface=first('.session-context-surface')!;
  check(surface.scrollWidth<=surface.clientWidth && surface.scrollHeight>surface.clientHeight,'Bounded scroll without horizontal overflow');
  surface.scrollTop=surface.scrollHeight;check(surface.scrollTop>0,'Card scrolls');esc();await tick();
  check(document.activeElement===trigger && !first('.session-context-surface'),'Escape returns focus');
  press(trigger);const outside=first('#outside')!;outside.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));outside.focus();await tick();
  check(!first('.session-context-surface') && document.activeElement===outside,'Outside interaction dismissed without stealing focus');
  press(trigger);outside.focus();await tick();check(!first('.session-context-surface') && document.activeElement===outside,'Tabbing away preserves the destination focus');
  press(trigger);press(button(group('Branch'),'feature/search-index'));await until(()=>first('.session-context-history'),'Branch opened from compact card');esc();await tick();
  check(document.activeElement===trigger,'Modal returns to narrow trigger');
  press(trigger);press(button(group('Subagents'),'reviewer'));await until(()=>first('.subagent-transcript-tab')?.textContent?.includes('Check index ordering'),'Real delegate tab and transcript');
  check(useAppStore.getState().activeWorkPanelTabId==='subagent:worker-1','Stable delegation id');
  press(first('#close-dock'));await until(()=>group('Branch'),'Widening the pane restores inline layout');
  manyFiles=true;select(empty);select(demo);await until(()=>button(group('Current session changes'),'All 87'),'True total from bounded metadata');
  press(button(group('Current session changes'),'All 87'));await until(()=>first('.review-history-selector'),'All files opens Review history');
  press(first('#close-dock'));manyFiles=false;
  failGit=true;failReview=true;select(empty);select(demo);await until(()=>group('Checks') && group('Subagents'),'Independent source failures');check(!group('Branch') && !group('Current session changes'),'Failed native groups hidden');
  failGit=false;failReview=false;failPlugin=true;select(empty);select(demo);await until(()=>group('Branch') && group('Current session changes'),'Failed plugin leaves native groups');check(!group('Checks'),'No stale plugin group');
  select(slow);await until(()=>slowResolve,'Pending git request');select(empty);slowResolve!({ok:true,data:git});await tick();check(!first('.session-context-slot'),'Late data ignored');
  select(demo);await until(()=>group('Branch'),'Visible before cold switch');
  flushSync(()=>useAppStore.setState({selectingSessionId:empty}));const switching=calls.length;
  bumpPlugins();await tick();check(!first('.session-context-slot') && calls.length===switching,'Cold switch hides old context and suspends reads');
  for(const id of ['remote:example','native','native-pi:legacy']){select(id);await tick();check(!first('.session-context-slot') && !calls.some(entry=>entry.id===id),'No local reads for '+id)}
}
Object.assign(window,{contextProbe:{begin,wide,navigate,opened,compact}});
