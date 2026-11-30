import assert from 'node:assert/strict';
import test from 'node:test';
import { IPC } from '@pi-desktop/shared';
import { registerSessionGitInspector } from '../electron/main/ipc/session-git-inspector.ts';

test('Git detail navigation binds a local session and selects only the arguments for that read', async () => {
  const handlers = new Map(), calls = [];
  const frame = {}, sender = { mainFrame: frame }, event = { sender, senderFrame: frame };
  let host = { call: async (method, args) => { calls.push([method, args]); return { files: [] }; } };
  registerSessionGitInspector({ handleWithEvent: (id, fn) => handlers.set(id, fn), assertMainWindowSender: e => assert.equal(e.sender, sender) }, () => host);
  const id = '0'.repeat(40), base = {sessionId:'local', head:id};
  const invoke = (channel,req,e=event) => handlers.get(channel)(e,req);
  await invoke(IPC.invoke.sessionGitHistory, { ...base, offset: 30, projectPath:'/other' });
  await invoke(IPC.invoke.sessionGitCommit, { ...base, hash:id });
  await invoke(IPC.invoke.sessionGitDiff, { ...base, hash:id, path:'report [2].ts', flags:['-x'] });
  assert.deepEqual(calls, [['worktree.sessionHistory',{...base,offset:30}],['worktree.sessionCommit',{...base,hash:id}],['worktree.sessionDiff',{...base,hash:id,path:'report [2].ts'}]]);
  for (const bad of [{...base,offset:-1},{...base,offset:'2'},{...base,sessionId:'remote:x',offset:0},{...base,head:'HEAD~2',offset:0}]) await assert.rejects(invoke(IPC.invoke.sessionGitHistory,bad));
  await assert.rejects(invoke(IPC.invoke.sessionGitCommit,{...base,hash:id},{sender,senderFrame:{}}));
  assert.equal(calls.length,3);
  host=null;
  await assert.rejects(invoke(IPC.invoke.sessionGitCommit,{...base,hash:id}),/unavailable/);
});
