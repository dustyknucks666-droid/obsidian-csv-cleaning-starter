import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const samples = join(here, '..', 'samples');
const require = createRequire(import.meta.url);
const Checker = require('../checker.js');
const names = ['sample-chequing.csv', 'sample-savings.csv', 'sample-visa.csv'];

function loadSamples() {
  return names.map(name => ({
    name,
    data: new Uint8Array(readFileSync(join(samples, name))),
    metadata: { signConvention: 'negative-outflow' }
  }));
}

test('fictional samples expose the six required structural findings and no extra structural finding', () => {
  const files = loadSamples();
  assert.deepEqual(files.map(file => Checker.parseCSV(file.data).rows.length), [28, 27, 27]);

  const result = Checker.analyze(files);
  const findingCount = result.duplicates.length + result.missing.length + result.transferPairs.length;
  assert.equal(findingCount, 6);
  assert.equal(result.duplicates.length, 1);
  assert.deepEqual(result.missing.map(item => item.rule).sort(), [
    'balance-chain-break', 'declared-coverage-gap', 'unmatched-transfer-candidate'
  ]);
  assert.equal(result.transferPairs.length, 2);

  const gap = result.missing.find(item => item.rule === 'declared-coverage-gap');
  assert.deepEqual([gap.from, gap.to], ['2026-09-01', '2026-09-10']);
  const balance = result.missing.find(item => item.rule === 'balance-chain-break');
  assert.equal(balance.differenceCents, -6000);
  const unmatched = result.missing.find(item => item.rule === 'unmatched-transfer-candidate');
  assert.equal(unmatched.account, 'Maple Street Bakery Chequing');

  const pairAccounts = result.transferPairs.map(item => item.records.map(record => record.account).sort());
  assert.deepEqual(pairAccounts, [
    ['Maple Street Bakery Chequing', 'Maple Street Bakery Savings'],
    ['Maple Street Bakery Chequing', 'Maple Street Bakery Visa']
  ]);
  assert.ok(result.unusual.every(item => item.rule === 'first-time-in-these-files'));
  assert.ok(result.unusual.length > 0, 'the existing checker labels first-time payees as informational context');
  console.log(`SAMPLE_STRUCTURAL_FINDINGS_OK count=${findingCount}; informationalFirstTime=${result.unusual.length}`);
});
