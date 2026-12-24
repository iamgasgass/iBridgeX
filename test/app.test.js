'use strict';
// The whole of it, page aside: a new iPhone paired, an Apple Account signed
// in with its code, apps downloaded, signed, installed and given the pairing.
const test = require('node:test');
const assert = require('node:assert');
const nc = require('node:crypto'), net = require('node:net'), os = require('node:os'), path = require('node:path');
const { fresh } = require('./load');
const { FakeIphone, UDID } = require('./fake-iphone');
const { FakeApple, EMAIL, PASSWORD, CODE, TEAM } = require('./fake-apple');
const ipas = require('./ipa');

async function setup(t, { phone = {}, apple = {}, answers = {}, keep = null } = {}) {
  const load = fresh(), { Stream } = load('cable/stream.js'), { Usbmux } = load('cable/usbmux.js'), { App } = load('app/app.js'), http = load('engine/http.js');
  const iphone = new FakeIphone({ pending: 1, ...phone }), a = new FakeApple(apple), socket = path.join(os.tmpdir(), 'ibx-app-' + process.pid + '-' + nc.randomBytes(4).toString('hex'));
  await iphone.listen(socket);
  t.after(async () => { await iphone.close(); assert.equal(iphone.failed, undefined); });
  class Direct extends Stream {
    constructor(s) { super(); this.s = s; s.on('data', d => this.push(d)).on('close', () => this.end()).on('error', () => this.end()); }
    async writeAll(d) { if (!this.s.write(d)) await new Promise(r => { this.s.once('drain', r).once('close', r); }); }
    close() { this.end(); this.s.end(); }
  }
  const mux = new Usbmux(() => new Promise((ok, no) => { const s = net.connect(socket, () => ok(new Direct(s))).once('error', no); }));
  http.use(a.relay());
  // The anisette server's provisioning: three questions, then an identity.
  globalThis.WebSocket = class {
    constructor(url) { assert.match(url, /^wss:.*\/v3\/provisioning_session$/); this.n = 0; this.say = ['GiveIdentifier', 'GiveStartProvisioningData', 'GiveEndProvisioningData', 'ProvisioningSuccess']; setTimeout(() => { this.onopen(); this.next(); }); }
    next() { setTimeout(() => this.onmessage({ data: JSON.stringify({ result: this.say[this.n++], cpim: 'Y3BpbQ==', adi_pb: Buffer.from('adi').toString('base64') }) })); }
    send(text) { const v = JSON.parse(text); assert.ok([v.identifier, v.spim, v.ptm][this.n - 1]); this.next(); }
    close() {}
  };
  const states = [], asked = [], store = keep || new Map();
  if (keep !== undefined) await load('node/fs.js').attach({ list: async () => [...store.keys()], read: async n => store.get(n), write: async (n, d) => { store.set(n, d); }, remove: async n => { store.delete(n); } });
  const app = new App({ mux, emit: (event, v) => { if (event === 'state') states.push(structuredClone(v)); }, ask: async (kind, v) => { asked.push([kind, v]); const f = answers[kind]; return typeof f === 'function' ? f(v) : f; } });
  await app.scan();
  iphone.onInstall = ipa => {
    const files = ipas.check(ipa), info = Object.keys(files).find(f => /^Payload\/[^/]+\.app\/Info\.plist$/.test(f)), plist = load('engine/plist.js').loads(load('node/buffer.js').Buffer.from(files[info]));
    iphone.files_ = files; iphone.info = plist; iphone.apps.set(plist.CFBundleIdentifier, Object.assign({ ProfileValidated: true, CFBundleDisplayName: plist.CFBundleName }, plist));
  };
  return { load, app, iphone, apple: a, states, asked, store };
}

test('iLoader X on a new iPhone: paired, signed in with the code, installed, and given pairing and certificate', async t => {
  const ipa = await ipas.makeIpa('com.iamgasgass.iloaderx', 'iLoaderX');
  let codes = 0;
  const s = await setup(t, { apple: { ipa }, answers: { signin: { email: EMAIL, password: PASSWORD }, code: () => (codes++ ? CODE : '000000') } });
  assert.deepEqual([s.app.state().devices[0].name, s.app.state().devices[0].paired], ['iPhone di prova', false]);
  const done = await s.app.install({ udid: UDID, build: 'iloaderx' });
  assert.equal(done.name, 'iLoaderX'); assert.equal(done.build, 'iloaderx'); assert.equal(done.developerMode, false);
  assert.deepEqual(s.iphone.amfi, [0]);
  assert.equal(s.asked.filter(a => a[0] === 'code').length, 2);
  assert.match(s.asked[2][1].message, /^That code was wrong/);
  const id = 'com.iamgasgass.iloaderx.' + TEAM, box = s.iphone.containers.get(id);
  assert.equal(s.iphone.info.CFBundleIdentifier, id);
  const at = '/Library/Application Support/', p12 = box.get(at + 'handoff_certificate.p12'), password = box.get(at + 'handoff_certificate.password').toString();
  assert.ok(box.get(at + 'rp_pairing_file.plist').includes('private_key'));
  // OpenSSL opens the certificate handed over, which is the one Apple issued.
  const file = path.join(os.tmpdir(), 'ibx-p12-' + process.pid);
  require('node:fs').writeFileSync(file, p12);
  const r = require('node:child_process').spawnSync('openssl', ['pkcs12', '-in', file, '-passin', 'pass:' + password, '-nodes'], { encoding: 'utf8' });
  require('node:fs').unlinkSync(file);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(new nc.X509Certificate(r.stdout).raw.equals(Buffer.from(s.apple.certs[0].certContent)));
  assert.ok(new nc.X509Certificate(r.stdout).checkPrivateKey(nc.createPrivateKey(r.stdout)));
  // What the page was shown.
  const steps = s.states.filter(v => v.job).map(v => v.job.steps.find(x => x.state === 'active')).filter(Boolean).map(x => x.key);
  assert.deepEqual([...new Set(steps)], ['pair', 'signin', 'download', 'sign', 'install', 'finish']);
  assert.ok(s.states.some(v => v.job && v.job.waiting === 'trust') && s.states.some(v => v.job && v.job.waiting === 'allow'));
  // Kept for next time: the pairing, the account, the key; no app, and no password.
  const kept = [...s.store.keys()];
  assert.ok(kept.includes(`/devices/${UDID}/pairing.plist`) && kept.includes('/account.plist') && kept.includes('/signing-key.der'));
  assert.ok(!kept.some(k => k.endsWith('.ipa')) && ![...s.store.values()].some(v => Buffer.from(v).includes(PASSWORD)));
  assert.ok(!s.app.log().some(l => l.includes(EMAIL) || l.includes(PASSWORD) || l.includes(UDID)));

  // Another start of the page: nothing is asked again, and the certificate is the same.
  const again = await setup(t, { keep: s.store, apple: { ipa, twoFactor: false } });
  again.apple.certs = s.apple.certs; again.apple.sessionKey = s.apple.sessionKey; again.apple.appIds = s.apple.appIds; again.apple.devices = s.apple.devices;
  await again.app.install({ udid: UDID, build: 'iloaderx' });
  assert.deepEqual(again.asked, []);
  assert.equal(again.apple.certs.length, 1); assert.equal(again.apple.appIds.length, 1);
});

test('SideStore below iOS 17.4, and an IPA of the user\'s with its extensions', async t => {
  const ipa = await ipas.makeIpa('com.SideStore.SideStore', 'SideStore');
  const s = await setup(t, { phone: { version: '16.7.2' }, apple: { ipa, twoFactor: false }, answers: { signin: { email: EMAIL, password: PASSWORD } } });
  await s.app.install({ udid: UDID, build: 'sidestore' });
  const box = s.iphone.containers.get('com.SideStore.SideStore.' + TEAM);
  assert.ok(box.has('/Documents/ALTPairingFile.mobiledevicepairing') && !box.has('/Documents/PairingFile_RemoteRP.plist'));
  assert.equal(s.iphone.consents, 0);
  assert.ok(s.iphone.files_['Payload/SideStore.app/ALTCertificate.p12']);

  const own = await ipas.makeIpa('com.example.gioco', 'Gioco');
  const picked = await s.app.pick(new Uint8Array(own));
  assert.deepEqual([picked.name, picked.id, picked.version], ['Gioco', 'com.example.gioco', '9.8.7']);
  const done = await s.app.install({ udid: UDID, build: 'custom', options: { main_profile: false } });
  assert.equal(done.build, '');
  assert.deepEqual(s.apple.appIds.slice(1).map(a => a.identifier), ['com.example.gioco.' + TEAM, 'com.example.gioco.' + TEAM + '.w']);
  assert.ok(Object.keys(s.iphone.files_).some(f => f.endsWith('W.appex/embedded.mobileprovision')));
  await assert.rejects(s.app.pick(new Uint8Array(nc.randomBytes(500))), /isn't an app/);
});

test('no room for a certificate: nothing is revoked without a yes', async t => {
  const ipa = await ipas.makeIpa('com.iamgasgass.iloaderx', 'iLoaderX');
  let answer = "Don't revoke anything";
  const s = await setup(t, { apple: { ipa, twoFactor: false, certificates: 2 }, answers: { signin: { email: EMAIL, password: PASSWORD }, choose: v => (answer === 'first' ? v.options[0] : answer) } });
  await assert.rejects(s.app.install({ udid: UDID, build: 'iloaderx' }), /Nothing was revoked/);
  assert.equal(s.apple.certs.length, 2);
  answer = 'first';
  await s.app.install({ udid: UDID, build: 'iloaderx' });
  assert.deepEqual(s.apple.certs.map(c => c.machineName).sort(), ['Vecchio Mac 2', 'iBridgeX']);
  const list = (await s.app.certificates()).list;
  assert.deepEqual(list.filter(c => c.current).map(c => c.name), ['iBridgeX']);
  await s.app.revoke(list.find(c => !c.current).serial);
  assert.equal(s.apple.certs.length, 1);
  const ids = await s.app.appIds();
  assert.equal(ids.most, 10);
  await s.app.deleteAppId(ids.list[0].id);
  assert.equal(s.apple.appIds.length, 0);
});

test('a wrong password, a refused install, a task stopped, and an iPhone unplugged', async t => {
  const ipa = await ipas.makeIpa('com.iamgasgass.iloaderx', 'iLoaderX');
  const s = await setup(t, { apple: { ipa, twoFactor: false } });
  await assert.rejects(s.app.signIn(EMAIL, 'sbagliata'), /rejected the email or password/);
  assert.equal(s.app.state().account, null);
  await s.app.signIn(EMAIL, PASSWORD);
  assert.deepEqual(s.app.state().account, { email: EMAIL, name: 'Nome Cognome', team: { id: TEAM, name: 'Prova (Personal Team)', free: true } });
  s.iphone.refuseInstall = 'This device has reached the maximum number of installed apps using a free developer profile';
  await assert.rejects(s.app.install({ udid: UDID, build: 'iloaderx' }), /3 apps at once/);
  assert.equal(s.app.job, null);
  s.iphone.pending = 1e9; s.iphone.trusted.clear(); s.iphone.records = {};
  const waiting = s.app.pair(UDID);
  await new Promise(r => setTimeout(r, 1200));
  await assert.rejects(s.app.certificates(), /Another task/);
  s.app.cancel();
  await assert.rejects(waiting, /Cancelled/);
  s.iphone.connected = false;
  await assert.rejects(s.app.pair(UDID), /not connected any more/);
  await s.app.scan();
  assert.deepEqual(s.app.state().devices, []);
  await s.app.signOut();
  assert.equal(s.app.state().account, null);
  await s.app.reset();
  assert.equal(s.store.size, 0);
});

test('the pairing file: made, saved in each form, handed over, made anew, forgotten', async t => {
  const s = await setup(t, { phone: { apps: [{ CFBundleIdentifier: 'com.x.feather', CFBundleDisplayName: 'Feather' }, { CFBundleIdentifier: 'com.x.y', CFBundleDisplayName: 'Altro' }] } });
  assert.throws(() => s.app.pairingFile(UDID, 'whole'), /Pair it first/);
  assert.deepEqual(await s.app.pair(UDID), { name: 'iPhone di prova', note: '' });
  assert.ok(s.app.state().devices[0].paired);
  const text = k => Buffer.from(s.app.pairingFile(UDID, k).data).toString();
  assert.ok(text('whole').includes('HostPrivateKey') && text('whole').includes('private_key'));
  assert.ok(!text('lockdown').includes('alt_irk') && !text('remote').includes('HostID'));
  const before = text('remote');
  assert.deepEqual(await s.app.targets(UDID), [{ name: 'Feather', id: 'com.x.feather', shown: 'Feather' }]);
  assert.deepEqual(await s.app.handOver(UDID, ['com.x.feather']), [{ id: 'com.x.feather', name: 'Feather', error: '' }]);
  assert.equal(s.iphone.containers.get('com.x.feather').get('/Documents/pairingFile.plist').toString(), text('whole'));
  await s.app.pair(UDID); assert.equal(text('remote'), before);
  await s.app.pair(UDID, true); assert.notEqual(text('remote'), before);
  assert.deepEqual(await s.app.developerMode(UDID), { on: false });
  // Without remote pairing: a file still, below iOS 26.4; a failure from there on.
  s.iphone.refuseRemote = true; s.iphone.hosts.clear();
  assert.match((await s.app.pair(UDID)).note, /lockdown one alone/);
  s.iphone.version = '26.4';
  await assert.rejects(s.app.pair(UDID), /didn't make the pairing/);
  await s.app.forget(UDID);
  assert.throws(() => s.app.pairingFile(UDID, 'whole'), /Pair it first/);
});
