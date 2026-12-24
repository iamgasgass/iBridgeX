'use strict';
// The iPhone's Companion itself: who it answers, what it passes on, how it starts and stops.
const test = require('node:test'), assert = require('node:assert'), http = require('node:http'), fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const { start } = require('./start');
const { load } = require('./load');

const ask = (port, url, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
  const q = http.request({ host: '127.0.0.1', port, path: url, method, headers: { Host: '127.0.0.1:' + port, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...headers } }, r => {
    const parts = []; r.on('data', d => parts.push(d)).on('end', () => ok({ status: r.statusCode, headers: r.headers, body: Buffer.concat(parts) })).on('error', no);
  }).on('error', no).on('upgrade', (r, s) => { s.destroy(); ok({ status: 101 }); });
  q.end(body);
});

test('the iPhone\'s Companion', async t => {
  const s = await start({ ios: '27.0', apple: { ipa: require('node:crypto').randomBytes(3e6) } }), first = await s.run();
  t.after(() => s.close(first));
  assert.ok(first.url, first.out);
  const [, port, key] = /:(\d+)\/(\w+)$/.exec(first.url), X = { 'X-Key': key };
  const socket = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'YQ==', 'Sec-WebSocket-Version': '13' }, Origin = 'http://127.0.0.1:' + port;

  await t.test('serves the page, whole and to this address alone', async () => {
    const r = await ask(port, '/');
    assert.equal(r.status, 200); assert.match(r.headers['content-security-policy'], /script-src 'self'/); assert.ok(!r.body.includes(key));
    for (const [, name] of r.body.toString().matchAll(/(?:src|href|data-engine)="([\w-]+\.(?:js|css|svg|png|webmanifest)[^"]*)"/g)) assert.equal((await ask(port, '/' + name)).status, 200, name);
    for (const p of ['/companion.py', '/../home/data', '/%2e%2e/x']) assert.equal((await ask(port, p)).status, 404, p);
    assert.equal((await ask(port, '/', { headers: { Host: 'evil.example:' + port } })).status, 403);
  });
  await t.test('opens at an address a-Shell\'s browser leaves as it is', async () => {
    // It percent-encodes what a query may not hold (ExtraCommands.swift, openurl_main), and shows nothing for a 4xx.
    assert.match(first.url, /^[A-Za-z0-9:/.]+$/);
    const r = await ask(port, new URL(first.url).pathname);
    assert.equal(r.status, 200); assert.match(r.body.toString(), /<title>iBridgeX/);
    assert.equal((await ask(port, '/' + '0'.repeat(48))).status, 404);
    assert.equal((await ask(port, '/api/open', { method: 'POST', headers: X, body: 'https://evil.example/' })).status, 400);
    for (const [, href] of (fs.readFileSync(path.join(__dirname, '../site/page.js'), 'utf8')).matchAll(/link\('[^']+', '([^']+)'\)/g)) assert.equal((await ask(port, '/api/open', { method: 'POST', headers: X, body: href })).status, 200, href);
  });
  await t.test('takes the place of a Companion of another version', async () => {
    const home = fs.mkdtempSync(path.join(s.dir, 'old-')), env = { IBRIDGEX_HOME: home, IBRIDGEX_NO_OPEN: '1' }, py = fs.readFileSync(path.join(s.dir, 'dist/companion.py'), 'utf8'), old = path.join(home, 'old.py');
    fs.writeFileSync(old, py.replace(/^VERSION = .*$/m, 'VERSION = "0.9"'));
    const { spawn } = require('node:child_process'), child = spawn('python3', [old], { env: { ...s.env, ...env } });
    const before = await new Promise(r => { let o = ''; child.stdout.on('data', d => { o += d; const m = /http:\S+/.exec(o); if (m) r(m[0]); }); }), gone = new Promise(r => child.on('close', r));
    const now = await s.run(env);
    await gone;
    assert.ok(now.url && now.url !== before, now.out);
    assert.equal(fs.readFileSync(path.join(home, 'running'), 'utf8'), now.url);
    await ask(/:(\d+)\//.exec(now.url)[1], '/api/quit', { method: 'POST', headers: { 'X-Key': now.url.split('/').pop() } });
  });
  await t.test('answers only who has the key, from its own page', async () => {
    for (const p of ['/api/hello', '/api/store', '/api/fetch', '/api/network', '/api/mdns', '/api/ports/49152', '/api/quit']) {
      assert.equal((await ask(port, p, { method: 'POST' })).status, 403, p);
      assert.equal((await ask(port, p, { headers: { ...X, Origin: 'https://evil.example' } })).status, 403, p);
    }
    for (const p of ['/api/tcp/' + s.iphone.port, '/api/loopback', '/api/host']) {
      assert.equal((await ask(port, p, { headers: { ...socket, Origin } })).status, 403, p);
      assert.equal((await ask(port, p + '?' + key, { headers: { ...socket, Origin: 'https://evil.example' } })).status, 403, p);
      assert.equal((await ask(port, p + '?' + key, { headers: socket })).status, 400, p);
      assert.equal((await ask(port, p + '?' + key, { headers: { ...socket, Origin } })).status, 101, p);
    }
    for (const p of ['/api/tcp/0', '/api/tcp/65536', '/api/tcp/1x', '/api/tcp/']) assert.equal((await ask(port, p + '?' + key, { headers: { ...socket, Origin } })).status, 404, p);
    assert.deepEqual(JSON.parse((await ask(port, '/api/hello', { headers: X })).body), { version: require('../build').VERSION, ios: '27.0' });
  });
  await t.test('keeps files in its folders and nowhere else', async () => {
    const data = Buffer.from([0, 1, 10, 13, 255, 128]);
    assert.equal((await ask(port, '/api/store/devices/A-1/pairing.plist', { method: 'PUT', headers: X, body: data })).status, 200);
    assert.deepEqual((await ask(port, '/api/store/devices/A-1/pairing.plist', { headers: X })).body, data);
    assert.equal(fs.statSync(path.join(s.dir, 'home/data/devices/A-1/pairing.plist')).mode & 0o777, 0o600);
    for (const bad of ['../x', '..%2fx', 'a/../../x', '%2e%2e/x', '.hidden', 'a//b', '%2Fetc%2Fpasswd', 'a%00b', 'a%0a']) assert.equal((await ask(port, '/api/store/' + bad, { method: 'PUT', headers: X, body: 'x' })).status, 400, bad);
    for (const bad of ['a/b', '..', '.x', '%2e%2e%2fx', 'a%0a']) assert.equal((await ask(port, '/api/files/' + bad, { method: 'PUT', headers: X, body: 'x' })).status, 404, bad);
    assert.equal((await ask(port, '/api/store/devices/A-1/pairing.plist', { method: 'DELETE', headers: X })).status, 200);
    assert.equal((await ask(port, '/api/store/devices/A-1/pairing.plist', { headers: X })).status, 404);
  });
  await t.test('passes requests on, and what comes back as it is', async () => {
    const { Companion } = load('cable/companion.js'), c = new Companion('http://127.0.0.1:' + port, key), seen = [], handle = s.apple.handle.bind(s.apple);
    s.apple.handle = async r => { seen.push(r); return handle(r); };
    const body = Buffer.from('\0"\\\nè\r\n@file');
    await c.relay({ method: 'POST', url: 'https://gsa.apple.com/start?a=1&b=[2]', headers: [['X-Quote', 'a"b\\c'], ['X-Empty', ''], ['User-Agent', 'akd/1.0']], body: load('node/buffer.js').Buffer.from(body) });
    const got = Object.fromEntries(seen[0].headers.map(([k, v]) => [k.toLowerCase(), v]));
    assert.deepEqual([got['x-quote'], got['x-empty'], got['user-agent'], seen[0].url, got['accept-encoding']], ['a"b\\c', '', 'akd/1.0', 'https://gsa.apple.com/start?a=1&b=[2]', undefined]);
    assert.deepEqual(seen[0].body, body);
    const big = await c.relay({ method: 'GET', url: 'https://release-assets.githubusercontent.com/x', headers: [] }), out = [];
    for (;;) { const { value, done } = await big.body.read(); if (done) break; out.push(Buffer.from(value)); }
    assert.deepEqual(Buffer.concat(out), s.apple.ipa);
    assert.equal((await c.relay({ method: 'HEAD', url: 'https://github.com/a/b/releases/latest/download/x.ipa', headers: [] })).status, 302);
    await assert.rejects(c.relay({ method: 'GET', url: 'https://nessuno.example/', headers: [] }), /certificate/i);
    for (const bad of [{ url: 'file:///etc/passwd' }, { url: 'https://u@github.com/' }, { headers: [['A', 'b\nC: d']] }, { method: 'CONNECT' }]) {
      assert.equal((await ask(port, '/api/fetch', { method: 'POST', headers: X, body: JSON.stringify({ method: 'GET', url: 'https://github.com/', headers: [], body: false, ...bad }) + '\n' })).status, 400, JSON.stringify(bad));
    }
  });
  await t.test('a second start shows the first one\'s page; it stops when told, and downloads nothing twice', async () => {
    const again = await s.run();
    if (again.code === null) await new Promise(r => again.child.on('close', r));
    assert.match(again.out, /running already/);
    assert.equal((await ask(port, '/api/quit', { method: 'POST', headers: X })).status, 200);
    if (first.code === null) await new Promise(r => first.child.on('close', r));
    s.asked.length = 0;
    const next = await s.run();
    t.after(() => { try { process.kill(-next.child.pid); } catch (e) { /* gone */ } });
    assert.ok(next.url && next.url !== first.url);
    assert.deepEqual(s.asked, ['iphone.sh', 'companion.py']);
    await ask(/:(\d+)\//.exec(next.url)[1], '/api/quit', { method: 'POST', headers: { 'X-Key': next.url.split('/').pop() } });
    if (next.code === null) await new Promise(r => next.child.on('close', r));
    // A file that isn't the published one is never served; nor is another companion.py run.
    fs.rmSync(path.join(s.dir, 'home/site'), { recursive: true });
    s.instead.set('page.js', 'alert(1)');
    assert.match((await s.run()).out, /Couldn't download the page \(page\.js\)/);
    s.instead.set('companion.py', 'print("evil")'); fs.unlinkSync(path.join(s.dir, 'home/companion.py'));
    const bad = await s.run();
    assert.match(bad.out, /not the published version/); assert.ok(!bad.out.includes('evil'));
  });
  await t.test('says what it is for outside a-Shell, and closes no window', () => {
    const text = fs.readFileSync(path.join(__dirname, '../site/iphone.sh'), 'utf8').replace(/^\s*#.*$/gm, '');
    assert.doesNotMatch(text, /\bexit\b|<<|\bcd\b/);
    assert.match(spawnSync('sh', [path.join(s.dir, 'dist/iphone.sh')], { env: { PATH: process.env.PATH, HOME: s.dir }, encoding: 'utf8' }).stdout, /for a-Shell/);
  });
});
