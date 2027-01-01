'use strict';
// lockdownd's other way to pair, made for the network: in place of a cable and
// Trust, the device shows a PIN. CUPairingCreate proves it with the pair-setup
// remote pairing has too; what follows travels under its key, and PairCU gives
// a lockdown record like any other. Apple TVs answer it; an iPhone may not.
// Message shapes from libimobiledevice's lockdown-cu.c and pymobiledevice3.

const crypto = require('../engine/crypto');
const opack = require('../engine/pairing/opack');
const plist = require('../engine/plist');
const srp = require('../engine/srp');
const tlv8 = require('../engine/pairing/tlv8');
const { HostIdentity } = require('../engine/pairing/identity');
const { LockdownError, makeRecord } = require('./session');

const USER = Buffer.from('Pair-Setup'), ACL = 18, WRONG = 2;
const text = s => Buffer.from(s, 'latin1');
/** What the iPhone said isn't what this protocol says: it doesn't pair this way. */
const odd = () => new LockdownError('UnexpectedAnswer');

/** One message of pair-setup, and the answer's TLV. */
async function step(l, state, entries, seconds = 30) {
  const reply = await l.request({ Request: 'CUPairingCreate', Flags: state === 1 ? 1 : 0, ProtocolVersion: 2,
    Payload: tlv8.encode([...entries, [tlv8.STATE, Buffer.from([state])]]) }, seconds);
  const payload = plist.isDict(reply.ExtendedResponse) && reply.ExtendedResponse.Payload;
  if (!Buffer.isBuffer(payload)) throw odd();
  const tlv = tlv8.decode(payload), error = tlv[tlv8.ERROR];
  if (error) {
    if (state === 3 && error[0] === WRONG) throw Object.assign(new Error('That isn\'t the PIN the iPhone showed. Ask for the record again.'), { stop: true });
    throw new LockdownError('PairSetupError' + error.toString('hex'));
  }
  if (!tlv[tlv8.STATE] || tlv[tlv8.STATE][0] !== state + 1) throw odd();
  return tlv;
}

/** Pair-setup with the PIN `pin()` resolves to, null to stop: the key it leaves. */
async function setup(l, buid, pin) {
  const m2 = await step(l, 1, [[tlv8.METHOD, Buffer.from([0])]], 12), salt = m2[tlv8.SALT], theirs = m2[tlv8.PUBLIC_KEY];
  if (!salt || !theirs) throw odd();
  const typed = await pin();
  if (!typed) throw Object.assign(new Error('Cancelled.'), { stop: true });
  const client = new srp.Client(srp.PAIR_SETUP), s = client.process(USER, salt, theirs, srp.xWithUser(srp.PAIR_SETUP, salt, USER, Buffer.from(typed)));
  const m4 = await step(l, 3, [[tlv8.PUBLIC_KEY, client.public()], [tlv8.PROOF, s.clientProof]]);
  if (!m4[tlv8.PROOF] || !srp.same(m4[tlv8.PROOF], s.serverProof)) throw odd();

  const key = crypto.hkdfSha512(s.key, text('Pair-Setup-Encrypt-Salt'), text('Pair-Setup-Encrypt-Info'));
  const x = crypto.hkdfSha512(s.key, text('Pair-Setup-Controller-Sign-Salt'), text('Pair-Setup-Controller-Sign-Info'));
  const host = HostIdentity.generate(), id = Buffer.from(buid), pub = host.publicKey();
  const inner = tlv8.encode([[tlv8.IDENTIFIER, id], [tlv8.PUBLIC_KEY, pub], [tlv8.SIGNATURE, host.sign(Buffer.concat([x, id, pub]))],
    [ACL, opack.encode({ 'com.apple.ScreenCapture': true, 'com.apple.developer': true })],
    [tlv8.INFO, opack.encode({ accountID: buid, model: 'computer-model', name: 'iBridgeX', mac: Buffer.from('112233445566', 'hex') })]]);
  const m6 = await step(l, 5, [[tlv8.ENCRYPTED_DATA, crypto.chachaSeal(key, text('\0\0\0\0PS-Msg05'), inner)]]);
  if (!m6[tlv8.ENCRYPTED_DATA]) throw odd();
  crypto.chachaOpen(key, text('\0\0\0\0PS-Msg06'), m6[tlv8.ENCRYPTED_DATA]); // only who holds the key can have sealed it
  return s.key;
}

/** A lockdown record made with the PIN lockdownd at the other end of `l` shows. */
async function pairWithPin(l, buid, pin) {
  const shared = await setup(l, buid, pin), key = way => crypto.hkdfSha512(shared, text(way + 'KeySaltMDLD'), text(way + 'KeyInfoMDLD'));
  const ask = async (request, fields) => {
    const nonce = crypto.randomBytes(12);
    const reply = await l.request({ Request: request, ProtocolVersion: 2, Nonce: nonce, Payload: crypto.chachaSeal(key('Write'), nonce, plist.dumpsBinary(fields)) });
    if (!Buffer.isBuffer(reply.Payload) || !Buffer.isBuffer(reply.Nonce) || reply.Nonce.length !== 12) throw odd();
    return plist.loads(crypto.chachaOpen(key('Read'), reply.Nonce, reply.Payload));
  };
  const value = async name => (await ask('GetValueCU', { Key: name })).Value;
  const { shown, secret } = await makeRecord(await value('DevicePublicKey'), await value('WiFiAddress'), buid);
  const answer = await ask('PairCU', { PairRecord: shown, PairingOptions: { ExtendedPairingErrors: true } });
  if (answer.Error) throw new LockdownError(String(answer.Error));
  return Object.assign(shown, secret, Buffer.isBuffer(answer.EscrowBag) ? { EscrowBag: answer.EscrowBag } : {}, typeof answer.UDID === 'string' ? { UDID: answer.UDID } : {});
}

module.exports = { pairWithPin };
