'use strict';
// HTTP as the engine asks for it. A page can't reach Apple or GitHub's
// downloads itself (they don't allow other sites' scripts), so each request
// goes through the Companion, which hands it to this Mac's own curl: TLS is
// checked there, against the Mac's roots and Apple's.

const sleepError = 'it did not answer in time';
let relay = null;

class HttpError extends Error {
  constructor(message, timeout = false) { super(message); this.timeout = timeout; }
}
const cause = e => (e && e.message) || String(e);

/** Header fields in order; names compare without case. */
class Headers {
  constructor(pairs) { this.pairs = []; if (pairs) this.update(pairs); }
  get(name, dflt = null) {
    const low = name.toLowerCase(), found = this.pairs.find(([k]) => k.toLowerCase() === low);
    return found ? found[1] : dflt;
  }
  has(name) { return this.get(name) !== null; }
  set(name, value) {
    const low = name.toLowerCase();
    this.pairs = this.pairs.filter(([k]) => k.toLowerCase() !== low);
    this.pairs.push([name, String(value).replace(/[\r\n]/g, ' ')]);
  }
  update(other) { for (const [k, v] of other instanceof Headers ? other.pairs : Array.isArray(other) ? other : Object.entries(other)) this.set(k, v); }
  copy() { return new Headers(this); }
}

class Response {
  constructor(answer, url, timer) {
    this.status = answer.status; this.url = url;
    this.headers = new Headers(); this.headers.pairs = answer.headers;
    this.body = answer.body; this.timer = timer; this.left = Buffer.alloc(0);
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  contentLength() { const n = parseInt(this.headers.get('Content-Length'), 10); return isNaN(n) ? null : n; }
  /** The next piece of the body (an empty Buffer at its end). */
  async chunk(size = 1 << 20) {
    if (!this.left.length) {
      let r;
      try { r = await this.body.read(); } catch (e) { this.close(); throw new HttpError('the answer broke off: ' + (this.timer.over ? sleepError : cause(e)), this.timer.over); }
      if (r.done) { clearTimeout(this.timer.id); return Buffer.alloc(0); }
      this.left = Buffer.view(r.value);
    }
    const out = this.left.subarray(0, size);
    this.left = this.left.subarray(size);
    return out.length ? out : this.chunk(size);
  }
  async read() {
    const parts = [];
    for (;;) { const piece = await this.chunk(1 << 30); if (!piece.length) return Buffer.concat(parts); parts.push(piece); }
  }
  async text() { return (await this.read()).toString('utf8'); }
  async json() {
    const text = await this.text();
    try { return JSON.parse(text || 'null'); } catch (e) { throw new HttpError('the answer is not JSON (' + e.message + ')'); }
  }
  close() { clearTimeout(this.timer.id); this.body.cancel().catch(() => {}); }
}

class Client {
  constructor({ timeout = 30000, userAgent = null } = {}) { this.timeout = timeout; this.userAgent = userAgent; }

  /** The answer's head; read its body with read, json, text, chunk. */
  async request(method, url, { headers = null, body = null, json = undefined, timeout = null, redirects = 10, follow = true } = {}) {
    if (!relay) throw new HttpError('only the Companion can reach the network');
    headers = new Headers(headers || []);
    if (json !== undefined) { body = Buffer.from(JSON.stringify(json)); if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json'); }
    if (this.userAgent && !headers.has('User-Agent')) headers.set('User-Agent', this.userAgent);
    if (typeof body === 'string') body = Buffer.from(body);
    for (let i = 0; i <= redirects; i++) {
      let u;
      try { u = new URL(url); } catch (e) { throw new HttpError('not a web address: ' + String(url).slice(0, 80)); }
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new HttpError('not a web address: ' + String(url).slice(0, 80));
      const r = await this.send(method, u.href, headers, body, timeout === null ? this.timeout : timeout);
      const location = r.headers.get('Location');
      if (!follow || !location || ![301, 302, 303, 307, 308].includes(r.status)) return r;
      r.close();
      const next = new URL(location, u);
      if (u.protocol === 'https:' && next.protocol !== 'https:') throw new HttpError('it leads to an address without TLS');
      if (r.status === 303 || (r.status < 303 && method === 'POST')) { method = 'GET'; body = null; }
      if (next.origin !== u.origin) headers.pairs = headers.pairs.filter(([k]) => /^(accept|user-agent|content-type)$/i.test(k));
      url = next.href;
    }
    throw new HttpError('too many redirects');
  }

  async send(method, url, headers, body, ms) {
    const timer = { over: false }, stop = new AbortController();
    timer.id = setTimeout(() => { timer.over = true; stop.abort(); }, ms);
    try { return new Response(await relay({ method, url, headers: headers.pairs, body, signal: stop.signal }), url, timer); } catch (e) {
      clearTimeout(timer.id);
      throw new HttpError(timer.over ? sleepError : cause(e), timer.over);
    }
  }

  get(url, o) { return this.request('GET', url, o); }
  head(url, o) { return this.request('HEAD', url, o); }
  post(url, o) { return this.request('POST', url, o); }
  put(url, o) { return this.request('PUT', url, o); }
  patch(url, o) { return this.request('PATCH', url, o); }
  close() {}
}

/** The WebSocket anisette provisioning talks over: the browser's own. */
class Socket {
  constructor(ws) {
    this.ws = ws; this.messages = []; this.waiter = null; this.closed = false;
    const wake = () => { if (this.waiter) this.waiter(); };
    ws.onmessage = e => { if (typeof e.data === 'string') { this.messages.push(e.data); wake(); } };
    ws.onclose = () => { this.closed = true; wake(); };
  }
  async sendText(text) { this.ws.send(text); }
  /** The next text message; null once it closed. */
  async nextText(ms) {
    const until = Date.now() + ms;
    while (!this.messages.length) {
      if (this.closed) return null;
      if (Date.now() >= until) throw new HttpError('the WebSocket did not answer in time', true);
      await new Promise(r => { const t = setTimeout(r, until - Date.now()); this.waiter = () => { clearTimeout(t); r(); }; });
    }
    return this.messages.shift();
  }
  close() { this.ws.close(); }
}
function websocket(url, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => { ws.close(); reject(new HttpError('the WebSocket did not open in time', true)); }, timeout);
    ws.onopen = () => { clearTimeout(t); resolve(new Socket(ws)); };
    ws.onerror = () => { clearTimeout(t); reject(new HttpError('the WebSocket did not open')); };
  });
}

module.exports = { HttpError, Headers, Response, Client, websocket, cause, use: f => { relay = f; } };
