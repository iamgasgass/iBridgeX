'use strict';
// The iPhone iBridgeX itself runs on, for the tests: Settings, which finds a
// computer by its mDNS announcement and pairs with it by a code; the pairing
// service, that opens the tunnel; the tunnel's far end, with TLS-PSK from
// OpenSSL, a TCP of its own over IPv6, RSD and the same services a cable's
// iPhone has. Reached at 127.0.0.1 in place of 10.7.0.1.

const net = require('node:net'), tls = require('node:tls'), dgram = require('node:dgram'), nc = require('node:crypto'), { Duplex } = require('node:stream');
const { FakeIphone, Reader, UDID } = require('./fake-iphone');

const CLIENT = 'fd3c:1111:2222::2', SERVER = 'fd3c:1111:2222::1', RSD = 58783;
const chacha = (key, nonce, data, open) => {
  const c = nc[open ? 'createDecipheriv' : 'createCipheriv']('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  if (open) { c.setAuthTag(data.subarray(-16)); return Buffer.concat([c.update(data.subarray(0, -16)), c.final()]); }
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
};
const hkdf = (key, salt, info) => Buffer.from(nc.hkdfSync('sha512', key, Buffer.from(salt), Buffer.from(info), 32));
const v6 = text => { const [a, b] = text.split('::').map(p => p.split(':').filter(Boolean)); return Buffer.from([...a, ...Array(8 - a.length - b.length).fill('0'), ...b].map(x => x.padStart(4, '0')).join(''), 'hex'); };
const sum = b => { let s = 0; for (let i = 0; i < b.length; i += 2) s += b[i] << 8 | (b[i + 1] || 0); while (s >> 16) s = (s & 0xffff) + (s >> 16); return ~s & 0xffff; };

/** The iPhone's TCP: it only takes connections, on a link that loses nothing. */
class FarTcp {
  constructor(send, serve) { this.send = send; this.serve = serve; this.conns = new Map(); this.here = v6(SERVER); this.there = v6(CLIENT); }
  segment(c, flags, data = Buffer.alloc(0), options = Buffer.alloc(0)) {
    const t = Buffer.alloc(20 + options.length + data.length), pseudo = Buffer.alloc(8), ip = Buffer.alloc(8);
    t.writeUInt16BE(c.port, 0); t.writeUInt16BE(c.from, 2); t.writeUInt32BE(c.next, 4); t.writeUInt32BE(c.want, 8);
    t[12] = (20 + options.length) / 4 << 4; t[13] = flags; t.writeUInt16BE(65535, 14); options.copy(t, 20); data.copy(t, 20 + options.length);
    pseudo.writeUInt32BE(t.length, 0); pseudo.writeUInt32BE(6, 4);
    t.writeUInt16BE(sum(Buffer.concat([this.here, this.there, pseudo, t])), 16);
    ip.writeUInt32BE(0x60000000, 0); ip.writeUInt16BE(t.length, 4); ip[6] = 6; ip[7] = 64;
    this.send(Buffer.concat([ip, this.here, this.there, t]));
    c.next = (c.next + data.length + (flags & 3 ? 1 : 0)) >>> 0;
  }
  pump(c) {
    while (c.queue.length) {
      const room = 65535 - ((c.next - c.acked) >>> 0);
      if (room <= 0) return;
      const [data, done] = c.queue[0], part = data.subarray(0, Math.min(room, 8000));
      this.segment(c, 0x18, part);
      if (part.length === data.length) { c.queue.shift(); done(); } else c.queue[0][0] = data.subarray(part.length);
    }
    if (c.ending && !c.finished) { c.finished = true; this.segment(c, 0x11); }
  }
  deliver(p) {
    if (p[0] >> 4 !== 6 || p[6] !== 6 || !p.subarray(8, 24).equals(this.there) || !p.subarray(24, 40).equals(this.here)) throw new Error('a packet not from the tunnel');
    const t = p.subarray(40), pseudo = Buffer.alloc(8), key = t.readUInt16BE(0) + ':' + t.readUInt16BE(2);
    pseudo.writeUInt32BE(t.length, 0); pseudo.writeUInt32BE(6, 4);
    if (sum(Buffer.concat([this.there, this.here, pseudo, t]))) throw new Error('bad TCP checksum');
    const seq = t.readUInt32BE(4), ack = t.readUInt32BE(8), flags = t[13], data = t.subarray((t[12] >> 4) * 4);
    let c = this.conns.get(key);
    if (flags & 2) {
      c = { from: t.readUInt16BE(0), port: t.readUInt16BE(2), next: nc.randomInt(2 ** 32 - 1), want: (seq + 1) >>> 0, queue: [] };
      if (!this.serve.has(c.port)) return this.segment(c, 0x14);
      c.acked = (c.next + 1) >>> 0;
      this.conns.set(key, c);
      return this.segment(c, 0x12, undefined, Buffer.from([2, 4, 0x1f, 0x40, 1, 3, 3, 0]));
    }
    if (!c) return undefined;
    if (flags & 4) { this.conns.delete(key); if (c.stream) c.stream.destroy(); return undefined; }
    if (flags & 16) c.acked = ack;
    if (!c.stream) {
      c.stream = new Duplex({ read() {}, write: (d, e, done) => { c.queue.push([Buffer.from(d), done]); this.pump(c); }, final: done => { done(); }, destroy: (e, done) => { c.ending = true; this.pump(c); done(e); } });
      c.stream.on('error', () => {});
      this.serve.get(c.port)(c.stream, new Reader(c.stream));
    }
    if (data.length) {
      if (seq !== c.want) throw new Error('out of order');
      c.want = (c.want + data.length) >>> 0;
      c.stream.push(Buffer.from(data));
    }
    if (flags & 1) { c.want = (c.want + 1) >>> 0; c.stream.push(null); }
    if (data.length || flags & 1) this.segment(c, 16);
    this.pump(c);
    return undefined;
  }
}

class FakePhone extends FakeIphone {
  /** `code()`: what the user reads and types in Settings. */
  constructor(options = {}) {
    super({ version: '27.0', pending: 0, ...options });
    this.code = options.code || (() => null); this.paired = 0; this.tunnels = 0; this.open = new Set(); this.settings = true;
  }
  /** `lockdownd`: whether it answers outside the tunnel too. */
  async listen(lockdownd = false) {
    this.sockets = new Set();
    const keep = s => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)).on('error', () => {}); return s; };
    const failed = s => e => { if (!/closed/.test(e.message)) this.failed = this.failed || e; s.destroy(); };
    this.server = net.createServer(s => { keep(s); this.remote(s, new Reader(s)).catch(failed(s)); });
    await new Promise(r => this.server.listen(0, '127.0.0.1', r));
    this.port = this.server.address().port;
    if (lockdownd) {
      this.lockdownServer = net.createServer(s => { keep(s); this.lockdownd(s, new Reader(s)).catch(failed(s)); });
      await new Promise((ok, no) => this.lockdownServer.listen(0, '127.0.0.1', ok).once('error', no));
      this.lockdownPort = this.lockdownServer.address().port;
    }
    // mDNSResponder: it hears announcements sent to this iPhone's own address.
    this.mdns = dgram.createSocket('udp4');
    this.mdns.on('message', (m, from) => { try { this.hear(m, from); } catch (e) { this.failed = this.failed || e; } });
    await new Promise(r => this.mdns.bind(0, '127.0.0.1', r));
    this.mdnsPort = this.mdns.address().port;
  }
  async close() {
    for (const s of this.sockets) s.destroy();
    this.mdns.close();
    for (const s of [this.server, this.lockdownServer]) if (s) await new Promise(r => s.close(r));
  }

  hear(m) {
    const { parse, SRV } = this.load('phone/mdns.js'), [flags, , records] = parse(this.view(m));
    if (!(flags & 0x8000)) return; // a question: Local Network's, or where the pairing service is
    const srv = records.find(r => r[2] === SRV && /\._remotepairing-pairable-host\._tcp\.local$/.test(r[1]));
    if (!srv) return;
    if (!srv[4]) { this.goodbyes = (this.goodbyes || 0) + 1; return; }
    this.heard = records;
    if (this.settings && !this.dialing) {
      this.dialing = true;
      this.pairWith(srv[5].readUInt16BE(4)).catch(e => { if (!/closed|wrong code/.test(e.message)) this.failed = this.failed || e; }).finally(() => { this.dialing = false; });
    }
  }

  /** Settings › Developer Mode › Pair with …: pair-setup as the one who types the code. */
  async pairWith(port) {
    const T = this.load('engine/pairing/tlv8.js'), srp = this.load('engine/srp.js'), opack = this.load('engine/pairing/opack.js'), B = b => this.view(b), byte = n => B(Buffer.from([n]));
    const s = net.connect(port, '127.0.0.1'), r = new Reader(s);
    this.sockets.add(s); s.on('close', () => this.sockets.delete(s));
    let seq = 0;
    const send = v => { const b = Buffer.from(JSON.stringify({ message: { plain: { _0: v } }, originatedBy: 'host', sequenceNumber: seq++ })), n = Buffer.alloc(2); n.writeUInt16BE(b.length); s.write(Buffer.concat([Buffer.from('RPPairing'), n, b])); };
    const get = async () => { const h = await r.read(11); return JSON.parse((await r.read(h.readUInt16BE(9))).toString()).message.plain._0; };
    const tlv = entries => send({ event: { _0: { pairingData: { _0: { data: T.encode(entries).toString('base64'), startNewSession: true, kind: 'setupManualPairing' } } } } });
    const getTlv = async () => T.decode(B(Buffer.from((await get()).event._0.pairingData._0.data, 'base64')));
    try {
      send({ request: { _0: { handshake: { _0: { wireProtocolVersion: 26, hostOptions: { attemptPairVerify: false } } } } } });
      this.hostSeen = (await get()).response._1.handshake._0;
      tlv([[T.STATE, byte(1)], [0, byte(0)]]);
      const m2 = await getTlv(), user = B(Buffer.from('Pair-Setup'));
      let code;
      while (!(code = await this.code())) await new Promise(ok => setTimeout(ok, 30));
      const client = new srp.Client(srp.PAIR_SETUP), session = client.process(user, m2[T.SALT], m2[T.PUBLIC_KEY], srp.xWithUser(srp.PAIR_SETUP, m2[T.SALT], user, B(Buffer.from(code))));
      tlv([[T.STATE, byte(3)], [T.PUBLIC_KEY, client.public()], [T.PROOF, session.clientProof]]);
      const m4 = await getTlv();
      if (m4[T.ERROR]) throw new Error('wrong code');
      if (!m4[T.PROOF].equals(session.serverProof)) throw new Error('bad SRP proof from the host');
      const key = hkdf(session.key, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info'), nonce = n => Buffer.from('\0\0\0\0' + n);
      const pair = nc.generateKeyPairSync('ed25519'), raw = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32), id = Buffer.from('11111111-2222-3333-4444-555555555555');
      const info = opack.encode({ altIRK: B(nc.randomBytes(16)), name: this.name, model: 'iPhone14,5', accountID: id.toString(), remotepairing_udid: UDID });
      const signature = nc.sign(null, Buffer.concat([hkdf(session.key, 'Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info'), id, raw]), pair.privateKey);
      tlv([[T.STATE, byte(5)], [T.ENCRYPTED_DATA, B(chacha(key, nonce('PS-Msg05'), T.encode([[T.IDENTIFIER, B(id)], [T.PUBLIC_KEY, B(raw)], [T.SIGNATURE, B(signature)], [T.INFO, info]])))]]);
      const host = T.decode(B(chacha(key, nonce('PS-Msg06'), Buffer.from((await getTlv())[T.ENCRYPTED_DATA]), true)));
      const signed = Buffer.concat([hkdf(session.key, 'Pair-Setup-Accessory-Sign-Salt', 'Pair-Setup-Accessory-Sign-Info'), host[T.IDENTIFIER], host[T.PUBLIC_KEY]]);
      const edKey = nc.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(host[T.PUBLIC_KEY]).toString('base64url') }, format: 'jwk' });
      if (!nc.verify(null, signed, edKey, Buffer.from(host[T.SIGNATURE]))) throw new Error('bad signature from the host');
      this.hostInfo = opack.decode(host[T.INFO]);
      this.hosts.set(host[T.IDENTIFIER].toString(), Buffer.from(host[T.PUBLIC_KEY]));
      this.paired++; this.settings = false;
    } finally { s.end(); }
  }

  /** After pair-verify: the encrypted request for a listener, then the listener. */
  async tunnel(s, r, shared) {
    const keys = ['ClientEncrypt-main', 'ServerEncrypt-main'].map(k => hkdf(shared, '', k));
    for (let n = 0; ; n++) {
      const h = await r.read(11), q = JSON.parse((await r.read(h.readUInt16BE(9))).toString()), nonce = Buffer.alloc(12);
      nonce.writeUInt32LE(n);
      const ask = JSON.parse(chacha(keys[0], nonce, Buffer.from(q.message.streamEncrypted._0, 'base64'), true).toString()).request._0.createListener;
      if (ask.transportProtocolType !== 'tcp' || !Buffer.from(ask.key, 'base64').equals(shared)) throw new Error('bad createListener');
      const server = tls.createServer({ pskCallback: () => shared, ciphers: 'PSK-AES256-CBC-SHA384', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, t => {
        this.tunnels++; this.open.add(t); this.sockets.add(t);
        t.on('close', () => { this.open.delete(t); this.sockets.delete(t); }).on('error', () => {});
        this.cdtunnel(t).catch(e => { if (!/closed/.test(e.message)) this.failed = this.failed || e; t.destroy(); });
      });
      server.on('tlsClientError', e => { this.failed = this.failed || e; });
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      server.unref();
      s.once('close', () => server.close());
      const b = Buffer.from(JSON.stringify({ message: { streamEncrypted: { _0: chacha(keys[1], nonce, Buffer.from(JSON.stringify({ response: { _1: { createListener: { port: server.address().port } } } }))).toString('base64') } }, originatedBy: 'device', sequenceNumber: 9 + n })), len = Buffer.alloc(2);
      len.writeUInt16BE(b.length);
      s.write(Buffer.concat([Buffer.from('RPPairing'), len, b]));
    }
  }
  /** What the tunnel gives: names in RSD, each on a port. */
  get serving() {
    return { 'com.apple.mobile.lockdown.remote.trusted': (s, r) => this.lockdownd(s, r, true), 'com.apple.mobile.installation_proxy.shim.remote': (s, r) => this.installer(s, r),
      'com.apple.mobile.house_arrest.shim.remote': (s, r) => this.houseArrest(s, r), 'com.apple.afc.shim.remote': (s, r) => this.afc(s, r),
      'com.apple.misagent.shim.remote': (s, r) => this.misagent(s, r), 'com.apple.amfi.lockdown.shim.remote': (s, r) => this.amfid(s, r) };
  }
  async cdtunnel(t) {
    const r = new Reader(t), h = await r.read(10), hello = JSON.parse((await r.read(h.readUInt16BE(8))).toString());
    if (h.toString('latin1', 0, 8) !== 'CDTunnel' || hello.type !== 'clientHandshakeRequest') throw new Error('bad CDTunnel');
    const answer = Buffer.from(JSON.stringify({ type: 'serverHandshakeResponse', clientParameters: { address: CLIENT, mtu: hello.mtu, netmask: 'ffff:ffff:ffff:ffff::' }, serverAddress: SERVER, serverRSDPort: RSD })), n = Buffer.alloc(2);
    n.writeUInt16BE(answer.length);
    t.write(Buffer.concat([Buffer.from('CDTunnel'), n, answer]));
    const serve = new Map([[RSD, (s, q) => this.rsd(s, q)]]);
    Object.values(this.serving).forEach((f, i) => serve.set(50001 + i, async (s, q) => {
      try {
        const hi = await this.get(q);
        if (hi.Request !== 'RSDCheckin' || hi.ProtocolVersion !== '2') throw new Error('no RSDCheckin');
        this.put(s, { Request: 'RSDCheckin' }); this.put(s, { Request: 'StartService' });
        await f(s, q);
      } catch (e) { if (!/closed/.test(e.message)) this.failed = this.failed || e; }
      s.destroy();
    }));
    const tcp = new FarTcp(p => { if (!t.destroyed) t.write(p); }, serve);
    for (;;) { const head = await r.read(40), rest = await r.read(head.readUInt16BE(4)); tcp.deliver(Buffer.concat([head, rest])); }
  }
  async rsd(s, r) {
    const { wrapper, decodePayload } = this.load('phone/xpc.js');
    const frame = (kind, flags, stream, body = Buffer.alloc(0)) => { const h = Buffer.alloc(9); h.writeUIntBE(body.length, 0, 3); h[3] = kind; h[4] = flags; h.writeUInt32BE(stream, 5); s.write(Buffer.concat([h, body])); };
    try {
      if ((await r.read(24)).toString('latin1') !== 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n') throw new Error('not HTTP/2');
      frame(4, 0, 0);
      for (let root = Buffer.alloc(0); ;) {
        const h = await r.read(9), body = await r.read(h.readUIntBE(0, 3));
        if (h[3] !== 0 || h.readUInt32BE(5) !== 1) continue;
        root = Buffer.concat([root, body]);
        while (root.length >= 24 && root.length >= 24 + Number(root.readBigUInt64LE(8))) {
          const n = Number(root.readBigUInt64LE(8)), v = n && decodePayload(this.view(root.subarray(24, 24 + n)));
          root = root.subarray(24 + n);
          if (!v || v.MessageType !== 'Handshake') continue;
          this.hostUuid = v.UUID.toString();
          const Services = Object.fromEntries(Object.keys(this.serving).map((name, i) => [name, { Port: String(50001 + i), Entitlement: 'x', Properties: { UsesRemoteXPC: false } }]));
          const out = Buffer.from(wrapper(0x101, { MessageType: 'Handshake', MessagingProtocolVersion: 7, Properties: { UniqueDeviceID: UDID, OSVersion: this.version, ProductType: 'iPhone14,5' }, Services }));
          for (let i = 0; i < out.length; i += 500) frame(0, 0, 1, out.subarray(i, i + 500));
        }
      }
    } catch (e) { if (!/closed/.test(e.message)) this.failed = this.failed || e; }
  }
}
module.exports = { FakePhone, UDID };
