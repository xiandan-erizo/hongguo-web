/* 红果短剧网页版 · GPU 实时画质增强引擎（WebGL AMD FidelityFX CAS + 超清增强 + 漫剧超分，含 SVG 降级）
 *
 * 特点：
 * - 纯客户端 GPU 实时着色器，不经过服务端、不修改源文件、零第三方大体积依赖
 * - 解密后的直连视频为同源 blob:/MediaSource，WebGL 零跨域限制（iOS Safari / Android Chrome / 桌面端通用）
 * - 自动在后台、画中画、拖动进度条、暂停时节电挂起；支持暂停帧实时预览与「按住对比原画」
 * - 遇到第三方无 CORS 外链或不支持 WebGL 时自动降级到 SVG 卷积锐化 / CSS 清晰度增强，绝不黑屏报错
 */
(function (root) {
  'use strict';

  var STORAGE_KEY = 'hg_enhance_v1';
  var MODES = { original: 1, cas: 1, clear: 1, anime: 1 };
  var MODE_LABEL = {
    original: '原画',
    cas: '智能锐化',
    clear: '超清增强',
    anime: '漫剧超分'
  };

  function normalizeSettings(raw) {
    var mode = (raw && MODES[raw.mode]) ? raw.mode : 'original';
    var s = Number(raw && raw.strength);
    var strength = isFinite(s) ? Math.max(0, Math.min(100, Math.round(s))) : 60;
    return { mode: mode, strength: strength };
  }

  function loadSettings() {
    try {
      var raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      return normalizeSettings(raw);
    } catch (e) {
      return normalizeSettings(null);
    }
  }

  function saveSettings(cfg) {
    var norm = normalizeSettings(cfg);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(norm)); } catch (e) {}
    return norm;
  }

  function sharpenKernel(strength) {
    var amt = (Math.max(0, Math.min(100, Number(strength) || 0)) / 100) * 0.65;
    return [0, -amt, 0, -amt, 1 + 4 * amt, -amt, 0, -amt, 0];
  }

  // ---- GLSL ES 1.00（WebGL1 / WebGL2 全平台兼容）----
  var VERT_SRC = [
    'attribute vec2 a_pos;',
    'varying vec2 v_uv;',
    'void main(){',
    '  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);',
    '  gl_Position = vec4(a_pos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG_SRC = [
    'precision highp float;',
    'uniform sampler2D u_tex;',
    'uniform vec2 u_texel;',
    'uniform float u_strength;',
    'uniform int u_mode;',
    'varying vec2 v_uv;',
    '',
    'float luma(vec3 c){ return dot(c, vec3(0.299, 0.587, 0.114)); }',
    '',
    'vec3 casPass(vec3 c, vec3 n, vec3 s, vec3 w, vec3 e, vec3 nw, vec3 ne, vec3 sw, vec3 se, float amt){',
    '  float lc = luma(c), ln = luma(n), ls = luma(s), lw = luma(w), le = luma(e);',
    '  float mn = min(lc, min(min(ln, ls), min(lw, le)));',
    '  float mx = max(lc, max(max(ln, ls), max(lw, le)));',
    '  float mn2 = min(mn, min(min(luma(nw), luma(ne)), min(luma(sw), luma(se))));',
    '  float mx2 = max(mx, max(max(luma(nw), luma(ne)), max(luma(sw), luma(se))));',
    '  mn = 0.5 * (mn + mn2);',
    '  mx = 0.5 * (mx + mx2);',
    '  float amp = clamp(min(mn, 1.0 - mx) / max(mx, 0.0001), 0.0, 1.0);',
    '  amp = sqrt(amp);',
    '  float peak = mix(-0.07, -0.205, amt);',
    '  float wt = amp * peak;',
    '  vec3 outC = (c + wt * (n + s + w + e)) / (1.0 + 4.0 * wt);',
    '  return clamp(outC, 0.0, 1.0);',
    '}',
    '',
    'void main(){',
    '  vec2 dx = vec2(u_texel.x, 0.0);',
    '  vec2 dy = vec2(0.0, u_texel.y);',
    '  vec3 c  = texture2D(u_tex, v_uv).rgb;',
    '  if (u_mode == 0 || u_strength <= 0.001) {',
    '    gl_FragColor = vec4(c, 1.0);',
    '    return;',
    '  }',
    '  vec3 n  = texture2D(u_tex, v_uv - dy).rgb;',
    '  vec3 s  = texture2D(u_tex, v_uv + dy).rgb;',
    '  vec3 w  = texture2D(u_tex, v_uv - dx).rgb;',
    '  vec3 e  = texture2D(u_tex, v_uv + dx).rgb;',
    '  vec3 nw = texture2D(u_tex, v_uv - dx - dy).rgb;',
    '  vec3 ne = texture2D(u_tex, v_uv + dx - dy).rgb;',
    '  vec3 sw = texture2D(u_tex, v_uv - dx + dy).rgb;',
    '  vec3 se = texture2D(u_tex, v_uv + dx + dy).rgb;',
    '',
    '  if (u_mode == 1) {',
    '    // 模式 1：AMD FidelityFX CAS 对比度自适应锐化（护边抗白晕）',
    '    vec3 res = casPass(c, n, s, w, e, nw, ne, sw, se, u_strength);',
    '    gl_FragColor = vec4(res, 1.0);',
    '    return;',
    '  }',
    '',
    '  if (u_mode == 2) {',
    '    // 模式 2：超清增强（CAS 锐化 + 局部微对比 + 肤色保护通透色彩）',
    '    vec3 sharp = casPass(c, n, s, w, e, nw, ne, sw, se, clamp(u_strength * 1.08, 0.0, 1.0));',
    '    vec3 blur = (c * 4.0 + (n + s + w + e) * 2.0 + (nw + ne + sw + se)) / 16.0;',
    '    float lc = luma(sharp);',
    '    float midMask = 4.0 * lc * (1.0 - lc);',
    '    vec3 clarity = sharp + (sharp - blur) * (0.22 * u_strength * midMask);',
    '    // 柔和影院 S 型微对比',
    '    vec3 sCurve = clarity * clarity * (3.0 - 2.0 * clarity);',
    '    vec3 contrasted = mix(clarity, sCurve, 0.14 * u_strength);',
    '    // 肤色保护自然饱和度提升（抑制高饱和区域避免过曝）',
    '    float maxCh = max(contrasted.r, max(contrasted.g, contrasted.b));',
    '    float minCh = min(contrasted.r, min(contrasted.g, contrasted.b));',
    '    float sat = maxCh - minCh;',
    '    float skinProtect = smoothstep(0.05, 0.25, contrasted.r - contrasted.b) * smoothstep(0.0, 0.18, contrasted.r - contrasted.g);',
    '    float vibBoost = (1.0 - sat) * (1.0 - 0.55 * skinProtect) * (0.22 * u_strength);',
    '    float lum2 = luma(contrasted);',
    '    vec3 finalC = mix(vec3(lum2), contrasted, 1.0 + vibBoost);',
    '    gl_FragColor = vec4(clamp(finalC, 0.0, 1.0), 1.0);',
    '    return;',
    '  }',
    '',
    '  // 模式 3：漫剧超分（Sobel 线条检测 + 平坦区轻量去块 + 轮廓精细增强）',
    '  float gx = -luma(nw) - 2.0 * luma(w) - luma(sw) + luma(ne) + 2.0 * luma(e) + luma(se);',
    '  float gy = -luma(nw) - 2.0 * luma(n) - luma(ne) + luma(sw) + 2.0 * luma(s) + luma(se);',
    '  float edge = clamp(sqrt(gx * gx + gy * gy) * 1.4, 0.0, 1.0);',
    '  vec3 smoothFlat = (c * 2.0 + n + s + w + e) / 6.0;',
    '  vec3 base = mix(smoothFlat, c, smoothstep(0.06, 0.24, edge));',
    '  vec3 sharpA = casPass(base, n, s, w, e, nw, ne, sw, se, clamp(u_strength * 1.15, 0.0, 1.0));',
    '  // 轮廓暗线轻微收紧，让漫剧/AI 剧线条更干净锐利',
    '  float darkLine = smoothstep(0.18, 0.55, edge) * (1.0 - smoothstep(0.35, 0.72, luma(sharpA)));',
    '  vec3 lined = sharpA * (1.0 - 0.16 * u_strength * darkLine);',
    '  // 轻微动漫鲜明度',
    '  float lumA = luma(lined);',
    '  vec3 outA = mix(vec3(lumA), lined, 1.0 + 0.14 * u_strength);',
    '  gl_FragColor = vec4(clamp(outA, 0.0, 1.0), 1.0);',
    '}'
  ].join('\n');

  function compileShader(gl, type, src) {
    var sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createWebGLPipeline(canvas) {
    var opts = { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' };
    var gl = canvas.getContext('webgl2', opts) || canvas.getContext('webgl', opts) || canvas.getContext('experimental-webgl', opts);
    if (!gl) return null;

    var vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    var fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }
    var prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }

    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    gl.useProgram(prog);
    var aPos = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    var uTex = gl.getUniformLocation(prog, 'u_tex');
    var uTexel = gl.getUniformLocation(prog, 'u_texel');
    var uStrength = gl.getUniformLocation(prog, 'u_strength');
    var uMode = gl.getUniformLocation(prog, 'u_mode');
    gl.uniform1i(uTex, 0);

    var curW = 0, curH = 0;

    return {
      draw: function (video, outW, outH, modeInt, strength01) {
        if (curW !== outW || curH !== outH) {
          canvas.width = outW;
          canvas.height = outH;
          curW = outW;
          curH = outH;
          gl.viewport(0, 0, outW, outH);
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        gl.uniform2f(uTexel, 1 / Math.max(1, video.videoWidth), 1 / Math.max(1, video.videoHeight));
        gl.uniform1f(uStrength, strength01);
        gl.uniform1i(uMode, modeInt);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
      resetSize: function () {
        curW = 0; curH = 0;
        canvas.width = 0; canvas.height = 0;
      },
      dispose: function () {
        try {
          gl.deleteTexture(tex);
          gl.deleteBuffer(buf);
          gl.deleteProgram(prog);
        } catch (e) {}
        curW = 0; curH = 0;
        canvas.width = 0; canvas.height = 0;
      }
    };
  }

  function createController(opts) {
    var video = opts.video;
    var canvas = opts.canvas;
    var svgMatrix = opts.svgMatrix || null;
    var svgFilterId = opts.svgFilterId || 'hgSharpenFilter';
    var onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : function () {};

    var settings = loadSettings();
    var active = false;
    var comparing = false;
    var useFallbackCss = false;
    var downgrade1x = false;
    var slowFrames = 0;
    var pipe = null;
    var vfcId = null;
    var rafId = null;

    function isPipActive() {
      if (!video) return false;
      if (document.pictureInPictureElement === video) return true;
      try { if (video.webkitPresentationMode === 'picture-in-picture') return true; } catch (e) {}
      return false;
    }

    function modeIntOf(mode) {
      if (mode === 'cas') return 1;
      if (mode === 'clear') return 2;
      if (mode === 'anime') return 3;
      return 0;
    }

    function cancelLoop() {
      if (vfcId !== null && video && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(vfcId); } catch (e) {}
      }
      if (rafId !== null) cancelAnimationFrame(rafId);
      vfcId = null;
      rafId = null;
    }

    function clearCssFilter() {
      if (video) video.style.filter = '';
    }

    function hideCanvas() {
      if (canvas) canvas.classList.remove('active');
    }

    function applyCssFallback() {
      hideCanvas();
      if (!video || !active || comparing || settings.mode === 'original' || isPipActive()) {
        clearCssFilter();
        return;
      }
      var s = settings.strength / 100;
      if (svgMatrix) {
        svgMatrix.setAttribute('kernelMatrix', sharpenKernel(settings.strength).join(' '));
      }
      var parts = [];
      if (svgMatrix) parts.push('url(#' + svgFilterId + ')');
      if (settings.mode === 'clear') {
        parts.push('contrast(' + (1 + 0.12 * s).toFixed(3) + ')');
        parts.push('saturate(' + (1 + 0.14 * s).toFixed(3) + ')');
      } else if (settings.mode === 'anime') {
        parts.push('contrast(' + (1 + 0.10 * s).toFixed(3) + ')');
        parts.push('saturate(' + (1 + 0.18 * s).toFixed(3) + ')');
      }
      video.style.filter = parts.join(' ');
    }

    function computeOutputSize(vw, vh) {
      var wantScale = (settings.mode === 'clear' || settings.mode === 'anime') && !downgrade1x ? 1.5 : 1.0;
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      var mobile = window.innerWidth <= 680;
      var capLong = mobile ? 1920 : 2560;
      var scale = Math.min(wantScale, dpr);
      var outW = Math.round(vw * scale);
      var outH = Math.round(vh * scale);
      var longEdge = Math.max(outW, outH);
      if (longEdge > capLong) {
        var r = capLong / longEdge;
        outW = Math.max(2, Math.round(outW * r));
        outH = Math.max(2, Math.round(outH * r));
      }
      return { w: outW, h: outH };
    }

    function drawOneFrame() {
      if (!active || comparing || settings.mode === 'original' || document.hidden || isPipActive()) {
        hideCanvas();
        clearCssFilter();
        return false;
      }
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight || video.seeking) {
        return false;
      }
      if (useFallbackCss) {
        applyCssFallback();
        return true;
      }
      if (!pipe && canvas) {
        pipe = createWebGLPipeline(canvas);
        if (!pipe) {
          useFallbackCss = true;
          applyCssFallback();
          onStatus('compat', MODE_LABEL[settings.mode] + '（兼容滤镜）');
          return true;
        }
      }
      if (!pipe) return false;

      var t0 = performance.now();
      var sz = computeOutputSize(video.videoWidth, video.videoHeight);
      try {
        pipe.draw(video, sz.w, sz.h, modeIntOf(settings.mode), settings.strength / 100);
        clearCssFilter();
        if (canvas) canvas.classList.add('active');
      } catch (err) {
        // 第三方无 CORS 外链可能触发 SecurityError：静默降级至 SVG/CSS 滤镜，绝不中断播放
        useFallbackCss = true;
        hideCanvas();
        if (pipe) { pipe.resetSize(); }
        applyCssFallback();
        onStatus('compat', MODE_LABEL[settings.mode] + '（兼容滤镜）');
        return true;
      }

      var dt = performance.now() - t0;
      if (dt > 75) {
        slowFrames += 1;
        if (slowFrames >= 10) {
          slowFrames = 0;
          if (!downgrade1x && (settings.mode === 'clear' || settings.mode === 'anime')) {
            downgrade1x = true;
            onStatus('ready', MODE_LABEL[settings.mode] + ' · GPU 节能');
          } else {
            useFallbackCss = true;
            hideCanvas();
            applyCssFallback();
            onStatus('compat', '设备负载偏高，已切至轻量滤镜');
          }
        }
      } else {
        slowFrames = 0;
      }
      return true;
    }

    function scheduleNext() {
      cancelLoop();
      if (!active || comparing || settings.mode === 'original' || useFallbackCss || document.hidden || isPipActive()) return;
      if (!video || video.paused || video.ended || video.seeking) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        vfcId = video.requestVideoFrameCallback(function () {
          vfcId = null;
          drawOneFrame();
          scheduleNext();
        });
      } else {
        rafId = requestAnimationFrame(function () {
          rafId = null;
          drawOneFrame();
          scheduleNext();
        });
      }
    }

    function refresh() {
      cancelLoop();
      if (!active || settings.mode === 'original') {
        hideCanvas();
        clearCssFilter();
        onStatus('idle', '原画未开启');
        return;
      }
      if (comparing) {
        hideCanvas();
        clearCssFilter();
        onStatus('compare', '对比原画中…');
        return;
      }
      if (isPipActive()) {
        hideCanvas();
        clearCssFilter();
        onStatus('idle', '小窗模式暂用原画');
        return;
      }
      if (useFallbackCss) {
        applyCssFallback();
        onStatus('compat', MODE_LABEL[settings.mode] + '（兼容滤镜）');
        return;
      }
      onStatus('ready', MODE_LABEL[settings.mode] + ' · GPU 实时');
      drawOneFrame();
      scheduleNext();
    }

    function onSourceChange() {
      useFallbackCss = false;
      slowFrames = 0;
      hideCanvas();
      clearCssFilter();
      refresh();
    }

    if (video) {
      ['loadeddata', 'playing', 'play', 'seeked', 'resize'].forEach(function (ev) {
        video.addEventListener(ev, refresh);
      });
      video.addEventListener('pause', function () {
        cancelLoop();
        if (video.dataset && video.dataset.switching === '1') return;
        if (active && settings.mode !== 'original' && !comparing) drawOneFrame();
      });
      video.addEventListener('seeking', function () {
        cancelLoop();
        hideCanvas();
      });
      video.addEventListener('emptied', function () {
        cancelLoop();
        hideCanvas();
        clearCssFilter();
      });
      ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged'].forEach(function (ev) {
        video.addEventListener(ev, refresh);
      });
    }
    document.addEventListener('visibilitychange', refresh);

    return {
      getSettings: function () { return { mode: settings.mode, strength: settings.strength }; },
      setSettings: function (patch) {
        settings = saveSettings(Object.assign({}, settings, patch || {}));
        slowFrames = 0;
        if (settings.mode === 'original') downgrade1x = false;
        refresh();
        return { mode: settings.mode, strength: settings.strength };
      },
      setActive: function (flag) {
        active = !!flag;
        if (!active) {
          comparing = false;
          cancelLoop();
          hideCanvas();
          clearCssFilter();
          if (pipe) pipe.resetSize();
        } else {
          onSourceChange();
        }
      },
      setComparing: function (flag) {
        comparing = !!flag;
        refresh();
      },
      onNewVideo: onSourceChange,
      labelOf: function (m) { return MODE_LABEL[m] || '原画'; }
    };
  }

  root.HongguoEnhance = {
    MODES: ['original', 'cas', 'clear', 'anime'],
    MODE_LABEL: MODE_LABEL,
    normalizeSettings: normalizeSettings,
    sharpenKernel: sharpenKernel,
    createController: createController
  };
})(typeof window !== 'undefined' ? window : globalThis);
