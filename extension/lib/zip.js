/* A minimal ZIP writer (store method, no compression). Images are already compressed,
   so storing keeps the code small and the export fast. Runs in browsers and in Node. */
(function (root) {
  'use strict';
  const GPTX = root.GPTX = root.GPTX || {};

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (typeof data === 'string') return new TextEncoder().encode(data);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw new TypeError('A ZIP entry must be a string or bytes.');
  }

  function dosStamp(date) {
    const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
    const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
      date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
    };
  }

  // "a/b.png" taken → "a/b (2).png"
  function uniquePath(name, taken) {
    if (!taken.has(name)) return name;
    const slash = name.lastIndexOf('/');
    const dir = name.slice(0, slash + 1);
    const file = name.slice(slash + 1);
    const dot = file.lastIndexOf('.');
    const base = dot > 0 ? file.slice(0, dot) : file;
    const ext = dot > 0 ? file.slice(dot) : '';
    for (let n = 2; ; n++) {
      const candidate = `${dir}${base} (${n})${ext}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  class ZipWriter {
    constructor() {
      this.entries = [];
      this.names = new Set();
    }

    // Adds a file and returns the path it got (a number is added if the path is taken).
    add(path, data, date) {
      const name = uniquePath(String(path).replace(/\\/g, '/').replace(/^\/+/, ''), this.names);
      this.names.add(name);
      const bytes = toBytes(data);
      this.entries.push({ name, nameBytes: new TextEncoder().encode(name), bytes, crc: crc32(bytes), stamp: dosStamp(date) });
      return name;
    }

    get size() {
      return this.entries.length;
    }

    toUint8Array() {
      let localSize = 0;
      let centralSize = 0;
      for (const e of this.entries) {
        localSize += 30 + e.nameBytes.length + e.bytes.length;
        centralSize += 46 + e.nameBytes.length;
      }
      if (localSize + centralSize > 0xFFFFFFFF || this.entries.length > 0xFFFF) {
        throw new Error('The export is larger than 4 GB. Export fewer conversations at a time.');
      }
      const out = new Uint8Array(localSize + centralSize + 22);
      const view = new DataView(out.buffer);
      const offsets = [];
      let p = 0;

      for (const e of this.entries) {
        offsets.push(p);
        view.setUint32(p, 0x04034b50, true);       // local file header
        view.setUint16(p + 4, 20, true);           // version needed
        view.setUint16(p + 6, 0x0800, true);       // flags: names are UTF-8
        view.setUint16(p + 8, 0, true);            // method: store
        view.setUint16(p + 10, e.stamp.time, true);
        view.setUint16(p + 12, e.stamp.date, true);
        view.setUint32(p + 14, e.crc, true);
        view.setUint32(p + 18, e.bytes.length, true);
        view.setUint32(p + 22, e.bytes.length, true);
        view.setUint16(p + 26, e.nameBytes.length, true);
        view.setUint16(p + 28, 0, true);
        out.set(e.nameBytes, p + 30);
        out.set(e.bytes, p + 30 + e.nameBytes.length);
        p += 30 + e.nameBytes.length + e.bytes.length;
      }

      const centralStart = p;
      this.entries.forEach((e, i) => {
        view.setUint32(p, 0x02014b50, true);       // central directory header
        view.setUint16(p + 4, 20, true);           // version made by
        view.setUint16(p + 6, 20, true);           // version needed
        view.setUint16(p + 8, 0x0800, true);
        view.setUint16(p + 10, 0, true);
        view.setUint16(p + 12, e.stamp.time, true);
        view.setUint16(p + 14, e.stamp.date, true);
        view.setUint32(p + 16, e.crc, true);
        view.setUint32(p + 20, e.bytes.length, true);
        view.setUint32(p + 24, e.bytes.length, true);
        view.setUint16(p + 28, e.nameBytes.length, true);
        view.setUint16(p + 30, 0, true);           // extra field length
        view.setUint16(p + 32, 0, true);           // comment length
        view.setUint16(p + 34, 0, true);           // disk number
        view.setUint16(p + 36, 0, true);           // internal attributes
        view.setUint32(p + 38, 0, true);           // external attributes
        view.setUint32(p + 42, offsets[i], true);
        out.set(e.nameBytes, p + 46);
        p += 46 + e.nameBytes.length;
      });

      view.setUint32(p, 0x06054b50, true);         // end of central directory
      view.setUint16(p + 4, 0, true);
      view.setUint16(p + 6, 0, true);
      view.setUint16(p + 8, this.entries.length, true);
      view.setUint16(p + 10, this.entries.length, true);
      view.setUint32(p + 12, p - centralStart, true);
      view.setUint32(p + 16, centralStart, true);
      view.setUint16(p + 20, 0, true);
      return out;
    }

    toBlob() {
      return new Blob([this.toUint8Array()], { type: 'application/zip' });
    }
  }

  GPTX.crc32 = crc32;
  GPTX.uniquePath = uniquePath;
  GPTX.ZipWriter = ZipWriter;
  if (typeof module !== 'undefined' && module.exports) module.exports = GPTX;
})(typeof globalThis !== 'undefined' ? globalThis : this);
