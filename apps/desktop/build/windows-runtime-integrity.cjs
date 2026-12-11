const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const baseline = require('./windows-runtime-baseline.json');

function fingerprintExecutable(bytes) {
  const invalid = () => { throw new Error('Invalid Windows runtime PE image'); };
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') invalid();
  const pe = bytes.readUInt32LE(60);
  if (pe > bytes.length - 24 || bytes.readUInt32LE(pe) !== 0x4550) invalid();
  const count = bytes.readUInt16LE(pe + 6);
  const table = pe + 24 + bytes.readUInt16LE(pe + 20);
  if (!count || count > 96 || table + count * 40 > bytes.length) invalid();
  const sections = [];
  const names = new Set();
  for (let i = 0; i < count; i++) {
    const entry = table + i * 40;
    if (!(bytes.readUInt32LE(entry + 36) & 0x20000000)) continue;
    const name = bytes.toString('ascii', entry, entry + 8).replace(/\0/g, '');
    const start = bytes.readUInt32LE(entry + 20);
    const size = bytes.readUInt32LE(entry + 16);
    if (!name || names.has(name) || !size || start < table + count * 40 || start + size > bytes.length) invalid();
    names.add(name);
    sections.push({ name, rva: bytes.readUInt32LE(entry + 12), size,
      sha256: createHash('sha256').update(bytes.subarray(start, start + size)).digest('hex') });
  }
  if (!sections.length) invalid();
  return { machine: bytes.readUInt16LE(pe + 4), sections };
}

function assertExecutableCode(bytes, expected = baseline) {
  const actual = fingerprintExecutable(bytes);
  if (actual.machine !== expected.machine || JSON.stringify(actual.sections) !== JSON.stringify(expected.sections)) {
    throw new Error('Windows runtime machine code differs from verified Electron ' +
      expected.electronVersion + '. Refusing to distribute it; review the runtime baseline before a version change.');
  }
  return actual;
}

async function verifyFile(file) {
  return assertExecutableCode(await fs.readFile(file));
}

async function archiveTool(projectDir) {
  const builderPackage = require.resolve('electron-builder/package.json', { paths: [projectDir] });
  const builderRequire = createRequire(builderPackage);
  return builderRequire('app-builder-lib/out/toolsets/7zip.js').getPath7za();
}

async function extractFile(archive, name, projectDir, consume) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-runtime-integrity-'));
  try {
    const tool = await archiveTool(projectDir);
    await run(tool, ['e', '-y', '-bso0', '-bsp0', '-o' + temp, path.resolve(archive), name],
      { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 });
    return await consume(await fs.readFile(path.join(temp, name)));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function verifyArtifact(file, projectDir) {
  // The pinned builder toolset reads ZIP and the embedded 7z payload in NSIS/portable EXEs.
  return extractFile(file, 'PI-Desktop.exe', projectDir, assertExecutableCode);
}

async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  await verifyFile(path.join(context.appOutDir, context.packager.appInfo.productFilename + '.exe'));
  console.log('Windows runtime integrity verified before artifact creation');
}

async function artifactBuildCompleted(event) {
  if (event.packager.platform.nodeName !== 'win32' || !/\.(exe|zip)$/i.test(event.file)) return;
  try {
    await verifyArtifact(event.file, event.packager.projectDir);
    console.log('Windows runtime integrity verified inside ' + path.basename(event.file));
  } catch (error) {
    // These are newly generated outputs. Never leave a rejected installer executable.
    await fs.rm(event.file, { force: true });
    await fs.rm(event.file + '.blockmap', { force: true });
    throw error;
  }
}

module.exports = { fingerprintExecutable, assertExecutableCode, verifyFile, verifyArtifact,
  extractFile, afterPack, afterSign: afterPack, artifactBuildCompleted };

if (require.main === module) {
  const [file, mode] = process.argv.slice(2);
  const projectDir = path.resolve(__dirname, '..');
  const check = !file ? Promise.reject(new Error('Usage: node windows-runtime-integrity.cjs FILE [--archive]'))
    : mode === '--archive' ? verifyArtifact(file, projectDir) : verifyFile(file);
  check.then(() => console.log('Windows runtime integrity verified')).catch(error => {
    console.error(error.message); process.exitCode = 1;
  });
}
