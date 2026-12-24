'use strict';
// usbmuxd, macOS's own service for iPhones on a cable: the list of them, this
// Mac's pairing records, and connections to an iPhone's ports. Property lists
// behind a 16-byte header (length, version 1, type 8, tag), little end first.

const plist = require('../engine/plist');
const { Closed } = require('./stream');

const NAMES = { 2: 'the iPhone is not connected any more', 3: 'the iPhone refused the connection', 5: 'usbmuxd did not understand' };
class MuxError extends Error {
  constructor(code) { super(NAMES[code] || 'usbmuxd refused (' + code + ')'); this.code = code; }
}

class Usbmux {
  /** `dial()` gives a new Stream to usbmuxd. */
  constructor(dial) { this.dial = dial; }

  async ask(stream, request) {
    const body = plist.dumpsXml(Object.assign({ ClientVersionString: 'iBridgeX', ProgName: 'iBridgeX', kLibUSBMuxVersion: 3 }, request));
    const head = Buffer.alloc(16);
    head.writeUInt32LE(16 + body.length, 0); head.writeUInt32LE(1, 4); head.writeUInt32LE(8, 8); head.writeUInt32LE(1, 12);
    await stream.writeAll(Buffer.concat([head, body]));
    const n = (await stream.readExact(16, 15)).readUInt32LE(0);
    if (n < 16 || n > 64 << 20) throw new Error('usbmuxd answered with something else');
    const reply = plist.loads(await stream.readExact(n - 16, 15));
    if (reply.MessageType === 'Result' && Number(reply.Number)) throw new MuxError(Number(reply.Number));
    return reply;
  }
  async once(request) {
    const stream = await this.dial();
    try { return await this.ask(stream, request); } finally { stream.close(); }
  }

  /** The iPhones on a cable: [{id, udid}]. Those usbmuxd sees over Wi-Fi are left out: pairing needs the cable. */
  async devices() {
    const reply = await this.once({ MessageType: 'ListDevices' });
    return (reply.DeviceList || []).map(d => d.Properties || {}).filter(p => p.ConnectionType === 'USB' && p.SerialNumber)
      .map(p => ({ id: Number(p.DeviceID), udid: udidOf(p.SerialNumber) }));
  }
  async buid() { return (await this.once({ MessageType: 'ReadBUID' })).BUID; }
  /** This Mac's pairing record with the iPhone, or null. */
  async readRecord(udid) {
    try {
      const { PairRecordData } = await this.once({ MessageType: 'ReadPairRecord', PairRecordID: udid });
      return PairRecordData ? plist.loads(PairRecordData) : null;
    } catch (e) { if (e instanceof MuxError || e instanceof plist.PlistError) return null; throw e; }
  }
  /** Kept by macOS itself: Finder and Xcode then trust the same pairing. */
  async saveRecord(device, record) {
    await this.once({ MessageType: 'SavePairRecord', PairRecordID: device.udid, DeviceID: device.id, PairRecordData: plist.dumpsXml(record) });
  }
  /** A Stream to `port` of the iPhone. */
  async connect(id, port) {
    const stream = await this.dial();
    try { await this.ask(stream, { MessageType: 'Connect', DeviceID: id, PortNumber: (port & 0xff) << 8 | port >> 8 }); } catch (e) {
      stream.close();
      throw e instanceof MuxError && e.code === 3 ? new Closed(e.message) : e;
    }
    return stream;
  }
}

/** Newer iPhones' UDIDs may come without their hyphen. */
const udidOf = serial => (/^[0-9A-F]{24}$/i.test(serial) ? serial.slice(0, 8) + '-' + serial.slice(8) : serial);

module.exports = { Usbmux, MuxError };
