/* Void — idle sky variants (permanent ambient background).
   Four autonomous backdrops for the silent site. A fresh page opening picks one
   at random (never the same one twice in a row when the browser lets us
   remember), and that choice stays for the whole page session: nothing cycles,
   nothing changes while the tab is open. It stays present in idle and while a
   Podcast episode is playing. Music playback temporarily yields the layer;
   pausing or stopping Music restores the same selection. Stopping Podcast also
   returns naturally to the same idle sky.
   The root is a single fixed layer at z-index -3, below the veil and the
   permanent black Void plate, so the core can never be lightened and the
   Aperture, the visualizers and every input target stay untouched.

   No UI of any kind is created. No network, storage beyond one local key, no
   audio, no player or queue access.

   Controls (URL only, invisible):
     ?voidsky=off           the whole sky is disabled — this file builds nothing.
     ?skyvariant=<name>     pin one design for inspection: breathe | currents |
                            awake | layers. A pinned visit does not overwrite
                            the remembered last design.

   Remove: delete this file and its single <script> tag in index.html. */

(function (global, doc) {
  'use strict';

  if (global.VoidSkyVariants) { return; }

  var VERSION = '20261205c';
  var ORDER = ['breathe', 'currents', 'awake', 'layers'];
  var STORE_KEY = 'void-sky-variant-last';
  var FADE_MS = 3000;

  function param(name) {
    try {
      var m = new RegExp('[?&]' + name + '=([^&]*)').exec(global.location.search);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function store() {
    try {
      var s = global.localStorage;
      s.getItem(STORE_KEY);
      return s;
    } catch (e) { return null; }
  }

  /* One draw per fresh opening. A repeated design is only allowed when there is
     no way to remember the previous one (private mode, quota, first visit). */
  function choose() {
    var pin = param('skyvariant');
    if (ORDER.indexOf(pin) >= 0) { return { name: pin, pinned: true }; }
    var s = store(), last = '';
    if (s) { try { last = s.getItem(STORE_KEY) || ''; } catch (e) { last = ''; } }
    var pool = [];
    for (var i = 0; i < ORDER.length; i++) {
      if (ORDER[i] !== last) { pool.push(ORDER[i]); }
    }
    if (!pool.length) { pool = ORDER.slice(0); }
    var name = pool[Math.floor(Math.random() * pool.length)];
    if (s) { try { s.setItem(STORE_KEY, name); } catch (e) {} }
    return { name: name, pinned: false };
  }

  var running = param('voidsky') !== 'off';
  var pick = running ? choose() : { name: '', pinned: false };
  var current = pick.name;

  var root = null;
  var cv = null;
  var ctx = null;
  var raf = 0;
  var lastDraw = 0;
  var resizeT = 0;
  var nodes = [];
  var nodesW = 0;
  var nodesH = 0;

  global.VoidSkyVariants = {
    version: VERSION,
    names: ORDER.slice(0),
    current: function () { return current || null; },
    pinned: function () { return !!pick.pinned; }
  };

  if (!running) { return; }

  /* ── styles ─────────────────────────────────────────────────────────────── */
  var CSS = [
    '#skv-root{position:fixed;top:0;right:0;bottom:0;left:0;z-index:-3;pointer-events:none;}',
    '#skv-root .skv-v{position:absolute;top:0;right:0;bottom:0;left:0;}',
    '#skv-root .skv-abs{position:absolute;top:0;right:0;bottom:0;left:0;}',
    '#skv-root .skv-bleed{position:absolute;top:-7%;right:-7%;bottom:-7%;left:-7%;backface-visibility:hidden;}',
    '#skv-root canvas{position:absolute;top:0;left:0;width:100%;height:100%;display:block;}',

    /* 1 · Breathing Sky — one slow swell around the Void, a deeper plum tide rising from below. */
    '#skv-root .skv-b1{background:radial-gradient(120% 92% at 50% 42%, rgba(56,78,122,.13), rgba(32,48,84,.06) 46%, rgba(0,0,0,0) 74%);animation:skv-breathe-a 46s ease-in-out infinite;}',
    '#skv-root .skv-b2{background:radial-gradient(96% 72% at 50% 106%, rgba(94,64,106,.12), rgba(46,32,56,.05) 52%, rgba(0,0,0,0) 72%);animation:skv-breathe-b 58s ease-in-out infinite;}',
    '#skv-root .skv-b3{background:radial-gradient(74% 70% at 50% 46%, rgba(0,0,0,0) 38%, rgba(0,0,0,.16) 100%);animation:skv-breathe-d 64s ease-in-out infinite;}',
    '@keyframes skv-breathe-a{0%,100%{transform:scale(.972);opacity:.6}50%{transform:scale(1.05);opacity:1}}',
    '@keyframes skv-breathe-b{0%,100%{transform:scale(1.05) translate3d(0,0,0);opacity:.55}50%{transform:scale(.985) translate3d(0,-1.5%,0);opacity:.95}}',
    '@keyframes skv-breathe-d{0%,100%{transform:scale(.985);opacity:.34}50%{transform:scale(1.02);opacity:.72}}',

    /* 4 · Organic Layers — four broad, very slow fields sliding past each other. */
    '#skv-root .skv-l1{background:linear-gradient(112deg, rgba(0,0,0,0) 6%, rgba(36,58,98,.16) 34%, rgba(36,58,98,.055) 56%, rgba(0,0,0,0) 80%);background-size:170% 150%;background-position:0% 18%;animation:skv-wave-1 120s ease-in-out infinite alternate;}',
    '#skv-root .skv-l2{background:linear-gradient(68deg, rgba(0,0,0,0) 8%, rgba(86,58,98,.14) 40%, rgba(86,58,98,.05) 64%, rgba(0,0,0,0) 88%);background-size:164% 160%;background-position:100% 70%;animation:skv-wave-2 150s ease-in-out infinite alternate;}',
    '#skv-root .skv-l3{background:radial-gradient(82% 62% at 15% 76%, rgba(32,54,92,.17), rgba(0,0,0,0) 66%);animation:skv-wave-3 100s ease-in-out infinite alternate;}',
    '#skv-root .skv-l4{background:radial-gradient(70% 56% at 85% 18%, rgba(98,68,60,.08), rgba(0,0,0,0) 70%);animation:skv-wave-4 135s ease-in-out infinite alternate;}',
    '@keyframes skv-wave-1{from{transform:translate3d(-3%,1%,0) scale(1.03)}to{transform:translate3d(3%,-2%,0) scale(1.09)}}',
    '@keyframes skv-wave-2{from{transform:translate3d(2%,2%,0) scale(1.06)}to{transform:translate3d(-4%,-3%,0) scale(1.12)}}',
    '@keyframes skv-wave-3{from{transform:translate3d(-2%,-1%,0) scale(1.02)}to{transform:translate3d(2%,2%,0) scale(1.07)}}',
    '@keyframes skv-wave-4{from{transform:translate3d(1%,-2%,0) scale(1.04)}to{transform:translate3d(-2%,1%,0) scale(1.10)}}',

    /* Reduced motion / TV / lowfx: the tier already suppresses its own drift; these
       fields hold still and the canvases draw a single still frame (JS side). */
    'html.sky-nofade #skv-root .skv-b1,html.sky-nofade #skv-root .skv-b2,html.sky-nofade #skv-root .skv-b3,',
    'html.sky-nofade #skv-root .skv-l1,html.sky-nofade #skv-root .skv-l2,html.sky-nofade #skv-root .skv-l3,html.sky-nofade #skv-root .skv-l4{animation:none!important;}'
  ].join('');

  /* ── layer construction (only the chosen design ever exists) ────────────── */
  function el(tag, cls) {
    var n = doc.createElement(tag);
    if (cls) { n.className = cls; }
    return n;
  }

  function build() {
    var style = doc.createElement('style');
    style.id = 'skv-style';
    style.appendChild(doc.createTextNode(CSS));
    (doc.head || doc.documentElement).appendChild(style);

    root = el('div', '');
    root.id = 'skv-root';
    root.setAttribute('aria-hidden', 'true');
    root.setAttribute('data-skv', current);
    /* Music Mode's sweep and its html-child rule both hide stray roots. These
       inline imports are the same escape the Aperture layer uses. */
    root.style.setProperty('visibility', 'visible', 'important');
    root.style.setProperty('pointer-events', 'none', 'important');
    root.style.setProperty('opacity', '0', 'important');

    var v = el('div', 'skv-v skv-v-' + current);
    root.appendChild(v);

    if (current === 'breathe') {
      v.appendChild(el('div', 'skv-bleed skv-b1'));
      v.appendChild(el('div', 'skv-bleed skv-b2'));
      v.appendChild(el('div', 'skv-bleed skv-b3'));
    } else if (current === 'layers') {
      v.appendChild(el('div', 'skv-bleed skv-l1'));
      v.appendChild(el('div', 'skv-bleed skv-l2'));
      v.appendChild(el('div', 'skv-bleed skv-l3'));
      v.appendChild(el('div', 'skv-bleed skv-l4'));
    } else {
      cv = el('canvas', '');
      v.appendChild(cv);
      try { ctx = cv.getContext('2d'); } catch (e) { ctx = null; }
      sizeCanvas();
    }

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
    /* sky-rest also represents dialogs, reading and typing. Those remain idle
       site states for the ambient sky. Only Music owns the presentation and
       hides this layer; an actively playing Podcast keeps it. */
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
  function hasCanvas() { return current === 'currents' || current === 'awake'; }

  function sizeCanvas() {
    if (!cv) { return; }
    var w = Math.max(160, Math.round((global.innerWidth || 1024) * 0.5));
    var h = Math.max(120, Math.round((global.innerHeight || 768) * 0.5));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    if (current === 'awake') { buildNodes(w, h); }
  }

  function drawStill() {
    if (!ctx) { return; }
    if (current === 'currents') { drawCurrents(ctx, cv.width, cv.height, 7.2); }
    else if (current === 'awake') { drawAwake(ctx, cv.width, cv.height, 9.4); }
  }

  function syncLoop() {
    var can = !!root && hasCanvas() && !flat() && !doc.hidden && !suppressed();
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
    if (ts - lastDraw >= 100) {
      lastDraw = ts;
      if (current === 'currents') { drawCurrents(ctx, cv.width, cv.height, ts / 1000); }
      else { drawAwake(ctx, cv.width, cv.height, ts / 1000); }
    }
    raf = global.requestAnimationFrame(frame);
  }

  /* ── 2 · Living Currents ─────────────────────────────────────────────────
     Five broad ribbons of petrol blue and aubergine light drawing themselves
     across the dark. Two strokes each: a wide soft body and a thin core. */
  var CURRENTS = [
    { y: 0.30, amp: 0.040, k: 1.6, sp: 0.055, ph: 0.4, w: 0.060, a: 0.070, tone: [66, 88, 132] },
    { y: 0.47, amp: 0.055, k: 1.2, sp: -0.042, ph: 1.9, w: 0.080, a: 0.058, tone: [90, 68, 110] },
    { y: 0.64, amp: 0.048, k: 1.8, sp: 0.036, ph: 3.3, w: 0.070, a: 0.055, tone: [48, 70, 108] },
    { y: 0.78, amp: 0.036, k: 1.4, sp: -0.060, ph: 4.8, w: 0.052, a: 0.050, tone: [98, 76, 102] },
    { y: 0.18, amp: 0.030, k: 2.0, sp: 0.048, ph: 5.6, w: 0.048, a: 0.044, tone: [58, 80, 120] }
  ];

  function traceRibbon(c, w, h, t, r, steps) {
    c.beginPath();
    for (var s = 0; s <= steps; s++) {
      var xr = -0.05 + 1.1 * (s / steps);
      var wave = Math.sin(xr * Math.PI * 2 * r.k + t * Math.PI * 2 * r.sp + r.ph);
      var fold = Math.sin(xr * Math.PI * 4.6 - t * Math.PI * 2 * r.sp * 1.7 + r.ph * 0.6) * 0.26;
      var x = xr * w;
      var y = (r.y + r.amp * (wave + fold)) * h;
      if (s === 0) { c.moveTo(x, y); } else { c.lineTo(x, y); }
    }
  }

  function drawCurrents(c, w, h, t) {
    c.clearRect(0, 0, w, h);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    for (var i = 0; i < CURRENTS.length; i++) {
      var r = CURRENTS[i];
      c.globalCompositeOperation = 'source-over';
      traceRibbon(c, w, h, t, r, 34);
      c.lineWidth = Math.max(2, r.w * h);
      c.strokeStyle = 'rgba(' + r.tone[0] + ',' + r.tone[1] + ',' + r.tone[2] + ',' + (r.a * 0.55).toFixed(3) + ')';
      c.stroke();
      c.globalCompositeOperation = 'lighter';
      traceRibbon(c, w, h, t, r, 34);
      c.lineWidth = Math.max(1, h * 0.0045);
      c.strokeStyle = 'rgba(' + r.tone[0] + ',' + r.tone[1] + ',' + r.tone[2] + ',' + Math.min(0.2, r.a * 1.8).toFixed(3) + ')';
      c.stroke();
    }
    c.globalCompositeOperation = 'source-over';
  }

  /* ── 3 · Awake Sky ───────────────────────────────────────────────────────
     A loose constellation drifting open: small cool points, faint threads that
     appear only while two points are near, each point breathing on its own. */
  function rng(seed) {
    var s = (seed >>> 0) || 1;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  function buildNodes(w, h) {
    if (nodesW === w && nodesH === h && nodes.length) { return; }
    nodesW = w; nodesH = h;
    nodes = [];
    var rand = rng((w * 73856093) ^ (h * 19349663));
    var count = Math.round((w * h) / 20000);
    count = Math.max(14, Math.min(28, count));
    for (var i = 0; i < count; i++) {
      nodes.push({
        x: 0.04 + rand() * 0.92,
        y: 0.06 + rand() * 0.88,
        ax: 0.006 + rand() * 0.014,
        ay: 0.006 + rand() * 0.016,
        px: 34 + rand() * 56,
        py: 40 + rand() * 70,
        ph: rand() * Math.PI * 2,
        r: 1.0 + rand() * 1.2,
        a: 0.14 + rand() * 0.18
      });
    }
  }

  function drawAwake(c, w, h, t) {
    c.clearRect(0, 0, w, h);
    buildNodes(w, h);
    var i, n, j, m, xs = [], ys = [];
    for (i = 0; i < nodes.length; i++) {
      n = nodes[i];
      xs[i] = (n.x + n.ax * Math.sin(t / n.px * Math.PI * 2 + n.ph)) * w;
      ys[i] = (n.y + n.ay * Math.cos(t / n.py * Math.PI * 2 + n.ph * 1.7)) * h;
    }
    var limit = Math.min(w, h) * 0.16;
    c.globalCompositeOperation = 'lighter';
    c.lineWidth = 0.8;
    for (i = 0; i < nodes.length; i++) {
      for (j = i + 1; j < nodes.length; j++) {
        var dx = xs[i] - xs[j], dy = ys[i] - ys[j];
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d >= limit) { continue; }
        c.beginPath();
        c.moveTo(xs[i], ys[i]);
        c.lineTo(xs[j], ys[j]);
        c.strokeStyle = 'rgba(96,120,168,' + ((1 - d / limit) * 0.055).toFixed(3) + ')';
        c.stroke();
      }
    }
    for (i = 0; i < nodes.length; i++) {
      n = nodes[i];
      m = 0.72 + 0.28 * Math.sin(t * 0.35 + n.ph);
      c.beginPath();
      c.arc(xs[i], ys[i], n.r, 0, Math.PI * 2);
      c.fillStyle = 'rgba(126,148,196,' + (n.a * m).toFixed(3) + ')';
      c.fill();
    }
    c.globalCompositeOperation = 'source-over';
  }

  /* ── wiring ────────────────────────────────────────────────────────────── */
  function onResize() {
    if (resizeT) { clearTimeout(resizeT); }
    resizeT = setTimeout(function () {
      resizeT = 0;
      sizeCanvas();
      if (flat()) { drawStill(); }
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
