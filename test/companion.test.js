'use strict';
// The Companion itself: who it answers, what it passes on, how it starts and stops.
const test = require('node:test'), assert = require('node:assert'), http = require('node:http'), net = require('node:net'), fs = require('node:fs'), path = require('node:path');
const { start } = require('./start');
const { load } = require('./load');

const ask = (port, url, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
  const q = http.request({ host: '127.0.0.1', port, path: url, method, headers: Object.assign({ Host: '127.0.0.1:' + port }, body ? { 'Content-Length': Buffer.byteLength(body) } : {}, headers) }, r => {
    const parts = []; r.on('data', d => parts.push(d)).on('end', () => ok({ status: r.statusCode, headers: r.headers, body: Buffer.concat(parts) })).on('error', no);
  }).on('error', no);
  q.end(body);
});
const parts = r => { const [, port, key] = /:(\d+)\/#(.+)$/.exec(r.url); return { port: +port, key }; };

test('the Companion', async t => {
  const s = await start({ phone: { pending: 0 }, apple: { ipa: require('node:crypto').randomBytes(3e6) } }), first = await s.run();
  t.after(() => s.close(first));
  assert.ok(first.url, first.out);
  const { port, key } = parts(first), X = { 'X-Key': key };

  await t.test('serves the page, whole and to this address alone', async () => {
    const r = await ask(port, '/');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    assert.ok(!r.body.includes(key));
    for (const [, name] of r.body.toString().matchAll(/(?:src|href|data-engine)="([\w-]+\.(?:js|css|svg|png|webmanifest)[^"]*)"/g)) assert.equal((await ask(port, '/' + name)).status, 200, name);
    assert.equal((await ask(port, '/img/iloaderx.png')).status, 200);
    assert.equal((await ask(port, '/companion.pl')).status, 404);
    assert.equal((await ask(port, '/../home/data')).status, 404);
    assert.equal((await ask(port, '/', { headers: { Host: 'evil.example:' + port } })).status, 403);
  });
  await t.test('answers only who has the key, from its own page', async () => {
    for (const p of ['/api/hello', '/api/store', '/api/fetch', '/api/quit']) {
      assert.equal((await ask(port, p, { method: 'POST' })).status, 403, p);
      assert.equal((await ask(port, p, { method: 'POST', headers: { 'X-Key': key.replace(/.$/, c => (c === '0' ? '1' : '0')) } })).status, 403, p);
      assert.equal((await ask(port, p, { headers: { ...X, Origin: 'https://evil.example' } })).status, 403, p);
    }
    assert.equal((await ask(port, '/api/usbmux?' + key, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'YQ==' } })).status, 400);
    const hello = JSON.parse((await ask(port, '/api/hello', { headers: X })).body);
    assert.deepEqual([hello.version, hello.usbmuxd], [require('../build').VERSION, 1]);
  });
  await t.test('keeps files in its folder and nowhere else', async () => {
    const data = Buffer.from([0, 1, 10, 13, 255, 128]);
    assert.equal((await ask(port, '/api/store/devices/A-1/pairing.plist', { method: 'PUT', headers: X, body: data })).status, 200);
    assert.deepEqual((await ask(port, '/api/store/devices/A-1/pairing.plist', { headers: X })).body, data);
    assert.deepEqual(JSON.parse((await ask(port, '/api/store', { headers: X })).body), ['devices/A-1/pairing.plist']);
    const file = path.join(s.dir, 'home/data/devices/A-1/pairing.plist');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(s.dir, 'home/data')).mode & 0o777, 0o700);
    for (const bad of ['../x', '..%2fx', 'a/../../x', '%2e%2e/x', '.hidden', 'a//b', '%2Fetc%2Fpasswd', 'a%00b', 'a%0a']) assert.equal((await ask(port, '/api/store/' + bad, { method: 'PUT', headers: X, body: 'x' })).status, 400, bad);
    assert.equal((await ask(port, '/api/store/devices/A-1/pairing.plist', { method: 'DELETE', headers: X })).status, 200);
    assert.equal((await ask(port, '/api/store/devices/A-1/pairing.plist', { headers: X })).status, 404);
  });
  await t.test('passes requests on, and what comes back as it is', async () => {
    const { Companion } = load('cable/companion.js'), c = new Companion('http://127.0.0.1:' + port, key);
    const seen = [], handle = s.apple.handle.bind(s.apple);
    s.apple.handle = async r => { seen.push(r); return handle(r); };
    const read = async r => { const out = []; for (;;) { const { value, done } = await r.body.read(); if (done) return Buffer.concat(out); out.push(Buffer.from(value)); } };
    const body = Buffer.from('\0"\\\nè\r\n@file');
    const r = await c.relay({ method: 'POST', url: 'https://gsa.apple.com/start?a=1&b=[2]', headers: [['X-Quote', 'a"b\\c'], ['X-Empty', ''], ['User-Agent', 'akd/1.0']], body: load('node/buffer.js').Buffer.from(body) }).catch(e => e);
    assert.equal(r.status, undefined === r.status ? r.message : 200);
    const got = Object.fromEntries(seen[0].headers.map(([k, v]) => [k.toLowerCase(), v]));
    assert.deepEqual([got['x-quote'], got['x-empty'], got['user-agent'], seen[0].url], ['a"b\\c', '', 'akd/1.0', 'https://gsa.apple.com/start?a=1&b=[2]']);
    assert.deepEqual(seen[0].body, body);
    assert.ok(!got.expect);
    const big = await c.relay({ method: 'GET', url: 'https://release-assets.githubusercontent.com/x', headers: [] });
    assert.deepEqual(await read(big), s.apple.ipa);
    const moved = await c.relay({ method: 'HEAD', url: 'https://github.com/a/b/releases/latest/download/x.ipa', headers: [] });
    assert.equal(moved.status, 302); assert.match(moved.headers.find(([k]) => /^location$/i.test(k))[1], /v9\.8\.7/);
    await assert.rejects(c.relay({ method: 'GET', url: 'https://nessuno.example/', headers: [] }), /certificate|SSL|subject/i);
    assert.equal((await ask(port, '/api/fetch', { method: 'POST', headers: X, body: '{"method":"GET","url":"file:///etc/passwd","headers":[],"body":false}\n' })).status, 400);
    assert.equal((await ask(port, '/api/fetch', { method: 'POST', headers: X, body: JSON.stringify({ method: 'GET', url: 'https://github.com/', headers: [['A', 'b\noutput = "/tmp/x"']], body: false }) + '\n' })).status, 400);
  });
  await t.test('a second start shows the first one\'s page', async () => {
    const again = await s.run();
    await new Promise(r => (again.code === null ? again.child.on('close', r) : r()));
    assert.match(again.out, /running already/);
  });
  await t.test('stops when the page says so, and downloads nothing twice', async () => {
    assert.equal((await ask(port, '/api/quit', { method: 'POST', headers: X })).status, 200);
    await new Promise(r => (first.code === null ? first.child.on('close', r) : r()));
    await assert.rejects(ask(port, '/'));
    s.asked.length = 0;
    const next = await s.run();
    assert.ok(next.url && next.url !== first.url);
    assert.deepEqual(s.asked, ['companion.sh', 'companion.pl']);
    process.kill(-next.child.pid, 'SIGINT');
    await new Promise(r => (next.code === null ? next.child.on('close', r) : r()));
    // A file of the site changed by someone else is not served, nor run.
    fs.rmSync(path.join(s.dir, 'home/site/engine.js'));
    s.instead.set('engine.js', 'alert(1)');
    const refused = await s.run();
    assert.equal(refused.url, null); assert.match(refused.out, /Couldn't download the page \(engine\.js\)/);
    s.instead.set('companion.pl', 'print "no"');
    assert.match((await s.run()).out, /isn't the published version/);
  });
});
