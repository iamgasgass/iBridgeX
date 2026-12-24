'use strict';
// Inflating an entry that is whole in memory, and CRC-32. Larger entries and
// what is written go through the browser's own streams (engine/sign/zip.js).

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A lookup by the next `max` bits (first bit lowest): symbol << 4 | length. */
function table(lengths) {
  let max = 0;
  const count = new Uint16Array(17);
  for (const l of lengths) { count[l]++; if (l > max) max = l; }
  count[0] = 0;
  const next = new Uint16Array(17);
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = code + count[b - 1] << 1; next[b] = code; if (code + count[b] > 1 << b) throw new Error('invalid code lengths'); }
  max = Math.max(max, 1);
  const out = new Uint16Array(1 << max);
  lengths.forEach((l, symbol) => {
    if (!l) return;
    let c = next[l]++, r = 0;
    for (let i = 0; i < l; i++, c >>= 1) r = r << 1 | c & 1;
    for (; r < out.length; r += 1 << l) out[r] = symbol << 4 | l;
  });
  return { out, mask: out.length - 1 };
}
let fixed = null;

/** Raw deflate `data` inflated: exactly `size` bytes, or an error. */
function inflateRaw(data, size) {
  const out = Buffer.allocUnsafe(size);
  let at = 0, hold = 0, bits = 0, o = 0, last = false;
  const need = n => { while (bits < n) { if (at >= data.length + 4) throw new Error('unexpected end of data'); hold |= (data[at++] | 0) << bits; bits += 8; } };
  const take = n => { if (!n) return 0; need(n); const v = hold & (1 << n) - 1; hold >>>= n; bits -= n; return v; };
  const symbol = t => {
    need(15);
    const e = t.out[hold & t.mask], l = e & 15;
    if (!l) throw new Error('invalid code');
    hold >>>= l; bits -= l;
    return e >> 4;
  };
  while (!last) {
    last = take(1) === 1;
    const kind = take(2);
    if (kind === 0) {
      at -= bits >> 3; hold = bits = 0;
      const n = data[at] | data[at + 1] << 8;
      if (n !== (~(data[at + 2] | data[at + 3] << 8) & 0xFFFF)) throw new Error('invalid stored block');
      at += 4;
      if (at + n > data.length || o + n > size) throw new Error('unexpected end of data');
      out.set(data.subarray(at, at + n), o);
      at += n; o += n;
      continue;
    }
    if (kind === 3) throw new Error('invalid block type');
    let lit, dist;
    if (kind === 1) {
      if (!fixed) {
        const l = new Uint8Array(288).fill(8); l.fill(9, 144, 256); l.fill(7, 256, 280);
        fixed = [table(l), table(new Uint8Array(30).fill(5))];
      }
      [lit, dist] = fixed;
    } else {
      const nl = take(5) + 257, nd = take(5) + 1, nc = take(4) + 4;
      const cl = new Uint8Array(19);
      for (let i = 0; i < nc; i++) cl[ORDER[i]] = take(3);
      const ct = table(cl), l = new Uint8Array(nl + nd);
      for (let i = 0; i < l.length;) {
        const s = symbol(ct);
        if (s < 16) { l[i++] = s; continue; }
        if (s === 16 && !i) throw new Error('invalid code lengths');
        const v = s === 16 ? l[i - 1] : 0, n = s === 16 ? 3 + take(2) : s === 17 ? 3 + take(3) : 11 + take(7);
        if (i + n > l.length) throw new Error('invalid code lengths');
        l.fill(v, i, i + n); i += n;
      }
      lit = table(l.subarray(0, nl)); dist = table(l.subarray(nl));
    }
    for (;;) {
      const s = symbol(lit);
      if (s < 256) { if (o >= size) throw new Error('wrong size'); out[o++] = s; continue; }
      if (s === 256) break;
      if (s > 285) throw new Error('invalid length');
      const n = LENGTH_BASE[s - 257] + take(LENGTH_EXTRA[s - 257]), ds = symbol(dist);
      if (ds > 29) throw new Error('invalid distance');
      const d = DIST_BASE[ds] + take(DIST_EXTRA[ds]);
      if (d > o || o + n > size) throw new Error('invalid distance');
      if (d >= n) out.copyWithin(o, o - d, o - d + n); else for (let i = 0; i < n; i++) out[o + i] = out[o + i - d];
      o += n;
    }
  }
  if (at - (bits >> 3) > data.length) throw new Error('unexpected end of data');
  if (o !== size) throw new Error('wrong size');
  return out;
}

// Slicing by 4: an app's hundred megabytes go through here twice.
const T = Array.from({ length: 4 }, () => new Int32Array(256));
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ c >>> 1 : c >>> 1; T[0][n] = c; }
for (let n = 0; n < 256; n++) for (let k = 1; k < 4; k++) T[k][n] = T[k - 1][n] >>> 8 ^ T[0][T[k - 1][n] & 0xff];
const [T0, T1, T2, T3] = T;
function crc32(data, crc = 0) {
  let c = ~crc, i = 0;
  for (const n = data.length - 3; i < n; i += 4) {
    c ^= data[i] | data[i + 1] << 8 | data[i + 2] << 16 | data[i + 3] << 24;
    c = T3[c & 0xff] ^ T2[c >>> 8 & 0xff] ^ T1[c >>> 16 & 0xff] ^ T0[c >>> 24];
  }
  for (; i < data.length; i++) c = T0[(c ^ data[i]) & 0xff] ^ c >>> 8;
  return ~c >>> 0;
}

module.exports = { inflateRaw, crc32 };
