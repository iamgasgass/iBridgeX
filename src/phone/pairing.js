'use strict';
// The iPhone paired with iBridgeX as if it were a computer beside it, from
// iOS 27: iBridgeX announces a computer that can be paired, Settings › Privacy
// & Security › Developer Mode lists it, and the code iBridgeX makes is typed
// there. What comes out is what a cable gives: a remote pairing the iPhone
// itself has accepted.

const crypto = require('../engine/crypto');
const mdns = require('./mdns');
const { HostIdentity, SERVICE_TYPE } = require('../engine/pairing/identity');
const { PairableHost, WrongCode } = require('./host');
const { Queue } = require('../engine/util');
const { line: log } = require('../engine/log');

const NAME = 'iBridgeX', TTL = 120;
const newCode = () => String(crypto.randomBytes(6).readUIntBE(0, 6) % 1000000).padStart(6, '0');

/** Resolves to {host, peer} once paired. `say(state, code)`: 'announced',
 *  'code' (with it), 'wrong', 'network' (nothing can be announced: why). */
async function pairWithItself(companion, say, cancelled = () => false) {
  const host = HostIdentity.generate(), events = new Queue();
  const label = 'ibridgex-' + host.identifier.toLowerCase().replace(/-/g, '').slice(0, 8) + '.local';
  const link = await companion.host({
    network: n => {
      const a = new mdns.Announcement(SERVICE_TYPE + '.local', host.identifier, label, [n.ip], n.port, host.txt(NAME));
      log(`pairing: announcing “${NAME}” on port ${n.port}`);
      return [a.packet(TTL), a.packet(0)];
    },
    connected: stream => events.put(stream),
    problem: text => say(text ? 'network' : 'announced', text),
    over: () => events.put(null),
  });
  say('announced');
  try {
    for (;;) {
      const stream = await events.get(500, undefined);
      if (cancelled()) throw new Error('Cancelled.');
      if (stream === undefined) continue;
      if (stream === null) throw new Error('iOS stopped the Companion while it was pairing. Try again, and keep the small window open.');
      log('pairing: Settings connected');
      // Settings may leave its page and come back: the wait for the code ends when it does, or when the user stops.
      const watch = setInterval(() => { if (cancelled()) stream.close(); }, 300);
      try {
        const peer = await new PairableHost(stream, host, NAME, text => log('pairing: ' + text)).accept(() => { const code = newCode(); say('code', code); return code; });
        link.paired();
        await new Promise(r => setTimeout(r, 400)); // the last message and the goodbye leave first
        return { host, peer };
      } catch (e) {
        if (cancelled()) throw new Error('Cancelled.');
        log('pairing: ' + e.message);
        say(e instanceof WrongCode ? 'wrong' : 'announced');
      } finally { clearInterval(watch); stream.close(); }
    }
  } finally { link.close(); }
}

module.exports = { NAME, pairWithItself };
