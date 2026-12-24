'use strict';
// SHA-1, SHA-256, SHA-384 and SHA-512, fed a piece at a time: signing an app
// hashes every page of it as it is written, which Web Crypto's one-shot,
// asynchronous digest can't follow.

function primes(n) {
  const out = [];
  for (let c = 2; out.length < n; c++) if (out.every(p => c % p)) out.push(c);
  return out;
}
/** The first 64 bits of the fractional part of the `k`-th root of `p`. */
function rootBits(p, k) {
  const target = BigInt(p) << BigInt(64 * k);
  let lo = 0n, hi = 1n << 72n;
  while (lo < hi) { const mid = (lo + hi + 1n) >> 1n; if (mid ** BigInt(k) <= target) lo = mid; else hi = mid - 1n; }
  return lo & 0xFFFFFFFFFFFFFFFFn;
}
const PRIMES = primes(80);
const CUBE = PRIMES.map(p => rootBits(p, 3));
const K256 = Int32Array.from(CUBE.slice(0, 64), v => Number(v >> 32n));
const K512 = new Int32Array(160);
CUBE.forEach((v, i) => { K512[i * 2] = Number(v >> 32n); K512[i * 2 + 1] = Number(v & 0xFFFFFFFFn); });
const SQUARE = PRIMES.slice(0, 16).map(p => rootBits(p, 2));
const words64 = list => Int32Array.from(list.flatMap(v => [Number(v >> 32n), Number(v & 0xFFFFFFFFn)]));
const INITIAL = {
  sha1: Int32Array.of(0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0),
  sha256: Int32Array.from(SQUARE.slice(0, 8), v => Number(v >> 32n)),
  sha512: words64(SQUARE.slice(0, 8)),
  sha384: words64(SQUARE.slice(8, 16)),
};

const W1 = new Int32Array(80), W2 = new Int32Array(64), W5 = new Int32Array(160);

function sha1Blocks(h, d, at, end) {
  const w = W1;
  let a = h[0], b = h[1], c = h[2], e4 = h[3], e = h[4];
  for (; at < end; at += 64) {
    for (let i = 0, p = at; i < 16; i++, p += 4) w[i] = d[p] << 24 | d[p + 1] << 16 | d[p + 2] << 8 | d[p + 3];
    for (let i = 16; i < 80; i++) { const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = x << 1 | x >>> 31; }
    const a0 = a, b0 = b, c0 = c, d0 = e4, e0 = e;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c | ~b & e4) + 0x5A827999 : i < 40 ? (b ^ c ^ e4) + 0x6ED9EBA1
        : i < 60 ? (b & c | b & e4 | c & e4) + 0x8F1BBCDC : (b ^ c ^ e4) + 0xCA62C1D6;
      const t = (a << 5 | a >>> 27) + f + e + w[i] | 0;
      e = e4; e4 = c; c = b << 30 | b >>> 2; b = a; a = t;
    }
    a = a + a0 | 0; b = b + b0 | 0; c = c + c0 | 0; e4 = e4 + d0 | 0; e = e + e0 | 0;
  }
  h[0] = a; h[1] = b; h[2] = c; h[3] = e4; h[4] = e;
}

function sha256Blocks(h, d, at, end) {
  const w = W2, K = K256;
  let h0 = h[0], h1 = h[1], h2 = h[2], h3 = h[3], h4 = h[4], h5 = h[5], h6 = h[6], h7 = h[7];
  for (; at < end; at += 64) {
    for (let i = 0, p = at; i < 16; i++, p += 4) w[i] = d[p] << 24 | d[p + 1] << 16 | d[p + 2] << 8 | d[p + 3];
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      w[i] = (w[i - 16] + w[i - 7] | 0) + ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ x >>> 3)
        + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ y >>> 10) | 0;
    }
    let a = h0, b = h1, c = h2, dd = h3, e = h4, f = h5, g = h6, hh = h7;
    for (let i = 0; i < 64; i++) {
      const t1 = hh + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + (g ^ e & (f ^ g)) + K[i] + w[i] | 0;
      const t2 = ((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + (a & b | c & (a | b)) | 0;
      hh = g; g = f; f = e; e = dd + t1 | 0; dd = c; c = b; b = a; a = t1 + t2 | 0;
    }
    h0 = h0 + a | 0; h1 = h1 + b | 0; h2 = h2 + c | 0; h3 = h3 + dd | 0;
    h4 = h4 + e | 0; h5 = h5 + f | 0; h6 = h6 + g | 0; h7 = h7 + hh | 0;
  }
  h[0] = h0; h[1] = h1; h[2] = h2; h[3] = h3; h[4] = h4; h[5] = h5; h[6] = h6; h[7] = h7;
}

// 64-bit words as pairs of 32-bit halves. Sums of low halves stay exact in a double.
function sha512Blocks(h, d, at, end) {
  const w = W5, K = K512, s = new Int32Array(16);
  for (; at < end; at += 128) {
    for (let i = 0, p = at; i < 32; i++, p += 4) w[i] = d[p] << 24 | d[p + 1] << 16 | d[p + 2] << 8 | d[p + 3];
    for (let i = 32; i < 160; i += 2) {
      const xh = w[i - 30], xl = w[i - 29], yh = w[i - 4], yl = w[i - 3];
      const ah = (xh >>> 1 | xl << 31) ^ (xh >>> 8 | xl << 24) ^ xh >>> 7;
      const al = (xl >>> 1 | xh << 31) ^ (xl >>> 8 | xh << 24) ^ (xl >>> 7 | xh << 25);
      const bh = (yh >>> 19 | yl << 13) ^ (yl >>> 29 | yh << 3) ^ yh >>> 6;
      const bl = (yl >>> 19 | yh << 13) ^ (yh >>> 29 | yl << 3) ^ (yl >>> 6 | yh << 26);
      const lo = (al >>> 0) + (bl >>> 0) + (w[i - 31] >>> 0) + (w[i - 13] >>> 0);
      w[i + 1] = lo;
      w[i] = ah + bh + w[i - 32] + w[i - 14] + (lo / 4294967296 | 0);
    }
    s.set(h);
    for (let i = 0; i < 160; i += 2) {
      const eh = s[8], el = s[9], ah = s[0], al = s[1];
      const S1h = (eh >>> 14 | el << 18) ^ (eh >>> 18 | el << 14) ^ (el >>> 9 | eh << 23);
      const S1l = (el >>> 14 | eh << 18) ^ (el >>> 18 | eh << 14) ^ (eh >>> 9 | el << 23);
      const chh = s[12] ^ eh & (s[10] ^ s[12]), chl = s[13] ^ el & (s[11] ^ s[13]);
      const lo1 = (s[15] >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K[i + 1] >>> 0) + (w[i + 1] >>> 0);
      const hi1 = s[14] + S1h + chh + K[i] + w[i] + (lo1 / 4294967296 | 0) | 0;
      const S0h = (ah >>> 28 | al << 4) ^ (al >>> 2 | ah << 30) ^ (al >>> 7 | ah << 25);
      const S0l = (al >>> 28 | ah << 4) ^ (ah >>> 2 | al << 30) ^ (ah >>> 7 | al << 25);
      const mjh = ah & s[2] | s[4] & (ah | s[2]), mjl = al & s[3] | s[5] & (al | s[3]);
      const lo2 = (S0l >>> 0) + (mjl >>> 0) + (lo1 | 0 ? lo1 % 4294967296 : 0);
      const hi2 = hi1 + S0h + mjh + (lo2 / 4294967296 | 0) | 0;
      const lo3 = (s[7] >>> 0) + lo1 % 4294967296;
      const hi3 = s[6] + hi1 + (lo3 / 4294967296 | 0) | 0;
      s[14] = s[12]; s[15] = s[13]; s[12] = s[10]; s[13] = s[11]; s[10] = eh; s[11] = el; s[8] = hi3; s[9] = lo3;
      s[6] = s[4]; s[7] = s[5]; s[4] = s[2]; s[5] = s[3]; s[2] = ah; s[3] = al; s[0] = hi2; s[1] = lo2;
    }
    for (let i = 0; i < 16; i += 2) {
      const lo = (h[i + 1] >>> 0) + (s[i + 1] >>> 0);
      h[i + 1] = lo;
      h[i] = h[i] + s[i] + (lo / 4294967296 | 0);
    }
  }
}

const KINDS = {
  sha1: { block: 64, size: 20, run: sha1Blocks },
  sha256: { block: 64, size: 32, run: sha256Blocks },
  sha384: { block: 128, size: 48, run: sha512Blocks },
  sha512: { block: 128, size: 64, run: sha512Blocks },
};

class Hash {
  constructor(name) {
    const key = name.toLowerCase().replace('-', '');
    this.kind = KINDS[key];
    if (!this.kind) throw new Error('Digest method not supported: ' + name);
    this.name = key;
    this.state = INITIAL[key].slice();
    this.held = new Uint8Array(this.kind.block); this.have = 0; this.length = 0;
  }
  update(data, encoding) {
    if (typeof data === 'string') data = Buffer.from(data, encoding);
    const { block, run } = this.kind;
    this.length += data.length;
    let at = 0;
    if (this.have) {
      const n = Math.min(block - this.have, data.length);
      this.held.set(data.subarray(0, n), this.have);
      this.have += n; at = n;
      if (this.have < block) return this;
      run(this.state, this.held, 0, block);
      this.have = 0;
    }
    const whole = at + Math.floor((data.length - at) / block) * block;
    if (whole > at) run(this.state, data, at, whole);
    if (whole < data.length) { this.held.set(data.subarray(whole)); this.have = data.length - whole; }
    return this;
  }
  copy() {
    const h = new Hash(this.name);
    h.state = this.state.slice(); h.held = this.held.slice(); h.have = this.have; h.length = this.length;
    return h;
  }
  digest(encoding) {
    const { block, size, run } = this.kind;
    const tail = new Uint8Array(this.have + 1 + (block >>> 3) > block ? block * 2 : block);
    tail.set(this.held.subarray(0, this.have));
    tail[this.have] = 0x80;
    new DataView(tail.buffer).setBigUint64(tail.length - 8, BigInt(this.length) * 8n);
    run(this.state, tail, 0, tail.length);
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4) out.writeUInt32BE(this.state[i >> 2] >>> 0, i);
    return encoding ? out.toString(encoding) : out;
  }
}

class Hmac {
  constructor(name, key) {
    if (typeof key === 'string') key = Buffer.from(key);
    this.inner = new Hash(name); this.outer = new Hash(name);
    const block = this.inner.kind.block;
    if (key.length > block) key = new Hash(name).update(key).digest();
    const pad = byte => { const p = new Uint8Array(block).fill(byte); for (let i = 0; i < key.length; i++) p[i] ^= key[i]; return p; };
    this.inner.update(pad(0x36)); this.outer.update(pad(0x5c));
  }
  update(data, encoding) { this.inner.update(data, encoding); return this; }
  copy() { const h = Object.create(Hmac.prototype); h.inner = this.inner.copy(); h.outer = this.outer.copy(); return h; }
  digest(encoding) { return this.outer.update(this.inner.digest()).digest(encoding); }
}

module.exports = { Hash, Hmac };
