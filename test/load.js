'use strict';
// The sources as the browser gets them: in the bundle's module system, with
// the browser's Buffer and stand-ins, never Node's own modules.
const fs = require('node:fs'), path = require('node:path');
const { bundle } = require('../build');
const { webcrypto } = require('node:crypto');

/** A fresh copy of the engine; `load(name)` gives one of its modules. */
function fresh() {
  const scope = { exports: null };
  // eslint-disable-next-line no-new-func
  new Function('scope', bundle('scope.exports = require;'))(scope);
  return scope.exports;
}
if (!globalThis.crypto) globalThis.crypto = webcrypto;
let shared = null;
const load = name => (shared = shared || fresh())(name);
module.exports = { load, fresh, fixture: name => fs.readFileSync(path.join(__dirname, 'fixtures', name)) };
