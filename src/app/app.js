'use strict';
// What iBridgeX does, one task at a time, for the page: it finds the iPhones
// on the cable, or the one it runs on (phone/phone.js), pairs them, installs
// apps signed with an Apple Account, hands over the pairing and keeps what it
// needs. It shows nothing itself: `emit` takes its state, `ask` a question for
// the user.

const fs = require('fs');
const catalog = require('../engine/catalog');
const anisette = require('../engine/apple/anisette');
const gsa = require('../engine/apple/gsa');
const portalMod = require('../engine/apple/portal');
const handoff = require('../engine/handoff');
const http = require('../engine/http');
const install = require('../engine/install');
const log = require('../engine/log');
const bundle = require('../engine/sign/bundle');
const p12 = require('../engine/sign/p12');
const services = require('../engine/device/services');
const state = require('../engine/state');
const record = require('../cable/record');
const remote = require('../cable/remote');
const { Session, LockdownError } = require('../cable/session');
const { Lock, withTimeout } = require('../engine/util');

class Failure extends Error {}
class Cancelled extends Error { constructor() { super('Cancelled.'); } }

const PICKED = '/picked.ipa';
const STEPS = ['pair', 'signin', 'download', 'sign', 'install', 'finish'];

class App {
  constructor({ mux, emit, ask }) {
    this.mux = mux; this.emit = emit; this.ask = ask;
    this.devices = []; this.known = new Map(); this.job = null; this.pair_ = null; this.team_ = null; this.problem = '';
    this.appleLock = new Lock(); this.scanning = null;
  }

  // --- what the page shows ------------------------------------------------------

  state() {
    const account = this.pair_ ? this.pair_[1] : gsa.Account.load();
    return {
      devices: this.devices.map(d => this.describe(d)), problem: this.problem, job: this.job && this.job.json,
      account: account && account.idmsToken ? { email: account.email, name: [account.firstName, account.lastName].filter(Boolean).join(' '),
        team: this.team_ ? { id: this.team_.id, name: this.team_.name, free: this.team_.free } : null } : null,
      settings: state.settings(), phone: this.mux.status ? this.mux.status() : null,
    };
  }
  describe(d) {
    const saved = record.load(d.udid);
    if (this.mux.opens) return { udid: d.udid, name: d.name || '', version: d.version || '', model: d.model || '', error: '', known: true, paired: this.mux.opens(saved), remote: !!saved && !!saved.host, lockdown: !!saved && !!saved.lockdown };
    return { udid: d.udid, name: d.name || '', version: d.version || '', model: d.model || '', error: d.error || '', known: !!d.version,
      paired: !!saved && (!d.version || !d.needsRemotePairing || !!saved.host), remote: !!saved && !!saved.host, lockdown: !!saved };
  }
  session(device) { return this.mux.session ? this.mux.session(device) : new Session(this.mux, device); }
  changed() { this.emit('state', this.state()); }

  /** The iPhones on the cable now. Not while a task has one open. */
  scan() {
    if (!this.scanning) this.scanning = this.look().finally(() => { this.scanning = null; });
    return this.scanning;
  }
  async look() {
    const seen = () => JSON.stringify([this.devices.map(d => this.describe(d)), this.problem, this.mux.status ? this.mux.status() : 0]), before = seen();
    try {
      const found = await this.mux.devices();
      this.devices = [];
      for (const d of found) {
        const old = this.known.get(d.udid);
        let s = old;
        if (!old || old.device.id !== d.id || old.error) {
          s = this.session(d);
          try { await withTimeout(s.describe(), 8000, 'the iPhone does not answer'); } catch (e) { s.error = e.message; s.name = old ? old.name : ''; }
        }
        this.known.set(d.udid, s);
        this.devices.push(s);
      }
      this.problem = '';
    } catch (e) {
      this.devices = [];
      this.problem = e.message;
      if (e.gone) this.emit('gone', e.message);
    }
    if (seen() !== before) this.changed();
  }

  // --- tasks -----------------------------------------------------------------------

  /** Runs `work(job)` alone; `steps` are what the page lists. */
  async run(title, steps, work) {
    if (this.job) throw new Failure('Another task is running. Wait for it to end.');
    const json = { title, steps: steps.map(key => ({ key, state: 'waiting' })), status: '', percent: null, waiting: '', code: '', stoppable: true };
    const job = this.job = {
      json, cancelled: false,
      step: key => {
        job.check();
        let done = true;
        for (const s of json.steps) { if (s.key === key) { s.state = 'active'; done = false; } else if (done) s.state = 'done'; }
        json.percent = null;
        json.stoppable = !['install', 'finish'].includes(key);
        this.changed();
      },
      status: text => { job.check(); Object.assign(json, { status: text, percent: null, waiting: '', code: '' }); this.changed(); },
      progress: (text, percent) => { job.check(); if (json.status !== text || json.percent !== percent) { Object.assign(json, { status: text, percent, waiting: '', code: '' }); this.changed(); } },
      waiting: (what, code = '') => { json.waiting = what; json.code = code; this.changed(); },
      check: () => { if (job.cancelled && json.stoppable) throw new Cancelled(); },
    };
    this.changed();
    try {
      if (this.scanning) await this.scanning;
      const result = await work(job);
      await fs.settled();
      return result;
    } catch (e) {
      if (!(e instanceof Cancelled)) log.line(`${title}: ${e.stack && !(e instanceof Failure) && e.constructor === TypeError ? e.stack : e.message}`);
      if (e.gone) this.emit('gone', e.message);
      throw e;
    } finally {
      if (this.mux.opens) await this.scan(); // it may have just learnt which iPhone it is on
      this.job = null;
      this.changed();
    }
  }
  cancel() { if (this.job && this.job.json.stoppable) { this.job.cancelled = true; this.emit('unask'); } }

  /** An open, paired session with the iPhone `udid`, for `work`. */
  async withDevice(job, udid, work, fresh = false) {
    const device = (await this.mux.devices()).find(d => d.udid === udid);
    if (!device) throw new Failure('The iPhone is not connected any more. Plug it in again.');
    const session = this.session(device);
    try {
      await session.describe();
      this.known.set(udid, session);
      const rec = session.open ? await session.open(job, fresh) : await this.ensurePaired(job, session, fresh);
      return await work(session, rec);
    } catch (e) {
      if (e instanceof LockdownError) throw new Failure(e.message);
      throw e;
    } finally { session.close(); }
  }

  /** Pairs what is not paired yet: this Mac with the iPhone, then, from iOS 17.4, the keys apps on it use. */
  async ensurePaired(job, session, fresh) {
    job.status('Connecting to the iPhone');
    const lockdown = await session.pair(what => job.waiting(what), () => job.cancelled);
    job.waiting('');
    const saved = record.load(session.udid);
    let host = fresh || !saved ? null : saved.host;
    if (session.needsRemotePairing) {
      job.status('Pairing for apps on the iPhone');
      try { host = await remote.pair(session, host, () => job.waiting('allow')); } catch (e) {
        // Below 26.4 what apps need most still works with the Mac's record alone.
        if (!session.lockdownOverLoopback || e.gone) throw new Failure(`The iPhone didn't make the pairing apps need (${e.message}). Unlock it and try again.`);
        log.line('remote pairing: ' + e.message);
        job.note = "This iOS didn't make a remote pairing, so the file holds the lockdown one alone.";
      }
      job.waiting('');
    }
    try { await session.allowWifi(); } catch (e) { log.line('lockdown: Wi-Fi access not turned on: ' + e.message); }
    const rec = record.make(session.udid, lockdown, host);
    record.save(session.udid, rec);
    return rec;
  }

  pair(udid, fresh = false) {
    return this.run('Pair', ['pair'], job => {
      job.step('pair');
      return this.withDevice(job, udid, async session => ({ name: session.name, note: job.note || '' }), fresh);
    });
  }

  /** On the iPhone itself: a pairing file made on a computer, and a lockdown record asked for as a computer does. */
  async importPairing(bytes) {
    if (this.job) throw new Failure('Another task is running. Wait for it to end.');
    const held = this.mux.import(Buffer.from(bytes));
    this.known.clear();
    await fs.settled();
    await this.scan();
    this.changed();
    return held;
  }
  lockdown(udid) {
    return this.run('Lockdown record', ['pair'], job => this.mux.makeLockdown(job, async () => {
      const v = await this.ask('pin', {});
      return typeof v === 'string' && /^\d+$/.test(v) ? v : null;
    }, work => this.withDevice(job, udid, work)));
  }
  link(href) { return this.mux.link(href); }
  /** Why another app holds the loopback's port, or nothing. */
  taken(why) { this.mux.taken = why; this.changed(); }

  /** The saved pairing file: whole, or only one of its two records. */
  pairingFile(udid, kind) {
    const rec = record.load(udid);
    if (!rec) throw new Failure('This iPhone has no pairing file yet. Pair it first.');
    const [lockdown, own] = rec.split(udid), data = { whole: rec.handedOver(udid), lockdown, remote: own }[kind];
    if (!data) throw new Failure('This pairing file does not hold that record.');
    const file = { name: kind === 'whole' ? 'pairingFile.plist' : kind === 'lockdown' ? udid + '.plist' : 'rp_pairing_file.plist', data: new Uint8Array(data) };
    // A page in a-Shell can't download: the file goes where the Files app shows it.
    if (!this.mux.leave) return file;
    return this.mux.leave(file.name, file.data).then(() => ({ name: file.name }));
  }
  async forget(udid) { record.forget(udid); await fs.settled(); this.changed(); }

  /** The apps on the iPhone that read a pairing file. */
  targets(udid) {
    return this.run('Apps', ['pair'], job => this.withDevice(job, udid, async session => {
      job.status("Reading the iPhone's apps");
      return handoff.matchTargets(await services.installedApps(session)).map(([t, id, shown]) => ({ name: t.name, id, shown }));
    }));
  }
  handOver(udid, ids) {
    return this.run('Pairing file', ['pair', 'finish'], job => {
      job.step('pair');
      return this.withDevice(job, udid, async (session, rec) => {
        job.step('finish');
        const found = handoff.matchTargets(await services.installedApps(session)).filter(([, id]) => ids.includes(id)), out = [];
        for (const [target, id, shown] of found) {
          job.status('Writing the pairing file into ' + (shown || target.name));
          try { await handoff.writeInto(session, target, id, rec); out.push({ id, name: shown || target.name, error: '' }); } catch (e) {
            if (e.gone) throw e;
            out.push({ id, name: shown || target.name, error: e.message });
          }
        }
        return out;
      });
    });
  }

  /** Makes Settings show Developer Mode, which iOS 16 and later need for signed apps. */
  developerMode(udid) {
    return this.run('Developer Mode', ['pair'], job => this.withDevice(job, udid, async session => {
      if (await session.developerMode()) return { on: true };
      await services.developerModeRequest(session, services.SHOW_DEVELOPER_MODE);
      return { on: false };
    }));
  }

  // --- the Apple Account -----------------------------------------------------------------

  signIn(email, password) {
    return this.run('Sign in', ['signin'], async job => {
      job.step('signin');
      await this.login(job, email, password);
      await this.team(job);
      return {};
    });
  }
  async login(job, email, password) {
    email = String(email || '').trim().toLowerCase();
    if (!email || !password) throw new Failure('Enter the email and the password.');
    const code = async prompt => {
      const v = await this.ask('code', { message: prompt.message, options: prompt.options });
      return typeof v === 'string' ? v : null;
    };
    let pair;
    try { pair = await gsa.login(email, password, code, t => job.status(t), new http.Client({ timeout: 20000 })); } catch (e) {
      if (e instanceof gsa.Cancelled) throw new Cancelled();
      if (e instanceof gsa.LoginError) throw new Failure(e.message);
      throw e;
    }
    pair[1].save();
    this.pair_ = pair;
    fs.rmSync('/team');
    this.team_ = null;
  }
  /** The signed-in account: kept while its token lasts, then renewed without the password; asked for again when Apple ends it. */
  apple(job) {
    return this.appleLock.run(async () => {
      if (this.pair_ && this.pair_[1].tokenFresh()) return this.pair_;
      const saved = gsa.Account.load();
      if (saved && saved.idmsToken) {
        job.status('Signing in with the saved sign-in');
        try { this.pair_ = await gsa.resume(); return this.pair_; } catch (e) { log.line('apple: the saved sign-in did not work: ' + e.message); }
      }
      const v = await this.ask('signin', { email: saved ? saved.email : '' });
      if (!v) throw new Cancelled();
      await this.login(job, v.email, v.password);
      return this.pair_;
    });
  }
  async team(job) {
    const apple = await this.apple(job), portal = new portalMod.Portal(...apple);
    if (this.team_) return [portal, this.team_];
    job.status('Reading your developer teams');
    const teams = await portal.teams(), saved = state.readText('team');
    if (!teams.length) throw new Failure('This Apple Account has no developer team.');
    let team = teams.find(t => t.id === saved) || (teams.length === 1 ? teams[0] : null);
    if (!team) {
      const labels = teams.map(t => `${t.name} (${t.id})`);
      const pick = await this.ask('choose', { title: 'Which team signs?', message: "A free team's apps last 7 days, a paid one's a year.", options: labels });
      if (!labels.includes(pick)) throw new Cancelled();
      team = teams[labels.indexOf(pick)];
    }
    state.writePrivate(state.path('team'), team.id);
    this.team_ = team;
    return [portal, team];
  }
  async signOut() {
    if (this.job) throw new Failure('Another task is running. Wait for it to end.');
    for (const f of ['/account.plist', '/team']) fs.rmSync(f);
    this.pair_ = this.team_ = null;
    await fs.settled();
    this.changed();
  }

  certificates() {
    return this.run('Certificates', ['signin'], async job => {
      const [portal, team] = await this.team(job);
      job.status('Reading the certificates');
      const list = await portal.certificateList(team.id);
      return { list: list.map(c => c.json()), others: list.appleDevelopment };
    });
  }
  revoke(serial) {
    return this.run('Certificates', ['signin'], async job => {
      const [portal, team] = await this.team(job);
      job.status('Revoking the certificate');
      log.line('certificates: revoking …' + serial.slice(-6));
      await portal.revoke(team.id, serial);
    });
  }
  appIds() {
    return this.run('App IDs', ['signin'], async job => {
      const [portal, team] = await this.team(job);
      job.status('Reading the App IDs');
      const list = await portal.appIds(team.id);
      return { list: list.map(a => ({ id: a.id, name: a.name, identifier: a.identifier, expires: a.expires })), most: team.free ? portalMod.FREE_APP_IDS : 0 };
    });
  }
  deleteAppId(id) {
    return this.run('App IDs', ['signin'], async job => {
      const [portal, team] = await this.team(job);
      job.status('Deleting the App ID');
      await portal.deleteAppId(team.id, id);
    });
  }

  // --- installing -------------------------------------------------------------------------

  /** What an IPA the user picked is, kept in memory for the install. */
  async pick(bytes) {
    if (this.job) throw new Failure('Another task is running. Wait for it to end.');
    fs.adopt(PICKED, bytes);
    try {
      const found = bundle.peek(PICKED);
      return { name: found.name, id: found.id, version: found.version, size: bytes.length, extensions: found.extensions };
    } catch (e) {
      fs.rmSync(PICKED);
      throw new Failure(`That file isn't an app this can install (${e.message}).`);
    }
  }

  /** Installs `build` (or the picked IPA) on the iPhone, and hands it the pairing and the certificate. */
  install({ udid, build, channel = catalog.STABLE, options = {} }) {
    return this.run('Install', STEPS.filter(s => s !== 'download' || build !== catalog.CUSTOM), async job => {
      job.step('pair');
      return this.withDevice(job, udid, async (session, rec) => {
        const need = catalog.minimumIos(build);
        if (need && parseInt(session.version, 10) < need) throw new Failure(`${catalog.NAMES[build]} needs iOS ${need} or later.`);
        job.step('signin');
        const [portal, team] = await this.team(job);
        let ipa = PICKED;
        if (build !== catalog.CUSTOM) { job.step('download'); ipa = await this.download(job, build, channel, session.version); }
        if (!fs.existsSync(ipa)) throw new Failure('Pick the .ipa file again.');

        job.step('sign');
        const ctx = new install.Context(portal, team, session.udid, session.name, (title, message, choices) => this.ask('choose', { title, message, options: choices }),
          t => job.status(t), (t, p) => job.progress(t, p));
        const known = build === catalog.CUSTOM ? null : build;
        let shared, prepared;
        try {
          shared = await install.shared(ctx);
          prepared = await install.sign(ctx, shared, ipa, known, rec, install.Options.of(options, state.settings()));
        } catch (e) { throw e instanceof install.InstallError || e instanceof portalMod.PortalError || e instanceof bundle.BundleError ? new Failure(guide(e.message)) : e; }

        job.step('install');
        await this.put(job, session, prepared);

        job.step('finish');
        const notes = job.note ? [job.note] : [];
        if (prepared.build) notes.push(...await this.give(job, session, prepared, rec, portal, team, shared.cert));
        if (prepared.memoryRefused && !prepared.increasedMemory) notes.push("Apple didn't add Increased Memory Limit to its profile.");
        if (prepared.watchApps.length) notes.push("Its Apple Watch app was left out: a sideloaded app can't put one on the Watch.");
        const developerMode = await session.developerMode();
        if (developerMode === false) {
          try { await services.developerModeRequest(session, services.SHOW_DEVELOPER_MODE); } catch (e) { log.line('developer mode: ' + e.message); }
        }
        log.line(`install: ${prepared.name} ${prepared.version} is installed`);
        return { name: prepared.name, build: prepared.build || '', notes, developerMode: developerMode !== false, expires: prepared.expires, free: team.free };
      });
    });
  }
  async download(job, build, channel, ios) {
    job.status('Finding the newest ' + catalog.NAMES[build]);
    const MB = n => (n / 1e6).toFixed(1);
    try {
      const release = await catalog.latest(build, channel, ios);
      return await catalog.download(build, channel, release, catalog.keptPath(build, channel), (done, total) => job.progress(
        `Downloading ${MB(done)} of ${MB(total)} MB`, Math.floor(done * 100 / Math.max(total, 1))));
    } catch (e) { throw e instanceof catalog.CatalogError ? new Failure(e.message) : e; }
  }
  async put(job, session, prepared) {
    let before = null;
    try { before = await services.installedApps(session); } catch (e) { log.line('install: no list of the apps before it: ' + e.message); }
    try { await install.install(session, prepared, (stage, pct) => job.progress(stage === 'Sending' ? 'Sending the app to the iPhone' : 'iOS is installing the app', pct)); } catch (e) {
      if (e instanceof install.Unconfirmed && before) {
        const now = await services.installedApps(session).catch(() => []);
        if (install.landed(prepared, before, now)) return;
      }
      throw e instanceof install.InstallError ? new Failure(e.message) : e;
    }
  }
  /** Hands the app what it reads: the pairing and, where it takes one, the certificate and the sign-in. */
  async give(job, session, prepared, rec, portal, team, cert) {
    job.status('Handing over the pairing');
    let signIn = null;
    if ([catalog.ILOADERX, catalog.SIDESTORE, catalog.LIVECONTAINER, catalog.MADEIRA].includes(prepared.build)) {
      const { gs, account } = portal, file = p12.pkcs12(cert.der, cert.key, cert.machineId, 'iBridgeX');
      const a = await gs.lock.run(async () => gs.anisette);
      if (a.adiPb) {
        signIn = new handoff.SignIn(account.email, account.adsid, team.id, account.xcodeToken, Math.floor(account.xcodeExpiryMs / 1000), file, cert.machineId,
          a.keychainId, a.adiPb, anisette.sameLibrary(a.server));
      } else if (prepared.build === catalog.ILOADERX) signIn = new handoff.SignIn('', '', team.id, '', 0, file, cert.machineId, Buffer.alloc(16), Buffer.alloc(0), []);
    }
    const what = new handoff.Signed(prepared.info, prepared.source, prepared.sidestoreExecutable || prepared.executable);
    try { return (await handoff.handOver(session, prepared.build, prepared.bundleId, rec, what, signIn)).notes; } catch (e) {
      if (e.gone) throw e;
      return [`${prepared.name} is installed, but couldn't be given the pairing file (${e.message}). Open it once, then hand the file over from Pairing.`];
    }
  }

  // --- settings -----------------------------------------------------------------------------

  async saveSettings(patch) { state.saveSettings(patch); await fs.settled(); this.changed(); }
  anisette() {
    return { chosen: anisette.chosen() || '', list: anisette.LIST.filter(([, u]) => anisette.library(u) !== anisette.ANDROID).map(([name, url]) => ({ name, url, own: false }))
      .concat(anisette.added().filter(u => !anisette.NAMES.has(u)).map(url => ({ name: url.replace(/^https?:\/\//, ''), url, own: true }))) };
  }
  async chooseAnisette(url) {
    url = String(url || '').trim().replace(/\/+$/, '');
    if (url) {
      if (!/^https:\/\/[^\s/]+/.test(url)) throw new Failure("An anisette server's address starts with https://");
      const { anisette_servers: own } = state.settings();
      if (!anisette.NAMES.has(url) && !own.includes(url)) state.saveSettings({ anisette_servers: own.concat(url) });
    }
    anisette.choose(url);
    await fs.settled();
    this.changed();
  }
  async removeAnisette(url) {
    const s = state.settings();
    await this.saveSettings({ anisette_servers: s.anisette_servers.filter(u => u !== url), anisette: s.anisette === url ? '' : s.anisette });
  }
  /** Deletes everything kept on this Mac by iBridgeX. The pairing macOS keeps stays. */
  async reset() {
    if (this.job) throw new Failure('Another task is running. Wait for it to end.');
    for (const f of fs.all()) fs.rmSync(f);
    this.pair_ = this.team_ = null;
    await fs.settled();
    this.changed();
  }
  log() { return log.recent(); }
}

/** Apple's refusals that need something from the user, with what. */
function guide(message) {
  if (/\b1102\b/.test(message)) return message + " Apple's developer services aren't available to this Apple Account: use another one.";
  if (/\b2160\b/.test(message)) return message + ' Verify your email at account.apple.com, then try again.';
  return message;
}

module.exports = { App, Failure, Cancelled };
