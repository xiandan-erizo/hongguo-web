// 红果 openhongguo（Go WASM SDK）取址与全集分集适配器。
//
// 背景：
// - 2026-11 起官网 /detail 匿名态仅公开前 3–5 集且分集 id 改为不透明 v1_ 令牌；
// - 2026-12 起 /novel/player/multi_video_model/preload/v1 全镜像返回 200 空正文。
// openhongguo 内置匿名设备注册/轮换与签名，可稳定拉取全集纯数字分集与 360P–1080P HEVC + CENC 密钥。
// 本模块仅拉取极小 JSON 元数据，绝不代理或下载任何视频字节。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NUMERIC_ID = /^[1-9]\d{9,29}$/;
const HEX_KEY_32 = /^[a-f0-9]{32}$/i;
const ANONYMOUS_LIMIT_COOLDOWN_MS = 60 * 1000;

function defaultDataDir() {
  const fromEnv = process.env.DATA_DIR;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
}

function safeCoverUrl(value) {
  const url = String(value || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}

function parseNominalHeight(definition) {
  const m = /^(\d{3,4})p$/i.exec(String(definition || "").trim());
  return m ? Number(m[1]) : 0;
}

export function createOpenhongguo(options = {}) {
  const enabled = String(options.enabled ?? process.env.HONGGUO_OPENHONGGUO ?? "1") !== "0";
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  const profilePath = options.profilePath || path.join(defaultDataDir(), "openhongguo", "anonymous.json");
  const loadSdk = options.loadSdk || (() => import("openhongguo"));

  const stats = {
    enabled,
    detailOk: 0,
    detailFailed: 0,
    lastDetailError: "",
    playOk: 0,
    playFailed: 0,
    lastPlayError: "",
    deviceResets: 0,
    anonymousLimitedUntil: 0,
  };

  let clientPromise = null;
  let resettingDevice = null;
  let anonymousLimitedUntil = 0;

  async function getClient() {
    if (!enabled) throw Object.assign(new Error("openhongguo 已禁用"), { code: "DISABLED" });
    if (!clientPromise) {
      clientPromise = (async () => {
        try {
          fs.mkdirSync(path.dirname(profilePath), { recursive: true });
        } catch {
          /* ignore mkdir failure; openhongguo will surface if unwritable */
        }
        const mod = await loadSdk();
        const createClient = mod && (mod.createClient || (mod.default && mod.default.createClient));
        if (typeof createClient !== "function") throw new Error("openhongguo 缺少 createClient");
        return createClient({
          profile: profilePath,
          timeoutMs,
          retryAttempts: 2,
          deviceResets: 2,
        });
      })().catch((error) => {
        clientPromise = null;
        throw error;
      });
    }
    return clientPromise;
  }

  async function resetDeviceOnce(client) {
    if (!client || typeof client.resetDevice !== "function") return;
    if (!resettingDevice) {
      resettingDevice = Promise.resolve()
        .then(() => client.resetDevice())
        .then(() => {
          stats.deviceResets += 1;
        })
        .finally(() => {
          resettingDevice = null;
        });
    }
    return resettingDevice;
  }

  function noteAnonymousLimit(error) {
    if (error && error.code === "ANONYMOUS_LIMITED") {
      const waitMs = Number(error.retryAfterMs) > 0 ? Number(error.retryAfterMs) : ANONYMOUS_LIMIT_COOLDOWN_MS;
      anonymousLimitedUntil = Date.now() + Math.min(Math.max(waitMs, 15000), 5 * 60 * 1000);
      stats.anonymousLimitedUntil = anonymousLimitedUntil;
    }
  }

  async function detail(seriesId) {
    const sid = String(seriesId == null ? "" : seriesId).replace(/^hongguo:/, "").trim();
    if (!NUMERIC_ID.test(sid)) throw new Error("INVALID_SERIES_ID");
    try {
      const client = await getClient();
      let details;
      try {
        details = await client.getSeriesBatch([sid]);
      } catch (error) {
        if (error && error.code === "DEVICE_REJECTED") {
          await resetDeviceOnce(client).catch(() => {});
          details = await client.getSeriesBatch([sid]);
        } else {
          throw error;
        }
      }
      const row = Array.isArray(details) ? details[0] : null;
      const series = row && row.series;
      const list = Array.isArray(row && row.episodes) ? row.episodes : [];
      if (!series || String(series.id || "") !== sid || !list.length) {
        throw new Error("openhongguo 未返回完整分集");
      }
      const seen = new Set();
      const episodes = [];
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        const vid = String((item && item.id) || "").trim();
        if (!NUMERIC_ID.test(vid) || String((item && item.series_id) || "") !== sid || seen.has(vid)) {
          throw new Error("openhongguo 分集数据异常");
        }
        seen.add(vid);
        const number = Number(item.number) > 0 ? Number(item.number) : i + 1;
        episodes.push({
          id: vid,
          title: `第 ${number} 集`,
          number,
          cover: safeCoverUrl(item.cover_url),
        });
      }
      episodes.sort((a, b) => a.number - b.number);
      const declared = Number(series.episode_count) || 0;
      if (declared > episodes.length) {
        throw new Error(`openhongguo 分集不完整（${episodes.length}/${declared}）`);
      }
      const rawSeriesCover = safeCoverUrl(series.cover_url);
      const firstCover = (episodes[0] && episodes[0].cover) || "";
      const cover = rawSeriesCover && !/\.heic(?:\?|$)/i.test(rawSeriesCover) ? rawSeriesCover : (firstCover || rawSeriesCover);
      stats.detailOk += 1;
      stats.lastDetailError = "";
      return {
        series_id: sid,
        title: String(series.title || "").trim(),
        cover,
        description: String(series.description || "").trim(),
        episode_count: declared || episodes.length,
        episodes: episodes.map(({ id, title, number }) => ({ id, title, number })),
        source: "openhongguo",
      };
    } catch (error) {
      stats.detailFailed += 1;
      stats.lastDetailError = String((error && error.message) || error).slice(0, 300);
      throw error;
    }
  }

  async function resolveModel(epId) {
    const id = String(epId == null ? "" : epId).trim();
    if (!NUMERIC_ID.test(id)) throw new Error("openhongguo 只支持纯数字分集 id");
    if (Date.now() < anonymousLimitedUntil) {
      throw Object.assign(new Error("openhongguo 匿名限流冷却中"), { code: "ANONYMOUS_LIMITED" });
    }
    try {
      const client = await getClient();
      let result;
      try {
        result = await client.resolvePlayback(id);
      } catch (error) {
        noteAnonymousLimit(error);
        if (error && error.code === "DEVICE_REJECTED") {
          await resetDeviceOnce(client).catch(() => {});
          try {
            result = await client.resolvePlayback(id);
          } catch (retryError) {
            noteAnonymousLimit(retryError);
            throw retryError;
          }
        } else {
          throw error;
        }
      }
      const playback = result && result.playback;
      const streams = Array.isArray(playback && playback.streams) ? playback.streams : [];
      if (!playback || !streams.length) {
        throw new Error("openhongguo 未返回可播放片源");
      }
      const contentKeyHex = String((result && result.contentKey && result.contentKey.key) || "").trim();
      if (playback.protected && !HEX_KEY_32.test(contentKeyHex)) {
        throw new Error("openhongguo 未返回有效内容密钥");
      }
      const videoList = [];
      for (const s of streams) {
        if (!s || s.dash || s.hls) continue;
        const mainUrl = String(s.url || "").trim();
        if (!/^https?:\/\//i.test(mainUrl)) continue;
        const backupUrl = String(s.backup_url || "").trim();
        const def = String(s.definition || "").trim().toLowerCase();
        const vheight = Number(s.height) || parseNominalHeight(def) || 0;
        const vwidth = Number(s.width) || 0;
        if (!vheight) continue;
        videoList.push({
          main_url: mainUrl,
          backup_url: /^https?:\/\//i.test(backupUrl) ? backupUrl : "",
          _contentKeyHex: s.protected ? contentKeyHex : "",
          video_meta: {
            definition: def,
            vheight,
            vwidth,
            codec_type: String(s.codec || "").trim().toLowerCase(),
            bitrate: Number(s.bitrate) || 0,
            size: Number(s.size) || 0,
          },
        });
      }
      if (!videoList.length) {
        throw new Error("openhongguo 没有可用的 MP4 直链档位");
      }
      stats.playOk += 1;
      stats.lastPlayError = "";
      return {
        url_expire: Number(playback.expires_at) || 0,
        video_duration: Number(playback.duration_seconds) || 0,
        video_list: videoList,
      };
    } catch (error) {
      stats.playFailed += 1;
      stats.lastPlayError = String((error && error.message) || error).slice(0, 300);
      throw error;
    }
  }

  return {
    get available() {
      return enabled && Date.now() >= anonymousLimitedUntil;
    },
    stats,
    detail,
    resolveModel,
  };
}
