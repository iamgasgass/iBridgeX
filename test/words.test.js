'use strict';
// Every word of the page has its Italian, and no Italian is left over.
const test = require('node:test'), assert = require('node:assert'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const site = f => fs.readFileSync(path.join(__dirname, '../site', f), 'utf8');

test('every word of the page is in Italian too', () => {
  const window = {};
  vm.runInNewContext(site('italian.js'), { window });
  const words = new Set(), page = site('page.js'), plain = s => s.replace(/\\'/g, "'");
  for (const m of site('index.html').matchAll(/<(\w+)[^>]*\sdata-t>([^<]+)</g)) words.add(m[2]);
  // t('…'), and the tables whose words reach t() later.
  for (const m of page.matchAll(/(?<![\w$])t\(([^()]*?)'((?:[^'\\]|\\.)*)'/g)) words.add(plain(m[2]));
  for (const name of ['STEP', 'LOOK']) for (const m of new RegExp(`const ${name} = \\{(.*?)\\};`, 's').exec(page)[1].matchAll(/: '((?:[^'\\]|\\.)*)'/g)) words.add(plain(m[1]));
  for (const m of /const APPS = \[(.*?)\n\];/s.exec(page)[1].matchAll(/, '((?:[^'\\]|\\.)*)'\]/g)) words.add(plain(m[1]));
  for (const m of /const OPTIONS = \[(.*?)\n\];/s.exec(page)[1].matchAll(/, '((?:[^'\\]|\\.)*)'/g)) words.add(plain(m[1]));
  for (const m of /const PANELS = \{(.*?)\};/s.exec(page)[1].matchAll(/\['([^']+)'/g)) words.add(m[1]);
  assert.ok(words.size > 150, String(words.size));
  assert.deepEqual([...words].filter(w => window.ITALIAN[w] === undefined), []);
  const engine = fs.readdirSync(path.join(__dirname, '../src'), { recursive: true }).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(__dirname, '../src', f), 'utf8')).join('\n').replace(/\\'/g, "'") + site('companion.py') + plain(page);
  assert.deepEqual(Object.keys(window.ITALIAN).filter(w => !words.has(w) && !engine.includes(w)), []);
  for (const [w, it] of Object.entries(window.ITALIAN)) assert.deepEqual([...it.matchAll(/\{\d\}/g)].map(String).sort(), [...w.matchAll(/\{\d\}/g)].map(String).sort(), w);
});
