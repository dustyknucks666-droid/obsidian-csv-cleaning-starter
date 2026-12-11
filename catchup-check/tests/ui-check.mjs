import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, '..');
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const fixture = name => join(here, 'fixtures', name);
const contentTypes = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.csv':'text/csv; charset=utf-8', '.zip':'application/zip' };
const routes = new Map([
  ['/','index.html'], ['/index.html','index.html'], ['/checker.js','checker.js'], ['/style.css','style.css'],
  ['/samples/sample-chequing.csv','samples/sample-chequing.csv'],
  ['/samples/sample-savings.csv','samples/sample-savings.csv'],
  ['/samples/sample-visa.csv','samples/sample-visa.csv'],
  ['/samples/catchup-samples.zip','samples/catchup-samples.zip']
]);
let requestCount = 0;
const servedPaths = [];
const server = createServer((request, response) => {
  requestCount += 1;
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
  servedPaths.push(pathname);
  const file = routes.get(pathname);
  if (request.method !== 'GET' || !file) { response.writeHead(404); response.end(); return; }
  const path = join(app, file);
  response.writeHead(200, {
    'Content-Type': contentTypes[extname(path)],
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(readFileSync(path));
});

await new Promise((resolveListen, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolveListen);
});

let browser;
try {
  const executablePath = process.env.STATEMENT_BROWSER;
  assert.ok(executablePath, 'STATEMENT_BROWSER must point to the locally installed Chrome executable.');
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
  });
  const page = await context.newPage();
  const postLoadRequests = [];
  const pageErrors = [];
  let loaded = false;
  page.on('request', request => { if (loaded) postLoadRequests.push(request.url()); });
  page.on('pageerror', error => pageErrors.push(error.message));
  const address = `http://127.0.0.1:${server.address().port}/`;
  await page.goto(address, { waitUntil:'load' });
  loaded = true;

  await page.locator('#files').setInputFiles(fixture('overlap-exact-duplicate.csv'));
  await page.locator('#account-0').fill('Household Chequing');
  await page.locator('#currency-0').fill('CAD');
  await page.locator('#sign-0').selectOption('negative-outflow');
  await page.locator('#analyze').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('Review ready'));
  assert.equal(await page.locator('#duplicates .review-item').count(), 1, 'duplicate fixture should retain and flag both rows');
  assert.match(await page.locator('#duplicates').innerText(), /candidate, not a confirmed duplicate/i);
  mkdirSync(join(here, 'artifacts'), { recursive:true });
  await page.screenshot({ path:join(here, 'artifacts', 'duplicate-review.png'), fullPage:true });

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#download').click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), 'catchup-check-findings.csv');
  const downloadedPath = await download.path();
  assert.ok(downloadedPath, 'the synthetic findings download should be readable by the test');
  const downloadedCsv = readFileSync(downloadedPath, 'utf8');
  assert.match(downloadedCsv, /Likely duplicate/);
  assert.match(downloadedCsv, /same-transaction-signature/);

  await page.locator('#files').setInputFiles(fixture('two-account-transfer-pair.csv'));
  await page.locator('#sign-0').selectOption('negative-outflow');
  await page.locator('#analyze').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('Review ready'));
  const missingList = await page.locator('#missing').innerText();
  assert.match(missingList, /Matched transfer candidate/);
  assert.match(missingList, /review, not a missing-item claim/);
  assert.doesNotMatch(missingList, /equal-opposite-transfer[^\n]*Possibly missing/i);
  await page.screenshot({ path:join(here, 'artifacts', 'transfer-review.png'), fullPage:true });

  await page.locator('#try-samples').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('Review ready'));
  assert.equal(await page.locator('#sample-notice').innerText(), 'Sample data: made-up accounts, not real statements.');
  assert.equal(await page.locator('#file-options fieldset').count(), 3);
  assert.equal(await page.locator('#duplicates .review-item').count(), 1);
  assert.equal(await page.locator('#missing .review-item').count(), 5);
  assert.equal(await page.locator('#unusual .review-item').count(), 21);
  const sampleFindings = await page.locator('#missing').innerText();
  for (const rule of ['declared-coverage-gap','balance-chain-break','unmatched-transfer-candidate']) assert.match(sampleFindings, new RegExp(rule));
  assert.equal((sampleFindings.match(/Matched transfer candidate/g) || []).length, 2);
  assert.match(sampleFindings, /Maple Street Bakery Savings/);
  assert.match(sampleFindings, /Maple Street Bakery Visa/);
  const sampleLink = page.locator('#download-samples');
  assert.equal(await sampleLink.getAttribute('href'), './samples/catchup-samples.zip');
  const sampleZipPromise = page.waitForEvent('download');
  await sampleLink.click();
  const sampleZip = await sampleZipPromise;
  assert.equal(sampleZip.suggestedFilename(), 'catchup-samples.zip');
  console.log('SAMPLE_BUTTON_OK structuralFindings=6; informationalFirstTime=21; sampleFiles=3; zipDownload=PASS');

  const browserCounts = await page.evaluate(() => ({ storage:window.__catchupStorageWrites, database:window.__catchupDatabaseWrites }));
  assert.deepEqual(browserCounts, { storage:0, database:0 });
  const postLoadPaths = postLoadRequests.map(url => new URL(url).pathname).sort();
  assert.deepEqual(postLoadPaths, [
    '/samples/sample-chequing.csv', '/samples/sample-savings.csv', '/samples/sample-visa.csv'
  ], 'only the three fictional CSVs may be fetched for sample analysis');
  assert.ok(servedPaths.includes('/samples/catchup-samples.zip'), 'the download link must retrieve the ZIP from this same site');
  assert.deepEqual(pageErrors, [], 'the page must not raise browser errors');
  assert.ok(requestCount >= 3, 'the local server should have served the page, stylesheet, and checker');
  console.log(`PLAYWRIGHT_UI_PRIVACY_OK localRequests=${requestCount}; sampleRequests=${postLoadRequests.length}; storageWrites=${browserCounts.storage}; indexedDbWrites=${browserCounts.database}; downloadedCsvRows=${downloadedCsv.trim().split(/\r?\n/).length - 1}; screenshots=2`);
  await context.close();
} finally {
  if (browser) await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
}
