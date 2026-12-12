import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { launch } from './harness.mjs';

const [baseUrl, pdfPath, csvPath, zipPath] = process.argv.slice(2);
assert.ok(baseUrl && pdfPath && csvPath && zipPath, 'usage: one-product-check.mjs BASE PDF CSV ZIP');
const origin = new URL(baseUrl).origin;
const browser = await launch();
const page = await browser.context.newPage();
const requests = [], errors = [];
browser.context.on('request', request => requests.push({ url: request.url(), method: request.method(), body: request.postData() }));
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });

try {
  const response = await page.goto(baseUrl.replace(/\/$/, '') + '/catch-up/', { waitUntil: 'load' });
  assert.equal(response.status(), 200);
  await page.locator('#files').setInputFiles([pdfPath, csvPath]);
  await page.waitForFunction(() => document.querySelectorAll('.cu-file').length === 2);
  const csv = page.locator('.cu-file').filter({ hasText: 'synthetic-daily.csv' });
  await csv.locator('select').nth(0).selectOption('bank');
  await csv.locator('select').nth(1).selectOption('negative-outflow');
  for (const input of await page.locator('.cu-confirm input').all()) await input.check();
  assert.equal(await page.locator('#run').isDisabled(), false, 'files are ready after review confirmations');
  await page.locator('#run').click();
  await page.waitForFunction(() => /Review ready|Nothing could be checked|could not|error/i.test(document.querySelector('#status').textContent), null, { timeout: 60000 });
  assert.match(await page.locator('#status').innerText(), /Review ready/);
  assert.match(await page.locator('#converted').innerText(), /small-statement\.pdf converted/);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download-pack').click()]);
  assert.equal(download.suggestedFilename(), 'obsidian-catch-up-pack.zip');
  await download.saveAs(zipPath);
  const outside = requests.filter(request => {
    if (request.url.startsWith('blob:') || request.url.startsWith('data:') || request.url.startsWith('about:')) return false;
    return new URL(request.url).origin !== origin;
  });
  assert.deepEqual(outside, [], 'all browser requests stay on the supplied site');
  assert.ok(requests.every(request => request.method === 'GET' && !request.body), 'no request sends data');
  assert.deepEqual(errors, [], 'no console or page errors');
  assert.ok(readFileSync(zipPath).length > 100, 'ZIP download is non-empty');
  console.log('ONE_PRODUCT_BROWSER_OK ' + JSON.stringify({ pages: 1, csvs: 1, requests: requests.length, external: 0, bodies: 0, errors: 0 }));
} finally {
  await page.close();
  await browser.context.close();
}
