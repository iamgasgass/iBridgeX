'use strict';
// Where iBridgeX keeps what it must find again (node/fs.js), and the settings.

const fs = require('fs');

const home = () => '';
const path = name => '/' + name;
function writePrivate(target, data) { fs.writeFileSync(target, Buffer.isBuffer(data) ? data : Buffer.from(String(data))); }
function readText(name, dflt = '') { try { return fs.readFileSync(path(name), 'utf8'); } catch (e) { return dflt; } }

const DEFAULTS = { increased_memory: true, remove_extensions: false, main_profile: true, anisette: '', anisette_servers: [] };

function merge(into, patch) {
  for (const k of Object.keys(DEFAULTS)) {
    const v = patch && patch[k];
    if (typeof v === typeof DEFAULTS[k] && Array.isArray(v) === Array.isArray(DEFAULTS[k])) into[k] = v;
  }
  return into;
}
function settings() {
  let saved = null;
  try { saved = JSON.parse(readText('settings.json', 'null')); } catch (e) { /* the defaults */ }
  return merge(JSON.parse(JSON.stringify(DEFAULTS)), saved);
}
function saveSettings(patch) { const s = merge(settings(), patch); writePrivate(path('settings.json'), JSON.stringify(s)); return s; }

module.exports = { home, path, writePrivate, readText, DEFAULTS, settings, saveSettings };
