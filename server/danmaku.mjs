// 红果官方实时时间轴弹幕抓取服务（移植自 hongguo-drama/src/native/danmaku.js）
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import axios from "axios";

const require = createRequire(import.meta.url);
const sign = require("./sign/danmaku-sign.cjs");

const BASE_URL = "https://api5-normal-sinfonlineb.fqnovel.com";
const COMMENT_PATH = (vid) => `/novel/commentapi/comment/list/${encodeURIComponent(vid)}/v1/`;
const USER_AGENT =
  "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; " +
  "Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";

const MAX_TEXT_LEN = 200;
const MAX_TIME_SECONDS = 604800;
const PAGE_COUNT = 90;
const MAX_PAGES = 16;
const MAX_ITEMS = 1200;
const REQUEST_TIMEOUT = 12000;
const EFFECTIVE_DURATION_MS = 3600000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_EMPTY_PAGES = 2;
const PAGE_GAP_MS = 100;
const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
const CACHE_TTL_OK = 5 * 60 * 1000;
const CACHE_TTL_FAIL = 15 * 1000;
const CACHE_MAX = 64;

const asText = (v) => (v === null || v === undefined ? "" : typeof v === "boolean" ? (v ? "1" : "0") : String(v));

function normalizeColor(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return `#${(value & 0xffffff).toString(16).toUpperCase().padStart(6, "0")}`;
  }
  if (typeof value === "string") {
    const t = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(t)) return t.toUpperCase();
    if (/^#[0-9a-f]{3}$/i.test(t)) return "#" + [...t.slice(1)].map((c) => c + c).join("").toUpperCase();
    if (/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(t)) {
      const n = Number(t);
      if (Number.isFinite(n) && n >= 0) return `#${(n & 0xffffff).toString(16).toUpperCase().padStart(6, "0")}`;
    }
  }
  return "#FFFFFF";
}

function normalizeMode(...holders) {
  for (const h of holders) {
    if (!h || typeof h !== "object") continue;
    for (const k of ["mode", "danmaku_type", "position", "fix_type", "danmaku_position"]) {
      if (h[k] === null || h[k] === undefined) continue;
      const tok = asText(h[k]).trim().toLowerCase();
      if (["top", "2", "fix_top", "顶部"].includes(tok)) return "top";
      if (["bottom", "3", "fix_bottom", "底部"].includes(tok)) return "bottom";
    }
  }
  return "scroll";
}

function cleanControl(text) {
  let out = "";
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    out += code < 0x20 || code === 0x7f || ch === "\u2028" || ch === "\u2029" ? " " : ch;
  }
  return out.trim();
}

function toSeconds(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const sec = n / 1000;
  return sec >= 0 && sec <= MAX_TIME_SECONDS ? sec : null;
}

export function parseDanmakuPage(payload, vid) {
  const empty = { items: [], nextMs: null, hasMore: null };
  const data = payload && typeof payload === "object" ? payload.data : null;
  if (!data || typeof data !== "object") return empty;
  const rows = Array.isArray(data.data_list) ? data.data_list : [];

  let nextMs = null;
  let hasMore = null;
  if (data.extra && typeof data.extra === "object") {
    const raw = asText(data.extra.next_query_danmaku_list_time).trim();
    if (raw) {
      const p = Number.parseInt(raw, 10);
      if (Number.isFinite(p)) nextMs = p;
    }
  }
  const info = data.common_list_info;
  if (info && typeof info === "object") {
    const flag = info.has_more;
    if (typeof flag === "boolean") hasMore = flag;
    else if (typeof flag === "string") hasMore = ["1", "true", "yes"].includes(flag.trim().toLowerCase());
    else if (asText(flag)) hasMore = !["0", "false", "no"].includes(asText(flag));
    let cursor = info.cursor;
    if (typeof cursor === "string" && cursor.trim().startsWith("{")) {
      try { cursor = JSON.parse(cursor); } catch { cursor = null; }
    }
    if (cursor && typeof cursor === "object") {
      for (const k of ["end_offset_time", "next_offset_time", "offset"]) {
        const cand = Number.parseInt(cursor[k], 10);
        if (Number.isFinite(cand)) {
          if (nextMs === null || cand > nextMs) nextMs = cand;
          break;
        }
      }
    }
  }
  if (hasMore === false) nextMs = null;

  const items = [];
  for (const raw of rows) {
    const comment = raw && raw.comment && typeof raw.comment === "object" ? raw.comment : null;
    if (!comment) continue;
    const common = comment.common && typeof comment.common === "object" ? comment.common : {};
    const groupId = asText(common.group_id);
    if (groupId && groupId !== vid) continue;
    if (asText(common.status) !== "1") continue;
    const content = common.content;
    const text = asText(content && typeof content === "object" ? content.text : null);
    const expand = comment.expand && typeof comment.expand === "object" ? comment.expand : {};
    let timeRaw = expand.offset_time;
    if (timeRaw === null || timeRaw === undefined) timeRaw = comment.offset_time;
    let colorRaw;
    for (const holder of [content, common, expand, comment]) {
      if (!holder || typeof holder !== "object") continue;
      for (const k of ["color", "font_color", "text_color", "col"]) {
        if (holder[k] !== null && holder[k] !== undefined) { colorRaw = holder[k]; break; }
      }
      if (colorRaw !== undefined) break;
    }
    items.push({ text, timeRaw, color: normalizeColor(colorRaw), mode: normalizeMode(raw, comment) });
  }
  if (nextMs !== null && nextMs <= 0) nextMs = null;
  return { items, nextMs, hasMore };
}

function buildBody(vid, bookId, start, duration) {
  return {
    comment_source: 601,
    server_channel: 1000,
    group_id: vid,
    group_type: 30,
    comment_type: 20,
    sort: 1,
    count: PAGE_COUNT,
    cursor: "",
    aid: 8662,
    compliance_status: 0,
    business_param: {
      book_id: bookId,
      start_offset_time: start,
      playlet_item_duration: duration,
      need_danmaku_guide_type: [1, 3, 4, 2],
    },
  };
}

export function createDanmakuService({ dataDir = "", httpClient = axios } = {}) {
  const cache = new Map();
  const pending = new Map();
  const idFile = dataDir ? path.join(dataDir, "danmaku-device.json") : "";
  let identity = null;

  function getIdentity() {
    if (identity) return identity;
    const fresh = () => ({ deviceId: sign.newDeviceId(), installId: sign.newDeviceId() });
    if (!idFile) return (identity = fresh());
    try {
      const saved = JSON.parse(fs.readFileSync(idFile, "utf8"));
      if (/^\d{19}$/.test(saved.deviceId) && /^\d{19}$/.test(saved.installId)) {
        identity = { deviceId: saved.deviceId, installId: saved.installId };
        return identity;
      }
    } catch {}
    identity = fresh();
    try {
      fs.mkdirSync(path.dirname(idFile), { recursive: true });
      fs.writeFileSync(idFile, JSON.stringify(identity), { mode: 0o600 });
    } catch {}
    return identity;
  }

  async function requestWindow(vid, bookId, start, duration) {
    const stampMs = Date.now();
    const stamp = Math.floor(stampMs / 1000);
    const nonce = crypto.randomBytes(sign.NONCE_BYTES);
    const { deviceId, installId } = getIdentity();
    const rawQuery = sign.buildQuery({ stampMs, deviceId, installId });
    const url = `${BASE_URL}${COMMENT_PATH(vid)}?${rawQuery}`;
    const headers = {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
      "X-XS-From-Web": "0",
      "Sdk-Version": "2",
      "Content-Type": "application/json; charset=utf-8",
      "Comment-Source": "601",
      "Server-Channel": "1000",
      ...sign.signCommentHeaders({ rawQuery, stamp, nonce }),
    };
    const res = await httpClient({
      url,
      method: "POST",
      headers,
      data: JSON.stringify(buildBody(vid, bookId, start, duration)),
      timeout: REQUEST_TIMEOUT,
      maxRedirects: 0,
      responseType: "text",
      transformResponse: [(d) => d],
      maxContentLength: MAX_RESPONSE_BYTES,
      validateStatus: () => true,
    });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const payload = JSON.parse(String(res.data || ""));
    if ((payload?.code !== 0 && payload?.code !== "0") || !Array.isArray(payload?.data?.data_list)) {
      throw new Error("弹幕响应无效");
    }
    return payload;
  }

  return {
    async fetchDanmaku({ seriesId, vid, limit = MAX_ITEMS, fresh = false } = {}) {
      const sid = String(seriesId || "").trim();
      const eid = String(vid || "").trim();
      const cap = Math.max(1, Math.min(MAX_ITEMS, Math.floor(Number(limit) || MAX_ITEMS)));
      if (!/^\d{6,30}$/.test(sid) || !/^\d{6,30}$/.test(eid)) {
        return { success: false, source: "official", items: [], total: 0, notice: "仅红果剧集支持官方弹幕" };
      }
      const key = `${sid}:${eid}`;
      const hit = cache.get(key);
      if (hit && hit.expires > Date.now() && !fresh) {
        const sliced = hit.items.slice(0, cap);
        return { ...hit.result, items: sliced, total: sliced.length };
      }
      if (!fresh && pending.has(key)) {
        const shared = await pending.get(key);
        const sliced = shared.items.slice(0, cap);
        return { ...shared.result, items: sliced, total: sliced.length };
      }

      const task = (async () => {
        const collected = [];
        const seen = new Set();
        let start = 0;
        let duration = EFFECTIVE_DURATION_MS;
        let emptyPages = 0;
        let failure = "";

        for (let page = 0; page < MAX_PAGES; page += 1) {
          if (page > 0) await new Promise((r) => setTimeout(r, PAGE_GAP_MS));
          let payload;
          try {
            payload = await requestWindow(eid, sid, start, duration);
          } catch {
            failure = collected.length ? "" : "官方弹幕暂不可用，请稍后重试";
            break;
          }
          const { items: pageItems, nextMs, hasMore } = parseDanmakuPage(payload, eid);
          if (pageItems.length) emptyPages = 0;
          else emptyPages += 1;
          for (const item of pageItems) {
            const sec = toSeconds(item.timeRaw);
            if (sec === null) continue;
            const text = cleanControl(item.text);
            if (!text || text.length > MAX_TEXT_LEN) continue;
            const dedupe = `${sec.toFixed(2)}|${text}`;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            collected.push({ time: Number(sec.toFixed(2)), text, color: item.color, mode: item.mode });
            if (collected.length >= MAX_ITEMS) break;
          }
          if (collected.length >= MAX_ITEMS || nextMs === null || nextMs <= start || nextMs > MAX_TIME_SECONDS * 1000 || emptyPages >= MAX_EMPTY_PAGES || hasMore === false) {
            break;
          }
          start = nextMs;
          duration = Math.min(Math.max(duration, start + EFFECTIVE_DURATION_MS), MAX_DURATION_MS);
        }

        collected.sort((a, b) => a.time - b.time);
        const result = {
          success: !failure,
          source: "official",
          seriesId: sid,
          vid: eid,
          total: collected.length,
          notice: failure || (!collected.length ? "本集暂无弹幕" : ""),
        };
        cache.set(key, { expires: Date.now() + (failure ? CACHE_TTL_FAIL : CACHE_TTL_OK), items: collected, result });
        while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        return { result, items: collected };
      })();

      pending.set(key, task);
      try {
        const { result, items } = await task;
        const sliced = items.slice(0, cap);
        return { ...result, items: sliced, total: sliced.length };
      } finally {
        if (pending.get(key) === task) pending.delete(key);
      }
    },
    clearCache() {
      cache.clear();
    },
  };
}
