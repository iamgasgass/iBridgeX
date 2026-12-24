'use strict';
// The iPhone's Companion as the engine sees it: what the Mac's gives (HTTPS,
// a folder), and in place of usbmuxd the sockets a page can't open. Each is a
// WebSocket whose first message says {ok} or {error}; then bytes are passed on
// as they are.

const { Companion, Pipe } = require('../cable/companion');
const { Closed, Stream } = require('../cable/stream');
const { sleep } = require('../engine/util');

class PhoneCompanion extends Companion {
  constructor(origin, key) { super(origin, key); this.gone = 'The Companion is not running any more. Start it again in a-Shell.'; this.asking = null; }

  /** iOS stops a-Shell behind other apps and takes its sockets; the Companion
   *  has them again a few seconds after it's back. Whether it is. */
  back() {
    if (!this.asking) {
      this.asking = (async () => {
        for (let end = Date.now() + 20000; Date.now() < end; await sleep(700)) {
          try { await super.call('GET', '/api/hello'); return true; } catch (e) { if (!e.gone || e.message !== this.gone) return false; }
        }
        return false;
      })().finally(() => { this.asking = null; });
    }
    return this.asking;
  }
  async call(method, path, options = {}) {
    try { return await super.call(method, path, options); } catch (e) {
      if (e.message !== this.gone || path === '/api/quit' || !await this.back()) throw e;
      // What may have been done already isn't asked twice.
      if (method === 'POST') throw new Error('iOS stopped a-Shell in the middle of this. Keep it open and in front, then try again.');
      return super.call(method, path, options);
    }
  }

  /** An open WebSocket to `path`, after the Companion's first word: [ws, word]. */
  async socket(path) {
    try { return await this.open(path); } catch (e) {
      if (!e.gone || !await this.back()) throw e;
      return this.open(path);
    }
  }
  open(path) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.origin.replace(/^http/, 'ws') + path + '?' + this.key);
      ws.binaryType = 'arraybuffer';
      const failed = () => reject(Object.assign(new Error(this.gone), { gone: true }));
      ws.onerror = failed; ws.onclose = failed;
      ws.onmessage = e => {
        ws.onerror = ws.onclose = ws.onmessage = null;
        const word = JSON.parse(e.data);
        if (word.error) { ws.close(); reject(Object.assign(new Error(word.text || word.error), { code: word.error })); } else resolve([ws, word]);
      };
    });
  }
  /** A Stream to `port` of this iPhone, as the loopback reaches it. */
  async connect(port) { return new Pipe((await this.socket('/api/tcp/' + port))[0]); }

  /** The port the WireGuard app talks to. */
  async loopback() {
    const [ws] = await this.socket('/api/loopback');
    const s = { onpacket: null, onclose: null, close: () => ws.close(),
      send: (port, data) => { const b = Buffer.alloc(2 + data.length); b.writeUInt16BE(port, 0); b.set(data, 2); if (ws.readyState === 1) ws.send(b); } };
    ws.onmessage = e => { const b = Buffer.view(new Uint8Array(e.data)); if (s.onpacket) s.onpacket(b.readUInt16BE(0), b.subarray(2)); };
    ws.onclose = () => { if (s.onclose) s.onclose(); };
    return s;
  }

  /** The port and the announcements a computer is found by. `on` hears:
   *  network({ip, v6, port}), which answers what to announce; connected(stream);
   *  problem(text). */
  async host(on) {
    const [ws, word] = await this.socket('/api/host');
    let stream = null;
    const network = n => { const [live, goodbye] = on.network(n); ws.send(JSON.stringify({ live: live.toString('base64'), goodbye: goodbye.toString('base64') })); };
    ws.onmessage = e => {
      if (typeof e.data !== 'string') { if (stream) stream.push(new Uint8Array(e.data)); return; }
      const m = JSON.parse(e.data);
      if (m.network) network(m.network);
      else if (m.connected) on.connected(stream = new HostStream(ws));
      else if (m.closed) { if (stream) stream.end(); stream = null; } else if (m.problem !== undefined) on.problem(m.problem);
    };
    ws.onclose = () => { if (stream) stream.end(); on.over(); };
    network(word.network);
    return { close: () => { ws.onclose = null; ws.close(); }, paired: () => ws.send('{"paired":true}') };
  }

  async get(path) { return (await this.call('GET', path)).json(); }
  /** {wifi, mobile, vpn, up, lan}: the network, and whether the loopback carries a connection. */
  network() { return this.get('/api/network'); }
  /** The ports open on this iPhone from `from` on, a stretch at a time: {open, next, silent}. */
  ports(from) { return this.get('/api/ports/' + from); }
  /** One of the page's links, opened by iOS: a-Shell's browser would put it in the page's place. */
  async link(href) { return (await this.call('POST', '/api/open', { body: Buffer.from(href) })).json(); }
  /** A file where the Files app shows it: On My iPhone › a-Shell › iBridgeX. */
  async leave(name, data) { await this.call('PUT', '/api/files/' + name, { body: data }); }
  /** What this iPhone's mDNSResponder answers to `question`, in packets. */
  async mdns(question) {
    const answers = await (await this.call('POST', '/api/mdns', { body: question })).json();
    return answers.map(a => Buffer.from(a, 'base64'));
  }
}

/** The connection Settings opened, over the announcements' WebSocket. */
class HostStream extends Stream {
  constructor(ws) { super(); this.ws = ws; }
  async writeAll(data) { if (this.ended) throw this.ended; this.ws.send(data); }
  close() { if (!this.ended) { this.end(new Closed()); if (this.ws.readyState === 1) this.ws.send('{"close":true}'); } }
}

module.exports = { PhoneCompanion };
