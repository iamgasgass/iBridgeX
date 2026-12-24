'use strict';
// AES (CBC, GCM), ChaCha20-Poly1305, X25519 and Ed25519, for the messages of
// a few hundred bytes the pairing and Apple's sign-in exchange. What moves
// whole apps (TLS to the iPhone) uses Web Crypto instead (cable/tls.js).

const { Hash } = require('./hashes');

// --- AES ----------------------------------------------------------------------

const SBOX = new Uint8Array(256), INV = new Uint8Array(256);
{
  let p = 1, q = 1;
  do {
    p = (p ^ p << 1 ^ (p & 0x80 ? 0x11B : 0)) & 0xff;
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    const x = q ^ (q << 1 | q >>> 7) ^ (q << 2 | q >>> 6) ^ (q << 3 | q >>> 5) ^ (q << 4 | q >>> 4);
    SBOX[p] = (x ^ 0x63) & 0xff;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let i = 0; i < 256; i++) INV[SBOX[i]] = i;
}
const x2 = b => (b << 1 ^ (b & 0x80 ? 0x1B : 0)) & 0xff;
const mul = (a, b) => { let r = 0; for (; b; b >>= 1, a = x2(a)) if (b & 1) r ^= a; return r; };
const M9 = new Uint8Array(256), M11 = new Uint8Array(256), M13 = new Uint8Array(256), M14 = new Uint8Array(256), M2 = new Uint8Array(256);
for (let i = 0; i < 256; i++) { M2[i] = x2(i); M9[i] = mul(i, 9); M11[i] = mul(i, 11); M13[i] = mul(i, 13); M14[i] = mul(i, 14); }

class Aes {
  constructor(key) {
    const nk = key.length / 4;
    if (![4, 6, 8].includes(nk)) throw new Error('Invalid key length');
    this.rounds = nk + 6;
    const w = new Uint8Array(16 * (this.rounds + 1));
    w.set(key);
    for (let i = key.length, rcon = 1; i < w.length; i += 4) {
      let t = [w[i - 4], w[i - 3], w[i - 2], w[i - 1]];
      const n = i / 4;
      if (n % nk === 0) { t = [SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]]; rcon = x2(rcon); }
      else if (nk > 6 && n % nk === 4) t = t.map(b => SBOX[b]);
      for (let k = 0; k < 4; k++) w[i + k] = w[i + k - key.length] ^ t[k];
    }
    this.w = w;
  }
  encrypt(block) {
    const w = this.w;
    let s = new Uint8Array(16);
    for (let i = 0; i < 16; i++) s[i] = block[i] ^ w[i];
    for (let r = 1; r <= this.rounds; r++) {
      const t = new Uint8Array(16);
      for (let c = 0; c < 16; c += 4) {
        const a = SBOX[s[c]], b = SBOX[s[(c + 5) & 15]], d = SBOX[s[(c + 10) & 15]], e = SBOX[s[(c + 15) & 15]];
        if (r === this.rounds) { t[c] = a; t[c + 1] = b; t[c + 2] = d; t[c + 3] = e; } else {
          const x = a ^ b ^ d ^ e;
          t[c] = a ^ x ^ M2[a ^ b]; t[c + 1] = b ^ x ^ M2[b ^ d]; t[c + 2] = d ^ x ^ M2[d ^ e]; t[c + 3] = e ^ x ^ M2[e ^ a];
        }
      }
      for (let i = 0; i < 16; i++) t[i] ^= w[r * 16 + i];
      s = t;
    }
    return s;
  }
  decrypt(block) {
    const w = this.w;
    let s = new Uint8Array(16);
    for (let i = 0; i < 16; i++) s[i] = block[i] ^ w[this.rounds * 16 + i];
    for (let r = this.rounds - 1; r >= 0; r--) {
      const t = new Uint8Array(16);
      for (let i = 0; i < 16; i++) t[i] = INV[s[(i + 16 - 4 * (i & 3)) & 15]] ^ w[r * 16 + i];
      if (r) {
        for (let c = 0; c < 16; c += 4) {
          const a = t[c], b = t[c + 1], d = t[c + 2], e = t[c + 3];
          t[c] = M14[a] ^ M11[b] ^ M13[d] ^ M9[e]; t[c + 1] = M9[a] ^ M14[b] ^ M11[d] ^ M13[e];
          t[c + 2] = M13[a] ^ M9[b] ^ M14[d] ^ M11[e]; t[c + 3] = M11[a] ^ M13[b] ^ M9[d] ^ M14[e];
        }
      }
      s = t;
    }
    return s;
  }
}

/** AES-CBC over whole blocks: the padding is the caller's. */
function aesCbc(key, iv, data, encrypt) {
  if (data.length % 16) throw new Error('wrong final block length');
  const aes = new Aes(key), out = Buffer.alloc(data.length);
  let prev = iv;
  for (let at = 0; at < data.length; at += 16) {
    const block = data.subarray(at, at + 16);
    if (encrypt) {
      const x = new Uint8Array(16);
      for (let i = 0; i < 16; i++) x[i] = block[i] ^ prev[i];
      prev = aes.encrypt(x);
      out.set(prev, at);
    } else {
      const x = aes.decrypt(block);
      for (let i = 0; i < 16; i++) out[at + i] = x[i] ^ prev[i];
      prev = block;
    }
  }
  return out;
}

const toBig = b => (b.length ? BigInt('0x' + Buffer.from(b).toString('hex')) : 0n);
const fromBig = (v, n) => Buffer.from(v.toString(16).padStart(n * 2, '0'), 'hex');

function gmul(x, y) {
  let z = 0n;
  for (let i = 127n; i >= 0n; i--) {
    if (y >> i & 1n) z ^= x;
    x = x & 1n ? x >> 1n ^ 0xE1000000000000000000000000000000n : x >> 1n;
  }
  return z;
}
const block128 = (data, at) => { const b = new Uint8Array(16); b.set(data.subarray(at, at + 16)); return toBig(b); };

function gcm(key, nonce, data, aad, sealing) {
  const aes = new Aes(key), h = toBig(aes.encrypt(new Uint8Array(16)));
  const ghash = (a, c) => {
    let y = 0n;
    for (const part of [a, c]) for (let i = 0; i < part.length; i += 16) y = gmul(y ^ block128(part, i), h);
    return gmul(y ^ (BigInt(a.length) * 8n << 64n | BigInt(c.length) * 8n), h);
  };
  const j0 = nonce.length === 12 ? toBig(nonce) << 32n | 1n : ghash(new Uint8Array(0), nonce);
  const counter = i => aes.encrypt(fromBig(j0 >> 32n << 32n | (j0 + BigInt(i) & 0xFFFFFFFFn), 16));
  const out = Buffer.alloc(data.length);
  for (let at = 0, i = 1; at < data.length; at += 16, i++) {
    const k = counter(i);
    for (let j = 0; j < 16 && at + j < data.length; j++) out[at + j] = data[at + j] ^ k[j];
  }
  return [out, fromBig(ghash(aad, sealing ? out : data) ^ toBig(counter(0)), 16)];
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
const NONE = new Uint8Array(0);
const aesGcmSeal = (key, nonce, data, aad = NONE) => Buffer.concat(gcm(key, nonce, data, aad, true));
function aesGcmOpen(key, nonce, sealed, aad = NONE) {
  if (sealed.length < 16) throw new Error('authentication failed');
  const [out, tag] = gcm(key, nonce, sealed.subarray(0, -16), aad, false);
  if (!same(tag, sealed.subarray(-16))) throw new Error('authentication failed');
  return out;
}

// --- ChaCha20-Poly1305 (RFC 8439) -----------------------------------------------

function chachaBlock(key, counter, nonce) {
  const s = new Uint32Array(16), k = Buffer.from(key), n = Buffer.from(nonce);
  s.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  for (let i = 0; i < 8; i++) s[4 + i] = k.readUInt32LE(i * 4);
  s[12] = counter;
  for (let i = 0; i < 3; i++) s[13 + i] = n.readUInt32LE(i * 4);
  const x = s.slice();
  const q = (a, b, c, d) => {
    x[a] += x[b]; x[d] ^= x[a]; x[d] = x[d] << 16 | x[d] >>> 16;
    x[c] += x[d]; x[b] ^= x[c]; x[b] = x[b] << 12 | x[b] >>> 20;
    x[a] += x[b]; x[d] ^= x[a]; x[d] = x[d] << 8 | x[d] >>> 24;
    x[c] += x[d]; x[b] ^= x[c]; x[b] = x[b] << 7 | x[b] >>> 25;
  };
  for (let i = 0; i < 10; i++) {
    q(0, 4, 8, 12); q(1, 5, 9, 13); q(2, 6, 10, 14); q(3, 7, 11, 15);
    q(0, 5, 10, 15); q(1, 6, 11, 12); q(2, 7, 8, 13); q(3, 4, 9, 14);
  }
  const out = Buffer.alloc(64);
  for (let i = 0; i < 16; i++) out.writeUInt32LE((x[i] + s[i]) >>> 0, i * 4);
  return out;
}
function chacha(key, nonce, data) {
  const out = Buffer.alloc(data.length);
  for (let at = 0, c = 1; at < data.length; at += 64, c++) {
    const k = chachaBlock(key, c, nonce);
    for (let i = 0; i < 64 && at + i < data.length; i++) out[at + i] = data[at + i] ^ k[i];
  }
  return out;
}
const littleEndian = b => toBig(Buffer.from(b).reverse());
function poly1305(key, message) {
  const r = littleEndian(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn, s = littleEndian(key.subarray(16, 32));
  const p = (1n << 130n) - 5n;
  let a = 0n;
  for (let i = 0; i < message.length; i += 16) {
    const part = message.subarray(i, i + 16);
    a = (a + littleEndian(part) + (1n << BigInt(8 * part.length))) * r % p;
  }
  return fromBig(a + s & (1n << 128n) - 1n, 16).reverse();
}
function chachaTag(key, nonce, sealed, aad) {
  const pad = n => Buffer.alloc((16 - n % 16) % 16);
  const sizes = Buffer.alloc(16);
  sizes.writeBigUInt64LE(BigInt(aad.length), 0); sizes.writeBigUInt64LE(BigInt(sealed.length), 8);
  return poly1305(chachaBlock(key, 0, nonce).subarray(0, 32), Buffer.concat([aad, pad(aad.length), sealed, pad(sealed.length), sizes]));
}
function chachaSeal(key, nonce, data, aad = NONE) {
  const out = chacha(key, nonce, data);
  return Buffer.concat([out, chachaTag(key, nonce, out, aad)]);
}
function chachaOpen(key, nonce, sealed, aad = NONE) {
  if (sealed.length < 16) throw new Error('authentication failed');
  const body = sealed.subarray(0, -16);
  if (!same(chachaTag(key, nonce, body, aad), sealed.subarray(-16))) throw new Error('authentication failed');
  return chacha(key, nonce, body);
}

// --- Curve25519 (RFC 7748, RFC 8032) ----------------------------------------------

const P = (1n << 255n) - 19n;
const mod = (a, m = P) => { const r = a % m; return r < 0n ? r + m : r; };
function modPow(b, e, m) {
  let r = 1n;
  for (b = mod(b, m); e > 0n; e >>= 1n, b = b * b % m) if (e & 1n) r = r * b % m;
  return r;
}
const inverse = a => modPow(a, P - 2n, P);

function x25519(scalar, point) {
  const k = Buffer.from(scalar);
  k[0] &= 248; k[31] &= 127; k[31] |= 64;
  const n = littleEndian(k), x1 = littleEndian(point) & (1n << 255n) - 1n;
  let x2_ = 1n, z2 = 0n, x3 = x1, z3 = 1n, swap = 0n;
  for (let t = 254n; t >= 0n; t--) {
    const bit = n >> t & 1n;
    if (swap ^ bit) { [x2_, x3] = [x3, x2_]; [z2, z3] = [z3, z2]; }
    swap = bit;
    const a = x2_ + z2, b = mod(x2_ - z2), aa = a * a % P, bb = b * b % P, e = mod(aa - bb);
    const da = mod(x3 - z3) * a % P, cb = (x3 + z3) * b % P;
    x3 = (da + cb) ** 2n % P; z3 = x1 * (mod(da - cb) ** 2n % P) % P;
    x2_ = aa * bb % P; z2 = e * (aa + 121665n * e) % P;
  }
  if (swap) { [x2_, x3] = [x3, x2_]; [z2, z3] = [z3, z2]; }
  return fromBig(x2_ * inverse(z2) % P, 32).reverse();
}
const BASE_U = Buffer.alloc(32); BASE_U[0] = 9;

const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const D = mod(-121665n * inverse(121666n));
const SQRT_M1 = modPow(2n, (P - 1n) / 4n, P);
function recoverX(y, sign) {
  const yy = y * y % P, x2_ = mod(yy - 1n) * inverse(D * yy + 1n) % P;
  let x = modPow(x2_, (P + 3n) / 8n, P);
  if (mod(x * x - x2_) !== 0n) x = x * SQRT_M1 % P;
  if (mod(x * x - x2_) !== 0n) throw new Error('not a point of the curve');
  return (x & 1n) === BigInt(sign) ? x : mod(-x);
}
const BY = 4n * inverse(5n) % P, BX = recoverX(BY, 0);
const BASE = [BX, BY, 1n, BX * BY % P];
function add([x1, y1, z1, t1], [x2_, y2, z2, t2]) {
  const a = mod(y1 - x1) * mod(y2 - x2_) % P, b = (y1 + x1) * (y2 + x2_) % P, c = 2n * D * t1 % P * t2 % P, d = 2n * z1 * z2 % P;
  const e = b - a, f = d - c, g = d + c, h = b + a;
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)];
}
function times(n, p) {
  let r = [0n, 1n, 1n, 0n];
  for (; n > 0n; n >>= 1n, p = add(p, p)) if (n & 1n) r = add(r, p);
  return r;
}
function packPoint([x, y, z]) {
  const i = inverse(z), out = fromBig(y * i % P, 32).reverse();
  if (x * i % P & 1n) out[31] |= 0x80;
  return out;
}
function unpackPoint(b) {
  const v = littleEndian(b), y = v & (1n << 255n) - 1n, x = recoverX(y, Number(v >> 255n));
  return [x, y, 1n, x * y % P];
}
const sha512 = (...parts) => { const h = new Hash('sha512'); for (const p of parts) h.update(p); return h.digest(); };
function secretOf(seed) {
  const h = sha512(seed);
  h[0] &= 248; h[31] &= 127; h[31] |= 64;
  return [littleEndian(h.subarray(0, 32)), h.subarray(32)];
}
const ed25519Public = seed => packPoint(times(secretOf(seed)[0], BASE));
function ed25519Sign(seed, message) {
  const [a, prefix] = secretOf(seed), pub = packPoint(times(a, BASE));
  const r = littleEndian(sha512(prefix, message)) % L, big = packPoint(times(r, BASE));
  const k = littleEndian(sha512(big, pub, message)) % L;
  return Buffer.concat([big, fromBig((r + k * a) % L, 32).reverse()]);
}
function ed25519Verify(pub, message, signature) {
  try {
    if (signature.length !== 64) return false;
    const s = littleEndian(signature.subarray(32));
    if (s >= L) return false;
    const k = littleEndian(sha512(signature.subarray(0, 32), pub, message)) % L;
    return packPoint(times(s, BASE)).equals(packPoint(add(unpackPoint(signature.subarray(0, 32)), times(k, unpackPoint(pub)))));
  } catch (e) { return false; }
}

module.exports = { Aes, aesCbc, aesGcmSeal, aesGcmOpen, chachaSeal, chachaOpen, x25519, BASE_U, ed25519Public, ed25519Sign,
  ed25519Verify, modPow, toBig, fromBig, same };
