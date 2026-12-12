// End-to-end checks for the OBSIDIAN Catch-up front door and the two embed hooks. One browser, one page at a time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, makePdfs, startServer } from './harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const artifacts = join(here, 'artifacts');
mkdirSync(artifacts, { recursive: true });
const python = process.env.OBSIDIAN_PYTHON || 'python';
const work = mkdtempSync(join(tmpdir(), 'cu-ui-'));
makePdfs(work);

const CANARY = 'ZETA-CANARY-8842';
const csvA = `Date,Description,Amount\r\n2026-01-03,${CANARY} COFFEE,-12.50\r\n2026-01-09,PAYROLL,2000.00\r\n2026-01-15,UTILITIES,-90.10\r\n`;
const csvB = `Date,Description,Amount\r\n2026-02-03,${CANARY} COFFEE,-12.50\r\n2026-02-09,PAYROLL,2000.00\r\n`;
const asFile = (name, data, mimeType = 'text/csv') => ({ name, mimeType, buffer: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') });
const pdf = name => asFile(name, readFileSync(join(work, name)), 'application/pdf');
const fakeWorkbook = asFile('notes.xlsx', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('not really a workbook')]), 'application/octet-stream');

const server = await startServer();
const { context, profile } = await launch();
const requests = [], problems = [];
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.origin });
await context.addInitScript(() => {
  const original = Storage.prototype.setItem;
  Storage.prototype.setItem = function (...args) {
    window.__storageWrites = (window.__storageWrites || 0) + 1;
    return original.apply(this, args);
  };
});
context.on('request', r => requests.push({ url: r.url(), method: r.method(), body: r.postData() }));
const watch = page => {
  page.on('pageerror', e => problems.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') problems.push('console: ' + m.text().slice(0, 140) + ' @ ' + JSON.stringify(m.location())); });
};
const results = {};
const zipNames = path => JSON.parse(execFileSync(python, ['-c',
  'import zipfile,sys,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps([[n,z.read(n).decode("utf-8")] for n in z.namelist()]))', path], { encoding: 'utf8' }));

async function openCatchUp(page) {
  await page.goto(server.origin + '/catch-up/', { waitUntil: 'load' });
  assert.match(await page.locator('#pdf-note').innerText(), /PDF statements: deposit accounts only for now \(not credit-card PDFs\)\./);
}
async function confirmAll(page) {
  for (const box of await page.locator('.cu-confirm input').all()) await box.check();
}
async function runAndWait(page) {
  await page.locator('#run').click();
  try {
    await page.waitForFunction(() => /Review ready|Nothing could be checked|Cancelled|could not|error|must|Row \d/i.test(document.querySelector('#status').textContent), null, { timeout: 60000 });
  } catch (error) {
    console.log('STATUS AT TIMEOUT: ' + (await page.locator('#status').innerText()));
    throw error;
  }
}
async function downloadZip(page, label) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download-pack').click()]);
  assert.equal(download.suggestedFilename(), 'obsidian-catch-up-pack.zip');
  const path = join(work, label + '.zip');
  await download.saveAs(path);
  return zipNames(path);
}

try {
  /* ---------- hooks: same origin answers, other origins and top-level pages are ignored ---------- */
  const probe = async ({ path, tool, request, replyType, fileBytes, fileName, fileType, waitMs }) => {
    const frame = document.createElement('iframe'); frame.src = path; document.body.append(frame);
    const seen = [];
    window.addEventListener('message', e => seen.push({ origin: e.origin, data: e.data }));
    await new Promise(r => setTimeout(r, waitMs.ready));
    const file = new File([new Uint8Array(fileBytes)], fileName, { type: fileType });
    frame.contentWindow.postMessage({ ...request, id: 7, file }, '*');
    await new Promise(r => setTimeout(r, waitMs.reply));
    return seen.map(m => ({ origin: m.origin, type: m.data && m.data.type, tool: m.data && m.data.tool, id: m.data && m.data.id, ok: m.data && m.data.ok, csv: m.data && m.data.csv, checks: m.data && m.data.checks, reason: m.data && m.data.reason }));
  };
  const smallPdf = [...readFileSync(join(work, 'small-statement.pdf'))];
  const csvBytes = [...Buffer.from(csvA)];
  const converterCall = { path: '/pdf-to-csv/?embed=1', tool: 'pdf-to-csv', request: { type: 'obsidian-convert', order: 'explicit' }, replyType: 'obsidian-convert-result',
    fileBytes: smallPdf, fileName: 'small-statement.pdf', fileType: 'application/pdf', waitMs: { ready: 4000, reply: 8000 } };
  const liteCall = { path: '/dataproof-lite/?embed=1', tool: 'dataproof-lite', request: { type: 'obsidian-clean' }, replyType: 'obsidian-clean-result',
    fileBytes: csvBytes, fileName: 'a.csv', fileType: 'text/csv', waitMs: { ready: 3000, reply: 3000 } };

  let page = await context.newPage(); watch(page);
  await page.goto(server.origin + '/catch-up/tests/host.html');
  let seen = await page.evaluate(probe, converterCall);
  assert.ok(seen.some(m => m.type === 'obsidian-ready' && m.tool === 'pdf-to-csv' && m.origin === server.origin), 'converter announces itself to a same-origin parent');
  const reply = seen.find(m => m.type === 'obsidian-convert-result' && m.id === 7);
  assert.ok(reply && reply.ok === true, 'converter answers a same-origin parent: ' + JSON.stringify(reply));
  assert.equal(reply.csv, 'Date,Description,Amount\r\n04/01/2026,Demo fare,-4.25\r\n05/01/2026,Demo refund,12.50\r\n');
  assert.deepEqual(reply.checks, { reconciliation: 'PASS', running: 'PASS', sections: null });
  seen = await page.evaluate(probe, liteCall);
  const clean = seen.find(m => m.type === 'obsidian-clean-result' && m.id === 7);
  assert.ok(clean && clean.ok === true && /^Date,Description,Amount/.test(clean.csv), 'Lite answers a same-origin parent');
  await page.close();

  // Another origin (localhost versus 127.0.0.1) gets no answer at all.
  page = await context.newPage(); watch(page);
  await page.goto(`http://localhost:${server.port}/catch-up/tests/host.html`);
  for (const call of [{ ...converterCall, path: `${server.origin}/pdf-to-csv/?embed=1` }, { ...liteCall, path: `${server.origin}/dataproof-lite/?embed=1` }]) {
    seen = await page.evaluate(probe, call);
    assert.deepEqual(seen, [], 'a page from another origin must receive nothing: ' + JSON.stringify(seen));
  }
  await page.close();

  // A tool page that is not framed ignores the hook completely.
  for (const [path, request, replyType] of [['/pdf-to-csv/', { type: 'obsidian-convert' }, 'obsidian-convert-result'], ['/dataproof-lite/', { type: 'obsidian-clean' }, 'obsidian-clean-result']]) {
    page = await context.newPage(); watch(page);
    await page.goto(server.origin + path);
    const heard = await page.evaluate(async ({ request, replyType }) => {
      const out = [];
      window.addEventListener('message', e => { if (e.data && (e.data.type === replyType || e.data.type === 'obsidian-ready')) out.push(e.data.type); });
      window.postMessage({ ...request, id: 1, file: new File(['x'], 'x.pdf') }, location.origin);
      await new Promise(r => setTimeout(r, 1500));
      return out;
    }, { request, replyType });
    assert.deepEqual(heard, [], path + ' must stay inert when it is not framed');
    await page.close();
  }
  results.hooks = 'PASS';

  /* ---------- the flow: one PDF and two CSVs ---------- */
  page = await context.newPage(); watch(page);
  await openCatchUp(page);
  await page.locator('#files').setInputFiles([pdf('small-statement.pdf'), asFile('a.csv', csvA), asFile('b.csv', csvB), fakeWorkbook]);
  await page.waitForFunction(() => document.querySelectorAll('.cu-file').length === 4);
  assert.match(await page.locator('#total').innerText(), /Total 4 files \(1 PDF, 2 CSV\), .* MiB\. Largest PDF .* of 15 MiB\./);
  assert.equal(await page.locator('.cu-file.rejected').count(), 1);
  assert.match(await page.locator('.cu-file.rejected').innerText(), /Excel workbook/);
  assert.ok(await page.locator('#run').isDisabled(), 'running needs the person to confirm each file');
  assert.equal(await page.locator('.cu-file:not(.rejected) select').first().inputValue(), 'explicit');
  const typeGuess = await page.locator('.cu-file', { hasText: 'a.csv' }).locator('select').first().inputValue();
  assert.equal(typeGuess, 'bank');
  await confirmAll(page);
  assert.ok(await page.locator('#run').isEnabled());
  await runAndWait(page);
  assert.match(await page.locator('#status').innerText(), /Review ready/);
  assert.equal(await page.locator('#missing-request-section').isHidden(), true,
    'empty-case fixture findings: ' + await page.locator('#missing').innerText() + '\nrequest: ' + await page.locator('#missing-request-message').inputValue());
  assert.match(await page.locator('#converted').innerText(), /small-statement\.pdf converted[\s\S]*2 transaction\(s\) on 1 page\(s\)[\s\S]*Statement reconciliation: PASS\. Running balances: PASS/);
  const withoutClean = await downloadZip(page, 'no-clean');
  assert.deepEqual(withoutClean.map(e => e[0]), ['converted/small-statement.csv', 'catchup-check-findings.csv', 'catchup-check-review-report.html']);
  assert.equal(withoutClean[0][1], 'Date,Description,Amount\r\n04/01/2026,Demo fare,-4.25\r\n05/01/2026,Demo refund,12.50\r\n');
  assert.match(withoutClean[2][1], /OBSIDIAN Catch-up review report/);
  assert.match(withoutClean[2][1], /small-statement\.pdf → small-statement\.csv/);
  assert.ok(withoutClean[1][1].includes('Rule') || withoutClean[1][1].length > 0, 'findings CSV is present');
  results.zipWithoutClean = withoutClean.map(e => e[0]);

  // The PDF handle was dropped after conversion; clean copies need the CSVs again, so add everything afresh.
  await page.reload();
  await openCatchUp(page);
  await page.locator('#files').setInputFiles([pdf('small-statement.pdf'), asFile('a.csv', csvA), asFile('b.csv', csvB)]);
  await page.waitForFunction(() => document.querySelectorAll('.cu-file').length === 3);
  await confirmAll(page);
  await page.locator('#clean-on').check();
  await runAndWait(page);
  assert.match(await page.locator('#status').innerText(), /Review ready/);
  assert.match(await page.locator('#cleaned').innerText(), /a\.csv: cleaned copy made[\s\S]*The original is unchanged/);
  const withClean = await downloadZip(page, 'clean');
  assert.deepEqual(withClean.map(e => e[0]), ['converted/small-statement.csv', 'cleaned/cleaned-a.csv', 'cleaned/cleaned-b.csv', 'catchup-check-findings.csv', 'catchup-check-review-report.html']);
  assert.ok(!withClean.some(e => e[0] === 'missing-items-request.txt'), 'no request file is added without a gap or break');
  assert.match(withClean[1][1], /^Date,Description,Amount/);
  assert.match(withClean[1][1], new RegExp(CANARY));
  results.zipWithClean = withClean.map(e => e[0]);
  await page.close();

  /* ---------- a blocked statement stays blocked and out of the ZIP ---------- */
  page = await context.newPage(); watch(page);
  await openCatchUp(page);
  await page.locator('#files').setInputFiles([pdf('small-statement.pdf'), pdf('blocked-statement.pdf'), asFile('a.csv', csvA)]);
  await page.waitForFunction(() => document.querySelectorAll('.cu-file').length === 3);
  await confirmAll(page);
  await runAndWait(page);
  assert.match(await page.locator('#status').innerText(), /Review ready/);
  const blockedText = await page.locator('#converted li.cu-blocked').innerText();
  assert.match(blockedText, /blocked-statement\.pdf was not converted/);
  assert.match(blockedText, /balance check failed/);
  assert.equal(await page.locator('#converted li.cu-ok').count(), 1);
  const blockedZip = await downloadZip(page, 'blocked');
  assert.deepEqual(blockedZip.map(e => e[0]), ['converted/small-statement.csv', 'catchup-check-findings.csv', 'catchup-check-review-report.html']);
  assert.ok(!blockedZip.some(e => /blocked/i.test(e[0])), 'the blocked statement must not be in the ZIP');
  assert.match(blockedZip[2][1], /blocked-statement\.pdf \(not converted\)/);
  results.blocked = blockedText.split('\n').slice(0, 2).join(' | ');
  await page.close();

  /* ---------- samples, layout, focus ---------- */
  page = await context.newPage(); watch(page);
  await openCatchUp(page);
  await page.locator('#try-samples').click();
  await page.waitForFunction(() => /Review ready|could not/i.test(document.querySelector('#status').textContent), null, { timeout: 60000 });
  assert.match(await page.locator('#status').innerText(), /Review ready/);
  assert.equal(await page.locator('#sample-notice').isVisible(), true);
  const planted = {
    duplicates: await page.locator('#duplicates .review-item').count(),
    missing: await page.locator('#missing .review-item').count(),
    unusual: await page.locator('#unusual .review-item').count()
  };
  assert.deepEqual(planted, { duplicates: 1, missing: 5, unusual: 8 });
  const missingText = await page.locator('#missing').innerText();
  assert.match(missingText, /balance-chain-break/);
  assert.match(missingText, /declared-coverage-gap/);
  assert.match(missingText, /unmatched-transfer-candidate/);
  assert.equal((missingText.match(/Matched transfer candidate/g) || []).length, 2);
  assert.ok(planted.duplicates + (planted.missing) === 6, 'six planted findings: 1 duplicate, 3 coverage/balance/transfer, 2 matched transfers');
  assert.match(await page.locator('#unusual').innerText(), /First time this payee appears/);
  const expectedGap = 'Maple Street Bakery Chequing: statements covering 2026-09-01 to 2026-09-10 (or a note that the account had no activity then).';
  const expectedBreak = 'Maple Street Bakery Chequing: the statement(s) between 2026-07-31 and 2026-08-01. The closing and opening balances differ by $60.00.';
  const requestBox = page.locator('#missing-request-message');
  assert.equal(await page.locator('#missing-request-section').isVisible(), true);
  const requestText = await requestBox.inputValue();
  assert.match(requestText, /^Hi \[client name\],\n\nTo finish your catch-up, I still need:\n/);
  assert.match(requestText, /\n\nThank you,\n\[your name\]$/);
  const requestLines = requestText.split('\n').filter(line => line.startsWith('Maple Street Bakery'));
  assert.equal(requestLines.length, 2, 'request contains exactly the two coverage/balance lines and omits transfer prompts');
  assert.deepEqual(new Set(requestLines), new Set([expectedGap, expectedBreak]));
  await page.locator('#copy-missing-request').click();
  await page.waitForFunction(() => document.querySelector('#missing-request-status').textContent === 'Message copied.');
  assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), requestText,
    'Copy message writes the editable request to the clipboard');
  const requestZip = await downloadZip(page, 'missing-items-request');
  const requestEntry = requestZip.find(e => e[0] === 'missing-items-request.txt');
  assert.ok(requestEntry, 'ZIP includes the missing-items-request.txt file');
  assert.equal(requestEntry[1], requestText);
  results.samples = `planted findings=${planted.duplicates + planted.missing}; first-time notes=${planted.unusual}`;

  /* ---------- hostile confirmed account text stays inert ---------- */
  const hostileName = '<img src=x onerror=alert(1)>';
  const sampleNames = ['sample-chequing.csv', 'sample-savings.csv', 'sample-visa.csv'];
  const hostileFiles = sampleNames.map(name => {
    const source = readFileSync(join(here, '..', '..', 'catchup-check', 'samples', name), 'utf8');
    return asFile(name, source.replaceAll('Maple Street Bakery Chequing', hostileName));
  });
  await page.reload();
  await openCatchUp(page);
  await page.locator('#files').setInputFiles(hostileFiles);
  await page.waitForFunction(() => document.querySelectorAll('.cu-file').length === 3);
  for (const card of await page.locator('.cu-file').all()) await card.locator('select').nth(1).selectOption('negative-outflow');
  await confirmAll(page);
  await runAndWait(page);
  assert.match(await page.locator('#status').innerText(), /Review ready/);
  const hostileRequest = await page.locator('#missing-request-message').inputValue();
  assert.ok(hostileRequest.includes(`${hostileName}: statements covering`));
  assert.ok(hostileRequest.includes(`${hostileName}: the statement(s) between`));
  assert.equal(await page.locator('#missing-request-section img').count(), 0, 'account names are inserted as text, never HTML');
  assert.equal(await page.evaluate(() => window.__storageWrites || 0), 0, 'building the request performs no storage writes');
  results.requestSafety = 'hostile account name remained plain text; 0 storage writes';

  for (const [width, name] of [[375, 'catch-up-375.png'], [768, null], [1440, 'catch-up-1440.png']]) {
    await page.setViewportSize({ width, height: width === 375 ? 800 : 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways scrolling at ${width}px (overflow ${overflow})`);
    if (name) await page.screenshot({ path: join(artifacts, name), fullPage: true });
  }
  await page.setViewportSize({ width: 375, height: 800 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.keyboard.press('Tab');
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('Tab');
  const focus = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return { tag: document.activeElement.tagName, outline: s.outlineStyle, width: parseFloat(s.outlineWidth) }; });
  assert.ok(focus.outline !== 'none' && focus.width >= 2, 'keyboard focus is visible: ' + JSON.stringify(focus));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const motion = await page.evaluate(() => [...document.querySelectorAll('a, button')].every(el => getComputedStyle(el).transitionDuration.split(',').every(v => parseFloat(v) === 0)));
  assert.ok(motion, 'reduced motion removes transitions');
  results.layout = 'no overflow at 375/768/1440; focus visible; reduced motion honoured';
  await page.close();

  /* ---------- privacy and console ---------- */
  const hosts = new Set(requests.filter(r => !r.url.startsWith('data:') && !r.url.startsWith('blob:') && !r.url.startsWith('about:')).map(r => new URL(r.url).host));
  const outside = [...hosts].filter(h => h !== `127.0.0.1:${server.port}` && h !== `localhost:${server.port}`);
  assert.deepEqual(outside, [], 'only this site\'s own static files may load');
  assert.ok(requests.every(r => !['POST', 'PUT', 'PATCH'].includes(r.method) && !r.body), 'no request carries a body');
  assert.ok(requests.every(r => !r.url.includes(CANARY) && !decodeURIComponent(r.url).includes(CANARY)), 'no URL carries file text');
  assert.ok(requests.every(r => !r.url.includes(encodeURIComponent(hostileName)) && !decodeURIComponent(r.url).includes(hostileName)), 'no URL carries the confirmed hostile account name');
  assert.ok(server.log.every(r => r.method === 'GET' && !r.path.includes(CANARY)));
  assert.deepEqual(problems, [], 'no console or page errors');
  results.privacy = `${requests.length} requests, all GET to this site; 0 bodies; 0 canary hits; hosts=${[...hosts].join(',')}`;
  results.console = 'no errors';
  console.log('CATCH_UP_UI_OK ' + JSON.stringify(results));
} finally {
  await context.close();
  await server.close();
}
