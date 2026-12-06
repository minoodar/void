/* Void — the sky has three expressions; the Void remains one.

   idle               Deep Presence — the entry sky. Five large, indistinct fields of
                      very dark navy and petroleum blue, overlapping at different
                      depths and drifting almost too slowly to see.
   Podcast playing    Living Currents — five ribbons of coloured light. The design
                      that already shipped: its palette, geometry and timing are
                      unchanged, it is simply no longer the idle sky.
   Music playing      nothing. Active Music owns the presentation — the starfield,
                      the vignette and the visualizer are the original Music sky —
                      so this layer fades out completely instead of competing.

   The state is read from the classes void-sky.js publishes on <html>, plus the same
   podcast predicate that module uses. Priority is Music, then Podcast, then
   Presence. Nothing here inspects audio, a queue or a player, and no parallel
   playback system is invented.

   Both designs are canvases inside one fixed root at z-index -3. The permanent black
   Void plate (html::before) is at -1 and the listening veil at -2, both above them,
   so no state can lighten the core. A design change is one opacity dissolve per
   canvas: the incoming plate is drawn before its fade starts, and the accepted CSS
   night background keeps painting underneath throughout, so a dissolve is never an
   empty frame or a black gap.

   No UI of any kind is created. No network, no storage, no audio, no player or
   queue access, no location, no microphone.

   Control (URL only, invisible, unchanged):
     ?voidsky=off   the whole sky is disabled — this file builds nothing.

   Remove: delete this file and its single <script> tag in index.html. */

(function (global, doc) {
  'use strict';

  if (global.VoidSkyVariants) { return; }

  var VERSION = '20261206b';
  var ROOT_FADE_MS = 3000;    /* this layer against the Music presentation */
  var DESIGN_FADE_MS = 3200;  /* one design into another, inside the layer */
  var BREATH_S = 53;          /* one slow, continuous swell of intensity */
  var TAU = Math.PI * 2;

  /* Two plates, two costs. Presence is the sky almost every visitor sees almost
     all of the time, so it is drawn small and rarely: fields this soft lose
     nothing at a third scale, and a drift this slow does not want more than six
     frames a second. Currents keeps the resolution its ribbons were tuned at.
     Neither tier ever loops on a TV, under reduced motion or in lowfx — those get
     one still frame, as before. */
  var DESIGNS = {
    presence: { scale: 0.34, cap: 560, drawMs: 160, stillT: 11.5 },
    currents: { scale: 0.5, cap: 1280, drawMs: 80, stillT: 8.4 }
  };
  var NAMES = ['presence', 'currents'];

  function param(name) {
    try {
      var m = new RegExp('[?&]' + name + '=([^&]*)').exec(global.location.search);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  var running = param('voidsky') !== 'off';

  var root = null;
  var layers = {};      /* name -> { cv, ctx, draws } */
  var showing = '';     /* the design this layer is presenting, '' while yielded */
  var raf = 0;
  var lastDraw = 0;
  var fadeUntil = 0;    /* nonzero only while two plates are still dissolving */
  var lastFlat = null;  /* the tier the plates' transitions were armed for */
  var resizeT = 0;
  var draws = 0;

  global.VoidSkyVariants = {
    version: VERSION,
    active: function () { return running; },
    debug: function () {
      /* `design` is what this layer is presenting right now: null whenever it has
         yielded to Music or been switched off, even though `showing` keeps the
         design it will dissolve back to. */
      var presented = design();
      var d = {
        version: VERSION,
        state: running ? stateName() : 'off',
        design: running && presented ? presented : null,
        fields: running ? FIELDS.length : 0,
        lines: running ? RIBBONS.length : 0,
        built: !!root,
        opacity: root ? root.style.getPropertyValue('opacity') : '',
        suppressed: root ? suppressed() : true,
        loop: raf !== 0, flat: flat(), draws: draws, plates: {}
      };
      for (var i = 0; i < NAMES.length; i++) {
        var L = layers[NAMES[i]];
        d.plates[NAMES[i]] = L && L.cv ? {
          canvas: L.cv.width + 'x' + L.cv.height,
          opacity: L.cv.style.getPropertyValue('opacity'),
          draws: L.draws
        } : null;
      }
      return d;
    }
  };

  if (!running) { return; }

  /* ── Deep Presence ────────────────────────────────────────────────────────
     Very dark navy, near-black and restrained petroleum blue, with one teal and
     one ink field to break the symmetry. No field is a circle a viewer can name:
     each is an ellipse with a long, uneven falloff, and five of them overlap at
     different depths and different speeds. */
  var NAVY = [14, 26, 52];
  var PETROL = [22, 58, 86];
  var DEEP = [18, 40, 70];
  var TEAL = [26, 66, 84];
  var INK = [10, 16, 34];

  /* x, y — resting centre; rx, ry — radii as fractions of width and height;
     a — peak alpha; px, py — drift periods in seconds; pa, pb — the reach of each
     of the two sine families on that axis; sx, sy — swell periods; ph — seed.

     The periods are deliberately incommensurate: no two fields are ever back at
     their resting place at the same moment, so the arrangement does not visibly
     repeat inside a visit, and nothing accumulates or leaves its range. */
  var FIELDS = [
    { x: 0.24, y: 0.30, rx: 0.66, ry: 0.54, tone: PETROL, a: 0.160, px: 236, py: 311, pa: 0.055, pb: 0.030, sx: 61, sy: 83, ph: 0.0 },
    { x: 0.74, y: 0.22, rx: 0.56, ry: 0.46, tone: NAVY, a: 0.180, px: 287, py: 199, pa: 0.048, pb: 0.026, sx: 47, sy: 97, ph: 1.7 },
    { x: 0.56, y: 0.66, rx: 0.72, ry: 0.52, tone: DEEP, a: 0.150, px: 213, py: 263, pa: 0.060, pb: 0.034, sx: 73, sy: 53, ph: 3.1 },
    { x: 0.13, y: 0.79, rx: 0.50, ry: 0.44, tone: TEAL, a: 0.115, px: 329, py: 241, pa: 0.040, pb: 0.022, sx: 89, sy: 67, ph: 4.6 },
    { x: 0.88, y: 0.58, rx: 0.46, ry: 0.58, tone: INK, a: 0.200, px: 263, py: 337, pa: 0.052, pb: 0.030, sx: 103, sy: 71, ph: 2.3 }
  ];

  /* Most of a field is far dimmer than its centre. The tail is what makes the
     overlap read as depth instead of as five discs. */
  var FALLOFF = [[0, 1], [0.34, 0.70], [0.60, 0.30], [0.80, 0.09], [1, 0]];

  function rgba(tone, a) {
    return 'rgba(' + tone[0] + ',' + tone[1] + ',' + tone[2] + ',' + a.toFixed(4) + ')';
  }

  /* Two sine families per axis, one carrying and one three times faster and
     against it: the centre never travels a straight line or a closed loop. */
  function drift(f, axis, t) {
    var p = axis === 'x' ? f.px : f.py;
    var amp = axis === 'x' ? f.pa : f.pb;
    var ph = axis === 'x' ? f.ph : f.ph * 1.9 + 0.7;
    return amp * Math.sin(t * TAU / p + ph)
      + amp * 0.55 * Math.sin(t * TAU / (p * 0.37) - ph * 0.6);
  }

  function drawPresence(c, w, h, t) {
    c.clearRect(0, 0, w, h);
    c.globalCompositeOperation = 'lighter';
    for (var i = 0; i < FIELDS.length; i++) {
      var f = FIELDS[i];
      var cx = (f.x + drift(f, 'x', t)) * w;
      var cy = (f.y + drift(f, 'y', t)) * h;
      /* One swell period per axis, so the outline is always settling: no frame
         repeats the shape of the one before it. */
      var rx = f.rx * w * (1 + 0.09 * Math.sin(t * TAU / f.sx + f.ph));
      var ry = f.ry * h * (1 + 0.07 * Math.sin(t * TAU / f.sy + f.ph * 1.4));
      var a = f.a * (0.80 + 0.20 * Math.sin(t * TAU / (f.sx * 0.83) + f.ph * 2.1));
      if (rx <= 0 || ry <= 0) { continue; }
      c.save();
      c.translate(cx, cy);
      c.scale(1, ry / rx);            /* a circular gradient becomes an ellipse */
      var g = c.createRadialGradient(0, 0, 0, 0, 0, rx);
      for (var k = 0; k < FALLOFF.length; k++) {
        g.addColorStop(FALLOFF[k][0], rgba(f.tone, a * FALLOFF[k][1]));
      }
      c.fillStyle = g;
      c.fillRect(-rx, -rx, rx * 2, rx * 2);
      c.restore();
    }
    c.globalCompositeOperation = 'source-over';
  }

  /* ── Living Currents ──────────────────────────────────────────────────────
     Petroleum blue, turquoise, violet, aubergine and one restrained magenta. Kept
     cool and unsaturated at the source: these add over near-black, and `lighter`
     turns an already-bright hue into a band of neon. */
  var TURQ = [36, 158, 154];
  var VIOL = [104, 88, 196];
  var AUBER = [124, 62, 116];
  var MAGENTA = [174, 66, 126];
  var CURRENT = [24, 92, 124];

  /* Five ribbons, spread from just under the top of the frame to the lower third.
     `y` is the resting line, `amp` how far it swings, `k` how many crests fit
     across the viewport, `sp` the travel in cycles per second — signed, so
     neighbours drift past each other instead of running in formation. `w` is the
     body width as a fraction of height, `a` the master intensity.

     Each ribbon carries a three-stop hue ramp of its own, so a single line is
     already a colour gradient and the crossings read as mixtures, not repeats. */
  var RIBBONS = [
    { y: 0.200, amp: 0.030, k: 1.30, sp: 0.041, ph: 0.9, w: 0.050, a: 0.052, ramp: [CURRENT, TURQ, CURRENT] },
    { y: 0.355, amp: 0.046, k: 1.05, sp: -0.033, ph: 2.4, w: 0.070, a: 0.060, ramp: [TURQ, VIOL, AUBER] },
    { y: 0.520, amp: 0.056, k: 0.85, sp: 0.028, ph: 4.1, w: 0.088, a: 0.068, ramp: [VIOL, MAGENTA, CURRENT] },
    { y: 0.685, amp: 0.038, k: 1.55, sp: -0.046, ph: 1.2, w: 0.062, a: 0.056, ramp: [AUBER, CURRENT, TURQ] },
    { y: 0.840, amp: 0.026, k: 1.85, sp: 0.036, ph: 5.3, w: 0.042, a: 0.034, ramp: [MAGENTA, AUBER, VIOL] }
  ];

  function rampGradient(c, w, ramp, a) {
    var g = c.createLinearGradient(0, 0, w, 0);
    g.addColorStop(0, rgba(ramp[0], a));
    g.addColorStop(0.5, rgba(ramp[1], a));
    g.addColorStop(1, rgba(ramp[2], a));
    return g;
  }

  /* Sin has no wrap point, so the swell never restarts or steps. */
  function breath(r, t) {
    return 0.86 + 0.14 * Math.sin(t * (TAU / BREATH_S) + r.ph);
  }

  /* Two superimposed sine families: a long carrying wave and a shorter fold that
     travels the other way. The fold makes each line lean and un-mechanical; the
     third term is slow enough to only be felt as the shape settling. */
  function traceRibbon(c, w, h, t, r, steps) {
    c.beginPath();
    for (var s = 0; s <= steps; s++) {
      var xr = -0.06 + 1.12 * (s / steps);
      var ph = xr * TAU * r.k + t * TAU * r.sp + r.ph;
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

  var DRAW = { presence: drawPresence, currents: drawCurrents };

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
    root.setAttribute('data-skv', NAMES.join('|'));
    /* Music Mode's sweep and its html-child rule both hide stray roots. These
       inline imports are the same escape the Aperture layer uses. */
    root.style.setProperty('visibility', 'visible', 'important');
    root.style.setProperty('pointer-events', 'none', 'important');
    root.style.setProperty('opacity', '0', 'important');

    for (var i = 0; i < NAMES.length; i++) {
      var L = { cv: doc.createElement('canvas'), ctx: null, draws: 0 };
      L.cv.setAttribute('data-skv-design', NAMES[i]);
      /* Both plates start dark: update() raises the one it has just drawn. */
      L.cv.style.setProperty('opacity', '0', 'important');
      try { L.ctx = L.cv.getContext('2d'); } catch (e) { L.ctx = null; }
      layers[NAMES[i]] = L;
      root.appendChild(L.cv);
    }
    sizeAll();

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

  /* Podcast is the only listening state that keeps a design of its own. It counts
     as active only while the player is running AND the podcast actually owns the
     media session — the same predicate void-sky.js uses — so a Music playback can
     never be mistaken for a podcast. */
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

  /* The three states, in priority order, read only from what the engine publishes.
     An open dialog, reading and typing are idle states: they belong to Presence.
     A podcast panel that is open but silent is idle too — it used to be dark, and
     the entry sky is a better answer to "nothing is playing" than nothing is. */
  function stateName() {
    var r = skyRoot();
    if (!r.classList.contains('sky-live')) { return 'off'; }
    if (r.classList.contains('sky-music')) { return 'music'; }
    if (r.classList.contains('sky-podcast') && podcastPlaying()) { return 'podcast'; }
    return 'idle';
  }

  function design() {
    var s = stateName();
    if (s === 'music' || s === 'off') { return ''; }
    return s === 'podcast' ? 'currents' : 'presence';
  }

  function suppressed() { return design() === ''; }

  function flat() {
    return skyRoot().classList.contains('sky-nofade');
  }

  function nowMs() {
    return global.performance && performance.now ? performance.now() : Date.now();
  }

  function setPlate(name, on) {
    var L = layers[name];
    if (!L || !L.cv) { return; }
    L.cv.style.setProperty('transition',
      flat() ? 'none' : 'opacity ' + DESIGN_FADE_MS + 'ms ease', 'important');
    L.cv.style.setProperty('opacity', on ? '1' : '0', 'important');
  }

  function paint(name, forceStill) {
    var L = layers[name];
    if (!L || !L.ctx) { return; }
    var t = (forceStill || flat()) ? DESIGNS[name].stillT : nowMs() / 1000;
    DRAW[name](L.ctx, L.cv.width, L.cv.height, t);
    L.draws++;
    draws++;
  }

  /* Plates that are neither showing nor dissolving are left exactly as they are:
     hidden behind an opacity of zero, they cost nothing until they are needed. */
  function visiblePlates() {
    var out = [showing];
    if (fadeUntil && nowMs() < fadeUntil) {
      for (var i = 0; i < NAMES.length; i++) {
        if (NAMES[i] !== showing) { out.push(NAMES[i]); }
      }
    }
    return out;
  }

  function update(force) {
    if (!root) { return; }
    var want = design();
    var isFlat = flat();
    var tr = isFlat ? 'none' : 'opacity ' + ROOT_FADE_MS + 'ms ease';
    root.style.setProperty('transition', tr, 'important');
    /* A tier change during a dissolve would otherwise leave a plate animating for a
       visitor who has just asked for no motion, so both plates are re-armed. */
    if (isFlat !== lastFlat) {
      for (var i = 0; i < NAMES.length; i++) { setPlate(NAMES[i], NAMES[i] === showing); }
      lastFlat = isFlat;
    }
    var rootWant = want ? '1' : '0';
    if (force || root.style.getPropertyValue('opacity') !== rootWant) {
      root.style.setProperty('opacity', rootWant, 'important');
    }
    if (want && want !== showing) {
      /* Draw before the dissolve starts. An empty plate fading in is a flash of
         nothing, and a throttled rAF may not arrive for another half second. */
      paint(want, false);
      setPlate(want, true);
      if (showing) {
        setPlate(showing, false);
        fadeUntil = isFlat ? 0 : nowMs() + DESIGN_FADE_MS + 260;
      }
      showing = want;
    }
    syncLoop();
  }

  /* ── canvas plumbing ──────────────────────────────────────────────────── */
  function sizeCanvas(name) {
    var L = layers[name];
    if (!L || !L.cv) { return; }
    var d = DESIGNS[name];
    var vw = Math.max(160, global.innerWidth || 1024);
    var vh = Math.max(120, global.innerHeight || 768);
    /* Low resolution is invisible in a field this soft and keeps a constrained GPU
       cheap; the cap bounds the buffer on very wide displays. */
    var scale = Math.min(d.scale, d.cap / vw);
    var w = Math.max(160, Math.round(vw * scale));
    var h = Math.max(120, Math.round(vh * scale));
    if (L.cv.width !== w || L.cv.height !== h) {
      L.cv.width = w;
      L.cv.height = h;
    }
  }

  function sizeAll() {
    for (var i = 0; i < NAMES.length; i++) { sizeCanvas(NAMES[i]); }
  }

  function syncLoop() {
    var can = !flat() && !doc.hidden && !suppressed() && !!showing;
    if (can && !raf) {
      lastDraw = 0;
      raf = global.requestAnimationFrame(frame);
    } else if (!can && raf) {
      global.cancelAnimationFrame(raf);
      raf = 0;
    }
    if (flat() && !suppressed() && showing) { paint(showing, true); }
  }

  function frame(ts) {
    raf = 0;
    if (doc.hidden || suppressed() || !showing) { return; }
    if (fadeUntil && ts >= fadeUntil) { fadeUntil = 0; }
    var plates = visiblePlates();
    var step = fadeUntil ? Math.min(DESIGNS.presence.drawMs, DESIGNS.currents.drawMs)
      : DESIGNS[showing].drawMs;
    if (ts - lastDraw >= step) {
      lastDraw = ts;
      /* A resize event can arrive with a stale innerWidth, so the box is re-checked
         where it costs nothing: a few integer reads, and only a real size change
         clears a buffer — the draws below always refill it in the same task. */
      sizeAll();
      for (var i = 0; i < plates.length; i++) { paint(plates[i], false); }
    }
    raf = global.requestAnimationFrame(frame);
  }

  /* ── wiring ────────────────────────────────────────────────────────────── */
  function onResize() {
    if (resizeT) { clearTimeout(resizeT); }
    resizeT = setTimeout(function () {
      resizeT = 0;
      sizeAll();
      /* Resizing clears a buffer. Repaint in the same task rather than waiting for
         the next frame: where rAF is throttled (a backgrounded tab, a TV, an old
         Chromium) the sky would otherwise sit visibly empty until it arrives. */
      var plates = visiblePlates();
      for (var i = 0; i < plates.length; i++) { paint(plates[i], false); }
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
