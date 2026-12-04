#!/usr/bin/env node
// 离线自测（B1）：node server/selftest.mjs
//
// 目的：给「改一行就可能让所有播放失效」的纯逻辑上锁——
// 内容密钥派生、分块解密、播放签名、播放地址拆分/分类、MP4 首块校验、
// 熔断状态机、错误码映射。全部离线，不联网、不读 data/、不依赖容器。
//
// 约定：黄金向量是「钉住当前已验证行为」，不是重新推导算法。
// 若上游 vendor 换了算法，这里失败是预期结果——先人工确认新算法正确，再更新向量。

import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { provider, vendor, assertCencSupported } from "./provider.mjs";
import { splitPlayUrl, classifyUrl } from "./catalog.mjs";
import { probeMp4Head } from "./mp4.mjs";
import {
  acquire,
  breakerSeconds,
  breakerState,
  breakerSummary,
  createBreaker,
  releaseProbe,
  reportOk,
  reportReject,
} from "./breaker.mjs";
import { fail, headersOf, publicMessage, statusOf } from "./errors.mjs";
import { normalizeFilterParams, parseSelectorRows, parseFilterCards } from "./filter-catalog.mjs";
import { parseDanmakuPage } from "./danmaku.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let passed = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    passed += 1;
    return;
  }
  failures.push(name + (detail ? " | " + detail : ""));
}

function eq(actual, expected, name) {
  ok(
    Object.is(actual, expected),
    name,
    "expected " + JSON.stringify(expected) + " got " + JSON.stringify(actual)
  );
}

function throwsWith(fn, pattern, name) {
  try {
    fn();
    ok(false, name, "没有抛错");
  } catch (error) {
    ok(pattern.test(String(error && error.message)), name, "message=" + (error && error.message));
  }
}

function section(title) {
  console.log("\n## " + title);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- vendor 本体

section("vendor 文件与导出白名单");

const VENDOR_BYTES = 90381;
const VENDOR_SHA12 = "9844605186d7";
const raw = fs.readFileSync(path.join(HERE, "vendor", "hongguo.cjs"));
eq(raw.length, VENDOR_BYTES, "vendor 文件字节数未变");
eq(crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12), VENDOR_SHA12, "vendor 文件 sha256 前缀未变");

const EXPECTED_EXPORTS = [
  "categoryPage",
  "categoryData",
  "itemToCard",
  "appSearchPage",
  "appSeriesSeasons",
  "appSeriesDetail",
  "APP_DEVICE",
  "websiteSearch",
  "routerData",
  "resolveStream",
  "webPlayStream",
  "webSeriesVidList",
  "prepareHeader",
  "remoteRange",
  "decryptPartial",
  "streamCache",
  "videoInfoCache",
  "pageCache",
  "appSearchCache",
  "rankPageRich",
  "rule",
  "CATEGORIES",
  "CATEGORY_CONFIG",
  "FILTERS",
  "channelStats",
  "registerPlaybackDevice",
  "deriveContentKey",
  "cencInspect",
];
eq(Object.keys(vendor).length, EXPECTED_EXPORTS.length, "导出数量等于白名单长度");
eq(Object.keys(vendor).sort().join(","), EXPECTED_EXPORTS.slice().sort().join(","), "导出名与白名单一致");
eq(typeof vendor.deriveContentKey, "function", "deriveContentKey 是函数");
eq(typeof vendor.decryptPartial, "function", "decryptPartial 是函数");
eq(typeof vendor.remoteRange, "function", "remoteRange 是函数");
eq(typeof vendor.prepareHeader, "function", "prepareHeader 是函数");
eq(typeof vendor.registerPlaybackDevice, "function", "registerPlaybackDevice 是函数");
ok(Array.isArray(vendor.CATEGORIES) && vendor.CATEGORIES.length > 0, "CATEGORIES 是非空数组");

// ------------------------------------------------------------ 官方季表（多季）

section("官方季表（seriesSeasons）");

ok(typeof vendor.appSeriesSeasons === "function", "本地补丁已暴露 appSeriesSeasons");
let seriesPatchErr = null;
try {
  await vendor.appSeriesSeasons("abc");
} catch (error) {
  seriesPatchErr = error;
}
ok(
  !!seriesPatchErr && /INVALID_SERIES_ID/.test(String(seriesPatchErr.message)),
  "补丁拒绝非法剧 id（不联网）",
  seriesPatchErr && String(seriesPatchErr.message)
);
let seriesProviderErr = null;
try {
  await provider.seriesSeasons("abc");
} catch (error) {
  seriesProviderErr = error;
}
ok(
  !!seriesProviderErr && seriesProviderErr.code === "BAD_INPUT",
  "provider.seriesSeasons 非法 id 归一成 BAD_INPUT",
  seriesProviderErr && seriesProviderErr.code
);

// -------------------------------------------- CENC 能力守卫（快速失败，防花屏）

section("CENC 能力守卫（cencInspect / CENC_UNSUPPORTED）");

// 构造一个最小的加密 MP4 头（ftyp+moov/trak/mdia/minf/stbl），用于离线校验 cencInspect。
function cencBox(type, ...payloads) {
  const body = Buffer.concat(payloads.map((p) => Buffer.from(p)));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, "ascii");
  return Buffer.concat([head, body]);
}
function cencFullBox(type, flags, ...payloads) {
  const f = Buffer.alloc(4);
  f.writeUInt32BE(flags >>> 0, 0);
  return cencBox(type, f, ...payloads);
}
function cencU32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function buildCbcsHeader() {
  const ftyp = cencBox("ftyp", Buffer.from("isom", "ascii"), cencU32(0));
  const schm = cencFullBox("schm", 0, Buffer.from("cbcs", "ascii"), cencU32(0x00010000));
  const tenc = cencFullBox("tenc", 0, Buffer.concat([Buffer.from([0, 0, 1, 16]), Buffer.alloc(16)]));
  const sinf = cencBox("sinf", schm, cencBox("schi", tenc));
  const entry = cencBox("encv", Buffer.alloc(78), sinf);
  const stsd = cencFullBox("stsd", 0, cencU32(1), entry);
  const saiz = cencFullBox("saiz", 0, Buffer.from([8]), cencU32(1));
  const saio = cencFullBox("saio", 0, cencU32(1), cencU32(0));
  const stbl = cencBox("stbl", stsd, saiz, saio);
  const minf = cencBox("minf", stbl);
  const mdia = cencBox("mdia", minf);
  const trak = cencBox("trak", mdia);
  return Buffer.concat([ftyp, cencBox("moov", trak)]);
}

ok(typeof vendor.cencInspect === "function", "本地补丁已暴露 cencInspect");

let cencGarbageErr = null;
try { vendor.cencInspect(Buffer.from("this-is-not-an-mp4-header")); } catch (error) { cencGarbageErr = error; }
ok(
  !!cencGarbageErr && /CENC_INSPECT_INVALID/.test(String(cencGarbageErr.message)),
  "cencInspect 拒绝非法输入（非 MP4）",
  cencGarbageErr && String(cencGarbageErr.message)
);

let cencBadErr = null;
try { assertCencSupported(buildCbcsHeader()); } catch (error) { cencBadErr = error; }
ok(
  !!cencBadErr &&
    cencBadErr.code === "CENC_UNSUPPORTED" &&
    statusOf(cencBadErr.code) === 502 &&
    publicMessage(cencBadErr) === "该剧加密格式暂不支持，请切换其他源",
  "provider.assertCencSupported 把 cbcs 头归一成 CENC_UNSUPPORTED/502 且文案透出",
  cencBadErr && cencBadErr.code
);

// ------------------------------------------------------------ 内容密钥派生

section("deriveContentKey（内容密钥派生）");

const SPADE = "oLMT9VuyEvtZshL5X7UR+0G2DvlfqSbQXakm0luuJdClrOLrqqzi5Kuj4+uqo+Pqqa3h5ait4eSrrOLlqKzi5g==";
const KEY_HEX = "00112233445566778899aabbccddeeff";

const derived = vendor.deriveContentKey(SPADE);
eq(Buffer.isBuffer(derived), true, "派生结果是 Buffer");
eq(derived.length, 16, "派生密钥长度 16 字节（AES-128）");
eq(derived.toString("hex"), KEY_HEX, "黄金向量：派生密钥与固定值一致");

const urlsafe = SPADE.replace(/\+/g, "-").replace(/\//g, "_");
eq(vendor.deriveContentKey(urlsafe).toString("hex"), KEY_HEX, "URL-safe base64 变体得到同一密钥");

throwsWith(
  () => vendor.deriveContentKey(Buffer.alloc(2, 0).toString("base64")),
  /spade_a too short/,
  "过短输入被拒绝"
);
throwsWith(
  () => vendor.deriveContentKey(Buffer.alloc(10, 0).toString("base64")),
  /spade_a key length invalid/,
  "有效长度不足 33 的输入被拒绝"
);

// -------------------------------------------------------------- 分块解密

section("decryptPartial（分块解密）");

const KEY = Buffer.from(KEY_HEX, "hex");
const HEADER = Buffer.alloc(32, 0x11);
const PLAIN = Buffer.from("0123456789abcdef", "hex");
const IV = Buffer.alloc(16, 0);
const CIPHER = (() => {
  const cipher = crypto.createCipheriv("aes-128-ctr", KEY, IV);
  return Buffer.concat([cipher.update(PLAIN), cipher.final()]);
})();
const PREPARED = { header: HEADER, samples: [{ start: 32, end: 48, iv: IV }] };
const BODY = Buffer.concat([Buffer.alloc(32, 0xee), CIPHER]);

const whole = vendor.decryptPartial(BODY, 0, KEY, PREPARED);
ok(whole.subarray(0, 32).equals(HEADER), "首块头部被还原（moov 等明文头覆盖密文段）");
ok(whole.subarray(32, 48).equals(PLAIN), "样本区间解密为明文");

const wrongKey = vendor.decryptPartial(BODY, 0, Buffer.alloc(16, 0x5a), PREPARED);
ok(!wrongKey.subarray(32, 48).equals(PLAIN), "错误密钥解不出明文（必须拒绝）");

const tail = vendor.decryptPartial(BODY.subarray(36), 36, KEY, PREPARED);
eq(tail.length, 4, "偏移窗口只返回请求长度");
ok(tail.equals(PLAIN.subarray(4)), "偏移窗口从正确位置续解");

const noKey = vendor.decryptPartial(BODY, 0, null, PREPARED);
ok(noKey.subarray(0, 32).equals(HEADER), "无密钥时仍还原明文头");
ok(noKey.subarray(32, 48).equals(CIPHER), "无密钥时密文段原样返回");

// -------------------------------------------------------------- 播放签名

section("Argus 播放签名与 queryParam");

const { Argus, queryParam } = require("./sign/argus.cjs");

const SIGN_QUERY = "aid=1967&device_id=7000000000000000000&iid=8000000000000000000&version_name=7.3.9";
const SIGN_GOLDEN =
  "8oEOJVdob+G/gGROki4+AIxcKSzoGhoNl5ZSQYs+qF4aneabnF0kJmoCu714X+AKR/nZ/aX7xIi4PwdYMVUYklS+s8ZNELplQ1MXAmeT035yE5wIPbLQgdaNM0kgvTkIwa3hDYzFboMDci61PNNg1pQ+Yg9/w5liX5zHAGcx0pHHJ4TYu5v9C9zdYSE9Lnz7u9Qsr/3D12sThb43T3HU4UdPixMxGvy++TfgaPigjd5yBl5j1J0/0guDwEPYyfDJlkkMFrQvEZ9uhloF/NUC5xUUYqtGnqFx8lXpBUix323M8Q==";

const signOnce = Argus.sign(SIGN_QUERY, "deadbeef", 1762600000, 1967, 1611921764, "7000000000000000000", "8000000000000000000", 123456789);
const signTwice = Argus.sign(SIGN_QUERY, "deadbeef", 1762600000, 1967, 1611921764, "7000000000000000000", "8000000000000000000", 123456789);
eq(signOnce, SIGN_GOLDEN, "黄金向量：固定入参的签名与固定值一致");
eq(signTwice, signOnce, "同入参两次签名一致（无隐藏随机源）");
eq(signOnce.length, 304, "签名长度 304");
eq(signOnce.slice(0, 3), "8oE", "签名前缀为 0xf2 0x81 的 base64 头");

eq(queryParam(SIGN_QUERY, "aid"), "1967", "queryParam 取出已有参数");
eq(queryParam(SIGN_QUERY, "device_id"), "7000000000000000000", "queryParam 取出长数字参数");
eq(queryParam(SIGN_QUERY, "missing"), null, "queryParam 缺失参数返回 null");

// ------------------------------------------- 官方取址签名（金标向量对拍）
// 这些向量由参考实现（jackotom/hongguo-drama 的 playback-signature.js signPlayer +
// app-source.js 的 pythonUrlEncode）生成，钉住 query 编码、x-argus / x-ladon / x-ss-stub 的字节级一致。
// 上游对签名极其敏感：query 少一个空参数、stub 大小写不同都会被判伪造并回 200 空正文。

section("官方取址签名（signPlaybackRequest 金标向量）");

const { signPlaybackRequest } = await import("./official.mjs");
const VECTORS = JSON.parse(fs.readFileSync(path.join(HERE, "sign", "vectors.json"), "utf8"));

for (const vector of VECTORS.cases) {
  const tag = vector.legacy ? "POST" : "GET";
  const built = signPlaybackRequest({
    epId: vector.epId,
    identity: vector.identity,
    ts: Math.floor(vector.ticket / 1000),
    ticket: vector.ticket,
    randField: vector.randField,
    ladonRandom: Buffer.from(vector.ladonRandom, "hex"),
    legacy: vector.legacy,
  });
  const query = built.url.split("?")[1] || "";
  eq(query, vector.query, tag + " 向量 query 与参考实现逐字节一致（" + vector.epId + "）");
  eq(built.headers["x-ss-req-ticket"], vector.sig["x-ss-req-ticket"], tag + " x-ss-req-ticket 一致");
  eq(built.headers["x-khronos"], vector.sig["x-khronos"], tag + " x-khronos 一致");
  eq(built.headers["x-ladon"], vector.sig["x-ladon"], tag + " x-ladon 一致");
  if (vector.legacy) {
    // POST 的 gzip 字节由 zlib 版本决定（CI 与本地不同），因此不钉 gzip 的 md5，
    // 只断言：x-ss-stub 与实际请求体自洽、解压后的 JSON 与参考实现语义完全一致。
    const bodyHash = crypto.createHash("md5").update(built.body).digest("hex");
    eq(built.headers["x-ss-stub"], bodyHash, tag + " x-ss-stub 等于实际请求体 gzip 字节的 md5（自洽且小写）");
    eq(built.headers["x-ss-stub"], built.headers["x-ss-stub"].toLowerCase(), tag + " x-ss-stub 为小写");
    const plain = JSON.parse(zlib.gunzipSync(built.body).toString("utf8"));
    eq(JSON.stringify(plain), JSON.stringify(vector.payload), tag + " 请求体解压后与参考实现的 payload 语义一致");
    eq(built.headers["Content-Encoding"], "gzip", tag + " 声明 Content-Encoding: gzip");
    eq(built.method, "post", tag + " 走 POST");
  } else {
    eq(built.body, null, tag + " 不带请求体");
    eq(built.headers["x-tt-request-tag"], "t=0;n=0", tag + " 空体带 x-tt-request-tag");
    eq(built.method, "get", tag + " 走 GET");
  }
  // installId 必须是空串，否则 x-argus 被上游判伪造。
  eq(built.headers["x-argus"].length > 100, true, tag + " x-argus 非空");
}

// ------------------------------------------------ V5 播放签名（2026-11 上游切换）
// 上游 2026-11-16 起只认 SM3/HashF13 的 V5 签名（x-helios/x-medusa/x-ss-stub），
// 旧的 x-argus/x-ladon 会被判伪造并回 200 空正文。这里钉住 V5 的确定性输出。

section("V5 播放签名（signPlaybackV5）");

const { signPlaybackV5 } = require("./sign/v5.cjs");
const V5_BASE = "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/player/v1";
const V5_VALUES = {
  aid: "8662", app_name: "novelread", version_code: "74332", version_name: "7.4.3.32",
  channel: "vivo_8662_64", device_platform: "android", device_type: "PGT-AN10",
  os_version: "12", update_version_code: "74332",
  iid: "8000000000000000", cdid: "123e4567-e89b-42d3-a456-426614174000", device_id: "7000000000000000",
};
const v5Payload = JSON.stringify({
  biz_param: { detail_page_version: 0, device_level: 3 },
  mixed_video_id_map: { 1004: ["7706514645208534041"] },
  dr_scene: "player",
});
const v5Body = zlib.gzipSync(Buffer.from(v5Payload));
const v5Now = 1762600000000;
const v5Once = signPlaybackV5({ base: V5_BASE, values: V5_VALUES, body: v5Body, now: v5Now });
const v5Twice = signPlaybackV5({ base: V5_BASE, values: V5_VALUES, body: v5Body, now: v5Now });
// gzip 输出字节随 zlib 版本变化（CI 与本地不同），因此不钉 body 相关定值：
// 只断言 URL 形状/参数顺序、ticket 范围、x-ss-stub 与实际 body 自洽。
eq(v5Once.url.startsWith(V5_BASE + "?"), true, "V5 URL 以 base + ? 开头");
eq(v5Once.url.slice(V5_BASE.length + 1).split("&").map((p) => p.split("=")[0]).join(","),
  "aid,app_name,version_code,version_name,channel,device_platform,device_type,os_version" +
  ",update_version_code,iid,cdid,device_id,_rticket", "V5 query 参数顺序与参考实现一致");
const v5Ticket = Number(v5Once.headers["x-ss-req-ticket"]);
eq(Number.isSafeInteger(v5Ticket) && v5Ticket >= v5Now && v5Ticket < v5Now + 1024, true, "V5 x-ss-req-ticket 落在 [now, now+1024) 的分支窗口内");
eq(v5Once.url.endsWith("&_rticket=" + v5Ticket), true, "V5 URL 的 _rticket 与响应头 ticket 一致");
eq(v5Once.headers["x-khronos"], "1762600000", "V5 x-khronos = 秒级时间戳");
eq(v5Once.headers["x-ss-stub"], crypto.createHash("md5").update(v5Body).digest("hex").toUpperCase(), "V5 x-ss-stub = 请求体 gzip 字节 md5 的大写 hex（自洽）");
eq(v5Once.headers["x-helios"].length > 20, true, "V5 x-helios 非空且长度合理");
eq(v5Once.headers["x-medusa"].length > 100, true, "V5 x-medusa 非空且长度合理");
eq(v5Twice.url, v5Once.url, "V5 同入参 URL 确定一致（分支 ticket 由 body/query 决定）");
let v5Rejected = false;
try {
  signPlaybackV5({ base: V5_BASE, values: { ...V5_VALUES, cdid: "" }, body: v5Body, now: v5Now });
} catch {
  v5Rejected = true;
}
eq(v5Rejected, true, "V5 缺少 cdid 时拒绝签名");

// ------------------------------------------------------- 播放地址拆分/分类

section("splitPlayUrl（线路 / 分集拆分）");

const twoLines = splitPlayUrl("第1集$e1#第2集$e2$$$第1集$x1", "hg$$$alt");
eq(twoLines.length, 2, "两条线路都被保留");
eq(twoLines[0].flag, "hg", "线路 1 flag 取 vod_play_from 第 1 段");
eq(twoLines[0].name, "hg", "线路 1 名称取 vod_play_from 第 1 段");
eq(twoLines[0].episodes.length, 2, "线路 1 有两集");
eq(twoLines[0].episodes[1].id, "e2", "分集 ID 取 $ 之后");
eq(twoLines[0].episodes[1].name, "第2集", "分集名取 $ 之前");
eq(twoLines[1].flag, "alt", "线路 2 flag 取第 2 段");
eq(twoLines[1].episodes[0].id, "x1", "线路 2 分集 ID 正确");

const plainUrl = splitPlayUrl("e1#e2", "");
eq(plainUrl.length, 1, "无 $$$ 时只有一条线路");
eq(plainUrl[0].flag, "flag", "缺 vod_play_from 时 flag 回落 flag");
eq(plainUrl[0].name, "线路 1", "缺 vod_play_from 时线路名回落 线路 1");
eq(plainUrl[0].episodes[0].name, "第 1 集", "无集名时按序号补 第 1 集");
eq(plainUrl[0].episodes[1].name, "第 2 集", "无集名时按序号补 第 2 集");

eq(splitPlayUrl("", "hg").length, 0, "空 vod_play_url 返回空数组");
eq(splitPlayUrl(null, null).length, 0, "null 输入返回空数组");

const dropEmptyId = splitPlayUrl("第1集$#第2集$e2", "hg");
eq(dropEmptyId[0].episodes.length, 1, "集 ID 为空的分集被丢弃");
eq(dropEmptyId[0].episodes[0].id, "e2", "保留下来的分集 ID 正确");

eq(splitPlayUrl("a$1$$$", "").length, 1, "没有任何分集的空线路被丢弃");

section("classifyUrl（播放地址分类）");

eq(classifyUrl("https://a.com/x/index.m3u8"), "hls", ".m3u8 后缀判为 hls");
eq(classifyUrl("https://a.com/x/index.m3u8?token=1"), "hls", "带查询串的 .m3u8 判为 hls");
eq(classifyUrl("https://a.com/m3u8/playlist"), "hls", "路径含 /m3u8 判为 hls（无后缀地址）");
eq(classifyUrl("https://a.com/play?format=m3u8"), "hls", "format=m3u8 判为 hls");
eq(classifyUrl("https://a.com/v/1.mp4"), "mp4", ".mp4 判为 mp4");
eq(classifyUrl("https://a.com/v/1.m4v?x=1"), "mp4", ".m4v 判为 mp4");
eq(classifyUrl("https://a.com/v/1.mov"), "mp4", ".mov 判为 mp4");
eq(classifyUrl("https://a.com/v/1.flv"), "flv", ".flv 判为 flv");
eq(classifyUrl("https://a.com/v/stream"), "mp4", "无后缀默认 mp4");
eq(classifyUrl(""), "mp4", "空地址默认 mp4");

// ---------------------------------------------------------- MP4 首块校验

section("probeMp4Head（首块结构校验）");

function makeBox(type, size) {
  const buf = Buffer.alloc(Math.max(size, 8));
  buf.writeUInt32BE(size, 0);
  buf.write(type, 4, "ascii");
  return buf;
}

const ftyp = probeMp4Head(makeBox("ftyp", 24));
eq(ftyp.ok, true, "合法 ftyp box 通过");
eq(ftyp.box, "ftyp", "解析出 box 类型 ftyp");
eq(ftyp.size, 24, "解析出 box 长度 24");

eq(probeMp4Head(makeBox("mdat", 1024)).ok, true, "合法 mdat box 通过");
eq(probeMp4Head(makeBox("free", 0)).ok, true, "size=0（延伸到文件尾）通过");

const html = probeMp4Head(Buffer.from("HTTP/1.1 403 Forbidden"));
eq(html.ok, false, "403 HTML 首块被判失败");
eq(html.reason, "unknown_box", "HTML 首块 reason=unknown_box");

const garbage = probeMp4Head(Buffer.from([0, 0, 0, 8, 0xff, 0xfe, 0x00, 0x01]));
eq(garbage.ok, false, "非可打印 box 类型被判失败");
eq(garbage.reason, "not_box", "乱码首块 reason=not_box");

const short = probeMp4Head(Buffer.from([0, 0, 0, 8, 0x66]));
eq(short.ok, false, "不足 8 字节判失败");
eq(short.reason, "too_short", "不足 8 字节 reason=too_short");

const tiny = probeMp4Head(makeBox("ftyp", 4));
eq(tiny.ok, false, "size<8 的 box 判失败");

const large = Buffer.alloc(32);
large.writeUInt32BE(1, 0);
large.write("mdat", 4, "ascii");
large.writeUInt32BE(0, 8);
large.writeUInt32BE(4096, 12);
const big = probeMp4Head(large);
eq(big.ok, true, "64 位长度（size=1）的大 box 通过");
eq(big.size, 4096, "64 位长度解析正确");

// -------------------------------------------------------------- 熔断状态机

section("breaker（熔断状态机）");

function makeBreaker(options) {
  const logs = [];
  const breaker = createBreaker("selftest", {
    failThreshold: 3,
    baseCooldownMs: 120,
    maxCooldownMs: 400,
    warnIntervalMs: 0,
    probeTtlMs: 60,
    logger: (line) => logs.push(line),
    ...(options || {}),
  });
  return { breaker, logs };
}

const first = makeBreaker();
eq(breakerState(first.breaker), "closed", "初始状态 closed");
eq(acquire(first.breaker), 0, "closed 时放行");
eq(breakerSeconds(first.breaker), 0, "closed 时无需等待");

eq(reportReject(first.breaker, "e1"), false, "第 1 次拒绝未开闸");
eq(reportReject(first.breaker, "e2"), false, "第 2 次拒绝未开闸");
eq(breakerState(first.breaker), "closed", "未达阈值仍 closed");
eq(reportReject(first.breaker, "e3"), true, "第 3 次拒绝开闸");
eq(breakerState(first.breaker), "open", "开闸后状态 open");
eq(first.breaker.cooldown, 120, "首次冷却等于 baseCooldownMs");
eq(first.logs.length, 1, "开闸只打一条日志");
const warnLine = JSON.parse(first.logs[0]);
eq(warnLine.event, "upstream_breaker", "日志 event 正确");
eq(warnLine.breaker, "selftest", "日志带 breaker 名");
eq(warnLine.state, "open", "日志 state=open");
eq(warnLine.fails, 3, "日志带连续失败次数");

const waitSec = acquire(first.breaker);
ok(waitSec > 0, "冷却期请求被挡下并给出等待秒数");
eq(first.breaker.suppressed, 1, "被挡下的请求计入 suppressed");
ok(breakerSummary(first.breaker).retryAfter >= 1, "summary.retryAfter 给出剩余秒数");

const openUntilBefore = first.breaker.openUntil;
eq(reportReject(first.breaker, "late"), true, "冷却期迟到失败返回 true");
eq(first.breaker.cooldown, 120, "迟到失败不翻倍");
eq(first.breaker.openUntil, openUntilBefore, "迟到失败不延长冷却");

await sleep(140);
eq(breakerState(first.breaker), "half-open", "冷却到期进入 half-open");
eq(acquire(first.breaker), 0, "half-open 放行一个探测");
eq(acquire(first.breaker), 1, "half-open 期间其余请求继续被挡");
eq(reportReject(first.breaker, "probe failed"), true, "探测再失败重新开闸");
eq(first.breaker.cooldown, 240, "探测失败冷却翻倍");

await sleep(260);
eq(acquire(first.breaker), 0, "翻倍冷却到期后再次放行探测");
reportOk(first.breaker);
eq(breakerState(first.breaker), "closed", "探测成功回到 closed");
eq(first.breaker.fails, 0, "成功后失败计数归零");
eq(first.breaker.cooldown, 0, "成功后冷却时长归零");
eq(breakerSeconds(first.breaker), 0, "成功后无需等待");

const capped = makeBreaker({ baseCooldownMs: 120, maxCooldownMs: 200 });
reportReject(capped.breaker, "a");
reportReject(capped.breaker, "b");
reportReject(capped.breaker, "c");
eq(capped.breaker.cooldown, 120, "封顶用例首次冷却 120");
await sleep(140);
acquire(capped.breaker);
reportReject(capped.breaker, "probe");
eq(capped.breaker.cooldown, 200, "翻倍受 maxCooldownMs 封顶");

const ttl = makeBreaker({ probeTtlMs: 40 });
reportReject(ttl.breaker, "a");
reportReject(ttl.breaker, "b");
reportReject(ttl.breaker, "c");
await sleep(140);
eq(acquire(ttl.breaker), 0, "probeTtl 用例放行探测");
eq(acquire(ttl.breaker), 1, "探测在飞时其余被挡");
await sleep(60);
eq(acquire(ttl.breaker), 0, "probeTtl 过期后允许新探测（不会卡死在半开）");

const released = makeBreaker();
reportReject(released.breaker, "a");
reportReject(released.breaker, "b");
reportReject(released.breaker, "c");
await sleep(140);
eq(acquire(released.breaker), 0, "releaseProbe 用例放行探测");
eq(acquire(released.breaker), 1, "探测占位生效");
releaseProbe(released.breaker);
eq(acquire(released.breaker), 0, "releaseProbe 后立即可再探测");

const quiet = makeBreaker({ warnIntervalMs: 60000 });
reportReject(quiet.breaker, "a");
reportReject(quiet.breaker, "b");
reportReject(quiet.breaker, "c");
eq(quiet.logs.length, 1, "节流窗口内只打一条日志");
reportReject(quiet.breaker, "d");
eq(quiet.logs.length, 1, "节流窗口内后续失败不再打印");

// -------------------------------------------------------------- 错误码映射

section("errors（错误码 → 状态码 / 重试头 / 对外文案）");

eq(statusOf("CODEC_UNSUPPORTED"), 415, "CODEC_UNSUPPORTED 映射 415");
eq(statusOf("UPSTREAM_COOLDOWN"), 503, "UPSTREAM_COOLDOWN 映射 503");
eq(statusOf("UPSTREAM_EMPTY"), 503, "UPSTREAM_EMPTY 映射 503");
eq(statusOf("NOT_FOUND"), 404, "NOT_FOUND 映射 404");
eq(statusOf("RATE_LIMITED"), 429, "RATE_LIMITED 映射 429");
eq(statusOf("TIMEOUT"), 504, "TIMEOUT 映射 504");
eq(statusOf("UPSTREAM_ERROR"), 502, "UPSTREAM_ERROR 映射 502");
eq(statusOf("SOMETHING_NEW"), 502, "未知业务码回落 502");

eq(headersOf("UPSTREAM_COOLDOWN", { retryAfter: 30.4 })["retry-after"], "31", "冷却期回 Retry-After 并向上取整");
eq(headersOf("RATE_LIMITED", { retryAfter: 60 })["retry-after"], "60", "限流回 Retry-After");
eq(Object.keys(headersOf("UPSTREAM_COOLDOWN", {})).length, 0, "无秒数时不编造 Retry-After");
eq(Object.keys(headersOf("BAD_INPUT", { retryAfter: 5 })).length, 0, "非重试类错误不带 Retry-After");
eq(Object.keys(headersOf("BUSY", { retryAfter: 0 })).length, 0, "秒数非正数时不带 Retry-After");

const coded = fail("NOT_FOUND", "剧集不存在");
eq(coded.code, "NOT_FOUND", "fail 写入业务码");
eq(coded.message, "剧集不存在", "fail 保留消息");
eq(publicMessage(coded), "剧集不存在", "有业务码时对外透出自身文案");
eq(publicMessage(fail("UPSTREAM", "")), "内容源暂不可用，请稍后重试", "空消息回落通用文案");
eq(publicMessage(new Error("内部细节")), "内容源暂不可用，请稍后重试", "无业务码时只给通用文案");
eq(statusOf("DIRECT_PLAY_ONLY"), 403, "DIRECT_PLAY_ONLY 映射 403");

// ------------------------------------------------ 客户端直连与 CENC 解密器

section("客户端直连模式（DIRECT_PLAY）与 web/cenc-decrypt.js");

const clientCenc = require(path.join(HERE, "..", "web", "cenc-decrypt.js"));
eq(typeof clientCenc.decryptMp4, "function", "web/cenc-decrypt.js 导出 decryptMp4");

// 构造一个最小可验证的加密 MP4（ftyp + moov(stsd/encv/sinf/frma/schm/tenc + stsz/stsc/stco/senc) + mdat）
{
  const testKey = Buffer.from(KEY_HEX, "hex");
  const sampleIv = Buffer.from("0102030405060708", "hex");
  const samplePlain = Buffer.from("00000020686576632d6465637279707465642d7061796c6f61642d3132333435", "hex");
  const fullIv = Buffer.concat([sampleIv, Buffer.alloc(8, 0)]);
  const cipher = crypto.createCipheriv("aes-128-ctr", testKey, fullIv);
  const sampleCipher = Buffer.concat([cipher.update(samplePlain), cipher.final()]);

  const ftyp = cencBox("ftyp", Buffer.from("isom", "ascii"), cencU32(0));
  const frma = cencBox("frma", Buffer.from("hvc1", "ascii"));
  const schm = cencFullBox("schm", 0, Buffer.from("cenc", "ascii"), cencU32(0x00010000));
  const tenc = cencFullBox("tenc", 0, Buffer.concat([Buffer.from([0, 0, 1, 8]), Buffer.alloc(16)]));
  const sinf = cencBox("sinf", frma, schm, cencBox("schi", tenc));
  const hvcC = cencBox("hvcC", Buffer.from([1, 2, 3, 4]));
  const encv = cencBox("encv", Buffer.alloc(78), hvcC, sinf);
  const stsd = cencFullBox("stsd", 0, cencU32(1), encv);
  const stsz = cencFullBox("stsz", 0, cencU32(sampleCipher.length), cencU32(1));
  const stsc = cencFullBox("stsc", 0, cencU32(1), cencU32(1), cencU32(1), cencU32(1));
  const senc = cencFullBox("senc", 0, cencU32(1), sampleIv);
  // 先用占位 stco 算出 moov 大小，再把真实的 mdat 数据偏移写进去
  const dummyStco = cencFullBox("stco", 0, cencU32(1), cencU32(0));
  const buildMoov = (chunkOffset) => {
    const stco = cencFullBox("stco", 0, cencU32(1), cencU32(chunkOffset));
    return cencBox("moov", cencBox("trak", cencBox("mdia", cencBox("minf", cencBox("stbl", stsd, stsz, stsc, stco, senc)))));
  };
  const moovSize = buildMoov(0).length;
  const mdatPayloadOff = ftyp.length + moovSize + 8;
  const encMp4 = Buffer.concat([ftyp, buildMoov(mdatPayloadOff), cencBox("mdat", sampleCipher)]);

  const decrypted = clientCenc.decryptMp4(new Uint8Array(encMp4), KEY_HEX);
  eq(decrypted.encrypted, true, "客户端 CENC 解密识别出加密轨道");
  eq(decrypted.codec, "hvc1", "客户端 CENC 解密还原 frma -> hvc1");
  eq(decrypted.sampleCount, 1, "客户端 CENC 解密样本计数=1");
  const outBuf = Buffer.from(decrypted.buffer);
  ok(outBuf.indexOf(Buffer.from("hvc1", "ascii")) > 0, "输出 MP4 含明文 hvc1 编码标识");
  ok(outBuf.indexOf(Buffer.from("encv", "ascii")) === -1, "输出 MP4 已移除 encv");
  ok(outBuf.indexOf(Buffer.from("sinf", "ascii")) === -1, "输出 MP4 已移除 sinf");
  ok(outBuf.indexOf(Buffer.from("senc", "ascii")) === -1, "输出 MP4 已移除 senc");
  ok(outBuf.indexOf(samplePlain) > 0, "输出 MP4 含完整解密后的样本明文");
  // 验证 stco 偏移被按 moov 缩容正确修正，且恰好指向 mdat 内的明文样本
  const stcoAt = outBuf.indexOf(Buffer.from("stco", "ascii"));
  const fixedOffset = outBuf.readUInt32BE(stcoAt + 12);
  ok(outBuf.subarray(fixedOffset, fixedOffset + samplePlain.length).equals(samplePlain), "修正后的 stco 偏移精确指向解密样本");

  // 确认 cbcs 加密被拒绝
  throwsWith(
    () => clientCenc.decryptMp4(new Uint8Array(buildCbcsHeader()), KEY_HEX),
    /不支持的加密方案/,
    "客户端 CENC 解密器拒绝 cbcs 非 cenc 方案"
  );

  // 验证流式 fMP4 重封装模块（web/fmp4-stream.js）能直接从头信息构建 init + 解密后的 moof/mdat
  const fmp4Stream = require(path.join(HERE, "..", "web", "fmp4-stream.js"));
  eq(typeof fmp4Stream.parseMp4Header, "function", "web/fmp4-stream.js 导出 parseMp4Header");
  eq(typeof fmp4Stream.buildGopFragments, "function", "web/fmp4-stream.js 导出 buildGopFragments");
  const mdhdBox = cencFullBox("mdhd", 0, cencU32(0), cencU32(0), cencU32(12800), cencU32(512), Buffer.from([0x55, 0xc4, 0, 0]));
  const hdlrBox = cencFullBox("hdlr", 0, cencU32(0), Buffer.from("vide", "ascii"), Buffer.alloc(12), Buffer.from("Video\0", "ascii"));
  const sttsBox = cencFullBox("stts", 0, cencU32(1), cencU32(1), cencU32(512));
  const stssBox = cencFullBox("stss", 0, cencU32(1), cencU32(1));
  const tkhdBody = Buffer.alloc(80);
  tkhdBody.writeUInt32BE(1, 8);
  tkhdBody.writeUInt32BE(0x00010000, 36);
  tkhdBody.writeUInt32BE(0x00010000, 52);
  tkhdBody.writeUInt32BE(0x40000000, 68);
  tkhdBody.writeUInt32BE(1920 << 16, 72);
  tkhdBody.writeUInt32BE(1080 << 16, 76);
  const tkhdBox = cencFullBox("tkhd", 3, tkhdBody);
  const buildStreamMoov = (chunkOffset) => {
    const stco2 = cencFullBox("stco", 0, cencU32(1), cencU32(chunkOffset));
    const stbl2 = cencBox("stbl", stsd, sttsBox, stssBox, stsz, stsc, stco2, senc);
    return cencBox("moov", cencBox("trak", tkhdBox, cencBox("mdia", mdhdBox, hdlrBox, cencBox("minf", stbl2))));
  };
  const m2Size = buildStreamMoov(0).length;
  const m2Off = ftyp.length + m2Size + 8;
  const encMp4Stream = Buffer.concat([ftyp, buildStreamMoov(m2Off), cencBox("mdat", sampleCipher)]);
  const parsed = fmp4Stream.parseMp4Header(new Uint8Array(encMp4Stream), encMp4Stream.length);
  eq(parsed.gops.length, 1, "fmp4-stream 正确切分出 1 个 GOP");
  eq(parsed.videoTrack.widthFixed >>> 16, 1920, "fmp4-stream 精确读取 tkhd 宽=1920（不误读矩阵 0x40000000）");
  eq(parsed.videoTrack.heightFixed >>> 16, 1080, "fmp4-stream 精确读取 tkhd 高=1080");
  ok(Buffer.from(parsed.videoInit).indexOf(Buffer.from("mvex", "ascii")) > 0, "fmp4-stream init 段含 mvex");
  ok(Buffer.from(parsed.videoInit).indexOf(Buffer.from("hvc1", "ascii")) > 0, "fmp4-stream init 段还原明文 hvc1");
  const frags = fmp4Stream.buildGopFragments(parsed, 0, new Uint8Array(encMp4Stream), 0, KEY_HEX, 1);
  ok(Buffer.from(frags.videoSegment).indexOf(Buffer.from("moof", "ascii")) === 4, "fmp4-stream 分片以 moof 开头");
  ok(Buffer.from(frags.videoSegment).indexOf(samplePlain) > 0, "fmp4-stream 分片内含正确解密的样本明文");
}

// 验证 DIRECT_PLAY=1 严格拦截服务端视频代理接口，且 /api/play 返回直链
{
  const { createServer } = await import("./http.mjs");
  const { createCatalog } = await import("./catalog.mjs");
  const fakeSources = {
    activeId: "hongguo",
    get: (id) => ({ id: id || "hongguo", name: "红果", type: "builtin" }),
    list: () => ({ sources: [{ id: "hongguo", name: "红果", type: "builtin" }] }),
  };
  const fakeProvider = {
    async directPlay() {
      return {
        tiers: [{
          key: "1080p", label: "1080P", height: 1080, codec: "hevc", size: 4200000,
          url: "https://cdn.example.com/1080p.mp4",
          backupUrls: ["https://cdn2.example.com/1080p.mp4"],
          contentKeyHex: KEY_HEX,
        }],
        expire: 0,
      };
    },
    async compatDirect() {
      return { url: "https://cdn.example.com/360p.mp4", codec: "h264", keyHex: "", channel: "web" };
    },
  };
  const directCatalog = createCatalog({ provider: fakeProvider, sources: fakeSources, directPlay: true });
  const playRes = await directCatalog.play("hongguo", { id: "7710505650802920510" });
  eq(playRes.direct, true, "DIRECT_PLAY /api/play 标记 direct=true");
  eq(playRes.url, "https://cdn.example.com/1080p.mp4", "DIRECT_PLAY /api/play 返回上游 CDN 直链");
  eq(playRes.encrypted, true, "DIRECT_PLAY /api/play 标记 encrypted=true");
  eq(playRes.contentKey, KEY_HEX, "DIRECT_PLAY /api/play 下发 32 位 hex 密钥");
  ok(playRes.quality.options.every((o) => !String(o.url).startsWith("/api/")), "DIRECT_PLAY 全部清晰度均不走 /api/* 代理");

  const testServer = createServer({
    provider: fakeProvider,
    sources: fakeSources,
    catalog: directCatalog,
    webDir: path.join(HERE, "..", "web"),
    token: "",
    version: "test",
    directPlay: true,
  });
  await new Promise((resolve) => testServer.listen(0, "127.0.0.1", resolve));
  const { port } = testServer.address();
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    eq(health.directPlay, true, "/health 暴露 directPlay=true");
    for (const blockedPath of [
      "/api/stream/7710505650802920510",
      "/api/tc/7710505650802920510/1080p/index.m3u8",
      "/api/media?u=https://cdn.example.com/a.mp4",
      "/api/hls?u=https://cdn.example.com/a.m3u8",
    ]) {
      const r = await fetch(`http://127.0.0.1:${port}${blockedPath}`);
      const body = await r.json();
      eq(r.status, 403, `DIRECT_PLAY 拦截 ${blockedPath.split("?")[0]} 返回 403`);
      eq(body.code, "DIRECT_PLAY_ONLY", `DIRECT_PLAY 拦截 ${blockedPath.split("?")[0]} 返回 DIRECT_PLAY_ONLY`);
    }
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
  }
}

// ------------------------------------------------ 多用户红果官方扫码与同步

section("多用户红果官方扫码（AES-256-GCM 加密隔离 + 签名与数据解析）");
{
  const os = await import("node:os");
  const { openDb } = await import("./db.mjs");
  const { UserStore } = await import("./users.mjs");
  const { parseOfficialFavorites, parseOfficialHistory } = await import("./hongguo-account.mjs");
  const { signedAccountRequest } = require("./sign/account.cjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-multiuser-test-"));
  const testDb = openDb(tmpDir);
  try {
    const store = new UserStore(testDb, { dataDir: tmpDir });
    // 用户 A 首次扫码自动创建账号
    const loginA = store.bindOrLoginHongguo({ hgUid: "100001", nickname: "测试甲", cookie: "sessionid=aaa_secret_cookie" });
    eq(loginA.created, true, "新红果用户 A 首次扫码自动建号");
    eq(loginA.user.hongguo.hgUid, "100001", "用户 A 返回 hgUid");
    eq(store.getHongguoCookie(loginA.user.id), "sessionid=aaa_secret_cookie", "用户 A Cookie AES-256-GCM 加解密一致");
    // 确认落库为密文而非明文
    const rawRow = testDb.prepare("SELECT cookie_enc FROM hongguo_accounts WHERE user_id = ?").get(loginA.user.id);
    ok(rawRow && !String(rawRow.cookie_enc).includes("aaa_secret_cookie"), "SQLite 中红果 Cookie 为密文存储");

    // 用户 B 独立扫码建号，与用户 A 彻底隔离
    const loginB = store.bindOrLoginHongguo({ hgUid: "100002", nickname: "测试乙", cookie: "sessionid=bbb_secret_cookie" });
    eq(loginB.created, true, "新红果用户 B 首次扫码自动建号");
    ok(loginB.user.id !== loginA.user.id, "多用户 user_id 彼此独立");
    eq(store.getHongguoCookie(loginB.user.id), "sessionid=bbb_secret_cookie", "用户 B 独立解密出自己的 Cookie");
    eq(store.getHongguoCookie(loginA.user.id), "sessionid=aaa_secret_cookie", "用户 A Cookie 不受用户 B 影响");

    // 用户 A 再次扫码复用原账号并更新 Cookie
    const loginA2 = store.bindOrLoginHongguo({ hgUid: "100001", nickname: "测试甲改名", cookie: "sessionid=aaa_v2" });
    eq(loginA2.created, false, "老红果用户再次扫码不重复建号");
    eq(loginA2.user.id, loginA.user.id, "老红果用户再次扫码复用同一 user_id");
    eq(store.getHongguoCookie(loginA.user.id), "sessionid=aaa_v2", "老红果用户 Cookie 已刷新");

    // 不允许把用户 A 的红果号强绑到用户 B
    let conflictErr = null;
    try {
      store.bindOrLoginHongguo({ hgUid: "100001", nickname: "测试甲", cookie: "sessionid=x", currentUserId: loginB.user.id });
    } catch (e) { conflictErr = e; }
    eq(conflictErr && conflictErr.code, "USER_EXISTS", "禁止将已绑定的红果号串绑给其他站内用户");

    // 解绑后清除 Cookie 但保留站内用户
    store.unbindHongguo(loginB.user.id);
    eq(store.getHongguoCookie(loginB.user.id), "", "解绑后官方 Cookie 已清除");
    ok(Boolean(store.auth(loginB.token)), "解绑红果不影响原站内会话");

    // 官方签名请求 + 官方收藏/历史解析
    const signed = signedAccountRequest("/reading/bookapi/bookshelf/video/info/v1/", {}, {
      device_id: "7000000000000000",
      iid: "8000000000000000",
      cdid: "123e4567-e89b-42d3-a456-426614174000",
    });
    ok(signed.url.startsWith("https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/bookshelf/video/info/v1/?"), "官方账号接口签名 URL 正确");
    ok(signed.headers["x-medusa"].length > 80 && signed.headers["x-gorgon"].startsWith("8404"), "官方账号接口签名头完整");

    const parsedFavs = parseOfficialFavorites({
      code: 0,
      data: {
        video_shelf_info: [
          { series_id: "7710503618658454553", series_title: "测试短剧", collect_time: 1762600000, video_data: { episode_cnt: 78 } },
        ],
      },
    });
    eq(parsedFavs.length, 1, "官方书架收藏解析成功");
    eq(parsedFavs[0].remarks, "全78集", "官方书架集数解析正确");

    const parsedHist = parseOfficialHistory({
      code: 0,
      data: {
        data_list: [
          { book_id_str: "7710503618658454553", series_title: "测试短剧", vid_index: 16, current_play_position: 45000, duration: 120000, read_timestamp_ms: 1762600000000 },
        ],
      },
    });
    eq(parsedHist.length, 1, "官方 App 历史解析成功");
    eq(parsedHist[0].epIdx, 15, "官方 App 历史 1-based 集号正确转为 0-based epIdx");
    eq(parsedHist[0].pos, 45, "官方 App 历史毫秒进度正确转为秒");

    // 90 天 HttpOnly Cookie 持久登录态 + 访问口令免重输（抵御 Safari ITP 7 天清 localStorage）
    const { createServer } = await import("./http.mjs");
    const cookieSrv = createServer({
      provider: {},
      sources: { activeId: "hongguo", list: () => ({ sources: [{ id: "hongguo", name: "红果", type: "builtin" }] }), get: () => ({ id: "hongguo" }) },
      catalog: {},
      users: store,
      webDir: path.join(HERE, "..", "web"),
      token: "site_secret_tok",
      version: "test",
      directPlay: true,
    });
    await new Promise((resolve) => cookieSrv.listen(0, "127.0.0.1", resolve));
    const cPort = cookieSrv.address().port;
    try {
      const h0 = await fetch(`http://127.0.0.1:${cPort}/health`).then((r) => r.json());
      eq(h0.tokenRequired, true, "/health 报告 tokenRequired=true");
      eq(h0.tokenValid, false, "无 Cookie/Header 时 /health tokenValid=false");
      eq(h0.hasSessionCookie, false, "无 Cookie 时 /health hasSessionCookie=false");

      // 带 Authorization 注册：应同时下发 90 天 HttpOnly hg_site_token 与 hg_user_sid Cookie
      const regRes = await fetch(`http://127.0.0.1:${cPort}/api/auth/register`, {
        method: "POST",
        headers: { Authorization: "Bearer site_secret_tok", "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
        body: JSON.stringify({ username: "cookie_tester", password: "password123" }),
      });
      eq(regRes.status, 200, "注册接口返回 200");
      const setCookies = regRes.headers.getSetCookie ? regRes.headers.getSetCookie() : [];
      const siteCk = setCookies.find((c) => c.startsWith("hg_site_token="));
      const userCk = setCookies.find((c) => c.startsWith("hg_user_sid="));
      ok(Boolean(siteCk) && siteCk.includes("HttpOnly") && siteCk.includes("Secure") && siteCk.includes("Max-Age=7776000"), "下发 90 天 HttpOnly Secure 访问口令 Cookie");
      ok(Boolean(userCk) && userCk.includes("HttpOnly") && userCk.includes("Secure") && userCk.includes("Max-Age=7776000"), "下发 90 天 HttpOnly Secure 登录态 Cookie");

      // 模拟 Safari 清空 localStorage：不带 Authorization 与 X-Auth-Token，仅凭 Cookie 访问 /health 与 /api/auth/me
      const cookieHdr = [siteCk.split(";")[0], userCk.split(";")[0]].join("; ");
      const h1 = await fetch(`http://127.0.0.1:${cPort}/health`, { headers: { Cookie: cookieHdr } }).then((r) => r.json());
      eq(h1.tokenValid, true, "仅凭 HttpOnly Cookie 访问 /health 返回 tokenValid=true");
      eq(h1.hasSessionCookie, true, "仅凭 HttpOnly Cookie 访问 /health 返回 hasSessionCookie=true");

      const meRes = await fetch(`http://127.0.0.1:${cPort}/api/auth/me`, { headers: { Cookie: cookieHdr } });
      eq(meRes.status, 200, "仅凭 HttpOnly Cookie 访问 /api/auth/me 成功恢复登录态");
      const meData = await meRes.json();
      eq(meData.user.username, "cookie_tester", "Cookie 自动恢复的用户名一致");

      // 退出登录应清除 hg_user_sid Cookie 并销毁数据库会话
      const outRes = await fetch(`http://127.0.0.1:${cPort}/api/auth/logout`, { method: "POST", headers: { Cookie: cookieHdr } });
      eq(outRes.status, 200, "Cookie 退出登录返回 200");
      const outCookies = outRes.headers.getSetCookie ? outRes.headers.getSetCookie() : [];
      ok(outCookies.some((c) => c.startsWith("hg_user_sid=") && c.includes("Max-Age=0")), "退出登录清除 hg_user_sid Cookie");
      const meAfter = await fetch(`http://127.0.0.1:${cPort}/api/auth/me`, { headers: { Cookie: cookieHdr } });
      eq(meAfter.status, 401, "退出登录后旧 Cookie 无法再通过认证");
    } finally {
      await new Promise((resolve) => cookieSrv.close(resolve));
    }

    // 强制登录后观看（REQUIRE_LOGIN=1，无站点 TOKEN）
    const loginGateSrv = createServer({
      provider: {},
      sources: { activeId: "hongguo", list: () => ({ sources: [{ id: "hongguo", name: "红果", type: "builtin" }] }), get: () => ({ id: "hongguo" }) },
      catalog: { async home() { return { classes: [], items: [{ id: "1", title: "剧" }], hasMore: false }; } },
      users: store,
      webDir: path.join(HERE, "..", "web"),
      token: "",
      requireLogin: true,
      version: "test",
      directPlay: true,
    });
    await new Promise((resolve) => loginGateSrv.listen(0, "127.0.0.1", resolve));
    const lgPort = loginGateSrv.address().port;
    try {
      const gh0 = await fetch(`http://127.0.0.1:${lgPort}/health`).then((r) => r.json());
      eq(gh0.tokenRequired, false, "REQUIRE_LOGIN 模式下无需站点 TOKEN");
      eq(gh0.loginRequired, true, "/health 暴露 loginRequired=true");
      eq(gh0.loggedIn, false, "未登录时 /health loggedIn=false");

      const blockedHome = await fetch(`http://127.0.0.1:${lgPort}/api/home`);
      eq(blockedHome.status, 401, "REQUIRE_LOGIN 未登录访问 /api/home 返回 401");
      const blockedSources = await fetch(`http://127.0.0.1:${lgPort}/api/sources`);
      eq(blockedSources.status, 401, "REQUIRE_LOGIN 未登录访问 /api/sources 返回 401");

      // 凭有效用户登录后放行内容接口
      const loginRes = await fetch(`http://127.0.0.1:${lgPort}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "cookie_tester", password: "password123" }),
      });
      eq(loginRes.status, 200, "REQUIRE_LOGIN 允许未登录用户调用 /api/auth/login");
      const ck = (loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : []).find((c) => c.startsWith("hg_user_sid="));
      ok(Boolean(ck), "REQUIRE_LOGIN 登录成功下发 hg_user_sid Cookie");
      const sid = ck.split(";")[0];

      const gh1 = await fetch(`http://127.0.0.1:${lgPort}/health`, { headers: { Cookie: sid } }).then((r) => r.json());
      eq(gh1.loggedIn, true, "携带有效登录 Cookie 时 /health loggedIn=true");
      const okHome = await fetch(`http://127.0.0.1:${lgPort}/api/home`, { headers: { Cookie: sid } });
      eq(okHome.status, 200, "登录后凭 Cookie 正常访问 /api/home");

      const renRes = await fetch(`http://127.0.0.1:${lgPort}/api/auth/profile`, {
        method: "PUT",
        headers: { Cookie: sid, "Content-Type": "application/json" },
        body: JSON.stringify({ username: "咸蛋erizo" }),
      });
      eq(renRes.status, 200, "PUT /api/auth/profile 修改用户名返回 200");
      const renData = await renRes.json();
      eq(renData.user.username, "咸蛋erizo", "修改后的用户名正确返回");

      const longNick = store.bindOrLoginHongguo({ hgUid: "1347354337486999", nickname: "用户6912655563611", cookie: "sessionid=abc123" });
      eq(longNick.user.username, "用户6912655563611", "15 位红果默认昵称不再被截断为 14 位");
    } finally {
      await new Promise((resolve) => loginGateSrv.close(resolve));
    }
  } finally {
    try { testDb.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ------------------------------------------------ 多维分类筛选 & 官方弹幕

section("多维分类筛选（filter-catalog）与官方弹幕（danmaku）");

{
  const { signedMetadataRequest } = require("./sign/account.cjs");
  const sm = signedMetadataRequest("/reading/distribution/category/landpage/v/", {}, { req_scene: "default" });
  ok(sm.url.startsWith("https://api5-normal-sinfonlineb.fqnovel.com/reading/distribution/category/landpage/v/?"), "signedMetadataRequest 生成正确域名与路径");
  ok(Boolean(sm.headers["x-gorgon"]) && Boolean(sm.headers["x-medusa"]) && Boolean(sm.headers["x-ss-stub"]), "signedMetadataRequest 附带 Gorgon/Medusa/X-SS-Stub 签名头");

  const norm = normalizeFilterParams({ genre: "comic_series", theme: "1105", sort: "bad value!", status: "2" });
  eq(norm.genre, "comic_series", "normalizeFilterParams 保留合法 genre");
  eq(norm.theme, "1105", "normalizeFilterParams 保留合法 theme");
  eq(norm.sort, "", "normalizeFilterParams 拦截非法字符");
  eq(norm.status, "2", "normalizeFilterParams 保留合法 status");

  const rows = parseSelectorRows([
    { type: "genre", items: [{ selector_item_id: "short_play", show_name: "真人剧" }, { selector_item_id: "comic_series", show_name: "漫剧" }] },
    { type: "category_dim_theme", items: [{ selector_item_id: "1105", show_name: "都市" }] },
    { type: "unknown_dim", items: [{ selector_item_id: "x", show_name: "忽略" }] },
  ], norm);
  eq(rows.length, 2, "parseSelectorRows 过滤未知维度并保留已知维度");
  eq(rows[0].allLabel, "全部体裁", "genre 映射为「全部体裁」");
  eq(rows[0].selected, "comic_series", "genre 正确标记当前选中项");
  eq(rows[1].allLabel, "全部主题", "category_dim_theme 映射为「全部主题」");
  eq(rows[1].items[0].selected, true, "theme 子项正确标记 selected");

  const cards = parseFilterCards([
    {
      series_id: "7710503618658454553",
      title: "出租车诡事",
      cover: "https://p3-reading-sign.fqnovelpic.com/novel-pic/abc123~tplv-noop.heic?x=1",
      episode_cnt: 60,
      tag_info: { text: "爆剧" },
      sub_title_list: [
        { content: "1635万", data_type: 27 },
        { content: "惊悚", data_type: 3 },
      ],
    },
  ]);
  eq(cards.length, 1, "parseFilterCards 解析剧集卡片");
  eq(cards[0].heat, "1635万", "parseFilterCards 提取火焰热度（data_type=27）");
  eq(cards[0].genreTag, "惊悚", "parseFilterCards 提取题材副标（data_type=3）");
  eq(cards[0].badge, "爆剧", "parseFilterCards 提取爆剧/首发角标");
  eq(cards[0].cover, "https://p3-novel.byteimg.com/novel-pic/abc123~tplv-shrink:640:0.image", "parseFilterCards 将 .heic 封面转为通用 .image");

  const dmSign = require("./sign/danmaku-sign.cjs");
  const q = dmSign.buildQuery({ stampMs: 1760000000000, deviceId: dmSign.newDeviceId(), installId: dmSign.newDeviceId() });
  const dmHdrs = dmSign.signCommentHeaders({
    rawQuery: q,
    bodyBytes: Buffer.from('{"a":1}', "utf8"),
    stamp: 1760000000,
    nonce: crypto.randomBytes(dmSign.NONCE_BYTES),
  });
  ok(/^8404/.test(dmHdrs["X-Gorgon"] || ""), "danmaku-sign 生成有效 X-Gorgon 签名");
  ok(Boolean(dmHdrs["X-Argus"]) && Boolean(dmHdrs["X-Ladon"]), "danmaku-sign 生成 X-Argus 与 X-Ladon 签名");

  const parsedDm = parseDanmakuPage({
    data: {
      extra: { next_query_danmaku_list_time: "18500" },
      common_list_info: { has_more: true, cursor: '{"end_offset_time":21000}' },
      data_list: [
        {
          comment: {
            common: { group_id: "7710505458045291545", status: 1, content: { text: "太好看了[爱慕]", color: "#FFAA00" } },
            expand: { offset_time: 1234 },
          },
        },
        {
          comment: {
            common: { group_id: "7710505458045291545", status: 0, content: { text: "已屏蔽弹幕" } },
            expand: { offset_time: 2000 },
          },
        },
        {
          comment: {
            common: { group_id: "9999999999999999999", status: 1, content: { text: "其他集弹幕" } },
            expand: { offset_time: 3000 },
          },
        },
      ],
    },
  }, "7710505458045291545");
  eq(parsedDm.items.length, 1, "parseDanmakuPage 仅保留当前 vid 且 status=1 的弹幕");
  eq(parsedDm.items[0].text, "太好看了[爱慕]", "parseDanmakuPage 保留弹幕正文");
  eq(parsedDm.items[0].color, "#FFAA00", "parseDanmakuPage 归一颜色");
  eq(parsedDm.items[0].timeRaw, 1234, "parseDanmakuPage 解析毫秒偏移时间");
  eq(parsedDm.nextMs, 21000, "parseDanmakuPage 取较大游标作为下窗起点");

  // 客户端 GPU 画质增强模块（web/video-enhance.js）离线单测
  const vm = await import("node:vm");
  const enhCode = fs.readFileSync(path.join(HERE, "..", "web", "video-enhance.js"), "utf8");
  const enhCtx = { window: {}, globalThis: {} };
  enhCtx.window = enhCtx;
  enhCtx.globalThis = enhCtx;
  vm.runInNewContext(enhCode, enhCtx);
  const HE = enhCtx.HongguoEnhance;
  ok(Boolean(HE) && Array.isArray(HE.MODES) && HE.MODES.length === 4, "HongguoEnhance 暴露 4 种画质增强模式");
  eq(HE.normalizeSettings({ mode: "cas", strength: 120 }).strength, 100, "画质增强强度上限钳位至 100");
  eq(HE.normalizeSettings({ mode: "invalid", strength: -5 }).mode, "original", "非法画质增强模式回落原画");
  const k60 = HE.sharpenKernel(60);
  eq(k60.length, 9, "锐化卷积核为 3×3 矩阵");
  ok(Math.abs(k60.reduce((a, b) => a + b, 0) - 1) < 1e-9, "锐化卷积核权重和恒等于 1（不改变整体亮度）");
}

// ------------------------------------------------------------------- openhongguo 适配器
section("openhongguo 全集分集与高清取址适配器");
{
  const os = await import("node:os");
  const { createOpenhongguo } = await import("./openhongguo.mjs");
  const sid = "7711684139572792344";
  const ep1 = "7711686207461149758";
  const ep4 = "7711686261349551128";
  let resetCalls = 0;
  let detailCalls = 0;
  let playCalls = 0;
  const mockClient = {
    async resetDevice() {
      resetCalls += 1;
    },
    async getSeriesBatch([id]) {
      detailCalls += 1;
      if (detailCalls === 1) throw Object.assign(new Error("rejected"), { code: "DEVICE_REJECTED" });
      if (id === "7711684139572792399") {
        return [{
          series: { id, title: "预览测试", episode_count: 80, cover_url: "https://example.com/a.jpg" },
          episodes: [{ id: ep1, series_id: id, number: 1, title: "第1集" }],
        }];
      }
      return [{
        series: { id, title: "测试短剧", description: "简介", episode_count: 2, cover_url: "https://example.com/a.heic" },
        episodes: [
          { id: ep4, series_id: id, number: 2, title: "第2集", cover_url: "https://example.com/2.jpg" },
          { id: ep1, series_id: id, number: 1, title: "第1集", cover_url: "https://example.com/1.jpg" },
        ],
      }];
    },
    async resolvePlayback(vid) {
      playCalls += 1;
      if (vid === "7711686261349551999") {
        throw Object.assign(new Error("limited"), { code: "ANONYMOUS_LIMITED", retryAfterMs: 30000 });
      }
      return {
        playback: {
          expires_at: 1800000000,
          duration_seconds: 95,
          protected: true,
          streams: [
            { definition: "1080p", codec: "bytevc1", width: 1080, height: 1920, bitrate: 1500000, size: 12000000, url: "https://cdn.example/1080.mp4", backup_url: "https://cdn2.example/1080.mp4", protected: true },
            { definition: "720p", codec: "bytevc1", width: 720, height: 1280, bitrate: 900000, size: 7000000, url: "https://cdn.example/720.m3u8", hls: true, protected: true },
          ],
        },
        contentKey: { key: "0123456789abcdef0123456789abcdef" },
      };
    },
  };
  const oh = createOpenhongguo({
    enabled: true,
    profilePath: path.join(os.tmpdir(), "hg-selftest-openhongguo-" + process.pid + ".json"),
    loadSdk: async () => ({ createClient: async () => mockClient }),
  });
  const det = await oh.detail(sid);
  eq(resetCalls, 1, "openhongguo.detail 在 DEVICE_REJECTED 时重置设备重试一次");
  eq(det.episodes.length, 2, "openhongguo.detail 返回完整分集");
  eq(det.episodes[0].id, ep1, "openhongguo.detail 按集号升序排列");
  eq(det.cover, "https://example.com/1.jpg", "openhongguo.detail 对 .heic 封面自动回退首集封面");

  let partialRejected = false;
  try { await oh.detail("7711684139572792399"); } catch (e) { partialRejected = /不完整/.test(e.message); }
  ok(partialRejected, "openhongguo.detail 拒绝不完整的预览分集列表");

  const model = await oh.resolveModel(ep4);
  eq(model.video_list.length, 1, "openhongguo.resolveModel 过滤 hls/dash 只保留 MP4 直链");
  eq(model.video_list[0]._contentKeyHex, "0123456789abcdef0123456789abcdef", "openhongguo.resolveModel 携带 32 位 hex 内容密钥");
  eq(model.video_list[0].video_meta.definition, "1080p", "openhongguo.resolveModel 保留清晰度标签");

  let limitedErr = false;
  try { await oh.resolveModel("7711686261349551999"); } catch (e) { limitedErr = e.code === "ANONYMOUS_LIMITED"; }
  ok(limitedErr && !oh.available, "openhongguo 在 ANONYMOUS_LIMITED 后进入冷却");
  eq(playCalls, 2, "openhongguo 冷却期内不再重复请求");
}

// ------------------------------------------------------------------- 汇总

console.log("");
if (failures.length) {
  console.log("FAIL selftest: " + passed + " passed, " + failures.length + " failed");
  for (const item of failures) console.log("  - " + item);
  process.exit(1);
}
console.log("PASS selftest: " + passed + " assertions");
