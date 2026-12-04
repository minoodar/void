/* Aperture Filaments — inner-Void host layer. Prototype only.
   NOT production code: no worktree file imports this, and it is served only by the
   sandbox transport.

   What lives where: the AI identity (geometry, the four forms, presence states, the
   0.12 Hz breathing, the 1.8 s media withdrawal) lives in void-filaments.js, a port of
   the Mother AI reference. This file is only its host. It owns four things and nothing
   else: the canvas, the core measurement taken from the approved Living Sky tokens, the
   clip that keeps every stroke inside the black aperture, and the frame budget.

   The previous version of this file drew an external corona — filaments in a shell from
   1.02 to 2.10 core radii, clipped to the region *outside* the black disc. That model is
   retired: the identity now lives inside the aperture, and the host clips to the inside
   of the core instead of around it. */
(function (global, doc) {
  'use strict';
  if (global.VoidAperture) return;

  var ROOT = doc.documentElement;
  var FIL = global.VoidFilaments;

  /* Injection order is the transport's job (the sandbox server emits void-filaments.js
     first). If it ever changes, the panel has to say so rather than show a black canvas. */
  if (!FIL || typeof FIL.draw !== 'function') {
    global.VoidAperture = {
      version: '20261204b',
      unavailable: 'VoidFilaments was not loaded before VoidAperture',
      debugState: function () { return { error: 'no engine' }; }
    };
    return;
  }

  var MAX_DPR = 2;
  var WITHDRAW_MS = FIL.constants.WITHDRAWAL_DURATION_MS;   /* 1800, the reference's own number */
  var MORPH_MS = FIL.constants.MORPH_DURATION_MS;           /* 750  */
  var ENVELOPE = FIL.constants.ENVELOPE;                   /* 0.72 */
  var IDLE_TAU_S = 0.2;   /* R:516 relaxes idleBlend by 0.08 per 60 Hz frame = this time constant */

  var runtime = {
    on: false, lowfx: false, reduced: false, visible: true,
    presence: 'idle',        /* the owner's choice: 'idle' | 'awakened' */
    form: 'Concentric',      /* the awakened form currently selected */
    media: false, mediaKind: '',
    mode: '',                /* the mode actually in force: Idle | Awakened | Media */
    envelope: ENVELOPE,
    core: { cx: 0, cy: 0, r: 0 }, coreSet: null, dpr: 1, w: 0, h: 0,
    raf: 0, frames: 0, paints: 0, strokes: 0, segments: 0, drawScale: 0,
    lastTick: 0, startedAt: 0,
    cost: [], msSum: 0, lastMs: 0, meanMs: 0, maxMs: 0,
    trace: [], traceKind: '', modeChanges: 0
  };

  /* ── Small maths and page plumbing ───────────────────────────────────────── */
  function param(name) {
    try {
      var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(global.location.search || '');
      return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
    } catch (e) { return ''; }
  }

  function reducedMotion() {
    try {
      var mq = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)');
      return !!(mq && mq.matches);
    } catch (e) { return false; }
  }

  function rootVar(name) {
    try { return (global.getComputedStyle(ROOT).getPropertyValue(name) || '').trim(); }
    catch (e) { return ''; }
  }

  function pct(v, span, fallback) {
    if (!v) return span * fallback;
    var n = parseFloat(v);
    if (isNaN(n)) return span * fallback;
    return v.indexOf('%') >= 0 ? span * n / 100 : span / 2 + n;
  }

  /* The aperture is whatever the approved Living Sky tokens say it is, resolved through a
     throwaway probe so calc()/vw/vh are answered by the layout engine. Never re-declared.
     In production the host measures the real black disc and calls setCore(); that geometry
     wins here too, so a later resize cannot drop the identity back onto the fallback. */
  function measureCore() {
    if (runtime.coreSet) {
      runtime.core.cx = runtime.coreSet.cx;
      runtime.core.cy = runtime.coreSet.cy;
      runtime.core.r = runtime.coreSet.r;
      return;
    }
    var probe = doc.createElement('div');
    probe.setAttribute('style', 'position:fixed;left:-9999px;top:0;width:var(--sky-core-r);height:0;pointer-events:none');
    doc.body.appendChild(probe);
    var r = 0;
    try { r = probe.getBoundingClientRect().width; } catch (e) {}
    probe.parentNode.removeChild(probe);
    if (!r) r = Math.min(runtime.w, runtime.h) * 0.10;
    runtime.core.cx = pct(rootVar('--sky-core-cx'), runtime.w, 0.5);
    runtime.core.cy = pct(rootVar('--sky-core-cy'), runtime.h, 0.42);
    runtime.core.r = r;
  }

  /* ── Canvas ──────────────────────────────────────────────────────────────── */
  var cv = null, ctx = null;

  /* void-music.css hides every non-whitelisted element child of <html> and <body> while
     Music Mode is on (visibility/opacity/pointer-events, all !important), and it adds
     vm-on about four seconds into this page's own boot. The approved Living Sky survives
     because it is drawn with pseudo-elements, which no child combinator can reach. A canvas
     cannot do that, so the prototype re-asserts its own two properties inline: an inline
     !important outranks a stylesheet !important at any specificity, and no production file
     is touched. ?apesc=0 turns the escape off so the owner can see the raw production
     behaviour, and the choice is reported in debugState and on the panel. */
  var ESCAPE = param('apesc') !== '0';

  function setVisible(on) {
    if (!cv || !ESCAPE) return;
    cv.style.setProperty('visibility', 'visible', 'important');
    cv.style.setProperty('opacity', on ? '1' : '0', 'important');
  }

  /* Two production mechanisms hide anything this prototype adds, and both are keyed to Music
     Mode being open — which ?apkeepmode=1 deliberately keeps:

       void-music.css:7-12   body.void-music-on > *:not(<exact id allowlist>)  → visibility:hidden,
                             opacity:0, pointer-events:none, all !important
       void-music.css:352-7  html.vm-on > *:not(<exact id allowlist>)          → the same three
       void-music.js:2724    sweep() marks each visible non-allowlisted child data-vm-swept, and
                             void-music.css:364 turns that mark into display:none !important

     The allowlists are exact ids, so no new id can join them without editing production. The
     prototype therefore uses the levers production already uses for its own overlays
     (podcast-window.js:362-376): an inline !important outranks a stylesheet !important, and the
     sweep mark is the only hook the display rule has — drop the mark, and any display the sweep
     wrote inline, and the node is rendered again. Nothing in production is modified; the mark is
     an attribute on this prototype's own node. keepVisible() is not gated on ESCAPE — the caller
     decides, because the panel is the instrument the owner reads the raw ?apesc=0 behaviour with
     and must stay usable in both modes. */
  function unsweep(el) {
    if (el.hasAttribute('data-vm-swept')) el.removeAttribute('data-vm-swept');
    if (el.style.display === 'none') el.style.removeProperty('display');
  }

  /* opts.opacity = null leaves opacity to the caller (the canvas fades itself on withdrawal);
     opts.pointerEvents defaults to auto, which is what makes the panel clickable again. */
  function keepVisible(el, opts) {
    opts = opts || {};
    if (!el || el.__apKept) return false;
    el.__apKept = true;
    el.style.setProperty('visibility', 'visible', 'important');
    if (opts.opacity !== null) el.style.setProperty('opacity', opts.opacity || '1', 'important');
    el.style.setProperty('pointer-events', opts.pointerEvents || 'auto', 'important');
    unsweep(el);
    if (global.MutationObserver) {
      new MutationObserver(function () { unsweep(el); })
        .observe(el, { attributes: true, attributeFilter: ['data-vm-swept', 'style'] });
    }
    return true;
  }

  /* z-index 1001: the dormant half-galaxy is painted by .vm-viz inside #void-music-root
     (z-index 1000), and that pass composites an opaque black sphere exactly where the
     aperture is. Below it, the identity would be erased every frame; above it, the
     filaments are drawn onto the black sphere the visualizer itself produced, which is the
     composition the brief asks for. pointer-events stays none, so nothing is stolen from
     the production interface. */
  function mount() {
    if (cv) return true;
    cv = doc.createElement('canvas');
    cv.id = 'void-aperture';
    cv.setAttribute('aria-hidden', 'true');
    ROOT.appendChild(cv);
    try { ctx = cv.getContext('2d'); } catch (e) { ctx = null; }
    if (!ctx) { cv.parentNode.removeChild(cv); cv = null; return false; }
    if (ESCAPE) keepVisible(cv, { opacity: null, pointerEvents: 'none' });
    return true;
  }

  function resize() {
    if (!cv) return;
    runtime.dpr = runtime.lowfx ? 1 : Math.min(MAX_DPR, global.devicePixelRatio || 1);
    runtime.w = global.innerWidth || 1280;
    runtime.h = global.innerHeight || 720;
    cv.width = Math.round(runtime.w * runtime.dpr);
    cv.height = Math.round(runtime.h * runtime.dpr);
    cv.style.width = runtime.w + 'px';
    cv.style.height = runtime.h + 'px';
    try { ctx.setTransform(runtime.dpr, 0, 0, runtime.dpr, 0, 0); } catch (e) {}
    measureCore();
    FIL.setEnvelope(runtime.envelope);
    if (ATM.on) { atmosResize(); atmosPaint(performance.now(), runtime.lowfx || runtime.reduced ? { timeSec: 0 } : null); }
  }

  /* ── Presence: the reference's three modes, driven by real truth ─────────────
     Idle      latent Concentric, blurred towards abyssal blue (idleBlend → 1)
     Awakened  the same geometry resolved, showing the selected form
     Media     music or podcast authority: opacity to zero over 1.8 s, geometry untouched
     The owner picks Idle or Awakened; Media is never chosen by hand, only read. */
  function effectiveMode() {
    return runtime.media ? 'Media' : (runtime.presence === 'idle' ? 'Idle' : 'Awakened');
  }

  function syncMode() {
    var want = effectiveMode();
    if (want === runtime.mode) return false;
    var was = runtime.mode;
    runtime.mode = want;
    runtime.modeChanges++;
    var now = performance.now();
    /* Idle *is* Concentric, latent, so entering or leaving the haze is a geometry change.
       A media withdrawal is not: the reference only ramps opacity, so the same form the
       visitor left behind is there when the audio stops. The one exception is a form the
       visitor *chose* while the audio had the floor — setForm records it (mode !== 'Awakened'
       returns early), and nothing else would ever apply it. triggerFormMorph is a no-op when
       the engine already sits at that form, so the untouched case stays opacity-only. */
    if (want === 'Idle') FIL.triggerFormMorph('Concentric', now);
    else if (was === 'Idle' || was === 'Media') FIL.triggerFormMorph(runtime.form, now);
    FIL.setPresenceMode(want, now);
    runtime.trace = [];
    runtime.traceKind = want === 'Media' ? 'withdrawal' : 'return';
    if (runtime.lowfx) still(now);
    return true;
  }

  /* ── Painting ────────────────────────────────────────────────────────────── */
  /* The idle haze is a blur, and blur is linear: blurring 2,300 separately clipped fills produces
     the same picture as blurring their additive sum once, at a small fraction of the work. Measured
     here on the real adapter (nofilter-1.log): the idle state ran at 1.7 fps with FIL.draw setting
     ctx.filter over its 2,304 gradient fills, and at 38.3 fps with those same 2,304 fills and the
     blur refused. So the group is painted into an offscreen buffer sized to the core plus the blur
     radius, blurred once on the way out, and clipped again there — light still cannot cross the
     aperture rim, which is the invariant, not an optimisation. LowFX and reduced motion ask for no
     blur at all, so their still frames come from the direct path unchanged. The per-fill path stays
     reachable for comparison through setHazeMode('perfill') and ?aphaze=perfill. */
  var HAZE = { mode: 'group', cv: null, ctx: null, w: 0, h: 0 };
  function hazeBuffer(w, h) {
    if (!HAZE.cv || HAZE.w !== w || HAZE.h !== h) {
      HAZE.cv = doc.createElement('canvas');
      HAZE.cv.width = w; HAZE.cv.height = h;
      HAZE.w = w; HAZE.h = h;
      try { HAZE.ctx = HAZE.cv.getContext('2d'); } catch (e) { HAZE.ctx = null; }
    }
    return HAZE.ctx;
  }

  function paint(now, opts) {
    if (!ctx) return;
    ctx.clearRect(0, 0, runtime.w, runtime.h);
    var core = runtime.core;
    var haze = (HAZE.mode === 'group' && FIL.hazeBlur) ? FIL.hazeBlur() : 0;
    if (haze > 0 && !runtime.probing) {
      var pad = Math.ceil(haze * 3) + 2;
      var x0 = Math.round(core.cx - core.r) - pad, y0 = Math.round(core.cy - core.r) - pad;
      var side = Math.round(core.r * 2) + pad * 2;
      var g = hazeBuffer(side, side);
      if (g) {
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, side, side);
        /* The direct path accumulates additively onto a cleared canvas, so the buffer must too. */
        g.globalCompositeOperation = 'lighter';
        var res = FIL.draw(g, { cx: core.cx - x0, cy: core.cy - y0, r: core.r }, now,
          { timeSec: opts && typeof opts.timeSec === 'number' ? opts.timeSec : undefined, blur: false });
        ctx.save();
        ctx.beginPath();
        ctx.arc(core.cx, core.cy, Math.max(1, core.r * 0.995), 0, Math.PI * 2);
        ctx.clip();
        ctx.globalCompositeOperation = 'lighter';
        ctx.filter = 'blur(' + haze.toFixed(2) + 'px)';
        ctx.drawImage(HAZE.cv, x0, y0);
        ctx.restore();
        runtime.paints++;
        runtime.strokes = res.strokes;
        runtime.segments = res.segments;
        runtime.drawScale = res.scale;
        runtime.hazePx = haze;
        runtime.hazePath = 'group';
        return;
      }
    }
    /* Inside the core, never outside it. The permanent black Void keeps its centre exactly
       as production draws it; this layer only ever adds light inside that circle. The clip
       is the invariant's insurance: breathing moves a point by up to 3% and the idle haze
       is a canvas blur, which spreads past a stroke's nominal radius. */
    ctx.save();
    ctx.beginPath();
    ctx.arc(runtime.core.cx, runtime.core.cy, Math.max(1, runtime.core.r * 0.995), 0, Math.PI * 2);
    ctx.clip();
    ctx.globalCompositeOperation = 'lighter';
    var direct = opts ? Object.assign({}, opts) : {};
    if (HAZE.mode === 'off') direct.blur = false;
    var res = FIL.draw(ctx, runtime.core, now, direct);
    ctx.restore();
    runtime.paints++;
    runtime.strokes = res.strokes;
    runtime.segments = res.segments;
    runtime.drawScale = res.scale;
    runtime.hazePx = FIL.hazeBlur ? FIL.hazeBlur() : 0;
    runtime.hazePath = runtime.probing ? 'probe' : 'perfill';
  }

  /* A still tier has no loop, so it must not depend on wall-clock phase: settle the
     relaxations onto their targets and pin the breath to zero. Two LowFX frames of one
     state are then byte-comparable. */
  function still(now) {
    var t = typeof now === 'number' ? now : performance.now();
    FIL.settle();
    paint(t, { timeSec: 0 });
    if (ATM.on) atmosPaint(t, { timeSec: 0 });
  }

  function loop() {
    if (!runtime.on || runtime.lowfx || !runtime.visible) { runtime.raf = 0; return; }
    var t0 = performance.now();
    var dt = Math.min(0.25, (t0 - runtime.lastTick) / 1000);
    runtime.lastTick = t0;
    /* Frame-rate normalisation of the reference's per-frame relaxations, so a starved host
       fades over the same wall-clock time instead of the same number of frames. */
    FIL.tick(1 - Math.exp(-dt / IDLE_TAU_S), t0);
    paint(t0);
    /* The atmosphere does not need 60 Hz: it is a field that changes over tens of seconds, and a
       160 ms cadence keeps its cost off the identity's frame budget. */
    if (ATM.on && t0 >= ATM.nextPaint) { ATM.nextPaint = t0 + ATM_PAINT_MS; atmosPaint(t0); }
    /* Painted-frame trace: a withdrawal is only proved by the frames the compositor drew.
       The law is exposed separately (curveSample), because conflating the two makes a slow
       machine look like a bug rather than a slow machine. */
    if (runtime.traceKind) {
      var st = FIL.state();
      runtime.trace.push([Math.round(t0 - st.mediaStartTime), Math.round(st.mediaAlpha * 1000) / 1000]);
      if (runtime.trace.length > 400) runtime.trace.shift();
    }
    var ms = performance.now() - t0;
    runtime.frames++; runtime.msSum += ms;
    runtime.cost.push(ms);
    if (runtime.cost.length > 240) runtime.cost.shift();
    runtime.lastMs = ms;
    runtime.meanMs = runtime.msSum / runtime.frames;
    if (ms > runtime.maxMs) runtime.maxMs = ms;
    runtime.raf = global.requestAnimationFrame(loop);
  }

  function run() {
    if (!runtime.on || runtime.lowfx || runtime.raf) return;
    runtime.lastTick = performance.now();
    runtime.raf = global.requestAnimationFrame(loop);
  }

  /* ── Painted-path probe ──────────────────────────────────────────────────────
     Containment ("every filament lies inside the aperture") is measured from the points
     handed to the context, not from a second copy of the transform maths. Off by default:
     the wrappers run per sample, and the performance figures are taken without them. */
  function withPathProbe(fn) {
    var mv = ctx.moveTo, ln = ctx.lineTo;
    var p = { points: 0, min: 1e9, max: -1e9, beyond: 0, clipR: runtime.core.r * 0.995 };
    function track(x, y) {
      var dx = x - runtime.core.cx, dy = y - runtime.core.cy;
      var d = Math.sqrt(dx * dx + dy * dy);
      p.points++;
      if (d < p.min) p.min = d;
      if (d > p.max) p.max = d;
      if (d > p.clipR) p.beyond++;
    }
    ctx.moveTo = function (x, y) { track(x, y); return mv.call(ctx, x, y); };
    ctx.lineTo = function (x, y) { track(x, y); return ln.call(ctx, x, y); };
    try { fn(); } finally { ctx.moveTo = mv; ctx.lineTo = ln; }
    if (!p.points) return { points: 0 };
    p.min = Math.round(p.min * 100) / 100;
    p.max = Math.round(p.max * 100) / 100;
    p.clipR = Math.round(p.clipR * 100) / 100;
    p.coreR = Math.round(runtime.core.r * 100) / 100;
    p.fractionOfAperture = Math.round((p.max / runtime.core.r) * 1000) / 1000;
    return p;
  }

  /* ── Atmosphere plate (Revision B §1) ────────────────────────────────────────
     The owner's note is that the sky is too dark and too even, and wants a restrained plum/aubergine
     undertone, blue-violet strata, and luminous filaments that come up and fade away on their own.
     It is a separate plate, never a restyle of the Living Sky: the engine writes --sky-base and the
     two wash buffers as inline styles, so overriding them would freeze the phase drift that makes the
     sky living. This layer sits between wash A and the music veil (see void-aperture.css), paints
     only in the host's existing loop on a 160 ms cadence, and holds off around the aperture so the
     permanent Void keeps reading as an opening rather than as a hole in fog. LowFX and reduced motion
     get one deterministic still frame, exactly like the identity layer. */
  var ATM = {
    on: false, strength: 1, cv: null, ctx: null, w: 0, h: 0, scale: 0.5,
    filaments: [], nextPaint: 0, paints: 0, lastMs: 0, builtFor: ''
  };
  var ATM_PAINT_MS = 160;        /* ~6 repaints a second: slow enough that nothing strobes */
  var ATM_STRATA = [
    /* deep aubergine floor — the undertone the reference note asks for, kept below r-g-b 90.
       First cut used 0.30/0.24/0.22 over 126%/78%/64% of the frame and measured a flat lift:
       mean background 13.6 → 23.4 and the quietest fifth of the frame doubled (8.3 → 16.5), which is
       the opposite of "greater variation between illuminated and quiet regions". These are the same
       three strata, much weaker and much tighter, so they stain corners instead of the whole sky. */
    { rgb: [78, 44, 88], a: 0.105, size: '62% 40%', cx: 46, cy: 112, stop: 46 },
    { rgb: [56, 60, 128], a: 0.085, size: '44% 34%', cx: 9, cy: 6, stop: 44 },
    { rgb: [24, 74, 100], a: 0.075, size: '40% 30%', cx: 92, cy: 56, stop: 46 }
  ];
  var ATM_TINTS = [
    [72, 46, 92],    /* aubergine */
    [54, 62, 122],   /* blue-violet */
    [30, 76, 104],   /* petroleum */
    [64, 84, 128]    /* cool steel, the brightest of the four */
  ];

  /* Deterministic per viewport size, so two runs of the same state are comparable and a resize
     rebuilds the same field instead of inventing a new one. */
  function atmosRand(seed) {
    var s = (seed >>> 0) || 1;
    return function () {
      s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  function atmosBuild() {
    var w = ATM.w, h = ATM.h;
    ATM.builtFor = w + 'x' + h;
    var diag = Math.sqrt(w * w + h * h);
    var rnd = atmosRand(Math.round(w * 131 + h * 977) ^ 0x5f3759df);
    /* Count follows area, and the field is deliberately clustered: broad quiet regions are what make
       the lit regions legible, which is the "variation between illuminated and quiet regions". */
    var count = Math.max(5, Math.min(13, Math.round((w * h) / 96000)));
    var groups = [];
    var gN = Math.max(2, Math.min(3, Math.round(count / 4)));
    for (var g = 0; g < gN; g++) {
      groups.push({ cx: (0.12 + 0.76 * rnd()) * w, cy: (0.10 + 0.80 * rnd()) * h, spread: (0.13 + 0.13 * rnd()) * diag });
    }
    var list = [];
    for (var i = 0; i < count; i++) {
      var gr = groups[i % gN];
      var ang = rnd() * Math.PI * 2;
      var len = (0.20 + 0.34 * rnd()) * diag;
      list.push({
        x: gr.cx + Math.cos(ang) * gr.spread * (0.35 + 0.65 * rnd()),
        y: gr.cy + Math.sin(ang) * gr.spread * (0.35 + 0.65 * rnd()) * 0.72,
        rot: rnd() * Math.PI,
        len: len,
        wide: len * (0.16 + 0.20 * rnd()),
        tint: ATM_TINTS[Math.floor(rnd() * ATM_TINTS.length)],
        a0: 0.010 + 0.014 * rnd(),      /* floor of the fade: a resting filament is nearly absent,
                                           which is what leaves the broad quiet regions the lit ones
                                           are read against (first cut sat at 0.055-0.100 and flattened
                                           the whole frame) */
        a1: 0.115 + 0.075 * rnd(),      /* peak of the fade, still restrained */
        period: 18000 + rnd() * 52000,  /* 18 s to 70 s: slow, never strobing */
        phase: rnd() * Math.PI * 2,
        drift: (0.010 + 0.020 * rnd()) * diag,
        driftPhase: rnd() * Math.PI * 2
      });
    }
    ATM.filaments = list;
    return list;
  }

  function atmosResize() {
    if (!atmosMount()) return;
    ATM.scale = 0.5;   /* the plate is all soft edges, so half resolution costs nothing visible */
    ATM.w = runtime.w; ATM.h = runtime.h;
    ATM.cv.width = Math.max(2, Math.round(ATM.w * ATM.scale));
    ATM.cv.height = Math.max(2, Math.round(ATM.h * ATM.scale));
    if (ATM.builtFor !== ATM.w + 'x' + ATM.h) atmosBuild();
  }

  /* How far a point is from the aperture, as a 0..1 weight. Inside 2.4 core radii nothing is painted,
     and the plate reaches full strength by 4.6 — the Void's own falloff ends at 2.6. */
  function atmosGuard(x, y) {
    var c = runtime.core, s = ATM.scale;
    var dx = x / s - c.cx, dy = y / s - c.cy;
    var d = Math.sqrt(dx * dx + dy * dy) / Math.max(1, c.r);
    if (d <= 2.4) return 0;
    if (d >= 4.6) return 1;
    var u = (d - 2.4) / 2.2;
    return u * u * (3 - 2 * u);
  }

  function atmosPaint(now, opts) {
    var g = ATM.ctx;
    if (!g || !ATM.on) return;
    var t0 = performance.now();
    var w = ATM.cv.width, h = ATM.cv.height;
    var timeSec = (opts && opts.timeSec === 0) ? 0 : (now - (runtime.startedAt || now)) / 1000;
    var K = ATM.strength;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, w, h);
    /* Strata: the undertone. Broad, low alpha, and guarded near the aperture so the rim stays clean.
       The same ellipse trick as the filaments — one radial gradient, scaled non-uniformly. */
    for (var i = 0; i < ATM_STRATA.length; i++) {
      var st = ATM_STRATA[i];
      var cx = (st.cx / 100) * w, cy = (st.cy / 100) * h;
      var rx = (parseFloat(st.size) / 100) * w;
      var ry = (parseFloat(st.size.split(' ')[1]) / 100) * h;
      var a = st.a * K * (0.55 + 0.45 * atmosGuard(cx, cy));
      if (a <= 0.002) continue;
      var grd = g.createRadialGradient(0, 0, 0, 0, 0, 1);
      grd.addColorStop(0, 'rgba(' + st.rgb[0] + ',' + st.rgb[1] + ',' + st.rgb[2] + ',' + a.toFixed(3) + ')');
      grd.addColorStop(st.stop / 100, 'rgba(' + st.rgb[0] + ',' + st.rgb[1] + ',' + st.rgb[2] + ',' + (a * 0.42).toFixed(3) + ')');
      grd.addColorStop(1, 'rgba(' + st.rgb[0] + ',' + st.rgb[1] + ',' + st.rgb[2] + ',0)');
      g.save();
      g.translate(cx, cy);
      g.scale(Math.max(1, rx), Math.max(1, ry));
      g.fillStyle = grd;
      g.beginPath();
      g.arc(0, 0, 1, 0, Math.PI * 2);
      g.fill();
      g.restore();
    }
    /* Filaments: additive, so they read as light in the field rather than as painted patches. */
    g.globalCompositeOperation = 'lighter';
    for (var f = 0; f < ATM.filaments.length; f++) {
      var fm = ATM.filaments[f];
      var u = (timeSec * 1000) / fm.period * Math.PI * 2 + fm.phase;
      var env = 0.5 + 0.5 * Math.sin(u);                       /* comes up and fades away */
      var breath = 0.5 + 0.5 * Math.sin(u * 0.37 + fm.driftPhase);
      var alpha = (fm.a0 + (fm.a1 - fm.a0) * env * env) * K * (0.55 + 0.45 * breath);
      var px = (fm.x + Math.cos(fm.driftPhase) * fm.drift * Math.sin(u * 0.5)) * ATM.scale;
      var py = (fm.y + Math.sin(fm.driftPhase + 1.1) * fm.drift * Math.cos(u * 0.5)) * ATM.scale;
      alpha *= atmosGuard(px, py);
      if (alpha < 0.004) continue;
      var L = fm.len * ATM.scale, W = fm.wide * ATM.scale;
      var g2 = g.createRadialGradient(0, 0, 0, 0, 0, 1);
      g2.addColorStop(0, 'rgba(' + fm.tint[0] + ',' + fm.tint[1] + ',' + fm.tint[2] + ',' + alpha.toFixed(3) + ')');
      g2.addColorStop(0.55, 'rgba(' + fm.tint[0] + ',' + fm.tint[1] + ',' + fm.tint[2] + ',' + (alpha * 0.40).toFixed(3) + ')');
      g2.addColorStop(1, 'rgba(' + fm.tint[0] + ',' + fm.tint[1] + ',' + fm.tint[2] + ',0)');
      g.save();
      g.translate(px, py);
      g.rotate(fm.rot);
      g.scale(L, W);
      g.fillStyle = g2;
      g.beginPath();
      g.arc(0, 0, 1, 0, Math.PI * 2);
      g.fill();
      g.restore();
    }
    g.globalCompositeOperation = 'source-over';
    ATM.paints++;
    ATM.lastMs = performance.now() - t0;
  }

  function atmosMount() {
    if (ATM.cv) return true;
    ATM.cv = doc.createElement('canvas');
    ATM.cv.id = 'aperture-atmos';
    ATM.cv.setAttribute('aria-hidden', 'true');
    ROOT.appendChild(ATM.cv);
    try { ATM.ctx = ATM.cv.getContext('2d'); } catch (e) { ATM.ctx = null; }
    if (!ATM.ctx) { ATM.cv.parentNode.removeChild(ATM.cv); ATM.cv = null; return false; }
    /* Same two production levers as the identity canvas: it is a non-allowlisted element, so Music
       Mode would hide it and the sweep would mark it. It must never take a click. */
    keepVisible(ATM.cv, { opacity: null, pointerEvents: 'none' });
    ATM.cv.style.setProperty('opacity', ATM.on ? '1' : '0', 'important');
    return true;
  }

  function setAtmosphere(on, strength) {
    var want = !!on;
    if (strength !== undefined && strength !== null && !isNaN(Number(strength))) {
      ATM.strength = Math.max(0, Math.min(1.6, Number(strength)));
    }
    if (want && !atmosMount()) return false;
    var changed = want !== ATM.on;
    ATM.on = want;
    ROOT.classList.toggle('ap-atmos', want);
    /* The class rule alone is not enough: the plate is a direct child of <html>, and while Music Mode
       is on, `html.vm-on > *:not(...)` (void-music.css:352) forces `opacity: 0 !important` on it. Same
       inline-!important lever the identity canvas and the production podcast window use. */
    if (ATM.cv) ATM.cv.style.setProperty('opacity', want ? '1' : '0', 'important');
    if (want) { atmosResize(); atmosPaint(performance.now(), runtime.lowfx || runtime.reduced ? { timeSec: 0 } : null); }
    else if (ATM.ctx) { ATM.ctx.setTransform(1, 0, 0, 1, 0, 0); ATM.ctx.clearRect(0, 0, ATM.cv.width, ATM.cv.height); }
    return changed;
  }

  /* ── Public surface ──────────────────────────────────────────────────────── */
  function applyLowFX(on) {
    runtime.lowfx = !!on;
    ROOT.classList.toggle('ap-lowfx', !!on);
    resize();
    if (runtime.lowfx) {
      if (runtime.raf) { global.cancelAnimationFrame(runtime.raf); runtime.raf = 0; }
      if (runtime.on) still(performance.now());
      return;
    }
    run();
  }

  function start() {
    if (runtime.on) return false;
    if (!mount()) return false;
    runtime.on = true;
    runtime.startedAt = performance.now();
    ROOT.classList.add('ap-live');
    setVisible(true);
    resize();
    syncMode();
    if (runtime.lowfx) still(performance.now()); else run();
    return true;
  }

  function stop() {
    runtime.on = false;
    if (runtime.raf) { global.cancelAnimationFrame(runtime.raf); runtime.raf = 0; }
    ROOT.classList.remove('ap-live');
    setVisible(false);
    if (cv && ctx) { try { ctx.clearRect(0, 0, runtime.w, runtime.h); } catch (e) {} }
    if (ATM.on && ATM.ctx) { try { ATM.ctx.clearRect(0, 0, ATM.cv.width, ATM.cv.height); } catch (e) {} }
    return true;
  }

  global.VoidAperture = {
    version: '20261204b',
    engine: 'void-filaments.js (Mother AI reference port)',
    engineVersion: FIL.version || 'untagged',
    forms: FIL.FORMS,
    withdrawalMs: WITHDRAW_MS,
    morphMs: MORPH_MS,
    start: start,
    stop: stop,
    isLive: function () { return runtime.on; },
    /* So the sandbox panel can claim the same protection its canvas has. */
    keepVisible: keepVisible,
    /* The one positioning lever. The host measures the permanent black Void disc and hands the
       geometry here in CSS pixels; the centre, the clip and the guard radius all follow it, so
       every form shares one origin and nothing is painted outside the disc. */
    setCore: function (c) {
      if (!c || !isFinite(c.cx) || !isFinite(c.cy) || !isFinite(c.r) || c.r <= 0) return null;
      runtime.coreSet = { cx: c.cx, cy: c.cy, r: c.r, via: c.via || 'host' };
      measureCore();
      if (runtime.on && (runtime.lowfx || runtime.reduced)) still(performance.now());
      if (ATM.on && ATM.ctx) atmosPaint(performance.now(), (runtime.lowfx || runtime.reduced) ? { timeSec: 0 } : null);
      return { cx: runtime.core.cx, cy: runtime.core.cy,
        r: Math.round(runtime.core.r * 100) / 100, via: runtime.coreSet.via };
    },
    getCore: function () {
      return { cx: runtime.core.cx, cy: runtime.core.cy, r: runtime.core.r,
        via: runtime.coreSet ? runtime.coreSet.via : 'fallback' };
    },
    /* The awakened form. Choosing one while Idle records the choice and shows it as soon as
       the identity wakes, which is what the reference's own cycle control does. */
    setForm: function (name) {
      if (!name) return false;
      var key = name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
      if (FIL.FORMS.indexOf(key) < 0) return false;
      runtime.form = key;
      if (runtime.mode !== 'Awakened') return true;
      var changed = FIL.triggerFormMorph(key, performance.now());
      if (runtime.lowfx) still(performance.now());
      return changed;
    },
    getForm: function () { return runtime.form; },
    setPresence: function (p) {
      var want = (p === 'awakened' || p === 'awake') ? 'awakened' : 'idle';
      if (want === runtime.presence) return false;
      runtime.presence = want;
      var changed = syncMode();
      if (runtime.lowfx && !changed) still(performance.now());
      return true;
    },
    /* Media authority is read from the production engine by the sandbox control layer and
       handed here; the host never guesses that something is playing. */
    setMedia: function (active, kind) {
      var want = !!active;
      if (want === runtime.media && (kind || '') === runtime.mediaKind) return false;
      runtime.media = want;
      runtime.mediaKind = want ? (kind || '') : '';
      var changed = syncMode();
      if (runtime.lowfx && !changed) still(performance.now());
      return true;
    },
    setEnvelope: function (v) {
      var want = Number(v) > 0 ? Number(v) : ENVELOPE;
      runtime.envelope = want;
      FIL.setEnvelope(want);
      if (runtime.on) { if (runtime.lowfx) still(performance.now()); }
      return want;
    },
    setLipsReference: function (on) {
      var v = FIL.setLipsReference(on);
      if (runtime.on) { if (runtime.lowfx) still(performance.now()); }
      return v;
    },
    /* 'group' (default) blurs the finished filament once; 'perfill' is the original path, kept only
       so the two can be compared side by side in the same session. */
    /* One deterministic repaint: settle the state and pin the breath phase to 0, so two captures of
       one state are byte-comparable. The LowFX tier does this after every control change; the live
       tier overwrites it on the next frame, which is why probes use it only while parked. */
    still: function () {
      still(performance.now());
      return { paints: runtime.paints, hazePath: runtime.hazePath,
        hazePx: Math.round((runtime.hazePx || 0) * 100) / 100, strokes: runtime.strokes };
    },
    setHazeMode: function (m) {
      HAZE.mode = (m === 'perfill' || m === 'off') ? m : 'group';
      if (runtime.on) still(performance.now());
      return HAZE.mode;
    },
    hazeMode: function () { return HAZE.mode; },
    /* Revision B §3/§6: the geometry variant. The engine morphs into the same form's other table, so
       the host only has to make sure a still tier repaints after the switch. */
    setGeometryVariant: function (name) {
      var v = FIL.setGeometryVariant(name, performance.now());
      if (runtime.on) { if (runtime.lowfx) still(performance.now()); }
      return v;
    },
    getGeometryVariant: function () { return FIL.geometryVariant(); },
    setAutoCycle: function (on) {
      FIL.state().autoCycle = !!on;
      if (runtime.lowfx) still(performance.now());
      return !!on;
    },
    setLowFX: applyLowFX,
    /* Revision B §1: the outer atmosphere, on its own plate. strength 0..1.6 scales both the strata
       and the filament field, so the owner can judge the revision without a second page. */
    setAtmosphere: setAtmosphere,
    setAtmosphereStrength: function (v) { return setAtmosphere(ATM.on, v); },
    atmosphereState: function () {
      return { on: ATM.on, strength: ATM.strength, filaments: ATM.filaments.length,
        strata: ATM_STRATA.length, paints: ATM.paints, lastMs: Math.round(ATM.lastMs * 100) / 100,
        cadenceMs: ATM_PAINT_MS, scale: ATM.scale, canvas: ATM.w + 'x' + ATM.h,
        guard: { silentInside: 2.4, fullAt: 4.6, coreR: Math.round(runtime.core.r) },
        lowfx: runtime.lowfx || runtime.reduced };
    },
    refresh: function () { resize(); if (runtime.on) (runtime.lowfx ? still(performance.now()) : paint(performance.now())); },
    /* The withdrawal law itself, so the design can be read apart from what a slow host
       happened to paint: mediaAlpha dt ms into a Media transition from where it stands. */
    curveSample: function (dt) {
      var st = FIL.state();
      var u = Math.min(1, Math.max(0, (+dt || 0) / WITHDRAW_MS));
      return Math.round(st.mediaStartAlpha * (1 - FIL.easeInOutCubic(u)) * 1000) / 1000;
    },
    morphSample: function (dt) {
      return Math.round(FIL.easeInOutCubic(Math.min(1, Math.max(0, (+dt || 0) / MORPH_MS))) * 1000) / 1000;
    },
    /* Design budget per form: normalised radius, and the reach it implies inside an aperture
       of the measured size, breath and shimmer included. */
    radiusBudget: function (name) {
      var key = name || runtime.form;
      var q = FIL.radiusExtent(key, runtime.envelope);
      if (!q) return null;
      return {
        form: key, envelope: runtime.envelope, normalized: q,
        aperturePx: Math.round(runtime.core.r * 100) / 100,
        reachPx: Math.round(q.reach * runtime.core.r * 100) / 100,
        clipPx: Math.round(runtime.core.r * 0.995 * 100) / 100
      };
    },
    /* What a painted frame actually reaches, measured on the points handed to the context at
       the real sample count. The engine state a still probe snaps (settle completes a morph in
       flight) is saved and put back, so measuring never changes what is shown. */
    pathProbe: function () {
      if (!ctx) return null;
      var keep = FIL.saveState();
      /* The probe wraps the points handed to the live context. In group-blur mode the loop paints
         into an offscreen buffer instead, and those points are the same ones — the buffer only
         changes where they land — so the probe takes the direct path for its one measured frame. */
      runtime.probing = true;
      var p = withPathProbe(function () {
        FIL.settle();
        paint(performance.now(), { timeSec: 0 });
      });
      runtime.probing = false;
      FIL.loadState(keep);
      p.presence = runtime.mode;
      p.form = FIL.state().targetForm;
      p.envelope = runtime.envelope;
      p.settled = true;
      return p;
    },
    debugState: function () {
      var st = FIL.state();
      var sorted = runtime.cost.slice().sort(function (a, b) { return a - b; });
      return {
        live: runtime.on, mode: runtime.mode, presence: runtime.presence, form: runtime.form,
        hazePath: runtime.hazePath || 'direct', hazePx: Math.round((runtime.hazePx || 0) * 100) / 100,
        hazeMode: HAZE.mode, hazeBuffer: HAZE.cv ? (HAZE.w + 'x' + HAZE.h) : null,
        media: runtime.media, mediaKind: runtime.mediaKind, modeChanges: runtime.modeChanges,
        target: st.targetForm, source: st.sourceForm, morphP: Math.round(st.morphProgress * 1000) / 1000,
        idleBlend: Math.round(st.idleBlend * 1000) / 1000,
        mediaAlpha: Math.round(st.mediaAlpha * 1000) / 1000,
        autoCycle: st.autoCycle, lipsReference: FIL.lipsReference(),
        variant: FIL.geometryVariant(), atmosOn: ATM.on, atmosStrength: ATM.strength,
        envelope: runtime.envelope, withdrawalMs: WITHDRAW_MS,
        trace: runtime.trace.slice(-80), traceKind: runtime.traceKind,
        lowfx: runtime.lowfx, reduced: runtime.reduced,
        frames: runtime.frames, paints: runtime.paints, raf: runtime.raf ? 1 : 0,
        strokes: runtime.strokes, segments: runtime.segments,
        drawScale: Math.round(runtime.drawScale * 100) / 100,
        escape: ESCAPE ? 'inline-important' : 'none (production sweep applies)',
        lastMs: Math.round(runtime.lastMs * 100) / 100,
        costMedian: sorted.length ? Math.round(sorted[sorted.length >> 1] * 100) / 100 : 0,
        costP95: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.95)] * 100) / 100 : 0,
        costMax: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
        meanMs: Math.round(runtime.meanMs * 100) / 100,
        maxMs: Math.round(runtime.maxMs * 100) / 100,
        elapsedMs: Math.round(performance.now() - runtime.startedAt),
        dpr: runtime.dpr, canvas: runtime.w + 'x' + runtime.h,
        atmos: { on: ATM.on, strength: ATM.strength, filaments: ATM.filaments.length,
          paints: ATM.paints, lastMs: Math.round(ATM.lastMs * 100) / 100 },
        atmosphere: { on: ATM.on, strength: ATM.strength, filaments: ATM.filaments.length },
        core: { cx: Math.round(runtime.core.cx), cy: Math.round(runtime.core.cy), r: Math.round(runtime.core.r) },
        coreVia: runtime.coreSet ? runtime.coreSet.via : 'fallback',
        engine: FIL.debugState(), ctx2d: !!ctx
      };
    }
  };

  /* ── Boot ────────────────────────────────────────────────────────────────── */
  runtime.reduced = reducedMotion();
  runtime.lowfx = runtime.reduced || param('aplowfx') === '1';
  if (param('appres') === 'awakened') runtime.presence = 'awakened';
  if (param('apenv')) runtime.envelope = Number(param('apenv')) || ENVELOPE;
  FIL.setEnvelope(runtime.envelope);
  if (param('aplipsref') === '1') FIL.setLipsReference(true);
  /* The revised atmosphere is what the owner asked to look at, so it comes up on; ?apatmos=0 is the
     original sky and ?apattr=<0..1.6> sets its strength. */
  if (param('apattr')) ATM.strength = Math.max(0, Math.min(1.6, Number(param('apattr')) || 1));
  if (param('apatmos') !== '0') { ATM.on = true; ROOT.classList.add('ap-atmos'); }

  global.addEventListener('resize', function () {
    if (!runtime.on) return;
    resize();
    if (runtime.lowfx) still(performance.now());
  });
  doc.addEventListener('visibilitychange', function () {
    runtime.visible = doc.visibilityState === 'visible';
    if (!runtime.visible && runtime.raf) { global.cancelAnimationFrame(runtime.raf); runtime.raf = 0; }
    else if (runtime.visible) run();
  });

  if (doc.readyState === 'complete' || doc.readyState === 'interactive') start();
  else doc.addEventListener('DOMContentLoaded', function () { start(); });
})(window, document);
