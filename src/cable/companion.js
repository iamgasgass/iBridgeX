'use strict';
// The Companion as the engine sees it: connections to macOS's usbmuxd, HTTPS
// to Apple and GitHub, and a folder of this user's. Everything it does is
// asked with the key it gave the page when it opened it.

const { Stream, Closed } = require('./stream');

const HIGH = 4 << 20;

class Pipe extends Stream {
  constructor(ws) {
    super();
    this.ws = ws;
    ws.onmessage = e => { if (typeof e.data !== 'string') this.push(new Uint8Array(e.data)); };
    ws.onclose = e => this.end(new Closed(e.reason || undefined));
  }
  async writeAll(data) {
    if (this.ended) throw this.ended;
    this.ws.send(data);
    // No more than a few megabytes wait in the browser at a time.
    while (this.ws.bufferedAmount > HIGH) {
      await new Promise(r => setTimeout(r, 2));
      if (this.ended) throw this.ended;
    }
  }
  close() { this.end(); this.ws.close(); }
}

class Companion {
  constructor(origin, key) { this.origin = origin; this.key = key; this.gone = 'The Companion is not running any more. Start it again from Terminal.'; }

  async call(method, path, { body, signal } = {}) {
    let r;
    try { r = await fetch(this.origin + path, { method, body, signal, headers: { 'X-Key': this.key }, cache: 'no-store' }); } catch (e) {
      if (signal && signal.aborted) throw e;
      throw Object.assign(new Error(this.gone), { gone: true });
    }
    if (r.status === 403) throw Object.assign(new Error('This page belongs to an earlier start of the Companion. Open the one it opened last.'), { gone: true });
    if (!r.ok) throw new Error('The Companion: ' + ((await r.text()).trim() || r.status));
    return r;
  }
  async hello() { return (await this.call('GET', '/api/hello')).json(); }
  async quit() { await this.call('POST', '/api/quit'); }

  /** A Stream to usbmuxd. */
  dial() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.origin.replace(/^http/, 'ws') + '/api/usbmux?' + this.key);
      ws.binaryType = 'arraybuffer';
      const failed = () => reject(Object.assign(new Error('The Companion can\'t reach macOS\'s service for iPhones. Is it still running?'), { gone: true }));
      ws.onerror = failed; ws.onclose = failed;
      ws.onopen = () => { ws.onerror = null; resolve(new Pipe(ws)); };
    });
  }

  /** One HTTP exchange, redirects not followed: {status, headers, body: a stream's reader}. */
  async relay({ method, url, headers, body, signal }) {
    // curl decodes nothing here, and works these two out itself.
    const kept = headers.filter(([k]) => !/^(accept-encoding|content-length|connection|host)$/i.test(k));
    const head = Buffer.from(JSON.stringify({ method, url, headers: kept, body: !!body }) + '\n');
    const r = await this.call('POST', '/api/fetch', { body: body ? Buffer.concat([head, body]) : head, signal });
    const reader = r.body.getReader();
    let first = Buffer.alloc(0), end;
    while ((end = first.indexOf(10)) < 0) {
      const { value, done } = await reader.read();
      if (done) throw new Error('the Companion\'s answer broke off');
      first = Buffer.concat([first, value]);
    }
    const answer = JSON.parse(first.subarray(0, end).toString());
    if (answer.error) { reader.cancel().catch(() => {}); throw new Error(answer.error); }
    let rest = first.subarray(end + 1);
    return { status: answer.status, headers: answer.headers, body: {
      read: async () => { if (rest && rest.length) { const value = rest; rest = null; return { value, done: false }; } return reader.read(); },
      cancel: () => reader.cancel() } };
  }

  /** The folder the engine's files are kept in (node/fs.js). */
  store() {
    const at = name => '/api/store' + name.split('/').map(encodeURIComponent).join('/');
    return {
      list: async () => (await (await this.call('GET', '/api/store')).json()).map(n => '/' + n),
      read: async name => Buffer.from(await (await this.call('GET', at(name))).arrayBuffer()),
      write: async (name, data) => { await this.call('PUT', at(name), { body: data }); },
      remove: async name => { await this.call('DELETE', at(name)); },
    };
  }
}

module.exports = { Companion, Pipe };
