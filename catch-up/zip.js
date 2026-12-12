/* OBSIDIAN Catch-up front door: store-only ZIP writer (no library). Works in the browser and in Node tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StoreZip = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i += 1) c = TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function dosStamp(date) {
    const year = Math.max(1980, date.getFullYear());
    return {
      time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
      date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
    };
  }

  function safeName(name) {
    const clean = String(name).replace(/\\/g, '/');
    if (!clean || clean.split('/').some(part => part === '' || part === '.' || part === '..') || /[\u0000-\u001f]/.test(clean)) {
      throw new Error('Unsafe file name in ZIP: ' + name);
    }
    return clean;
  }

  // entries: [{ name: 'folder/file.csv', data: string | Uint8Array }]. Returns a Uint8Array holding a valid ZIP.
  function build(entries, when) {
    const encoder = new TextEncoder();
    const stamp = dosStamp(when || new Date());
    const seen = new Set();
    const parts = [];
    const central = [];
    let offset = 0;
    if (entries.length > 0xFFFF) throw new Error('Too many files for this ZIP writer.');
    for (const entry of entries) {
      const name = safeName(entry.name);
      if (seen.has(name)) throw new Error('Duplicate file name in ZIP: ' + name);
      seen.add(name);
      const nameBytes = encoder.encode(name);
      const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
      if (data.length > 0xFFFFFFFE) throw new Error('A file is too large for this ZIP writer.');
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
      local.setUint16(8, 0, true); local.setUint16(10, stamp.time, true); local.setUint16(12, stamp.date, true);
      local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
      local.setUint16(26, nameBytes.length, true); local.setUint16(28, 0, true);
      parts.push(new Uint8Array(local.buffer), nameBytes, data);
      const header = new DataView(new ArrayBuffer(46));
      header.setUint32(0, 0x02014b50, true); header.setUint16(4, 20, true); header.setUint16(6, 20, true);
      header.setUint16(8, 0x0800, true); header.setUint16(10, 0, true); header.setUint16(12, stamp.time, true);
      header.setUint16(14, stamp.date, true); header.setUint32(16, crc, true); header.setUint32(20, data.length, true);
      header.setUint32(24, data.length, true); header.setUint16(28, nameBytes.length, true);
      header.setUint32(42, offset, true);
      central.push(new Uint8Array(header.buffer), nameBytes);
      offset += 30 + nameBytes.length + data.length;
    }
    const centralSize = central.reduce((sum, part) => sum + part.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
    const all = [...parts, ...central, new Uint8Array(end.buffer)];
    const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of all) { out.set(part, at); at += part.length; }
    return out;
  }

  return { build, crc32 };
});
