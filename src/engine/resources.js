'use strict';
// Apple's public certificates, which build.js puts in the bundle.
/* global CERTIFICATES */
function get(name) {
  const data = CERTIFICATES[name.replace('certs/', '')];
  if (!data) throw new Error('iBridgeX lacks ' + name);
  return Buffer.from(data, 'base64');
}
module.exports = { get };
