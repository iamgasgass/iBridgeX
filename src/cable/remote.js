'use strict';
// Remote pairing, which iOS 17.4 and later ask of apps that work on the
// iPhone itself, made over the cable through lockdownd: no code to type, only
// the iPhone's consent. Message shapes from jkcoxson/idevice (MIT), the keys
// and formats from siboot X.

const crypto = require('../engine/crypto');
const opack = require('../engine/pairing/opack');
const srp = require('../engine/srp');
const tlv8 = require('../engine/pairing/tlv8');
const { HostIdentity, Peer } = require('../engine/pairing/identity');

const SERVICE = 'com.apple.dt.remotepairingdeviced.lockdown';
const MAGIC = Buffer.from('RPPairing');
const WIRE_VERSION = 19;
// What the iPhone takes for a code when the cable vouches for the Mac.
const CODE = Buffer.from('000000');
const USER = Buffer.from('Pair-Setup');

class RemoteError extends Error {}

const at = (value, ...path) => path.reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), value);
const text = s => Buffer.from(s, 'latin1');

class RemotePairing {
  constructor(stream, name) { this.stream = stream; this.name = name; this.sequence = this.requests = 0; this.secret = null; }

  send(value) { return this.sendMessage({ plain: { _0: value } }); }
  async sendMessage(message) {
    const body = Buffer.from(JSON.stringify({ message, originatedBy: 'host', sequenceNumber: this.sequence++ }));
    const size = Buffer.alloc(2);
    size.writeUInt16BE(body.length, 0);
    await this.stream.writeAll(Buffer.concat([MAGIC, size, body]));
  }
  async message(seconds = 30) {
    const head = await this.stream.readExact(11, seconds);
    if (!head.subarray(0, 9).equals(MAGIC)) throw new RemoteError('the iPhone did not answer as remote pairing does');
    return at(JSON.parse((await this.stream.readExact(head.readUInt16BE(9), seconds)).toString()), 'message') || {};
  }
  async receive(seconds) { return at(await this.message(seconds), 'plain', '_0') || {}; }
  sendTlv(kind, entries, first) {
    const pairing = { data: tlv8.encode(entries).toString('base64'), kind, startNewSession: first };
    if (kind === 'setupManualPairing') pairing.sendingHost = this.name;
    return this.send({ event: { _0: { pairingData: { _0: pairing } } } });
  }
  async receiveTlv(state, consent = () => {}) {
    for (let seconds = 30; ;) {
      const event = at(await this.receive(seconds), 'event', '_0') || {};
      if (event.pairingRejectedWithError) {
        const why = at(event.pairingRejectedWithError, 'wrappedError', 'userInfo', 'NSLocalizedDescription');
        throw new RemoteError(typeof why === 'string' && why ? why : 'the iPhone refused the pairing');
      }
      if (event.awaitingUserConsent) { consent(); seconds = 300; continue; }
      const data = at(event, 'pairingData', '_0', 'data');
      if (typeof data !== 'string') throw new RemoteError('the iPhone answered out of order');
      const tlv = tlv8.decode(Buffer.from(data, 'base64'));
      if (tlv[tlv8.ERROR] !== undefined) throw Object.assign(new RemoteError('the iPhone refused the pairing (error ' + tlv[tlv8.ERROR].toString('hex') + ')'), { refused: true });
      if (tlv[tlv8.STATE] && tlv[tlv8.STATE][0] !== state) throw new RemoteError('the iPhone answered out of order');
      return tlv;
    }
  }

  async handshake(seconds = 30) {
    await this.send({ request: { _0: { handshake: { _0: { hostOptions: { attemptPairVerify: true }, wireProtocolVersion: WIRE_VERSION } } } } });
    if (!at(await this.receive(seconds), 'response', '_1', 'handshake')) throw new RemoteError('the iPhone did not answer the handshake');
  }

  /** Whether the iPhone still knows `host`. */
  async verify(host) {
    const [priv, pub] = crypto.x25519Pair();
    try {
      await this.sendTlv('verifyManualPairing', [[tlv8.STATE, Buffer.from([1])], [tlv8.PUBLIC_KEY, pub]], true);
      const device = (await this.receiveTlv(2))[tlv8.PUBLIC_KEY];
      if (!device || device.length !== 32) throw new RemoteError('the iPhone sent no key');
      this.secret = crypto.x25519Shared(priv, device);
      const key = crypto.hkdfSha512(this.secret, text('Pair-Verify-Encrypt-Salt'), text('Pair-Verify-Encrypt-Info'));
      const id = Buffer.from(host.identifier);
      const inner = tlv8.encode([[tlv8.IDENTIFIER, id], [tlv8.SIGNATURE, host.sign(Buffer.concat([pub, id, device]))]]);
      await this.sendTlv('verifyManualPairing', [[tlv8.STATE, Buffer.from([3])],
        [tlv8.ENCRYPTED_DATA, crypto.chachaSeal(key, text('\0\0\0\0PV-Msg03'), inner)]], false);
      await this.receiveTlv(4);
      return true;
    } catch (e) {
      if (!e.refused) throw e;
      await this.send({ event: { _0: { pairVerifyFailed: {} } } });
      return false;
    }
  }

  /** A request in the channel pair-verify opened: the iPhone's answer. */
  async encrypted(request) {
    // HKDF without a salt: zeros, as many as the hash's bytes.
    const key = which => crypto.hkdfSha512(this.secret, Buffer.alloc(64), text(which)), nonce = Buffer.alloc(12);
    nonce.writeUInt32LE(this.requests++, 0);
    await this.sendMessage({ streamEncrypted: { _0: crypto.chachaSeal(key('ClientEncrypt-main'), nonce, Buffer.from(JSON.stringify(request))).toString('base64') } });
    const sealed = at(await this.message(), 'streamEncrypted', '_0');
    if (typeof sealed !== 'string') throw new RemoteError('the iPhone answered out of order');
    const answer = at(JSON.parse(crypto.chachaOpen(key('ServerEncrypt-main'), nonce, Buffer.from(sealed, 'base64')).toString()), 'response', '_1');
    if (!answer) throw new RemoteError('the iPhone refused the request');
    return answer;
  }

  /** Pairs `host` with the iPhone: resolves to the iPhone as it names itself. */
  async setup(host, consent) {
    const KIND = 'setupManualPairing';
    await this.sendTlv(KIND, [[tlv8.METHOD, Buffer.from([0])], [tlv8.STATE, Buffer.from([1])]], true);
    const m2 = await this.receiveTlv(2, consent), salt = m2[tlv8.SALT], theirs = m2[tlv8.PUBLIC_KEY];
    if (!salt || !theirs) throw new RemoteError('the iPhone sent no key');
    const client = new srp.Client(srp.PAIR_SETUP);
    const s = client.process(USER, salt, theirs, srp.xWithUser(srp.PAIR_SETUP, salt, USER, CODE));
    await this.sendTlv(KIND, [[tlv8.STATE, Buffer.from([3])], [tlv8.PUBLIC_KEY, client.public()], [tlv8.PROOF, s.clientProof]], false);
    const m4 = await this.receiveTlv(4);
    if (!m4[tlv8.PROOF] || !srp.same(m4[tlv8.PROOF], s.serverProof)) throw new RemoteError("the iPhone's proof does not match");

    const key = crypto.hkdfSha512(s.key, text('Pair-Setup-Encrypt-Salt'), text('Pair-Setup-Encrypt-Info'));
    const x = crypto.hkdfSha512(s.key, text('Pair-Setup-Controller-Sign-Salt'), text('Pair-Setup-Controller-Sign-Info'));
    const id = Buffer.from(host.identifier), pub = host.publicKey();
    const info = opack.encode({ altIRK: host.altIrk, btAddr: '11:22:33:44:55:66', mac: Buffer.from('112233445566', 'hex'),
      remotepairing_serial_number: 'AAAAAAAAAAAA', accountID: host.identifier, model: 'computer-model', name: this.name });
    const inner = tlv8.encode([[tlv8.IDENTIFIER, id], [tlv8.PUBLIC_KEY, pub], [tlv8.SIGNATURE, host.sign(Buffer.concat([x, id, pub]))], [tlv8.INFO, info]]);
    await this.sendTlv(KIND, [[tlv8.ENCRYPTED_DATA, crypto.chachaSeal(key, text('\0\0\0\0PS-Msg05'), inner)], [tlv8.STATE, Buffer.from([5])]], false);
    const m6 = await this.receiveTlv(6);
    if (!m6[tlv8.ENCRYPTED_DATA]) throw new RemoteError('the iPhone did not finish the pairing');
    const device = tlv8.decode(crypto.chachaOpen(key, text('\0\0\0\0PS-Msg06'), m6[tlv8.ENCRYPTED_DATA]));
    let d = {};
    try { d = opack.decode(device[tlv8.INFO]) || {}; } catch (e) { /* only names */ }
    const irk = Buffer.isBuffer(d.altIRK) ? d.altIRK : null;
    // The key readers of the file look the iPhone up by: the iPhone's own, as idevice keeps it.
    return { irk, peer: new Peer(String(d.remotepairing_udid || ''), String(d.accountID || ''), String(d.name || ''), String(d.model || ''),
      irk || Buffer.alloc(0), device[tlv8.PUBLIC_KEY] || Buffer.alloc(0)) };
  }
}

/** A host the iPhone takes: `known` if it still does, else a new one it is asked to accept. */
async function pair(session, known, consent) {
  const rp = new RemotePairing(await session.service(SERVICE), 'iBridgeX-' + crypto.randomBytes(3).toString('hex'));
  try {
    await rp.handshake();
    if (await rp.verify(known || HostIdentity.generate()) && known) return known;
    const host = HostIdentity.generate(), { irk } = await rp.setup(host, consent);
    if (irk && irk.length === 16) host.altIrk = Buffer.from(irk);
    return host;
  } finally { rp.stream.close(); }
}

module.exports = { SERVICE, RemotePairing, RemoteError, pair };
