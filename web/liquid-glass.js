/* ==========================================================================
   Liquid Glass for Web — Vanilla JS Port of @zakisheriff/liquid-glass v4.0.3
   Based on https://github.com/zakisheriff/Liquid-Glass (MIT License)
   https://liquidglass.theatom.lk/

   Architecture:
   - Analytical closed-form damped harmonic springs (SPRINGS / createJelly / rubberband)
   - Convex squircle Snell's-law optical bevel baker + baked diagonal specular rim PNG
   - Warm/cool optical chromatic fringe SVG displacement filter
   - Chromium: live backdrop refraction (paused during scroll via quality governor)
   - Safari 26+ / Firefox / Chromium lens: magnified live DOM mirror clone with
     true capsule hole-cutting (--lg-content-hide) & objectBoundingBox rim refraction
   - Older WebKit (iOS <= 18): automatic tear guard keeping crisp unbent live lens
   - Native iOS 18+ Taptic Engine haptic tick via hidden <input type="checkbox" switch>
   ========================================================================== */
(function (global) {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';

  /* ------------------------------------------------------------------------
     1. Utilities & Analytical Closed-Form Damped Harmonic Springs
     ------------------------------------------------------------------------ */
  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function rubberband(offset, dimension, constant) {
    var c = constant == null ? 0.55 : constant;
    var sign = offset < 0 ? -1 : (offset > 0 ? 1 : 0);
    var x = Math.abs(offset);
    return sign * (1 - 1 / ((x * c) / Math.max(1e-4, dimension) + 1)) * dimension;
  }

  function prefersReducedMotion() {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function springFrom(response, dampingFraction) {
    var w = (2 * Math.PI) / response;
    return { stiffness: w * w, damping: 2 * dampingFraction * w };
  }

  var SPRINGS = {
    press: springFrom(0.22, 0.86),
    release: springFrom(0.42, 0.5),
    drag: springFrom(0.12, 0.92),
    snap: springFrom(0.36, 0.72),
    lift: springFrom(0.26, 0.78),
    settle: springFrom(0.45, 0.46),
    fade: springFrom(0.3, 1),
    jelly: springFrom(0.3, 0.3),
  };
  var FOLLOW = springFrom(0.2, 0.82);
  var WOBBLE = springFrom(0.3, 0.24);
  var WOBBLE_REACH = 0.17;

  var activeSprings = new Set();
  var springFrame = 0;
  var springLast = 0;

  function stepSpring(s, dt) {
    var x = s.value - s.target;
    var v = s.velocity;
    var half = s.c / 2;
    var disc = half * half - s.k;

    if (Math.abs(disc) < 1e-6) {
      var decay = Math.exp(-half * dt);
      var b = v + half * x;
      s.value = s.target + decay * (x + b * dt);
      s.velocity = decay * (v - half * b * dt);
    } else if (disc > 0) {
      var root = Math.sqrt(disc);
      var r1 = -half + root;
      var r2 = -half - root;
      var a = (v - r2 * x) / (r1 - r2);
      var b2 = x - a;
      var e1 = Math.exp(r1 * dt);
      var e2 = Math.exp(r2 * dt);
      s.value = s.target + a * e1 + b2 * e2;
      s.velocity = a * r1 * e1 + b2 * r2 * e2;
    } else {
      var w = Math.sqrt(-disc);
      var decay2 = Math.exp(-half * dt);
      var cos = Math.cos(w * dt);
      var sin = Math.sin(w * dt);
      s.value = s.target + decay2 * (x * cos + ((v + half * x) / w) * sin);
      s.velocity = decay2 * (v * cos - ((half * v + s.k * x) / w) * sin);
    }
  }

  function springLoop(time) {
    springFrame = 0;
    var dt = Math.min(0.064, Math.max(0, (time - springLast) / 1000));
    springLast = time;
    var list = Array.from(activeSprings);
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      stepSpring(s, dt);
      if (Math.abs(s.value - s.target) < 1e-4 && Math.abs(s.velocity) < 1e-3) {
        s.value = s.target;
        s.velocity = 0;
        activeSprings.delete(s);
      }
      s.onUpdate(s.value, s.velocity);
    }
    if (activeSprings.size && !springFrame) {
      springFrame = requestAnimationFrame(springLoop);
    }
  }

  function wakeSprings() {
    if (springFrame) return;
    springLast = performance.now();
    springFrame = requestAnimationFrame(springLoop);
  }

  function createSpring(initial, config, onUpdate) {
    var s = {
      value: initial,
      target: initial,
      velocity: 0,
      k: config.stiffness,
      c: config.damping,
      onUpdate: onUpdate,
    };
    return {
      get value() { return s.value; },
      get velocity() { return s.velocity; },
      get target() { return s.target; },
      set: function (target, instant) {
        s.target = target;
        if (instant || prefersReducedMotion() || (typeof document !== 'undefined' && document.hidden)) {
          s.value = target;
          s.velocity = 0;
          activeSprings.delete(s);
          onUpdate(s.value, 0);
          return;
        }
        activeSprings.add(s);
        wakeSprings();
      },
      tune: function (next) {
        s.k = next.stiffness;
        s.c = next.damping;
      },
      impulse: function (velocity) {
        s.velocity += velocity;
        activeSprings.add(s);
        wakeSprings();
      },
      stop: function () {
        activeSprings.delete(s);
      },
    };
  }

  function createJelly(onUpdate, max, speed) {
    var spring = createSpring(0, SPRINGS.jelly, function (value) { onUpdate(value); });
    return {
      feed: function (velocity, reach) {
        var r = reach == null ? max : reach;
        spring.set(r * Math.tanh(Math.abs(velocity) / speed));
      },
      tune: function (next) { spring.tune(next); },
      stop: function () { spring.stop(); },
    };
  }

  /* ------------------------------------------------------------------------
     2. Haptics (Android Vibrate + iOS 18+ Safari Native Switch Taptic Tick)
     ------------------------------------------------------------------------ */
  var hapticLabel = null;
  function isIOS() {
    if (typeof navigator === 'undefined') return false;
    return /iP(hone|ad|od)/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function haptic() {
    if (typeof window === 'undefined' || typeof matchMedia !== 'function') return;
    if (!matchMedia('(pointer: coarse)').matches) return;
    try {
      if (typeof navigator.vibrate === 'function' && !isIOS()) {
        navigator.vibrate(8);
        return;
      }
      if (!isIOS()) return;
      if (!hapticLabel || !hapticLabel.isConnected) {
        hapticLabel = document.createElement('label');
        hapticLabel.setAttribute('aria-hidden', 'true');
        hapticLabel.style.cssText = 'position:fixed;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;left:-9px;top:-9px';
        var input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('switch', '');
        input.tabIndex = -1;
        hapticLabel.appendChild(input);
        document.body.appendChild(hapticLabel);
      }
      hapticLabel.click();
    } catch (e) {}
  }

  /* ------------------------------------------------------------------------
     3. Text Selection Guard During Press / Drag
     ------------------------------------------------------------------------ */
  function guardSelection(el) {
    var held = false;
    function block(event) {
      if (held) event.preventDefault();
    }
    function clear() {
      var sel = window.getSelection ? window.getSelection() : null;
      if (sel && !sel.isCollapsed) sel.removeAllRanges();
    }
    function down() { held = true; clear(); }
    function up() { if (!held) return; held = false; clear(); }
    el.addEventListener('pointerdown', down, true);
    document.addEventListener('selectstart', block, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    return function () {
      el.removeEventListener('pointerdown', down, true);
      document.removeEventListener('selectstart', block, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
    };
  }

  /* ------------------------------------------------------------------------
     4. Refraction Quality Governor (Pause During Scroll + Frame Probe)
     ------------------------------------------------------------------------ */
  var qualStarted = false;
  var qualPinned = 'auto';
  var qualProbing = false;
  var offscreenIO = null;

  function applyQuality(level) {
    var root = document.documentElement;
    if (root.getAttribute('data-lg-quality') !== level) {
      root.setAttribute('data-lg-quality', level);
    }
  }

  function guessQuality() {
    if (typeof navigator === 'undefined') return 'high';
    if (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4) return 'low';
    if (typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4) return 'low';
    return 'high';
  }

  function probeQuality() {
    var root = document.documentElement;
    if (qualProbing || qualPinned !== 'auto' || root.getAttribute('data-lg-quality') === 'low') return;
    qualProbing = true;
    var gaps = [];
    var last = 0;
    var end = performance.now() + 2000;
    function step(now) {
      if (last) gaps.push(now - last);
      last = now;
      if (now < end && gaps.length < 120) {
        requestAnimationFrame(step);
        return;
      }
      qualProbing = false;
      if (gaps.length < 20 || qualPinned !== 'auto') return;
      var slowCount = 0;
      for (var i = 0; i < gaps.length; i++) if (gaps[i] > 26) slowCount++;
      if (slowCount / gaps.length > 0.2) applyQuality('low');
    }
    requestAnimationFrame(step);
  }

  function startQuality() {
    if (qualStarted || typeof window === 'undefined') return;
    qualStarted = true;
    applyQuality(qualPinned === 'auto' ? guessQuality() : qualPinned);
    var timer = 0;
    var probes = 0;
    function settle() {
      timer = 0;
      document.documentElement.removeAttribute('data-lg-scrolling');
    }
    function onScroll() {
      if (!timer) {
        document.documentElement.setAttribute('data-lg-scrolling', '');
        if (probes < 2) { probes++; probeQuality(); }
      } else {
        clearTimeout(timer);
      }
      timer = window.setTimeout(settle, 140);
    }
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    if (typeof IntersectionObserver === 'function') {
      offscreenIO = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          var target = entries[i].target;
          if (entries[i].isIntersecting) target.removeAttribute('data-lg-offscreen');
          else target.setAttribute('data-lg-offscreen', '');
        }
      }, { rootMargin: '25% 0px' });
    }
  }

  function governRefraction(element) {
    startQuality();
    if (offscreenIO) offscreenIO.observe(element);
    return function () {
      if (offscreenIO) offscreenIO.unobserve(element);
      element.removeAttribute('data-lg-offscreen');
    };
  }

  /* ------------------------------------------------------------------------
     5. Live DOM Mirror Layer (Safari / Firefox / Unified Lifted Lens Copy)
     ------------------------------------------------------------------------ */
  var SELF_ATTR = 'data-lg-mirror-self';
  var BACKGROUND_PROPS = ['background-color', 'background-image', 'background-size', 'background-position', 'background-repeat', 'border-radius'];
  var PLACEMENT_PROPS = {
    position: 1, left: 1, top: 1, margin: 1, 'margin-top': 1, 'margin-right': 1,
    'margin-bottom': 1, 'margin-left': 1, width: 1, height: 1, 'max-width': 1,
    'max-height': 1, 'min-width': 1, 'min-height': 1, scale: 1, translate: 1,
    'transform-origin': 1, transform: 1
  };

  function cloneSource(source) {
    var root = source.cloneNode(true);
    var originals = [source].concat(Array.prototype.slice.call(source.querySelectorAll('*')));
    var copies = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')));
    var pairs = [];
    for (var i = 0; i < originals.length; i++) {
      var orig = originals[i];
      var copy = copies[i];
      if (!copy) continue;
      if (copy.removeAttribute) {
        copy.removeAttribute('id');
        copy.removeAttribute('tabindex');
      }
      if (copy.tagName === 'IMG') copy.loading = 'eager';
      var cls = typeof orig.className === 'string' ? orig.className : (orig.getAttribute ? (orig.getAttribute('class') || '') : '');
      pairs.push({
        original: orig,
        copy: copy,
        css: orig.style ? orig.style.cssText : '',
        cls: cls
      });
    }
    var toRemove = root.querySelectorAll('[' + SELF_ATTR + '], .lg-mirror, [data-lg-mirror-skip], input, textarea, select');
    for (var j = 0; j < toRemove.length; j++) toRemove[j].remove();
    root.removeAttribute('data-mirror');
    root.setAttribute('data-lg-copy', '');
    root.setAttribute('inert', '');
    root.setAttribute('aria-hidden', 'true');
    return { root: root, pairs: pairs };
  }

  function colorAlpha(color) {
    var m = color && color.match(/rgba?\(([^)]+)\)/);
    if (!m) return color === 'transparent' ? 0 : 1;
    var parts = m[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length > 3 ? parseFloat(parts[3]) : 1;
  }

  function backdropChain(glass, source) {
    var chain = [];
    if (glass.hasAttribute('data-lg-mirror-bare')) return chain;
    for (var node = glass.parentElement; node; node = node.parentElement) {
      if (node === source || source.contains(node)) continue;
      var cs = getComputedStyle(node);
      var hasImg = cs.backgroundImage !== 'none';
      var a = colorAlpha(cs.backgroundColor);
      if (hasImg || a > 0) chain.unshift(node);
      if (hasImg || a >= 1 || node.classList.contains('lg-glass')) break;
    }
    return chain;
  }

  function stateOf(el) {
    var out = [];
    for (var i = 0; i < el.attributes.length; i++) {
      var name = el.attributes[i].name;
      if (name.indexOf('data-') === 0 && name !== 'data-mirror' && name.indexOf('data-lg-mirror') !== 0) {
        out.push(name);
      }
    }
    out.sort();
    return out.join(' ');
  }

  function attrPaints(name) {
    return !!name && name !== 'style' && name !== 'class' && name !== 'tabindex' &&
      name.indexOf('data-') !== 0 && name.indexOf('aria-') !== 0;
  }

  function syncStyle(original, copy, isRoot) {
    if (!original.style || !copy.style) return;
    var copyNames = [];
    for (var i = 0; i < copy.style.length; i++) copyNames.push(copy.style[i]);
    for (var j = 0; j < copyNames.length; j++) {
      var cname = copyNames[j];
      if (isRoot && PLACEMENT_PROPS[cname]) continue;
      if (!original.style.getPropertyValue(cname)) copy.style.removeProperty(cname);
    }
    for (var k = 0; k < original.style.length; k++) {
      var oname = original.style[k];
      if (isRoot && PLACEMENT_PROPS[oname]) continue;
      var val = original.style.getPropertyValue(oname);
      var prio = original.style.getPropertyPriority(oname);
      if (copy.style.getPropertyValue(oname) !== val || copy.style.getPropertyPriority(oname) !== prio) {
        copy.style.setProperty(oname, val, prio);
      }
    }
  }

  function mirrorBackdrop(glass, source, getPadding, getZoom, isActiveFn) {
    var activeFn = isActiveFn || function () { return true; };
    var layer = document.createElement('div');
    layer.className = 'lg-mirror';
    layer.setAttribute('aria-hidden', 'true');
    glass.setAttribute(SELF_ATTR, '');
    glass.insertBefore(layer, glass.firstChild);

    var viewport = document.createElement('div');
    viewport.className = 'lg-mirror__viewport';
    layer.appendChild(viewport);

    var zoomer = document.createElement('div');
    zoomer.className = 'lg-mirror__zoom';
    viewport.appendChild(zoomer);

    var copy = cloneSource(source);
    var under = [];

    function buildUnder() {
      for (var i = 0; i < under.length; i++) under[i].copy.remove();
      var chain = backdropChain(glass, source);
      under = chain.map(function (orig) {
        var div = document.createElement('div');
        var cs = getComputedStyle(orig);
        for (var p = 0; p < BACKGROUND_PROPS.length; p++) {
          div.style.setProperty(BACKGROUND_PROPS[p], cs.getPropertyValue(BACKGROUND_PROPS[p]));
        }
        div.style.position = 'absolute';
        div.style.left = '0px';
        div.style.top = '0px';
        div.style.transformOrigin = '0 0';
        return { original: orig, copy: div, placed: '' };
      });
      for (var u = under.length - 1; u >= 0; u--) {
        zoomer.insertBefore(under[u].copy, zoomer.firstChild);
      }
    }

    zoomer.appendChild(copy.root);
    buildUnder();

    var stopped = false;
    var frame = 0;
    var visible = true;
    var placed = '';
    var shown = true;
    var pad = 0;
    var copyFlags = '';
    var zoomed = '';

    function placeBox(from, g, sgx, sgy) {
      var sw = from.offsetWidth;
      var sh = from.offsetHeight;
      if (!sw || !sh) return null;
      var s = from.getBoundingClientRect();
      var kx = s.width / sw / sgx;
      var ky = s.height / sh / sgy;
      var px = (s.left - g.left) / sgx + pad;
      var py = (s.top - g.top) / sgy + pad;
      return {
        sw: sw,
        sh: sh,
        key: sw + '|' + sh + '|' + px.toFixed(2) + '|' + py.toFixed(2) + '|' + kx.toFixed(4) + '|' + ky.toFixed(4),
        transform: 'translate(' + px + 'px, ' + py + 'px) scale(' + kx + ', ' + ky + ')'
      };
    }

    function align() {
      var nextPad = getPadding();
      if (nextPad !== pad) {
        pad = nextPad;
        viewport.style.inset = (-pad) + 'px';
        for (var i = 0; i < under.length; i++) under[i].placed = '';
        placed = '';
      }
      var gw = glass.offsetWidth;
      var gh = glass.offsetHeight;
      if (!gw || !gh) return;
      var g = glass.getBoundingClientRect();
      if (!g.width || !g.height) return;
      var sgx = g.width / gw;
      var sgy = g.height / gh;
      for (var u = 0; u < under.length; u++) {
        var uat = placeBox(under[u].original, g, sgx, sgy);
        if (!uat || uat.key === under[u].placed) continue;
        under[u].placed = uat.key;
        under[u].copy.style.width = uat.sw + 'px';
        under[u].copy.style.height = uat.sh + 'px';
        under[u].copy.style.transform = uat.transform;
      }
      var at = placeBox(source, g, sgx, sgy);
      if (!at || at.key === placed) return;
      placed = at.key;
      var root = copy.root;
      root.style.position = 'absolute';
      root.style.left = '0px';
      root.style.top = '0px';
      root.style.margin = '0px';
      root.style.width = at.sw + 'px';
      root.style.height = at.sh + 'px';
      root.style.maxWidth = 'none';
      root.style.maxHeight = 'none';
      root.style.minWidth = '0px';
      root.style.minHeight = '0px';
      root.style.scale = 'none';
      root.style.translate = 'none';
      root.style.transformOrigin = '0 0';
      root.style.transform = at.transform;
    }

    function sync() {
      for (var i = 0; i < copy.pairs.length; i++) {
        var pair = copy.pairs[i];
        var orig = pair.original;
        var css = orig.style ? orig.style.cssText : '';
        var cls = typeof orig.className === 'string' ? orig.className : (orig.getAttribute ? (orig.getAttribute('class') || '') : '');
        if (css !== pair.css) {
          pair.css = css;
          syncStyle(orig, pair.copy, pair.copy === copy.root);
        }
        if (cls !== pair.cls) {
          pair.cls = cls;
          if (typeof pair.copy.className === 'string') pair.copy.className = cls;
          else if (pair.copy.setAttribute) pair.copy.setAttribute('class', cls);
        }
      }
      var flags = stateOf(source);
      if (flags !== copyFlags) {
        var nowMap = {};
        var nowList = flags ? flags.split(' ') : [];
        for (var a = 0; a < nowList.length; a++) nowMap[nowList[a]] = 1;
        var oldList = copyFlags ? copyFlags.split(' ') : [];
        for (var b = 0; b < oldList.length; b++) {
          if (oldList[b] && !nowMap[oldList[b]]) copy.root.removeAttribute(oldList[b]);
        }
        for (var c = 0; c < nowList.length; c++) {
          if (nowList[c]) copy.root.setAttribute(nowList[c], source.getAttribute(nowList[c]) || '');
        }
        copyFlags = flags;
      }
    }

    function applyZoom() {
      var z = getZoom();
      var value = Array.isArray(z) ? ('scale(' + z[0] + ', ' + z[1] + ')') : ('scale(' + z + ')');
      if (value !== zoomed) zoomer.style.transform = zoomed = value;
    }

    function tick() {
      frame = 0;
      if (stopped) return;
      var on = visible && !document.hidden && activeFn();
      if (on !== shown) {
        shown = on;
        layer.style.visibility = on ? '' : 'hidden';
      }
      if (!on) return;
      applyZoom();
      sync();
      align();
      frame = requestAnimationFrame(tick);
    }

    function wake() {
      if (!frame && !stopped) frame = requestAnimationFrame(tick);
    }
    wake();

    var pending = 0;
    function recopy() {
      pending = 0;
      if (stopped) return;
      var next = cloneSource(source);
      if (copy.root.parentNode) copy.root.parentNode.replaceChild(next.root, copy.root);
      copy = next;
      copyFlags = '';
      placed = '';
      buildUnder();
      align();
    }

    var mutations = new MutationObserver(function (records) {
      var allInternal = true;
      for (var i = 0; i < records.length; i++) {
        var t = records[i].target;
        if (!layer.contains(t) && t !== layer && t !== glass) { allInternal = false; break; }
      }
      if (allInternal) return;
      wake();
      var structural = false;
      for (var j = 0; j < records.length; j++) {
        var r = records[j];
        if (!layer.contains(r.target) && (r.type !== 'attributes' || attrPaints(r.attributeName))) {
          structural = true;
          break;
        }
      }
      if (structural && !pending) {
        pending = requestAnimationFrame(recopy);
      } else if (!structural && !stopped && visible && !document.hidden && activeFn()) {
        applyZoom();
        sync();
        align();
      }
    });
    mutations.observe(source, { childList: true, characterData: true, attributes: true, subtree: true });

    var io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(function (entries) {
          visible = entries.some(function (e) { return e.isIntersecting; });
          wake();
        })
      : null;
    if (io) io.observe(glass);
    document.addEventListener('visibilitychange', wake);

    return {
      wake: wake,
      recopy: function () { if (!pending) pending = requestAnimationFrame(recopy); },
      destroy: function () {
        stopped = true;
        cancelAnimationFrame(frame);
        cancelAnimationFrame(pending);
        mutations.disconnect();
        if (io) io.disconnect();
        document.removeEventListener('visibilitychange', wake);
        layer.remove();
        glass.removeAttribute(SELF_ATTR);
      }
    };
  }

  /* ------------------------------------------------------------------------
     6. Snell's-Law Optical Refraction Baker & Chromatic Fringe SVG Filter
     ------------------------------------------------------------------------ */
  var bakeCache = new Map();
  var svgDefs = null;
  var filterCounter = 0;

  function svgEl(name, attrs) {
    var node = document.createElementNS(SVG_NS, name);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) {
        node.setAttribute(k, String(attrs[k]));
      }
    }
    return node;
  }

  function defsContainer() {
    if (svgDefs && svgDefs.isConnected) return svgDefs;
    var root = svgEl('svg', { width: 0, height: 0, 'aria-hidden': 'true', 'data-liquid-glass-defs': '' });
    root.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    svgDefs = svgEl('defs', {});
    root.appendChild(svgDefs);
    document.body.appendChild(root);
    return svgDefs;
  }

  function canRefractBackdrop() {
    if (typeof navigator === 'undefined') return false;
    var ua = navigator.userAgent;
    return /Chrom(e|ium)\/|Edg\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
  }

  function filtersTearWhileMoving() {
    if (typeof navigator === 'undefined' || typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false;
    var ua = navigator.userAgent;
    var webkit = /AppleWebKit\//.test(ua) && !/Chrom(e|ium)\/|Edg\//.test(ua);
    return webkit && !CSS.supports('anchor-name', '--lg');
  }

  function encodeCanvas(canvas) {
    return new Promise(function (done) {
      if (typeof canvas.toBlob !== 'function' || typeof FileReader !== 'function') {
        done(canvas.toDataURL());
        return;
      }
      canvas.toBlob(function (blob) {
        if (!blob) { done(canvas.toDataURL()); return; }
        var reader = new FileReader();
        reader.onload = function () { done(reader.result); };
        reader.onerror = function () { done(canvas.toDataURL()); };
        reader.readAsDataURL(blob);
      });
    });
  }

  function bevelProfile(bezel, thickness, ior) {
    var N = 256;
    var out = new Float32Array(N);
    for (var i = 0; i < N; i++) {
      var t = Math.max(0.002, i / (N - 1));
      var q = 1 - t;
      var q4 = q * q * q * q;
      var base = 1 - q4;
      var height = Math.pow(base, 0.25);
      var slope = (q * q * q) / Math.max(1e-4, Math.pow(base, 0.75));
      var incident = Math.atan(slope);
      var refracted = Math.asin(Math.sin(incident) / ior);
      out[i] = Math.tan(incident - refracted) * thickness * (0.35 + 0.65 * height);
    }
    return function (distance) {
      if (distance < 0 || distance >= bezel) return 0;
      var f = (distance / bezel) * (N - 1);
      var idx = Math.floor(f);
      var a = out[idx];
      var b = out[Math.min(idx + 1, N - 1)];
      return a + (b - a) * (f - idx);
    };
  }

  function fillPixels(image, r, g, b, a) {
    var word = new Uint32Array(new Uint8ClampedArray([r, g, b, a]).buffer)[0];
    new Uint32Array(image.data.buffer, image.data.byteOffset, image.data.length / 4).fill(word);
  }

  function assembleFilter(W, H, box, magnify, reach, scale, shape, simple, fringe, map, zoomMap, rim, mask, smooth) {
    var id = 'lg-refract-' + (++filterCounter);
    var area = box ? { x: 0, y: 0, width: 1, height: 1 } : { x: 0, y: 0, width: W, height: H };
    var filterAttrs = box
      ? { id: id, filterUnits: 'objectBoundingBox', primitiveUnits: 'objectBoundingBox', x: 0, y: 0, width: 1, height: 1, 'color-interpolation-filters': 'sRGB' }
      : { id: id, x: -0.25, y: -0.25, width: 1.5, height: 1.5, 'color-interpolation-filters': 'sRGB' };
    var filter = svgEl('filter', filterAttrs);
    filter.appendChild(svgEl('feImage', Object.assign({ href: map, preserveAspectRatio: 'none', result: 'field' }, area)));

    var source = 'SourceGraphic';
    if (zoomMap) {
      filter.appendChild(svgEl('feImage', Object.assign({ href: zoomMap, preserveAspectRatio: 'none', result: 'zoom' }, area)));
      filter.appendChild(svgEl('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'zoom',
        scale: box ? magnify : 2 * reach * magnify,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'magnified',
      }));
      source = 'magnified';
    }

    if (shape.dispersion > 0 && !simple && fringe) {
      var spread = (shape.stretch > 0 ? 0.12 : 0.3) * shape.dispersion;
      var rays = [['r', 1 + spread], ['g', 1], ['b', 1 - spread]];
      for (var i = 0; i < rays.length; i++) {
        filter.appendChild(svgEl('feDisplacementMap', {
          in: source,
          in2: 'field',
          scale: scale * rays[i][1],
          xChannelSelector: 'R',
          yChannelSelector: 'G',
          result: rays[i][0] + '-ray',
        }));
      }
      filter.appendChild(svgEl('feComposite', { in: 'r-ray', in2: 'g-ray', operator: 'out', result: 'r-edge' }));
      filter.appendChild(svgEl('feColorMatrix', { in: 'r-edge', type: 'matrix', values: '0.2 0 0 0 0.62  0 0.2 0 0 0.16  0 0 0.2 0 0.8  0 0 0 1 0', result: 'warm' }));
      filter.appendChild(svgEl('feComposite', { in: 'b-ray', in2: 'g-ray', operator: 'out', result: 'b-edge' }));
      filter.appendChild(svgEl('feColorMatrix', { in: 'b-edge', type: 'matrix', values: '0.2 0 0 0 0.1  0 0.2 0 0 0.78  0 0 0.2 0 0.62  0 0 0 1 0', result: 'cool' }));
      var merge = svgEl('feMerge', { result: 'bent' });
      merge.appendChild(svgEl('feMergeNode', { in: 'warm' }));
      merge.appendChild(svgEl('feMergeNode', { in: 'cool' }));
      merge.appendChild(svgEl('feMergeNode', { in: 'g-ray' }));
      filter.appendChild(merge);
    } else if (shape.dispersion > 0 && !simple) {
      var spread2 = 0.16 * shape.dispersion;
      var channels = [
        ['r', 1 + spread2, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0'],
        ['g', 1, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0'],
        ['b', 1 - spread2, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0'],
      ];
      for (var c = 0; c < channels.length; c++) {
        filter.appendChild(svgEl('feDisplacementMap', {
          in: source,
          in2: 'field',
          scale: scale * channels[c][1],
          xChannelSelector: 'R',
          yChannelSelector: 'G',
          result: channels[c][0] + '-ray',
        }));
        filter.appendChild(svgEl('feColorMatrix', {
          in: channels[c][0] + '-ray',
          type: 'matrix',
          values: channels[c][2],
          result: channels[c][0],
        }));
      }
      filter.appendChild(svgEl('feComposite', { in: 'r', in2: 'g', operator: 'arithmetic', k2: 1, k3: 1, result: 'rg' }));
      filter.appendChild(svgEl('feComposite', { in: 'rg', in2: 'b', operator: 'arithmetic', k2: 1, k3: 1, result: 'bent' }));
    } else {
      filter.appendChild(svgEl('feDisplacementMap', {
        in: source,
        in2: 'field',
        scale: scale,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'bent',
      }));
    }

    var out = 'bent';
    var soften = shape.stretch > 0 ? 1.1 : 0.65;
    if (smooth) {
      filter.appendChild(svgEl('feGaussianBlur', { in: 'bent', stdDeviation: box ? ((soften / W) + ' ' + (soften / H)) : soften, result: 'bent-soft' }));
      filter.appendChild(svgEl('feImage', Object.assign({ href: smooth, preserveAspectRatio: 'none', result: 'rim-zone' }, area)));
      filter.appendChild(svgEl('feComposite', { in: 'bent-soft', in2: 'rim-zone', operator: 'in', result: 'rim-soft' }));
      filter.appendChild(svgEl('feComposite', { in: 'bent', in2: 'rim-zone', operator: 'out', result: 'core' }));
      filter.appendChild(svgEl('feComposite', { in: 'rim-soft', in2: 'core', operator: 'arithmetic', k2: 1, k3: 1, result: 'smoothed' }));
      out = 'smoothed';
    }
    filter.appendChild(svgEl('feImage', Object.assign({ href: mask, preserveAspectRatio: 'none', result: 'shape' }, area)));
    filter.appendChild(svgEl('feComposite', { in: out, in2: 'shape', operator: 'in' }));

    defsContainer().appendChild(filter);
    return { filter: 'url(#' + id + ')', rim: 'url("' + rim + '")', inner: 'url("' + mask + '")' };
  }

  function bakeGlass(width, height, radius, shape, pad, simple, fringe, box) {
    var W = width + pad * 2;
    var H = height + pad * 2;
    var density = Math.min(typeof devicePixelRatio === 'number' ? devicePixelRatio : 1, 2);
    while (W * H * density * density > 1000000 && density > 0.35) density *= 0.85;
    var cw = Math.max(1, Math.ceil(W * density));
    var ch = Math.max(1, Math.ceil(H * density));

    var isLens = shape.kind === 'lens';
    var shift = bevelProfile(shape.bezel, shape.thickness, shape.ior);
    var magnify = isLens ? (1 - 1 / Math.max(0.5, shape.zoom)) : 0;
    var direction = isLens ? 1 : -1;

    var dx = new Float32Array(cw * ch);
    var dy = new Float32Array(cw * ch);
    var rimA = new Float32Array(cw * ch);
    var rimHue = new Float32Array(isLens && shape.dispersion > 0 ? cw * ch : 0);
    var inside = new Float32Array(cw * ch);
    var zone = new Float32Array(isLens && !simple ? cw * ch : 0);
    var outer = new Int32Array(cw * ch);
    var edges = 0;
    var max = 0.0001;
    var maxX = 0.0001;
    var maxY = 0.0001;

    var hw = width / 2;
    var hh = height / 2;
    var px1 = 1 / density;
    var edge = hh - shape.inset;
    function band(py) {
      if (!shape.inset) return 1;
      var t = clamp((Math.abs(py) - (edge - 2)) / 3, 0, 1);
      return 1 - t * t * (3 - 2 * t);
    }

    var flat = (simple && magnify) ? Infinity : Math.max(shape.bezel * 1.7, 5);

    for (var y = 0; y < ch; y++) {
      for (var x = 0; x < cw; x++) {
        var px = ((x + 0.5) * W) / cw - W / 2;
        var py = ((y + 0.5) * H) / ch - H / 2;
        var qx = Math.abs(px) - (hw - radius);
        var qy = Math.abs(py) - (hh - radius);
        var ox = Math.max(qx, 0);
        var oy = Math.max(qy, 0);
        var len = Math.hypot(ox, oy);
        var d = radius - (len + Math.min(Math.max(qx, qy), 0));
        var idx = y * cw + x;
        if (d > flat) {
          inside[idx] = 1;
          continue;
        }
        outer[edges++] = idx;

        var nx, ny;
        if (len > 0) {
          nx = (ox / len) * (px < 0 ? -1 : 1);
          ny = (oy / len) * (py < 0 ? -1 : 1);
        } else if (qx > qy) {
          nx = px < 0 ? -1 : 1;
          ny = 0;
        } else {
          nx = 0;
          ny = py < 0 ? -1 : 1;
        }

        var u = d / shape.bezel;
        var bVal = band(py);
        var s = (isLens && shape.stretch > 0
          ? (d >= 0 && u < 1 ? -shape.bezel * shape.stretch * 0.5 * (1 - u) * (1 - u) : 0)
          : shift(d) * direction) * shape.strength * bVal;
        var vx = nx * s;
        var vy = ny * s;
        if (simple && magnify) {
          vx -= px * magnify * bVal;
          vy -= py * magnify * bVal;
        }
        dx[idx] = vx;
        dy[idx] = vy;
        var m = Math.max(Math.abs(vx), Math.abs(vy));
        if (m > max) max = m;
        if (Math.abs(vx) > maxX) maxX = Math.abs(vx);
        if (Math.abs(vy) > maxY) maxY = Math.abs(vy);

        inside[idx] = clamp(d / px1 + 0.5, 0, 1);
        if (zone.length) {
          zone[idx] = (d <= 0 ? 1 : Math.pow(clamp(1 - d / Math.max(1, shape.bezel), 0, 1), 1.3)) * bVal;
        }

        if (d >= -px1) {
          var facing = -(nx + ny) * Math.SQRT1_2;
          var light = 0.22 + 0.78 * Math.pow(Math.abs(facing), 2.2) * (facing > 0 ? 1 : 0.62);
          var hair = Math.max(0.55, px1 * 0.75);
          var diff = (d - hair) / hair;
          var line = Math.exp(-(diff * diff));
          var ratio = d / (shape.bezel * 0.55);
          var inner = Math.exp(-(ratio * ratio)) * 0.14;
          var edgeAA = clamp(d / px1 + 1, 0, 1);
          rimA[idx] = clamp((line * (isLens ? 0.95 : 0.7) + inner) * light * edgeAA, 0, 1);
          if (rimHue.length) rimHue[idx] = Math.atan2(ny, nx);
        }
      }
    }

    var canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });

    var scale = box ? 2 * Math.max(maxX / W, maxY / H) : max * 2;
    var spanX = box ? (scale * W) / 2 : max;
    var spanY = box ? (scale * H) / 2 : max;

    var field = ctx.createImageData(cw, ch);
    fillPixels(field, 128, 128, 128, 255);
    for (var e = 0; e < edges; e++) {
      var i = outer[e];
      var o = i * 4;
      field.data[o] = Math.round(127.5 + (dx[i] / spanX) * 127.5);
      field.data[o + 1] = Math.round(127.5 + (dy[i] / spanY) * 127.5);
      field.data[o + 2] = 128;
      field.data[o + 3] = 255;
    }
    ctx.putImageData(field, 0, 0);
    var mapP = encodeCanvas(canvas);

    var reach = Math.max(W, H) / 2;
    var zoomMapP = Promise.resolve('');
    if (magnify && !simple) {
      var ramp = ctx.createImageData(cw, ch);
      for (var ry = 0; ry < ch; ry++) {
        for (var rx = 0; rx < cw; rx++) {
          var ro = (ry * cw + rx) * 4;
          var rpx = ((rx + 0.5) * W) / cw - W / 2;
          var rpy = ((ry + 0.5) * H) / ch - H / 2;
          var rk = band(rpy);
          ramp.data[ro] = Math.round(127.5 - (rpx / (box ? W / 2 : reach)) * 127.5 * rk);
          ramp.data[ro + 1] = Math.round(127.5 - (rpy / (box ? H / 2 : reach)) * 127.5 * rk);
          ramp.data[ro + 2] = 128;
          ramp.data[ro + 3] = 255;
        }
      }
      ctx.putImageData(ramp, 0, 0);
      zoomMapP = encodeCanvas(canvas);
    }

    var shine = ctx.createImageData(cw, ch);
    fillPixels(shine, 255, 255, 255, 0);
    for (var e2 = 0; e2 < edges; e2++) {
      var i2 = outer[e2];
      var o2 = i2 * 4;
      var rr = 255, gg = 255, bb = 255;
      if (isLens && shape.dispersion > 0 && rimHue.length) {
        var h = rimHue[i2];
        var dk = 0.14 * shape.dispersion;
        rr = 255 * (1 - dk + dk * (0.5 + 0.5 * Math.cos(h)));
        gg = 255 * (1 - dk + dk * (0.5 + 0.5 * Math.cos(h - 2.1)));
        bb = 255 * (1 - dk + dk * (0.5 + 0.5 * Math.cos(h + 2.1)));
      }
      shine.data[o2] = rr;
      shine.data[o2 + 1] = gg;
      shine.data[o2 + 2] = bb;
      shine.data[o2 + 3] = Math.round(rimA[i2] * 255);
    }
    ctx.putImageData(shine, 0, 0);
    var rimP = encodeCanvas(canvas);

    var shapeMask = ctx.createImageData(cw, ch);
    fillPixels(shapeMask, 255, 255, 255, 255);
    for (var e3 = 0; e3 < edges; e3++) {
      var i3 = outer[e3];
      var o3 = i3 * 4;
      shapeMask.data[o3] = shapeMask.data[o3 + 1] = shapeMask.data[o3 + 2] = 255;
      shapeMask.data[o3 + 3] = Math.round(inside[i3] * 255);
    }
    ctx.putImageData(shapeMask, 0, 0);
    var maskP = encodeCanvas(canvas);

    var smoothP = Promise.resolve('');
    if (isLens && !simple && zone.length) {
      var soft = ctx.createImageData(cw, ch);
      fillPixels(soft, 255, 255, 255, 0);
      for (var e4 = 0; e4 < edges; e4++) {
        var i4 = outer[e4];
        var o4 = i4 * 4;
        soft.data[o4] = soft.data[o4 + 1] = soft.data[o4 + 2] = 255;
        soft.data[o4 + 3] = Math.round(zone[i4] * 255);
      }
      ctx.putImageData(soft, 0, 0);
      smoothP = encodeCanvas(canvas);
    }

    return Promise.all([mapP, zoomMapP, rimP, maskP, smoothP]).then(function (res) {
      return assembleFilter(W, H, box, magnify, reach, scale, shape, simple, fringe, res[0], res[1], res[2], res[3], res[4]);
    });
  }

  function resolveShape(shape, width, height) {
    var kind = shape.kind || 'surface';
    var shortSide = Math.min(width, height);
    var isLens = kind === 'lens';
    return {
      kind: kind,
      bezel: shape.bezel != null ? shape.bezel : (isLens ? shortSide * 0.32 : clamp(shortSide * 0.2, 5, 16)),
      thickness: shape.thickness != null ? shape.thickness : (isLens ? shortSide * 0.55 : clamp(shortSide * 0.32, 8, 26)),
      ior: shape.ior != null ? shape.ior : 1.5,
      zoom: shape.zoom != null ? shape.zoom : (isLens ? 1.16 : 1),
      zoomX: shape.zoomX != null ? shape.zoomX : (shape.zoom != null ? shape.zoom : (isLens ? 1.16 : 1)),
      dispersion: shape.dispersion != null ? shape.dispersion : (isLens ? 1 : 0),
      strength: shape.strength != null ? shape.strength : 1,
      inset: shape.inset != null ? shape.inset : 0,
      stretch: shape.stretch != null ? shape.stretch : 0,
      copy: shape.copy || false,
      copyOnly: !!shape.copyOnly,
    };
  }

  function glassFor(width, height, radius, shape, pad, simple, fringe, box) {
    var w = Math.round(width);
    var h = Math.round(height);
    var r = Math.min(w / 2, h / 2, Math.max(0, radius));
    var full = resolveShape(shape || {}, w, h);
    var p = pad || 0;
    var sim = !!simple;
    var fr = !!fringe;
    var bx = !!box;
    var key = [w, h, Math.round(r * 2) / 2, full.kind, full.bezel.toFixed(1), full.thickness.toFixed(1), full.ior, full.zoom, full.dispersion, full.strength, full.inset, full.stretch, p, sim, fr, bx].join('|');
    var baked = bakeCache.get(key);
    if (!baked) {
      baked = bakeGlass(w, h, r, full, p, sim, fr, bx);
      bakeCache.set(key, baked);
    }
    return baked;
  }

  function cornerRadius(element, width, height) {
    var value = getComputedStyle(element).borderTopLeftRadius;
    var n = parseFloat(value);
    if (!isFinite(n)) return 0;
    return value.indexOf('%') !== -1 ? (Math.min(width, height) * n) / 100 : n;
  }

  function attachRefraction(element, shape, mirrorSource, mirrorActiveFn) {
    if (!element) return { refresh: function () {}, destroy: function () {} };
    var cfg = shape || {};
    var chromium = canRefractBackdrop();
    var live = chromium && !(cfg.copy && mirrorSource);
    var tears = filtersTearWhileMoving();
    var bendCopy = !!mirrorSource && (cfg.copy === 'refract' || !chromium) && !tears;
    var pad = 0;
    var zoom = 1;
    var zoomX = 1;
    var copyFilter = '';
    var fits = 0;
    var gone = false;
    var resizeTimer = 0;

    function applyCopyFilter() {
      var vp = element.querySelector(':scope > .lg-mirror > .lg-mirror__viewport');
      if (vp && copyFilter) vp.style.filter = copyFilter;
    }

    function fit() {
      var width = element.offsetWidth;
      var height = element.offsetHeight;
      if (!width || !height) return;
      var run = ++fits;
      var radius = cornerRadius(element, width, height);
      var mirrored = !live && !!mirrorSource;
      if (mirrored) {
        pad = Math.ceil(Math.min(width, height) * 0.45 + 6);
        var resolved = resolveShape(cfg, width, height);
        zoom = resolved.zoom;
        zoomX = resolved.zoomX;
        if (tears) {
          zoom = Math.min(zoom, 1);
          zoomX = Math.min(zoomX, 1);
        }
      }
      var refractBackdrop = !cfg.noBackdropFilter && (live || (bendCopy && chromium && !cfg.copyOnly));
      var none = Promise.resolve(null);
      Promise.all([
        glassFor(width, height, radius, cfg, 0, false, false, false),
        mirrored && bendCopy ? glassFor(width, height, radius, Object.assign({}, cfg, { zoom: 1, zoomX: 1 }), pad, false, true, !chromium) : none,
        refractBackdrop && !live ? glassFor(width, height, radius, Object.assign({}, cfg, { zoom: 1, zoomX: 1, strength: (cfg.strength != null ? cfg.strength : 1) * 0.45 }), 0, false, false, false) : none,
      ]).then(function (res) {
        if (run !== fits || gone) return;
        var baked = res[0], copy = res[1], behind = res[2];
        if (mirrored) {
          element.style.setProperty('--lg-inner-mask', baked.inner);
          if (copy) {
            copyFilter = copy.filter;
            applyCopyFilter();
          }
        }
        if (refractBackdrop) {
          element.style.setProperty('--lg-refraction', live ? baked.filter : behind.filter);
          element.setAttribute('data-lg-refract', cfg.kind || 'surface');
        }
        element.style.setProperty('--lg-rim', baked.rim);
      }).catch(function () {});
    }

    var mirrorCtl = (!live && mirrorSource)
      ? mirrorBackdrop(element, mirrorSource, function () { return pad; }, function () { return [zoomX, zoom]; }, mirrorActiveFn)
      : null;

    var ro = typeof ResizeObserver === 'function'
      ? new ResizeObserver(function () {
          clearTimeout(resizeTimer);
          resizeTimer = setTimeout(fit, 100);
        })
      : null;
    if (ro) ro.observe(element);
    requestAnimationFrame(fit);

    var ungovern = governRefraction(element);

    return {
      refresh: function () {
        fit();
        if (mirrorCtl) mirrorCtl.recopy();
      },
      wakeMirror: function () {
        if (mirrorCtl) mirrorCtl.wake();
      },
      destroy: function () {
        gone = true;
        clearTimeout(resizeTimer);
        if (ro) ro.disconnect();
        if (mirrorCtl) mirrorCtl.destroy();
        ungovern();
        element.style.removeProperty('--lg-refraction');
        element.style.removeProperty('--lg-rim');
        element.removeAttribute('data-lg-refract');
      }
    };
  }

  /* ------------------------------------------------------------------------
     7. LensTrack Controller (Exact iOS 26 Tab Bar & Segmented Liquid Lens)
     ------------------------------------------------------------------------ */
  function mountLensTrack(bar, options) {
    if (!bar) return null;
    var glass = bar.querySelector(':scope > .lg-track__glass');
    var lens = bar.querySelector(':scope > .lg-track__lens');
    var select = bar.querySelector(':scope > .lg-track__select');
    var buttons = Array.prototype.slice.call(bar.querySelectorAll(':scope > [data-lg-item]'));
    if (!glass || !lens || !select || !buttons.length) return null;

    var opts = Object.assign({
      index: 0,
      onSelect: function () {},
      overhang: 14,
      spread: 0.30,
      contentZoom: 1.04,
      bezel: 24,
      copied: true,
      swell: 8,
      pull: false,
    }, options || {});

    var count = buttons.length;
    bar.style.setProperty('--lg-count', String(count));
    bar.style.setProperty('--lg-index', String(opts.index));

    // 外层底栏/轨道仅烘焙像素级对角线镜面高光边 --lg-rim（避免 Android Chrome 上 backdrop-filter:url() 吞掉 blur）
    var barGlassCtl = attachRefraction(glass, { kind: 'surface', strength: 1, noBackdropFilter: true });
    var lensGlassCtl = attachRefraction(
      lens,
      { kind: 'lens', strength: 1, stretch: 1, bezel: opts.bezel, zoom: opts.contentZoom, dispersion: 1, copy: 'refract', copyOnly: true },
      bar,
      function () { return bar.hasAttribute('data-lifted'); }
    );

    var slot = 0, height = 0, pad = 0, padY = 0, W = 0, H = 0;
    var state = { x: 0, lift: 0, swell: 0, squash: 0, pull: 0 };
    var current = opts.index;
    var gesture = null;
    var dropTimer = 0;
    var suppressClick = false;
    var dragging = false;
    var glyphs = [];

    function preview(idx) {
      if (idx === undefined) delete bar.dataset.previewing;
      else bar.dataset.previewing = '';
      for (var i = 0; i < buttons.length; i++) {
        buttons[i].toggleAttribute('data-lg-preview', i === idx);
      }
    }

    function measure() {
      var cs = getComputedStyle(bar);
      pad = parseFloat(cs.paddingLeft) || 0;
      padY = parseFloat(cs.paddingTop) || 0;
      var padR = parseFloat(cs.paddingRight) || 0;
      var padB = parseFloat(cs.paddingBottom) || 0;
      if (bar.clientWidth <= 0 || bar.clientHeight <= 0) return;
      slot = (bar.clientWidth - pad - padR) / count;
      height = bar.clientHeight - padY - padB;
      H = Math.round(bar.offsetHeight + opts.overhang);
      W = Math.round(Math.max(slot * (1 + opts.spread), slot + H - height));
      lens.style.width = W + 'px';
      lens.style.height = H + 'px';
      lens.style.left = (pad + (slot - W) / 2) + 'px';
      lens.style.top = (padY + (height - H) / 2) + 'px';
      select.style.width = slot + 'px';
      select.style.left = pad + 'px';

      glyphs = [];
      for (var i = 0; i < buttons.length; i++) {
        var button = buttons[i];
        var boxes = button.querySelectorAll('.lg-nav__label, .lg-nav__icon');
        for (var j = 0; j < boxes.length; j++) {
          var box = boxes[j];
          var isLabel = box.classList.contains('lg-nav__label');
          var sym = isLabel ? null : box.querySelector(':scope > .lg-symbol');
          var node = sym || box;
          var n = node.getBoundingClientRect();
          var h = box.getBoundingClientRect();
          glyphs.push({
            node: node,
            x: button.offsetLeft + node.offsetLeft - pad,
            y: node.offsetTop,
            width: node.offsetWidth,
            height: node.offsetHeight,
            label: isLabel,
            host: box,
            dx: n.left - h.left,
            dy: n.top - h.top,
          });
        }
      }
    }

    function paint() {
      var liftVal = clamp(state.lift, 0, 1.08);
      if (!W || !H) return;
      var kx = ((slot + (W - slot) * liftVal) / W) * (1 + state.squash);
      var ky = ((height + (H - height) * liftVal) / H) * (1 - state.squash * 0.6);
      var grow = 1 + (opts.swell / Math.max(bar.offsetWidth, 1)) * state.swell;
      var pullVal = state.pull;
      var ey = Math.abs(pullVal) / Math.max(bar.offsetHeight, 1);

      lens.style.transform = 'translateX(' + state.x + 'px) scale(' + kx + ', ' + ky + ')';
      select.style.transform = 'translateX(' + state.x + 'px)';
      lens.style.opacity = String(clamp(liftVal * 4, 0, 1));
      bar.style.scale = opts.pull === false
        ? (grow + ' 1')
        : ((grow * (1 - ey * 0.15)) + ' ' + (grow * (1 + ey * 0.5)));
      bar.style.translate = '0px ' + (pullVal / 2) + 'px';
      var clampedLift = String(clamp(liftVal, 0, 1));
      lens.style.setProperty('--lg-lift', clampedLift);
      bar.style.setProperty('--lg-lift', clampedLift);

      for (var i = 0; i < glyphs.length; i++) {
        var g = glyphs[i];
        if (liftVal <= 0.02 && !gesture) {
          g.node.style.removeProperty('--lg-content-tint');
          g.node.style.removeProperty('transform');
          g.host.style.removeProperty('--lg-content-hide');
          continue;
        }
        if (opts.copied) {
          var hy = (H * ky) / 2;
          var hx = (H * kx) / 2;
          var run = Math.max(0, ((W - H) * kx) / 2);
          var ccx = state.x + slot / 2 - g.x + g.dx;
          var ccy = height / 2 - g.y + g.dy;
          var fade = clamp(liftVal * 3, 0, 1);
          var solid = 'rgb(0 0 0 / ' + fade + ')';
          g.host.style.setProperty('--lg-content-hide', [
            'linear-gradient(#000, #000)',
            'radial-gradient(ellipse ' + hx + 'px ' + hy + 'px at ' + (ccx - run) + 'px ' + ccy + 'px, ' + solid + ' calc(100% - 1px), transparent 100%)',
            'radial-gradient(ellipse ' + hx + 'px ' + hy + 'px at ' + (ccx + run) + 'px ' + ccy + 'px, ' + solid + ' calc(100% - 1px), transparent 100%)',
            'linear-gradient(' + solid + ', ' + solid + ') ' + (ccx - run) + 'px ' + (ccy - hy) + 'px / ' + (run * 2) + 'px ' + (hy * 2) + 'px no-repeat'
          ].join(', '));
        }
        var zoom = opts.contentZoom || 1;
        var ry = (H * ky) / (2 * zoom);
        var rx = (H * kx) / (2 * zoom);
        var straight = Math.max(0, ((W - H) * kx) / (2 * zoom));
        var dy = clamp(Math.abs(g.y + g.height / 2 - height / 2) / Math.max(1, ry), 0, 1);
        var half = straight + rx * Math.sqrt(1 - dy * dy);
        var from = state.x + slot / 2 - half - g.x;
        var to = state.x + slot / 2 + half - g.x;
        var normal = 'var(--lg-fg)';
        var active = 'var(--lg-track-active, var(--lg-accent))';
        var coverage = clamp((Math.min(g.width, to) - Math.max(0, from)) / Math.max(1, g.width), 0, 1);
        var sc = 1 + clamp(liftVal, 0, 1) * coverage * (g.label ? 0.035 : 0.08);
        var cx = (state.x + slot / 2 - g.x - g.width / 2) / sc + g.width / 2;
        var cy = (height / 2 - g.y - g.height / 2) / sc + g.height / 2;
        var left = cx - straight / sc;
        var right = cx + straight / sc;
        var radiusX = rx / sc;
        var radiusY = ry / sc;
        g.node.style.setProperty('--lg-content-tint', [
          'radial-gradient(ellipse ' + radiusX + 'px ' + radiusY + 'px at ' + left + 'px ' + cy + 'px, ' + active + ' calc(100% - 0.5px), transparent 100%)',
          'radial-gradient(ellipse ' + radiusX + 'px ' + radiusY + 'px at ' + right + 'px ' + cy + 'px, ' + active + ' calc(100% - 0.5px), transparent 100%)',
          'linear-gradient(' + active + ', ' + active + ') ' + left + 'px ' + (cy - radiusY) + 'px / ' + (right - left) + 'px ' + (radiusY * 2) + 'px no-repeat',
          'linear-gradient(' + normal + ', ' + normal + ')'
        ].join(', '));
        g.node.style.transform = 'scale(' + sc + ')';
      }
      if (!gesture && liftVal < 0.02) delete bar.dataset.lifted;
    }

    var jelly = createJelly(function (v) { state.squash = v; paint(); }, 0.13, 1600);
    var springX = createSpring(current * slot, SPRINGS.snap, function (v, vel) {
      state.x = v;
      jelly.feed(vel, dragging ? WOBBLE_REACH : undefined);
      paint();
    });
    var springLift = createSpring(0, SPRINGS.lift, function (v) { state.lift = v; paint(); });
    var springSwell = createSpring(0, SPRINGS.press, function (v) { state.swell = v; paint(); });
    var springPull = createSpring(0, SPRINGS.release, function (v) { state.pull = v; paint(); });

    function setPull(dy) {
      if (opts.pull === false) return;
      springPull.tune(FOLLOW);
      springPull.set(rubberband(dy, Math.min(10, bar.offsetHeight * 0.2), 0.5));
    }
    function letGoPull() {
      springPull.tune(SPRINGS.release);
      springPull.set(0);
    }

    function updateAria(idx) {
      bar.style.setProperty('--lg-index', String(idx));
      for (var i = 0; i < buttons.length; i++) {
        buttons[i].setAttribute('aria-selected', i === idx ? 'true' : 'false');
        buttons[i].tabIndex = i === idx ? 0 : -1;
      }
    }

    function setIndex(index, instant) {
      var idx = clamp(index, 0, count - 1);
      current = idx;
      updateAria(idx);
      if (!slot) measure();
      if (!gesture) {
        springX.tune(SPRINGS.snap);
        springX.set(idx * slot, !!instant);
      }
    }

    function positionAt(clientX) {
      if (!gesture) return 0;
      var raw = gesture.anchor + ((clientX - gesture.startX) * bar.offsetWidth) / Math.max(1, gesture.box.width);
      var max = slot * (count - 1);
      var give = Math.min(14, slot * 0.12);
      if (raw < 0) return rubberband(raw, give, 0.55);
      if (raw > max) return max + rubberband(raw - max, give, 0.55);
      return raw;
    }

    function updateLight(clientX, box) {
      glass.style.setProperty('--lg-x', clamp(((clientX - box.left) / Math.max(1, box.width)) * 100, 0, 100) + '%');
      lens.style.setProperty('--lg-x', clamp(((clientX - box.left - pad - state.x) / Math.max(1, slot)) * 100, 0, 100) + '%');
    }

    function itemAt(event) {
      var target = event.target && event.target.closest ? event.target.closest('[data-lg-item]') : null;
      return (target && bar.contains(target)) ? Number(target.dataset.lgItem) : -1;
    }

    function onDown(event) {
      delete bar.dataset.keyboard;
      if (!event.isPrimary || event.button !== 0 || gesture) return;
      var idx = itemAt(event);
      if (idx < 0) return;
      clearTimeout(dropTimer);
      measure();
      if (!slot) return;
      dragging = false;
      jelly.tune(SPRINGS.jelly);
      var box = bar.getBoundingClientRect();
      gesture = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        anchor: idx * slot,
        moved: false,
        box: box,
        hovered: idx,
        startedAt: performance.now(),
      };
      suppressClick = false;
      bar.dataset.lifted = '';
      preview(idx);
      lens.dataset.pressed = '';
      updateLight(event.clientX, box);
      haptic();
      lensGlassCtl.wakeMirror();
      springLift.tune(SPRINGS.lift);
      springLift.set(1);
      springSwell.tune(SPRINGS.press);
      springSwell.set(1);
      springX.tune(SPRINGS.snap);
      springX.set(idx * slot);
      paint();
    }

    function onMove(event) {
      if (!gesture || event.pointerId !== gesture.id) return;
      if (!gesture.moved && Math.abs(event.clientX - gesture.startX) > 5) {
        gesture.moved = true;
        try { bar.setPointerCapture(event.pointerId); } catch (e) {}
      }
      updateLight(event.clientX, gesture.box);
      setPull(event.clientY - gesture.startY);
      if (!gesture.moved) return;
      var at = positionAt(event.clientX);
      if (!dragging) {
        dragging = true;
        jelly.tune(WOBBLE);
      }
      springX.tune(SPRINGS.drag);
      springX.set(at);
      var hovered = clamp(Math.round(at / Math.max(1, slot)), 0, count - 1);
      if (hovered !== gesture.hovered) {
        gesture.hovered = hovered;
        preview(hovered);
        haptic();
      }
    }

    function finish(event, commit) {
      if (!gesture || event.pointerId !== gesture.id) return;
      var moved = gesture.moved;
      var box = gesture.box;
      var startedAt = gesture.startedAt;
      var at = moved ? positionAt(event.clientX) : gesture.anchor;
      var idx = clamp(Math.round(at / Math.max(1, slot)), 0, count - 1);
      gesture = null;
      preview();
      delete lens.dataset.pressed;
      try { if (bar.hasPointerCapture && bar.hasPointerCapture(event.pointerId)) bar.releasePointerCapture(event.pointerId); } catch (e) {}
      var inside = event.clientY >= box.top - 30 && event.clientY <= box.bottom + 30;
      function drop() {
        springLift.tune(SPRINGS.settle);
        springLift.set(0);
      }
      var hold = (commit && !moved) ? Math.max(0, 200 - (performance.now() - startedAt)) : 0;
      if (hold) dropTimer = window.setTimeout(drop, hold);
      else drop();
      springSwell.tune(SPRINGS.release);
      springSwell.set(0);
      letGoPull();
      springX.tune(SPRINGS.snap);
      if (commit && (moved || inside)) {
        suppressClick = true;
        current = idx;
        updateAria(idx);
        springX.set(idx * slot);
        opts.onSelect(idx);
      } else {
        springX.set(current * slot);
      }
    }

    function onUp(event) { finish(event, true); }
    function onCancel(event) { finish(event, false); }
    function onBlur() {
      clearTimeout(dropTimer);
      if (!gesture) {
        springLift.tune(SPRINGS.settle);
        springLift.set(0);
        return;
      }
      var id = gesture.id;
      gesture = null;
      preview();
      delete lens.dataset.pressed;
      try { if (bar.hasPointerCapture && bar.hasPointerCapture(id)) bar.releasePointerCapture(id); } catch (e) {}
      springLift.tune(SPRINGS.settle);
      springLift.set(0);
      springSwell.tune(SPRINGS.release);
      springSwell.set(0);
      letGoPull();
      springX.tune(SPRINGS.snap);
      springX.set(current * slot);
    }

    function onClick(event) {
      if (suppressClick && event.detail !== 0) {
        suppressClick = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      var target = event.target && event.target.closest ? event.target.closest('[data-lg-item]') : null;
      if (!target || !bar.contains(target)) return;
      var idx = Number(target.dataset.lgItem);
      current = idx;
      updateAria(idx);
      opts.onSelect(idx);
    }

    function onKey(event) {
      var keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
      if (keys.indexOf(event.key) === -1) return;
      bar.dataset.keyboard = '';
      event.preventDefault();
      var next = event.key === 'Home' ? 0
        : (event.key === 'End' ? count - 1
          : (current + (event.key === 'ArrowRight' ? 1 : count - 1)) % count);
      setIndex(next, false);
      opts.onSelect(next);
      if (buttons[next]) buttons[next].focus();
    }

    function onTouchMove(event) {
      if (gesture && event.cancelable) event.preventDefault();
    }

    var ro = typeof ResizeObserver === 'function'
      ? new ResizeObserver(function () {
          measure();
          if (!gesture) springX.set(current * slot, true);
        })
      : null;

    measure();
    updateAria(current);
    springX.set(current * slot, true);
    bar.dataset.ready = '';
    if (ro) ro.observe(bar);
    var unguard = guardSelection(bar);
    bar.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    bar.addEventListener('click', onClick, true);
    bar.addEventListener('keydown', onKey);
    bar.addEventListener('touchmove', onTouchMove, { passive: false });

    return {
      setIndex: setIndex,
      isBusy: function () { return !!gesture || state.lift > 0.03; },
      refresh: function () {
        measure();
        if (!gesture) springX.set(current * slot, true);
        barGlassCtl.refresh();
        lensGlassCtl.refresh();
      },
      destroy: function () {
        clearTimeout(dropTimer);
        springX.stop(); springLift.stop(); springSwell.stop(); springPull.stop(); jelly.stop();
        bar.style.removeProperty('scale');
        bar.style.removeProperty('translate');
        unguard();
        if (ro) ro.disconnect();
        barGlassCtl.destroy();
        lensGlassCtl.destroy();
        bar.removeEventListener('pointerdown', onDown);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onBlur);
        bar.removeEventListener('click', onClick, true);
        bar.removeEventListener('keydown', onKey);
        bar.removeEventListener('touchmove', onTouchMove);
      }
    };
  }

  function mountTabBar(bar, options) {
    return mountLensTrack(bar, Object.assign({
      overhang: 14,
      spread: 0.30,
      contentZoom: 1.04,
      bezel: 24,
      swell: 8,
      pull: false,
    }, options || {}));
  }

  function mountSegmented(bar, options) {
    return mountLensTrack(bar, Object.assign({
      overhang: 10,
      spread: 0.16,
      contentZoom: 1.08,
      bezel: 16,
      swell: 10,
      pull: false,
    }, options || {}));
  }

  /* ------------------------------------------------------------------------
     8. Global Liquid Glass Button Press Engine (Exact press.ts Taffy Physics
        + Radial Luminous Press Bloom + Baked Specular Rim on Key Glass Pills)
     ------------------------------------------------------------------------ */
  var BTN_SELECTOR = [
    '.tv-btn-primary', '.tv-btn-glass', '.tv-btn-icon',
    '.btn', '.chip', '.filter-entry-btn', '.filter-all-btn', '.filter-opt', '.filter-back-btn',
    '.navbtn', '.menubtn', '.me-rename-btn', '.me-stat', '.me-pill-btn',
    '.ep', '.sheet-ep', '.sheet-range', '.mmclose',
    '.ps-seg-btn', '.ps-rate-btn', '.ps-tile', '.ps-compare-btn',
    '.reel-icon-btn', '.reel-pill-btn', '.rail-btn', '.reel-ep-bar',
    '.hist-play-tag', '.icon-del-btn', '.modal-x'
  ].join(',');

  var TAFFY_SELECTOR = [
    '.tv-btn-primary', '.tv-btn-glass', '.tv-btn-icon',
    '#btnSearch', '#btnBack', '#dPlayNow', '#dFav', '#dFollow',
    '.filter-entry-btn', '.filter-back-btn',
    '#wBtnSync', '#wBtnAction',
    '#meBtnRename', '#meBtnSyncHg', '#meBtnUnbindHg', '#meBtnBindHg',
    '#meBtnQr', '#meBtnLogin', '#meBtnReg', '#meBtnLogout',
    '.modal .btn', '.modal-x', '.mmclose',
    '.reel-icon-btn', '.reel-pill-btn', '.rail-btn', '.reel-ep-bar',
    '.ps-tile', '.ps-compare-btn', '.navbtn', '.menubtn'
  ].join(',');

  var RIM_SURFACE_SELECTOR = [
    '#tvHeroFav', '#tvHeroInfo',
    '#btnBack', '#dFav', '#dFollow',
    '.filter-entry-btn', '.filter-back-btn',
    '#wBtnSync', '#wBtnAction',
    '#meBtnRename', '#meBtnSyncHg', '#meBtnUnbindHg', '#meBtnLogout',
    '.menubtn',
    '#btnClosePlayer', '#btnTopLandscape', '#btnTopFull', '#btnPlayerMore', '#btnQuality',
    '#btnReelEpBar', '#reelSlideCurr .rail-btn .rail-ico'
  ].join(',');

  var pressControllers = typeof WeakMap === 'function' ? new WeakMap() : null;
  var buttonsStarted = false;

  function getPressCtrl(el) {
    if (pressControllers && pressControllers.has(el)) return pressControllers.get(el);
    var v = { sx: 1, sy: 1, tx: 0, ty: 0 };
    var settledCheck = function () {
      if (
        !el.hasAttribute('data-pressed') &&
        Math.abs(v.sx - 1) < 1e-3 && Math.abs(v.sy - 1) < 1e-3 &&
        Math.abs(v.tx) < 0.05 && Math.abs(v.ty) < 0.05
      ) {
        el.style.removeProperty('scale');
        el.style.removeProperty('translate');
        return;
      }
      el.style.scale = v.sx.toFixed(4) + ' ' + v.sy.toFixed(4);
      el.style.translate = v.tx.toFixed(2) + 'px ' + v.ty.toFixed(2) + 'px';
    };
    var springs = [
      createSpring(1, SPRINGS.release, function (val) { v.sx = val; settledCheck(); }),
      createSpring(1, SPRINGS.release, function (val) { v.sy = val; settledCheck(); }),
      createSpring(0, SPRINGS.release, function (val) { v.tx = val; settledCheck(); }),
      createSpring(0, SPRINGS.release, function (val) { v.ty = val; settledCheck(); }),
    ];
    var ctrl = {
      to: function (targets, feel) {
        for (var i = 0; i < 4; i++) {
          springs[i].tune(feel);
          springs[i].set(targets[i]);
        }
      },
    };
    if (pressControllers) pressControllers.set(el, ctrl);
    return ctrl;
  }

  function initButtons() {
    if (buttonsStarted || typeof document === 'undefined') return;
    buttonsStarted = true;

    // 1. 为核心玻璃胶囊按钮烘焙像素级对角线镜面高光边 (--lg-rim)
    var rimNodes = document.querySelectorAll(RIM_SURFACE_SELECTOR);
    for (var i = 0; i < rimNodes.length; i++) {
      var node = rimNodes[i];
      node.setAttribute('data-lg-rim', '');
      var h = node.offsetHeight || 40;
      attachRefraction(node, {
        kind: 'surface',
        strength: 1,
        noBackdropFilter: true,
        bezel: Math.min(h * 0.36, 20),
      });
    }

    // 2. 全局事件委托驱动所有按钮的 Liquid Glass 表面张力按压、拖拽拉丝与指尖高光晕
    var active = null;

    function updateLight(el, event, box) {
      var lx = clamp(((event.clientX - box.left) / Math.max(1, box.width)) * 100, 0, 100);
      var ly = clamp(((event.clientY - box.top) / Math.max(1, box.height)) * 100, 0, 100);
      el.style.setProperty('--lg-x', lx.toFixed(1) + '%');
      el.style.setProperty('--lg-y', ly.toFixed(1) + '%');
    }

    function releaseActive(event) {
      if (!active) return;
      if (event && event.pointerId != null && event.pointerId !== active.id) return;
      var cur = active;
      active = null;
      delete cur.el.dataset.pressed;
      cur.ctrl.to([1, 1, 0, 0], SPRINGS.release);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', releaseActive);
      window.removeEventListener('pointercancel', releaseActive);
      window.removeEventListener('blur', onBlur);
    }

    function onBlur() { releaseActive(); }

    function onMove(event) {
      if (!active || event.pointerId !== active.id) return;
      var dx = event.clientX - active.x;
      var dy = event.clientY - active.y;
      var dist = Math.hypot(dx, dy);
      if (!active.taffy) {
        // 滚动列表中的按钮：滑动超过 10px 自动释放，绝不阻碍原生惯性滚动
        if (dist > 10) releaseActive();
        else updateLight(active.el, event, active.box);
        return;
      }
      updateLight(active.el, event, active.box);
      var w = active.w;
      var h = active.h;
      var base = active.base;
      var cx = dist ? (dx / dist) * (dx / dist) : 0;
      var cy = dist ? (dy / dist) * (dy / dist) : 0;
      var span = Math.min(w * cx + h * cy, 64);
      var reach = rubberband(dist, span * 0.18 * 2, 0.55);
      var ex = (reach * cx) / w;
      var ey = (reach * cy) / h;
      var sxSign = dx < 0 ? -1 : (dx > 0 ? 1 : 0);
      var sySign = dy < 0 ? -1 : (dy > 0 ? 1 : 0);
      var tx = sxSign * (reach * cx * base) / 2 + rubberband(dx, 8 * 0.6, 0.4);
      var ty = sySign * (reach * cy * base) / 2 + rubberband(dy, 8 * 0.6, 0.4);
      active.ctrl.to([base * (1 + ex - ey * 0.35), base * (1 + ey - ex * 0.35), tx, ty], FOLLOW);
    }

    document.addEventListener('pointerdown', function (event) {
      if (!event.isPrimary || event.button !== 0 || active) return;
      var target = event.target && event.target.closest ? event.target.closest(BTN_SELECTOR) : null;
      if (!target) return;
      // 轨道分段与底部 TabBar 由 mountLensTrack 独立接管
      if (target.closest('.lg-track')) return;
      if (target.disabled || target.getAttribute('aria-disabled') === 'true') return;

      var el = (target.classList && target.classList.contains('rail-btn'))
        ? (target.querySelector('.rail-ico') || target)
        : target;
      var box = el.getBoundingClientRect();
      var w = el.offsetWidth || box.width || 1;
      var h = el.offsetHeight || box.height || 1;
      var taffy = !!(target.matches && target.matches(TAFFY_SELECTOR));
      var natural = Math.min(0.18, Math.max(0.055, 8.5 / Math.sqrt(w * h)));
      var amount = natural * (event.pointerType === 'mouse' ? 0.72 : 1) * (taffy ? 1 : 0.75);
      var base = 1 + amount;
      var ctrl = getPressCtrl(el);

      el.setAttribute('data-lg-btn', '');
      el.dataset.pressed = '';
      updateLight(el, event, box);
      haptic();
      ctrl.to([base, base, 0, 0], SPRINGS.press);

      active = {
        id: event.pointerId,
        el: el,
        ctrl: ctrl,
        x: event.clientX,
        y: event.clientY,
        box: box,
        w: w,
        h: h,
        base: base,
        taffy: taffy,
      };
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', releaseActive, { passive: true });
      window.addEventListener('pointercancel', releaseActive, { passive: true });
      window.addEventListener('blur', onBlur);
    }, true);
  }

  global.LiquidGlass = {
    mountTabBar: mountTabBar,
    mountSegmented: mountSegmented,
    initButtons: initButtons,
    attachRefraction: attachRefraction,
    haptic: haptic,
  };
})(window);
