'use strict';
// A connection to the iPhone as the services read it: exact counts, with a limit of time.

const { TimeoutError } = require('../engine/util');

class Closed extends Error {
  constructor(message = 'the iPhone closed the connection') { super(message); this.code = 'EOF'; }
}

/** Whoever owns the transport calls `push` with what arrives and `end` when it closes. */
class Stream {
  constructor() { this.held = []; this.have = 0; this.waiter = null; this.ended = null; }
  push(bytes) { this.held.push(Buffer.view(bytes)); this.have += bytes.length; this.wake(); }
  end(error = new Closed()) { if (!this.ended) this.ended = error; this.wake(); }
  wake() { const w = this.waiter; this.waiter = null; if (w) w(); }

  /** What has arrived already, without waiting. */
  takeAll() { const all = Buffer.concat(this.held, this.have); this.held = []; this.have = 0; return all; }

  async readExact(n, seconds = 60) {
    const until = Date.now() + seconds * 1000;
    while (this.have < n) {
      if (this.ended) throw this.ended;
      const left = until - Date.now();
      if (left <= 0) throw new TimeoutError('the iPhone did not answer in time');
      await new Promise(resolve => {
        const t = setTimeout(() => { if (this.waiter === done) this.waiter = null; resolve(); }, Math.min(left, 60000));
        const done = () => { clearTimeout(t); resolve(); };
        this.waiter = done;
      });
    }
    let first = this.held[0];
    if (!n) return Buffer.alloc(0);
    if (first.length < n) {
      // Only the pieces needed are joined: a long answer isn't copied again at each read.
      const parts = [];
      let got = 0;
      while (got < n) { const p = this.held.shift(); parts.push(p); got += p.length; }
      first = Buffer.concat(parts, got);
      this.held.unshift(first);
    }
    const out = first.subarray(0, n);
    if (first.length === n) this.held.shift(); else this.held[0] = first.subarray(n);
    this.have -= n;
    return out;
  }
  // write: siboot X's name for it.
  write(data) { return this.writeAll(data); }
}

module.exports = { Closed, Stream };
