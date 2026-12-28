/* Aperture host — the only Aperture file index.html loads.
 *
 * Three jobs, and nothing else:
 *
 *  1. Decide whether the identity layer exists on this page at all. It is OFF by default:
 *     with no opt-in this file never loads a script, never injects a stylesheet, never
 *     touches the DOM, and starts no timer. void-aperture.js boots itself as soon as it is
 *     parsed (its own readyState block calls start(), and the atmosphere comes up on unless
 *     ?apatmos=0), so gating has to happen at the loader. A `stop()` after the fact would
 *     leave canvases and an `ap-atmos` class behind, which is not "off".
 *
 *  2. Put the identity on the permanent black Void disc. The layer has no idea where the disc
 *     is; `setCore` is the only lever, and this file is the only place that knows how to read
 *     production geometry.
 *
 *  3. Tell the layer when audio has the floor. The truth is read from the canonical
 *     production predicates, exactly the way void-sky.js does it:
 *       VoidMusic.sessionOwner()            -> 'music' | 'guest' | null   (void-music.js:3104)
 *       VoidMusic.getState().playing                                          (void-music.js:3154)
 *       VoidPodcastPlayer.getState()        -> { active, playing }        (podcast-player.js:1074)
 *     The site's six media events are doorbells only: every one of them triggers a re-read
 *     rather than carrying state, so a lost or duplicated event cannot desync the identity.
 *     A slow safety poll covers a takeover that fires no event (the podcast library is
 *     fetched lazily behind the emblem, so it can arrive after the doorbell list is bound).
 *
 * This file makes no network request, opens no microphone, records nothing, and never calls
 * a model. AI presence stays idle by design: `requestAwakened()` refuses until the backend,
 * the provider/key architecture and the triangle-button behaviour are approved.
 */
(function (global, doc) {
  'use strict';

  var KEY = 'ca8075a11d64fdde3a1f84ce25c6c05dc6e9b9ce';
  var POLL_MS = 500;
  var DOORBELLS = ['voidmusic:playing', 'voidmusic:mode', 'voidmusic:ownerchange',
    'voidmusic:track', 'podcast:playing', 'podcast:episode'];

  var st = {
    enabled: false, reason: 'not-requested', state: 'off',
    presence: 'idle', lastTruth: '', lastRead: 0, reads: 0, errors: [],
    disc: null, core: null, coreMoves: 0, lastCoreReason: ''
  };
  var pollT = 0, injected = false;

  function param(name) {
    try {
      var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(global.location.search || '');
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  /* The opt-in. Deliberately narrow: a query parameter, per visit, nothing persisted and
     nothing inferred from the visitor's device, screen or browsing. When the backend is
     approved this becomes the single place a server-side flag is consulted. */
  function decide() {
    if (param('aperture') === '1') { st.enabled = true; st.reason = 'query-opt-in'; return true; }
    st.enabled = false;
    st.reason = param('aperture') ? 'query-value-not-1' : 'query-opt-in-required';
    return false;
  }

  /* ── media truth ─────────────────────────────────────────────────────────── */
  function podcastPlaying() {
    var pp = global.VoidPodcastPlayer;
    if (!pp || typeof pp.getState !== 'function') return false;
    try {
      var s = pp.getState();
      return !!(s && s.active && s.playing);
    } catch (e) { return false; }
  }

  function mediaTruth() {
    var VM = global.VoidMusic;
    if (!VM || typeof VM.getState !== 'function' || typeof VM.sessionOwner !== 'function') {
      return { kind: '', active: false, why: 'void-music-unavailable' };
    }
    var owner = null, playing = false;
    try { owner = VM.sessionOwner() || null; } catch (e) {}
    try { playing = !!(VM.getState() || {}).playing; } catch (e) {}
    if (playing && owner === 'music') return { kind: 'music', active: true, why: '' };
    if (owner === 'guest' && podcastPlaying()) return { kind: 'podcast', active: true, why: '' };
    return { kind: '', active: false, why: '' };
  }

  /* ── the disc: production geometry, not a guess ─────────────────────────────
     The permanent black Void disc is painted by the production visualizer, and its geometry has
     exactly two readable sources:

       void-music-viz.js:2639-2644  portrait = vw/vh < 0.8
                                    scale  = portrait ? vw*0.92 : min(vw*0.44, vh*0.95)
                                    centre = (vw/2, vh*(portrait ? 0.40 : 0.45))
       void-music-viz.js:2379       HOLE_R = 0.11, so the disc radius in CSS px is 0.11*scale
       void-music-viz.js:2599-2600  .vm-core-domain-emblem is positioned at left/top = that centre

     The element is preferred whenever it is on screen (it is the layout engine's own answer, and
     it would follow a future production change); the documented geometry is always the base, and
     it is the only source while music mode is closed and the emblem is hidden. Everything is in
     CSS px: the layer multiplies by its own devicePixelRatio when it sizes the canvas, so DPR
     never enters this calculation twice. */
  function r2(v) { return Math.round(v * 100) / 100; }

  function discGeometry() {
    var vw = global.innerWidth || doc.documentElement.clientWidth || 1280;
    var vh = global.innerHeight || doc.documentElement.clientHeight || 720;
    var portrait = vw / vh < 0.8;
    var scale = portrait ? vw * 0.92 : Math.min(vw * 0.44, vh * 0.95);
    var g = { cx: r2(vw / 2), cy: r2(vh * (portrait ? 0.40 : 0.45)), r: r2(0.11 * scale),
      via: 'viz-geometry', vw: vw, vh: vh, portrait: portrait, scale: r2(scale) };
    try {
      var el = doc.querySelector('.vm-core-domain-emblem');
      if (el && !el.hidden && el.getClientRects().length) {
        var b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) {
          g.cx = r2(b.left + b.width / 2); g.cy = r2(b.top + b.height / 2);
          g.via = 'core-emblem+viz-radius';
        }
      }
    } catch (e) { st.errors.push('emblem:' + e.message); }
    return g;
  }

  /* Applied only when it moves, so the 500 ms safety poll stays a couple of cheap reads. */
  function applyCore(reason) {
    var a = global.VoidAperture;
    if (!a || typeof a.setCore !== 'function') return null;
    var g = discGeometry();
    st.disc = g;
    var prev = st.core;
    if (prev && Math.abs(prev.cx - g.cx) < 0.5 && Math.abs(prev.cy - g.cy) < 0.5 && Math.abs(prev.r - g.r) < 0.5) return prev;
    var out = null;
    try { out = a.setCore({ cx: g.cx, cy: g.cy, r: g.r, via: g.via }); }
    catch (e) { st.errors.push('setCore:' + e.message); return null; }
    if (out) { st.core = out; st.coreMoves++; st.lastCoreReason = reason || ''; }
    return out;
  }

  function push(reason) {
    var a = global.VoidAperture;
    if (!a || typeof a.setMedia !== 'function') return;
    applyCore(reason);
    var t = mediaTruth();
    st.reads++; st.lastRead = Date.now(); st.lastTruth = (t.kind || '-') + '/' + (t.active ? 'on' : 'off');
    var changed = false;
    try { changed = a.setMedia(!!t.active, t.kind); } catch (e) { st.errors.push('setMedia:' + e.message); }
    if (changed && st.state === 'ready') global.dispatchEvent(new CustomEvent('voidaperture:media',
      { detail: { active: !!t.active, kind: t.kind, reason: reason || '' } }));
  }

  function startWatch() {
    for (var i = 0; i < DOORBELLS.length; i++) {
      (function (name) {
        global.addEventListener(name, function () { push(name); }, false);
      })(DOORBELLS[i]);
    }
    /* The disc moves with the viewport, so the identity has to be told before its next frame
       rather than up to POLL_MS later. */
    global.addEventListener('resize', function () { applyCore('resize'); }, false);
    global.addEventListener('orientationchange', function () { applyCore('orientationchange'); }, false);
    if (!pollT) pollT = global.setInterval(function () { push('poll'); }, POLL_MS);
  }

  /* ── lazy load ───────────────────────────────────────────────────────────── */
  function loadScript(src, then) {
    var s = doc.createElement('script');
    s.src = src; s.defer = true;
    s.addEventListener('error', function () { st.state = 'error'; st.errors.push('load:' + src); }, false);
    s.addEventListener('load', function () { if (then) then(); }, false);
    doc.head.appendChild(s);
  }

  function boot() {
    if (injected) return;
    injected = true;
    st.state = 'loading';

    var link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'void-aperture.css?v=' + KEY;
    doc.head.appendChild(link);

    /* Order is a dependency, not a preference: the geometry engine must exist before the
       identity layer that paints it. */
    loadScript('void-filaments.js?v=' + KEY, function () {
      loadScript('void-aperture.js?v=' + KEY, function () {
        var a = global.VoidAperture;
        if (!a || typeof a.setMedia !== 'function' || typeof a.setPresence !== 'function') {
          st.state = 'error'; st.errors.push('VoidAperture surface missing'); return;
        }
        /* Presence: the dormant haze only. Nothing in this release wakes the identity. */
        try { a.setPresence('idle'); } catch (e) { st.errors.push('setPresence:' + e.message); }
        /* Center the identity on the disc before the first painted frame. */
        if (typeof a.setCore !== 'function') st.errors.push('VoidAperture.setCore missing: identity would use its fallback centre');
        st.state = 'ready';
        startWatch();
        applyCore('boot');
        push('boot');
      });
    });
  }

  /* ── public surface ──────────────────────────────────────────────────────── */
  global.VoidApertureHost = {
    version: KEY,
    status: function () {
      var a = global.VoidAperture;
      return {
        enabled: st.enabled, reason: st.reason, state: st.state,
        presence: a ? a.debugState().presence : st.presence,
        layerLive: !!(a && a.isLive && a.isLive()),
        canvases: doc.querySelectorAll('#void-aperture, #aperture-atmos').length,
        truth: st.lastTruth, reads: st.reads, errors: st.errors.slice(0, 4),
        disc: st.disc, core: a && a.getCore ? a.getCore() : st.core,
        coreMoves: st.coreMoves, lastCoreReason: st.lastCoreReason
      };
    },
    mediaTruth: mediaTruth,
    discGeometry: discGeometry,
    applyCore: function () { return applyCore('manual'); },
    refresh: function () { push('manual'); return st.lastTruth; },
    /* The triangle (#void-topnav-intelligence) stays inert: awakening needs the backend, the
       provider/key architecture and an approved button contract. Until then this refuses. */
    requestAwakened: function () {
      return { granted: false, code: 'ai-backend-not-approved',
        note: 'presence is fixed at idle in this release; see RELEASE governance' };
    },
    _decide: decide
  };

  if (!decide()) return;
  if (doc.readyState === 'complete' || doc.readyState === 'interactive') boot();
  else doc.addEventListener('DOMContentLoaded', boot);
})(window, document);
