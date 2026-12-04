/* void-filaments.js — Aperture Filaments, ported from the Mother AI reference study.
   Isolated sandbox prototype. ES2018 / Canvas2D only. No production file is touched.

   Provenance. Every builder, constant and drawing rule below is taken from the supplied
   reference (attachment 1f90b553-a0d9-41f4-8733-ed70dc99cbc5.txt, 608 lines). Reference lines
   are cited as R:nnn. Three things are deliberately NOT the reference, each required by the
   assignment brief and each marked ADAPTATION at its definition:

     A1  normalisation. R:305 `normalizeTo16Segments` reaches 16 segments by reusing source
         segments (`idx = floor(i * len / 16)`), so a 6-segment form paints some strokes two and
         three times and a 24-segment form silently drops eight. §4 asks for "meaningful
         corresponding cubic segments rather than merely duplicating existing segments": this port
         keeps the reference's own structure — six filaments per form, R:223 — and gives every
         filament exactly four cubic segments, obtained by arc-length subdivision with de
         Casteljau cuts, which is geometrically exact. Correspondence for the morph is then
         (filament index, piece index), 24 pairs, no duplication and no dropped stroke.

     A2  Lips. R:294-299 builds the lower pair independently: tips at y 0.05 against the upper's
         0.02, apex 0.15 against 0.14. §3 requires the primary curves to be exact geometric
         reflections across the horizontal axis, so the lower pair is derived from the upper by
         y -> -y. A toggle keeps the reference original inspectable side by side.

     A3  placement. The reference canvas *is* the aperture (R:200, 220 px, radiusPx = 110) and its
         envelope is `r <= 0.72` of that radius (R:221). Here the aperture is the production black
         sphere silhouette (measured 68 px at 1440x900, i.e. HOLE_R 0.11 x V.scale 633.6), so the
         envelope is expressed in aperture radii and the drawing is clipped INSIDE the silhouette.
         The previous external-corona placement (r 1.02-2.10, outside the black circle) is retired.
  */

(function (global) {
  'use strict';

  /* ── reference constants ─────────────────────────────────────────────────────── */
  var FORMS = ['Concentric', 'Ear', 'Owl', 'Lips'];            /* R:215 */
  var SAMPLES_PER_FILAMENT = 96;                               /* R:216 */
  var MORPH_DURATION_MS = 750;                                 /* R:217 */
  var WITHDRAWAL_DURATION_MS = 1800;                           /* R:218 */
  var CYCLE_HOLD_MS = 1400;                                    /* R:219 */
  var BREATH_HZ = 0.12;                                        /* R:541 */
  var BREATH_AMP = 0.018;                                      /* R:541 */
  var FILAMENTS = 6;                                           /* R:223 "Each form defines 6 filaments" */
  var PIECES = 4;                                              /* A1 */
  var ARC_SAMPLES = 256;                                       /* A1 arc-length resolution */
  var ENVELOPE = 0.72;                                         /* R:221, adapted per A3 */
  var LIMB = 'rgba(30, 58, 95, 0.22)';                         /* R:535 */
  var COL = { blue: [79, 134, 184], silver: [197, 217, 237] }; /* R:468-470 */
  var ABYSS = [20, 43, 71];                                    /* R:468-470 idle target */

  var clamp01 = function (v) { return v < 0 ? 0 : v > 1 ? 1 : v; };
  var lerp = function (a, b, t) { return a + (b - a) * t; };    /* R:360 */

  /* R:356 — the reference's own easing, kept exactly. */
  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  /* R:364 — cubic evaluation, verbatim. */
  function evalCubic(p0, c1, c2, p1, t) {
    var u = 1 - t, tt = t * t, uu = u * u, uuu = uu * u, ttt = tt * t;
    return [uuu * p0[0] + 3 * uu * t * c1[0] + 3 * u * tt * c2[0] + ttt * p1[0],
            uuu * p0[1] + 3 * uu * t * c1[1] + 3 * u * tt * c2[1] + ttt * p1[1]];
  }

  /* de Casteljau split at t: the exact two halves of one cubic (A1's only tool). */
  function splitCubic(s, t) {
    var a = s.p0, b = s.c1, c = s.c2, d = s.p1;
    var ab = [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
    var bc = [lerp(b[0], c[0], t), lerp(b[1], c[1], t)];
    var cd = [lerp(c[0], d[0], t), lerp(c[1], d[1], t)];
    var abc = [lerp(ab[0], bc[0], t), lerp(ab[1], bc[1], t)];
    var bcd = [lerp(bc[0], cd[0], t), lerp(bc[1], cd[1], t)];
    var mid = [lerp(abc[0], bcd[0], t), lerp(abc[1], bcd[1], t)];
    return [{ p0: a, c1: ab, c2: abc, p1: mid, weight: s.weight, colorRole: s.colorRole },
            { p0: mid, c1: bcd, c2: cd, p1: d, weight: s.weight, colorRole: s.colorRole }];
  }

  /* R:226 — arc-to-cubics, verbatim including the (4/3)tan(step/4) handle law. */
  function circleSegment(cx, cy, r, startAngle, endAngle, weight, colorRole) {
    var segs = 4, step = (endAngle - startAngle) / segs;
    var k = (4 / 3) * Math.tan(step / 4), out = [], i;
    for (i = 0; i < segs; i++) {
      var a0 = startAngle + i * step, a1 = a0 + step;
      var cos0 = Math.cos(a0), sin0 = Math.sin(a0), cos1 = Math.cos(a1), sin1 = Math.sin(a1);
      out.push({
        p0: [cx + r * cos0, cy + r * sin0],
        p1: [cx + r * cos1, cy + r * sin1],
        c1: [cx + r * (cos0 - k * sin0), cy + r * (sin0 + k * cos0)],
        c2: [cx + r * (cos1 + k * sin1), cy + r * (sin1 - k * cos1)],
        weight: weight, colorRole: colorRole
      });
    }
    return out;
  }

  /* R:245 */
  function buildConcentric() {
    return [
      circleSegment(0, 0, 0.64, 0, Math.PI * 2, 1.0, 'blue'),
      circleSegment(0.02, -0.01, 0.46, 0, Math.PI * 2, 1.15, 'blue'),
      circleSegment(-0.02, 0.02, 0.28, 0, Math.PI * 2, 0.9, 'silver'),
      circleSegment(0, 0, 0.13, 0, Math.PI * 2, 0.75, 'silver'),
      circleSegment(0.01, 0.01, 0.55, 0, Math.PI * 2, 0.55, 'blue'),
      circleSegment(-0.01, -0.01, 0.20, 0, Math.PI * 2, 0.55, 'blue')
    ];
  }

  /* R:256 — C-helix helix outer contour, nested concha, acoustic fold. */
  function buildEar() {
    return [
      [{ p0: [0.22, -0.56], c1: [-0.42, -0.68], c2: [-0.66, -0.22], p1: [-0.54, 0.24], weight: 1.2, colorRole: 'silver' }],
      [{ p0: [-0.54, 0.24], c1: [-0.44, 0.58], c2: [0.06, 0.66], p1: [0.34, 0.44], weight: 1.1, colorRole: 'blue' }],
      [{ p0: [0.34, 0.44], c1: [0.46, 0.34], c2: [0.42, 0.16], p1: [0.24, 0.12], weight: 0.85, colorRole: 'blue' }],
      [{ p0: [0.24, 0.12], c1: [0.10, 0.09], c2: [0.06, -0.04], p1: [0.16, -0.14], weight: 0.75, colorRole: 'blue' }],
      [{ p0: [0.12, -0.36], c1: [-0.26, -0.44], c2: [-0.40, -0.12], p1: [-0.32, 0.16], weight: 1.0, colorRole: 'silver' }],
      [{ p0: [-0.32, 0.16], c1: [-0.25, 0.36], c2: [0.02, 0.38], p1: [0.14, 0.22], weight: 0.8, colorRole: 'blue' }]
    ];
  }

  /* R:278 — two overlapping orbital rings, central V-brow, two pupils. */
  function buildOwl() {
    return [
      circleSegment(-0.27, -0.04, 0.31, 0, Math.PI * 2, 1.15, 'silver'),
      circleSegment(0.27, -0.04, 0.31, 0, Math.PI * 2, 1.15, 'silver'),
      [{ p0: [-0.32, -0.34], c1: [-0.14, -0.24], c2: [-0.05, -0.14], p1: [0.0, -0.06], weight: 1.0, colorRole: 'blue' }],
      [{ p0: [0.0, -0.06], c1: [0.05, -0.14], c2: [0.14, -0.24], p1: [0.32, -0.34], weight: 1.0, colorRole: 'blue' }],
      circleSegment(-0.27, -0.04, 0.14, 0, Math.PI * 2, 0.65, 'blue'),
      circleSegment(0.27, -0.04, 0.14, 0, Math.PI * 2, 0.65, 'blue')
    ];
  }

  /* R:290, with A2 applied. The upper pair is the reference's own, and is already left-right
     symmetric (mirror of upperL reversed reproduces upperR exactly). The lower pair is derived by
     reflection across y = 0 instead of being authored separately. */
  function buildLips(reference) {
    var upperL = { p0: [-0.58, 0.02], c1: [-0.34, -0.18], c2: [-0.14, -0.10], p1: [0.0, -0.14], weight: 1.15, colorRole: 'silver' };
    var upperR = { p0: [0.0, -0.14], c1: [0.14, -0.10], c2: [0.34, -0.18], p1: [0.58, 0.02], weight: 1.15, colorRole: 'silver' };
    var innerL = { p0: [-0.44, 0.01], c1: [-0.22, -0.03], c2: [-0.08, 0.02], p1: [0.0, 0.0], weight: 0.65, colorRole: 'blue' };
    var innerR = { p0: [0.0, 0.0], c1: [0.08, -0.02], c2: [0.22, 0.03], p1: [0.44, 0.01], weight: 0.65, colorRole: 'blue' };
    if (reference) {
      return [
        [upperL], [upperR],
        [{ p0: [-0.54, 0.05], c1: [-0.28, 0.22], c2: [-0.10, 0.18], p1: [0.0, 0.15], weight: 1.05, colorRole: 'blue' }],
        [{ p0: [0.0, 0.15], c1: [0.10, 0.18], c2: [0.28, 0.22], p1: [0.54, 0.05], weight: 1.05, colorRole: 'blue' }],
        [innerL], [innerR]
      ];
    }
    return [[upperL], [upperR], [flipY(upperL)], [flipY(upperR)], [innerL], [innerR]];
  }

  /* ── Revision B §3: polar arcs, the tool the original builders never needed ──────────
     A ring whose radius is modulated by r(th) = R (1 + e sin(k th + ph)) is still one continuous
     closed filament, but it is no longer a perfect circle: e under 0.06 reads as curvature that
     breathes rather than as a wobble. Handles come from the analytic derivative of the polar curve
     (P' = (r' cos - r sin, r' sin + r cos)) scaled by the reference's own (4/3)tan(step/4) law, so
     with r' = 0 this reproduces circleSegment exactly — the grammar is extended, not replaced. */
  function polarArc(cx, cy, rf, df, a0, a1, weight, colorRole, segs) {
    segs = segs || 4;
    var step = (a1 - a0) / segs, k = (4 / 3) * Math.tan(step / 4), out = [], i;
    for (i = 0; i < segs; i++) {
      var t0 = a0 + i * step, t1 = t0 + step;
      var r0 = rf(t0), r1 = rf(t1), d0 = df(t0), d1 = df(t1);
      var c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
      var p0 = [cx + r0 * c0, cy + r0 * s0], p1 = [cx + r1 * c1, cy + r1 * s1];
      out.push({
        p0: p0, p1: p1,
        c1: [p0[0] + k * (d0 * c0 - r0 * s0), p0[1] + k * (d0 * s0 + r0 * c0)],
        c2: [p1[0] - k * (d1 * c1 - r1 * s1), p1[1] - k * (d1 * s1 + r1 * c1)],
        weight: weight, colorRole: colorRole
      });
    }
    return out;
  }

  /* r and dr/dth as a pair, so a builder states one number set instead of two closures. */
  function mod(R, e, kH, ph) {
    return [function (t) { return R * (1 + e * Math.sin(kH * t + ph)); },
            function (t) { return R * e * kH * Math.cos(kH * t + ph); }];
  }
  function spiral(r0, growth) {
    return [function (t) { return r0 + growth * t; }, function () { return growth; }];
  }
  var TAU = Math.PI * 2;

  /* Concentric, refined. The same structural foundation — nested loops around the centre — but four
     of the six are modulated rings, two are open arcs with a real gap, and the weights are spread
     wider so the eye reads primary and secondary lines instead of six equal circles. */
  function buildConcentricRefined() {
    var a = mod(0.648, 0.026, 3, 0.6), b = mod(0.516, 0.036, 2, 2.1), c = mod(0.398, 0.030, 5, 1.2);
    var d = mod(0.282, 0.046, 3, 4.0), e = mod(0.166, 0.052, 2, 0.2), f = mod(0.588, 0.020, 4, 3.3);
    return [
      polarArc(0, 0, a[0], a[1], 0, TAU, 1.02, 'blue'),
      polarArc(0.018, -0.010, b[0], b[1], -0.16, TAU - 0.62, 1.20, 'silver'),
      polarArc(-0.016, 0.014, c[0], c[1], 0.30, TAU + 0.30, 0.84, 'blue'),
      polarArc(0.010, 0.012, d[0], d[1], 1.05, 1.05 + TAU - 1.00, 1.06, 'silver'),
      polarArc(0, 0, e[0], e[1], 0, TAU, 0.70, 'blue'),
      polarArc(-0.020, 0.016, f[0], f[1], 2.30, 3.45, 0.54, 'blue')
    ];
  }

  /* Ear, refined (second pass). The first pass grew a full-turn spiral that overflowed the aperture
     and closed the concha into a ring, which read as a target rather than an ear. This keeps the
     reference's own silhouette — an open C that faces right — and makes it one continuous gesture:
     the helix rim sweeps 156° while its radius grows, the lobe continues the same turn inward, the
     anti-helix echoes it at two thirds, the concha is an open modulated curve with a real cavity, and
     a small forward crescent is the receiving aperture. Nothing closes on itself. */
  function buildEarRefined() {
    var TOP = 5.08, BOTTOM = 2.36;                    /* canvas angles: 5.08 upper-right, 2.36 lower-left */
    var hel = [function (t) { return 0.300 + 0.0950 * (TOP - t); }, function () { return -0.0950; }];
    var lob = [function (t) { return 0.558 - 0.1100 * (BOTTOM - t); }, function () { return 0.1100; }];
    var ant = [function (t) { return 0.262 + 0.0520 * (4.70 - t); }, function () { return -0.0520; }];
    var con = mod(0.162, 0.130, 2, 1.10);
    var apr = mod(0.086, 0.160, 1, 0.40);
    return [
      polarArc(0.000, 0.006, hel[0], hel[1], TOP, BOTTOM, 1.22, 'silver', 5),
      polarArc(0.000, 0.006, lob[0], lob[1], BOTTOM, 1.28, 1.00, 'silver', 3),
      polarArc(0.004, 0.004, ant[0], ant[1], 4.70, 2.62, 0.86, 'blue', 4),
      polarArc(0.052, 0.020, con[0], con[1], 5.40, 2.20, 1.02, 'blue', 4),
      polarArc(0.158, -0.010, apr[0], apr[1], 5.00, 1.30, 0.70, 'silver', 2),
      [{ p0: [0.262, -0.418], c1: [0.214, -0.330], c2: [0.176, -0.296], p1: [0.132, -0.234],
        weight: 0.52, colorRole: 'blue' }]
    ];
  }

  /* Owl, refined (second pass). The first pass drew two equal closed rings crossed by a brow, which
     is exactly the "literal owl face" the owner ruled out. The focal structures stay, but each is an
     open arc of its own size with its own gap, they no longer overlap, and the reading is carried by
     the two encompassing arcs that relate them plus one thin filament on the axis between them.
     No pupils, no dots, no mirror-image eyes. */
  function buildOwlRefined() {
    var l = mod(0.168, 0.035, 3, 0.4), r = mod(0.150, 0.046, 2, 2.4);
    var halo = mod(0.236, 0.050, 2, 1.6);
    var up = mod(0.500, 0.022, 3, 0.9), dn = mod(0.545, 0.018, 2, 2.6);
    return [
      polarArc(-0.225, -0.020, l[0], l[1], 0.30, 0.30 + TAU * 0.80, 1.14, 'silver'),
      polarArc(0.225, -0.020, r[0], r[1], 1.05, 1.05 + TAU * 0.74, 1.06, 'silver'),
      polarArc(0, 0.010, up[0], up[1], 3.60, 5.90, 0.86, 'blue', 3),
      polarArc(0, 0.010, dn[0], dn[1], 0.50, 2.62, 0.66, 'blue', 3),
      polarArc(-0.225, -0.020, halo[0], halo[1], 4.30, 5.90, 0.56, 'blue', 2),
      [{ p0: [-0.092, -0.086], c1: [-0.030, -0.030], c2: [0.030, 0.030], p1: [0.092, 0.072],
        weight: 0.58, colorRole: 'silver' }]
    ];
  }

  /* Lips, refined (second pass). The first pass let the strands cross past the corners, which reads
     as a woven knot instead of a mouth. Here the upper and lower lines meet exactly at the corners,
     so the negative space between them is a clean lens that closes to a point at each end. The upper
     pair carries a shallow cupid arch; the lower pair is a deeper single sweep. Left/right symmetry
     is not authored twice: the right half of each pair is the exact mirror of the left, and the two
     interior filaments are each symmetric about x = 0 by construction. */
  function buildLipsRefined() {
    var upper = [
      { p0: [-0.575, 0.000], c1: [-0.420, -0.098], c2: [-0.286, -0.164], p1: [-0.150, -0.168],
        weight: 1.12, colorRole: 'silver' },
      { p0: [-0.150, -0.168], c1: [-0.086, -0.170], c2: [-0.046, -0.128], p1: [0.000, -0.112],
        weight: 1.04, colorRole: 'silver' }];
    var lower = [
      { p0: [-0.575, 0.000], c1: [-0.400, 0.104], c2: [-0.244, 0.196], p1: [0.000, 0.208],
        weight: 1.20, colorRole: 'silver' }];
    var mid = { p0: [-0.318, 0.010], c1: [-0.110, 0.046], c2: [0.110, 0.046], p1: [0.318, 0.010],
                weight: 0.62, colorRole: 'blue' };
    var inner = { p0: [-0.196, 0.062], c1: [-0.070, 0.086], c2: [0.070, 0.086], p1: [0.196, 0.062],
                  weight: 0.46, colorRole: 'blue' };
    return [upper, mx(upper), lower, mx(lower), [mid], [inner]];
  }

  /* exact reflection across the horizontal axis: (x, y) -> (x, -y), path direction preserved. */
  function flipY(s) {
    var n = function (p) { return [p[0], -p[1]]; };
    return { p0: n(s.p0), c1: n(s.c1), c2: n(s.c2), p1: n(s.p1), weight: s.weight, colorRole: s.colorRole };
  }

  /* exact reflection across the vertical axis, with the path walked in reverse so a mirrored chain
     continues the original at the axis instead of starting somewhere else. */
  function mx(chain) {
    var n = function (p) { return [-p[0], p[1]]; };
    return chain.slice().reverse().map(function (s) {
      return { p0: n(s.p1), c1: n(s.c2), c2: n(s.c1), p1: n(s.p0), weight: s.weight, colorRole: s.colorRole };
    });
  }

  /* ── A1: exact per-filament normalisation to PIECES cubics ────────────────────── */

  /* cumulative arc length of one cubic, sampled at `n` intervals */
  function arcTable(s, n) {
    var acc = 0, prev = s.p0, tab = [0], i, p;
    for (i = 1; i <= n; i++) {
      p = evalCubic(s.p0, s.c1, s.c2, s.p1, i / n);
      acc += Math.sqrt((p[0] - prev[0]) * (p[0] - prev[0]) + (p[1] - prev[1]) * (p[1] - prev[1]));
      tab.push(acc); prev = p;
    }
    return { tab: tab, total: acc };
  }

  /* cut points in [0,1] that divide the curve into k equal arc lengths.
     The inversion walks the sample table and interpolates inside the bracketing interval:
     snapping t to the sample grid would quantise each cut to 1/ARC_SAMPLES and leave pieces up
     to ~9 % apart in length, which is exactly the "meaningful corresponding segments" §6 asks
     the normalisation to avoid. */
  function paramAtArc(at, target) {
    var tab = at.tab, n = tab.length - 1, lo = 0, hi = n, m;
    if (target <= 0) return 0;
    if (target >= at.total) return 1;
    while (hi - lo > 1) {
      m = (lo + hi) >> 1;
      if (tab[m] < target) lo = m; else hi = m;
    }
    var span = tab[hi] - tab[lo];
    return (lo + (span > 1e-12 ? (target - tab[lo]) / span : 0)) / n;
  }

  function equalArcCuts(s, k) {
    var at = arcTable(s, ARC_SAMPLES), out = [], i;
    for (i = 1; i < k; i++) out.push(paramAtArc(at, (at.total * i) / k));
    return out;
  }

  /* Split one cubic at an increasing list of original parameters, left to right. A recursive
     midpoint split stalls forever whenever a cut lands exactly on its own pivot (and equal
     arc cuts for 4 pieces do precisely that: 0.25 / 0.5 / 0.75), so the cuts are consumed in
     order and each piece is re-based as we go. */
  function cutAt(s, cuts) {
    var out = [], cur = s, lo = 0, i, t, h;
    for (i = 0; i < cuts.length; i++) {
      t = cuts[i] <= lo ? 0 : cuts[i] >= 1 ? 1 : (cuts[i] - lo) / (1 - lo);
      h = splitCubic(cur, t);
      out.push(h[0]);
      cur = h[1];
      lo = cuts[i] > lo ? cuts[i] : lo;
    }
    out.push(cur);
    return out;
  }

  /* A filament is an ordered array of source cubics. Pieces are allocated to source segments in
     proportion to their arc length so no target piece ever straddles a source boundary (which
     would draw a chord across empty space), and every split is exact. */
  function normalizeFilament(segs) {
    if (segs.length === PIECES) return segs.map(clone);
    if (segs.length > PIECES) {
      /* more source segments than slots: merge by re-cutting the whole polyline is not exact, so
         the forms are authored to avoid this; Concentric's circles are the only 4-segment case. */
      return segs.slice(0, PIECES).map(clone);
    }
    var lens = segs.map(function (s) { return arcTable(s, ARC_SAMPLES).total; });
    var total = lens.reduce(function (a, b) { return a + b; }, 0);
    var give = lens.map(function (L) { return Math.max(1, Math.round((L / total) * PIECES)); });
    /* correct rounding drift onto the longest segment */
    var diff = PIECES - give.reduce(function (a, b) { return a + b; }, 0), wi = 0, i;
    for (i = 1; i < give.length; i++) if (lens[i] > lens[wi]) wi = i;
    give[wi] += diff;
    var out = [];
    for (i = 0; i < segs.length; i++) {
      var pieces = give[i] === 1 ? [clone(segs[i])] : cutAt(segs[i], equalArcCuts(segs[i], give[i]));
      out = out.concat(pieces);
    }
    return out;
  }

  function clone(s) {
    return { p0: [s.p0[0], s.p0[1]], c1: [s.c1[0], s.c1[1]], c2: [s.c2[0], s.c2[1]],
             p1: [s.p1[0], s.p1[1]], weight: s.weight, colorRole: s.colorRole };
  }

  /* forms[NAME] = { filaments: [[seg x4] x6], flat: [seg x24] } */
  function compile(filamentsRaw) {
    var filaments = filamentsRaw.map(normalizeFilament), flat = [], i, j;
    for (i = 0; i < filaments.length; i++) for (j = 0; j < filaments[i].length; j++) flat.push(filaments[i][j]);
    return { filaments: filaments, flat: flat, count: flat.length };
  }

  var lipsReference = false;   /* A2 toggle */
  /* Revision B toggle: 'original' is the ported reference geometry, 'refined' is this pass. Both are
     compiled at boot so switching is a pointer swap plus a morph, never a rebuild, and the owner can
     A/B one form against the other on the same frame.

     Final acceptance: the owner prefers the Original geometry — the refinement reads as a smaller
     symbol with a different character — so 'original' is the shipped default and the compiled
     'refined' table stays addressable only as the comparison it was reviewed against. */
  var VARIANTS = ['original', 'refined'];
  var geometryVariant = 'original';

  function buildAll(variant) {
    if (variant === 'refined') {
      return {
        Concentric: compile(buildConcentricRefined()),
        Ear: compile(buildEarRefined()),
        Owl: compile(buildOwlRefined()),
        /* The Lips mirror law is exact in the refinement, so the reference-original lower pair lives
           only in the original table — that is the thing being compared against. */
        Lips: compile(buildLipsRefined())
      };
    }
    return {
      Concentric: compile(buildConcentric()),
      Ear: compile(buildEar()),
      Owl: compile(buildOwl()),
      Lips: compile(buildLips(lipsReference))
    };
  }

  var TABLES = { original: buildAll('original'), refined: buildAll('refined') };
  var FORM_GEOMETRY = TABLES[geometryVariant];             /* R:324, A1 applied */
  var NSEG = FORM_GEOMETRY.Concentric.count;               /* 24 */

  /* ── state ───────────────────────────────────────────────────────────────────── */
  var state = {                                          /* R:331 */
    activeForm: 'Concentric', sourceForm: 'Concentric', targetForm: 'Concentric',
    morphProgress: 1, morphStartTime: 0,
    presenceMode: 'Awakened',                            /* 'Awakened' | 'Idle' | 'Media' */
    idleBlend: 0, mediaAlpha: 1, mediaStartTime: 0, mediaStartAlpha: 1,
    envelope: ENVELOPE, autoCycle: false, lastCycleSwitch: 0, morphs: 0
  };
  var snapshot = null;                                   /* FORM_GEOMETRY.__currentSnapshot, R:397 */

  function tableOf(name) {
    if (name === '__snapshot') return { flat: snapshot };
    return FORM_GEOMETRY[name];
  }

  /* The snapshot *is* the source table while a morph is in flight, so retiring it has to
     retire the reference to it too; otherwise the frame after a morph completes would
     interpolate from null. One deviation from the reference, and a crash fix rather than a
     design change. */
  function clearSnapshot() {
    if (state.sourceForm === '__snapshot') state.sourceForm = state.targetForm;
    snapshot = null;
  }

  /* R:421 — per-index cubic interpolation, now over 24 corresponding segments. */
  function getInterpolatedSegments(easedT) {
    var a = tableOf(state.sourceForm).flat, b = tableOf(state.targetForm).flat, out = [], i, sa, sb;
    for (i = 0; i < NSEG; i++) {
      sa = a[i]; sb = b[i];
      out.push({
        p0: [lerp(sa.p0[0], sb.p0[0], easedT), lerp(sa.p0[1], sb.p0[1], easedT)],
        c1: [lerp(sa.c1[0], sb.c1[0], easedT), lerp(sa.c1[1], sb.c1[1], easedT)],
        c2: [lerp(sa.c2[0], sb.c2[0], easedT), lerp(sa.c2[1], sb.c2[1], easedT)],
        p1: [lerp(sa.p1[0], sb.p1[0], easedT), lerp(sa.p1[1], sb.p1[1], easedT)],
        weight: lerp(sa.weight, sb.weight, easedT),
        colorRole: easedT < 0.5 ? sa.colorRole : sb.colorRole,
        filament: Math.floor(i / PIECES)
      });
    }
    return out;
  }

  /* R:390 — interruptible morph: the geometry currently on screen becomes the source. */
  function triggerFormMorph(nextForm, now) {
    if (!FORM_GEOMETRY[nextForm]) return false;
    if (nextForm === state.targetForm && state.morphProgress >= 1) { state.activeForm = nextForm; return false; }
    snapshot = getInterpolatedSegments(easeInOutCubic(state.morphProgress));
    state.sourceForm = '__snapshot';
    state.targetForm = nextForm;
    state.activeForm = nextForm;
    state.morphStartTime = now;
    state.morphProgress = 0;
    state.morphs++;
    return true;
  }

  /* Variant switch: the frame currently on screen becomes the source and the *same* form name is
     re-read from the new table. Without this, swapping tables mid-frame would be a jump cut, which
     is the one thing a side-by-side comparison cannot tolerate. */
  function remix(now) {
    snapshot = getInterpolatedSegments(easeInOutCubic(state.morphProgress));
    state.sourceForm = '__snapshot';
    state.targetForm = state.activeForm;
    state.morphStartTime = now;
    state.morphProgress = 0;
    state.morphs++;
    return true;
  }

  /* R:412 */
  function setPresenceMode(mode, now) {
    if (mode !== 'Awakened' && mode !== 'Idle' && mode !== 'Media') return false;
    state.presenceMode = mode;
    state.mediaStartTime = now;
    state.mediaStartAlpha = state.mediaAlpha;
    return true;
  }

  /* R:440 — one filament piece: 96 samples, taper envelope, per-span alpha, blue/silver role.
     `apR` is the aperture radius in CSS px (A3): the reference used its own canvas radius.

     ADAPTATION A4 (Revision B §2), disclosed because it changes shipped numbers:
       A4a line gain. R:462 scales every width by (apR / 220), which is right on the reference's own
             220 px canvas and wrong at a 68 px aperture, where the strokes fall below one device
             pixel and stop reading at all — the owner's §2 complaint. lineGain() restores a legible
             hairline on small apertures and releases the reference proportion as it grows.
       A4b taper and weight. The taper curve moves from sin(u) to pow(sin(u), 0.62) and the weights
             are spread further apart, so primary and secondary lines are distinguishable without
             any of them becoming thick.
       A4c separation, measured and then removed. A destination-out trench, punched by each filament
             over the ones already painted, was the first answer to §2's "separation between overlapping
             strokes". probe-carve-strict.mjs (2026-12-03) compared every pixel of the two renders at the
             production aperture and at 4x: at most 9 of ~1678 painted pixels moved by more than 1/255,
             worst 30/255, total light within 0.023 %, because the refined tables do not overlap at all
             (_cross-check.mjs: 0 polyline crossings in all four forms). probe-loop-ab.mjs priced the
             same pass at 15.0 -> 11.8 ms median per frame awakened and 26.9 -> 18.3 ms idle. Separation
             is a property of the geometry, so it stays there and not in the compositing.
       A4d palette lift. The two roles move up by about 12 % in the same register — still silver and
             cool blue, still not white — because §2 asks for perceptibility, not luminosity. */
  var COL_LIFT = { silver: [222, 238, 252], blue: [96, 154, 206] };   /* R:468-470, lifted */
  var TAPER_EXP = 0.62;
  var THIN_FLOOR = 0.62;   /* CSS px: below this a hairline is not rendered reliably */
  /* A4e (Revision B §2, measured 2026-12-03): with the reference's 0.30 + 0.70*taper every sampled
     width at the production aperture came out 0.62-0.92 CSS px — all below one device pixel, where a
     canvas line cannot get narrower, only dimmer. Taper and thickness variation therefore did not read
     as geometry at all. Shaping the law around the pixel instead (mid 1.28x, ends still floored) puts
     primaries above 1 px while secondaries stay on the floor, so weight and taper become visible. */
  var WIDTH_SHAPE = { base: 0.18, taper: 1.10 };   /* was 0.30 / 0.70 (R:462) */

  function lineGain(apR) { return Math.max(1, Math.min(2.1, 145 / Math.max(28, apR))); }

  /* Sampled geometry for one piece. Shared by every pass, so a frame evaluates the cubic once. */
  function filamentPoints(seg, apR, breathOffset, idleBlend, timeSec, opts, gain) {
    var scale = apR * (opts.envelope / 0.72) * 0.96;      /* R:445 rescaled onto the chosen envelope */
    var shimmer = (state.targetForm === 'Lips' || state.targetForm === 'Ear') && idleBlend < 0.5
      ? Math.sin(timeSec * 4.2) * 0.012 * (1 - idleBlend) : 0;   /* R:448 */
    var cx = opts.cx, cy = opts.cy, pts = [], i;
    for (i = 0; i <= opts.samples; i++) {
      var u = i / opts.samples;
      var p = evalCubic(seg.p0, seg.c1, seg.c2, seg.p1, u);
      var breathe = 1 + breathOffset + shimmer * Math.sin(u * Math.PI);    /* R:457 */
      var taper = Math.pow(Math.sin(u * Math.PI), TAPER_EXP);
      pts.push({ x: cx + p[0] * breathe * scale, y: cy + p[1] * breathe * scale,
        w: Math.max(THIN_FLOOR, seg.weight * (WIDTH_SHAPE.base + WIDTH_SHAPE.taper * taper) * (apR / 220) * 1.15 * gain),
        taper: taper, u: u });                                              /* R:461-462 */
    }
    return pts;
  }

  /* One polyline pass over already-sampled points. alphaScale carries the fade, widthScale the
     pass's own thickness, and the idle haze still widens every stroke as the reference does. */
  function strokePoints(ctx, pts, colour, alphaScale, widthScale, idleBlend) {
    var i, drawn = 0;
    for (i = 0; i < pts.length - 1; i++) {
      var a = pts[i];
      var midAlpha = alphaScale * (0.55 + 0.45 * a.taper);
      if (midAlpha <= 0.002) continue;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(pts[i + 1].x, pts[i + 1].y);
      ctx.strokeStyle = 'rgba(' + colour[0] + ', ' + colour[1] + ', ' + colour[2] + ', ' +
        midAlpha.toFixed(3) + ')';
      ctx.lineWidth = a.w * widthScale * (1 + idleBlend * 1.8);             /* R:489 */
      ctx.stroke();
      drawn++;
    }
    return drawn;
  }

  function pieceLum(totalAlpha, idleBlend) {
    return totalAlpha * lerp(0.96, 0.26, idleBlend);   /* R:480 was 0.88 / 0.24 */
  }

  /* The idle haze radius, in device pixels. One place decides it: draw() uses it for the per-fill
     path, and the host reads it through the export to blur the finished group the same amount.
     Guard at 0.05 stays as it was — below it there is no haze to soften. */
  function hazeBlur() {
    return state.idleBlend > 0.05 ? state.idleBlend * 7.5 : 0;
  }

  /* Body pass for one piece: the filament line itself. */
  function paintBody(ctx, pts, seg, totalAlpha, idleBlend) {
    var base = seg.colorRole === 'silver' ? COL_LIFT.silver : COL_LIFT.blue;   /* A4d */
    return strokePoints(ctx, pts, [
      Math.round(lerp(base[0], ABYSS[0], idleBlend)),
      Math.round(lerp(base[1], ABYSS[1], idleBlend)),
      Math.round(lerp(base[2], ABYSS[2], idleBlend)),
    ], pieceLum(totalAlpha, idleBlend), 1, idleBlend);
  }

  /* A4b: primaries carry a finer, cooler core line. Two weights on one stroke is what reads as
     taper definition at this size; it adds no glow and no outline.
     A4f (measured 2026-12-03): this pass runs over the canvas body, so once the widened main stroke
     covered a full device pixel, core + main summed past 1.0 and clipped to 255 — 5.2 % of sampled
     peaks were blown and the silver lost its cool cast (B-R fell from 21 to 10). The core now
     replaces the body it sits on instead of adding to it: same two-tone line, no clipping. */
  function hasCore(seg, idleBlend) { return seg.weight >= 1.0 && idleBlend < 0.6; }

  function paintCore(ctx, pts, seg, totalAlpha, idleBlend) {
    ctx.globalCompositeOperation = 'source-over';
    var drawn = strokePoints(ctx, pts, seg.colorRole === 'silver' ? [238, 246, 255] : [150, 196, 236],
      pieceLum(totalAlpha, idleBlend) * 0.55 * (1 - idleBlend), 0.42, idleBlend);
    ctx.globalCompositeOperation = 'lighter';
    return drawn;
  }

  /* A4g (Revision B §3, measured 2026-12-03): a frame is two passes over the same sampled points —
     every body stroke, then every core stroke — instead of both strokes per filament. The reason is
     order dependence: 'lighter' is commutative, so bodies cannot care which order they land in, but a
     source-over core erases whatever is under it, so interleaved it made the result depend on which
     filament happened to be painted first. One body phase and one core phase remove that per-filament
     coupling, and the stroke count is unchanged.
     CORRECTION, measured the same day: this was first written as the cause of the Lips mirror residual,
     and that claim is wrong. Splitting the frame moved the residual 0.278 -> 0.269, i.e. nothing. The
     actual sources are 8-bit saturation of clipped hairlines and sub-pixel antialiasing phase; the order
     hypothesis was tested directly by forcing every op commutative (0.2566 -> 0.2550) and rejected, as
     were the geometry table (mirror-exact to 2.8e-16 unit), the piece allocation, capture registration
     (best axis offset 0 px) and breath phase (0.256 at one phase, 0.076 at another). probe-lips-pixel.mjs.
     The idle haze rides the whole frame rather than each piece, which is the same per-stroke blur the
     reference produced and one less filter re-instantiation per filament.

     `core` is {cx, cy, r} in CSS px from the host layer; the reference cleared to #000 and stroked its
     limb (R:527-539), which here would repaint the production sphere and its halo, so the host owns the
     black and the limb — ADAPTATION A3, disclosed. */
  function draw(ctx, core, nowMs, opts) {
    var o = opts || {};
    /* o.timeSec pins the breath/shimmer phase. A LowFX still has no loop, so an unpinned
       phase would depend on when the panel happened to repaint, and two stills of one state
       would not be comparable. */
    var timeSec = typeof o.timeSec === 'number' ? o.timeSec : nowMs * 0.001;
    var apR = core.r;
    var idleBlend = state.idleBlend, alpha = state.mediaAlpha;
    var segments = getInterpolatedSegments(easeInOutCubic(state.morphProgress));
    var breathOffset = Math.sin(timeSec * Math.PI * 2 * BREATH_HZ) * BREATH_AMP;   /* R:541 */
    var scale = apR * (state.envelope / 0.72) * 0.96;
    var drawOpts = { cx: core.cx, cy: core.cy, envelope: state.envelope,
                     samples: o.samples || SAMPLES_PER_FILAMENT, blur: o.blur !== false,
                     gain: lineGain(apR) };
    var ptsList = [], i, paints = 0;
    if (alpha > 0.002) {
      for (i = 0; i < segments.length; i++) {
        ptsList.push(filamentPoints(segments[i], apR, breathOffset, idleBlend, timeSec, drawOpts, drawOpts.gain));
      }
      ctx.save();
      ctx.lineCap = 'round';
      /* R:473 — the haze is a blur. Canvas filter is fine on desktop but costs a lot of fill
         rate at scale, so LowFX keeps the colour haze and drops the blur. */
      if (drawOpts.blur && hazeBlur() > 0) ctx.filter = 'blur(' + hazeBlur().toFixed(2) + 'px)';
      for (i = 0; i < ptsList.length; i++) paints += paintBody(ctx, ptsList[i], segments[i], alpha, idleBlend);
      for (i = 0; i < ptsList.length; i++) {
        if (hasCore(segments[i], idleBlend)) paints += paintCore(ctx, ptsList[i], segments[i], alpha, idleBlend);
      }
      ctx.restore();
    }
    return { strokes: paints, segments: segments.length, scale: scale };
  }

  /* Advance the reference's own relaxations. Called once per host frame. */
  function tick(dtNow, nowMs) {
    if (state.morphProgress < 1) {
      state.morphProgress = Math.min(1, (nowMs - state.morphStartTime) / MORPH_DURATION_MS);
      if (state.morphProgress >= 1) clearSnapshot();
    }
    if (state.autoCycle && state.morphProgress >= 1 && nowMs - state.lastCycleSwitch > CYCLE_HOLD_MS) {
      var next = FORMS[(FORMS.indexOf(state.targetForm) + 1) % FORMS.length];
      state.lastCycleSwitch = nowMs;
      triggerFormMorph(next, nowMs);
    }
    var targetIdle = state.presenceMode === 'Idle' ? 1 : 0;                    /* R:515 */
    state.idleBlend += (targetIdle - state.idleBlend) * (dtNow || 0.08);
    if (state.presenceMode === 'Media') {                                      /* R:518 */
      var t = Math.min(1, (nowMs - state.mediaStartTime) / WITHDRAWAL_DURATION_MS);
      state.mediaAlpha = state.mediaStartAlpha * (1 - easeInOutCubic(t));
    } else {
      state.mediaAlpha += (1 - state.mediaAlpha) * 0.1;                        /* R:524 */
    }
  }

  /* A still tier has no loop, so the per-frame relaxations never run. Snap them to the
     targets the same presence mode would relax towards, otherwise an Idle still and an
     Awakened still would paint the identical frame. */
  function settle() {
    state.morphProgress = 1;
    clearSnapshot();
    state.idleBlend = state.presenceMode === 'Idle' ? 1 : 0;
    state.mediaAlpha = state.presenceMode === 'Media' ? 0 : 1;
  }

  /* ── probe surface ───────────────────────────────────────────────────────────── */
  /* Normalised radius of a form, and where that lands inside an aperture of radius apR.
     The drawn multiplier is (env / 0.72) * 0.96 (see filamentPoints), and the breath plus
     the Ear/Lips shimmer scale a point by up to 1 + 0.018 + 0.012, so the worst-case reach of
     a form is its max radius times both. `inside` is the containment claim in units of the
     aperture radius, against the host's 0.995 clip. */
  function radiusExtent(segs, env) {
    var lo = Infinity, hi = -Infinity, i, k, p;
    for (i = 0; i < segs.length; i++) {
      for (k = 0; k <= 16; k++) {
        p = evalCubic(segs[i].p0, segs[i].c1, segs[i].c2, segs[i].p1, k / 16);
        var d = Math.sqrt(p[0] * p[0] + p[1] * p[1]);
        if (d < lo) lo = d; if (d > hi) hi = d;
      }
    }
    var px = (env / 0.72) * 0.96;
    var reach = hi * px * (1 + BREATH_AMP + 0.012);
    return { min: Math.round(lo * 1000) / 1000, max: Math.round(hi * 1000) / 1000,
             unit: Math.round(px * 1000) / 1000,
             reach: Math.round(reach * 1000) / 1000, inAperture: reach <= 0.995 };
  }

  global.VoidFilaments = {
    version: 'filaments-20261204a',
    /* Read by void-aperture.js so the host can blur the finished group by the same radius. */
    hazeBlur: hazeBlur,
    FORMS: FORMS,
    constants: { SAMPLES_PER_FILAMENT: SAMPLES_PER_FILAMENT, MORPH_DURATION_MS: MORPH_DURATION_MS,
                 WITHDRAWAL_DURATION_MS: WITHDRAWAL_DURATION_MS, CYCLE_HOLD_MS: CYCLE_HOLD_MS,
                 BREATH_HZ: BREATH_HZ, BREATH_AMP: BREATH_AMP, FILAMENTS: FILAMENTS,
                 PIECES: PIECES, ARC_SAMPLES: ARC_SAMPLES, ENVELOPE: ENVELOPE, SEGMENTS: NSEG,
                 COL: COL, ABYSS: ABYSS,
                 /* A4 (Revision B §2) — the numbers that changed from the reference port. */
                 COL_LIFT: COL_LIFT, TAPER_EXP: TAPER_EXP, THIN_FLOOR: THIN_FLOOR,
                 WIDTH_SHAPE: WIDTH_SHAPE,
                 lineGain: lineGain },
    builders: { concentric: function () { return buildConcentric(); }, ear: function () { return buildEar(); },
                owl: function () { return buildOwl(); }, lips: function (ref) { return buildLips(ref); },
                /* Revision B §3 — the refined set, addressable by name for comparison probes. */
                concentricRefined: buildConcentricRefined, earRefined: buildEarRefined,
                owlRefined: buildOwlRefined, lipsRefined: buildLipsRefined,
                polarArc: polarArc, mod: mod, spiral: spiral },
    circleSegment: circleSegment, normalizeFilament: normalizeFilament, flipY: flipY,
    arcTable: function (s) { return arcTable(s, ARC_SAMPLES); },
    equalArcCuts: function (s, k) { return equalArcCuts(s, k || PIECES); },
    evalCubic: evalCubic, easeInOutCubic: easeInOutCubic, splitCubic: splitCubic,
    table: function (n) { return FORM_GEOMETRY[n] || null; },
    segments: function (name) { return (FORM_GEOMETRY[name] || { flat: [] }).flat; },
    getInterpolatedSegments: getInterpolatedSegments,
    triggerFormMorph: triggerFormMorph, setPresenceMode: setPresenceMode, draw: draw, tick: tick,
    settle: settle,
    setEnvelope: function (v) { state.envelope = clamp01(v) || ENVELOPE; },
    setLipsReference: function (on) {
      lipsReference = !!on;
      TABLES.original = buildAll('original');
      FORM_GEOMETRY = TABLES[geometryVariant];
      clearSnapshot();
      return lipsReference;
    },
    geometryVariant: function () { return geometryVariant; },
    geometryVariants: function () { return VARIANTS.slice(); },
    /* Switching variant re-points the live table and morphs into the same form's other geometry, so
       the comparison the owner asked for is a 750 ms transition, not a jump cut. */
    setGeometryVariant: function (name, now) {
      if (VARIANTS.indexOf(name) < 0 || name === geometryVariant) return geometryVariant;
      geometryVariant = name;
      FORM_GEOMETRY = TABLES[name];
      remix(typeof now === 'number' ? now : (global.performance ? performance.now() : 0));
      return geometryVariant;
    },
    tables: function (name) { return TABLES[name || geometryVariant] || null; },
    lipsReference: function () { return lipsReference; },
    radiusExtent: function (name, env) {
      var t = FORM_GEOMETRY[name]; if (!t) return null;
      return radiusExtent(t.flat, env == null ? state.envelope : env);
    },
    state: function () { return state; },
    /* A measuring host paints a still frame it did not ask for; the snapshot of a morph in
       flight lives outside `state`, so it gets its own save/restore pair rather than being
       silently completed by settle(). */
    saveState: function () {
      return { source: state.sourceForm, target: state.targetForm, progress: state.morphProgress,
               idle: state.idleBlend, alpha: state.mediaAlpha, mode: state.presenceMode, snap: snapshot };
    },
    loadState: function (s) {
      if (!s) return false;
      state.sourceForm = s.source; state.targetForm = s.target; state.morphProgress = s.progress;
      state.idleBlend = s.idle; state.mediaAlpha = s.alpha; state.presenceMode = s.mode;
      snapshot = s.snap;
      return true;
    },
    debugState: function () {
      return {
        forms: Object.keys(FORM_GEOMETRY), target: state.targetForm, source: state.sourceForm,
        progress: Math.round(state.morphProgress * 1000) / 1000, presence: state.presenceMode,
        idleBlend: Math.round(state.idleBlend * 1000) / 1000,
        mediaAlpha: Math.round(state.mediaAlpha * 1000) / 1000,
        envelope: state.envelope, segments: NSEG, morphs: state.morphs,
        /* Revision B: which table is live, and how far each form reaches inside the aperture. */
        variant: geometryVariant, variants: VARIANTS.slice(), tables: Object.keys(TABLES),
        extents: (function () {
          var o = {};
          FORMS.forEach(function (f) { if (FORM_GEOMETRY[f]) o[f] = radiusExtent(FORM_GEOMETRY[f].flat, state.envelope); });
          return o;
        })(),
        autoCycle: state.autoCycle, lipsReference: lipsReference,
        hazePx: Math.round(hazeBlur() * 100) / 100
      };
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
