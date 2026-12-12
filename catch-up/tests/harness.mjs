// Shared helpers for the OBSIDIAN Catch-up tests: a static server for the worktree, a request log, and Chrome launch.
import { createServer } from 'node:http';
import { readFileSync, statSync, existsSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
export const siteRoot = resolve(here, '..', '..');
const require = createRequire(import.meta.url);
export const { chromium } = require('playwright');

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.zip': 'application/zip', '.json': 'application/json', '.pdf': 'application/pdf',
  '.wasm': 'application/wasm', '.gz': 'application/gzip', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.jpg': 'image/jpeg'
};

export async function startServer() {
  const log = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    log.push({ method: request.method, path: url.pathname + url.search });
    if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/favicon.ico' && !existsSync(join(siteRoot, 'favicon.ico'))) { response.writeHead(204); response.end(); return; }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = normalize(join(siteRoot, rel));
    if (!file.startsWith(siteRoot + sep) || !existsSync(file) || !statSync(file).isFile()) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(readFileSync(file));
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  const port = server.address().port;
  return { server, log, port, origin: `http://127.0.0.1:${port}`, close: () => new Promise(done => server.close(done)) };
}

function listChromePids() {
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    '@(Get-Process chrome -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ","'], { encoding: 'utf8', windowsHide: true }).trim();
  return new Set(out ? out.split(',').map(Number).filter(Boolean) : []);
}

export async function launch() {
  const executablePath = process.env.STATEMENT_BROWSER;
  if (!executablePath) throw new Error('STATEMENT_BROWSER must point to the locally installed Chrome executable.');
  const baselinePids = listChromePids();
  const profile = mkdtempSync(join(tmpdir(), 'cu-profile-'));
  const context = await chromium.launchPersistentContext(profile, {
    headless: true, executablePath, acceptDownloads: true, viewport: { width: 1280, height: 900 },
    args: ['--disable-gpu', '--disable-extensions', '--no-first-run', '--disable-dev-shm-usage']
  });
  return { context, profile, baselinePids };
}

export function makePdfs(dir) {
  const python = process.env.OBSIDIAN_PYTHON || 'python';
  return execFileSync(python, [join(here, 'make_pdfs.py'), dir], { encoding: 'utf8' });
}

// Sum of working-set and private memory (MB) of Chrome processes started after baselinePids.
export function chromeMemoryMb(baselinePids = new Set()) {
  const exclude = [...baselinePids].join(',');
  const filter = exclude ? `Where-Object { @(${exclude}) -notcontains $_.Id }` : 'Where-Object { $true }';
  const script = `$p = @(Get-Process chrome -ErrorAction SilentlyContinue | ${filter}); ` +
    `$w = ($p | Measure-Object WorkingSet64 -Sum).Sum; $v = ($p | Measure-Object PrivateMemorySize64 -Sum).Sum; "$($p.Count) $w $v"`;
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true }).trim().split(' ');
  return { processes: Number(out[0]) || 0, workingSetMb: Math.round((Number(out[1]) || 0) / 1048576), privateMb: Math.round((Number(out[2]) || 0) / 1048576) };
}
