import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, '..');
const require = createRequire(import.meta.url);
const Checker = require('../checker.js');
const { chromium } = require('playwright');
const fixtures = join(here, 'fixtures');
const contentTypes = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8' };
const routes = new Map([['/','index.html'], ['/index.html','index.html'], ['/checker.js','checker.js'], ['/style.css','style.css']]);
let requestCount = 0;
const server = createServer((request, response) => {
  requestCount += 1;
  const file = routes.get(new URL(request.url, 'http://127.0.0.1').pathname);
  if (request.method !== 'GET' || !file) { response.writeHead(404); response.end(); return; }
  const path = join(app, file);
  response.writeHead(200, { 'Content-Type':contentTypes[extname(path)], 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' });
  response.end(readFileSync(path));
});
await new Promise((resolveListen, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolveListen);
});

const fixtureNames = readdirSync(fixtures).filter(name => name.toLowerCase().endsWith('.csv')).sort();
assert.equal(fixtureNames.length, 12, 'the report check covers all eleven existing fixtures and one hostile-text fixture');
const visible = value => String(value == null ? '' : value)
  .replace(/\u0009/g, '⟦TAB⟧').replace(/\r/g, '⟦CR⟧').replace(/\n/g, '⟦LF⟧')
  .replace(/\u200e/g, '⟦U+200E LEFT-TO-RIGHT MARK⟧').replace(/\u200f/g, '⟦U+200F RIGHT-TO-LEFT MARK⟧')
  .replace(/\u202a/g, '⟦U+202A LEFT-TO-RIGHT EMBEDDING⟧').replace(/\u202b/g, '⟦U+202B RIGHT-TO-LEFT EMBEDDING⟧')
  .replace(/\u202c/g, '⟦U+202C POP DIRECTIONAL FORMATTING⟧').replace(/\u202d/g, '⟦U+202D LEFT-TO-RIGHT OVERRIDE⟧')
  .replace(/\u202e/g, '⟦U+202E RIGHT-TO-LEFT OVERRIDE⟧');
const postLoadRequests = [];
const pageErrors = [];
let browser;
let reportTempDir;
try {
  reportTempDir = mkdtempSync(join(tmpdir(), 'catchup-monthly-report-'));
  const executablePath = process.env.STATEMENT_BROWSER || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  browser = await chromium.launch({ headless:true, executablePath });
  const context = await browser.newContext({ acceptDownloads:true });
  await context.addInitScript(() => {
    window.__catchupStorageWrites = 0;
    window.__catchupDatabaseWrites = 0;
    for (const method of ['setItem','removeItem','clear']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (...args) {
        window.__catchupStorageWrites += 1;
        return Reflect.apply(original, this, args);
      };
    }
    const database = window.indexedDB;
    if (database) Object.defineProperty(window, 'indexedDB', {
      configurable:true,
      get() {
        return new Proxy(database, { get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property === 'open' || property === 'deleteDatabase') return (...args) => {
            window.__catchupDatabaseWrites += 1;
            return Reflect.apply(value, target, args);
          };
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      }
    });
    if (globalThis.IDBDatabase) {
      const originalTransaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (storeNames, mode, ...options) {
        if (mode === 'readwrite') window.__catchupDatabaseWrites += 1;
        return Reflect.apply(originalTransaction, this, [storeNames, mode, ...options]);
      };
    }
  });
  const page = await context.newPage();
  let loaded = false;
  page.on('request', request => { if (loaded) postLoadRequests.push(request.url()); });
  page.on('pageerror', error => pageErrors.push(error.message));
  const address = `http://127.0.0.1:${server.address().port}/`;
  await page.goto(address, { waitUntil:'load' });
  loaded = true;

  let hostileDisplayName = '';
  let screenshotSaved = false;
  for (const fixtureName of fixtureNames) {
    const bytes = readFileSync(join(fixtures, fixtureName));
    const isHostile = fixtureName === 'hostile-report-text.csv';
    const uploadName = isHostile ? '\t\r=+ - @hostile-<script>.csv' : fixtureName;
    const metadata = { accountName:'Household Chequing', currency:'CAD', signConvention:'negative-outflow', dateOrder:fixtureName === 'ambiguous-date-and-sign.csv' ? 'MDY' : 'auto' };
    await page.locator('#files').setInputFiles({ name:uploadName, mimeType:'text/csv', buffer:bytes });
    const actualName = await page.locator('#files').evaluate(input => input.files[0].name);
    if (isHostile) hostileDisplayName = actualName;
    await page.locator('#account-0').fill(metadata.accountName);
    await page.locator('#currency-0').fill(metadata.currency);
    await page.locator('#sign-0').selectOption(metadata.signConvention);
    await page.locator(`#date-order-0`).selectOption(metadata.dateOrder);
    await page.locator('#analyze').click();
    await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('Review ready'));

    const expected = Checker.analyze([{ name:actualName, data:new Uint8Array(bytes), metadata }]);
    assert.equal(await page.locator('#duplicates .review-item').count(), expected.duplicates.length, `${fixtureName}: duplicate findings should match`);
    assert.equal(await page.locator('#unusual .review-item').count(), expected.unusual.length, `${fixtureName}: unusual findings should match`);
    assert.equal(await page.locator('#missing .review-item').count(), expected.missing.length + expected.transferPairs.length, `${fixtureName}: coverage and transfer findings should match`);

    const downloadPromise = page.waitForEvent('download');
    await page.locator('#download-report').click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), 'catchup-check-review-report.html');
    const downloadedPath = join(reportTempDir, `report-${fixtureName.replace(/[^A-Za-z0-9_.-]/g, '_')}.html`);
    await download.saveAs(downloadedPath);
    const reportSource = readFileSync(downloadedPath, 'utf8');
    assert.match(reportSource, /Catch-up Check review report/);
    assert.match(reportSource, /What this report does not show/);
    assert.match(reportSource, /No finding proves a missing transaction, a duplicate or an error\./);
    assert.match(reportSource, /The checks ran only on the files listed in this report\./);
    assert.match(reportSource, /No ledger was compared\./);
    assert.match(reportSource, /Checked locally by OBSIDIAN Catch-up Check\. No file left this computer\./);
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.ok(reportSource.includes(`Raw-byte SHA-256: ${hash}`), `${fixtureName}: hash must equal the exact fixture bytes`);
    assert.doesNotMatch(reportSource, /<(?:script|img|iframe|link|object|embed)\b/i, `${fixtureName}: report must not contain active or external elements`);

    const expectedFindings = [
      ...expected.duplicates.map(item => ({ item })),
      ...expected.unusual.map(item => ({ item })),
      ...expected.missing.map(item => ({ item })),
      ...expected.transferPairs.map(item => ({ item }))
    ];
    const reportPage = await context.newPage();
    let reportLoaded = false;
    reportPage.on('request', request => { if (reportLoaded) postLoadRequests.push(request.url()); });
    reportPage.on('pageerror', error => pageErrors.push(error.message));
    await reportPage.goto(pathToFileURL(downloadedPath).href, { waitUntil:'load' });
    reportLoaded = true;
    const reportText = await reportPage.locator('body').innerText();
    assert.match(reportText, /Catch-up Check review report/);
    assert.match(reportText, /Generated: .+/);
    assert.match(reportText, /Page version: Catch-up Check · Beta/);
    assert.match(reportText, /reviewed by: ____/);
    assert.ok(reportText.includes(visible(actualName)), `${fixtureName}: report must show the selected file name as text`);
    const fileDates = expected.transactions.map(tx => tx.date).sort();
    assert.ok(reportText.includes(`Rows: ${expected.transactions.length}`), `${fixtureName}: report must show its transaction row count`);
    assert.ok(reportText.includes(`First transaction date: ${fileDates[0]}; last transaction date: ${fileDates.at(-1)}`), `${fixtureName}: report must show the first and last transaction dates`);
    const fileCoverage = [...new Map(expected.transactions.filter(tx => tx.coverage).map(tx => [`${tx.coverage.start}/${tx.coverage.end}`, `${tx.coverage.start} to ${tx.coverage.end}`])).values()].sort();
    assert.ok(reportText.includes(`Declared coverage: ${fileCoverage.length ? fileCoverage.join('; ') : 'not declared'}`), `${fixtureName}: report must show declared coverage or say none was declared`);
    for (const { item } of expectedFindings) {
      assert.ok(reportText.includes(`Rule: ${item.rule}`), `${fixtureName}: report must include ${item.rule}`);
      assert.ok(reportText.includes(`Finding: ${visible(item.reason)}`), `${fixtureName}: report must include the finding reason for ${item.rule}`);
      const records = Array.isArray(item.records) ? item.records : (item.sourceFile && item.sourceRow ? [item] : []);
      for (const record of records) {
        const expectedRow = `Source file: ${visible(record.sourceFile)}; row: ${record.sourceRow}; date: ${record.date}; description: ${visible(record.description)}; amount: ${Checker.formatCents(record.amountCents)}.`;
        assert.ok(reportText.includes(expectedRow), `${fixtureName}: report must include source row ${record.sourceRow} for ${item.rule}`);
      }
      if (!records.length) assert.match(reportText, /row: none \(coverage or balance check has no applicable transaction row\)/, `${fixtureName}: source-free coverage finding must be labelled honestly`);
    }
    for (const rule of expected.rulesRun) {
      const findingCount = expectedFindings.filter(({ item }) => item.rule === rule).length;
      assert.ok(reportText.includes(`${rule}: ${Checker.RULE_DESCRIPTIONS[rule]} Findings: ${findingCount}.`), `${fixtureName}: report must describe ${rule} and show its finding count`);
    }
    assert.equal(await reportPage.locator('script, img, iframe, link, object, embed').count(), 0, `${fixtureName}: opened report must have no active or external elements`);
    assert.equal(await reportPage.evaluate(() => window.__reportExecuted), undefined, `${fixtureName}: hostile content must not execute`);
    assert.deepEqual(await reportPage.evaluate(() => ({ storage:window.__catchupStorageWrites, database:window.__catchupDatabaseWrites })), { storage:0, database:0 }, `${fixtureName}: opening the report must not write browser storage`);
    if (isHostile) {
      assert.ok(reportText.includes('<script>window.__reportExecuted=1</script>'));
      assert.ok(reportText.includes('<img src=x onerror="window.__reportExecuted=2">'));
      assert.ok(reportText.includes('⟦U+200F RIGHT-TO-LEFT MARK⟧'));
      assert.ok(reportText.includes('⟦U+202E RIGHT-TO-LEFT OVERRIDE⟧'));
      assert.ok(reportText.includes('=1+1') && reportText.includes('+CMD') && reportText.includes('-1+1') && reportText.includes('@SUM'));
      assert.ok(reportText.includes('⟦TAB⟧⟦CR⟧=+ - @hostile-<script>.csv'), `hostile filename should visibly identify control characters: ${hostileDisplayName}`);
    }

    await reportPage.setViewportSize({ width:375, height:812 });
    await reportPage.emulateMedia({ media:'screen' });
    const mobile = await reportPage.evaluate(() => ({ width:document.documentElement.clientWidth, scroll:document.documentElement.scrollWidth }));
    assert.ok(mobile.scroll <= mobile.width, `${fixtureName}: mobile report has horizontal overflow (${mobile.scroll} > ${mobile.width})`);
    await reportPage.setViewportSize({ width:794, height:1123 });
    await reportPage.emulateMedia({ media:'print' });
    const print = await reportPage.evaluate(() => ({ width:document.documentElement.clientWidth, scroll:document.documentElement.scrollWidth }));
    assert.ok(print.scroll <= print.width, `${fixtureName}: A4 print report has horizontal overflow (${print.scroll} > ${print.width})`);
    if (fixtureName === 'overlap-exact-duplicate.csv') {
      mkdirSync(join(here, 'artifacts'), { recursive:true });
      await reportPage.emulateMedia({ media:'screen' });
      await reportPage.setViewportSize({ width:1280, height:900 });
      await reportPage.screenshot({ path:join(here, 'artifacts', 'monthly-review-report.png'), fullPage:true });
      screenshotSaved = true;
    }
    await reportPage.close();
  }

  const browserCounts = await page.evaluate(() => ({ storage:window.__catchupStorageWrites, database:window.__catchupDatabaseWrites }));
  assert.deepEqual(browserCounts, { storage:0, database:0 });
  assert.deepEqual(postLoadRequests, [], 'analysis, report generation, downloads, and opening reports must make zero post-load network requests');
  assert.deepEqual(pageErrors, [], 'page and report documents must not raise browser errors');
  assert.ok(screenshotSaved, 'a report screenshot from the synthetic duplicate fixture must be saved');
  assert.ok(requestCount >= 3, 'local server should serve the page, stylesheet, and checker');
  await context.close();
  console.log(`REPORT_UI_OK fixtures=${fixtureNames.length}; hashes=${fixtureNames.length}; hostileText=PASS; postLoadRequests=${postLoadRequests.length}; storageWrites=${browserCounts.storage}; indexedDbWrites=${browserCounts.database}; mobileOverflow=0; printOverflow=0; screenshot=tests/artifacts/monthly-review-report.png`);
} finally {
  if (browser) await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
  if (reportTempDir) {
    const resolvedTemp = resolve(tmpdir());
    const target = resolve(reportTempDir);
    if (target.startsWith(`${resolvedTemp}${sep}`) && basename(target).startsWith('catchup-monthly-report-')) rmSync(target, { recursive:true, force:true });
  }
}
