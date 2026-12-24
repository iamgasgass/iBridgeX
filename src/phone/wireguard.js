'use strict';
// WireGuard's side of the loopback: iBridgeX answers the WireGuard app at
// 127.0.0.1:51820 and hands every IPv4 packet for 10.7.0.1 back to this
// iPhone with its source and destination addresses swapped, ports unchanged.
// So a connection to 10.7.0.1 reaches the iPhone's own services from outside,
// as a computer's would. From siboot X's device/wireguard.js; the Companion
// holds the UDP socket.
//
// The tunnel is SideStore's own (Address 10.7.0.10/24, AllowedIPs
// 10.7.0.1/32, Endpoint 127.0.0.1:51820), with em_proxy's keys, so the one a
// SideStore, siboot X or iLoader X user has already works too.
//
// The protocol is the WireGuard paper's (Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s,
// no preshared key). iBridgeX answers handshakes as the responder. It also
// starts one itself when a packet comes for keys it doesn't know (iBridgeX ran
// again while WireGuard kept its session): the WireGuard app would otherwise
// wait 15 seconds before shaking hands again. Swapping two addresses changes
// neither the IPv4 checksum nor TCP's or UDP's, so a packet goes back as it
// came.

const crypto = require('../engine/crypto');
const { blake2s, hmac } = require('./blake2s');
const { line: log } = require('../engine/log');

// em_proxy's keys (SideStore/em_proxy, keys/): iBridgeX is the server, the
// WireGuard app the client. Public on purpose: the tunnel only ever carries
// this device's own packets, from and to 127.0.0.1.
const SERVER_PRIVATE = Buffer.from('UI+sCDEketXDq6vOAidLe0mYiHogMh1TA2zg3CqlxEA=', 'base64');
const CLIENT_PUBLIC = Buffer.from('ow01dGyrgRSrjln9bGb6fx0FwY5XKSVMTaoKQ2GDSkM=', 'base64');
// What the WireGuard app imports. The keys are SideStore.conf's.
const CONFIG = `[Interface]
PrivateKey = AIIeeUDvk3NeAFJ9BWCQvPJize/9WZibMnGJ/0rt5k4=
Address = 10.7.0.10/24

[Peer]
PublicKey = kHDoekeYhBvfW9a9UQ+UCmpbG423eejTjcjW+DT+JF0=
AllowedIPs = 10.7.0.1/32
Endpoint = 127.0.0.1:51820
`;

const CONSTRUCTION = Buffer.from('Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s');
const IDENTIFIER = Buffer.from('WireGuard v1 zx2c4 Jason@zx2c4.com');
const LABEL_MAC1 = Buffer.from('mac1----');
const PSK = Buffer.alloc(32);
const INITIATION = 1, RESPONSE = 2, DATA = 4;
const TAI64_BASE = 0x400000000000000An;

const SESSION_LIFE = 300 * 1000;   // ms: the WireGuard app makes new keys every 2 minutes
const SESSIONS_KEPT = 16;
const INITIATE_EVERY = 2000;       // ms between handshakes iBridgeX starts itself
const RETRY = 3000;                // ms between tries while another app holds the port

const hash = (...parts) => blake2s(Buffer.concat(parts));
const mac = (key, data) => blake2s(data, { key, outlen: 16 });

function kdf(key, data, n) {
  const t0 = hmac(key, data);
  const out = [];
  let last = Buffer.alloc(0);
  for (let i = 1; i <= n; i++) {
    last = hmac(t0, Buffer.concat([last, Buffer.from([i])]));
    out.push(last);
  }
  return out;
}

function nonce(counter) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64LE(BigInt(counter), 4);
  return n;
}

const seal = (key, plain, ad) => crypto.chachaSeal(key, nonce(0), plain, ad);
const open = (key, sealed, ad) => crypto.chachaOpen(key, nonce(0), sealed, ad);

/** TAI64N of `now` (ms since the epoch). */
function tai64n(now = Date.now()) {
  const secs = Math.floor(now / 1000);
  const b = Buffer.alloc(12);
  b.writeBigUInt64BE(TAI64_BASE + BigInt(secs), 0);
  b.writeUInt32BE(Math.floor((now - secs * 1000) * 1e6) >>> 0, 8);
  return b;
}

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

const C0 = hash(CONSTRUCTION);
const H0 = hash(C0, IDENTIFIER);

/** One set of transport keys, under the index iBridgeX gave it. */
class Session {
  constructor(peer, sendKey, recvKey) {
    this.peer = peer;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.counter = 0;
    this.created = Date.now();
  }

  /** A transport message for `plain` (an empty Buffer is a keepalive). */
  seal(plain) {
    const n = this.counter++;
    const head = Buffer.alloc(16);
    head[0] = DATA;
    this.peer.copy(head, 4);
    head.writeBigUInt64LE(BigInt(n), 8);
    return Buffer.concat([head, crypto.chachaSeal(this.sendKey, nonce(n), plain)]);
  }

  open(m) {
    return crypto.chachaOpen(this.recvKey, Buffer.concat([Buffer.alloc(4), m.subarray(8, 16)]), m.subarray(16));
  }
}

/** The WireGuard server. `open()` asks the Companion for the port: it resolves
 *  to {send(port, data), onpacket, onclose, close()} or throws why not. */
class Reflector {
  constructor(open, changed = () => {}, { privateKey = SERVER_PRIVATE, peer = CLIENT_PUBLIC } = {}) {
    this.open = open;
    this.changed = changed;
    [this.static, this.staticPublic] = crypto.x25519Private(privateKey);
    this.peer = peer;
    this.staticDh = crypto.x25519Shared(this.static, peer);
    this.mac1In = hash(LABEL_MAC1, this.staticPublic);     // on what comes to iBridgeX
    this.mac1Out = hash(LABEL_MAC1, peer);                 // on what iBridgeX sends
    this.hAsResponder = hash(H0, this.staticPublic);
    this.hAsInitiator = hash(H0, peer);
    this.sessions = new Map();     // index (hex) -> Session
    this.pending = null;           // iBridgeX's own handshake: {index, ck, h, ephemeral, sent}
    this.lastTimestamp = Buffer.alloc(0);
    this.socket = null;
    this.error = null;             // why the port isn't iBridgeX's
    this.reflected = 0;
    this.stopped = false;
  }

  /** Holds the port, and takes it again whenever it's lost (iOS takes a suspended app's sockets). */
  async run() {
    while (!this.stopped) {
      let lost;
      const over = new Promise(resolve => { lost = resolve; });
      try {
        const s = await this.open();
        s.onpacket = (port, data) => { try { this.handle(data, port); } catch (e) { log('wireguard: ' + e.message); } };
        s.onclose = lost;
        this.socket = s;
        this.say(null);
        await over;
        this.socket = null;
      } catch (e) { this.say(e.message); }
      if (!this.stopped) await new Promise(r => setTimeout(r, this.error ? RETRY : 200));
    }
  }
  say(error) { if (error !== this.error) { this.error = error; if (error) log('wireguard: ' + error); this.changed(error); } }
  stop() { this.stopped = true; if (this.socket) this.socket.close(); }
  send(data, port) { if (this.socket) this.socket.send(port, data); }

  // ------------------------------------------------------------ messages

  handle(data, from) {
    if (data.length < 4 || data[1] || data[2] || data[3]) return;
    const kind = data[0];
    if (kind === DATA) this.onData(data, from);
    else if (kind === INITIATION && data.length === 148) this.onInitiation(data, from);
    else if (kind === RESPONSE && data.length === 92) this.onResponse(data, from);
    // A cookie reply (the app under load) is passed over: iBridgeX's next try comes soon enough.
  }

  newIndex() {
    for (;;) {
      const i = crypto.randomBytes(4);
      if (!this.sessions.has(i.toString('hex')) && !(this.pending && this.pending.index.equals(i))) return i;
    }
  }

  keep(index, session) {
    const now = Date.now();
    for (const [k, v] of this.sessions) if (now - v.created > SESSION_LIFE) this.sessions.delete(k);
    while (this.sessions.size >= SESSIONS_KEPT) {
      let oldest = null;
      for (const [k, v] of this.sessions) if (!oldest || v.created < this.sessions.get(oldest).created) oldest = k;
      this.sessions.delete(oldest);
    }
    this.sessions.set(index.toString('hex'), session);
  }

  /** The WireGuard app's handshake: answered, and the keys kept. */
  onInitiation(m, from) {
    if (!same(mac(this.mac1In, m.subarray(0, 116)), m.subarray(116, 132))) return;
    const sender = Buffer.from(m.subarray(4, 8)), eI = m.subarray(8, 40);
    let ck = kdf(C0, eI, 1)[0];
    let h = hash(this.hAsResponder, eI);
    let k;
    [ck, k] = kdf(ck, crypto.x25519Shared(this.static, eI), 2);
    let sI;
    try { sI = open(k, m.subarray(40, 88), h); } catch (e) { return; }
    if (!same(sI, this.peer)) return;
    h = hash(h, m.subarray(40, 88));
    [ck, k] = kdf(ck, this.staticDh, 2);
    let stamp;
    try { stamp = open(k, m.subarray(88, 116), h); } catch (e) { return; }
    h = hash(h, m.subarray(88, 116));
    if (Buffer.compare(stamp, this.lastTimestamp) <= 0) return;     // replayed
    this.lastTimestamp = stamp;

    const [ephemeral, eR] = crypto.x25519Pair();
    ck = kdf(ck, eR, 1)[0];
    h = hash(h, eR);
    ck = kdf(ck, crypto.x25519Shared(ephemeral, eI), 1)[0];
    ck = kdf(ck, crypto.x25519Shared(ephemeral, sI), 1)[0];
    let tau;
    [ck, tau, k] = kdf(ck, PSK, 3);
    h = hash(h, tau);
    const empty = seal(k, Buffer.alloc(0), h);
    const index = this.newIndex();
    let msg = Buffer.concat([Buffer.from([RESPONSE, 0, 0, 0]), index, sender, eR, empty]);
    msg = Buffer.concat([msg, mac(this.mac1Out, msg), Buffer.alloc(16)]);
    const [tRecv, tSend] = kdf(ck, Buffer.alloc(0), 2);
    this.keep(index, new Session(sender, tSend, tRecv));
    this.send(msg, from);
  }

  /** iBridgeX's own handshake, for a packet under keys it doesn't know. */
  initiate(to) {
    const now = Date.now();
    if (this.pending && now - this.pending.sent < INITIATE_EVERY) return;
    const [ephemeral, eI] = crypto.x25519Pair();
    let ck = kdf(C0, eI, 1)[0];
    let h = hash(this.hAsInitiator, eI);
    let k;
    [ck, k] = kdf(ck, crypto.x25519Shared(ephemeral, this.peer), 2);
    const sealedStatic = seal(k, this.staticPublic, h);
    h = hash(h, sealedStatic);
    [ck, k] = kdf(ck, this.staticDh, 2);
    const stamp = seal(k, tai64n(), h);
    h = hash(h, stamp);
    const index = this.newIndex();
    let msg = Buffer.concat([Buffer.from([INITIATION, 0, 0, 0]), index, eI, sealedStatic, stamp]);
    msg = Buffer.concat([msg, mac(this.mac1Out, msg), Buffer.alloc(16)]);
    this.pending = { index, ck, h, ephemeral, sent: now };
    log("wireguard: a packet under keys iBridgeX doesn't have; shaking hands again");
    this.send(msg, to);
  }

  /** The answer to iBridgeX's own handshake: a keepalive confirms the keys. */
  onResponse(m, from) {
    const p = this.pending;
    if (!p || !m.subarray(8, 12).equals(p.index) || !same(mac(this.mac1In, m.subarray(0, 60)), m.subarray(60, 76))) return;
    const eR = m.subarray(12, 44);
    let ck = kdf(p.ck, eR, 1)[0];
    let h = hash(p.h, eR);
    ck = kdf(ck, crypto.x25519Shared(p.ephemeral, eR), 1)[0];
    ck = kdf(ck, crypto.x25519Shared(this.static, eR), 1)[0];
    let tau, k;
    [ck, tau, k] = kdf(ck, PSK, 3);
    h = hash(h, tau);
    try { open(k, m.subarray(44, 60), h); } catch (e) { return; }
    this.pending = null;
    const [tSend, tRecv] = kdf(ck, Buffer.alloc(0), 2);
    const session = new Session(Buffer.from(m.subarray(4, 8)), tSend, tRecv);
    this.keep(p.index, session);
    this.send(session.seal(Buffer.alloc(0)), from);
  }

  onData(m, from) {
    if (m.length < 32) return;
    const session = this.sessions.get(m.subarray(4, 8).toString('hex'));
    if (!session) { this.initiate(from); return; }
    let plain;
    try { plain = session.open(m); } catch (e) { return; }
    if (plain.length < 20 || plain[0] >> 4 !== 4) return;        // a keepalive, or not IPv4
    const p = Buffer.from(plain);
    plain.copy(p, 12, 16, 20);
    plain.copy(p, 16, 12, 16);
    this.reflected++;
    this.send(session.seal(p), from);
  }
}

module.exports = { SERVER_PRIVATE, CLIENT_PUBLIC, CONFIG, C0, H0, Reflector, Session, kdf, tai64n };
