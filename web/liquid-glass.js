/* ==========================================================================
   Official naughtyduk/liquidGL v3 Adapter (web/liquid-glass.js)
   基于 MIT 开源库 liquidGL v3.0.0（https://liquidgl.naughtyduk.com）
   - 渲染管线：WebGPU（iOS 26/27 Safari 原生）→ WebGL2 → WebGL1 → CSS 自动降级
   - 仅截取底栏容器 #tabBarDock（~390×104px，零跨域海报污染，3× Retina <10ms 完成）
   - 参数对齐官方 Menu Bar Demo（refraction / aberration / bevel / magnify / fluid interaction）
   - 静止态彻底隐藏并置宽 0px（0% GPU 开销）；按下 / 切页 / 拖动瞬间平滑浮现折射水滴
   ========================================================================== */
(function (global) {
  'use strict';

  var lens = null;
  var renderer = null;
  var initializing = false;
  var recaptureTimer = 0;
  var lastIsLight = null;
  var lastVisible = false;

  function isLightTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light';
  }

  function currentTint() {
    return isLightTheme() ? 'rgba(255, 255, 255, 0.06)' : 'rgba(255, 255, 255, 0.08)';
  }

  function setCanvasOpacity(alpha) {
    if (!lens || !renderer) return;
    var a = Math.max(0, Math.min(1, alpha || 0));
    var str = a <= 0.002 ? '0' : a.toFixed(3);
    if (renderer.canvas) renderer.canvas.style.opacity = str;
    if (lens._shadowEl) lens._shadowEl.style.opacity = str;
    if (lens.el) lens.el.style.opacity = str;
  }

  function ensureInit() {
    if (lens || initializing) return !!lens;
    if (typeof global.liquidGL !== 'function') return false;
    var dock = document.getElementById('tabBarDock');
    var bar = document.getElementById('tabbar');
    var dropEl = document.getElementById('tabDroplet');
    if (!dock || !bar || !dropEl) return false;
    // 桌面端（>680px）底栏隐藏，不初始化
    if (bar.offsetWidth < 60 || bar.offsetHeight < 32) return false;

    initializing = true;
    try {
      // 初始化时先给一个临时尺寸让 liquidGL 完成建链与首次快照，随后立即隐身待机
      dropEl.style.left = '5px';
      dropEl.style.top = '4px';
      dropEl.style.width = '72px';
      dropEl.style.height = '54px';
      dropEl.style.opacity = '0';

      lastIsLight = isLightTheme();
      lens = global.liquidGL({
        target: '#tabDroplet',
        // 直接截取 #tabbar（零上下透明留白 -> 彻底消除边缘采样到透明像素产生的青色色散条）
        snapshot: '#tabbar',
        resolution: 3,
        zIndex: 5,
        refraction: 0.048,
        aberration: 0.48,
        bevelDepth: 0.068,
        bevelWidth: 0.24,
        frost: 0,
        shadow: true,
        specular: true,
        reveal: 'none',
        tilt: false,
        draggable: false,
        interaction: 'fluid',
        interactionStrength: 0.55,
        interactionRadius: 3,
        interactionViscosity: 0.25,
        magnify: 1.12,
        tint: currentTint(),
        on: {
          init: function (inst) {
            lens = inst || lens;
            renderer = (lens && lens.renderer) || global.__liquidGLRenderer__ || null;
            if (!lastVisible) {
              setCanvasOpacity(0);
              dropEl.style.width = '0px';
            }
          }
        }
      });

      if (Array.isArray(lens)) lens = lens[0] || null;
      renderer = (lens && lens.renderer) || global.__liquidGLRenderer__ || null;

      // 注册 5 个 tab 为动态节点，切色/改名后同步刷新折射纹理
      var tabs = bar.querySelectorAll('.tabbtn');
      if (tabs.length && typeof global.liquidGL.registerDynamic === 'function') {
        try { global.liquidGL.registerDynamic(tabs); } catch (e) {}
      }

      if (!lastVisible) {
        setCanvasOpacity(0);
        dropEl.style.width = '0px';
      }
      document.documentElement.classList.add('lg-lgl-ok');
    } catch (e) {
      lens = null;
      renderer = null;
    } finally {
      initializing = false;
    }
    return !!lens;
  }

  function scheduleRecapture(delayMs) {
    clearTimeout(recaptureTimer);
    recaptureTimer = setTimeout(function () {
      recaptureTimer = 0;
      if (!lens && !ensureInit()) return;
      var lightNow = isLightTheme();
      if (lens && lightNow !== lastIsLight) {
        lastIsLight = lightNow;
        try { if (typeof lens.setTint === 'function') lens.setTint(currentTint()); } catch (e) {}
      }
      if (renderer && typeof renderer.captureSnapshot === 'function') {
        try { renderer.captureSnapshot(); } catch (e) {}
      }
    }, delayMs != null ? delayMs : 60);
  }

  // 每帧由 app.js 阻尼弹簧物理直接驱动 #tabDroplet 的几何位置与显隐
  function updateLens(opts) {
    var dropEl = document.getElementById('tabDroplet');
    if (!dropEl) return false;
    var alpha = opts && opts.alpha != null ? opts.alpha : 0;

    if (alpha <= 0.002) {
      lastVisible = false;
      setCanvasOpacity(0);
      if (dropEl.style.width !== '0px') {
        dropEl.style.width = '0px';
        dropEl.style.height = '0px';
      }
      return !!lens;
    }

    lastVisible = true;
    if (!lens) ensureInit();

    var w = Math.max(24, opts.w || 72);
    var h = Math.max(24, opts.h || 52);
    var left = (opts.cx || 0) - w * 0.5;
    var top = (opts.cy || 0) - h * 0.5;

    dropEl.style.left = left.toFixed(2) + 'px';
    dropEl.style.top = top.toFixed(2) + 'px';
    dropEl.style.width = w.toFixed(2) + 'px';
    dropEl.style.height = h.toFixed(2) + 'px';

    if (lens && renderer) {
      setCanvasOpacity(alpha);
      return true;
    }
    return false;
  }

  function init() {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        ensureInit();
      });
    });
    window.addEventListener('resize', function () {
      var bar = document.getElementById('tabbar');
      if (bar && bar.offsetWidth >= 60) {
        if (!lens) ensureInit();
        else scheduleRecapture(140);
      }
    });
    window.addEventListener('orientationchange', function () {
      scheduleRecapture(220);
    });
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(function () {
        scheduleRecapture(90);
      }).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme']
      });
    }
  }

  global.LiquidGlass = {
    isActive: function () { return !!(lens && renderer); },
    init: init,
    refresh: function () { scheduleRecapture(40); },
    markDirty: function () { scheduleRecapture(24); },
    updateLens: updateLens
  };
})(window);
