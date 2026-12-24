'use strict';
// The real Companion, from its one line: companion.sh from a site here,
// macOS's Perl and curl's stand-ins on this machine, a simulated iPhone on
// "usbmuxd", a simulated Apple behind a proxy.
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const { build, DIST } = require('../build');
const { FakeIphone } = require('./fake-iphone');
const { FakeApple } = require('./fake-apple');

async function start({ phone = {}, apple = {}, home = null } = {}) {
  build();
  const dir = home || fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-')), iphone = new FakeIphone(phone), fake = new FakeApple(apple), asked = [], instead = new Map();
  await iphone.listen(path.join(dir, 'mux'));
  const proxy = await fake.proxy(dir);
  const site = http.createServer((q, s) => {
    const name = q.url.split('?')[0].slice(1) || 'index.html', f = path.join(DIST, name);
    asked.push(name);
    if (instead.has(name)) s.end(instead.get(name)); else if (fs.existsSync(f)) s.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream' }).end(fs.readFileSync(f)); else s.writeHead(404).end();
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${site.address().port}`;
  const env = { PATH: process.env.PATH, HOME: dir, LANG: 'C', IBRIDGEX_SITE: at, IBRIDGEX_HOME: path.join(dir, 'home'), IBRIDGEX_NO_OPEN: '1', USBMUXD_SOCKET_ADDRESS: 'UNIX:' + path.join(dir, 'mux'),
    HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, CURL_CA_BUNDLE: proxy.ca };
  /** Runs the line: {out, url, code, child}, at its page's address or its end. */
  const run = (more = {}) => new Promise(resolve => {
    const child = spawn('sh', ['-c', `curl -fsSL ${at}/companion.sh | sh`], { env: Object.assign({}, env, more), detached: true }), r = { out: '', url: null, child, code: null };
    const hear = d => { r.out += d; const m = /http:\/\/127\.0\.0\.1:\d+\/#[0-9a-f]{48}/.exec(r.out); if (m && !r.url) { r.url = m[0]; resolve(r); } };
    child.stdout.on('data', hear); child.stderr.on('data', hear);
    child.on('close', code => { r.code = code; resolve(r); });
  });
  const close = async (...runs) => {
    for (const r of runs) if (r.code === null) { try { process.kill(-r.child.pid, 'SIGTERM'); } catch (e) { /* gone */ } }
    await iphone.close(); proxy.close(); site.closeAllConnections(); site.close();
    if (!home) fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, iphone, apple: fake, proxy, site: at, asked, instead, run, close };
}
module.exports = { start };
