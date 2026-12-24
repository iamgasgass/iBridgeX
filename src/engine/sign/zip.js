'use strict';
// Zip archives for IPAs: a reader (the central directory, ZIP64 included;
// entries read whole or streamed, their CRC-32 always checked) and the
// signed IPA's writer (unchanged entries copied over compressed as they
// were, new ones deflated, Unix modes and symlinks kept, ZIP64 when needed).
// From siboot X's sign/zip.js; what is streamed is inflated and deflated by
// the browser's own Compression Streams.

const fs = require('fs');
const { inflateRaw, crc32 } = require('zlib');

const LOCAL = 0x04034B50, CENTRAL = 0x02014B50, END = 0x06054B50, END64 = 0x06064B50, LOCATOR64 = 0x07064B50;
const MAX32 = 0xFFFFFFFF;

class ZipError extends Error {}

function dosTime(d) {
  const year = Math.max(d.getFullYear(), 1980);
  return [((d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)) & 0xFFFF,
    (((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF];
}

class Info {
  constructor(o) { Object.assign(this, o); }
  isDir() { return this.filename.endsWith('/'); }
}

function readAt(fd, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, position + got);
    if (n === 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/** An entry's bytes as they stream out of the archive: read(n) gives n bytes,
 * fewer only at the end; its size and CRC are checked when the end is reached. */
class EntryStream {
  constructor(pieces, info) { this.pieces = pieces; this.info = info; this.held = []; this.have = 0; this.crc = 0; this.size = 0; this.ended = false; }
  async read(n) {
    while (this.have < n && !this.ended) {
      let next;
      try { next = await this.pieces.next(); } catch (e) { throw new ZipError(this.info.filename + ': ' + e.message); }
      if (next.done) {
        this.ended = true;
        if (this.size !== this.info.fileSize) throw new ZipError(this.info.filename + ': wrong size');
        if (this.crc !== this.info.crc) throw new ZipError('bad CRC-32 for ' + this.info.filename);
        break;
      }
      const piece = Buffer.view(next.value);
      this.crc = crc32(piece, this.crc); this.size += piece.length;
      this.held.push(piece); this.have += piece.length;
    }
    if (this.held.length > 1) this.held = [Buffer.concat(this.held, this.have)];
    const all = this.held[0] || Buffer.alloc(0), out = all.subarray(0, n);
    this.held = all.length > n ? [all.subarray(n)] : [];
    this.have -= out.length;
    return out;
  }
  /** Reads what is left (so the CRC is checked), keeping none of it. */
  async drain() { while ((await this.read(1 << 20)).length); }
  close() { Promise.resolve(this.pieces.return()).catch(() => {}); }
}

const PIECE = 1 << 18;
async function* stored(raw) { for (let at = 0; at < raw.length; at += PIECE) yield raw.subarray(at, at + PIECE); }
/** `source` through the browser's (de)compressor, as it comes. */
async function* through(transform, source) {
  const writer = transform.writable.getWriter(), reader = transform.readable.getReader();
  const fed = (async () => { for await (const piece of source) { await writer.ready; await writer.write(piece); } await writer.close(); })();
  fed.catch(() => {});
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break; yield value; }
    await fed;
  } finally { reader.cancel().catch(() => {}); }
}

class ZipReader {
  constructor(path) {
    this.path = path;
    this.fd = fs.openSync(path, 'r');
    try { this.load(); } catch (e) { this.close(); throw e; }
  }

  load() {
    const size = fs.fstatSync(this.fd).size;
    // The end record is in the last 64 KiB + 22 bytes (its comment at most 65535).
    const tailLen = Math.min(size, 65557);
    const tail = readAt(this.fd, tailLen, size - tailLen);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === END && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) { at = i; break; }
    }
    if (at < 0) throw new ZipError('not a zip archive');
    const endPos = size - tailLen + at;
    let count = tail.readUInt16LE(at + 10), cdSize = tail.readUInt32LE(at + 12), cdStart = tail.readUInt32LE(at + 16);
    if (endPos >= 20) {
      const loc = readAt(this.fd, 20, endPos - 20);
      if (loc.length === 20 && loc.readUInt32LE(0) === LOCATOR64) {
        const e64Pos = Number(loc.readBigUInt64LE(8));
        const e64 = readAt(this.fd, 56, e64Pos);
        if (e64.length < 56 || e64.readUInt32LE(0) !== END64) throw new ZipError('bad ZIP64 end record');
        count = Number(e64.readBigUInt64LE(32)); cdSize = Number(e64.readBigUInt64LE(40)); cdStart = Number(e64.readBigUInt64LE(48));
      }
    }
    // Data before the archive (a self-extractor's stub) moves every offset, as zipfile allows.
    const concat = endPos - cdSize - cdStart - (endPos >= 20 && readAt(this.fd, 4, endPos - 20).readUInt32LE(0) === LOCATOR64 ? 76 : 0);
    if (cdStart + Math.max(concat, 0) + cdSize > size) throw new ZipError('the central directory runs past the file');
    const cd = readAt(this.fd, cdSize, cdStart + Math.max(concat, 0));
    this.infos = [];
    this.byName = new Map();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL) throw new ZipError('bad central directory');
      const flagBits = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
      const dt = cd.readUInt16LE(p + 12), dd = cd.readUInt16LE(p + 14);
      let crc = cd.readUInt32LE(p + 16), csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
      const external = cd.readUInt32LE(p + 38);
      let offset = cd.readUInt32LE(p + 42);
      const rawName = cd.subarray(p + 46, p + 46 + nameLen);
      const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      // ZIP64 extra field: the 0xFFFFFFFF fields, in order.
      for (let e = 0; e + 4 <= extra.length;) {
        const id = extra.readUInt16LE(e), len = extra.readUInt16LE(e + 2);
        if (id === 1) {
          let q = e + 4;
          const next = () => { const v = Number(extra.readBigUInt64LE(q)); q += 8; return v; };
          if (usize === MAX32 && q + 8 <= e + 4 + len) usize = next();
          if (csize === MAX32 && q + 8 <= e + 4 + len) csize = next();
          if (offset === MAX32 && q + 8 <= e + 4 + len) offset = next();
        }
        e += 4 + len;
      }
      // Some archivers leave out the flag that says a name is UTF-8: read as UTF-8 when it is.
      const utf8 = rawName.toString('utf8');
      const filename = flagBits & 0x800 || Buffer.from(utf8, 'utf8').equals(rawName) ? utf8 : rawName.toString('latin1');
      const info = new Info({ filename, flagBits, compressType: method, crc: crc >>> 0, compressSize: csize, fileSize: usize,
        headerOffset: offset + Math.max(concat, 0), externalAttr: external >>> 0,
        dateTime: [((dd >> 9) & 0x7f) + 1980, (dd >> 5) & 0xf, dd & 0x1f, (dt >> 11) & 0x1f, (dt >> 5) & 0x3f, (dt & 0x1f) * 2] });
      this.infos.push(info);
      this.byName.set(filename, info);
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  infolist() { return this.infos; }
  namelist() { return this.infos.map(i => i.filename); }
  getinfo(name) {
    const i = this.byName.get(name);
    if (!i) throw new ZipError('no ' + name + ' in the archive');
    return i;
  }

  /** Where an entry's data starts. */
  dataOffset(info) {
    if (info.flagBits & 1) throw new ZipError(info.filename + ' is encrypted');
    const head = readAt(this.fd, 30, info.headerOffset);
    if (head.length !== 30 || head.readUInt32LE(0) !== LOCAL) throw new ZipError('bad local header for ' + info.filename);
    return info.headerOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  }

  /** An entry's bytes, whole, CRC checked. */
  read(nameOrInfo) {
    const info = typeof nameOrInfo === 'string' ? this.getinfo(nameOrInfo) : nameOrInfo;
    const raw = readAt(this.fd, info.compressSize, this.dataOffset(info));
    if (raw.length !== info.compressSize) throw new ZipError(info.filename + ' ends early in the archive');
    let data;
    if (info.compressType === 8) {
      try { data = inflateRaw(raw, info.fileSize); } catch (e) { throw new ZipError(info.filename + ': ' + e.message); }
    } else if (info.compressType === 0) data = raw;
    else throw new ZipError(info.filename + ': compression method ' + info.compressType + ' is not supported');
    if (crc32(data) !== info.crc) throw new ZipError('bad CRC-32 for ' + info.filename);
    if (data.length !== info.fileSize) throw new ZipError(info.filename + ': wrong size');
    return data;
  }

  /** An entry's bytes as a stream (EntryStream), CRC checked at its end. */
  open(nameOrInfo) {
    const info = typeof nameOrInfo === 'string' ? this.getinfo(nameOrInfo) : nameOrInfo;
    const start = this.dataOffset(info);
    if (![0, 8].includes(info.compressType)) throw new ZipError(info.filename + ': compression method ' + info.compressType + ' is not supported');
    const raw = fs.viewSync(this.fd, start, info.compressSize);
    if (raw.length !== info.compressSize) throw new ZipError(info.filename + ' ends early in the archive');
    return new EntryStream(info.compressType === 8 ? through(new DecompressionStream('deflate-raw'), stored(raw)) : stored(raw), info);
  }

  close() {
    if (this.fd !== null) { try { fs.closeSync(this.fd); } catch (e) { /* closed */ } this.fd = null; }
  }
}

// --- writing ------------------------------------------------------------------

class Record {
  constructor(name, flags, method, dostime, dosdate, crc, csize, usize, offset, external, version) {
    Object.assign(this, { name, flags, method, dostime, dosdate, crc, csize, usize, offset, external, version });
  }
}

/** A new entry being written: deflated, and its CRC taken, as it comes. */
class NewEntry {
  constructor(writer, record) {
    this.w = writer; this.rec = record; this.crc = 0; this.usize = 0; this.csize = 0;
    const deflate = new CompressionStream('deflate-raw');
    this.feed = deflate.writable.getWriter();
    this.done = (async () => {
      const reader = deflate.readable.getReader();
      for (;;) { const { value, done } = await reader.read(); if (done) return; this.w.put(Buffer.view(value)); this.csize += value.length; }
    })();
    this.done.catch(() => {});
  }

  async write(data) {
    if (!data.length) return;
    this.usize += data.length;
    this.crc = crc32(data, this.crc);
    await this.feed.ready;
    // A copy: the caller may use its buffer again before it is deflated.
    await this.feed.write(new Uint8Array(data));
  }

  async close() {
    await this.feed.close();
    await this.done;
    const { crc, csize, usize } = this;
    if (usize >= MAX32 || csize >= MAX32) throw new ZipError(this.rec.name.toString('utf8') + ' is too big for one zip entry');
    const fields = Buffer.alloc(12);
    fields.writeUInt32LE(crc, 0); fields.writeUInt32LE(csize, 4); fields.writeUInt32LE(usize, 8);
    this.w.patch(this.rec.offset + 14, fields);
    Object.assign(this.rec, { crc, csize, usize });
    this.w.records.push(this.rec);
    this.w.openEntry = null;
  }
}

class ZipWriter {
  constructor(path) {
    this.path = path;
    this.fd = fs.openSync(path, 'w');
    this.records = []; this.openEntry = null;
    this.buf = Buffer.allocUnsafe(1 << 20); this.used = 0; this.flushed = 0;
  }

  get position() { return this.flushed + this.used; }

  put(data) {
    if (this.used + data.length > this.buf.length) {
      this.flush();
      if (data.length >= this.buf.length) { this.writeOut(data); return; }
    }
    data.copy(this.buf, this.used);
    this.used += data.length;
  }

  writeOut(data) {
    let done = 0;
    while (done < data.length) done += fs.writeSync(this.fd, data, done, data.length - done, this.flushed + done);
    this.flushed += data.length;
  }

  flush() {
    if (!this.used) return;
    const n = this.used;
    this.used = 0;
    this.writeOut(this.buf.subarray(0, n));
  }

  /** Writes `data` at `at` (a header filled in afterwards). */
  patch(at, data) {
    if (at >= this.flushed && at + data.length <= this.flushed + this.used) { data.copy(this.buf, at - this.flushed); return; }
    this.flush();
    fs.writeSync(this.fd, data, 0, data.length, at);
  }

  local(rec, extra = Buffer.alloc(0)) {
    rec.offset = this.position;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(LOCAL, 0); h.writeUInt16LE(rec.version, 4); h.writeUInt16LE(rec.flags, 6); h.writeUInt16LE(rec.method, 8);
    h.writeUInt16LE(rec.dostime, 10); h.writeUInt16LE(rec.dosdate, 12); h.writeUInt32LE(rec.crc >>> 0, 14);
    h.writeUInt32LE(Math.min(rec.csize, MAX32), 18); h.writeUInt32LE(Math.min(rec.usize, MAX32), 22);
    h.writeUInt16LE(rec.name.length, 26); h.writeUInt16LE(extra.length, 28);
    this.put(Buffer.concat([h, rec.name, extra]));
  }

  static name(name) {
    const raw = Buffer.from(name, 'utf8');
    // eslint-disable-next-line no-control-regex
    return [raw, /^[\x00-\x7f]*$/.test(name) ? 0 : 0x800];
  }

  /** A new entry: write its bytes, then close() it. */
  start(name, mode) {
    const [raw, flags] = ZipWriter.name(name);
    const [dostime, dosdate] = dosTime(new Date());
    const rec = new Record(raw, flags, 8, dostime, dosdate, 0, 0, 0, 0, ((0o100000 | (mode & 0o7777)) * 65536) >>> 0, 20);
    this.local(rec);
    this.openEntry = new NewEntry(this, rec);
    return this.openEntry;
  }

  async add(name, data, mode) {
    const e = this.start(name, mode);
    await e.write(data);
    await e.close();
  }

  symlink(name, target) {
    const [raw, flags] = ZipWriter.name(name);
    const data = Buffer.from(target, 'utf8');
    const [dostime, dosdate] = dosTime(new Date());
    const rec = new Record(raw, flags, 0, dostime, dosdate, crc32(data), data.length, data.length, 0, (0o120777 * 65536) >>> 0, 20);
    this.local(rec);
    this.put(data);
    this.records.push(rec);
  }

  /** Copies `info`'s entry from `reader` (the original archive) without inflating it. */
  async copyRaw(reader, info) {
    const start = reader.dataOffset(info);
    const [raw, flags] = ZipWriter.name(info.filename);
    const [y, mo, d, h, mi, s] = info.dateTime;
    const dostime = ((h << 11) | (mi << 5) | Math.floor(s / 2)) & 0xFFFF, dosdate = (((Math.max(y, 1980) - 1980) << 9) | (mo << 5) | d) & 0xFFFF;
    const big = info.compressSize >= MAX32 || info.fileSize >= MAX32;
    // Packed without Unix modes (a Windows tool): a plain file's, or nobody could read it.
    const external = info.externalAttr >>> 16 ? info.externalAttr : (info.externalAttr | 0o100644 << 16) >>> 0;
    const rec = new Record(raw, flags | (info.flagBits & 0x6), info.compressType, dostime, dosdate, info.crc, info.compressSize,
      info.fileSize, 0, external, big ? 45 : 20);
    let extra = Buffer.alloc(0);
    if (big) {
      extra = Buffer.alloc(20);
      extra.writeUInt16LE(1, 0); extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(BigInt(info.fileSize), 4); extra.writeBigUInt64LE(BigInt(info.compressSize), 12);
    }
    this.local(rec, extra);
    let left = info.compressSize, at = start, sinceYield = 0;
    while (left > 0) {
      const piece = readAt(reader.fd, Math.min(left, 1 << 20), at);
      if (!piece.length) throw new ZipError(info.filename + ' ends early in the archive');
      this.put(piece);
      left -= piece.length; at += piece.length; sinceYield += piece.length;
      // A big copy lets the page's requests in every 8 MiB.
      if (sinceYield >= 8 << 20) { sinceYield = 0; await new Promise(r => setTimeout(r)); }
    }
    this.records.push(rec);
  }

  /** Writes the central directory; the archive's size. */
  finish() {
    const start = this.position;
    for (const r of this.records) {
      const fields = [];
      let usize = r.usize, csize = r.csize, offset = r.offset;
      if (usize >= MAX32) { fields.push(usize); usize = MAX32; }
      if (csize >= MAX32) { fields.push(csize); csize = MAX32; }
      if (offset >= MAX32) { fields.push(offset); offset = MAX32; }
      let extra = Buffer.alloc(0);
      if (fields.length) {
        extra = Buffer.alloc(4 + 8 * fields.length);
        extra.writeUInt16LE(1, 0); extra.writeUInt16LE(8 * fields.length, 2);
        fields.forEach((v, i) => extra.writeBigUInt64LE(BigInt(v), 4 + 8 * i));
      }
      const version = fields.length ? 45 : r.version;
      const h = Buffer.alloc(46);
      h.writeUInt32LE(CENTRAL, 0); h.writeUInt16LE(0x0300 | version, 4); h.writeUInt16LE(version, 6); h.writeUInt16LE(r.flags, 8);
      h.writeUInt16LE(r.method, 10); h.writeUInt16LE(r.dostime, 12); h.writeUInt16LE(r.dosdate, 14); h.writeUInt32LE(r.crc >>> 0, 16);
      h.writeUInt32LE(csize, 20); h.writeUInt32LE(usize, 24); h.writeUInt16LE(r.name.length, 28); h.writeUInt16LE(extra.length, 30);
      h.writeUInt16LE(0, 32); h.writeUInt16LE(0, 34); h.writeUInt16LE(0, 36); h.writeUInt32LE(r.external >>> 0, 38); h.writeUInt32LE(offset, 42);
      this.put(Buffer.concat([h, r.name, extra]));
    }
    const end = this.position;
    const count = this.records.length, size = end - start;
    if (count >= 0xFFFF || size >= MAX32 || start >= MAX32) {
      const e64 = Buffer.alloc(56);
      e64.writeUInt32LE(END64, 0); e64.writeBigUInt64LE(44n, 4); e64.writeUInt16LE(0x032D, 12); e64.writeUInt16LE(45, 14);
      e64.writeUInt32LE(0, 16); e64.writeUInt32LE(0, 20); e64.writeBigUInt64LE(BigInt(count), 24); e64.writeBigUInt64LE(BigInt(count), 32);
      e64.writeBigUInt64LE(BigInt(size), 40); e64.writeBigUInt64LE(BigInt(start), 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(LOCATOR64, 0); loc.writeUInt32LE(0, 4); loc.writeBigUInt64LE(BigInt(end), 8); loc.writeUInt32LE(1, 16);
      const e = Buffer.alloc(22);
      e.writeUInt32LE(END, 0); e.writeUInt16LE(0xFFFF, 8); e.writeUInt16LE(0xFFFF, 10); e.writeUInt32LE(MAX32, 12); e.writeUInt32LE(MAX32, 16);
      this.put(Buffer.concat([e64, loc, e]));
    } else {
      const e = Buffer.alloc(22);
      e.writeUInt32LE(END, 0); e.writeUInt16LE(count, 8); e.writeUInt16LE(count, 10); e.writeUInt32LE(size, 12); e.writeUInt32LE(start, 16);
      this.put(e);
    }
    this.flush();
    const total = this.flushed;
    fs.closeSync(this.fd);
    this.fd = null;
    return total;
  }

  /** Drops an unfinished archive: closed and removed (a finished one stays). */
  abort() {
    if (this.fd === null) return;
    try { fs.closeSync(this.fd); } catch (e) { /* closed */ }
    this.fd = null;
    try { fs.unlinkSync(this.path); } catch (e) { /* gone */ }
  }
}

module.exports = { ZipError, ZipReader, ZipWriter, EntryStream, Info, crc32, MAX32 };
