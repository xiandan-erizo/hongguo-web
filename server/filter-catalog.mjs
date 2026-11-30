// 红果 App 同款多维分类筛选服务（/reading/distribution/category/landpage/v/）
// 支持：全部体裁 / 全部画风 / 全部主题 / 全部设定 / 全部背景 / 全部推荐 / 全部受众 / 全部状态 / 全部时间
import { createRequire } from "node:module";
import axios from "axios";
import { fail } from "./errors.mjs";

const require = createRequire(import.meta.url);
const { signedMetadataRequest, preserveLargeJsonIntegers } = require("./sign/account.cjs");

const LANDPAGE_API = "/reading/distribution/category/landpage/v/";
const CACHE_MS = 3 * 60 * 1000;
const MAX_SESSIONS = 64;
const MAX_PAGES = 10;
const PAGE_LIMIT = 18;
const TIMEOUT_MS = 10000;

const ROW_META = {
  genre: { param: "genre", allLabel: "全部体裁", order: 1 },
  category_dim_art_style: { param: "art_style", allLabel: "全部画风", order: 2 },
  category_dim_theme: { param: "theme", allLabel: "全部主题", order: 3 },
  category_dim_role: { param: "role", allLabel: "全部设定", order: 4 },
  category_dim_epoch: { param: "epoch", allLabel: "全部背景", order: 5 },
  sort: { param: "sort", allLabel: "全部推荐", order: 6 },
  gender: { param: "gender", allLabel: "全部受众", order: 7 },
  creation_status: { param: "status", allLabel: "全部状态", order: 8 },
  online_time: { param: "online_time", allLabel: "全部时间", order: 9 },
};

const GENRE_SCENE = {
  short_play: "default",
  comic_series: "comic_series",
  ai_series: "ai_series",
};

const SAFE_TOKEN_RE = /^[A-Za-z0-9_-]{1,40}$/;

function cleanText(value) {
  return String(value == null ? "" : value)
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, " ").trim();
}

function cleanCover(value) {
  const raw = String(value || "").trim();
  const url = raw.startsWith("//") ? "https:" + raw : raw;
  if (!/^https?:\/\//i.test(url)) return "";
  try {
    const u = new URL(url);
    if (/\.heic$/i.test(u.pathname)) {
      if (/(^|\.)(fqnovelpic\.com|byteimg\.com)$/i.test(u.hostname) && u.pathname.startsWith("/novel-pic/") && u.pathname.includes("~")) {
        return `https://p3-novel.byteimg.com${u.pathname.split("~", 1)[0]}~tplv-shrink:640:0.image`;
      }
      return "";
    }
    return url;
  } catch {
    return "";
  }
}

export function normalizeFilterParams(raw = {}) {
  const pick = (k) => {
    const v = String(raw[k] == null ? "" : raw[k]).trim();
    return SAFE_TOKEN_RE.test(v) ? v : "";
  };
  return {
    genre: pick("genre"),
    art_style: pick("art_style"),
    theme: pick("theme"),
    role: pick("role"),
    epoch: pick("epoch"),
    sort: pick("sort"),
    gender: pick("gender"),
    status: pick("status"),
    online_time: pick("online_time"),
  };
}

export function parseSelectorRows(rawRows = [], activeParams = {}) {
  if (!Array.isArray(rawRows)) return [];
  const out = [];
  for (const row of rawRows) {
    const type = String((row && row.type) || "").trim();
    const meta = ROW_META[type];
    if (!meta) continue;
    const seen = new Set();
    const items = [];
    for (const item of Array.isArray(row.items) ? row.items : []) {
      const id = String((item && item.selector_item_id) || "").trim();
      const name = cleanText(item && item.show_name);
      if (!id || !name || !SAFE_TOKEN_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      items.push({ id, name, selected: activeParams[meta.param] === id });
    }
    if (!items.length) continue;
    out.push({
      type,
      key: meta.param,
      allLabel: meta.allLabel,
      order: meta.order,
      selected: activeParams[meta.param] || "",
      items,
    });
  }
  return out.sort((a, b) => a.order - b.order);
}

export function parseFilterCards(rows = []) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const out = [];
  for (const v of rows) {
    if (!v || typeof v !== "object") continue;
    const id = String(v.series_id || v.book_id || "").trim();
    const title = cleanText(v.title || v.series_title || v.series_name);
    if (!/^\d{1,30}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const epCnt = Number(v.episode_cnt || v.episode_count || 0);
    const subs = Array.isArray(v.sub_title_list) ? v.sub_title_list : [];
    let heat = "";
    let genreTag = "";
    const tags = [];
    for (const s of subs) {
      const text = cleanText(s && s.content);
      if (!text) continue;
      const dt = Number(s && s.data_type);
      if (dt === 27 && !heat) heat = text;
      else if (dt === 3 && !genreTag) genreTag = text;
      else if (tags.length < 3) tags.push(text);
    }
    if (genreTag && !tags.includes(genreTag)) tags.unshift(genreTag);
    const remarks = Number.isFinite(epCnt) && epCnt > 0 ? `全${Math.floor(epCnt)}集` : "";
    const badge = cleanText((v.tag_info && v.tag_info.text) || v.badge_text || "");
    out.push({
      source: "hongguo",
      id,
      title,
      cover: cleanCover(v.cover || v.series_cover_url || v.thumb_url),
      remarks,
      badge,
      heat,
      genreTag,
      tags: tags.slice(0, 3),
      desc: cleanText(v.video_desc || v.series_intro),
    });
  }
  return out;
}

export function createFilterCatalog({ httpClient = axios } = {}) {
  const sessions = new Map();

  function sessionKey(params, userScope = "anon") {
    return `${userScope}:${JSON.stringify(params)}`;
  }

  function pruneSessions() {
    const now = Date.now();
    for (const [k, s] of sessions) {
      if (now >= s.expires) sessions.delete(k);
    }
    while (sessions.size > MAX_SESSIONS) {
      sessions.delete(sessions.keys().next().value);
    }
  }

  return {
    async query(rawParams = {}, pageNo = 1, options = {}) {
      pruneSessions();
      const page = Math.max(1, Math.min(50, Math.floor(Number(pageNo) || 1)));
      const params = normalizeFilterParams(rawParams);
      const cookie = String((options && options.cookie) || "").trim();
      const userId = Number((options && options.userId) || 0) || 0;
      const userScope = cookie && userId > 0 ? `u${userId}` : "anon";
      const key = sessionKey(params, userScope);
      let sess = sessions.get(key);
      if (sess && Date.now() >= sess.expires) {
        sessions.delete(key);
        sess = null;
      }
      if (!sess) {
        sess = {
          expires: Date.now() + CACHE_MS,
          rows: [],
          pages: new Map(),
          cursors: new Map([[1, { offset: 0, sessionId: "" }]]),
        };
        sessions.set(key, sess);
      }
      if (sess.pages.has(page)) return sess.pages.get(page);

      const cursor = sess.cursors.get(page) || { offset: (page - 1) * PAGE_LIMIT, sessionId: "" };
      const scene = GENRE_SCENE[params.genre] || "default";
      // 关键：当用户未指定 sort（「全部推荐」）时必须传空数组 []，配合已绑定的红果账号 Cookie
      // 才能触发红果 App 原生千人千面个性推荐，而非强行锁死在通用热度榜。
      const selectItems = {
        genre: params.genre ? [params.genre] : [],
        sort: params.sort ? [params.sort] : [],
        category_dim_theme: params.theme ? [params.theme] : [],
        category_dim_role: params.role ? [params.role] : [],
        category_dim_epoch: params.epoch ? [params.epoch] : [],
        gender: params.gender ? [params.gender] : [],
        online_time: params.online_time ? [params.online_time] : [],
        creation_status: params.status ? [params.status] : [],
      };
      if (params.art_style) selectItems.category_dim_art_style = [params.art_style];

      const body = {
        filter_ids: "",
        req_scene: scene,
        offset: cursor.offset,
        need_selector_panel: page === 1 || !sess.rows.length,
        limit: PAGE_LIMIT,
        select_items: selectItems,
        session_id: cursor.sessionId || "",
        req_type: page === 1 ? "default" : "only_content",
        client_req_type: 3,
      };

      const sendReq = async (withCookie) => {
        const signed = signedMetadataRequest(LANDPAGE_API, {}, body);
        const headers = withCookie && cookie ? { ...signed.headers, Cookie: cookie } : signed.headers;
        return httpClient({
          url: signed.url,
          method: "POST",
          headers,
          data: signed.body,
          timeout: TIMEOUT_MS,
          responseType: "text",
          transformResponse: [(d) => d],
          maxContentLength: 4 * 1024 * 1024,
          validateStatus: () => true,
        });
      };

      let res;
      let usedPersonalized = Boolean(cookie);
      try {
        res = await sendReq(Boolean(cookie));
        // 若红果 Cookie 失效导致非 200 或空包，静默降级为匿名请求一次，绝不阻断浏览
        if (cookie && (res.status !== 200 || !String(res.data || "").trim())) {
          usedPersonalized = false;
          res = await sendReq(false);
        }
      } catch (err) {
        throw fail("UPSTREAM_ERROR", "红果分类筛选连接失败，请稍后重试");
      }

      if (res.status !== 200) throw fail("UPSTREAM_ERROR", `红果分类筛选返回 HTTP ${res.status}`);
      let payload;
      try {
        payload = JSON.parse(preserveLargeJsonIntegers(String(res.data || ""), ["series_id", "book_id", "video_id", "item_id"]));
      } catch {
        throw fail("UPSTREAM_ERROR", "红果分类筛选返回非 JSON");
      }
      if (!payload || Number(payload.code) !== 0 || !payload.data) {
        throw fail("UPSTREAM_ERROR", (payload && payload.message) || "红果分类筛选暂不可用");
      }

      const data = payload.data;
      if (Array.isArray(data.selector_rows) && data.selector_rows.length) {
        sess.rows = parseSelectorRows(data.selector_rows, params);
      }
      const items = parseFilterCards(data.video_data || []);
      const hasMore = data.has_more === true && items.length > 0 && page < 50;
      const nextOffset = Number(data.next_offset);
      const nextSession = typeof data.session_id === "string" ? data.session_id : cursor.sessionId;
      if (hasMore && Number.isFinite(nextOffset) && nextOffset > cursor.offset) {
        sess.cursors.set(page + 1, { offset: nextOffset, sessionId: nextSession });
      }

      const result = {
        source: "hongguo",
        params,
        personalized: usedPersonalized,
        rows: sess.rows,
        items,
        page,
        hasMore,
      };
      sess.pages.set(page, result);
      if (sess.pages.size > MAX_PAGES) {
        const oldest = [...sess.pages.keys()].find((p) => p !== 1);
        if (oldest !== undefined) sess.pages.delete(oldest);
      }
      return result;
    },
    clearCache() {
      sessions.clear();
    },
  };
}
