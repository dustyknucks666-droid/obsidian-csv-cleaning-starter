'use strict';
/* OBSIDIAN Catch-up front door. Drives the existing tools in same-site frames (PDF converter, CSV cleaner)
   and calls the Catch-up Check engine directly. Nothing here sends file contents anywhere. */
(() => {
  const $ = id => document.getElementById(id);
  const MIB = 1024 * 1024;
  const LIMITS = { pdfBytes: 15 * MIB, csvBytes: 25 * MIB, cleanRows: 200 };
  const SAMPLE_NAMES = ['sample-chequing.csv', 'sample-savings.csv', 'sample-visa.csv'];
  const PAGE_VERSION = 'OBSIDIAN Catch-up · Beta';
  const encoder = new TextEncoder();
  const text = (tag, value, className) => { const node = document.createElement(tag); node.textContent = value; if (className) node.className = className; return node; };
  const visibleText = value => String(value == null ? '' : value)
    .replace(/\u0009/g, '⟦TAB⟧').replace(/\r/g, '⟦CR⟧').replace(/\n/g, '⟦LF⟧')
    .replace(/[\u200e\u200f\u202a-\u202e]/g, ch => '⟦U+' + ch.charCodeAt(0).toString(16).toUpperCase() + '⟧');
  const mib = bytes => (bytes / MIB).toFixed(1);

  let items = [];
  let nextItem = 1, nextCall = 1;
  let running = false, cancelled = false, active = null;
  let latest = null;
  const pending = new Map();

  /* ---------- frames: one fresh same-site frame per call ---------- */
  window.addEventListener('message', event => {
    if (event.origin !== location.origin || !event.data || typeof event.data !== 'object') return;
    for (const entry of pending.values()) if (event.source === entry.frame.contentWindow) entry.onMessage(event.data);
  });

  function engineCall(path, tool, request, replyType, runMs) {
    return new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.title = tool + ' engine (hidden)';
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      const id = nextCall++;
      let done = false, sent = false, timer = null;
      const finish = result => {
        if (done) return;
        done = true; clearTimeout(timer); pending.delete(id);
        if (active === entry) active = null;
        frame.src = 'about:blank'; frame.remove();
        resolve(result);
      };
      const entry = {
        frame,
        cancel() {
          try { frame.contentWindow.postMessage({ type: 'obsidian-cancel' }, location.origin); } catch (_) { /* frame already gone */ }
          finish({ ok: false, blocked: true, reason: 'Cancelled.' });
        },
        onMessage(data) {
          if (data.type === 'obsidian-ready' && data.tool === tool && !sent) {
            sent = true; clearTimeout(timer);
            timer = setTimeout(() => finish({ ok: false, blocked: true, reason: 'This step took too long and was stopped.' }), runMs);
            frame.contentWindow.postMessage({ ...request, id }, location.origin);
          } else if (data.type === replyType && data.id === id) finish(data);
        }
      };
      timer = setTimeout(() => finish({ ok: false, blocked: true, reason: 'The ' + tool + ' engine did not start.' }), 60000);
      pending.set(id, entry); active = entry;
      frame.src = path;
      $('engines').append(frame);
    });
  }

  /* ---------- sorting dropped files by their first bytes ---------- */
  async function classify(file) {
    const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    const ascii = String.fromCharCode(...head.slice(0, 1024));
    if (ascii.includes('%PDF-')) return 'pdf';
    if ((head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) ||
        (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0)) return 'workbook';
    if (head.includes(0)) return 'other';
    return 'csv';
  }

  function labelFrom(name) {
    return String(name).replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  async function guessCsv(file, item) {
    item.type = /\b(visa|mastercard|master card|amex|american express|credit|card)\b/i.test(file.name) ? 'card' : 'bank';
    item.sign = '';
    if (file.size > 5 * MIB) return;
    try {
      const parsed = CatchupCheck.parseCSV(new Uint8Array(await file.arrayBuffer()));
      const headers = parsed.headers.map(h => String(h).toLowerCase().replace(/[^a-z0-9]/g, ''));
      if (headers.some(h => /visa|mastercard|creditcard|cardnumber/.test(h))) item.type = 'card';
      const column = headers.indexOf('amount');
      if (column < 0) return;
      const values = parsed.rows.map(row => String((Array.isArray(row) ? row : row.cells)[column] || '').trim()).filter(Boolean);
      const negative = values.some(v => /^[-(−]/.test(v));
      if (negative) item.sign = 'negative-outflow';
      else if (values.length && item.type === 'card') item.sign = 'positive-outflow';
    } catch (_) { /* leave the guess blank; the person chooses */ }
  }

  async function addFiles(fileList, sample) {
    for (const file of Array.from(fileList)) {
      const item = { id: nextItem++, file, name: file.name, size: file.size, sample: Boolean(sample), confirmed: Boolean(sample),
        label: labelFrom(file.name), currency: 'CAD', sign: '', type: 'bank', order: 'explicit', year: '', reject: '' };
      item.kind = await classify(file);
      if (item.kind === 'pdf') {
        if (file.size > LIMITS.pdfBytes) item.reject = 'This PDF is over the 15 MiB limit.';
      } else if (item.kind === 'csv') {
        if (file.size > LIMITS.csvBytes) item.reject = 'This CSV is over the 25 MiB limit.';
        else await guessCsv(file, item);
      } else if (item.kind === 'workbook') item.reject = 'This looks like an Excel workbook. Export it to CSV first.';
      else item.reject = 'This file is not a PDF or a CSV, so it was left out.';
      items.push(item);
    }
    renderFiles();
  }

  /* ---------- the file list ---------- */
  function field(labelText, control) {
    const label = document.createElement('label'); label.className = 'cu-field'; label.append(labelText, control); return label;
  }
  function inputFor(item, key, placeholder) {
    const input = document.createElement('input'); input.type = 'text'; input.value = item[key]; input.placeholder = placeholder || '';
    input.addEventListener('input', () => { item[key] = input.value; item.confirmed = false; if (item.box) item.box.checked = false; refreshRun(); });
    return input;
  }
  function selectFor(item, key, options) {
    const select = document.createElement('select');
    options.forEach(([value, label]) => { const option = document.createElement('option'); option.value = value; option.textContent = label; select.append(option); });
    select.value = item[key];
    select.addEventListener('change', () => { item[key] = select.value; item.confirmed = false; if (item.box) item.box.checked = false; refreshRun(); });
    return select;
  }

  function renderFiles() {
    const root = $('file-list');
    root.replaceChildren();
    for (const item of items) {
      const card = document.createElement('div'); card.className = 'cu-file' + (item.reject ? ' rejected' : '');
      const head = document.createElement('div'); head.className = 'cu-file-head';
      head.append(text('span', item.name, 'cu-file-name'), text('span', (item.kind === 'pdf' ? 'PDF statement' : item.kind === 'csv' ? 'CSV' : 'Not supported') + ' · ' + mib(item.size) + ' MiB', 'cu-tag'));
      card.append(head);
      if (item.reject) card.append(text('p', item.reject, 'cu-warn'));
      else {
        const grid = document.createElement('div'); grid.className = 'cu-grid';
        grid.append(field('Account name', inputFor(item, 'label', 'e.g. Household Chequing')), field('Currency', inputFor(item, 'currency', 'CAD')));
        if (item.kind === 'csv') {
          grid.append(
            field('Account type (our guess from the file, please confirm)', selectFor(item, 'type', [['bank', 'Bank account'], ['card', 'Credit card']])),
            field('Amount direction', selectFor(item, 'sign', [['', 'Choose if Amount is signed'], ['negative-outflow', 'Negative = money out'], ['positive-outflow', 'Positive = money out']]))
          );
        } else {
          grid.append(
            field('Numeric dates in the PDF', selectFor(item, 'order', [['explicit', 'Year-first or named month'], ['DMY', 'Day / month / year'], ['MDY', 'Month / day / year']])),
            field('Statement year (only if rows show month and day)', inputFor(item, 'year', 'YYYY'))
          );
        }
        card.append(grid);
        const confirm = document.createElement('label'); confirm.className = 'cu-confirm';
        const box = document.createElement('input'); box.type = 'checkbox'; box.checked = item.confirmed;
        box.addEventListener('change', () => { item.confirmed = box.checked; refreshRun(); });
        item.box = box;
        confirm.append(box, item.kind === 'csv' ? 'I checked the account name, currency, type and amount direction.' : 'I checked the account name and currency.');
        card.append(confirm);
        if (item.done) card.append(text('p', 'Already converted. Add the PDF again to convert it again.', 'cu-hint'));
      }
      const remove = text('button', 'Remove', 'cu-button cu-secondary cu-remove'); remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + item.name);
      remove.addEventListener('click', () => { items = items.filter(other => other !== item); renderFiles(); });
      card.append(remove);
      root.append(card);
    }
    refreshRun();
  }

  function refreshRun(keepStatus) {
    const usable = items.filter(item => !item.reject);
    const pdfs = items.filter(item => item.kind === 'pdf' && !item.reject);
    const csvs = items.filter(item => item.kind === 'csv' && !item.reject);
    const biggest = pdfs.reduce((max, item) => Math.max(max, item.size), 0);
    const total = items.reduce((sum, item) => sum + item.size, 0);
    $('total').textContent = items.length
      ? `Total ${items.length} file${items.length === 1 ? '' : 's'} (${pdfs.length} PDF, ${csvs.length} CSV), ${mib(total)} MiB. Largest PDF ${mib(biggest)} MiB of 15 MiB.`
      : 'No files chosen yet. Total 0 files, 0.0 MiB.';
    const ready = usable.length > 0 && usable.every(item => item.confirmed && item.label.trim() && item.currency.trim());
    $('run').disabled = running || !ready;
    if (!running && !keepStatus) $('status').textContent = !items.length ? 'Choose files to begin.'
      : !usable.length ? 'None of these files can be used. Remove them and choose PDFs or CSVs.'
      : ready ? 'Ready. Press “Convert, clean and check”.' : 'Check each file’s details and tick its confirmation box to continue.';
  }

  /* ---------- the run ---------- */
  function safeBase(name) { return String(name).replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || 'file'; }
  function uniqueName(used, name) {
    let candidate = name, n = 2;
    while (used.has(candidate)) candidate = name.replace(/(\.[^.]*)?$/, `-${n++}$1`);
    used.add(candidate); return candidate;
  }

  async function run() {
    running = true; cancelled = false; latest = null;
    $('run').disabled = true; $('cancel').hidden = false; $('results').hidden = true;
    const converted = [], cleaned = [], blocked = [];
    try {
      const pdfs = items.filter(item => item.kind === 'pdf' && !item.reject && item.file);
      for (let index = 0; index < pdfs.length && !cancelled; index += 1) {
        const item = pdfs[index];
        $('status').textContent = `Converting ${item.name} (${index + 1} of ${pdfs.length})…`;
        const reply = await engineCall('/pdf-to-csv/?embed=1', 'pdf-to-csv',
          { type: 'obsidian-convert', file: item.file, order: item.order, year: item.year.trim() }, 'obsidian-convert-result', 20 * 60000);
        item.convert = reply; item.file = null; item.done = true;
        if (reply.ok) converted.push(item); else blocked.push(item);
      }
      const csvs = items.filter(item => item.kind === 'csv' && !item.reject);
      if ($('clean-on').checked) {
        for (let index = 0; index < csvs.length && !cancelled; index += 1) {
          const item = csvs[index];
          $('status').textContent = `Cleaning ${item.name} (${index + 1} of ${csvs.length})…`;
          item.clean = await engineCall('/dataproof-lite/?embed=1', 'dataproof-lite',
            { type: 'obsidian-clean', file: item.file }, 'obsidian-clean-result', 5 * 60000);
          if (item.clean.ok) cleaned.push(item);
        }
      }
      if (cancelled) { $('status').textContent = 'Cancelled. Nothing was changed or sent.'; return; }
      $('status').textContent = 'Checking all files together…';
      const used = new Set(), inputs = [];
      for (const item of csvs) {
        inputs.push({ name: uniqueName(used, item.name), data: new Uint8Array(await item.file.arrayBuffer()),
          metadata: { accountName: item.label.trim(), currency: item.currency.trim(), signConvention: item.sign, dateOrder: 'auto' } });
      }
      const convertedEntries = [];
      for (const item of converted) {
        const name = uniqueName(used, safeBase(item.name) + '.csv');
        inputs.push({ name, data: encoder.encode(item.convert.csv),
          metadata: { accountName: item.label.trim(), currency: item.currency.trim(), signConvention: 'negative-outflow', dateOrder: 'DMY' } });
        convertedEntries.push({ item, name });
      }
      if (!inputs.length) {
        renderResults(null, converted, blocked, cleaned, csvs, inputs);
        $('status').textContent = 'Nothing could be checked: no CSV was chosen and no statement passed its balance checks.';
        return;
      }
      const result = CatchupCheck.analyze(inputs);
      latest = { result, inputs, converted: convertedEntries, cleaned, blocked };
      renderResults(result, converted, blocked, cleaned, csvs, inputs);
      $('status').textContent = 'Review ready. No file content was sent or saved by this page.';
    } catch (error) {
      $('status').textContent = error && error.message ? error.message : 'The files could not be checked. No partial results were produced.';
    } finally {
      running = false; $('cancel').hidden = true; refreshRun(true);
    }
  }

  /* ---------- results ---------- */
  function reviewItem(list, title, body, details) {
    const li = document.createElement('li'); li.className = 'review-item';
    li.append(text('strong', title), text('span', body));
    if (details) li.append(text('small', details));
    list.append(li);
  }

  function renderResults(result, converted, blocked, cleaned, csvs, inputs) {
    const convertedList = $('converted'); convertedList.replaceChildren();
    for (const item of converted) {
      const c = item.convert;
      const li = document.createElement('li'); li.className = 'cu-ok';
      li.append(text('strong', item.name + ' converted'),
        text('span', `${c.rows} transaction(s) on ${c.pages} page(s)${c.scanned ? ' (scanned pages read locally)' : ''}.`),
        text('small', `Statement reconciliation: ${c.checks.reconciliation}. Running balances: ${c.checks.running}.${c.checks.sections ? ' Section totals: ' + c.checks.sections + '.' : ''}`));
      convertedList.append(li);
    }
    for (const item of blocked) {
      const c = item.convert;
      const li = document.createElement('li'); li.className = 'cu-blocked';
      li.append(text('strong', item.name + ' was not converted'), text('span', c.reason || 'The converter stopped this statement.'));
      if (c.status) li.append(text('small', c.status));
      (c.issues || []).slice(0, 5).forEach(issue => li.append(text('small', issue)));
      const link = text('a', 'Open the converter to review this statement yourself'); link.href = '/pdf-to-csv/'; link.target = '_blank'; link.rel = 'noopener';
      li.append(link);
      convertedList.append(li);
    }
    if (!converted.length && !blocked.length) convertedList.append(text('li', 'No PDF statements were chosen.', 'cu-empty'));

    $('clean-section').hidden = !$('clean-on').checked;
    const cleanList = $('cleaned'); cleanList.replaceChildren();
    for (const item of csvs) {
      if (!$('clean-on').checked) break;
      const c = item.clean;
      const li = document.createElement('li');
      if (c && c.ok) {
        li.className = 'cu-ok';
        li.append(text('strong', item.name + ': cleaned copy made'), text('span', `${c.changes.length} change(s) and ${c.exceptions.length} exception(s). The original is unchanged.`));
        if (c.changes.length) {
          const details = document.createElement('details'); details.className = 'cu-details';
          details.append(text('summary', 'Show the changes'));
          const wrap = document.createElement('div'); wrap.className = 'cu-table-wrap';
          const table = document.createElement('table');
          const headRow = document.createElement('tr'); ['Row', 'Column', 'Rule', 'Original', 'New'].forEach(h => headRow.append(text('th', h))); table.append(headRow);
          c.changes.slice(0, 200).forEach(change => { const tr = document.createElement('tr'); [change.row, change.column, change.rule, change.from, change.to].forEach(v => tr.append(text('td', visibleText(v)))); table.append(tr); });
          wrap.append(table); details.append(wrap);
          if (c.changes.length > 200) details.append(text('p', `Showing 200 of ${c.changes.length} changes.`, 'cu-hint'));
          li.append(details);
        }
      } else {
        li.className = 'cu-blocked';
        li.append(text('strong', item.name + ': no cleaned copy'), text('span', c ? c.reason : 'Not cleaned.'));
      }
      cleanList.append(li);
    }

    const duplicates = $('duplicates'), unusual = $('unusual'), missing = $('missing');
    duplicates.replaceChildren(); unusual.replaceChildren(); missing.replaceChildren();
    if (result) {
      result.duplicates.forEach(item => reviewItem(duplicates, 'Review duplicate candidate', item.reason,
        `Rule: ${item.rule}. Matching fields: ${item.matchingFields.join(', ')}. Source rows: ${item.records.map(r => `${r.sourceFile}, row ${r.sourceRow}`).join('; ')}.`));
      result.unusual.forEach(item => reviewItem(unusual, item.reason,
        `${item.description} · ${item.date} · ${CatchupCheck.formatCents(item.amountCents)} · ${item.account}`,
        `Rule: ${item.rule}. Prior sample size: ${item.sampleSize}. Source: ${item.sourceFile}, row ${item.sourceRow}.`));
      result.missing.forEach(item => {
        const period = item.month || (item.from && item.to ? `${item.from} to ${item.to}` : item.date || '');
        const difference = item.differenceCents == null ? '' : ` Difference: ${CatchupCheck.formatCents(item.differenceCents)}.`;
        reviewItem(missing, item.account ? `${item.account}${period ? ' · ' + period : ''}` : (item.rule === 'unmatched-transfer-candidate' ? 'Unmatched transfer candidate' : item.rule), item.reason + difference, `Rule: ${item.rule}.`);
      });
      result.transferPairs.forEach(item => reviewItem(missing, 'Matched transfer candidate · review, not a missing-item claim',
        item.records.map(r => `${r.account} · ${r.date} · ${CatchupCheck.formatCents(r.amountCents)} · ${r.sourceFile}, row ${r.sourceRow}`).join(' ↔ '), `Rule: ${item.rule}. ${item.reason}`));
      if (!result.duplicates.length) duplicates.append(text('li', 'No duplicate candidates under these matching rules.', 'cu-empty'));
      if (!result.unusual.length) unusual.append(text('li', 'No unusual-transaction prompts under these rules.', 'cu-empty'));
      if (!result.missing.length && !result.transferPairs.length) missing.append(text('li', 'No coverage, balance, or transfer prompts were generated.', 'cu-empty'));
      $('summary').textContent = `${result.transactions.length} rows reviewed across ${result.sourceFiles.length} files. Every item remains for bookkeeper review.`;
    } else {
      [duplicates, unusual, missing].forEach(list => list.append(text('li', 'Nothing was checked.', 'cu-empty')));
      $('summary').textContent = 'No files were checked.';
    }
    const requestText = missingItemsRequest(result);
    $('missing-request-section').hidden = !requestText;
    $('missing-request-message').value = requestText;
    $('missing-request-status').textContent = '';
    ['download-pack', 'download-report', 'download-findings'].forEach(id => { $(id).disabled = !result; });
    $('results').hidden = false;
  }

  function missingItemsRequest(result) {
    if (!result) return '';
    const lines = result.missing.filter(item => item.account &&
      (item.rule === 'declared-coverage-gap' || item.rule === 'balance-chain-break')).map(item => {
      if (item.rule === 'declared-coverage-gap') {
        return `${item.account}: statements covering ${item.from} to ${item.to} (or a note that the account had no activity then).`;
      }
      return `${item.account}: the statement(s) between ${item.from} and ${item.to}. The closing and opening balances differ by ${CatchupCheck.formatCents(Math.abs(item.differenceCents))}.`;
    });
    if (!lines.length) return '';
    return `Hi [client name],\n\nTo finish your catch-up, I still need:\n${lines.join('\n')}\n\nThank you,\n[your name]`;
  }

  /* ---------- the review report (same content as Catch-up Check, plus the conversion results) ---------- */
  function appendText(parent, tag, value, className) {
    const node = document.createElement(tag); node.textContent = visibleText(value);
    if (className) node.className = className; parent.append(node); return node;
  }

  const REPORT_STYLE = ':root{font:15px/1.5 Arial, sans-serif;color:#182b26;background:#fff}*{box-sizing:border-box}body{max-width:900px;margin:0 auto;padding:28px}h1,h2,h3{line-height:1.2}h1{font-size:2rem}h2{font-size:1.35rem;border-bottom:1px solid #aab7ae;padding-bottom:.35rem}h3{font-size:1.05rem;margin:.25rem 0}.meta,.muted{color:#40574c}.section{margin:1.4rem 0;break-inside:avoid}.file,.finding{border:1px solid #c5cec5;border-radius:6px;padding:12px;margin:.65rem 0;overflow-wrap:anywhere}.findings{padding-left:1.35rem}.record{margin:.5rem 0;padding:.55rem;background:#f1f4ef;overflow-wrap:anywhere}.reviewed{font-weight:700;margin-top:.75rem}.hash{font-family:monospace;overflow-wrap:anywhere}.disclaimer{background:#f1f4ef;padding:12px}footer{border-top:1px solid #aab7ae;margin-top:2rem;padding-top:1rem;font-weight:700;overflow-wrap:anywhere}@page{size:A4;margin:16mm}@media(max-width:500px){body{padding:16px}h1{font-size:1.65rem}}@media print{body{max-width:none;padding:0;font-size:10.5pt}h1{font-size:20pt}h2{font-size:14pt}.section,.file,.finding{break-inside:avoid}footer{position:static}}';

  async function buildReportDocument() {
    const { result, inputs, converted, blocked } = latest;
    const doc = document.implementation.createHTMLDocument('');
    const body = doc.body;
    appendText(body, 'h1', 'OBSIDIAN Catch-up review report');
    appendText(body, 'p', `Generated: ${new Date().toLocaleString()}`, 'meta');
    appendText(body, 'p', `Page version: ${PAGE_VERSION}`, 'meta');

    if (converted.length || blocked.length) {
      const section = doc.createElement('section'); section.className = 'section';
      appendText(section, 'h2', 'PDF statements converted on this computer');
      for (const { item, name } of converted) {
        const c = item.convert, card = doc.createElement('article'); card.className = 'file';
        appendText(card, 'h3', `${item.name} → ${name}`);
        appendText(card, 'p', `Rows: ${c.rows}; pages: ${c.pages}. Statement reconciliation: ${c.checks.reconciliation}. Running balances: ${c.checks.running}.`);
        section.append(card);
      }
      for (const item of blocked) {
        const card = doc.createElement('article'); card.className = 'file';
        appendText(card, 'h3', `${item.name} (not converted)`);
        appendText(card, 'p', `Reason: ${item.convert.reason || 'The converter stopped this statement.'}`);
        section.append(card);
      }
      body.append(section);
    }

    const filesSection = doc.createElement('section'); filesSection.className = 'section';
    appendText(filesSection, 'h2', 'Files checked');
    for (const input of inputs) {
      const transactions = result.transactions.filter(tx => tx.sourceFile === input.name);
      const dates = transactions.map(tx => tx.date).sort();
      const ranges = [...new Map(transactions.filter(tx => tx.coverage).map(tx => [`${tx.coverage.start}/${tx.coverage.end}`, `${tx.coverage.start} to ${tx.coverage.end}`])).values()].sort();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input.data));
      const hash = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
      const card = doc.createElement('article'); card.className = 'file';
      appendText(card, 'h3', input.name);
      appendText(card, 'p', `Rows: ${transactions.length}`);
      appendText(card, 'p', `First transaction date: ${dates[0] || 'none'}; last transaction date: ${dates.at(-1) || 'none'}`);
      appendText(card, 'p', `Declared coverage: ${ranges.length ? ranges.join('; ') : 'not declared'}`);
      appendText(card, 'p', `Raw-byte SHA-256: ${hash}`, 'hash');
      filesSection.append(card);
    }
    body.append(filesSection);

    const findings = [];
    result.duplicates.forEach(item => findings.push({ category: 'Likely duplicate', item }));
    result.unusual.forEach(item => findings.push({ category: 'Unusual transaction', item }));
    result.missing.forEach(item => findings.push({ category: 'Coverage, balance and transfer review', item }));
    result.transferPairs.forEach(item => findings.push({ category: 'Coverage, balance and transfer review', item }));
    const counts = new Map();
    findings.forEach(({ item }) => counts.set(item.rule, (counts.get(item.rule) || 0) + 1));
    const rulesSection = doc.createElement('section'); rulesSection.className = 'section';
    appendText(rulesSection, 'h2', 'Rules run and finding counts');
    const rules = doc.createElement('ul');
    result.rulesRun.slice().sort().forEach(rule => appendText(rules, 'li', `${rule}: ${CatchupCheck.RULE_DESCRIPTIONS[rule] || 'Rule description unavailable.'} Findings: ${counts.get(rule) || 0}.`));
    rulesSection.append(rules); body.append(rulesSection);

    const findingsSection = doc.createElement('section'); findingsSection.className = 'section';
    appendText(findingsSection, 'h2', 'Findings for bookkeeper review');
    if (!findings.length) appendText(findingsSection, 'p', 'No findings were generated by the rules that ran.');
    const list = doc.createElement('ol'); list.className = 'findings';
    findings.forEach(({ category, item }) => {
      const entry = doc.createElement('li'); entry.className = 'finding';
      appendText(entry, 'h3', category);
      appendText(entry, 'p', `Rule: ${item.rule} — ${CatchupCheck.RULE_DESCRIPTIONS[item.rule] || 'Rule description unavailable.'}`);
      appendText(entry, 'p', `Finding: ${item.reason || ''}`);
      const records = Array.isArray(item.records) ? item.records : (item.sourceFile && item.sourceRow ? [item] : []);
      if (records.length) {
        const sources = doc.createElement('ul');
        records.forEach(record => appendText(sources, 'li', `Source file: ${record.sourceFile}; row: ${record.sourceRow}; date: ${record.date}; description: ${record.description}; amount: ${CatchupCheck.formatCents(record.amountCents)}.`, 'record'));
        entry.append(sources);
      } else {
        const files = item.sourceFiles || (item.sourceFile ? [item.sourceFile] : []);
        const period = item.month || (item.from && item.to ? `${item.from} to ${item.to}` : item.date || 'not applicable');
        appendText(entry, 'p', `Source file: ${files.length ? files.join(', ') : 'Source file not available in the finding data.'}; row: none (coverage or balance check has no applicable transaction row); date or period: ${period}; description: none; amount: none.`, 'record');
      }
      appendText(entry, 'p', 'reviewed by: ____', 'reviewed');
      list.append(entry);
    });
    findingsSection.append(list); body.append(findingsSection);

    const disclaimer = doc.createElement('section'); disclaimer.className = 'section disclaimer';
    appendText(disclaimer, 'h2', 'What this report does not show');
    const limits = doc.createElement('ul');
    appendText(limits, 'li', 'No finding proves a missing transaction, a duplicate or an error.');
    appendText(limits, 'li', 'The checks ran only on the files listed in this report.');
    appendText(limits, 'li', 'No ledger was compared.');
    disclaimer.append(limits); body.append(disclaimer);
    appendText(body, 'footer', 'Checked locally by OBSIDIAN Catch-up. No file left this computer.');
    return '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src \'none\'; script-src \'none\'; connect-src \'none\';">' +
      '<title>OBSIDIAN Catch-up review report</title><style>' + REPORT_STYLE + '</style></head><body>' + body.innerHTML + '</body></html>';
  }

  /* ---------- downloads ---------- */
  function save(blob, name) {
    const url = URL.createObjectURL(blob), anchor = document.createElement('a');
    anchor.href = url; anchor.download = name; document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function packEntries() {
    const used = new Set(), entries = [];
    for (const { item, name } of latest.converted) entries.push({ name: 'converted/' + uniqueName(used, name), data: item.convert.csv });
    for (const item of latest.cleaned) entries.push({ name: 'cleaned/' + uniqueName(used, item.clean.filename), data: item.clean.csv });
    entries.push({ name: 'catchup-check-findings.csv', data: CatchupCheck.findingsCSV(latest.result) });
    entries.push({ name: 'catchup-check-review-report.html', data: await buildReportDocument() });
    const requestText = missingItemsRequest(latest.result);
    if (requestText) entries.push({ name: 'missing-items-request.txt', data: requestText });
    return entries;
  }

  async function guarded(button, task, message) {
    if (!latest) return;
    button.disabled = true;
    try { await task(); $('status').textContent = message; }
    catch (error) { $('status').textContent = error && error.message ? error.message : 'That download could not be made.'; }
    finally { button.disabled = !latest; }
  }

  $('download-pack').addEventListener('click', () => guarded($('download-pack'), async () => {
    save(new Blob([StoreZip.build(await packEntries())], { type: 'application/zip' }), 'obsidian-catch-up-pack.zip');
  }, 'ZIP made locally. Nothing was sent anywhere.'));
  $('download-report').addEventListener('click', () => guarded($('download-report'), async () => {
    save(new Blob([await buildReportDocument()], { type: 'text/html;charset=utf-8' }), 'catchup-check-review-report.html');
  }, 'Review report downloaded locally.'));
  $('download-findings').addEventListener('click', () => guarded($('download-findings'), async () => {
    save(new Blob([CatchupCheck.findingsCSV(latest.result)], { type: 'text/csv;charset=utf-8' }), 'catchup-check-findings.csv');
  }, 'Findings downloaded locally.'));
  $('copy-missing-request').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('missing-request-message').value);
      $('missing-request-status').textContent = 'Message copied.';
    } catch (_) {
      $('missing-request-status').textContent = 'Copy was unavailable in this browser.';
    }
  });

  /* ---------- wiring ---------- */
  $('files').addEventListener('change', async event => {
    $('sample-notice').hidden = true;
    await addFiles(event.target.files, false);
    event.target.value = '';
  });
  const drop = $('drop');
  ['dragenter', 'dragover'].forEach(name => drop.addEventListener(name, event => { event.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(name => drop.addEventListener(name, () => drop.classList.remove('over')));
  drop.addEventListener('drop', async event => {
    event.preventDefault();
    if (event.dataTransfer && event.dataTransfer.files.length) { $('sample-notice').hidden = true; await addFiles(event.dataTransfer.files, false); }
  });
  $('run').addEventListener('click', run);
  $('cancel').addEventListener('click', () => { cancelled = true; if (active) active.cancel(); });
  $('try-samples').addEventListener('click', async () => {
    const button = $('try-samples'); button.disabled = true;
    $('status').textContent = 'Loading fictional sample files…';
    try {
      const files = await Promise.all(SAMPLE_NAMES.map(async name => {
        const response = await fetch('/catchup-check/samples/' + name, { credentials: 'same-origin' });
        if (!response.ok) throw new Error(`Sample file “${name}” could not be loaded (HTTP ${response.status}).`);
        return new File([await response.arrayBuffer()], name, { type: 'text/csv' });
      }));
      items = [];
      await addFiles(files, true);
      items.forEach(item => { item.sign = 'negative-outflow'; });
      renderFiles();
      $('sample-notice').hidden = false;
      await run();
    } catch (error) {
      $('status').textContent = error && error.message ? error.message : 'The sample files could not be loaded.';
    } finally { button.disabled = false; }
  });
  renderFiles();
})();
