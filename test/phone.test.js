'use strict';
// iBridgeX on the iPhone itself, page aside: the real Companion in Python, the
// engine, and an iPhone that finds a computer on the Wi-Fi and pairs with it.
const test = require('node:test'), assert = require('node:assert'), fs = require('node:fs'), path = require('node:path'), nc = require('node:crypto'), dgram = require('node:dgram');
const { start } = require('./start');
const { fresh } = require('./load');
const { UDID } = require('./fake-iphone');
const { EMAIL, PASSWORD, CODE, TEAM } = require('./fake-apple');
const ipas = require('./ipa');

const RealSocket = globalThis.WebSocket;
/** Node's own WebSocket, with the Origin a browser would send. */
class PageSocket extends RealSocket { constructor(url) { super(url, { headers: { Origin: url.replace(/^ws/, 'http').replace(/(:\d+)\/.*/, '$1') } }); } }
/** The anisette server's provisioning: three questions, then an identity. */
class Provisioning {
  constructor() { this.say = ['GiveIdentifier', 'GiveStartProvisioningData', 'GiveEndProvisioningData', 'ProvisioningSuccess']; setTimeout(() => { this.onopen(); this.send(); }); }
  send() { setTimeout(() => this.onmessage({ data: JSON.stringify({ result: this.say.shift(), cpim: 'Y3BpbQ==', adi_pb: 'YWRp' }) })); }
  close() {}
}

async function setup(t, { ios = '27.0', phone = {}, apple = {}, answers = {}, typed = c => c } = {}) {
  const s = await start({ ios, phone, apple }), run = await s.run();
  assert.ok(run.url, run.out);
  const [, origin, key] = /^(.*)\/(\w+)$/.exec(run.url), load = fresh();
  const { PhoneCompanion } = load('phone/companion.js'), { Phone } = load('phone/phone.js'), { App } = load('app/app.js');
  globalThis.WebSocket = function WebSocket(url) { return url.startsWith('wss:') ? new Provisioning() : new PageSocket(url); };
  const companion = new PhoneCompanion(origin, key), hello = await companion.hello();
  await load('node/fs.js').attach(companion.store());
  load('engine/http.js').use(s.apple.relay());
  const states = [];
  let app, last = '';
  s.iphone.code = () => { const c = app.job && app.job.json.code; if (!c || c === last) return null; last = c; return typed(c); };
  app = new App({ mux: new Phone(companion, hello.ios), emit: (event, v) => { if (event === 'state') states.push(structuredClone(v)); }, ask: async (kind, v) => { const f = answers[kind]; return typeof f === 'function' ? f(v) : f; } });
  await app.scan();
  t.after(async () => { await s.close(run); assert.equal(s.iphone.failed, undefined); });
  return { ...s, run, app, load, companion, states, hello, key, origin };
}

test('an iPhone pairs with the computer iBridgeX is, a mistyped code first, and an app is installed through the tunnel', { timeout: 60000 }, async t => {
  const ipa = await ipas.makeIpa('com.iamgasgass.iloaderx', 'iLoaderX');
  let codes = 0;
  const s = await setup(t, { apple: { ipa, twoFactor: false }, answers: { signin: { email: EMAIL, password: PASSWORD }, code: CODE }, typed: c => (codes++ ? c : '000000' === c ? '111111' : '000000') });
  s.iphone.onInstall = made => { const files = ipas.check(made), info = s.load('engine/plist.js').loads(s.load('node/buffer.js').Buffer.from(files[Object.keys(files).find(f => /^Payload\/[^/]+\.app\/Info\.plist$/.test(f))])); s.iphone.apps.set(info.CFBundleIdentifier, { ProfileValidated: true, ...info }); };
  assert.deepEqual([s.app.state().phone.canPair, s.app.state().phone.up, s.app.state().devices[0].paired], [true, true, false]);
  const done = await s.app.install({ udid: s.app.state().devices[0].udid, build: 'iloaderx' });
  assert.equal(done.name, 'iLoaderX');
  assert.equal(codes, 2); assert.equal(s.iphone.paired, 1); assert.equal(s.iphone.tunnels, 1); assert.ok(s.iphone.goodbyes);
  const waited = [...new Set(s.states.filter(v => v.job).map(v => v.job.waiting))];
  for (const w of ['pairhost', 'code', 'wrong']) assert.ok(waited.includes(w), w);
  assert.ok(s.states.some(v => v.job && /^\d{6}$/.test(v.job.code)));
  assert.equal(s.iphone.hostSeen.peerDeviceInfo.name, 'iBridgeX');
  const d = s.app.state().devices[0];
  assert.deepEqual([d.udid, d.name, d.version, d.paired, d.remote, d.lockdown], [UDID, 'iPhone di prova', '27.0', true, true, false]);
  const box = s.iphone.containers.get('com.iamgasgass.iloaderx.' + TEAM);
  assert.ok(box.get('/Library/Application Support/rp_pairing_file.plist').includes('private_key'));
  // Kept, and enough for next time without a code.
  assert.deepEqual(await s.app.targets(UDID).then(l => l.map(x => x.name)), ['iLoader X']);
  assert.equal(s.iphone.paired, 1);
  assert.deepEqual(await s.app.developerMode(UDID), { on: false });
  // The file, where Files shows it.
  assert.equal((await s.app.pairingFile(UDID, 'whole')).name, 'pairingFile.plist');
  assert.match(fs.readFileSync(path.join(s.dir, 'files/pairingFile.plist'), 'utf8'), /private_key/);
  assert.throws(() => s.app.pairingFile(UDID, 'lockdown'), /does not hold/);
  // The iPhone forgot it: paired anew, once.
  s.iphone.hosts.clear(); s.iphone.settings = true;
  await s.app.targets(UDID);
  assert.equal(s.iphone.paired, 2);
  assert.ok(!s.app.log().some(l => l.includes(UDID) || l.includes(PASSWORD)));
});

test('a lockdown record is asked for as a computer does, and kept only if the iPhone gives it', { timeout: 60000 }, async t => {
  const s = await setup(t, { phone: { pending: 1 } });
  await s.app.pair(s.app.state().devices[0].udid);
  await assert.rejects(s.app.lockdown(UDID), /iOS refused every way \(port pair: refused, tunnel pair: GetProhibited, tunnel PIN: InvalidRequest\)/);
  // iOS 27 as seen on an iPhone: it gives the key in the tunnel, then doesn't pair there.
  s.iphone.givesKey = true; s.iphone.pending = 'never';
  await assert.rejects(s.app.lockdown(UDID), /tunnel pair: InvalidHostID/);
  s.iphone.pending = 1;
  assert.equal(s.app.state().devices[0].lockdown, false);
  await s.app.lockdown(UDID);
  assert.ok(s.states.some(v => v.job && v.job.waiting === 'trust'));
  assert.deepEqual([s.app.state().devices[0].lockdown, s.app.state().devices[0].remote, s.iphone.trusted.size], [true, true, 1]);
  await s.app.pairingFile(UDID, 'whole');
  const file = fs.readFileSync(path.join(s.dir, 'files/pairingFile.plist'), 'utf8');
  assert.match(file, /HostPrivateKey/); assert.match(file, /private_key/);
  assert.equal(nc.createPrivateKey(s.load('engine/plist.js').loads(s.load('node/buffer.js').Buffer.from(file)).HostPrivateKey.toString()).asymmetricKeyType, 'rsa');
  // The record alone, as iLoader X takes it, and back in beside a remote pairing made anew.
  await s.app.pairingFile(UDID, 'lockdown');
  const alone = fs.readFileSync(path.join(s.dir, 'files', UDID + '.plist')), dict = s.load('engine/plist.js').loads(s.load('node/buffer.js').Buffer.from(alone));
  assert.deepEqual(Object.keys(dict).sort(), ['DeviceCertificate', 'EscrowBag', 'HostCertificate', 'HostID', 'HostPrivateKey', 'RootCertificate', 'RootPrivateKey', 'SystemBUID', 'UDID', 'WiFiMACAddress']);
  await s.app.forget(UDID);
  await s.app.importPairing(alone);
  assert.deepEqual([s.app.state().devices[0].paired, s.app.state().devices[0].lockdown], [false, true]);
  s.iphone.settings = true;
  await s.app.pair(UDID);
  assert.equal(s.app.state().devices[0].lockdown, true);
  await s.app.importPairing(alone);
  assert.deepEqual([s.app.state().devices[0].remote, s.app.state().devices[0].lockdown], [true, true]);
  // A dropped tunnel is opened again.
  await s.app.withDevice({ status() {}, waiting() {}, progress() {}, check() {} }, UDID, async session => {
    for (const open of s.iphone.open) open.destroy();
    while (!session.tunnel.closed) await new Promise(r => setTimeout(r, 10));
    assert.equal(await session.developerMode(), false);
  });
});

test('a lockdown record with no cable and no remote pairing: by a PIN, tried before it is kept', { timeout: 60000 }, async t => {
  // iOS 27 as seen: no pairing on its own port. Should it show a PIN there, that is enough.
  let pin = '1111';
  const s = await setup(t, { phone: { lockdownd: true, prohibits: true, pin: '4821' }, answers: { pin: () => pin } }), udid = s.app.state().devices[0].udid;
  await assert.rejects(s.app.lockdown(udid), /isn't the PIN/);
  pin = null;
  await assert.rejects(s.app.lockdown(udid), /Cancelled/);
  assert.equal(s.iphone.trusted.size, 0);
  pin = '4821';
  await s.app.lockdown(udid);
  const d = s.app.state().devices[0];
  assert.deepEqual([d.udid, d.lockdown, d.remote, s.iphone.paired, s.iphone.trusted.size], [UDID, true, false, 0, 1]);
  assert.ok(s.app.log().some(l => /opens a session with the new record/.test(l)));
  assert.ok(!s.app.log().some(l => l.includes('4821') || l.includes(UDID)));
  await s.app.pairingFile(UDID, 'lockdown');
  const B = s.load('node/buffer.js').Buffer, dict = s.load('engine/plist.js').loads(B.from(fs.readFileSync(path.join(s.dir, 'files', UDID + '.plist'))));
  assert.deepEqual(Object.keys(dict).sort(), ['DeviceCertificate', 'EscrowBag', 'HostCertificate', 'HostID', 'HostPrivateKey', 'RootCertificate', 'RootPrivateKey', 'SystemBUID', 'UDID', 'WiFiMACAddress']);
});

test('a lockdown record the iPhone says yes to, then does not take, is not kept', { timeout: 60000 }, async t => {
  const s = await setup(t, { ios: '26.3', phone: { lockdownd: true, forgetful: true } }), udid = s.app.state().devices[0].udid;
  await assert.rejects(s.app.lockdown(udid), /port pair: NotKept, port PIN: SessionInactive/);
  assert.equal(s.app.state().devices[0].lockdown, false);
  // And before iOS 27, where it pairs on its own port, nothing else is needed.
  s.iphone.forgetful = false;
  await s.app.lockdown(udid);
  assert.deepEqual([s.app.state().devices[0].udid, s.app.state().devices[0].paired], [UDID, true]);
});

test('before iOS 27, with a computer\'s pairing file', { timeout: 60000 }, async t => {
  const s = await setup(t, { ios: '26.3', phone: { lockdownd: true } }), first = s.app.state().devices[0].udid;
  await assert.rejects(s.app.pair(first), /pairs only with a computer/);
  await assert.rejects(s.app.importPairing(Buffer.from('ciao')), /isn't a pairing file/);
  // The record a Mac made, taken from the iPhone's own list.
  const { Session } = s.load('cable/session.js'), kept = {};
  const mac = { connect: (id, port) => s.companion.connect(port), buid: async () => '11111111-2222-3333-4444-555555555555', readRecord: async () => null, saveRecord: async (d, r) => { kept.r = r; } };
  const session = new Session(mac, { id: 1, udid: UDID });
  await session.pair(); session.close();
  const file = s.load('engine/plist.js').dumps({ ...kept.r, UDID });
  assert.deepEqual(await s.app.importPairing(file), { lockdown: true, remote: false });
  assert.deepEqual([s.app.state().devices[0].udid, s.app.state().devices[0].paired], [UDID, true]);
  assert.equal((await s.app.pair(UDID)).name, 'iPhone di prova');
  assert.equal(s.iphone.trusted.size, 1);
  const other = s.load('engine/plist.js').dumps({ ...kept.r, UDID: '00008110-FFFFFFFFFFFFFFFF' });
  await assert.rejects(s.app.importPairing(other), /another iPhone/);
});

test('a task stopped while Settings waits, and the way to the pairing service found again', { timeout: 60000 }, async t => {
  const s = await setup(t), udid = s.app.state().devices[0].udid;
  s.iphone.settings = false;
  const going = s.app.pair(udid);
  while (!s.app.job || s.app.job.json.waiting !== 'pairhost') await new Promise(r => setTimeout(r, 20));
  s.app.cancel();
  await assert.rejects(going, /Cancelled/);
  s.iphone.settings = true;
  await s.app.pair(udid);
  assert.equal(s.iphone.paired, 1);
  const seen = await s.companion.ports(Math.min(64512, Math.max(49152, s.iphone.port - 5)));
  if (s.iphone.port >= 49152) assert.ok(seen.open.includes(s.iphone.port));
  // The Companion's end is said plainly.
  await s.companion.quit();
  await new Promise(r => (s.run.code === null ? s.run.child.on('close', r) : r()));
  s.companion.back = async () => false;
  await assert.rejects(s.companion.hello(), /not running any more/);
});

test('the loopback: the WireGuard app shakes hands and its packets come back turned round', { timeout: 30000 }, async t => {
  const s = await setup(t), { Reflector, CONFIG } = s.load('phone/wireguard.js'), of = k => Buffer.from(new RegExp('^' + k + ' = (.*)$', 'm').exec(CONFIG)[1], 'base64');
  const problems = [], reflector = new Reflector(() => s.companion.loopback(), e => problems.push(e));
  reflector.run();
  t.after(() => reflector.stop());
  while (!reflector.socket) await new Promise(r => setTimeout(r, 10));
  // The app's side of WireGuard, on OpenSSL's BLAKE2s, X25519 and ChaCha20.
  const H = (...p) => nc.createHash('blake2s256').update(Buffer.concat(p)).digest(), hm = (k, d) => nc.createHmac('blake2s256', k).update(d).digest();
  const kdf = (k, d, n) => { const t0 = hm(k, d), out = []; for (let i = 1, l = Buffer.alloc(0); i <= n; i++) out.push(l = hm(t0, Buffer.concat([l, Buffer.from([i])]))); return out; };
  const aead = (k, n, d, ad, open) => { const iv = Buffer.alloc(12); iv.writeUInt32LE(n, 4); const c = nc[open ? 'createDecipheriv' : 'createCipheriv']('chacha20-poly1305', k, iv, { authTagLength: 16 }); c.setAAD(ad); if (open) { c.setAuthTag(d.subarray(-16)); return Buffer.concat([c.update(d.subarray(0, -16)), c.final()]); } return Buffer.concat([c.update(d), c.final(), c.getAuthTag()]); };
  const priv = raw => nc.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw]), format: 'der', type: 'pkcs8' }), pub = raw => nc.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw]), format: 'der', type: 'spki' });
  const publicOf = k => nc.createPublicKey(k).export({ format: 'der', type: 'spki' }).subarray(-32), dh = (a, b) => nc.diffieHellman({ privateKey: a, publicKey: pub(b) });
  const me = priv(of('PrivateKey')), server = of('PublicKey'), eph = nc.generateKeyPairSync('x25519').privateKey, eI = publicOf(eph), empty = Buffer.alloc(0);
  // MAC1 is keyed BLAKE2s, which Node hasn't: checked against the RFC's vectors below.
  const { blake2s } = s.load('phone/blake2s.js'), B = s.load('node/buffer.js').Buffer, mac = (to, m) => Buffer.from(blake2s(B.from(m), { key: B.from(H(Buffer.from('mac1----'), to)), outlen: 16 }));
  assert.equal(blake2s(B.from([0]), { key: B.from(Array.from({ length: 32 }, (_, i) => i)) }).toString('hex'), '40d15fee7c328830166ac3f918650f807e7e01e177258cdc0a39b11f598066f1');
  let ck = H(Buffer.from('Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s')), h = H(H(ck, Buffer.from('WireGuard v1 zx2c4 Jason@zx2c4.com')), server), k;
  [ck] = kdf(ck, eI, 1); h = H(h, eI);
  [ck, k] = kdf(ck, dh(eph, server), 2); const st = aead(k, 0, publicOf(me), h); h = H(h, st);
  [ck, k] = kdf(ck, dh(me, server), 2); const time = Buffer.alloc(12); time.writeBigUInt64BE(0x400000000000000an + BigInt(Math.floor(Date.now() / 1000))); const ts = aead(k, 0, time, h); h = H(h, ts);
  let m = Buffer.concat([Buffer.from([1, 0, 0, 0, 7, 7, 7, 7]), eI, st, ts]); m = Buffer.concat([m, mac(server, m), Buffer.alloc(16)]);
  const u = dgram.createSocket('udp4'), next = () => new Promise(r => u.once('message', r)), port = +s.env.IBRIDGEX_WIREGUARD;
  t.after(() => u.close());
  u.send(m, port, '127.0.0.1');
  const r = await next(), eR = r.subarray(12, 44);
  assert.equal(r.length, 92); assert.deepEqual(r.subarray(60, 76), mac(publicOf(me), r.subarray(0, 60)));
  [ck] = kdf(ck, eR, 1); h = H(h, eR); [ck] = kdf(ck, dh(eph, eR), 1); [ck] = kdf(ck, dh(me, eR), 1);
  let tau; [ck, tau, k] = kdf(ck, Buffer.alloc(32), 3); h = H(h, tau); aead(k, 0, r.subarray(44, 60), h, true);
  const [tx, rx] = kdf(ck, empty, 2), packet = Buffer.concat([Buffer.from('4500002c0000400040060000' + '0a07000a' + '0a070001', 'hex'), nc.randomBytes(1300)]);
  const data = (n, p) => { const head = Buffer.alloc(16); head[0] = 4; r.copy(head, 4, 4, 8); head.writeUInt32LE(n, 8); return Buffer.concat([head, aead(tx, n, p, empty)]); };
  for (let n = 0; n < 3; n++) {
    u.send(data(n, packet), port, '127.0.0.1');
    const back = await next();
    assert.deepEqual(back.subarray(0, 8), Buffer.from([4, 0, 0, 0, 7, 7, 7, 7]));
    const p = aead(rx, n, back.subarray(16), empty, true);
    assert.deepEqual([p.subarray(12, 20).toString('hex'), p.subarray(20).equals(packet.subarray(20))], ['0a0700010a07000a', true]);
  }
  // A replayed handshake gets nothing; another app on the port is said.
  assert.equal(reflector.sessions.size, 1); u.send(m, port, '127.0.0.1'); await new Promise(ok => setTimeout(ok, 100)); assert.equal(reflector.sessions.size, 1);
  await assert.rejects(s.companion.loopback(), /another app answers WireGuard/);
});
