'use strict';
// The certificates a computer makes to pair with an iPhone (as idevice's and
// pymobiledevice3's pairing do): its own, which is also the root, and the
// iPhone's, around the key the iPhone gave.

const crypto = require('../engine/crypto');
const der = require('../engine/der');

const SIGNED_WITH = der.seq(der.oid('1.2.840.113549.1.1.11'), der.null());
const YEARS = 10 * 365.25 * 86400;

const pem = (label, data) => Buffer.from(`-----BEGIN ${label}-----\n${data.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`);
function fromPem(text) {
  const m = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(Buffer.from(text).toString('latin1'));
  if (!m) throw new Error('not a PEM file');
  return Buffer.from(m[2], 'base64');
}
const extension = (oid, critical, value) => der.seq(der.oid(oid), ...(critical ? [der.tlv(1, Buffer.from([0xff]))] : []), der.octets(value));

/** A certificate for the PKCS#1 public key `pub`, signed by `key`. */
function certificate(key, pub, name, ca, now) {
  const subject = name ? der.seq(der.setOf(der.seq(der.oid('2.5.4.3'), der.utf8(name)))) : der.seq();
  const extensions = [extension('2.5.29.19', true, ca ? der.seq(der.tlv(1, Buffer.from([0xff]))) : der.seq()),
    extension('2.5.29.14', false, der.octets(crypto.sha1(pub))),
    // Signatures and certificates for ours, signatures and key exchange for the iPhone's.
    extension('2.5.29.15', true, der.tlv(3, ca ? Buffer.from([1, 0x86]) : Buffer.from([5, 0xa0])))];
  const tbs = der.seq(der.ctx(0, der.integer(2)), der.integer(ca ? 1 : 2), SIGNED_WITH, der.seq(), der.seq(der.utcTime(now - 86400), der.utcTime(now + YEARS)),
    subject, crypto.spki(pub), der.ctx(3, der.seq(...extensions)));
  return der.seq(tbs, SIGNED_WITH, der.bits(crypto.rsaSignSha256(key, tbs)));
}

/** What a pairing record holds, around `devicePublicKey` (PKCS#1, PEM). */
async function forPairing(devicePublicKey, now = Math.floor(Date.now() / 1000)) {
  const key = await crypto.rsaGenerateAsync(2048);
  const host = pem('CERTIFICATE', certificate(key, crypto.rsaPublicPkcs1(key), '', true, now));
  const device = pem('CERTIFICATE', certificate(key, fromPem(devicePublicKey), 'Device', false, now));
  return { host, device, key: pem('PRIVATE KEY', crypto.rsaToDer(key)) };
}

module.exports = { forPairing, certificate, pem, fromPem };
