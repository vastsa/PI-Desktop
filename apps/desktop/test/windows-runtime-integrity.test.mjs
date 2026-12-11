import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import runtimeIntegrity from '../build/windows-runtime-integrity.cjs';
const { fingerprintExecutable, assertExecutableCode, afterPack } = runtimeIntegrity;
function fixture() {
  const b = Buffer.alloc(512);
  b.write('MZ'); b.writeUInt32LE(64, 60); b.writeUInt32LE(0x4550, 64);
  b.writeUInt16LE(0x8664, 68); b.writeUInt16LE(2, 70);
  b.write('.text', 88); b.writeUInt32LE(4096, 100); b.writeUInt32LE(16, 104);
  b.writeUInt32LE(256, 108); b.writeUInt32LE(0x60000020, 124);
  b.write('.rsrc', 128); b.writeUInt32LE(8192, 140); b.writeUInt32LE(16, 144);
  b.writeUInt32LE(272, 148); b.writeUInt32LE(0x40000040, 164);
  b.fill(0x90, 256, 272);
  return b;
}
const expected = { electronVersion: 'fixture', machine: 0x8664, sections: [{ name: '.text',
  rva: 4096, size: 16, sha256: createHash('sha256').update(Buffer.alloc(16, 0x90)).digest('hex') }] };
test('accepts unchanged machine code while allowing resource metadata changes', () => {
  const b = fixture(); b.fill(0x45, 272, 288);
  assert.deepEqual(assertExecutableCode(b, expected), { machine: expected.machine, sections: expected.sections });
});
test('rejects a single bit flip even with otherwise valid PE headers', () => {
  const b = fixture(); b[261] ^= 0x40;
  assert.throws(() => assertExecutableCode(b, expected), /machine code differs/);
});
test('rejects changed code placement and an additional executable section', () => {
  const b = fixture(); b.writeUInt32LE(8192, 100);
  assert.throws(() => assertExecutableCode(b, expected), /machine code differs/);
  const extra = fixture(); extra.writeUInt32LE(0x60000020, 164);
  assert.throws(() => assertExecutableCode(extra, expected), /machine code differs/);
});
test('rejects truncated images, duplicate executable sections and out of bounds data', () => {
  assert.throws(() => fingerprintExecutable(Buffer.alloc(2)), /Invalid/);
  const b = fixture(); b.writeUInt32LE(999999, 108);
  assert.throws(() => fingerprintExecutable(b), /Invalid/);
  const duplicate = fixture(); duplicate.fill(0, 128, 136); duplicate.write('.text', 128);
  duplicate.writeUInt32LE(0x60000020, 164);
  assert.throws(() => fingerprintExecutable(duplicate), /Invalid/);
});
test('does not apply the Windows baseline to other platforms', async () => {
  await afterPack({ electronPlatformName: 'darwin' });
});
