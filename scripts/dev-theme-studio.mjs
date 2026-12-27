// Development-only launcher. No plugin paths or grants enter the release build.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Host, resolveHostBinary } from './e2e/host.mjs';
import { assertDesktopBuild, isolatedWindowArgs, repositoryRoot, resolveElectronBinary } from './e2e/boot.mjs';

const root = repositoryRoot();
const plugin = realpathSync(resolve(process.argv[2] || join(root, '..', 'pi-desktop-plugin-theme-studio')));
const manifest = JSON.parse(readFileSync(join(plugin, 'manifest.json'), 'utf8'));
if (manifest.id !== 'pi.theme.studio') throw Error('Expected a local Theme Studio checkout');
const runtime = join(root, '.pi-desktop-test', 'theme-studio');
const home = join(runtime, 'home');
const data = join(runtime, 'data');
const workspace = join(runtime, 'workspace');
for (const dir of [home, data, workspace]) mkdirSync(dir, { recursive: true });
// Snapshot runtime files only. A source build must not tear down a running acceptance session.
for (const entry of ['main.js', 'lib/v2/studio.mjs']) {
  execFileSync(process.execPath, ['--check', join(plugin, entry)], { stdio: 'inherit' });
}
const snapshot = join(runtime, 'pi.theme.studio');
mkdirSync(snapshot, { recursive: true });
for (const name of ['manifest.json', 'main.js', 'lib', 'assets', 'themes', 'renderer']) {
  cpSync(join(plugin, name), join(snapshot, name), { recursive: true });
}
const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'), PI_DESKTOP_DATA_DIR: data, PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
  ELECTRON_RENDERER_URL: '', PI_DESKTOP_HOST_BIN: resolveHostBinary() };
delete env.ELECTRON_RUN_AS_NODE;
const host = new Host(env.PI_DESKTOP_HOST_BIN, data, { env, quiet: true });
try {
  await host.start();
  await host.call('workspace.set', { path: workspace });
  const { sessions } = await host.call('session.list', {});
  if (!sessions.length) {
    await host.call('settings.set', { onboardingCompleted: true, language: 'zh-CN' });
    await host.call('session.create', { title: 'Theme Studio', projectPath: workspace, mode: 'agent' });
  }
  const result = await host.call('plugins.loadDev', { path: snapshot });
  if (result.plugin?.id !== manifest.id) throw Error('The host did not load Theme Studio');
  console.log(`Theme Studio ${manifest.version} | ${plugin} | test data: ${data}`);
} finally { await host.stop(); }
if (!process.argv.includes('--seed-only')) {
  assertDesktopBuild(root);
  const { appDir, electronBinary } = resolveElectronBinary(root);
  const child = spawn(electronBinary, [...isolatedWindowArgs(join(runtime, 'profile')), '.'], { cwd: appDir, env, stdio: 'inherit' });
  child.once('exit', code => { process.exitCode = code ?? 1; });
}
