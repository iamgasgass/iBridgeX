'use strict';
// This iPhone in the place a cable's would have: the same questions usbmuxd
// answers, answered through the loopback, so everything above works on it as
// it does from a Mac. Which way in depends on iOS and on the pairing there is:
//
//   remote pairing (iOS 17.4 and later)   the tunnel (tunnel.js)
//   a lockdown record (before iOS 26.4)   lockdownd itself (cable/session.js)

const plist = require('../engine/plist');
const record = require('../cable/record');
const state = require('../engine/state');
const { HostIdentity } = require('../engine/pairing/identity');
const { PORT, Session, Lockdown, LockdownError, askToPair, atLeast, usable } = require('../cable/session');
const { pairWithPin } = require('../cable/cu');
const { Tunnel, NotPaired } = require('./tunnel');
const { pairWithItself } = require('./pairing');
const { sleep, uuid4 } = require('../engine/util');
const { line: log } = require('../engine/log');

const UNKNOWN = 'this-iphone', TRUSTED = 'com.apple.mobile.lockdown.remote.trusted';

class Phone {
  constructor(companion, ios) { this.companion = companion; this.ios = ios; this.net = null; this.taken = null; this.asked = 0; }

  // --- what usbmuxd would say ---------------------------------------------------

  udid() { return state.readText('udid', '').trim() || UNKNOWN; }
  /** Read on this iPhone with every look; the network every few seconds. */
  async devices() {
    if (Date.now() - this.asked > 4000) await this.look();
    return [{ id: 1, udid: this.udid() }];
  }
  async look() { this.net = await this.companion.network(); this.asked = Date.now(); return this.net; }
  async buid() {
    let id = state.readText('buid', '').trim();
    if (!id) state.writePrivate(state.path('buid'), id = uuid4().toUpperCase());
    return id;
  }
  async readRecord(udid) { const r = record.load(udid); return r && r.lockdown; }
  async saveRecord(device, lockdown) { const r = record.load(device.udid); record.save(device.udid, record.make(device.udid, lockdown, r && r.host)); }
  connect(id, port) { return this.companion.connect(port); }

  link(href) { return this.companion.link(href); }
  leave(name, data) { return this.companion.leave(name, data); }

  // --- what the page shows ----------------------------------------------------------

  get canPair() { return atLeast(this.ios, 27); }
  status() {
    const n = this.net || {};
    return { ios: this.ios, canPair: this.canPair, wifi: !!n.wifi, mobile: !!n.mobile, vpn: n.vpn || '', up: !!n.up, lan: n.lan !== false, taken: !!this.taken };
  }
  /** Whether what is saved for this iPhone opens it. */
  opens(saved) { return !!saved && (!!saved.host && atLeast(this.ios, 17, 4) || !!saved.lockdown && !atLeast(this.ios, 26, 4)); }

  session(device) {
    const saved = record.load(device.udid);
    return this.opens(saved) && !(saved.host && atLeast(this.ios, 17, 4)) ? new LockdownHere(this, device) : new TunnelHere(this, device);
  }

  // --- pairing ------------------------------------------------------------------------

  /** Waits for the loopback, with the page saying what to turn on. */
  async reach(job) {
    for (let told = ''; ;) {
      const n = await this.look();
      if (n.up && (n.wifi || !n.mobile)) { job.waiting(''); return; }
      const what = !n.wifi ? 'wifi' : this.taken ? 'taken' : 'loopback';
      if (what !== told) { told = what; job.waiting(what); }
      await sleep(1000);
      job.check();
    }
  }
  /** The iPhone paired with iBridgeX in a computer's place: its record, saved. */
  async pairHere(job) {
    if (!this.canPair) throw new Error('Before iOS 27 an iPhone pairs only with a computer. Import a pairing file made on one, in Pairing.');
    for (let told = false; !(await this.look()).wifi; await sleep(1000)) { if (!told) job.waiting('wifi'); told = true; job.check(); }
    job.status('Pairing this iPhone with iBridgeX');
    const { host, peer } = await pairWithItself(this.companion, (what, more) => job.waiting({ announced: 'pairhost', code: 'code', wrong: 'wrong', network: 'lan' }[what], what === 'code' ? more : ''), () => job.cancelled);
    job.waiting('');
    const udid = peer.udid || this.udid(), before = record.load(udid);
    this.know(udid, peer.name, peer.model);
    const rec = record.make(udid, before && before.lockdown, host);
    record.save(udid, rec);
    return rec;
  }
  know(udid, name, model) {
    const old = this.udid();
    if (udid && udid !== old) {
      state.writePrivate(state.path('udid'), udid);
      const kept = old === UNKNOWN && record.load(old);
      if (kept && !record.load(udid)) record.save(udid, record.make(udid, kept.lockdown, kept.host));
      if (kept) record.forget(old);
    }
    if (name) state.writePrivate(state.path('about'), JSON.stringify({ name, model }));
  }
  about() { try { return JSON.parse(state.readText('about', '{}')); } catch (e) { return {}; } }

  // --- a lockdown record ------------------------------------------------------------------

  /** Asks the iPhone for a lockdown record by every way it has: on lockdownd's own port, and in the tunnel on
   *  each remote-lockdown channel the iPhone lists (the trusted one and the untrusted one), each as a computer
   *  does and by a PIN (cable/cu.js). Saved only when lockdownd then opens a session with it. The services the
   *  iPhone offers are written to a file, so a channel not seen here can be tried next from what it really has.
   *  iOS 27 and 28 have so far refused them all (the port closes, the tunnel answers InvalidHostID, the PIN is
   *  for Apple TV). `pin()` resolves to what the iPhone shows; `inTunnel(work)` runs `work` with a session there. */
  async makeLockdown(job, pin, inTunnel) {
    const buid = await this.buid(), refused = [], asked = 'Asking the iPhone for a lockdown record';
    const ways = { pair: l => askToPair(l, buid, what => job.waiting(what), () => job.cancelled), PIN: l => pairWithPin(l, buid, pin) };
    const attempt = async (where, open) => {
      for (const [how, ask] of Object.entries(ways)) {
        job.status(asked);
        let l = null;
        try {
          l = await open();
          const made = await ask(l);
          if (await this.takes(made)) return made;
          throw new LockdownError('NotKept');
        } catch (e) {
          if (job.cancelled || e.stop || e.gone || e.code === 'UserDeniedPairing' || e instanceof TypeError) throw e;
          log(`lockdown: ${where}, ${how}: ${e.code || ''} ${e.message}`);
          refused.push(`${where} ${how}: ${e.code || 'failed'}`);
          if (!l) return null; // nobody there: the other way has nobody to ask either
        } finally { if (l) l.close(); job.waiting(''); }
      }
      return null;
    };
    await this.reach(job);
    let made = await attempt('port', async () => new Lockdown(await this.connect(1, PORT)));
    const saved = record.load(this.udid());
    if (!made && atLeast(this.ios, 17, 4) && (this.canPair || saved && saved.host)) {
      made = await inTunnel(async session => {
        const names = session.tunnel ? Object.keys(session.tunnel.services) : [];
        await this.noteServices(names);
        // The trusted channel as a computer uses, then the untrusted one and any other remote lockdown the iPhone lists.
        let m = null;
        for (const name of [TRUSTED, ...names.filter(n => n !== TRUSTED && /lockdown\.remote\./i.test(n))]) {
          if (m) break;
          const where = name === TRUSTED ? 'tunnel' : 'tunnel ' + name.replace(/^com\.apple\.mobile\.lockdown\.remote\./, '');
          m = await attempt(where, async () => new Lockdown(await session.service(name)));
        }
        return m;
      });
    }
    if (!made) throw new Error(`iOS refused every way (${refused.join(', ')}). A computer with a cable can still make it: iBridgeX on a Mac, then import it here.`);
    const udid = made.UDID || this.udid();
    if (udid === UNKNOWN) throw new Error('The iPhone made the record but did not say which iPhone it is. Pair it first, then ask again.');
    this.know(udid, '', '');
    await this.saveRecord({ udid }, made);
  }
  /** The services the iPhone lists in the tunnel, to the log and a file, so a way in not tried here can be found from what it really has. */
  async noteServices(names) {
    log(`lockdown: the iPhone lists ${names.length} services in the tunnel`);
    if (!this.leave || !names.length) return;
    try {
      await this.leave('iBridgeX-services.txt', Buffer.from(names.slice().sort().join('\n') + '\n'));
      log('lockdown: their list is in Files › On My iPhone › a-Shell › iBridgeX › iBridgeX-services.txt');
    } catch (e) { log('lockdown: the service list was not saved: ' + e.message); }
  }
  /** Whether lockdownd opens a session with `made`, which then learns the iPhone's UDID. With no lockdownd to ask, its word at pairing stands. */
  async takes(made) {
    const session = new Session(this, { id: 1, udid: this.udid() });
    try {
      if (!await session.start(made)) return false;
      const udid = await session.lockdown.value('UniqueDeviceID');
      if (typeof udid === 'string' && udid) made.UDID = udid;
      log('lockdown: the iPhone opens a session with the new record');
    } catch (e) {
      if (e.gone) throw e;
      log('lockdown: the new record could not be tried: ' + e.message);
    } finally { session.close(); }
    return true;
  }

  /** A pairing file made on a computer, kept for this iPhone: which records it holds. */
  import(data) {
    let d = null;
    try { d = plist.loads(data); } catch (e) { /* said below */ }
    const host = plist.isDict(d) ? HostIdentity.fromDict(d) : null, lockdown = usable(d) ? d : null;
    if (!host && !lockdown) throw new Error('That isn\'t a pairing file. Pick a .plist or .mobiledevicepairing made for this iPhone.');
    if (lockdown) for (const k of ['public_key', 'private_key', 'identifier', 'alt_irk']) delete d[k];
    const named = typeof d.UDID === 'string' && d.UDID ? d.UDID : typeof d.peer_udid === 'string' ? d.peer_udid : '', known = this.udid();
    if (named && known !== UNKNOWN && named !== known) throw new Error('That pairing file is for another iPhone.');
    if (!lockdown && !atLeast(this.ios, 17, 4)) throw new Error('This iOS needs a lockdown record, and this file holds just a remote pairing.');
    const udid = named || known;
    this.know(udid, '', '');
    // The record this file doesn't hold stays as it was.
    const old = record.load(udid);
    record.save(udid, record.make(udid, lockdown || old && old.lockdown, host || old && old.host));
    return { lockdown: !!lockdown, remote: !!host };
  }
}

/** What both ways in share. */
const here = Base => class extends Base {
  async describe() {
    const about = this.mux.about();
    return Object.assign(this, { name: about.name || 'iPhone', model: about.model || '', version: this.mux.ios });
  }
  get lockdownOverLoopback() { return !atLeast(this.version, 26, 4); }
};

/** Before iOS 26.4, with the record of a computer: lockdownd as over the cable, by the loopback. */
class LockdownHere extends here(Session) {
  get needsRemotePairing() { return false; }
  async open(job) {
    await this.mux.reach(job);
    const saved = await this.mux.readRecord(this.udid);
    // Anew only if the iPhone forgot it: lockdownd then says itself whether it pairs without the cable.
    await this.pair(what => job.waiting(what), () => job.cancelled);
    job.waiting('');
    if (saved !== this.record) log('lockdown: a new record');
    try { this.mux.know(this.udid, String(await this.lockdown.value('DeviceName') || ''), String(await this.lockdown.value('ProductType') || '')); } catch (e) { log('lockdown: ' + e.message); }
    await this.describe();
    return record.load(this.udid);
  }
}

/** From iOS 17.4: every service through the tunnel, by the name it has there. */
class TunnelHere extends here(class { constructor(mux, device) { this.mux = mux; this.device = device; this.udid = device.udid; } }) {
  get needsRemotePairing() { return true; }

  async open(job, fresh) {
    let rec = fresh ? null : record.load(this.udid);
    const made = !rec || !rec.host;
    if (made) rec = await this.mux.pairHere(job);
    job.status('Connecting to the iPhone');
    await this.mux.reach(job);
    try { await this.dig(rec.host, job); } catch (e) {
      if (!(e instanceof NotPaired) || made || !this.mux.canPair) throw e instanceof NotPaired && !made ? new Error('This iPhone no longer accepts this pairing file. Import a new one.') : e;
      log('tunnel: ' + e.message);
      rec = await this.mux.pairHere(job);
      await this.mux.reach(job);
      await this.dig(rec.host, job);
    }
    const p = this.tunnel.properties, udid = String(p.UniqueDeviceID || rec.peer.udid || this.udid);
    this.mux.know(udid, '', '');
    if (udid !== rec.peer.udid) { rec = record.make(udid, rec.lockdown, rec.host); record.save(udid, rec); }
    this.udid = udid;
    if (p.OSVersion) this.mux.ios = String(p.OSVersion);
    try { const l = await this.lockdownd(); try { this.mux.know(udid, String(await l.value('DeviceName') || ''), String(p.ProductType || '')); } finally { l.close(); } } catch (e) { log('tunnel: the iPhone\'s name: ' + e.message); }
    await this.describe();
    this.record = rec;
    return rec;
  }
  async dig(host, job) {
    this.host = host;
    this.tunnel = await Tunnel.open(this.mux.companion, host, percent => job && job.progress('Looking for this iPhone\'s pairing service', percent));
  }

  /** A connection to a service; the tunnel is made again if iOS closed it meanwhile. */
  async service(name) {
    if (!this.tunnel) throw new Error('not paired');
    if (this.tunnel.closed) { log('tunnel: opening it again'); await this.dig(this.host); }
    const stream = await this.tunnel.connect([name + '.shim.remote', name]);
    try {
      // RSD's way of saying who is there, before the service itself.
      const l = new Lockdown(stream);
      const first = await l.request({ ProtocolVersion: '2', Request: 'RSDCheckin' });
      if (first.Request !== 'RSDCheckin') throw new Error('the iPhone answered out of order');
      const second = await l.receive(30);
      if (second.Request !== 'StartService' || second.Error) throw new Error('This iOS does not have the service it needs.');
    } catch (e) { stream.close(); throw e; }
    return stream;
  }
  /** lockdownd as it answers in the tunnel. */
  async lockdownd() { return new Lockdown(await this.service(TRUSTED)); }
  async developerMode() {
    try { const l = await this.lockdownd(); try { return await l.value('DeveloperModeStatus', 'com.apple.security.mac.amfi') === true; } finally { l.close(); } } catch (e) { return null; }
  }
  close() { if (this.tunnel) this.tunnel.close(); this.tunnel = null; }
}

module.exports = { Phone, UNKNOWN };
