'use strict';
// Apple's sign-in and developer services, an anisette server and GitHub's
// downloads, as far as an install asks of them. `handle` answers one request;
// `proxy` puts it all behind an HTTPS proxy, for curl.

const nc = require('node:crypto'), http = require('node:http'), tls = require('node:tls'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fresh } = require('./load');

const EMAIL = 'prova@example.com', PASSWORD = 'giusta', CODE = '123456', TEAM = 'TEAM123456', ANISETTE = 'anisette.lillq.me';
const CLIENT = '<MacBookPro15,1> <Mac OS X;14.5;23F79> <com.apple.AuthKit/1 (com.apple.akd/1.0)>';

class FakeApple {
  constructor({ twoFactor = true, certificates = 0, teams = 1, ipa = null } = {}) {
    this.load = fresh();
    this.B = this.load('node/buffer.js').Buffer; this.plist = this.load('engine/plist.js'); this.der = this.load('engine/der.js'); this.srp = this.load('engine/srp.js');
    this.trusted = !twoFactor; this.ipa = ipa; this.calls = []; this.devices = []; this.appIds = []; this.groups = []; this.sessionKey = nc.randomBytes(32); this.features = new Map();
    this.teamList = Array.from({ length: teams }, (_, i) => ({ teamId: i ? 'TEAM00000' + i : TEAM, name: i ? 'Altro ' + i : 'Prova (Personal Team)', type: 'Individual', memberships: [{ name: 'Xcode Free Provisioning Program' }] }));
    this.certs = Array.from({ length: certificates }, (_, i) => this.certificate(nc.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'pkcs1', format: 'der' }), 'Vecchio Mac ' + (i + 1)));
  }
  view(b) { return this.B.from(b); }

  /** A development certificate for `pkcs1`, naming Apple's G3 as its issuer (signed with a key of ours). */
  certificate(pkcs1, machineName) {
    const { der } = this, issuer = der.certInfo(this.load('engine/resources.js').get('AppleWWDRCAG3.cer')).subject, serial = nc.randomBytes(8);
    serial[0] = serial[0] & 0x7f | 1;
    const name = (o, v) => der.setOf(der.seq(der.oid(o), der.utf8(v)));
    const alg = der.seq(der.oid('1.2.840.113549.1.1.11'), der.null()), now = Math.floor(Date.now() / 1000);
    const tbs = der.seq(der.ctx(0, der.integer(2)), der.integer(BigInt('0x' + serial.toString('hex'))), alg, issuer, der.seq(der.utcTime(now - 100), der.utcTime(now + 7 * 86400)),
      der.seq(name('2.5.4.3', 'iPhone Developer: ' + EMAIL + ' (XYZ)'), name('2.5.4.11', TEAM)), der.seq(der.seq(der.oid('1.2.840.113549.1.1.1'), der.null()), der.bits(this.view(pkcs1))));
    this.ca = this.ca || nc.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const cert = der.seq(tbs, alg, der.bits(this.view(nc.sign('sha256', tbs, this.ca))));
    return { certificateId: nc.randomUUID(), serialNumber: serial.toString('hex').toUpperCase(), name: 'iOS Development', machineName, machineId: nc.randomUUID().toUpperCase(),
      certContent: cert, expirationDate: new Date((now + 7 * 86400) * 1000), certificateType: { name: 'iOS Development', certificateTypeDisplayId: '83Q87W3TGH', platform: 'ios' }, certificatePlatform: 'ios' };
  }

  async handle({ method, url, headers, body }) {
    const u = new URL(url), h = Object.fromEntries(headers.map(([k, v]) => [k.toLowerCase(), v]));
    this.calls.push(method + ' ' + u.host + u.pathname);
    const plist = v => ({ status: 200, headers: [['Content-Type', 'text/x-xml-plist']], body: Buffer.from(this.plist.dumpsXml(v)) });
    const json = (v, status = 200) => ({ status, headers: [['Content-Type', 'application/json']], body: Buffer.from(JSON.stringify(v)) });
    if (u.host === 'servers.sidestore.io') return json({ servers: [] });
    if (u.host === ANISETTE) {
      if (u.pathname === '/v3/client_info') return json({ client_info: CLIENT, user_agent: 'akd/1.0 CFNetwork/1494 Darwin/23.4.0' });
      if (u.pathname === '/v3/get_headers') return json({ result: 'Headers', 'X-Apple-I-MD': 'otp', 'X-Apple-I-MD-M': 'machine', 'X-Apple-I-MD-RINFO': '17106176' });
    }
    if (u.host === 'gsa.apple.com') {
      if (u.pathname.endsWith('/lookup')) {
        const at = 'https://gsa.apple.com/';
        return plist({ urls: { gsService: at + 'gs', trustedDeviceSecondaryAuth: at + 'send', secondaryAuth: at + 'auth', validateCode: at + 'validate', midStartProvisioning: at + 'start', midFinishProvisioning: at + 'finish' } });
      }
      if (u.pathname === '/start') return plist({ Response: { spim: 'c3BpbQ==', Status: { ec: 0 } } });
      if (u.pathname === '/finish') return plist({ Response: { ptm: 'cHRt', tk: 'dGs=', Status: { ec: 0 } } });
      if (u.pathname === '/send') return { status: 200, headers: [], body: Buffer.alloc(0) };
      if (u.pathname === '/auth') return json({ trustedPhoneNumbers: [{ id: 1, numberWithDialCode: '+39 ••• ••• ••12', pushMode: 'sms' }], noTrustedDevices: false });
      if (u.pathname === '/validate') { const ok = h['security-code'] === CODE; if (ok) this.trusted = true; return plist({ Status: { ec: ok ? 0 : -21669 } }); }
      if (u.pathname === '/gs') return plist({ Response: this.grandSlam(this.plist.loads(this.view(body)).Request) });
    }
    if (u.host === 'developerservices2.apple.com') {
      if (h['x-apple-gs-token'] !== 'xcode-token') return plist({ resultCode: 1100, resultString: 'expired' });
      if (method === 'PATCH') { this.features.set(u.pathname.split('/').pop(), true); return json({}); }
      return plist(this.portal(/\/(\w+)\.action$/.exec(u.pathname)[1], this.plist.loads(this.view(body))));
    }
    if (u.host === 'github.com') {
      if (u.pathname.includes('/releases/latest/download/')) return { status: 302, headers: [['Location', url.replace('/latest/download/', '/download/v9.8.7/')]], body: Buffer.alloc(0) };
      return { status: 302, headers: [['Location', 'https://release-assets.githubusercontent.com/x.ipa?sig=1']], body: Buffer.alloc(0) };
    }
    if (u.host === 'release-assets.githubusercontent.com') return { status: 200, headers: [['Content-Type', 'application/octet-stream'], ['Content-Length', String(this.ipa.length)]], body: this.ipa };
    return { status: 404, headers: [], body: Buffer.from('nothing at ' + url) };
  }

  grandSlam(r) {
    const { srp } = this;
    if (r.o === 'init') {
      const salt = this.view(nc.randomBytes(16)), pin = nc.createHash('sha256').update(PASSWORD).digest();
      this.server = new srp.Server(srp.GRANDSLAM, this.view(Buffer.from(EMAIL)), salt, srp.xWithoutUser(srp.GRANDSLAM, salt, this.view(nc.pbkdf2Sync(pin, salt, 1000, 32, 'sha256'))));
      this.a = r.A2k;
      return { s: salt, B: this.server.public(), i: 1000, c: 'c', sp: 's2k', Status: { ec: 0 } };
    }
    if (r.o === 'complete') {
      const s = this.server.process(this.a);
      if (!s.clientProof.equals(r.M1)) return { Status: { ec: -20101, em: 'Your Apple ID or password was incorrect.' } };
      const mac = label => nc.createHmac('sha256', s.premaster).update(label).digest();
      const c = nc.createCipheriv('aes-256-cbc', mac('extra data key:'), mac('extra data iv:').subarray(0, 16));
      const spd = this.plist.dumpsXml({ adsid: '000123', GsIdmsToken: 'idms', sk: this.view(this.sessionKey), c: this.view(Buffer.from('cookie')), fn: 'Nome', ln: 'Cognome' });
      return { M2: s.serverProof, spd: this.view(Buffer.concat([c.update(spd), c.final()])), Status: this.trusted ? { ec: 0 } : { ec: 0, au: 'trustedDeviceSecondaryAuth' } };
    }
    const want = nc.createHmac('sha256', this.sessionKey).update('apptokens000123com.apple.gs.xcode.auth').digest();
    if (!want.equals(r.checksum) || r.t !== 'idms') return { Status: { ec: -22406, em: 'refused' } };
    const token = this.plist.dumpsXml({ 'status-code': 200, t: { 'com.apple.gs.xcode.auth': { token: 'xcode-token', expiry: Date.now() + 86400000 } } });
    const iv = nc.randomBytes(16), c = nc.createCipheriv('aes-256-gcm', this.sessionKey, iv);
    c.setAAD(Buffer.from('XYZ'));
    return { et: this.view(Buffer.concat([Buffer.from('XYZ'), iv, c.update(token), c.final(), c.getAuthTag()])), Status: { ec: 0 } };
  }

  portal(what, q) {
    const ok = v => Object.assign({ resultCode: 0 }, v);
    const app = id => this.appIds.find(a => a.appIdId === id);
    switch (what) {
      case 'listTeams': return ok({ teams: this.teamList });
      case 'listDevices': return ok({ devices: this.devices });
      case 'addDevice': this.devices.push({ deviceNumber: q.deviceNumber, name: q.name }); return ok({});
      case 'listAllDevelopmentCerts': return ok({ certificates: this.certs });
      case 'submitDevelopmentCSR': {
        if (this.certs.length >= 2) return { resultCode: 7460, userString: 'You already have a current iOS Development certificate or a pending certificate request.' };
        const file = path.join(os.tmpdir(), 'ibx-csr-' + process.pid), r = (...a) => spawnSync('openssl', ['req', '-in', file, '-noout', ...a], { encoding: 'utf8' });
        fs.writeFileSync(file, q.csrContent);
        if (r('-verify').status !== 0) return { resultCode: 1, userString: 'bad CSR' };
        const key = nc.createPublicKey(r('-pubkey').stdout);
        fs.unlinkSync(file);
        const cert = Object.assign(this.certificate(key.export({ type: 'pkcs1', format: 'der' }), q.machineName), { machineId: q.machineId });
        this.certs.push(cert);
        return ok({ certRequest: { certRequestId: cert.certificateId } });
      }
      case 'revokeDevelopmentCert': this.certs = this.certs.filter(c => c.serialNumber !== q.serialNumber); return ok({});
      case 'listAppIds': return ok({ appIds: this.appIds });
      case 'addAppId': { const a = { appIdId: 'ID' + (this.appIds.length + 1), identifier: q.identifier, name: q.name, features: {}, expirationDate: new Date(Date.now() + 7 * 86400000) }; this.appIds.push(a); return ok({ appId: a }); }
      case 'updateAppId': app(q.appIdId).features.APG3427HIY = q.APG3427HIY; return ok({ appId: app(q.appIdId) });
      case 'deleteAppId': this.appIds = this.appIds.filter(a => a.appIdId !== q.appIdId); return ok({});
      case 'listApplicationGroups': return ok({ applicationGroupList: this.groups });
      case 'addApplicationGroup': { const g = { identifier: q.identifier, name: q.name, applicationGroup: 'G' + this.groups.length }; this.groups.push(g); return ok({ applicationGroup: g }); }
      case 'assignApplicationGroupToAppId': return ok({});
      case 'downloadTeamProvisioningProfile': {
        const a = app(q.appIdId), e = { 'application-identifier': TEAM + '.' + a.identifier, 'get-task-allow': true, 'com.apple.developer.team-identifier': TEAM, 'keychain-access-groups': [TEAM + '.*'] };
        if (this.features.get(a.appIdId)) e['com.apple.developer.kernel.increased-memory-limit'] = true;
        const p = this.plist.dumpsXml({ Entitlements: e, ExpirationDate: new Date(Date.now() + 7 * 86400000), Name: a.name, UUID: nc.randomUUID() });
        return ok({ provisioningProfile: { encodedProfile: this.view(Buffer.concat([Buffer.from('CMS'), p, Buffer.from('CMS')])) } });
      }
      default: return { resultCode: 1, userString: 'no ' + what };
    }
  }

  /** As http.use takes it. */
  relay() {
    return async r => {
      const a = await this.handle({ ...r, body: r.body && Buffer.from(r.body) });
      const parts = [];
      for (let i = 0; i < a.body.length; i += 1 << 16) parts.push(new Uint8Array(a.body.subarray(i, i + 65536)));
      return { status: a.status, headers: a.headers, body: { read: async () => (parts.length ? { value: parts.shift(), done: false } : { done: true }), cancel: async () => {} } };
    };
  }

  /** An HTTPS proxy that answers for every host, and the authority to trust for it: {port, ca, close}. */
  async proxy(dir) {
    const at = f => path.join(dir, f), run = (...a) => { const r = spawnSync('openssl', a, { encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Test CA', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', at('ca.key'), '-out', at('ca.pem'));
    fs.writeFileSync(at('ext'), 'authorityKeyIdentifier=keyid\nsubjectAltName=' + ['gsa.apple.com', 'developerservices2.apple.com', 'github.com', 'release-assets.githubusercontent.com', 'servers.sidestore.io', ANISETTE].map(n => 'DNS:' + n).join(','));
    run('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=test', '-keyout', at('s.key'), '-out', at('s.csr'));
    run('x509', '-req', '-in', at('s.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-days', '2', '-extfile', at('ext'), '-out', at('s.pem'));
    const context = { key: fs.readFileSync(at('s.key')), cert: fs.readFileSync(at('s.pem')), isServer: true };
    const inner = http.createServer(async (q, s) => {
      const parts = [];
      for await (const p of q) parts.push(p);
      const pairs = [];
      for (let i = 0; i < q.rawHeaders.length; i += 2) pairs.push([q.rawHeaders[i], q.rawHeaders[i + 1]]);
      const a = await this.handle({ method: q.method, url: 'https://' + q.headers.host + q.url, headers: pairs, body: Buffer.concat(parts) });
      s.writeHead(a.status, Object.fromEntries(a.headers));
      s.end(q.method === 'HEAD' ? undefined : a.body);
    });
    // The anisette server's provisioning: three questions, then an identity.
    inner.on('upgrade', (q, socket) => {
      const say = ['GiveIdentifier', 'GiveStartProvisioningData', 'GiveEndProvisioningData', 'ProvisioningSuccess'];
      const next = () => { const d = Buffer.from(JSON.stringify({ result: say.shift(), cpim: 'Y3BpbQ==', adi_pb: 'YWRp' })); socket.write(Buffer.concat([Buffer.from([0x81, d.length]), d])); };
      socket.on('error', () => {}).on('data', d => { if ((d[0] & 15) === 1 && say.length) next(); else if ((d[0] & 15) === 8) socket.end(); });
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '
        + nc.createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
      next();
    });
    const outer = http.createServer((q, s) => s.writeHead(400).end()).on('connect', (q, socket) => {
      socket.on('error', () => {});
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      inner.emit('connection', new tls.TLSSocket(socket, context).on('error', () => {}));
    });
    await new Promise(r => outer.listen(0, '127.0.0.1', r));
    return { port: outer.address().port, ca: at('ca.pem'), close: () => { outer.closeAllConnections(); inner.closeAllConnections(); outer.close(); } };
  }
}

module.exports = { FakeApple, EMAIL, PASSWORD, CODE, TEAM, ANISETTE, CLIENT };
