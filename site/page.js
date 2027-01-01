'use strict';
// The page. Opened by the Companion (a key after the #) it is the app, whose
// work engine.js does in a worker; anywhere else it is the site's front.
// Words are written in English; italian.js has the others. What comes from the
// iPhone, Apple or an app is set as text, never read as markup.

const COMMAND = { mac: 'curl -fsSL https://iamgasgass.github.io/iBridgeX/companion.sh | sh', phone: 'curl -fsSL https://iamgasgass.github.io/iBridgeX/iphone.sh | sh' };
const mobile = /iPhone|iPad|Android/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const $ = id => document.getElementById(id);
const kept = {
  get(k) { try { return localStorage.getItem('ibridgex.' + k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem('ibridgex.' + k, v); } catch (e) { /* not kept, then */ } },
};

let language = kept.get('language') || ((navigator.languages || [navigator.language])[0] || '').toLowerCase().slice(0, 2);
if (language !== 'it') language = 'en';
/** `text` in the user's language, its {0}, {1}… filled in. */
function t(text, ...values) {
  text = String(text);
  let out = text;
  if (language === 'it') {
    if (ITALIAN[text] !== undefined) out = ITALIAN[text];
    else for (const [pattern, words] of ITALIAN_PATTERNS) {
      const m = pattern.exec(text);
      if (m) { out = words.replace(/\$(\d)/g, (_, n) => { const v = m[n] || ''; return v && v !== text ? t(v) : v; }); break; }
    }
  }
  return out.replace(/\{(\d)\}/g, (_, n) => values[n]);
}
const day = ms => new Date(ms).toLocaleDateString(language, { day: 'numeric', month: 'long', year: 'numeric' });

/** An element: attributes, `on…` listeners, then children (text, elements, arrays; empty ones skipped). */
function h(tag, attrs, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'value' || k === 'indeterminate') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...children.flat(9).filter(c => c || c === 0));
  return e;
}
const ICONS = {
  phone: 'M8 2.5h8a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2zM10.5 5h3', person: 'M12 11.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5c.6-4 3.700-6 7.500-6s6.900 2 7.500 6',
  check: 'M5 12.500l4.500 4.500L19 7.500', file: 'M6 2.500h8l4.500 4.500v14.500H6zM14 2.500V7h4.500M12 11v6M9.500 14.500L12 17l2.500-2.500', hand: 'M9 11V5.500a1.500 1.500 0 0 1 3 0V10m0-.5a1.500 1.500 0 0 1 3 0V11m0-.500a1.500 1.500 0 0 1 3 0V15a6.500 6.500 0 0 1-6.500 6.500c-3 0-4.500-1.500-6-4l-2-3.500c-.8-1.500 1-2.600 2-1.400L9 14.500V9',
};
function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), p = document.createElementNS(s.namespaceURI, 'path');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'icon'); s.setAttribute('aria-hidden', 'true');
  p.setAttribute('d', ICONS[name]);
  s.append(p);
  return s;
}
const button = (text, onclick, { kind = '', disabled = false, id = null } = {}) => h('button', { type: 'button', class: 'btn ' + kind, onclick, disabled, id }, text);
const segments = (label, options, value, pick) => h('div', { class: 'seg', role: 'group', 'aria-label': label },
  options.map(([v, text]) => h('button', { type: 'button', id: 'seg-' + label.replace(/\W/g, '') + v, 'aria-pressed': String(v === value), onclick: () => pick(v) }, text)));

function look() { const v = kept.get('look'); if (v === 'dark' || v === 'light') document.documentElement.dataset.look = v; else delete document.documentElement.dataset.look; }
look();

async function copy(text, from) {
  let done = false;
  try { await navigator.clipboard.writeText(text); done = true; } catch (e) {
    const area = h('textarea', {}, text);
    document.body.append(area);
    area.select();
    done = document.execCommand('copy');
    area.remove();
  }
  const words = from.textContent;
  from.textContent = done ? t('Copied') : t('Select it and copy');
  setTimeout(() => { from.textContent = words; }, 1800);
}
const commandBox = on => [h('code', { translate: 'no' }, COMMAND[on]), h('button', { type: 'button', onclick: e => copy(COMMAND[on], e.currentTarget) }, t('Copy'))];

function words() {
  document.documentElement.lang = language;
  for (const e of document.querySelectorAll('[data-t]')) {
    if (e.dataset.t === '') e.dataset.t = e.textContent;
    e.textContent = t(e.dataset.t);
  }
}
const setLanguage = v => { language = v; kept.set('language', v); words(); draw(); };

// --- the site's front ---------------------------------------------------------------

/** Where the Companion will run: the iPhone alone, or a Mac with the cable. */
let way = mobile || !/Macintosh/.test(navigator.userAgent) ? 'phone' : 'mac';
function landing() {
  $('landing').hidden = false;
  for (const e of document.querySelectorAll('[data-way]')) e.hidden = e.dataset.way !== way;
  $('ways').replaceChildren(segments(t('Where you use it'), [['phone', t('On the iPhone')], ['mac', t('On a Mac')]], way, v => { way = v; landing(); }));
  $('command').replaceChildren(...commandBox(way));
  $('top-end').replaceChildren(segments(t('Language'), [['en', 'EN'], ['it', 'IT']], language, setLanguage));
}

// --- the engine -----------------------------------------------------------------------

let worker = null, loop = null, S = null, over = '', calls = 0;
const waiting = new Map(), questions = [];
let lines = [];

function call(name, ...args) {
  return new Promise((resolve, reject) => { waiting.set(++calls, { resolve, reject }); worker.postMessage({ id: calls, call: name, args }); });
}
function heard({ data }) {
  if (data.id) {
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) w.reject(Object.assign(new Error(data.error.message), data.error)); else w.resolve(data.result);
  } else if (data.ask) {
    question(data.kind, data.value).then(value => worker.postMessage({ answer: data.ask, value }));
  } else if (data.event === 'state') { S = Object.assign({}, S, data.value); draw(); } else if (data.event === 'log') {
    lines.push(data.value);
    if (lines.length > 1000) lines = lines.slice(-800);
    const e = $('log');
    if (e) { const end = e.scrollHeight - e.scrollTop - e.clientHeight < 40; e.append(data.value + '\n'); if (end) e.scrollTop = e.scrollHeight; }
  } else if (data.event === 'taken') call('taken', data.value); else if (data.event === 'unask') { for (const close of questions.splice(0)) close(null); } else if (data.event === 'gone') end(data.value);
}
/** Nothing more can be done from this page: why, and how to start again. */
function end(why) {
  if (over) return;
  over = why;
  for (const w of [worker, loop]) if (w) w.terminate();
  small.stop();
  for (const close of questions.splice(0)) close(null);
  draw();
}

// What is on screen that isn't the engine's.
const ui = { tab: 'install', udid: '', build: 'iloaderx', channel: 'stable', picked: null, options: null, more: false, result: null, error: '',
  apps: null, certificates: null, appIds: null, anisette: null };
const busy = () => !!(S && S.job);
const device = () => S.devices.find(d => d.udid === ui.udid) || null;
const title = d => d.name || t('iPhone');
/** Whether this page and the iPhone it works on are the same one. */
const here = () => !!(S && S.phone);

/** A task of the engine's; its failure is shown, a stop is not. */
async function run(name, args, then = () => {}) {
  ui.error = ''; ui.result = null;
  draw();
  try { await then(await call(name, ...args)); } catch (e) { if (!e.cancelled && !e.gone) ui.error = e.message; }
  draw();
}

// --- questions --------------------------------------------------------------------------

/** A dialog holding `build(close)`; settles with what it is closed with, null when dismissed. */
function dialog(build) {
  return new Promise(resolve => {
    let value = null;
    const d = h('dialog', { 'aria-labelledby': 'dialog-title' }), close = v => { value = v; d.close(); };
    d.append(build(close));
    d.addEventListener('close', () => { d.remove(); const i = questions.indexOf(close); if (i >= 0) questions.splice(i, 1); resolve(value); });
    questions.push(close);
    document.body.append(d);
    d.showModal();
  });
}
function question(kind, v) {
  if (kind === 'signin') return signInDialog(v.email);
  if (kind === 'code') {
    return dialog(close => {
      const input = h('input', { class: 'input code', id: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, 'aria-label': t('Code'), autofocus: true });
      input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, ''); if (input.value.length === 6) close(input.value); });
      return h('form', { class: 'stack', onsubmit: e => { e.preventDefault(); if (input.value.length === 6) close(input.value); } },
        h('h2', { id: 'dialog-title' }, t('Enter the code')), h('p', { class: 'second' }, t(v.message)), input,
        h('details', {}, h('summary', {}, t('It didn\'t arrive')), h('div', { class: 'stack tight choices' }, v.options.map(([answer, label]) => button(t(label), () => close(answer))))),
        h('div', { class: 'btns' }, button(t('Cancel'), () => close(null))));
    });
  }
  if (kind === 'pin') {
    return dialog(close => {
      const input = h('input', { class: 'input code', id: 'pin', inputmode: 'numeric', autocomplete: 'off', maxlength: 8, 'aria-label': t('PIN'), autofocus: true });
      input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, ''); });
      return h('form', { class: 'stack', onsubmit: e => { e.preventDefault(); if (input.value) close(input.value); } },
        h('h2', { id: 'dialog-title' }, t('Enter the PIN')), h('p', { class: 'second' }, t('The iPhone accepted to pair by a PIN and shows it on its screen. If you don\'t see one, tap Cancel.')), input,
        h('div', { class: 'btns' }, button(t('Cancel'), () => close(null)), h('button', { class: 'btn primary', id: 'pin-go' }, t('Pair'))));
    });
  }
  return choose(v.title, v.message, v.options);
}
const choose = (heading, message, options) => dialog(close => h('div', { class: 'stack' }, h('h2', { id: 'dialog-title' }, t(heading)), h('p', { class: 'second' }, t(message)),
  h('div', { class: 'stack tight choices' }, options.map(o => button(t(o), () => close(o)))), h('div', { class: 'btns' }, button(t('Cancel'), () => close(null)))));
const confirm_ = (heading, message, action) => dialog(close => h('div', { class: 'stack' }, h('h2', { id: 'dialog-title' }, heading), h('p', { class: 'second break' }, message),
  h('div', { class: 'btns' }, button(t('Cancel'), () => close(null)), button(action, () => close(true), { kind: 'primary' }))));
function signInDialog(email) {
  return dialog(close => {
    const mail = h('input', { class: 'input', type: 'email', name: 'username', autocomplete: 'username', required: true, value: email || '', autofocus: !email });
    const word = h('input', { class: 'input', type: 'password', name: 'password', autocomplete: 'current-password', required: true, autofocus: !!email });
    return h('form', { class: 'stack', onsubmit: e => { e.preventDefault(); close({ email: mail.value, password: word.value }); } },
      h('h2', { id: 'dialog-title' }, t('Sign in with your Apple Account')),
      h('p', { class: 'second' }, t('It\'s what the app is signed with. The password never leaves this page: Apple gets a proof of it, and it isn\'t saved.')),
      h('label', { class: 'field' }, t('Email'), mail), h('label', { class: 'field' }, t('Password'), word),
      h('div', { class: 'btns' }, button(t('Cancel'), () => close(null)), h('button', { class: 'btn primary', id: 'signin-go' }, t('Sign in'))));
  });
}

// --- drawing ------------------------------------------------------------------------------

/** Draws `box` again only when what it shows (`key`) changed; the focus stays where it was. */
function paint(box, key, build) {
  key = language + JSON.stringify(key);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  const at = box.contains(document.activeElement) ? document.activeElement.id : '';
  box.replaceChildren(...[build()].flat(9).filter(Boolean));
  if (at && $(at)) $(at).focus({ preventScroll: true });
}
const section = id => $(id) || h('div', { id, class: 'stack' });

function draw() {
  if (!worker && !over) { landing(); return; }
  $('landing').hidden = true;
  $('app').hidden = false;
  if (over || !S || !S.version) {
    $('side').hidden = true;
    $('app').style.gridTemplateColumns = 'minmax(0, 1fr)';
    $('top-end').replaceChildren();
    paint($('main'), ['over', over], () => (over ? [h('div', { class: 'card stack' }, h('h2', {}, over === 'quit' ? t('The Companion has stopped') : t('iBridgeX isn\'t connected')),
      h('p', { class: 'second' }, over === 'quit' ? t('You can close this page and the window it started from.') : t(over)),
      over === 'elsewhere' ? null : [h('p', {}, here() || mobile ? t('To start again, paste this in a new a-Shell window:') : t('To start again, paste this in Terminal:')), h('div', { class: 'command' }, commandBox(here() || mobile ? 'phone' : 'mac'))])]
      : h('div', { class: 'card who' }, h('span', { class: 'spin' }), t('Connecting to the Companion…'))));
    return;
  }
  $('side').hidden = false;
  $('app').style.gridTemplateColumns = '';
  if (!device()) ui.udid = S.devices.length ? S.devices[0].udid : '';
  if (!ui.options) ui.options = { increased_memory: S.settings.increased_memory, remove_extensions: S.settings.remove_extensions, main_profile: S.settings.main_profile };
  paint($('top-end'), [busy()], () => button(t('Quit'), quit, { kind: 'slim', disabled: busy(), id: 'quit' }));
  side();
  const main = $('main');
  if (!$('tabs')) { main.dataset.key = ''; main.replaceChildren(section('tabs'), section('task'), section('outcome'), section('panel')); }
  tabs(); task(); outcome(); heed();
  const whole = busy() && S.job.steps.length > 1;
  $('panel').hidden = whole || !!(ui.result && ui.result.name);
  $('tabs').hidden = whole;
  PANELS[ui.tab][1]();
}

function side() {
  paint($('side'), [S.devices, S.problem, S.account, S.phone, ui.udid, busy()], () => {
    const d = device(), a = S.account;
    const iphone = !d ? h('div', { class: 'stack' }, h('div', { class: 'who' }, icon('phone'), h('div', {}, h('strong', {}, S.problem ? (here() ? t('The Companion can\'t see the network') : t('macOS can\'t see iPhones')) : t('Connect the iPhone')),
      h('span', { class: 'second small' }, S.problem ? t(S.problem) : t('Plug in its cable and unlock it.')))))
      : [S.devices.length > 1 ? h('div', { class: 'rows', role: 'radiogroup', 'aria-label': t('iPhone') }, S.devices.map(x => h('label', { class: 'row' },
        h('input', { type: 'radio', name: 'device', id: 'd-' + x.udid, checked: x.udid === ui.udid, disabled: busy(), onchange: () => { ui.udid = x.udid; ui.apps = null; draw(); } }),
        h('span', { class: 'grow' }, h('strong', {}, title(x)), h('small', {}, x.version && 'iOS ' + x.version)))))
        : h('div', { class: 'who' }, icon('phone'), h('div', {}, h('strong', {}, title(d)), h('span', { class: 'second small' }, d.version ? 'iOS ' + d.version : ''))),
      d.error ? h('p', { class: 'second small' }, t('Unlock the iPhone. If nothing changes, unplug it and plug it in again.')) : h('span', { class: 'state ' + (d.paired ? 'good' : 'warn') }, d.paired ? t('Paired') : t('Not paired yet')),
      !d.paired && !d.error && pairButton(d, 'pair'), here() && links()];
    const account = !a ? [h('div', { class: 'who' }, icon('person'), h('div', {}, h('strong', {}, t('Not signed in')), h('span', { class: 'second small' }, t('Needed to sign apps.')))),
      button(t('Sign in'), async () => { const v = await signInDialog(''); if (v) run('signIn', [v.email, v.password]); }, { disabled: busy(), id: 'signin' })]
      : [h('div', { class: 'who' }, icon('person'), h('div', {}, h('strong', {}, a.email), h('span', { class: 'second small' }, a.team ? a.team.name : a.name))),
        a.team && h('span', { class: 'second small' }, a.team.free ? t('Free account: apps last 7 days.') : t('Paid account: apps last a year.')),
        button(t('Sign out'), () => { ui.certificates = ui.appIds = null; run('signOut', []); }, { kind: 'slim', disabled: busy(), id: 'signout' })];
    return [h('section', { class: 'card stack', 'aria-label': t('iPhone') }, h('span', { class: 'label' }, t('iPhone')), iphone),
      h('section', { class: 'card stack', 'aria-label': t('Apple Account') }, h('span', { class: 'label' }, t('Apple Account')), account)];
  });
}

/** Before iOS 27 an iPhone can't pair with itself: a computer's file does. */
const pairButton = (d, id, kind = '') => (here() && !S.phone.canPair ? importButton(id, kind) : button(here() ? t('Pair with iBridgeX') : t('Pair'), () => pair(false), { kind, disabled: busy(), id }));
function importButton(id, kind = '') {
  const file = h('input', { type: 'file', hidden: true, id: id + '-file', onchange: async e => {
    const f = e.currentTarget.files[0];
    if (!f) return;
    ui.error = ''; ui.result = null;
    try { await call('importPairing', f); said(t('The pairing file is in place.')); } catch (x) { ui.error = x.message; }
    draw();
  } });
  return [button(t('Import a pairing file'), () => file.click(), { kind, disabled: busy(), id }), file];
}
/** The two things the iPhone needs to reach itself. */
function links() {
  const p = S.phone;
  return [h('span', { class: 'state ' + (p.wifi ? 'good' : 'warn') }, p.wifi ? t('Wi-Fi connected') : t('Not on Wi-Fi')),
    h('span', { class: 'state ' + (p.up ? 'good' : 'warn') }, p.up ? t('Loopback on') : t('Loopback off')),
    !p.up && h('button', { type: 'button', class: 'link', id: 'loopback', onclick: loopbackDialog }, t('How to turn it on'))];
}
const link = (text, href) => h('a', { class: 'btn', href, target: '_blank', rel: 'noopener' }, text);
const loopbackDialog = () => dialog(close => h('div', { class: 'stack' }, h('h2', { id: 'dialog-title' }, t('Turn on the loopback')),
  h('p', { class: 'second' }, t('It\'s a VPN that goes nowhere: it brings the iPhone\'s connections back to itself, so it answers iBridgeX as it answers a computer. You set it up once.')),
  h('h3', {}, 'WireGuard'),
  h('ol', { class: 'todo' }, h('li', {}, t('Get WireGuard from the App Store.')), h('li', {}, t('In it, tap + and “Create from file or archive”. Pick Loopback.conf in Files › On My iPhone › a-Shell › iBridgeX.')),
    h('li', {}, t('Turn the tunnel on, then come back here.'))),
  h('h3', {}, 'Clash Mi'), h('p', { class: 'second' }, t('If you set it up for iLoader X or siboot X, it works here too: turn it on.')),
  S.phone.taken && h('p', { class: 'look' }, icon('hand'), t('Another app is answering WireGuard now. Close SideStore, siboot X or iLoader X if the loopback stays off.')),
  h('div', { class: 'btns' }, link('WireGuard', 'https://apps.apple.com/app/id1441195209'), link('Clash Mi', 'https://iamgasgass.github.io/iLoaderX/loopback.html#clashmi'), button(t('Done'), () => close(null), { kind: 'primary' }))));

function tabs() {
  paint($('tabs'), [ui.tab, busy()], () => h('div', { class: 'tabs', role: 'tablist' }, Object.entries(PANELS).map(([key, [name]]) =>
    h('button', { type: 'button', role: 'tab', id: 'tab-' + key, 'aria-selected': String(key === ui.tab), 'aria-controls': 'panel', onclick: () => { ui.tab = key; ui.error = ''; ui.result = null; draw(); } }, t(name)))));
}

const STEP = { pair: 'Connect and pair', signin: 'Sign in to Apple', download: 'Download the app', sign: 'Sign the app', install: 'Install it', finish: 'Hand over the pairing' };
const LOOK = { trust: 'On the iPhone, tap Trust and enter its passcode.', unlock: 'Unlock the iPhone.', allow: 'Look at the iPhone: if it asks to allow this Mac, accept.',
  pairhost: 'Open Settings › Privacy & Security › Developer Mode and tap “Pair with iBridgeX”. The code appears in the small window.', code: 'Type this code in Settings.',
  wrong: 'The code was wrong. Tap “Pair with iBridgeX” again: there will be a new one.', wifi: 'Connect this iPhone to Wi-Fi.', loopback: 'Turn on the loopback VPN.',
  taken: 'Turn on the loopback VPN. Another app is answering WireGuard now: if it stays off, close SideStore, siboot X or iLoader X.',
  lan: 'iOS doesn\'t let a-Shell use the local network. Allow it in Settings › Privacy & Security › Local Network.' };
/** While Settings pairs, the small window has the code and keeps a-Shell going. */
const PAIRING = ['pairhost', 'code', 'wrong'];
let shown = '';
function task() {
  paint($('task'), S.job, () => {
    const j = S.job;
    if (!j) return null;
    const attention = j.waiting && [h('div', { class: 'look', role: 'alert' }, icon('hand'), h('div', { class: 'stack tight' }, h('span', {}, t(LOOK[j.waiting])), j.code && h('strong', { class: 'digits', id: 'pairing-code' }, j.code.slice(0, 3) + ' ' + j.code.slice(3)))),
      PAIRING.includes(j.waiting) && small.able() && h('div', {}, button(t('Open the small window'), () => small.start(), { kind: 'slim', id: 'small' })),
      ['loopback', 'taken'].includes(j.waiting) && h('div', {}, button(t('How to turn it on'), loopbackDialog, { kind: 'slim', id: 'how' }))];
    const now = () => [h('span', { class: 'now', 'aria-live': 'polite' }, t(j.status) + (j.percent === null ? '' : ` · ${j.percent}%`)), j.percent !== null && bar(j.percent)];
    const stop = j.stoppable && button(t('Stop'), () => call('cancel'), { kind: 'slim', id: 'stop' });
    if (j.steps.length < 2) return h('div', { class: 'card stack' }, h('div', { class: 'who' }, h('span', { class: 'spin' }), h('div', { class: 'grow' }, t(j.status || 'One moment…'))), attention, stop && h('div', {}, stop));
    return h('div', { class: 'card stack' }, h('h2', {}, j.title === 'Install' ? t('Installing') : t(j.title)),
      h('ol', { class: 'run' }, j.steps.map(s => h('li', { 'data-state': s.state }, h('span', { class: 'mark' }, s.state === 'done' && icon('check')), h('span', {}, t(STEP[s.key])), s.state === 'active' && now()))),
      attention, h('p', { class: 'second small' }, here() ? t('Keep a-Shell open until it\'s done.') : t('Keep the cable connected and this page open.')), stop && h('div', {}, stop));
  });
}
/** What the iPhone waits for has to be on screen, and the small window has to say it. */
function heed() {
  const now = S.job ? S.job.waiting : '';
  if (now === shown) return;
  shown = now;
  if (now && here()) $('task').scrollIntoView({ block: 'start', behavior: 'smooth' });
}
function bar(percent) { const i = h('i'); i.style.transform = `scaleX(${percent / 100})`; return h('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 }, i); }

function outcome() {
  paint($('outcome'), [ui.error, ui.result, busy()], () => {
    if (busy()) return null;
    if (ui.error) return h('div', { class: 'card stack bad', role: 'alert' }, h('h2', {}, t('It didn\'t work')), h('p', { class: 'break' }, t(ui.error)), h('div', { class: 'btns' }, button(t('Close'), () => { ui.error = ''; draw(); }, { kind: 'slim' }),
      button(t('Open the log'), () => { ui.tab = 'settings'; ui.error = ''; draw(); $('log').scrollIntoView({ block: 'center' }); }, { kind: 'slim' })));
    const r = ui.result;
    if (!r) return null;
    if (r.message) return h('div', { class: 'card who', role: 'status' }, h('span', { 'data-state': 'done' }, h('span', { class: 'mark' }, icon('check'))), h('span', { class: 'break' }, r.message));
    return h('div', { class: 'card stack', role: 'status' }, h('div', { class: 'who' }, h('span', { 'data-state': 'done' }, h('span', { class: 'mark' }, icon('check'))), h('h2', {}, t('{0} is on the iPhone', r.name))),
      h('p', { class: 'second' }, t('Before you open it, on the iPhone:')),
      h('ol', { class: 'todo' }, h('li', {}, t('Open Settings › General › VPN & Device Management, tap your account and trust it. It\'s asked once per certificate.')),
        !r.developerMode && h('li', {}, t('Open Settings › Privacy & Security › Developer Mode, turn it on and restart. If it isn\'t listed, close Settings and open it again.')),
        r.notes.map(n => h('li', {}, t(n)))),
      r.expires && h('p', { class: 'second small' }, t('It works until {0}.', day(Number(r.expires) < 1e11 ? r.expires * 1000 : r.expires)) + ' ' + (['iloaderx', 'sidestore', 'livecontainer', 'altstore'].includes(r.build) ? t('It renews itself on the iPhone: open it before then.') : t('Install it again here before then to keep it.'))),
      h('div', { class: 'btns' }, button(t('Done'), () => { ui.result = null; draw(); }, { kind: 'primary', id: 'done' })));
  });
}
const said = message => { ui.result = { message }; };

const pair = fresh => { if (here()) small.start(); return run('pair', [ui.udid, fresh], r => said(t('{0} is paired.', r.name || t('iPhone')) + (r.note ? ' ' + t(r.note) : ''))); };
async function quit() { try { await call('quit'); } catch (e) { /* it is gone already */ } end('quit'); }

// --- the small window --------------------------------------------------------------------------

/** Picture in Picture, over Settings: iOS stops an app behind another unless a
 *  video of its plays, and the code has to be read while it's typed. */
const small = {
  wanted: false, since: 0, left: false, video: null, canvas: null,
  able() { return !!this.video && !!(this.video.webkitSupportsPresentationMode || document.pictureInPictureEnabled); },
  /** The video exists before the tap that opens it: a tap can't wait for it. */
  ready() {
    const canvas = h('canvas', { width: 640, height: 352 }), video = h('video', { playsinline: true, 'webkit-playsinline': true, autopictureinpicture: true });
    if (!canvas.captureStream) return;
    video.muted = true;
    document.body.append(h('div', { id: 'small-window', 'aria-hidden': 'true' }, canvas, video));
    this.canvas = canvas; this.video = video;
    this.draw();
    video.srcObject = canvas.captureStream(8);
    video.addEventListener('webkitpresentationmodechanged', () => {
      // An iPhone opens its own player when a video starts elsewhere than in the small window.
      if (video.webkitPresentationMode === 'fullscreen') { if (this.wanted) this.open(); else video.webkitSetPresentationMode('inline'); }
    });
    // WebKit pauses it as a-Shell leaves the front; a muted video may start again by itself.
    video.addEventListener('pause', () => setTimeout(() => this.keep(), 50));
    document.addEventListener('visibilitychange', () => { if (document.hidden) { this.left = true; this.keep(); setTimeout(() => this.keep(), 500); } else this.follow(); });
    setInterval(() => { this.draw(); this.keep(); this.follow(); }, 250);
  },
  inside() { return this.video.webkitPresentationMode === 'picture-in-picture' || document.pictureInPictureElement === this.video; },
  open() {
    const v = this.video;
    try {
      if (v.webkitSupportsPresentationMode && v.webkitSupportsPresentationMode('picture-in-picture')) v.webkitSetPresentationMode('picture-in-picture');
      else if (v.requestPictureInPicture) v.requestPictureInPicture().catch(() => {});
    } catch (e) { /* not here: the code is on the page */ }
  },
  /** Straight from a tap. */
  start() {
    if (!this.able()) return;
    this.wanted = true; this.since = Date.now(); this.left = false;
    this.draw(); this.open();
    this.video.play().catch(() => {});
  },
  stop() {
    if (!this.wanted) return;
    this.wanted = false;
    this.video.pause();
    try {
      if (this.video.webkitPresentationMode === 'picture-in-picture') this.video.webkitSetPresentationMode('inline');
      else if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    } catch (e) { /* closed already */ }
  },
  keep() { if (this.wanted && this.inside() && this.video.paused) this.video.play().catch(() => {}); },
  /** It closes once Settings is done and the user is back. */
  follow() {
    if (!this.wanted || document.hidden || Date.now() - this.since < 3000) return;
    if (!(S.job && PAIRING.includes(S.job.waiting)) && (this.left || !busy())) this.stop();
  },
  /** [text, size, colour] of what it says now. */
  face() {
    const soft = '#d9bcc3', j = S && S.job;
    if (j && j.code) return [[t('Pairing code'), 28, soft], [j.code.slice(0, 3) + ' ' + j.code.slice(3), 112]];
    if (j && j.waiting === 'wrong') return [[t('Wrong code'), 58, '#ff8a4c'], [t('Tap “Pair with iBridgeX” again.'), 28, soft]];
    if (j && j.waiting === 'pairhost') return [[t('Settings › Privacy & Security › Developer Mode'), 28, soft], [t('Tap “Pair with iBridgeX”'), 36]];
    const d = S && S.devices && device();
    if (d && d.paired) return [['✓ ' + t('Paired'), 70, '#4cc38a'], [t('Go back to a-Shell.'), 28, soft]];
    return j ? [[t('One moment…'), 44]] : [[t('Not paired'), 56, '#ff8a4c'], [t('Go back to a-Shell to see why.'), 28, soft]];
  },
  draw() {
    const c = this.canvas.getContext('2d'), W = this.canvas.width, H = this.canvas.height, fall = c.createLinearGradient(0, 0, 0, H);
    fall.addColorStop(0, '#4a0d1a'); fall.addColorStop(1, '#14060a');
    c.fillStyle = fall; c.fillRect(0, 0, W, H);
    c.textBaseline = 'middle'; c.textAlign = 'left'; c.fillStyle = '#fbf3f5';
    c.font = '700 28px -apple-system, system-ui, sans-serif'; c.fillText('iBridgeX', 32, 42);
    c.textAlign = 'center';
    const rows = [];
    for (const [text, size, colour = '#fbf3f5'] of this.face()) {
      c.font = `650 ${size}px -apple-system, system-ui, sans-serif`;
      let row = '';
      for (const word of text.split(' ')) {
        if (row && size < 60 && c.measureText(row + ' ' + word).width > W - 60) { rows.push([row, size, colour, c.font]); row = word; } else row = row ? row + ' ' + word : word;
      }
      rows.push([row, size, colour, c.font]);
    }
    let y = 76 + (H - 96 - rows.reduce((n, r) => n + r[1] * 1.25, 0)) / 2;
    for (const [text, size, colour, font] of rows) { c.font = font; c.fillStyle = colour; c.fillText(text, W / 2, y + size * .62); y += size * 1.25; }
    c.fillStyle = Date.now() % 1000 < 500 ? '#14060a' : '#14060b'; c.fillRect(W - 1, H - 1, 1, 1); // a new frame each time
  },
};

// --- the panels ----------------------------------------------------------------------------

const APPS = [
  ['iloaderx', 'iLoader X', 'Signs, installs and renews on the iPhone, with no computer. The best first step.'],
  ['sidestore', 'SideStore', 'An app store that renews its apps on the iPhone.'],
  ['livecontainer', 'LiveContainer + SideStore', 'Runs many apps inside one, past the limit of 3.'],
  ['altstore', 'AltStore', 'The classic store. It needs a Remote AltServer.'],
  ['madeira', 'Madeira', 'Runs Windows games. For iOS 26 or later.'],
];
const toggle = (id, name, about, on, set) => h('label', { class: 'row' }, h('span', { class: 'grow' }, h('strong', {}, t(name)), h('small', {}, t(about))),
  h('input', { type: 'checkbox', role: 'switch', class: 'switch', id, checked: on, onchange: e => set(e.currentTarget.checked) }));
const OPTIONS = [
  ['increased_memory', 'Increased Memory Limit', 'Lets the app use more memory, where Apple grants it.'],
  ['main_profile', 'One App ID for the whole app', 'Its extensions share it. Off: each takes one of your App IDs.'],
  ['remove_extensions', 'Leave extensions out', 'No widgets, share sheets or keyboards of the app\'s.'],
];
const size = n => (n / 1e6).toLocaleString(language, { maximumFractionDigits: 1 }) + ' MB';

async function pickFile(file) {
  if (!file || busy()) return;
  ui.error = ''; ui.result = null;
  if (file.size > 1.5e9) { ui.error = 'That file is too large for a browser (over 1.5 GB).'; draw(); return; }
  try { ui.picked = await call('pick', file); ui.build = 'custom'; } catch (e) { ui.picked = null; if (ui.build === 'custom') ui.build = 'iloaderx'; ui.error = e.message; }
  draw();
}
function installPanel() {
  const d = device();
  paint($('panel'), ['install', ui.build, ui.channel, ui.picked, ui.options, ui.more, d && [d.udid, d.name, d.version, d.paired], busy()], () => {
    const old = d && d.version && ui.build === 'madeira' && parseInt(d.version, 10) < 26, p = ui.picked;
    const chosen = ui.build === 'custom' ? p && p.name : APPS.find(a => a[0] === ui.build)[1];
    const file = h('input', { type: 'file', id: 'file', hidden: true, onchange: e => pickFile(e.currentTarget.files[0]) });
    const rows = h('div', { class: 'rows', role: 'radiogroup', 'aria-label': t('App') }, APPS.map(([key, name, about]) => h('label', { class: 'row' },
      h('img', { src: `img/${key}.png`, alt: '' }), h('span', { class: 'grow' }, h('strong', {}, name), h('small', {}, t(about))),
      h('input', { type: 'radio', name: 'build', id: 'b-' + key, checked: ui.build === key, onchange: () => { ui.build = key; ui.channel = 'stable'; draw(); } }))),
      h('label', { class: 'row', id: 'own' }, h('span', { class: 'tile' }, icon('file')), h('span', { class: 'grow' }, h('strong', {}, p ? p.name : t('An IPA of yours')),
        h('small', {}, p ? `${p.version} · ${p.id} · ${size(p.size)}` : t('Choose it, or drop it on this page.')), ),
        p && button(t('Change'), () => file.click(), { kind: 'slim' }),
        h('input', { type: 'radio', name: 'build', id: 'b-custom', checked: ui.build === 'custom', onclick: e => { if (!p) { e.preventDefault(); file.click(); } }, onchange: () => { if (p) { ui.build = 'custom'; draw(); } } })), file);
    return h('section', { class: 'card stack' }, h('h2', {}, t('What do you want to install?')), rows,
      ['sidestore', 'livecontainer'].includes(ui.build) && segments(t('Version'), [['stable', t('Stable')], ['nightly', 'Nightly']], ui.channel, v => { ui.channel = v; draw(); }),
      h('div', {}, h('button', { type: 'button', class: 'link', id: 'more', 'aria-expanded': String(ui.more), onclick: () => { ui.more = !ui.more; draw(); } }, ui.more ? t('Hide options') : t('Options'))),
      ui.more && h('div', { class: 'rows' }, OPTIONS.filter(o => o[0] !== 'main_profile' || !ui.options.remove_extensions).map(([key, name, about]) => toggle('o-' + key, name, about, ui.options[key], v => { ui.options = { ...ui.options, [key]: v }; draw(); }))),
      old && h('p', { class: 'second' }, t('{0} needs iOS {1} or later.', 'Madeira', 26)),
      button(d ? t('Install {0} on {1}', chosen, title(d)) : t('Connect the iPhone to install'), () => { if (here() && !d.paired && S.phone.canPair) small.start(); return run('install', [{ udid: ui.udid, build: ui.build, channel: ui.build === 'madeira' ? 'nightly' : ui.channel, options: ui.options }],
        r => { ui.result = r; ui.certificates = ui.appIds = null; }); }, { kind: 'primary big', disabled: !d || busy() || !!old || (here() && !d.paired && !S.phone.canPair), id: 'install' }),
      here() && d && !d.paired && !S.phone.canPair && h('p', { class: 'second small' }, t('Before iOS 27 an iPhone pairs only with a computer: import the file made there first, in Pairing.')));
  });
}

async function savePairing(kind) {
  try {
    const f = await call('pairingFile', ui.udid, kind);
    if (!f.data) { ui.error = ''; said(t('Saved as {0} in Files › On My iPhone › a-Shell › iBridgeX.', f.name)); draw(); return; }
    const url = URL.createObjectURL(new Blob([f.data], { type: 'application/octet-stream' })), a = h('a', { href: url, download: f.name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) { ui.error = e.message; draw(); }
}
function pairingPanel() {
  const d = device();
  paint($('panel'), ['pairing', d, ui.apps, S.phone && S.phone.canPair, busy()], () => {
    if (!d) return h('section', { class: 'card empty' }, t('Connect the iPhone to make its pairing file.'));
    const off = busy(), chosen = () => [...document.querySelectorAll('#panel input[name=target]:checked')].map(e => e.value);
    return [h('section', { class: 'card stack' }, h('h2', {}, t('Pairing file')),
      h('p', { class: 'second' }, t('It lets apps on {0} reach iOS\'s own services: SideStore to install, StikDebug for JIT. Treat it like a password.', title(d))),
      d.paired ? [h('div', { class: 'btns' }, button(t('Save the file'), () => savePairing('whole'), { kind: 'primary', disabled: off, id: 'save' }),
        d.remote && d.lockdown && button(t('Only lockdown'), () => savePairing('lockdown'), { disabled: off }), d.remote && d.lockdown && button(t('Only remote pairing'), () => savePairing('remote'), { disabled: off })),
      h('p', { class: 'second small' }, d.remote && !d.lockdown ? t('It holds the remote pairing, the one iOS 26.4 and later need.') : d.remote ? t('The whole file holds both records. An app that refuses it takes one of the two.') : t('It holds the lockdown record, the one iOS before 17.4 has.')),
      h('div', { class: 'btns' }, (!here() || S.phone.canPair) && button(t('Make it anew'), () => pair(true), { kind: 'slim', disabled: off, id: 'anew' }), here() && importButton('import', 'slim'), button(t('Delete it'), async () => {
        if (await confirm_(t('Delete the pairing file?'), t('Apps that already have it keep working.'), t('Delete'))) run('forget', [ui.udid]);
      }, { kind: 'slim danger', disabled: off }))]
        : [here() && !S.phone.canPair && h('p', { class: 'second' }, t('Before iOS 27 an iPhone pairs only with a computer: import the file made there first, in Pairing.')),
          h('div', { class: 'btns' }, pairButton(d, 'pair2', 'primary'), here() && S.phone.canPair && importButton('import'))]),
    here() && h('section', { class: 'card stack', id: 'lockdown-card' }, h('h2', {}, t('Lockdown record')),
      d.lockdown ? [h('p', { class: 'second' }, t('It\'s here. Save it, then in iLoader X: Settings › Direct Connection, and import {0}.', d.udid + '.plist')),
        h('div', { class: 'btns' }, button(t('Save the lockdown record'), () => savePairing('lockdown'), { kind: 'primary', disabled: off, id: 'save-lockdown' }), importButton('import-lockdown', 'slim'))]
        : [h('p', { class: 'second' }, t('iLoader X\'s Direct Connection opens with it. iBridgeX asks this iPhone for it in a computer\'s place, by every way it has, and keeps it only if iOS accepts.')),
          h('div', { class: 'btns' }, button(t('Ask for it'), () => run('lockdown', [ui.udid], () => said(t('The iPhone accepted. The lockdown record is saved.'))), { disabled: off, id: 'lockdown' }), importButton('import-lockdown'))]),
    h('section', { class: 'card stack' }, h('h2', {}, t('Hand it over to an app')),
      !ui.apps ? [h('p', { class: 'second' }, t('iBridgeX looks for the apps that read one and writes it where each expects it.')),
        h('div', {}, button(t('Look for apps'), () => run('targets', [ui.udid], r => { ui.apps = r; }), { disabled: off, id: 'look' }))]
        : !ui.apps.length ? [h('p', { class: 'second' }, t('None of the apps on this iPhone reads a pairing file.')), h('div', {}, button(t('Look again'), () => run('targets', [ui.udid], r => { ui.apps = r; }), { disabled: off }))]
          : [h('div', { class: 'rows' }, ui.apps.map(a => h('label', { class: 'row' }, h('span', { class: 'grow' }, h('strong', {}, a.shown || a.name), h('small', {}, a.id)), h('input', { type: 'checkbox', name: 'target', value: a.id, checked: true })))),
            h('div', {}, button(t('Hand it over'), () => { const ids = chosen(); if (ids.length) run('handOver', [ui.udid, ids], r => {
              const bad = r.filter(x => x.error);
              if (bad.length) ui.error = bad.map(x => `${x.name}: ${t(x.error)}`).join('\n'); else said(t('Handed over to {0}.', r.map(x => x.name).join(', ')));
            }); }, { kind: 'primary', disabled: off, id: 'hand' }))]),
    h('section', { class: 'card stack' }, h('h2', {}, t('Developer Mode')), h('p', { class: 'second' }, t('From iOS 16 signed apps open only with it on. If Settings doesn\'t list it, this makes it appear.')),
      h('div', {}, button(t('Show it in Settings'), () => run('developerMode', [ui.udid], r => said(r.on ? t('Developer Mode is on already.') : t('Now it\'s in Settings › Privacy & Security, at the bottom. Turn it on and restart.'))), { disabled: off, id: 'devmode' })))];
  });
}

/** A list Apple keeps, read when its tab opens. */
function applePanel(key, method, build) {
  const a = S.account;
  if (a && !ui[key] && !busy()) { ui[key] = { reading: true }; run(method, [], r => { ui[key] = r; }).then(() => { if (ui[key] && ui[key].reading) { ui[key] = { stopped: true }; draw(); } }); return; }
  paint($('panel'), [key, a && a.email, ui[key], busy(), ui.error], () => {
    if (!a) return h('section', { class: 'card empty' }, t('Sign in with your Apple Account to see them.'));
    if (!ui[key] || ui[key].reading) return null;
    if (ui[key].stopped) return h('section', { class: 'card empty' }, button(t('Try again'), () => { ui[key] = null; draw(); }));
    return build(ui[key]);
  });
}
const certificatesPanel = () => applePanel('certificates', 'certificates', ({ list, others }) => h('section', { class: 'card stack' }, h('h2', {}, t('Certificates')),
  h('p', { class: 'second' }, t('A free account has room for few. Apps signed with one you revoke stop opening until they\'re signed again.')),
  list.length ? h('div', { class: 'rows' }, list.map(c => h('div', { class: 'row' }, h('span', { class: 'grow' }, h('strong', {}, c.name + (c.current ? ' · ' + t('used by iBridgeX') : '')),
    h('small', {}, `…${c.serial.slice(-6)}` + (c.expires ? ' · ' + t('until {0}', day(Number(c.expires) < 1e11 ? c.expires * 1000 : c.expires)) : ''))),
  button(t('Revoke'), async () => { if (await confirm_(t('Revoke {0}?', c.name), t('Apps signed with it stop opening until they\'re signed again.'), t('Revoke'))) run('revoke', [c.serial], () => { ui.certificates = null; }); }, { kind: 'slim danger', disabled: busy() }))))
    : h('p', { class: 'empty' }, t('No certificates. iBridgeX makes one at the first install.')),
  others > 0 && h('p', { class: 'second small' }, t('Not listed: {0} made by Xcode, which can only be revoked at developer.apple.com.', others))));
const appIdsPanel = () => applePanel('appIds', 'appIds', ({ list, most }) => h('section', { class: 'card stack' }, h('h2', {}, t('App IDs')),
  h('p', { class: 'second' }, most ? t('{0} of {1} used. Each comes free 7 days after it was made: deleting one doesn\'t give it back sooner.', list.length, most) : t('A paid account has no weekly limit.')),
  list.length ? h('div', { class: 'rows' }, list.map(a => h('div', { class: 'row' }, h('span', { class: 'grow' }, h('strong', {}, a.name), h('small', {}, a.identifier),
    a.expires && h('small', {}, t('until {0}', day(Number(a.expires) < 1e11 ? a.expires * 1000 : a.expires)))),
  button(t('Delete'), async () => { if (await confirm_(t('Delete this App ID?'), a.identifier + '. ' + t('An app installed with it can\'t be renewed any more.'), t('Delete'))) run('deleteAppId', [a.id], () => { ui.appIds = null; }); }, { kind: 'slim danger', disabled: busy() }))))
    : h('p', { class: 'empty' }, t('No App IDs.'))));

function settingsPanel() {
  if (!ui.anisette) { ui.anisette = { chosen: '', list: [] }; call('anisette').then(r => { ui.anisette = r; draw(); }); }
  if (!lines.length) call('log').then(r => { lines = r.slice(); const e = $('log'); if (e) e.textContent = lines.join('\n') + '\n'; });
  const anisette = async (method, url) => { try { await call(method, url); ui.anisette = await call('anisette'); ui.error = ''; } catch (e) { ui.error = e.message; } draw(); };
  paint($('panel'), ['settings', S.settings, ui.anisette, kept.get('look'), busy()], () => {
    const own = h('input', { class: 'input', type: 'url', id: 'own-anisette', placeholder: 'https://', 'aria-label': t('Address of an anisette server') });
    return [h('section', { class: 'card stack' }, h('h2', {}, t('This page')),
      h('div', { class: 'btns' }, segments(t('Language'), [['it', 'Italiano'], ['en', 'English']], language, setLanguage),
        segments(t('Appearance'), [['', t('System')], ['light', t('Light')], ['dark', t('Dark')]], kept.get('look') || '', v => { kept.set('look', v); look(); draw(); }))),
    h('section', { class: 'card stack' }, h('h2', {}, t('For every install')), h('div', { class: 'rows' }, OPTIONS.map(([key, name, about]) =>
      toggle('s-' + key, name, about, S.settings[key], v => { ui.options = null; run('saveSettings', [{ [key]: v }]); })))),
    h('section', { class: 'card stack' }, h('h2', {}, t('Anisette server')), h('p', { class: 'second' }, t('Gives Apple\'s sign-in the data that identifies a Mac. It gets neither your email nor your password. If a sign-in fails, try another.')),
      h('div', { class: 'rows', role: 'radiogroup' }, [{ name: t('Automatic'), url: '', about: t('The first that works.') }, ...ui.anisette.list].map((a, i) => h('label', { class: 'row' },
        h('span', { class: 'grow' }, h('strong', {}, a.name), h('small', {}, a.about || a.url)), a.own && button(t('Remove'), e => { e.preventDefault(); anisette('removeAnisette', a.url); }, { kind: 'slim' }),
        h('input', { type: 'radio', name: 'anisette', id: 'a-' + i, checked: ui.anisette.chosen === a.url, onchange: () => anisette('chooseAnisette', a.url) })))),
      h('form', { class: 'who', onsubmit: e => { e.preventDefault(); if (own.value) anisette('chooseAnisette', own.value); } }, own, h('button', { class: 'btn' }, t('Add')))),
    h('section', { class: 'card stack' }, h('h2', {}, t('Log')), h('pre', { class: 'log', id: 'log', tabindex: 0 }, lines.join('\n') + '\n'), h('p', { class: 'second small' }, t('Emails and iPhone identifiers are left out of it.')),
      h('div', {}, button(t('Copy the log'), e => copy(lines.join('\n'), e.currentTarget), { kind: 'slim' }))),
    h('section', { class: 'card stack' }, h('h2', {}, t('Erase everything')), h('p', { class: 'second' }, t('Deletes the sign-in, the signing key, the pairing files and the settings kept here. Apps on the iPhone stay.')),
      h('div', {}, button(t('Erase everything'), async () => {
        if (await confirm_(t('Erase everything?'), t('The next install makes a new certificate, so you may have to revoke this one.'), t('Erase'))) { ui.options = ui.anisette = ui.certificates = ui.appIds = null; run('reset', [], () => said(t('Erased.'))); }
      }, { kind: 'danger', disabled: busy(), id: 'erase' })))];
  });
}
const PANELS = { install: ['Install', installPanel], pairing: ['Pairing', pairingPanel], certificates: ['Certificates', certificatesPanel], appIds: ['App IDs', appIdsPanel], settings: ['Settings', settingsPanel] };

// --- the start ---------------------------------------------------------------------------------

function start() {
  words();
  // The Mac's Companion puts it after a #, a-Shell's in the path (its browser encodes the #).
  let key = /^#([0-9a-f]{32,})$/.exec(location.hash) || /^\/([0-9a-f]{48})$/.exec(location.pathname);
  if (key) {
    key = key[1];
    history.replaceState(null, '', './');
    try { sessionStorage.setItem('key', key); } catch (e) { /* a reload will ask to start again */ }
  } else if (location.hostname === '127.0.0.1') { try { key = sessionStorage.getItem('key'); } catch (e) { key = null; } }
  if (!key) {
    if (location.hostname === '127.0.0.1' && location.port >= 47800 && location.port < 47820) end('This page belongs to an earlier start of the Companion. Open the one it opened last.');
    draw();
    return;
  }
  if (typeof CompressionStream === 'undefined') { end('This browser is too old. Use Safari 16.4 or later, or a current Chrome or Firefox.'); return; }
  // One page works at a time: the newest, unless one is in the middle of something.
  const others = new BroadcastChannel('ibridgex'), me = Math.random();
  others.onmessage = ({ data }) => {
    if (data.opened && data.opened !== me) { if (busy()) others.postMessage({ busy: data.opened }); else end('iBridgeX was opened in another tab.'); }
    if (data.busy === me) end('iBridgeX is working in another tab. Go back to it, or reload this one when it has finished.');
  };
  others.postMessage({ opened: me });
  worker = new Worker(document.documentElement.dataset.engine);
  worker.onmessage = heard;
  worker.onerror = e => end('The engine stopped: ' + (e.message || ''));
  draw();
  call('start', key).then(s => {
    S = Object.assign(s, S);
    if (here()) {
      small.ready();
      document.addEventListener('click', e => {
        const a = e.target.closest('a[target]');
        if (a) { e.preventDefault(); call('link', a.href).catch(() => {}); }
      });
      loop = new Worker(document.documentElement.dataset.engine);
      loop.onmessage = heard;
      loop.postMessage({ call: 'loopback', args: [key] });
    }
    draw();
  }, e => end(e.message));
  addEventListener('beforeunload', e => { if (busy()) e.preventDefault(); });
  addEventListener('dragover', e => { e.preventDefault(); if ($('own')) $('own').classList.add('drop'); });
  addEventListener('dragleave', e => { if (!e.relatedTarget && $('own')) $('own').classList.remove('drop'); });
  addEventListener('drop', e => { e.preventDefault(); if ($('own')) $('own').classList.remove('drop'); if (S && S.version) { ui.tab = 'install'; pickFile(e.dataTransfer.files[0]); } });
}
start();
