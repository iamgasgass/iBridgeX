'use strict';
// The TLS 1.2 client lockdownd's sessions and services ask for, both ends
// showing the certificates made while pairing: ECDHE-RSA with AES-GCM over
// P-256 (RFC 5246, 5288, 5289), and the extended master secret (RFC 7627).
// Web Crypto encrypts the records, so an app goes at the cable's speed.

const crypto = require('../engine/crypto');
const der = require('../engine/der');
const { Stream, Closed } = require('./stream');

const SUITES = { 0xC030: { hash: 'sha384', key: 32 }, 0xC02F: { hash: 'sha256', key: 16 } };
const HASHES = { 2: 'sha1', 4: 'sha256', 5: 'sha384', 6: 'sha512' };
const ALERT = 21, HANDSHAKE = 22, DATA = 23, CHANGE_CIPHER = 20;
const RECORD = 16384;
const VERSION = Buffer.from([3, 3]);

class TlsError extends Error {}

function u16(n) { return Buffer.from([n >> 8, n & 0xff]); }
function u24(n) { return Buffer.from([n >> 16, n >> 8 & 0xff, n & 0xff]); }
const vec8 = b => Buffer.concat([Buffer.from([b.length]), b]);
const vec16 = b => Buffer.concat([u16(b.length), b]);
const vec24 = b => Buffer.concat([u24(b.length), b]);
const message = (type, body) => Buffer.concat([Buffer.from([type]), vec24(body)]);
const extension = (type, body) => Buffer.concat([u16(type), vec16(body)]);

function prf(hash, secret, label, seed, length) {
  const s = Buffer.concat([Buffer.from(label), seed]), out = [];
  for (let a = s, have = 0; have < length;) {
    a = crypto.hmac(hash, secret, a);
    const p = crypto.hmac(hash, secret, Buffer.concat([a, s]));
    out.push(p); have += p.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

/** Reads the parts of a message; past its end is an error, not undefined. */
class Reader {
  constructor(data) { this.d = data; this.at = 0; }
  take(n) { if (this.at + n > this.d.length) throw new TlsError('a message ends early'); this.at += n; return this.d.subarray(this.at - n, this.at); }
  num(n) { return this.take(n).readUIntBE(0, n); }
  vec(n) { return this.take(this.num(n)); }
  get left() { return this.d.length - this.at; }
}

/** The RSA public key (modulus, exponent) of a DER certificate. */
function publicKeyOf(cert) {
  const tbs = der.children(der.children(der.read(cert)[0].content)[0].content);
  const info = der.children(tbs[tbs[0].tag === 0xa0 ? 6 : 5].content);
  if (!info[0].content.includes(der.oid('1.2.840.113549.1.1.1'))) throw new TlsError("the iPhone's certificate is not RSA");
  const [n, e] = der.children(der.read(info[1].content.subarray(1))[0].content);
  const trim = b => { let i = 0; while (i < b.length - 1 && !b[i]) i++; return b.subarray(i); };
  return { n: trim(n.content), e: trim(e.content) };
}

async function verify(cert, hash, data, signature) {
  const { subtle } = globalThis.crypto, { n, e } = publicKeyOf(cert);
  const key = await subtle.importKey('jwk', { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') },
    { name: 'RSASSA-PKCS1-v1_5', hash: hash.replace('sha', 'SHA-') }, false, ['verify']);
  return subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data);
}

/** One direction: AES-GCM with the 4-byte salt of the key block and the record number. */
class Direction {
  constructor(key, salt) { this.key = key; this.salt = salt; this.n = 0n; }
  static async make(raw, salt, use) { return new Direction(await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [use]), salt); }
  number() { const b = Buffer.alloc(8); b.writeBigUInt64BE(this.n++); return b; }
  algorithm(explicit, number, type, length) {
    return { name: 'AES-GCM', iv: Buffer.concat([this.salt, explicit]),
      additionalData: Buffer.concat([number, Buffer.from([type]), VERSION, u16(length)]) };
  }
  async seal(type, data) {
    const number = this.number();
    const sealed = await globalThis.crypto.subtle.encrypt(this.algorithm(number, number, type, data.length), this.key, data);
    return Buffer.concat([Buffer.from([type]), VERSION, u16(8 + sealed.byteLength), number, new Uint8Array(sealed)]);
  }
  async open(type, body) {
    if (body.length < 24) throw new TlsError('a record is too short');
    const number = this.number(), sealed = body.subarray(8);
    try {
      return Buffer.from(await globalThis.crypto.subtle.decrypt(this.algorithm(body.subarray(0, 8), number, type, sealed.length - 16), this.key, sealed));
    } catch (e) { throw new TlsError('a record does not decrypt'); }
  }
}

class Tls extends Stream {
  constructor(raw) { super(); this.raw = raw; this.out = null; this.in = null; this.hello = Buffer.alloc(0); this.transcript = []; this.sending = Promise.resolve(); }

  /** Over `raw`, showing `cert` (DER) and signing with `key` (an RsaKey). */
  static async connect(raw, { cert, key }) {
    const tls = new Tls(raw);
    try { await tls.handshake(cert, key); } catch (e) { raw.close(); throw e; }
    tls.receive();
    return tls;
  }

  async record(seconds) {
    const head = await this.raw.readExact(5, seconds), length = head.readUInt16BE(3);
    if (head[1] !== 3 || length > RECORD + 2048) throw new TlsError('the iPhone did not answer with TLS');
    let body = await this.raw.readExact(length, 60);
    if (this.in) body = await this.in.open(head[0], body);
    if (head[0] === ALERT) {
      if (body[1] === 0) throw new Closed();
      throw new TlsError('the iPhone ended TLS (alert ' + body[1] + ')');
    }
    return [head[0], body];
  }
  /** The next handshake message, which may share a record or span several. */
  async next(...types) {
    for (;;) {
      if (this.hello.length >= 4) {
        const n = 4 + this.hello.readUIntBE(1, 3);
        if (n > 1 << 17) throw new TlsError('a message is too long');
        if (this.hello.length >= n) {
          const whole = this.hello.subarray(0, n);
          this.hello = this.hello.subarray(n);
          if (!types.includes(whole[0])) throw new TlsError('message ' + whole[0] + ' came out of order');
          return whole;
        }
      }
      const [type, body] = await this.record(20);
      if (type !== HANDSHAKE) throw new TlsError('record ' + type + ' came out of order');
      this.hello = Buffer.concat([this.hello, body]);
    }
  }
  /** Sends handshake messages in the clear, each part of the transcript. */
  plain(...messages) {
    this.transcript.push(...messages);
    const all = Buffer.concat(messages), out = [];
    for (let at = 0; at < all.length; at += RECORD) { const p = all.subarray(at, at + RECORD); out.push(Buffer.from([HANDSHAKE]), VERSION, vec16(p)); }
    return Buffer.concat(out);
  }

  async handshake(cert, key) {
    const { subtle } = globalThis.crypto, random = crypto.randomBytes(32);
    const suites = Object.keys(SUITES).map(Number).sort((a, b) => b - a);
    const signatures = Buffer.from([4, 1, 5, 1, 6, 1, 2, 1]);
    await this.raw.writeAll(this.plain(message(1, Buffer.concat([VERSION, random, vec8(Buffer.alloc(0)),
      vec16(Buffer.concat([...suites, 0x00FF].map(u16))), Buffer.from([1, 0]),
      vec16(Buffer.concat([extension(10, vec16(u16(23))), extension(11, vec8(Buffer.from([0]))),
        extension(13, vec16(signatures)), extension(23, Buffer.alloc(0))]))]))));

    const hello = await this.next(2);
    this.transcript.push(hello);
    const h = new Reader(hello.subarray(4));
    if (h.num(2) !== 0x0303) throw new TlsError('the iPhone wants another version of TLS');
    const serverRandom = h.take(32);
    h.vec(1);
    const suite = SUITES[h.num(2)];
    if (!suite || h.num(1) !== 0) throw new TlsError('the iPhone chose a cipher that was not offered');
    let extended = false;
    if (h.left) for (const x = new Reader(h.vec(2)); x.left;) { if (x.num(2) === 23) extended = true; x.vec(2); }

    const certificate = await this.next(11);
    this.transcript.push(certificate);
    const list = new Reader(new Reader(certificate.subarray(4)).vec(3));
    this.peer = Buffer.from(list.vec(3));

    const exchange = await this.next(12);
    this.transcript.push(exchange);
    const x = new Reader(exchange.subarray(4));
    if (x.num(1) !== 3 || x.num(2) !== 23) throw new TlsError('the iPhone chose a curve that was not offered');
    const point = x.vec(1), params = exchange.subarray(4, 4 + x.at), hash = HASHES[x.num(1)], kind = x.num(1), signature = x.vec(2);
    if (!hash || kind !== 1 || !await verify(this.peer, hash, Buffer.concat([random, serverRandom, params]), signature)) {
      throw new TlsError("the iPhone's signature is not valid");
    }

    let asked = null, m = await this.next(13, 14);
    if (m[0] === 13) { this.transcript.push(m); asked = m; m = await this.next(14); }
    this.transcript.push(m);

    const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const theirs = await subtle.importKey('raw', point, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const premaster = Buffer.from(await subtle.deriveBits({ name: 'ECDH', public: theirs }, pair.privateKey, 256));
    const share = message(16, vec8(Buffer.from(await subtle.exportKey('raw', pair.publicKey))));
    const flight = [this.plain(...(asked ? [message(11, vec24(vec24(cert)))] : []), share)];
    const transcript = () => crypto.hash(suite.hash, ...this.transcript);
    const master = extended ? prf(suite.hash, premaster, 'extended master secret', transcript(), 48)
      : prf(suite.hash, premaster, 'master secret', Buffer.concat([random, serverRandom]), 48);
    if (asked) {
      const r = new Reader(asked.subarray(4));
      r.vec(1);
      const takes = r.vec(2);
      let with_ = 4;
      const offered = [];
      for (let i = 0; i + 1 < takes.length; i += 2) if (takes[i + 1] === 1 && HASHES[takes[i]]) offered.push(takes[i]);
      if (offered.length && !offered.includes(4)) [with_] = offered;
      const signed = crypto.rsaSignDigest(key, HASHES[with_], crypto.hash(HASHES[with_], ...this.transcript));
      flight.push(this.plain(message(15, Buffer.concat([Buffer.from([with_, 1]), vec16(signed)]))));
    }
    const block = prf(suite.hash, master, 'key expansion', Buffer.concat([serverRandom, random]), 2 * suite.key + 8);
    const out = await Direction.make(block.subarray(0, suite.key), block.subarray(2 * suite.key, 2 * suite.key + 4), 'encrypt');
    const into = await Direction.make(block.subarray(suite.key, 2 * suite.key), block.subarray(2 * suite.key + 4), 'decrypt');
    const finished = message(20, prf(suite.hash, master, 'client finished', transcript(), 12));
    this.transcript.push(finished);
    flight.push(Buffer.concat([Buffer.from([CHANGE_CIPHER]), VERSION, vec16(Buffer.from([1]))]), await out.seal(HANDSHAKE, finished));
    await this.raw.writeAll(Buffer.concat(flight));

    // The iPhone may hand out a session ticket first; it was not asked for, but is harmless.
    for (;;) {
      if (this.hello.length) throw new TlsError('a message came before its cipher');
      const [type, body] = await this.record(20);
      if (type === CHANGE_CIPHER && body.length === 1) break;
      if (type !== HANDSHAKE || body[0] !== 4) throw new TlsError('record ' + type + ' came out of order');
      this.transcript.push(body);
    }
    this.in = into;
    const theirsDone = await this.next(20);
    if (!crypto.timingSafeEqual(theirsDone.subarray(4), prf(suite.hash, master, 'server finished', transcript(), 12))) {
      throw new TlsError("the iPhone's end of the handshake does not match");
    }
    this.transcript = null;
    this.out = out;
  }

  async receive() {
    try {
      for (;;) {
        const [type, body] = await this.record(86400);
        if (type === DATA) this.push(body); else if (type !== HANDSHAKE) throw new TlsError('record ' + type + ' came out of order');
      }
    } catch (e) { this.end(e); this.raw.close(); }
  }

  /** Encrypts several records at once, and sends them in order. */
  writeAll(data) {
    const work = this.sending.then(async () => {
      for (let at = 0; at < data.length;) {
        const batch = [];
        for (let i = 0; i < 64 && at < data.length; i++, at += RECORD) batch.push(this.out.seal(DATA, data.subarray(at, at + RECORD)));
        await this.raw.writeAll(Buffer.concat(await Promise.all(batch)));
      }
    });
    this.sending = work.catch(() => {});
    return work;
  }

  close() {
    this.end();
    this.sending.then(async () => { try { await this.raw.writeAll(await this.out.seal(ALERT, Buffer.from([1, 0]))); } catch (e) { /* gone */ } this.raw.close(); });
  }
}

module.exports = { Tls, TlsError, publicKeyOf, prf };
