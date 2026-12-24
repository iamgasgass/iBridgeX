'use strict';
const join = (...parts) => {
  const out = [];
  for (const p of parts.join('/').split('/')) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return (parts[0].startsWith('/') ? '/' : '') + out.join('/');
};
const basename = p => p.slice(p.lastIndexOf('/') + 1);
const dirname = p => (p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : p.startsWith('/') ? '/' : '.');
module.exports = { join, basename, dirname };
