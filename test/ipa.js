'use strict';
// Apps for the tests, and a check of a signed one that shares nothing with the
// engine's signing: OpenSSL verifies the signature over each CodeDirectory,
// Node hashes every page it lists, unzip reads the archive.

const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), nc = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { load } = require('./load');
const { Buffer: B } = load('node/buffer.js'), vfs = load('node/fs.js'), plist = load('engine/plist.js'), { ZipWriter } = load('engine/sign/zip.js');

/** A thin arm64 executable, unsigned: __TEXT with one section at 0x1000, and an empty __LINKEDIT. */
function macho(text = 0x8000) {
  const d = Buffer.alloc(text + 0x4000);
  [0xFEEDFACF, 0x0100000C, 0, 2, 2, 152 + 72, 0, 0].forEach((v, i) => d.writeUInt32LE(v, i * 4));
  const segment = (at, size, name, off, length, sections) => {
    d.writeUInt32LE(0x19, at); d.writeUInt32LE(size, at + 4); d.write(name, at + 8);
    [0x100000000 + off, length, off, length].forEach((v, i) => d.writeBigUInt64LE(BigInt(v), at + 24 + i * 8));
    d.writeUInt32LE(sections, at + 64);
  };
  segment(32, 152, '__TEXT', 0, text, 1); d.write('__text', 104); d.write('__TEXT', 120); d.writeUInt32LE(0x1000, 152);
  segment(184, 72, '__LINKEDIT', text, 0x4000, 0);
  for (let i = 0x1000; i < text; i++) d[i] = i * 13 / 7 & 0xff;
  return d;
}
async function makeIpa(id, name, extra = []) {
  const info = (i, n, more = {}) => plist.dumpsXml({ CFBundleIdentifier: i, CFBundleExecutable: n, CFBundleName: n, CFBundleShortVersionString: '9.8.7', CFBundleVersion: '1', ...more });
  const z = new ZipWriter('/made.ipa'), dir = `Payload/${name}.app/`;
  await z.add(dir + 'Info.plist', info(id, name), 0o644);
  await z.add(dir + name, B.from(macho(0x24000)), 0o755);
  await z.add(dir + 'risorsa.bin', B.from(nc.randomBytes(300000)), 0o644);
  await z.add(dir + 'PlugIns/W.appex/Info.plist', info(id + '.w', 'W'), 0o644);
  await z.add(dir + 'PlugIns/W.appex/W', B.from(macho()), 0o755);
  await z.add(dir + 'Frameworks/F.framework/Info.plist', info('com.f', 'F'), 0o644);
  await z.add(dir + 'Frameworks/F.framework/F', B.from(macho()), 0o755);
  for (const [n, data] of extra) await z.add(dir + n, B.from(data), 0o644);
  z.finish();
  return Buffer.from(vfs.readFileSync('/made.ipa'));
}

/** Throws unless `ipa` is whole and every binary in it signed as iOS checks; its files by name otherwise. */
function check(ipa) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-ipa-')), at = f => path.join(dir, f);
  const run = (cmd, ...args) => { const r = spawnSync(cmd, args, { maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(cmd + ' ' + args[0] + ': ' + r.stderr + r.stdout.subarray(0, 300)); return r.stdout; };
  try {
    fs.writeFileSync(at('a.ipa'), ipa);
    run('unzip', '-q', '-o', at('a.ipa'), '-d', at('x'));
    const files = {}, walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files[path.relative(at('x'), p)] = fs.readFileSync(p); } };
    walk(at('x'));
    let signed = 0;
    for (const [name, m] of Object.entries(files)) {
      if (m.length < 4 || m.readUInt32LE(0) !== 0xFEEDFACF) continue;
      let c = 32, sig = null;
      for (let i = 0; i < m.readUInt32LE(16); i++) { if (m.readUInt32LE(c) === 0x1d) sig = m.subarray(m.readUInt32LE(c + 8)); c += m.readUInt32LE(c + 4); }
      if (!sig || sig.readUInt32BE(0) !== 0xFADE0CC0) throw new Error(name + ' is not signed');
      const blobs = new Map();
      for (let i = 0; i < sig.readUInt32BE(8); i++) { const o = sig.readUInt32BE(16 + i * 8); blobs.set(sig.readUInt32BE(12 + i * 8), sig.subarray(o, o + sig.readUInt32BE(o + 4))); }
      const cd = blobs.get(0), hash = cd.readUInt32BE(16), pages = cd.readUInt32BE(28), limit = cd.readUInt32BE(32), page = 1 << cd[39];
      if (pages !== Math.ceil(limit / page)) throw new Error(name + ': wrong number of pages');
      for (let i = 0; i < pages; i++) {
        const want = nc.createHash('sha256').update(m.subarray(i * page, Math.min((i + 1) * page, limit))).digest();
        if (!want.equals(cd.subarray(hash + i * 32, hash + i * 32 + 32))) throw new Error(name + ': page ' + i + ' does not match');
      }
      fs.writeFileSync(at('cd'), cd); fs.writeFileSync(at('cms'), blobs.get(0x10000).subarray(8));
      run('openssl', 'cms', '-verify', '-binary', '-inform', 'DER', '-noverify', '-in', at('cms'), '-content', at('cd'), '-out', '/dev/null');
      signed++;
    }
    if (!signed) throw new Error('nothing is signed');
    return files;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { macho, makeIpa, check };
