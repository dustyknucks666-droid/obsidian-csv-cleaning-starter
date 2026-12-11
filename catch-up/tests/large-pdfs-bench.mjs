// Serial conversion and check benchmark: 3 x 80-page (3,360-row) PDFs through /catch-up/, measuring peak Chrome memory and wall time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromeMemoryMb, launch, makePdfs, startServer } from './harness.mjs';

const python = process.env.OBSIDIAN_PYTHON || 'python';
const work = mkdtempSync(join(tmpdir(), 'cu-large-'));
makePdfs(work);

const pdf = name => ({ name, mimeType: 'application/pdf', buffer: readFileSync(join(work, name)) });
const server = await startServer();
const { context, baselinePids } = await launch();
const problems = [], requests = [];
context.on('request', r => requests.push({ url: r.url(), method: r.method(), body: r.postData() }));

try {
  const page = await context.newPage();
  page.on('pageerror', e => problems.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') problems.push('console: ' + m.text().slice(0, 140)); });

  await page.goto(server.origin + '/catch-up/', { waitUntil: 'load' });
  const idleMem = chromeMemoryMb(baselinePids);
  let peakWorkingSetMb = idleMem.workingSetMb;
  let peakPrivateMb = idleMem.privateMb;
  let maxProcesses = idleMem.processes;

  await page.locator('#files').setInputFiles([pdf('large-1.pdf'), pdf('large-2.pdf'), pdf('large-3.pdf')]);
  await page.waitForFunction(() => document.querySelectorAll('.cu-file').length === 3);
  for (const box of await page.locator('.cu-confirm input').all()) await box.check();

  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const m = chromeMemoryMb(baselinePids);
      if (m.workingSetMb > peakWorkingSetMb) peakWorkingSetMb = m.workingSetMb;
      if (m.privateMb > peakPrivateMb) peakPrivateMb = m.privateMb;
      if (m.processes > maxProcesses) maxProcesses = m.processes;
      await new Promise(r => setTimeout(r, 500));
    }
  })();

  const t0 = performance.now();
  await page.locator('#run').click();
  await page.waitForFunction(
    () => /Review ready|Nothing could be checked|Cancelled|could not|error/i.test(document.querySelector('#status').textContent),
    null,
    { timeout: 300000 }
  );
  const elapsedSec = Number(((performance.now() - t0) / 1000).toFixed(2));
  sampling = false;
  await sampler;
  const endMem = chromeMemoryMb(baselinePids);
  if (endMem.workingSetMb > peakWorkingSetMb) peakWorkingSetMb = endMem.workingSetMb;
  if (endMem.privateMb > peakPrivateMb) peakPrivateMb = endMem.privateMb;

  assert.match(await page.locator('#status').innerText(), /Review ready/);
  assert.equal(await page.locator('#converted li.cu-ok').count(), 3);
  assert.equal(await page.locator('#engines iframe').count(), 0, 'all temporary conversion frames removed');
  const convertedText = await page.locator('#converted').innerText();
  assert.equal((convertedText.match(/3360 transaction\(s\) on 80 page\(s\)/g) || []).length, 3);
  assert.match(await page.locator('#summary').innerText(), /10080 rows reviewed across 3 files/);

  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download-pack').click()]);
  const zipPath = join(work, 'large-pack.zip');
  await download.saveAs(zipPath);
  const names = JSON.parse(execFileSync(python, ['-c',
    'import zipfile,sys,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps(z.namelist()))', zipPath], { encoding: 'utf8' }));
  assert.deepEqual(names, [
    'converted/large-1.csv',
    'converted/large-2.csv',
    'converted/large-3.csv',
    'catchup-check-findings.csv',
    'catchup-check-review-report.html'
  ]);
  assert.deepEqual(problems, []);
  assert.ok(requests.every(r => r.method === 'GET' && !r.body));

  console.log('LARGE_PDFS_OK ' + JSON.stringify({
    files: 3,
    pagesEach: 80,
    rowsEach: 3360,
    totalRows: 10080,
    elapsedSec,
    idleWorkingSetMb: idleMem.workingSetMb,
    idlePrivateMb: idleMem.privateMb,
    peakWorkingSetMb,
    peakPrivateMb,
    endWorkingSetMb: endMem.workingSetMb,
    endPrivateMb: endMem.privateMb,
    maxProcesses
  }));
} finally {
  await context.close();
  await server.close();
}
