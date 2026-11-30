// 多用户红果官方二维码扫码登录 + 官方书架收藏 / App 观看历史同步服务
//
// 特点：
// - 支持无限多用户并发扫码（按 loginId 独立会话 Map，互不冲突）
// - Cookie 仅在服务端以 AES-256-GCM 加密后按 user_id 存入 SQLite，绝不下发给前端
// - 仅用于拉取官方书架收藏与 App 观看记录，播放仍走客户端流式直连 + 匿名 SDK
import crypto from "node:crypto";
import { createRequire } from "node:module";
import axios from "axios";
import { fail } from "./errors.mjs";

const require = createRequire(import.meta.url);
const { signedAccountRequest, preserveLargeJsonIntegers } = require("./sign/account.cjs");

const WEB_BASE = "https://hongguoduanju.com";
const WEB_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const WEB_QUERY = {
  aid: "513755",
  passport_jssdk_version: "3.4.10",
  passport_jssdk_type: "normal",
  account_sdk_source: "web",
  is_from_ttaccountsdk: "1",
  language: "zh",
};
const MAX_QR_SESSIONS = 100;

function cleanText(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, " ").trim();
}

function cleanCover(value) {
  const text = String(value || "").trim();
  const url = text.startsWith("//") ? "https:" + text : text;
  if (!/^https?:\/\//i.test(url)) return "";
  try {
    const parsed = new URL(url);
    if (/\.heic$/i.test(parsed.pathname) && /-reading-sign\.fqnovelpic\.com$/i.test(parsed.hostname)) {
      const source = parsed.pathname.split("~tplv-", 1)[0];
      return `https://p3-novel.byteimg.com${source}~tplv-shrink:320:0.webp`;
    }
    return /\.heic$/i.test(parsed.pathname) ? "" : url;
  } catch {
    return "";
  }
}

function safeErr(error, fallback = "红果官方接口操作失败") {
  return String((error && error.message) || fallback)
    .replace(/https?:\/\/\S+/gi, "[地址]")
    .replace(/(?:sessionid_ss|sessionid|sid_tt|sid_guard|uid_tt_ss|uid_tt|odin_tt|passport_csrf_token)=[^;\s]+/gi, "$1=[已隐藏]")
    .replace(/(?:cookie|authorization)\s*:\s*[^\r\n]+/gi, "[已隐藏]")
    .slice(0, 180);
}

class CookieJar {
  constructor(header = "") {
    this.values = new Map();
    for (const pair of String(header).split(";")) {
      const at = pair.indexOf("=");
      if (at > 0) this.values.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  }
  absorb(headers) {
    const raw = headers && headers["set-cookie"];
    const lines = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const line of lines) {
      const pair = String(line).split(";", 1)[0];
      const at = pair.indexOf("=");
      if (at <= 0) continue;
      this.values.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  }
  header() {
    return [...this.values].filter(([k, v]) => k && v).map(([k, v]) => `${k}=${v}`).join("; ");
  }
  hasSession() {
    return this.values.has("sessionid") || this.values.has("sessionid_ss");
  }
}

function responseData(payload) {
  if (!payload || typeof payload !== "object") throw fail("UPSTREAM_ERROR", "红果账号接口返回格式异常");
  if (payload.message && String(payload.message).trim().toLowerCase() !== "success") {
    const desc = cleanText((payload.data && payload.data.description) || payload.message);
    if (/登录|过期|cookie|session|token/i.test(desc)) throw fail("HG_AUTH_EXPIRED", "红果官方登录态已过期，请重新扫码");
    throw fail("UPSTREAM_ERROR", desc || "红果官方账号操作未完成");
  }
  if (payload.code !== undefined && Number(payload.code) !== 0) {
    const msg = cleanText(payload.message || payload.msg);
    if (Number(payload.code) === 401 || Number(payload.code) === 10004 || /登录|过期|未登录/i.test(msg)) {
      throw fail("HG_AUTH_EXPIRED", "红果官方登录态已过期，请重新扫码");
    }
    throw fail("UPSTREAM_ERROR", msg || `红果账号接口错误（${payload.code}）`);
  }
  if (!payload.data || typeof payload.data !== "object") throw fail("UPSTREAM_ERROR", "红果账号接口返回内容为空");
  return payload.data;
}

export function parseOfficialFavorites(payload) {
  const data = responseData(payload);
  if (!Object.prototype.hasOwnProperty.call(data, "video_shelf_info")) {
    throw fail("UPSTREAM_ERROR", "官方收藏数据格式已变化");
  }
  const rows = data.video_shelf_info == null ? [] : data.video_shelf_info;
  if (!Array.isArray(rows)) throw fail("UPSTREAM_ERROR", "官方收藏数据格式已变化");
  const pick = (src, keys) => {
    for (const k of keys) {
      const v = src && src[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
    return "";
  };
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const video = row && row.video_data && typeof row.video_data === "object" ? row.video_data : row;
    const id = pick(video, ["series_id"]) || pick(row, ["series_id", "book_id"]);
    const title = pick(row, ["series_title"]) || pick(video, ["title"]) || pick(row, ["book_name"]);
    if (!/^\d{1,30}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const cover = cleanCover(pick(row, ["series_cover_url"]) || pick(video, ["cover", "cover_url", "thumb_url"]) || pick(row, ["thumb_url"]));
    const total = Number((video && (video.episode_cnt ?? video.episode_count)) ?? (row && row.episode_cnt) ?? 0);
    const stamp = Number((row && row.collect_time) || 0);
    out.push({
      source: "hongguo",
      id,
      title,
      cover,
      remarks: Number.isFinite(total) && total > 0 ? `全${Math.floor(total)}集` : "",
      at: stamp > 0 && stamp < 10_000_000_000 ? stamp * 1000 : stamp,
      official: true,
    });
  }
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
}

export function parseOfficialHistory(payload) {
  const data = responseData(payload);
  const rows = data.data_list;
  if (!Array.isArray(rows)) throw fail("UPSTREAM_ERROR", "红果官方观看记录格式已变化");
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!row || row.is_delete) continue;
    const id = String(row.book_id_str || row.book_id || row.series_id || "").trim();
    if (!/^\d{1,30}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const epNum = Number(row.vid_index);
    const epIdx = Number.isSafeInteger(epNum) && epNum > 0 ? epNum - 1 : 0;
    const pos = Math.max(0, Math.floor((Number(row.current_play_position ?? row.current_play_time) || 0) / 1000));
    const dur = Math.max(0, Math.floor((Number(row.duration ?? row.current_total_time) || 0) / 1000));
    const rawTime = Number(row.read_timestamp_ms || row.last_watch_time) || 0;
    const at = rawTime > 0 && rawTime < 10_000_000_000 ? rawTime * 1000 : rawTime;
    out.push({
      source: "hongguo",
      id,
      title: cleanText(row.series_title || row.book_name) || `剧集 ${id}`,
      cover: cleanCover(row.series_cover_url || row.thumb_url || row.cover),
      lineIdx: 0,
      lineName: "红果（客户端直连）",
      epIdx,
      epName: `第 ${epIdx + 1} 集`,
      pos,
      dur,
      at,
      official: true,
    });
  }
  return out.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 50);
}

export function createHongguoAccountService({ users, provider, httpClient = axios } = {}) {
  const qrSessions = new Map();

  function pruneSessions() {
    const now = Date.now();
    for (const [id, sess] of qrSessions) {
      if (now >= sess.expiresAt + 60_000) qrSessions.delete(id);
    }
    while (qrSessions.size > MAX_QR_SESSIONS) {
      qrSessions.delete(qrSessions.keys().next().value);
    }
  }

  async function webRequest(url, headers) {
    const res = await httpClient({
      url,
      method: "GET",
      headers,
      timeout: 12000,
      maxRedirects: 0,
      responseType: "text",
      transformResponse: [(d) => d],
      maxContentLength: 2 * 1024 * 1024,
      validateStatus: () => true,
    });
    return { status: res.status, headers: res.headers || {}, data: res.data || "" };
  }

  async function webJson(pathname, params = {}, jar = new CookieJar()) {
    const url = new URL(pathname, WEB_BASE);
    for (const [k, v] of Object.entries({ ...WEB_QUERY, ...params })) url.searchParams.set(k, v);
    const cookie = jar.header();
    const res = await webRequest(url.href, {
      "User-Agent": WEB_UA,
      Referer: `${WEB_BASE}/`,
      Origin: WEB_BASE,
      Accept: "application/json, text/javascript",
      ...(cookie ? { Cookie: cookie } : {}),
    });
    jar.absorb(res.headers);
    if (res.status !== 200) throw fail("UPSTREAM_ERROR", `红果登录请求失败（HTTP ${res.status}）`);
    let parsed;
    try { parsed = JSON.parse(String(res.data || "")); }
    catch { throw fail("UPSTREAM_ERROR", "红果登录响应格式异常"); }
    return parsed;
  }

  async function finishRedirect(redirectUrl, jar) {
    let url = new URL(redirectUrl, WEB_BASE);
    for (let i = 0; i < 5; i += 1) {
      if (url.protocol !== "https:" || !(url.hostname === "hongguoduanju.com" || url.hostname.endsWith(".hongguoduanju.com"))) {
        throw fail("UPSTREAM_ERROR", "登录确认跳转到了不支持的域名");
      }
      const res = await webRequest(url.href, {
        "User-Agent": WEB_UA,
        Referer: `${WEB_BASE}/`,
        Cookie: jar.header(),
      });
      jar.absorb(res.headers);
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        url = new URL(res.headers.location, url);
        continue;
      }
      if (res.status !== 200) throw fail("UPSTREAM_ERROR", `登录确认失败（HTTP ${res.status}）`);
      return;
    }
    throw fail("UPSTREAM_ERROR", "登录确认跳转次数过多");
  }

  async function verifyPassportCookie(cookie) {
    const payload = await webJson("/passport/account/info/v2/", {}, new CookieJar(cookie));
    const data = responseData(payload);
    const id = String(data.user_id_str || data.user_id || "").trim();
    if (!id || !/^\d{1,30}$/.test(id) || !/[1-9]/.test(id)) {
      throw fail("HG_AUTH_EXPIRED", "登录态未通过红果账号验证，请重新扫码");
    }
    const nickname = cleanText(data.name || data.screen_name || data.username) || "红果用户";
    return { hgUid: id, nickname };
  }

  async function signedRead(userId, apiPath, params = {}) {
    const cookie = users.getHongguoCookie(userId);
    if (!cookie) throw fail("HG_NOT_BOUND", "当前账号尚未绑定红果官方账号，请先扫码绑定");
    const getIdentity = async (rotate) => {
      if (rotate && typeof provider.rotateDeviceIdentity === "function") {
        const rotated = await provider.rotateDeviceIdentity("account-read");
        if (rotated) return rotated;
      }
      if (typeof provider.deviceIdentity === "function") return provider.deviceIdentity();
      throw fail("UPSTREAM_ERROR", "设备身份服务不可用");
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const identity = await getIdentity(attempt === 1);
      const signed = signedAccountRequest(apiPath, params, identity);
      const res = await httpClient({
        url: signed.url,
        method: "GET",
        headers: { ...signed.headers, Cookie: cookie },
        timeout: 12000,
        responseType: "text",
        transformResponse: [(d) => d],
        maxContentLength: 4 * 1024 * 1024,
        validateStatus: () => true,
      });
      if (res.status === 401 || res.status === 403) {
        throw fail("HG_AUTH_EXPIRED", "红果官方登录态已过期，请重新扫码");
      }
      const raw = String(res.data || "");
      if (res.status === 200 && !raw.trim()) {
        if (attempt === 0) continue; // 匿名设备被风控时轮换一次设备重试
        throw fail("UPSTREAM_ERROR", "红果官方接口返回空响应，请稍后重试");
      }
      if (res.status !== 200) throw fail("UPSTREAM_ERROR", `红果官方接口异常（HTTP ${res.status}）`);
      try {
        return JSON.parse(preserveLargeJsonIntegers(raw, ["vid", "video_id", "item_id", "book_id", "series_id"]));
      } catch {
        throw fail("UPSTREAM_ERROR", "红果官方接口返回非 JSON");
      }
    }
    throw fail("UPSTREAM_ERROR", "红果官方接口暂不可用");
  }

  return {
    async startQrLogin({ ownerUserId = null } = {}) {
      pruneSessions();
      const jar = new CookieJar();
      const payload = await webJson("/passport/web/get_qrcode/", { next: `${WEB_BASE}/` }, jar);
      const data = responseData(payload);
      const token = String(data.token || "").trim();
      const source = String(data.qrcode || "").trim();
      if (!token || !source) throw fail("UPSTREAM_ERROR", "红果二维码格式异常");
      const image = /^data:image\//i.test(source) ? source : `data:image/png;base64,${source.split("base64,").pop()}`;
      const rawExp = Number(data.expire_time);
      const expiresIn = rawExp > 1_000_000_000
        ? Math.max(30, Math.min(600, rawExp - Math.floor(Date.now() / 1000)))
        : Math.max(30, Math.min(600, rawExp || 180));
      const loginId = crypto.randomUUID();
      qrSessions.set(loginId, {
        id: loginId,
        token,
        jar,
        ownerUserId: ownerUserId ? Number(ownerUserId) : null,
        expiresAt: Date.now() + expiresIn * 1000,
        polling: null,
      });
      return { loginId, image, expiresIn: Math.round(expiresIn) };
    },

    async pollQrLogin(loginId, { currentUserId = null } = {}) {
      const id = String(loginId || "").trim();
      const sess = qrSessions.get(id);
      if (!sess) return { status: "expired" };
      if (Date.now() >= sess.expiresAt) {
        qrSessions.delete(id);
        return { status: "expired" };
      }
      if (sess.polling) return sess.polling;
      const run = (async () => {
        const data = responseData(await webJson("/passport/web/check_qrconnect/", {
          next: `${WEB_BASE}/`,
          token: sess.token,
        }, sess.jar));
        const st = String(data.status || "").trim().toLowerCase();
        if (st === "5" || st === "expired") {
          qrSessions.delete(id);
          return { status: "expired" };
        }
        if (st === "2" || st === "scanned") {
          return { status: "scanned" };
        }
        if (st !== "3" && st !== "confirmed") {
          return { status: "pending" };
        }
        if (data.redirect_url) await finishRedirect(String(data.redirect_url), sess.jar);
        if (!sess.jar.hasSession()) return { status: "pending" };
        const cookie = sess.jar.header();
        const profile = await verifyPassportCookie(cookie);
        qrSessions.delete(id);

        const targetUserId = sess.ownerUserId || (currentUserId ? Number(currentUserId) : null);
        const result = users.bindOrLoginHongguo({
          hgUid: profile.hgUid,
          nickname: profile.nickname,
          cookie,
          currentUserId: targetUserId,
        });
        return { status: "signed-in", ...result };
      })().catch((error) => {
        if (error && error.code) throw error;
        throw fail("UPSTREAM_ERROR", safeErr(error));
      }).finally(() => {
        if (sess.polling === run) sess.polling = null;
      });
      sess.polling = run;
      return run;
    },

    cancelQrLogin(loginId) {
      if (loginId) qrSessions.delete(String(loginId));
      return { ok: true };
    },

    async officialFavorites(userId, { sync = false } = {}) {
      const payload = await signedRead(userId, "/reading/bookapi/bookshelf/video/info/v1/");
      const items = parseOfficialFavorites(payload);
      if (sync && items.length) {
        for (const it of items) {
          try { users.addFavorite(userId, it); } catch {}
        }
      }
      return { items, account: users.getHongguoAccount(userId) };
    },

    async officialHistory(userId, { sync = false } = {}) {
      const payload = await signedRead(userId, "/reading/bookapi/read_history/list/v1/", {
        book_type: "2",
        limit: "0",
        offset: "0",
        last_min_read_timestamp_ms: "0",
        full_field: "true",
        is_first_load: "true",
        query_soft_deleted: "false",
      });
      const items = parseOfficialHistory(payload);
      if (sync && items.length) {
        for (const it of items) {
          try { users.putHistory(userId, it); } catch {}
        }
      }
      return { items, account: users.getHongguoAccount(userId) };
    },
  };
}
