import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { commitFileTab } = await import('../src/features/chat/context/commit-file-tab.ts');
const { api } = await import('../src/lib/api.ts');
const { FILE_MANAGER_PLUGIN_TAB } = await import('../src/lib/work-panel-tabs.ts');

const view = FILE_MANAGER_PLUGIN_TAB;
const session = (worktree) => ({ id: 'session-1', ...(worktree ? { worktree: { path: 'C:/worktree' } } : {}) });
const match = (overrides = {}) => ({ root: 'workspace', relativePath: 'src/file.ts', absolutePath: 'C:/checkout/src/file.ts', target: 'file', matchedBy: 'exact-relative', projectRoot: { primary: true }, ...overrides });

test('commit navigation resolves an exact primary-workspace file before preferring File Manager', async () => {
  const original = api.fsResolveRef;
  const calls = [];
  try {
    api.fsResolveRef = async (...args) => { calls.push(args); return { match: match() }; };
    const tab = await commitFileTab(session(false), 'src/file.ts', [view]);
    assert.deepEqual(calls, [['src/file.ts', 'session-1']]);
    assert.equal(tab.kind, 'plugin');
    assert.equal(tab.location, 'src/file.ts');
  } finally { api.fsResolveRef = original; }
});

test('an isolated session worktree passes the resolver-approved absolute file path', async () => {
  const original = api.fsResolveRef;
  try {
    api.fsResolveRef = async () => ({ match: match() });
    const tab = await commitFileTab(session(true), 'src/file.ts', [view]);
    assert.equal(tab.kind, 'plugin');
    assert.equal(tab.location, 'C:/checkout/src/file.ts');
  } finally { api.fsResolveRef = original; }
});

test('the host file tab remains the fallback when File Manager is unavailable', async () => {
  const original = api.fsResolveRef;
  try {
    api.fsResolveRef = async () => { assert.fail('must not grant a resolver read without the registered view'); };
    const tab = await commitFileTab(session(false), 'src/file.ts', []);
    assert.deepEqual(tab, { id: 'file:src/file.ts', kind: 'file', resource: 'src/file.ts' });
  } finally { api.fsResolveRef = original; }
});

test('fuzzy, secondary-root, directory, and path-mismatched results never open a commit file', async () => {
  const original = api.fsResolveRef;
  try {
    for (const invalid of [
      match({ matchedBy: 'basename' }), match({ projectRoot: { primary: false } }),
      match({ target: 'directory' }), match({ relativePath: 'src/other.ts' }),
    ]) {
      api.fsResolveRef = async () => ({ match: invalid });
      await assert.rejects(commitFileTab(session(true), 'src/file.ts', [view]), /Commit file unavailable/);
    }
  } finally { api.fsResolveRef = original; }
});
