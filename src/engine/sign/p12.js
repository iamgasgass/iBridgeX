'use strict';
// PKCS#12 (RFC 7292): the .p12 AltStore-family apps sign with, written with
// PBES2 (PBKDF2-HMAC-SHA256, AES-256-CBC) and an HMAC-SHA256 MAC, as current
// OpenSSL writes it. From siboot X's sign/p12.js.

const nodeCrypto = require('crypto');
const crypto = require('../crypto');
const der = require('../der');

const ITERATIONS = 2048;
const DATA = '1.2.840.113549.1.7.1';
const SHROUDED_KEY_BAG = '1.2.840.113549.1.12.10.1.2';
const CERT_BAG = '1.2.840.113549.1.12.10.1.3';

/** A BMPString: UTF-16, big end first. */
function bmp(text) {
  const out = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i++) out.writeUInt16BE(text.charCodeAt(i), i * 2);
  return out;
}

/** RFC 7292 appendix B.2 key derivation; with SHA-256. */
function pkcs12Kdf(secret, salt, id, iterations, n) {
  const v = 64;
  const fill = src => {
    if (!src.length) return Buffer.alloc(0);
    const size = v * Math.ceil(src.length / v);
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i++) out[i] = src[i % src.length];
    return out;
  };
  const I = Buffer.concat([fill(salt), fill(secret)]);
  const D = Buffer.alloc(v, id);
  const out = [];
  let have = 0;
  while (have < n) {
    let a = nodeCrypto.createHash('sha256').update(D).update(I).digest();
    for (let k = 1; k < iterations; k++) a = nodeCrypto.createHash('sha256').update(a).digest();
    const B = Buffer.alloc(v);
    for (let i = 0; i < v; i++) B[i] = a[i % a.length];
    // Each v-byte block of I becomes (block + B + 1) mod 2^(8v).
    for (let at = 0; at < I.length; at += v) {
      let carry = 1;
      for (let i = v - 1; i >= 0; i--) {
        const s = I[at + i] + B[i] + carry;
        I[at + i] = s & 0xff;
        carry = s >> 8;
      }
    }
    const take = a.subarray(0, Math.min(a.length, n - have));
    out.push(take);
    have += take.length;
  }
  return Buffer.concat(out);
}

const contentInfoData = content => der.seq(der.oid(DATA), der.ctx(0, der.octets(content)));

function attributes(localKeyId, name) {
  return der.setOf(der.seq(der.oid('1.2.840.113549.1.9.20'), der.setOf(der.tlv(0x1e, bmp(name)))),
    der.seq(der.oid('1.2.840.113549.1.9.21'), der.setOf(der.octets(localKeyId))));
}

/** The certificate (DER) and its key (an RsaKey) as a .p12 protected by `password`. */
function pkcs12(cert, key, password, name) {
  const attrs = attributes(crypto.sha1(cert), name);
  const certBag = der.seq(der.oid(CERT_BAG),
    der.ctx(0, der.seq(der.oid('1.2.840.113549.1.9.22.1'), der.ctx(0, der.octets(cert)))), attrs);
  const salt = nodeCrypto.randomBytes(16), iv = nodeCrypto.randomBytes(16);
  const aesKey = nodeCrypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, ITERATIONS, 32, 'sha256');
  const sealed = crypto.aesCbc(aesKey, iv, crypto.pkcs7Pad(crypto.rsaToDer(key)), true);
  const pbes2 = der.seq(der.oid('1.2.840.113549.1.5.13'), der.seq(
    der.seq(der.oid('1.2.840.113549.1.5.12'),
      der.seq(der.octets(salt), der.integer(ITERATIONS), der.seq(der.oid('1.2.840.113549.2.9'), der.null()))),
    der.seq(der.oid('2.16.840.1.101.3.4.1.42'), der.octets(iv))));
  const keyBag = der.seq(der.oid(SHROUDED_KEY_BAG), der.ctx(0, der.seq(pbes2, der.octets(sealed))), attrs);
  const authSafe = der.seq(contentInfoData(der.seq(certBag)), contentInfoData(der.seq(keyBag)));
  const macSalt = nodeCrypto.randomBytes(16);
  const macKey = pkcs12Kdf(Buffer.concat([bmp(password), Buffer.alloc(2)]), macSalt, 3, ITERATIONS, 32);
  const digest = nodeCrypto.createHmac('sha256', macKey).update(authSafe).digest();
  const macData = der.seq(der.seq(der.seq(der.oid('2.16.840.1.101.3.4.2.1'), der.null()), der.octets(digest)),
    der.octets(macSalt), der.integer(ITERATIONS));
  return der.seq(der.integer(3), contentInfoData(authSafe), macData);
}

module.exports = { pkcs12 };
