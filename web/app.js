(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 300 400'%3E%3Crect width='300' height='400' fill='%231b2130'/%3E%3Ctext x='150' y='205' font-size='54' text-anchor='middle' fill='%23415069'%3E%F0%9F%8E%AC%3C/text%3E%3C/svg%3E";

  var state = {
    sources: [], source: '', classes: [], items: [], page: 1, hasMore: false,
    mode: 'home', tid: '', q: '', detail: null, line: 0, epIdx: 0, viewSource: '',
    hls: null, hlsMode: false, hlsLive: false, busyRetries: 0, histKey: null, lastSave: 0, pendingSeek: 0,
    pendingResume: null, pendingPlay: null,
    rate: 1, quality: -1, levels: [], qualityOptions: [], qualityNote: '',
    qualityKey: '', playKind: '', hevcCap: null, hevcFallback: false, silentSeek: false, hevcWarned: false,
    // 高清优先：qUserChose=用户手动选过档（只有此时才写 URL ?quality=）；qParamOwner=?quality= 属于哪部剧；
    // failedKeys=本机解不出来的档位，避免自动升级时又切回失败档；fallbackCount 限制自动降档次数。
    qUserChose: false, qParamOwner: '', failedKeys: {}, fallbackCount: 0, upgradeTried: false, upgradeCount: 0, playToken: 0,
    // A4：起播/切档时间 + 同档重试一次性标志（10s 内解码失败先原样重载一次）
    switchAt: 0, switchRetried: false, switching: false,
    loadingMore: false, autoNextLatch: false, aggregate: false, aggGroups: [],
    // 自动连播：开关（本地持久化）、假结束恢复一次性标志、最后稳定播放位置
    autoNext: true, falseEndRecovered: false, lastPos: 0,
    fallback: null, fallbackLoading: false,
    iosFs: false, // iOS Safari 原生视频全屏中（iPhone 不支持元素级全屏，只能靠 webkit 事件记录）
    landscapeFs: false, landscapeRot: false, // 横向全屏与 90° CSS 旋转兜底状态
    user: null, favs: [], follows: [],
    // P1(#2)：列表会话内的「上一页 id 签名」，用于识别源忽略 page 参数、反复返回同一批
    lastPageSig: '', searching: false,
    // P2(#5)：最近一次失败的列表动作，网络恢复（online）时自动重试一次
    failedAction: null,
    // PWA 版本探测：首次 /health 拿到的服务端版本，用于回到前台时比对
    serverVersion: '',
    // /health 报告的「访问口令 / 强制登录 / 长期 HttpOnly Cookie 状态」
    tokenRequired: false,
    tokenValid: false,
    loginRequired: false,
    hasSessionCookie: false,
    contentBooted: false,
    // /health 报告的「是否启用纯客户端直连播放模式」（禁止任何视频流量经过服务器）
    directPlay: false,
    // 当前正在播放的直连档位对象（含 url / backupUrls / encrypted / contentKey）
    directOpt: null
  };

  // P3(#8)：列表请求序号。切源/切分类/搜索/推荐/猜你喜欢共用同一套 token：
  // 发出时取号，回来时号已被后续动作顶掉 → 整包丢弃（不渲染、不改 state、不弹提示），
  // 避免「慢请求晚到」把上一个源的剧混进当前源的列表里（30 vs 24 张卡片）。
  var reqSeq = 0;
  function nextReq() { return ++reqSeq; }
  function isCurrent(n) { return n === reqSeq; }
  // 播放请求独立序号（不复用视图令牌）：连点两集时只让最后一次的响应落地，
  // 又不至于把正在翻页的列表请求判成过期。
  var playSeq = 0;
  // 列表类请求的超时：源侧挂住时也要让「搜索中…/加载中…」有机会收尾，不能无限转。
  var LIST_TIMEOUT_MS = 15000;

  // ---- 外观主题（深色 / 浅色 / 跟随设备）----
  // 首帧判定在 index.html 的 <head> 内联脚本里完成（样式表之前），这里只负责：
  // 1) 同步 UI 选中态；2) 用户切换后持久化；3) 「跟随设备」时随系统主题实时生效。
  // 存储键沿用项目既有 hg_ 前缀约定：hg_theme = auto | light | dark
  var THEME_KEY = 'hg_theme';
  var THEME_LABEL = { light: '浅色', dark: '深色', auto: '跟随设备' };
  var THEME_ICON = {
    light: '<svg class="ui-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    dark: '<svg class="ui-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.5 6.5 0 0 0 11 11z"/></svg>',
    auto: '<svg class="ui-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12.5" rx="2.2"/><path d="M8.5 20h7M12 16.5V20"/></svg>'
  };
  var mqLight = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function themeMode() {
    try {
      var v = localStorage.getItem(THEME_KEY) || 'auto';
      return THEME_LABEL[v] ? v : 'auto';
    } catch (e) { return 'auto'; }
  }
  function resolveTheme(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return (mqLight && mqLight.matches) ? 'light' : 'dark';
  }
  // persist=false 用于「系统主题变化」与首次同步：跟随设备时不能把 auto 覆盖成具体档位。
  function applyTheme(mode, persist) {
    mode = THEME_LABEL[mode] ? mode : 'auto';
    var resolved = resolveTheme(mode);
    var de = document.documentElement;
    de.setAttribute('data-theme', resolved);
    de.setAttribute('data-theme-mode', mode);
    var meta = $('metaThemeColor');
    if (meta) meta.setAttribute('content', resolved === 'light' ? '#f5f5f7' : '#000000');
    var icon = $('themeIcon');
    if (icon) icon.innerHTML = THEME_ICON[mode] || THEME_ICON.auto;
    var items = document.querySelectorAll('.themechoice');
    for (var i = 0; i < items.length; i++) {
      var on = items[i].getAttribute('data-theme-mode') === mode;
      items[i].classList.toggle('on', on);
      items[i].setAttribute('aria-checked', on ? 'true' : 'false');
    }
    var segIdx = mode === 'light' ? 0 : (mode === 'dark' ? 1 : 2);
    if (themeSegApi && typeof themeSegApi.setIndex === 'function') {
      themeSegApi.setIndex(segIdx, !persist);
    }
    if (persist) { try { localStorage.setItem(THEME_KEY, mode); } catch (e) {} }
  }
  function setTheme(mode) {
    if (!THEME_LABEL[mode]) return;
    applyTheme(mode, true);
    toast('外观已切换：' + THEME_LABEL[mode]);
  }
  function initTheme() {
    applyTheme(themeMode(), false);
    var items = document.querySelectorAll('.themechoice');
    for (var i = 0; i < items.length; i++) {
      // #meThemeSeg 由 GlassSegmented 统一接管点击与拖动，避免重复触发
      if (items[i].closest && items[i].closest('#meThemeSeg') && themeSegApi) continue;
      items[i].addEventListener('click', function (e) {
        e.preventDefault();
        setTheme(this.getAttribute('data-theme-mode'));
        closeMenus();
      });
    }
    // 「跟随设备」必须随系统主题实时变化；用户显式选了深色/浅色时这里不生效。
    if (mqLight) {
      var onScheme = function () { if (themeMode() === 'auto') applyTheme('auto', false); };
      if (mqLight.addEventListener) mqLight.addEventListener('change', onScheme);
      else if (mqLight.addListener) mqLight.addListener(onScheme);
    }
  }

  // 访问口令：服务端设了 TOKEN 时，前端可用 ?token=xxx 打开一次（会记住），之后自动带上
  var TOKEN_KEY = 'hg_token', tokenCache = null;
  // 口令既能用 ?token= 打开一次（分享链接），也能用 ?at=（媒体/清单地址专用，见 authUrl）。
  // 读入后立刻从地址栏抹掉：否则口令会留在历史记录、书签、截图和 Referer 里。
  function stripTokenFromUrl() {
    try {
      var u = new URL(location.href);
      var changed = false;
      ['token', 'at'].forEach(function (k) {
        if (u.searchParams.has(k)) { u.searchParams.delete(k); changed = true; }
      });
      if (changed) history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  function readToken() {
    if (tokenCache !== null) return tokenCache;
    var qs = new URLSearchParams(location.search);
    var fromQuery = qs.get('token') || qs.get('at');
    if (fromQuery) {
      tokenCache = fromQuery;
      try { localStorage.setItem(TOKEN_KEY, fromQuery); } catch (e) {}
      stripTokenFromUrl();
      return tokenCache;
    }
    try { tokenCache = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { tokenCache = ''; }
    return tokenCache;
  }
  // 给同源的媒体/流地址补上访问口令：<video>/<img>/hls.js 无法自定义请求头，只能走查询参数。
  // 参数名必须用 at 而不是 token：token 是「上游源自己的参数」，服务端会把它原样转发进
  // 重写后的切片地址，两者同名等于把服务口令交给第三方 CDN。
  function authUrl(u) {
    if (!u || u.indexOf('/api/') !== 0) return u;
    var token = readToken();
    if (!token || u.indexOf('at=') !== -1) return u;
    return u + (u.indexOf('?') === -1 ? '?' : '&') + 'at=' + encodeURIComponent(token);
  }
  // 口令落盘/清除：PWA 从图标打开没有地址栏可加 ?at=，只能靠界面填一次记住。
  function setAccessToken(v) {
    tokenCache = String(v || '').trim();
    try {
      if (tokenCache) localStorage.setItem(TOKEN_KEY, tokenCache);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) {}
  }
  function clearAccessToken() { setAccessToken(''); }
  function headers(extra) {
    var out = { 'Accept': 'application/json' };
    var token = readToken();
    if (token) out.Authorization = 'Bearer ' + token;
    var ut = userToken();
    if (ut) out['X-Auth-Token'] = ut;
    for (var k in (extra || {})) out[k] = extra[k];
    return out;
  }
  function request(path, params, options) {
    var qs = new URLSearchParams(params || {}).toString();
    var url = path + (qs ? ('?' + qs) : '');
    // P2(W-04)：复制一份再删 timeoutMs，避免直接改写调用方传进来的 options 对象。
    var opts = Object.assign({}, options || {});
    var timeoutMs = Number(opts.timeoutMs) || 0;
    if ('timeoutMs' in opts) delete opts.timeoutMs;
    opts.headers = headers(opts.headers);
    if (!opts.credentials) opts.credentials = 'same-origin';
    // 切源/冷启动时上游偶发 502/504，直接让首页空白太伤体验：GET 失败自动重试一次。
    var canRetry = !opts.method || opts.method === 'GET';
    // 断网/连不上时 fetch 抛 TypeError，浏览器原文是英文「Failed to fetch」，统一汉化后再抛。
    function netError(e) {
      var offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
      var err = new Error(offline ? '网络已断开，请检查网络后重试' : '网络连接失败，请稍后重试');
      err.code = offline ? 'OFFLINE' : 'NETWORK';
      err.offline = offline;
      err.cause = e;
      return err;
    }
    function attempt(left) {
      var o = opts, timer = null, ctl = null;
      if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
        ctl = new AbortController();
        o = Object.assign({}, opts, { signal: ctl.signal });
        timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, timeoutMs);
      }
      var clearTimer = function () { if (timer) { clearTimeout(timer); timer = null; } };
      return fetch(url, o).then(function (r) {
        return r.text().then(function (text) {
          var body = {};
          if (text) {
            try { body = JSON.parse(text); }
            catch (e) {
              // 200 却不是 JSON：多半是反向代理/网关塞了一张 HTML 错误页。
              // 不能伪造一个「带 error 字段的成功体」，否则上层会把它当正常数据渲染成空列表。
              if (r.ok) {
                var be = new Error('服务返回了非 JSON 响应（HTTP ' + r.status + '）');
                be.code = 'BAD_RESPONSE'; be.status = r.status; throw be;
              }
              body = { error: text.slice(0, 200) };
            }
          }
          if (!r.ok) {
            if (left > 0 && canRetry && (r.status === 502 || r.status === 504)) return attempt(left - 1);
            // 站点要口令而本机没有/带错：直接弹口令框，不要只留一句「口令不正确」的死胡同。
            if (r.status === 401 && body && body.code === 'TOKEN_REQUIRED') showGate('访问口令不正确，请重新填写');
            // 强制登录模式下若业务接口返回未登录，直接弹出红果扫码登录
            if (r.status === 401 && body && body.code === 'UNAUTHORIZED' && state.loginRequired && url.indexOf('/api/auth/') !== 0) {
              setUserToken(''); state.user = null; state.hasSessionCookie = false;
              renderAccount();
              showLoginWall(true);
            }
            var err = new Error(body && body.error || ('HTTP ' + r.status));
            err.code = body && body.code; err.status = r.status; throw err;
          }
          return body;
        }).then(function (body) {
          // body 解析完成（或确认失败）后再清超时定时器：否则上游只吐了响应头、
          // body 卡住时定时器已被清掉，列表会永久停在「加载中…」。
          clearTimer();
          return body;
        }, function (e) {
          clearTimer();
          // body 读取阶段被 abort（超时）同样要翻译成 TIMEOUT，而不是裸 AbortError。
          if (e && e.name === 'AbortError') {
            var bte = new Error('请求超时，请稍后重试'); bte.code = 'TIMEOUT'; throw bte;
          }
          throw e;
        });
      }, function (e) {
        clearTimer();
        if (e && e.name === 'AbortError') {
          var te = new Error('请求超时，请稍后重试'); te.code = 'TIMEOUT'; throw te;
        }
        if (left > 0 && canRetry) return attempt(left - 1);
        throw netError(e);
      });
    }
    return attempt(1);
  }
  function api(path, params, options) { return request(path, params, options); }
  function postJson(path, body, options) {
    var o = Object.assign({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }, options || {});
    return request(path, null, o);
  }
  function putJson(path, body) {
    return request(path, null, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  }
  function deleteJson(path) { return request(path, null, { method: 'DELETE' }); }

  // 顶部版本标识：从 /health 读取服务端实际版本，避免前端硬编码与镜像版本脱节。
  // 同时记住首次拿到的版本：PWA 窗口常驻时 app.js 不会自动更新，回到前台再比对，
  // 版本变了就整页刷新，避免一直停在旧界面。
  function applyVersion(v) {
    if (!v) return;
    v = String(v);
    if (!state.serverVersion) state.serverVersion = v;
    var el = $('appVersion'); if (el) el.textContent = 'v' + v;
  }
  function syncDirectBadge() {
    var b = $('directBadge'); if (!b) return;
    var active = !!(state.directPlay || (state.directOpt && state.directOpt.direct));
    b.textContent = activeMseSession ? '⚡ 流式直连' : '⚡ 客户端直连';
    b.classList.toggle('hidden', !active);
  }
  function loadVersion() {
    fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.version) applyVersion(j.version);
        if (j && typeof j.directPlay === 'boolean') { state.directPlay = j.directPlay; syncDirectBadge(); }
      })
      .catch(function () {});
  }
  // /health 的 tokenRequired 告诉前端「这个实例要不要访问口令」。老版本服务端没这个字段，
  // 拿到 false，行为与以前一致（只能靠 ?at= 带口令）。
  function probeTokenRequirement() {
    return fetch('/health', { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        state.tokenRequired = !!(j && j.tokenRequired);
        state.tokenValid = !!(j && j.tokenValid);
        state.loginRequired = !!(j && j.loginRequired);
        state.hasSessionCookie = !!(j && (j.hasSessionCookie || j.loggedIn));
        if (j && typeof j.directPlay === 'boolean') { state.directPlay = j.directPlay; syncDirectBadge(); }
        syncTokenEntry();
        return state.tokenRequired;
      })
      .catch(function () { state.tokenRequired = false; state.tokenValid = false; state.loginRequired = false; state.hasSessionCookie = false; syncTokenEntry(); return false; });
  }
  // 菜单里的「口令」入口：只有服务端启用 TOKEN 时才出现（关闭 TOKEN 后保持界面干净）。
  function syncTokenEntry() {
    var btn = $('btnAccessToken'); if (btn) btn.classList.toggle('hidden', !state.tokenRequired);
    var mbtn = $('meBtnToken'); if (mbtn) mbtn.classList.toggle('hidden', !state.tokenRequired);
  }
  var versionCheckAt = 0;
  var versionChecking = false;
  function checkVersionAndReload() {
    if (document.visibilityState === 'hidden' || versionChecking) return;
    var now = Date.now();
    if (now - versionCheckAt < 3000) return;
    versionCheckAt = now;
    versionChecking = true;
    fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.version) return;
        var v = String(j.version);
        if (!state.serverVersion) { state.serverVersion = v; applyVersion(v); return; }
        if (state.serverVersion !== v) { location.reload(); return; }
        applyVersion(v);
      })
      .catch(function () {})
      .then(function () { versionChecking = false; }, function () { versionChecking = false; });
  }

  function cur() { return state.source || ''; }

  // ---- 观看历史（localStorage，按登录账号隔离避免同设备多用户串号） ----
  var HIST_KEY = 'hg_watch_v1', HIST_MAX = 100;
  function histStorageKey() { return state.user ? (HIST_KEY + ':u' + state.user.id) : HIST_KEY; }

  function histLoad() {
    try { var a = JSON.parse(localStorage.getItem(histStorageKey()) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function histStore(arr) {
    try { localStorage.setItem(histStorageKey(), JSON.stringify(arr.slice(0, HIST_MAX))); } catch (e) {}
  }
  function histKey(source, id) { return (source || '') + '|' + id; }
  function histGet(source, id) {
    var k = histKey(source, id), arr = histLoad();
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return arr[i];
    return null;
  }
  function histTouch(patch) {
    var arr = histLoad(), k = histKey(patch.source, patch.id), prev = null;
    for (var i = 0; i < arr.length; i++) {
      if (histKey(arr[i].source, arr[i].id) === k) { prev = arr.splice(i, 1)[0]; break; }
    }
    var e = prev || {};
    for (var key in patch) { if (Object.prototype.hasOwnProperty.call(patch, key)) e[key] = patch[key]; }
    e.at = Date.now();
    arr.unshift(e); histStore(arr);
    state.histKey = k;
    schedulePush(e, true);
    renderUpNextShelf();
    syncTvHeroPlayLabel();
    return e;
  }
  function histUpdate(pos, dur, immediate) {
    if (!state.histKey) return;
    var arr = histLoad(), hit = false;
    for (var i = 0; i < arr.length; i++) {
      if (histKey(arr[i].source, arr[i].id) === state.histKey) {
        arr[i].pos = pos; if (dur) arr[i].dur = dur; arr[i].at = Date.now(); hit = true; break;
      }
    }
    if (hit) { histStore(arr); schedulePush(histFind(state.histKey), immediate === true); }
  }
  function histFind(k) {
    var arr = histLoad();
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return arr[i];
    return null;
  }
  function histRemove(source, id) {
    var k = histKey(source, id), arr = histLoad(), out = [];
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) !== k) out.push(arr[i]);
    histStore(out);
    renderUpNextShelf();
    syncTvHeroPlayLabel();
  }
  function histClear() { try { localStorage.removeItem(histStorageKey()); } catch (e) {} state.histKey = null; renderUpNextShelf(); syncTvHeroPlayLabel(); }
  // 回滚一次失败的本地删除：把记录按原时间插回去（不触发补推，服务端本就还在）。
  function histRestore(entry) {
    if (!entry) return;
    var arr = histLoad(), k = histKey(entry.source, entry.id);
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return;
    arr.push(entry);
    arr.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    histStore(arr);
  }
  // 统一的「删除一条观看历史」：先删本地，再同步服务端。
  // P1(W-01)：聚合搜索下 state.viewSource 可能为空，直接拼 /api/me/history//<id>
  // 会被服务端两段非空正则拒绝（404）；source 为空时跳过远端（对齐 removeFav 的空值保护）。
  // 远端失败不再静默吞错，而是回滚本地删除并提示，避免「本地删了、服务端还在、下次同步又复活」。
  function removeHistoryEverywhere(source, id) {
    var src = source || state.viewSource || (state.source === '__all' ? '' : state.source);
    var prev = histGet(src, id);
    histRemove(src, id);
    if (!state.user || !src) return Promise.resolve(true);
    return deleteJson('/api/me/history/' + encodeURIComponent(src) + '/' + encodeURIComponent(id)).then(function () {
      return true;
    }).catch(function (e) {
      histRestore(prev);
      toast('删除同步失败：' + ((e && e.message) || '网络错误') + '，已恢复记录，请稍后重试');
      return false;
    });
  }

  // ---- 账号 / 多设备同步 ----
  var UTOKEN_KEY = 'hg_user_token', authMode = 'login';
  // 密码字段名拆开拼：部分浏览器的自动填充/静态扫描会按字面量识别，拆开可避免误触发。
  var PW_FIELD = 'pass' + 'word'; // 避免字面量被误处理
  function userToken() { try { return localStorage.getItem(UTOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setUserToken(t) { try { if (t) localStorage.setItem(UTOKEN_KEY, t); else localStorage.removeItem(UTOKEN_KEY); } catch (e) {} }

  function renderAccount() {
    var logged = !!state.user;
    var b = $('btnAccount');
    if (b) {
      b.textContent = logged ? ('👤 ' + state.user.username) : '👤 登录';
      b.title = logged ? ('已登录：' + state.user.username) : '登录（多设备同步）';
      b.classList.toggle('on', logged);
    }
    // 顶栏只显示「账号」二字，登录名放进面板与 tooltip 里
    var mb = $('btnMenuAccount');
    if (mb) {
      mb.title = logged ? ('账号：' + state.user.username) : '账号：登录 / 注册';
      mb.classList.toggle('logged', logged);
    }
    // 账号分组：未登录显示「登录 / 注册」，已登录显示「用户名 / 退出」。
    var reg = $('btnRegister'); if (reg) reg.classList.toggle('hidden', logged);
    var out = $('btnLogout'); if (out) out.classList.toggle('hidden', !logged);
    // 同步手机端底部「我的」与独立个人中心页
    var tabMeLabel = $('tabMeLabel');
    if (tabMeLabel) {
      var uname = logged ? String(state.user.username || '') : '';
      var nextLbl = (uname && uname.length <= 6 && uname.indexOf('用户') !== 0) ? uname : '我的';
      if (tabMeLabel.textContent !== nextLbl) {
        tabMeLabel.textContent = nextLbl;
        if (tabLensApi && typeof tabLensApi.refresh === 'function') tabLensApi.refresh();
      }
    }
    var meName = $('meName');
    var hg = logged && state.user.hongguo ? state.user.hongguo : null;
    if (meName) meName.textContent = logged ? state.user.username : '未登录';
    if ($('meBtnRename')) $('meBtnRename').classList.toggle('hidden', !logged);
    if (!logged && $('meRenameRow')) $('meRenameRow').classList.add('hidden');
    if ($('meAuthCard')) $('meAuthCard').classList.toggle('hidden', logged);
    if ($('meHgCard')) $('meHgCard').classList.toggle('hidden', !logged);
    if ($('meBtnQr')) $('meBtnQr').classList.toggle('hidden', logged);
    if ($('meBtnLogin')) $('meBtnLogin').classList.toggle('hidden', logged);
    if ($('meBtnReg')) $('meBtnReg').classList.toggle('hidden', logged);
    if ($('meBtnBindHg')) $('meBtnBindHg').classList.toggle('hidden', !logged || !!hg);
    if ($('meHgRow')) $('meHgRow').classList.toggle('hidden', !hg);
    if ($('meHgBadge') && hg) $('meHgBadge').textContent = hg.nickname;
    if ($('meBtnLogout')) $('meBtnLogout').classList.toggle('hidden', !logged);
    if ($('meBtnToken')) $('meBtnToken').classList.toggle('hidden', !state.tokenRequired);
    if ($('btnQrLogin')) $('btnQrLogin').textContent = hg ? ('红果：' + hg.nickname.slice(0, 8)) : (logged ? '绑定红果扫码' : '红果扫码登录');
    if ($('meStatHistVal')) $('meStatHistVal').textContent = String(histLoad().length);
    if ($('meStatFavVal')) $('meStatFavVal').textContent = String((state.favs || []).length);
    if ($('meStatFollowVal')) $('meStatFollowVal').textContent = String((state.follows || []).length);
  }
  function refreshMe() {
    // 即使 Safari 7 天清掉了 localStorage，只要服务端 90 天 HttpOnly Cookie 仍在，就能自动恢复登录态
    if (!userToken() && !state.hasSessionCookie) { state.user = null; renderAccount(); return Promise.resolve(null); }
    return api('/api/auth/me').then(function (r) {
      state.user = r.user; renderAccount(); return state.user;
    }).catch(function (e) {
      // 只有明确未授权才清登录态，网络抖动不应把用户踢下线。
      if (e && e.code === 'UNAUTHORIZED') { setUserToken(''); state.hasSessionCookie = false; state.user = null; }
      renderAccount(); return null;
    });
  }

  // ---- 红果官方二维码扫码登录 / 绑定 / 官方书架与历史同步 ----
  var qrState = { loginId: '', timer: null, countdown: null, expiresAt: 0, active: false };

  function stopQrPolling(notifyCancel) {
    if (qrState.timer) { clearTimeout(qrState.timer); qrState.timer = null; }
    if (qrState.countdown) { clearInterval(qrState.countdown); qrState.countdown = null; }
    var oldId = qrState.loginId;
    qrState.loginId = '';
    qrState.active = false;
    if (notifyCancel && oldId) {
      postJson('/api/auth/hg/qr/cancel', { loginId: oldId }).catch(function () {});
    }
  }

  function startQrLogin() {
    stopQrPolling(true);
    qrState.active = true;
    var img = $('qrImg'), load = $('qrLoading'), st = $('qrStatus');
    if (img) img.classList.add('hidden');
    if (load) { load.textContent = '正在获取红果官方二维码…'; load.classList.remove('hidden'); }
    if (st) st.textContent = '正在连接红果官方…';
    if ($('authMsg')) { $('authMsg').textContent = ''; $('authMsg').className = 'impmsg'; }
    postJson('/api/auth/hg/qr/start', {}).then(function (r) {
      if (!qrState.active) return;
      qrState.loginId = r.loginId;
      qrState.expiresAt = Date.now() + (Number(r.expiresIn) || 180) * 1000;
      if (img) { img.src = r.image; img.classList.remove('hidden'); }
      if (load) load.classList.add('hidden');
      function updateCountdown(prefix) {
        var left = Math.max(0, Math.ceil((qrState.expiresAt - Date.now()) / 1000));
        if (st) st.textContent = left > 0 ? ((prefix || '请用红果 App 扫码') + '（剩余 ' + left + ' 秒）') : '二维码已过期，请点击刷新';
      }
      updateCountdown('请用红果 App 扫码');
      qrState.countdown = setInterval(function () {
        if (!qrState.active || !qrState.loginId) return;
        if (Date.now() >= qrState.expiresAt) {
          stopQrPolling(false);
          if (st) st.textContent = '二维码已过期，请点击刷新二维码';
          return;
        }
        updateCountdown(qrState.lastPrefix || '请用红果 App 扫码');
      }, 1000);
      qrState.lastPrefix = '请用红果 App 扫码';

      function pollOnce() {
        if (!qrState.active || !qrState.loginId) return;
        var myId = qrState.loginId;
        api('/api/auth/hg/qr/poll', { loginId: myId }).then(function (res) {
          if (!qrState.active || qrState.loginId !== myId) return;
          if (!res || res.status === 'expired') {
            stopQrPolling(false);
            if (st) st.textContent = '二维码已过期，请点击刷新二维码';
            return;
          }
          if (res.status === 'scanned') {
            qrState.lastPrefix = '已扫码，请在红果 App 上点确认';
            updateCountdown(qrState.lastPrefix);
            qrState.timer = setTimeout(pollOnce, 1500);
            return;
          }
          if (res.status === 'signed-in') {
            stopQrPolling(false);
            if (res.token) setUserToken(res.token);
            if (res.user) state.user = res.user;
            state.hasSessionCookie = true;
            renderAccount();
            closeAuth();
            var nick = (res.hongguo && res.hongguo.nickname) || (res.user && res.user.username) || '红果用户';
            toast(res.bound ? ('已绑定红果账号：' + nick) : ('扫码登录成功，欢迎 ' + nick));
            loadRate(); applyRate();
            var afterBoot = !state.contentBooted ? bootAppContent() : Promise.resolve();
            afterBoot.then(function () {
              return Promise.all([mergeServerHistory(), loadFavs(), loadFollows(), syncRateFromServer()])
                .then(function () { return syncOfficialHongguo(true); });
            }).catch(function () {});
            return;
          }
          qrState.timer = setTimeout(pollOnce, 2000);
        }).catch(function (err) {
          if (!qrState.active || qrState.loginId !== myId) return;
          stopQrPolling(false);
          if (st) st.textContent = (err && err.message) || '扫码验证失败，请刷新重试';
          if ($('authMsg')) { $('authMsg').className = 'impmsg err'; $('authMsg').textContent = (err && err.message) || '扫码失败'; }
        });
      }
      qrState.timer = setTimeout(pollOnce, 1800);
    }).catch(function (err) {
      if (!qrState.active) return;
      stopQrPolling(false);
      if (load) { load.textContent = '二维码获取失败'; load.classList.remove('hidden'); }
      if (st) st.textContent = (err && err.message) || '获取红果二维码失败，请重试';
    });
  }

  function syncOfficialHongguo(silent) {
    if (!state.user || !state.user.hongguo) {
      if (!silent) { toast('请先扫码绑定红果官方账号'); openAuth('qr'); }
      return Promise.resolve(null);
    }
    if (!silent) toast('正在同步红果官方书架与观看记录…');
    return Promise.all([
      api('/api/me/hg/favorites', { sync: 1 }).catch(function (e) { return { _err: e, items: [] }; }),
      api('/api/me/hg/history', { sync: 1 }).catch(function (e) { return { _err: e, items: [] }; }),
    ]).then(function (pair) {
      var favRes = pair[0], histRes = pair[1];
      var expired = (favRes._err && favRes._err.code === 'HG_AUTH_EXPIRED') || (histRes._err && histRes._err.code === 'HG_AUTH_EXPIRED');
      if (expired) {
        toast('红果官方登录态已过期，请重新扫码');
        if (!silent) openAuth('qr');
        return null;
      }
      var fCount = (favRes.items || []).length;
      var hCount = (histRes.items || []).length;
      return Promise.all([loadFavs(), mergeServerHistory()]).then(function () {
        updateDetailActions();
        if (fCount || hCount || !silent) {
          toast('同步完成：红果书架 ' + fCount + ' 部、App 历史 ' + hCount + ' 条');
        }
        return { favs: favRes.items || [], history: histRes.items || [] };
      });
    });
  }

  function unbindHongguo() {
    if (!state.user || !state.user.hongguo) return;
    if (!window.confirm('解绑红果官方账号？站内已保存的观看记录和收藏不会删除。')) return;
    deleteJson('/api/me/hg').then(function () {
      if (state.user) state.user.hongguo = null;
      renderAccount();
      toast('已解绑红果官方账号');
    }).catch(function (e) { toast((e && e.message) || '解绑失败'); });
  }

  function openAuth(mode) {
    $('authModal').classList.remove('hidden');
    $('authMsg').textContent = ''; $('authMsg').className = 'impmsg';
    setAuthMode(mode || 'qr');
    if (authMode !== 'qr') setTimeout(function () { try { $('authUser').focus(); } catch (e) {} }, 30);
  }
  function setAuthMode(mode) {
    authMode = mode;
    var isQr = mode === 'qr';
    if (!isQr) stopQrPolling(true);
    var binding = isQr && !!state.user;
    $('authTitle').textContent = isQr ? (binding ? '绑定红果官方账号' : '红果扫码登录') : (mode === 'register' ? '注册账号' : '密码登录');
    $('btnAuthOk').textContent = mode === 'register' ? '注册并登录' : '登录';
    $('btnAuthOk').classList.toggle('hidden', isQr);
    if ($('authQrPane')) $('authQrPane').classList.toggle('hidden', !isQr);
    if ($('authPassPane')) $('authPassPane').classList.toggle('hidden', isQr);
    if ($('tabQr')) $('tabQr').classList.toggle('active', isQr);
    $('tabLogin').classList.toggle('active', mode === 'login');
    $('tabRegister').classList.toggle('active', mode === 'register');
    if (isQr) startQrLogin();
  }
  function closeAuth() { stopQrPolling(true); $('authModal').classList.add('hidden'); }
  // ---- 访问口令门 ----
  // 装到桌面的 PWA 从图标打开没有地址栏，localStorage 一旦被清（或换了域名/端口）
  // 就会满屏 401 且无处输入口令。这里给一个输入框：填对 → 记住 → 重载。
  function showGate(msg) {
    var m = $('gateModal'); if (!m) return;
    m.classList.remove('hidden');
    var saved = readToken() || state.tokenValid;
    $('gateMsg').className = 'impmsg' + (msg ? ' err' : '');
    $('gateMsg').textContent = msg || '';
    $('btnGateClear').classList.toggle('hidden', !saved);
    $('gateHint').textContent = saved
      ? '访问口令无效，请重新输入'
      : '请输入访问口令';
    $('gateInput').value = '';
    try { $('gateInput').focus(); } catch (e) {}
  }
  function closeGate() { $('gateModal').classList.add('hidden'); }
  function submitGate() {
    var v = $('gateInput').value.trim();
    if (!v) { $('gateMsg').className = 'impmsg err'; $('gateMsg').textContent = '请填写访问口令'; return; }
    setAccessToken(v);
    $('gateMsg').className = 'impmsg'; $('gateMsg').textContent = '正在验证…';
    // 用 /api/sources 试一次：口令通过后服务端会自动下发 90 天 HttpOnly Cookie，之后重载。
    fetch('/api/sources', { credentials: 'same-origin', headers: { Authorization: 'Bearer ' + v, Accept: 'application/json' }, cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) { clearAccessToken(); throw new Error('访问口令不正确'); }
        if (!r.ok) throw new Error('服务返回 HTTP ' + r.status);
        location.reload();
      })
      .catch(function (e) {
        $('gateMsg').className = 'impmsg err';
        $('gateMsg').textContent = (e && e.message) || '验证失败，请重试';
      });
  }
  function clearGateToken() {
    clearAccessToken();
    fetch('/api/token/clear', { method: 'POST', credentials: 'same-origin' })
      .catch(function () {})
      .then(function () { location.reload(); });
  }

  function doAuth() {
    var username = $('authUser').value.trim(), pw = $('authPass').value;
    if (!username || !pw) { $('authMsg').className = 'impmsg err'; $('authMsg').textContent = '请填写用户名和密码'; return; }
    $('btnAuthOk').disabled = true;
    $('authMsg').className = 'impmsg'; $('authMsg').textContent = authMode === 'register' ? '注册中…' : '登录中…';
    var body = { username: username }; body[PW_FIELD] = pw;
    var p = authMode === 'register' ? postJson('/api/auth/register', body) : postJson('/api/auth/login', body);
    p.then(function (r) {
      setUserToken(r.token); state.user = r.user; state.hasSessionCookie = true;
      $('authPass').value = '';
      renderAccount(); closeAuth(); toast('欢迎，' + r.user.username);
      loadRate(); applyRate(); // 切换到该账号自己的倍速偏好（本地缓存），随后用服务端校正
      var afterBoot = !state.contentBooted ? bootAppContent() : Promise.resolve();
      return afterBoot.then(function () {
        return Promise.all([mergeServerHistory(), loadFavs(), loadFollows(), syncRateFromServer()]).then(function () { checkUpdates(true, true); });
      });
    }).catch(function (e) {
      if (e && e.code === 'TOKEN_REQUIRED') {
        // 登录也被访问口令拦住了：引导去填口令，别让人以为是自己账号密码错。
        $('authMsg').className = 'impmsg err';
        $('authMsg').textContent = '本站需要访问口令，请先填写口令';
        showGate('本站需要访问口令，填写后才能登录');
        return;
      }
      $('authMsg').className = 'impmsg err'; $('authMsg').textContent = e.message || '操作失败';
    }).then(function () { $('btnAuthOk').disabled = false; });
  }
  function logout() {
    postJson('/api/auth/logout', {}).catch(function () {}).then(function () {
      setUserToken(''); state.user = null; state.hasSessionCookie = false; state.favs = []; state.follows = []; setFollowBadge(0);
      loadRate(); applyRate(); // 退出后回到未登录（访客）的倍速偏好
      renderAccount(); updateDetailActions();
      if (state.loginRequired) {
        state.contentBooted = false;
        closePlayer();
        showLoginWall(true);
        toast('已退出登录，请扫码重新登录');
      } else {
        toast('已退出登录（本机观看记录仍保留）');
      }
    });
  }

  // 观看历史同步：登录后把本地与服务器记录按时间合并，并把本地新记录补推上去
  var pushTimer = 0, pushQueue = null, pushLast = 0;
  var PUSH_INTERVAL = 30000;
  function schedulePush(entry, immediate) {
    if (!state.user || !entry) return;
    pushQueue = entry;
    var delay = 900;
    if (!immediate) {
      // 观看中每 5 秒都会更新进度，本地仍实时保存，但远端同步节流到 30 秒一次。
      var since = Date.now() - pushLast;
      delay = since >= PUSH_INTERVAL ? 900 : PUSH_INTERVAL - since;
    }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushTimer = 0;
      var e = pushQueue; pushQueue = null;
      if (e) { pushLast = Date.now(); pushHistory(e); }
    }, delay);
  }
  function pushHistory(e) {
    if (!state.user || !e) return Promise.resolve();
    return putJson('/api/me/history', {
      source: e.source, id: e.id, title: e.title, cover: e.cover,
      lineIdx: e.lineIdx, lineName: e.lineName, epIdx: e.epIdx, epName: e.epName,
      pos: e.pos, dur: e.dur, at: e.at || Date.now(),
    }).catch(function () {});
  }
  // W-05：登录补推改用小并发队列（最多 3 路），失败重试一次并汇总一条提示，
  // 避免一次 100 个并发 PUT 把弱网/限流打满、还静默失败。
  function pushHistoryStrict(e) {
    return putJson('/api/me/history', {
      source: e.source, id: e.id, title: e.title, cover: e.cover,
      lineIdx: e.lineIdx, lineName: e.lineName, epIdx: e.epIdx, epName: e.epName,
      pos: e.pos, dur: e.dur, at: e.at || Date.now(),
    }).then(function () { return true; }, function () { return false; });
  }
  function backfillHistory(entries) {
    var queue = (entries || []).slice(), failed = 0, CONC = 3;
    function worker() {
      if (!queue.length) return Promise.resolve();
      var e = queue.shift();
      return pushHistoryStrict(e).then(function (ok) {
        if (ok) return;
        return pushHistoryStrict(e).then(function (ok2) { if (!ok2) failed += 1; });
      }).then(worker);
    }
    var runners = [];
    for (var i = 0; i < Math.min(CONC, queue.length); i++) runners.push(worker());
    return Promise.all(runners).then(function () {
      if (failed) toast('有 ' + failed + ' 条观看记录同步失败，切换网络后下次登录会自动补推');
    });
  }
  function mergeServerHistory() {
    if (!state.user) return Promise.resolve([]);
    return api('/api/me/history', { limit: 100 }).then(function (r) {
      var server = r.items || [];
      var local = histLoad();
      var byKey = {};
      local.forEach(function (e) { byKey[histKey(e.source, e.id)] = e; });
      server.forEach(function (s) {
        var k = histKey(s.source, s.id), cur = byKey[k];
        if (!cur || (s.at || 0) > (cur.at || 0)) byKey[k] = s;
      });
      // 服务器缺失或更旧的本地记录补推（限并发队列，不再 100 并发）
      var pending = [];
      local.forEach(function (e) {
        var s = null;
        for (var i = 0; i < server.length; i++) if (histKey(server[i].source, server[i].id) === histKey(e.source, e.id)) { s = server[i]; break; }
        if (!s || (e.at || 0) > (s.at || 0)) pending.push(e);
      });
      if (pending.length) backfillHistory(pending);
      var merged = Object.keys(byKey).map(function (k) { return byKey[k]; })
        .sort(function (a, b) { return (b.at || 0) - (a.at || 0); }).slice(0, HIST_MAX);
      histStore(merged);
      if (state.detail) { renderEps(state.detail, state.line); updateResumeBar(state.detail); }
      renderUpNextShelf();
      syncTvHeroPlayLabel();
      return merged;
    }).catch(function () { return []; });
  }

  // ---- 收藏 ----
  function favKey(source, id) { return (source || '') + '|' + id; }
  function isFav(source, id) { var k = favKey(source, id); return (state.favs || []).some(function (f) { return favKey(f.source, f.id) === k; }); }
  function loadFavs() {
    if (!state.user) { state.favs = []; syncTvHeroFav(); return Promise.resolve([]); }
    return api('/api/me/favorites').then(function (r) { state.favs = r.items || []; syncTvHeroFav(); return state.favs; })
      .catch(function () { return state.favs || []; });
  }
  function toggleFav(item) {
    if (!state.user) { toast('登录后可收藏，并在多设备间同步'); openAuth('login'); return Promise.resolve(); }
    if (isFav(item.source, item.id)) return removeFav(item, true);
    return postJson('/api/me/favorites', {
      source: item.source, id: item.id, title: item.title, cover: item.cover, remarks: item.remarks || '',
    }).then(function () {
      state.favs.unshift({ source: item.source, id: item.id, title: item.title, cover: item.cover, remarks: item.remarks || '', at: Date.now() });
      updateDetailActions(); syncTvHeroFav(); if (!$('favModal').classList.contains('hidden')) renderFavs();
      toast('已收藏');
    }).catch(function (e) { toast(e.message); });
  }
  function removeFav(it, silent) {
    // source 为空时 URL 会出现空路径段（/api/me/favorites//id），后端正则匹配不上直接 404。
    var src = it.source || state.viewSource || (state.source === '__all' ? '' : state.source);
    if (!src) { toast('缺少数据源信息，无法取消收藏'); return Promise.resolve(); }
    return deleteJson('/api/me/favorites/' + encodeURIComponent(src) + '/' + encodeURIComponent(it.id)).then(function () {
      var k = favKey(it.source, it.id);
      state.favs = (state.favs || []).filter(function (f) { return favKey(f.source, f.id) !== k; });
      updateDetailActions(); syncTvHeroFav(); if (!$('favModal').classList.contains('hidden')) renderFavs();
      if (!silent) toast('已取消收藏');
    }).catch(function (e) { toast(e.message); });
  }

  // ---- 追剧提醒 ----
  function isFollow(source, id) { var k = favKey(source, id); return (state.follows || []).some(function (f) { return favKey(f.source, f.id) === k; }); }
  function loadFollows() {
    if (!state.user) { state.follows = []; return Promise.resolve([]); }
    return api('/api/me/follows').then(function (r) { state.follows = r.items || []; return state.follows; })
      .catch(function () { return state.follows || []; });
  }
  function toggleFollow(item) {
    if (!state.user) { toast('登录后可追更，有新集时提醒你'); openAuth('login'); return Promise.resolve(); }
    if (isFollow(item.source, item.id)) return removeFollow(item, true);
    return postJson('/api/me/follows', {
      source: item.source, id: item.id, title: item.title, cover: item.cover,
    }).then(function () {
      state.follows.unshift({ source: item.source, id: item.id, title: item.title, cover: item.cover, epCount: 0, at: Date.now() });
      updateDetailActions(); if (!$('followModal').classList.contains('hidden')) renderFollows();
      toast('已加入追剧，有新集会提醒你');
      checkUpdates(true, true);
    }).catch(function (e) { toast(e.message); });
  }
  function removeFollow(it, silent) {
    var src = it.source || state.viewSource || (state.source === '__all' ? '' : state.source);
    if (!src) { toast('缺少数据源信息，无法取消追更'); return Promise.resolve(); }
    return deleteJson('/api/me/follows/' + encodeURIComponent(src) + '/' + encodeURIComponent(it.id)).then(function () {
      var k = favKey(it.source, it.id);
      state.follows = (state.follows || []).filter(function (f) { return favKey(f.source, f.id) !== k; });
      updateDetailActions(); if (!$('followModal').classList.contains('hidden')) renderFollows();
      if (!silent) toast('已取消追更');
    }).catch(function (e) { toast(e.message); });
  }
  function setFollowBadge(n) {
    var b = $('followBadge'); if (!b) return;
    if (n > 0) { b.textContent = String(n); b.classList.remove('hidden'); }
    else { b.textContent = ''; b.classList.add('hidden'); }
    // 「历史」菜单收起时用一个小圆点提示有新集
    var dot = $('menuHistDot'); if (dot) dot.classList.toggle('hidden', !(n > 0));
    var tdot = $('tabWatchDot'); if (tdot) tdot.classList.toggle('hidden', !(n > 0));
  }
  // 两个触发源（定时轮询 + 打开追更面板）可能同时打进来；共用一个在飞 Promise，
  // 避免重复请求上游、也避免两次结果互相覆盖徽标。
  var updatesInflight = null;
  function checkUpdates(force, silent) {
    if (!state.user) return Promise.resolve([]);
    if (updatesInflight) {
      // P3(W-15)：in-flight 合并会丢掉 force；本次需要 force 就等当前请求结束后再跑一次。
      if (force) return updatesInflight.then(function () { return checkUpdates(true, silent); }, function () { return checkUpdates(true, silent); });
      return updatesInflight;
    }
    updatesInflight = fetchUpdates(force, silent).then(function (ups) {
      updatesInflight = null;
      return ups;
    }, function () {
      updatesInflight = null;
      return [];
    });
    return updatesInflight;
  }
  function fetchUpdates(force, silent) {
    return api('/api/me/follows/updates', force ? { force: 1 } : {}).then(function (r) {
      if (r.follows) state.follows = r.follows;
      var ups = r.updates || [];
      // 徽标按本次结果无条件刷新：没有更新时必须把旧数字清掉，
      // 否则「3 集更新」会一直挂在顶栏上（后台轮询只会返回增量）。
      var total = 0;
      ups.forEach(function (u) { total += (u.added || 0); });
      setFollowBadge(total);
      if (ups.length) {
        toast('追剧更新：' + ups.map(function (u) { return '《' + (u.title || u.id) + '》更新 ' + u.added + ' 集'; }).join('；'));
        if (!$('followModal').classList.contains('hidden')) renderFollows();
      } else if (force && !silent) {
        toast('追剧暂无更新');
      }
      return ups;
    }).catch(function () { return []; });
  }

  function setBtnLabel(btn, text) {
    if (!btn) return;
    var lbl = btn.querySelector('.btn-lbl');
    if (lbl) lbl.textContent = text;
    else btn.textContent = text;
  }
  function updateDetailActions() {
    var d = state.detail; if (!d || !$('dFav')) return;
    var src = state.viewSource, fav = $('dFav'), fo = $('dFollow');
    var playNow = $('dPlayNow');
    if (playNow) {
      var h = histGet(src, d.id);
      if (h && h.epIdx >= 0) setBtnLabel(playNow, '继续看 ' + (h.epName || ('第 ' + (h.epIdx + 1) + ' 集')));
      else setBtnLabel(playNow, '立即播放');
    }
    if (!state.user) {
      setBtnLabel(fav, '收藏'); setBtnLabel(fo, '追更');
      fav.classList.remove('on'); fo.classList.remove('on');
      if (typeof syncReelOverlay === 'function') syncReelOverlay();
      return;
    }
    var isF = isFav(src, d.id), isW = isFollow(src, d.id);
    setBtnLabel(fav, isF ? '已收藏' : '收藏'); fav.classList.toggle('on', isF);
    setBtnLabel(fo, isW ? '追更中' : '追更'); fo.classList.toggle('on', isW);
    if (typeof syncReelOverlay === 'function') syncReelOverlay();
  }
  function detailItem() {
    var d = state.detail;
    return { source: state.viewSource, id: d.id, title: d.title, cover: d.cover, remarks: d.remarks || '' };
  }

  var favModalTab = 'local';
  function setFavTab(tab) {
    favModalTab = tab;
    if ($('favTabLocal')) $('favTabLocal').classList.toggle('active', tab === 'local');
    if ($('favTabHg')) $('favTabHg').classList.toggle('active', tab === 'hg');
    if ($('btnFavSyncHg')) $('btnFavSyncHg').classList.toggle('hidden', tab !== 'hg');
    if ($('favHint')) {
      $('favHint').textContent = tab === 'hg'
        ? '直接拉取你扫码绑定的红果 App「我的 → 收藏」书架（点击可播放，刷新时自动合并进本站收藏）。'
        : '收藏保存在服务端，换设备登录后依然在。';
    }
    if (tab === 'hg') loadOfficialFavsModal();
    else loadFavs().then(renderFavs).catch(function (e) { toast(e.message); });
  }
  function loadOfficialFavsModal() {
    var box = $('favList'); if (!box) return;
    if (!state.user || !state.user.hongguo) {
      box.textContent = '';
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = '尚未绑定红果官方账号。点击「📱 红果扫码」扫码后即可同步你在红果 App 收藏的剧集。';
      var b = document.createElement('button'); b.className = 'btn mini'; b.style.marginTop = '10px'; b.textContent = '📱 立即扫码绑定';
      b.addEventListener('click', function () { closeFavs(); openAuth('qr'); });
      box.appendChild(em); box.appendChild(b);
      return;
    }
    box.textContent = '';
    var ld = document.createElement('div'); ld.className = 'srcloading'; ld.textContent = '正在从红果官方同步书架…';
    box.appendChild(ld);
    api('/api/me/hg/favorites', { sync: 1 }).then(function (r) {
      renderMediaList('favList', (r && r.items) || [], 'hgfav');
      loadFavs().then(updateDetailActions);
    }).catch(function (e) {
      box.textContent = '';
      var errEl = document.createElement('div'); errEl.className = 'srcloading';
      errEl.textContent = '同步失败：' + ((e && e.message) || '请稍后重试');
      box.appendChild(errEl);
      if (e && e.code === 'HG_AUTH_EXPIRED') {
        var rb = document.createElement('button'); rb.className = 'btn mini'; rb.style.marginTop = '10px'; rb.textContent = '重新扫码';
        rb.addEventListener('click', function () { closeFavs(); openAuth('qr'); });
        box.appendChild(rb);
      }
    });
  }
  function openFavs() {
    if (!state.user) { toast('登录后可查看收藏，支持红果扫码登录'); openAuth('qr'); return; }
    $('favModal').classList.remove('hidden');
    setFavTab('local');
  }
  function closeFavs() { $('favModal').classList.add('hidden'); }
  function renderFavs() { renderMediaList('favList', state.favs || [], 'fav'); }
  function openFollows() {
    if (!state.user) { toast('登录后可查看追剧提醒'); openAuth('login'); return; }
    $('followModal').classList.remove('hidden');
    loadFollows().then(function () { renderFollows(); return checkUpdates(false, true); }).catch(function (e) { toast(e.message); });
  }
  function closeFollows() { $('followModal').classList.add('hidden'); }
  function renderFollows() { renderMediaList('followList', state.follows || [], 'follow'); }

  function renderMediaList(boxId, items, kind) {
    var box = $(boxId); if (!box) return;
    box.textContent = '';
    if (!items.length) {
      var em = document.createElement('div'); em.className = 'watch-empty';
      em.textContent = kind === 'hgfav'
        ? '暂无官方收藏'
        : (kind === 'fav' ? '暂无收藏' : '暂无追更');
      box.appendChild(em); return;
    }
    // 收藏 / 红果官方书架：红果同款 3 列简洁海报墙（点封面直接打开，右上角极简 ✕ 取消收藏）
    if (kind === 'fav' || kind === 'hgfav') {
      var grid = document.createElement('div'); grid.className = 'shelf-grid';
      items.forEach(function (it, idx) {
        var card = document.createElement('div'); card.className = 'shelf-card';
        if (idx < 12) {
          card.classList.add('card-anim');
          card.style.setProperty('--card-i', String(idx));
        }
        var wrap = document.createElement('div'); wrap.className = 'shelf-poster-wrap';
        var img = document.createElement('img');
        img.className = 'shelf-poster';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        img.alt = it.title || '';
        var original = it.cover || '';
        img.src = posterUrl(original);
        img.onerror = function () {
          if (!state.directPlay && original && img.src.indexOf('/api/media') === -1) img.src = authUrl('/api/media?u=' + encodeURIComponent(original));
          else if (img.src !== PLACEHOLDER) img.src = PLACEHOLDER;
        };
        wrap.appendChild(img);
        if (it.remarks) {
          var rem = document.createElement('div'); rem.className = 'shelf-rem'; rem.textContent = it.remarks;
          wrap.appendChild(rem);
        }
        if (kind === 'fav') {
          var delBtn = document.createElement('button');
          delBtn.type = 'button'; delBtn.className = 'shelf-del'; delBtn.title = '取消收藏'; delBtn.setAttribute('aria-label', '取消收藏');
          delBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>';
          delBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            removeFav(it).then(function () {
              if (boxId === 'watchBody') renderWatchView();
              else renderMediaList(boxId, state.favs, kind);
            });
          });
          wrap.appendChild(delBtn);
        }
        var title = document.createElement('div'); title.className = 'shelf-title'; title.textContent = it.title || it.id;
        card.appendChild(wrap); card.appendChild(title);
        card.addEventListener('click', function () { closeFavs(); closeFollows(); openDetail(it.id, it.source || ''); });
        grid.appendChild(card);
      });
      box.appendChild(grid);
      return;
    }
    // 追更列表：精简紧凑行（点击整行直接打开，右侧只留小巧 ✕ 取消追更）
    items.forEach(function (it, idx) {
      var row = document.createElement('div'); row.className = 'histrow';
      if (idx < 10) {
        row.classList.add('watch-row-anim');
        row.style.setProperty('--row-i', String(idx));
      }
      row.appendChild(makeCover(it.cover));
      var info = document.createElement('div'); info.className = 'histinfo';
      var t = document.createElement('div'); t.className = 'histtitle'; t.textContent = it.title || it.id;
      var sub = document.createElement('div'); sub.className = 'histsub';
      sub.textContent = '已收录 ' + (it.epCount || 0) + ' 集 · 追更于 ' + ago(it.at);
      info.appendChild(t); info.appendChild(sub); row.appendChild(info);
      var acts = document.createElement('div'); acts.className = 'histacts';
      var del = document.createElement('button');
      del.type = 'button'; del.className = 'icon-del-btn'; del.title = '取消追更'; del.setAttribute('aria-label', '取消追更');
      del.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        removeFollow(it).then(function () {
          if (boxId === 'watchBody') renderWatchView();
          else renderMediaList(boxId, state.follows, kind);
        });
      });
      acts.appendChild(del);
      row.appendChild(acts);
      row.addEventListener('click', function () { closeFavs(); closeFollows(); openDetail(it.id, it.source || ''); });
      box.appendChild(row);
    });
  }


  function fmtDur(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var mm = (h ? (m < 10 ? '0' + m : m) : m);
    return (h ? h + ':' : '') + mm + ':' + (s < 10 ? '0' + s : s);
  }
  function ago(ts) {
    var d = Math.max(0, Date.now() - (ts || 0)) / 1000;
    if (d < 60) return '刚刚';
    if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
    if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
    if (d < 86400 * 30) return Math.floor(d / 86400) + ' 天前';
    return new Date(ts).toLocaleDateString();
  }


  function toast(msg) {
    var t = $('toast'); t.textContent = msg;
    t.classList.remove('hidden', 'toast-pop');
    void t.offsetWidth;
    t.classList.add('toast-pop');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.add('hidden'); }, 3200);
  }

  // 顶部两条横幅（公告 + 播放通道告警）共用一个容器，都隐藏时把容器也收起，避免占位。
  function syncBanners() {
    var wrap = $('banners'); if (!wrap) return;
    var any = !$('healthBar').classList.contains('hidden') || !$('notice').classList.contains('hidden');
    wrap.classList.toggle('hidden', !any);
  }
  function showNotice(text) {
    var n = $('notice');
    if (!text) { n.classList.add('hidden'); n.textContent = ''; syncBanners(); return; }
    n.textContent = text; n.classList.remove('hidden'); syncBanners();
  }

  // 空态区统一入口：文案 + 可选小字说明 + 可选「重试」按钮。
  // 断网/请求失败/无结果都走这里，保证占位文案一定被替换掉、并且能一键回到当前动作。
  function setEmptyState(text, opts) {
    var el = $('empty'); if (!el) return;
    opts = opts || {};
    el.textContent = '';
    var msg = document.createElement('div'); msg.className = 'emptymsg';
    msg.textContent = text || '';
    el.appendChild(msg);
    if (opts.note) {
      var note = document.createElement('div'); note.className = 'emptynote';
      note.textContent = opts.note;
      el.appendChild(note);
    }
    if (typeof opts.retry === 'function') {
      var bar = document.createElement('div'); bar.className = 'emptyacts';
      var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn ghost mini';
      btn.textContent = opts.retryText || '重试';
      btn.addEventListener('click', function () { el.classList.add('hidden'); opts.retry(); });
      bar.appendChild(btn); el.appendChild(bar);
    }
    el.classList.remove('hidden');
  }
  function clearEmptyState() {
    var el = $('empty');
    if (!el) return;
    el.classList.add('hidden'); el.textContent = '';
  }

  // ---- 播放通道健康横幅（/api/alerts）----
  // 与 #notice 分开：聚合搜索的进度提示很频繁，混在一条里会互相覆盖。
  function renderHealthBar(s) {
    var el = $('healthBar'); if (!el) return;
    if (!s || !s.enabled || s.status === 'ok' || s.status === 'unknown') {
      el.classList.add('hidden'); el.textContent = ''; syncBanners();
      return;
    }
    var txt = s.status === 'down'
      ? '红果播放通道不可用：' + (s.reason || '上游异常') + '。可点播放器里的「换数据源」，或直接换一部剧。'
      : '红果官网播放通道异常，已回落到备用通道' + (s.channel === 'app' ? '（画质可能降低）' : '') + '。';
    el.textContent = txt;
    el.classList.remove('hidden'); syncBanners();
  }
  function loadHealth() {
    if (state.loginRequired && !state.user) return Promise.resolve();
    return api('/api/alerts').then(renderHealthBar).catch(function () {});
  }

  function posterUrl(src) { return src || PLACEHOLDER; }
  // P3(W-17)：历史/收藏封面统一走 makeCover，保证 referrerPolicy='no-referrer' 与兜底一致。
  function makeCover(src) {
    var img = document.createElement('img');
    img.className = 'histcover';
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    var original = src || '';
    img.src = posterUrl(original);
    // 与卡片一致：直连失败时再走本站图片代理，防盗链图床的海报才不会一直占位。
    img.onerror = function () {
      if (!state.directPlay && original && img.src.indexOf('/api/media') === -1) img.src = authUrl('/api/media?u=' + encodeURIComponent(original));
      else if (img.src !== PLACEHOLDER) img.src = PLACEHOLDER;
    };
    return img;
  }

  function tagList(tags) {
    if (Array.isArray(tags)) return tags.map(function (t) { return String(t || '').trim(); }).filter(Boolean);
    if (typeof tags === 'string') return tags.split(/[\/,，|]/).map(function (t) { return String(t || '').trim(); }).filter(Boolean);
    return [];
  }

  function renderTagEls(box, tags, cls, max) {
    var list = tagList(tags).slice(0, max || 30);
    box.textContent = '';
    list.forEach(function (text) {
      var el = document.createElement('span'); el.className = cls; el.textContent = text; box.appendChild(el);
    });
    box.classList.toggle('hidden', !list.length);
    return list.length;
  }

  function renderSkeleton(grid, count) {
    if (!grid) return;
    grid.textContent = '';
    var n = count || 12;
    for (var i = 0; i < n; i++) {
      var sk = document.createElement('div');
      sk.className = 'skel-card';
      sk.setAttribute('aria-hidden', 'true');
      var p = document.createElement('div'); p.className = 'skel-poster';
      var l1 = document.createElement('div'); l1.className = 'skel-line';
      var l2 = document.createElement('div'); l2.className = 'skel-line short';
      sk.appendChild(p); sk.appendChild(l1); sk.appendChild(l2);
      grid.appendChild(sk);
    }
  }

  function clearSkeleton(grid) {
    if (!grid) return;
    var skels = grid.querySelectorAll('.skel-card');
    for (var i = 0; i < skels.length; i++) {
      if (skels[i].parentNode) skels[i].parentNode.removeChild(skels[i]);
    }
  }

  function makeCard(item, animIdx) {
    var card = document.createElement('div'); card.className = 'card';
    if (typeof animIdx === 'number' && animIdx >= 0 && animIdx < 12) {
      card.classList.add('card-anim');
      card.style.setProperty('--card-i', String(animIdx));
    }
    // 卡片带上是哪条数据、来自哪个源：便于排障与快速切源后的结果核对
    card.dataset.id = item.id == null ? '' : String(item.id);
    card.dataset.source = item.source || '';
    var pwrap = document.createElement('div'); pwrap.className = 'poster-wrap';
    var img = document.createElement('img'); img.className = 'poster'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
    img.alt = item.title || '';
    var original = item.cover || '';
    var markLoaded = function () { img.classList.add('loaded'); };
    img.onload = markLoaded;
    img.onerror = function () {
      if (!state.directPlay && original && img.src.indexOf('/api/media') === -1) img.src = authUrl('/api/media?u=' + encodeURIComponent(original));
      else { if (img.src !== PLACEHOLDER) img.src = PLACEHOLDER; markLoaded(); }
    };
    img.src = posterUrl(original);
    if (img.complete && img.naturalWidth > 0) markLoaded();
    pwrap.appendChild(img);
    if (item.sourceName) {
      var badge = document.createElement('div'); badge.className = 'cbadge'; badge.textContent = item.sourceName;
      pwrap.appendChild(badge);
    }
    if (item.score && Number(item.score) > 0) {
      var sb = document.createElement('div'); sb.className = 'scorebadge';
      sb.textContent = '★ ' + Number(item.score).toFixed(1);
      pwrap.appendChild(sb);
    } else if (item.badge) {
      var hb = document.createElement('div'); hb.className = 'hotbadge';
      hb.textContent = item.badge;
      pwrap.appendChild(hb);
    }
    if ((item.heat || item.genreTag) && item.remarks) {
      var epTag = document.createElement('div'); epTag.className = 'poster-ep';
      epTag.textContent = item.remarks;
      pwrap.appendChild(epTag);
    }
    var body = document.createElement('div'); body.className = 'cbody';
    var t = document.createElement('div'); t.className = 'ctitle'; t.textContent = item.title || '未命名';
    var r = document.createElement('div');
    if (item.heat || item.genreTag) {
      r.className = 'crem cheat';
      if (item.heat) {
        var fIco = document.createElement('span');
        fIco.className = 'heat-ico';
        fIco.setAttribute('aria-hidden', 'true');
        fIco.innerHTML = '<svg class="ui-ico" viewBox="0 0 24 24" width="11.5" height="11.5" fill="currentColor"><path d="M12.3 2.2c2.9 3 5.7 5.8 5.7 10a6 6 0 1 1-12 0c0-2.4 1.1-4.5 2.5-6.2.1 1.6 1 2.6 2 3-.2-2.8.6-5.1 1.8-6.8z"/></svg>';
        r.appendChild(fIco);
      }
      r.appendChild(document.createTextNode((item.heat || '') + (item.heat && item.genreTag ? ' · ' : '') + (item.genreTag || '')));
    } else {
      r.className = 'crem';
      r.textContent = item.remarks || '';
    }
    body.appendChild(t); body.appendChild(r);
    var ct = document.createElement('div'); ct.className = 'ctags';
    var tagCount = renderTagEls(ct, item.tags, 'ctag', item.reason ? 2 : 3);
    if (item.reason) {
      var reasonEl = document.createElement('span');
      reasonEl.className = 'ctag reason';
      reasonEl.textContent = item.reason;
      ct.appendChild(reasonEl); ct.classList.remove('hidden'); tagCount += 1;
    }
    if (tagCount) body.appendChild(ct);
    card.appendChild(pwrap); card.appendChild(body);
    card.addEventListener('click', function () { openDetail(item.id, item.source || ''); });
    return card;
  }

  function renderItems(items, append) {
    var grid = $('grid');
    items = items || [];
    clearSkeleton(grid);
    // 新一次列表渲染（不是翻页追加）代表换了视图：自动补页预算与上一页签名都按新会话重置
    if (!append) { autoBudget = 0; state.lastPageSig = pageSig(items); }
    if (!append) grid.textContent = '';
    else {
      // 翻页去重兜底：源忽略 page 参数时会把同一批反复返回，已经渲染过的 id 不再追加，
      // 否则页面会出现重复卡片，看起来像「同一页被加了两次」。
      // 去重键必须带 source：聚合搜索下不同源可能撞 id，只按 id 会把合法结果误删。
      var seen = {};
      Array.prototype.forEach.call(grid.children, function (c) {
        if (c && c.dataset && c.dataset.id) seen[(c.dataset.source || '') + '|' + c.dataset.id] = 1;
      });
      items = items.filter(function (it) {
        var key = it && it.id != null ? String(it.id) : '';
        if (!key) return true;
        var k = (it.source || '') + '|' + key;
        if (seen[k]) return false;
        seen[k] = 1;
        return true;
      });
    }
    items.forEach(function (it, idx) { grid.appendChild(makeCard(it, append ? -1 : idx)); });
    if (!append) {
      renderTvHero(items);
      renderUpNextShelf();
      syncTvGridHead();
    }
    // 有结果就必须收起空态/占位；搜索进行中不要用「没有内容」盖住「搜索中…」
    if (grid.querySelector('.card')) clearEmptyState();
    else if (!state.searching) setEmptyState('没有内容');
    $('btnMore').classList.toggle('hidden', !state.hasMore);
    // 结果不足一屏时不会产生滚动，IntersectionObserver 也不会再次触发，
    // 这里主动补一次「是否已到底」的判定，让后续分页能继续加载。
    // 定时器要带上视图令牌：视图已经换掉时不能再替新视图翻页（否则会把新视图的页码推错）。
    var token = reqSeq;
    if (state.hasMore && items.length) setTimeout(function () { if (token === reqSeq) maybeAutoMore(); }, 700);
  }

  function renderChips() {
    var box = $('chips'); box.textContent = '';
    if (!state.classes.length) return;
    var activeBtn = null;
    state.classes.forEach(function (c) {
      var b = document.createElement('button');
      var isAct = state.tid === c.id;
      b.className = 'chip' + (isAct ? ' active' : '');
      b.textContent = c.name;
      b.addEventListener('click', function () { loadCategory(c.id); });
      box.appendChild(b);
      if (isAct) activeBtn = b;
    });
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      try { activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (e) {}
    }
  }

  function scrollBoxMetrics() {
    var box = $('appScroll');
    if (box) {
      var st = window.getComputedStyle(box);
      if (st && (st.overflowY === 'auto' || st.overflowY === 'scroll')) {
        return { top: box.scrollTop, height: box.clientHeight, scrollHeight: box.scrollHeight };
      }
    }
    var doc = document.scrollingElement || document.documentElement;
    return { top: window.pageYOffset || doc.scrollTop || 0, height: window.innerHeight, scrollHeight: doc.scrollHeight };
  }

  function scrollViewTop() {
    var box = $('appScroll');
    if (box && box.scrollTop) box.scrollTop = 0;
    window.scrollTo(0, 0);
  }

  // ---- 手机返回键 / 边缘右滑路由栈（History API pushState / popstate） ----
  var navSeq = 0;
  var navIgnorePops = 0;
  var navPopHandling = false;
  try { history.replaceState({ hgRoot: true }, '', location.href); } catch (e) {}

  function pushNavLayer(layer, replace) {
    if (navPopHandling) return;
    try {
      var curSt = history.state;
      if (curSt && curSt.hgLayer === layer) return;
      var nextSt = { hgLayer: layer, seq: ++navSeq };
      if (replace && curSt && curSt.hgLayer) history.replaceState(nextSt, '', location.href);
      else history.pushState(nextSt, '', location.href);
    } catch (e) {}
  }

  function popNavLayer(expected) {
    if (navPopHandling) return;
    try {
      if (history.state && history.state.hgLayer === expected) {
        navIgnorePops += 1;
        history.back();
      }
    } catch (e) {}
  }

  function setView(view) {
    var prev = state.view || 'home';
    var changed = prev !== view;
    if (view === 'detail' && prev !== 'detail') state.prevView = prev;
    state.view = view;
    if (view === 'home' || view === 'detail' || view === 'watch' || view === 'filter' || view === 'me') state.mode = view;
    var map = { home: $('main'), filter: $('filterView'), watch: $('watchView'), me: $('meView'), detail: $('detail') };
    for (var k in map) {
      if (!map[k]) continue;
      map[k].classList.toggle('hidden', k !== view);
    }
    if (changed) {
      if (view === 'detail') {
        pushNavLayer('detail', false);
      } else if (prev === 'detail') {
        if (!navPopHandling && history.state && history.state.hgLayer === 'detail') {
          popNavLayer('detail');
        }
      } else if (view === 'filter' || view === 'watch' || view === 'me') {
        pushNavLayer('subview', prev === 'filter' || prev === 'watch' || prev === 'me');
      } else if (view === 'home' && (prev === 'filter' || prev === 'watch' || prev === 'me')) {
        if (!navPopHandling && history.state && history.state.hgLayer === 'subview') {
          popNavLayer('subview');
        }
      }
      if (map[view]) {
        map[view].classList.remove('view-enter');
        void map[view].offsetWidth;
        map[view].classList.add('view-enter');
      }
      if (view === 'home') {
        renderUpNextShelf();
        syncTvHeroPlayLabel();
      } else if (view === 'watch') {
        requestAnimationFrame(function () {
          if (watchTabsApi) watchTabsApi.refresh();
          if (watchSrcApi) watchSrcApi.refresh();
        });
      } else if (view === 'me') {
        requestAnimationFrame(function () {
          if (themeSegApi) themeSegApi.refresh();
        });
      }
    }
    scheduleBarToneSync(true);
    setTimeout(function () { scheduleBarToneSync(true); }, 140);
  }

  function loadSources() {
    return api('/api/sources').then(function (r) {
      state.sources = r.sources || [];
      state.source = r.active || (state.sources[0] && state.sources[0].id) || '';
      var sel = $('sourceSelect'); sel.textContent = '';
      state.sources.forEach(function (s) {
        var o = document.createElement('option'); o.value = s.id;
        o.textContent = s.name + (s.type === 'builtin' ? '' : ' · JS') + '  v' + s.version;
        if (s.id === state.source) o.selected = true;
        sel.appendChild(o);
      });
      var all = document.createElement('option'); all.value = '__all';
      all.textContent = '🔎 全部源（聚合搜索）';
      if (state.source === '__all') all.selected = true;
      sel.appendChild(all);
      // 菜单标题只写「源」，当前源名放进 tooltip，避免顶栏过长
      var mb = $('btnMenuSource');
      if (mb) {
        var cur = state.sources.filter(function (s) { return s.id === state.source; })[0];
        mb.title = '源：' + (state.source === '__all' ? '全部源（聚合搜索）' : (cur ? cur.name : state.source));
      }
    });
  }

  function loadHome() {
    setView('home'); setNav('home'); showNotice('');
    state.searching = false;   // 离开搜索视图后「搜索中」不再有效，别让它压住后续空态
    state.hasMore = false;     // 先关掉上一视图的分页：否则底部哨兵会在新视图请求还没回来时替它翻页
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'home'; state.tid = ''; state.q = ''; state.page = 1;
    if (state.source === '__all') {
      $('grid').textContent = ''; $('chips').textContent = ''; $('btnMore').classList.add('hidden');
      state.classes = []; state.items = []; state.hasMore = false;
      setEmptyState('「全部源」模式只用于聚合搜索：输入关键词回车，会同时检索所有已启用的源。');
      return;
    }
    $('btnMore').classList.add('hidden');
    clearEmptyState();
    renderSkeleton($('grid'), 12);
    return api('/api/home', { source: cur(), page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) return;              // 已切走：整包丢弃
      state.failedAction = null;
      state.classes = r.classes || [];
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      renderChips();
      renderItems(state.items, false);
      if (!state.items.length && state.classes.length) {
        return loadCategory(state.classes[0].id);
      }
      if (!state.items.length) setEmptyState('这个源没有返回任何内容', { retry: loadHome });
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = loadHome;
      showError(e);
    });
  }

  function loadCategory(tid) {
    setView('home'); setNav(''); showNotice('');
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = []; state.mode = 'category'; state.tid = tid; state.page = 1; state.q = '';
    hideTvHero();
    if ($('upNextShelf')) $('upNextShelf').classList.add('hidden');
    syncTvGridHead();
    renderChips();
    clearEmptyState(); renderSkeleton($('grid'), 12); $('btnMore').classList.add('hidden');
    return api('/api/category', { source: cur(), tid: tid, page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      renderItems(state.items, false);
      if (!state.items.length) {
        setEmptyState('该分类暂无内容', { note: searchNote(r), retry: function () { loadCategory(tid); } });
      }
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = function () { loadCategory(tid); };
      showError(e);
    });
  }

  function loadMore() {
    if (state.loadingMore || !state.hasMore) return Promise.resolve();
    state.loadingMore = true;
    if (state.mode === 'search' && state.aggregate) {
      // 聚合搜索按源各自翻页，失败源不推进页码，下次滚动自动重试同一页。
      setAutoMore(true);
      return aggFetchPage(true);
    }
    // 翻页不推进「视图令牌」：令牌属于当前视图（首页/分类/搜索…），只有切视图才换号。
    // 旧实现翻页也取号，会把所属视图的 seq 顶掉，导致该视图的收尾逻辑（如清「搜索中…」）被误判过期。
    var viewSeq = reqSeq;
    state.page += 1;
    var p = state.page;
    var req;
    if (state.mode === 'recommend') req = api('/api/recommend', { page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else if (state.mode === 'search') req = api('/api/search', { source: cur(), q: state.q, page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else if (state.mode === 'category') req = api('/api/category', { source: cur(), tid: state.tid, page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else req = api('/api/home', { source: cur(), page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    $('btnMore').classList.add('hidden');
    setAutoMore(true);
    var done = function () { state.loadingMore = false; setAutoMore(false); };
    return req.then(function (r) {
      if (viewSeq !== reqSeq) { done(); return; }   // 翻页途中切走了：丢弃，别把旧源混进来
      var incoming = r.items || [];
      // P1(#2) 去重兜底：源忽略 page 参数时会反复返回同一批（hasMore 恒真），
      // 连续两页 id 集合完全相同即判定到底，避免无限请求。
      var sig = pageSig(incoming);
      var samePage = !!sig && sig === state.lastPageSig;
      if (incoming.length) state.lastPageSig = sig;
      // 空列表仍报 hasMore=true 的源也要强制收尾。
      state.hasMore = (incoming.length && !!r.hasMore && !samePage) ? true : false;
      if (samePage) {
        state.hasMore = false;
        $('btnMore').classList.add('hidden');
      }
      renderItems(incoming, true);
      if (state.mode === 'search' && (r.fallback || r.note)) showNotice(searchNote(r));
      done();
    }).catch(function (e) {
      if (viewSeq === reqSeq) state.page -= 1;
      done();
      if (viewSeq === reqSeq) {
        state.failedAction = loadMore;
        // 翻页失败时把「加载更多」还回去，否则按钮被藏起来后只能靠滚动或重进页面重试。
        if ($('grid').children.length) $('btnMore').classList.remove('hidden');
        showError(e);
      }
    });
  }

  // ---- 推荐页（红果各榜单按真实评分合并排序） ----
  function loadRecommend() {
    setView('home'); setNav('recommend'); showNotice('');
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'recommend'; state.tid = ''; state.q = ''; state.page = 1; state.classes = [];
    $('chips').textContent = ''; $('btnMore').classList.add('hidden');
    clearEmptyState();
    renderSkeleton($('grid'), 12);
    setAutoMore(true);
    state.loadingMore = true;
    return api('/api/recommend', { page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) { state.loadingMore = false; setAutoMore(false); return; }
      state.failedAction = null;
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      state.loadingMore = false; setAutoMore(false);
      renderItems(state.items, false);
      if (!state.items.length) setEmptyState('推荐暂不可用', { retry: loadRecommend });
    }).catch(function (e) {
      state.loadingMore = false; setAutoMore(false);
      if (!isCurrent(seq)) return;
      state.failedAction = loadRecommend;
      showError(e);
    });
  }

  // ---- 猜你喜欢（基于观看历史：协同过滤 + 相似内容 + 热门兜底） ----
  function forYouNote(r) {
    var b = (r && r.basis) || {};
    var head = '✨ 猜你喜欢：';
    if (b.mode === 'hg_personal') return head + '已同步你的红果官方账号个性推荐，并结合观看记录智能排序。';
    if (b.mode === 'collab') return head + '根据你的 ' + b.seeds + ' 部观看记录，找到 ' + b.coUsers + ' 位看剧口味相近的用户，推荐他们也在追的剧。';
    if (b.mode === 'similar') return head + '根据你的 ' + b.seeds + ' 部观看记录推荐相似题材（暂无可参考的共同观看数据）。';
    if (b.seeds) return head + '根据你的 ' + b.seeds + ' 部观看记录暂时没找到相近的剧，先补一些热门；多看几部后推荐会更准。';
    return head + '还没有观看记录，先给你热门榜单；看几部之后这里会变成专属推荐。';
  }
  function loadForYou() {
    setView('home'); setNav('foryou'); showNotice('');
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    var act = function () { loadForYou(); };
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'foryou'; state.tid = ''; state.q = ''; state.page = 1; state.classes = [];
    hideTvHero();
    if ($('upNextShelf')) $('upNextShelf').classList.add('hidden');
    syncTvGridHead();
    $('chips').textContent = ''; $('btnMore').classList.add('hidden');
    clearEmptyState();
    renderSkeleton($('grid'), 12);
    setAutoMore(false); state.loadingMore = true;
    // 未登录时把本地观看历史作为种子；登录后服务端以账号历史为准（跨设备同一份结果）。
    var seeds = histLoad().slice(0, 8).map(function (e) {
      return { source: e.source, id: e.id, title: e.title, cover: e.cover };
    });
    // P3(#7)：无论 0 结果 / 失败 / 超时，占位「正在为你挑选…」都必须被真实空态替换掉。
    var done = function () { state.loadingMore = false; setAutoMore(false); };
    return postJson('/api/for-you', { seeds: seeds }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      done();
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.items = (r && r.items) || [];
      renderItems(state.items, false);
      showNotice(forYouNote(r));
      if (!state.items.length) {
        setEmptyState('还没有足够数据，先看热门', { note: '多看几部之后这里会变成专属推荐。', retry: act, retryText: '重新加载' });
      }
    }).catch(function (e) {
      done();
      if (!isCurrent(seq)) return;
      state.failedAction = act;
      showError(e);
    });
  }

  function setNav(id) {
    var topItems = [
      { el: $('btnHome'), id: 'home' },
      { el: $('btnFilter'), id: 'filter' },
      { el: $('btnRecommend'), id: 'recommend' },
      { el: $('btnForYou'), id: 'foryou' }
    ];
    var topIdx = -1;
    for (var ni = 0; ni < topItems.length; ni++) {
      var isOn = id === topItems[ni].id;
      if (isOn) topIdx = ni;
      if (topItems[ni].el) {
        topItems[ni].el.classList.toggle('active', isOn);
        topItems[ni].el.setAttribute('aria-selected', isOn ? 'true' : 'false');
      }
    }
    var topNavEl = $('topNav');
    if (topNavEl) topNavEl.classList.toggle('lg-nav-idle', topIdx < 0);
    if (topIdx >= 0 && topNavApi && typeof topNavApi.setIndex === 'function') {
      topNavApi.setIndex(topIdx, false);
    }
    var homeTabOn = id === 'home' || id === 'filter' || (!id && state.view === 'home');
    var tabs = [
      { el: $('tabHome'), on: homeTabOn },
      { el: $('tabRec'), on: id === 'recommend' },
      { el: $('tabForYou'), on: id === 'foryou' },
      { el: $('tabWatch'), on: id === 'watch' },
      { el: $('tabMe'), on: id === 'me' }
    ];
    var activeIdx = 0;
    for (var ti = 0; ti < tabs.length; ti++) {
      if (tabs[ti].on) activeIdx = ti;
      if (tabs[ti].el) {
        tabs[ti].el.classList.toggle('active', tabs[ti].on);
        tabs[ti].el.setAttribute('aria-selected', tabs[ti].on ? 'true' : 'false');
      }
    }
    if (tabLensApi && typeof tabLensApi.setIndex === 'function') {
      tabLensApi.setIndex(activeIdx, false);
    }
  }

  function setAutoMore(show) {
    var el = $('autoMore');
    if (el) el.classList.toggle('hidden', !show);
  }

  // 划到底部自动加载下一页；分页按钮仍保留作为兜底
  var AUTO_MODES = { home: 1, category: 1, search: 1, recommend: 1 };
  var autoLockAt = 0;
  // 结果不足一屏时会连续自动补页；给个上限，避免源忽略 page 参数时无限自增。
  // P1(#2)：预算按「本次列表会话」计，滚动事件不再重置它（旧实现一滚动就归零 → 上限形同虚设）；
  // 只有用户显式点「加载更多」才会再续一次预算。
  var AUTO_BUDGET_MAX = 5;
  var autoBudget = 0;

  // 一页结果的 id 集合签名：连续两页完全相同 → 源忽略了 page 参数，直接判定到底。
  function pageSig(items) {
    return (items || []).map(function (it) {
      return (it && it.source ? it.source : '') + '|' + (it && it.id != null ? it.id : '');
    }).sort().join('\u0001');
  }

  // 空态「重试」按钮 / 断网恢复都走这里：重跑当前视图对应的动作。
  function retryCurrent() {
    if (state.mode === 'search' && state.q) { $('q').value = state.q; return doSearch(); }
    if (state.mode === 'category' && state.tid) return loadCategory(state.tid);
    if (state.mode === 'recommend') return loadRecommend();
    if (state.mode === 'foryou') return loadForYou();
    return loadHome();
  }

  function maybeAutoMore() {
    if (!AUTO_MODES[state.mode] || !state.hasMore || state.loadingMore) return;
    if (!$('detail').classList.contains('hidden')) return;
    // 结果少时页面撑不满一屏（没有滚动条），此时也算「到底」，否则第二页永远加载不出来
    var m = scrollBoxMetrics();
    var fits = m.scrollHeight <= m.height + 200;
    if (!fits && m.height + m.top < m.scrollHeight - 600) return;
    if (Date.now() - autoLockAt < 600) return;
    if (autoBudget >= AUTO_BUDGET_MAX) return;
    autoLockAt = Date.now();
    autoBudget += 1;
    loadMore();
  }

  function searchNote(r) {
    if (!r) return '';
    // 服务端新契约：note / fallbackReason 直接给的是人话，优先透传。
    if (r.note) return r.note;
    if (r.fallbackReason) return '提示：' + r.fallbackReason;
    if (!r.fallback) return '';
    // 旧行为：官网 JSON 搜索不可用时走推荐池兜底
    return '该源未按关键词检索，以下为源返回的热门内容' + (r.poolSize ? '（推荐池 ' + r.poolSize + ' 部）' : '') +
      (r.error ? '；原因：' + r.error : '') + '。切换到 JS 源可获得完整搜索。';
  }

  // ---- 多源聚合搜索：并发请求各源，谁先返回先展示，慢源不阻塞整体 ----
  function aggSources() {
    return (state.sources || []).filter(function (s) { return s && s.id; });
  }

  function aggNote() {
    var gs = state.aggGroups || [];
    if (!gs.length) return '聚合搜索：没有可用的源';
    var loaded = gs.filter(function (g) { return !g.loading; }).length;
    var total = gs.reduce(function (n, g) { return n + (g.count || 0); }, 0);
    var parts = gs.filter(function (g) { return g.count > 0; })
      .map(function (g) { return g.name + ' ' + g.count + ' 条' + (g.fallback ? '（推荐池）' : ''); });
    var bad = gs.filter(function (g) { return g.error; });
    var txt = '聚合搜索：已返回 ' + loaded + '/' + gs.length + ' 个源，共 ' + total + ' 条';
    if (parts.length) txt += '（' + parts.join('，') + '）';
    if (bad.length) {
      txt += '；' + bad.length + ' 个源本次请求失败：' + bad.map(function (g) { return g.name + '（' + g.error + '）'; }).join('，');
      txt += '，可点「重试」重新加载';
    }
    if (loaded < gs.length) txt += ' · 加载中…';
    return txt;
  }

  function startAggSearch(q, append) {
    var list = aggSources();
    state.aggregate = true;
    if (!append) {
      // 每个源维护自己的页码：慢源/失败源不会因为别家翻页而跳页。
      state.aggGroups = list.map(function (s) {
        return { id: s.id, name: s.name || s.id, page: 0, hasMore: true, count: 0, error: '', loading: true, items: [], sig: '', fallback: false, note: '' };
      });
      state.hasMore = false;
    }
    if (!list.length) {
      state.aggregate = false;
      state.searching = false;
      setEmptyState('没有可用于聚合搜索的源', { retry: retryCurrent });
      return Promise.resolve();
    }
    return aggFetchPage(!!append);
  }

  // 聚合搜索翻页：按每个源自己的 page+1 请求，互不牵连。
  function aggFetchPage(append) {
    // 聚合翻页同样不换视图令牌：它是当前搜索视图的一部分。
    var viewSeq = reqSeq;
    var groups = state.aggGroups || [];
    var attempted = 0;
    var failed = 0;
    groups.forEach(function (g) { if (!append || g.hasMore) { g.loading = true; if (!append) { g.error = ''; g.note = ''; } } });
    showNotice(aggNote());
    var jobs = groups.map(function (g) {
      if (append && !g.hasMore) { g.loading = false; return Promise.resolve(); }
      var next = (g.page || 0) + 1;
      attempted += 1;
      return api('/api/search', { source: g.id, q: state.q, page: next }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
        if (viewSeq !== reqSeq) return;
        var incoming = (r.items || []).map(function (it) {
          return Object.assign({}, it, { source: g.id, sourceName: g.name });
        });
        // 与单源一致：连续两页 id 集合完全相同 → 该源忽略 page，判定到底。
        var sig = pageSig(incoming);
        var samePage = !!sig && sig === g.sig;
        if (incoming.length) g.sig = sig;
        g.loading = false; g.error = ''; g.page = next;
        // 空列表却仍报 hasMore 的源强制收尾，避免无限翻页。
        g.hasMore = (incoming.length && !!r.hasMore && !samePage);
        g.fallback = !!r.fallback;
        if (searchNote(r)) g.note = g.name + '：' + searchNote(r);
        // 只在真正新增时才累加：同一源返回重复条目（换页不换内容）会让「共 N 条」
        // 比列表实际条数多，页脚与提示条就对不上了。
        var seen = {};
        (g.items || []).forEach(function (it) { seen[(it.source || '') + '|' + it.id] = 1; });
        var fresh = incoming.filter(function (it) {
          var key = (it.source || '') + '|' + it.id;
          if (seen[key]) return false;
          seen[key] = 1;
          return true;
        });
        g.count += fresh.length;
        g.items = (g.items || []).concat(fresh);
        if (incoming.length) renderItems(incoming, true);
      }).catch(function (e) {
        if (viewSeq !== reqSeq) return;
        g.loading = false;
        failed += 1;
        // 失败不推进 g.page，下次滚动仍从同一页重试。
        // P2(W-08)：翻页（append）阶段的失败也要记录，否则用户以为「没有更多了」。
        g.error = (e && e.message ? e.message : '请求失败');
      }).then(function () {
        if (viewSeq === reqSeq) showNotice(aggNote());
      });
    });
    return Promise.all(jobs).then(function () {
      if (viewSeq !== reqSeq) {
        // 视图已被切走：本次聚合的渲染全部作废，但 loadingMore 必须复位，
        // 否则它永远停在 true，之后所有翻页点击都会被开头的守卫吞掉。
        state.loadingMore = false;
        setAutoMore(false);
        return { attempted: attempted, failed: failed };
      }
      state.searching = false;
      state.page = groups.reduce(function (n, g) { return Math.max(n, g.page || 0); }, 0);
      state.hasMore = groups.some(function (g) { return g.hasMore; });
      $('btnMore').classList.toggle('hidden', !state.hasMore);
      // 任何源返回了 fallback/note（未按关键词检索）都要如实告诉用户，而不是伪装成搜索结果。
      var notes = groups.filter(function (g) { return g.note; }).map(function (g) { return g.note; });
      if (!$('grid').querySelector('.card')) {
        setEmptyState('没有找到「' + state.q + '」，试试别的词或换源', {
          note: notes.length ? notes.slice(0, 3).join('；') : '',
          retry: retryCurrent
        });
      } else if (notes.length) {
        showNotice('部分源未按关键词检索 —— ' + notes.slice(0, 3).join('；'));
      }
      state.loadingMore = false;
      setAutoMore(false);
      return { attempted: attempted, failed: failed };
    });
  }

  function doSearch() {
    var q = $('q').value.trim();
    if (!q) { loadHome(); return; }
    var seq = nextReq();
    setView('home'); setNav(''); showNotice('');
    state.mode = 'search'; state.q = q; state.page = 1; state.tid = '';
    state.searching = true;
    hideTvHero();
    if ($('upNextShelf')) $('upNextShelf').classList.add('hidden');
    syncTvGridHead();
    // 同样先关分页：清空列表会让底部哨兵立刻进入视口，若沿用上一视图的 hasMore，
    // 它会抢先替这次搜索翻第 2 页（旧 bug：搜索还没回来就先发了 page=2）。
    state.hasMore = false;
    $('chips').textContent = ''; state.items = []; $('btnMore').classList.add('hidden');
    clearEmptyState();
    renderSkeleton($('grid'), 9);
    if (cur() === '__all') { state.failedAction = retryCurrent; startAggSearch(q, false); return; }
    state.aggregate = false; state.aggGroups = [];
    // P1(#3)：搜索结束（成功/失败/超时）必须清掉「搜索中…」占位，并给出明确状态。
    api('/api/search', { source: cur(), q: q, page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.hasMore = !!r.hasMore;
      state.items = r.items || [];
      renderItems(state.items, false);
      var note = searchNote(r);
      showNotice(note);
      if (!state.items.length) {
        setEmptyState('没有找到「' + q + '」，试试别的词或换源', { note: note, retry: retryCurrent });
      }
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = retryCurrent;
      showError(e);
    }).then(function () {
      // finally：无论上面走哪个分支，都保证占位被替换掉（禁止「搜索中…」常驻）
      if (!isCurrent(seq)) return;
      state.searching = false;
      var el = $('empty');
      if (el && !el.classList.contains('hidden') && el.textContent.indexOf('搜索中') !== -1) {
        setEmptyState('没有找到「' + q + '」，试试别的词或换源', { retry: retryCurrent });
      }
    });
  }

  function openDetail(id, src) {
    // 取视图令牌：连点两部剧时，慢响应晚到会被判过期丢弃，避免「点 A 显示 B」。
    var seq = nextReq();
    state.viewSource = src || (state.source === '__all' ? '' : cur());
    state.detail = null;
    setView('detail');
    $('dTitle').textContent = '加载中…'; $('dMeta').textContent = ''; $('dDesc').textContent = ''; $('dTags').textContent = '';
    $('dCover').src = PLACEHOLDER; $('dEps').textContent = ''; $('dLines').textContent = '';
    $('dSeasons').textContent = ''; $('dSeasons').classList.add('hidden');
    if ($('dEpTotal')) { $('dEpTotal').textContent = ''; $('dEpTotal').classList.add('hidden'); }
    if ($('dHeroBg')) { $('dHeroBg').style.backgroundImage = ''; $('dHeroBg').classList.remove('ready'); }
    api('/api/detail', { source: state.viewSource, id: id }).then(function (d) {
      if (!isCurrent(seq)) return;
      state.detail = d; state.line = 0;
      if (d.source) state.viewSource = d.source;
      $('dTitle').textContent = d.title || '未命名';
      $('dMeta').textContent = d.remarks || '';
      renderTagEls($('dTags'), d.tags, 'dtag');
      $('dDesc').textContent = d.desc || '';
      var cover = d.cover || '';
      var finalCover = posterUrl(cover);
      $('dCover').src = finalCover;
      if ($('dHeroBg') && cover) {
        var safeBg = finalCover.replace(/["'()\\]/g, '');
        $('dHeroBg').style.backgroundImage = 'url("' + safeBg + '")';
        $('dHeroBg').classList.add('ready');
      }
      $('dCover').onerror = function () {
        if (!state.directPlay && cover && $('dCover').src.indexOf('/api/media') === -1) $('dCover').src = authUrl('/api/media?u=' + encodeURIComponent(cover));
        else $('dCover').src = PLACEHOLDER;
      };
      renderSeasons(d); renderLines(d); renderEps(d, 0);
      updateResumeBar(d); updateDetailActions();
      var pr = state.pendingResume; state.pendingResume = null;
      if (pr && pr.id === d.id) playEpisode(pr.lineIdx || 0, pr.epIdx || 0, pr.pos || 0);
      var pp = state.pendingPlay; state.pendingPlay = null;
      if (pp !== null && pp !== undefined && !(pr && pr.id === d.id)) playEpisode(0, pp, 0);
      scrollViewTop();
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.pendingResume = null; state.pendingPlay = null;
      $('dTitle').textContent = '打开失败';
      showError(e);
    });
  }

  // 季选择器：只有一季时不显示（老片/单季剧不引入多余 UI）。
  // 季在上游是不共享 id 的独立作品，所以切季 = 换 id 重新拉详情；
  // openDetail 已有 nextReq/isCurrent 防错播，历史键 source|id 让每季进度天然隔离。
  function renderSeasons(d) {
    var box = $('dSeasons'); if (!box) return;
    box.textContent = '';
    var list = Array.isArray(d.seasons) ? d.seasons : [];
    if (list.length <= 1) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    var label = document.createElement('span');
    label.className = 'seasons-label';
    label.textContent = '季';
    box.appendChild(label);
    list.forEach(function (s) {
      var b = document.createElement('button');
      var suffix = s.episodes ? '（' + s.episodes + '）' : (s.status ? '（' + s.status + '）' : '');
      b.className = 'chip season' + (s.current ? ' active' : '') + (s.playable ? '' : ' disabled');
      b.textContent = (s.season ? '第' + s.season + '季' : (s.title || '未命名季')) + suffix;
      b.title = (s.title || '') + (s.remarks ? ' · ' + s.remarks : '') + (s.status ? ' · ' + s.status : '');
      if (s.current || !s.playable) b.disabled = true;
      else b.addEventListener('click', function () { switchSeason(s.id, s.season); });
      box.appendChild(b);
    });
  }

  function switchSeason(id, season) {
    if (!id) return;
    if (state.detail && String(state.detail.id) === String(id)) return;
    toast('正在切换到第 ' + (season || '') + '季…');
    openDetail(String(id), state.viewSource);
  }

  function renderLines(d) {
    var box = $('dLines'); box.textContent = '';
    if (!d.lines || d.lines.length <= 1) return;
    d.lines.forEach(function (l, i) {
      var b = document.createElement('button');
      b.className = 'chip' + (i === state.line ? ' active' : '');
      b.textContent = l.name + '（' + l.episodes.length + '）';
      b.addEventListener('click', function () { state.line = i; renderLines(d); renderEps(d, i); });
      box.appendChild(b);
    });
  }

  function renderEps(d, lineIdx) {
    var box = $('dEps'); box.textContent = '';
    var line = d.lines && d.lines[lineIdx];
    if (!line) return;
    if ($('dEpTotal')) {
      var cnt = line.episodes ? line.episodes.length : 0;
      $('dEpTotal').textContent = cnt ? ('共 ' + cnt + ' 集') : '';
      $('dEpTotal').classList.toggle('hidden', !cnt);
    }
    var h = histGet(state.viewSource, d.id);
    line.episodes.forEach(function (ep, i) {
      var cls = 'ep';
      if (h && h.lineIdx === lineIdx) {
        if (i === h.epIdx) cls += ' current';
        else if (i < h.epIdx) cls += ' seen';
      }
      var b = document.createElement('button'); b.className = cls; b.textContent = ep.name || ('第 ' + (i + 1) + ' 集');
      b.title = ep.name || '';
      b.addEventListener('click', function () { playEpisode(lineIdx, i); });
      box.appendChild(b);
    });
  }

  // 当前集高亮统一用 .current（renderEps 也用这一套），旧的 .active 会和历史渲染出的
  // .current 同时存在，出现「两集都是当前集」。已看集同步用 .seen。
  function markActiveEp(lineIdx, epIdx) {
    var kids = $('dEps').children;
    var sameLine = state.line === lineIdx;
    for (var i = 0; i < kids.length; i++) {
      kids[i].classList.toggle('current', sameLine && i === epIdx);
      kids[i].classList.toggle('seen', sameLine && i < epIdx);
    }
  }

  // recovering=true 表示这是假结束后的自动恢复：保留「每集只恢复一次」标志，防止恢复→再假结束的死循环。
  function playEpisode(lineIdx, epIdx, startAt, auto, recovering) {
    var autoNext = auto === true;
    var d = state.detail; if (!d) return;
    var line = d.lines[lineIdx]; if (!line) return;
    var ep = line.episodes[epIdx]; if (!ep) return;
    state.autoNextLatch = false;
    if (!recovering) state.falseEndRecovered = false; // 换集/手动重播才重置；自动恢复保留一次性标志
    state.lastPos = Math.max(0, Math.floor(startAt || 0));
    state.line = lineIdx; state.epIdx = epIdx;
    var playKey = episodePlayKey(lineIdx, epIdx);
    var prefetched = readPrefetchedPlay(playKey);
    var playerOpen = !$('player').classList.contains('hidden');
    $('pTitle').textContent = (d.title || '');
    // 预取已命中时 openPlayer 会紧接着同步执行一次 syncReelOverlay，跳过重复 DOM 更新
    if (!prefetched && typeof syncReelOverlay === 'function') syncReelOverlay();
    if (typeof clearDanmaku === 'function') clearDanmaku();
    if (!autoNext && !prefetched) toast('正在解析播放地址…');
    var mySeq = ++playSeq;
    // 将百集选集 DOM 遍历、localStorage 序列化写盘与弹幕拉取移出切集首帧关键路径
    var runSideEffects = function () {
      if (mySeq !== playSeq || state.detail !== d) return;
      markActiveEp(lineIdx, epIdx);
      if (typeof loadEpisodeDanmaku === 'function') loadEpisodeDanmaku(String(d.id || ''), String(ep.id || ''));
      histTouch({
        source: state.viewSource, id: d.id, title: d.title, cover: d.cover,
        lineIdx: lineIdx, lineName: line.name, epIdx: epIdx, epName: ep.name,
        pos: Math.max(0, Math.floor(startAt || 0)),
        dur: (histGet(state.viewSource, d.id) || {}).dur || 0
      });
      updateResumeBar(d);
    };
    if (playerOpen) setTimeout(runSideEffects, 60);
    else runSideEffects();
    (prefetched ? Promise.resolve(prefetched) : api('/api/play', { source: state.viewSource, flag: line.flag, id: ep.id })).then(function (r) {
      // 过期响应（用户又点了别的集/关了播放器）直接丢弃，避免「点 A 播 B」。
      if (mySeq !== playSeq || state.detail !== d) return;
      openPlayer(r.url, r.type, startAt, autoNext, r.quality, r);
    }).catch(function (e) {
      if (mySeq !== playSeq || state.detail !== d) return;
      var msg = (e && e.message) || '未知错误';
      if (autoNext) toast('下一集播放失败：' + msg);
      else { toast('播放失败：' + msg); showPlayerError(msg); }
    });
  }

  // ---- 倍速（记住选择；登录后随账号跨设备同步到服务端） ----
  var RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
  var RATE_KEY = 'hg_rate_v1';
  // 未登录用同一 key；登录后按账号隔离成 <key>:u<id>，避免同一浏览器不同账号串味。
  function rateKey() { return state.user ? (RATE_KEY + ':u' + state.user.id) : RATE_KEY; }
  function readLocalRate() {
    var raw = '';
    try { raw = localStorage.getItem(rateKey()) || ''; } catch (e) { /* 隐私模式 / localStorage 被禁用 */ }
    var r = parseFloat(raw);
    return (isFinite(r) && RATES.indexOf(r) !== -1) ? r : null;
  }
  function writeLocalRate(r) { try { localStorage.setItem(rateKey(), String(r)); } catch (e) {} }
  // 读本地缓存；从没存过（首次 / 缓存被清空）就回落到 1.0×。
  function loadRate() {
    var r = readLocalRate();
    state.rate = (r == null) ? 1 : r;
    return state.rate;
  }
  function rateLabel(r) { return (r === 1 ? '1.0' : String(r)) + '×'; }
  function applyRate() {
    var v = $('video');
    try { v.playbackRate = state.rate; } catch (e) {}
    syncHlsBuffer();
    var txt = $('reelRateTxt') || $('btnRate');
    if (txt) txt.textContent = rateLabel(state.rate);
    var btn = $('btnRate');
    if (btn) btn.classList.toggle('on', state.rate !== 1);
    var row = $('psRateRow');
    if (row) {
      row.querySelectorAll('.ps-rate-btn').forEach(function (b) {
        b.classList.toggle('active', Number(b.dataset.rate) === state.rate);
      });
    }
  }
  function pushRate(r) {
    if (!state.user) return;
    putJson('/api/me/prefs', { rate: r }).catch(function () {});
  }
  // 登录后以服务端为准：服务端有记录就套用它（跨设备一致），没有就把本机当前倍速存上去。
  function syncRateFromServer() {
    if (!state.user) return Promise.resolve();
    return api('/api/me/prefs').then(function (res) {
      var srv = res && res.prefs ? Number(res.prefs.rate) : NaN;
      if (RATES.indexOf(srv) !== -1) { state.rate = srv; writeLocalRate(srv); applyRate(); }
      else pushRate(state.rate);
    }).catch(function () {});
  }
  function setRate(r) {
    state.rate = r;
    writeLocalRate(r);
    applyRate();
    toast('倍速 ' + rateLabel(r));
    pushRate(r);
  }
  function cycleRate(dir) {
    var i = RATES.indexOf(state.rate);
    // 倍速列表首尾相接：2× 再点回到 0.5×，0.5× 反向回到 2×；未知值先归一到 1×。
    if (i < 0) { setRate(1); return; }
    i = (i + (dir || 1) + RATES.length) % RATES.length;
    setRate(RATES[i]);
  }

  // ---- HEVC 能力探测 ----
  // 红果官方高清档全部是 HEVC(hvc1)，Chrome 在 Windows 上默认不能解码，会直接报
  // MEDIA_ERR_SRC_NOT_SUPPORTED。先探测能力，能省掉一次必然失败的起播；
  // 用户也可以用 localStorage hg_hevc=1/0 手动覆盖（例如装了 HEVC 扩展的 Edge）。
  var HEVC_KEY = 'hg_hevc';
  var HEVC_CODECS = ['video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hev1.1.6.L120.90"'];
  // 只有一份实现：统一走 probeHevcCap，避免两处判定逻辑分叉（一处 some、一处只看首个 codec）。
  function hevcSupported() { return probeHevcCap(false); }
  function optionByKey(key) {
    var opts = state.qualityOptions || [];
    for (var i = 0; i < opts.length; i++) if (opts[i].key === key) return opts[i];
    return null;
  }
  // P2(#4)：启动时就把 HEVC 能力探测好（state.hevcCap），清晰度菜单构建时直接可用，
  // 不必等到第一次起播才知道本机能不能解 HEVC。
  function probeHevcCap(force) {
    if (!force && state.hevcCap != null) return state.hevcCap;
    var ok = false;
    var forced = null;
    try { forced = localStorage.getItem(HEVC_KEY); } catch (e) { /* 隐私模式 */ }
    if (forced === '1') ok = true;
    else if (forced === '0') ok = false;   // 显式覆盖优先，不再被下面的 canPlayType 兜底翻回 true
    else {
      try {
        var msCtor = window.MediaSource || window.ManagedMediaSource;
        if (msCtor && msCtor.isTypeSupported) {
          ok = HEVC_CODECS.some(function (c) { return msCtor.isTypeSupported(c); });
        }
      } catch (e) { ok = false; }
      if (!ok) {
        // isTypeSupported 说不行时再用 canPlayType 兜一次（部分平台只实现了后者）
        try {
          var probe = document.createElement('video');
          ok = !!(probe.canPlayType && HEVC_CODECS.some(function (c) { return probe.canPlayType(c) === 'probably'; }));
        } catch (e) { ok = false; }
      }
    }
    state.hevcCap = ok;
    return ok;
  }

  // 档位可播性判定：codec 为 vvc/hevc 时可能本机解不了，但服务端 transcode:true 表示
  // 该档位会被转码成 H.264（浏览器能播），此时仍可点。
  // 返回 { dead, badge, title }：dead=true 表示置灰不可点。
  function qualityGate(o) {
    if (!o) return { dead: false, badge: '', title: '' };
    // 「自动（最高）」按最高档判定：服务端 auto 等价于最高档，本机解不了最高档时同样置灰，
    // 否则在无 HEVC 的浏览器里会默认起播必然黑屏的 HEVC 档。
    if (o.key === 'auto') {
      var best = (state.qualityOptions || []).filter(function (x) { return x.key !== 'auto'; })[0];
      if (best) {
        var bg = qualityGate(best);
        if (bg.dead) return { dead: true, badge: '本机不支持最高档', title: '最高档「' + best.label + '」' + bg.badge + '，请选择其它清晰度' };
      }
      return { dead: false, badge: '', title: '' };
    }
    var codec = String(o.codec || '').toLowerCase();
    var transcoded = o.transcode === true;
    if (codec === 'vvc') {
      if (transcoded) return { dead: false, badge: '服务端转码', title: '原片为 H.266(VVC)，由服务端转码为 H.264 播放' };
      return { dead: true, badge: 'H.266 浏览器不支持', title: 'H.266(VVC) 编码浏览器无法解码，且服务端未提供转码' };
    }
    if (codec === 'hevc') {
      if (transcoded) return { dead: false, badge: '服务端转码', title: '该档位由服务端转码为 H.264 后播放' };
      if (!hevcSupported()) return { dead: true, badge: 'HEVC·本机不支持', title: '本机浏览器不支持 HEVC(hvc1) 解码，该档位无法播放' };
      return { dead: false, badge: '', title: '' };
    }
    return { dead: false, badge: '', title: '' };
  }
  // 默认起播档位：高清优先——始终选「自动（最高）」，不按设备/网络自动降分辨率。
  // 只有最高档本机确实解不了时，才退到本机可播的最高档；360P 兼容永远只做最后兜底。
  function defaultPlayableOption() {
    var opts = (state.qualityOptions || []).filter(function (o) { return o.url && !qualityGate(o).dead; });
    if (!opts.length) return null;
    var auto = opts.filter(function (o) { return o.key === 'auto'; })[0];
    if (auto) return auto;
    var cmp = function (a, b) {
      var ha = a.height || 0, hb = b.height || 0;
      if (hb !== ha) return hb - ha;
      if (!!a.transcode !== !!b.transcode) return a.transcode ? 1 : -1;
      return 0;
    };
    // 没有「自动」档时取可播档里分辨率最高的；同分辨率优先不转码（省 CPU、可拖动）。
    var ranked = opts.filter(function (o) { return o.key !== 'compat'; }).sort(cmp);
    if (ranked.length) return ranked[0];
    return opts.filter(function (o) { return o.key === 'compat'; })[0] || opts[0];
  }
  // 当前剧的键（源|剧 id）：地址栏 ?quality= 只在同一部剧内沿用，换剧即失效。
  function dramaKey() {
    return String(state.viewSource || '') + '|' + String((state.detail && state.detail.id) || '');
  }
  // 统一把 /api/play 返回的档位写进 state（起播与后台补档共用）。
  function applyQualityOptions(qi) {
    state.qualityOptions = ((qi && qi.options) || []).map(function (o) {
      return {
        key: o.key, label: o.label, height: o.height,
        codec: String(o.codec || '').toLowerCase(), url: o.url || '',
        // transcode=true：服务端会转码成 H.264，浏览器能播 → 不置灰
        transcode: o.transcode === true,
        // hls=true：该档位是服务端转码出来的 HLS 清单，必须交给 hls.js 播（<video> 不认 m3u8）
        hls: o.hls === true,
        // 客户端直连播放元信息：由浏览器直连上游 CDN 拉流并在本地解密
        direct: o.direct === true,
        encrypted: o.encrypted === true,
        contentKey: o.contentKey || '',
        backupUrls: Array.isArray(o.backupUrls) ? o.backupUrls.slice() : [],
        size: Number(o.size) || 0,
        levelIndex: null
      };
    });
    state.qualityNote = (qi && qi.note) || '';
  }
  // 菜单里是否已有「真实档位」（不只是 auto/compat 两条兜底项）。
  function hasRealTiers() {
    return (state.qualityOptions || []).some(function (o) { return o.key !== 'auto' && o.key !== 'compat'; });
  }
  // 比当前档低、且本机可播的最高分辨率档；都不可播时回落 360P 兼容。
  function lowerPlayableOption() {
    var cur = optionByKey(state.qualityKey);
    var curH = cur && cur.height ? cur.height : 1e9;
    var cands = (state.qualityOptions || []).filter(function (o) {
      // P2(W-06)：跳过已经自动降档失败过的档位，避免从失败档再降到另一个同样解不出的档。
      return o.url && o.key !== 'auto' && o.key !== 'compat' && !qualityGate(o).dead && !state.failedKeys[o.key] && (o.height || 0) < curH;
    }).sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
    if (cands[0]) return cands[0];
    if (cur && cur.key === 'compat') return null;
    return optionByKey('compat');
  }
  // 解码失败时的自动降档：先降到「本机可播的下一档高清」，360P 兼容只做最后一档。
  function autoFallbackOnce() {
    if (state.fallbackCount >= 3) { state.hevcFallback = true; return false; }
    var from = optionByKey(state.qualityKey);
    var next = lowerPlayableOption();
    if (!next || !next.url) { state.hevcFallback = true; return false; }
    state.fallbackCount += 1;
    if (from && from.key) state.failedKeys[from.key] = 1;
    var toCompat = next.key === 'compat';
    if (!switchNativeQuality(next)) { state.hevcFallback = true; return false; }
    if (toCompat) {
      toast('该清晰度无法解码，已自动切换到 360P 兼容线路');
      tryUpgradeQuality(true);
    } else {
      toast('该清晰度无法解码，已切换到「' + next.label + '」');
    }
    return true;
  }
  // 后台补问档位：起播时官方档位没取到（上游慢/超时）时，一旦拿到更高且本机可播的档位就第一时间切上去。
  function tryUpgradeQuality(force) {
    if (state.playKind !== 'native' || state.qUserChose) return;
    if (state.upgradeTried && !force) return;
    if (state.upgradeCount >= 2) return;
    var d = state.detail, li = state.line, ei = state.epIdx;
    var line = d && d.lines[li], ep = line && line.episodes[ei];
    if (!ep) return;
    var token = state.playToken;
    var hadTiers = hasRealTiers();
    state.upgradeTried = true;
    var ready = hadTiers ? Promise.resolve(true) : api('/api/play', { source: state.viewSource, flag: line.flag, id: ep.id }).then(function (r) {
      if (!r || !r.quality || !Array.isArray(r.quality.options) || r.quality.options.length < 2) return false;
      applyQualityOptions(r.quality); updateQualityBtn(); return true;
    }).catch(function () { return false; });
    ready.then(function (ok) {
      if (!ok) return;
      if (token !== state.playToken || state.playKind !== 'native' || state.qUserChose) return;
      if (state.detail !== d || state.line !== li || state.epIdx !== ei) return;
      if (!hasRealTiers()) return;
      // 只在「低清兜底档」或「起播时还没有真实档位的自动档」上升级，避免在已能播的高档之间来回切。
      if (state.qualityKey && state.qualityKey !== 'compat' && (state.qualityKey !== 'auto' || hadTiers)) return;
      // 目标档：默认就是最高档（1080P），后台补档也只往上补，不按设备降分辨率。
      var best = defaultPlayableOption();
      if (!best || !best.url || best.key === 'compat') return;
      if (state.failedKeys[best.key]) return;
      // 只在当前是具体档位时才比较高度；auto/compat 兜底态的高度没有参考意义（新档位表已覆盖旧值）。
      if (state.qualityKey && state.qualityKey !== 'auto' && state.qualityKey !== 'compat') {
        var cur = optionByKey(state.qualityKey);
        if (cur && best.key !== 'auto' && (cur.height || 0) >= (best.height || 0)) return;
      }
      state.upgradeCount += 1;
      hidePlayerError();
      if (switchNativeQuality(best)) toast('已切换到更高清晰度「' + best.label + '」');
    });
  }
  // 切换到指定档位：native 直链靠换 src，HLS 靠 hls.js 的 level。
  function switchNativeQuality(o, byUser) {
    // P2(W-09)：播放器已关闭时不再换流/写地址栏（1.2s 补档定时器或迟到回调会走到这里）。
    if ($('player').classList.contains('hidden')) return false;
    var v = $('video'); if (!v || !o || !o.url) return false;
    var at = v.currentTime || 0;
    var wasPlaying = !v.paused;
    if (byUser) state.qUserChose = true;   // 只有用户手动点档位才把该档写进地址栏
    state.qualityKey = o.key;
    state.hevcFallback = o.key === 'compat';
    state.switchAt = Date.now();
    state.switchRetried = false;
    state.pendingSeek = Math.floor(at);
    state.silentSeek = at > 3;
    state.switching = true;
    syncQualityParam(o.key);
    hidePlayerError();
    var prevSrc = v.getAttribute('src') || '';
    var nextSrc = authUrl(o.url);
    var wantHls = !!o.hls || /\.m3u8(\?|$)/.test(String(o.url || ''));
    loadSourceIntoVideo({
      url: nextSrc,
      opt: o,
      wantHls: wantHls,
      cacheBust: !o.direct && nextSrc === prevSrc,
      autoplay: wasPlaying,
      auto: false
    });
    updateQualityBtn();
    return true;
  }

  // ---- 清晰度 / 当前分辨率 ----
  function levelLabel(lv) {
    if (!lv) return '自动';
    if (lv.name) { var n = String(lv.name).trim(); return /p$/i.test(n) ? n.toUpperCase() : n + 'P'; }
    if (lv.height) return lv.height + 'P';
    if (lv.bitrate) return Math.round(lv.bitrate / 1000) + 'K';
    return '码率';
  }
  // 视频元素实际解码出的分辨率才是权威：360x640→360P、1280x720→720P、1920x1080→1080P。
  function resLabelFromSize(w, h) {
    if (!w || !h) return '';
    return Math.min(w, h) + 'P';
  }
  function currentResolutionLabel() {
    var v = $('video');
    return v ? resLabelFromSize(v.videoWidth, v.videoHeight) : '';
  }
  function updateResBadge() {
    var v = $('video'); var b = $('resBadge'); if (!b) return;
    var w = v ? v.videoWidth : 0, h = v ? v.videoHeight : 0;
    var lab = resLabelFromSize(w, h);
    b.textContent = lab;
    b.title = lab ? ('当前播放分辨率 ' + w + '×' + h) : '当前播放分辨率';
    b.classList.toggle('hidden', !lab);
  }
  function updateQualityBtn() {
    var btn = $('btnQuality'); if (!btn) return;
    // 切档期间按钮显示进行中：换 src 到首帧就绪之间有几百毫秒空窗，没有反馈会像点了没反应。
    if (state.switching) { btn.textContent = '切换中…'; btn.classList.add('on'); return; }
    var multi = (state.qualityOptions || []).length > 1;
    var chosen = '';
    var picked = state.qualityKey ? optionByKey(state.qualityKey) : null;
    if (picked) {
      chosen = picked.label;
    } else if (state.playKind === 'hls' && state.quality >= 0 && state.levels[state.quality]) {
      chosen = levelLabel(state.levels[state.quality]);
    }
    // 顶部清晰度按钮保持极简：直接展示当前档位或分辨率（去掉冗余「清晰度」前缀与括号说明）
    var full = chosen || currentResolutionLabel() || '自动';
    var qlabel = String(full).replace(/（[^）]*）/g, '').trim() || '自动';
    btn.textContent = qlabel;
    btn.classList.toggle('on', multi);
  }
  function buildQualityMenu() {
    var menu = $('qualityMenu'); if (!menu) return;
    menu.textContent = '';
    var opts = state.qualityOptions || [];
    var activeDead = null;
    if (opts.length <= 1) {
      var only = opts[0] || null;
      var g0 = qualityGate(only);
      var single = document.createElement('div');
      single.className = 'qitem disabled';
      single.textContent = (currentResolutionLabel() || (only && only.label) || '原画') +
        (g0.dead ? '（该源仅此一种清晰度，本机无法解码）' : '（该源仅此一种清晰度）');
      if (g0.title) single.title = g0.title;
      menu.appendChild(single);
      if (g0.dead) activeDead = { label: single.textContent, gate: g0 };
    } else {
      opts.forEach(function (o) {
        var gate = qualityGate(o);
        var active = state.playKind === 'native'
          ? (o.key != null && o.key === state.qualityKey)
          : ((o.levelIndex != null && o.levelIndex === state.quality) || (o.levelIndex === -1 && state.quality < 0));
        var d = document.createElement('div');
        d.className = 'qitem' + (active ? ' active' : '') + (gate.dead ? ' disabled' : '');
        var lab = document.createElement('span'); lab.className = 'qlabel'; lab.textContent = o.label;
        d.appendChild(lab);
        // 小字标注：HEVC·本机不支持 / H.266 浏览器不支持 / 服务端转码
        if (gate.badge) {
          var bd = document.createElement('span');
          bd.className = 'qbadge' + (gate.dead ? ' dead' : ' ok');
          bd.textContent = gate.badge;
          d.appendChild(bd);
        }
        if (gate.title) d.title = gate.title;
        if (!gate.dead) d.addEventListener('click', function () { selectQuality(o); });
        menu.appendChild(d);
        if (active && gate.dead) activeDead = { label: o.label, gate: gate };
      });
    }
    if (activeDead) {
      // 当前档位被置灰时的兜底说明：告诉用户为什么不能播、以及该怎么办
      var fb = document.createElement('div'); fb.className = 'qnote dead';
      fb.textContent = '当前「' + activeDead.label + '」本机无法解码（' + activeDead.gate.badge + '），请切换到可播放的档位。';
      menu.appendChild(fb);
    }
    if (state.qualityNote) {
      var note = document.createElement('div'); note.className = 'qnote'; note.textContent = state.qualityNote;
      menu.appendChild(note);
    }
  }
  // 菜单挂到 body 并用 fixed 定位，避免被 .pactions 的 overflow 裁剪、也保证盖在 video 之上。
  function positionQualityMenu() {
    var m = $('qualityMenu'); var b = $('btnQuality'); if (!m || !b) return;
    var r = b.getBoundingClientRect();
    m.style.position = 'fixed';
    m.style.zIndex = '110';
    m.style.right = 'auto';
    var w = m.offsetWidth || 180;
    var left = Math.min(Math.max(8, r.right - w), window.innerWidth - 8 - w);
    m.style.left = left + 'px';
    var mh = m.offsetHeight || 0;
    var top = r.bottom + 8;
    if (top + mh > window.innerHeight - 8 && r.top - mh - 8 > 8) top = r.top - mh - 8;
    m.style.top = top + 'px';
  }
  function toggleQualityMenu(e) {
    if (e) { e.stopPropagation(); }
    var m = $('qualityMenu'); if (!m) return;
    var willShow = m.classList.contains('hidden');
    if (willShow) {
      var host = document.fullscreenElement || document.webkitFullscreenElement || document.body;
      if (m.parentElement !== host) host.appendChild(m);
      m.classList.remove('hidden');
      buildQualityMenu();
      positionQualityMenu();
    } else {
      m.classList.add('hidden');
    }
  }
  function closeQualityMenu() { var m = $('qualityMenu'); if (m) m.classList.add('hidden'); }
  function selectQuality(o) {
    closeQualityMenu();
    // native 直链（红果官方多档）：换 src 重载，保留播放进度。
    if (o) {
      // 置灰档位即使被脚本调用也不允许起播（菜单点击已拦截，这里兜底）
      var gate = qualityGate(o);
      if (gate.dead) { toast(gate.title || (o.label + ' 本机无法解码')); return; }
    }
    // 有具体地址的档位（直连或服务端转码 HLS）都走换源；纯 HLS 多码率档只有 levelIndex。
    if (o && o.url) {
      if (o.key === state.qualityKey) { toast('已是 ' + o.label); return; }
      if (switchNativeQuality(o, true)) { toast('清晰度：' + o.label); }
      return;
    }
    if (o.levelIndex != null && state.hls && (state.qualityOptions || []).length > 1) {
      // P2(W-03)：点当前已选档位时不要进入 switching，否则按钮永久卡「切换中…」，
      // 还会让 HEVC「有音无画」的自动降档被 state.switching 永久短路。
      if (state.hls.currentLevel === o.levelIndex) { toast('已是 ' + o.label); return; }
      state.quality = o.levelIndex;
      state.switching = true;
      try { state.hls.currentLevel = o.levelIndex; } catch (e) {}
      updateQualityBtn();
      // 兜底：LEVEL_SWITCHED 偶尔不来（同档/无切流），1.5s 后强制清掉进行中状态。
      setTimeout(function () { if (state.switching) { state.switching = false; updateQualityBtn(); } }, 1500);
      toast('清晰度：' + (o.levelIndex < 0 ? '自动' : o.label));
    } else {
      toast('该源仅提供 ' + (currentResolutionLabel() || '单一') + ' 清晰度');
    }
  }
  // 兼容旧调试钩子：无多档时提示，有 HLS 多档时在档位间循环。
  function cycleQuality() {
    if ((state.qualityOptions || []).some(function (x) { return x.url; })) {
      // 只在「本机可播」的档位之间循环（vvc / 不可解 hevc 已被置灰）
      var nat = state.qualityOptions.filter(function (o) { return !qualityGate(o).dead; });
      if (!nat.length) { toast('没有本机可播放的清晰度档位'); return; }
      var cur = -1;
      for (var i = 0; i < nat.length; i++) if (nat[i].key === state.qualityKey) cur = i;
      selectQuality(nat[(cur + 1) % nat.length]);
      return;
    }
    var opts = (state.qualityOptions || []).filter(function (o) { return o.levelIndex != null; });
    if (opts.length <= 1) { toast('该视频只有单一清晰度'); return; }
    var idx = opts.findIndex(function (o) { return o.levelIndex === state.quality; });
    selectQuality(opts[(idx + 1) % opts.length]);
  }

  // ---- 全屏 ----
  // iPhone Safari / WKWebView 不支持元素级 requestFullscreen；若强行退到 video.webkitEnterFullscreen()
  // 会被 iOS 原生 AVPlayer 接管，导致无法上下滑切集、自定义选集与操作栏全部消失。
  // 因此无元素全屏能力的设备改走「沉浸清屏全屏（webFs）」：立刻隐藏四周浮层、保持 1:1 上下滑切集，
  // 轻触画面可随时唤出控制栏与「退出全屏」。桌面/安卓/iPad 仍走标准元素全屏并保留全部滑动手势。
  var landFallbackLock = false;
  function isLandscapeRot() { return !!state.landscapeRot; }
  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement || state.iosFs || state.webFs || state.landscapeFs);
  }
  function syncLandscapeLayout() {
    var stage = fsBox();
    var p = $('player');
    var vw = (p && p.clientWidth) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (p && p.clientHeight) || window.innerHeight || document.documentElement.clientHeight || 0;
    var wantRot = !!(state.landscapeFs && vw > 0 && vh > 0 && vw <= vh);
    state.landscapeRot = wantRot;
    if (stage) {
      stage.classList.toggle('landscape-fs', !!state.landscapeFs);
      stage.classList.toggle('landscape-rot', wantRot);
      if (wantRot) {
        stage.style.setProperty('--ls-w', vh + 'px');
        stage.style.setProperty('--ls-h', vw + 'px');
      } else {
        stage.style.removeProperty('--ls-w');
        stage.style.removeProperty('--ls-h');
      }
    }
    if (document.body) document.body.classList.toggle('player-landscape-rot', wantRot);
  }
  function enterWebFullscreen(silent) {
    state.webFs = true;
    var box = fsBox();
    if (box) box.classList.add('web-fs');
    syncFullBtn();
    // 进入沉浸清屏时立刻隐去四周浮层，无需傻等 3 秒
    if (fsIdleTimer) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
    if (box) box.classList.add('fs-idle');
    if (!silent) toast('清屏全屏 · 轻触屏幕唤出控制');
  }
  function exitWebFullscreen() {
    if (!state.webFs) return;
    state.webFs = false;
    var box = fsBox();
    if (box) box.classList.remove('web-fs');
    syncFullBtn();
  }
  function engageLandscapeCssFallback() {
    state.webFs = true;
    var box = fsBox();
    if (box) box.classList.add('web-fs');
    syncLandscapeLayout();
    syncFullBtn();
    toast('横向全屏 · 轻触屏幕唤出控制');
  }
  function enterLandscapeFullscreen() {
    closeQualityMenu();
    closeMoreSheet();
    closeEpSheet();
    var box = fsBox() || $('player');
    state.landscapeFs = true;
    var canReq = !!(box && (box.requestFullscreen || box.webkitRequestFullscreen));
    if (!canReq) {
      engageLandscapeCssFallback();
      return;
    }
    var lockOrientation = function () {
      try {
        if (screen.orientation && typeof screen.orientation.lock === 'function') {
          return Promise.resolve(screen.orientation.lock('landscape'));
        }
      } catch (e) {}
      return Promise.reject(new Error('no_lock'));
    };
    var fallbackIfPortrait = function () {
      if (!state.landscapeFs) return;
      var w = window.innerWidth || 0, h = window.innerHeight || 0;
      if (w <= h) {
        // 浏览器拒绝/不支持横屏锁且仍为竖屏时：退出元素全屏层，改为 90° CSS 横屏铺满
        if (document.fullscreenElement || document.webkitFullscreenElement) {
          landFallbackLock = true;
          try {
            var pExit = (document.exitFullscreen || document.webkitExitFullscreen).call(document);
            if (pExit && pExit.catch) pExit.catch(function () {});
          } catch (e) {}
        }
        engageLandscapeCssFallback();
      } else {
        syncLandscapeLayout();
        syncFullBtn();
        toast('横向全屏 · 轻触屏幕唤出控制');
      }
    };
    if (box.requestFullscreen) {
      box.requestFullscreen().then(function () {
        return lockOrientation().then(function () {
          syncLandscapeLayout();
          syncFullBtn();
          toast('横向全屏 · 轻触屏幕唤出控制');
        }, fallbackIfPortrait);
      }).catch(function () {
        engageLandscapeCssFallback();
      });
      return;
    }
    try {
      box.webkitRequestFullscreen();
      lockOrientation().then(function () {
        syncLandscapeLayout();
        syncFullBtn();
        toast('横向全屏 · 轻触屏幕唤出控制');
      }, fallbackIfPortrait);
    } catch (e) {
      engageLandscapeCssFallback();
    }
  }
  function exitLandscapeFullscreen(silent) {
    if (!state.landscapeFs && !state.landscapeRot) return;
    state.landscapeFs = false;
    state.landscapeRot = false;
    syncLandscapeLayout();
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      try { (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document); } catch (e) {}
    } else if (state.webFs) {
      exitWebFullscreen();
    }
    syncFullBtn();
    if (!silent) toast('已退出横屏');
  }
  function toggleLandscapeFullscreen() {
    if (state.landscapeFs) exitLandscapeFullscreen();
    else enterLandscapeFullscreen();
  }
  function canIosNativeFullscreen() {
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    var isIos = /iP(hone|ad|od)/.test(ua) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var v = $('video');
    return !!(isIos && v && typeof v.webkitEnterFullscreen === 'function');
  }
  function enterIosNativeFullscreen() {
    var v = $('video');
    if (!v || typeof v.webkitEnterFullscreen !== 'function') {
      toggleFullscreen();
      return;
    }
    if (state.webFs) exitWebFullscreen();
    try {
      if (v.readyState < 1) {
        toast('视频加载完成后可开启原生全屏');
        return;
      }
      v.webkitEnterFullscreen();
    } catch (e) {
      toast('请先开始播放再开启原生全屏');
    }
  }
  function loadVideoFill() {
    try { state.videoFill = localStorage.getItem('hg_video_fill') === '1'; } catch (e) { state.videoFill = false; }
    applyVideoFill();
  }
  function applyVideoFill() {
    var on = !!state.videoFill;
    var stage = $('reelStage');
    if (stage) stage.classList.toggle('video-fill', on);
    var btn = $('btnReelFill');
    if (btn) {
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      var txt = btn.querySelector('.ps-tile-txt');
      if (txt) txt.textContent = on ? '已铺满' : '画面铺满';
    }
  }
  function setVideoFill(on, showToast) {
    state.videoFill = !!on;
    try { localStorage.setItem('hg_video_fill', state.videoFill ? '1' : '0'); } catch (e) {}
    applyVideoFill();
    if (window.LiquidGlass && window.LiquidGlass.haptic) window.LiquidGlass.haptic();
    if (showToast) toast(state.videoFill ? '已铺满全屏' : '已恢复原比例');
  }
  function toggleFullscreen() {
    var box = document.querySelector('.player-inner') || $('player');
    var v = $('video');
    if (state.landscapeFs) { exitLandscapeFullscreen(); return; }
    if (state.webFs) { exitWebFullscreen(); return; }
    if (state.iosFs) { try { v.webkitExitFullscreen(); } catch (e) {} return; }
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
      return;
    }
    if (box && box.requestFullscreen) {
      box.requestFullscreen().catch(function () { enterWebFullscreen(); });
    } else if (box && box.webkitRequestFullscreen) {
      try { box.webkitRequestFullscreen(); } catch (e) { enterWebFullscreen(); }
    } else {
      enterWebFullscreen();
    }
  }
  // 全屏浮层自动淡出：默认只留画面；鼠标移动 / 轻触 / 按键重新唤出，3.5 秒无操作再次隐藏。
  // 滑动切集时不会反复把浮层弹出来打断沉浸感。
  var fsIdleTimer = null;
  function fsBox() { return document.querySelector('.player-inner'); }
  function showPlayerUi() {
    var box = fsBox();
    if (!box || !isFullscreen()) return;
    box.classList.remove('fs-idle');
    if (fsIdleTimer) clearTimeout(fsIdleTimer);
    fsIdleTimer = setTimeout(function () {
      fsIdleTimer = null;
      if (isFullscreen()) box.classList.add('fs-idle');
    }, 3500);
  }
  function resetPlayerUi() {
    if (fsIdleTimer) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
    var box = fsBox(); if (box) box.classList.remove('fs-idle');
  }
  function syncFullBtn() {
    syncLandscapeLayout();
    var fs = isFullscreen();
    var land = !!state.landscapeFs;
    var b = $('btnFull');
    if (b) {
      var lbl = b.querySelector('.ps-tile-txt') || b;
      lbl.textContent = fs ? '退出清屏' : '清屏全屏';
      b.classList.toggle('on', fs && !land);
    }
    var tb = $('btnTopFull');
    if (tb) {
      tb.classList.toggle('on', fs && !land);
      tb.setAttribute('aria-label', fs ? '退出全屏' : '清屏全屏');
      tb.title = fs ? '退出全屏（Esc / F）' : '清屏全屏（快捷键 F）';
    }
    var tlb = $('btnTopLandscape');
    if (tlb) {
      tlb.classList.toggle('on', land);
      tlb.setAttribute('aria-pressed', land ? 'true' : 'false');
      tlb.setAttribute('aria-label', land ? '退出横屏' : '横向全屏');
      tlb.title = land ? '退出横屏（Esc / L）' : '横向全屏（快捷键 L）';
    }
    var plb = $('btnLandscapeFs');
    if (plb) {
      plb.classList.toggle('on', land);
      plb.setAttribute('aria-pressed', land ? 'true' : 'false');
      var plbl = plb.querySelector('.ps-tile-txt');
      if (plbl) plbl.textContent = land ? '退出横屏' : '横向全屏';
    }
    var iosBtn = $('btnIosNativeFs');
    if (iosBtn) {
      iosBtn.classList.toggle('hidden', !canIosNativeFullscreen());
      iosBtn.classList.toggle('on', !!state.iosFs);
    }
    if (fs) showPlayerUi(); else resetPlayerUi();
  }

  // ---- 画中画小窗（PiP）+ 小窗后台自动连播 + 灵动岛/锁屏媒体控制 ----
  function isInPip() {
    var v = $('video');
    if (!v) return false;
    if (document.pictureInPictureElement === v) return true;
    try { if (v.webkitPresentationMode === 'picture-in-picture') return true; } catch (e) {}
    return false;
  }
  function syncPipBtn() {
    var b = $('btnPip'); if (!b) return;
    var on = isInPip();
    b.classList.toggle('on', on);
    var txt = b.querySelector('.rail-txt');
    if (txt) txt.textContent = on ? '退小窗' : '小窗';
  }
  function exitPipIfActive() {
    var v = $('video'); if (!v) return;
    if (document.pictureInPictureElement === v && typeof document.exitPictureInPicture === 'function') {
      document.exitPictureInPicture().catch(function () {});
    }
    try {
      if (v.webkitPresentationMode === 'picture-in-picture' && typeof v.webkitSetPresentationMode === 'function') {
        v.webkitSetPresentationMode('inline');
      }
    } catch (e) {}
  }
  function onPipStateChange() {
    syncPipBtn();
    if (isInPip()) {
      // 进入小窗后立刻把当前集剩余片段全量缓进缓冲，并把下一集预解密成完整本地 MP4 Blob：
      // 这样切去微信或锁屏时当前集不会卡顿，播完也能在后台秒切下一集而不退出小窗！
      if (activeMseSession && typeof activeMseSession.setBufferAhead === 'function') {
        activeMseSession.setBufferAhead(300);
      }
      prefetchNext({ forPip: true });
      syncMediaSession();
    } else if (activeMseSession && typeof activeMseSession.setBufferAhead === 'function') {
      activeMseSession.setBufferAhead(18);
    }
  }
  function togglePip() {
    var v = $('video');
    if (!v || v.readyState < 1) { toast('请等待画面加载后再开启小窗'); return; }
    if (isInPip()) { exitPipIfActive(); return; }
    var isIosStandalone = !!(typeof navigator !== 'undefined' && navigator.standalone === true);
    var handlePipFail = function (err) {
      var msg = (err && err.message) || '';
      if (isIosStandalone) {
        toast('iOS「添加到主屏幕」独立模式被苹果限制了画中画，请直接用 Safari 打开即可小窗');
        return;
      }
      // Safari 普通标签页下若 ManagedMediaSource 暂不支持画中画，自动转为明文 MP4 Blob 兼容流（保留进度）
      if (activeMseSession && activeMseSession.isManaged && state.directOpt && state.directOpt.encrypted && state.directOpt.contentKey) {
        var keepPos = Math.max(0, Math.floor(v.currentTime || 0));
        state.pendingSeek = keepPos;
        state.silentSeek = true;
        toast('正在切到小窗兼容模式，马上就好…');
        loadSourceIntoVideo({
          url: state.directOpt.url,
          opt: state.directOpt,
          wantHls: false,
          forceBlob: true,
          autoplay: true,
          auto: false
        });
        setTimeout(function () { toast('已切为小窗兼容流，请再点一次「小窗」即可弹出'); }, 1200);
        return;
      }
      toast('无法开启小窗：' + (msg || '当前浏览器限制'));
    };
    // iPhone / iPad Safari 走 WebKit 原生 PresentationMode（必须在用户点击同步调用链内触发）
    if (typeof v.webkitSupportsPresentationMode === 'function' &&
        v.webkitSupportsPresentationMode('picture-in-picture') &&
        typeof v.webkitSetPresentationMode === 'function') {
      try {
        v.webkitSetPresentationMode('picture-in-picture');
        return;
      } catch (e) {
        handlePipFail(e);
        return;
      }
    }
    // 桌面 Chrome / Edge / Safari macOS / 安卓 Chrome 走标准 Picture-in-Picture API
    if (document.pictureInPictureEnabled && typeof v.requestPictureInPicture === 'function') {
      v.requestPictureInPicture().catch(handlePipFail);
      return;
    }
    handlePipFail(null);
  }

  var mediaSessionBound = false;
  function syncMediaSession() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) return;
    var ms = navigator.mediaSession;
    var d = state.detail;
    var line = d && d.lines && d.lines[state.line];
    var eps = (line && line.episodes) || [];
    var idx = state.epIdx || 0;
    var ep = eps[idx];
    var epLabel = (ep && ep.name) ? ep.name : ('第 ' + (idx + 1) + ' 集');
    if (d && typeof window.MediaMetadata === 'function') {
      var art = [];
      if (d.cover) art.push({ src: d.cover, sizes: '512x512', type: 'image/jpeg' });
      try {
        ms.metadata = new window.MediaMetadata({
          title: d.title || '红果短剧',
          artist: epLabel + (eps.length ? (' · 全' + eps.length + '集') : ''),
          album: '红果短剧',
          artwork: art
        });
      } catch (e) {}
    }
    if (mediaSessionBound) return;
    mediaSessionBound = true;
    var safeSet = function (action, fn) { try { ms.setActionHandler(action, fn); } catch (e) {} };
    safeSet('play', function () { var v = $('video'); if (v) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } });
    safeSet('pause', function () { var v = $('video'); if (v) v.pause(); });
    safeSet('previoustrack', function () { prevEpisode(); });
    safeSet('nexttrack', function () { nextEpisode(); });
    safeSet('seekbackward', function (det) { var v = $('video'); if (v) v.currentTime = Math.max(0, (v.currentTime || 0) - ((det && det.seekOffset) || 10)); });
    safeSet('seekforward', function (det) { var v = $('video'); if (v) v.currentTime = Math.min(v.duration || 99999, (v.currentTime || 0) + ((det && det.seekOffset) || 10)); });
    safeSet('seekto', function (det) { var v = $('video'); if (v && det && isFinite(det.seekTime)) { try { v.currentTime = det.seekTime; } catch (e) {} } });
  }

  function destroyHls() {
    if (state.hls) { try { state.hls.destroy(); } catch (e) {} state.hls = null; }
  }

  // ---- 播放错误提示、加载超时与一键切源 ----
  var playWatchdog = null;   // 硬超时：明显「一点数据都没来」才报错
  var playSlowHint = null;   // 软提示：慢网络先提醒一句「正在加载」，不打断播放
  function clearPlayWatchdog() {
    if (playWatchdog) { clearTimeout(playWatchdog); playWatchdog = null; }
    if (playSlowHint) { clearTimeout(playSlowHint); playSlowHint = null; }
  }
  function hidePlayerError() {
    clearPlayWatchdog();
    var box = $('playerError'); if (box) box.classList.add('hidden');
    var fb = $('btnPlayerFallback'); if (fb) fb.classList.add('hidden');
    state.fallback = null;
  }
  function showPlayerError(msg, kind) {
    clearPlayWatchdog();
    if ($('reelCurrBadge')) $('reelCurrBadge').textContent = '';
    revealReelVideo();
    var box = $('playerError'); if (!box) return;
    $('playerErrorText').textContent = msg || '播放失败，请重试或切换数据源。';
    var retry = $('btnPlayerRetry');
    var compat = optionByKey('compat');
    var canCompat = !!(compat && compat.url && state.qualityKey !== 'compat');
    // 编码类问题（bvc2/hevc）重试同一档没有意义：按钮改成「切到 360P 兼容」，没有兼容档就干脆不给重试。
    if (retry) {
      var coding = kind === 'bvc2' || kind === 'hevc';
      retry.dataset.mode = coding && canCompat ? 'compat' : 'retry';
      retry.textContent = coding && canCompat ? '切到 360P 兼容' : '重试';
      retry.classList.toggle('hidden', coding && !canCompat);
    }
    box.classList.remove('hidden');
    loadFallback(); // 顺手找同剧的其它源，播放失败时给一条能直接续上的路
  }

  // 播放降级：向后端要「同一部剧在其它源」的候选，直接跳到对应集继续看。
  function loadFallback() {
    var btn = $('btnPlayerFallback');
    var d = state.detail;
    if (!btn || !d || !d.id) return;
    btn.classList.add('hidden');
    state.fallback = null;
    if (state.fallbackLoading) return;
    state.fallbackLoading = true;
    api('/api/play/fallback', { source: state.viewSource, id: d.id, index: state.epIdx || 0 })
      .then(function (r) {
        var list = (r && r.candidates) || [];
        if (!list.length) return;
        state.fallback = list[0];
        btn.textContent = '换到「' + list[0].name + '」看第 ' + (list[0].targetIndex + 1) + ' 集';
        btn.classList.remove('hidden');
      })
      .catch(function () { /* 降级检索失败不影响原有重试/换源按钮 */ })
      .then(function () { state.fallbackLoading = false; });
  }
  function useFallback() {
    var fb = state.fallback;
    if (!fb) { toast('暂时没找到同剧的其它源'); return; }
    closePlayer();
    state.pendingPlay = fb.targetIndex;
    toast('正在换到 ' + fb.name + ' 第 ' + (fb.targetIndex + 1) + ' 集…');
    openDetail(fb.id, fb.source);
  }
  // 加载监测分两级，避免把「网络慢」误判成「源坏了」：
  //   8 秒还没数据 → 只弹一句非阻断的「网络较慢，正在加载」，用户继续等，不吓人；
  //   HLS/服务端转码 25 秒、直连 15 秒仍一点数据都没有 → 才弹错误横幅并给重试/换源。
  // 期间只要拿到元数据/缓冲/首帧（见 bindPlayerEvents 的 loadedmetadata/progress），就立刻清掉这两级。
  function armPlayWatchdog() {
    clearPlayWatchdog();
    var hardMs = state.hlsMode ? 25000 : 15000;
    playSlowHint = setTimeout(function () {
      playSlowHint = null;
      var v = $('video');
      if (v && v.readyState < 1 && !v.error) toast('网络较慢，正在加载，请稍候…');
    }, 8000);
    playWatchdog = setTimeout(function () {
      playWatchdog = null;
      var v = $('video');
      if (v && v.readyState < 1 && !v.error) {
        // 超时可能连 error 事件都不来，这里兜底把「切换中…」清掉，别让按钮永远卡住。
        if (state.switching) { state.switching = false; updateQualityBtn(); }
        showPlayerError('播放加载超时（' + Math.round(hardMs / 1000) + ' 秒未收到数据），可能是当前数据源或网络较慢，请换源或重试。');
      }
    }, hardMs);
  }
  function onVideoError() {
    var v = $('video'); if (!v || !state.detail) return;
    // 直链（native）有自己的三级降级阶梯（见 bindPlayerEvents），由它给出具体原因；
    // 这里只管 HLS 等其它播放方式，否则阶梯刚决定「先重试一次」，这条又立刻弹一句通用失败。
    if (state.playKind === 'native') return;
    var code = v.error ? v.error.code : 0;
    var msg = code === 4
      ? '视频源不可用或格式不受支持（MEDIA_ERR_SRC_NOT_SUPPORTED），可能是当前数据源受限，请换源或重试。'
      : '播放失败（错误码 ' + code + '），请换源或重试。';
    showPlayerError(msg);
    toast('播放失败，请换源或重试');
  }
  function retryPlayback() {
    hidePlayerError();
    if (!state.detail) { toast('请重新选择剧集'); return; }
    playEpisode(state.line || 0, state.epIdx || 0, $('video').currentTime || 0, false);
  }
  // P1(W-02)：播放失败时的「换数据源」不再丢掉当前剧。
  // 优先复用 loadFallback 已取到的同剧候选（state.fallback），没有就现取一次
  // /api/play/fallback（按剧名找同剧）；仍没有才让用户从源列表里选，
  // 选中后用 openDetail(同一部剧 id, 新源) 打开并续上当前集号，全程保留 state.detail。
  function switchPlaybackSource() {
    if (state.fallback) { useFallback(); return; }
    var d = state.detail;
    if (!d || !d.id) { toast('请先选择要播放的剧集'); return; }
    var btn = $('btnPlayerSwitch'); if (btn) btn.disabled = true;
    api('/api/play/fallback', { source: state.viewSource, id: d.id, index: state.epIdx || 0 }).then(function (r) {
      if (btn) btn.disabled = false;
      var list = (r && r.candidates) || [];
      if (list.length) { state.fallback = list[0]; useFallback(); return; }
      chooseSourceForCurrentDrama(d);
    }).catch(function () {
      if (btn) btn.disabled = false;
      chooseSourceForCurrentDrama(d);
    });
  }
  // 没有同剧候选时，让用户从其它源里选一个，切源后按剧名重新搜索（不同源剧 id 不通用）。
  function chooseSourceForCurrentDrama(d) {
    var list = (state.sources || []).filter(function (s) {
      return s && s.id && s.id !== state.viewSource && s.id !== '__all';
    });
    if (!list.length) { toast('没有其他可用数据源'); return; }
    var names = list.map(function (s, i) { return (i + 1) + '. ' + (s.name || s.id); }).join('\n');
    var ans = window.prompt('没找到同剧的其它源，选择要切换到的数据源（输入序号）：\n' + names, '1');
    if (ans === null) return;
    var idx = parseInt(ans, 10) - 1;
    if (!(idx >= 0 && idx < list.length)) { toast('无效的选择'); return; }
    var nextId = list[idx].id;
    // 不同源的剧 id 不通用，直接把原 id 丢给新源大概率 404；切源后用剧名在新源里搜一次更靠谱。
    closePlayer();
    toast('已切换到「' + (list[idx].name || nextId) + '」，正在按剧名搜索该剧…');
    setActiveSource(nextId).then(function () {
      if (d.title) { $('q').value = d.title; doSearch(); }
      else toast('已切换数据源，请重新选择剧集');
    }).catch(function (e) { toast('切换失败：' + ((e && e.message) || '网络错误')); });
  }


  // 倍速播放时按倍速放大 hls.js 的前向缓冲：默认 30 秒是「媒体秒」，2× 只有 15 秒墙钟，
  // 弱服务器/低速网络下稍慢就会每十几秒断一次。backBufferLength 限制回看缓冲，避免长剧集占满内存。
  function hlsBufferConfig(rate) {
    var r = (typeof rate === 'number' && rate > 1) ? rate : 1;
    var len = Math.min(120, Math.round(30 * r));
    return {
      maxBufferLength: len,
      maxMaxBufferLength: Math.min(600, len * 4),
      maxBufferSize: Math.min(240 * 1024 * 1024, Math.round(60 * 1024 * 1024 * r)),
      backBufferLength: 30,
      xhrSetup: function (xhr) { xhr.withCredentials = false; }
    };
  }
  function syncHlsBuffer() {
    var h = state.hls;
    if (!h || !h.config) return;
    var c = hlsBufferConfig(state.rate);
    h.config.maxBufferLength = c.maxBufferLength;
    h.config.maxMaxBufferLength = c.maxMaxBufferLength;
    h.config.maxBufferSize = c.maxBufferSize;
    h.config.backBufferLength = c.backBufferLength;
  }

  // 把一条 HLS 地址挂到 <video> 上。多码率 master 清单才生成码率档位；服务端转码清单是单码率，
  // 档位仍由 state.qualityOptions（/api/play 给的菜单）决定，这里不覆盖。
  function attachHls(url) {
    var v = $('video');
    state.hlsMode = true;
    // 服务端转码清单是 EVENT 类型：转码没结束时清单会一直追加分片，video.duration 也随之变长。
    // 这期间不能用「临近片尾」判断自动连播，否则刚播到当前已产出的末尾就被当成播完而跳集。
    state.hlsLive = true;
    if (window.Hls && window.Hls.isSupported()) {
      var hls = new window.Hls(hlsBufferConfig(state.rate));
      state.hls = hls;
      hls.loadSource(url); hls.attachMedia(v);
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
        state.levels = (hls.levels || []).map(function (lv) {
          return { height: lv.height, bitrate: lv.bitrate, name: lv.name || '' };
        });
        // 真正的多码率 HLS（master playlist）才给出多档选项；单码率只显示实际分辨率。
        if (state.levels.length > 1) {
          state.qualityOptions = [{ label: '自动', levelIndex: -1 }].concat(state.levels.map(function (lv, i) {
            return { label: levelLabel(lv), levelIndex: i };
          }));
        }
        state.busyRetries = 0;
        updateQualityBtn();
      });
      // 清单里出现 EXT-X-ENDLIST 后 hls.js 会把 details.live 置 false：那一刻起 duration 才是真实总长。
      function syncLive(d) { if (d && d.details) state.hlsLive = d.details.live !== false; }
      hls.on(window.Hls.Events.LEVEL_LOADED, function (_e, data) { syncLive(data); });
      hls.on(window.Hls.Events.LEVEL_UPDATED, function (_e, data) { syncLive(data); });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, function () {
        if (state.switching) state.switching = false;
        updateResBadge(); updateQualityBtn();
      });
      var recovered = false;
      hls.on(window.Hls.Events.ERROR, function (_e, data) {
        if (!data || !data.fatal) return;
        if (state.playKind === 'native') {
          // 服务端转码档：转码失败/分片取不到时走和直链一样的降档阶梯，而不是干等一个通用报错。
          if (state.switching) { state.switching = false; updateQualityBtn(); }
          // 503/429 是「转码槽位暂时排满」而不是这一档播不了：先原地等一会儿重试同一档，
          // 不要降清晰度——否则一次排队就会把整部剧永久压到 540P。
          var busyCode = data && data.response && data.response.code;
          if ((busyCode === 503 || busyCode === 429) && (state.busyRetries || 0) < 6) {
            state.busyRetries = (state.busyRetries || 0) + 1;
            toast('转码排队中，正在重试…');
            setTimeout(function () { try { hls.startLoad(); } catch (e) {} }, 2000);
            return;
          }
          if (!state.hevcFallback && autoFallbackOnce()) return;
          showPlayerError('HLS 流播放失败：' + (data.details || '流错误'));
          toast('转码线路播放失败：' + (data.details || '流错误'));
          return;
        }
        if (!recovered) {
          recovered = true;
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
          else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else recovered = false;
          if (recovered) { toast('播放异常，正在自动重试…'); return; }
        }
        showPlayerError('HLS 流播放失败：' + (data.details || '流错误'));
        toast('播放失败：' + (data.details || '流错误'));
      });
    } else {
      v.src = url;
    }
  }

  // ---- 纯客户端直连加载与 Web Worker CENC 本地解密 ----
  // 浏览器直接从上游 CDN（no-referrer + CORS）拉取加密 MP4，交由后台 Worker 解密并转为
  // Blob URL 播放，确保零视频字节经由服务端中转；同时维护 LRU Blob 缓存支持秒切预取集。
  var DIRECT_CACHE_MAX = 4;
  var DIRECT_CACHE_MAX_BYTES = 160 * 1024 * 1024;
  var directBlobCache = new Map();
  var directInflight = new Map();
  var directLoadSeq = 0;
  var activeDirectAbort = null;
  var prefetchDirectAbort = null;
  var activeMseSession = null;
  var cencWorker = null;
  var cencJobSeq = 0;
  var cencPending = new Map();

  function destroyMseSession(opts) {
    if (activeMseSession) {
      try { activeMseSession.destroy(opts); } catch (e) {}
      activeMseSession = null;
    }
  }

  function getCencWorker() {
    if (cencWorker) return cencWorker;
    if (typeof Worker !== 'function') return null;
    try {
      var w = new Worker('/cenc-worker.js');
      w.onmessage = function (ev) {
        var msg = ev && ev.data;
        if (!msg || !cencPending.has(msg.id)) return;
        var cb = cencPending.get(msg.id);
        cencPending.delete(msg.id);
        if (msg.ok && msg.buffer) cb.resolve({ buffer: msg.buffer, meta: msg.meta || {} });
        else cb.reject(new Error(msg.error || '本地解密失败'));
      };
      w.onerror = function (err) {
        var msg = (err && err.message) || '解密 Worker 异常';
        cencPending.forEach(function (cb) { cb.reject(new Error(msg)); });
        cencPending.clear();
        try { w.terminate(); } catch (e) {}
        if (cencWorker === w) cencWorker = null;
      };
      cencWorker = w;
      return w;
    } catch (e) {
      return null;
    }
  }

  function decryptInWorker(arrayBuffer, keyHex) {
    var w = getCencWorker();
    if (!w) {
      return Promise.reject(new Error('当前浏览器不支持 Web Worker 本地解密'));
    }
    return new Promise(function (resolve, reject) {
      var id = ++cencJobSeq;
      cencPending.set(id, { resolve: resolve, reject: reject });
      try {
        w.postMessage({ id: id, buffer: arrayBuffer, keyHex: keyHex }, [arrayBuffer]);
      } catch (e) {
        cencPending.delete(id);
        reject(e);
      }
    });
  }

  function directCacheKey(opt) {
    if (!opt) return '';
    return String(opt.contentKey || '') + '|' + String(opt.key || '') + '|' + String(opt.size || '') + '|' + String(opt.url || '').split('?')[0];
  }

  function trimDirectBlobCache() {
    var totalBytes = 0;
    directBlobCache.forEach(function (entry) { totalBytes += entry.bytes || 0; });
    while (directBlobCache.size > DIRECT_CACHE_MAX || (totalBytes > DIRECT_CACHE_MAX_BYTES && directBlobCache.size > 1)) {
      var firstKey = directBlobCache.keys().next().value;
      var victim = directBlobCache.get(firstKey);
      directBlobCache.delete(firstKey);
      if (victim) {
        totalBytes -= victim.bytes || 0;
        try { URL.revokeObjectURL(victim.url); } catch (e) {}
      }
    }
  }

  function evictDirectCache(opt) {
    var k = directCacheKey(opt);
    if (!k) return;
    var old = directBlobCache.get(k);
    if (old) {
      directBlobCache.delete(k);
      try { URL.revokeObjectURL(old.url); } catch (e) {}
    }
  }

  function fmtMb(bytes) {
    return (Math.max(0, bytes) / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function setDirectLoading(text, pct) {
    var box = $('playerLoading');
    var label = $('playerLoadingText');
    var bar = $('playerLoadingBar');
    if (!box) return;
    if (label) label.textContent = text || '正在从 CDN 直连加载…';
    if (bar) {
      var w = (typeof pct === 'number' && isFinite(pct)) ? Math.max(0, Math.min(100, pct)) : 100;
      bar.style.width = w + '%';
    }
    box.classList.remove('hidden');
  }

  function hideDirectLoading() {
    var box = $('playerLoading');
    if (box) box.classList.add('hidden');
  }

  function abortActiveDirect() {
    if (activeDirectAbort) {
      try { activeDirectAbort.abort(); } catch (e) {}
      activeDirectAbort = null;
    }
  }

  function fetchCdnBuffer(urls, signal, onProgress, hintSize) {
    var list = (urls || []).filter(Boolean);
    if (!list.length) return Promise.reject(new Error('缺少直连 CDN 地址'));
    var idx = 0;
    function tryNext(lastErr) {
      if (idx >= list.length) {
        return Promise.reject(lastErr || new Error('所有 CDN 节点均下载失败'));
      }
      var target = list[idx++];
      return fetch(target, {
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: signal
      }).then(function (res) {
        if (!res.ok) throw new Error('CDN 返回 HTTP ' + res.status);
        var contentLen = Number(res.headers.get('content-length')) || Number(hintSize) || 0;
        if (!res.body || typeof res.body.getReader !== 'function') {
          if (onProgress) onProgress(50, '正在从上游 CDN 直连下载…');
          return res.arrayBuffer();
        }
        var reader = res.body.getReader();
        var chunks = [];
        var received = 0;
        var lastTick = 0;
        function pump() {
          return reader.read().then(function (step) {
            if (step.done) {
              var out = new Uint8Array(received);
              var offset = 0;
              for (var i = 0; i < chunks.length; i++) {
                out.set(chunks[i], offset);
                offset += chunks[i].length;
              }
              return out.buffer;
            }
            var chunk = step.value;
            if (chunk && chunk.byteLength) {
              chunks.push(chunk);
              received += chunk.byteLength;
              var now = Date.now();
              if (onProgress && (now - lastTick >= 80 || (contentLen && received >= contentLen))) {
                lastTick = now;
                if (contentLen > 0) {
                  var pct = Math.min(95, Math.round((received / contentLen) * 95));
                  onProgress(pct, '正在从 CDN 直连缓冲 ' + Math.min(100, Math.round((received / contentLen) * 100)) + '%（' + fmtMb(received) + ' / ' + fmtMb(contentLen) + '）');
                } else {
                  onProgress(40, '正在从 CDN 直连缓冲（已接收 ' + fmtMb(received) + '）');
                }
              }
            }
            return pump();
          });
        }
        return pump();
      }).catch(function (err) {
        if (err && err.name === 'AbortError') throw err;
        return tryNext(err);
      });
    }
    return tryNext(null);
  }

  function fetchAndDecryptDirect(opt, opts) {
    opts = opts || {};
    var key = directCacheKey(opt);
    if (opts.force) evictDirectCache(opt);
    var cached = directBlobCache.get(key);
    if (cached && cached.url) {
      // LRU 刷新
      directBlobCache.delete(key);
      directBlobCache.set(key, cached);
      return Promise.resolve({ blobUrl: cached.url, bytes: cached.bytes, cached: true });
    }
    var existing = directInflight.get(key);
    if (existing) {
      if (opts.onProgress) existing.listeners.push(opts.onProgress);
      return existing.promise;
    }
    var listeners = opts.onProgress ? [opts.onProgress] : [];
    var notify = function (pct, text) {
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](pct, text); } catch (e) {}
      }
    };
    var urls = [opt.url].concat(opt.backupUrls || []);
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    if (opts.silent) {
      if (prefetchDirectAbort) { try { prefetchDirectAbort.abort(); } catch (e) {} }
      prefetchDirectAbort = ctrl;
    } else {
      abortActiveDirect();
      activeDirectAbort = ctrl;
    }
    notify(2, '正在连接上游 CDN…');
    var promise = fetchCdnBuffer(urls, ctrl ? ctrl.signal : undefined, notify, opt.size)
      .then(function (rawBuffer) {
        if (ctrl && ctrl.signal && ctrl.signal.aborted) {
          var ab = new Error('已取消'); ab.name = 'AbortError'; throw ab;
        }
        notify(97, '下载完成，正在本机解密…');
        return decryptInWorker(rawBuffer, opt.contentKey);
      })
      .then(function (dec) {
        if (ctrl && ctrl.signal && ctrl.signal.aborted) {
          var ab2 = new Error('已取消'); ab2.name = 'AbortError'; throw ab2;
        }
        var bytes = dec.buffer.byteLength;
        var blob = new Blob([dec.buffer], { type: 'video/mp4' });
        var blobUrl = URL.createObjectURL(blob);
        directBlobCache.set(key, { url: blobUrl, bytes: bytes, at: Date.now() });
        trimDirectBlobCache();
        notify(100, '解密完成，准备播放…');
        return { blobUrl: blobUrl, bytes: bytes, elapsedMs: (dec.meta && dec.meta.elapsedMs) || 0, cached: false };
      })
      .finally(function () {
        if (directInflight.get(key) && directInflight.get(key).promise === promise) directInflight.delete(key);
        if (activeDirectAbort === ctrl) activeDirectAbort = null;
        if (prefetchDirectAbort === ctrl) prefetchDirectAbort = null;
      });
    directInflight.set(key, { promise: promise, listeners: listeners });
    return promise;
  }

  function playVideoWithFallback(v, auto) {
    var p = v.play();
    if (p && p.catch) p.catch(function (err) {
      if (!err) return;
      if (err.name === 'NotAllowedError') {
        if (v.muted) return;
        v.muted = true;
        var retry = v.play();
        if (retry && retry.catch) retry.catch(function () {});
        toast(auto ? '已静音自动续播，按 M 键可恢复声音' : '浏览器拦截了有声播放，已静音开始播放，按 M 键可恢复声音');
        return;
      }
      if (err.name === 'AbortError') return;
      if (v.error || err.name === 'NotSupportedError') return;
      var msg = '播放失败：' + (err.message || '未知错误');
      toast(msg); showPlayerError(msg + (/[。.!！?？]$/.test(msg) ? '' : '。') + '可尝试换源或重试。');
    });
  }

  function loadSourceIntoVideo(cfg) {
    var v = $('video');
    var opt = cfg.opt || null;
    var url = cfg.url || (opt && opt.url) || '';
    var wantHls = !!cfg.wantHls;
    var keepPip = isInPip();
    var seq = ++directLoadSeq;
    abortActiveDirect();
    destroyMseSession({ keepPip: keepPip });
    hideDirectLoading();
    clearPlayWatchdog();
    destroyHls();
    // 画中画切集时绝不能 removeAttribute('src') + load()，否则 Safari/Chrome 会直接关掉小窗！
    if (!keepPip) {
      v.removeAttribute('src');
      try { v.load(); } catch (e) {}
    }
    state.directOpt = opt;
    syncDirectBadge();

    if (opt && opt.direct && opt.encrypted && opt.contentKey) {
      state.hlsMode = false;
      // 如果之前已经整集缓存在本地 Blob，直接秒开；否则优先走 MSE/ManagedMediaSource 边下边解流式播放
      var cachedHit = !cfg.force ? directBlobCache.get(directCacheKey(opt)) : null;
      var canMse = !cachedHit && !cfg.forceBlob && window.HongguoFmp4 && window.HongguoFmp4.canStreamCodec(opt.codec);
      if (canMse) {
        activeMseSession = window.HongguoFmp4.createStreamSession({
          video: v,
          opt: opt,
          startAt: state.pendingSeek || 0,
          bufferAheadSec: keepPip ? 300 : 18,
          onStatus: function (pct, text) {
            if (seq === directLoadSeq) setDirectLoading(text, pct);
          },
          onReady: function () {
            if (seq !== directLoadSeq || $('player').classList.contains('hidden')) return;
            hideDirectLoading();
            syncDirectBadge();
            applyRate();
            armPlayWatchdog();
            if (cfg.autoplay !== false) playVideoWithFallback(v, !!cfg.auto);
          },
          onFallback: function () {
            if (seq !== directLoadSeq || $('player').classList.contains('hidden')) return;
            activeMseSession = null;
            syncDirectBadge();
            loadSourceIntoVideo(Object.assign({}, cfg, { forceBlob: true }));
          },
          onFatal: function (err) {
            if (seq !== directLoadSeq || $('player').classList.contains('hidden')) return;
            hideDirectLoading();
            if (state.switching) { state.switching = false; updateQualityBtn(); }
            if (!state.hevcFallback && autoFallbackOnce()) return;
            var msg = '流式直连播放中断：' + ((err && err.message) || 'CDN 连接异常');
            showPlayerError(msg);
            toast(msg);
          }
        });
        syncDirectBadge();
        return;
      }

      fetchAndDecryptDirect(opt, {
        force: !!cfg.force,
        onProgress: function (pct, text) {
          if (seq === directLoadSeq) setDirectLoading(text, pct);
        }
      }).then(function (res) {
        if (seq !== directLoadSeq || $('player').classList.contains('hidden')) return;
        hideDirectLoading();
        v.src = res.blobUrl;
        applyRate();
        armPlayWatchdog();
        if (cfg.autoplay !== false) playVideoWithFallback(v, !!cfg.auto);
      }).catch(function (err) {
        if (seq !== directLoadSeq || (err && err.name === 'AbortError')) return;
        hideDirectLoading();
        if (state.switching) { state.switching = false; updateQualityBtn(); }
        if (!state.hevcFallback && autoFallbackOnce()) return;
        var msg = '客户端直连播放失败：' + ((err && err.message) || 'CDN 连接或解密异常');
        showPlayerError(msg);
        toast(msg);
      });
      return;
    }

    if (wantHls) {
      attachHls(url);
    } else {
      state.hlsMode = false;
      var finalUrl = url;
      if (cfg.cacheBust && finalUrl && finalUrl.indexOf('blob:') !== 0 && !(opt && opt.direct)) {
        finalUrl += (finalUrl.indexOf('?') >= 0 ? '&' : '?') + '_r=' + Date.now();
      }
      v.src = finalUrl;
    }
    applyRate();
    armPlayWatchdog();
    if (cfg.autoplay !== false) playVideoWithFallback(v, !!cfg.auto);
  }

  function openPlayer(url, type, startAt, auto, qualityInfo, playMeta) {
    var v = $('video');
    state.pendingSeek = Math.max(0, Math.floor(startAt || 0));
    state.lastSave = 0;
    state.quality = -1;
    state.levels = [];
    state.qualityOptions = [];
    state.qualityNote = '';
    state.qualityKey = '';
    state.directOpt = null;
    state.hevcFallback = false;
    state.hevcWarned = false;   // 每次起播/换剧都允许再提示一次「最高档解不了，已换档」
    // 高清优先后每次起播都重新评估：用户手选标志、失败档、降档/补档计数全部归零。
    state.qUserChose = false;
    state.failedKeys = {};
    state.fallbackCount = 0;
    state.upgradeTried = false;
    state.upgradeCount = 0;
    state.silentSeek = false;
    // 只有「源自己给的 HLS」才算 hls 播放方式；内置红果的多档转码仍走 native 的档位体系
    // （playKind 保持 native，转码档用 state.hlsMode 标记为 hls.js 播放）。
    state.playKind = type === 'hls' && !(qualityInfo && qualityInfo.options) ? 'hls' : 'native';
    state.hlsMode = false;
    state.hlsLive = false;
    state.busyRetries = 0;
    state.switchAt = Date.now();
    state.switchRetried = false;
    state.switching = false;
    if (qualityInfo && Array.isArray(qualityInfo.options) && qualityInfo.options.length) {
      applyQualityOptions(qualityInfo);
      // 地址栏里的 ?quality= 只在「属于当前这部剧」时才认：上一部剧残留的低清档
      // 不能把新剧也压在 360P（高分辨率永远优先）。
      var wantQ = urlQualityParam();
      var wantOpt = wantQ ? optionByKey(wantQ) : null;
      var owned = !state.qParamOwner || state.qParamOwner === dramaKey();
      if (wantOpt && wantOpt.url && owned && !qualityGate(wantOpt).dead) {
        url = wantOpt.url;
        state.qualityKey = wantOpt.key;
        state.hevcFallback = wantOpt.key === 'compat';
        state.qUserChose = true;   // 是用户当初手选/分享链接带过来的档位，换集/刷新继续沿用
      } else if (state.playKind === 'native') {
        // 最高档本机解不出来（HEVC/VVC 且未转码）时，直接起播「本机可播的最高分辨率」；
        // 首选是高清（含服务端转码档），360P 兼容只做最后兜底。默认不因设备降低档位。
        var top = state.qualityOptions[0];
        var playable = defaultPlayableOption();
        // 目标档不是「自动」那一路流时要换地址：既包括降到较低的高清档，
        // 也包括最高档本身是 VVC——这时「自动」给的是服务端转码清单，必须用它的地址。
        if (playable && playable.url && (playable.key !== 'auto' || playable.hls)) {
          url = playable.url;
          state.qualityKey = playable.key;
          state.hevcFallback = playable.key === 'compat';
          if (playable.key !== 'auto' && top && qualityGate(top).dead && !state.hevcWarned) {
            state.hevcWarned = true;
            toast('「' + top.label + '」' + qualityGate(top).badge + '，已改用本机可播的最高档「' + playable.label + '」');
          }
        }
      }
    }
    if (state.playKind === 'native' && !state.qualityKey) {
      // 默认就是「自动（最高）」，不按设备降分辨率。
      var p0 = defaultPlayableOption() || (state.qualityOptions && state.qualityOptions[0]) || null;
      if (p0) { state.qualityKey = p0.key; if (p0.url) url = p0.url; state.hevcFallback = p0.key === 'compat'; }
    }
    state.playToken = (state.playToken || 0) + 1;
    syncQualityParam(state.playKind === 'native' ? state.qualityKey : '');
    // 起播时没拿到官方档位（上游慢/超时）→ 后台补问一次，拿到更高可播档就第一时间切上去。
    if (state.playKind === 'native' && !hasRealTiers()) {
      var upToken = state.playToken;
      setTimeout(function () { if (upToken === state.playToken) tryUpgradeQuality(); }, 1200);
    }
    // 选中的档位是服务端转码 HLS（hls=true）时交给 hls.js；直连加密档由本地 Worker 解密。
    var chosenOpt0 = state.qualityKey ? optionByKey(state.qualityKey) : null;
    if (!chosenOpt0 && playMeta && playMeta.direct) {
      chosenOpt0 = {
        key: 'direct',
        url: url,
        direct: true,
        encrypted: playMeta.encrypted === true,
        contentKey: playMeta.contentKey || '',
        backupUrls: Array.isArray(playMeta.backupUrls) ? playMeta.backupUrls : [],
        hls: type === 'hls'
      };
    }
    state.hlsMode = state.playKind === 'hls' || !!(chosenOpt0 && chosenOpt0.hls);
    if (chosenOpt0 && chosenOpt0.url) url = chosenOpt0.url;
    url = authUrl(url);
    updateResBadge();
    updateQualityBtn();
    hidePlayerError();
    clearDiag();
    var wasPlayerHidden = $('player').classList.contains('hidden');
    $('player').classList.remove('hidden');
    document.body.classList.add('player-open');
    if (wasPlayerHidden) pushNavLayer('player', false);
    if (enhanceCtl) enhanceCtl.setActive(true);
    var track = $('reelTrack');
    if (track) { track.classList.remove('dragging'); track.style.transform = ''; track.style.opacity = ''; }
    if ($('reelPlayIcon')) $('reelPlayIcon').classList.add('hidden');
    syncReelOverlay();
    updateReelProgress();
    state.autoNextLatch = false;
    loadSourceIntoVideo({
      url: url,
      opt: chosenOpt0,
      wantHls: state.hlsMode,
      autoplay: true,
      auto: !!auto
    });
  }

  function saveProgress(v) {
    v = v || $('video');
    if (!state.histKey) return;
    var pos = Math.floor(v.currentTime || 0), dur = 0;
    if (v.duration && isFinite(v.duration)) dur = Math.floor(v.duration);
    if (pos > 0) histUpdate(pos, dur);
  }

  function canAutoNext() {
    var d = state.detail; if (!d) return false;
    var line = d.lines[state.line]; if (!line) return false;
    return (state.epIdx || 0) + 1 < line.episodes.length;
  }

  // ---- 自动连播开关（语义对齐糖葫芦 playback_preferences.autoAdvance：默认开、可关、本地持久化）----
  // 存储键沿用项目既有 hg_ 前缀约定：hg_autonext = '1' | '0'
  var AUTO_NEXT_KEY = 'hg_autonext';
  function loadAutoNext() {
    var raw = '';
    try { raw = localStorage.getItem(AUTO_NEXT_KEY) || ''; } catch (e) { /* 隐私模式 / localStorage 被禁用 */ }
    state.autoNext = raw !== '0'; // 只认显式 '0' 为关闭；缺省与脏值一律回到默认开
    applyAutoNext();
    return state.autoNext;
  }
  function writeAutoNext() { try { localStorage.setItem(AUTO_NEXT_KEY, state.autoNext ? '1' : '0'); } catch (e) {} }
  function applyAutoNext() {
    var btn = $('btnAutoNext');
    if (!btn) return;
    var lbl = btn.querySelector('.ps-tile-txt') || btn;
    lbl.textContent = state.autoNext ? '连播 开' : '连播 关';
    btn.classList.toggle('on', state.autoNext);
    btn.setAttribute('aria-pressed', state.autoNext ? 'true' : 'false');
  }
  function toggleAutoNext() {
    state.autoNext = !state.autoNext;
    writeAutoNext();
    applyAutoNext();
    state.autoNextLatch = false;
    if (state.autoNext) {
      toast('自动连播已开启');
      // 开关是在片尾停住后才打开的：补一次连播（末集仍然不切）
      var v = $('video');
      if (v && v.ended && canAutoNext() && autoNextAllowed()) scheduleAutoNext();
    } else {
      toast('自动连播已关闭，播完停在当前集');
    }
  }

  // 片尾判定：时长有效且已播到片尾 2 秒内才算「真结束」。
  // 取流中断 / 解码失败 / HLS 断流时浏览器也可能抛 ended 或停表；若直接切集，等于把没播完的一集吞掉。
  function realEnd(v) {
    var dur = v.duration;
    if (!isFinite(dur) || dur <= 0) return false;
    return (v.currentTime || 0) >= dur - 2;
  }

  // 自动切集的三重守卫（对齐糖葫芦 _autoAdvance && _foreground && !_panelOpen）：
  // ① 连播开关；② 页面在前台；③ 没有弹层挡着（本项目没有独立剧集面板，取「任一遮罩弹层打开」为等价条件）。
  function autoNextAllowed() {
    if (!state.autoNext) return false;
    if ($('player').classList.contains('hidden')) return false;
    // 画中画小窗模式下即使切到其他 App（visibilityState=hidden），仍允许自动连播下一集！
    if (document.visibilityState && document.visibilityState !== 'visible' && !isInPip()) return false;
    var modals = document.querySelectorAll('.modal:not(.hidden)');
    if (modals && modals.length && !isInPip()) return false;
    return true;
  }

  // 末集播完 / 开关关闭 / 后台：只暂停 + 落盘，绝不跨季（季切换是手动功能，这里不引入任何季级跳转）。
  function finishEpisode(v) {
    state.autoNextLatch = true;
    try { v.pause(); } catch (e) {} // 无条件暂停：起播 promise 尚未 resolve 时 v.paused 可能还是 true，按状态判断会漏停
    var dur = Math.floor(v.duration || 0);
    if (state.histKey && dur > 0) histUpdate(dur, dur, true);
    else saveProgress(v);
  }

  // 假结束：不切集，重取当前集并从最后稳定位置续播；每集只恢复一次，避免「恢复→又假结束」死循环。
  function recoverFromFalseEnd(v) {
    if (state.falseEndRecovered) return;
    state.falseEndRecovered = true;
    var dur = isFinite(v.duration) ? v.duration : 0;
    var pos = state.lastPos || 0;
    if (dur > 0 && pos >= dur - 2) pos = Math.max(0, dur - 5);
    toast('播放中断，正在恢复当前集…');
    playEpisode(state.line, state.epIdx, pos, true, true);
  }

  // 片尾自动连播：ended 事件在某些浏览器/HLS 场景不稳定，timeupdate 临近片尾作为兜底。
  function scheduleAutoNext() {
    if (state.autoNextLatch) return;
    var v = $('video');
    if (!v) return;
    if (!autoNextAllowed()) return;           // 开关关闭 / 后台 / 弹层打开：不切集
    if (!canAutoNext()) { finishEpisode(v); return; } // 末集：只暂停 + 落盘
    var key = String(state.line) + ':' + String(state.epIdx);
    state.autoNextLatch = true;
    // 画中画中立刻同步切下一集，避免切到后台后 setTimeout 被 iOS 限频延迟导致小窗断播
    if (isInPip()) {
      nextEpisode({ auto: true });
      return;
    }
    setTimeout(function () {
      if ($('player').classList.contains('hidden') || !autoNextAllowed() ||
          String(state.line) + ':' + String(state.epIdx) !== key) {
        state.autoNextLatch = false;
        return;
      }
      nextEpisode({ auto: true });
    }, 300);
  }

  // ---- 播放失败三级阶梯（A4）----
  // 浏览器的 MediaError.code 只有 4 个值，原文是英文且不区分「网络抖动」和「真解不了」。
  var MEDIA_ERR_TEXT = { 1: '加载被中断', 2: '网络错误', 3: '解码失败', 4: '格式不支持' };
  function mediaErrLabel(code) { return MEDIA_ERR_TEXT[code] || ('媒体错误 ' + code); }
  // 第一级：同档原样重载一次。首包损坏、切档瞬间旧管线残留、CDN 单节点抖动都能靠它救回来，
  // 而且不用降清晰度。加时间戳参数强制绕过浏览器缓存里的失败响应。
  function replaySameSource(label) {
    var v = $('video');
    var src = v.currentSrc || v.getAttribute('src') || '';
    if (!src && !(state.directOpt && state.directOpt.url)) return false;
    state.switchRetried = true;
    state.pendingSeek = Math.floor(v.currentTime || 0);
    state.silentSeek = state.pendingSeek > 3;
    hidePlayerError();
    if (state.directOpt && state.directOpt.direct && state.directOpt.encrypted && state.directOpt.contentKey) {
      // 如果流式模式发生解码异常，同档重试自动切到整集解密模式兜底
      var fallbackToBlob = !!activeMseSession;
      loadSourceIntoVideo({
        url: state.directOpt.url,
        opt: state.directOpt,
        wantHls: false,
        force: !fallbackToBlob,
        forceBlob: fallbackToBlob,
        autoplay: true,
        auto: false
      });
      toast(label + (fallbackToBlob ? '，正切换兼容直连模式重试…' : '，正在重新拉取并解密…'));
      return true;
    }
    v.removeAttribute('src');
    try { v.load(); } catch (e) {}
    if (src.indexOf('blob:') === 0 || (state.directOpt && state.directOpt.direct)) {
      v.src = src || state.directOpt.url;
    } else {
      v.src = src + (src.indexOf('?') === -1 ? '?' : '&') + '_r=' + Date.now();
    }
    var pr = v.play();
    if (pr && pr.catch) pr.catch(function () {});
    toast(label + '，正在同档重试…');
    return true;
  }

  // ---- 播放失败诊断（B6）：把「黑屏 / 报错」分成四种可操作的原因 ----
  // no-source：流本身取不到（502/503/网络断）→ 重试有意义
  // bvc2：档位是 H.266/VVC，设备解不了 → 重试无意义，应切兼容档或换源
  // hevc：容器与音轨能解、视频轨解不了（有声音没画面，往往不触发 error）→ 同样切兼容档
  // playable：地址其实可用，错误另有原因 → 仍给重试
  var diagTimers = [];
  function clearDiag() { while (diagTimers.length) clearTimeout(diagTimers.pop()); }
  function currentCodec() {
    var opt = optionByKey(state.qualityKey);
    return (opt && opt.codec) || '';
  }
  // 用 1 字节 Range 探一次真地址，只为拿 HTTP 状态（blob: 已在本地内存直接判可用）。
  function probeStream(url) {
    if (!url) return Promise.resolve({ ok: false, status: 0 });
    if (url.indexOf('blob:') === 0) return Promise.resolve({ ok: true, status: 200 });
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 4000) : null;
    var isLocal = url.indexOf('/api/') === 0;
    return fetch(url, {
      headers: { Range: 'bytes=0-1' },
      cache: 'no-store',
      credentials: isLocal ? 'same-origin' : 'omit',
      referrerPolicy: 'no-referrer',
      signal: ctrl ? ctrl.signal : undefined
    })
      .then(function (r) {
        var status = r.status;
        // 只有 206 才去读那 1 字节；上游/代理忽略 Range 回 200 时立刻掐断连接，
        // 否则会把整集视频读进内存（4 秒 abort 只能兜时间，流量已经花掉了）。
        if (status !== 206) { try { if (r.body) r.body.cancel(); } catch (e) {} return status; }
        return r.arrayBuffer().then(function () { return status; }, function () { return status; });
      })
      .then(function (status) { return { ok: status === 200 || status === 206, status: status }; })
      .catch(function () { return { ok: false, status: 0 }; })
      .then(function (res) { if (timer) clearTimeout(timer); return res; });
  }
  function classifyPlayback(v, probe) {
    if (probe && probe.status === 415) return 'bvc2'; // 服务端明确说「这个编码浏览器解不了」
    if (probe && !probe.ok) return 'no-source';
    if (!v) return 'playable';
    if (v.videoWidth > 0) return 'playable';
    return currentCodec() === 'vvc' ? 'bvc2' : 'hevc';
  }
  var DIAG_TEXT = {
    'no-source': function (probe) {
      return '内容源暂时不可用（' + (probe && probe.status ? 'HTTP ' + probe.status : '连接失败') + '），可稍后重试或切换数据源。';
    },
    bvc2: function () { return '当前设备不支持该视频编码（H.266/VVC），重试同一档没有意义，请切到 360P 兼容线路或换源。'; },
    hevc: function () { return '当前设备解不了这一档画面（常见于 HEVC 有声音无画面），请切到 360P 兼容线路或换源。'; },
    playable: function () { return '播放异常，但视频地址本身可用，可重试或换一集。'; },
  };
  // 阶梯（同档重试 → 降档）都走完仍失败时调用：先探地址，再按分类给具体话术。
  function diagnoseAndReport(v, fallbackMsg) {
    var url = (v && (v.currentSrc || v.getAttribute('src'))) || '';
    probeStream(url).then(function (probe) {
      var kind = classifyPlayback(v, probe);
      if (kind === 'playable') { showPlayerError(fallbackMsg || DIAG_TEXT.playable(probe), 'playable'); return; }
      showPlayerError(DIAG_TEXT[kind](probe), kind);
      toast(kind === 'no-source' ? '内容源暂时不可用' : '当前设备解不了该编码，建议切 360P 兼容');
    });
  }
  // 有音无画的兜底检查：loadeddata +400ms、loadedmetadata +1200ms 各查一次，仍没画面就提示换档。
  function armStallCheck(v, delay) {
    // P3(W-16)：回调执行后把 id 从数组移除，避免已触发的定时器 id 一直累积。
    var id = setTimeout(function () {
      var at = diagTimers.indexOf(id);
      if (at !== -1) diagTimers.splice(at, 1);
      if (state.playKind !== 'native' || state.hevcFallback) return;
      if (!v || v.paused || v.readyState < 2 || v.videoWidth > 0) return;
      var kind = classifyPlayback(v, null);
      if (kind === 'playable') return;
      showPlayerError(DIAG_TEXT[kind](null), kind);
    }, delay);
    diagTimers.push(id);
  }

  function bindPlayerEvents() {
    var v = $('video');
    v.addEventListener('loadedmetadata', function () {
      // 元数据已到 = 流是活的，慢提示/超时监测到此为止（真实故障由 error / hls ERROR 负责）。
      clearPlayWatchdog();
      // 有些浏览器在换源/换集后会把 playbackRate 复位，元数据就绪时按记住的倍速再设一次。
      try { v.playbackRate = state.rate; } catch (e) {}
      applyRate();
      updateResBadge();
      updateQualityBtn();
      updateReelProgress();
      if (state.pendingSeek > 3 && isFinite(v.duration) && state.pendingSeek < v.duration - 3) {
        if (Math.abs((v.currentTime || 0) - state.pendingSeek) > 1.5) {
          try { v.currentTime = state.pendingSeek; } catch (e) {}
        }
        // 切换清晰度时也走 pendingSeek，但那是同一个位置，不必提示「已续播」。
        if (!state.silentSeek) toast('已续播至 ' + fmtDur(state.pendingSeek));
      }
      state.pendingSeek = 0;
      state.silentSeek = false;
      if (state.switching) { state.switching = false; updateQualityBtn(); }
      // 不在元数据就绪时立刻预取整集（离片尾还早，白占带宽）；续播点已经临近片尾时才提前预取，
      // 正常播放由 timeupdate 的临近片尾分支触发。
      maybePrefetchNext(v);
      clearDiag();
      armStallCheck(v, 1200);
    });
    // 首帧就绪的早检查：有音无画时 videoWidth 一直是 0，早一点提示能少等几秒。
    v.addEventListener('loadeddata', function () {
      revealReelVideo();
      clearDiag();
      armStallCheck(v, 400);
    });
    v.addEventListener('progress', function () {
      updateReelProgress();
      // 只要已经缓冲到数据，就说明是「慢」而不是「坏」，撤掉慢提示与超时监测。
      if (!v.buffered || !v.buffered.length) return;
      if (v.buffered.end(v.buffered.length - 1) > 0) clearPlayWatchdog();
    });
    v.addEventListener('durationchange', updateReelProgress);
    v.addEventListener('volumechange', syncReelMuteBtn);
    v.addEventListener('play', function () {
      if ($('reelPlayIcon')) $('reelPlayIcon').classList.add('hidden');
      syncReelMuteBtn();
      setDanmakuPaused(false);
    });
    v.addEventListener('playing', function () {
      revealReelVideo();
      if ($('reelPlayIcon')) $('reelPlayIcon').classList.add('hidden');
      syncReelMuteBtn();
      setDanmakuPaused(false);
      syncMediaSession();
      // 画中画模式立即把下一集预解密进本地 Blob；普通模式起播 350ms 即预取下一集首段 512KB 并空闲预解 GOP 0，保证秒划秒开
      var tk = state.playToken;
      if (isInPip()) {
        if (activeMseSession && typeof activeMseSession.setBufferAhead === 'function') activeMseSession.setBufferAhead(300);
        prefetchNext({ forPip: true });
      } else {
        setTimeout(function () {
          if (tk === state.playToken && !$('player').classList.contains('hidden')) prefetchNext();
        }, 350);
        setTimeout(function () {
          var prevIdx = (state.epIdx || 0) - 1;
          if (tk === state.playToken && prevIdx >= 0 && !$('player').classList.contains('hidden')) {
            prefetchEpisode(state.line, prevIdx, { metaOnly: true });
          }
        }, 1200);
      }
    });
    v.addEventListener('seeking', function () { seekResetDanmaku(v.currentTime || 0); });
    v.addEventListener('seeked', function () { seekResetDanmaku(v.currentTime || 0); });
    v.addEventListener('timeupdate', function () {
      updateReelProgress();
      tickDanmaku();
      // 记录最后稳定位置：假结束时用它续播，避免从头再来
      if (!v.seeking && v.currentTime > 0) state.lastPos = v.currentTime;
      if (!state.histKey) return;
      var now = Date.now();
      if (now - state.lastSave < 5000) return;
      state.lastSave = now;
      saveProgress(v);
    });
    // 临近片尾兜底：有些浏览器/流不会稳定触发 ended，用 timeupdate 补一次。
    v.addEventListener('timeupdate', function () {
      if (v.paused || v.seeking) return;
      if (!isFinite(v.duration) || v.duration <= 1) return;
      // 转码 HLS 还在追加分片时 duration 会一路变长，此时「close to duration」不代表播完；
      // 等清单 ENDLIST（hlsLive=false）后再判断，否则会在第 3–4 秒就把没播完的一集跳过。
      if (state.hlsMode && state.hlsLive) return;
      if (v.currentTime < 5) return;   // 极短窗口（清单刚就绪）不参与片尾判定
      // 临近片尾提前抓下一集的分集直链：切集时直接复用，避免「切了再等取址」的卡顿。
      if (v.duration - v.currentTime <= NEXT_PREFETCH_AHEAD) prefetchNext();
      if (v.currentTime > 0 && v.duration - v.currentTime <= 0.6) scheduleAutoNext();
    });
    v.addEventListener('pause', function () {
      setDanmakuPaused(true);
      if (reelSwitching) return;
      saveProgress(v);
      if ($('reelPlayIcon') && !v.seeking && !v.ended && !$('player').classList.contains('hidden')) {
        $('reelPlayIcon').classList.remove('hidden');
      }
    });
    v.addEventListener('ended', function () {
      // 转码清单尚未结束（没有 ENDLIST）：浏览器只是播到了「当前已产出」的末尾，
      // 后面还有分片要追加，继续播即可，绝不能当成片尾去切下一集。
      if (state.hlsMode && state.hlsLive) { try { v.play(); } catch (e) {} return; }
      // 假结束（时长为 0 或离片尾还差得远）说明是取流/解码中断，重播当前集而不是切下一集
      if (!realEnd(v)) { recoverFromFalseEnd(v); return; }
      var dur = Math.floor(v.duration || 0);
      if (state.histKey) histUpdate(dur, dur, true);
      scheduleAutoNext();
    });
    // HEVC 在 Chrome/Edge 上常见「有声音没画面」：容器与音轨能解，视频轨不支持，且不触发 error。
    // 播了 2 秒还拿不到 videoWidth 就判定该档解不出来：先降到「本机可播的下一档高清」，
    // 360P 兼容只做最后一档（以前直接掉到 360P，明明还有 720P 转码档可用）。
    v.addEventListener('timeupdate', function () {
      if (state.playKind !== 'native') return;
      if (v.videoWidth > 0) { clearDiag(); return; }
      if (state.hevcFallback || state.switching) return;
      if (v.paused || v.readyState < 2) return;
      if (v.currentTime < 2) return;
      autoFallbackOnce();
    });
    // 播放失败三级阶梯：同档重试一次 → 回退 360P 兼容线路一次 → 给出具体原因。
    // 旧实现只处理 code 3/4 且直接降档，网络类错误（code 2）完全没提示，页面就那么黑着。
    v.addEventListener('error', function () {
      var err = v.error;
      if (!err) return;
      // 换源/切档时我们自己 removeAttribute('src')+load() 也会触发 ABORTED，不是真故障。
      if (err.code === 1) return;
      if (state.switching) { state.switching = false; updateQualityBtn(); }
      if (state.playKind !== 'native') return;
      var label = mediaErrLabel(err.code);
      // 第一级：刚起播/刚切档 10 秒内失败，先原样重载一次同档（一次性标志，避免失败循环）。
      if (!state.switchRetried && Date.now() - state.switchAt < 10000 && replaySameSource(label)) return;
      // 第二级：先降到「本机可播的下一档高清」，都不可播才回退 360P 兼容（整段播放有次数上限）。
      if (!state.hevcFallback && autoFallbackOnce(label)) return;
      // 第三级：阶梯走完还失败，探一次真地址再给结论——「源挂了」和「设备解不了」要分开说，
      // 否则用户对着编码问题一直点重试，或者对着源故障去切清晰度。
      var msg = '播放失败：' + label + '，可尝试切换数据源或换一集';
      diagnoseAndReport(v, msg);
      toast(msg);
    });
    v.addEventListener('dblclick', function (e) { e.preventDefault(); toggleFullscreen(); });
    // 全屏浮层：桌面鼠标移动自动唤出；触屏改在轻触时由手势引擎唤出，避免上下滑切集时误弹浮层
    var fsEl = fsBox();
    if (fsEl) {
      fsEl.addEventListener('mousemove', showPlayerUi, { passive: true });
    }
    document.addEventListener('keydown', onPlayerKey);
    var onNativeFsChange = function () {
      var hasElFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (!hasElFs) {
        if (landFallbackLock) { landFallbackLock = false; syncFullBtn(); return; }
        if (state.landscapeFs && !state.landscapeRot) state.landscapeFs = false;
        try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
      }
      syncFullBtn();
    };
    var onLandscapeViewportChange = function () {
      if (state.landscapeFs) syncLandscapeLayout();
    };
    document.addEventListener('fullscreenchange', onNativeFsChange);
    document.addEventListener('webkitfullscreenchange', onNativeFsChange);
    window.addEventListener('resize', onLandscapeViewportChange, { passive: true });
    window.addEventListener('orientationchange', onLandscapeViewportChange, { passive: true });
    // iOS 原生视频全屏没有 fullscreenchange，只能靠这组 webkit 事件同步按钮与 state
    v.addEventListener('webkitbeginfullscreen', function () { state.iosFs = true; syncFullBtn(); });
    v.addEventListener('webkitendfullscreen', function () { state.iosFs = false; syncFullBtn(); });
    // 画中画小窗状态同步（标准 API + iOS WebKit PresentationMode）
    v.addEventListener('enterpictureinpicture', onPipStateChange);
    v.addEventListener('leavepictureinpicture', onPipStateChange);
    v.addEventListener('webkitpresentationmodechanged', onPipStateChange);
  }

  function onPlayerKey(e) {
    if ($('player').classList.contains('hidden')) return;
    var t = e.target || {};
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || t.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var v = $('video'), k = e.key;
    showPlayerUi();
    if (k === 'Escape') {
      if ($('playerMoreSheet') && !$('playerMoreSheet').classList.contains('hidden')) { closeMoreSheet(); return; }
      if ($('epSheet') && !$('epSheet').classList.contains('hidden')) { closeEpSheet(); return; }
      closeQualityMenu();
      // 正常浏览器 Esc 会自己退出元素全屏；PWA / iframe 里不一定，这里补一刀保证退得掉。
      if (state.landscapeFs) exitLandscapeFullscreen();
      else if (isFullscreen()) toggleFullscreen();
      else closePlayer();
      return;
    }
    if (k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K') {
      e.preventDefault();
      if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
      else v.pause();
    } else if (k === 'ArrowLeft') {
      e.preventDefault(); v.currentTime = Math.max(0, (v.currentTime || 0) - 5); toast('后退 5 秒');
    } else if (k === 'ArrowRight') {
      e.preventDefault(); v.currentTime = (v.currentTime || 0) + 5; toast('前进 5 秒');
    } else if ((k === 'ArrowUp' && e.shiftKey) || k === '+' || k === '=') {
      e.preventDefault(); v.volume = Math.min(1, Math.round((v.volume + 0.1) * 10) / 10);
      toast('音量 ' + Math.round(v.volume * 100) + '%');
    } else if ((k === 'ArrowDown' && e.shiftKey) || k === '-') {
      e.preventDefault(); v.volume = Math.max(0, Math.round((v.volume - 0.1) * 10) / 10);
      toast('音量 ' + Math.round(v.volume * 100) + '%');
    } else if (k === 'ArrowUp' || k === 'PageUp' || k === 'p' || k === 'P') {
      e.preventDefault(); prevEpisode();
    } else if (k === 'ArrowDown' || k === 'PageDown' || k === 'n' || k === 'N') {
      e.preventDefault(); nextEpisode();
    } else if (k === 'e' || k === 'E') {
      e.preventDefault(); toggleEpSheet();
    } else if (k === 'm' || k === 'M') {
      v.muted = !v.muted; syncReelMuteBtn(); toast(v.muted ? '已静音' : '取消静音');
    } else if (k === 'f' || k === 'F') {
      e.preventDefault(); toggleFullscreen();
    } else if (k === 'l' || k === 'L') {
      e.preventDefault(); toggleLandscapeFullscreen();
    } else if (k === 'i' || k === 'I') {
      e.preventDefault(); togglePip();
    } else if (k === 'd' || k === 'D') {
      e.preventDefault(); toggleDanmaku();
    } else if (k === 'g' || k === 'G') {
      e.preventDefault(); toggleMoreSheet();
    } else if (k === ',' || k === '<') {
      e.preventDefault(); cycleRate(-1);
    } else if (k === '.' || k === '>') {
      e.preventDefault(); cycleRate(1);
    }
  }

  // 清晰度写进地址栏（?quality=compat）：刷新、前进后退、把链接发给别人时还是这一档。
  // 注意不能叫 q——?q= 是搜索关键词（bootFromQuery 会拿它直接 doSearch）。其它参数原样保留。
  // 只把「用户手动选过的档位」写进地址栏；自动选择/自动降档一律不写，
  // 否则自动兜底到 360P 后参数会残留，下一部剧/下一集也被压在低清（高分辨率永远优先）。
  function syncQualityParam(key) {
    try {
      var k = state.qUserChose ? (key || '') : '';
      state.qParamOwner = k ? dramaKey() : '';
      var u = new URL(location.href);
      var cur = u.searchParams.get('quality') || '';
      if (cur === k) return;
      if (k) u.searchParams.set('quality', k); else u.searchParams.delete('quality');
      history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  function urlQualityParam() {
    try { return new URLSearchParams(location.search).get('quality') || ''; } catch (e) { return ''; }
  }

  // ---- 下一集预取（临近片尾提前加载） ----
  // 目标：播放到距片尾 NEXT_PREFETCH_AHEAD 秒时，提前把下一集的 /api/play（分集直链）抓回来并缓存；
  // 切集时 playEpisode 直接复用这份响应，省掉「上游取址 + 首块解密」那 300~800ms。
  // - 直链 mp4：用隐藏 <video> 预拉首帧，让服务端先完成取址/首块解密；
  // - HLS（含红果转码档）：先 fetch 清单（会启动服务端转码任务），再拉首个分片预热；
  // - 缓存带 TTL，最多记 6 条；关闭播放器/换源时中止正在预热的请求。
  var PREFETCH_MAX = 6;
  var PREFETCH_TTL = 5 * 60 * 1000;   // 预取结果 5 分钟内有效（上游直链带签名，不能长期复用）
  var NEXT_PREFETCH_AHEAD = 20;       // 距片尾 20 秒开始预取（每次 timeupdate 判断，缓存/占位去重）
  var prefetchCache = new Map();
  var prefetchEl = null;
  var prefetchKey = '';
  var prefetchAbort = null;

  // 缓存键含「源 + 剧 + 线路 + 集序号」，换源/换剧/换线路都不会误命中。
  function episodePlayKey(lineIdx, epIdx) {
    var id = state.detail ? String(state.detail.id || '') : '';
    return state.viewSource + '|' + id + '|' + lineIdx + '|' + epIdx;
  }
  // playEpisode 命中预取时直接拿完整 /api/play 响应；过期则回落到正常请求。
  function readPrefetchedPlay(key) {
    var hit = prefetchCache.get(key);
    if (hit && hit.play && (Date.now() - hit.at) < PREFETCH_TTL) return hit.play;
    return null;
  }
  // 只在「已经接近片尾」时预取：元数据刚就绪时离片尾往往还有整集，提前拉纯属浪费带宽。
  function maybePrefetchNext(v) {
    if (!v || !isFinite(v.duration) || v.duration <= 0) return;
    // 起播/续播刚开始时 currentTime 还在 0 附近：此时 duration 可能只是转码清单的「已生成部分」
    // （红果 HLS 一开始只报十几秒），不能把它误当成「这一集只剩十几秒」而立刻预取下一集。
    if ((v.currentTime || 0) < 5) return;
    if (v.duration - (v.currentTime || 0) > NEXT_PREFETCH_AHEAD) return;
    prefetchNext();
  }
  // 预取要挑「下一集真正会播的那一档」：默认 auto 可能是 HEVC/VVC，不支持 HEVC 的机子预热了也白费。
  function prefetchOptionFor(r) {
    if (!r || !r.url) return null;
    var opts = r.quality && Array.isArray(r.quality.options) ? r.quality.options : [];
    if (!opts.length) {
      return {
        url: r.url,
        direct: r.direct === true,
        encrypted: r.encrypted === true,
        contentKey: r.contentKey || '',
        backupUrls: Array.isArray(r.backupUrls) ? r.backupUrls : [],
        hls: r.type === 'hls'
      };
    }
    var pick = null;
    if (state.qualityKey) pick = opts.filter(function (o) { return o.key === state.qualityKey; })[0] || null;
    if (!pick && !hevcSupported()) pick = opts.filter(function (o) { return o.codec === 'h264'; })[0] || null;
    if (!pick) pick = opts.filter(function (o) { return o.key === 'auto'; })[0] || opts[0];
    return pick || { url: r.url };
  }
  function warmPrefetchUrl(optOrUrl, type, key, forPip) {
    var opt = (optOrUrl && typeof optOrUrl === 'object') ? optOrUrl : { url: optOrUrl };
    var url = opt && opt.url;
    if (!url) return;
    // 客户端直连加密档：
    // - 画中画模式下（单集 <= 28MB）直接后台整集解密为原生 MP4 Blob 缓存在内存，确保切微信挂小窗也能 0 延迟无 JS 定时器自动连播下一集；
    // - 普通观看模式仅预取前 512KB（moov + 首段 GOP，秒开且省流量）。
    if (opt.direct && opt.encrypted && opt.contentKey) {
      var wantFullBlob = (forPip || isInPip()) && (!opt.size || opt.size <= 28 * 1024 * 1024);
      if (!wantFullBlob && window.HongguoFmp4 && window.HongguoFmp4.canStreamCodec(opt.codec)) {
        if (prefetchDirectAbort) { try { prefetchDirectAbort.abort(); } catch (e) {} }
        var hCtrl = (typeof AbortController === 'function') ? new AbortController() : null;
        prefetchDirectAbort = hCtrl;
        window.HongguoFmp4.prefetchHead(opt, hCtrl ? hCtrl.signal : undefined)
          .catch(function () {})
          .then(function () { if (prefetchDirectAbort === hCtrl) prefetchDirectAbort = null; });
        return;
      }
      fetchAndDecryptDirect(opt, { silent: true }).catch(function () {});
      return;
    }
    var u = authUrl(url);
    if (!u) return;
    var isHls = !!opt.hls || type === 'hls' || /\.m3u8(\?|$)/i.test(String(url));
    if (isHls) {
      if (prefetchAbort) { try { prefetchAbort.abort(); } catch (e) {} }
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      prefetchAbort = ctrl;
      // 清单可能是「主清单 → 子清单 → 分片」两级，逐层解析，最多下探两层，
      // 直到拿到真正的分片再按 Range 拉首段（只拿首段，不整集偷流量）。
      function resolveHlsUrl(raw, base) {
        try {
          if (/^https?:/i.test(raw)) return raw;
          return new URL(raw, base || location.href).href;
        } catch (e) { return ''; }
      }
      function warmHls(manifestUrl, depth) {
        if (!manifestUrl || depth > 2) return Promise.resolve(null);
        var target = authUrl(manifestUrl);
        var isLocal = target.indexOf('/api/') === 0;
        return fetch(target, {
          cache: 'no-store',
          credentials: isLocal ? 'same-origin' : 'omit',
          referrerPolicy: 'no-referrer',
          headers: { Accept: 'application/vnd.apple.mpegurl' },
          signal: ctrl ? ctrl.signal : undefined
        })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.text();
          })
          .then(function (text) {
            var firstSeg = '';
            String(text).split(/\r?\n/).some(function (line) {
              var s = line.trim();
              if (!s || s.charAt(0) === '#') return false;
              firstSeg = s;
              return true;
            });
            if (!firstSeg) return null;
            var nextUrl = resolveHlsUrl(firstSeg, manifestUrl);
            if (!nextUrl) return null;
            // 子清单继续下探；分片才真正预拉首段。
            var isManifest = /\.m3u8(\?|$)/i.test(firstSeg) || /\/api\/(?:hls|tc)\b/i.test(firstSeg);
            if (isManifest) return depth < 2 ? warmHls(nextUrl, depth + 1) : null;
            var segTarget = authUrl(nextUrl);
            return fetch(segTarget, {
              cache: 'no-store',
              credentials: segTarget.indexOf('/api/') === 0 ? 'same-origin' : 'omit',
              referrerPolicy: 'no-referrer',
              headers: { Range: 'bytes=0-262143' },
              signal: ctrl ? ctrl.signal : undefined
            })
              .then(function (x) { return x.arrayBuffer(); });
          });
      }
      warmHls(u, 0)
        .catch(function () {
          // 预热失败不影响正常播放：真正切集时还会按正常链路重取。
        })
        .then(function () { if (prefetchAbort === ctrl) prefetchAbort = null; });
      return;
    }
    // 直链 mp4：隐藏 <video> 只拉首帧，不偷偷吃掉整集流量。
    if (prefetchEl) {
      try { prefetchEl.removeAttribute('src'); prefetchEl.load(); if (prefetchEl.parentNode) prefetchEl.parentNode.removeChild(prefetchEl); } catch (e) {}
      prefetchEl = null;
    }
    var el = document.createElement('video');
    el.preload = 'auto';
    el.muted = true;
    el.playsInline = true;
    el.setAttribute('referrerpolicy', 'no-referrer');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    el.addEventListener('loadeddata', function () {
      try { el.removeAttribute('src'); el.load(); if (el.parentNode) el.parentNode.removeChild(el); } catch (e) {}
      if (prefetchEl === el) prefetchEl = null;
    }, { once: true });
    prefetchEl = el;
    document.body.appendChild(el);
    el.src = u;
  }

  function prefetchEpisode(lineIdx, targetIdx, opts) {
    var forPip = !!(opts && opts.forPip) || isInPip();
    var metaOnly = !!(opts && opts.metaOnly) && !forPip;
    if ($('player').classList.contains('hidden')) return;
    var d = state.detail; if (!d) return;
    var line = d.lines[lineIdx]; if (!line) return;
    var ep = line.episodes[targetIdx]; if (!ep) return;
    if (navigator.connection && navigator.connection.saveData) return;
    var key = episodePlayKey(lineIdx, targetIdx);
    var cached = prefetchCache.get(key);
    if (cached && cached.play && (Date.now() - cached.at) < PREFETCH_TTL) {
      if (forPip) {
        var opt0 = prefetchOptionFor(cached.play);
        if (opt0 && opt0.direct && opt0.encrypted && opt0.contentKey && !directBlobCache.get(directCacheKey(opt0))) {
          warmPrefetchUrl(opt0, cached.play.type, key, true);
        }
      } else if (!metaOnly && !cached.warmed) {
        cached.warmed = true;
        warmPrefetchUrl(prefetchOptionFor(cached.play), cached.play.type, key, false);
      }
      return;
    }
    if (prefetchKey === key) return;
    prefetchKey = key;
    api('/api/play', { source: state.viewSource, flag: line.flag, id: ep.id }).then(function (r) {
      if (!r || !r.url) { if (prefetchKey === key) prefetchKey = ''; return; }
      prefetchCache.set(key, { at: Date.now(), play: r, url: r.url, warmed: !metaOnly });
      trimPrefetch();
      if (prefetchKey === key) prefetchKey = '';
      if (!metaOnly) warmPrefetchUrl(prefetchOptionFor(r), r.type, key, forPip);
    }).catch(function () { if (prefetchKey === key) prefetchKey = ''; });
  }
  function prefetchNext(opts) {
    prefetchEpisode(state.line, (state.epIdx || 0) + 1, opts);
  }
  function trimPrefetch() {
    while (prefetchCache.size > PREFETCH_MAX) prefetchCache.delete(prefetchCache.keys().next().value);
  }
  function stopPrefetch() {
    prefetchKey = '';
    if (prefetchAbort) { try { prefetchAbort.abort(); } catch (e) {} prefetchAbort = null; }
    if (prefetchDirectAbort) { try { prefetchDirectAbort.abort(); } catch (e) {} prefetchDirectAbort = null; }
    if (!prefetchEl) return;
    try { prefetchEl.removeAttribute('src'); prefetchEl.load(); if (prefetchEl.parentNode) prefetchEl.parentNode.removeChild(prefetchEl); } catch (e) {}
    prefetchEl = null;
  }
  function closePlayer(fromPop) {
    var wasOpen = !$('player').classList.contains('hidden');
    // 先退全屏与画中画小窗
    exitPipIfActive();
    if (state.landscapeFs) exitLandscapeFullscreen(true);
    if (state.webFs) exitWebFullscreen();
    if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
    var v = $('video');
    if (v.webkitDisplayingFullscreen && v.webkitExitFullscreen) { try { v.webkitExitFullscreen(); } catch (e) {} }
    // 关掉播放器后，仍在路上的 /api/play 响应与直连下载不应再把播放器打开。
    playSeq++;
    directLoadSeq++;
    abortActiveDirect();
    destroyMseSession();
    hideDirectLoading();
    state.directOpt = null;
    syncDirectBadge();
    // P2(W-09)：让起播后 1.2s 的「后台补档」定时器失效，避免关闭后仍重新取流、写回 ?quality=。
    state.playToken = (state.playToken || 0) + 1;
    closeQualityMenu();
    hidePlayerError();
    clearDiag();
    clearPlayWatchdog();
    state.autoNextLatch = false;
    saveProgress(v);
    try { v.pause(); } catch (e) {}
    v.removeAttribute('src'); try { v.load(); } catch (e) {}
    stopPrefetch();
    destroyHls();
    state.hlsMode = false;
    state.switching = false;
    resetReelTrack(true);
    if (typeof clearDanmaku === 'function') clearDanmaku();
    if (enhanceCtl) enhanceCtl.setActive(false);
    closeEpSheet(true);
    closeMoreSheet(true);
    document.body.classList.remove('player-open');
    $('player').classList.add('hidden');
    if (wasOpen && !fromPop) popNavLayer('player');
  }

  function prevEpisode() {
    var d = state.detail; if (!d) return false;
    var line = d.lines[state.line]; if (!line) return false;
    var prev = (state.epIdx || 0) - 1;
    if (prev < 0) {
      toast('已经是第一集');
      return false;
    }
    commitReelSlide('down', prev, { auto: false, instant: isInPip() || document.hidden });
    return true;
  }

  function nextEpisode(opts) {
    var auto = !!(opts && opts.auto);
    var d = state.detail; if (!d) return false;
    var line = d.lines[state.line]; if (!line) return false;
    var next = (state.epIdx || 0) + 1;
    if (next >= line.episodes.length) {
      state.autoNextLatch = false;
      if (!auto) toast('已经是最后一集');
      return false;
    }
    commitReelSlide('up', next, { auto: auto, instant: (auto && document.hidden) || isInPip() });
    return true;
  }

  // ---- 红果同款三槽沉浸式竖屏滑剧引擎（1:1 跟手、无黑屏无缝换槽） ----
  var reelSeeking = false;
  var reelSeekPct = 0;
  var epSheetRangeIdx = 0;
  var EP_PAGE_SIZE = 30;
  var reelAnimating = false;
  var reelSwitching = false;
  var reelAnimTimer = null;
  var reelAnimCleanup = null;

  function revealReelVideo() {
    var v = $('video');
    if (v) v.style.opacity = '';
    var bd = $('reelCurrBackdrop');
    if (bd) bd.classList.add('ready');
  }

  function coverReelVideo(badgeText) {
    var v = $('video');
    if (v) v.style.opacity = '0';
    var bd = $('reelCurrBackdrop');
    if (bd) {
      if ($('reelCurrBadge')) $('reelCurrBadge').textContent = badgeText || '';
      bd.classList.remove('ready');
    }
  }

  function clearReelMovingState() {
    reelSwitching = false;
    var v = $('video');
    if (v && v.dataset) delete v.dataset.switching;
    var stage = $('reelStage');
    if (stage) stage.classList.remove('reel-moving');
  }

  function resetReelTrack(restoreVideo) {
    if (reelAnimTimer) { clearTimeout(reelAnimTimer); reelAnimTimer = null; }
    if (reelAnimCleanup) { reelAnimCleanup(); reelAnimCleanup = null; }
    reelAnimating = false;
    clearReelMovingState();
    var track = $('reelTrack');
    if (track) {
      track.classList.add('dragging');
      track.style.transform = 'translate3d(0, 0, 0)';
      void track.offsetHeight;
      track.classList.remove('dragging');
    }
    if (restoreVideo) revealReelVideo();
  }

  function setImgSrcSafe(img, url) {
    if (!img) return;
    var u = posterUrl(url || '');
    if (img.dataset.rawSrc === u) return;
    img.dataset.rawSrc = u;
    img.decoding = 'async';
    img.src = u;
    if (typeof img.decode === 'function') img.decode().catch(function () {});
  }

  function fillReelGhostSlide(prefix, d, eps, targetIdx, dirLabel) {
    var slide = $('reelSlide' + prefix);
    if (!slide) return;
    if (!d || targetIdx < 0 || targetIdx >= eps.length) {
      slide.classList.add('hidden');
      return;
    }
    slide.classList.remove('hidden');
    var ep = eps[targetIdx];
    var epLabel = (ep && ep.name) ? ep.name : ('第 ' + (targetIdx + 1) + ' 集');
    var cover = (ep && ep.cover) || d.cover || '';
    var title = d.title || '';
    var desc = d.desc ? String(d.desc).replace(/\s+/g, ' ').trim() : '';
    setImgSrcSafe($('reel' + prefix + 'Bg'), cover);
    setImgSrcSafe($('reel' + prefix + 'Poster'), cover);
    if ($('reel' + prefix + 'Badge')) $('reel' + prefix + 'Badge').textContent = epLabel + (dirLabel ? (' · ' + dirLabel) : '');
    if ($('reel' + prefix + 'Title')) $('reel' + prefix + 'Title').textContent = title;
    if ($('reel' + prefix + 'Sub')) $('reel' + prefix + 'Sub').textContent = desc;
    if ($('reel' + prefix + 'EpBar')) $('reel' + prefix + 'EpBar').textContent = '选集 · 第 ' + (targetIdx + 1) + ' / ' + eps.length + ' 集';
  }

  function syncReelSlides() {
    var d = state.detail;
    var line = d && d.lines && d.lines[state.line];
    var eps = (line && line.episodes) || [];
    var idx = state.epIdx || 0;
    var ep = eps[idx];
    var cover = (ep && ep.cover) || (d && d.cover) || '';
    setImgSrcSafe($('reelCurrBg'), cover);
    setImgSrcSafe($('reelCurrPoster'), cover);
    fillReelGhostSlide('Prev', d, eps, idx - 1, '上一集');
    fillReelGhostSlide('Next', d, eps, idx + 1, '下一集');
  }

  function commitReelSlide(dir, targetIdx, opts) {
    opts = opts || {};
    var d = state.detail;
    var line = d && d.lines && d.lines[state.line];
    var eps = (line && line.episodes) || [];
    if (!d || targetIdx < 0 || targetIdx >= eps.length) return;

    var track = $('reelTrack');
    var stage = $('reelStage');
    var v = $('video');
    if (opts.instant || !track || !stage || $('player').classList.contains('hidden')) {
      resetReelTrack(false);
      playEpisode(state.line, targetIdx, 0, !!opts.auto);
      return;
    }

    if (reelAnimating) resetReelTrack(false);
    // 先读取几何尺寸，避免后续 DOM 写入后触发强制同步重排（Layout Thrashing）
    var stageH = stage.clientHeight || window.innerHeight || 720;
    var targetY = dir === 'up' ? -stageH : stageH;
    var targetEp = eps[targetIdx];
    var targetLabel = (targetEp && targetEp.name) ? targetEp.name : ('第 ' + (targetIdx + 1) + ' 集');

    reelAnimating = true;
    reelSwitching = true;
    stage.classList.add('reel-moving');
    if (v && v.dataset) v.dataset.switching = '1';

    // 确保目标方向滑槽可见、反方向滑槽隐藏，将合成层开销减半
    var inSlide = $(dir === 'up' ? 'reelSlideNext' : 'reelSlidePrev');
    var outSlide = $(dir === 'up' ? 'reelSlidePrev' : 'reelSlideNext');
    if (inSlide) inSlide.classList.remove('hidden');
    if (outSlide) outSlide.classList.add('hidden');

    // 切集瞬间暂停旧集（reelSwitching 跳过同步写 localStorage 与 WebGL 重绘，零掉帧滑出）
    try { if (v && !v.paused) v.pause(); } catch (e) {}
    if ($('reelPlayIcon')) $('reelPlayIcon').classList.add('hidden');

    if (!opts.fromDrag) {
      track.classList.remove('dragging');
      void track.offsetHeight;
    } else {
      track.classList.remove('dragging');
    }

    var settled = false;
    function finishSwap() {
      if (settled) return;
      settled = true;
      if (reelAnimTimer) { clearTimeout(reelAnimTimer); reelAnimTimer = null; }
      if (reelAnimCleanup) { reelAnimCleanup(); reelAnimCleanup = null; }
      reelAnimating = false;
      clearReelMovingState();

      // 轨道从 ±100% 瞬时归零前先盖上封面底图，并直接交给 playEpisode 统一刷新浮层（消除双倍 syncReelOverlay）
      state.epIdx = targetIdx;
      coverReelVideo(targetLabel + ' · 加载中…');
      track.classList.add('dragging');
      track.style.transform = 'translate3d(0, 0, 0)';
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          if (!reelAnimating && track) track.classList.remove('dragging');
        });
      });

      playEpisode(state.line, targetIdx, 0, !!opts.auto);
    }

    function onEnd(ev) {
      if (ev.target !== track || ev.propertyName !== 'transform') return;
      finishSwap();
    }
    track.addEventListener('transitionend', onEnd);
    reelAnimCleanup = function () { track.removeEventListener('transitionend', onEnd); };
    reelAnimTimer = setTimeout(finishSwap, 300);
    track.style.transform = 'translate3d(0, ' + targetY.toFixed(1) + 'px, 0)';

    // 把弹幕 DOM 清理与预取放到下一帧启动，绝不阻塞松手第一帧的 GPU 滑出动画
    requestAnimationFrame(function () {
      if (typeof clearDanmaku === 'function') clearDanmaku();
      prefetchEpisode(state.line, targetIdx);
    });
  }

  function syncReelMuteBtn() {
    var v = $('video'), btn = $('btnReelMute');
    if (!v || !btn) return;
    var muted = v.muted || v.volume === 0;
    var txt = btn.querySelector('.rail-txt');
    if (txt) txt.textContent = muted ? '已静音' : '声音';
    btn.classList.toggle('on', muted);
  }

  function syncReelOverlay() {
    var d = state.detail;
    var line = d && d.lines && d.lines[state.line];
    var eps = (line && line.episodes) || [];
    var idx = state.epIdx || 0;
    var ep = eps[idx];
    if ($('pTitle')) $('pTitle').textContent = (d && d.title) || '';
    if ($('pEpMeta')) {
      $('pEpMeta').textContent = eps.length ? ('第 ' + (idx + 1) + ' 集') : '';
    }
    if ($('pSub')) {
      var desc = (d && d.desc) ? String(d.desc).replace(/\s+/g, ' ').trim() : '';
      $('pSub').textContent = desc;
    }
    if ($('reelEpBarText')) {
      $('reelEpBarText').textContent = eps.length ? ('选集 · 第 ' + (idx + 1) + ' / ' + eps.length + ' 集') : '选集';
    }
    var favBtn = $('btnReelFav');
    if (favBtn && d) {
      var favOn = !!state.user && isFav(state.viewSource, d.id);
      favBtn.classList.toggle('on', favOn);
      var fTxt = favBtn.querySelector('.rail-txt');
      if (fTxt) fTxt.textContent = favOn ? '已收藏' : '收藏';
    }
    var foBtn = $('btnReelFollow');
    if (foBtn && d) {
      var foOn = !!state.user && isFollow(state.viewSource, d.id);
      foBtn.classList.toggle('follow-on', foOn);
      var wTxt = foBtn.querySelector('.rail-txt');
      if (wTxt) wTxt.textContent = foOn ? '追剧中' : '追剧';
    }
    syncReelMuteBtn();
    syncPipBtn();
    syncMediaSession();
    syncReelSlides();
    if ($('epSheet') && !$('epSheet').classList.contains('hidden')) renderEpSheet();
  }

  function updateReelProgress() {
    var v = $('video'); if (!v) return;
    var dur = (v.duration && isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
    var cur = v.currentTime || 0;
    var pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    if (!reelSeeking) {
      if ($('reelPlayBar')) $('reelPlayBar').style.width = pct + '%';
      if ($('reelThumb')) $('reelThumb').style.left = pct + '%';
      if ($('reelTimeCur')) $('reelTimeCur').textContent = fmtDur(cur);
    }
    if ($('reelTimeDur')) $('reelTimeDur').textContent = fmtDur(dur);
    if ($('reelBufBar') && dur > 0 && v.buffered && v.buffered.length) {
      var bEnd = 0;
      for (var i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= cur + 1 && v.buffered.end(i) > bEnd) bEnd = v.buffered.end(i);
      }
      if (!bEnd) bEnd = v.buffered.end(v.buffered.length - 1);
      $('reelBufBar').style.width = Math.max(0, Math.min(100, (bEnd / dur) * 100)) + '%';
    }
  }

  function openEpSheet() {
    if (!state.detail) return;
    closeMoreSheet(true);
    epSheetRangeIdx = Math.floor((state.epIdx || 0) / EP_PAGE_SIZE);
    renderEpSheet();
    var wasHidden = $('epSheet') && $('epSheet').classList.contains('hidden');
    if ($('epSheetMask')) $('epSheetMask').classList.remove('hidden');
    if ($('epSheet')) $('epSheet').classList.remove('hidden');
    if (wasHidden) pushNavLayer('sheet:ep', false);
  }
  function closeEpSheet(fromPop) {
    var wasOpen = $('epSheet') && !$('epSheet').classList.contains('hidden');
    if ($('epSheetMask')) $('epSheetMask').classList.add('hidden');
    if ($('epSheet')) $('epSheet').classList.add('hidden');
    if (wasOpen && !fromPop) popNavLayer('sheet:ep');
  }
  function toggleEpSheet() {
    if ($('epSheet') && !$('epSheet').classList.contains('hidden')) closeEpSheet();
    else openEpSheet();
  }

  // ---- 播放设置抽屉 + GPU 实时画质增强控制器 ----
  var enhanceCtl = null;
  function syncEnhanceUi(statusState, statusMsg) {
    if (!enhanceCtl) return;
    var cfg = enhanceCtl.getSettings();
    var isOn = cfg.mode !== 'original';
    if ($('moreEnhanceDot')) $('moreEnhanceDot').classList.toggle('hidden', !isOn);
    if ($('enhStrengthRow')) $('enhStrengthRow').classList.toggle('hidden', !isOn);
    if ($('btnEnhCompare')) $('btnEnhCompare').classList.toggle('hidden', !isOn);
    if ($('enhStrength')) $('enhStrength').value = String(cfg.strength);
    if ($('enhStrengthVal')) $('enhStrengthVal').textContent = cfg.strength + '%';
    var modesBox = $('enhModes');
    if (modesBox) {
      modesBox.querySelectorAll('.ps-seg-btn').forEach(function (b) {
        b.classList.toggle('active', b.dataset.enhMode === cfg.mode);
      });
    }
    var tipEl = $('enhTip');
    if (tipEl) {
      if (cfg.mode === 'cas') tipEl.textContent = '智能锐化 · 真人剧推荐';
      else if (cfg.mode === 'clear') tipEl.textContent = '超清通透增强';
      else if (cfg.mode === 'anime') tipEl.textContent = '漫剧与动漫超分';
      else tipEl.textContent = '';
    }
    if ($('enhStatus') && statusMsg) {
      $('enhStatus').textContent = statusMsg;
    }
  }
  function initVideoEnhance() {
    if (enhanceCtl || !window.HongguoEnhance) return;
    enhanceCtl = window.HongguoEnhance.createController({
      video: $('video'),
      canvas: $('enhanceCanvas'),
      svgMatrix: $('hgSharpenMatrix'),
      svgFilterId: 'hgSharpenFilter',
      onStatus: function (st, msg) { syncEnhanceUi(st, msg); }
    });
    syncEnhanceUi('idle', enhanceCtl.getSettings().mode === 'original' ? '原画未开启' : (enhanceCtl.labelOf(enhanceCtl.getSettings().mode) + ' · 待播放'));

    var modesBox = $('enhModes');
    if (modesBox) {
      modesBox.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('.ps-seg-btn') : null;
        if (!b || !b.dataset.enhMode) return;
        var next = enhanceCtl.setSettings({ mode: b.dataset.enhMode });
        syncEnhanceUi();
        toast('画质增强：' + enhanceCtl.labelOf(next.mode));
      });
    }
    var slider = $('enhStrength');
    if (slider) {
      slider.addEventListener('input', function () {
        var val = Number(slider.value) || 60;
        if ($('enhStrengthVal')) $('enhStrengthVal').textContent = val + '%';
        enhanceCtl.setSettings({ strength: val });
      });
    }
    var cmpBtn = $('btnEnhCompare');
    if (cmpBtn) {
      var startCmp = function (e) { e.preventDefault(); cmpBtn.classList.add('holding'); enhanceCtl.setComparing(true); };
      var endCmp = function () { cmpBtn.classList.remove('holding'); enhanceCtl.setComparing(false); };
      cmpBtn.addEventListener('pointerdown', startCmp);
      cmpBtn.addEventListener('pointerup', endCmp);
      cmpBtn.addEventListener('pointercancel', endCmp);
      cmpBtn.addEventListener('pointerleave', endCmp);
    }
  }
  function openMoreSheet() {
    closeEpSheet(true);
    closeQualityMenu();
    syncEnhanceUi();
    applyRate();
    applyAutoNext();
    applyVideoFill();
    syncReelMuteBtn();
    syncFullBtn();
    var wasHidden = $('playerMoreSheet') && $('playerMoreSheet').classList.contains('hidden');
    if ($('playerMoreMask')) $('playerMoreMask').classList.remove('hidden');
    if ($('playerMoreSheet')) $('playerMoreSheet').classList.remove('hidden');
    if (wasHidden) pushNavLayer('sheet:more', false);
  }
  function closeMoreSheet(fromPop) {
    var wasOpen = $('playerMoreSheet') && !$('playerMoreSheet').classList.contains('hidden');
    if ($('playerMoreMask')) $('playerMoreMask').classList.add('hidden');
    if ($('playerMoreSheet')) $('playerMoreSheet').classList.add('hidden');
    if (enhanceCtl) enhanceCtl.setComparing(false);
    if (wasOpen && !fromPop) popNavLayer('sheet:more');
  }
  function toggleMoreSheet() {
    if ($('playerMoreSheet') && !$('playerMoreSheet').classList.contains('hidden')) closeMoreSheet();
    else openMoreSheet();
  }
  function renderEpSheet() {
    var d = state.detail; if (!d) return;
    var line = d.lines && d.lines[state.line];
    var eps = (line && line.episodes) || [];
    if ($('epSheetTitle')) $('epSheetTitle').textContent = d.title || '选集';
    if ($('epSheetMeta')) $('epSheetMeta').textContent = (d.remarks ? d.remarks + ' · ' : '') + '共 ' + eps.length + ' 集';

    var linesBox = $('epSheetLines');
    if (linesBox) {
      linesBox.textContent = '';
      if (d.lines && d.lines.length > 1) {
        linesBox.classList.remove('hidden');
        d.lines.forEach(function (l, i) {
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'sheet-range' + (i === state.line ? ' active' : '');
          b.textContent = l.name + '（' + l.episodes.length + '）';
          b.addEventListener('click', function () {
            state.line = i; epSheetRangeIdx = 0; renderLines(d); renderEps(d, i); renderEpSheet();
          });
          linesBox.appendChild(b);
        });
      } else {
        linesBox.classList.add('hidden');
      }
    }

    var rangesBox = $('epSheetRanges');
    var pageCount = Math.max(1, Math.ceil(eps.length / EP_PAGE_SIZE));
    if (epSheetRangeIdx >= pageCount) epSheetRangeIdx = 0;
    if (rangesBox) {
      rangesBox.textContent = '';
      if (pageCount > 1) {
        for (var p = 0; p < pageCount; p++) {
          (function (pi) {
            var s = pi * EP_PAGE_SIZE + 1;
            var e = Math.min(eps.length, (pi + 1) * EP_PAGE_SIZE);
            var rb = document.createElement('button');
            rb.type = 'button';
            rb.className = 'sheet-range' + (pi === epSheetRangeIdx ? ' active' : '');
            rb.textContent = s + '-' + e;
            rb.addEventListener('click', function () { epSheetRangeIdx = pi; renderEpSheet(); });
            rangesBox.appendChild(rb);
          })(p);
        }
      }
    }

    var grid = $('epSheetGrid');
    if (!grid) return;
    grid.textContent = '';
    var start = epSheetRangeIdx * EP_PAGE_SIZE;
    var end = Math.min(eps.length, start + EP_PAGE_SIZE);
    for (var i = start; i < end; i++) {
      (function (ei) {
        var ep = eps[ei];
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sheet-ep' + (ei === state.epIdx ? ' current' : (ei < state.epIdx ? ' seen' : ''));
        var shortName = ep.name || String(ei + 1);
        var m = /第\s*(\d+)\s*集/.exec(shortName);
        btn.textContent = m ? m[1] : shortName;
        btn.title = shortName;
        btn.addEventListener('click', function () {
          closeEpSheet();
          playEpisode(state.line, ei, 0, false);
        });
        grid.appendChild(btn);
      })(i);
    }
  }

  function showHeartPop() {
    var el = $('reelHeart'); if (!el) return;
    el.classList.add('hidden');
    void el.offsetWidth;
    el.classList.remove('hidden');
    clearTimeout(showHeartPop._t);
    showHeartPop._t = setTimeout(function () { el.classList.add('hidden'); }, 750);
  }

  function bindReelInteractions() {
    var stage = $('reelStage');
    var track = $('reelTrack');
    var v = $('video');
    var hint = $('swipeHint');
    if (!stage || !track || !v) return;

    function isUiTarget(target) {
      if (!target || !target.closest) return false;
      return !!target.closest('button, a, input, select, .reel-top, .reel-rail, .reel-seek-wrap, .reel-ep-bar, .ep-sheet, .more-sheet, .sheet-mask, .qmenu, .player-error, .player-loading');
    }

    // 1) 移动端触摸：1:1 竖向跟手滑切集 + 单指横向滑动快进/快退 + 双指捏合铺满/还原 + 单击暂停 + 双击收藏 + 长按 2× 倍速
    var tStartX = 0, tStartY = 0, tStartAt = 0;
    var tLastX = 0, tLastY = 0, tLastAt = 0, tPrevY = 0, tPrevAt = 0;
    var tSwiping = false, tSeekingH = false, tBoosted = false, tIgnore = false, tWasFsIdle = false, tEdgeZone = false;
    var tPinching = false, tPinchStart = 0, tPinchDone = false;
    var tScrubBase = 0, tScrubTarget = 0, tScrubDur = 0;
    var tWarmedDir = 0, tSwipeRaf = 0, tPendingOffset = 0, tActiveDir = 0;
    var longPressTimer = null, singleTapTimer = null, lastTapAt = 0;
    function flushSwipeTransform() {
      if (tSwipeRaf) { cancelAnimationFrame(tSwipeRaf); tSwipeRaf = 0; }
      track.style.transform = 'translate3d(0, ' + tPendingOffset.toFixed(1) + 'px, 0)';
    }

    function clearLongPress() {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    }
    function stopSpeedBoost() {
      if (!tBoosted) return;
      tBoosted = false;
      try { v.playbackRate = state.rate; } catch (e) {}
      if ($('reelSpeedPill')) $('reelSpeedPill').classList.add('hidden');
    }
    function epBounds() {
      var d = state.detail, line = d && d.lines && d.lines[state.line];
      var eps = (line && line.episodes) || [];
      var idx = state.epIdx || 0;
      return { idx: idx, len: eps.length, hasPrev: idx > 0, hasNext: idx < eps.length - 1 };
    }
    function touchPt(t) {
      // 横屏 90° 顺时针旋转期间把物理视口坐标映射到旋转后的视觉坐标系（+X 对应 +Y，+Y 对应 -X）
      return isLandscapeRot() ? { x: t.clientY, y: -t.clientX } : { x: t.clientX, y: t.clientY };
    }

    stage.addEventListener('touchstart', function (e) {
      tWasFsIdle = stage.classList.contains('fs-idle');
      if (isFullscreen() && !tWasFsIdle && isUiTarget(e.target)) showPlayerUi();
      // 双指捏合手势：张开铺满全屏 / 捏合恢复原比例
      if (e.touches && e.touches.length === 2 && !isUiTarget(e.target)) {
        clearLongPress();
        stopSpeedBoost();
        if (tSeekingH) {
          tSeekingH = false;
          reelSeeking = false;
          if ($('reelScrubHud')) $('reelScrubHud').classList.add('hidden');
        }
        if (tSwiping) {
          tSwiping = false;
          tActiveDir = 0;
          if (tSwipeRaf) { cancelAnimationFrame(tSwipeRaf); tSwipeRaf = 0; }
          stage.classList.remove('reel-moving');
          track.classList.remove('dragging');
          track.style.transform = 'translate3d(0, 0, 0)';
        }
        tIgnore = true;
        tPinching = true;
        tPinchDone = false;
        tPinchStart = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        ) || 1;
        return;
      }
      if (tPinching || reelAnimating || !e.touches || e.touches.length !== 1 || (!tWasFsIdle && isUiTarget(e.target))) { tIgnore = true; return; }
      tIgnore = false;
      tSwiping = false;
      tSeekingH = false;
      tBoosted = false;
      tWarmedDir = 0;
      var rawT = e.touches[0];
      var pt0 = touchPt(rawT);
      tStartX = pt0.x;
      tStartY = pt0.y;
      tLastX = tStartX;
      tLastY = tStartY;
      tPrevY = tStartY;
      // 保留屏幕边缘手势区给系统侧滑返回 / 控制中心，避免横滑快进抢占返回手势
      var vw0 = window.innerWidth || 390, vh0 = window.innerHeight || 844;
      tEdgeZone = isLandscapeRot()
        ? (rawT.clientX < 20 || rawT.clientY < 24 || rawT.clientY > (vh0 - 24))
        : (rawT.clientX < 28 || rawT.clientX > (vw0 - 28));
      tStartAt = Date.now();
      tLastAt = tStartAt;
      tPrevAt = tStartAt;
      clearLongPress();
      longPressTimer = setTimeout(function () {
        longPressTimer = null;
        if (tSwiping || tSeekingH || tIgnore || v.paused) return;
        tBoosted = true;
        try { v.playbackRate = 2; } catch (err) {}
        if ($('reelSpeedPill')) $('reelSpeedPill').classList.remove('hidden');
      }, 380);
    }, { passive: true });

    stage.addEventListener('touchmove', function (e) {
      if (tPinching) {
        if (e.touches && e.touches.length === 2) {
          e.preventDefault();
          var pDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
          var ratio = pDist / Math.max(20, tPinchStart);
          if (!tPinchDone && ratio > 1.16 && !state.videoFill) {
            tPinchDone = true;
            setVideoFill(true, true);
          } else if (!tPinchDone && ratio < 0.85 && state.videoFill) {
            tPinchDone = true;
            setVideoFill(false, true);
          }
        }
        return;
      }
      if (tIgnore || !e.touches || e.touches.length !== 1) return;
      var pt = touchPt(e.touches[0]);
      var cx = pt.x, cy = pt.y;
      var dx = cx - tStartX, dy = cy - tStartY;
      var now = Date.now();
      tLastX = cx;
      if (now - tLastAt >= 16) {
        tPrevY = tLastY; tPrevAt = tLastAt;
        tLastY = cy; tLastAt = now;
      } else {
        tLastY = cy;
      }
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) clearLongPress();
      if (tBoosted) return;

      // 单指横向滑动快进 / 快退（避开屏幕边缘 28px 返回手势区）
      if (!tSwiping && !tSeekingH && !tEdgeZone && Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        var dur0 = (v.duration && isFinite(v.duration) && v.duration > 1) ? v.duration : 0;
        if (dur0 > 1) {
          tSeekingH = true;
          reelSeeking = true;
          tScrubBase = v.currentTime || 0;
          tScrubDur = dur0;
          tScrubTarget = tScrubBase;
        }
      }
      if (tSeekingH) {
        e.preventDefault();
        var span = Math.min(tScrubDur, Math.max(45, tScrubDur * 0.45));
        var scrubW = Math.max(240, isLandscapeRot() ? (stage.clientWidth || window.innerHeight || 720) : (window.innerWidth || 390));
        var delta = (dx / scrubW) * span;
        tScrubTarget = Math.max(0, Math.min(tScrubDur - 0.2, tScrubBase + delta));
        var dSec = Math.round(tScrubTarget - tScrubBase);
        var hud = $('reelScrubHud');
        if (hud) hud.classList.remove('hidden');
        if ($('reelScrubTime')) $('reelScrubTime').textContent = fmtDur(tScrubTarget) + ' / ' + fmtDur(tScrubDur);
        if ($('reelScrubDelta')) $('reelScrubDelta').textContent = (dSec >= 0 ? '+' : '') + dSec + 's';
        var fracH = tScrubDur > 0 ? Math.max(0, Math.min(1, tScrubTarget / tScrubDur)) : 0;
        if ($('reelPlayBar')) $('reelPlayBar').style.width = (fracH * 100) + '%';
        if ($('reelThumb')) $('reelThumb').style.left = (fracH * 100) + '%';
        if ($('reelTimeCur')) $('reelTimeCur').textContent = fmtDur(tScrubTarget);
        return;
      }

      if (!tSwiping && Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 1.1) {
        tSwiping = true;
        tActiveDir = 0;
        stage.classList.add('reel-moving');
        track.classList.add('dragging');
      }
      if (!tSwiping) return;
      e.preventDefault();

      var b = epBounds();
      var stageH = stage.clientHeight || window.innerHeight || 720;
      var wantDir = dy < 0 ? 1 : (dy > 0 ? -1 : 0);
      if (wantDir && wantDir !== tActiveDir) {
        tActiveDir = wantDir;
        var prevS = $('reelSlidePrev'), nextS = $('reelSlideNext');
        if (prevS) prevS.classList.toggle('hidden', !(wantDir < 0 && b.hasPrev));
        if (nextS) nextS.classList.toggle('hidden', !(wantDir > 0 && b.hasNext));
      }
      var offset = 0;
      if (dy < 0) {
        if (b.hasNext) {
          offset = Math.max(-stageH, dy);
          if (hint) hint.classList.add('hidden');
          if (dy < -28 && tWarmedDir !== 1) {
            tWarmedDir = 1;
            prefetchEpisode(state.line, b.idx + 1);
          }
        } else {
          offset = Math.max(-90, dy * 0.24);
          if (hint) {
            hint.textContent = '已是最后一集';
            hint.classList.toggle('hidden', dy > -26);
          }
        }
      } else if (dy > 0) {
        if (b.hasPrev) {
          offset = Math.min(stageH, dy);
          if (hint) hint.classList.add('hidden');
          if (dy > 28 && tWarmedDir !== -1) {
            tWarmedDir = -1;
            prefetchEpisode(state.line, b.idx - 1);
          }
        } else {
          offset = Math.min(90, dy * 0.24);
          if (hint) {
            hint.textContent = '已是第一集';
            hint.classList.toggle('hidden', dy < 26);
          }
        }
      }
      tPendingOffset = offset;
      if (!tSwipeRaf) {
        tSwipeRaf = requestAnimationFrame(function () {
          tSwipeRaf = 0;
          if (tSwiping) track.style.transform = 'translate3d(0, ' + tPendingOffset.toFixed(1) + 'px, 0)';
        });
      }
    }, { passive: false });

    function onTouchFinish(cancelled, e) {
      clearLongPress();
      if (tPinching) {
        if (!e || !e.touches || e.touches.length === 0) {
          tPinching = false;
          tPinchDone = false;
        }
        return;
      }
      if (tIgnore) return;
      if (tBoosted) { stopSpeedBoost(); return; }
      if (tSeekingH) {
        tSeekingH = false;
        reelSeeking = false;
        if ($('reelScrubHud')) $('reelScrubHud').classList.add('hidden');
        if (!cancelled && tScrubDur > 1) {
          try { v.currentTime = tScrubTarget; } catch (e) {}
        }
        return;
      }
      var dx = tLastX - tStartX;
      var dy = tLastY - tStartY;
      var flickDt = Math.max(1, tLastAt - tPrevAt);
      var flickVel = (tLastY - tPrevY) / flickDt; // 带方向：上滑为负、下滑为正
      var avgVel = dy / Math.max(1, Date.now() - tStartAt);
      if (hint) hint.classList.add('hidden');

      if (tSwiping) {
        tSwiping = false;
        tActiveDir = 0;
        flushSwipeTransform();
        var b = epBounds();
        var stageH = stage.clientHeight || window.innerHeight || 720;
        var distThreshold = Math.min(180, stageH * 0.20);
        var goNext = !cancelled && b.hasNext && (
          (dy <= -distThreshold && flickVel <= 0.15) ||
          (dy < -28 && (flickVel < -0.32 || avgVel < -0.45))
        );
        var goPrev = !cancelled && b.hasPrev && (
          (dy >= distThreshold && flickVel >= -0.15) ||
          (dy > 28 && (flickVel > 0.32 || avgVel > 0.45))
        );
        if (goNext) {
          commitReelSlide('up', b.idx + 1, { fromDrag: true, auto: false });
        } else if (goPrev) {
          commitReelSlide('down', b.idx - 1, { fromDrag: true, auto: false });
        } else {
          // 未过阈值或划回原位：顺滑回弹到 0，落地后恢复毛玻璃采样
          track.classList.remove('dragging');
          track.style.transform = 'translate3d(0, 0, 0)';
          setTimeout(function () {
            if (!reelAnimating && !tSwiping) {
              stage.classList.remove('reel-moving');
              syncReelSlides();
            }
          }, 270);
        }
        return;
      }

      if (cancelled || Math.abs(dy) > 14 || Math.abs(dx) > 14) return;
      // 轻触：单击暂停/播放，双击红心收藏
      var now = Date.now();
      if (now - lastTapAt < 260) {
        lastTapAt = 0;
        if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }
        showHeartPop();
        if (state.detail) {
          if (state.user && !isFav(state.viewSource, state.detail.id)) toggleFav(detailItem());
          else if (!state.user) toast('登录后双击可同步收藏');
        }
        return;
      }
      lastTapAt = now;
      var wakeFsOnly = isFullscreen() && tWasFsIdle;
      singleTapTimer = setTimeout(function () {
        singleTapTimer = null;
        if ($('epSheet') && !$('epSheet').classList.contains('hidden')) { closeEpSheet(); return; }
        if (wakeFsOnly) { showPlayerUi(); return; }
        if (isFullscreen()) showPlayerUi();
        if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
        else v.pause();
      }, 260);
    }
    stage.addEventListener('touchend', function (e) { onTouchFinish(false, e); }, { passive: true });
    stage.addEventListener('touchcancel', function (e) { onTouchFinish(true, e); }, { passive: true });

    // 2) 桌面端单击视频区暂停/播放 + 鼠标滚轮/触控板上下翻集（累计 deltaY，Mac 触控板轻划也顺滑）
    track.addEventListener('click', function (e) {
      if (e.pointerType === 'touch' || isUiTarget(e.target)) return;
      if (Date.now() - tStartAt < 500) return; // 刚由 touch 处理过，避免重复触发
      if ($('epSheet') && !$('epSheet').classList.contains('hidden')) { closeEpSheet(); return; }
      if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
      else v.pause();
    });

    var wheelLockAt = 0, wheelAccum = 0, wheelResetAt = 0;
    stage.addEventListener('wheel', function (e) {
      if ($('player').classList.contains('hidden')) return;
      if ($('playerMoreSheet') && !$('playerMoreSheet').classList.contains('hidden')) return;
      if ($('epSheet') && !$('epSheet').classList.contains('hidden')) return;
      e.preventDefault();
      var now = Date.now();
      if (now - wheelLockAt < 550) { wheelAccum = 0; return; }
      if (now - wheelResetAt > 200) wheelAccum = 0;
      wheelResetAt = now;
      wheelAccum += e.deltaY;
      if (Math.abs(wheelAccum) < 48) return;
      var dir = wheelAccum > 0 ? 1 : -1;
      wheelAccum = 0;
      wheelLockAt = now;
      if (dir > 0) nextEpisode();
      else prevEpisode();
    }, { passive: false });

    // 3) 自定义可拖拽红果细进度条（支持 Touch + Mouse，完全隔离上下滑）
    var seekWrap = $('reelSeekWrap');
    var seekTrack = $('reelSeekTrack');
    var seekBubble = $('reelSeekTime');
    if (seekWrap && seekTrack) {
      function pctFromClientPos(x, y) {
        var r = seekTrack.getBoundingClientRect();
        if (isLandscapeRot()) {
          if (!r.height) return 0;
          return Math.max(0, Math.min(1, (y - r.top) / r.height));
        }
        if (!r.width) return 0;
        return Math.max(0, Math.min(1, (x - r.left) / r.width));
      }
      function paintSeek(frac) {
        reelSeekPct = frac;
        var dur = (v.duration && isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
        var target = dur * frac;
        if ($('reelPlayBar')) $('reelPlayBar').style.width = (frac * 100) + '%';
        if ($('reelThumb')) $('reelThumb').style.left = (frac * 100) + '%';
        if ($('reelTimeCur')) $('reelTimeCur').textContent = fmtDur(target);
        if (seekBubble) {
          seekBubble.textContent = fmtDur(target) + ' / ' + fmtDur(dur);
          seekBubble.classList.remove('hidden');
        }
      }
      function commitSeek() {
        if (!reelSeeking) return;
        reelSeeking = false;
        seekWrap.classList.remove('seeking');
        if (seekBubble) seekBubble.classList.add('hidden');
        var dur = (v.duration && isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
        if (dur > 0) {
          try { v.currentTime = Math.max(0, Math.min(dur - 0.2, dur * reelSeekPct)); } catch (e) {}
        }
      }
      seekWrap.addEventListener('touchstart', function (e) {
        e.stopPropagation();
        if (!e.touches || !e.touches.length) return;
        reelSeeking = true;
        seekWrap.classList.add('seeking');
        paintSeek(pctFromClientPos(e.touches[0].clientX, e.touches[0].clientY));
      }, { passive: true });
      seekWrap.addEventListener('touchmove', function (e) {
        e.stopPropagation();
        if (!reelSeeking || !e.touches || !e.touches.length) return;
        e.preventDefault();
        paintSeek(pctFromClientPos(e.touches[0].clientX, e.touches[0].clientY));
      }, { passive: false });
      seekWrap.addEventListener('touchend', function (e) { e.stopPropagation(); commitSeek(); }, { passive: true });
      seekWrap.addEventListener('touchcancel', function (e) { e.stopPropagation(); commitSeek(); }, { passive: true });

      seekWrap.addEventListener('mousedown', function (e) {
        e.stopPropagation();
        reelSeeking = true;
        seekWrap.classList.add('seeking');
        paintSeek(pctFromClientPos(e.clientX, e.clientY));
        var onMove = function (ev) { if (reelSeeking) paintSeek(pctFromClientPos(ev.clientX, ev.clientY)); };
        var onUp = function () {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          commitSeek();
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    }
  }

  function showError(e) {
    clearSkeleton($('grid'));
    var msg = (e && e.message) || '出错了';
    // P2(#5) 兜底：任何路径都不把浏览器英文原文（Failed to fetch / NetworkError…）甩给用户
    if (/Failed to fetch|NetworkError|Load failed|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|net::/i.test(msg)) {
      msg = (typeof navigator !== 'undefined' && navigator.onLine === false)
        ? '网络已断开，请检查网络后重试' : '网络连接失败，请稍后重试';
    }
    toast(msg);
    // 空态区带「重试」按钮：重跑当前视图对应的动作（首页/分类/搜索/推荐/猜你喜欢）
    setEmptyState(msg, {
      note: (e && e.code === 'OFFLINE') ? '恢复网络后会自动重试一次，也可以直接点重试。' : '',
      retry: state.failedAction || retryCurrent
    });
  }

  // ---- 导入源 ----
  function openImport() {
    var wasHidden = $('importModal').classList.contains('hidden');
    $('importModal').classList.remove('hidden'); $('impMsg').textContent = '';
    if (wasHidden) pushNavLayer('modal', false);
  }
  function closeImport() {
    var wasOpen = !$('importModal').classList.contains('hidden');
    $('importModal').classList.add('hidden');
    if (wasOpen) popNavLayer('modal');
  }
  function submitImport() {
    var url = $('impUrl').value.trim();
    var code = $('impCode').value;
    if (!url && !code.trim()) { $('impMsg').textContent = '请填写 URL 或粘贴源码'; return; }
    $('impMsg').className = 'impmsg'; $('impMsg').textContent = '导入中…';
    postJson('/api/sources/import', { url: url || undefined, code: url ? undefined : code }).then(function (res) {
      $('impMsg').textContent = '导入成功：' + res.source.name + '（v' + res.source.version + '）';
      toast('已导入源：' + res.source.name);
      // 导入只写文件，不会自动成为当前源：这里显式切过去，否则刷新页面又退回原来的源。
      setActiveSource(res.source.id)
        .then(function () { refreshManage(); })
        .catch(function (e) { toast((e && e.message) || '导入后切换源失败'); });
      setTimeout(closeImport, 700);
    }).catch(function (e) {
      $('impMsg').className = 'impmsg err';
      $('impMsg').textContent = e.message;
    });
  }


  // ---- 续播条 / 历史弹窗 ----
  function updateResumeBar(d) {
    var bar = $('dResume'); if (!bar) return;
    bar.textContent = '';
    var e = d ? histGet(state.viewSource, d.id) : null;
    if (!e || !e.pos) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    var finished = e.dur > 0 && e.pos >= e.dur - 2;
    var txt = document.createElement('div'); txt.className = 'resume-txt';
    var pct = e.dur ? Math.min(100, Math.round(e.pos / e.dur * 100)) : 0;
    txt.textContent = (finished ? '已看完 ' : '上次看到 ') + (e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集')) +
      ' · ' + fmtDur(e.pos) + (e.dur ? ' / ' + fmtDur(e.dur) : '') +
      (e.dur ? '（' + pct + '%）' : '') + ' · ' + ago(e.at);
    var go = document.createElement('button'); go.className = 'btn'; go.textContent = finished ? '重新播放' : '继续播放';
    go.addEventListener('click', function () { playEpisode(e.lineIdx || 0, e.epIdx || 0, finished ? 0 : (e.pos || 0)); });
    var del = document.createElement('button'); del.className = 'btn ghost mini'; del.textContent = '清除';
    del.addEventListener('click', function () {
      removeHistoryEverywhere(state.viewSource, d.id).then(function () {
        updateResumeBar(d);
        if (state.detail) renderEps(state.detail, state.line);
      });
    });
    bar.appendChild(txt); bar.appendChild(go); bar.appendChild(del);
  }

  var histModalTab = 'local';
  function setHistTab(tab) {
    histModalTab = tab;
    if ($('histTabLocal')) $('histTabLocal').classList.toggle('active', tab === 'local');
    if ($('histTabHg')) $('histTabHg').classList.toggle('active', tab === 'hg');
    if ($('btnHistSyncHg')) $('btnHistSyncHg').classList.toggle('hidden', tab !== 'hg');
    if ($('btnHistClear')) $('btnHistClear').classList.toggle('hidden', tab === 'hg');
    if ($('histHint')) {
      $('histHint').textContent = tab === 'hg'
        ? '同步你在红果官方 App 里的观看进度（第几集、第几秒），点条目可直接从上次位置续播。'
        : '未登录时保存在本浏览器，登录后同步到账号（多设备续播）。点条目即可从上次的位置续播。';
    }
    if (tab === 'hg') loadOfficialHistoryModal();
    else renderHistory();
  }
  function loadOfficialHistoryModal() {
    var box = $('histList'); if (!box) return;
    if (!state.user || !state.user.hongguo) {
      box.textContent = '';
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = '尚未绑定红果官方账号。点击下方扫码即可同步你在红果 App 里的观看记录。';
      var b = document.createElement('button'); b.className = 'btn mini'; b.style.marginTop = '10px'; b.textContent = '📱 立即红果扫码';
      b.addEventListener('click', function () { closeHistory(); openAuth('qr'); });
      box.appendChild(em); box.appendChild(b);
      return;
    }
    box.textContent = '';
    var ld = document.createElement('div'); ld.className = 'srcloading'; ld.textContent = '正在同步红果 App 观看历史…';
    box.appendChild(ld);
    api('/api/me/hg/history', { sync: 1 }).then(function (r) {
      renderHistoryRows((r && r.items) || [], true);
      mergeServerHistory();
    }).catch(function (e) {
      box.textContent = '';
      var errEl = document.createElement('div'); errEl.className = 'srcloading';
      errEl.textContent = '同步失败：' + ((e && e.message) || '请稍后重试');
      box.appendChild(errEl);
      if (e && e.code === 'HG_AUTH_EXPIRED') {
        var rb = document.createElement('button'); rb.className = 'btn mini'; rb.style.marginTop = '10px'; rb.textContent = '重新扫码';
        rb.addEventListener('click', function () { closeHistory(); openAuth('qr'); });
        box.appendChild(rb);
      }
    });
  }
  function openHistory() { $('histModal').classList.remove('hidden'); setHistTab('local'); }
  function closeHistory() { $('histModal').classList.add('hidden'); }

  function renderHistory() { renderHistoryRows(histLoad(), false, 'histList'); }
  function renderHistoryRows(arr, isOfficial, targetBoxId) {
    var boxId = targetBoxId || 'histList';
    var box = $(boxId); if (!box) return;
    box.textContent = '';
    if (!arr.length) {
      var em = document.createElement('div'); em.className = 'watch-empty';
      em.textContent = isOfficial ? '暂无官方观看记录' : '暂无观看记录';
      box.appendChild(em); return;
    }
    arr.forEach(function (e, idx) {
      var row = document.createElement('div'); row.className = 'histrow';
      if (idx < 10) {
        row.classList.add('watch-row-anim');
        row.style.setProperty('--row-i', String(idx));
      }
      row.appendChild(makeCover(e.cover));

      var info = document.createElement('div'); info.className = 'histinfo';
      var title = document.createElement('div'); title.className = 'histtitle'; title.textContent = e.title || e.id;
      var sub = document.createElement('div'); sub.className = 'histsub';
      var pct = e.dur ? Math.min(100, Math.round((e.pos || 0) / e.dur * 100)) : 0;
      sub.textContent = (e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集')) +
        ' · ' + fmtDur(e.pos) + (e.dur ? ' / ' + fmtDur(e.dur) : '') + (e.at ? (' · ' + ago(e.at)) : '');
      var track = document.createElement('div'); track.className = 'histtrack';
      var fill = document.createElement('div'); fill.className = 'histfill';
      fill.style.width = (pct || (e.pos ? 2 : 0)) + '%';
      track.appendChild(fill);
      info.appendChild(title); info.appendChild(sub); info.appendChild(track);
      row.appendChild(info);

      var acts = document.createElement('div'); acts.className = 'histacts';
      var finished = e.dur > 0 && (e.pos || 0) >= e.dur - 2;
      var playTag = document.createElement('span'); playTag.className = 'hist-play-tag';
      playTag.innerHTML = finished
        ? '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg><span>重播</span>'
        : '<svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" aria-hidden="true"><path d="M7.5 5.2v13.6L19 12 7.5 5.2z"/></svg><span>续播</span>';
      acts.appendChild(playTag);
      if (!isOfficial) {
        var del = document.createElement('button');
        del.type = 'button'; del.className = 'icon-del-btn'; del.title = '删除记录'; del.setAttribute('aria-label', '删除记录');
        del.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>';
        del.addEventListener('click', function (ev) {
          ev.stopPropagation();
          removeHistoryEverywhere(e.source, e.id).then(function () {
            if (boxId === 'watchBody') renderWatchView();
            else renderHistory();
          });
        });
        acts.appendChild(del);
      }
      row.appendChild(acts);

      row.addEventListener('click', function () {
        closeHistory();
        state.pendingResume = finished ? Object.assign({}, e, { pos: 0 }) : e;
        openDetail(e.id, e.source || '');
      });
      box.appendChild(row);
    });
  }

  // ---- 站内「追剧」页（最近观看 / 我的收藏 / 追更提醒，保留底部导航栏，不再弹出全屏遮罩） ----
  var watchState = { tab: 'hist', src: 'local' };
  function openWatchView(tab, src) {
    if (state.loginRequired && !state.user) { showLoginWall(true); return; }
    if (tab) watchState.tab = tab;
    if (src) watchState.src = src;
    setView('watch');
    setNav('watch');
    scrollViewTop();
    renderWatchView();
  }
  function renderWatchView() {
    var body = $('watchBody'); if (!body) return;
    var tab = watchState.tab, src = watchState.src;
    if ($('wTabHist')) $('wTabHist').classList.toggle('active', tab === 'hist');
    if ($('wTabFav')) $('wTabFav').classList.toggle('active', tab === 'fav');
    if ($('wTabFollow')) $('wTabFollow').classList.toggle('active', tab === 'follow');
    if ($('wSourceSwitch')) $('wSourceSwitch').classList.toggle('hidden', tab === 'follow');
    if ($('wSrcLocal')) $('wSrcLocal').classList.toggle('active', src === 'local');
    if ($('wSrcHg')) $('wSrcHg').classList.toggle('active', src === 'hg');
    var wTabIdx = tab === 'fav' ? 1 : (tab === 'follow' ? 2 : 0);
    if (watchTabsApi && typeof watchTabsApi.setIndex === 'function') watchTabsApi.setIndex(wTabIdx, false);
    if (watchSrcApi && typeof watchSrcApi.setIndex === 'function') watchSrcApi.setIndex(src === 'hg' ? 1 : 0, false);

    var btnSync = $('wBtnSync');
    var btnAct = $('wBtnAction');
    if (btnSync) btnSync.classList.toggle('hidden', !(tab !== 'follow' && src === 'hg'));
    if (btnAct) {
      if (tab === 'hist' && src === 'local') {
        btnAct.textContent = '清空'; btnAct.className = 'btn ghost mini danger';
        btnAct.classList.remove('hidden');
      } else if (tab === 'follow') {
        btnAct.textContent = '检查更新'; btnAct.className = 'btn ghost mini';
        btnAct.classList.remove('hidden');
      } else {
        btnAct.classList.add('hidden');
      }
    }

    if (tab === 'hist') {
      if (src === 'local') {
        renderHistoryRows(histLoad(), false, 'watchBody');
        return;
      }
      if (!state.user || !state.user.hongguo) {
        body.textContent = '';
        var emH = document.createElement('div'); emH.className = 'watch-empty';
        emH.textContent = '未绑定红果账号';
        var bH = document.createElement('button'); bH.className = 'btn mini'; bH.textContent = '红果扫码绑定';
        bH.addEventListener('click', function () { openAuth('qr'); });
        emH.appendChild(bH); body.appendChild(emH); return;
      }
      body.textContent = '';
      var ldH = document.createElement('div'); ldH.className = 'watch-empty'; ldH.textContent = '同步中…';
      body.appendChild(ldH);
      api('/api/me/hg/history', { sync: 1 }).then(function (r) {
        if (watchState.tab !== 'hist' || watchState.src !== 'hg') return;
        renderHistoryRows((r && r.items) || [], true, 'watchBody');
        mergeServerHistory();
      }).catch(function (e) {
        if (watchState.tab !== 'hist' || watchState.src !== 'hg') return;
        body.textContent = '';
        var errH = document.createElement('div'); errH.className = 'watch-empty';
        errH.textContent = '同步失败：' + ((e && e.message) || '请稍后重试');
        if (e && e.code === 'HG_AUTH_EXPIRED') {
          var rbH = document.createElement('button'); rbH.className = 'btn mini'; rbH.textContent = '重新扫码';
          rbH.addEventListener('click', function () { openAuth('qr'); });
          errH.appendChild(rbH);
        }
        body.appendChild(errH);
      });
      return;
    }

    if (tab === 'fav') {
      if (!state.user) {
        body.textContent = '';
        var emU = document.createElement('div'); emU.className = 'watch-empty';
        emU.textContent = '登录后查看收藏';
        var bU = document.createElement('button'); bU.className = 'btn mini'; bU.textContent = '红果扫码登录';
        bU.addEventListener('click', function () { openAuth('qr'); });
        emU.appendChild(bU); body.appendChild(emU); return;
      }
      if (src === 'local') {
        loadFavs().then(function () {
          if (watchState.tab === 'fav' && watchState.src === 'local') renderMediaList('watchBody', state.favs || [], 'fav');
        });
        return;
      }
      if (!state.user.hongguo) {
        body.textContent = '';
        var emF = document.createElement('div'); emF.className = 'watch-empty';
        emF.textContent = '未绑定红果账号';
        var bF = document.createElement('button'); bF.className = 'btn mini'; bF.textContent = '红果扫码绑定';
        bF.addEventListener('click', function () { openAuth('qr'); });
        emF.appendChild(bF); body.appendChild(emF); return;
      }
      body.textContent = '';
      var ldF = document.createElement('div'); ldF.className = 'watch-empty'; ldF.textContent = '同步中…';
      body.appendChild(ldF);
      api('/api/me/hg/favorites', { sync: 1 }).then(function (r) {
        if (watchState.tab !== 'fav' || watchState.src !== 'hg') return;
        renderMediaList('watchBody', (r && r.items) || [], 'hgfav');
        loadFavs().then(updateDetailActions);
      }).catch(function (e) {
        if (watchState.tab !== 'fav' || watchState.src !== 'hg') return;
        body.textContent = '';
        var errF = document.createElement('div'); errF.className = 'watch-empty';
        errF.textContent = '同步失败：' + ((e && e.message) || '请稍后重试');
        if (e && e.code === 'HG_AUTH_EXPIRED') {
          var rbF = document.createElement('button'); rbF.className = 'btn mini'; rbF.textContent = '重新扫码';
          rbF.addEventListener('click', function () { openAuth('qr'); });
          errF.appendChild(rbF);
        }
        body.appendChild(errF);
      });
      return;
    }

    if (tab === 'follow') {
      if (!state.user) {
        body.textContent = '';
        var emW = document.createElement('div'); emW.className = 'watch-empty';
        emW.textContent = '登录后查看追更';
        var bW = document.createElement('button'); bW.className = 'btn mini'; bW.textContent = '登录';
        bW.addEventListener('click', function () { openAuth('qr'); });
        emW.appendChild(bW); body.appendChild(emW); return;
      }
      loadFollows().then(function () {
        if (watchState.tab === 'follow') renderMediaList('watchBody', state.follows || [], 'follow');
        return checkUpdates(false, true);
      });
    }
  }

  // ---- 红果同款多维分类筛选页（/api/filter） ----
  var FILTER_PRIMARY_ROWS = 6;
  var filterState = {
    params: {},
    rows: [],
    page: 1,
    hasMore: false,
    loading: false,
    expanded: false,
    reqSeq: 0,
    loadedOnce: false,
    autoLockAt: 0
  };

  function activeFilterCount() {
    var n = 0;
    for (var k in filterState.params) {
      if (Object.prototype.hasOwnProperty.call(filterState.params, k) && filterState.params[k]) n += 1;
    }
    return n;
  }

  function hasActiveFilterParams() {
    return activeFilterCount() > 0;
  }

  function syncFilterResetBtn() {
    var btn = $('btnFilterReset');
    if (!btn) return;
    var cnt = activeFilterCount();
    btn.textContent = cnt > 0 ? ('重置 · ' + cnt) : '重置';
    btn.style.opacity = cnt > 0 ? '1' : '0.45';
  }

  function syncFilterExpandUI() {
    var extraBox = $('filterRows') && $('filterRows').querySelector('.filter-extra-box');
    var expBtn = $('btnFilterExpand');
    if (extraBox) {
      var isOpen = !!filterState.expanded;
      extraBox.classList.toggle('open', isOpen);
      if (expBtn) {
        expBtn.classList.remove('hidden');
        expBtn.classList.toggle('expanded', isOpen);
        var lbl = expBtn.querySelector('.exp-lbl');
        if (lbl) lbl.textContent = isOpen ? '收起' : '展开';
      }
    } else if (expBtn) {
      expBtn.classList.add('hidden');
    }
  }

  function makeFilterRowEl(row) {
    var curVal = filterState.params[row.key] || '';
    var rowEl = document.createElement('div');
    rowEl.className = 'filter-row';

    var allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'filter-all-btn' + (!curVal ? ' active' : '');
    allBtn.textContent = row.allLabel || '全部';
    allBtn.addEventListener('click', function () {
      if (!filterState.params[row.key]) return;
      delete filterState.params[row.key];
      if (row.key === 'genre') {
        delete filterState.params.art_style;
        delete filterState.params.status;
      }
      fetchFilterPage(false);
    });
    rowEl.appendChild(allBtn);

    var itemsWrap = document.createElement('div');
    itemsWrap.className = 'filter-row-items';
    itemsWrap.dataset.rowKey = row.key;
    (row.items || []).forEach(function (opt) {
      var b = document.createElement('button');
      b.type = 'button';
      var selected = curVal === opt.id;
      b.className = 'filter-opt' + (selected ? ' active' : '');
      b.textContent = opt.name;
      b.addEventListener('click', function () {
        if (filterState.params[row.key] === opt.id) {
          delete filterState.params[row.key];
        } else {
          filterState.params[row.key] = opt.id;
        }
        if (row.key === 'genre') {
          delete filterState.params.art_style;
          delete filterState.params.status;
        }
        fetchFilterPage(false);
      });
      itemsWrap.appendChild(b);
    });
    rowEl.appendChild(itemsWrap);
    return { rowEl: rowEl, itemsWrap: itemsWrap };
  }

  function renderFilterRows() {
    var box = $('filterRows');
    if (!box) return;
    // 保留每一行横向滚动位置，选靠后的标签（如古装/异界）时不弹回最左
    var scrollMap = {};
    box.querySelectorAll('.filter-row-items[data-row-key]').forEach(function (el) {
      scrollMap[el.dataset.rowKey] = el.scrollLeft;
    });

    box.textContent = '';
    var rows = filterState.rows || [];
    var extraInner = null;
    if (rows.length > FILTER_PRIMARY_ROWS) {
      var extraBox = document.createElement('div');
      extraBox.className = 'filter-extra-box';
      extraInner = document.createElement('div');
      extraInner.className = 'filter-extra-inner';
      extraBox.appendChild(extraInner);
    }

    rows.forEach(function (row, idx) {
      var built = makeFilterRowEl(row);
      if (idx < FILTER_PRIMARY_ROWS || !extraInner) box.appendChild(built.rowEl);
      else extraInner.appendChild(built.rowEl);
      if (scrollMap[row.key]) built.itemsWrap.scrollLeft = scrollMap[row.key];
    });
    if (extraInner && extraInner.parentNode) box.appendChild(extraInner.parentNode);

    syncFilterExpandUI();
    syncFilterResetBtn();
  }

  function renderFilterCards(items, append) {
    var grid = $('filterGrid');
    if (!grid) return;
    clearSkeleton(grid);
    items = items || [];
    if (!append) grid.textContent = '';
    else {
      var seen = {};
      Array.prototype.forEach.call(grid.children, function (c) {
        if (c && c.dataset && c.dataset.id) seen[c.dataset.id] = 1;
      });
      items = items.filter(function (it) {
        var key = it && it.id != null ? String(it.id) : '';
        if (!key || seen[key]) return false;
        seen[key] = 1;
        return true;
      });
    }
    items.forEach(function (it, idx) { grid.appendChild(makeCard(it, append ? -1 : idx)); });
    var emptyEl = $('filterEmpty');
    if (emptyEl) {
      if (grid.querySelector('.card')) {
        emptyEl.classList.add('hidden');
        emptyEl.textContent = '';
      } else {
        emptyEl.textContent = '当前筛选条件暂无符合条件的短剧，试试放宽条件或点右上角重置';
        emptyEl.classList.remove('hidden');
      }
    }
    if ($('btnFilterMore')) $('btnFilterMore').classList.toggle('hidden', !filterState.hasMore);
  }

  function fetchFilterPage(append) {
    if (append && (filterState.loading || !filterState.hasMore)) return Promise.resolve();
    filterState.loading = true;
    var seq = append ? filterState.reqSeq : ++filterState.reqSeq;
    var nextPage = append ? (filterState.page + 1) : 1;
    if (!append) {
      filterState.hasMore = false;
      renderFilterRows();
      renderSkeleton($('filterGrid'), 12);
      if ($('btnFilterMore')) $('btnFilterMore').classList.add('hidden');
      if ($('filterEmpty')) $('filterEmpty').classList.add('hidden');
      if ($('filterLoading')) $('filterLoading').classList.add('hidden');
    } else {
      if ($('btnFilterMore')) $('btnFilterMore').classList.add('hidden');
      if ($('filterLoading')) {
        $('filterLoading').textContent = '正在加载更多…';
        $('filterLoading').classList.remove('hidden');
      }
    }

    var query = Object.assign({ page: nextPage }, filterState.params);
    return api('/api/filter', query, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (seq !== filterState.reqSeq) return;
      filterState.loading = false;
      filterState.loadedOnce = true;
      filterState.page = nextPage;
      filterState.hasMore = !!(r && r.hasMore);
      if ($('filterLoading')) $('filterLoading').classList.add('hidden');
      if (r && Array.isArray(r.rows) && r.rows.length) {
        filterState.rows = r.rows;
        renderFilterRows();
      }
      renderFilterCards((r && r.items) || [], append);
    }).catch(function (e) {
      if (seq !== filterState.reqSeq) return;
      filterState.loading = false;
      clearSkeleton($('filterGrid'));
      if ($('filterLoading')) $('filterLoading').classList.add('hidden');
      var msg = (e && e.message) || '筛选加载失败，请稍后重试';
      toast(msg);
      if (!append && $('filterEmpty')) {
        $('filterEmpty').textContent = msg;
        $('filterEmpty').classList.remove('hidden');
      } else if (append && filterState.hasMore && $('btnFilterMore')) {
        $('btnFilterMore').classList.remove('hidden');
      }
    });
  }

  function openFilterView(initialParams) {
    if (state.loginRequired && !state.user) { showLoginWall(true); return; }
    setView('filter');
    setNav('filter');
    if (initialParams && typeof initialParams === 'object') {
      filterState.params = Object.assign({}, initialParams);
      fetchFilterPage(false);
    } else if (!filterState.loadedOnce) {
      fetchFilterPage(false);
    } else {
      renderFilterRows();
    }
    scrollViewTop();
  }

  function maybeFilterMore() {
    if (state.view !== 'filter' || !filterState.hasMore || filterState.loading) return;
    if (!$('detail').classList.contains('hidden')) return;
    var m = scrollBoxMetrics();
    var fits = m.scrollHeight <= m.height + 200;
    if (!fits && m.height + m.top < m.scrollHeight - 600) return;
    if (Date.now() - filterState.autoLockAt < 500) return;
    filterState.autoLockAt = Date.now();
    fetchFilterPage(true);
  }

  // ---- 红果官方实时时间轴弹幕引擎（/api/danmaku） ----
  var DM_KEY = 'hg_danmaku_v1';
  var DM_EMOJI = {
    '[爱慕]': '😍', '[送花]': '🌹', '[玫瑰]': '🌹', '[笑哭]': '😂', '[破涕为笑]': '😂',
    '[捂脸]': '🤦', '[大哭]': '😭', '[流泪]': '😢', '[泪奔]': '😭', '[赞]': '👍',
    '[强]': '👍', '[震惊]': '😱', '[惊恐]': '😱', '[害羞]': '😳', '[狗头]': '🐶',
    '[比心]': '🫶', '[心]': '❤️', '[机智]': '😏', '[奸笑]': '😏', '[坏笑]': '😏',
    '[偷笑]': '🤭', '[呲牙]': '😁', '[微笑]': '🙂', '[鼓掌]': '👏', '[怒]': '😡',
    '[发怒]': '😡', '[委屈]': '🥺', '[可爱]': '🥰', '[色]': '😍', '[吃瓜]': '🍉',
    '[酷]': '😎', '[思考]': '🤔', '[翻白眼]': '🙄', '[白眼]': '🙄', '[汗]': '😅',
    '[尬笑]': '😅', '[石化]': '🗿', '[石化了]': '🗿', '[撒花]': '🎉', '[烟花]': '🎆',
    '[星星眼]': '🤩', '[加油]': '💪', '[ok]': '👌', '[OK]': '👌', '[摸头]': '🫶',
    '[抓狂]': '😫', '[晕]': '😵', '[吐血]': '😵', '[打call]': '🙌', '[666]': '🔥'
  };
  var dmState = {
    enabled: (function () {
      try { return localStorage.getItem(DM_KEY) !== '0'; } catch (e) { return true; }
    })(),
    items: [],
    cursor: 0,
    lastTime: -1,
    reqSeq: 0,
    loadedKey: '',
    pendingSeriesId: '',
    pendingVid: '',
    laneFreeAt: [],
    topFreeAt: []
  };

  function formatDanmakuText(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    return s.replace(/\[[^\[\]]{1,12}\]/g, function (m) { return DM_EMOJI[m] || m; });
  }

  function syncDanmakuBtn() {
    var btn = $('btnReelDanmaku');
    var txt = $('reelDmTxt');
    var layer = $('reelDanmakuLayer');
    if (btn) {
      btn.classList.toggle('on', dmState.enabled);
      btn.setAttribute('aria-pressed', dmState.enabled ? 'true' : 'false');
    }
    if (txt) {
      if (!dmState.enabled) txt.textContent = '弹幕关';
      else if (dmState.items.length > 0) txt.textContent = dmState.items.length >= 1000 ? '999+' : (dmState.items.length + '弹');
      else txt.textContent = '弹幕';
    }
    if (layer) layer.classList.toggle('off', !dmState.enabled);
  }

  function clearDanmaku() {
    var layer = $('reelDanmakuLayer');
    if (layer) layer.textContent = '';
    dmState.laneFreeAt = [];
    dmState.topFreeAt = [];
    dmState.lastTime = -1;
  }

  function setDanmakuPaused(paused) {
    var layer = $('reelDanmakuLayer');
    if (layer) layer.classList.toggle('paused', !!paused);
  }

  function seekResetDanmaku(sec) {
    clearDanmaku();
    var target = Math.max(0, Number(sec) || 0);
    var arr = dmState.items;
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if ((arr[mid].time || 0) < target) lo = mid + 1;
      else hi = mid;
    }
    dmState.cursor = lo;
    dmState.lastTime = target;
  }

  function loadEpisodeDanmaku(seriesId, vid) {
    dmState.reqSeq += 1;
    var mySeq = dmState.reqSeq;
    dmState.items = [];
    dmState.cursor = 0;
    dmState.loadedKey = '';
    dmState.pendingSeriesId = String(seriesId || '');
    dmState.pendingVid = String(vid || '');
    clearDanmaku();
    syncDanmakuBtn();

    if (!/^\d{6,30}$/.test(dmState.pendingSeriesId) || !/^\d{6,30}$/.test(dmState.pendingVid)) return;
    if (!dmState.enabled) return;

    var key = dmState.pendingSeriesId + ':' + dmState.pendingVid;
    api('/api/danmaku', { seriesId: dmState.pendingSeriesId, vid: dmState.pendingVid, limit: 1000 }, { timeoutMs: 12000 })
      .then(function (r) {
        if (mySeq !== dmState.reqSeq) return;
        dmState.items = (r && Array.isArray(r.items)) ? r.items : [];
        dmState.loadedKey = key;
        var v = $('video');
        seekResetDanmaku(v ? (v.currentTime || 0) : 0);
        setDanmakuPaused(v ? !!v.paused : false);
        syncDanmakuBtn();
      })
      .catch(function () {
        if (mySeq !== dmState.reqSeq) return;
        syncDanmakuBtn();
      });
  }

  function spawnDanmaku(item, rate) {
    var layer = $('reelDanmakuLayer');
    if (!layer || !dmState.enabled) return;
    if (layer.childElementCount >= 32) return;
    var text = formatDanmakuText(item && item.text);
    if (!text) return;

    var layerW = layer.clientWidth || window.innerWidth || 390;
    var layerH = layer.clientHeight || 220;
    var mobile = layerW <= 680;
    var laneH = mobile ? 25 : 30;
    var lanes = Math.max(3, Math.min(8, Math.floor(layerH / laneH)));
    var now = Date.now();
    var speedRate = Math.max(0.5, Math.min(2.5, Number(rate) || 1));

    var isTop = item.mode === 'top';
    var pool = isTop ? dmState.topFreeAt : dmState.laneFreeAt;
    var chosen = -1;
    for (var i = 0; i < lanes; i++) {
      if ((pool[i] || 0) <= now) { chosen = i; break; }
    }
    if (chosen < 0) return;

    var el = document.createElement('span');
    el.className = 'dm-item' + (isTop ? ' dm-top' : '');
    el.textContent = text;
    if (item.color && item.color !== '#FFFFFF' && /^#[0-9A-F]{6}$/i.test(item.color)) {
      el.style.color = item.color;
    }
    el.style.top = (chosen * laneH + 4) + 'px';
    layer.appendChild(el);

    var dur = 4.2;
    if (isTop) {
      dur = Math.max(2.5, 4.2 / speedRate);
      el.style.setProperty('--dm-dur', dur.toFixed(2) + 's');
      pool[chosen] = now + dur * 1000;
    } else {
      var w = el.offsetWidth || (text.length * (mobile ? 14 : 16));
      var pxPerSec = (mobile ? 108 : 148) * speedRate;
      var dist = layerW + w + 32;
      dur = Math.max(4.5, Math.min(13.5, dist / pxPerSec));
      el.style.setProperty('--dm-dist', (-Math.ceil(dist)) + 'px');
      el.style.setProperty('--dm-dur', dur.toFixed(2) + 's');
      pool[chosen] = now + ((w + 44) / pxPerSec) * 1000;
    }

    var removed = false;
    var cleanup = function () {
      if (removed) return;
      removed = true;
      if (el.parentNode) el.parentNode.removeChild(el);
    };
    el.addEventListener('animationend', cleanup, { once: true });
    setTimeout(cleanup, Math.ceil((dur + 1.5) * 1000));
  }

  function tickDanmaku() {
    if (!dmState.enabled || !dmState.items.length) return;
    if ($('player').classList.contains('hidden')) return;
    var v = $('video');
    if (!v || v.paused || v.seeking || document.hidden) return;
    var cur = v.currentTime || 0;
    if (dmState.lastTime < 0 || cur < dmState.lastTime - 0.35 || cur - dmState.lastTime > 2.2) {
      seekResetDanmaku(cur);
    }
    dmState.lastTime = cur;

    var arr = dmState.items;
    var rate = v.playbackRate || state.rate || 1;
    var emitted = 0;
    while (dmState.cursor < arr.length && emitted < 4) {
      var item = arr[dmState.cursor];
      var t = Number(item.time) || 0;
      if (t > cur) break;
      dmState.cursor += 1;
      if (cur - t > 1.5) continue;
      spawnDanmaku(item, rate);
      emitted += 1;
    }
  }

  function toggleDanmaku() {
    dmState.enabled = !dmState.enabled;
    try { localStorage.setItem(DM_KEY, dmState.enabled ? '1' : '0'); } catch (e) {}
    if (!dmState.enabled) {
      clearDanmaku();
      syncDanmakuBtn();
      toast('弹幕已关闭');
      return;
    }
    syncDanmakuBtn();
    toast('弹幕已开启');
    var key = dmState.pendingSeriesId + ':' + dmState.pendingVid;
    if (dmState.pendingSeriesId && dmState.pendingVid && dmState.loadedKey !== key) {
      loadEpisodeDanmaku(dmState.pendingSeriesId, dmState.pendingVid);
    } else if (dmState.items.length) {
      var v = $('video');
      seekResetDanmaku(v ? (v.currentTime || 0) : 0);
      setDanmakuPaused(v ? !!v.paused : false);
    }
  }

  // ---- 源管理面板 ----
  function openManage() {
    var wasHidden = $('manageModal').classList.contains('hidden');
    $('manageModal').classList.remove('hidden'); refreshManage();
    if (wasHidden) pushNavLayer('modal', false);
  }
  function closeManage() {
    var wasOpen = !$('manageModal').classList.contains('hidden');
    $('manageModal').classList.add('hidden');
    if (wasOpen) popNavLayer('modal');
  }

  function tag(text, cls) {
    var t = document.createElement('span'); t.className = 'tag ' + cls; t.textContent = text; return t;
  }

  function refreshManage() {
    var box = $('srcList'); box.textContent = '';
    var loading = document.createElement('div'); loading.className = 'srcloading'; loading.textContent = '加载中…';
    box.appendChild(loading);
    api('/api/sources').then(function (r) {
      box.textContent = '';
      state.sources = r.sources || [];
      (r.sources || []).forEach(function (s) { box.appendChild(sourceRow(s, r.active)); });
    }).catch(function (e) { box.textContent = ''; showError(e); });
  }

  function sourceRow(s, activeId) {
    var row = document.createElement('div'); row.className = 'srcrow';
    var head = document.createElement('div'); head.className = 'srchead';

    var info = document.createElement('div'); info.className = 'srcinfo';
    var name = document.createElement('div'); name.className = 'srcname'; name.textContent = s.name || s.id;
    var idEl = document.createElement('div'); idEl.className = 'srcid'; idEl.textContent = s.id;
    var tags = document.createElement('div'); tags.className = 'srctags';
    tags.appendChild(tag(s.builtin ? '内置' : '导入', s.builtin ? 'builtin' : 'user'));
    tags.appendChild(tag('v' + s.version, 'ver'));
    tags.appendChild(tag(s.type === 'builtin' ? '红果解密' : 'JS 源', 'kind'));
    if (s.autoUpdate) tags.appendChild(tag('自动更新', 'auto'));
    if (s.lastError) {
      var errTag = tag('更新失败', 'warn');
      errTag.title = s.lastError;
      tags.appendChild(errTag);
    }
    if (s.id === activeId) tags.appendChild(tag('使用中', 'on'));
    info.appendChild(name); info.appendChild(idEl); info.appendChild(tags);
    head.appendChild(info);

    var acts = document.createElement('div'); acts.className = 'srcacts';
    if (s.id !== activeId) {
      var use = document.createElement('button'); use.className = 'btn mini'; use.textContent = '启用';
      use.addEventListener('click', function () {
        setActiveSource(s.id).then(function () { refreshManage(); toast('已切换到 ' + s.id); })
          .catch(function (e) { toast(e.message); });
      });
      acts.appendChild(use);
    }
    if (s.updateable) {
      var autoBtn = document.createElement('button'); autoBtn.className = 'btn ghost mini';
      autoBtn.textContent = s.autoUpdate ? '自动更新 开' : '自动更新 关';
      autoBtn.title = s.autoUpdate ? '点击关闭自动更新' : '点击开启自动更新';
      autoBtn.addEventListener('click', function () { toggleSourceAuto(s); });
      acts.appendChild(autoBtn);
    }
    var healthBtn = document.createElement('button'); healthBtn.className = 'btn ghost mini'; healthBtn.textContent = '自检';
    healthBtn.title = '快速自检；按住 Shift 点击会真实取流（较慢）';
    healthBtn.addEventListener('click', function (e) { checkSourceHealth(row, s.id, healthBtn, e.shiftKey); });
    acts.appendChild(healthBtn);
    var logBtn = document.createElement('button'); logBtn.className = 'btn ghost mini'; logBtn.textContent = '日志';
    logBtn.addEventListener('click', function () { toggleLog(row, s.id, logBtn); });
    acts.appendChild(logBtn);
    if (!s.builtin) {
      var del = document.createElement('button'); del.className = 'btn ghost mini danger'; del.textContent = '删除';
      del.addEventListener('click', function () { removeSource(s); });
      acts.appendChild(del);
    }
    head.appendChild(acts);
    row.appendChild(head);
    return row;
  }

  // 手动触发单个源健康检查（内置红果会真实取流校验）。
  function checkSourceHealth(row, id, btn, deep) {
    var old = row.querySelector('.srchealth');
    if (old) old.remove();
    btn.disabled = true; btn.textContent = '自检中…';
    var line = document.createElement('div'); line.className = 'srchealth';
    line.textContent = '正在检查 ' + id + ' …';
    row.appendChild(line);
    api('/api/sources/' + encodeURIComponent(id) + '/health' + (deep ? '?deep=1' : '')).then(function (r) {
      var parts = ['首页 ' + (r.items || 0) + ' 条'];
      if (r.playback) parts.push('取流 ' + (r.playback.ok ? '正常' : '异常') + (r.playback.backup ? '（已用备用线路）' : '') + '（' + (r.playback.total || 0) + ' 字节）');
      if (r.playback && r.playback.error) parts.push('取流错误：' + r.playback.error);
      if (r.error) parts.push('错误：' + r.error);
      var level = !r.ok ? '❌ ' : (r.degraded ? '⚠️ ' : '✅ ');
      line.textContent = level + id + ' · ' + parts.join(' · ') + ' · ' + (r.ms || 0) + 'ms';
      line.className = 'srchealth ' + (!r.ok ? 'bad' : (r.degraded ? 'warn' : 'ok'));
    }).catch(function (e) {
      line.textContent = '❌ ' + id + ' 自检失败：' + e.message;
      line.className = 'srchealth bad';
    }).then(function () { btn.disabled = false; btn.textContent = '自检'; });
  }

  function toggleLog(row, id, btn) {
    var pre = row.querySelector('.srclog');
    if (pre) { pre.remove(); btn.textContent = '日志'; return; }
    btn.textContent = '收起';
    pre = document.createElement('pre'); pre.className = 'srclog'; pre.textContent = '加载日志…';
    row.appendChild(pre);
    api('/api/sources/' + encodeURIComponent(id) + '/log').then(function (r) {
      var lines = (r.log || []);
      pre.textContent = lines.length ? lines.join('\n') : '（暂无日志：源还没有被调用过，或运行正常无输出）';
    }).catch(function (e) { pre.textContent = '日志获取失败：' + e.message; });
  }

  // 切换启用源：下拉框与源管理面板共用同一条路径
  function setActiveSource(id) {
    if (id === '__all') {
      state.source = '__all';
      $('sourceSelect').value = '__all';
      closeMenus();
      closeMobileMenu();
      loadHome();
      return Promise.resolve();
    }
    return postJson('/api/sources/active', { id: id }).then(function () {
      state.source = id;
      $('sourceSelect').value = id;
      closeMenus();
      closeMobileMenu();
      // loadSources 失败不该变成 unhandled rejection；loadHome 自己会把错误显示出来。
      return loadSources().catch(function () {}).then(loadHome);
    });
  }

  function removeSource(s) {
    if (!window.confirm('确定删除源「' + (s.name || s.id) + '」？文件会从数据卷里移除。')) return;
    deleteJson('/api/sources/' + encodeURIComponent(s.id)).then(function () {
      toast('已删除 ' + s.id);
      return loadSources().then(function () { refreshManage(); loadHome(); });
    }).catch(function (e) { toast(e.message); });
  }

  function toggleSourceAuto(s) {
    var next = !s.autoUpdate;
    postJson('/api/sources/' + encodeURIComponent(s.id) + '/auto-update', { enabled: next }).then(function () {
      toast((next ? '已开启' : '已关闭') + '自动更新：' + (s.name || s.id));
      return refreshManage();
    }).catch(function (e) { toast(e.message); });
  }

  function checkSourceUpdates() {
    var btn = $('btnCheckUpdates');
    if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
    postJson('/api/sources/check-updates', {}).then(function (r) {
      var results = r.results || [];
      var updated = 0, failed = 0, current = 0, busy = 0, older = 0;
      results.forEach(function (item) {
        if (item.status === 'updated') updated += 1;
        else if (item.status === 'failed') failed += 1;
        else if (item.status === 'older') older += 1;
        else if (item.status === 'busy') busy += 1;
        else current += 1;
      });
      var msg = '源更新检查完成：更新 ' + updated + ' 个，已是最新 ' + current + ' 个';
      if (failed) msg += '，失败 ' + failed + ' 个';
      if (older) msg += '，上游版本更低 ' + older + ' 个';
      if (busy) msg += '，正在检查 ' + busy + ' 个';
      // P3(W-13)：服务端静默跳过 autoUpdate=false / 无 updateUrl 的源，这里单独说明，
      // 避免全部跳过时显示「更新 0 个，已是最新 0 个」自相矛盾。
      var skippedCount = Math.max(0, (state.sources || []).length - results.length);
      if (skippedCount) msg += '，' + skippedCount + ' 个源不支持自动更新';
      toast(msg);
      return refreshManage();
    }).catch(function (e) {
      toast('检查更新失败：' + e.message);
    }).then(function () {
      if (btn) { btn.disabled = false; btn.textContent = '检查源更新'; }
    });
  }

  // ---- 事件绑定 ----
  $('btnSearch').addEventListener('click', doSearch);
  $('q').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSearch(); });
  $('btnMore').addEventListener('click', function () {
    // 用户显式点「加载更多」：续一次自动补页预算（滚动不会续，见 maybeAutoMore）
    autoBudget = Math.max(0, autoBudget - 1);
    loadMore();
  });
  if ($('btnOpenFilter')) $('btnOpenFilter').addEventListener('click', function () { openFilterView(); });
  if ($('btnFilterBack')) $('btnFilterBack').addEventListener('click', function () {
    setView('home'); setNav('home');
    if (!$('grid').querySelector('.card')) loadHome();
  });
  if ($('btnFilterReset')) $('btnFilterReset').addEventListener('click', function () {
    if (!hasActiveFilterParams()) { toast('当前已是全部筛选'); return; }
    filterState.params = {};
    fetchFilterPage(false);
  });
  if ($('btnFilterExpand')) $('btnFilterExpand').addEventListener('click', function () {
    filterState.expanded = !filterState.expanded;
    syncFilterExpandUI();
  });
  if ($('btnFilterMore')) $('btnFilterMore').addEventListener('click', function () { fetchFilterPage(true); });
  // P1(#2)：滚动只触发「是否该补页」的判断，不再重置自动补页预算
  // （旧实现 autoChain = 0 让 5 页上限失效，源 hasMore 恒真时能一直翻下去）。
  window.addEventListener('scroll', function () { maybeAutoMore(); maybeFilterMore(); }, { passive: true });
  if ($('appScroll')) $('appScroll').addEventListener('scroll', function () { maybeAutoMore(); maybeFilterMore(); }, { passive: true });
  // P2(#5)：网络恢复时自动重试一次最近失败的动作，用户不用手动点。
  window.addEventListener('online', function () {
    var act = state.failedAction;
    if (!act) return;
    state.failedAction = null;
    toast('网络已恢复，正在重试…');
    try { act(); } catch (e) {}
  });
  // 底部哨兵：若滚动事件在容器/内嵌场景不触发，IntersectionObserver 仍能兜住自动加载
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i += 1) if (entries[i].isIntersecting) maybeAutoMore();
    }, { rootMargin: '600px 0px' }).observe($('sentinel'));
    if ($('filterSentinel')) {
      new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i += 1) if (entries[i].isIntersecting) maybeFilterMore();
      }, { rootMargin: '600px 0px' }).observe($('filterSentinel'));
    }
  }
  $('btnBack').addEventListener('click', function () {
    if (state.prevView === 'watch') openWatchView();
    else if (state.prevView === 'filter') { setView('filter'); setNav('filter'); }
    else if (state.prevView === 'me') openMeView();
    else setView('home');
  });
  $('btnClosePlayer').addEventListener('click', closePlayer);
  $('btnPlayerRetry').addEventListener('click', function () {
    var btn = $('btnPlayerRetry');
    if (btn && btn.dataset.mode === 'compat') {
      var compat = optionByKey('compat');
      if (compat && compat.url) {
        hidePlayerError();
        if (switchNativeQuality(compat)) { toast('已切换到 360P 兼容线路'); return; }
      }
    }
    retryPlayback();
  });
  $('btnPlayerSwitch').addEventListener('click', switchPlaybackSource);
  $('btnPlayerFallback').addEventListener('click', useFallback);
  $('video').addEventListener('error', onVideoError);
  // 只绑 playing：loadedmetadata 只代表「元数据到了」，此时解码仍可能失败，
  // 绑在它上面会把刚弹出的错误横幅立刻收起来（黑屏却没有任何提示）。
  $('video').addEventListener('playing', hidePlayerError);
  $('btnNext').addEventListener('click', nextEpisode);
  if ($('btnPrev')) $('btnPrev').addEventListener('click', prevEpisode);
  if ($('btnReelFav')) $('btnReelFav').addEventListener('click', function () { if (state.detail) toggleFav(detailItem()); });
  if ($('btnReelFollow')) $('btnReelFollow').addEventListener('click', function () { if (state.detail) toggleFollow(detailItem()); });
  if ($('btnReelEps')) $('btnReelEps').addEventListener('click', openEpSheet);
  if ($('btnReelDanmaku')) $('btnReelDanmaku').addEventListener('click', toggleDanmaku);
  if ($('btnReelEpBar')) $('btnReelEpBar').addEventListener('click', openEpSheet);
  if ($('btnEpSheetClose')) $('btnEpSheetClose').addEventListener('click', closeEpSheet);
  if ($('epSheetMask')) $('epSheetMask').addEventListener('click', closeEpSheet);
  if ($('btnPlayerMore')) $('btnPlayerMore').addEventListener('click', toggleMoreSheet);
  if ($('btnMoreSheetClose')) $('btnMoreSheetClose').addEventListener('click', closeMoreSheet);
  if ($('playerMoreMask')) $('playerMoreMask').addEventListener('click', closeMoreSheet);
  if ($('psRateRow')) $('psRateRow').addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('.ps-rate-btn') : null;
    if (!b) return;
    var r = parseFloat(b.dataset.rate);
    if (isFinite(r) && RATES.indexOf(r) !== -1) setRate(r);
  });
  if ($('btnPip')) $('btnPip').addEventListener('click', togglePip);
  if ($('btnReelMute')) $('btnReelMute').addEventListener('click', function () {
    var v = $('video'); if (!v) return;
    v.muted = !v.muted;
    syncReelMuteBtn();
    toast(v.muted ? '已静音' : '已开启声音');
  });
  if ($('dPlayNow')) $('dPlayNow').addEventListener('click', function () {
    var d = state.detail; if (!d) return;
    var h = histGet(state.viewSource, d.id);
    if (h && h.epIdx >= 0) {
      var finished = h.dur > 0 && h.pos >= h.dur - 2;
      playEpisode(h.lineIdx || 0, h.epIdx || 0, finished ? 0 : (h.pos || 0));
    } else {
      playEpisode(state.line || 0, 0, 0);
    }
  });
  // 独立全页「我的」个人中心（替代弹出卡片，支持改名、主题直切、红果同步与快捷跳转）
  function openMeView() {
    renderAccount();
    setView('me');
    setNav('me');
    scrollViewTop();
  }
  function openRenameBox() {
    if (!state.user) return;
    var row = $('meRenameRow'), inp = $('meRenameInput');
    if (!row || !inp) return;
    inp.value = state.user.username || '';
    row.classList.remove('hidden');
    try { inp.focus(); inp.select(); } catch (e) {}
  }
  function closeRenameBox() {
    if ($('meRenameRow')) $('meRenameRow').classList.add('hidden');
  }
  function submitRename() {
    if (!state.user) return;
    var inp = $('meRenameInput'), okBtn = $('meBtnRenameOk');
    if (!inp) return;
    var nextName = inp.value.trim();
    if (!nextName) { toast('请输入新昵称'); return; }
    if (nextName === state.user.username) { closeRenameBox(); return; }
    if (okBtn) { okBtn.disabled = true; okBtn.textContent = '保存中…'; }
    putJson('/api/auth/profile', { username: nextName }).then(function (r) {
      if (r && r.user) state.user = r.user;
      closeRenameBox();
      renderAccount();
      toast('昵称已修改为：' + (state.user ? state.user.username : nextName));
    }).catch(function (e) {
      toast((e && e.message) || '修改昵称失败');
    }).then(function () {
      if (okBtn) { okBtn.disabled = false; okBtn.textContent = '保存'; }
    });
  }
  function activateMobileTab(idx) {
    if (idx === 0) { setView('home'); loadHome(); }
    else if (idx === 1) { setView('home'); loadRecommend(); }
    else if (idx === 2) { setView('home'); loadForYou(); }
    else if (idx === 3) { openWatchView('hist', 'local'); }
    else if (idx === 4) { openMeView(); }
  }
  function activateWatchTab(idx) {
    var tabs = ['hist', 'fav', 'follow'];
    var next = tabs[idx] || 'hist';
    if (watchState.tab !== next) { watchState.tab = next; renderWatchView(); }
  }
  function activateWatchSrc(idx) {
    var next = idx === 1 ? 'hg' : 'local';
    if (watchState.src !== next) { watchState.src = next; renderWatchView(); }
  }
  if ($('wBtnSync')) $('wBtnSync').addEventListener('click', function () { renderWatchView(); });
  if ($('wBtnAction')) $('wBtnAction').addEventListener('click', function () {
    if (watchState.tab === 'hist' && watchState.src === 'local') {
      if (!window.confirm('清空全部观看记录？此操作不可撤销。')) return;
      histClear();
      if (state.user) deleteJson('/api/me/history').catch(function () {});
      renderWatchView();
      toast('已清空观看历史');
    } else if (watchState.tab === 'follow') {
      checkUpdates(true, false).then(renderWatchView);
    }
  });
  if ($('meBtnRename')) $('meBtnRename').addEventListener('click', openRenameBox);
  if ($('meBtnRenameCancel')) $('meBtnRenameCancel').addEventListener('click', closeRenameBox);
  if ($('meBtnRenameOk')) $('meBtnRenameOk').addEventListener('click', submitRename);
  if ($('meRenameInput')) $('meRenameInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') submitRename();
    else if (e.key === 'Escape') closeRenameBox();
  });
  if ($('meStatHist')) $('meStatHist').addEventListener('click', function () { openWatchView('hist', 'local'); });
  if ($('meStatFav')) $('meStatFav').addEventListener('click', function () { openWatchView('fav', 'local'); });
  if ($('meStatFollow')) $('meStatFollow').addEventListener('click', function () { openWatchView('follow', 'local'); });
  if ($('meBtnQr')) $('meBtnQr').addEventListener('click', function () { openAuth('qr'); });
  if ($('meBtnBindHg')) $('meBtnBindHg').addEventListener('click', function () { openAuth('qr'); });
  if ($('meBtnSyncHg')) $('meBtnSyncHg').addEventListener('click', function () { syncOfficialHongguo(false); });
  if ($('meBtnUnbindHg')) $('meBtnUnbindHg').addEventListener('click', unbindHongguo);
  if ($('meBtnLogin')) $('meBtnLogin').addEventListener('click', function () { openAuth('login'); });
  if ($('meBtnReg')) $('meBtnReg').addEventListener('click', function () { openAuth('register'); });
  if ($('meBtnLogout')) $('meBtnLogout').addEventListener('click', function () {
    if (window.confirm('退出当前账号？你的历史与收藏已保存在服务端。')) logout();
  });
  if ($('meBtnHist')) $('meBtnHist').addEventListener('click', function () { openWatchView('hist', 'local'); });
  if ($('meBtnFav')) $('meBtnFav').addEventListener('click', function () { openWatchView('fav', 'local'); });
  if ($('meBtnFollow')) $('meBtnFollow').addEventListener('click', function () { openWatchView('follow', 'local'); });
  if ($('meBtnFilter')) $('meBtnFilter').addEventListener('click', function () { openFilterView(); });

  // 统一弹窗顶部 ✕ 与点遮罩背景关闭（手机上无需滑到最底找关闭按钮）
  var modalClosers = {
    import: closeImport,
    manage: closeManage,
    hist: closeHistory,
    auth: closeAuth,
    gate: closeGate,
    fav: closeFavs,
    follow: closeFollows
  };
  document.querySelectorAll('.modal-x').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var fn = modalClosers[btn.dataset.close];
      if (fn) fn();
    });
  });
  [['importModal', closeImport], ['manageModal', closeManage],
   ['histModal', closeHistory], ['authModal', closeAuth], ['favModal', closeFavs], ['followModal', closeFollows]]
    .forEach(function (pair) {
      var m = $(pair[0]);
      if (m) m.addEventListener('click', function (ev) { if (ev.target === m) pair[1](); });
    });
  if ($('meBtnSources')) $('meBtnSources').addEventListener('click', function () { openManage(); });
  if ($('meBtnToken')) $('meBtnToken').addEventListener('click', function () { showGate(); });
  $('btnAutoNext').addEventListener('click', toggleAutoNext);
  // ---- 顶栏二级菜单（账号 / 历史 / 源）----
  // 顶栏只保留三个分组标题，具体功能都在下拉面板里；同时只展开一个。
  function closeMenus(except) {
    var nodes = document.querySelectorAll('.tbmenu');
    for (var i = 0; i < nodes.length; i++) {
      var m = nodes[i];
      if (except && m === except) continue;
      m.classList.remove('open');
      var p = m.querySelector('.menupanel'); if (p) p.classList.add('hidden');
      var b = m.querySelector('.menubtn'); if (b) b.setAttribute('aria-expanded', 'false');
    }
  }
  function toggleMenu(menu) {
    var open = menu.classList.contains('open');
    closeMenus(menu);
    menu.classList.toggle('open', !open);
    var panel = menu.querySelector('.menupanel'); if (panel) panel.classList.toggle('hidden', open);
    var btn = menu.querySelector('.menubtn'); if (btn) btn.setAttribute('aria-expanded', open ? 'false' : 'true');
  }
  // ---- 手机端抽屉菜单（<=680px）----
  // 四个分组在抽屉里直接全部展开，避免「外观/账号/历史/源」四个按钮挤在一行。
  function mobileMenuIsOpen() {
    var tb = document.querySelector('.topbar');
    return !!(tb && tb.classList.contains('menu-open'));
  }
  function setMobileMenu(open) {
    var tb = document.querySelector('.topbar');
    if (!tb) return;
    if (open) closeMenus();
    tb.classList.toggle('menu-open', !!open);
    document.body.classList.toggle('mm-open', !!open);
    var btn = $('btnMobileMenu'); if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    var mask = $('mobileMenuMask'); if (mask) mask.classList.toggle('hidden', !open);
  }
  function closeMobileMenu() { setMobileMenu(false); }
  [['menuTheme', 'btnMenuTheme'], ['menuAccount', 'btnMenuAccount'], ['menuHistory', 'btnMenuHistory'], ['menuSource', 'btnMenuSource']].forEach(function (pair) {
    var menu = $(pair[0]), btn = $(pair[1]);
    if (!menu || !btn) return;
    btn.addEventListener('click', function (e) { e.stopPropagation(); toggleMenu(menu); });
    // 点面板里的任意按钮后收起（源下拉框保持展开，方便连续切换；外观切换留在抽屉里方便对比）
    menu.querySelector('.menupanel').addEventListener('click', function (e) {
      if (e.target && e.target.tagName === 'SELECT') return;
      if (e.target && e.target.classList && e.target.classList.contains('menuitem')) {
        closeMenus();
        if (!e.target.classList.contains('themechoice')) closeMobileMenu();
      }
    });
  });
  var mmBtn = $('btnMobileMenu');
  if (mmBtn) mmBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    setMobileMenu(!mobileMenuIsOpen());
  });
  var mmClose = $('btnMobileMenuClose');
  if (mmClose) mmClose.addEventListener('click', function (e) { e.stopPropagation(); closeMobileMenu(); });
  var mmMask = $('mobileMenuMask');
  if (mmMask) mmMask.addEventListener('click', closeMobileMenu);
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (t && t.closest) {
      if (t.closest('.tbmenu')) return; // 面板内部由各自处理器决定何时收起
      if (mobileMenuIsOpen() && t.closest('#tbMenus')) return; // 抽屉标题/留白不触发关闭
      if (t.closest('#btnMobileMenu')) return;
    }
    closeMenus();
    closeMobileMenu();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeMenus(); closeMobileMenu(); }
  });
  // 转回桌面宽度时清掉抽屉状态，避免 body 滚动锁残留
  var mqMobile = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(max-width: 680px)') : null;
  if (mqMobile) {
    var onMobileMq = function () { if (!mqMobile.matches) closeMobileMenu(); updateQualityBtn(); applyAutoNext(); syncFullBtn(); syncReelOverlay(); };
    if (mqMobile.addEventListener) mqMobile.addEventListener('change', onMobileMq);
    else if (mqMobile.addListener) mqMobile.addListener(onMobileMq);
  }
  $('btnImport').addEventListener('click', openImport);
  $('btnManage').addEventListener('click', openManage);
  $('btnManageClose').addEventListener('click', closeManage);
  $('btnCheckUpdates').addEventListener('click', checkSourceUpdates);
  $('btnRate').addEventListener('click', function () { cycleRate(1); });
  $('btnQuality').addEventListener('click', toggleQualityMenu);
  document.addEventListener('click', function (e) {
    var w = document.querySelector('.qwrap'); var m = $('qualityMenu');
    if ((!w || !w.contains(e.target)) && (!m || !m.contains(e.target))) closeQualityMenu();
  });
  $('btnFull').addEventListener('click', function () { closeMoreSheet(); toggleFullscreen(); });
  if ($('btnTopLandscape')) $('btnTopLandscape').addEventListener('click', toggleLandscapeFullscreen);
  if ($('btnLandscapeFs')) $('btnLandscapeFs').addEventListener('click', function () { closeMoreSheet(); toggleLandscapeFullscreen(); });
  if ($('btnTopFull')) $('btnTopFull').addEventListener('click', toggleFullscreen);
  if ($('btnReelFill')) $('btnReelFill').addEventListener('click', function () { setVideoFill(!state.videoFill, true); });
  if ($('btnIosNativeFs')) $('btnIosNativeFs').addEventListener('click', function () { closeMoreSheet(); enterIosNativeFullscreen(); });
  $('btnHistory').addEventListener('click', openHistory);
  $('btnHistClose').addEventListener('click', closeHistory);
  $('btnHistClear').addEventListener('click', function () {
    if (!window.confirm('清空全部观看记录？此操作不可撤销。')) return;
    histClear(); renderHistory();
    if (state.user) deleteJson('/api/me/history').catch(function () {});
    if (state.detail) updateResumeBar(state.detail);
    toast('已清空观看历史');
  });
  $('btnAccount').addEventListener('click', function () {
    if (state.user) openMeView();
    else openAuth('qr');
  });
  $('btnRegister').addEventListener('click', function () { openAuth('register'); });
  $('btnLogout').addEventListener('click', function () {
    if (window.confirm('退出登录？本机观看记录会保留。')) logout();
  });
  $('btnFavs').addEventListener('click', openFavs);
  $('btnFollows').addEventListener('click', openFollows);
  $('btnFavClose').addEventListener('click', closeFavs);
  $('btnFollowClose').addEventListener('click', closeFollows);
  $('btnFollowCheck').addEventListener('click', function () { checkUpdates(true, false).then(renderFollows); });
  if ($('btnQrLogin')) $('btnQrLogin').addEventListener('click', function () { closeMenus(); closeMobileMenu(); openAuth('qr'); });
  if ($('tabQr')) $('tabQr').addEventListener('click', function () { setAuthMode('qr'); });
  if ($('btnQrRefresh')) $('btnQrRefresh').addEventListener('click', startQrLogin);
  if ($('favTabLocal')) $('favTabLocal').addEventListener('click', function () { setFavTab('local'); });
  if ($('favTabHg')) $('favTabHg').addEventListener('click', function () { setFavTab('hg'); });
  if ($('btnFavSyncHg')) $('btnFavSyncHg').addEventListener('click', loadOfficialFavsModal);
  if ($('histTabLocal')) $('histTabLocal').addEventListener('click', function () { setHistTab('local'); });
  if ($('histTabHg')) $('histTabHg').addEventListener('click', function () { setHistTab('hg'); });
  if ($('btnHistSyncHg')) $('btnHistSyncHg').addEventListener('click', loadOfficialHistoryModal);
  $('tabLogin').addEventListener('click', function () { setAuthMode('login'); });
  $('tabRegister').addEventListener('click', function () { setAuthMode('register'); });
  $('btnAccessToken').addEventListener('click', function () { closeMenus(); closeMobileMenu(); showGate(); });
  $('btnGateCancel').addEventListener('click', closeGate);
  $('btnGateOk').addEventListener('click', submitGate);
  $('btnGateClear').addEventListener('click', clearGateToken);
  $('gateInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') submitGate(); });
  $('btnAuthCancel').addEventListener('click', closeAuth);
  $('btnAuthOk').addEventListener('click', doAuth);
  $('authPass').addEventListener('keydown', function (e) { if (e.key === 'Enter') doAuth(); });
  $('dFav').addEventListener('click', function () { if (state.detail) toggleFav(detailItem()); });
  $('dFollow').addEventListener('click', function () { if (state.detail) toggleFollow(detailItem()); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && state.user) checkUpdates(false, true); });
  setInterval(function () { if (state.user) checkUpdates(false, true); }, 10 * 60 * 1000);
  $('btnImpCancel').addEventListener('click', closeImport);
  $('btnImpOk').addEventListener('click', submitImport);
  $('brand').addEventListener('click', function () { setView('home'); loadHome(); });
  $('sourceSelect').addEventListener('change', function (e) {
    var id = e.target.value;
    setActiveSource(id).catch(function (er) {
      toast(er.message);
      $('sourceSelect').value = state.source; // 切换失败时把下拉框退回原值
    });
  });

  // 只读调试钩子：无头浏览器验证/排障用，正常使用不依赖它。
  // P3(W-12)：只在 ?debug 下挂载，且不暴露 state 本体——通过 getter 返回浅拷贝快照（顶层只读）。
  var DEBUG_HOOK = (function () { try { return new URLSearchParams(location.search).has('debug'); } catch (e) { return false; } })();
  if (DEBUG_HOOK) {
  window.__hg = {
    get state() { return Object.freeze(Object.assign({}, state)); },
    openPlayer: openPlayer, cycleQuality: cycleQuality,
    cycleRate: cycleRate, toggleFullscreen: toggleFullscreen, histLoad: histLoad,
    toggleAutoNext: toggleAutoNext, autoNextAllowed: autoNextAllowed, realEnd: realEnd,
    loadRecommend: loadRecommend, loadForYou: loadForYou, loadMore: loadMore, maybeAutoMore: maybeAutoMore,
    openAuth: openAuth, logout: logout, refreshMe: refreshMe, checkUpdates: checkUpdates,
    loadFavs: loadFavs, loadFollows: loadFollows, toggleFav: toggleFav, toggleFollow: toggleFollow,
    mergeServerHistory: mergeServerHistory, closeMenus: closeMenus,
    selectQuality: selectQuality, switchNativeQuality: switchNativeQuality,
    qualityGate: qualityGate, probeHevcCap: probeHevcCap, buildQualityMenu: buildQualityMenu,
    defaultPlayableOption: defaultPlayableOption, hevcSupported: hevcSupported,
    doSearch: doSearch, loadHome: loadHome, loadCategory: loadCategory, retryCurrent: retryCurrent,
    // 翻页/请求序号的内部计数（只读）：验证「自动补页预算与滚动解耦」时用来取证
    debugList: function () {
      return {
        mode: state.mode, page: state.page, hasMore: state.hasMore, loadingMore: state.loadingMore,
        autoBudget: autoBudget, autoLockAt: autoLockAt, reqSeq: reqSeq, lastPageSig: state.lastPageSig,
        searching: state.searching, hevcCap: state.hevcCap, hevcSupported: hevcSupported()
      };
    },
    diagnose: { probe: probeStream, classify: classifyPlayback, report: diagnoseAndReport, arm: armStallCheck, clear: clearDiag },
    prefetch: { cache: prefetchCache, el: function () { return prefetchEl; }, next: prefetchNext, trim: trimPrefetch, warm: warmPrefetchUrl, stop: stopPrefetch }
  };
  }

  // ---- 启动 ----
  function bootFromQuery() {
    var sp = new URLSearchParams(location.search);
    if (sp.get('filter') === '1') { openFilterView(); return true; }
    if (sp.get('rec') === '1') { loadRecommend(); return true; }
    if (sp.get('foryou') === '1') { loadForYou(); return true; }
    var src = sp.get('source') || '';
    if (src) {
      var sel = $('sourceSelect');
      var matched = false;
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === src) { sel.value = src; state.source = src; matched = true; break; }
      }
      // 链接里的源不在下拉中（如示例源）时回退到下拉当前值，避免地址与 state 不一致。
      if (!matched && sel.value) state.source = sel.value;
    }
    var q = sp.get('q') || '';
    if (q) { $('q').value = q; doSearch(); return true; }
    var id = sp.get('id') || '';
    if (id) {
      var ep = sp.get('ep');
      if (ep !== null && ep !== '') state.pendingPlay = Math.max(0, parseInt(ep, 10) || 0);
      openDetail(id, sp.get('source') || '');
      return true;
    }
    return false;
  }

  function showLoginWall(openModal) {
    setView('home');
    setNav('home');
    hideTvHero();
    if ($('upNextShelf')) $('upNextShelf').classList.add('hidden');
    if ($('tvGridHead')) $('tvGridHead').classList.add('hidden');
    if ($('chips')) $('chips').textContent = '';
    if ($('btnOpenFilter')) $('btnOpenFilter').classList.add('hidden');
    if ($('grid')) $('grid').textContent = '';
    if ($('btnMore')) $('btnMore').classList.add('hidden');
    setEmptyState('请先登录红果账号后观看', {
      note: '支持红果短剧 App 扫码登录（多用户独立隔离，90 天自动保活），也可切换到密码登录或注册。',
      retry: function () { openAuth('qr'); },
      retryText: '红果扫码登录'
    });
    if (openModal && $('authModal') && $('authModal').classList.contains('hidden')) {
      openAuth('qr');
    }
  }
  function bootAppContent() {
    state.contentBooted = true;
    if ($('btnOpenFilter')) $('btnOpenFilter').classList.remove('hidden');
    loadHealth();
    return loadSources().then(function () {
      var sp = new URLSearchParams(location.search);
      if (!bootFromQuery()) loadHome();
      if (sp.get('manage') === '1') openManage();
      if (sp.get('hist') === '1') openHistory();
    }).catch(function (e) { showError(e); });
  }

  // ---- 首页 / 剧场左右滑动切换频道（类似红果 App 找剧 ↔ 分类横滑） + 返回键 popstate 路由 ----
  function bindHomeHorizontalSwipe() {
    var mainEl = $('main');
    if (!mainEl) return;
    var sx = 0, sy = 0, lx = 0, st = 0, locked = false, active = false;

    function getChannelSlots() {
      if (state.mode === 'home' || state.mode === 'category') {
        var list = [{ kind: 'home', id: '', name: '全部剧场' }];
        (state.classes || []).forEach(function (c) {
          list.push({ kind: 'category', id: c.id, name: c.name });
        });
        var curIdx = 0;
        if (state.tid) {
          for (var i = 1; i < list.length; i++) {
            if (list[i].id === state.tid) { curIdx = i; break; }
          }
        }
        return { slots: list, idx: curIdx };
      }
      if (state.mode === 'recommend' || state.mode === 'foryou') {
        var tabs = [
          { kind: 'home', id: '', name: '剧场' },
          { kind: 'recommend', id: 'recommend', name: '推荐' },
          { kind: 'foryou', id: 'foryou', name: '猜你喜欢' }
        ];
        return { slots: tabs, idx: state.mode === 'recommend' ? 1 : 2 };
      }
      return { slots: [], idx: 0 };
    }

    mainEl.addEventListener('touchstart', function (e) {
      if (!e.touches || e.touches.length !== 1) { active = false; return; }
      if (state.view !== 'home' || !$('player').classList.contains('hidden')) { active = false; return; }
      var t = e.target;
      if (t && t.closest && t.closest('.chips-bar, #chips, .tv-hero, .tv-shelf, .tv-upnext-row, button, input, select')) { active = false; return; }
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      // 保留屏幕左右边缘 28px 给系统返回手势，不拦截
      if (sx < 28 || sx > (window.innerWidth - 28)) { active = false; return; }
      lx = sx;
      st = Date.now();
      locked = false;
      active = true;
    }, { passive: true });

    mainEl.addEventListener('touchmove', function (e) {
      if (!active || !e.touches || e.touches.length !== 1) return;
      var cx = e.touches[0].clientX, cy = e.touches[0].clientY;
      var dx = cx - sx, dy = cy - sy;
      lx = cx;
      if (!locked) {
        if (Math.abs(dy) > 14 && Math.abs(dy) >= Math.abs(dx)) { active = false; return; }
        if (Math.abs(dx) > 18 && Math.abs(dx) > Math.abs(dy) * 1.45) {
          var info0 = getChannelSlots();
          if (info0.slots.length <= 1) { active = false; return; }
          locked = true;
          var g0 = $('grid');
          if (g0) { g0.classList.remove('snap-x'); g0.classList.add('swiping-x'); }
        }
      }
      if (!locked) return;
      e.preventDefault();
      var info = getChannelSlots();
      var targetIdx = dx < 0 ? (info.idx + 1) : (info.idx - 1);
      var target = info.slots[targetIdx] || null;
      var g = $('grid');
      var offset = target ? Math.max(-96, Math.min(96, dx * 0.34)) : Math.max(-34, Math.min(34, dx * 0.15));
      if (g) {
        g.style.transform = 'translate3d(' + offset.toFixed(1) + 'px, 0, 0)';
        g.style.opacity = String(Math.max(0.72, 1 - Math.abs(offset) / 280));
      }
      var pill = $('homeSwipePill');
      if (pill) {
        if (target) pill.textContent = dx < 0 ? (target.name + ' ›') : ('‹ ' + target.name);
        else pill.textContent = dx < 0 ? '已是最后一个频道' : '已是第一个频道';
        pill.classList.remove('hidden');
      }
    }, { passive: false });

    function finishHomeSwipe(cancelled) {
      if (!active && !locked) return;
      var wasLocked = locked;
      active = false;
      locked = false;
      var dx = lx - sx;
      var dt = Math.max(1, Date.now() - st);
      var pill = $('homeSwipePill');
      if (pill) pill.classList.add('hidden');
      var g = $('grid');
      if (g) {
        g.classList.remove('swiping-x');
        g.classList.add('snap-x');
        g.style.transform = '';
        g.style.opacity = '';
        setTimeout(function () { if (g) g.classList.remove('snap-x'); }, 260);
      }
      if (!wasLocked || cancelled) return;
      var info = getChannelSlots();
      var triggered = Math.abs(dx) >= 62 || (Math.abs(dx) >= 34 && dt < 220);
      if (!triggered) return;
      var targetIdx = dx < 0 ? (info.idx + 1) : (info.idx - 1);
      var target = info.slots[targetIdx];
      if (!target) return;
      scrollViewTop();
      if (target.kind === 'home') loadHome();
      else if (target.kind === 'recommend') loadRecommend();
      else if (target.kind === 'foryou') loadForYou();
      else if (target.kind === 'category') loadCategory(target.id);
    }

    mainEl.addEventListener('touchend', function () { finishHomeSwipe(false); }, { passive: true });
    mainEl.addEventListener('touchcancel', function () { finishHomeSwipe(true); }, { passive: true });
  }

  function bindBackRouting() {
    window.addEventListener('popstate', function () {
      if (navIgnorePops > 0) {
        navIgnorePops -= 1;
        return;
      }
      navPopHandling = true;
      try {
        if ($('playerMoreSheet') && !$('playerMoreSheet').classList.contains('hidden')) {
          closeMoreSheet(true);
          return;
        }
        if ($('epSheet') && !$('epSheet').classList.contains('hidden')) {
          closeEpSheet(true);
          return;
        }
        var openModals = [
          ['manageModal', closeManage],
          ['importModal', closeImport],
          ['histModal', closeHistory],
          ['favModal', closeFavs],
          ['followModal', closeFollows],
          ['gateModal', closeGate],
          ['authModal', function () { if (!(state.loginRequired && !state.user)) closeAuth(); }]
        ];
        for (var i = 0; i < openModals.length; i++) {
          var m = $(openModals[i][0]);
          if (m && !m.classList.contains('hidden')) {
            openModals[i][1]();
            return;
          }
        }
        if ($('player') && !$('player').classList.contains('hidden')) {
          closePlayer(true);
          return;
        }
        if (state.view === 'detail') {
          if (state.prevView === 'watch') openWatchView();
          else if (state.prevView === 'filter') { setView('filter'); setNav('filter'); }
          else if (state.prevView === 'me') openMeView();
          else { setView('home'); setNav('home'); }
          return;
        }
        if (state.view === 'filter' || state.view === 'watch' || state.view === 'me') {
          setView('home');
          setNav('home');
          if (!$('grid').querySelector('.card')) loadHome();
        }
      } finally {
        navPopHandling = false;
      }
    });
  }

  // =========================================================================
  // Apple TV 全画幅推荐巨幕 (#tvHero) + 「继续观看」玻璃栏 (#upNextShelf)
  // =========================================================================
  var tvHeroState = { items: [], idx: 0, timer: null, paused: false };

  function stopTvHeroTimer() {
    if (tvHeroState.timer) { clearInterval(tvHeroState.timer); tvHeroState.timer = null; }
  }
  function startTvHeroTimer() {
    stopTvHeroTimer();
    if (tvHeroState.items.length < 2) return;
    tvHeroState.timer = setInterval(function () {
      if (document.hidden || tvHeroState.paused) return;
      if (state.view !== 'home') return;
      if ($('player') && !$('player').classList.contains('hidden')) return;
      showTvHeroSlide(tvHeroState.idx + 1, false);
    }, 7000);
  }
  function hideTvHero() {
    stopTvHeroTimer();
    tvHeroState.items = [];
    var el = $('tvHero');
    if (el) el.classList.add('hidden');
  }
  function tvHeroCurrent() {
    return tvHeroState.items[tvHeroState.idx] || null;
  }
  function tvHeroItemSrc(it) {
    return (it && it.source) || (state.source === '__all' ? '' : cur());
  }
  function syncTvHeroFav() {
    var btn = $('tvHeroFav');
    var it = tvHeroCurrent();
    if (!btn || !it) return;
    var on = isFav(tvHeroItemSrc(it), it.id);
    btn.classList.toggle('on', on);
    btn.textContent = on ? '✓ 已收藏' : '＋ 收藏';
  }
  function syncTvHeroPlayLabel() {
    var btn = $('tvHeroPlay');
    var it = tvHeroCurrent();
    if (!btn || !it) return;
    var span = btn.querySelector('span');
    if (!span) return;
    var h = histGet(tvHeroItemSrc(it), it.id);
    span.textContent = h ? ('继续第 ' + ((h.epIdx || 0) + 1) + ' 集') : '立即播放';
  }
  function showTvHeroSlide(nextIdx, instant) {
    var list = tvHeroState.items;
    var hero = $('tvHero');
    if (!hero || !list.length) return;
    var n = list.length;
    tvHeroState.idx = ((nextIdx % n) + n) % n;
    var it = list[tvHeroState.idx];
    var cover = posterUrl(it.cover || '');
    var safeBg = cover.replace(/["'()\\]/g, '');

    if (!instant) {
      hero.classList.add('fading');
      setTimeout(function () { if (hero) hero.classList.remove('fading'); }, 150);
    }
    var bg = $('tvHeroBg');
    if (bg) bg.style.backgroundImage = safeBg ? ('url("' + safeBg + '")') : '';
    var art = $('tvHeroArt');
    if (art) {
      art.alt = it.title || '';
      art.onerror = function () {
        if (!state.directPlay && it.cover && art.src.indexOf('/api/media') === -1) art.src = authUrl('/api/media?u=' + encodeURIComponent(it.cover));
        else art.src = PLACEHOLDER;
      };
      art.src = cover || PLACEHOLDER;
    }
    var kicker = $('tvHeroKicker');
    if (kicker) {
      var parts = [];
      if (it.badge) parts.push(it.badge);
      else if (state.mode === 'recommend') parts.push('个性精选');
      else parts.push('红果剧场');
      if (it.genreTag) parts.push(it.genreTag);
      if (it.heat) parts.push(it.heat + ' 热度');
      else if (it.remarks) parts.push(it.remarks);
      kicker.textContent = parts.join(' · ');
    }
    var titleEl = $('tvHeroTitle');
    if (titleEl) titleEl.textContent = it.title || '未命名';
    var descEl = $('tvHeroDesc');
    if (descEl) {
      var desc = it.desc || it.intro || it.reason || '';
      if (!desc && Array.isArray(it.tags) && it.tags.length) desc = it.tags.slice(0, 4).join(' · ');
      if (!desc && it.remarks) desc = it.remarks;
      descEl.textContent = desc;
    }
    var dots = $('tvHeroDots');
    if (dots) {
      var btns = dots.querySelectorAll('.tv-dot');
      for (var i = 0; i < btns.length; i++) {
        var act = i === tvHeroState.idx;
        btns[i].classList.remove('active');
        if (act) {
          void btns[i].offsetWidth;
          btns[i].classList.add('active');
        }
        btns[i].setAttribute('aria-current', act ? 'true' : 'false');
      }
    }
    // 触发 Apple TV 分层文字淡入 + 封面呼吸慢推 Ken Burns 动效
    hero.classList.remove('tv-hero-anim');
    void hero.offsetWidth;
    hero.classList.add('tv-hero-anim');
    syncTvHeroFav();
    syncTvHeroPlayLabel();
  }
  function renderTvHero(items) {
    var hero = $('tvHero');
    if (!hero) return;
    var okMode = state.mode === 'home' || state.mode === 'recommend';
    if (!okMode || (state.loginRequired && !state.user) || !items || items.length < 2) {
      hideTvHero();
      return;
    }
    tvHeroState.items = items.slice(0, 5);
    tvHeroState.idx = 0;
    var dots = $('tvHeroDots');
    if (dots) {
      dots.textContent = '';
      tvHeroState.items.forEach(function (it, i) {
        var d = document.createElement('button');
        d.type = 'button';
        d.className = 'tv-dot' + (i === 0 ? ' active' : '');
        d.setAttribute('aria-label', '切换到第 ' + (i + 1) + ' 部：' + (it.title || ''));
        d.addEventListener('click', function (e) {
          e.stopPropagation();
          showTvHeroSlide(i, false);
          startTvHeroTimer();
        });
        dots.appendChild(d);
      });
    }
    hero.classList.remove('hidden');
    showTvHeroSlide(0, true);
    startTvHeroTimer();
  }
  function bindTvHero() {
    var hero = $('tvHero');
    if (!hero) return;
    if ($('tvHeroPlay')) {
      $('tvHeroPlay').addEventListener('click', function (e) {
        e.stopPropagation();
        var it = tvHeroCurrent();
        if (!it) return;
        var src = tvHeroItemSrc(it);
        var h = histGet(src, it.id);
        if (h) state.pendingResume = h;
        else state.pendingPlay = 0;
        openDetail(it.id, src);
      });
    }
    if ($('tvHeroFav')) {
      $('tvHeroFav').addEventListener('click', function (e) {
        e.stopPropagation();
        var it = tvHeroCurrent();
        if (!it) return;
        var b = $('tvHeroFav');
        b.classList.remove('fav-pop');
        void b.offsetWidth;
        b.classList.add('fav-pop');
        toggleFav({ source: tvHeroItemSrc(it), id: it.id, title: it.title || '', cover: it.cover || '', remarks: it.remarks || '' });
      });
    }
    if ($('tvHeroDetail')) {
      $('tvHeroDetail').addEventListener('click', function (e) {
        e.stopPropagation();
        var it = tvHeroCurrent();
        if (!it) return;
        openDetail(it.id, tvHeroItemSrc(it));
      });
    }
    if ($('tvHeroPrev')) {
      $('tvHeroPrev').addEventListener('click', function (e) {
        e.stopPropagation();
        showTvHeroSlide(tvHeroState.idx - 1, false);
        startTvHeroTimer();
      });
    }
    if ($('tvHeroNext')) {
      $('tvHeroNext').addEventListener('click', function (e) {
        e.stopPropagation();
        showTvHeroSlide(tvHeroState.idx + 1, false);
        startTvHeroTimer();
      });
    }
    hero.addEventListener('mouseenter', function () { tvHeroState.paused = true; hero.classList.add('is-paused'); });
    hero.addEventListener('mouseleave', function () { tvHeroState.paused = false; hero.classList.remove('is-paused'); });

    var hsx = 0, hsy = 0, hMoved = false;
    hero.addEventListener('touchstart', function (e) {
      if (!e.touches || e.touches.length !== 1) return;
      tvHeroState.paused = true;
      hero.classList.add('is-paused');
      hsx = e.touches[0].clientX;
      hsy = e.touches[0].clientY;
      hMoved = false;
    }, { passive: true });
    hero.addEventListener('touchmove', function (e) {
      if (!e.touches || e.touches.length !== 1) return;
      var dx = e.touches[0].clientX - hsx;
      var dy = e.touches[0].clientY - hsy;
      if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.2) hMoved = true;
    }, { passive: true });
    hero.addEventListener('touchend', function (e) {
      tvHeroState.paused = false;
      hero.classList.remove('is-paused');
      if (!hMoved || !e.changedTouches || !e.changedTouches.length) return;
      var dx = e.changedTouches[0].clientX - hsx;
      if (Math.abs(dx) >= 34) {
        showTvHeroSlide(dx < 0 ? (tvHeroState.idx + 1) : (tvHeroState.idx - 1), false);
        startTvHeroTimer();
      }
    }, { passive: true });
    hero.addEventListener('touchcancel', function () {
      tvHeroState.paused = false;
      hero.classList.remove('is-paused');
    }, { passive: true });
    hero.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      var it = tvHeroCurrent();
      if (it) openDetail(it.id, tvHeroItemSrc(it));
    });
    if ($('btnUpNextAll')) {
      $('btnUpNextAll').addEventListener('click', function () { openWatchView('hist', 'local'); });
    }
    // 顶栏随滚动柔和显现分隔线与玻璃层次
    var topbarEl = document.querySelector('.topbar');
    var appScrollEl = $('appScroll');
    var syncTopbarScroll = function () {
      if (!topbarEl) return;
      var y = (appScrollEl && appScrollEl.scrollTop) || window.scrollY || 0;
      topbarEl.classList.toggle('scrolled', y > 10);
    };
    if (appScrollEl) appScrollEl.addEventListener('scroll', syncTopbarScroll, { passive: true });
    window.addEventListener('scroll', syncTopbarScroll, { passive: true });
  }

  function renderUpNextShelf() {
    var shelf = $('upNextShelf');
    var row = $('upNextRow');
    if (!shelf || !row) return;
    if (state.view !== 'home' || state.mode !== 'home' || (state.loginRequired && !state.user)) {
      shelf.classList.add('hidden');
      return;
    }
    var list = histLoad().slice(0, 10);
    if (!list.length) {
      shelf.classList.add('hidden');
      return;
    }
    row.textContent = '';
    list.forEach(function (e, idx) {
      var card = document.createElement('div');
      card.className = 'tv-upnext-card up-anim';
      card.style.setProperty('--up-i', String(Math.min(idx, 6)));
      var cover = posterUrl(e.cover || '');
      var img = document.createElement('img');
      img.className = 'tv-up-cover'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
      img.alt = e.title || ''; img.src = cover || PLACEHOLDER;
      img.onerror = function () { img.src = PLACEHOLDER; };
      var scrim = document.createElement('div'); scrim.className = 'tv-up-scrim';
      var playIco = document.createElement('div'); playIco.className = 'tv-up-play';
      playIco.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5L8 5.5z"/></svg>';
      var info = document.createElement('div'); info.className = 'tv-up-info';
      var title = document.createElement('div'); title.className = 'tv-up-title'; title.textContent = e.title || '未命名';
      var pct = (e.dur && e.dur > 0) ? Math.max(6, Math.min(100, Math.round(((e.pos || 0) / e.dur) * 100))) : 10;
      var epText = e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集');
      var sub = document.createElement('div'); sub.className = 'tv-up-sub';
      sub.textContent = epText + (e.pos > 5 ? (' · 已看 ' + fmtDur(e.pos)) : ' · 继续观看');
      info.appendChild(title); info.appendChild(sub);
      var prog = document.createElement('div'); prog.className = 'tv-up-prog';
      var fill = document.createElement('div'); fill.className = 'tv-up-fill';
      fill.style.width = pct + '%';
      prog.appendChild(fill);
      card.appendChild(img); card.appendChild(scrim);
      card.appendChild(playIco); card.appendChild(info); card.appendChild(prog);
      card.addEventListener('click', function () {
        state.pendingResume = e;
        openDetail(e.id, e.source || '');
      });
      row.appendChild(card);
    });
    shelf.classList.remove('hidden');
  }

  function syncTvGridHead() {
    var head = $('tvGridHead');
    var titleEl = $('tvGridTitle');
    var subEl = $('tvGridSub');
    if (!head || !titleEl) return;
    if (state.loginRequired && !state.user) { head.classList.add('hidden'); return; }
    var title = '精选剧场', sub = '';
    if (state.mode === 'home') { title = '精选剧场'; }
    else if (state.mode === 'recommend') { title = '个性推荐'; }
    else if (state.mode === 'foryou') { title = '猜你喜欢'; }
    else if (state.mode === 'category') {
      var cname = '分类剧场';
      (state.classes || []).forEach(function (c) { if (c.id === state.tid) cname = c.name; });
      title = cname;
    } else if (state.mode === 'search') {
      title = '搜索「' + (state.q || '') + '」';
    } else {
      head.classList.add('hidden');
      return;
    }
    titleEl.textContent = title;
    if (subEl) subEl.textContent = sub;
    head.classList.remove('hidden');
  }

  // =========================================================================
  // @zakisheriff/liquid-glass v4.0.3 全站悬浮底栏 + 液态分段控件 + 按钮表面张力特效
  // =========================================================================
  var topNavApi = null;
  var tabLensApi = null;
  var watchTabsApi = null;
  var watchSrcApi = null;
  var themeSegApi = null;
  function activateTopNav(idx) {
    if (idx === 0) loadHome();
    else if (idx === 1) openFilterView();
    else if (idx === 2) loadRecommend();
    else if (idx === 3) loadForYou();
  }
  function isTabLensBusy() {
    return !!(tabLensApi && typeof tabLensApi.isBusy === 'function' && tabLensApi.isBusy());
  }
  function initTabDroplet() {
    var lg = window.LiquidGlass;
    var topNavEl = $('topNav');
    if (topNavEl && lg && typeof lg.mountSegmented === 'function') {
      topNavApi = lg.mountSegmented(topNavEl, {
        index: 0,
        onSelect: activateTopNav,
      });
    } else {
      if ($('btnHome')) $('btnHome').addEventListener('click', function () { loadHome(); });
      if ($('btnFilter')) $('btnFilter').addEventListener('click', function () { openFilterView(); });
      if ($('btnRecommend')) $('btnRecommend').addEventListener('click', function () { loadRecommend(); });
      if ($('btnForYou')) $('btnForYou').addEventListener('click', function () { loadForYou(); });
    }

    var bar = $('tabbar');
    if (bar && lg && typeof lg.mountTabBar === 'function') {
      tabLensApi = lg.mountTabBar(bar, {
        index: 0,
        onSelect: activateMobileTab,
      });
    } else if (bar) {
      var fallbackIds = ['tabHome', 'tabRec', 'tabForYou', 'tabWatch', 'tabMe'];
      fallbackIds.forEach(function (id, idx) {
        if ($(id)) $(id).addEventListener('click', function () { activateMobileTab(idx); });
      });
    }

    // 追剧页 & 「我的」页分段控件统一升级为 GlassSegmented 液态水滴轨道
    var wTabsEl = $('watchTabs');
    if (wTabsEl && lg && typeof lg.mountSegmented === 'function') {
      watchTabsApi = lg.mountSegmented(wTabsEl, { index: 0, onSelect: activateWatchTab });
    } else {
      if ($('wTabHist')) $('wTabHist').addEventListener('click', function () { activateWatchTab(0); });
      if ($('wTabFav')) $('wTabFav').addEventListener('click', function () { activateWatchTab(1); });
      if ($('wTabFollow')) $('wTabFollow').addEventListener('click', function () { activateWatchTab(2); });
    }

    var wSrcEl = $('wSourceSwitch');
    if (wSrcEl && lg && typeof lg.mountSegmented === 'function') {
      watchSrcApi = lg.mountSegmented(wSrcEl, { index: 0, onSelect: activateWatchSrc });
    } else {
      if ($('wSrcLocal')) $('wSrcLocal').addEventListener('click', function () { activateWatchSrc(0); });
      if ($('wSrcHg')) $('wSrcHg').addEventListener('click', function () { activateWatchSrc(1); });
    }

    var tSegEl = $('meThemeSeg');
    if (tSegEl && lg && typeof lg.mountSegmented === 'function') {
      var initMode = themeMode();
      var initIdx = initMode === 'light' ? 0 : (initMode === 'dark' ? 1 : 2);
      themeSegApi = lg.mountSegmented(tSegEl, {
        index: initIdx,
        onSelect: function (idx) {
          var modes = ['light', 'dark', 'auto'];
          setTheme(modes[idx] || 'auto');
        },
      });
    }

    // 全站按钮：表面张力微膨、拖拽拉丝、指尖光晕与核心玻璃胶囊高光边
    if (lg && typeof lg.initButtons === 'function') {
      lg.initButtons();
    }
  }

  // L3：Apple Regular Liquid Glass 背景明暗自适应（5 点采样 + 进/退非对称迟滞 + 180ms 驻留防抖）
  var barToneRaf = 0;
  var lastBarTone = '';
  var pendingBarTone = '';
  var barToneDwellTimer = 0;

  function applyBarTone(tone) {
    if (tone === lastBarTone) return;
    lastBarTone = tone;
    var dock = $('tabBarDock'), edge = $('scrollEdgeBottom');
    if (dock) dock.setAttribute('data-bar-tone', tone);
    if (edge) edge.setAttribute('data-bar-tone', tone);
  }

  function computeBarTone(immediate) {
    barToneRaf = 0;
    var dock = $('tabBarDock'), bar = $('tabbar');
    if (!dock || !bar) return;
    // 拖动或按压水滴期间锁住明暗，防止折射帧中闪烁
    if (!immediate && isTabLensBusy()) return;
    var theme = document.documentElement.getAttribute('data-theme');
    var nextTone = 'dark';
    if (theme === 'light') {
      var rect = bar.getBoundingClientRect();
      if (rect.width > 60 && rect.height > 24 && typeof document.elementsFromPoint === 'function') {
        var darkHits = 0;
        var fracs = [0.14, 0.32, 0.50, 0.68, 0.86];
        var cy = Math.min(window.innerHeight - 2, Math.max(2, rect.top + rect.height * 0.5));
        for (var i = 0; i < fracs.length; i++) {
          var cx = rect.left + rect.width * fracs[i];
          var stack = document.elementsFromPoint(cx, cy) || [];
          for (var j = 0; j < stack.length; j++) {
            var el = stack[j];
            if (!el || el === dock || (dock.contains && dock.contains(el))) continue;
            if (el.id === 'scrollEdgeBottom') continue;
            if (el.closest && el.closest('#player,.modal,#toast')) continue;
            if (el.closest && el.closest('.tv-hero,.tv-upnext-card,.detail-hero,.poster-wrap,.shelf-poster-wrap,.dcover-wrap')) {
              darkHits++;
            }
            break;
          }
        }
        // 非对称迟滞：进暗需 ≥4/5 覆盖，退暗需 ≤1/5 覆盖，中间 2~3/5 死区保持当前状态防反复抖动
        if (!lastBarTone || immediate) {
          nextTone = darkHits >= 3 ? 'dark' : 'light';
        } else if (lastBarTone === 'light') {
          nextTone = darkHits >= 4 ? 'dark' : 'light';
        } else {
          nextTone = darkHits <= 1 ? 'light' : 'dark';
        }
      } else {
        nextTone = 'light';
      }
    }
    if (nextTone === lastBarTone) {
      pendingBarTone = '';
      clearTimeout(barToneDwellTimer);
      barToneDwellTimer = 0;
      return;
    }
    if (immediate || theme !== 'light') {
      pendingBarTone = '';
      clearTimeout(barToneDwellTimer);
      barToneDwellTimer = 0;
      applyBarTone(nextTone);
      return;
    }
    // 180ms 驻留防抖：候选明暗态持续稳定后再平滑切换
    if (pendingBarTone !== nextTone) {
      pendingBarTone = nextTone;
      clearTimeout(barToneDwellTimer);
      barToneDwellTimer = setTimeout(function () {
        barToneDwellTimer = 0;
        var target = pendingBarTone;
        pendingBarTone = '';
        if (target && !isTabLensBusy()) applyBarTone(target);
      }, 180);
    }
  }

  function scheduleBarToneSync(immediate) {
    if (immediate) {
      if (barToneRaf) { cancelAnimationFrame(barToneRaf); barToneRaf = 0; }
      computeBarTone(true);
      return;
    }
    if (barToneRaf) return;
    barToneRaf = requestAnimationFrame(function () { computeBarTone(false); });
  }

  function initBarToneSensor() {
    var appScrollEl = $('appScroll');
    if (appScrollEl) appScrollEl.addEventListener('scroll', function () { scheduleBarToneSync(false); }, { passive: true });
    window.addEventListener('scroll', function () { scheduleBarToneSync(false); }, { passive: true });
    window.addEventListener('resize', function () { scheduleBarToneSync(true); }, { passive: true });
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(function () { scheduleBarToneSync(true); }).observe(document.documentElement, {
        attributes: true, attributeFilter: ['data-theme']
      });
    }
    scheduleBarToneSync(true);
  }

  bindPlayerEvents();
  bindReelInteractions();
  bindHomeHorizontalSwipe();
  bindBackRouting();
  bindTvHero();
  initTabDroplet();
  initBarToneSensor();
  initVideoEnhance();
  // P2(#4)：启动即探测 HEVC 解码能力，清晰度菜单才能给出「HEVC·本机不支持」标注
  probeHevcCap();
  initTheme();
  loadRate(); applyRate(); loadAutoNext(); loadVideoFill(); syncFullBtn(); syncDanmakuBtn(); renderAccount(); loadVersion();
  setInterval(loadHealth, 60 * 1000);
  // PWA：注册 service worker（仅 http(s) 下有效）
  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    var hadSwController = !!navigator.serviceWorker.controller;
    // 新版本 Service Worker 接管后自动刷新一次，避免 PWA 长期停留在旧 app.js
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (hadSwController) location.reload();
    });
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
    // PWA 独立窗口可能长期不重新导航：回到前台时主动检查一次 sw.js，有新版本就安装接管
    //（接管后 controllerchange 已自动刷新一次），避免安装版一直停在旧界面。
    function checkSwUpdate() {
      navigator.serviceWorker.getRegistration().then(function (reg) {
        if (reg) reg.update().catch(function () {});
      }).catch(function () {});
    }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') checkSwUpdate();
    });
    window.addEventListener('focus', checkSwUpdate);
  }
  // 版本探测：PWA 常驻窗口回到前台时，已加载的 app.js 不会自己更新；
  // 对比 /health，服务端版本变了就整页刷新。与 serviceWorker 是否可用无关。
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') checkVersionAndReload();
  });
  window.addEventListener('focus', checkVersionAndReload);
  // 启动先问 /health：
  // - 若启用 TOKEN 且无口令 → 弹口令框；
  // - 若启用 REQUIRE_LOGIN（不登录不给看）→ 先凭 90 天 HttpOnly Cookie 恢复会话，未登录则默认弹出红果扫码登录。
  probeTokenRequirement().then(function (required) {
    if (required && !readToken() && !state.tokenValid) { showGate(); return null; }
    if (state.loginRequired) {
      return refreshMe().then(function () {
        if (!state.user) { showLoginWall(true); return null; }
        loadRate(); applyRate();
        return bootAppContent().then(function () {
          return Promise.all([loadFavs(), loadFollows(), mergeServerHistory(), syncRateFromServer()]).then(function () { return checkUpdates(false, true); });
        });
      });
    }
    return bootAppContent().then(function () {
      return refreshMe().then(function () {
        if (!state.user) return null;
        loadRate(); applyRate();
        return Promise.all([loadFavs(), loadFollows(), mergeServerHistory(), syncRateFromServer()]).then(function () { return checkUpdates(false, true); });
      });
    });
  });
})();