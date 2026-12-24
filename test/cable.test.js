'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net'), os = require('node:os'), path = require('node:path'), fs = require('node:fs');
const { load } = require('./load');
const { FakeIphone, UDID } = require('./fake-iphone');
const { Stream } = load('cable/stream.js'), { Usbmux } = load('cable/usbmux.js'), { Session, atLeast } = load('cable/session.js');
const services = load('engine/device/services.js'), remote = load('cable/remote.js'), record = load('cable/record.js'), plist = load('engine/plist.js');
const { HostIdentity } = load('engine/pairing/identity.js'), handoff = load('engine/handoff.js'), vfs = load('node/fs.js');
const { Buffer: B } = load('node/buffer.js');

/** Straight to the socket: the Companion's part has its own tests. */
class Direct extends Stream {
  constructor(s) { super(); this.s = s; s.on('data', d => this.push(d)).on('close', () => this.end()).on('error', () => this.end()); }
  async writeAll(d) { if (this.ended) throw this.ended; if (!this.s.write(d)) await new Promise(r => { this.s.once('drain', r).once('close', r); }); }
  close() { this.end(); this.s.end(); }
}
async function iphone(t, options) {
  const phone = new FakeIphone(options), socket = path.join(os.tmpdir(), 'ibx-' + process.pid + '-' + Math.random().toString(36).slice(2));
  await phone.listen(socket);
  t.after(async () => { await phone.close(); assert.equal(phone.failed, undefined); });
  const mux = new Usbmux(() => new Promise((ok, no) => { const s = net.connect(socket, () => ok(new Direct(s))).once('error', no); }));
  const open = async () => { const [d] = await mux.devices(); const s = new Session(mux, d); await s.describe(); t.after(() => s.close()); return s; };
  return { phone, mux, open };
}

test('versions', () => {
  assert.ok(atLeast('17.4', 17, 4)); assert.ok(atLeast('18.0', 17, 4)); assert.ok(atLeast('26.10', 26, 4));
  assert.ok(!atLeast('17.3.1', 17, 4)); assert.ok(!atLeast('16.7.2', 17, 4)); assert.ok(!atLeast('26.3.9', 26, 4));
});

test('the first pairing asks to Trust, and the next one uses it', async t => {
  const { phone, mux, open } = await iphone(t, { version: '16.7.2' });
  assert.deepEqual(await mux.devices(), [{ id: 7, udid: UDID }]);
  const s = await open(), asked = [];
  assert.equal(s.name, 'iPhone di prova'); assert.equal(s.needsRemotePairing, false);
  const made = await s.pair(why => asked.push(why));
  assert.deepEqual(asked, ['trust']);
  assert.match(phone.protocol, /^TLSv1\.2 ECDHE-RSA-AES256-GCM-SHA384$/);
  for (const k of ['DeviceCertificate', 'EscrowBag', 'HostCertificate', 'HostID', 'HostPrivateKey', 'RootCertificate', 'RootPrivateKey', 'SystemBUID', 'WiFiMACAddress']) assert.ok(made[k], k);
  await s.allowWifi();
  assert.equal(phone.values['com.apple.mobile.wireless_lockdown/EnableWifiDebugging'], true);
  const again = await open(), pairs = phone.requests.filter(q => q.Request === 'Pair').length;
  assert.equal((await again.pair()).HostID, made.HostID);
  assert.equal(phone.requests.filter(q => q.Request === 'Pair').length, pairs);
  // Forgotten by the iPhone (Reset Location & Privacy): paired anew.
  phone.trusted.clear();
  assert.notEqual((await (await open()).pair()).HostID, made.HostID);
});

test('TLS with every cipher, with and without what is optional', async t => {
  for (const tlsOptions of [{ ciphers: 'ECDHE-RSA-AES128-GCM-SHA256', maxVersion: 'TLSv1.2' }, { ciphers: 'ECDHE-RSA-AES256-GCM-SHA384' },
    { secureOptions: require('node:crypto').constants.SSL_OP_NO_TICKET }, { secureOptions: require('node:crypto').constants.SSL_OP_NO_EXTENDED_MASTER_SECRET || 1 }]) {
    const { open } = await iphone(t, { pending: 0, tlsOptions });
    const s = await open();
    await s.pair();
    assert.deepEqual(await services.installedApps(s), []);
  }
});

test('a refusal, a lost lockdownd, and a service iOS lacks', async t => {
  const { phone, open } = await iphone(t, { pending: 'no', loseLockdown: true });
  const s = await open();
  await assert.rejects(s.pair(), /tap Trust/);
  phone.pending = 0;
  await s.pair();
  assert.deepEqual(await services.installedApps(s), []);
  await assert.rejects(s.service('com.apple.nothing'), e => e.code === 'InvalidService');
});

test('remote pairing: made once, then recognised', async t => {
  const { phone, open } = await iphone(t, { pending: 0 });
  const s = await open();
  await s.pair();
  assert.ok(s.needsRemotePairing);
  let consents = 0;
  const host = await remote.pair(s, null, () => consents++);
  assert.equal(consents, 1);
  assert.ok(host.altIrk.equals(phone.irk));
  assert.equal(phone.hostInfo.model, 'computer-model');
  assert.equal((await remote.pair(s, host)).identifier, host.identifier);
  assert.equal(phone.consents, 1);
  assert.notEqual((await remote.pair(s, HostIdentity.generate())).identifier, host.identifier);
  phone.refuseRemote = true;
  await assert.rejects(remote.pair(s, null, () => {}), /Pairing was refused/);
});

test('files both ways, an app installed, and the pairing file where each app reads it', async t => {
  const app = (id, name) => ({ CFBundleIdentifier: id, CFBundleDisplayName: name });
  const { phone, open } = await iphone(t, { pending: 0, apps: [app('com.x.SideStore', 'SideStore'), app('com.x.iloaderx', 'iLoader X'), app('com.x.stik', 'StikDebug'), app('com.x.calc', 'Calc')] });
  const s = await open(), lockdown = await s.pair(), host = await remote.pair(s, null);
  const rec = record.make(UDID, lockdown, host);
  record.save(UDID, rec);
  assert.ok(record.load(UDID).raw.equals(rec.raw));
  assert.equal(record.load('00000000-0000000000000000'), null);

  const ipa = require('node:crypto').randomBytes(5 * 1048576 + 12345), seen = [];
  vfs.writeFileSync('/signed.ipa', B.from(ipa));
  const at = Date.now();
  await services.install(s, '/signed.ipa', (what, pct) => seen.push(what + pct));
  assert.ok(phone.installed.equals(ipa)); assert.ok(seen.includes('Sending100') && seen.includes('InstallingApplication60'));
  assert.ok(Date.now() - at < 5000);
  assert.equal([...phone.files.keys()].filter(f => f.includes('ibridgex')).length, 0);
  phone.refuseInstall = 'no signature';
  await assert.rejects(services.install(s, '/signed.ipa', () => {}), /no signature/);

  const found = handoff.matchTargets(await services.installedApps(s));
  assert.deepEqual(found.map(f => f[0].name), ['SideStore', 'iLoader X', 'StikDebug']);
  for (const [target, id] of found) await handoff.writeInto(s, target, id, rec);
  const side = phone.containers.get('com.x.SideStore'), read = p => plist.loads(B.from(side.get(p)));
  const whole = plist.loads(B.from(phone.containers.get('com.x.stik').get('/Documents/pairingFile.plist')));
  for (const k of ['public_key', 'private_key', 'identifier', 'alt_irk', 'HostID', 'HostPrivateKey', 'UDID', 'EscrowBag']) assert.ok(whole[k], k);
  assert.equal(read('/Documents/PairingFile_Lockdown.plist').UDID, UDID); assert.ok(!('private_key' in read('/Documents/PairingFile_Lockdown.plist')));
  assert.deepEqual(Object.keys(read('/Documents/PairingFile_RemoteRP.plist')).sort(), ['alt_irk', 'identifier', 'private_key', 'public_key']);
  assert.ok([...phone.containers.get('com.x.iloaderx').keys()].includes('/Library/Application Support/rp_pairing_file.plist'));
  await services.developerModeRequest(s, services.SHOW_DEVELOPER_MODE);
  assert.deepEqual(phone.amfi, [0]);
});
