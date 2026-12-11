import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const StoreZip = require('../zip.js');
const python = process.env.OBSIDIAN_PYTHON || 'python';

test('store-only ZIP writer makes a valid archive with the exact files, in order', () => {
  const entries = [
    { name: 'converted/a statement.csv', data: 'Date,Description,Amount\r\n04/01/2026,"Demo, fare",-4.25\r\n' },
    { name: 'cleaned/b.csv', data: new Uint8Array([0xef, 0xbb, 0xbf, 0x31, 0x2c, 0x32, 0x0a]) },
    { name: 'catchup-check-findings.csv', data: '' },
    { name: 'naïve ✓.html', data: '<p>unicode name</p>' }
  ];
  const bytes = StoreZip.build(entries, new Date(2026, 11, 11, 10, 30, 0));
  const dir = mkdtempSync(join(tmpdir(), 'cu-zip-'));
  const path = join(dir, 'pack.zip');
  writeFileSync(path, bytes);
  const script = 'import zipfile,sys,json\nz=zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({"bad":z.testzip(),"names":z.namelist(),"sizes":[i.file_size for i in z.infolist()],"stored":[i.compress_type for i in z.infolist()],"b":z.read("cleaned/b.csv").hex()}))';
  const info = JSON.parse(execFileSync(python, ['-c', script, path], { encoding: 'utf8' }));
  assert.equal(info.bad, null);
  assert.deepEqual(info.names, entries.map(entry => entry.name));
  assert.deepEqual(info.stored, [0, 0, 0, 0]);
  assert.equal(info.b, 'efbbbf312c320a');
  assert.equal(info.sizes[2], 0);
});

test('ZIP writer refuses unsafe or duplicate names', () => {
  for (const name of ['../evil.csv', '/abs.csv', 'a//b.csv', 'a/../b.csv', '']) {
    assert.throws(() => StoreZip.build([{ name, data: 'x' }]), /Unsafe file name/, name);
  }
  assert.throws(() => StoreZip.build([{ name: 'a.csv', data: 'x' }, { name: 'a.csv', data: 'y' }]), /Duplicate/);
  assert.equal(StoreZip.crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  console.log('ZIP_WRITER_OK');
});
