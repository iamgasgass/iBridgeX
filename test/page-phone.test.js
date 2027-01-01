'use strict';
// The page as the iPhone shows it, in a real browser of its size, on the real
// Companion in Python: from the line in a-Shell to an app installed.
const test = require('node:test'), assert = require('node:assert'), path = require('node:path'), fs = require('node:fs');
const { start } = require('./start');
const { EMAIL, PASSWORD, TEAM } = require('./fake-apple');
const { UDID } = require('./fake-iphone');
const ipas = require('./ipa'), { load } = require('./load');
let playwright = null;
try { playwright = require('playwright'); } catch (e) { /* skipped */ }

async function open(t, options, env) {
  const s = await start(options), shell = await s.run(env);
  assert.ok(shell.url, shell.out);
  const browser = await playwright.chromium.launch({ args: [`--proxy-server=http://127.0.0.1:${s.proxy.port}`, '--ignore-certificate-errors'] });
  t.after(async () => { await browser.close(); await s.close(shell); assert.equal(s.iphone.failed, undefined); });
  const context = await browser.newContext({ locale: 'it-IT', viewport: { width: 390, height: 780 }, hasTouch: true, colorScheme: 'dark', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148' });
  const page = await context.newPage(), wrong = [];
  page.on('pageerror', e => wrong.push(e.message)).on('console', m => { if (m.type() === 'error') wrong.push(m.text()); });
  const shot = name => process.env.IBRIDGEX_SHOTS && page.screenshot({ path: path.join(process.env.IBRIDGEX_SHOTS, name + '.png'), fullPage: true });
  const see = text => page.locator('#app:visible, dialog, #landing:visible').getByText(text).first().waitFor({ timeout: 15000 });
  return { s, shell, page, wrong, shot, see, click: id => page.locator('#' + id).click() };
}

test('on the iPhone: paired by its code, an app installed, the file kept', { skip: !playwright && 'no Playwright here', timeout: 120000 }, async t => {
  const ipa = await ipas.makeIpa('com.iamgasgass.iloaderx', 'iLoaderX');
  const { s, shell, page, wrong, shot, see, click } = await open(t, { ios: '27.0', apple: { ipa, twoFactor: false } });
  const plist = load('engine/plist.js'), { Buffer: B } = load('node/buffer.js');
  s.iphone.onInstall = made => { const files = ipas.check(made), info = plist.loads(B.from(files[Object.keys(files).find(f => /^Payload\/[^/]+\.app\/Info\.plist$/.test(f))])); s.iphone.apps.set(info.CFBundleIdentifier, { ProfileValidated: true, ...info }); };
  s.iphone.settings = false;
  await page.goto(shell.url);
  await see('Non ancora accoppiato'); await click('tab-pairing'); await see('Serve alla Connessione diretta di iLoader X'); await shot('29-phone-unpaired'); await click('tab-install'); assert.equal(new URL(page.url()).pathname, '/'); await see('Loopback attivo'); await shot('30-phone');
  await click('install');
  await see('Modalità sviluppatore e tocca “Accoppia con iBridgeX”'); await shot('31-phone-settings');
  // Settings: a mistyped code, then the right one.
  const read = async () => { const e = page.locator('#pairing-code'); return await e.count() ? (await e.textContent()).replace(' ', '') : null; };
  let first = null;
  s.iphone.code = async () => { const c = await read(); if (!c) return null; if (!first) { first = c; await shot('32-phone-code'); return c === '000000' ? '111111' : '000000'; } return c === first ? null : c; };
  s.iphone.settings = true;
  await page.locator('dialog input[type=email]').fill(EMAIL); await page.locator('dialog input[type=password]').fill(PASSWORD); await click('signin-go');
  await see('iLoaderX è sull\'iPhone'); await shot('33-phone-done');
  assert.equal(s.iphone.paired, 1);
  assert.ok(s.iphone.containers.get('com.iamgasgass.iloaderx.' + TEAM).has('/Library/Application Support/handoff_certificate.p12'));
  await click('done'); await see('iPhone di prova'); await see('Accoppiato');
  await click('tab-pairing'); await see('Contiene il remote pairing'); await shot('34-phone-pairing');
  await click('save'); await see('Salvato come pairingFile.plist');
  assert.match(fs.readFileSync(path.join(s.dir, 'files/pairingFile.plist'), 'utf8'), /private_key/);
  assert.match(fs.readFileSync(path.join(s.dir, 'files/Loopback.conf'), 'utf8'), /Endpoint = 127\.0\.0\.1:51820/);
  await click('lockdown'); await see('tunnel pair: GetProhibited'); await shot('35-phone-lockdown');
  s.iphone.givesKey = true;
  await click('lockdown'); await see('L\'iPhone ha accettato'); await see('Solo lockdown'); await click('save-lockdown'); await see('Salvato come ' + UDID + '.plist'); await shot('36-phone-lockdown-made');
  await click('tab-settings'); await see('on iOS 27.0'); assert.ok(!(await page.locator('#log').textContent()).includes(UDID));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.reload(); await see('Accoppiato');
  // What the small window shows, drawn.
  assert.ok(await page.evaluate(() => { small.start(); const c = small.canvas.getContext('2d').getImageData(0, 60, 640, 260).data; let light = 0; for (let i = 0; i < c.length; i += 4) if (c[i + 1] > 150) light++; return light > 500; }));
  if (process.env.IBRIDGEX_SHOTS) fs.writeFileSync(path.join(process.env.IBRIDGEX_SHOTS, '36-small.png'), Buffer.from((await page.evaluate(() => { S.job = { code: '042917', steps: [], waiting: 'code' }; small.draw(); return small.canvas.toDataURL(); })).split(',')[1], 'base64'));
  await page.reload(); await click('quit'); await page.getByText('Il Companion si è fermato').waitFor(); assert.match(await page.locator('.command code').last().textContent(), /iphone\.sh/);
  await page.goto(s.site); await see('senza computer'); assert.match(await page.locator('#command code').textContent(), /iphone\.sh/); await shot('37-phone-site');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(wrong, []);
});

test('on the iPhone before iOS 27, with the loopback off', { skip: !playwright && 'no Playwright here', timeout: 60000 }, async t => {
  const { shell, page, shot, see, click, wrong } = await open(t, { ios: '26.5' }, { IBRIDGEX_LOOPBACK: '127.0.0.2' });
  await page.goto(shell.url);
  await see('Prima di iOS 27 un iPhone si accoppia solo con un computer'); await see('Loopback spento');
  assert.ok(await page.locator('#install').isDisabled());
  await click('loopback'); await see('una VPN che non va da nessuna parte'); await page.waitForTimeout(400); await shot('40-loopback');
  await page.locator('dialog .btn.primary').click();
  const lockdown = '<?xml version="1.0"?><plist version="1.0"><dict>' + ['HostID', 'SystemBUID', 'HostCertificate', 'HostPrivateKey', 'RootCertificate', 'DeviceCertificate'].map(k => `<key>${k}</key>` + (/ID$/.test(k) ? '<string>A</string>' : '<data>QQ==</data>')).join('') + '</dict></plist>';
  await page.locator('#pair-file').setInputFiles({ name: 'x.plist', mimeType: 'text/xml', buffer: Buffer.from(lockdown) });
  await see('Il file di accoppiamento è a posto'); await see('Non ancora accoppiato'); await click('tab-pairing'); await see('Salva il record lockdown');
  const remote = load('engine/pairing/identity.js').HostIdentity.generate();
  await page.locator('#pair-file').setInputFiles({ name: 'rp.plist', mimeType: 'text/xml', buffer: Buffer.from(load('engine/plist.js').dumps(remote.baseDict())) });
  await see('Il file di accoppiamento è a posto'); await see('Accoppiato'); await see('Solo lockdown'); await click('tab-install');
  await click('install'); await see('Attiva la VPN di loopback'); await shot('41-loopback-wait'); await click('stop');
  await page.locator('#install').waitFor();
  assert.deepEqual(wrong, []);
});

test('a lockdown record by the PIN the iPhone shows', { skip: !playwright && 'no Playwright here', timeout: 60000 }, async t => {
  const { s, shell, page, wrong, shot, see, click } = await open(t, { ios: '27.0', phone: { lockdownd: true, prohibits: true, pin: '4821' } });
  await page.goto(shell.url); await see('Non ancora accoppiato'); await click('tab-pairing');
  await click('lockdown'); await see('Inserisci il PIN'); await shot('42-pin');
  await page.locator('#pin').fill('1111'); await click('pin-go'); await see('Non è il PIN mostrato');
  await click('lockdown'); await page.locator('#pin').fill('4821'); await click('pin-go');
  await see('L\'iPhone ha accettato'); await see('Salva il record lockdown');
  assert.equal(s.iphone.trusted.size, 1);
  assert.deepEqual(wrong, []);
});
