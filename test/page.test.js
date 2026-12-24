'use strict';
// The page in a real browser, on the real Companion: from the line in
// Terminal to an app on the (simulated) iPhone. Needs Playwright, which this
// project doesn't ship: without it the test is skipped. IBRIDGEX_SHOTS=folder
// keeps pictures of each screen.
const test = require('node:test'), assert = require('node:assert'), path = require('node:path');
const { start } = require('./start');
const { EMAIL, PASSWORD, CODE, TEAM } = require('./fake-apple');
const { UDID } = require('./fake-iphone');
const ipas = require('./ipa'), { load } = require('./load');
let playwright = null;
try { playwright = require('playwright'); } catch (e) { /* skipped */ }

test('the page, from the Terminal line to the installed app', { skip: !playwright && 'no Playwright here', timeout: 240000 }, async t => {
  const ipa = await ipas.makeIpa('com.iamgasgass.iloaderx', 'iLoaderX');
  const s = await start({ phone: { pending: 2, apps: [{ CFBundleIdentifier: 'com.x.feather', CFBundleDisplayName: 'Feather' }] }, apple: { ipa, certificates: 2 } });
  const terminal = await s.run();
  assert.ok(terminal.url, terminal.out);
  const browser = await playwright.chromium.launch({ args: [`--proxy-server=http://127.0.0.1:${s.proxy.port}`, '--ignore-certificate-errors'] });
  t.after(async () => { await browser.close(); await s.close(terminal); });
  const plist = load('engine/plist.js'), { Buffer: B } = load('node/buffer.js');
  s.iphone.onInstall = made => { const files = ipas.check(made), info = plist.loads(B.from(files[Object.keys(files).find(f => /^Payload\/[^/]+\.app\/Info\.plist$/.test(f))])); s.iphone.apps.set(info.CFBundleIdentifier, { ProfileValidated: true, CFBundleDisplayName: info.CFBundleName, ...info }); };

  const page = await (await browser.newContext({ locale: 'it-IT', viewport: { width: 1180, height: 860 }, colorScheme: 'dark' })).newPage(), wrong = [];
  page.on('pageerror', e => wrong.push(e.message)).on('console', m => { if (m.type() === 'error') wrong.push(m.text()); });
  const shot = name => process.env.IBRIDGEX_SHOTS && page.screenshot({ path: path.join(process.env.IBRIDGEX_SHOTS, name + '.png'), fullPage: true });
  const see = text => page.locator('#app:visible, dialog, #landing:visible').getByText(text).first().waitFor({ timeout: 15000 });
  const click = id => page.locator('#' + id).click();

  await page.goto(terminal.url);
  await see('iPhone di prova'); await see('Non ancora accoppiato');
  assert.equal(new URL(page.url()).hash, '');
  await shot('01-install');
  s.iphone.pending = 3;
  await click('install');
  await see('Sull\'iPhone tocca Autorizza');
  await shot('02-trust');
  await page.locator('dialog input[type=email]').fill(EMAIL);
  await shot('03-signin');
  await page.locator('dialog input[type=password]').fill(PASSWORD);
  await click('signin-go');
  await page.locator('#code').fill('000000');
  await see('Il codice era sbagliato, riprova. Inserisci');
  await page.locator('dialog summary').click();
  await see('Invialo ai miei dispositivi'); await see('Invia un SMS a +39');
  await shot('04-code');
  await page.locator('#code').fill(CODE);
  await see('Non c\'è posto per un altro certificato');
  await shot('05-certificates');
  await page.getByRole('button', { name: /^Revoca Vecchio Mac 1/ }).click();
  await see('iLoaderX è sull\'iPhone');
  await shot('06-done');
  await see('Modalità sviluppatore, attivala'); await see('accedi con lo stesso Apple Account');
  assert.ok(s.iphone.containers.get('com.iamgasgass.iloaderx.' + TEAM).has('/Library/Application Support/handoff_certificate.p12'));
  await click('done');
  await see('Accoppiato');

  // The pairing file, saved and handed over.
  await click('tab-pairing');
  const [saved] = await Promise.all([page.waitForEvent('download'), click('save')]);
  assert.equal(saved.suggestedFilename(), 'pairingFile.plist');
  const whole = require('node:fs').readFileSync(await saved.path(), 'utf8');
  assert.match(whole, /HostPrivateKey/); assert.match(whole, /private_key/);
  await click('look'); await see('com.x.feather'); await shot('07-pairing');
  await click('hand'); await see('Consegnato a');
  assert.equal(s.iphone.containers.get('com.x.feather').get('/Documents/pairingFile.plist').toString(), whole);

  // The account.
  await click('tab-certificates'); await see('usato da iBridgeX'); await shot('08-certificates');
  await click('tab-appIds'); await see('1 di 10 usati'); await shot('09-appids');
  await page.locator('#panel .btn.danger').click(); await page.locator('dialog .btn.primary').click(); await see('Nessun App ID.');
  await click('tab-settings'); await see('iBridgeX ' + require('../build').VERSION + ' on macOS'); await shot('10-settings');
  assert.ok(!(await page.locator('#log').textContent()).includes(UDID));
  await page.getByText('English').click(); await see('For every install'); await page.getByText('Italiano').click();

  // An IPA of the user's, dropped as a file; a file that is none.
  await click('tab-install');
  await page.locator('#file').setInputFiles({ name: 'no.ipa', mimeType: 'application/octet-stream', buffer: Buffer.from('ciao') });
  await see('non è un\'app installabile');
  await page.locator('#file').setInputFiles({ name: 'g.ipa', mimeType: 'application/octet-stream', buffer: await ipas.makeIpa('com.example.gioco', 'Gioco') });
  await see('9.8.7 · com.example.gioco');
  await click('more'); await shot('11-own');
  await click('install'); await see('Gioco è sull\'iPhone');
  await click('done');

  // Unplugged and back; a reload stays connected and signed in.
  s.iphone.connected = false; await see('Collega l\'iPhone per installare'); await shot('12-unplugged');
  s.iphone.connected = true; await see('Installa ');
  await page.reload(); await see(EMAIL); await see('Accoppiato');
  await page.setViewportSize({ width: 390, height: 844 }); await shot('13-narrow');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1180, height: 860 });
  await page.emulateMedia({ colorScheme: 'light' }); await shot('14-light');
  // A second tab takes over; its end is the Companion's.
  const other = await page.context().newPage();
  await other.goto(terminal.url); await see('aperto in un\'altra scheda');
  await other.locator('#quit').click(); await other.getByText('Il Companion si è fermato').waitFor();
  await new Promise(r => (terminal.code === null ? terminal.child.on('close', r) : r()));

  // The site's front, as Pages serves it.
  await page.goto(s.site); await see('senza computer'); await page.getByRole('button', { name: 'Su un Mac' }).click(); await see('a un cavo dalle sue app'); assert.match(await page.locator('#command code').textContent(), /companion\.sh/); await page.getByRole('button', { name: 'Sull\'iPhone' }).click(); assert.match(await page.locator('#command code').textContent(), /iphone\.sh/); await page.waitForTimeout(1600); await shot('20-site-light');
  await page.emulateMedia({ colorScheme: 'dark' }); await shot('21-site-dark');
  await page.getByRole('button', { name: 'EN' }).click(); await see('with no computer');
  await page.setViewportSize({ width: 390, height: 844 }); await shot('22-site-narrow');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(wrong, []);
});
