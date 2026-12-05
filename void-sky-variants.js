/* Void — Living Currents (the permanent ambient sky).
   One design, always: five broad ribbons of coloured light flowing slowly across
   the dark. Nothing is picked, remembered, rotated or cycled — every visitor gets
   the same living sky, and it holds for the whole visit.

   It is present in idle and while a Podcast episode is playing. Active Music
   playback yields the layer completely to the existing Music presentation;
   pausing or stopping Music restores the same sky.

   The root is a single fixed layer at z-index -3. The permanent black Void plate
   (html::before) is at -1 and the listening veil at -2, both above it, so the
   core can never be lightened and the golden Signals, the Aperture, the
   visualizers and every input target stay untouched.

   No UI of any kind is created. No network, no storage, no audio, no player or
   queue access, no location, no microphone.

   Control (URL only, invisible, unchanged from the previous release):
     ?voidsky=off   the whole sky is disabled — this file builds nothing.

   Remove: delete this file and its single <script> tag in index.html. */

(function (global, doc) {
  'use strict';

  if (global.VoidSkyVariants) { return; }

  var VERSION = '20261206a';
  var DESIGN = 'currents';
  var FADE_MS = 3000;
  var DRAW_MS = 80;        /* ~12 Hz: the ribbons travel well under a pixel a frame */
  var BREATH_S = 53;       /* one slow, continuous swell of intensity */
  var STILL_T = 8.4;       /* the moment the still frame is taken from */

  function param(name) {
    try {
      var m = new RegExp('[?&]' + name + '=([^&]*)').exec(global.location.search);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  var running = param('voidsky') !== 'off';

  var root = null;
  var cv = null;
  var ctx = null;
  var raf = 0;
  var lastDraw = 0;
  var resizeT = 0;
  var draws = 0;

  global.VoidSkyVariants = {
    version: VERSION,
    design: DESIGN,
    active: function () { return running; },
    debug: function () {
      return {
        version: VERSION, design: running ? DESIGN : null,
        lines: running ? RIBBONS.length : 0,
        built: !!root, canvas: cv ? (cv.width + 'x' + cv.height) : null,
        opacity: root ? root.style.getPropertyValue('opacity') : '',
        suppressed: root ? suppressed() : true,
        loop: raf !== 0, flat: flat(), draws: draws
      };
    }
  };

  if (!running) { return; }

  /* ── palette ─────────────────────────────────────────────────────────────
     Petroleum blue, turquoise, violet, aubergine and one restrained magenta. Kept
     cool and unsaturated at the source: these add over near-black, and `lighter`
     turns an already-bright hue into a band of neon. */
  var PETROL = [24, 92, 124];
  var TURQ = [36, 158, 154];
  var VIOL = [104, 88, 196];
  var AUBER = [124, 62, 116];
  var MAGENTA = [174, 66, 126];

  /* Five ribbons, spread from just under the top of the frame to the lower third.
     `y` is the resting line, `amp` how far it swings, `k` how many crests fit
     across the viewport, `sp` the travel in cycles per second — signed, so
     neighbours drift past each other instead of running in formation. `w` is the
     body width as a fraction of height, `a` the master intensity.

     Each ribbon carries a three-stop hue ramp of its own, so a single line is
     already a colour gradient and the crossings read as mixtures, not repeats. */
  var RIBBONS = [
    { y: 0.200, amp: 0.030, k: 1.30, sp: 0.041, ph: 0.9, w: 0.050, a: 0.052, ramp: [PETROL, TURQ, PETROL] },
    { y: 0.355, amp: 0.046, k: 1.05, sp: -0.033, ph: 2.4, w: 0.070, a: 0.060, ramp: [TURQ, VIOL, AUBER] },
    { y: 0.520, amp: 0.056, k: 0.85, sp: 0.028, ph: 4.1, w: 0.088, a: 0.068, ramp: [VIOL, MAGENTA, PETROL] },
    { y: 0.685, amp: 0.038, k: 1.55, sp: -0.046, ph: 1.2, w: 0.062, a: 0.056, ramp: [AUBER, PETROL, TURQ] },
    { y: 0.840, amp: 0.026, k: 1.85, sp: 0.036, ph: 5.3, w: 0.042, a: 0.034, ramp: [MAGENTA, AUBER, VIOL] }
  ];

  /* ── drawing ─────────────────────────────────────────────────────────────── */
  function rgba(tone, a) {
    return 'rgba(' + tone[0] + ',' + tone[1] + ',' + tone[2] + ',' + a.toFixed(4) + ')';
  }

  function rampGradient(c, w, ramp, a) {
    var g = c.createLinearGradient(0, 0, w, 0);
    g.addColorStop(0, rgba(ramp[0], a));
    g.addColorStop(0.5, rgba(ramp[1], a));
    g.addColorStop(1, rgba(ramp[2], a));
    return g;
  }

  /* Sin has no wrap point, so the swell never restarts or steps. */
  function breath(r, t) {
    return 0.86 + 0.14 * Math.sin(t * (Math.PI * 2 / BREATH_S) + r.ph);
  }

  /* Two superimposed sine families: a long carrying wave and a shorter fold that
     travels the other way. The fold makes each line lean and un-mechanical; the
     third term is slow enough to only be felt as the shape settling. */
  function traceRibbon(c, w, h, t, r, steps) {
    c.beginPath();
    for (var s = 0; s <= steps; s++) {
      var xr = -0.06 + 1.12 * (s / steps);
      var ph = xr * Math.PI * 2 * r.k + t * Math.PI * 2 * r.sp + r.ph;
      var wave = Math.sin(ph);
      var fold = 0.26 * Math.sin(ph * 2.3 - r.ph * 0.4)
        + 0.11 * Math.sin(ph * 3.7 + t * 0.21);
      var x = xr * w;
      var y = (r.y + r.amp * (wave + fold)) * h;
      if (s === 0) { c.moveTo(x, y); } else { c.lineTo(x, y); }
    }
  }

  /* Three passes over one retained path, wide-and-faint to thin-and-bright. Only
     the core is added in `lighter`, so ribbons bloom where they cross while the
     body still occludes normally. */
  function drawCurrents(c, w, h, t) {
    c.clearRect(0, 0, w, h);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    for (var i = 0; i < RIBBONS.length; i++) {
      var r = RIBBONS[i];
      var br = breath(r, t);
      traceRibbon(c, w, h, t, r, 48);
      c.globalCompositeOperation = 'source-over';
      c.lineWidth = Math.max(4, r.w * h * 2.4);
      c.strokeStyle = rampGradient(c, w, r.ramp, r.a * 0.22 * br);
      c.stroke();
      c.lineWidth = Math.max(2, r.w * h);
      c.strokeStyle = rampGradient(c, w, r.ramp, r.a * 0.62 * br);
      c.stroke();
      c.globalCompositeOperation = 'lighter';
      c.lineWidth = Math.max(1, h * 0.0055);
      c.strokeStyle = rampGradient(c, w, r.ramp, Math.min(0.22, r.a * 2.6 * br));
      c.stroke();
    }
    c.globalCompositeOperation = 'source-over';
  }

  /* ── styles ─────────────────────────────────────────────────────────────── */
  var CSS = [
    '#skv-root{position:fixed;top:0;right:0;bottom:0;left:0;z-index:-3;pointer-events:none;}',
    '#skv-root canvas{position:absolute;top:0;left:0;width:100%;height:100%;display:block;}'
  ].join('');

  /* ── layer construction ─────────────────────────────────────────────────── */
  function build() {
    var style = doc.createElement('style');
    style.id = 'skv-style';
    style.appendChild(doc.createTextNode(CSS));
    (doc.head || doc.documentElement).appendChild(style);

    root = doc.createElement('div');
    root.id = 'skv-root';
    root.setAttribute('aria-hidden', 'true');
    root.setAttribute('data-skv', DESIGN);
    /* Music Mode's sweep and its html-child rule both hide stray roots. These
       inline imports are the same escape the Aperture layer uses. */
    root.style.setProperty('visibility', 'visible', 'important');
    root.style.setProperty('pointer-events', 'none', 'important');
    root.style.setProperty('opacity', '0', 'important');

    cv = doc.createElement('canvas');
    root.appendChild(cv);
    try { ctx = cv.getContext('2d'); } catch (e) { ctx = null; }
    sizeCanvas();
    /* Draw once before the first fade: a throttled rAF must not show an empty frame. */
    if (ctx) { drawCurrents(ctx, cv.width, cv.height, flat() ? STILL_T : performance.now() / 1000); }

    doc.documentElement.appendChild(root);
    keepAlive(root);
    update(true);
  }

  /* The sweep marks direct html children, and its rule can force display:none.
     Nothing inside the root is ever swept (it only walks one level). */
  function keepAlive(node) {
    function clean() {
      try {
        if (node.hasAttribute && node.hasAttribute('data-vm-swept')) {
          node.removeAttribute('data-vm-swept');
        }
        if (node.style && node.style.getPropertyValue('display') === 'none') {
          node.style.removeProperty('display');
        }
      } catch (e) {}
    }
    clean();
    if (global.MutationObserver) {
      new global.MutationObserver(clean).observe(node, {
        attributes: true,
        attributeFilter: ['data-vm-swept', 'style']
      });
    }
  }

  /* ── state ─────────────────────────────────────────────────────────────── */
  function skyRoot() { return doc.documentElement; }

  /* Podcast is the only listening state that keeps the sky. It counts as active
     only while the player is running AND the podcast actually owns the media
     session — the same predicate the sky itself uses — so a Music playback can
     never be mistaken for a podcast and the layer still yields to Music. */
  var podcastFlag = false;

  function podcastPlaying() {
    var playing = podcastFlag;
    try {
      var p = global.VoidPodcastPlayer;
      var s = p && typeof p.getState === 'function' ? p.getState() : null;
      if (s && typeof s.playing === 'boolean') { playing = s.playing; }
    } catch (e) {}
    if (!playing) { return false; }
    try {
      var vm = global.VoidMusic;
      if (vm && typeof vm.sessionOwner === 'function') { return vm.sessionOwner() === 'guest'; }
    } catch (e) {}
    return true;
  }

  function suppressed() {
    var r = skyRoot();
    if (!r.classList.contains('sky-live')) { return true; }
    /* Only Music owns the presentation and hides this layer. An open dialog,
       reading, typing and a playing Podcast all remain idle site states for the
       ambient sky, so none of them dims it. */
    if (r.classList.contains('sky-music')) { return true; }
    if (r.classList.contains('sky-podcast')) { return !podcastPlaying(); }
    return false;
  }

  function flat() {
    return skyRoot().classList.contains('sky-nofade');
  }

  function update(force) {
    if (!root) { return; }
    var tr = flat() ? 'none' : 'opacity ' + FADE_MS + 'ms ease';
    root.style.setProperty('transition', tr, 'important');
    var want = suppressed() ? '0' : '1';
    if (force || root.style.getPropertyValue('opacity') !== want) {
      root.style.setProperty('opacity', want, 'important');
    }
    syncLoop();
  }

  /* ── canvas plumbing ──────────────────────────────────────────────────── */
  /* Half resolution is invisible at this scale and keeps a TV or a constrained
     GPU cheap; 1280 caps the buffer on very wide displays. */
  function sizeCanvas() {
    if (!cv) { return; }
    var vw = Math.max(160, global.innerWidth || 1024);
    var vh = Math.max(120, global.innerHeight || 768);
    var scale = Math.min(0.5, 1280 / vw);
    var w = Math.max(160, Math.round(vw * scale));
    var h = Math.max(120, Math.round(vh * scale));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
  }

  /* Reduced motion, TV and lowfx already suppress the sky's own dissolves; the
     ribbons draw one still frame instead of running a loop. */
  function drawStill() {
    if (ctx) { drawCurrents(ctx, cv.width, cv.height, STILL_T); }
  }

  function syncLoop() {
    var can = !!ctx && !flat() && !doc.hidden && !suppressed();
    if (can && !raf) {
      lastDraw = 0;
      raf = global.requestAnimationFrame(frame);
    } else if (!can && raf) {
      global.cancelAnimationFrame(raf);
      raf = 0;
    }
    if (flat() && !suppressed()) { drawStill(); }
  }

  function frame(ts) {
    raf = 0;
    if (!ctx || doc.hidden || suppressed()) { return; }
    if (ts - lastDraw >= DRAW_MS) {
      lastDraw = ts;
      /* A resize event can arrive with a stale innerWidth, so the box is re-checked
         where it costs nothing: two integer reads, and only a size change clears
         the buffer — the draw below always refills it in the same task. */
      sizeCanvas();
      draws++;
      drawCurrents(ctx, cv.width, cv.height, ts / 1000);
    }
    raf = global.requestAnimationFrame(frame);
  }

  /* ── wiring ────────────────────────────────────────────────────────────── */
  function onResize() {
    if (resizeT) { clearTimeout(resizeT); }
    resizeT = setTimeout(function () {
      resizeT = 0;
      sizeCanvas();
      /* Resizing clears the buffer. Repaint in the same task rather than waiting for
         the next frame: where rAF is throttled (a backgrounded tab, a TV, an old
         Chromium) the sky would otherwise sit visibly empty until it arrives. */
      if (ctx) { drawCurrents(ctx, cv.width, cv.height, flat() ? STILL_T : performance.now() / 1000); }
      update(false);
    }, 250);
  }

  if (global.MutationObserver) {
    new global.MutationObserver(function () { update(false); }).observe(skyRoot(), {
      attributes: true,
      attributeFilter: ['class']
    });
  }
  doc.addEventListener('visibilitychange', function () { update(false); });
  global.addEventListener('resize', onResize, { passive: true });
  /* A resize event can arrive before innerWidth has settled — an orientation change
     on a phone reports the old box — and nothing else re-triggers it. The visual
     viewport fires again once the layout is final. */
  if (global.visualViewport && global.visualViewport.addEventListener) {
    global.visualViewport.addEventListener('resize', onResize, { passive: true });
  }
  global.addEventListener('podcast:playing', function (e) {
    podcastFlag = !!(e && e.detail && e.detail.playing);
    update(false);
  });
  global.addEventListener('podcast:episode', function (e) {
    var d = (e && e.detail) || {};
    podcastFlag = !!(d.playing && d.active);
    update(false);
  });
  ['voidmusic:playing', 'voidmusic:ownerchange'].forEach(function (name) {
    global.addEventListener(name, function () { update(false); });
  });

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', build);
  } else {
    build();
  }
})(window, document);
