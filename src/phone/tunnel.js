'use strict';
// The tunnel a computer opens to an iPhone it is paired with: pair-verify with
// remotepairingd, a TLS-PSK listener, the CDTunnel in it, our TCP on that, and
// the list of services the iPhone gives there (RSD). Here both ends are the
// same iPhone, through the loopback. From siboot X's device/session.js.

const crypto = require('../engine/crypto');
const mdns = require('./mdns');
const psk = require('./psk');
const xpc = require('./xpc');
const { Stack } = require('./tcp');
const { RemotePairing } = require('../cable/remote');
const { uuid4 } = require('../engine/util');
const { line: log } = require('../engine/log');
const state = require('../engine/state');

const PAIRING_PORT = 49152, SERVICE = '_remotepairing._tcp.local', KEPT_PORT = 'device-port';

class NotPaired extends Error { constructor() { super('This iPhone no longer accepts this pairing.'); } }

/** The host's UUID in every RemoteXPC handshake: the same at each start. */
function hostUuid() {
  let id = state.readText('host-uuid', '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) state.writePrivate(state.path('host-uuid'), id = uuid4());
  return Buffer.from(id.replace(/-/g, ''), 'hex');
}

/** A RemotePairing conversation at `port`, its handshake done; null when something else, or nothing, is there. */
async function knock(companion, port) {
  let stream;
  try { stream = await companion.connect(port); } catch (e) { if (e.gone || e.code === 'silent') throw e; return null; }
  const rp = new RemotePairing(stream, 'iBridgeX');
  try { await rp.handshake(5); return rp; } catch (e) { stream.close(); return null; }
}

/** The ports this iPhone's own mDNS gives for its pairing service. */
async function advertised(companion) {
  const ask = async (owner, kind) => {
    const q = Buffer.alloc(4), out = [];
    q.writeUInt16BE(kind, 0); q.writeUInt16BE(1, 2);
    for (const p of await companion.mdns(Buffer.concat([mdns.header(0, 0, 0, 1), mdns.name(owner), q]))) { try { out.push(...mdns.parse(p)[2]); } catch (e) { /* not DNS */ } }
    return out;
  };
  const ports = new Set(), names = new Set();
  const read = records => {
    for (const [, owner, kind, , , rdata, target] of records) {
      if (kind === mdns.PTR && owner.toLowerCase() === SERVICE && target) names.add(target);
      if (kind === mdns.SRV && owner.toLowerCase().endsWith('.' + SERVICE) && rdata.length >= 6) ports.add(rdata.readUInt16BE(4));
    }
  };
  try {
    read(await ask(SERVICE, mdns.PTR));
    if (!ports.size) for (const n of names) read(await ask(n, mdns.SRV));
  } catch (e) { if (e.gone) throw e; log('tunnel: mDNS: ' + e.message); }
  return [...ports].filter(Boolean);
}

/** The pairing service wherever it is: where it was, its usual port, what mDNS says, then every dynamic port. */
async function find(companion, progress) {
  const kept = parseInt(state.readText(KEPT_PORT, ''), 10), tried = new Set();
  const attempt = async port => {
    if (!(port > 0 && port < 65536) || tried.has(port)) return null;
    tried.add(port);
    const rp = await knock(companion, port);
    if (rp && port !== kept) state.writePrivate(state.path(KEPT_PORT), String(port));
    if (rp) log('tunnel: the pairing service answers on port ' + port);
    return rp;
  };
  let rp = await attempt(kept) || await attempt(PAIRING_PORT);
  if (rp) return rp;
  for (const port of await advertised(companion)) if ((rp = await attempt(port))) return rp;
  log('tunnel: looking through the dynamic ports');
  for (let from = PAIRING_PORT; from < 65536;) {
    progress(Math.floor((from - PAIRING_PORT) * 100 / (65536 - PAIRING_PORT)));
    const { open, next } = await companion.ports(from);
    for (const port of open) if (port !== 62078 && (rp = await attempt(port))) return rp;
    from = next;
  }
  throw new Error('This iPhone\'s pairing service doesn\'t answer. Restart the iPhone, then try again.');
}

class Tunnel {
  static async open(companion, host, progress = () => {}) {
    const t = new Tunnel();
    t.closed = false;
    try {
      t.control = await find(companion, progress);
      if (!await t.control.verify(host)) throw new NotPaired();
      const secret = t.control.secret;
      const answer = await t.control.encrypted({ request: { _0: { createListener: { key: secret.toString('base64'), transportProtocolType: 'tcp' } } } });
      const port = Number(answer.createListener && answer.createListener.port);
      if (!(port > 0 && port < 65536)) throw new Error('The iPhone gave no port for the tunnel.');
      t.stream = await companion.connect(port);
      const [reader, writer] = await psk.connect(t.stream, secret);
      await t.start(reader, writer);
      const rsd = await t.stack.connect(t.rsdPort);
      try { [t.services, t.properties] = await xpc.rsdHandshake(rsd, hostUuid()); } finally { rsd.close(); }
      log(`tunnel: open; the iPhone lists ${Object.keys(t.services).length} services`);
      return t;
    } catch (e) { t.close(); throw e; }
  }

  /** The CDTunnel's handshake, then our TCP on the packets it carries. */
  async start(reader, writer) {
    const request = Buffer.from('{"mtu":16000,"type":"clientHandshakeRequest"}'), n = Buffer.alloc(2);
    n.writeUInt16BE(request.length, 0);
    await writer.write(Buffer.concat([Buffer.from('CDTunnel'), n, request]));
    let got = Buffer.alloc(0);
    while (got.length < 10 || got.length < 10 + got.readUInt16BE(8)) {
      got = Buffer.concat([got, await reader.read(30)]);
      if (got.length >= 8 && got.toString('latin1', 0, 8) !== 'CDTunnel') throw new Error('The iPhone answered with something other than a tunnel.');
    }
    const end = 10 + got.readUInt16BE(8), info = JSON.parse(got.subarray(10, end).toString()), ours = info.clientParameters || {};
    const address = v => mdns.ipv6Bytes(String(v).split('/')[0]);
    this.rsdPort = Number(info.serverRSDPort);
    this.writer = writer; this.outgoing = []; this.writing = false;
    this.stack = new Stack(address(ours.address), address(info.serverAddress), Number(ours.mtu) || 1280, p => {
      if (this.closed) return;
      this.outgoing.push(p);
      if (!this.writing) this.flush();
    });
    this.read(reader, got.subarray(end));
  }
  /** What the stack sends while a write is on its way goes with the next, up to 256 KiB. */
  async flush() {
    this.writing = true;
    try {
      while (this.outgoing.length && !this.closed) {
        const batch = [];
        for (let size = 0; this.outgoing.length && size < 1 << 18;) { const p = this.outgoing.shift(); batch.push(p); size += p.length; }
        await this.writer.write(Buffer.concat(batch));
      }
    } catch (e) { this.outgoing = []; } finally { this.writing = false; }
  }
  async read(reader, rest) {
    try {
      for (;;) {
        let at = 0;
        while (rest.length - at >= 40) {
          const end = at + 40 + rest.readUInt16BE(at + 4);
          if (rest.length < end) break;
          this.stack.deliver(rest.subarray(at, end));
          at = end;
        }
        rest = Buffer.concat([rest.subarray(at), await reader.read(Infinity)]);
      }
    } catch (e) {
      if (!this.closed) log('tunnel: closed: ' + e.message);
      this.close();
    }
  }

  /** A connection to the first of `names` the iPhone has. */
  connect(names) {
    const name = names.find(n => this.services[n] !== undefined);
    if (!name) throw Object.assign(new Error('This iOS does not have the service it needs.'), { missing: names[0] });
    return this.stack.connect(this.services[name]);
  }
  close() {
    this.closed = true;
    if (this.stack) this.stack.linkDown('the tunnel closed');
    if (this.stream) this.stream.close();
    if (this.control) this.control.stream.close();
  }
}

module.exports = { Tunnel, NotPaired, PAIRING_PORT, KEPT_PORT };
