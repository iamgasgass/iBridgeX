'use strict';
// Files as the engine sees them: in memory. The few it must find again next
// time (`keep`) are also given to the store as they are written: the Companion
// puts them in a folder of this user's, a browser on its own in IndexedDB.

const files = new Map();
let store = null, writes = Promise.resolve(), failure = null;
// Downloads and signed apps are large and made again on demand.
const keeps = p => !/\.(ipa|part|tmp|unzipping)$/.test(p) && !p.startsWith('/downloads/') && !p.endsWith('.log');

const missing = p => Object.assign(new Error("ENOENT: no such file '" + p + "'"), { code: 'ENOENT' });
const need = p => { const f = files.get(p); if (!f) throw missing(p); return f; };

class File {
  constructor() { this.data = Buffer.alloc(0); this.size = 0; }
  get bytes() { return this.data.subarray(0, this.size); }
  write(data, at) {
    const end = at + data.length;
    if (end > this.data.length) {
      const grown = Buffer.alloc(Math.max(end, this.data.length + (this.data.length >> 1)));
      grown.set(this.bytes);
      this.data = grown;
    }
    this.data.set(data, at);
    this.size = Math.max(this.size, end);
  }
}

function changed(p) {
  if (!store || !keeps(p)) return;
  const f = files.get(p), data = f ? Buffer.from(f.bytes) : null;
  writes = writes.then(() => (data ? store.write(p, data) : store.remove(p))).catch(e => { failure = e; });
}

const open = new Map();
let nextFd = 3;

module.exports = {
  /** Uses `s` ({list, read, write, remove}) from now on, with what it holds. */
  async attach(s) {
    for (const name of await s.list()) { const f = new File(); f.write(await s.read(name), 0); files.set(name, f); }
    store = s;
  },
  /** Resolves once everything written so far is kept; throws if something couldn't be. */
  async settled() { await writes; if (failure) { const e = failure; failure = null; throw e; } },
  reset() { files.clear(); open.clear(); store = null; },

  readFileSync(p, encoding) { const b = Buffer.from(need(p).bytes); return encoding ? b.toString(encoding) : b; },
  writeFileSync(p, data) {
    const f = new File(); f.write(typeof data === 'string' ? Buffer.from(data) : data, 0);
    files.set(p, f); changed(p);
  },
  /** Puts `bytes` at `p` as they are: an app picked by the user isn't copied again. */
  adopt(p, bytes) { const f = new File(); f.data = Buffer.view(bytes); f.size = bytes.length; files.set(p, f); },
  existsSync: p => files.has(p),
  statSync: p => ({ size: need(p).size, isFile: () => true }),
  unlinkSync(p) { need(p); files.delete(p); changed(p); },
  renameSync(from, to) { files.set(to, need(from)); files.delete(from); changed(to); changed(from); },
  mkdirSync() {},
  readdirSync(p) { const at = p === '/' ? '/' : p + '/'; return [...files.keys()].filter(f => f.startsWith(at) && !f.slice(at.length).includes('/')).map(f => f.slice(at.length)); },
  all: () => [...files.keys()],
  rmSync(p) { for (const f of [...files.keys()]) if (f === p || f.startsWith(p + '/')) { files.delete(f); changed(f); } },

  openSync(p, flags) {
    let f;
    if (flags === 'w') { f = new File(); files.set(p, f); } else f = need(p);
    open.set(nextFd, { f, p, at: 0, written: flags === 'w' });
    return nextFd++;
  },
  closeSync(fd) { const o = open.get(fd); open.delete(fd); if (o && o.written) changed(o.p); },
  fstatSync: fd => ({ size: open.get(fd).f.size }),
  fsyncSync() {},
  writeSync(fd, data, offset = 0, length = data.length - offset, position = null) {
    const o = open.get(fd), at = position === null ? o.at : position;
    o.f.write(data.subarray(offset, offset + length), at);
    if (position === null) o.at += length;
    return length;
  },
  readSync(fd, target, offset, length, position) {
    const { f } = open.get(fd);
    return f.bytes.copy(target, offset, position, Math.min(position + length, f.size));
  },
  /** The bytes themselves, not a copy. */
  viewSync(fd, position, length) { return open.get(fd).f.bytes.subarray(position, position + length); },
};
