#!/usr/bin/env node
'use strict';
// Puts the site together in dist/: the page, the Companion, and every module
// of src/ in one file, engine.js. Node's own modules only, nothing from npm.
//
//   node build.js            dist/
//   node build.js --watch    again at every change

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname, SRC = path.join(ROOT, 'src'), SITE = path.join(ROOT, 'site'), DIST = path.join(ROOT, 'dist');
const NODE = ['buffer', 'crypto', 'fs', 'path', 'zlib'];
const VERSION = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();

const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
  .flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

/** The module `request` names in `from` (both relative to src/). */
function resolve(from, request) {
  if (NODE.includes(request)) return 'node/' + request + '.js';
  if (!request.startsWith('.')) throw new Error(from + ' asks for ' + request + ', which a browser has not');
  const name = path.posix.join(path.posix.dirname(from), request) + (request.endsWith('.js') ? '' : '.js');
  if (!fs.existsSync(path.join(SRC, name))) throw new Error(from + ' asks for ' + request + ': there is no src/' + name);
  return name;
}

/** Every module of src/, then `start`, which has `require`. */
function bundle(start) {
  const modules = walk(SRC).filter(f => f.endsWith('.js')).map(f => {
    const name = path.relative(SRC, f).split(path.sep).join('/');
    const code = fs.readFileSync(f, 'utf8').replace(/require\('([^']+)'\)/g, (_, r) => `require('${resolve(name, r)}')`);
    return `${JSON.stringify(name)}: function (module, exports, require${name === 'node/buffer.js' ? '' : ', Buffer'}) {\n${code}\n}`;
  });
  const certs = {};
  for (const f of walk(path.join(ROOT, 'certs'))) certs[path.basename(f)] = fs.readFileSync(f).toString('base64');
  return `(function () {
const VERSION = ${JSON.stringify(VERSION)}, CERTIFICATES = ${JSON.stringify(certs)};
const cache = {};
function require(name) {
  if (!cache[name]) {
    const module = cache[name] = { exports: {} };
    MODULES[name](module, module.exports, require, name === 'node/buffer.js' ? undefined : require('node/buffer.js').Buffer);
  }
  return cache[name].exports;
}
const MODULES = {
${modules.join(',\n')}
};
${start}
})();
`;
}

function build(out = DIST) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(SITE, out, { recursive: true });
  fs.writeFileSync(path.join(out, 'engine.js'), "'use strict';\n" + bundle("require('app/worker.js');"));
  const stamp = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 10);
  // Every file the page loads is named with its contents, so a new version is never mixed with an old one.
  const files = walk(out).filter(f => /\.(js|css)$/.test(f));
  const names = files.map(f => [path.basename(f), path.basename(f) + '?' + stamp(f)]);
  for (const f of walk(out).filter(x => /\.(html|js)$/.test(x) && !x.endsWith('engine.js'))) {
    let text = fs.readFileSync(f, 'utf8').replaceAll('@VERSION@', VERSION);
    for (const [plain, stamped] of names) text = text.replaceAll(`"${plain}"`, `"${stamped}"`);
    fs.writeFileSync(f, text);
  }
  // Each Companion carries the SHA-256 of every file it serves, and the line that starts it the Companion's.
  const sum = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const listed = walk(out).map(f => path.relative(out, f).split(path.sep).join('/')).filter(f => !/^(companion|iphone)\./.test(f)).map(f => f + ':' + sum(path.join(out, f)));
  const roots = fs.readdirSync(path.join(ROOT, 'certs')).filter(f => /Root/.test(f))
    .map(f => '-----BEGIN CERTIFICATE-----\n' + fs.readFileSync(path.join(ROOT, 'certs', f)).toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----').join('\n');
  for (const [companion, line] of [['companion.pl', 'companion.sh'], ['companion.py', 'iphone.sh']].map(p => p.map(f => path.join(out, f)))) {
    fs.writeFileSync(companion, fs.readFileSync(companion, 'utf8').replaceAll('@VERSION@', VERSION).replace('@FILES@', '\n  ' + listed.join('\n  ') + '\n').replace('@APPLE_ROOTS@', roots));
    fs.writeFileSync(line, fs.readFileSync(line, 'utf8').replaceAll('@VERSION@', VERSION).replace('@SHA256@', sum(companion)));
  }
  return walk(out).length;
}

module.exports = { bundle, build, VERSION };

if (require.main === module) {
  console.log(`iBridgeX ${VERSION}: ${build()} files in dist/`);
  if (process.argv.includes('--watch')) {
    let t = null;
    for (const d of [SRC, SITE]) fs.watch(d, { recursive: true }, () => { clearTimeout(t); t = setTimeout(() => { try { console.log(`${build()} files`); } catch (e) { console.error(e.message); } }, 100); });
  }
}
