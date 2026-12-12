"""Check the live sitemap, checkout links, offer claims, and Lite CSV download."""
import csv
import argparse
from html.parser import HTMLParser
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from urllib.parse import urlencode, urlsplit, urlunsplit
from urllib.request import Request, urlopen
from uuid import uuid4
import xml.etree.ElementTree as ET

ORIGIN = "https://obsidianventuresystems.tech"
STRIPE_LINKS = {
    "https://buy.stripe.com/14A9AT0qB6wc22Sffp7N600",
    "https://buy.stripe.com/7sY9ATehrdYEfTI7MX7N601",
    "https://buy.stripe.com/aFadR98X72fW5f4aZ97N602",
    "https://buy.stripe.com/dRm9AT6OZ9IofTId7h7N603",
}
REMOVED_CLAIMS = ("air-gapped", "deletion certificate", "event horizon")

BROWSER_CHECK = r"""
const {chromium} = require('playwright-core');
(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME_PATH, headless: true});
  try {
    const page = await browser.newPage({acceptDownloads: true});
    const response = await page.goto(process.env.CHECK_URL, {waitUntil: 'networkidle'});
    if (!response || response.status() !== 200) throw Error('Lite page did not return HTTP 200');
    const traffic = [];
    page.on('request', request => { if (/^https?:/.test(request.url())) traffic.push(request.method()); });
    await page.locator('#file').setInputFiles(process.env.FIXTURE);
    const pending = page.waitForEvent('download', {timeout: 30000});
    await page.locator('#download').click();
    await (await pending).saveAs(process.env.DOWNLOAD);
    if (traffic.length) throw Error('Unexpected HTTP traffic while processing the local file');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
"""


class AnchorParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "a" and attributes.get("href"):
            self.hrefs.append(attributes["href"])


def fetch(url, nonce, base_url=ORIGIN):
    parts = urlsplit(url)
    original = urlsplit(ORIGIN)
    base = urlsplit(base_url)
    if (parts.scheme, parts.netloc) not in {(original.scheme, original.netloc), (base.scheme, base.netloc)}:
        raise ValueError(f"Unexpected sitemap URL: {url}")
    query = parts.query + ("&" if parts.query else "") + urlencode({"cb": nonce})
    target = urlunsplit((base.scheme, base.netloc, parts.path or "/", query, ""))
    request = Request(target, headers={
        "User-Agent": "Mozilla/5.0 (SiteLiveCheck/1.0)",
        "Cache-Control": "no-cache, no-store, max-age=0",
        "Pragma": "no-cache",
    })
    with urlopen(request, timeout=20) as response:
        if response.status != 200:
            raise RuntimeError(f"{url}: HTTP {response.status}")
        return response.read().decode("utf-8", errors="replace")


def claim_violations(html):
    visible = re.sub(r"<script(?![^>]*application/ld\+json)[^>]*>.*?</script>", " ", html, flags=re.I | re.S)
    plain = re.sub(r"<[^>]+>", " ", visible)
    text = " ".join(plain.split()).lower()
    violations = [f"removed claim {phrase!r}" for phrase in REMOVED_CLAIMS if phrase in text]
    for sentence in re.split(r"(?<=[.!?;])\s+", text):
        if "complex multi-sheet workbooks" in sentence and not re.search(r"\b(?:no|not|never|does not|do not|excluded)\b", sentence):
            violations.append("unsupported complex workbook offer")
        if ("csv/excel" in sentence or "csv and excel" in sentence) and not re.search(r"\b(?:no|not|never|export)\b", sentence):
            violations.append("unsupported CSV/Excel claim")
        if re.search(
            r"\b(?:we|obsidian|dataproof)\s+(?:clean|process|accept|handle|repair|deliver)\b[^.]{0,60}\b(?:excel\s+workbooks?|\.xlsx|multi-sheet\s+workbooks?)\b",
            sentence,
        ) and not re.search(r"\b(?:no|not|never|cannot|do not|does not)\b", sentence):
            violations.append("native Excel workbook processing claim")
    return violations


def check_site(expected_count, nonce, base_url=ORIGIN):
    sitemap = fetch(f"{base_url.rstrip('/')}/sitemap.xml", nonce, base_url)
    locations = [node.text.strip() for node in ET.fromstring(sitemap).findall(".//{*}loc") if node.text and node.text.strip()]
    if not locations:
        raise ValueError("Sitemap has no URLs")
    pages = {url: fetch(url, nonce, base_url) for url in locations}
    print(f"PASS sitemap: {len(pages)}/{len(locations)} HTTP 200", flush=True)

    home = next((body for url, body in pages.items() if urlsplit(url).path in ("", "/")), None)
    if home is None:
        raise ValueError("Homepage is missing from sitemap")
    parser = AnchorParser()
    parser.feed(home)
    found = [href for href in parser.hrefs if "stripe.com" in href.lower()]
    if len(found) != expected_count:
        raise ValueError(f"Stripe link count: expected {expected_count}, actual {len(found)}")
    if len(found) != len(STRIPE_LINKS) or set(found) != STRIPE_LINKS:
        raise ValueError(f"Homepage checkout links do not match the approved links: {found!r}")
    for url, body in pages.items():
        extra = set(re.findall(r"https://(?:buy|checkout|pay)\.stripe\.com/[A-Za-z0-9]+", body)) - STRIPE_LINKS
        if extra:
            raise ValueError(f"{url}: unapproved checkout links {sorted(extra)!r}")
    print("PASS Stripe links: exact four approved links", flush=True)

    for url, body in pages.items():
        issues = claim_violations(body)
        if issues:
            raise ValueError(f"{url}: {issues!r}")
    print(f"PASS claims: {len(pages)} pages", flush=True)


def check_lite(nonce, base_url=ORIGIN):
    chrome = os.environ.get("STATEMENT_BROWSER") or shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome:
        raise RuntimeError("Chrome or Chromium is not available")
    with tempfile.TemporaryDirectory() as directory:
        fixture = Path(directory) / "input.csv"
        download = Path(directory) / "download.csv"
        fixture.write_text("ID,Description,Amount\n1,=1+1,+12.30\n", encoding="utf-8")
        env = dict(os.environ, CHROME_PATH=chrome, CHECK_URL=f"{base_url.rstrip('/')}/dataproof-lite/?release={nonce}",
                   FIXTURE=str(fixture), DOWNLOAD=str(download))
        subprocess.run(["node", "-e", BROWSER_CHECK], env=env, check=True, timeout=120)
        with download.open(encoding="utf-8-sig", newline="") as stream:
            rows = list(csv.reader(stream, strict=True))
    expected = [["ID", "Description", "Amount"], ["1", "'=1+1", "+12.30"]]
    if rows != expected:
        raise ValueError(f"Downloaded CSV mismatch: expected {expected!r}, actual {rows!r}")
    print("PASS Lite download: formula guarded and signed amount preserved", flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default=ORIGIN, help="Use a local static server for offline verification")
    args = parser.parse_args(argv)
    expected_count = int(os.environ.get("EXPECTED_STRIPE_COUNT", "4"))
    nonce = uuid4().hex[:12]
    check_site(expected_count, nonce, args.base_url)
    check_lite(nonce, args.base_url)
    print("SITE_CHECK_OK", flush=True)


if __name__ == "__main__":
    main()
