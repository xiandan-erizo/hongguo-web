/* 客户端流式 CENC 解密 + MP4→fMP4 实时重封装（MediaSource + iOS 17.1+ ManagedMediaSource）
 *
 * 工作流（零服务端视频流量）：
 * 1. 首次仅向 CDN 发一次 Range: bytes=0-524287（约 512KB），通常一步同时拿到完整 moov
 *    和第 0 个 GOP（前 3–5 秒音视频），无需等整集 5–10MB 下载完成。
 * 2. 解析 moov（stsd/hvcC/esds/stts/ctts/stss/stsz/stsc/stco/co64/senc/elst），
 *    分别生成视频轨与音频轨的明文 fMP4 init 段（ftyp + moov + mvex/trex）。
 * 3. 播放与拖动期间按 GOP（约 2–3 秒/段）按需发 CDN Range 请求，在客户端即时做
 *    AES-128-CTR 解密并封装为标准 moof + mdat 喂给 SourceBuffer，支持任意秒拖与缓冲控制。
 * 4. 完整兼容桌面/安卓 MediaSource 与 iPhone Safari (iOS 17.1+/18) ManagedMediaSource
 *    （自动设置 disableRemotePlayback=true 并响应 startstreaming / endstreaming）。
 *
 * 兼容浏览器全局（window.HongguoFmp4）与 Node.js（供离线自测与 ffmpeg 实片校验）。
 */
(function (root) {
  'use strict';

  var Cenc = (typeof module !== 'undefined' && module.exports)
    ? require('./cenc-decrypt.js')
    : (root && root.HongguoCenc);

  var INITIAL_RANGE_BYTES = 524288; // 512KB：覆盖 moov（约 150–250KB）+ 第一个 GOP
  var BUFFER_AHEAD_SEC = 18;        // 目标超前缓冲秒数
  var MAX_BATCH_BYTES = 640 * 1024; // 单次 Range 合并抓取上限（最多 2 个 GOP）
  var MAX_BATCH_GOPS = 2;
  var HEAD_CACHE_MAX = 4;           // 预取首段 512KB 缓存上限（仅约 2MB 内存）

  // ---- 基础字节工具 ----
  function readU16(d, o) { return ((d[o] << 8) | d[o + 1]) >>> 0; }
  function readU32(d, o) { return (((d[o] << 24) >>> 0) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) >>> 0; }
  function readI32(d, o) { return (d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]; }
  function readU64(d, o) {
    var hi = readU32(d, o), lo = readU32(d, o + 4);
    var v = hi * 4294967296 + lo;
    if (v > Number.MAX_SAFE_INTEGER) throw new Error('MP4 64-bit integer overflow');
    return v;
  }
  function readI64(d, o) {
    var hi = readI32(d, o), lo = readU32(d, o + 4);
    return hi * 4294967296 + lo;
  }
  function writeU16(d, o, v) { d[o] = (v >>> 8) & 0xff; d[o + 1] = v & 0xff; }
  function writeU32(d, o, v) {
    d[o] = (v >>> 24) & 0xff; d[o + 1] = (v >>> 16) & 0xff;
    d[o + 2] = (v >>> 8) & 0xff; d[o + 3] = v & 0xff;
  }
  function writeU64(d, o, v) {
    var hi = Math.floor(v / 4294967296) >>> 0;
    var lo = v >>> 0;
    writeU32(d, o, hi); writeU32(d, o + 4, lo);
  }
  function read4cc(d, o) { return String.fromCharCode(d[o], d[o + 1], d[o + 2], d[o + 3]); }
  function write4cc(d, o, s) {
    d[o] = s.charCodeAt(0) & 0xff; d[o + 1] = s.charCodeAt(1) & 0xff;
    d[o + 2] = s.charCodeAt(2) & 0xff; d[o + 3] = s.charCodeAt(3) & 0xff;
  }
  function concatU8(parts) {
    var len = 0;
    for (var i = 0; i < parts.length; i++) if (parts[i]) len += parts[i].length;
    var out = new Uint8Array(len);
    var p = 0;
    for (var j = 0; j < parts.length; j++) {
      if (!parts[j]) continue;
      out.set(parts[j], p);
      p += parts[j].length;
    }
    return out;
  }
  function box(type, parts) {
    var body = Array.isArray(parts) ? concatU8(parts) : (parts || new Uint8Array(0));
    var out = new Uint8Array(8 + body.length);
    writeU32(out, 0, out.length);
    write4cc(out, 4, type);
    out.set(body, 8);
    return out;
  }
  function fullBox(type, ver, flags, parts) {
    var vf = new Uint8Array(4);
    vf[0] = ver & 0xff;
    vf[1] = (flags >>> 16) & 0xff;
    vf[2] = (flags >>> 8) & 0xff;
    vf[3] = flags & 0xff;
    return box(type, Array.isArray(parts) ? [vf].concat(parts) : [vf, parts]);
  }
  function u32Bytes(v) { var b = new Uint8Array(4); writeU32(b, 0, v); return b; }

  // ---- MP4 Box 解析 ----
  var CONTAINERS = { moov: 1, trak: 1, mdia: 1, minf: 1, stbl: 1, edts: 1, dinf: 1, sinf: 1, schi: 1 };
  function parseBoxes(data, start, end) {
    var list = [];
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
      if (size < hdr) break;
      var complete = (off + size <= end);
      var children = (complete && CONTAINERS[typ]) ? parseBoxes(data, off + hdr, off + size) : null;
      list.push({ typ: typ, off: off, size: size, hdr: hdr, end: off + size, complete: complete, children: children });
      if (!complete) break;
      off += size;
    }
    return list;
  }
  function findChild(b, typ) {
    var c = (b && b.children) || [];
    for (var i = 0; i < c.length; i++) if (c[i].typ === typ) return c[i];
    return null;
  }
  function findBoxIn(data, typ, start, end) {
    var c0 = typ.charCodeAt(0), c1 = typ.charCodeAt(1), c2 = typ.charCodeAt(2), c3 = typ.charCodeAt(3);
    for (var p = Math.max(4, start + 4); p + 4 <= end; p++) {
      if (data[p] === c0 && data[p + 1] === c1 && data[p + 2] === c2 && data[p + 3] === c3) {
        var bo = p - 4;
        var sz = readU32(data, bo);
        var hdr = 8;
        if (sz === 1) { if (bo + 16 > end) continue; sz = readU64(data, bo + 8); hdr = 16; }
        else if (sz === 0) sz = end - bo;
        if (sz >= hdr && bo + sz <= end) return { typ: typ, off: bo, size: sz, hdr: hdr, end: bo + sz };
      }
    }
    return null;
  }

  // ---- Codec MIME 字符串推导（ISO/IEC 14496-15 E.3 / RFC 6381） ----
  function reverseBits32(n) {
    var out = 0;
    for (var i = 0; i < 32; i++) {
      out = ((out << 1) | ((n >>> i) & 1)) >>> 0;
    }
    return out;
  }
  function hex2(n) { return (n < 16 ? '0' : '') + (n & 0xff).toString(16).toUpperCase(); }

  function hevcCodecCandidates(fourcc, hvcCBody) {
    var list = [];
    if (hvcCBody && hvcCBody.length >= 13) {
      var spaceMap = ['', 'A', 'B', 'C'];
      var b1 = hvcCBody[1];
      var space = spaceMap[(b1 >>> 6) & 3];
      var tier = (b1 & 0x20) ? 'H' : 'L';
      var profile = b1 & 0x1f;
      var compat = reverseBits32(readU32(hvcCBody, 2)).toString(16).toUpperCase();
      var level = hvcCBody[12];
      var cBytes = [];
      for (var i = 6; i < 12; i++) cBytes.push(hvcCBody[i]);
      while (cBytes.length > 1 && cBytes[cBytes.length - 1] === 0) cBytes.pop();
      var suffix = cBytes.map(function (x) { return x.toString(16).toUpperCase(); }).join('.');
      var exact = fourcc + '.' + space + profile + '.' + compat + '.' + tier + level + '.' + suffix;
      list.push('video/mp4; codecs="' + exact + '"');
      // 某些片源把 1080P 标成 L186(6.2)，部分浏览器 isTypeSupported 会拒绝 L186 却能实际硬解：补常用档位兜底
      if (level > 150) {
        list.push('video/mp4; codecs="' + fourcc + '.' + space + profile + '.' + compat + '.' + tier + '150.B0"');
        list.push('video/mp4; codecs="' + fourcc + '.' + space + profile + '.' + compat + '.' + tier + '120.90"');
      }
    }
    list.push('video/mp4; codecs="' + fourcc + '.1.6.L120.90"');
    list.push('video/mp4; codecs="' + fourcc + '.1.6.L93.B0"');
    return list;
  }

  function avcCodecCandidates(fourcc, avcCBody) {
    var list = [];
    if (avcCBody && avcCBody.length >= 4) {
      var str = fourcc + '.' + hex2(avcCBody[1]) + hex2(avcCBody[2]) + hex2(avcCBody[3]);
      list.push('video/mp4; codecs="' + str + '"');
    }
    list.push('video/mp4; codecs="avc1.640028"');
    list.push('video/mp4; codecs="avc1.4D401F"');
    return list;
  }

  function aacCodecCandidates(esdsBody) {
    var list = [];
    if (esdsBody && esdsBody.length > 10) {
      // 粗略寻找 DecoderSpecificInfo (tag=0x05) 提取 audioObjectType
      for (var i = 4; i < esdsBody.length - 3; i++) {
        if (esdsBody[i] === 0x05) {
          var p = i + 1;
          while (p < esdsBody.length && (esdsBody[p] & 0x80)) p++;
          p += 1;
          if (p < esdsBody.length) {
            var aot = (esdsBody[p] >>> 3) & 0x1f;
            if (aot >= 1 && aot <= 31) {
              list.push('audio/mp4; codecs="mp4a.40.' + aot + '"');
              break;
            }
          }
        }
      }
    }
    if (list.indexOf('audio/mp4; codecs="mp4a.40.2"') === -1) {
      list.push('audio/mp4; codecs="mp4a.40.2"');
    }
    return list;
  }

  // ---- 重建明文 stsd（去除 sinf，恢复 hvc1/avc1/mp4a） ----
  function buildPlainStsd(data, stsdBox, isVideo) {
    var content = stsdBox.off + stsdBox.hdr;
    var count = readU32(data, content + 4);
    var p = content + 8;
    var entries = [];
    var codecCandidates = [];
    var scheme = null;
    var ivSize = 8;
    var encrypted = false;
    var plainFourcc = '';

    for (var i = 0; i < count; i++) {
      var esize = readU32(data, p);
      var etyp = read4cc(data, p + 4);
      var hdrSize = isVideo ? 78 : 28;
      var children = parseBoxes(data, p + 8 + hdrSize, p + esize);
      var sinf = null, hvcC = null, avcC = null, esds = null;
      for (var c = 0; c < children.length; c++) {
        if (children[c].typ === 'sinf') sinf = children[c];
        else if (children[c].typ === 'hvcC') hvcC = children[c];
        else if (children[c].typ === 'avcC') avcC = children[c];
        else if (children[c].typ === 'esds') esds = children[c];
      }
      var newType = etyp;
      if (etyp === 'encv' || etyp === 'enca' || sinf) {
        encrypted = true;
        if (sinf) {
          var schm = findBoxIn(data, 'schm', sinf.off + sinf.hdr, sinf.end);
          if (schm && schm.off + schm.hdr + 8 <= schm.end) scheme = read4cc(data, schm.off + schm.hdr + 4);
          var tenc = findBoxIn(data, 'tenc', sinf.off + sinf.hdr, sinf.end);
          if (tenc && tenc.off + tenc.hdr + 8 <= tenc.end) ivSize = data[tenc.off + tenc.hdr + 7] || 8;
          var frma = findChild(sinf, 'frma');
          if (frma && frma.size === frma.hdr + 4) newType = read4cc(data, frma.off + frma.hdr);
        }
        if (newType === 'encv') newType = hvcC ? 'hvc1' : (avcC ? 'avc1' : 'hvc1');
        if (newType === 'enca') newType = 'mp4a';
      }
      if (!plainFourcc) plainFourcc = newType;
      if (isVideo) {
        if (hvcC) codecCandidates = hevcCodecCandidates(newType, data.subarray(hvcC.off + hvcC.hdr, hvcC.end));
        else if (avcC) codecCandidates = avcCodecCandidates(newType, data.subarray(avcC.off + avcC.hdr, avcC.end));
      } else {
        codecCandidates = aacCodecCandidates(esds ? data.subarray(esds.off + esds.hdr, esds.end) : null);
      }

      var entryHead = new Uint8Array(8 + hdrSize);
      write4cc(entryHead, 4, newType);
      entryHead.set(data.subarray(p + 8, p + 8 + hdrSize), 8);
      var extras = [entryHead];
      for (var k = 0; k < children.length; k++) {
        if (children[k].typ !== 'sinf') extras.push(data.subarray(children[k].off, children[k].end));
      }
      var fullEntry = concatU8(extras);
      writeU32(fullEntry, 0, fullEntry.length);
      entries.push(fullEntry);
      p += esize;
    }

    var stsd = fullBox('stsd', 0, 0, [u32Bytes(entries.length)].concat(entries));
    return {
      stsd: stsd,
      codecCandidates: codecCandidates,
      fourcc: plainFourcc,
      encrypted: encrypted,
      scheme: scheme,
      ivSize: ivSize
    };
  }

  // ---- 构造单轨 fMP4 Init Segment（ftyp + moov + mvex/trex） ----
  function buildTrackInitSegment(data, trakBox, trackInfo, movieTimescale) {
    var ftypPayload = new Uint8Array(20);
    write4cc(ftypPayload, 0, 'isom');
    writeU32(ftypPayload, 4, 512);
    write4cc(ftypPayload, 8, 'isom');
    write4cc(ftypPayload, 12, 'iso6');
    write4cc(ftypPayload, 16, 'mp41');
    var ftyp = box('ftyp', ftypPayload);

    // mvhd v0（duration=0，符合 MSE Byte Stream Spec）
    var mvhdBody = new Uint8Array(96);
    writeU32(mvhdBody, 8, movieTimescale || 1000);
    writeU32(mvhdBody, 12, 0);
    writeU32(mvhdBody, 16, 0x00010000); // rate 1.0
    writeU16(mvhdBody, 20, 0x0100);     // volume 1.0
    // unity matrix
    writeU32(mvhdBody, 32, 0x00010000);
    writeU32(mvhdBody, 48, 0x00010000);
    writeU32(mvhdBody, 64, 0x40000000);
    writeU32(mvhdBody, 92, 2); // next_track_ID = 2
    var mvhd = fullBox('mvhd', 0, 0, mvhdBody);

    // tkhd v0（track_ID=1, duration=0, 保留原矩阵、宽高与音量）
    var tkhdBody = new Uint8Array(80);
    writeU32(tkhdBody, 8, 1); // track_ID = 1
    writeU32(tkhdBody, 16, 0); // duration = 0
    if (!trackInfo.isVideo) writeU16(tkhdBody, 32, 0x0100);
    if (trackInfo.matrix && trackInfo.matrix.length === 36) {
      tkhdBody.set(trackInfo.matrix, 36);
    } else {
      writeU32(tkhdBody, 36, 0x00010000);
      writeU32(tkhdBody, 52, 0x00010000);
      writeU32(tkhdBody, 68, 0x40000000);
    }
    writeU32(tkhdBody, 72, trackInfo.widthFixed || 0);
    writeU32(tkhdBody, 76, trackInfo.heightFixed || 0);
    var tkhd = fullBox('tkhd', 0, 3, tkhdBody);

    // mdhd v0（原 timescale，duration=0）
    var mdhdBody = new Uint8Array(20);
    writeU32(mdhdBody, 8, trackInfo.timescale);
    writeU32(mdhdBody, 12, 0);
    writeU16(mdhdBody, 16, 0x55c4); // und
    var mdhd = fullBox('mdhd', 0, 0, mdhdBody);

    var mdiaSrc = findChild(trakBox, 'mdia');
    var hdlrSrc = findChild(mdiaSrc, 'hdlr');
    var hdlr = data.subarray(hdlrSrc.off, hdlrSrc.end);

    var mediaHeader = trackInfo.isVideo
      ? fullBox('vmhd', 0, 1, new Uint8Array(8))
      : fullBox('smhd', 0, 0, new Uint8Array(4));

    var urlBox = fullBox('url ', 0, 1, new Uint8Array(0));
    var dref = fullBox('dref', 0, 0, [u32Bytes(1), urlBox]);
    var dinf = box('dinf', dref);

    var emptyStts = fullBox('stts', 0, 0, u32Bytes(0));
    var emptyStsc = fullBox('stsc', 0, 0, u32Bytes(0));
    var emptyStsz = fullBox('stsz', 0, 0, new Uint8Array(8));
    var emptyStco = fullBox('stco', 0, 0, u32Bytes(0));

    var stbl = box('stbl', [trackInfo.plainStsd, emptyStts, emptyStsc, emptyStsz, emptyStco]);
    var minf = box('minf', [mediaHeader, dinf, stbl]);
    var mdia = box('mdia', [mdhd, hdlr, minf]);
    var trak = box('trak', [tkhd, mdia]);

    var trexBody = new Uint8Array(20);
    writeU32(trexBody, 0, 1); // track_ID = 1
    writeU32(trexBody, 4, 1); // default_sample_description_index = 1
    var trex = fullBox('trex', 0, 0, trexBody);
    var mvex = box('mvex', trex);

    var moov = box('moov', [mvhd, trak, mvex]);
    return concatU8([ftyp, moov]);
  }

  // ---- 解析单轨完整样本表 ----
  function parseTrackTable(data, trakBox, movieTimescale) {
    var mdia = findChild(trakBox, 'mdia');
    if (!mdia) return null;
    var hdlr = findChild(mdia, 'hdlr');
    var mdhd = findChild(mdia, 'mdhd');
    var minf = findChild(mdia, 'minf');
    var stbl = minf && findChild(minf, 'stbl');
    if (!hdlr || !mdhd || !stbl) return null;

    var handler = read4cc(data, hdlr.off + hdlr.hdr + 8);
    if (handler !== 'vide' && handler !== 'soun') return null;
    var isVideo = handler === 'vide';

    var mdhdVer = data[mdhd.off + mdhd.hdr];
    var timescale = mdhdVer === 1 ? readU32(data, mdhd.off + mdhd.hdr + 20) : readU32(data, mdhd.off + mdhd.hdr + 12);
    var duration = mdhdVer === 1 ? readU64(data, mdhd.off + mdhd.hdr + 24) : readU32(data, mdhd.off + mdhd.hdr + 16);
    if (!timescale) return null;

    var tkhd = findChild(trakBox, 'tkhd');
    var widthFixed = 0, heightFixed = 0, matrix = null;
    if (tkhd) {
      var tkVer = data[tkhd.off + tkhd.hdr];
      // 注意：tkhd.off + tkhd.hdr 指向 version+flags（4 字节），其后 v0: +36 字节到 matrix(+40)、+72 到 width(+76)；v1 各多 12 字节
      var matOff = tkhd.off + tkhd.hdr + (tkVer === 1 ? 52 : 40);
      var whOff = tkhd.off + tkhd.hdr + (tkVer === 1 ? 88 : 76);
      if (matOff + 36 <= tkhd.end) {
        matrix = data.subarray(matOff, matOff + 36);
      }
      if (whOff + 8 <= tkhd.end) {
        widthFixed = readU32(data, whOff);
        heightFixed = readU32(data, whOff + 4);
      }
    }

    // 解析 edts/elst -> timestampOffset（精确对齐 B 帧 / AAC priming 偏移）
    var timestampOffset = 0;
    var edts = findChild(trakBox, 'edts');
    var elst = edts && findChild(edts, 'elst');
    if (elst) {
      var eVer = data[elst.off + elst.hdr];
      var eCnt = readU32(data, elst.off + elst.hdr + 4);
      var emptySec = 0;
      for (var ei = 0; ei < eCnt; ei++) {
        var at = elst.off + elst.hdr + 8 + ei * (eVer === 1 ? 20 : 12);
        if (at + (eVer === 1 ? 16 : 8) > elst.end) break;
        var segDur = eVer === 1 ? readU64(data, at) : readU32(data, at);
        var mediaTime = eVer === 1 ? readI64(data, at + 8) : readI32(data, at + 4);
        if (mediaTime === -1) {
          emptySec += segDur / (movieTimescale || 1000);
        } else {
          timestampOffset = emptySec - (mediaTime / timescale);
          break;
        }
      }
    }

    var stsdBox = findChild(stbl, 'stsd');
    var stsz = findChild(stbl, 'stsz');
    var stsc = findChild(stbl, 'stsc');
    var stco = findChild(stbl, 'stco');
    var co64 = findChild(stbl, 'co64');
    var stts = findChild(stbl, 'stts');
    if (!stsdBox || !stsz || !stsc || (!stco && !co64) || !stts) return null;

    var stsdInfo = buildPlainStsd(data, stsdBox, isVideo);
    if (stsdInfo.encrypted && stsdInfo.scheme && stsdInfo.scheme !== 'cenc') {
      throw new Error('不支持的加密方案：' + stsdInfo.scheme);
    }
    if (stsdInfo.encrypted && stsdInfo.ivSize !== 8 && stsdInfo.ivSize !== 16) {
      throw new Error('不支持的 IV 长度：' + stsdInfo.ivSize);
    }

    // 1) 样本大小表 stsz
    var fixedSize = readU32(data, stsz.off + 12);
    var sampleCount = readU32(data, stsz.off + 16);
    var sizes = new Uint32Array(sampleCount);
    if (fixedSize === 0) {
      for (var si = 0; si < sampleCount; si++) sizes[si] = readU32(data, stsz.off + 20 + si * 4);
    } else {
      sizes.fill(fixedSize);
    }

    // 2) Chunk 偏移表 stco / co64
    var chunkCount = stco ? readU32(data, stco.off + 12) : readU32(data, co64.off + 12);
    var chunkOffs = new Float64Array(chunkCount);
    if (stco) {
      for (var ci = 0; ci < chunkCount; ci++) chunkOffs[ci] = readU32(data, stco.off + 16 + ci * 4);
    } else {
      for (var ci64 = 0; ci64 < chunkCount; ci64++) chunkOffs[ci64] = readU64(data, co64.off + 16 + ci64 * 8);
    }

    // 3) stsc -> 展开每个样本的绝对字节偏移
    var stscCnt = readU32(data, stsc.off + 12);
    var chunkSpc = new Uint32Array(chunkCount);
    chunkSpc.fill(1);
    for (var sc = 0; sc < stscCnt; sc++) {
      var fc = readU32(data, stsc.off + 16 + sc * 12);
      var spc = readU32(data, stsc.off + 20 + sc * 12);
      var nxt = (sc + 1 < stscCnt) ? readU32(data, stsc.off + 16 + (sc + 1) * 12) : (chunkCount + 1);
      for (var c = fc - 1; c < nxt - 1 && c < chunkCount; c++) if (c >= 0) chunkSpc[c] = spc;
    }
    var offsets = new Float64Array(sampleCount);
    var idx = 0;
    for (var cc = 0; cc < chunkCount && idx < sampleCount; cc++) {
      var off = chunkOffs[cc];
      var cnt = chunkSpc[cc] || 1;
      for (var j = 0; j < cnt && idx < sampleCount; j++) {
        offsets[idx] = off;
        off += sizes[idx];
        idx += 1;
      }
    }

    // 4) stts -> durations & cumulative dts
    var durations = new Uint32Array(sampleCount);
    var dts = new Float64Array(sampleCount);
    var sttsCnt = readU32(data, stts.off + 12);
    var dIdx = 0;
    var curDts = 0;
    for (var ti = 0; ti < sttsCnt && dIdx < sampleCount; ti++) {
      var sCnt = readU32(data, stts.off + 16 + ti * 8);
      var sDelta = readU32(data, stts.off + 20 + ti * 8);
      for (var k = 0; k < sCnt && dIdx < sampleCount; k++) {
        durations[dIdx] = sDelta;
        dts[dIdx] = curDts;
        curDts += sDelta;
        dIdx += 1;
      }
    }

    // 5) ctts -> composition time offsets（B 帧）
    var cts = null;
    var hasNegativeCts = false;
    var cttsBox = findChild(stbl, 'ctts');
    if (cttsBox) {
      cts = new Int32Array(sampleCount);
      var cVer = data[cttsBox.off + 8];
      var cCnt = readU32(data, cttsBox.off + 12);
      var cIdx = 0;
      for (var x = 0; x < cCnt && cIdx < sampleCount; x++) {
        var rCnt = readU32(data, cttsBox.off + 16 + x * 8);
        var rOff = cVer === 1 ? readI32(data, cttsBox.off + 20 + x * 8) : readU32(data, cttsBox.off + 20 + x * 8);
        if (rOff < 0) hasNegativeCts = true;
        for (var y = 0; y < rCnt && cIdx < sampleCount; y++) {
          cts[cIdx++] = rOff;
        }
      }
    }

    // 6) stss -> 关键帧索引（0-based）
    var syncIndices = null;
    var syncFlags = null;
    if (isVideo) {
      var stssBox = findChild(stbl, 'stss');
      syncFlags = new Uint8Array(sampleCount);
      if (stssBox) {
        var kCnt = readU32(data, stssBox.off + 12);
        syncIndices = [];
        for (var ki = 0; ki < kCnt; ki++) {
          var sNum = readU32(data, stssBox.off + 16 + ki * 4) - 1;
          if (sNum >= 0 && sNum < sampleCount) {
            syncIndices.push(sNum);
            syncFlags[sNum] = 1;
          }
        }
        if (!syncIndices.length || syncIndices[0] !== 0) {
          syncIndices.unshift(0);
          syncFlags[0] = 1;
        }
      } else {
        // 没有 stss 说明每帧都是关键帧
        syncIndices = [];
        for (var all = 0; all < sampleCount; all += 60) syncIndices.push(all);
        syncFlags.fill(1);
      }
    }

    // 7) senc -> IV 与子样本加密表
    var ivSize = stsdInfo.ivSize || 8;
    var ivs = null;
    var subsamples = null;
    var sencBox = findChild(stbl, 'senc');
    if (stsdInfo.encrypted && sencBox) {
      var sencFlags = ((data[sencBox.off + 9] << 16) | (data[sencBox.off + 10] << 8) | data[sencBox.off + 11]) >>> 0;
      var hasSub = (sencFlags & 2) !== 0;
      var sencCount = readU32(data, sencBox.off + 12);
      ivs = new Uint8Array(sampleCount * ivSize);
      if (hasSub) subsamples = new Array(sampleCount);
      var cur = sencBox.off + 16;
      var sEnd = sencBox.end;
      for (var m = 0; m < sencCount && m < sampleCount; m++) {
        if (cur + ivSize > sEnd) break;
        ivs.set(data.subarray(cur, cur + ivSize), m * ivSize);
        cur += ivSize;
        if (hasSub) {
          if (cur + 2 > sEnd) break;
          var subCnt = readU16(data, cur);
          cur += 2;
          var pairs = [];
          for (var u = 0; u < subCnt && cur + 6 <= sEnd; u++) {
            pairs.push([readU16(data, cur), readU32(data, cur + 2)]);
            cur += 6;
          }
          subsamples[m] = pairs;
        }
      }
    }

    var info = {
      isVideo: isVideo,
      handler: handler,
      timescale: timescale,
      duration: duration,
      durationSec: duration / timescale,
      widthFixed: widthFixed,
      heightFixed: heightFixed,
      matrix: matrix,
      timestampOffset: timestampOffset,
      plainStsd: stsdInfo.stsd,
      codecCandidates: stsdInfo.codecCandidates,
      fourcc: stsdInfo.fourcc,
      encrypted: stsdInfo.encrypted && !!ivs,
      ivSize: ivSize,
      sampleCount: sampleCount,
      sizes: sizes,
      offsets: offsets,
      durations: durations,
      dts: dts,
      cts: cts,
      hasNegativeCts: hasNegativeCts,
      syncIndices: syncIndices,
      syncFlags: syncFlags,
      ivs: ivs,
      subsamples: subsamples
    };
    info.initSegment = buildTrackInitSegment(data, trakBox, info, movieTimescale);
    return info;
  }

  // ---- 解析 MP4 头并按关键帧切分 GOP 计划 ----
  function parseMp4Header(headerBytes, totalFileSize) {
    var data = headerBytes instanceof Uint8Array ? headerBytes : new Uint8Array(headerBytes);
    if (data.length < 16 || read4cc(data, 4) !== 'ftyp') {
      throw new Error('上游内容不是合法 MP4（缺少 ftyp）');
    }
    var top = parseBoxes(data, 0, data.length);
    var moov = null;
    for (var i = 0; i < top.length; i++) {
      if (top[i].typ === 'moof') throw new Error('暂不支持分片 MP4 流式重封装');
      if (top[i].typ === 'moov') moov = top[i];
    }
    if (!moov) {
      // moov 可能在文件末尾，无法单次前置头解析
      return { moovMissing: true };
    }
    if (!moov.complete) {
      return { needMore: true, moovEnd: moov.end };
    }
    if (findChild(moov, 'mvex')) throw new Error('暂不支持已分片（mvex）MP4');

    var mvhd = findChild(moov, 'mvhd');
    var movieTimescale = 1000, movieDuration = 0;
    if (mvhd) {
      var mVer = data[mvhd.off + mvhd.hdr];
      movieTimescale = mVer === 1 ? readU32(data, mvhd.off + mvhd.hdr + 20) : readU32(data, mvhd.off + mvhd.hdr + 12);
      movieDuration = mVer === 1 ? readU64(data, mvhd.off + mvhd.hdr + 24) : readU32(data, mvhd.off + mvhd.hdr + 16);
    }

    var videoTrack = null, audioTrack = null;
    var children = moov.children || [];
    for (var c = 0; c < children.length; c++) {
      if (children[c].typ !== 'trak') continue;
      var t = parseTrackTable(data, children[c], movieTimescale);
      if (!t) continue;
      if (t.isVideo && !videoTrack) videoTrack = t;
      else if (!t.isVideo && !audioTrack) audioTrack = t;
    }
    if (!videoTrack || !videoTrack.sampleCount) {
      throw new Error('MP4 缺少有效视频轨');
    }

    // 按视频关键帧（stss）切分 GOP，并给每个 GOP 匹配精确对应时间窗的音频样本区间
    var keys = videoTrack.syncIndices;
    var gops = [];
    var aCursor = 0;
    var aTotal = audioTrack ? audioTrack.sampleCount : 0;

    for (var g = 0; g < keys.length; g++) {
      var vStart = keys[g];
      var vEnd = (g + 1 < keys.length) ? keys[g + 1] : videoTrack.sampleCount;
      var startTime = videoTrack.dts[vStart] / videoTrack.timescale;
      var endTime = (vEnd < videoTrack.sampleCount)
        ? (videoTrack.dts[vEnd] / videoTrack.timescale)
        : videoTrack.durationSec;

      var aStart = aCursor;
      var aEnd = aCursor;
      if (audioTrack) {
        if (g === keys.length - 1) {
          aEnd = aTotal;
        } else {
          // 按对齐后的显示时间窗分配音频样本（确保连续无重叠、无缺口）
          var targetAudioDts = (endTime + (videoTrack.timestampOffset - audioTrack.timestampOffset)) * audioTrack.timescale;
          while (aEnd < aTotal && audioTrack.dts[aEnd] < targetAudioDts) aEnd += 1;
        }
        aCursor = aEnd;
      }

      // 计算本 GOP 所需的最小/最大文件字节范围
      var minByte = Infinity;
      var maxByte = 0;
      for (var vi = vStart; vi < vEnd; vi++) {
        var vo = videoTrack.offsets[vi];
        var ve = vo + videoTrack.sizes[vi];
        if (vo < minByte) minByte = vo;
        if (ve > maxByte) maxByte = ve;
      }
      for (var ai = aStart; ai < aEnd; ai++) {
        var ao = audioTrack.offsets[ai];
        var ae = ao + audioTrack.sizes[ai];
        if (ao < minByte) minByte = ao;
        if (ae > maxByte) maxByte = ae;
      }
      gops.push({
        index: g,
        vStart: vStart,
        vEnd: vEnd,
        aStart: aStart,
        aEnd: aEnd,
        startTime: startTime,
        endTime: endTime,
        byteStart: isFinite(minByte) ? minByte : 0,
        byteEnd: maxByte
      });
    }

    var durationSec = Math.max(
      movieTimescale ? (movieDuration / movieTimescale) : 0,
      videoTrack.durationSec,
      audioTrack ? audioTrack.durationSec : 0
    );

    return {
      needMore: false,
      moovMissing: false,
      moovEnd: moov.end,
      totalSize: Number(totalFileSize) || 0,
      durationSec: durationSec,
      videoTrack: videoTrack,
      audioTrack: audioTrack,
      videoInit: videoTrack.initSegment,
      audioInit: audioTrack ? audioTrack.initSegment : null,
      gops: gops
    };
  }

  // ---- 构造单轨 fMP4 Media Segment（moof + mdat），就地解密样本 ----
  function buildTrackFragment(track, sStart, sEnd, rangeData, rangeStart, rk, seqNum) {
    var count = sEnd - sStart;
    if (count <= 0) return null;

    var payloadSize = 0;
    for (var i = sStart; i < sEnd; i++) payloadSize += track.sizes[i];
    var mdat = new Uint8Array(8 + payloadSize);
    writeU32(mdat, 0, mdat.length);
    write4cc(mdat, 4, 'mdat');

    var writePos = 8;
    var rangeEnd = rangeStart + rangeData.length;
    var ivSize = track.ivSize || 8;
    var doDecrypt = !!(track.encrypted && rk && track.ivs);

    for (var s = sStart; s < sEnd; s++) {
      var off = track.offsets[s];
      var sz = track.sizes[s];
      if (off < rangeStart || off + sz > rangeEnd) {
        throw new Error('样本字节超出当前 Range 区间（sample=' + s + ', off=' + off + ', range=' + rangeStart + '..' + rangeEnd + '）');
      }
      mdat.set(rangeData.subarray(off - rangeStart, off - rangeStart + sz), writePos);
      if (doDecrypt) {
        var iv = track.ivs.subarray(s * ivSize, s * ivSize + ivSize);
        var subs = track.subsamples ? track.subsamples[s] : null;
        Cenc.decryptSampleBytes(rk, mdat, writePos, sz, iv, ivSize, subs);
      }
      writePos += sz;
    }

    // mfhd
    var mfhd = fullBox('mfhd', 0, 0, u32Bytes(seqNum || 1));

    // tfhd: flags = 0x020000 (default-base-is-moof)
    var tfhd = fullBox('tfhd', 0, 0x020000, u32Bytes(1));

    // tfdt v1 (64-bit baseMediaDecodeTime)
    var tfdtBody = new Uint8Array(8);
    writeU64(tfdtBody, 0, track.dts[sStart]);
    var tfdt = fullBox('tfdt', 1, 0, tfdtBody);

    // trun
    var hasCts = !!(track.isVideo && track.cts);
    var trunFlags = track.isVideo
      ? (hasCts ? 0x000F01 : 0x000701) // data_offset + duration + size + flags (+ cts)
      : 0x000301;                      // data_offset + duration + size
    var trunVer = (hasCts && track.hasNegativeCts) ? 1 : 0;
    var perSampleBytes = track.isVideo ? (hasCts ? 16 : 12) : 8;
    var trunBody = new Uint8Array(8 + count * perSampleBytes);
    writeU32(trunBody, 0, count);
    // data_offset 在算出 moof 总长度后回填（trunBody[4..7]）
    var p = 8;
    for (var k = sStart; k < sEnd; k++) {
      writeU32(trunBody, p, track.durations[k]); p += 4;
      writeU32(trunBody, p, track.sizes[k]); p += 4;
      if (track.isVideo) {
        var isKey = track.syncFlags ? (track.syncFlags[k] === 1) : (k === sStart);
        writeU32(trunBody, p, isKey ? 0x02000000 : 0x01010000); p += 4;
        if (hasCts) {
          writeU32(trunBody, p, track.cts[k] >>> 0); p += 4;
        }
      }
    }
    var trun = fullBox('trun', trunVer, trunFlags, trunBody);
    var traf = box('traf', [tfhd, tfdt, trun]);
    var moof = box('moof', [mfhd, traf]);

    // 回填 trun.data_offset = moof.length + 8（mdat payload 起点）
    // trun 在 moof 末尾：offset = moof.length - trun.length + 12(fullBox head) + 4(sample_count)
    var dataOffsetAt = moof.length - trun.length + 16;
    writeU32(moof, dataOffsetAt, moof.length + 8);

    return concatU8([moof, mdat]);
  }

  function buildGopFragments(parsed, gopIndex, rangeData, rangeStart, keyHex, seqNum) {
    var gop = parsed.gops[gopIndex];
    if (!gop) return { videoSegment: null, audioSegment: null };
    var rk = keyHex ? Cenc.expandAes128Key(Cenc.hexToBytes(keyHex)) : null;
    var videoSegment = buildTrackFragment(parsed.videoTrack, gop.vStart, gop.vEnd, rangeData, rangeStart, rk, seqNum);
    var audioSegment = (parsed.audioTrack && gop.aEnd > gop.aStart)
      ? buildTrackFragment(parsed.audioTrack, gop.aStart, gop.aEnd, rangeData, rangeStart, rk, seqNum)
      : null;
    return { videoSegment: videoSegment, audioSegment: audioSegment };
  }

  // ---- 首段 512KB 预取缓存（用于连播秒切下一集，零服务器流量、只预取 512KB） ----
  var headCache = new Map();
  function headCacheKey(opt) {
    return opt ? (String(opt.contentKey || '') + '|' + String(opt.url || '').split('?')[0]) : '';
  }
  function putHeadCache(key, entry) {
    if (!key) return;
    headCache.delete(key);
    headCache.set(key, entry);
    while (headCache.size > HEAD_CACHE_MAX) headCache.delete(headCache.keys().next().value);
  }

  function parseTotalFromContentRange(headerVal) {
    var m = /\/(\d+)$/.exec(String(headerVal || '').trim());
    return m ? Number(m[1]) : 0;
  }

  function fetchRangeFromCdns(urls, start, end, signal) {
    var list = (urls || []).filter(Boolean);
    if (!list.length) return Promise.reject(new Error('缺少直连 CDN 地址'));
    var idx = 0;
    function attempt(lastErr) {
      if (idx >= list.length) return Promise.reject(lastErr || new Error('所有 CDN 节点均不可达'));
      var u = list[idx++];
      var rangeVal = 'bytes=' + start + '-' + end;
      return fetch(u, {
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Range: rangeVal },
        signal: signal
      }).then(function (res) {
        if (res.status !== 206 && res.status !== 200) throw new Error('CDN HTTP ' + res.status);
        var total = parseTotalFromContentRange(res.headers.get('content-range')) || Number(res.headers.get('content-length')) || 0;
        var isFull200 = res.status === 200;
        return res.arrayBuffer().then(function (buf) {
          return {
            bytes: new Uint8Array(buf),
            start: isFull200 ? 0 : start,
            total: total || buf.byteLength,
            url: u
          };
        });
      }).catch(function (err) {
        if (err && err.name === 'AbortError') throw err;
        return attempt(err);
      });
    }
    return attempt(null);
  }

  function scheduleIdleStep(fn) {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(function () { try { fn(); } catch (e) {} }, { timeout: 500 });
    } else {
      setTimeout(function () { try { fn(); } catch (e) {} }, 24);
    }
  }

  function warmHeadEntry(entry, opt) {
    if (!entry || entry.warming || entry.parsed) return;
    entry.warming = true;
    scheduleIdleStep(function () {
      if (!entry.bytes) return;
      var p = parseMp4Header(entry.bytes, entry.total);
      if (!p || p.needMore || p.moovMissing) return;
      entry.parsed = p;
      // 在空闲帧进一步把首个 GOP 的音视频分片提前完成 AES-128-CTR 解密与 moof/mdat 封装，
      // 切集落地瞬间直接 appendBuffer 零主线程解密阻塞。
      if (opt && opt.contentKey && p.gops && p.gops.length && p.gops[0].byteEnd <= entry.bytes.length) {
        scheduleIdleStep(function () {
          if (entry.gop0 || !entry.parsed) return;
          entry.gop0 = buildGopFragments(entry.parsed, 0, entry.bytes, 0, opt.contentKey, 1);
        });
      }
    });
  }

  function prefetchHead(opt, signal) {
    if (!opt || !opt.url) return Promise.resolve(null);
    var key = headCacheKey(opt);
    if (headCache.has(key)) {
      var hit = headCache.get(key);
      warmHeadEntry(hit, opt);
      return Promise.resolve(hit);
    }
    var urls = [opt.url].concat(opt.backupUrls || []);
    return fetchRangeFromCdns(urls, 0, INITIAL_RANGE_BYTES - 1, signal).then(function (res) {
      var entry = { bytes: res.bytes, total: res.total, url: res.url, at: Date.now(), parsed: null, gop0: null, warming: false };
      putHeadCache(key, entry);
      warmHeadEntry(entry, opt);
      return entry;
    });
  }

  function pickMediaSourceCtor() {
    if (typeof window === 'undefined') return null;
    if (typeof window.MediaSource === 'function') return { Ctor: window.MediaSource, managed: false };
    if (typeof window.ManagedMediaSource === 'function') return { Ctor: window.ManagedMediaSource, managed: true };
    return null;
  }

  function canStreamCodec(codec) {
    var picked = pickMediaSourceCtor();
    if (!picked || typeof picked.Ctor.isTypeSupported !== 'function') return false;
    var c = String(codec || '').toLowerCase();
    if (c === 'vvc') return false;
    if (c === 'hevc') {
      return picked.Ctor.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"')
        || picked.Ctor.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"')
        || picked.Ctor.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"');
    }
    return picked.Ctor.isTypeSupported('video/mp4; codecs="avc1.64001F"');
  }

  function pickSupportedMime(Ctor, candidates) {
    for (var i = 0; i < candidates.length; i++) {
      try { if (Ctor.isTypeSupported(candidates[i])) return candidates[i]; } catch (e) {}
    }
    return '';
  }

  function isBufferedAt(sb, time) {
    if (!sb || !sb.buffered) return false;
    for (var i = 0; i < sb.buffered.length; i++) {
      if (time >= sb.buffered.start(i) - 0.1 && time <= sb.buffered.end(i) - 0.1) return true;
    }
    return false;
  }

  function bufferedAheadOf(sb, time) {
    if (!sb || !sb.buffered) return 0;
    for (var i = 0; i < sb.buffered.length; i++) {
      var s = sb.buffered.start(i), e = sb.buffered.end(i);
      if (time >= s - 0.35 && time <= e + 0.1) return Math.max(0, e - time);
    }
    return 0;
  }

  function gopIndexForTime(gops, t) {
    var lo = 0, hi = gops.length - 1, ans = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >>> 1;
      if (gops[mid].startTime <= t + 0.05) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  // ---- 流式播放器会话控制器 ----
  function createStreamSession(cfg) {
    var video = cfg.video;
    var opt = cfg.opt;
    var onStatus = cfg.onStatus || function () {};
    var onReady = cfg.onReady || function () {};
    var onFallback = cfg.onFallback || function () {};
    var onFatal = cfg.onFatal || function () {};

    var msInfo = pickMediaSourceCtor();
    if (!msInfo) {
      onFallback('浏览器不支持 MediaSource / ManagedMediaSource');
      return { destroy: function () {} };
    }

    var Ctor = msInfo.Ctor;
    var isManaged = msInfo.managed;
    var urls = [opt.url].concat(opt.backupUrls || []);
    var keyHex = opt.contentKey || '';
    var rk = keyHex ? Cenc.expandAes128Key(Cenc.hexToBytes(keyHex)) : null;

    var destroyed = false;
    var fellBack = false;
    var mediaSource = null;
    var msUrl = '';
    var videoSB = null;
    var audioSB = null;
    var parsed = null;
    var initialBytes = null; // 缓存首段 512KB（供 GOP 0/1 零延迟复用，播完后释放）
    var preferredUrl = urls[0];
    var loadedGops = new Set();
    var nextGop = 0;
    var seqNum = 1;
    var pumping = false;
    var streamingAllowed = true;
    var targetBufferAhead = Math.max(BUFFER_AHEAD_SEC, Number(cfg.bufferAheadSec) || BUFFER_AHEAD_SEC);
    var activeAbort = null;
    var fetchGen = 0;
    var ended = false;
    var readyFired = false;

    function orderedUrls() {
      if (!preferredUrl || urls[0] === preferredUrl) return urls;
      return [preferredUrl].concat(urls.filter(function (u) { return u !== preferredUrl; }));
    }

    function abortFetch() {
      fetchGen += 1;
      if (activeAbort) { try { activeAbort.abort(); } catch (e) {} activeAbort = null; }
    }

    function cleanup(opts) {
      if (destroyed) return;
      destroyed = true;
      abortFetch();
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('waiting', onWaiting);
      if (msUrl) { try { URL.revokeObjectURL(msUrl); } catch (e) {} msUrl = ''; }
      if (isManaged && !(opts && opts.keepPip)) { try { video.disableRemotePlayback = false; } catch (e) {} }
      initialBytes = null;
      mediaSource = null;
      videoSB = null;
      audioSB = null;
    }

    function triggerFallback(reason) {
      if (destroyed || fellBack) return;
      fellBack = true;
      cleanup();
      onFallback(reason);
    }

    function waitUpdateEnd(sb) {
      if (!sb || !sb.updating) return Promise.resolve();
      return new Promise(function (resolve) {
        sb.addEventListener('updateend', resolve, { once: true });
      });
    }

    function removeRange(sb, start, end) {
      if (!sb || destroyed || !mediaSource || mediaSource.readyState !== 'open') return Promise.resolve();
      if (end <= start + 0.1) return Promise.resolve();
      return waitUpdateEnd(sb).then(function () {
        if (destroyed || !mediaSource || mediaSource.readyState !== 'open') return;
        try { sb.remove(start, end); } catch (e) { return; }
        return waitUpdateEnd(sb);
      });
    }

    function appendToSB(sb, buf) {
      if (!sb || !buf || !buf.byteLength || destroyed || !mediaSource || mediaSource.readyState !== 'open') {
        return Promise.resolve();
      }
      return waitUpdateEnd(sb).then(function () {
        if (destroyed || !mediaSource || mediaSource.readyState !== 'open') return;
        try {
          sb.appendBuffer(buf);
          return waitUpdateEnd(sb);
        } catch (err) {
          if (err && err.name === 'QuotaExceededError') {
            // 释放播放点 15 秒以前的已播缓冲后重试一次
            var cut = Math.max(0, (video.currentTime || 0) - 15);
            return removeRange(sb, 0, cut).then(function () {
              if (destroyed || !mediaSource || mediaSource.readyState !== 'open') return;
              sb.appendBuffer(buf);
              return waitUpdateEnd(sb);
            });
          }
          throw err;
        }
      });
    }

    function evictOldBuffer() {
      var cur = video.currentTime || 0;
      if (cur < 35) return Promise.resolve();
      var cut = cur - 25;
      var tasks = [];
      [videoSB, audioSB].forEach(function (sb) {
        if (!sb || !sb.buffered || !sb.buffered.length) return;
        if (sb.buffered.start(0) < cut - 5) tasks.push(removeRange(sb, 0, cut));
      });
      if (!tasks.length) return Promise.resolve();
      // 同步清理已驱逐的 GOP 标记，防止回拖时误判已加载
      if (parsed) {
        for (var i = 0; i < parsed.gops.length; i++) {
          if (parsed.gops[i].endTime < cut) loadedGops.delete(i);
        }
      }
      return Promise.all(tasks);
    }

    function maybeEndStream() {
      if (ended || destroyed || !mediaSource || mediaSource.readyState !== 'open') return;
      if (!parsed || nextGop < parsed.gops.length) return;
      // 只有最后一个 GOP 已写入且两个 SourceBuffer 均空闲时才 endOfStream
      if (!loadedGops.has(parsed.gops.length - 1)) return;
      Promise.all([waitUpdateEnd(videoSB), waitUpdateEnd(audioSB)]).then(function () {
        if (ended || destroyed || !mediaSource || mediaSource.readyState !== 'open') return;
        try { mediaSource.endOfStream(); ended = true; } catch (e) {}
      });
    }

    function pump() {
      if (destroyed || pumping || !parsed || !videoSB || !mediaSource || mediaSource.readyState !== 'open') return;
      var cur = video.currentTime || 0;
      var ahead = bufferedAheadOf(videoSB, cur);
      var eager = targetBufferAhead > BUFFER_AHEAD_SEC;
      if (!streamingAllowed && !eager && ahead >= 4) return;
      if (ahead >= targetBufferAhead && readyFired) return;

      // 跳过已经缓冲过的 GOP
      while (nextGop < parsed.gops.length && loadedGops.has(nextGop)) nextGop += 1;
      if (nextGop >= parsed.gops.length) {
        maybeEndStream();
        return;
      }

      pumping = true;
      var myGen = fetchGen;
      var batch = [];
      var batchStart = parsed.gops[nextGop].byteStart;
      var batchEnd = parsed.gops[nextGop].byteEnd;
      batch.push(nextGop);

      // 首段起播只喂 1 个 GOP 最快出画面；后续每次最多合并 2 个 GOP 减少请求数
      var maxCount = readyFired ? MAX_BATCH_GOPS : 1;
      while (batch.length < maxCount && (nextGop + batch.length) < parsed.gops.length) {
        var candIdx = nextGop + batch.length;
        if (loadedGops.has(candIdx)) break;
        var cand = parsed.gops[candIdx];
        var nextMin = Math.min(batchStart, cand.byteStart);
        var nextMax = Math.max(batchEnd, cand.byteEnd);
        if (nextMax - nextMin > MAX_BATCH_BYTES) break;
        batchStart = nextMin;
        batchEnd = nextMax;
        batch.push(candIdx);
      }

      // 优先直接从首段 512KB 内存复用，零网络等待！
      var dataPromise;
      if (initialBytes && batchEnd <= initialBytes.length) {
        dataPromise = Promise.resolve({ bytes: initialBytes, start: 0 });
      } else {
        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        activeAbort = ctrl;
        dataPromise = fetchRangeFromCdns(orderedUrls(), batchStart, batchEnd - 1, ctrl ? ctrl.signal : undefined)
          .then(function (r) {
            if (r.url) preferredUrl = r.url;
            return { bytes: r.bytes, start: r.start };
          });
      }

      dataPromise.then(function (chunk) {
        if (destroyed || myGen !== fetchGen) return;
        var chain = Promise.resolve();
        batch.forEach(function (gIdx) {
          chain = chain.then(function () {
            if (destroyed || myGen !== fetchGen) return;
            var gop = parsed.gops[gIdx];
            var pre = (gIdx === 0 && seqNum === 1 && chunk.start === 0 && cachedHead && cachedHead.gop0 && cachedHead.gop0.videoSegment)
              ? cachedHead.gop0
              : null;
            var vSeg = pre ? pre.videoSegment : buildTrackFragment(parsed.videoTrack, gop.vStart, gop.vEnd, chunk.bytes, chunk.start, rk, seqNum);
            var aSeg = pre
              ? pre.audioSegment
              : ((parsed.audioTrack && gop.aEnd > gop.aStart)
                ? buildTrackFragment(parsed.audioTrack, gop.aStart, gop.aEnd, chunk.bytes, chunk.start, rk, seqNum)
                : null);
            seqNum += 1;
            return Promise.all([
              appendToSB(videoSB, vSeg),
              audioSB ? appendToSB(audioSB, aSeg) : Promise.resolve()
            ]).then(function () {
              if (destroyed || myGen !== fetchGen) return;
              loadedGops.add(gIdx);
              if (gIdx >= nextGop) nextGop = gIdx + 1;
              if (!readyFired) {
                readyFired = true;
                var resumeAt = Number(cfg.startAt) || 0;
                if (resumeAt > 3 && parsed && resumeAt < parsed.durationSec - 3) {
                  try { video.currentTime = resumeAt; } catch (e) {}
                }
                onStatus(100, '流式起播就绪');
                onReady();
              }
            });
          });
        });
        return chain;
      }).then(function () {
        if (destroyed || myGen !== fetchGen) return;
        // 超过首段 512KB 后释放初始缓存
        if (initialBytes && nextGop > 2) initialBytes = null;
        return evictOldBuffer();
      }).catch(function (err) {
        if (destroyed || myGen !== fetchGen || (err && err.name === 'AbortError')) return;
        if (!readyFired) {
          triggerFallback((err && err.message) || '流式起播失败');
        } else {
          onFatal(err);
        }
      }).then(function () {
        if (activeAbort && myGen === fetchGen) activeAbort = null;
        pumping = false;
        if (destroyed) return;
        if (myGen !== fetchGen) {
          // 期间发生过 seek，立刻按新的 nextGop 重启泵
          pump();
          return;
        }
        var cur2 = video.currentTime || 0;
        var eager2 = targetBufferAhead > BUFFER_AHEAD_SEC;
        if (nextGop >= parsed.gops.length) {
          maybeEndStream();
        } else if (bufferedAheadOf(videoSB, cur2) < targetBufferAhead && (streamingAllowed || eager2 || bufferedAheadOf(videoSB, cur2) < 4)) {
          pump();
        }
      });
    }

    function onTimeUpdate() { pump(); }
    function onWaiting() { pump(); }
    function onSeeking() {
      if (destroyed || !parsed || !videoSB) return;
      var t = Math.max(0, video.currentTime || 0);
      if (isBufferedAt(videoSB, t)) {
        // 目标点已在缓冲里，把 nextGop 移到该点之后即可
        var g = gopIndexForTime(parsed.gops, t);
        while (g < parsed.gops.length && loadedGops.has(g)) g += 1;
        nextGop = g;
        pump();
        return;
      }
      // 跳到未缓冲区间：立即中止当前顺序下载，切到目标关键帧 GOP
      abortFetch();
      ended = false;
      var targetGop = gopIndexForTime(parsed.gops, t);
      loadedGops.delete(targetGop);
      nextGop = targetGop;
      if (!pumping) pump();
    }

    // ---- 启动流式会话：并行拉取首段 512KB + 打开 MediaSource ----
    onStatus(15, '正在流式加载视频头（前 512 KB）…');
    var headCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = headCtrl;

    var key = headCacheKey(opt);
    var cachedHead = headCache.get(key);
    var headPromise = cachedHead
      ? Promise.resolve({ bytes: cachedHead.bytes, total: cachedHead.total, url: cachedHead.url })
      : fetchRangeFromCdns(urls, 0, INITIAL_RANGE_BYTES - 1, headCtrl ? headCtrl.signal : undefined).then(function (r) {
          putHeadCache(key, { bytes: r.bytes, total: r.total, url: r.url, at: Date.now() });
          return r;
        });

    var parsedPromise = headPromise.then(function (r) {
      if (destroyed) return null;
      if (r.url) preferredUrl = r.url;
      onStatus(45, '正在解析索引并建立流式通道…');
      var p = (cachedHead && cachedHead.parsed && cachedHead.bytes === r.bytes)
        ? cachedHead.parsed
        : parseMp4Header(r.bytes, r.total);
      if (p.moovMissing) {
        triggerFallback('MP4 索引不在文件头部');
        return null;
      }
      if (p.needMore) {
        // 极少数超长片源 moov 超过 512KB，按精确字节补拉剩余头
        var targetEnd = Math.min(r.total ? r.total - 1 : p.moovEnd + 131072, p.moovEnd + 131072);
        return fetchRangeFromCdns(orderedUrls(), r.bytes.length, targetEnd, headCtrl ? headCtrl.signal : undefined)
          .then(function (extra) {
            if (destroyed) return null;
            var merged = concatU8([r.bytes, extra.bytes]);
            initialBytes = merged;
            return parseMp4Header(merged, r.total);
          });
      }
      initialBytes = r.bytes;
      return p;
    });

    if (isManaged) {
      // iOS Safari 17.1+/18 必须先禁用 RemotePlayback，ManagedMediaSource 才会触发 sourceopen
      try { video.disableRemotePlayback = true; } catch (e) {}
    }

    mediaSource = new Ctor();
    if (isManaged) {
      mediaSource.addEventListener('startstreaming', function () { streamingAllowed = true; pump(); });
      mediaSource.addEventListener('endstreaming', function () { streamingAllowed = false; });
    }

    var sourceOpenPromise = new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error('MediaSource 打开超时')); }, 5000);
      mediaSource.addEventListener('sourceopen', function () {
        clearTimeout(timer);
        if (msUrl) { try { URL.revokeObjectURL(msUrl); } catch (e) {} msUrl = ''; }
        resolve();
      }, { once: true });
    });

    msUrl = URL.createObjectURL(mediaSource);
    video.src = msUrl;

    Promise.all([sourceOpenPromise, parsedPromise]).then(function (pair) {
      if (destroyed || fellBack) return;
      var p = pair[1];
      if (!p || p.needMore || p.moovMissing) return;
      parsed = p;

      var vMime = pickSupportedMime(Ctor, parsed.videoTrack.codecCandidates);
      if (!vMime) {
        triggerFallback('本机 MSE 不支持该视频编码：' + (parsed.videoTrack.codecCandidates[0] || ''));
        return;
      }
      var aMime = parsed.audioTrack ? pickSupportedMime(Ctor, parsed.audioTrack.codecCandidates) : '';
      if (parsed.audioTrack && !aMime) {
        triggerFallback('本机 MSE 不支持该音频编码');
        return;
      }

      try {
        if (parsed.durationSec > 0 && isFinite(parsed.durationSec)) {
          mediaSource.duration = parsed.durationSec;
        }
        videoSB = mediaSource.addSourceBuffer(vMime);
        if (Math.abs(parsed.videoTrack.timestampOffset) > 0.0005) {
          try { videoSB.timestampOffset = parsed.videoTrack.timestampOffset; } catch (e) {}
        }
        if (parsed.audioTrack && aMime) {
          audioSB = mediaSource.addSourceBuffer(aMime);
          if (Math.abs(parsed.audioTrack.timestampOffset) > 0.0005) {
            try { audioSB.timestampOffset = parsed.audioTrack.timestampOffset; } catch (e) {}
          }
        }
      } catch (err) {
        triggerFallback((err && err.message) || '初始化 SourceBuffer 失败');
        return;
      }

      video.addEventListener('timeupdate', onTimeUpdate);
      video.addEventListener('seeking', onSeeking);
      video.addEventListener('waiting', onWaiting);

      onStatus(75, '正在解密首段画面…');
      return Promise.all([
        appendToSB(videoSB, parsed.videoInit),
        audioSB ? appendToSB(audioSB, parsed.audioInit) : Promise.resolve()
      ]).then(function () {
        if (destroyed || fellBack) return;
        // 如果存在续播定位点，直接从对应关键帧 GOP 起播，无需先拉第 0 秒！
        var startAt = Number(cfg.startAt) || 0;
        if (startAt > 3 && startAt < parsed.durationSec - 3) {
          nextGop = gopIndexForTime(parsed.gops, startAt);
        }
        pump();
      });
    }).catch(function (err) {
      if (destroyed || fellBack || (err && err.name === 'AbortError')) return;
      triggerFallback((err && err.message) || '流式通道初始化失败');
    });

    return {
      destroy: cleanup,
      isManaged: isManaged,
      setBufferAhead: function (sec) {
        targetBufferAhead = Math.max(BUFFER_AHEAD_SEC, Number(sec) || BUFFER_AHEAD_SEC);
        if (!destroyed) pump();
      }
    };
  }

  var api = {
    parseMp4Header: parseMp4Header,
    buildGopFragments: buildGopFragments,
    buildTrackFragment: buildTrackFragment,
    canStreamCodec: canStreamCodec,
    createStreamSession: createStreamSession,
    prefetchHead: prefetchHead,
    INITIAL_RANGE_BYTES: INITIAL_RANGE_BYTES
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.HongguoFmp4 = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
