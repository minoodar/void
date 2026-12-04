/* Void — Living Sky engine.
   One clock-driven atmosphere (four phases, pre-rain twilight), bounded
   time-seeded drift, and three listening states (idle / music / podcast).

   Read-only by design: it reads `new Date()`, the public predicates of
   VoidMusic / VoidPodcastPlayer and the lifecycle events the players already
   broadcast. It owns no audio, no queue, no playback state, no location, no
   microphone and no network request. There is no per-frame loop: one scheduled
   tick writes one background string, and CSS interpolates from there.

   Everything is gated behind .sky-live on <html>. Without this file — or with
   ?voidsky=off — the accepted static Night sky paints untouched. */
(function (global, doc) {
  'use strict';
  if (global.VoidSky) return;

  var ROOT = doc.documentElement;

  /* ── Tuning ───────────────────────────────────────────────────────────────
     TICK_LIVE: the atmosphere has 42s of CSS dissolve to cover, so a tick every
     45s keeps one dissolve always in flight — the sky is alive without ever being
     redrawn per frame. One tick costs one inline style write plus one composited
     opacity transition (measured: 2 recalcs, no layout, ~0.2ms script).
     TICK_FLAT: reduced-motion / TV / lowfx get no dissolve at all, so the same
     cadence would only buy repaints with nothing to interpolate. */
  var TICK_LIVE = 45000;
  var TICK_FLAT = 300000;
  var FADE_S = 42;
  var SWAP_HOLD = 950;      /* direct Music↔Podcast handoff: clear, then restore */
  var VEIL_FADE = 2400;     /* mirrors the 2.4s veil transition in void-glass.css */
  var CONFIRM_MS = 260;     /* one bounded re-read before the veil is released */
  var RESIZE_HOLD = 400;

  /* ── Palettes ─────────────────────────────────────────────────────────────
     Night is the accepted Step 2 sky verbatim, so the living sky starts from the
     value production already ships. The others stay in the same register: misty
     slate, rain blue, overcast grey-violet, muted lavender, one restrained warm
     corner. No phase reaches high-key daylight. */
  var PALETTES = {
    night: {
      base: { cx: 50, cy: 42, stops: [[5, 7, 20], [2, 3, 10], [1, 2, 8]], at: [0, 58, 100] },
      washes: [
        { size: '52% 40%', cx: 90, cy: 46, rgb: [38, 66, 110], a: .17, stop: 70 },
        { size: '46% 34%', cx: 10, cy: 10, rgb: [30, 48, 86], a: .15, stop: 70 },
        { size: '64% 44%', cx: 50, cy: 108, rgb: [122, 86, 42], a: .12, stop: 72 }
      ]
    },
    dawn: {
      base: { cx: 50, cy: 43, stops: [[10, 13, 27], [7, 10, 20], [4, 6, 13]], at: [0, 57, 100] },
      washes: [
        { size: '52% 40%', cx: 90, cy: 46, rgb: [96, 92, 138], a: .13, stop: 70 },
        { size: '46% 34%', cx: 10, cy: 10, rgb: [44, 74, 120], a: .15, stop: 70 },
        { size: '64% 44%', cx: 50, cy: 108, rgb: [128, 92, 66], a: .10, stop: 72 }
      ]
    },
    day: {
      base: { cx: 50, cy: 43, stops: [[15, 20, 32], [10, 14, 24], [6, 8, 17]], at: [0, 58, 100] },
      washes: [
        { size: '52% 40%', cx: 90, cy: 46, rgb: [112, 128, 150], a: .13, stop: 70 },
        { size: '46% 34%', cx: 10, cy: 10, rgb: [86, 82, 116], a: .12, stop: 70 },
        { size: '64% 44%', cx: 50, cy: 108, rgb: [48, 78, 116], a: .13, stop: 72 }
      ]
    },
    'sunset-twilight': {
      base: { cx: 50, cy: 43, stops: [[13, 17, 34], [8, 11, 24], [4, 5, 13]], at: [0, 57, 100] },
      washes: [
        { size: '52% 40%', cx: 90, cy: 46, rgb: [44, 74, 120], a: .18, stop: 70 },
        { size: '46% 34%', cx: 10, cy: 10, rgb: [78, 68, 106], a: .15, stop: 70 },
        { size: '64% 44%', cx: 50, cy: 108, rgb: [146, 98, 60], a: .11, stop: 72 }
      ]
    }
  };

  /* Full-strength anchors on the 24h circle; between them the sky is a
     smoothstep blend, so no hour ever "switches". Phase ids are the names §3 of
     the Step 3 authorization uses: Dawn / Day / Sunset-Twilight / Night. */
  var ANCHORS = [
    { h: 1.5, id: 'night' },
    { h: 6, id: 'dawn' },
    { h: 12.5, id: 'day' },
    { h: 19, id: 'sunset-twilight' }
  ];

  /* ── Small maths ────────────────────────────────────────────────────────── */
  function hash32(n) {
    n = (n ^ 61) ^ (n >>> 16);
    n = (n + (n << 3)) | 0;
    n = n ^ (n >>> 4);
    n = Math.imul(n, 0x27d4eb2d);
    n = n ^ (n >>> 15);
    return n >>> 0;
  }
  /* Deterministic unit value for (slot, index): same clock reading, same output. */
  function unit(slot, i) {
    return (hash32(Math.imul(slot, 2654435761) + Math.imul(i, 40503) + 11) % 100000) / 100000;
  }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smooth(t) { return t * t * (3 - 2 * t); }
  function rgb(c) { return 'rgb(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ')'; }
  function mixc(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
  function round1(n) { return Math.round(n * 10) / 10; }
  function round3(n) { return Math.round(n * 1000) / 1000; }

  function phaseId(minutes) {
    var i, a, b, start, end, m = minutes;
    for (i = 0; i < ANCHORS.length; i++) {
      a = ANCHORS[i];
      b = ANCHORS[(i + 1) % ANCHORS.length];
      start = a.h * 60;
      end = b.h * 60;
      if (end <= start) end += 1440;
      if (m < start && end > 1440) m += 1440;
      if (m >= start && m < end) return a.id;
      m = minutes;
    }
    return ANCHORS[0].id;
  }

  function skyAt(minutes) {
    var i, a, b, start, end, m, t;
    for (i = 0; i < ANCHORS.length; i++) {
      a = ANCHORS[i];
      b = ANCHORS[(i + 1) % ANCHORS.length];
      start = a.h * 60;
      end = b.h * 60;
      if (end <= start) end += 1440;
      m = minutes;
      if (m < start && end > 1440) m += 1440;
      if (m < start || m >= end) continue;
      t = smooth((m - start) / (end - start));
      return blend(PALETTES[a.id], PALETTES[b.id], t);
    }
    return blend(PALETTES.night, PALETTES.night, 0);
  }

  function blend(A, B, t) {
    var out = { base: { cx: lerp(A.base.cx, B.base.cx, t), cy: lerp(A.base.cy, B.base.cy, t), at: A.base.at, stops: [] }, washes: [] }, i;
    for (i = 0; i < A.base.stops.length; i++) out.base.stops.push(mixc(A.base.stops[i], B.base.stops[i], t));
    for (i = 0; i < A.washes.length; i++) {
      out.washes.push({
        size: A.washes[i].size,
        cx: lerp(A.washes[i].cx, B.washes[i].cx, t),
        cy: lerp(A.washes[i].cy, B.washes[i].cy, t),
        rgb: mixc(A.washes[i].rgb, B.washes[i].rgb, t),
        a: lerp(A.washes[i].a, B.washes[i].a, t),
        stop: lerp(A.washes[i].stop, B.washes[i].stop, t)
      });
    }
    return out;
  }

  /* ── Composition ──────────────────────────────────────────────────────────
     Drift is bounded micro-variation on the wash plates only: ±1.2% of position
     and ±0.012 of alpha, seeded by the current tick slot. Nothing accumulates,
     nothing leaves its range, and the core geometry never moves. */
  var DRIFT_POS = 1.2;
  var DRIFT_ALPHA = 0.012;

  function washString(w, seed, i, driftOn) {
    var dx = 0, dy = 0, da = 0;
    if (driftOn) {
      dx = (unit(seed, i * 3 + 1) - 0.5) * 2 * DRIFT_POS;
      dy = (unit(seed, i * 3 + 2) - 0.5) * 2 * DRIFT_POS;
      da = (unit(seed, i * 3 + 3) - 0.5) * 2 * DRIFT_ALPHA;
    }
    var a = Math.max(0, Math.min(0.26, w.a + da));
    return 'radial-gradient(' + w.size + ' at ' + round1(w.cx + dx) + '% ' + round1(w.cy + dy) + '%, ' +
      'rgba(' + Math.round(w.rgb[0]) + ',' + Math.round(w.rgb[1]) + ',' + Math.round(w.rgb[2]) + ',' + round3(a) + '), ' +
      'transparent ' + round1(w.stop) + '%)';
  }

  function baseString(b, seed, driftOn) {
    var dx = 0, dy = 0;
    if (driftOn) {
      dx = (unit(seed, 91) - 0.5) * 0.8;
      dy = (unit(seed, 92) - 0.5) * 0.6;
    }
    return 'radial-gradient(circle at ' + round1(b.cx + dx) + '% ' + round1(b.cy + dy) + '%, ' +
      rgb(b.stops[0]) + ' ' + b.at[0] + '%, ' + rgb(b.stops[1]) + ' ' + round1(b.at[1]) + '%, ' + rgb(b.stops[2]) + ' ' + b.at[2] + '%)';
  }

  /* ── Engine ─────────────────────────────────────────────────────────────── */
  var runtime = {
    on: false, timer: 0, swapT: 0, shapeT: 0, confirmT: 0, resizeT: 0, slot: 0, buf: '', last: '',
    state: '', veil: '', flat: false, compact: false, minutes: 0, phase: 'night',
    paints: 0, clock: null, schedMs: 0
  };

  function param(name) {
    try {
      var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(global.location.search || '');
      return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
    } catch (e) { return ''; }
  }

  function nowMinutes() {
    if (runtime.clock !== null && runtime.clock !== undefined) return runtime.clock;
    var d = new Date();
    return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  }

  function setClass(name, want) {
    try { ROOT.classList.toggle(name, !!want); } catch (e) {}
  }

  function reducedMotion() {
    try {
      var mq = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)');
      return !!(mq && mq.matches);
    } catch (e) { return false; }
  }

  function tierFlags() {
    var lowfx = false, tv = false;
    try {
      lowfx = ROOT.classList.contains('void-lowfx') ||
        !!(global.VoidTv && global.VoidTv.lowfx && global.VoidTv.lowfx());
      tv = ROOT.classList.contains('void-tv') ||
        !!(global.VoidTv && global.VoidTv.tv);
    } catch (e) {}
    runtime.flat = reducedMotion() || lowfx || tv;
    try { runtime.compact = (global.innerWidth || 1280) <= 520; } catch (e) { runtime.compact = false; }
    setClass('sky-nofade', runtime.flat);
    try { ROOT.style.setProperty('--sky-fade', FADE_S + 's'); } catch (e) {}
  }

  /* One timer, always at the current tier's cadence. A tier flip mid-session
     (resize, void:lowfx, refresh) reschedules instead of leaving the old period
     in place, so debugState().tickMs describes what is actually scheduled. */
  function timerMs() { return runtime.flat ? TICK_FLAT : TICK_LIVE; }
  function schedule() {
    if (runtime.timer) { clearInterval(runtime.timer); runtime.timer = 0; }
    runtime.schedMs = timerMs();
    runtime.timer = setInterval(tick, runtime.schedMs);
  }
  function syncTimer() {
    if (runtime.on && runtime.timer && runtime.schedMs !== timerMs()) schedule();
  }

  function compose() {
    var minutes = nowMinutes();
    runtime.minutes = minutes;
    runtime.phase = phaseId(minutes);
    var sky = skyAt(minutes);
    var seed = runtime.flat ? Math.floor(minutes / 60) : Math.floor(Date.now() / TICK_LIVE);
    runtime.slot = seed;
    var driftOn = !runtime.flat;
    var list = sky.washes;
    if (runtime.compact) list = [sky.washes[0], sky.washes[2]];
    var out = '', i;
    for (i = 0; i < list.length; i++) out += (i ? ', ' : '') + washString(list[i], seed, i, driftOn);
    return { washes: out, base: baseString(sky.base, seed, driftOn) };
  }

  /* Double buffer: write the hidden plate, then let one opacity transition carry
     the sky across. An unchanged string is not written at all. */
  function paint(sky) {
    if (sky.washes === runtime.last) return false;
    var showA = runtime.buf !== 'a';
    try {
      ROOT.style.setProperty(showA ? '--sky-wash-a' : '--sky-wash-b', sky.washes);
      ROOT.style.setProperty('--sky-base', sky.base);
      /* The accepted static stack keeps its own baked-in washes; once the engine
         is live the plates own them, so the body background is the plain
         vignette. Removing these two properties restores Step 2 exactly. */
      ROOT.style.setProperty('--sky-bg', 'var(--sky-base)');
    } catch (e) { return false; }
    setClass('sky-a', showA);
    setClass('sky-b', !showA);
    runtime.buf = showA ? 'a' : 'b';
    runtime.last = sky.washes;
    runtime.paints++;
    return true;
  }

  function tick() {
    if (!runtime.on) return;
    paint(compose());
  }

  /* ── Listening states ─────────────────────────────────────────────────────
     Events are only doorbells; the truth is always read back from the canonical
     public predicates, so a missed or duplicated event cannot desync the sky. */
  function podcastPlaying() {
    var pp = global.VoidPodcastPlayer;
    if (pp && typeof pp.getState === 'function') {
      try {
        var s = pp.getState();
        if (s) return !!(s.active && s.playing);
      } catch (e) {}
    }
    return runtime.podcastHint === true;
  }

  function evaluate() {
    var VM = global.VoidMusic;
    if (!VM || typeof VM.getState !== 'function') return '';
    var owner = null, playing = false;
    try { owner = typeof VM.sessionOwner === 'function' ? VM.sessionOwner() : null; } catch (e) {}
    try {
      var ms = VM.getState();
      playing = !!(ms && ms.playing);
    } catch (e) { playing = false; }
    if (playing && owner === 'music') return 'music';
    if (owner === 'guest' && podcastPlaying()) return 'podcast';
    return '';
  }

  function setVeil(next) {
    if (next === runtime.veil) return;
    var prev = runtime.veil;
    runtime.veil = next;
    if (runtime.swapT) { clearTimeout(runtime.swapT); runtime.swapT = 0; }
    if (runtime.shapeT) { clearTimeout(runtime.shapeT); runtime.shapeT = 0; }
    if (!next) {
      /* The gradient lives on the shape class and the fade on .sky-veil-on, so a
         synchronous cleanup would blank the plate in one frame and turn a 2.4s
         dissolve into a snap. Let the shape outlive the flag by the fade. */
      setClass('sky-veil-swap', false);
      setClass('sky-veil-on', false);
      if (runtime.flat) {
        setClass('sky-music', false);
        setClass('sky-podcast', false);
        return;
      }
      runtime.shapeT = setTimeout(function () {
        runtime.shapeT = 0;
        if (runtime.veil) return;
        setClass('sky-music', false);
        setClass('sky-podcast', false);
      }, VEIL_FADE);
      return;
    }
    if (!prev || runtime.flat) {
      setClass('sky-music', next === 'music');
      setClass('sky-podcast', next === 'podcast');
      setClass('sky-veil-on', true);
      return;
    }
    /* Both veils are opaque at that instant, so the gradient must not be swapped
       under the plate: fade the plate out first, then restore the new shape. */
    setClass('sky-veil-swap', true);
    setClass('sky-veil-on', false);
    runtime.swapT = setTimeout(function () {
      runtime.swapT = 0;
      if (!runtime.on || runtime.veil !== next) return;
      setClass('sky-veil-swap', false);
      setClass('sky-music', next === 'music');
      setClass('sky-podcast', next === 'podcast');
      setClass('sky-veil-on', true);
    }, SWAP_HOLD);
  }

  function applyState(force) {
    var next = evaluate();
    if (next === runtime.state && !force) return;
    /* An event can land in the instant the shipped player swaps its audio element for
       the next track, when getState() reports no audio while nothing was ever paused,
       and no further event follows. A move toward idle is therefore confirmed once,
       shortly, before the veil is released; a move into a listening state is taken
       immediately. The clock is still read fresh on release, never reused. */
    if (!next && runtime.state && !force && !runtime.confirmT) {
      runtime.confirmT = setTimeout(function () {
        runtime.confirmT = 0;
        if (runtime.on) applyState(true);
      }, CONFIRM_MS);
      return;
    }
    if (runtime.confirmT) { clearTimeout(runtime.confirmT); runtime.confirmT = 0; }
    var was = runtime.state;
    runtime.state = next;
    setVeil(next);
    if (was && !next) tick();  /* back to idle: read the current clock, never a stale palette */
  }

  /* ── Wiring ─────────────────────────────────────────────────────────────── */
  var bound = [];
  function on(target, name, fn, capture) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(name, fn, !!capture);
    bound.push([target, name, fn, !!capture]);
  }
  function offAll() {
    for (var i = 0; i < bound.length; i++) {
      try { bound[i][0].removeEventListener(bound[i][1], bound[i][2], bound[i][3]); } catch (e) {}
    }
    bound = [];
  }

  function onVisible() {
    if (doc.visibilityState && doc.visibilityState !== 'visible') {
      if (runtime.timer) { clearInterval(runtime.timer); runtime.timer = 0; runtime.schedMs = 0; }
      return;
    }
    applyState(true);
    tick();
    if (!runtime.timer && runtime.on) schedule();
  }

  function onResize() {
    if (runtime.resizeT) clearTimeout(runtime.resizeT);
    runtime.resizeT = setTimeout(function () {
      runtime.resizeT = 0;
      var wasCompact = runtime.compact;
      tierFlags();
      syncTimer();
      if (wasCompact !== runtime.compact || runtime.flat) { runtime.last = ''; tick(); }
    }, RESIZE_HOLD);
  }

  var wake = function () { applyState(false); };

  function start() {
    if (runtime.on) return false;
    runtime.on = true;
    tierFlags();
    setClass('sky-live', true);
    tick();
    applyState(false);
    schedule();
    on(global, 'voidmusic:playing', wake);
    on(global, 'voidmusic:ownerchange', wake);
    on(global, 'voidmusic:mode', wake);
    on(global, 'voidmusic:track', wake);
    on(global, 'podcast:playing', function (e) {
      runtime.podcastHint = !!(e && e.detail && e.detail.playing);
      wake();
    });
    on(global, 'podcast:episode', function (e) {
      var d = (e && e.detail) || {};
      runtime.podcastHint = !!(d.playing && d.active);
      wake();
    });
    on(doc, 'void:lowfx', function () { tierFlags(); syncTimer(); runtime.last = ''; tick(); });
    on(doc, 'visibilitychange', onVisible);
    on(global, 'pagehide', stop);
    on(global, 'resize', onResize);
    on(global, 'orientationchange', onResize);
    return true;
  }

  function stop() {
    if (runtime.timer) { clearInterval(runtime.timer); runtime.timer = 0; }
    runtime.schedMs = 0;
    if (runtime.swapT) { clearTimeout(runtime.swapT); runtime.swapT = 0; }
    if (runtime.shapeT) { clearTimeout(runtime.shapeT); runtime.shapeT = 0; }
    if (runtime.confirmT) { clearTimeout(runtime.confirmT); runtime.confirmT = 0; }
    if (runtime.resizeT) { clearTimeout(runtime.resizeT); runtime.resizeT = 0; }
    offAll();
    runtime.on = false;
    runtime.state = '';
    runtime.veil = '';
    runtime.buf = '';
    runtime.last = '';
    setClass('sky-live', false);
    setClass('sky-a', false);
    setClass('sky-b', false);
    setClass('sky-music', false);
    setClass('sky-podcast', false);
    setClass('sky-veil-on', false);
    setClass('sky-veil-swap', false);
    setClass('sky-nofade', false);
    try {
      ROOT.style.removeProperty('--sky-wash-a');
      ROOT.style.removeProperty('--sky-wash-b');
      ROOT.style.removeProperty('--sky-base');
      ROOT.style.removeProperty('--sky-bg');
      ROOT.style.removeProperty('--sky-fade');
    } catch (e) {}
  }

  function clockOverride() {
    var raw = param('voidclock');
    if (!raw) return null;
    var m = /^(\d{1,2})(?::(\d{1,2}))?$/.exec(raw);
    if (!m) return null;
    var h = parseInt(m[1], 10), mi = m[2] ? parseInt(m[2], 10) : 0;
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }

  var disabled = param('voidsky') === 'off';
  /* ?voidclock=HH:MM pins the reading before the first paint, so a phase can be
     reproduced exactly the way a report states it. Absent, the real clock rules. */
  var bootClock = clockOverride();
  if (bootClock !== null) runtime.clock = bootClock;
  global.VoidSky = {
    version: '20261201',
    start: function () { return disabled ? false : start(); },
    stop: stop,
    refresh: function () {
      /* Re-derive the tier here too: an orientation or viewport change that the
         resize path has not settled yet must not leave a stale compact state. */
      if (runtime.on) { tierFlags(); syncTimer(); }
      runtime.last = '';
      tick();
      applyState(false);
    },
    setClock: function (v) { runtime.clock = (v === null || v === undefined) ? null : Number(v); tick(); },
    debugState: function () {
      return {
        live: ROOT.classList.contains('sky-live'),
        enabled: !disabled,
        state: runtime.state,
        veil: runtime.veil,
        phase: runtime.phase,
        minutes: Math.round(runtime.minutes),
        buffer: runtime.buf,
        flat: runtime.flat,
        compact: runtime.compact,
        drift: !runtime.flat,
        slot: runtime.slot,
        paints: runtime.paints,
        tickMs: runtime.schedMs || (runtime.flat ? TICK_FLAT : TICK_LIVE),
        fadeS: FADE_S,
        /* 1 while a move toward idle is awaiting its single confirmation re-read. */
        pending: runtime.confirmT ? 1 : 0,
        overridden: runtime.clock !== null && runtime.clock !== undefined
      };
    }
  };

  if (!disabled) start();
})(window, document);
