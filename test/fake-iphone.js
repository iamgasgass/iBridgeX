'use strict';
// An iPhone and macOS's usbmuxd, for the tests: usbmuxd on a Unix socket,
// lockdownd with TLS, remote pairing, AFC, installation_proxy, house_arrest,
// misagent and AMFI. TLS, keys and ciphers are Node's own (OpenSSL), so what
// the browser's side says is checked by another implementation.
//
//   node test/fake-iphone.js <socket> [version]     to try the page by hand

const net = require('node:net'), tls = require('node:tls'), nc = require('node:crypto'), fs = require('node:fs');
const { fresh } = require('./load');

const UDID = '00008110-000A1B2C3D4E5F60';
const { publicKey, privateKey } = nc.generateKeyPairSync('rsa', { modulusLength: 2048 });

class Reader {
  constructor(socket) {
    this.s = socket; this.buf = Buffer.alloc(0); this.wait = null; this.over = false;
    this.onData = d => { this.buf = Buffer.concat([this.buf, d]); this.wake(); };
    this.onEnd = () => { this.over = true; this.wake(); };
    socket.on('data', this.onData).on('close', this.onEnd).on('end', this.onEnd).on('error', this.onEnd);
  }
  wake() { const w = this.wait; this.wait = null; if (w) w(); }
  async read(n) {
    while (this.buf.length < n) { if (this.over) throw new Error('closed'); await new Promise(r => { this.wait = r; }); }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  release() { this.s.off('data', this.onData); this.s.pause(); if (this.buf.length) this.s.unshift(this.buf); }
}

class FakeIphone {
  constructor({ version = '26.1', pending = 2, name = 'iPhone di prova', apps = [], loseLockdown = false, tlsOptions = {}, prohibits = false, forgetful = false, pin = '' } = {}) {
    // `prohibits`: no Pair but by a cable or the tunnel; `forgetful`: says yes to a pairing and doesn't keep it; `pin`: pairs by it.
    Object.assign(this, { version, pending, name, loseLockdown, tlsOptions, prohibits, forgetful, pin });
    this.load = fresh(); // the engine's plist, TLV8, OPACK and SRP server
    this.plist = this.load('engine/plist.js');
    this.records = {}; this.hosts = new Map(); this.trusted = new Map(); this.values = {}; this.files = new Map(); this.containers = new Map();
    this.apps = new Map(apps.map(a => [a.CFBundleIdentifier, a])); this.profiles = []; this.requests = []; this.amfi = [];
    this.ports = { 'com.apple.mobile.installation_proxy': 5001, 'com.apple.mobile.house_arrest': 5002, 'com.apple.afc': 5003,
      'com.apple.misagent': 5004, 'com.apple.amfi.lockdown': 5005, 'com.apple.dt.remotepairingdeviced.lockdown': 5006 };
    this.consents = 0; this.connected = true;
  }
  listen(path) {
    try { fs.unlinkSync(path); } catch (e) { /* none */ }
    this.sockets = new Set();
    this.server = net.createServer(s => {
      this.sockets.add(s); s.on('close', () => this.sockets.delete(s)).on('error', () => {});
      this.mux(s).catch(e => { if (e.message !== 'closed') this.failed = this.failed || e; }).finally(() => s.destroy());
    });
    return new Promise(r => this.server.listen(path, r));
  }
  close() { for (const s of this.sockets) s.destroy(); return new Promise(r => this.server.close(r)); }

  async mux(s) {
    const r = new Reader(s);
    for (;;) {
      const head = await r.read(16), req = this.plist.loads(this.view(await r.read(head.readUInt32LE(0) - 16)));
      let reply = { MessageType: 'Result', Number: 0 }, serve = null;
      if (head.readUInt32LE(4) !== 1 || head.readUInt32LE(8) !== 8) throw new Error('bad usbmux header');
      if (req.MessageType === 'ListDevices') {
        reply = { DeviceList: this.connected ? [{ DeviceID: 7, MessageType: 'Attached', Properties: { ConnectionType: 'USB', DeviceID: 7, SerialNumber: UDID.replace('-', '') } },
          { DeviceID: 8, MessageType: 'Attached', Properties: { ConnectionType: 'Network', DeviceID: 8, SerialNumber: UDID } }] : [] };
      } else if (req.MessageType === 'ReadBUID') reply = { BUID: '11111111-2222-3333-4444-555555555555' };
      else if (req.MessageType === 'ReadPairRecord') reply = this.records[req.PairRecordID] ? { PairRecordData: this.records[req.PairRecordID] } : { MessageType: 'Result', Number: 2 };
      else if (req.MessageType === 'SavePairRecord') this.records[req.PairRecordID] = req.PairRecordData;
      else if (req.MessageType === 'Connect') {
        const port = (Number(req.PortNumber) & 0xff) << 8 | Number(req.PortNumber) >> 8;
        serve = { 62078: 'lockdownd', 5001: 'installer', 5002: 'houseArrest', 5003: 'afc', 5004: 'misagent', 5005: 'amfid', 5006: 'remote' }[port];
        if (!serve || Number(req.DeviceID) !== 7) { reply.Number = 3; serve = null; }
      } else reply.Number = 1;
      const body = this.plist.dumpsXml(reply), h = Buffer.alloc(16);
      h.writeUInt32LE(16 + body.length, 0); h.writeUInt32LE(1, 4); h.writeUInt32LE(8, 8); h.writeUInt32LE(head.readUInt32LE(12), 12);
      s.write(Buffer.concat([h, body]));
      if (serve) return serve === 'lockdownd' ? this.lockdownd(s, r) : this[serve](...await this.secure(s, r, this.current));
    }
  }
  view(b) { return this.load('node/buffer.js').Buffer.from(b); }
  async secure(s, r, host) {
    r.release();
    const t = new tls.TLSSocket(s, Object.assign({ isServer: true, key: privateKey.export({ type: 'pkcs1', format: 'pem' }), cert: host.DeviceCertificate.toString(),
      ca: host.RootCertificate.toString(), requestCert: true, rejectUnauthorized: true }, this.tlsOptions));
    await new Promise((ok, no) => { t.once('secure', ok); t.once('error', no); t.once('close', () => no(new Error('closed'))); });
    const shown = t.getPeerCertificate();
    if (!shown.raw || !shown.raw.equals(new nc.X509Certificate(host.HostCertificate.toString()).raw)) throw new Error('the Mac showed another certificate');
    this.protocol = t.getProtocol() + ' ' + t.getCipher().name;
    return [t, new Reader(t)];
  }
  async get(r) { const n = (await r.read(4)).readUInt32BE(0); return this.plist.loads(this.view(await r.read(n))); }
  put(s, v) { const b = this.plist.dumpsXml(v), h = Buffer.alloc(4); h.writeUInt32BE(b.length); s.write(Buffer.concat([h, b])); }

  /** `tunnel`: reached through the tunnel, where there is no session to open and the key isn't given. */
  async lockdownd(s, r, tunnel = false) {
    const all = { DeviceName: this.name, ProductVersion: this.version, ProductType: 'iPhone14,5', UniqueDeviceID: UDID, WiFiAddress: 'aa:bb:cc:dd:ee:ff',
      DevicePublicKey: this.view(publicKey.export({ type: 'pkcs1', format: 'pem' })) };
    if (tunnel && !this.givesKey) delete all.DevicePublicKey;
    let session = tunnel;
    const cu = {};
    for (;;) {
      const q = await this.get(r);
      this.requests.push(q);
      let a = {};
      if (q.Request === 'GetValue') {
        if (q.Key === 'DeveloperModeStatus') a = { Value: !!this.developerMode };
        else if (!q.Key) { const { DevicePublicKey, ...open } = all; a = { Value: open }; } else a = q.Key in all ? { Value: all[q.Key] } : { Error: q.Key === 'DevicePublicKey' ? 'GetProhibited' : 'MissingValue' };
      } else if (q.Request === 'Pair') {
        if ('HostPrivateKey' in q.PairRecord || 'RootPrivateKey' in q.PairRecord) throw new Error('a private key was sent to the iPhone');
        if (this.prohibits && !tunnel) a = { Error: 'PairingProhibitedOverThisConnection' };
        else if (this.pending === 'no') a = { Error: 'UserDeniedPairing' };
        else if (this.pending === 'never') a = { Error: 'InvalidHostID' };
        else if (this.pending-- > 0) a = { Error: 'PairingDialogResponsePending' };
        else {
          this.trust(q.PairRecord);
          a = { EscrowBag: this.view(Buffer.from('escrow')) };
        }
      } else if (this.pin && /^(CUPairingCreate|GetValueCU|PairCU)$/.test(q.Request)) {
        if (q.ProtocolVersion !== 2) throw new Error('bad CU request');
        a = this.cu(cu, q, all);
      } else if (q.Request === 'StartSession') {
        const host = this.trusted.get(q.HostID);
        if (!host) a = { Error: 'InvalidHostID' };
        else {
          this.put(s, { Request: q.Request, SessionID: 'S', EnableSessionSSL: true });
          this.current = host; session = true;
          [s, r] = await this.secure(s, r, host);
          continue;
        }
      } else if (!session) a = { Error: 'SessionInactive' };
      else if (q.Request === 'SetValue') { this.values[q.Domain + '/' + q.Key] = q.Value; a = { Key: q.Key, Value: q.Value }; }
      else if (q.Request === 'StartService') {
        if (this.loseLockdown) { this.loseLockdown = false; s.destroy(); return; }
        a = this.ports[q.Service] ? { Port: this.ports[q.Service], Service: q.Service, EnableServiceSSL: true } : { Error: 'InvalidService' };
      } else a = { Error: 'InvalidRequest' };
      this.put(s, Object.assign({ Request: q.Request }, a));
    }
  }

  trust(record) {
    const cert = new nc.X509Certificate(record.DeviceCertificate.toString());
    if (!cert.checkPrivateKey(privateKey)) throw new Error('the certificate is not for this iPhone');
    if (!cert.verify(new nc.X509Certificate(record.RootCertificate.toString()).publicKey)) throw new Error('the certificate is not signed by the Mac');
    if (!this.forgetful) this.trusted.set(record.HostID, record);
  }
  /** Pairing by the PIN `this.pin`, as an Apple TV's lockdownd does; keys and ciphers are Node's. */
  cu(c, q, all) {
    const T = this.load('engine/pairing/tlv8.js'), srp = this.load('engine/srp.js'), opack = this.load('engine/pairing/opack.js'), B = b => this.view(b);
    const hkdf = (salt, info) => Buffer.from(nc.hkdfSync('sha512', c.key, Buffer.from(salt), Buffer.from(info), 32));
    const seal = (key, nonce, data) => { const x = nc.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 }); return B(Buffer.concat([x.update(data), x.final(), x.getAuthTag()])); };
    const unseal = (key, nonce, data) => { const x = nc.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 }); x.setAuthTag(data.subarray(-16)); return B(Buffer.concat([x.update(data.subarray(0, -16)), x.final()])); };
    const answer = (...entries) => ({ ExtendedResponse: { Payload: T.encode(entries) } }), state = n => [T.STATE, B(Buffer.from([n]))];
    if (q.Request === 'CUPairingCreate') {
      const m = T.decode(q.Payload), n = m[T.STATE][0], user = B(Buffer.from('Pair-Setup'));
      if (q.Flags !== (n === 1 ? 1 : 0)) throw new Error('bad CU flags');
      if (n === 1) {
        c.salt = B(nc.randomBytes(16));
        c.server = new srp.Server(srp.PAIR_SETUP, user, c.salt, srp.xWithUser(srp.PAIR_SETUP, c.salt, user, B(Buffer.from(this.pin))));
        return answer(state(2), [T.SALT, c.salt], [T.PUBLIC_KEY, c.server.public()]);
      }
      if (n === 3) {
        const s = c.server.process(m[T.PUBLIC_KEY]);
        if (!s.clientProof.equals(m[T.PROOF])) return answer(state(4), [T.ERROR, B(Buffer.from([2]))]);
        c.key = s.key;
        return answer(state(4), [T.PROOF, s.serverProof]);
      }
      const key = hkdf('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info'), host = T.decode(unseal(key, Buffer.from('\0\0\0\0PS-Msg05'), m[T.ENCRYPTED_DATA]));
      const edKey = nc.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(host[T.PUBLIC_KEY]).toString('base64url') }, format: 'jwk' });
      if (!nc.verify(null, Buffer.concat([hkdf('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info'), host[T.IDENTIFIER], host[T.PUBLIC_KEY]]), edKey, Buffer.from(host[T.SIGNATURE]))) throw new Error('bad CU signature');
      if (opack.decode(host[18])['com.apple.developer'] !== true || opack.decode(host[T.INFO]).accountID !== host[T.IDENTIFIER].toString()) throw new Error('bad CU identity');
      c.done = true;
      return answer(state(6), [T.ENCRYPTED_DATA, seal(key, Buffer.from('\0\0\0\0PS-Msg06'), T.encode([[T.IDENTIFIER, B(Buffer.from('DEVICE'))]]))]);
    }
    if (!c.done) return { Error: 'SessionInactive' };
    const asked = this.plist.loads(unseal(hkdf('WriteKeySaltMDLD', 'WriteKeyInfoMDLD'), q.Nonce, q.Payload));
    let v;
    if (q.Request === 'GetValueCU') v = { Value: { ...all, DevicePublicKey: this.view(publicKey.export({ type: 'pkcs1', format: 'pem' })) }[asked.Key] };
    else {
      if ('HostPrivateKey' in asked.PairRecord || 'RootPrivateKey' in asked.PairRecord) throw new Error('a private key was sent to the iPhone');
      this.trust(asked.PairRecord);
      v = { EscrowBag: B(Buffer.from('escrow')), UDID };
    }
    const nonce = nc.randomBytes(12);
    return { Nonce: B(nonce), Payload: seal(hkdf('ReadKeySaltMDLD', 'ReadKeyInfoMDLD'), nonce, this.plist.dumpsBinary(v)) };
  }

  async installer(s, r) {
    for (;;) {
      const q = await this.get(r);
      if (q.Command === 'Browse') {
        const list = [...this.apps.values()];
        for (let i = 0; i < list.length; i += 2) this.put(s, { Status: 'BrowsingApplications', CurrentList: list.slice(i, i + 2) });
        this.put(s, { Status: 'Complete' });
      } else if (q.Command === 'Install') {
        const ipa = this.files.get(q.PackagePath);
        if (!ipa) { this.put(s, { Error: 'PackageInspectionFailed', ErrorDescription: 'no package' }); continue; }
        this.put(s, { Status: 'CreatingStagingDirectory', PercentComplete: 5 });
        this.put(s, { Status: 'InstallingApplication', PercentComplete: 60 });
        this.installed = Buffer.from(ipa);
        if (this.refuseInstall) this.put(s, { Error: 'ApplicationVerificationFailed', ErrorDescription: this.refuseInstall });
        else { if (this.onInstall) await this.onInstall(this.installed); this.put(s, { Status: 'Complete' }); }
      } else if (q.Command === 'Uninstall') { this.apps.delete(q.ApplicationIdentifier); this.put(s, { Status: 'Complete' }); }
      else this.put(s, { Error: 'UnknownCommand' });
    }
  }
  async misagent(s, r) {
    for (;;) {
      const q = await this.get(r);
      if (q.MessageType === 'CopyAll') this.put(s, { Status: 0, Payload: this.profiles });
      else if (q.MessageType === 'Install') { this.profiles.push(q.Profile); this.put(s, { Status: 0 }); } else this.put(s, { Status: 1 });
    }
  }
  async amfid(s, r) { for (;;) { const q = await this.get(r); this.amfi.push(q.action); this.put(s, { success: true }); } }
  async houseArrest(s, r) {
    const q = await this.get(r), id = q.Identifier;
    if (!this.apps.has(id)) { this.put(s, { Error: 'ApplicationLookupFailed' }); return; }
    if (q.Command === 'VendContainer' && this.documentsOnly) { this.put(s, { Error: 'InstallationLookupFailed' }); return this.houseArrest(s, r); }
    if (!this.containers.has(id)) this.containers.set(id, new Map());
    this.put(s, { Status: 'Complete' });
    return this.afc(s, r, this.containers.get(id));
  }
  async afc(s, r, files = this.files) {
    const open = new Map();
    let next = 1;
    const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
    for (;;) {
      const h = await r.read(40);
      if (h.toString('latin1', 0, 8) !== 'CFA6LPAA') throw new Error('bad AFC');
      const total = Number(h.readBigUInt64LE(8)), own = Number(h.readBigUInt64LE(16)), op = Number(h.readBigUInt64LE(32));
      const args = await r.read(own - 40), data = Buffer.from(await r.read(total - own));
      const path = b => b.toString().replace(/\0.*/s, '');
      let kind = 1, body = u64(0);
      if (op === 0x03) { kind = 2; const at = path(args).replace(/\/$/, '') + '/'; body = Buffer.from(['.', '..', ...[...files.keys()].filter(f => f.startsWith(at)).map(f => f.slice(at.length).split('/')[0])].join('\0') + '\0'); }
      else if (op === 0x08) { if (!files.delete(path(args))) body = u64(8); }
      else if (op === 0x0D) {
        const p = path(args.subarray(8)), mode = Number(args.readBigUInt64LE(0));
        if (mode === 1 && !files.has(p)) body = u64(8);
        else { if (mode !== 1) files.set(p, Buffer.alloc(0)); open.set(next, { p, at: 0, parts: mode === 1 ? null : [] }); kind = 0x0E; body = u64(next++); }
      } else if (op === 0x0F) {
        const f = open.get(Number(args.readBigUInt64LE(0))), n = Number(args.readBigUInt64LE(8));
        kind = 2; body = files.get(f.p).subarray(f.at, f.at + n); f.at += body.length;
      } else if (op === 0x10) open.get(Number(args.readBigUInt64LE(0))).parts.push(data);
      else if (op === 0x14) { const f = open.get(Number(args.readBigUInt64LE(0))); if (f.parts) files.set(f.p, Buffer.concat(f.parts)); }
      else if (op !== 0x09) body = u64(1);
      const a = Buffer.alloc(40);
      a.write('CFA6LPAA'); a.writeBigUInt64LE(BigInt(40 + body.length), 8); a.writeBigUInt64LE(BigInt(op === 0x0F ? 40 : 40 + body.length), 16);
      h.copy(a, 24, 24, 32); a.writeBigUInt64LE(BigInt(kind), 32);
      s.write(Buffer.concat([a, body]));
    }
  }

  /** remotepairingdeviced: the iPhone's half of pair-verify and pair-setup, on Node's ciphers. */
  async remote(s, r) {
    const T = this.load('engine/pairing/tlv8.js'), srp = this.load('engine/srp.js'), opack = this.load('engine/pairing/opack.js');
    const B = b => this.view(b), byte = n => B(Buffer.from([n]));
    let seq = 0;
    const send = v => {
      const b = Buffer.from(JSON.stringify({ message: { plain: { _0: v } }, originatedBy: 'device', sequenceNumber: seq++ })), n = Buffer.alloc(2);
      n.writeUInt16BE(b.length); s.write(Buffer.concat([Buffer.from('RPPairing'), n, b]));
    };
    const tlv = entries => send({ event: { _0: { pairingData: { _0: { data: T.encode(entries).toString('base64'), kind: 'x', startNewSession: false } } } } });
    const receive = async () => {
      const h = await r.read(11), v = JSON.parse((await r.read(h.readUInt16BE(9))).toString());
      if (h.toString('latin1', 0, 9) !== 'RPPairing' || v.originatedBy !== 'host') throw new Error('bad RPPairing');
      const e = v.message.plain._0;
      if (e.event && e.event._0.pairingData) { const d = e.event._0.pairingData._0; return Object.assign({ kind: d.kind, host: d.sendingHost, fresh: d.startNewSession }, { tlv: T.decode(B(Buffer.from(d.data, 'base64'))) }); }
      return e;
    };
    const hkdf = (key, salt, info) => Buffer.from(nc.hkdfSync('sha512', key, Buffer.from(salt), Buffer.from(info), 32));
    const seal = (key, nonce, data) => { const c = nc.createCipheriv('chacha20-poly1305', key, Buffer.from('\0\0\0\0' + nonce), { authTagLength: 16 }); return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]); };
    const unseal = (key, nonce, data) => { const c = nc.createDecipheriv('chacha20-poly1305', key, Buffer.from('\0\0\0\0' + nonce), { authTagLength: 16 }); c.setAuthTag(data.subarray(-16)); return Buffer.concat([c.update(data.subarray(0, -16)), c.final()]); };
    const edKey = raw => nc.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' });

    if ((await receive()).request._0.handshake._0.wireProtocolVersion !== 19) throw new Error('bad version');
    send({ response: { _1: { handshake: { _0: { peerDeviceInfo: { name: this.name } } } } } });
    const m1 = await receive();
    if (m1.kind !== 'verifyManualPairing') throw new Error('expected pair-verify');
    const mine = nc.generateKeyPairSync('x25519'), minePublic = mine.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32), theirs = Buffer.from(m1.tlv[T.PUBLIC_KEY]);
    tlv([[T.STATE, byte(2)], [T.PUBLIC_KEY, minePublic]]);
    const shared = nc.diffieHellman({ privateKey: mine.privateKey, publicKey: nc.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: theirs.toString('base64url') }, format: 'jwk' }) });
    const proof = T.decode(B(unseal(hkdf(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info'), 'PV-Msg03', Buffer.from((await receive()).tlv[T.ENCRYPTED_DATA]))));
    const id = proof[T.IDENTIFIER].toString(), known = this.hosts.get(id);
    if (known) {
      if (!nc.verify(null, Buffer.concat([theirs, Buffer.from(id), minePublic]), edKey(known), Buffer.from(proof[T.SIGNATURE]))) throw new Error('bad pair-verify signature');
      tlv([[T.STATE, byte(4)]]);
      return this.tunnel ? this.tunnel(s, r, Buffer.from(shared)) : new Promise(ok => s.once('close', ok));
    }
    tlv([[T.STATE, byte(4)], [T.ERROR, byte(2)]]);
    if (!(await receive()).event._0.pairVerifyFailed) throw new Error('expected pairVerifyFailed');
    const s1 = await receive();
    if (s1.kind !== 'setupManualPairing' || !s1.fresh || !/^iBridgeX-/.test(s1.host)) throw new Error('bad pair-setup M1');
    this.consents++;
    if (this.refuseRemote) { send({ event: { _0: { pairingRejectedWithError: { wrappedError: { userInfo: { NSLocalizedDescription: 'Pairing was refused.' } } } } } }); return new Promise(ok => s.once('close', ok)); }
    send({ event: { _0: { awaitingUserConsent: {} } } });
    const salt = B(nc.randomBytes(16)), user = B(Buffer.from('Pair-Setup'));
    const server = new srp.Server(srp.PAIR_SETUP, user, salt, srp.xWithUser(srp.PAIR_SETUP, salt, user, B(Buffer.from('000000'))));
    tlv([[T.STATE, byte(2)], [T.SALT, salt], [T.PUBLIC_KEY, server.public()]]);
    const m3 = (await receive()).tlv, session = server.process(m3[T.PUBLIC_KEY]);
    if (!session.clientProof.equals(m3[T.PROOF])) throw new Error('bad SRP proof');
    tlv([[T.STATE, byte(4)], [T.PROOF, session.serverProof]]);
    const key = hkdf(session.key, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info');
    const host = T.decode(B(unseal(key, 'PS-Msg05', Buffer.from((await receive()).tlv[T.ENCRYPTED_DATA]))));
    const signed = Buffer.concat([hkdf(session.key, 'Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info'), host[T.IDENTIFIER], host[T.PUBLIC_KEY]]);
    if (!nc.verify(null, signed, edKey(host[T.PUBLIC_KEY]), Buffer.from(host[T.SIGNATURE]))) throw new Error('bad pair-setup signature');
    this.hostInfo = opack.decode(host[T.INFO]);
    this.hosts.set(host[T.IDENTIFIER].toString(), Buffer.from(host[T.PUBLIC_KEY]));
    this.irk = nc.randomBytes(16);
    const info = opack.encode({ altIRK: B(this.irk), accountID: 'DEVICE', name: this.name, model: 'iPhone14,5', remotepairing_udid: UDID });
    tlv([[T.ENCRYPTED_DATA, seal(key, 'PS-Msg06', T.encode([[T.IDENTIFIER, B(Buffer.from('DEVICE'))], [T.PUBLIC_KEY, B(nc.randomBytes(32))], [T.INFO, info]]))], [T.STATE, byte(6)]]);
    return new Promise(ok => s.once('close', ok));
  }
}

module.exports = { FakeIphone, Reader, UDID };

if (require.main === module) {
  const phone = new FakeIphone({ version: process.argv[3] || '26.1', apps: [{ CFBundleIdentifier: 'com.example.SideStore', CFBundleDisplayName: 'SideStore', CFBundleShortVersionString: '0.6.2' }] });
  phone.listen(process.argv[2]).then(() => console.log('an iPhone with iOS ' + phone.version + ' at ' + process.argv[2]));
}
