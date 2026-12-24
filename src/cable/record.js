'use strict';
// The pairing file for one iPhone: the lockdown record and, from iOS 17.4, the
// remote pairing keys, either or both, in one property list. Apps read the part
// they know; the ones that want them apart get them apart (engine/handoff.js).

const fs = require('fs');
const plist = require('../engine/plist');
const state = require('../engine/state');
const { HostIdentity, PairingRecord, Peer } = require('../engine/pairing/identity');

const fileOf = udid => state.path('devices/' + udid + '/pairing.plist');

function make(udid, lockdown, host) {
  const own = lockdown && Object.assign({}, lockdown, { UDID: udid });
  const raw = own && plist.dumps(Object.assign({}, own, host ? host.baseDict() : {}));
  return new PairingRecord(host, new Peer(udid), { lockdown: own, raw });
}
function save(udid, record) { state.writePrivate(fileOf(udid), record.handedOver(udid)); }
function forget(udid) { fs.rmSync('/devices/' + udid); }

/** The iPhone's file as saved, or null. */
function load(udid) {
  const saved = state.readText('devices/' + udid + '/pairing.plist', '');
  if (!saved) return null;
  let d;
  try { d = plist.loads(Buffer.from(saved)); } catch (e) { return null; }
  const host = HostIdentity.fromDict(d);
  for (const k of ['public_key', 'private_key', 'identifier', 'alt_irk']) delete d[k];
  return make(udid, d.HostID ? d : null, host);
}

module.exports = { make, save, load, forget };
