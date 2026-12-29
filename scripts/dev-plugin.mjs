// Development-only launcher. No plugin paths or grants enter the release build.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Host, resolveHostBinary } from './e2e/host.mjs';
import { assertDesktopBuild, isolatedWindowArgs, repositoryRoot, resolveElectronBinary } from './e2e/boot.mjs';

const SNAPSHOT_ENTRIES = ['manifest.json', 'main.js', 'lib', 'assets', 'themes', 'renderer',
  'views', 'expert', 'composer.mjs', 'resources.json', 'package.json', 'NOTICE.txt'];

export function pluginPaths(root = repositoryRoot()) {
  const runtime = join(root, '.pi-desktop-test', 'plugin-editors');
  const home = join(runtime, 'home');
  return {
    runtime,
    home,
    data: join(runtime, 'data'),
    workspace: join(runtime, 'workspace'),
    profile: join(runtime, 'profile'),
    snapshots: join(runtime, 'snapshots'),
    appData: join(home, 'AppData', 'Roaming'),
    localAppData: join(home, 'AppData', 'Local'),
    codingAgent: join(home, '.pi', 'agent'),
    agents: join(home, '.agents'),
  };
}

export function pluginEnv(paths, hostBinary, baseEnv = process.env) {
  const env = {
    ...baseEnv,
    HOME: paths.home,
    USERPROFILE: paths.home,
    APPDATA: paths.appData,
    LOCALAPPDATA: paths.localAppData,
    XDG_CONFIG_HOME: join(paths.home, '.config'),
    XDG_CACHE_HOME: join(paths.home, '.cache'),
    PI_DESKTOP_DATA_DIR: paths.data,
    PI_CODING_AGENT_DIR: paths.codingAgent,
    PI_DESKTOP_AGENTS_DIR: paths.agents,
    ELECTRON_RENDERER_URL: '',
    PI_DESKTOP_HOST_BIN: hostBinary,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function canonicalPath(path) {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(canonicalPath(parent), basename(absolute));
  }
}

function isSameOrNested(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function syncPluginSnapshot(source, snapshot) {
  const entries = SNAPSHOT_ENTRIES.filter(name => existsSync(join(source, name)));
  const sourcePath = realpathSync.native(resolve(source));
  const requestedSnapshot = resolve(snapshot);
  // Resolve the parent to compare real locations without following a snapshot
  // symlink: removing it must remove only the link, never its target.
  const snapshotPath = join(canonicalPath(dirname(requestedSnapshot)), basename(requestedSnapshot));
  if (isSameOrNested(sourcePath, snapshotPath) || isSameOrNested(snapshotPath, sourcePath)) {
    throw Error(`Refusing to replace snapshot overlapping its plugin source: ${snapshotPath}`);
  }
  rmSync(snapshotPath, { recursive: true, force: true });
  mkdirSync(snapshotPath, { recursive: true });
  for (const name of entries) {
    cpSync(join(sourcePath, name), join(snapshotPath, name), { recursive: true });
  }
  return snapshotPath;
}

export async function run(args = process.argv.slice(2)) {
  const root = repositoryRoot();
  const paths = pluginPaths(root);
  const ids = new Set();
  const plugins = args.filter(arg => arg !== '--seed-only').map(arg => {
    const plugin = realpathSync.native(resolve(arg));
    const manifest = JSON.parse(readFileSync(join(plugin, 'manifest.json'), 'utf8'));
    const id = manifest.id;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/.test(id) || ids.has(id)) {
      throw Error('Expected a unique plugin id');
    }
    ids.add(id);
    if (manifest.main !== 'main.js') throw Error('Expected a built main.js plugin runtime');
    execFileSync(process.execPath, ['--check', join(plugin, 'main.js')], { stdio: 'inherit' });
    return { plugin, manifest, snapshot: join(paths.snapshots, id) };
  });
  if (!plugins.length) throw Error('Supply one or more built plugin directories');
  for (const dir of [paths.home, paths.data, paths.workspace, paths.profile, paths.appData, paths.localAppData, paths.codingAgent, paths.agents]) {
    mkdirSync(dir, { recursive: true });
  }
  // Snapshot runtime files only. A source build must not tear down a running acceptance session.
  for (const { plugin, snapshot } of plugins) syncPluginSnapshot(plugin, snapshot);
  const env = pluginEnv(paths, resolveHostBinary());
  const host = new Host(env.PI_DESKTOP_HOST_BIN, paths.data, { env, quiet: true });
  try {
    await host.start();
    await host.call('workspace.set', { path: paths.workspace });
    const { sessions } = await host.call('session.list', {});
    if (!sessions.length) {
      await host.call('settings.set', { onboardingCompleted: true, language: 'zh-CN' });
      await host.call('session.create', { title: 'Plugin editors', projectPath: paths.workspace, mode: 'agent' });
    }
    for (const { plugin, manifest, snapshot } of plugins) {
      const result = await host.call('plugins.loadDev', { path: snapshot });
      if (result.plugin?.id !== manifest.id) throw Error(`The host did not load ${manifest.id}`);
      console.log(`${manifest.id} ${manifest.version} | ${plugin} | test data: ${paths.data}`);
    }
  } finally { await host.stop(); }
  if (!process.argv.includes('--seed-only')) {
    assertDesktopBuild(root);
    const { appDir, electronBinary } = resolveElectronBinary(root);
    const child = spawn(electronBinary, [...isolatedWindowArgs(paths.profile), '.'], { cwd: appDir, env, stdio: 'inherit' });
    child.once('exit', code => { process.exitCode = code ?? 1; });
  }
}

// Exported for tests; only run the launcher when this file is the entry point.
const invokedDirectly =
  !!process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedDirectly) await run();
