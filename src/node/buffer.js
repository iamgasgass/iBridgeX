'use strict';
// The part of Node's Buffer the engine uses, on top of Uint8Array: the engine
// was written for Node and runs here unchanged, in a browser's worker.

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function binaryString(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return out;
}

function encode(text, encoding = 'utf8') {
  switch (encoding) {
    case 'utf8': case 'utf-8': return utf8Encoder.encode(text);
    case 'hex': {
      const clean = /^(?:[0-9a-f]{2})*/i.exec(text)[0];
      const out = new Uint8Array(clean.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
      return out;
    }
    case 'base64': case 'base64url': {
      let clean = text.replace(/=[\s\S]*$/, '').replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
      if (clean.length % 4 === 1) clean = clean.slice(0, -1);
      const raw = atob(clean);
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
      return out;
    }
    case 'latin1': case 'binary': case 'ascii': {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
      return out;
    }
    case 'utf16le': {
      const out = new Uint8Array(text.length * 2);
      for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); out[i * 2] = c; out[i * 2 + 1] = c >>> 8; }
      return out;
    }
    default: throw new TypeError('Unknown encoding: ' + encoding);
  }
}

const scratch = new DataView(new ArrayBuffer(8));

class Buffer extends Uint8Array {
  static from(value, encodingOrOffset, length) {
    if (typeof value === 'string') return Buffer.view(encode(value, encodingOrOffset));
    if (value instanceof ArrayBuffer) return new Buffer(value, encodingOrOffset, length);
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) value = value.data;
    const out = new Buffer(value.length);
    out.set(value);
    return out;
  }
  /** The same memory seen as a Buffer. */
  static view(bytes) { return new Buffer(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
  static alloc(size, fill) {
    const out = new Buffer(size);
    if (fill) out.fill(fill);
    return out;
  }
  static allocUnsafe(size) { return new Buffer(size); }
  static isBuffer(value) { return value instanceof Buffer; }
  static byteLength(text, encoding) { return typeof text === 'string' ? encode(text, encoding).length : text.byteLength; }
  static concat(list, total) {
    if (total === undefined) { total = 0; for (const part of list) total += part.length; }
    const out = new Buffer(total);
    let at = 0;
    for (const part of list) {
      if (at + part.length > total) { out.set(part.subarray(0, total - at), at); break; }
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
  static compare(a, b) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }

  slice(start, end) { return this.subarray(start, end); }
  equals(other) { return this.length === other.length && Buffer.compare(this, other) === 0; }
  compare(other) { return Buffer.compare(this, other); }

  toString(encoding = 'utf8', start = 0, end = this.length) {
    const part = start === 0 && end >= this.length ? this : this.subarray(start, end);
    switch (encoding) {
      case 'utf8': case 'utf-8': return utf8Decoder.decode(part);
      case 'hex': { let out = ''; for (let i = 0; i < part.length; i++) out += HEX[part[i]]; return out; }
      case 'base64': return btoa(binaryString(part));
      case 'base64url': return btoa(binaryString(part)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      case 'latin1': case 'binary': return binaryString(part);
      case 'ascii': return binaryString(part.map(b => b & 0x7f));
      case 'utf16le': {
        let out = '';
        for (let i = 0; i + 1 < part.length; i += 2) out += String.fromCharCode(part[i] | part[i + 1] << 8);
        return out;
      }
      default: throw new TypeError('Unknown encoding: ' + encoding);
    }
  }
  toJSON() { return { type: 'Buffer', data: Array.from(this) }; }

  copy(target, targetStart = 0, start = 0, end = this.length) {
    const n = Math.max(0, Math.min(end - start, target.length - targetStart, this.length - start));
    target.set(this.subarray(start, start + n), targetStart);
    return n;
  }
  write(text, offset = 0, length, encoding) {
    if (typeof offset === 'string') { encoding = offset; offset = 0; }
    if (typeof length === 'string') { encoding = length; length = undefined; }
    const data = encode(text, encoding);
    const n = Math.min(data.length, this.length - offset, length === undefined ? Infinity : length);
    this.set(data.subarray(0, n), offset);
    return n;
  }
  fill(value, start, end) {
    if (typeof value !== 'string') return super.fill(value, start, end);
    const data = encode(value);
    if (data.length === 1) return super.fill(data[0], start, end);
    for (let i = start || 0, n = end === undefined ? this.length : end; i < n; i++) this[i] = data[(i - (start || 0)) % data.length];
    return this;
  }
  indexOf(value, from = 0) {
    if (typeof value === 'number') return super.indexOf(value & 0xff, from);
    if (typeof value === 'string') value = encode(value);
    if (from < 0) from = Math.max(0, this.length + from);
    if (!value.length) return Math.min(from, this.length);
    const last = this.length - value.length;
    for (let i = super.indexOf(value[0], from); i >= 0 && i <= last; i = super.indexOf(value[0], i + 1)) {
      let k = 1;
      while (k < value.length && this[i + k] === value[k]) k++;
      if (k === value.length) return i;
    }
    return -1;
  }
  lastIndexOf(value, from) {
    if (typeof value === 'number') return from === undefined ? super.lastIndexOf(value & 0xff) : super.lastIndexOf(value & 0xff, from);
    if (typeof value === 'string') value = encode(value);
    let i = Math.min(from === undefined ? Infinity : from, this.length - value.length);
    for (; i >= 0; i--) {
      let k = 0;
      while (k < value.length && this[i + k] === value[k]) k++;
      if (k === value.length) return i;
    }
    return -1;
  }
  includes(value, from) { return this.indexOf(value, from) >= 0; }

  _need(at, n) { if (!(at >= 0 && at + n <= this.length)) throw new RangeError('offset ' + at + ' is out of bounds'); }
  readUInt8(at = 0) { this._need(at, 1); return this[at]; }
  writeUInt8(v, at = 0) { this._need(at, 1); this[at] = v; return at + 1; }
  readUInt16BE(at = 0) { this._need(at, 2); return this[at] << 8 | this[at + 1]; }
  readUInt16LE(at = 0) { this._need(at, 2); return this[at] | this[at + 1] << 8; }
  readUInt32BE(at = 0) { this._need(at, 4); return (this[at] << 24 | this[at + 1] << 16 | this[at + 2] << 8 | this[at + 3]) >>> 0; }
  readUInt32LE(at = 0) { this._need(at, 4); return (this[at] | this[at + 1] << 8 | this[at + 2] << 16 | this[at + 3] << 24) >>> 0; }
  readInt32BE(at = 0) { return this.readUInt32BE(at) | 0; }
  readInt32LE(at = 0) { return this.readUInt32LE(at) | 0; }
  readUIntBE(at, n) { this._need(at, n); let v = 0; for (let i = 0; i < n; i++) v = v * 256 + this[at + i]; return v; }
  readUIntLE(at, n) { this._need(at, n); let v = 0; for (let i = n - 1; i >= 0; i--) v = v * 256 + this[at + i]; return v; }
  writeUInt16BE(v, at = 0) { this._range(v, 0xFFFF); this._need(at, 2); this[at] = v >>> 8; this[at + 1] = v; return at + 2; }
  writeUInt16LE(v, at = 0) { this._range(v, 0xFFFF); this._need(at, 2); this[at] = v; this[at + 1] = v >>> 8; return at + 2; }
  writeUInt32BE(v, at = 0) {
    this._range(v, 0xFFFFFFFF); this._need(at, 4);
    this[at] = v >>> 24; this[at + 1] = v >>> 16; this[at + 2] = v >>> 8; this[at + 3] = v;
    return at + 4;
  }
  writeUInt32LE(v, at = 0) {
    this._range(v, 0xFFFFFFFF); this._need(at, 4);
    this[at] = v; this[at + 1] = v >>> 8; this[at + 2] = v >>> 16; this[at + 3] = v >>> 24;
    return at + 4;
  }
  writeUIntBE(v, at, n) { this._need(at, n); for (let i = n - 1; i >= 0; i--) { this[at + i] = v % 256; v = Math.floor(v / 256); } return at + n; }
  /** A value that does not fit is a bug upstream, as in Node: never cut silently. */
  _range(v, max) { if (!(v >= 0 && v <= max)) throw new RangeError('value ' + v + ' is out of range'); }

  _view() { return new DataView(this.buffer, this.byteOffset, this.byteLength); }
  readBigUInt64BE(at = 0) { return this._view().getBigUint64(at); }
  readBigUInt64LE(at = 0) { return this._view().getBigUint64(at, true); }
  readBigInt64BE(at = 0) { return this._view().getBigInt64(at); }
  readBigInt64LE(at = 0) { return this._view().getBigInt64(at, true); }
  writeBigUInt64BE(v, at = 0) { this._view().setBigUint64(at, v); return at + 8; }
  writeBigUInt64LE(v, at = 0) { this._view().setBigUint64(at, v, true); return at + 8; }
  writeBigInt64BE(v, at = 0) { this._view().setBigInt64(at, v); return at + 8; }
  writeBigInt64LE(v, at = 0) { this._view().setBigInt64(at, v, true); return at + 8; }
  readFloatBE(at = 0) { return this._view().getFloat32(at); }
  readFloatLE(at = 0) { return this._view().getFloat32(at, true); }
  readDoubleBE(at = 0) { return this._view().getFloat64(at); }
  readDoubleLE(at = 0) { return this._view().getFloat64(at, true); }
  writeDoubleBE(v, at = 0) { this._need(at, 8); scratch.setFloat64(0, v); this.set(new Uint8Array(scratch.buffer), at); return at + 8; }
  writeDoubleLE(v, at = 0) { this._need(at, 8); scratch.setFloat64(0, v, true); this.set(new Uint8Array(scratch.buffer), at); return at + 8; }
}

module.exports = { Buffer };
