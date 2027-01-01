'use strict';
// lockdownd over the cable: what the iPhone says of itself, pairing this Mac
// with it, and the services the engine opens (engine/device/services.js).

const crypto = require('../engine/crypto');
const plist = require('../engine/plist');
const { sleep, Lock, uuid4 } = require('../engine/util');
const { line: log } = require('../engine/log');
const certificates = require('./certificates');
const { Tls, publicKeyOf } = require('./tls');

const PORT = 62078;
const LABEL = 'iBridgeX';
const MESSAGES = {
  PasswordProtected: 'Unlock the iPhone, then try again.',
  UserDeniedPairing: 'The iPhone was told not to trust this computer. Try again and tap Trust.',
  PairingDialogResponsePending: 'The iPhone is still waiting for Trust.',
  PairingProhibitedOverThisConnection: 'The iPhone pairs only over a cable.',
  GetProhibited: 'The iPhone gives the key a lockdown record is made from only over a cable.',
  InvalidService: 'This iOS does not have the service it needs.',
};

class LockdownError extends Error {
  constructor(code) { super(MESSAGES[code] || 'The iPhone refused (' + code + ').'); this.code = code; }
}

/** One connection to lockdownd. */
class Lockdown {
  constructor(stream) { this.stream = stream; this.lock = new Lock(); }

  request(fields, seconds = 30) {
    return this.lock.run(async () => {
      const body = plist.dumpsXml(Object.assign({ Label: LABEL }, fields)), head = Buffer.alloc(4);
      head.writeUInt32BE(body.length, 0);
      await this.stream.writeAll(Buffer.concat([head, body]));
      return this.receive(seconds);
    });
  }
  async receive(seconds = 30) {
    const n = (await this.stream.readExact(4, seconds)).readUInt32BE(0);
    if (!n || n > 16 << 20) throw new Error('the iPhone answered with something else');
    const reply = plist.loads(await this.stream.readExact(n, seconds));
    if (reply.Error) throw new LockdownError(String(reply.Error));
    return reply;
  }
  async value(key, domain) {
    const fields = { Request: 'GetValue' };
    if (key) fields.Key = key;
    if (domain) fields.Domain = domain;
    return (await this.request(fields)).Value;
  }
  close() { this.stream.close(); }
}

/** Dotted version numbers compared: whether `version` is at least `least`. */
function atLeast(version, ...least) {
  const have = String(version).split('.').map(Number);
  for (let i = 0; i < least.length; i++) if ((have[i] || 0) !== least[i]) return (have[i] || 0) > least[i];
  return true;
}

const usable = r => plist.isDict(r) && ['HostID', 'SystemBUID'].every(k => typeof r[k] === 'string')
  && ['HostCertificate', 'HostPrivateKey', 'DeviceCertificate'].every(k => Buffer.isBuffer(r[k]));

/** A new record around the iPhone's key: what the iPhone is `shown`, and the private keys, which stay here. */
async function makeRecord(publicKey, wifi, buid) {
  if (!Buffer.isBuffer(publicKey)) throw new Error('The iPhone did not give its key.');
  const made = await certificates.forPairing(publicKey);
  return { shown: { DeviceCertificate: made.device, HostCertificate: made.host, HostID: uuid4().toUpperCase(), RootCertificate: made.host,
    SystemBUID: buid, WiFiMACAddress: String(wifi || '') }, secret: { HostPrivateKey: made.key, RootPrivateKey: made.key } };
}

/** Makes a lockdown record with lockdownd at the other end of `l`, as a
 *  computer does: keys and certificates of ours around the iPhone's own key,
 *  then its consent. `waiting('trust' | 'unlock')` while it's awaited. */
async function askToPair(l, buid, waiting = () => {}, cancelled = () => false) {
  const publicKey = await l.value('DevicePublicKey'), wifi = await l.value('WiFiAddress');
  const { shown, secret } = await makeRecord(publicKey, wifi, buid);
  const request = { Request: 'Pair', PairRecord: Object.assign({ DevicePublicKey: publicKey }, shown), ProtocolVersion: '2', PairingOptions: { ExtendedPairingErrors: true } };
  for (let told = false; ; await sleep(1000)) {
    if (cancelled()) throw new Error('Cancelled.');
    try {
      const { EscrowBag } = await l.request(request);
      return Object.assign(shown, secret, Buffer.isBuffer(EscrowBag) ? { EscrowBag } : {});
    } catch (e) {
      if (!(e instanceof LockdownError) || !['PairingDialogResponsePending', 'PasswordProtected'].includes(e.code)) throw e;
      if (told !== e.code) { told = e.code; waiting(e.code === 'PasswordProtected' ? 'unlock' : 'trust'); }
    }
  }
}

/** An iPhone on the cable. `open` once it is known; `pair` before any service. */
class Session {
  constructor(mux, device) { this.mux = mux; this.device = device; this.udid = device.udid; this.lockdown = null; this.record = null; }

  /** What anyone may read, paired or not. */
  async describe() {
    const l = new Lockdown(await this.mux.connect(this.device.id, PORT));
    try {
      const v = await l.value();
      Object.assign(this, { name: String(v.DeviceName || 'iPhone'), version: String(v.ProductVersion || ''), model: String(v.ProductType || '') });
    } finally { l.close(); }
    return this;
  }
  get needsRemotePairing() { return atLeast(this.version, 17, 4); }
  /** Whether lockdownd still answers apps on the iPhone itself, as it did before iOS 26.4. */
  get lockdownOverLoopback() { return !atLeast(this.version, 26, 4); }

  /** Starts a session with `record`; false when the iPhone doesn't know it. */
  async start(record) {
    const l = new Lockdown(await this.mux.connect(this.device.id, PORT));
    try {
      const reply = await l.request({ Request: 'StartSession', HostID: record.HostID, SystemBUID: record.SystemBUID });
      if (reply.EnableSessionSSL) l.stream = await this.secure(l.stream, record);
      this.lockdown = l;
      this.record = record;
      return true;
    } catch (e) {
      l.close();
      if (e instanceof LockdownError && ['InvalidHostID', 'InvalidPairRecord', 'MissingPairRecord', 'NotPaired'].includes(e.code)) return false;
      throw e;
    }
  }
  async secure(stream, record) {
    const tls = await Tls.connect(stream, { cert: certificates.fromPem(record.HostCertificate), key: crypto.rsaFromDer(certificates.fromPem(record.HostPrivateKey)) });
    // The cable is the assurance here, as for every client of lockdownd; a different key is still worth a line.
    if (!publicKeyOf(tls.peer).n.equals(publicKeyOf(certificates.fromPem(record.DeviceCertificate)).n)) log('lockdown: the iPhone shows another key than the one it paired with');
    return tls;
  }

  /** Uses this Mac's pairing if the iPhone takes it, else makes one: `waiting()` is called when it asks to Trust. */
  async pair(waiting = () => {}, cancelled = () => false) {
    if (this.lockdown) return this.record;
    const saved = await this.mux.readRecord(this.udid);
    if (usable(saved) && await this.start(saved)) return saved;
    log('lockdown: ' + (saved ? 'the iPhone does not take this Mac\'s pairing any more' : 'not paired with this Mac yet'));
    const record = await this.makeRecord(waiting, cancelled);
    try { await this.mux.saveRecord(this.device, record); } catch (e) { log('lockdown: macOS did not keep the pairing: ' + e.message); }
    if (!await this.start(record)) throw new Error('The iPhone paired, then did not take the pairing. Unplug it and try again.');
    return record;
  }
  async makeRecord(waiting, cancelled) {
    const l = new Lockdown(await this.mux.connect(this.device.id, PORT));
    try { return await askToPair(l, await this.mux.buid(), waiting, cancelled); } finally { l.close(); }
  }

  /** Lets apps on the iPhone reach lockdownd over its own network, as Finder's “Show this iPhone when on Wi-Fi” does. */
  async allowWifi() {
    await this.lockdown.request({ Request: 'SetValue', Domain: 'com.apple.mobile.wireless_lockdown', Key: 'EnableWifiDebugging', Value: true });
  }
  async developerMode() {
    try { return await this.lockdown.value('DeveloperModeStatus', 'com.apple.security.mac.amfi') === true; } catch (e) { return null; }
  }

  /** A connection to one of the iPhone's services. */
  async service(name) {
    if (!this.record) throw new Error('not paired');
    const ask = () => this.lockdown.request({ Request: 'StartService', Service: name });
    let reply;
    try { reply = await ask(); } catch (e) {
      if (e instanceof LockdownError) throw e;
      // lockdownd ends a session that was idle: one more, with the same pairing.
      this.lockdown.close();
      if (!await this.start(this.record)) throw new LockdownError('InvalidHostID');
      reply = await ask();
    }
    const stream = await this.mux.connect(this.device.id, Number(reply.Port));
    return reply.EnableServiceSSL ? this.secure(stream, this.record) : stream;
  }
  close() { if (this.lockdown) this.lockdown.close(); this.lockdown = null; }
}

module.exports = { PORT, Session, Lockdown, LockdownError, askToPair, makeRecord, atLeast, usable };
