'use strict';
// The engine's end of the page: it runs in a worker, so signing an app never
// freezes what is on screen. Messages in: {id, call, args} and {answer, value};
// out: {id, result | error}, {event, value} and {ask, kind, value}.
/* global self, VERSION */

const fs = require('fs');
const http = require('../engine/http');
const log = require('../engine/log');
const { Companion } = require('../cable/companion');
const { Usbmux } = require('../cable/usbmux');
const { PhoneCompanion } = require('../phone/companion');
const { Phone } = require('../phone/phone');
const { Reflector, CONFIG } = require('../phone/wireguard');
const { App } = require('./app');

const CALLS = ['scan', 'pair', 'cancel', 'pairingFile', 'forget', 'targets', 'handOver', 'developerMode', 'signIn', 'signOut', 'certificates', 'revoke',
  'appIds', 'deleteAppId', 'pick', 'install', 'saveSettings', 'anisette', 'chooseAnisette', 'removeAnisette', 'reset', 'log', 'importPairing', 'lockdown', 'taken', 'link'];
const questions = new Map();
let app = null, asked = 0;

const emit = (event, value) => {
  if (event === 'unask') { for (const [id, f] of questions) { questions.delete(id); f(null); } }
  self.postMessage({ event, value });
};
const ask = (kind, value) => new Promise(resolve => { questions.set(++asked, resolve); self.postMessage({ ask: asked, kind, value }); });

async function start(key) {
  let companion = new Companion(self.location.origin, key);
  const hello = await companion.hello();
  if (hello.ios) companion = new PhoneCompanion(self.location.origin, key);
  await fs.attach(companion.store());
  http.use(r => companion.relay(r));
  log.listen(line => emit('log', line));
  log.line(`iBridgeX ${VERSION} on ${hello.ios ? 'iOS ' + hello.ios : 'macOS ' + (hello.macos || '?')}`);
  app = new App({ mux: hello.ios ? new Phone(companion, hello.ios) : new Usbmux(() => companion.dial()), emit, ask });
  if (hello.version !== VERSION) log.line('the Companion is version ' + hello.version);
  app.quit = () => companion.quit();
  const watch = async () => { if (!app.job) await app.scan(); setTimeout(watch, 1500); };
  if (hello.ios) {
    await app.scan();
    companion.leave('Loopback.conf', Buffer.from(CONFIG)).catch(e => log.line('loopback: ' + e.message));
  }
  watch();
  return Object.assign(app.state(), { version: VERSION, macos: hello.macos, usbmuxd: hello.usbmuxd === 1 });
}

/** The loopback, in a worker of its own: each packet of what the engine sends passes through it too. */
function loopback(key) {
  log.listen(line => emit('log', line));
  const companion = new PhoneCompanion(self.location.origin, key);
  new Reflector(() => companion.loopback(), error => emit('taken', error)).run();
}

self.onmessage = async ({ data }) => {
  if (data.answer) { const f = questions.get(data.answer); questions.delete(data.answer); if (f) f(data.value); return; }
  const { id, call, args = [] } = data;
  try {
    let result;
    if (call === 'start') result = await start(...args);
    else if (call === 'loopback') loopback(...args);
    else if (call === 'importPairing') result = await app.importPairing(new Uint8Array(await args[0].arrayBuffer()));
    else if (call === 'quit') result = await app.quit();
    else if (call === 'pick') result = await app.pick(new Uint8Array(await args[0].arrayBuffer()));
    else if (CALLS.includes(call)) result = await app[call](...args);
    else throw new Error('no such call: ' + call);
    self.postMessage({ id, result });
  } catch (e) {
    self.postMessage({ id, error: { message: e.message, cancelled: e.message === 'Cancelled.', gone: !!e.gone } });
  }
};
