'use strict';
// One log for everything, kept in memory for the page. An address, an email
// or a UDID never goes in whole: people paste this into bug reports.

const KEEP = 600;
const lines = [];
let listener = null;

const hide = text => text
  .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g, '<email>')
  .replace(/\b([0-9A-F]{8})-[0-9A-F]{16}\b/gi, '$1-…').replace(/\b([0-9a-f]{6})[0-9a-f]{34}\b/gi, '$1…');

function line(text) {
  const entry = new Date().toISOString().slice(11, 23) + ' ' + hide(String(text));
  lines.push(entry);
  if (lines.length > KEEP) lines.shift();
  if (listener) listener(entry);
}

module.exports = { line, recent: () => lines.slice(), listen: f => { listener = f; } };
