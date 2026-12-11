import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);
const Checker = require('../checker.js');
const separators = [',', ';', '\t', '|'];
const endings = ['\n', '\r\n', '\r'];
const descriptions = ['NORTHSTAR MARKET', 'CAFE, WEST', '"SILVER PINE"', 'TWO LINE\nDETAIL', 'CAFÉ TRANSIT'];

function encode(text, kind) {
  if (kind === 'utf8') return Buffer.from(text, 'utf8');
  if (kind === 'utf8-bom') return Buffer.concat([Buffer.from([0xef,0xbb,0xbf]), Buffer.from(text, 'utf8')]);
  if (kind === 'utf16le') return Buffer.concat([Buffer.from([0xff,0xfe]), Buffer.from(text, 'utf16le')]);
  if (kind === 'utf16be') {
    const le = Buffer.from(text, 'utf16le');
    for (let i=0;i<le.length;i+=2) { const b=le[i]; le[i]=le[i+1]; le[i+1]=b; }
    return Buffer.concat([Buffer.from([0xfe,0xff]), le]);
  }
  return Buffer.from(text, 'latin1'); // the fixture's É is represented as Windows-1252 byte E9
}

test('stress_generated_csv_and_50000_rows_under_10_seconds', () => {
  const validKinds = ['utf8','utf8-bom','utf16le','utf16be','windows1252'];
  let valid = 0, duplicateHeaders = 0, unevenRows = 0, emptyFiles = 0;
  for (let i=0;i<320;i+=1) {
    const sep = separators[i % separators.length];
    const eol = endings[Math.floor(i/separators.length) % endings.length];
    const description = descriptions[Math.floor(i/7) % descriptions.length];
    const kind = validKinds[Math.floor(i/3) % validKinds.length];
    const quote = value => /[",;|\t\r\n]/.test(value) ? `"${value.replace(/"/g,'""')}"` : value;
    const text = `Date${sep}Description${sep}Amount${sep}Currency${eol}2026-08-04${sep}${quote(description)}${sep}-12.50${sep}CAD${eol}${eol}`;
    const decoded = Checker.parseCSV(encode(text, kind));
    assert.equal(decoded.rows.length, 1);
    assert.equal(decoded.rows[0].cells[2], '-12.50');
    valid += 1;
  }
  for (let i=0;i<40;i+=1) {
    const dup = `Date,Description,Amount,Date\n2026-08-04,NORTHSTAR,-1.00,2026-08-04`;
    assert.throws(() => Checker.parseCSV(dup), /duplicate header/i); duplicateHeaders += 1;
  }
  for (let i=0;i<40;i+=1) {
    const uneven = `Date,Description,Amount\n2026-08-04,NORTHSTAR,-1.00,EXTRA`;
    assert.throws(() => Checker.parseCSV(uneven), /fields; the header has/i); unevenRows += 1;
  }
  for (const empty of ['', '\n\r\n', '\uFEFF', 'Date,Description,Amount\r\n']) {
    assert.throws(() => Checker.parseCSV(empty)); emptyFiles += 1;
  }
  const header = 'Date,Description,Amount,Currency\n';
  const lines = new Array(50000);
  for (let i=0;i<lines.length;i+=1) lines[i]=`2026-08-04,ROW-${String(i).padStart(5,'0')},-${(i%900+1).toFixed(2)},CAD`;
  const large = header + lines.join('\r\n') + '\r\n';
  const start = process.hrtime.bigint();
  const parsed = Checker.parseCSV(large);
  const elapsed = Number(process.hrtime.bigint()-start)/1e9;
  assert.equal(parsed.rows.length, 50000);
  assert.ok(elapsed < 10, `50,000-row parse took ${elapsed.toFixed(3)}s`);
  console.log(`STRESS_CASES_OK valid=${valid}; duplicateHeaders=${duplicateHeaders}; unevenRows=${unevenRows}; empty=${emptyFiles}; largeRows=${parsed.rows.length}; seconds=${elapsed.toFixed(3)}`);
});
