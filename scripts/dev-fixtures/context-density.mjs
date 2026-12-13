/** Seed synthetic context-card scenarios in a NEW, isolated Desktop profile.
 * Run from the combined worktree with PI_SCRATCH_DIR, PI_DESKTOP_HOST_BIN,
 * and the Session Orchestrator checkout as the first argument. No live provider.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Host } from '../e2e/host.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const scratch = process.env.PI_SCRATCH_DIR;
assert(scratch && process.env.PI_DESKTOP_HOST_BIN && process.argv[2], 'Missing scratch directory, Host binary or dev plugin');
const bin = resolve(process.env.PI_DESKTOP_HOST_BIN), plugin = resolve(process.argv[2]);
const expectedPlugin = JSON.parse(readFileSync(join(plugin, 'manifest.json'), 'utf8'));
assert.equal(expectedPlugin.id, 'pi.session-orchestrator');
assert(expectedPlugin.contributes.sessionCollaborationSidebar && expectedPlugin.contributes.contextCards.length);
const dir = mkdtempSync(join(scratch, 'density-dev-')), data = join(dir,'data'), profile = join(dir,'profile'), home = join(dir,'home');
const iso = { HOME: home, USERPROFILE: home, APPDATA: join(home,'AppData/Roaming'), LOCALAPPDATA: join(home,'AppData/Local'),
  PI_CODING_AGENT_DIR: join(home,'.pi/agent'), PI_DESKTOP_AGENTS_DIR: join(home,'.agents'), GIT_CONFIG_GLOBAL: join(dir,'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
const hooks = join(dir,'no-hooks');
for (const p of [home, data, profile, hooks, iso.APPDATA, iso.LOCALAPPDATA, iso.PI_CODING_AGENT_DIR, iso.PI_DESKTOP_AGENTS_DIR]) mkdirSync(p,{ recursive: true });
writeFileSync(iso.GIT_CONFIG_GLOBAL, '', {flag:'wx'});
const host = new Host(bin,data,{ env: iso, quiet: true });
const call = (method,input) => host.call(method,input);
const specs = [
  { key:'empty', title:'00 空态 · 非 Git 项目', count:null },
  { key:'unborn', title:'01 空分支 · 尚无提交', count:0 },
  { key:'small', title:'02 少量 · 单条提交', count:1, reviews:1 },
  { key:'three', title:'03 预览边界 · 恰好 3 条', count:3, reviews:3, delegates:1 },
  { key:'medium', title:'04 中量 · 12 条提交', count:12, detached:true, reviews:4, delegates:2, workers:2 },
  { key:'full-page', title:'05 分页边界 · 恰好 30 条', count:30 },
  { key:'next-page', title:'06 分页边界 · 第 31 条', count:31 },
  { key:'dense', title:'07 高密度 · 75 条提交与长文本', count:75, reviews:66, delegates:5, workers:6 },
];
const departments = ['键盘导航','卡片布局','会话归属','历史差异','摘要阅读','长文本与窄屏'];
const longSubject = '发布前联合验收：' + '检查窄屏换行、keyboard focus、旧会话恢复与无空格文件名；'.repeat(11);
const longBody = Array.from({length:38},(_,i) => `第 ${i+1} 项：在跳转到文件前保留历史版本，核对无障碍焦点、卡片滚动与长段落换行。`).join('\n\n') + '\n\n' + 'longUnbrokenSegment'.repeat(25);

function prepareCheckout(p,spec) {
  mkdirSync(p,{recursive:true});
  if (spec.count===null) return;
  const git = (...args) => execFileSync('git',['-c',`core.hooksPath=${hooks}`,'-c','commit.gpgsign=false','-c','core.autocrlf=false',
    '-c','user.name=Preview Author','-c','user.email=preview@example.invalid',...args],{cwd:p,env:{...process.env,...iso},windowsHide:true,stdio:'pipe',encoding:'utf8'}).trim();
  const write = (name,text) => { mkdirSync(dirname(join(p,name)),{recursive:true}); writeFileSync(join(p,name),text); };
  git('init','-q','-b',`preview/${spec.key}${spec.key==='dense'?'/keyboard-and-responsive-layout-regression-checklist':''}`);
  for(let i=1;i<=spec.count;i++) {
    let subject = `${String(i).padStart(2,'0')} · ${departments[(i-1)%departments.length]}：记录验收结果`;
    let body = `Interaction fixture, revision ${i}.`;
    const paths=['README.md'];
    write('README.md', `# Interaction Studio\n\n${spec.title}\n\nRevision ${i}.\n`);
    if(spec.key==='dense' && i===spec.count-1){
      subject='boundary/'+ 'longUnbrokenCommitIdentifier'.repeat(8); body='One unbroken subject; the next commit renames and removes files.';
      for(const [name,text] of [['changes/obsolete.md','Removed fixture file.\n'],['changes/original-name.txt','A stable rename payload\n'],['changes/long-lines.txt','Short line\n']]){paths.push(name);write(name,text);}
    }
    if(spec.key==='dense' && i===spec.count){
      subject=longSubject;body=longBody;
      unlinkSync(join(p,'changes/obsolete.md'));renameSync(join(p,'changes/original-name.txt'),join(p,'changes/renamed.txt'));
      write('changes/long-lines.txt','A very long line: '+ 'releaseCheck'.repeat(140)+'\n');
      for(let j=1;j<=12;j++)write(`changes/验收记录 [${j}].md`,`# Check ${j}\n\nAdded evidence ${j}.\n`);
      paths.push('changes');
    }
    git('add','--',...paths);git('commit','-qm',subject,'-m',body);
  }
  if(spec.detached)git('switch','--detach','--quiet','HEAD');
  if(spec.count)assert.equal(Number(git('rev-list','--count','HEAD')),spec.count);
}
const stamp=()=>new Date().toISOString();
async function append(sessionId,role,content,extra={},turnId){const message={id:randomUUID(),role,content,status:'complete',createdAt:stamp(),...extra};
  await call('session.appendMessage',{sessionId,message,...(turnId?{turnId}:{})});return message.id;}
async function checkpoint(sessionId,generation,throughMessageId,summary){await call('session.appendCompaction',{sessionId,compaction:{id:randomUUID(),throughMessageId,summary,
  tokensBefore:26000+2000*generation,details:{generation},providerId:'本地演示',modelId:'preview-model',createdAt:stamp()}});}
async function reviews(id,spec,turnId){
  for(let i=0;i<(spec.reviews??0);i++){
    const path=i===0?'review/long file name [验收] - keyboard navigation.md':`review/check-${String(i+1).padStart(2,'0')}.md`;
    const toolCallId=`review-${i+1}`;const w=await call('tools.execute',{sessionId:id,turnId,toolCallId,toolName:'Write',mode:'agent',args:{path,content:`# Check ${i+1}\n\n${spec.title}\nVerified: ${departments[i%departments.length]}.\n`}});
    assert(w.ok && w.content?.review?.snapshotId,'Expected a real review snapshot');
    await append(id,'tool','记录检查结果',{id:w.content.review.messageId,toolCallId,toolName:'Write',toolStatus:'success',toolResult:{details:w.content}},turnId);
  }
}
async function createWorkers(id,spec,pluginId){const workers=[],receipts=[];
  for(let j=0;j<(spec.workers??0);j++){
    const title=departments[j],ask='核对'+title;const w=await call('session.collaboration.spawn',{sourceSessionId:id,pluginId,title,content:ask,notifyOnCompletion:true,idempotencyKey:randomUUID()});workers.push(w.sessionId);
    const t=await call('session.beginTurn',{sessionId:w.sessionId,sessionMessageId:w.message.id});await append(w.sessionId,'user',t.sessionMessage.content,{},t.turnId);
    const failed=spec.key==='dense'&&j===spec.workers-1;
    await append(w.sessionId,'assistant',failed?'示例失败：发现一个长标题需要检查。':`${title}的检查记录已整理。`,{},t.turnId);
    await call('session.endTurn',{turnId:t.turnId,status:failed?'error':'completed',...(failed?{errorCode:'DEMO_LONG_TITLE_CHECK'}:{}),createNotification:false});
    const {callback}=await call('session.collaboration.settle',{turnId:t.turnId});receipts.push(callback.id);
    if(receipts.length===1)await call('session.queuePush',{id:randomUUID(),sessionId:id,sessionMessageId:callback.id,principal:'desktop',inputHash:`demo-${spec.key}`,content:callback.content,permissionMode:'ask'});
  }
  return {workers,receipts};
}
async function seed(spec,pluginId){
  const project=join(dir,'projects',spec.key);prepareCheckout(project,spec);
  await call('workspace.set',{path:project});
  if (spec.key === 'dense') {
    for (let n = 1; n <= 10; n++) {
      const { session } = await call('session.create', { title: `Standalone ${n}`, projectPath: project, mode: 'agent' });
      await append(session.id, 'user', `Sidebar pagination fixture ${n}.`);
    }
  }
  const {session:{id}}=await call('session.create',{title:spec.title,projectPath:project,mode:'agent'});
  if(spec.reviews)await call('session.configure',{id,mode:'agent',permissionMode:'accept-edits'});
  const work=await call('session.beginTurn',{sessionId:id});
  const first=await append(id,'user',`这是「${spec.title}」的独立演示。请从左上角“会话上下文”检查这个会话的数据。`,{},work.turnId);
  const dense=spec.key==='dense';
  if(dense)await checkpoint(id,1,first,'## 验收目标\n检查长提交、多页历史、文件定位和键盘交互。\n\n- 保留会话级改动来源。\n- 不让卡片挤窄消息或输入框。');
  await reviews(id,spec,work.turnId);
  for(let j=0;j<(spec.delegates??0);j++){const name=['reviewer','test-runner','explorer','ui-reviewer','accessibility'][j],toolCallId=`task-${j+1}`;
    const status = dense ? ['completed','completed','failed','timed_out','stopped'][j] : 'completed';
    await append(id,'tool','Demo Task record',{toolCallId,toolName:'Task',toolStatus:'success',toolArgs:{agent:name,task:'检查'+departments[j]},toolResult:{details:{agent:name,delegationId:`demo-${spec.key}-${j}`,status,modelId:`fixture/${name}`}}},work.turnId);
    await append(id,'assistant',`Fixture result: ${status}.`,{parentToolCallId:toolCallId,agentName:name},work.turnId);
  }
  const workers=[],receipts=[];
  await append(id,'assistant',spec.count===null?'这个项目没有 Git 仓库或其他可展示的上下文。':`此样例包含 ${spec.count} 条 Git 提交。`,{},work.turnId);
  await call('session.endTurn',{turnId:work.turnId,status:'completed',createNotification:false});
  if(spec.reviews)await call('session.configure',{id,mode:'agent',permissionMode:'ask'});
  if(spec.workers){
    const busy=await call('session.beginTurn',{sessionId:id});
    const batch=await createWorkers(id,spec,pluginId);workers.push(...batch.workers);receipts.push(...batch.receipts);
    await call('session.endTurn',{turnId:busy.turnId,status:'completed',createNotification:false});
  }
  if(receipts.length){assert.equal((await call('session.queueList',{sessionId:id})).entries.length,1);const {messages}=await call('session.collaboration.pending',{sessionId:id});assert.equal(messages.length,1);
    const t=await call('session.beginTurn',{sessionId:id,sessionMessageId:messages[0].dispatchId??messages[0].id});assert.deepEqual(t.sessionMessage.origin.completionSources.map(v=>v.messageId),receipts);
    await append(id,'user',t.sessionMessage.content,{},t.turnId);
    const last=await append(id,'assistant',`已合并 ${receipts.length} 份独立回执。点来源可以打开对应会话。`,{},t.turnId);
    await call('session.endTurn',{turnId:t.turnId,status:'completed',createNotification:false});await call('session.collaboration.settle',{turnId:t.turnId});
    if(dense)await checkpoint(id,2,last,'## 检查结论\n六个协作来源合成了一条回执，原始记录仍可追溯。\n\n- **提交历史**：共 75 条，可连续翻两页。\n- **文件变化**：最新提交含新增、修改、重命名与删除。\n- **阅读位置**：折叠各组不占用额外输入框宽度。\n\n### 下一步\n点分支查看长提交，或切换至少量、中量样例比较。');
  }
  const ctx=await call('worktree.sessionContext',{sessionId:id}), files=await call('review.sessionFiles',{sessionId:id});
  assert.equal(files.total,spec.reviews??0);assert.equal(files.files.length,Math.min(64,files.total));
  if(spec.count===null)assert.equal(ctx,null);else{assert.equal(ctx.commits.length,Math.min(spec.count,30));assert.equal(ctx.truncated,spec.count>30); if(spec.detached)assert.equal(ctx.branch,null);}
  let pages=ctx?[ctx.commits.length]:[];const ids=ctx?.commits.map(c=>c.hash)??[];let more=ctx?.truncated;
  while(more){const next=await call('worktree.sessionHistory',{sessionId:id,head:ctx.head,offset:ids.length});assert(next.commits.length>0);pages.push(next.commits.length);ids.push(...next.commits.map(c=>c.hash));more=next.truncated;}
  assert.equal(new Set(ids).size,spec.count??0);
  if(dense){const head=ctx.commits[0];assert(head.subject.endsWith('…') && head.body.endsWith('…'));assert(!ctx.commits[1].subject.includes(' '));
    const commit=await call('worktree.sessionCommit',{sessionId:id,head:ctx.head,hash:head.hash});assert.deepEqual([...new Set(commit.files.map(f=>f.status))].sort(),['A','D','M','R']);
    const removed=commit.files.find(f=>f.status==='D');assert(!removed.canLocate);const renamed=commit.files.find(f=>f.status==='R');assert(renamed.previousPath && renamed.canLocate);
    const diff=await call('worktree.sessionDiff',{sessionId:id,head:ctx.head,hash:head.hash,path:removed.path});assert(diff.text.includes('Removed fixture file.'));
    const detail=(await call('session.get',{id,messageLimit:150})).session;assert.equal(detail.compactions.length,2);assert.equal(detail.messages.filter(m=>m.sessionMessage?.kind==='completion').length,1);
  }
  console.log(JSON.stringify({sample:spec.title,pages,reviewFiles:files.total,delegates:spec.delegates??0,workers:workers.length}));
  return {...spec,id,project,workers,pages};
}
try{
  await host.start();await call('settings.set',{language:'zh-CN',defaultPermissionMode:'ask',autoGenerateTitle:false});const {plugin:installed}=await call('plugins.loadDev',{path:plugin});
  const samples=[];for(const spec of specs)samples.push(await seed(spec,installed.id));
  const dense=samples.at(-1);await call('workspace.set',{path:dense.project});
  // Only the new fixture profile is touched. Keep every comparison reachable from Projects.
  const visibleProjects=[dense,...samples.slice(0,-1)];
  const projectMeta=Object.fromEntries(visibleProjects.map((x,order)=>[x.project.replaceAll('\\','/'),{name:x.title.split(' · ')[0],order}]));
  writeFileSync(join(data,'sidebar-preferences.json'),JSON.stringify({openProjectPaths:visibleProjects.map(x=>x.project),projectMeta,sessionMeta:{},projectSort:'manual',sessionView:{sort:'recent',archived:false}}),{flag:'wx'});
  writeFileSync(join(scratch,'dev-final-window.json'),JSON.stringify({root:resolve(root),dir,data,profile,project:dense.project,bin,iso,parent:dense.id,title:dense.title,workers:dense.workers,plugin,samples}));
  console.log(`Demo ready: ${samples.length} independent cases, official plugin ${installed.version}.`);
}finally{await host.stop();}
