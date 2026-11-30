/* 纯 JS MP4 CENC (AES-128-CTR) 客户端解密器
 *
 * 用途：浏览器直接从上游 CDN 拉取红果加密 MP4 后，在 Web Worker 内本地解密并重建
 * 明文 moov，生成 Blob URL 交给 <video> 播放——实现零服务端视频流量中转。
 *
 * 支持特性：
 * - 标准 FIPS-197 AES-128（32-bit T-table 加速，无外部依赖，HTTP/HTTPS 均可运行）
 * - ISO/IEC 23001-7 cenc (AES-128-CTR) 整样本（senc flags=0）与子样本（senc flags&2）解密
 * - 8 字节与 16 字节每样本 IV（优先读 tenc.defaultPerSampleIvSize，兼容推断）
 * - 32 位 stco 与 64 位 co64 chunk offset 读取及 moov 缩容后的自动偏移修正
 * - encv -> frma/avc1/hvc1、enca -> frma/mp4a 还原，剥离 sinf/senc/saio/saiz/sgpd/sbgp
 * - 能力守卫：遇 cbcs/cens/cbc1 或分片 MP4（moof/mvex）快速失败并报明确原因
 *
 * 兼容 Web Worker (importScripts)、浏览器全局与 Node.js (require / vm)。
 */
(function (root) {
  'use strict';

  // ---- FIPS-197 AES-128 T-table 初始化 ----
  var SBOX = new Uint8Array([
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
  ]);
  var RCON = [0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36];
  var TE0 = new Uint32Array(256);
  var TE1 = new Uint32Array(256);
  var TE2 = new Uint32Array(256);
  var TE3 = new Uint32Array(256);

  (function initTables() {
    for (var i = 0; i < 256; i++) {
      var s = SBOX[i];
      var s2 = ((s << 1) ^ ((s & 0x80) ? 0x1b : 0)) & 0xff;
      var s3 = s2 ^ s;
      var t0 = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
      TE0[i] = t0;
      TE1[i] = ((t0 >>> 8) | (t0 << 24)) >>> 0;
      TE2[i] = ((t0 >>> 16) | (t0 << 16)) >>> 0;
      TE3[i] = ((t0 >>> 24) | (t0 << 8)) >>> 0;
    }
  })();

  function expandAes128Key(key) {
    if (!key || key.length !== 16) throw new Error('AES-128 key must be 16 bytes');
    var rk = new Uint32Array(44);
    for (var i = 0; i < 4; i++) {
      rk[i] = ((key[i * 4] << 24) | (key[i * 4 + 1] << 16) | (key[i * 4 + 2] << 8) | key[i * 4 + 3]) >>> 0;
    }
    for (var r = 0; r < 10; r++) {
      var prev = rk[r * 4 + 3];
      var sub = (
        (SBOX[(prev >>> 16) & 0xff] << 24) |
        (SBOX[(prev >>> 8) & 0xff] << 16) |
        (SBOX[prev & 0xff] << 8) |
        SBOX[(prev >>> 24) & 0xff]
      ) >>> 0;
      var w0 = (rk[r * 4] ^ sub ^ ((RCON[r] << 24) >>> 0)) >>> 0;
      var w1 = (rk[r * 4 + 1] ^ w0) >>> 0;
      var w2 = (rk[r * 4 + 2] ^ w1) >>> 0;
      var w3 = (rk[r * 4 + 3] ^ w2) >>> 0;
      rk[r * 4 + 4] = w0;
      rk[r * 4 + 5] = w1;
      rk[r * 4 + 6] = w2;
      rk[r * 4 + 7] = w3;
    }
    return rk;
  }

  function aes128EncryptBlock(rk, in0, in1, in2, in3, out, outOff) {
    var s0 = (in0 ^ rk[0]) >>> 0;
    var s1 = (in1 ^ rk[1]) >>> 0;
    var s2 = (in2 ^ rk[2]) >>> 0;
    var s3 = (in3 ^ rk[3]) >>> 0;
    var t0, t1, t2, t3;
    for (var r = 1; r <= 9; r++) {
      var base = r * 4;
      t0 = (TE0[s0 >>> 24] ^ TE1[(s1 >>> 16) & 0xff] ^ TE2[(s2 >>> 8) & 0xff] ^ TE3[s3 & 0xff] ^ rk[base]) >>> 0;
      t1 = (TE0[s1 >>> 24] ^ TE1[(s2 >>> 16) & 0xff] ^ TE2[(s3 >>> 8) & 0xff] ^ TE3[s0 & 0xff] ^ rk[base + 1]) >>> 0;
      t2 = (TE0[s2 >>> 24] ^ TE1[(s3 >>> 16) & 0xff] ^ TE2[(s0 >>> 8) & 0xff] ^ TE3[s1 & 0xff] ^ rk[base + 2]) >>> 0;
      t3 = (TE0[s3 >>> 24] ^ TE1[(s0 >>> 16) & 0xff] ^ TE2[(s1 >>> 8) & 0xff] ^ TE3[s2 & 0xff] ^ rk[base + 3]) >>> 0;
      s0 = t0; s1 = t1; s2 = t2; s3 = t3;
    }
    t0 = (((SBOX[s0 >>> 24] << 24) | (SBOX[(s1 >>> 16) & 0xff] << 16) | (SBOX[(s2 >>> 8) & 0xff] << 8) | SBOX[s3 & 0xff]) ^ rk[40]) >>> 0;
    t1 = (((SBOX[s1 >>> 24] << 24) | (SBOX[(s2 >>> 16) & 0xff] << 16) | (SBOX[(s3 >>> 8) & 0xff] << 8) | SBOX[s0 & 0xff]) ^ rk[41]) >>> 0;
    t2 = (((SBOX[s2 >>> 24] << 24) | (SBOX[(s3 >>> 16) & 0xff] << 16) | (SBOX[(s0 >>> 8) & 0xff] << 8) | SBOX[s1 & 0xff]) ^ rk[42]) >>> 0;
    t3 = (((SBOX[s3 >>> 24] << 24) | (SBOX[(s0 >>> 16) & 0xff] << 16) | (SBOX[(s1 >>> 8) & 0xff] << 8) | SBOX[s2 & 0xff]) ^ rk[43]) >>> 0;
    out[outOff]      = (t0 >>> 24) & 0xff;
    out[outOff + 1]  = (t0 >>> 16) & 0xff;
    out[outOff + 2]  = (t0 >>> 8) & 0xff;
    out[outOff + 3]  = t0 & 0xff;
    out[outOff + 4]  = (t1 >>> 24) & 0xff;
    out[outOff + 5]  = (t1 >>> 16) & 0xff;
    out[outOff + 6]  = (t1 >>> 8) & 0xff;
    out[outOff + 7]  = t1 & 0xff;
    out[outOff + 8]  = (t2 >>> 24) & 0xff;
    out[outOff + 9]  = (t2 >>> 16) & 0xff;
    out[outOff + 10] = (t2 >>> 8) & 0xff;
    out[outOff + 11] = t2 & 0xff;
    out[outOff + 12] = (t3 >>> 24) & 0xff;
    out[outOff + 13] = (t3 >>> 16) & 0xff;
    out[outOff + 14] = (t3 >>> 8) & 0xff;
    out[outOff + 15] = t3 & 0xff;
  }

  // ---- 字节读写辅助 ----
  function readU16(data, off) {
    return ((data[off] << 8) | data[off + 1]) >>> 0;
  }
  function readU32(data, off) {
    return (((data[off] << 24) >>> 0) | (data[off + 1] << 16) | (data[off + 2] << 8) | data[off + 3]) >>> 0;
  }
  function readU64(data, off) {
    var hi = readU32(data, off);
    var lo = readU32(data, off + 4);
    var val = hi * 4294967296 + lo;
    if (val > Number.MAX_SAFE_INTEGER) throw new Error('MP4 64-bit size exceeds safe integer');
    return val;
  }
  function writeU32(data, off, val) {
    data[off]     = (val >>> 24) & 0xff;
    data[off + 1] = (val >>> 16) & 0xff;
    data[off + 2] = (val >>> 8) & 0xff;
    data[off + 3] = val & 0xff;
  }
  function writeU64(data, off, val) {
    var hi = Math.floor(val / 4294967296) >>> 0;
    var lo = (val >>> 0);
    writeU32(data, off, hi);
    writeU32(data, off + 4, lo);
  }
  function read4cc(data, off) {
    return String.fromCharCode(data[off], data[off + 1], data[off + 2], data[off + 3]);
  }
  function write4cc(data, off, str) {
    data[off]     = str.charCodeAt(0) & 0xff;
    data[off + 1] = str.charCodeAt(1) & 0xff;
    data[off + 2] = str.charCodeAt(2) & 0xff;
    data[off + 3] = str.charCodeAt(3) & 0xff;
  }
  function hexToBytes(hex) {
    var clean = String(hex || '').trim();
    if (!/^[0-9a-fA-F]{32}$/.test(clean)) throw new Error('Invalid 16-byte hex key');
    var out = new Uint8Array(16);
    for (var i = 0; i < 16; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  function concatU8(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total);
    var pos = 0;
    for (var j = 0; j < parts.length; j++) {
      out.set(parts[j], pos);
      pos += parts[j].length;
    }
    return out;
  }

  // ---- MP4 Box 解析 ----
  var CONTAINER_TYPES = {
    moov: 1, trak: 1, mdia: 1, minf: 1, stbl: 1, edts: 1, dinf: 1, udta: 1, sinf: 1, schi: 1
  };
  var PRUNE_TYPES = {
    senc: 1, saio: 1, saiz: 1, sgpd: 1, sbgp: 1
  };

  function parseBoxes(data, start, end) {
    var boxes = [];
    var off = start;
    while (off + 8 <= end) {
      var size = readU32(data, off);
      var typ = read4cc(data, off + 4);
      var hdr = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        size = readU64(data, off + 8);
        hdr = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < hdr || off + size > end) break;
      var children = CONTAINER_TYPES[typ] ? parseBoxes(data, off + hdr, off + size) : null;
      boxes.push({ typ: typ, off: off, size: size, hdr: hdr, children: children });
      off += size;
    }
    return boxes;
  }

  function findChild(box, typ) {
    var list = (box && box.children) || [];
    for (var i = 0; i < list.length; i++) if (list[i].typ === typ) return list[i];
    return null;
  }

  function findBoxInRange(data, typ, start, end) {
    var c0 = typ.charCodeAt(0), c1 = typ.charCodeAt(1), c2 = typ.charCodeAt(2), c3 = typ.charCodeAt(3);
    for (var p = Math.max(4, start + 4); p + 4 <= end; p++) {
      if (data[p] === c0 && data[p + 1] === c1 && data[p + 2] === c2 && data[p + 3] === c3) {
        var boxOff = p - 4;
        var sz = readU32(data, boxOff);
        var hdr = 8;
        if (sz === 1) {
          if (boxOff + 16 > end) continue;
          sz = readU64(data, boxOff + 8);
          hdr = 16;
        } else if (sz === 0) {
          sz = end - boxOff;
        }
        if (sz >= hdr && boxOff + sz <= end) {
          return { typ: typ, off: boxOff, size: sz, hdr: hdr };
        }
      }
    }
    return null;
  }

  // 解析轨道 stsd 中的 sinf 加密参数（scheme / ivSize）
  function inspectTrackEncryption(data, stbl) {
    var stsd = findChild(stbl, 'stsd');
    if (!stsd) return null;
    var sinf = findBoxInRange(data, 'sinf', stsd.off + stsd.hdr, stsd.off + stsd.size);
    if (!sinf) return null;
    var scheme = null;
    var schm = findBoxInRange(data, 'schm', sinf.off + sinf.hdr, sinf.off + sinf.size);
    if (schm && schm.off + schm.hdr + 8 <= schm.off + schm.size) {
      scheme = read4cc(data, schm.off + schm.hdr + 4);
    }
    var ivSize = 8;
    var tenc = findBoxInRange(data, 'tenc', sinf.off + sinf.hdr, sinf.off + sinf.size);
    if (tenc && tenc.off + tenc.hdr + 8 <= tenc.off + tenc.size) {
      ivSize = data[tenc.off + tenc.hdr + 7] || 8;
    }
    return { scheme: scheme, ivSize: ivSize };
  }

  // AES-128-CTR 就地解密一段密文（支持跨子样本保持连续计数器与字节偏移）
  function ctrXorInPlace(rk, state, data, offset, length) {
    var pos = offset;
    var end = offset + length;
    var ks = state.ks;
    var ksPos = state.ksPos;
    while (pos < end) {
      if (ksPos === 16) {
        aes128EncryptBlock(rk, state.c0, state.c1, state.c2, state.c3, ks, 0);
        // ISO/IEC 23001-7：递增低 64 位大端计数器（c2:c3）
        state.c3 = (state.c3 + 1) >>> 0;
        if (state.c3 === 0) state.c2 = (state.c2 + 1) >>> 0;
        ksPos = 0;
      }
      var take = Math.min(16 - ksPos, end - pos);
      for (var i = 0; i < take; i++) {
        data[pos + i] ^= ks[ksPos + i];
      }
      pos += take;
      ksPos += take;
    }
    state.ksPos = ksPos;
  }

  function makeCtrState(ivBytes, ivLen) {
    var c0 = readU32(ivBytes, 0);
    var c1 = readU32(ivBytes, 4);
    var c2 = ivLen === 16 ? readU32(ivBytes, 8) : 0;
    var c3 = ivLen === 16 ? readU32(ivBytes, 12) : 0;
    return { c0: c0, c1: c1, c2: c2, c3: c3, ks: new Uint8Array(16), ksPos: 16 };
  }

  function rebuildMoov(data, moovBox) {
    function clone(box) {
      return {
        typ: box.typ, off: box.off, size: box.size, hdr: box.hdr,
        children: box.children ? box.children.map(clone) : null
      };
    }
    function prune(box) {
      if (!box.children) return box;
      var keep = [];
      for (var i = 0; i < box.children.length; i++) {
        var c = box.children[i];
        if (PRUNE_TYPES[c.typ]) continue;
        keep.push(prune(c));
      }
      box.children = keep;
      return box;
    }
    function walk(box, fn) {
      if (!box.children) return;
      for (var i = 0; i < box.children.length; i++) {
        var c = box.children[i];
        fn(c);
        walk(c, fn);
      }
    }

    var tree = prune(clone(moovBox));
    var patches = Object.create(null);
    var detectedCodec = '';

    walk(tree, function (b) {
      if (b.typ !== 'stsd') return;
      var content = b.off + b.hdr;
      var count = readU32(data, content + 4);
      var p = content + 8;
      var entries = [];
      for (var i = 0; i < count; i++) {
        var esize = readU32(data, p);
        var etyp = read4cc(data, p + 4);
        if (etyp === 'encv' || etyp === 'enca') {
          var hdrSize = etyp === 'encv' ? 78 : 28;
          var children = parseBoxes(data, p + 8 + hdrSize, p + esize);
          var sinf = null;
          var hasAvcC = false;
          var hasHvcC = false;
          for (var ci = 0; ci < children.length; ci++) {
            if (children[ci].typ === 'sinf') sinf = children[ci];
            if (children[ci].typ === 'avcC') hasAvcC = true;
            if (children[ci].typ === 'hvcC') hasHvcC = true;
          }
          var frma = sinf ? findChild(sinf, 'frma') : null;
          var original = (frma && frma.size === frma.hdr + 4) ? read4cc(data, frma.off + frma.hdr) : null;
          var newType = original || (etyp === 'enca' ? 'mp4a' : (hasAvcC && !hasHvcC ? 'avc1' : (hasHvcC && !hasAvcC ? 'hvc1' : null)));
          if (etyp === 'encv') {
            if (['avc1', 'avc3', 'hvc1', 'hev1'].indexOf(newType) === -1) {
              throw new Error('无法确定加密视频原始编码（' + (newType || '未知') + '）');
            }
            detectedCodec = newType;
          }
          var entryHead = new Uint8Array(8 + hdrSize);
          write4cc(entryHead, 4, newType);
          entryHead.set(data.subarray(p + 8, p + 8 + hdrSize), 8);
          var extras = [entryHead];
          for (var cj = 0; cj < children.length; cj++) {
            if (children[cj].typ !== 'sinf') {
              extras.push(data.subarray(children[cj].off, children[cj].off + children[cj].size));
            }
          }
          var fullEntry = concatU8(extras);
          writeU32(fullEntry, 0, fullEntry.length);
          entries.push(fullEntry);
        } else {
          entries.push(data.subarray(p, p + esize));
        }
        p += esize;
      }
      var stsdHdr = new Uint8Array(b.hdr + 8);
      stsdHdr.set(data.subarray(b.off, content + 8), 0);
      writeU32(stsdHdr, b.hdr + 4, entries.length);
      var fullStsd = concatU8([stsdHdr].concat(entries));
      writeU32(fullStsd, 0, fullStsd.length);
      patches[b.off] = fullStsd;
    });

    function serialize(box) {
      if (!box.children) {
        return patches[box.off] || data.subarray(box.off, box.off + box.size);
      }
      var bodyParts = [];
      for (var i = 0; i < box.children.length; i++) bodyParts.push(serialize(box.children[i]));
      var body = concatU8(bodyParts);
      var hdrb = new Uint8Array(box.hdr);
      hdrb.set(data.subarray(box.off, box.off + box.hdr), 0);
      if (box.hdr === 8) {
        writeU32(hdrb, 0, 8 + body.length);
      } else {
        writeU32(hdrb, 0, 1);
        writeU64(hdrb, 8, 16 + body.length);
      }
      return concatU8([hdrb, body]);
    }

    var first = serialize(tree);
    var delta = moovBox.size - first.length;
    var moovEnd = moovBox.off + moovBox.size;

    if (delta !== 0) {
      walk(tree, function (b) {
        if (b.typ === 'stco') {
          var nc = readU32(data, b.off + 12);
          for (var i = 0; i < nc; i++) {
            var pos = b.off + 16 + i * 4;
            var v = readU32(data, pos);
            if (v >= moovEnd) writeU32(data, pos, v - delta);
          }
        } else if (b.typ === 'co64') {
          var nc64 = readU32(data, b.off + 12);
          for (var j = 0; j < nc64; j++) {
            var pos64 = b.off + 16 + j * 8;
            var v64 = readU64(data, pos64);
            if (v64 >= moovEnd) writeU64(data, pos64, v64 - delta);
          }
        }
      });
      return { moov: serialize(tree), codec: detectedCodec };
    }
    return { moov: first, codec: detectedCodec };
  }

  /**
   * 解密完整的 CENC-AES-128-CTR MP4（就地修改传入的 Uint8Array 以节省内存）。
   * @param {Uint8Array|ArrayBuffer} input
   * @param {Uint8Array|string} key - 16 字节 Uint8Array 或 32 位 hex 字符串
   * @returns {{ buffer: Uint8Array, encrypted: boolean, codec: string, sampleCount: number, decryptedBytes: number, elapsedMs: number }}
   */
  function decryptMp4(input, key) {
    var started = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var data = input instanceof Uint8Array ? input : new Uint8Array(input);
    var total = data.length;
    if (total < 16 || read4cc(data, 4) !== 'ftyp') {
      throw new Error('下载内容不是合法 MP4 文件（缺少 ftyp 头）');
    }
    var keyBytes = typeof key === 'string' ? hexToBytes(key) : new Uint8Array(key);
    var rk = expandAes128Key(keyBytes);

    var top = parseBoxes(data, 0, total);
    var moov = null;
    for (var ti = 0; ti < top.length; ti++) {
      if (top[ti].typ === 'moov') moov = top[ti];
      if (top[ti].typ === 'moof') throw new Error('暂不支持分片（fragmented）加密 MP4');
    }
    if (!moov) throw new Error('MP4 缺少 moov 元数据，无法解密');
    if (findChild(moov, 'mvex')) throw new Error('暂不支持分片（mvex）加密 MP4');

    // 收集所有 trak -> mdia -> minf -> stbl
    var stbls = [];
    var moovChildren = moov.children || [];
    for (var i = 0; i < moovChildren.length; i++) {
      if (moovChildren[i].typ !== 'trak') continue;
      var mdia = findChild(moovChildren[i], 'mdia');
      var minf = mdia && findChild(mdia, 'minf');
      var stbl = minf && findChild(minf, 'stbl');
      if (stbl) stbls.push(stbl);
    }

    var encryptedTracks = 0;
    var totalSamples = 0;
    var decryptedBytes = 0;

    for (var s = 0; s < stbls.length; s++) {
      var stblBox = stbls[s];
      var enc = inspectTrackEncryption(data, stblBox);
      if (!enc) continue; // 明文轨跳过
      encryptedTracks += 1;
      if (enc.scheme && enc.scheme !== 'cenc') {
        throw new Error('不支持的加密方案：' + enc.scheme + '（仅支持 cenc AES-128-CTR）');
      }
      var ivLen = enc.ivSize === 16 ? 16 : 8;
      if (enc.ivSize !== 8 && enc.ivSize !== 16) {
        throw new Error('不支持的 IV 长度：' + enc.ivSize + ' 字节');
      }

      var stsz = findChild(stblBox, 'stsz');
      var stco = findChild(stblBox, 'stco');
      var co64 = findChild(stblBox, 'co64');
      var stsc = findChild(stblBox, 'stsc');
      var senc = findChild(stblBox, 'senc');
      if (!stsz || (!stco && !co64) || !stsc || !senc) continue;

      // 1) 样本大小表 stsz
      var fixedSz = readU32(data, stsz.off + 12);
      var sampleCount = readU32(data, stsz.off + 16);
      var sizes = new Uint32Array(sampleCount);
      if (fixedSz === 0) {
        for (var si = 0; si < sampleCount; si++) sizes[si] = readU32(data, stsz.off + 20 + si * 4);
      } else {
        sizes.fill(fixedSz);
      }

      // 2) Chunk 偏移表 stco / co64
      var chunkCount = stco ? readU32(data, stco.off + 12) : readU32(data, co64.off + 12);
      var chunkOffs = new Array(chunkCount);
      if (stco) {
        for (var ci = 0; ci < chunkCount; ci++) chunkOffs[ci] = readU32(data, stco.off + 16 + ci * 4);
      } else {
        for (var ci64 = 0; ci64 < chunkCount; ci64++) chunkOffs[ci64] = readU64(data, co64.off + 16 + ci64 * 8);
      }

      // 3) Sample-to-chunk 表 stsc
      var stscCount = readU32(data, stsc.off + 12);
      var chunkSpc = new Uint32Array(chunkCount);
      chunkSpc.fill(1);
      for (var k = 0; k < stscCount; k++) {
        var fc = readU32(data, stsc.off + 16 + k * 12);
        var spc = readU32(data, stsc.off + 20 + k * 12);
        var nxt = (k + 1 < stscCount) ? readU32(data, stsc.off + 16 + (k + 1) * 12) : (chunkCount + 1);
        for (var c = fc - 1; c < nxt - 1 && c < chunkCount; c++) {
          if (c >= 0) chunkSpc[c] = spc;
        }
      }

      // 4) 展开每个样本在文件中的绝对偏移
      var sampleOffs = new Array(sampleCount);
      var idx = 0;
      for (var cIdx = 0; cIdx < chunkCount && idx < sampleCount; cIdx++) {
        var off = chunkOffs[cIdx];
        var cnt = chunkSpc[cIdx] || 1;
        for (var j = 0; j < cnt && idx < sampleCount; j++) {
          sampleOffs[idx] = off;
          off += sizes[idx];
          idx += 1;
        }
      }

      // 5) 按 senc 解密每个样本（支持 flags=0 整样本与 flags&2 子样本）
      var sencFlags = ((data[senc.off + 9] << 16) | (data[senc.off + 10] << 8) | data[senc.off + 11]) >>> 0;
      var hasSubsamples = (sencFlags & 2) !== 0;
      var sencCount = readU32(data, senc.off + 12);
      var cursor = senc.off + 16;
      var sencEnd = senc.off + senc.size;

      for (var m = 0; m < sencCount && m < sampleCount; m++) {
        if (cursor + ivLen > sencEnd) break;
        var ivSlice = data.subarray(cursor, cursor + ivLen);
        cursor += ivLen;

        var sOff = sampleOffs[m];
        var sLen = sizes[m];
        if (sOff + sLen > total) {
          if (hasSubsamples && cursor + 2 <= sencEnd) {
            var skipSub = readU16(data, cursor);
            cursor += 2 + skipSub * 6;
          }
          continue;
        }

        var ctr = makeCtrState(ivSlice, ivLen);
        if (!hasSubsamples) {
          ctrXorInPlace(rk, ctr, data, sOff, sLen);
          decryptedBytes += sLen;
        } else {
          if (cursor + 2 > sencEnd) break;
          var subCount = readU16(data, cursor);
          cursor += 2;
          var samplePos = sOff;
          var sampleEnd = sOff + sLen;
          for (var u = 0; u < subCount && cursor + 6 <= sencEnd; u++) {
            var clearBytes = readU16(data, cursor);
            var encBytes = readU32(data, cursor + 2);
            cursor += 6;
            samplePos += clearBytes;
            if (encBytes > 0 && samplePos < sampleEnd) {
              var actualEnc = Math.min(encBytes, sampleEnd - samplePos);
              ctrXorInPlace(rk, ctr, data, samplePos, actualEnc);
              decryptedBytes += actualEnc;
              samplePos += actualEnc;
            }
          }
        }
        totalSamples += 1;
      }
    }

    if (encryptedTracks === 0) {
      var elapsedPlain = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - started;
      return { buffer: data, encrypted: false, codec: '', sampleCount: 0, decryptedBytes: 0, elapsedMs: Math.round(elapsedPlain) };
    }

    // 重建去除加密盒子的 moov，并拼装输出 MP4
    var rebuilt = rebuildMoov(data, moov);
    var outParts = [];
    for (var b = 0; b < top.length; b++) {
      if (top[b].typ === 'moov') outParts.push(rebuilt.moov);
      else outParts.push(data.subarray(top[b].off, top[b].off + top[b].size));
    }
    var output = concatU8(outParts);
    var elapsed = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - started;
    return {
      buffer: output,
      encrypted: true,
      codec: rebuilt.codec,
      sampleCount: totalSamples,
      decryptedBytes: decryptedBytes,
      elapsedMs: Math.round(elapsed)
    };
  }

  function decryptSampleBytes(rk, data, offset, length, ivBytes, ivLen, subsamples) {
    var ctr = makeCtrState(ivBytes, ivLen || 8);
    if (!subsamples || !subsamples.length) {
      ctrXorInPlace(rk, ctr, data, offset, length);
      return;
    }
    var pos = offset;
    var end = offset + length;
    for (var i = 0; i < subsamples.length; i++) {
      var clearLen = subsamples[i][0];
      var encLen = subsamples[i][1];
      pos += clearLen;
      if (encLen > 0 && pos < end) {
        var take = Math.min(encLen, end - pos);
        ctrXorInPlace(rk, ctr, data, pos, take);
        pos += take;
      }
    }
  }

  var api = {
    decryptMp4: decryptMp4,
    hexToBytes: hexToBytes,
    expandAes128Key: expandAes128Key,
    decryptSampleBytes: decryptSampleBytes
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.HongguoCenc = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
