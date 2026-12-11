import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const Checker = require('../checker.js');
const fixtures = join(here, 'fixtures');
function fixture(name, metadata = {}) {
  return { name, text: readFileSync(join(fixtures, name), 'utf8'), metadata };
}
const baseMeta = { accountName: 'Household Chequing', currency: 'CAD', signConvention: 'negative-outflow' };

test('test_duplicate_candidate_keeps_both_rows', () => {
  const result = Checker.analyze([fixture('overlap-exact-duplicate.csv', baseMeta)]);
  assert.equal(result.transactions.length, 3);
  assert.equal(result.duplicates.length, 1);
  assert.equal(result.duplicates[0].status, 'review');
  assert.deepEqual(result.duplicates[0].matchingFields, ['account','currency','date','amount','reference']);
  assert.deepEqual(result.duplicates[0].records.map(row => row.sourceRow), [2,3]);
});

test('test_same_day_repeat_is_not_confirmed', () => {
  const result = Checker.analyze([fixture('same-day-legitimate-repeats.csv', baseMeta)]);
  assert.equal(result.transactions.length, 2);
  assert.equal(result.duplicates[0].status, 'review');
  assert.match(result.duplicates[0].reason, /candidate, not a confirmed duplicate/i);
});

test('test_unknown_coverage_never_claims_missing', () => {
  const result = Checker.analyze([fixture('coverage-unknown.csv', baseMeta)]);
  assert.equal(result.missing.length, 0);
  assert.equal(result.sourceFiles[0].rows, 2);
});

test('test_balance_chain_reports_cents_and_not_checkable', () => {
  const result = Checker.analyze([fixture('balance-chain-break.csv', { signConvention:'negative-outflow' })]);
  const gap = result.missing.find(item => item.rule === 'balance-chain-break');
  assert.ok(gap);
  assert.equal(gap.differenceCents, -150);
  assert.match(gap.reason, /\$1\.50/);
  const first = fixture('overlap-exact-duplicate.csv', { ...baseMeta, coverageStart:'2026-08-01', coverageEnd:'2026-08-31' });
  const second = fixture('same-day-legitimate-repeats.csv', { ...baseMeta, coverageStart:'2026-09-01', coverageEnd:'2026-09-30' });
  const noBalances = Checker.analyze([first, second]);
  assert.ok(noBalances.missing.some(item => item.rule === 'balance-chain-not-checkable'));
});

test('test_transfer_requires_two_complete_accounts', () => {
  const paired = Checker.analyze([fixture('two-account-transfer-pair.csv', { signConvention:'negative-outflow' })]);
  assert.equal(paired.transferPairs.length, 1);
  assert.equal(paired.transferPairs[0].records.length, 2);
  assert.equal(paired.missing.some(item => item.rule === 'equal-opposite-transfer'), false);
  assert.match(Checker.findingsCSV(paired), /Matched transfer review/);
  const oneSided = Checker.analyze([fixture('transfer-other-side-not-loaded.csv', { signConvention:'negative-outflow' })]);
  assert.equal(oneSided.transferPairs.length, 0);
  assert.equal(oneSided.missing.some(item => item.rule === 'unmatched-transfer-candidate'), false);
});

test('test_anomaly_shows_rule_and_sample', () => {
  const result = Checker.analyze([fixture('payee-history-outlier.csv', baseMeta)]);
  const outlier = result.unusual.find(item => item.rule === 'payee-amount-outlier');
  assert.ok(outlier);
  assert.equal(outlier.sampleSize, 5);
  assert.equal(outlier.sourceRow, 7);
  assert.match(outlier.reason, /prior median/);
  assert.ok(result.unusual.some(item => item.rule === 'first-time-in-these-files' && /selected files/.test(item.reason)));
});

test('test_ambiguous_mapping_fails_closed', () => {
  assert.throws(() => Checker.analyze([fixture('ambiguous-date-and-sign.csv', { ...baseMeta, dateOrder:'auto' })]), /date.*ambiguous/i);
  assert.throws(() => Checker.analyze([fixture('converter-output-qbo3.csv', { accountName:'Household Chequing', currency:'CAD' })]), /sign convention/i);
  const output = Checker.analyze([fixture('converter-output-qbo3.csv', baseMeta)]);
  assert.equal(output.transactions.length, 2);
});

test('test_amount_grouping_and_merged_coverage_are_unambiguous', () => {
  assert.equal(Checker.parseMoney('$1,234.56'), 123456);
  assert.throws(() => Checker.parseMoney('1,23'), /unclear comma grouping/i);
  const a = { ...baseMeta, coverageStart:'2026-01-01', coverageEnd:'2026-12-31' };
  const b = { ...baseMeta, accountName:'Household Chequing', currency:'CAD', signConvention:'negative-outflow', coverageStart:'2026-02-01', coverageEnd:'2026-02-28' };
  const c = { ...baseMeta, accountName:'Household Chequing', currency:'CAD', signConvention:'negative-outflow', coverageStart:'2026-05-01', coverageEnd:'2026-05-31' };
  const result = Checker.analyze([
    fixture('overlap-exact-duplicate.csv', a),
    fixture('same-day-legitimate-repeats.csv', b),
    fixture('same-day-legitimate-repeats.csv', c)
  ]);
  assert.equal(result.missing.some(item => item.rule === 'declared-coverage-gap'), false);
});

test('test_findings_csv_neutralizes_formula_like_cells', () => {
  const hostileName = '=HYPERLINK("https://example.invalid","open").csv';
  const hostileMeta = { accountName:'=1+1', currency:'CAD', signConvention:'negative-outflow' };
  const result = Checker.analyze([
    fixture('overlap-exact-duplicate.csv', hostileMeta),
    { ...fixture('overlap-exact-duplicate.csv', hostileMeta), name:hostileName }
  ]);
  const output = Checker.findingsCSV(result);
  assert.match(output, /'=1\+1/);
  assert.match(output, /'=HYPERLINK/);
});

test('test_findings_csv_uses_coverage_review_category', () => {
  const result = Checker.analyze([fixture('declared-month-gap.csv', baseMeta)]);
  const output = Checker.findingsCSV(result);
  assert.match(output, /Coverage, balance and transfer review/);
  assert.doesNotMatch(output, /Possibly missing/);
});

test('test_date_gap_inside_csv_is_not_itself_a_missing_claim', () => {
  const sparse = {
    name:'sparse-declared-year.csv',
    metadata:baseMeta,
    text:'Account,Date,Description,Amount,Currency,Statement Start,Statement End\nHousehold Chequing,2026-01-03,OPENING ACTIVITY,-1.00,CAD,2026-01-01,2026-12-31\nHousehold Chequing,2026-12-29,CLOSING ACTIVITY,-2.00,CAD,2026-01-01,2026-12-31\n'
  };
  const result = Checker.analyze([sparse]);
  assert.equal(result.missing.some(item => item.rule === 'transaction-date-gap'), false);
  assert.ok(result.missing.some(item => item.rule === 'no-rows-in-declared-month' && item.month === '2026-02'));
});

test('test_no_file_content_leaves_browser_or_persists', () => {
  const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
  const script = readFileSync(join(here, '..', 'checker.js'), 'utf8');
  assert.doesNotMatch(html, /<script[^>]+src\s*=\s*["']https?:/i);
  assert.doesNotMatch(html + script, /\b(?:fetch\s*\(|XMLHttpRequest|sendBeacon|localStorage|sessionStorage|indexedDB)\b/i);
  assert.doesNotMatch(html, /<form\b[^>]*\baction\s*=/i);
  assert.match(html, /type=["']file["']/i);
});
