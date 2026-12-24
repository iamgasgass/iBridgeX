'use strict';
// The browser stand-ins checked against Node's own modules.
const test = require('node:test');
const assert = require('node:assert');
const nc = require('node:crypto'), nz = require('node:zlib');
const NodeBuffer = Buffer;
const { load } = require('./load');
const { Buffer: B } = load('node/buffer.js');
const mine = load('node/crypto.js'), ciphers = load('node/ciphers.js'), z = load('node/zlib.js');
const hex = b => NodeBuffer.from(b).toString('hex');
const rnd = n => nc.randomBytes(n);

test('hashes, whole and in pieces, at every length around a block', () => {
  for (const name of ['sha1', 'sha256', 'sha384', 'sha512']) {
    for (const n of [...Array(270).keys(), 1000, 100003]) {
      const d = rnd(n), want = nc.createHash(name).update(d).digest('hex');
      assert.equal(mine.createHash(name).update(d).digest('hex'), want, name + ' ' + n);
      const cut = nc.randomInt(n + 1);
      assert.equal(mine.createHash(name).update(d.subarray(0, cut)).update(d.subarray(cut)).digest('hex'), want);
    }
    const k = rnd(200), m = rnd(77);
    assert.equal(mine.createHmac(name, k).update(m).digest('hex'), nc.createHmac(name, k).update(m).digest('hex'));
  }
  assert.equal(hex(mine.pbkdf2Sync(rnd(0), B.from('salt'), 50, 70, 'sha256')), hex(nc.pbkdf2Sync('', 'salt', 50, 70, 'sha256')));
});

test('pbkdf2 in the background', async () => {
  const got = await new Promise((ok, no) => mine.pbkdf2(B.from('pw'), B.from('salt'), 1000, 32, 'sha256', (e, k) => (e ? no(e) : ok(k))));
  assert.equal(hex(got), hex(nc.pbkdf2Sync('pw', 'salt', 1000, 32, 'sha256')));
});

test('AES-CBC, AES-GCM, ChaCha20-Poly1305', () => {
  for (let i = 0; i < 60; i++) {
    const key = rnd([16, 24, 32][i % 3]), iv = rnd(16), data = rnd(16 * (i % 9));
    const c = nc.createCipheriv('aes-' + key.length * 8 + '-cbc', key, iv); c.setAutoPadding(false);
    const want = NodeBuffer.concat([c.update(data), c.final()]);
    assert.equal(hex(ciphers.aesCbc(key, iv, data, true)), hex(want));
    assert.equal(hex(ciphers.aesCbc(key, iv, want, false)), hex(data));
    for (const nonce of [rnd(12), rnd(16)]) {
      const text = rnd(i * 3), aad = rnd(i % 20);
      const g = nc.createCipheriv('aes-' + key.length * 8 + '-gcm', key, nonce); g.setAAD(aad);
      const sealed = NodeBuffer.concat([g.update(text), g.final(), g.getAuthTag()]);
      assert.equal(hex(ciphers.aesGcmSeal(key, nonce, text, aad)), hex(sealed));
      assert.equal(hex(ciphers.aesGcmOpen(key, nonce, sealed, aad)), hex(text));
      sealed[sealed.length - 1] ^= 1;
      assert.throws(() => ciphers.aesGcmOpen(key, nonce, sealed, aad));
    }
    const ck = rnd(32), cn = rnd(12), text = rnd(i * 7), aad = rnd(i % 33);
    const p = nc.createCipheriv('chacha20-poly1305', ck, cn, { authTagLength: 16 }); p.setAAD(aad, { plaintextLength: text.length });
    const sealed = NodeBuffer.concat([p.update(text), p.final(), p.getAuthTag()]);
    assert.equal(hex(ciphers.chachaSeal(ck, cn, text, aad)), hex(sealed));
    assert.equal(hex(ciphers.chachaOpen(ck, cn, sealed, aad)), hex(text));
    sealed[0] ^= 1;
    assert.throws(() => ciphers.chachaOpen(ck, cn, sealed, aad));
  }
});

test('X25519 and Ed25519', () => {
  const pk8 = (id, raw) => nc.createPrivateKey({ key: NodeBuffer.concat([NodeBuffer.from('302e020100300506032b65' + id + '04220420', 'hex'), raw]), format: 'der', type: 'pkcs8' });
  const pub = k => nc.createPublicKey(k).export({ format: 'der', type: 'spki' }).subarray(-32);
  for (let i = 0; i < 12; i++) {
    const a = rnd(32), b = rnd(32), ka = pk8('6e', a), kb = pk8('6e', b);
    assert.equal(hex(ciphers.x25519(a, ciphers.BASE_U)), hex(pub(ka)));
    assert.equal(hex(ciphers.x25519(a, pub(kb))), hex(nc.diffieHellman({ privateKey: ka, publicKey: nc.createPublicKey(kb) })));
    const s = rnd(32), ks = pk8('70', s), m = rnd(i * 11), sig = nc.sign(null, m, ks);
    assert.equal(hex(ciphers.ed25519Public(s)), hex(pub(ks)));
    assert.equal(hex(ciphers.ed25519Sign(s, m)), hex(sig));
    assert.ok(ciphers.ed25519Verify(pub(ks), m, sig));
    assert.ok(!ciphers.ed25519Verify(pub(ks), rnd(5), sig));
  }
});

test('inflate and CRC-32', () => {
  const samples = [rnd(0), rnd(70000), NodeBuffer.from('abc'.repeat(50000)), require('node:fs').readFileSync(process.execPath).subarray(0, 3e6)];
  for (const s of samples) for (const level of [0, 1, 6, 9]) for (const strategy of [0, nz.constants.Z_FIXED]) {
    const d = nz.deflateRawSync(s, { level, strategy });
    assert.ok(NodeBuffer.from(z.inflateRaw(d, s.length)).equals(s), s.length + ' level ' + level);
    if (s.length) {
      assert.throws(() => z.inflateRaw(d, s.length - 1));
      assert.throws(() => z.inflateRaw(d.subarray(0, d.length >> 1), s.length));
    }
  }
  for (const s of samples) assert.equal(z.crc32(s), nz.crc32(s));
});

test('Buffer behaves as Node\'s', () => {
  for (const enc of ['hex', 'base64', 'latin1', 'utf16le', 'base64url']) {
    const r = rnd(40);
    assert.equal(B.from(r).toString(enc), r.toString(enc));
    assert.equal(hex(B.from(r.toString(enc), enc)), hex(r));
  }
  assert.equal(B.from('perché 🌉').toString(), 'perché 🌉');
  assert.equal(B.from('zz12', 'hex').length, 0);
  const r = rnd(64), b = B.from(r);
  for (const k of ['UInt16BE', 'UInt16LE', 'UInt32BE', 'UInt32LE', 'Int32BE', 'BigUInt64BE', 'BigUInt64LE', 'BigInt64BE', 'DoubleBE', 'DoubleLE', 'FloatBE']) {
    assert.deepEqual(b['read' + k](5), r['read' + k](5), k);
    assert.throws(() => b['read' + k](63));
  }
  assert.throws(() => b.writeUInt16BE(65536, 0));
  assert.ok(b.subarray(3, 9) instanceof B); b.slice(0, 1)[0] = 7; assert.equal(b[0], 7);
  const t = B.from('one two one two');
  assert.equal(t.indexOf('two'), 4); assert.equal(t.indexOf(B.from('two'), 5), 12); assert.equal(t.lastIndexOf('one'), 8); assert.equal(t.indexOf('six'), -1);
  assert.equal(B.concat([B.from('ab'), B.from('cd')], 3).toString(), 'abc');
});

test('RSA keys made without the browser\'s own cryptography', () => {
  const c = load('engine/crypto.js'), nc = require('node:crypto');
  for (let i = 0; i < 3; i++) {
    const key = c.rsaGenerate(), pem = nc.createPrivateKey({ key: Buffer.from(key.pkcs1), type: 'pkcs1', format: 'der' });
    assert.equal(pem.asymmetricKeyDetails.modulusLength, 2048);
    assert.ok(nc.checkPrimeSync(key.p) && nc.checkPrimeSync(key.q));
    assert.ok(nc.verify('sha256', Buffer.from('ciao'), nc.createPublicKey(pem), c.rsaSignSha256(key, Buffer.from('ciao'))));
  }
  assert.match(load('node/crypto.js').randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
