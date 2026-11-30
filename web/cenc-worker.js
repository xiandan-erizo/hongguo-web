/* Web Worker：在后台线程执行 MP4 CENC (AES-128-CTR) 本地解密，不阻塞页面交互。 */
'use strict';
importScripts('/cenc-decrypt.js');

self.onmessage = function (event) {
  var msg = event && event.data;
  if (!msg || typeof msg.id === 'undefined') return;
  try {
    var input = new Uint8Array(msg.buffer);
    var res = self.HongguoCenc.decryptMp4(input, msg.keyHex);
    var outBuf = res.buffer.buffer.slice(res.buffer.byteOffset, res.buffer.byteOffset + res.buffer.byteLength);
    self.postMessage(
      {
        id: msg.id,
        ok: true,
        buffer: outBuf,
        meta: {
          encrypted: res.encrypted,
          codec: res.codec,
          sampleCount: res.sampleCount,
          decryptedBytes: res.decryptedBytes,
          elapsedMs: res.elapsedMs
        }
      },
      [outBuf]
    );
  } catch (error) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: String((error && error.message) || error || '解密失败')
    });
  }
};
