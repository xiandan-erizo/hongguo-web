import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { fail } from "./errors.mjs";

const DAY = 24 * 60 * 60 * 1000;
const TOKEN_TTL = 90 * DAY;
const TOKEN_SLIDE_THRESHOLD = 60 * DAY;
const USER_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{2,20}$/;
// 允许的播放倍速（与前端 RATES 保持一致），服务端只落库这几个合法值。
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

function hashPassword(pw, salt) {
  return scryptSync(String(pw), salt, 64).toString("hex");
}
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), "hex");
  const y = Buffer.from(String(b), "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}
function str(value, max = 200) {
  return String(value == null ? "" : value).slice(0, max);
}
function num(value, def = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : def;
}

function loadCookieKey(dataDir) {
  const envSecret = String(process.env.COOKIE_SECRET || "").trim();
  if (envSecret) return createHash("sha256").update(envSecret).digest();
  if (dataDir) {
    const keyFile = path.join(dataDir, "cookie.key");
    try {
      const hex = fs.readFileSync(keyFile, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
    } catch {}
    const fresh = randomBytes(32);
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(keyFile, fresh.toString("hex") + "\n", { mode: 0o600 });
      try { fs.chmodSync(keyFile, 0o600); } catch {}
    } catch {}
    return fresh;
  }
  return randomBytes(32);
}

export class UserStore {
  constructor(db, options = {}) {
    this.db = db;
    this.cookieKey = loadCookieKey(options.dataDir || "");
    try { this.db.prepare("DELETE FROM auth_tokens WHERE expires_at < ?").run(Date.now()); } catch { /* 清理过期令牌失败不影响启动 */ }
  }

  encryptSecret(plain) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.cookieKey, iv);
    const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString("base64");
  }

  decryptSecret(b64) {
    if (!b64) return "";
    try {
      const raw = Buffer.from(String(b64), "base64");
      if (raw.length < 29) return "";
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const data = raw.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", this.cookieKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      return "";
    }
  }

  getHongguoAccount(userId) {
    try {
      const row = this.db.prepare("SELECT hg_uid, nickname, updated_at FROM hongguo_accounts WHERE user_id = ?").get(userId);
      if (!row) return null;
      return { hgUid: String(row.hg_uid), nickname: String(row.nickname || "红果用户"), updatedAt: Number(row.updated_at) || 0 };
    } catch {
      return null;
    }
  }

  getHongguoCookie(userId) {
    try {
      const row = this.db.prepare("SELECT cookie_enc FROM hongguo_accounts WHERE user_id = ?").get(userId);
      return row ? this.decryptSecret(row.cookie_enc) : "";
    } catch {
      return "";
    }
  }

  unbindHongguo(userId) {
    this.db.prepare("DELETE FROM hongguo_accounts WHERE user_id = ?").run(userId);
    return { ok: true };
  }

  bindOrLoginHongguo({ hgUid, nickname, cookie, currentUserId = null }) {
    const uid = String(hgUid || "").trim();
    if (!/^\d{1,30}$/.test(uid)) throw fail("BAD_INPUT", "红果账号 ID 无效");
    const nick = str(nickname || "红果用户", 40).trim() || "红果用户";
    const cookieStr = String(cookie || "").trim();
    if (!cookieStr) throw fail("BAD_INPUT", "红果登录凭证为空");
    const now = Date.now();
    const cookieEnc = this.encryptSecret(cookieStr);
    const existing = this.db.prepare("SELECT user_id FROM hongguo_accounts WHERE hg_uid = ?").get(uid);

    if (currentUserId) {
      const curId = Number(currentUserId);
      const uRow = this.db.prepare("SELECT id, username FROM users WHERE id = ?").get(curId);
      if (!uRow) throw fail("UNAUTHORIZED", "请先登录");
      if (existing && Number(existing.user_id) !== curId) {
        throw fail("USER_EXISTS", "该红果账号已绑定到其他站内账号，请退出后直接扫码登录或先解绑");
      }
      this.db.prepare(
        `INSERT INTO hongguo_accounts (user_id, hg_uid, nickname, cookie_enc, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET hg_uid=excluded.hg_uid, nickname=excluded.nickname, cookie_enc=excluded.cookie_enc, updated_at=excluded.updated_at`
      ).run(curId, uid, nick, cookieEnc, now);
      const hongguo = { hgUid: uid, nickname: nick, updatedAt: now };
      return { bound: true, user: { id: Number(uRow.id), username: uRow.username, hongguo }, hongguo };
    }

    if (existing) {
      const targetId = Number(existing.user_id);
      const uRow = this.db.prepare("SELECT id, username FROM users WHERE id = ?").get(targetId);
      if (uRow) {
        this.db.prepare("UPDATE hongguo_accounts SET nickname = ?, cookie_enc = ?, updated_at = ? WHERE user_id = ?")
          .run(nick, cookieEnc, now, targetId);
        const hongguo = { hgUid: uid, nickname: nick, updatedAt: now };
        return {
          token: this.issueToken(targetId),
          user: { id: targetId, username: uRow.username, hongguo },
          hongguo,
          created: false,
        };
      }
    }

    // 新红果用户首次扫码：自动生成唯一站内用户名并落库绑定（最多保留 20 位，避免截断红果默认昵称）
    const cleaned = nick.replace(/[^A-Za-z0-9_\-\u4e00-\u9fa5]/g, "").slice(0, 20);
    const baseName = cleaned.length >= 2 ? cleaned : ("红果_" + uid.slice(-6));
    let finalName = baseName;
    for (let i = 0; i < 8; i += 1) {
      const taken = this.db.prepare("SELECT id FROM users WHERE username = ?").get(finalName);
      if (!taken) break;
      finalName = baseName.slice(0, 15) + "_" + randomBytes(2).toString("hex");
    }
    const salt = randomBytes(16).toString("hex");
    const phash = hashPassword(randomBytes(24).toString("hex"), salt);
    const info = this.db.prepare("INSERT INTO users (username, phash, salt, created_at) VALUES (?, ?, ?, ?)")
      .run(finalName, phash, salt, now);
    const newUserId = Number(info.lastInsertRowid);
    this.db.prepare("INSERT INTO hongguo_accounts (user_id, hg_uid, nickname, cookie_enc, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(newUserId, uid, nick, cookieEnc, now);
    const hongguo = { hgUid: uid, nickname: nick, updatedAt: now };
    return {
      token: this.issueToken(newUserId),
      user: { id: newUserId, username: finalName, hongguo },
      hongguo,
      created: true,
    };
  }

  // ---- 账号 ----
  renameUser(userId, newUsername) {
    const uid = Number(userId);
    const name = String(newUsername || "").trim();
    if (!USER_RE.test(name)) throw fail("BAD_INPUT", "昵称需为 2–20 位中文、字母、数字、下划线或短横线");
    const row = this.db.prepare("SELECT id, username FROM users WHERE id = ?").get(uid);
    if (!row) throw fail("UNAUTHORIZED", "请先登录");
    if (row.username !== name) {
      const taken = this.db.prepare("SELECT id FROM users WHERE username = ? AND id != ?").get(name, uid);
      if (taken) throw fail("USER_EXISTS", "该用户名已被占用，换一个试试");
      try {
        this.db.prepare("UPDATE users SET username = ? WHERE id = ?").run(name, uid);
      } catch (error) {
        if (/unique constraint failed:\s*users\.username/i.test(String((error && error.message) || error))) {
          throw fail("USER_EXISTS", "该用户名已被占用，换一个试试");
        }
        throw error;
      }
    }
    return { id: uid, username: name, hongguo: this.getHongguoAccount(uid) };
  }

  register(username, pw) {
    const name = String(username || "").trim();
    const pass = String(pw || "");
    if (!USER_RE.test(name)) throw fail("BAD_INPUT", "用户名需为 2–20 位中文、字母、数字、下划线或短横线");
    if (pass.length < 6 || pass.length > 64) throw fail("BAD_INPUT", "密码长度需为 6–64 位");
    const exists = this.db.prepare("SELECT id FROM users WHERE username = ?").get(name);
    if (exists) throw fail("USER_EXISTS", "用户名已被占用");
    const salt = randomBytes(16).toString("hex");
    const now = Date.now();
    let info;
    try {
      info = this.db
        .prepare("INSERT INTO users (username, phash, salt, created_at) VALUES (?, ?, ?, ?)")
        .run(name, hashPassword(pass, salt), salt, now);
    } catch (error) {
      // 并发注册同名用户时，唯一约束会把竞态暴露到这里，统一转成 409。
      if (/unique constraint failed:\s*users\.username/i.test(String((error && error.message) || error)))
        throw fail("USER_EXISTS", "用户名已被占用");
      throw error;
    }
    const user = { id: Number(info.lastInsertRowid), username: name, hongguo: null };
    return { token: this.issueToken(user.id), user };
  }

  login(username, pw) {
    const name = String(username || "").trim();
    const row = this.db.prepare("SELECT id, username, phash, salt FROM users WHERE username = ?").get(name);
    if (!row) {
      // 用户不存在时也做一次等价开销的哈希，避免通过响应时间枚举用户名。
      hashPassword(String(pw || ""), "0".repeat(32));
      throw fail("UNAUTHORIZED", "用户名或密码错误");
    }
    if (!safeEqualHex(row.phash, hashPassword(String(pw || ""), row.salt)))
      throw fail("UNAUTHORIZED", "用户名或密码错误");
    const uid = Number(row.id);
    const user = { id: uid, username: row.username, hongguo: this.getHongguoAccount(uid) };
    return { token: this.issueToken(user.id), user };
  }

  issueToken(userId) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db.prepare("INSERT INTO auth_tokens (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(token, userId, now, now + TOKEN_TTL);
    return token;
  }

  auth(token) {
    const t = String(token || "").trim();
    if (!t) return null;
    const row = this.db
      .prepare("SELECT u.id, u.username, t.expires_at FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token = ?")
      .get(t);
    if (!row) return null;
    const now = Date.now();
    if (Number(row.expires_at) < now) {
      this.db.prepare("DELETE FROM auth_tokens WHERE token = ?").run(t);
      return null;
    }
    // 滑动续期：剩余不足 60 天时静默延至 90 天，常驻 Safari / PWA 长期免登录
    if (Number(row.expires_at) - now < TOKEN_SLIDE_THRESHOLD) {
      try { this.db.prepare("UPDATE auth_tokens SET expires_at = ? WHERE token = ?").run(now + TOKEN_TTL, t); } catch {}
    }
    const uid = Number(row.id);
    return { id: uid, username: row.username, token: t, hongguo: this.getHongguoAccount(uid) };
  }

  logout(token) {
    const t = String(token || "").trim();
    if (t) this.db.prepare("DELETE FROM auth_tokens WHERE token = ?").run(t);
    return { ok: true };
  }

  // ---- 观看历史 ----
  listHistory(userId, limit = 100) {
    const rows = this.db
      .prepare("SELECT * FROM history WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?")
      .all(userId, Math.min(200, Math.max(1, Math.floor(Number(limit) || 100))));
    return rows.map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover,
      lineIdx: r.line_idx, lineName: r.line_name, epIdx: r.ep_idx, epName: r.ep_name,
      pos: r.pos, dur: r.dur, at: r.updated_at,
    }));
  }

  // 推荐用：按用户聚合全部观看记录（只读，仅用于协同过滤打分；不对外暴露原始数据）。
  allHistory(maxUsers = 400) {
    // 推荐只吃最近的行为：不加 LIMIT 时全表扫描会随历史线性变慢（review S10）。
    const rows = this.db
      .prepare("SELECT user_id, source, vod_id, title, cover, updated_at FROM history ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(1, maxUsers) * 50);
    const byUser = new Map();
    for (const row of rows) {
      const uid = Number(row.user_id);
      if (!byUser.has(uid)) {
        if (byUser.size >= maxUsers) continue;
        byUser.set(uid, []);
      }
      byUser.get(uid).push({ source: row.source, id: row.vod_id, title: row.title, cover: row.cover, at: row.updated_at });
    }
    return [...byUser.entries()].map(([userId, items]) => ({ userId, items }));
  }

  putHistory(userId, item) {
    const source = str(item.source, 64);
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    // 允许客户端上报的 at 略早于服务端，但不接受未来时间，避免提前占位。
    // at=0 是合法值（1970），不能被 `|| Date.now()` 吞掉，否则客户端显式给 0 会变成「现在」（review S14）。
    const rawAt = num(item.at, NaN);
    const at = Number.isFinite(rawAt)
      ? Math.min(Date.now() + 5 * 60 * 1000, Math.max(0, Math.floor(rawAt)))
      : Date.now();
    const lineIdx = Math.max(0, Math.floor(num(item.lineIdx)));
    const epIdx = Math.max(0, Math.floor(num(item.epIdx)));
    const pos = Math.max(0, num(item.pos));
    const dur = Math.max(0, num(item.dur));
    this.db.prepare(
      `INSERT INTO history (user_id, source, vod_id, title, cover, line_idx, line_name, ep_idx, ep_name, pos, dur, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET
         title=excluded.title, cover=excluded.cover, line_idx=excluded.line_idx, line_name=excluded.line_name,
         ep_idx=excluded.ep_idx, ep_name=excluded.ep_name, pos=excluded.pos, dur=excluded.dur, updated_at=excluded.updated_at
       WHERE excluded.updated_at >= history.updated_at`,
    ).run(userId, source, vodId, str(item.title), str(item.cover, 500), lineIdx, str(item.lineName),
      epIdx, str(item.epName), pos, dur, at);
    return { ok: true };
  }

  deleteHistory(userId, source, vodId) {
    this.db.prepare("DELETE FROM history WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  clearHistory(userId) {
    this.db.prepare("DELETE FROM history WHERE user_id = ?").run(userId);
    return { ok: true };
  }

  // ---- 收藏 ----
  listFavorites(userId) {
    return this.db.prepare("SELECT * FROM favorites WHERE user_id = ? ORDER BY created_at DESC").all(userId).map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover, remarks: r.remarks, at: r.created_at,
    }));
  }

  addFavorite(userId, item) {
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    this.db.prepare(
      `INSERT INTO favorites (user_id, source, vod_id, title, cover, remarks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET title=excluded.title, cover=excluded.cover, remarks=excluded.remarks`,
    ).run(userId, str(item.source, 64), vodId, str(item.title), str(item.cover, 500), str(item.remarks), Date.now());
    return { ok: true };
  }

  removeFavorite(userId, source, vodId) {
    this.db.prepare("DELETE FROM favorites WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  // ---- 追剧（更新提醒） ----
  listFollows(userId) {
    return this.db.prepare("SELECT * FROM follows WHERE user_id = ? ORDER BY created_at DESC").all(userId).map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover,
      epCount: Number(r.ep_count), lastChecked: Number(r.last_checked), at: r.created_at,
    }));
  }

  addFollow(userId, item) {
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    this.db.prepare(
      `INSERT INTO follows (user_id, source, vod_id, title, cover, ep_count, last_checked, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET title=excluded.title, cover=excluded.cover`,
    ).run(userId, str(item.source, 64), vodId, str(item.title), str(item.cover, 500), Date.now());
    return { ok: true };
  }

  removeFollow(userId, source, vodId) {
    this.db.prepare("DELETE FROM follows WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  // 集数只增不减：上游偶发少返回几集时不能把基线降下去，否则下次恢复正常会被误判成「更新」。
  touchFollow(userId, source, vodId, epCount) {
    this.db.prepare("UPDATE follows SET ep_count = MAX(ep_count, ?), last_checked = ? WHERE user_id = ? AND source = ? AND vod_id = ?")
      .run(Math.max(0, Math.floor(epCount)), Date.now(), userId, str(source, 64), str(vodId, 128));
  }

  // 只更新检查时间（取不到集数、上游失败时用），避免每次请求都重打同一个上游。
  markFollowChecked(userId, source, vodId) {
    this.db.prepare("UPDATE follows SET last_checked = ? WHERE user_id = ? AND source = ? AND vod_id = ?")
      .run(Date.now(), userId, str(source, 64), str(vodId, 128));
  }

  // ---- 偏好设置（播放倍速，跨设备同步） ----
  // 返回 { rate, updatedAt }；没有记录时 rate 为 null（前端据此回落到 1.0×）。
  getPrefs(userId) {
    const row = this.db.prepare("SELECT playback_rate, updated_at FROM prefs WHERE user_id = ?").get(userId);
    if (!row) return { rate: null, updatedAt: 0 };
    const rate = Number(row.playback_rate);
    return { rate: Number.isFinite(rate) ? rate : null, updatedAt: Number(row.updated_at) || 0 };
  }

  setPrefs(userId, item) {
    const rate = num(item && item.rate, NaN);
    if (!Number.isFinite(rate) || RATES.indexOf(rate) === -1)
      throw fail("BAD_INPUT", "倍速取值无效（0.5 / 0.75 / 1 / 1.25 / 1.5 / 2）");
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO prefs (user_id, playback_rate, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET playback_rate = excluded.playback_rate, updated_at = excluded.updated_at`,
    ).run(userId, rate, now);
    return { rate, updatedAt: now };
  }
}
