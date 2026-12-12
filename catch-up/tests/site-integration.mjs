import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const base = (process.argv[2] || 'http://127.0.0.1:8765').replace(/\/$/, '');
const pages = [
  '/catch-up/', '/pdf-to-csv/', '/catchup-check/', '/dataproof-lite/',
  '/fix-csv-dates/', '/find-duplicate-rows-csv/', '/clean-contact-list-csv/',
  '/contact-cleaner/', '/scanner/'
];
const labels = ['OBSIDIAN Catch-up', 'Convert', 'Clean', 'Check', 'Contact lists'];
const expectedStripe = [
  'https://buy.stripe.com/14A9AT0qB6wc22Sffp7N600',
  'https://buy.stripe.com/7sY9ATehrdYEfTI7MX7N601',
  'https://buy.stripe.com/aFadR98X72fW5f4aZ97N602',
  'https://buy.stripe.com/dRm9AT6OZ9IofTId7h7N603'
].sort();
const expectedPrivacy = 'Your files stay on this computer. The live site uses cookie-free analytics that never sends file names or contents. How we handle your files';
const normalize = value => value.replace(/\r\n/g, '\n');
const stripHrefValues = value => normalize(value).replace(/\s+href="[^"]*"/g, '');

// The only permitted homepage change is rerouting its existing tool links. This catches changes to prices, claims, and copy.
const baselineHome = execFileSync('git', ['show', 'fc5b40e:index.html'], { cwd: root, encoding: 'utf8' });
const currentHome = readFileSync(join(root, 'index.html'), 'utf8');
assert.equal(stripHrefValues(currentHome), stripHrefValues(baselineHome), 'homepage markup and copy stay unchanged apart from href destinations');
const home = await (await fetch(base + '/')).text();
const stripe = [...home.matchAll(/href="(https:\/\/buy\.stripe\.com\/[^\"]+)"/g)].map(match => match[1]).sort();
assert.deepEqual(stripe, expectedStripe, 'homepage retains the exact four approved Stripe links');
const browser = await launch();
const page = await browser.context.newPage();
const errors = [], failedResponses = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => { if (response.status() >= 400) failedResponses.push(response.url()); });

try {
  const sitemap = await (await fetch(base + '/sitemap.xml')).text();
  assert.equal((sitemap.match(/https:\/\/obsidianventuresystems\.tech\/catch-up\//g) || []).length, 1, 'sitemap includes the front door once');

  for (const path of pages) {
    const response = await page.goto(base + path, { waitUntil: 'domcontentloaded' });
    assert.equal(response.status(), 200, `${path} remains a real page`);
    assert.equal(new URL(page.url()).pathname, path, `${path} is not redirected`);
    const actualLabels = await page.locator('header.site-header nav.main-nav a').allTextContents();
    assert.deepEqual(actualLabels.map(text => text.trim()), labels, `${path} has the shared menu`);
    const trustLink = page.locator('header.site-header .header-link');
    assert.equal((await trustLink.innerText()).trim(), 'How we handle files', `${path} has the trust link`);
    assert.equal(await trustLink.getAttribute('href'), '/trust/');
    if (path !== '/catch-up/') {
      const also = page.locator('.also-catch-up');
      assert.equal((await also.innerText()).replace(/\s+/g, ' ').trim(), 'Also in OBSIDIAN Catch-up', `${path} has the front-door line`);
      assert.equal(await also.locator('a').getAttribute('href'), '/catch-up/');
    }
  }

  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  assert.equal(await page.locator('.header-cta').getAttribute('href'), '/catch-up/');
  assert.equal(await page.locator('.hero-actions .button-primary').getAttribute('href'), '/catch-up/');
  assert.equal(await page.locator('.tool-card').count(), 3);
  for (const card of await page.locator('.tool-card').all()) assert.equal(await card.getAttribute('href'), '/catch-up/');

  await page.goto(base + '/trust/', { waitUntil: 'domcontentloaded' });
  const trust = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  assert.match(trust, /It uses no cookies/);
  assert.match(trust, /It never receives anything from a file you open/);
  assert.match(trust, /page address and title/);

  await page.goto(base + '/catch-up/', { waitUntil: 'load' });
  const privacy = (await page.locator('#privacy-line').innerText()).replace(/\s+/g, ' ').trim();
  assert.equal(privacy, expectedPrivacy);
  assert.equal(await page.locator('#privacy-line a').getAttribute('href'), '/trust/');
  mkdirSync(join(here, 'artifacts'), { recursive: true });
  const layout = [];
  for (const [width, screenshot] of [[375, 'catch-up-375.png'], [768, null], [1440, 'catch-up-1440.png']]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const measure = await page.evaluate(() => {
      const hero = document.querySelector('.cu-hero').getBoundingClientRect();
      const content = document.querySelector('.cu-section').getBoundingClientRect();
      return { heroLeft: hero.left, contentLeft: content.left, overflow: document.documentElement.scrollWidth - innerWidth };
    });
    assert.ok(Math.abs(measure.heroLeft - measure.contentLeft) <= 1, `${width}px hero aligns with the content column: ${JSON.stringify(measure)}`);
    assert.ok(measure.overflow <= 0, `${width}px page has no horizontal overflow`);
    if (screenshot) await page.screenshot({ path: join(here, 'artifacts', screenshot), fullPage: true });
    layout.push({ width, left: measure.heroLeft, overflow: measure.overflow });
  }
  assert.deepEqual(errors, [], 'all page loads are free of script errors');
  const unexpectedResponses = failedResponses.filter(url => !url.endsWith('/favicon.ico'));
  assert.deepEqual(unexpectedResponses, [], 'all page assets except the browser-default favicon return successfully');
  console.log('SITE_INTEGRATION_OK ' + JSON.stringify({ oldPages: 8, menus: 9, stripeLinks: stripe.length, privacy: 'exact', layout, errors: errors.length, automaticFavicon404: failedResponses.length - unexpectedResponses.length }));
} finally {
  await page.close();
  await browser.context.close();
}
