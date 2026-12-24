'use strict';
// The cryptography the engine works with. RSA keys are Web Crypto's own where
// they are made, and plain numbers where they sign: an app has many small
// signatures, taken in the middle of synchronous work.

const { Hash, Hmac } = require('../node/hashes');
const ciphers = require('../node/ciphers');
const node = require('crypto');
const der = require('./der');

const { aesCbc, aesGcmSeal, aesGcmOpen, chachaSeal, chachaOpen, ed25519Public, ed25519Sign, ed25519Verify, modPow, toBig, fromBig } = ciphers;

const hmac = (name, key, data) => new Hmac(name, key).update(data).digest();
function hash(name, ...parts) {
  const h = new Hash(name);
  for (const p of parts) h.update(p);
  return h.digest();
}
const sha256 = data => hash('sha256', data);
const sha1 = data => hash('sha1', data);

function hkdf(hashName, ikm, salt, info, length = 32) {
  const prk = hmac(hashName, salt, ikm), out = [];
  let block = Buffer.alloc(0), have = 0;
  for (let counter = 1; have < length; counter++) {
    block = hmac(hashName, prk, Buffer.concat([block, info, Buffer.from([counter])]));
    out.push(block); have += block.length;
  }
  return Buffer.concat(out).subarray(0, length);
}
const hkdfSha512 = (ikm, salt, info, length = 32) => hkdf('sha512', ikm, salt, info, length);

function pkcs7Pad(data, block = 16) {
  const n = block - data.length % block;
  return Buffer.concat([data, Buffer.alloc(n, n)]);
}
function pkcs7Unpad(data, block = 16) {
  const n = data[data.length - 1];
  if (!data.length || data.length % block || !n || n > block || data.subarray(-n).some(b => b !== n)) throw new Error('bad padding');
  return data.subarray(0, -n);
}

function x25519Private(raw) { return [Buffer.from(raw), ciphers.x25519(raw, ciphers.BASE_U)]; }
const x25519Pair = () => x25519Private(node.randomBytes(32));
function x25519Shared(priv, peerPublic) {
  const s = ciphers.x25519(priv, peerPublic);
  if (s.every(b => b === 0)) throw new Error('the peer sent a key of low order');
  return s;
}

// --- RSA -------------------------------------------------------------------------

const RSA_ENCRYPTION = der.oid('1.2.840.113549.1.1.1');
const algorithm = () => der.seq(RSA_ENCRYPTION, der.null());

/** A private key as its PKCS#1 numbers. */
class RsaKey {
  constructor(pkcs1) {
    const n = der.children(der.read(pkcs1)[0].content);
    if (n.length < 9 || n.some(t => t.tag !== 2)) throw new Error('not an RSA private key');
    this.pkcs1 = Buffer.from(pkcs1);
    [, this.n, this.e, this.d, this.p, this.q, this.dp, this.dq, this.qi] = n.slice(0, 9).map(t => toBig(t.content));
    this.size = Math.ceil(this.n.toString(2).length / 8);
    this.asymmetricKeyType = 'rsa';
    this.asymmetricKeyDetails = { modulusLength: this.n.toString(2).length, publicExponent: this.e };
  }
  /** m^d mod n, by the Chinese remainder theorem. */
  power(m) {
    const a = modPow(m, this.dp, this.p), b = modPow(m, this.dq, this.q);
    const h = ((a - b) % this.p + this.p) * this.qi % this.p;
    const s = b + h * this.q;
    // A wrong half would give the key away: checked with the public one.
    if (modPow(s, this.e, this.n) !== m) throw new Error('the RSA key does not agree with itself');
    return s;
  }
}

function rsaFromDer(data) {
  const parts = der.children(der.read(data)[0].content);
  return new RsaKey(parts.length === 3 || parts[2].tag === 4 && parts[1].tag === 0x30 ? parts[2].content : data);
}
const rsaToDer = key => der.seq(der.integer(0), algorithm(), der.octets(key.pkcs1));
const rsaPublicPkcs1 = key => der.seq(der.integer(key.n), der.integer(key.e));
/** SubjectPublicKeyInfo around an RSAPublicKey. */
const spki = pkcs1 => der.seq(algorithm(), der.bits(pkcs1));

const SMALL = [3n];
for (let n = 5n; n < 2000n; n += 2n) if (SMALL.every(p => n % p)) SMALL.push(n);
/** A random prime of `bits` bits, its top two set, that 65537 can be the exponent for. Miller-Rabin, 8 rounds of random bases: FIPS 186-5 asks 5 at 1024 bits. */
function prime(bits) {
  for (;;) {
    const b = node.randomBytes(bits / 8);
    b[0] |= 0xc0; b[b.length - 1] |= 1;
    const n = toBig(b), less = n - 1n;
    if (SMALL.some(p => n % p === 0n) || less % 65537n === 0n) continue;
    let d = less, r = 0;
    while (!(d & 1n)) { d >>= 1n; r++; }
    const passes = () => {
      let x = modPow(toBig(node.randomBytes(bits / 8 - 1)) + 2n, d, n);
      if (x === 1n || x === less) return true;
      for (let i = 1; i < r; i++) { x = x * x % n; if (x === less) return true; }
      return false;
    };
    if (Array.from({ length: 8 }).every(passes)) return n;
  }
}
function inverse(a, m) {
  let [r, s, x, y] = [a % m, m, 1n, 0n];
  while (r) { const q = s / r; [r, s, x, y] = [s - q * r, r, y - q * x, x]; }
  return (y % m + m) % m;
}
function rsaGenerate(bits = 2048) {
  const e = 65537n, p = prime(bits / 2);
  let q = prime(bits / 2);
  while (q === p) q = prime(bits / 2);
  const d = inverse(e, (p - 1n) * (q - 1n));
  return new RsaKey(der.seq(...[0n, p * q, e, d, p, q, d % (p - 1n), d % (q - 1n), inverse(q, p)].map(v => der.integer(v))));
}

/** By the browser where it offers it to this page, which not all do at 127.0.0.1; here otherwise. */
async function rsaGenerateAsync(bits = 2048) {
  const { subtle } = globalThis.crypto;
  if (!subtle) return rsaGenerate(bits);
  const pair = await subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: bits, publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256' },
    true, ['sign', 'verify']);
  return rsaFromDer(Buffer.from(await subtle.exportKey('pkcs8', pair.privateKey)));
}

const DIGESTS = { sha1: '1.3.14.3.2.26', sha256: '2.16.840.1.101.3.4.2.1', sha384: '2.16.840.1.101.3.4.2.2', sha512: '2.16.840.1.101.3.4.2.3' };
/** The block an RSASSA-PKCS1-v1_5 signature raises to d. */
function pkcs1Block(hashName, digest, size) {
  const info = der.seq(der.seq(der.oid(DIGESTS[hashName]), der.null()), der.octets(digest));
  if (size < info.length + 11) throw new Error('the RSA key is too short');
  return Buffer.concat([Buffer.from([0, 1]), Buffer.alloc(size - info.length - 3, 0xff), Buffer.from([0]), info]);
}
const rsaSignDigest = (key, hashName, digest) => fromBig(key.power(toBig(pkcs1Block(hashName, digest, key.size))), key.size);
const rsaSignSha256 = (key, data) => rsaSignDigest(key, 'sha256', sha256(data));

module.exports = { hmac, hash, sha256, sha1, hkdf, hkdfSha512, aesCbc, pkcs7Pad, pkcs7Unpad, aesGcmOpen, aesGcmSeal, chachaSeal,
  chachaOpen, ed25519Public, ed25519Sign, ed25519Verify, x25519Pair, x25519Private, x25519Shared, RsaKey, rsaGenerate, rsaGenerateAsync, rsaFromDer,
  rsaToDer, rsaPublicPkcs1, spki, rsaSignDigest, rsaSignSha256, randomBytes: node.randomBytes, timingSafeEqual: ciphers.same };
