(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CatchupCheck = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const MAX_BYTES = 20 * 1024 * 1024;
  const MAX_ROWS = 100000;
  const DELIMITERS = [',', '\t', ';', '|'];

  function fail(message) { throw new Error(message); }

  function decodeInput(input) {
    if (typeof input === 'string') return input.replace(/^\uFEFF/, '');
    if (!(input instanceof Uint8Array)) fail('File data must be text or bytes.');
    if (input.byteLength > MAX_BYTES) fail('File exceeds the 20 MB local limit.');
    let encoding = 'utf-8';
    let bytes = input;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      bytes = bytes.subarray(3);
    } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      encoding = 'utf-16le'; bytes = bytes.subarray(2);
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      encoding = 'utf-16be'; bytes = bytes.subarray(2);
    }
    try {
      return new TextDecoder(encoding, { fatal: encoding === 'utf-8' }).decode(bytes).replace(/^\uFEFF/, '');
    } catch (error) {
      if (encoding !== 'utf-8') fail('The selected text encoding could not be decoded.');
      try { return new TextDecoder('windows-1252').decode(bytes).replace(/^\uFEFF/, ''); }
      catch (_ignored) { fail('The file is not valid UTF-8 or Windows-1252 text.'); }
    }
  }

  function countOutsideQuotes(line, delimiter) {
    let quoted = false, count = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') i += 1;
        else quoted = !quoted;
      } else if (!quoted && ch === delimiter) count += 1;
    }
    return count;
  }

  function chooseDelimiter(text) {
    const sample = text.split(/\r\n|\n|\r/).filter(line => line.trim()).slice(0, 8);
    if (!sample.length) fail('The file is empty. Add a header and transaction rows.');
    const scores = DELIMITERS.map(delimiter => {
      const counts = sample.map(line => countOutsideQuotes(line, delimiter));
      const useful = counts.filter(value => value > 0);
      if (!useful.length) return { delimiter, score: 0, consistent: 0 };
      const frequency = new Map();
      useful.forEach(value => frequency.set(value, (frequency.get(value) || 0) + 1));
      const consistent = Math.max(...frequency.values());
      return { delimiter, score: useful.reduce((sum, value) => sum + value, 0), consistent };
    }).sort((a, b) => b.consistent - a.consistent || b.score - a.score);
    if (!scores[0] || scores[0].score === 0) fail('Could not identify a CSV separator. Use comma, tab, semicolon, or pipe-delimited text.');
    if (scores[1] && scores[1].consistent === scores[0].consistent && scores[1].score === scores[0].score) {
      fail('The CSV separator is ambiguous. Choose a consistently delimited export.');
    }
    return scores[0].delimiter;
  }

  function parseMatrix(text, delimiter) {
    const rows = [];
    let row = [], field = '', quoted = false, afterQuote = false;
    let line = 1, rowLine = 1;
    function pushField() { row.push(field); field = ''; afterQuote = false; }
    function pushRow() {
      pushField();
      if (row.some(value => value.trim() !== '')) rows.push({ line: rowLine, cells: row });
      row = []; rowLine = line;
      if (rows.length > MAX_ROWS + 1) fail('The file exceeds the 100,000-row local limit.');
    }
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 1; }
          else { quoted = false; afterQuote = true; }
        } else {
          field += ch;
          if (ch === '\n') line += 1;
          else if (ch === '\r' && text[i + 1] !== '\n') line += 1;
        }
        continue;
      }
      if (afterQuote && ch !== delimiter && ch !== '\r' && ch !== '\n' && !/\s/.test(ch)) {
        fail(`Unexpected text after a closing quote near line ${line}.`);
      }
      if (ch === '"') {
        if (field.length || afterQuote) fail(`Unexpected quote near line ${line}.`);
        quoted = true;
      } else if (ch === delimiter) pushField();
      else if (ch === '\r' || ch === '\n') {
        pushRow();
        if (ch === '\r' && text[i + 1] === '\n') i += 1;
        line += 1; rowLine = line;
      } else {
        field += ch;
        if (afterQuote && /\s/.test(ch)) afterQuote = true;
      }
    }
    if (quoted) fail(`The file has an unclosed quote near line ${rowLine}.`);
    if (field.length || row.length) pushRow();
    if (!rows.length) fail('The file contains no non-empty rows.');
    const headers = rows[0].cells.map(value => value.trim());
    if (!headers.length || headers.some(value => !value)) fail('Empty header names are not supported.');
    const normalized = headers.map(normalizeHeader);
    if (new Set(normalized).size !== normalized.length) fail('Duplicate header names are not supported. Rename the repeated columns first.');
    const body = rows.slice(1);
    if (!body.length) fail('The CSV has a header but no transaction rows.');
    for (const item of body) {
      if (item.cells.length !== headers.length) fail(`Row ${item.line} has ${item.cells.length} fields; the header has ${headers.length}. No rows were analyzed.`);
    }
    return { headers, rows: body, delimiter };
  }

  function normalizeHeader(value) { return String(value).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function normalizePayee(value) {
    return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
      .replace(/\b\d+\b/g, ' ').replace(/[^A-Z]+/g, ' ').trim().replace(/\s+/g, ' ');
  }

  function roleIndex(headers, aliases, label, required) {
    const hits = [];
    headers.forEach((header, index) => { if (aliases.includes(normalizeHeader(header))) hits.push(index); });
    if (hits.length > 1) fail(`More than one ${label} column is possible. Select or rename the column explicitly.`);
    if (!hits.length && required) fail(`Could not identify a ${label} column. No data was analyzed.`);
    return hits.length ? hits[0] : -1;
  }

  const ALIASES = {
    date: ['date', 'transactiondate', 'posteddate', 'postdate', 'transdate'],
    description: ['description', 'details', 'payee', 'merchant', 'transactiondescription', 'memo'],
    amount: ['amount', 'signedamount', 'transactionamount', 'value'],
    debit: ['debit', 'withdrawal', 'withdrawals', 'withdrawalamount', 'moneyout'],
    credit: ['credit', 'deposit', 'deposits', 'depositamount', 'moneyin'],
    currency: ['currency', 'curr'],
    account: ['account', 'accountname'],
    reference: ['reference', 'transactionid', 'confirmation', 'trace'],
    statement: ['statement', 'statementid', 'period'],
    start: ['statementstart', 'coveragefrom', 'periodstart'],
    end: ['statementend', 'coverageto', 'periodend'],
    opening: ['openingbalance', 'startingbalance', 'beginningbalance'],
    closing: ['closingbalance', 'endingbalance'],
    balance: ['runningbalance', 'balance']
  };

  function parseDate(value, dateOrder) {
    const text = String(value || '').trim();
    let match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    let year, month, day;
    if (match) [, year, month, day] = match;
    else {
      match = text.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$/);
      if (match) {
        let first = Number(match[1]), second = Number(match[2]);
        year = match[3];
        if (!dateOrder || dateOrder === 'auto') {
          if (first > 12 && second <= 12) dateOrder = 'DMY';
          else if (second > 12 && first <= 12) dateOrder = 'MDY';
          else fail(`Date “${text}” is ambiguous. Choose day/month/year or month/day/year.`);
        }
        if (dateOrder === 'DMY') { day = first; month = second; }
        else if (dateOrder === 'MDY') { month = first; day = second; }
        else fail('Choose a supported date order: day/month/year or month/day/year.');
      } else {
        match = text.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/);
        if (!match) fail(`Date “${text}” is not in a supported unambiguous format.`);
        const monthMap = { jan:1, january:1, feb:2, february:2, mar:3, march:3, apr:4, april:4, may:5, jun:6, june:6, jul:7, july:7, aug:8, august:8, sep:9, sept:9, september:9, oct:10, october:10, nov:11, november:11, dec:12, december:12 };
        day = Number(match[1]); month = monthMap[match[2].toLowerCase()]; year = match[3];
        if (!month) fail(`Date “${text}” has an unrecognized month.`);
      }
    }
    year = Number(year); month = Number(month); day = Number(day);
    if (year < 100) year += year < 50 ? 2000 : 1900;
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) fail(`Date “${text}” is not a calendar date.`);
    return d.toISOString().slice(0, 10);
  }

  function parseMoney(value) {
    let text = String(value == null ? '' : value).trim();
    if (!text) fail('A transaction amount is blank.');
    let negative = false;
    if (/^\(.*\)$/.test(text)) { negative = true; text = text.slice(1, -1); }
    text = text.replace(/CAD|USD/gi, '').replace(/[\s$]/g, '');
    if (text.startsWith('-')) { negative = !negative; text = text.slice(1); }
    else if (text.startsWith('+')) text = text.slice(1);
    if (text.includes(',') && !/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(text)) {
      fail(`Amount “${value}” uses unclear comma grouping. Use a decimal point and standard thousands separators.`);
    }
    text = text.replace(/,/g, '');
    if (!/^\d+(?:\.\d{1,2})?$/.test(text)) fail(`Amount “${value}” is not a clear value with at most two decimals.`);
    const [whole, fraction = ''] = text.split('.');
    const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
    if (!Number.isSafeInteger(cents)) fail('An amount exceeds the safe numeric range.');
    return negative ? -cents : cents;
  }

  function uniqueNonblank(values) { return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))]; }
  function getCell(row, index) { return index < 0 ? '' : String(row.cells[index] == null ? '' : row.cells[index]).trim(); }

  function parseFile(file) {
    if (!file || typeof file !== 'object') fail('Each input must include a file name and content.');
    const name = String(file.name || 'selected.csv');
    const metadata = file.metadata || {};
    const text = decodeInput(file.data == null ? (file.text || '') : file.data);
    if (text.includes('\u0000')) fail(`“${name}” contains binary data; export it as a CSV first.`);
    const matrix = parseMatrix(text, chooseDelimiter(text));
    const h = matrix.headers;
    const idx = {};
    for (const role of Object.keys(ALIASES)) idx[role] = roleIndex(h, ALIASES[role], role, ['date','description'].includes(role));
    if ((idx.amount < 0) === (idx.debit < 0 || idx.credit < 0)) fail('Choose one signed Amount column or both Debit and Credit columns; the amount mapping is unclear.');
    if (idx.debit >= 0 !== (idx.credit >= 0)) fail('Both Debit and Credit columns are required when either is present.');
    if (idx.amount >= 0 && idx.debit >= 0) fail('Both signed Amount and Debit/Credit columns were found. Choose one amount representation.');
    if (idx.account < 0 && !String(metadata.accountName || '').trim()) fail(`Enter the account name for “${name}”.`);
    const currencyValues = idx.currency >= 0 ? uniqueNonblank(matrix.rows.map(r => getCell(r, idx.currency)).map(v => v.toUpperCase())) : [];
    if (currencyValues.length > 1) fail(`“${name}” contains mixed currencies (${currencyValues.join(', ')}). Separate the currencies before analysis.`);
    const currency = currencyValues[0] || String(metadata.currency || '').trim().toUpperCase();
    if (!currency) fail(`Choose the currency for “${name}”.`);
    if (currencyValues.length && metadata.currency && currencyValues[0] !== String(metadata.currency).trim().toUpperCase()) fail(`The selected currency conflicts with the currency column in “${name}”.`);
    const sign = String(metadata.signConvention || '').toLowerCase();
    if (idx.amount >= 0 && !['negative-outflow','positive-outflow'].includes(sign)) fail(`Choose the sign convention for “${name}”.`);
    const coverageFromMeta = String(metadata.coverageStart || '').trim();
    const coverageToMeta = String(metadata.coverageEnd || '').trim();
    if (!!coverageFromMeta !== !!coverageToMeta) fail(`Enter both statement coverage dates for “${name}”, or leave both blank.`);
    const fileCoverage = coverageFromMeta ? { start: parseDate(coverageFromMeta, 'auto'), end: parseDate(coverageToMeta, 'auto') } : null;
    if (fileCoverage && fileCoverage.start > fileCoverage.end) fail(`Statement coverage for “${name}” ends before it starts.`);

    const transactions = [];
    const statements = new Map();
    for (const source of matrix.rows) {
      const rawDate = getCell(source, idx.date);
      const date = parseDate(rawDate, metadata.dateOrder || 'auto');
      const description = getCell(source, idx.description);
      if (!description) fail(`Description is blank in “${name}”, row ${source.line}.`);
      let amountCents;
      if (idx.amount >= 0) {
        amountCents = parseMoney(getCell(source, idx.amount));
        if (sign === 'positive-outflow') amountCents = -amountCents;
      } else {
        const debit = getCell(source, idx.debit), credit = getCell(source, idx.credit);
        const debitCents = debit ? Math.abs(parseMoney(debit)) : 0;
        const creditCents = credit ? Math.abs(parseMoney(credit)) : 0;
        if (debitCents && creditCents) fail(`Both Debit and Credit are populated in “${name}”, row ${source.line}.`);
        if (!debit && !credit) fail(`Both Debit and Credit are blank in “${name}”, row ${source.line}.`);
        amountCents = creditCents - debitCents;
      }
      const account = getCell(source, idx.account) || String(metadata.accountName || '').trim();
      if (!account) fail(`Enter the account name for “${name}”.`);
      const rowCurrency = getCell(source, idx.currency).toUpperCase() || currency;
      if (rowCurrency !== currency) fail(`“${name}” contains mixed currencies. No rows were analyzed.`);
      const rowStart = getCell(source, idx.start);
      const rowEnd = getCell(source, idx.end);
      const coverage = rowStart || rowEnd ? { start: parseDate(rowStart, 'auto'), end: parseDate(rowEnd, 'auto') } : fileCoverage;
      if (coverage && (!coverage.start || !coverage.end || coverage.start > coverage.end)) fail(`Statement coverage is incomplete or invalid in “${name}”, row ${source.line}.`);
      const statementId = getCell(source, idx.statement) || `${name}:${coverage ? coverage.start + ':' + coverage.end : 'unspecified'}`;
      const record = {
        account, currency, date, description, amountCents,
        reference: getCell(source, idx.reference),
        sourceFile: name, sourceRow: source.line,
        coverage, statementId
      };
      transactions.push(record);
      const statementKey = `${account}\u0000${currency}\u0000${statementId}`;
      const summary = statements.get(statementKey) || { account, currency, statementId, coverage, sourceFile: name, opening: null, closing: null, openingSourceRow: null, closingSourceRow: null };
      const opening = getCell(source, idx.opening);
      const closing = getCell(source, idx.closing);
      if (opening) {
        const cents = parseMoney(opening);
        if (summary.opening != null && summary.opening !== cents) fail(`Opening balance changes inside statement “${statementId}”.`);
        if (summary.opening == null) summary.openingSourceRow = source.line;
        summary.opening = cents;
      }
      if (closing) {
        const cents = parseMoney(closing);
        if (summary.closing != null && summary.closing !== cents) fail(`Closing balance changes inside statement “${statementId}”.`);
        if (summary.closing == null) summary.closingSourceRow = source.line;
        summary.closing = cents;
      }
      if (coverage) {
        if (summary.coverage && (summary.coverage.start !== coverage.start || summary.coverage.end !== coverage.end)) {
          // Separate coverage ranges belong to separate statement IDs; do not merge them.
          summary.coverage = null;
        } else summary.coverage = coverage;
      }
      statements.set(statementKey, summary);
    }
    if (!transactions.length) fail(`“${name}” contains no transaction rows.`);
    return { name, transactions, statements: [...statements.values()], currency, delimiter: matrix.delimiter };
  }

  function dateMillis(iso) { return Date.parse(`${iso}T00:00:00Z`); }
  function addDays(iso, count) { return new Date(dateMillis(iso) + count * 86400000).toISOString().slice(0, 10); }
  function monthOf(iso) { return iso.slice(0, 7); }
  function monthList(start, end) {
    const out = [];
    let y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7));
    const last = monthOf(end);
    while (`${y}-${String(m).padStart(2, '0')}` <= last) {
      out.push(`${y}-${String(m).padStart(2, '0')}`);
      m += 1; if (m === 13) { m = 1; y += 1; }
      if (out.length > 240) fail('Declared coverage exceeds 20 years. Split the files into smaller periods.');
    }
    return out;
  }
  function median(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a,b) => a-b), mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid-1] + sorted[mid]) / 2);
  }

  const RULE_DESCRIPTIONS = Object.freeze({
    'same-transaction-signature': 'Groups rows with matching account, currency, date, amount, and reference or normalized description for review.',
    'first-time-in-these-files': 'Flags the first occurrence of a payee in the selected files.',
    'payee-amount-outlier': 'Compares a row with at least five earlier selected rows for the same payee, account, and currency.',
    'round-amount-context': 'Shows round-amount transactions as low-priority context prompts.',
    'weekend-date-context': 'Shows weekend-dated transactions as low-priority context prompts.',
    'declared-coverage-gap': 'Checks for uncovered dates between declared statement ranges.',
    'no-rows-in-declared-month': 'Checks declared coverage months that contain no transaction rows.',
    'balance-chain-break': 'Compares the closing balance of one statement with the next statement opening balance.',
    'balance-chain-not-checkable': 'Reports when adjacent statements do not contain balances needed for comparison.',
    'equal-opposite-transfer': 'Finds equal and opposite transfer-labelled rows across covered accounts.',
    'unmatched-transfer-candidate': 'Checks a covered transfer-labelled row for an equal and opposite row in another loaded account.'
  });

  function analyze(files) {
    if (!Array.isArray(files) || !files.length) fail('Choose at least one CSV file.');
    const parsed = files.map(parseFile);
    const transactions = parsed.flatMap(item => item.transactions).sort((a,b) => a.date.localeCompare(b.date) || a.sourceFile.localeCompare(b.sourceFile) || a.sourceRow-b.sourceRow);
    const duplicates = [], unusual = [], missing = [], transferPairs = [];
    const rulesRun = new Set([
      'same-transaction-signature', 'first-time-in-these-files',
      'round-amount-context', 'weekend-date-context'
    ]);

    const duplicateGroups = new Map();
    for (const tx of transactions) {
      const identity = tx.reference ? `ref:${normalizePayee(tx.reference)}` : `desc:${normalizePayee(tx.description)}`;
      const key = [tx.account.toUpperCase(), tx.currency, tx.date, tx.amountCents, identity].join('\u0000');
      const group = duplicateGroups.get(key) || [];
      group.push(tx); duplicateGroups.set(key, group);
    }
    for (const group of duplicateGroups.values()) {
      if (group.length < 2) continue;
      const fields = group[0].reference ? ['account','currency','date','amount','reference'] : ['account','currency','date','amount','normalized description'];
      duplicates.push({
        rule: 'same-transaction-signature', status: 'review',
        reason: `Same ${fields.slice(1).join(', ')} across these rows; this is a candidate, not a confirmed duplicate.`,
        matchingFields: fields,
        records: group.map(tx => ({ sourceFile: tx.sourceFile, sourceRow: tx.sourceRow, account: tx.account, date: tx.date, amountCents: tx.amountCents, description: tx.description }))
      });
    }

    const payeeHistory = new Map();
    for (const tx of transactions) {
      const payee = normalizePayee(tx.description) || tx.description.trim().toUpperCase();
      const key = `${tx.account.toUpperCase()}\u0000${tx.currency}\u0000${payee}`;
      const prior = payeeHistory.get(key) || [];
      if (!prior.length) unusual.push(unusualItem(tx, 'first-time-in-these-files', 'First time this payee appears in the selected files; it may be normal.', 0, 'informational'));
      if (prior.length >= 5) {
        rulesRun.add('payee-amount-outlier');
        const amounts = prior.map(value => Math.abs(value.amountCents));
        const center = median(amounts);
        const mad = median(amounts.map(value => Math.abs(value-center)));
        const threshold = Math.max(300, Math.round(5 * 1.4826 * mad));
        if (Math.abs(Math.abs(tx.amountCents)-center) > threshold) {
          unusual.push(unusualItem(tx, 'payee-amount-outlier', `Amount differs from this payee's prior median by more than the review threshold (${formatCents(center)} median).`, prior.length, 'review'));
        }
      }
      if (Math.abs(tx.amountCents) >= 10000 && Math.abs(tx.amountCents) % 10000 === 0) {
        unusual.push(unusualItem(tx, 'round-amount-context', 'Round amount is a low-priority context prompt only.', prior.length, 'low'));
      }
      const weekday = new Date(dateMillis(tx.date)).getUTCDay();
      if (weekday === 0 || weekday === 6) unusual.push(unusualItem(tx, 'weekend-date-context', 'Weekend date is a low-priority context prompt only.', prior.length, 'low'));
      prior.push(tx); payeeHistory.set(key, prior);
    }

    const statements = parsed.flatMap(item => item.statements);
    const accountNames = [...new Set(transactions.map(tx => tx.account))];
    const coverageByAccount = new Map();
    for (const tx of transactions) if (tx.coverage) {
      const list = coverageByAccount.get(tx.account) || [];
      const existing = list.find(item => item.start === tx.coverage.start && item.end === tx.coverage.end);
      if (existing) existing.sourceFiles = [...new Set([...existing.sourceFiles, tx.sourceFile])];
      else list.push({ start: tx.coverage.start, end: tx.coverage.end, sourceFiles: [tx.sourceFile] });
      coverageByAccount.set(tx.account, list);
    }
    for (const [account, ranges] of coverageByAccount.entries()) {
      ranges.sort((a,b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
      const mergedRanges = [];
      for (const range of ranges) {
        const last = mergedRanges[mergedRanges.length - 1];
        if (last && dateMillis(range.start) <= dateMillis(addDays(last.end, 1))) {
          if (range.end > last.end) last.end = range.end;
          last.sourceFiles = [...new Set([...last.sourceFiles, ...range.sourceFiles])];
        } else mergedRanges.push({ ...range, sourceFiles: [...range.sourceFiles] });
      }
      coverageByAccount.set(account, mergedRanges);
      if (mergedRanges.length > 1) rulesRun.add('declared-coverage-gap');
      if (mergedRanges.length) rulesRun.add('no-rows-in-declared-month');
      for (let i = 1; i < mergedRanges.length; i += 1) {
        const previous = mergedRanges[i-1], current = mergedRanges[i];
        if (!previous || !current) continue;
        if (dateMillis(current.start) > dateMillis(addDays(previous.end, 1))) {
          const accountRows = transactions.filter(tx => tx.account === account);
          const previousRows = accountRows.filter(tx => previous.sourceFiles.includes(tx.sourceFile) && tx.date <= previous.end).sort((a,b) => a.date.localeCompare(b.date) || a.sourceRow-b.sourceRow);
          const currentRows = accountRows.filter(tx => current.sourceFiles.includes(tx.sourceFile) && tx.date >= current.start).sort((a,b) => a.date.localeCompare(b.date) || a.sourceRow-b.sourceRow);
          const records = [previousRows.at(-1), currentRows[0]].filter(Boolean).map(sourceOf);
          missing.push({ rule: 'declared-coverage-gap', status: 'review', account, from: addDays(previous.end, 1), to: addDays(current.start, -1), sourceFiles: [...new Set([...previous.sourceFiles, ...current.sourceFiles])], records, reason: 'No selected statement covers this date range; confirm whether a statement is absent.' });
        }
      }
      const accountTx = transactions.filter(tx => tx.account === account);
      for (const range of mergedRanges) {
        for (const month of monthList(range.start, range.end)) {
          const hasRow = accountTx.some(tx => monthOf(tx.date) === month && tx.date >= range.start && tx.date <= range.end);
          if (!hasRow) {
            const start = `${month}-01`;
            const [year, monthNumber] = month.split('-').map(Number);
            const nextMonth = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
            const coveredRows = accountTx.filter(tx => tx.coverage && range.sourceFiles.includes(tx.sourceFile) && tx.coverage.start <= start && tx.coverage.end >= start && tx.date >= tx.coverage.start && tx.date <= tx.coverage.end);
            const before = coveredRows.filter(tx => tx.date < start).sort((a,b) => b.date.localeCompare(a.date) || b.sourceRow-a.sourceRow)[0];
            const after = coveredRows.filter(tx => tx.date >= nextMonth).sort((a,b) => a.date.localeCompare(b.date) || a.sourceRow-b.sourceRow)[0];
            const records = [before, after].filter(Boolean).map(sourceOf);
            missing.push({ rule: 'no-rows-in-declared-month', status: 'review', account, month, sourceFiles: range.sourceFiles, records, reason: 'No transaction rows appear in this declared coverage month; confirm no activity versus an incomplete export.' });
          }
        }
      }
    }

    const statementsByAccount = new Map();
    for (const statement of statements) if (statement.coverage) {
      const key = `${statement.account.toUpperCase()}\u0000${statement.currency}`;
      const list = statementsByAccount.get(key) || [];
      list.push(statement); statementsByAccount.set(key, list);
    }
    for (const [, list] of statementsByAccount.entries()) {
      const account = list[0].account;
      list.sort((a,b) => a.coverage.start.localeCompare(b.coverage.start));
      for (let i = 1; i < list.length; i += 1) {
        const previous = list[i-1], current = list[i];
        if (previous.currency !== current.currency) continue;
        if (previous.closing == null || current.opening == null) {
          rulesRun.add('balance-chain-not-checkable');
          missing.push({ rule: 'balance-chain-not-checkable', status: 'review', account, from: previous.coverage.end, to: current.coverage.start, sourceFiles: [previous.sourceFile, current.sourceFile], records: statementBoundaryRows(previous, transactions, 'last').concat(statementBoundaryRows(current, transactions, 'first')), reason: 'Opening or closing balance was not provided for both statements; balance chaining is not checkable.' });
        } else if (previous.closing !== current.opening) {
          rulesRun.add('balance-chain-break');
          const differenceCents = current.opening-previous.closing;
          missing.push({ rule: 'balance-chain-break', status: 'review', account, from: previous.coverage.end, to: current.coverage.start, differenceCents, sourceFiles: [previous.sourceFile, current.sourceFile], records: statementBoundaryRows(previous, transactions, 'last').concat(statementBoundaryRows(current, transactions, 'first')), reason: `Next opening balance differs from the prior closing balance by ${formatCents(differenceCents)}.` });
        } else {
          rulesRun.add('balance-chain-break');
        }
      }
    }

    const transferRows = transactions.filter(tx => /\b(?:TRANSFER|XFER)\b/i.test(tx.description));
    if (transferRows.length) rulesRun.add('equal-opposite-transfer');
    const paired = new Set();
    for (const tx of transferRows) {
      if (paired.has(tx)) continue;
      const match = transferRows.find(other => other !== tx && !paired.has(other) && other.account !== tx.account && other.currency === tx.currency && other.amountCents === -tx.amountCents && Math.abs(dateMillis(other.date)-dateMillis(tx.date)) <= 3*86400000 && coverageContains(coverageByAccount.get(tx.account), tx.date) && coverageContains(coverageByAccount.get(other.account), other.date));
      if (match) {
        paired.add(tx); paired.add(match);
        transferPairs.push({ rule: 'equal-opposite-transfer', status: 'review', reason: 'Equal and opposite amounts are within three days across two accounts with declared coverage; confirm this is an internal transfer.', sourceFiles: [...new Set([tx.sourceFile, match.sourceFile])], records: [tx,match].map(sourceOf) });
      } else if (accountNames.some(name => name !== tx.account) && coverageContains(coverageByAccount.get(tx.account), tx.date)) {
        const otherCovered = accountNames.some(name => name !== tx.account && coverageContains(coverageByAccount.get(name), tx.date));
        if (otherCovered) {
          rulesRun.add('unmatched-transfer-candidate');
          missing.push({ rule: 'unmatched-transfer-candidate', status: 'review', account: tx.account, date: tx.date, sourceFiles: [tx.sourceFile], records: [sourceOf(tx)], reason: 'Transfer-labelled row has no equal and opposite row in another loaded account with coverage for this date.' });
        }
      }
    }
    return { transactions, duplicates, unusual, missing, transferPairs, rulesRun: [...rulesRun], sourceFiles: parsed.map(item => ({ name:item.name, rows:item.transactions.length, delimiter:item.delimiter, currency:item.currency })) };
  }

  function statementBoundaryRows(statement, transactions, side) {
    const rows = transactions.filter(tx => tx.sourceFile === statement.sourceFile && tx.statementId === statement.statementId)
      .sort((a,b) => a.sourceRow-b.sourceRow);
    const sourceRow = side === 'last' ? statement.closingSourceRow : statement.openingSourceRow;
    const row = (sourceRow && rows.find(item => item.sourceRow === sourceRow)) || (side === 'last' ? rows.at(-1) : rows[0]);
    return row ? [sourceOf(row)] : [];
  }

  function coverageContains(ranges, date) { return !!ranges && ranges.some(range => date >= range.start && date <= range.end); }
  function sourceOf(tx) { return { sourceFile: tx.sourceFile, sourceRow: tx.sourceRow, account: tx.account, currency: tx.currency, date: tx.date, amountCents: tx.amountCents, description: tx.description }; }
  function unusualItem(tx, rule, reason, sampleSize, priority) {
    return { rule, priority, sampleSize, reason, ...sourceOf(tx) };
  }
  function formatCents(cents) { return `${cents < 0 ? '-' : ''}$${(Math.abs(cents)/100).toFixed(2)}`; }
  function csvCell(value) {
    let text = String(value == null ? '' : value);
    if (/^[\u0000-\u0020]*[=+\-@]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g,'""')}"` : text;
  }

  function findingsCSV(result) {
    const head = ['List','Rule','Status','Priority','Account','Date or period','Amount difference','Sample size','Source file','Source row','Reason'];
    const rows = [];
    for (const item of result.duplicates) for (const record of item.records) rows.push(['Likely duplicate',item.rule,item.status,'',record.account,record.date,'',item.records.length,record.sourceFile,record.sourceRow,item.reason]);
    for (const item of result.unusual) rows.push(['Unusual',item.rule,'review',item.priority,item.account,item.date,'',item.sampleSize,item.sourceFile,item.sourceRow,item.reason]);
    for (const item of result.missing) rows.push(['Coverage, balance and transfer review',item.rule,item.status,'',item.account,item.month || `${item.from || ''}${item.to ? ' to '+item.to : ''}`,item.differenceCents == null ? '' : formatCents(item.differenceCents), '',item.sourceFile || '',item.sourceRow || '',item.reason]);
    for (const item of result.transferPairs) for (const record of item.records) rows.push(['Matched transfer review', item.rule, item.status, '', record.account, record.date, formatCents(record.amountCents), item.records.length, record.sourceFile, record.sourceRow, item.reason]);
    return [head,...rows].map(row => row.map(csvCell).join(',')).join('\r\n')+'\r\n';
  }

  return Object.freeze({
    decodeInput, chooseDelimiter, parseMatrix, parseCSV(input) {
      const text = decodeInput(input);
      if (text.includes('\u0000')) fail('The file contains binary data.');
      const delimiter = chooseDelimiter(text);
      return parseMatrix(text, delimiter);
    },
    parseDate, parseMoney, parseFile, analyze, findingsCSV, formatCents, RULE_DESCRIPTIONS
  });
});
