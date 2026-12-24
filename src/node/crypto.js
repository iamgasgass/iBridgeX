'use strict';
// What the engine asks of require('crypto'), in the browser.

const { Hash, Hmac } = require('./hashes');
const ciphers = require('./ciphers');

function randomBytes(n) {
  const out = Buffer.alloc(n);
  for (let at = 0; at < n; at += 65536) globalThis.crypto.getRandomValues(out.subarray(at, at + 65536));
  return out;
}

/** A whole number in [min, max), every one as likely. */
function randomInt(min, max) {
  if (max === undefined) { max = min; min = 0; }
  const range = max - min, limit = Math.floor(2 ** 32 / range) * range;
  for (;;) { const v = randomBytes(4).readUInt32BE(0); if (v < limit) return min + v % range; }
}

function pbkdf2Sync(password, salt, iterations, length, hashName) {
  const base = new Hmac(hashName, password), out = [];
  for (let block = 1, have = 0; have < length; block++) {
    const n = Buffer.alloc(4); n.writeUInt32BE(block, 0);
    let u = base.copy().update(salt).update(n).digest();
    const t = Buffer.from(u);
    for (let i = 1; i < iterations; i++) {
      u = base.copy().update(u).digest();
      for (let k = 0; k < t.length; k++) t[k] ^= u[k];
    }
    out.push(t); have += t.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

/** Natively, in the background, where the browser offers it to this page: Apple's sign-in asks for tens of thousands of rounds. */
function pbkdf2(password, salt, iterations, length, hashName, done) {
  const { subtle } = globalThis.crypto;
  if (!subtle) { setTimeout(() => done(null, pbkdf2Sync(password, salt, iterations, length, hashName))); return; }
  subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits'])
    .then(key => subtle.deriveBits({ name: 'PBKDF2', hash: hashName.replace(/^sha/i, 'SHA-'), salt, iterations }, key, length * 8))
    .then(bits => done(null, Buffer.from(bits)), done);
}

module.exports = {
  createHash: name => new Hash(name),
  createHmac: (name, key) => new Hmac(name, key),
  randomBytes, randomInt, pbkdf2, pbkdf2Sync,
  randomUUID() {
    const b = randomBytes(16);
    b[6] = b[6] & 15 | 64; b[8] = b[8] & 63 | 128;
    return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
  },
  timingSafeEqual: ciphers.same,
};
