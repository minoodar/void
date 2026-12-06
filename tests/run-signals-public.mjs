/* Real application-shell browser suite for the Public Signals Delivery layer.
 *
 *   ELECTRON_RUN_AS_NODE=1 chrome-run:
 *     node cdp-run.mjs tests/run-signals-public.mjs \
 *          --url=http://127.0.0.1:8787/index.html?local-api=1
 *
 * Everything here runs the untouched index.html, void-admin.js, void-domains.js
 * and the real public layer, against tests/signals-public-server.mjs. The mock
 * is the only backend: no deployed Worker and no production D1 is contacted.
 */
const MOCK = 'http://127.0.0.1:8787';
const PAGE = MOCK + '/index.html?local-api=1';
const LIVE_ID = 'bc30d9f543481df3cdde28de6a00b846';
const LIVE_URL = 'https://minoodar.github.io/void/?follow=https%3A%2F%2Frss.com%2Fpodcasts%2Fdivan-khial%2F';

let evl;

async function mock(path, body) {
  const init = body ? { method: 'POST', body: JSON.stringify(body) } : {};
  const r = await fetch(MOCK + path, init);
  return r.json();
}

export default async function (ctx) {
  evl = async (expr) => ctx.evaljs('(function(){' + expr + '})()');
  const say = (name, ok, detail) => ctx.check(name, !!ok, detail === undefined ? '' : String(detail));
  const hits = (re) => ctx.net.all().filter((r) => re.test(r.url));
  /* ctx.clickSelector sends real mouse events at the element's centre without scrolling.
     The admin tables scroll below the fold, so an off-viewport centre hits nothing (proved
     live: elementFromPoint returned none at y=1055 in a 900px window). Scroll, settle, tap. */
  const tap = async (sel) => {
    await evl(`var el=document.querySelector(${JSON.stringify(sel)});
      if (el) el.scrollIntoView({ block: 'center' }); return !!el;`);
    await ctx.sleep(250);
    return ctx.clickSelector(sel);
  };

  /* ================= A. boot inside the real shell ================= */

  await ctx.waitFor('!!window.VoidSignalsPublic && !!window.VoidSignalsApi', 'public layer globals', 15000);
  await ctx.waitFor("!!document.getElementById('void-signals-layer') && document.querySelectorAll('#void-signals-layer .vs-sig').length > 0",
    'stars mounted', 15000);

  say('A1 both signal modules are on the page',
    await evl('return !!window.VoidSignalsApi && !!window.VoidSignalsPublic;'));
  say('A2 shell routed the signals client at the local worker',
    (await evl('return String(window.__VOID_API_BASE__);')) === MOCK, await evl('return String(window.__VOID_API_BASE__);'));
  /* Boot order, proven live: the shell creates #void-music-root only when the
     Galaxy view is built, which is after DOMContentLoaded. The layer therefore
     starts on the body fallback and the watcher has to move it. Anything that
     stays on the body is painted under that root (z-index 1000) and untouchable. */
  const bootParent = await evl(`
    var h = document.getElementById('void-signals-layer');
    return h ? (h.parentNode.id || h.parentNode.tagName) : 'none';`);
  const rootSeen = await ctx.waitFor("!!document.getElementById('void-music-root')",
    'the shell built #void-music-root', 15000);
  const migrated = await ctx.waitFor(`(function () {
    var h = document.getElementById('void-signals-layer');
    return !!h && h.parentNode.id === 'void-music-root' &&
           window.VoidSignalsPublic.counts().mount === 'galaxy';
  })()`, 'the layer followed the container', 15000);
  say('A3 real shell still booted (galaxy surface + nav + music root present)',
    rootSeen && migrated && await evl(`
      return !!document.getElementById('void-god-galaxy') &&
             !!document.getElementById('void-topnav') &&
             !!window.VoidDomains && !!window.VoidMusic && !!window.VoidLetters;`),
    'root=' + rootSeen + ' migrated=' + migrated + ' bootParent=' + bootParent + ' ' +
    await evl(`return [!!document.getElementById('void-god-galaxy'), !!document.getElementById('void-topnav'),
      typeof window.VoidDomains, typeof window.VoidMusic, typeof window.VoidLetters].join(',');`));
  const hostInfo = await evl(`
    var h = document.getElementById('void-signals-layer');
    var cs = getComputedStyle(h);
    return { tag: h.tagName, parent: h.parentNode.id || h.parentNode.tagName,
             z: cs.zIndex, pe: cs.pointerEvents, pos: cs.position, cls: h.className,
             count: h.getAttribute('data-count'), placed: h.getAttribute('data-placed'),
             geometry: h.getAttribute('data-geometry'), hidden: h.hidden,
             mount: window.VoidSignalsPublic.counts().mount,
             stars: h.querySelectorAll('.vs-sig').length };`);
  /* void-domains.css has #void-music-root > :not(...) pinning every child to z-index 2,
     which outranks the plain class rule in our sheet. The literal 950 therefore only
     survives on the body fallback; inside the container what has to hold is the order:
     above the Galaxy disc, sharing its root, and hit-testable. */
  const stack = await evl(`
    var h = document.getElementById('void-signals-layer');
    var g = document.getElementById('void-god-galaxy');
    var z = function (n) { var v = getComputedStyle(n).zIndex; return v === 'auto' ? 0 : Number(v); };
    var b = h.querySelector('.vs-sig');
    var r = b.getBoundingClientRect();
    var hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { layer: z(h), galaxy: g ? z(g) : -1, sharesRoot: !!g && h.parentNode === g.parentNode,
             hitIsStar: hit === b || b.contains(hit) };`);
  say('A4 layer mounts inside the existing Galaxy container, click-through except stars',
    hostInfo.parent === 'void-music-root' && hostInfo.pos === 'absolute' &&
    hostInfo.pe === 'none' && hostInfo.hidden === false && hostInfo.mount === 'galaxy' &&
    !/vs-layer--body/.test(hostInfo.cls) && stack.sharesRoot &&
    stack.layer > stack.galaxy && stack.hitIsStar,
    JSON.stringify(hostInfo) + ' ' + JSON.stringify(stack));
  say('A5 stars rendered for every eligible message', Number(hostInfo.stars) === 3 && hostInfo.count === '3',
    'stars=' + hostInfo.stars + ' count=' + hostInfo.count);
  say('A6 boot used the state endpoint once, never per star',
    hits(/\/signals\/state/).length === 1 && hits(/\/signals\/messages/).length === 0,
    'state=' + hits(/\/signals\/state/).length + ' messages=' + hits(/\/signals\/messages/).length);
  /* The boot contract changed with portable identity: the page now introduces itself
     with its own anonymous Visitor token, exactly once, and asks for nothing else.
     No admin path and no bearer secret may appear anywhere in a public boot. */
  const bootSignals = hits(/\/signals\//);
  const bootAdmin = hits(/\/admin\//);
  const bootTokens = await evl(`
    var t = localStorage.getItem('voidSignals.visitor.v1') || '';
    return { held: t.length, state: window.VoidSignalsPublic.visitor().state };`);
  say('A7 public boot touches only /signals, mints one identity, and stores only its token',
    bootSignals.length > 0 && bootAdmin.length === 0 &&
    hits(/\/signals\/visitor$/).length === 1 && bootTokens.held === 64 && bootTokens.state === 'minted',
    'public=' + bootSignals.length + ' admin=' + bootAdmin.length +
    ' issue=' + hits(/\/signals\/visitor$/).length + ' ' + JSON.stringify(bootTokens));
  say('A8 zero exceptions and zero console errors on boot',
    ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    'exceptions=' + JSON.stringify(ctx.exceptions.slice(0, 2)) + ' console=' + JSON.stringify(ctx.consoleErrors.slice(0, 2)));
  /* The bug this guard was written for: a body-level layer sits under the galaxy
     surface, so elementFromPoint reports the galaxy and a real click never reaches
     the star even though every computed style looks correct. */
  say('A9 every star is the topmost hit-testable element at its own centre', await evl(`
    var stars = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'));
    var bad = [];
    for (var i = 0; i < stars.length; i++) {
      var r = stars[i].getBoundingClientRect();
      var hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (hit !== stars[i] && !(hit && stars[i].contains(hit))) {
        bad.push((hit ? hit.tagName + '#' + hit.id + '.' + String(hit.className).slice(0, 18) : 'null'));
      }
    }
    return bad.length === 0;`),
    await evl(`
      var stars = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'));
      var out = [];
      for (var i = 0; i < stars.length; i++) {
        var r = stars[i].getBoundingClientRect();
        var hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        out.push(stars[i].getAttribute('data-signal-id').slice(0, 6) + '->' +
          (hit === stars[i] ? 'self' : hit ? hit.tagName + '#' + hit.id : 'null'));
      }
      return out.join(' ');`));

  /* ================= B. placement and appearance ================= */

  const geom = await evl(`
    var h = document.getElementById('void-signals-layer');
    var stars = [].slice.call(h.querySelectorAll('.vs-sig')).map(function (b) {
      var r = b.getBoundingClientRect();
      return { id: b.getAttribute('data-signal-id'), label: b.getAttribute('aria-label') || '',
               tag: b.tagName, type: b.getAttribute('type'),
               left: r.left, top: r.top, right: r.right, bottom: r.bottom,
               cx: r.left + r.width / 2, cy: r.top + r.height / 2,
               style: b.getAttribute('data-style') || '', pe: getComputedStyle(b).pointerEvents,
               opacity: getComputedStyle(b).opacity, color: b.style.getPropertyValue('--ss-color') || b.style.getPropertyValue('--ss-a'),
               tokens: [].slice.call(b.attributes).filter(function (a) { return a.name.indexOf('--ss-') === 0 || a.name === 'style'; }).length };
    });
    var chrome = {};
    ['#void-topnav', '.vm-dock', '#void-galaxy-stats', '#void-god-quill'].forEach(function (sel) {
      var n = document.querySelector(sel);
      if (!n) return;
      var r = n.getBoundingClientRect();
      chrome[sel] = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
    var g = window.VoidDomains && VoidDomains.getOrbGeometry ? VoidDomains.getOrbGeometry() : null;
    return { stars: stars, chrome: chrome, orb: g, vw: innerWidth, vh: innerHeight };`);

  say('B1 every star is a real focusable button labelled with its title',
    geom.stars.every((s) => s.tag === 'BUTTON' && s.type === 'button' && s.pe === 'auto' && s.label.length > 1),
    JSON.stringify(geom.stars.map((s) => s.tag + ':' + s.label)));
  say('B2 stars are visible (opacity above the hidden baseline)',
    geom.stars.every((s) => Number(s.opacity) > 0.2), geom.stars.map((s) => s.opacity).join(','));
  say('B3 no star overlaps reserved chrome', await evl(`
    var stars = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'));
    var sel = ['#void-topnav', '.vm-dock', '#void-galaxy-stats', '#void-god-quill', '#void-god-discover'];
    var hits = [];
    for (var i = 0; i < stars.length; i++) {
      var a = stars[i].getBoundingClientRect();
      for (var j = 0; j < sel.length; j++) {
        var n = document.querySelector(sel[j]);
        if (!n) continue;
        var b = n.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) continue;
        if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
          hits.push(stars[i].getAttribute('data-signal-id').slice(0, 6) + '@' + sel[j]);
        }
      }
    }
    return hits.length === 0;`),
    await evl(`
      var out = [];
      ['#void-topnav', '.vm-dock', '#void-galaxy-stats'].forEach(function (s) {
        var n = document.querySelector(s);
        if (!n) return;
        var r = n.getBoundingClientRect();
        out.push(s + '=' + Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.width) + 'x' + Math.round(r.height));
      });
      return out.join(' ');`));
  /* getOrbGeometry().hole is already pixels, not a ratio of R: multiplying by R turns it
     into a threshold of hundreds of px and every star looks misplaced. VoidMusicViz.holeHit
     is the shell's own test for the disc, so the check uses it when the shell is up. */
  say('B4 stars sit outside the central disc, not on it', await evl(`
    var h = document.getElementById('void-signals-layer');
    var stars = [].slice.call(h.querySelectorAll('.vs-sig'));
    var T = window.VoidSignalsPublic.__test;
    var g = T.orb();
    var viz = window.VoidMusicViz;
    var bad = [];
    for (var i = 0; i < stars.length; i++) {
      var r = stars[i].getBoundingClientRect();
      var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      var inDisc = viz && viz.holeHit ? viz.holeHit(cx, cy, 0)
        : Math.sqrt((cx - g.cx) * (cx - g.cx) + (cy - g.cy) * (cy - g.cy)) < (g.hole || 0);
      if (inDisc) bad.push(Math.round(Math.sqrt((cx - g.cx) * (cx - g.cx) +
        (cy - g.cy) * (cy - g.cy))) + '<' + Math.round(g.hole || 0));
    }
    return bad.length === 0;`),
    await evl(`
      var g = window.VoidSignalsPublic.__test.orb();
      var stars = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'));
      return stars.map(function (s) {
        var r = s.getBoundingClientRect();
        var dx = (r.left + r.width / 2) - g.cx, dy = (r.top + r.height / 2) - g.cy;
        return Math.round(Math.sqrt(dx * dx + dy * dy));
      }).join(',') + ' hole=' + Math.round(g.hole) + ' R=' + Math.round(g.R) +
      ' holeHit=' + (window.VoidMusicViz && window.VoidMusicViz.holeHit ? 'yes' : 'no');`));
  say('B5 stars stay separated from each other and inside the viewport', await evl(`
    var stars = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'));
    var min = 1e9, out = 0;
    for (var i = 0; i < stars.length; i++) {
      var a = stars[i].getBoundingClientRect();
      if (a.left < 0 || a.top < 0 || a.right > innerWidth || a.bottom > innerHeight) out++;
      for (var j = i + 1; j < stars.length; j++) {
        var b = stars[j].getBoundingClientRect();
        var dx = (a.left + a.width / 2) - (b.left + b.width / 2);
        var dy = (a.top + a.height / 2) - (b.top + b.height / 2);
        min = Math.min(min, Math.sqrt(dx * dx + dy * dy));
      }
    }
    return out === 0 && (stars.length < 2 || min >= 40);`), 'min separation measured in-page');
  say('B6 star ids match the worker feed exactly, no duplicates', await evl(`
    var api = window.VoidSignalsApi.forPage();
    return api.feed(60).then(function (r) {
      var ids = (r.data.messages || []).map(function (m) { return m.id; }).sort().join(',');
      var dom = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'))
        .map(function (b) { return b.getAttribute('data-signal-id'); }).sort();
      return { ok: dom.join(',') === ids && dom.length === new Set(dom).size, dom: dom.join(','), ids: ids };
    }).then(function (v) { return v.ok; });`),
    await evl(`var d=[].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig')).map(function(b){return b.getAttribute('data-signal-id')});return d.join(',');`));
  say('B7 appearance comes from the assigned profile, not a hardcoded demo', await evl(`
    var b = document.querySelector('[data-signal-id="${LIVE_ID}"]');
    var cs = getComputedStyle(b);
    var gold = cs.getPropertyValue('--ss-a').trim();
    var h = document.getElementById('void-signals-layer');
    return !!b.getAttribute('data-style') && h.getAttribute('data-color') === 'gold' && gold.length > 3;`),
    await evl(`var b=document.querySelector('[data-signal-id="${LIVE_ID}"]');return getComputedStyle(b).getPropertyValue('--ss-a') + ' | ' + b.getAttribute('data-style');`));
  await ctx.shot('signals-stars-desktop');

  /* ================= C. star click opens the message ================= */

  const starBox = await evl(`
    var b = document.querySelector('[data-signal-id="${LIVE_ID}"]');
    var r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  await ctx.mouseClick(starBox.x, starBox.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'reveal dialog opens', 6000);

  const reveal = await evl(`
    var d = document.querySelector('dialog.vs-reveal');
    if (!d) return null;
    var a = d.querySelector('.vs-link');
    var body = d.querySelector('.vs-reveal__body');
    return { open: d.open, modal: d.matches(':modal') || d.hasAttribute('open'),
             title: d.querySelector('.vs-reveal__title').textContent,
             kind: d.querySelector('.vs-reveal__kind').textContent,
             text: body.textContent, lines: body.querySelectorAll('.vs-line').length,
             gap: body.querySelectorAll('.vs-line--gap').length,
             anchors: d.querySelectorAll('a').length,
             href: a ? a.getAttribute('href') : null, resolved: a ? a.href : null,
             target: a ? a.getAttribute('target') : null, rel: a ? a.getAttribute('rel') : null,
             relLower: a ? (a.rel || '').toLowerCase() : null,
             lang: d.getAttribute('lang'),
             bidi: getComputedStyle(body.querySelector('.vs-line')).unicodeBidi,
             align: getComputedStyle(body.querySelector('.vs-line')).textAlign,
             tags: [].slice.call(body.querySelectorAll('*')).map(function (n) { return n.tagName; }).filter(function (t, i, arr) { return arr.indexOf(t) === i; }).sort().join('/'),
             host: d.parentNode.id || d.parentNode.tagName,
             vis: getComputedStyle(d).visibility, op: getComputedStyle(d).opacity,
             dlgPointer: getComputedStyle(d).pointerEvents,
             layerPointer: getComputedStyle(d.parentNode).pointerEvents,
             hitInside: (function () {
               var c = d.querySelector('.vs-reveal__close').getBoundingClientRect();
               var e = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
               return d === e || d.contains(e);
             })(),
             focus: document.activeElement ? document.activeElement.className : '' };`);
  say('C1 the star opens a modal surface with its own title', reveal && reveal.open && reveal.title === 'پیام تست',
    reveal ? reveal.title + ' open=' + reveal.open : 'no dialog');
  say('C2 the complete body is rendered, not truncated',
    reveal && reveal.text.indexOf('با این لینک میتوانید یک پادکست درجه یک را اضافه کنید') !== -1 &&
    reveal.text.indexOf(LIVE_URL) !== -1, reveal ? reveal.text.slice(0, 90) : 'no dialog');
  say('C3 category and weight appear as context only',
    reveal && /event/i.test(reveal.kind) && /needs a look/.test(reveal.kind), reveal ? reveal.kind : '');
  say('C4 the URL became a real anchor with the exact target', reveal &&
    reveal.anchors === 1 && reveal.href === LIVE_URL && reveal.resolved === LIVE_URL,
    reveal ? JSON.stringify({ n: reveal.anchors, href: reveal.href }) : '');
  say('C5 anchor opens externally and cross-origin safe',
    reveal && reveal.target === '_blank' && reveal.rel === 'noopener noreferrer',
    reveal ? reveal.target + ' / ' + reveal.relLower : '');
  say('C6 Persian text keeps plaintext bidi and logical alignment',
    reveal && (reveal.bidi === 'plaintext' || reveal.bidi === 'normalize-script') && reveal.align === 'start',
    reveal ? reveal.bidi + '/' + reveal.align : '');
  /* The body renderer only ever creates line/anchor elements, so the tag set is a
     closed allowlist rather than one concatenated string matched as a single token. */
  say('C7 body uses text nodes only (no markup element survives)', (function () {
    if (!reveal) return false;
    var allowed = { A: 1, BR: 1, DIV: 1, P: 1, SPAN: 1, UL: 1, LI: 1 };
    var seen = reveal.tags.split('/');
    var rogue = seen.filter(function (t) { return !allowed[t]; });
    return seen.indexOf('SCRIPT') === -1 && rogue.length === 0;
  })(), reveal ? reveal.tags : '');
  /* Approved mount: the reveal is a sibling of the star layer inside #void-music-root,
     which the shell allowlists in Music Mode. Mounting on <html> instead would let the
     `html.vm-on > *` sweep hide it, so the real property under test is "not swept":
     computed visibility/opacity plus a hit-test that resolves inside the dialog. */
  say('C8 dialog mounts inside the Galaxy container and stays visible and hittable',
    reveal && reveal.host === 'void-music-root' && reveal.vis === 'visible' && reveal.op === '1' &&
    reveal.dlgPointer === 'auto' && reveal.layerPointer === 'none' && reveal.hitInside === true,
    reveal ? JSON.stringify({ host: reveal.host, vis: reveal.vis, op: reveal.op,
      dlgPointer: reveal.dlgPointer, layerPointer: reveal.layerPointer, hitInside: reveal.hitInside }) : 'no dialog');
  say('C9 an accessible close control took focus',
    reveal && /vs-reveal__close/.test(reveal.focus), reveal ? reveal.focus : '');
  await ctx.shot('signals-reveal-url');

  /* clicking the anchor must not steal the visitor away from Void */
  const linkRect = await evl(`
    var a = document.querySelector('dialog.vs-reveal .vs-link');
    if (!a) return null;
    var r = a.getBoundingClientRect();
    return { x: r.left + 4, y: r.top + r.height / 2 };`);
  const before = await evl('return location.href;');
  await ctx.mouseClick(linkRect.x, linkRect.y);
  await ctx.sleep(700);
  const after = await evl('return location.href;');
  say('C10 activating the link leaves the Void page in place', after === before, after);
  say('C11 no exception from the click path', ctx.exceptions.length === 0, JSON.stringify(ctx.exceptions.slice(0, 2)));

  await ctx.clickSelector('.vs-reveal__close');
  await ctx.sleep(300);
  const closed = await evl(`
    return { dialogs: document.querySelectorAll('dialog.vs-reveal').length,
             open: !!(window.VoidSignalsPublic.instance().reveal),
             focus: document.activeElement ? document.activeElement.getAttribute('data-signal-id') : null,
             read: window.VoidSignalsPublic.readState('${LIVE_ID}') };`);
  say('C12 close removes the surface completely and returns focus to the star',
    closed.dialogs === 0 && !closed.open && closed.focus === LIVE_ID, JSON.stringify(closed));

  /* C13, the original requirement kept whole: open by clicking a star, confirm the star is
     the originating focus target, press Escape EXACTLY ONCE, confirm the surface is gone,
     focus is back on that star, and focus is still there once the shell's handlers have run.
     Root cause of the earlier failure, measured live rather than assumed: Music Mode routes
     keydown on document in the capture phase (void-music.js:2955 -> onKey), where a bare
     Escape with no pop open calls exit() and then stopImmediatePropagation(), so the dialog
     never received the key and no cancel event fired. The reveal now claims a bare Escape on
     window capture, which is the phase ahead of document capture and the pattern the page
     already uses for its other top-layer windows (index.html:1635, void-invite.js:165). */
  const escBefore = await evl(`
    var b = document.querySelector('[data-signal-id="${LIVE_ID}"]');
    var r = b.getBoundingClientRect();
    var root = document.getElementById('void-music-root');
    var cs = getComputedStyle(root);
    return { x: r.left + r.width / 2, y: r.top + r.height / 2,
             vmOn: document.body.classList.contains('void-music-on'),
             rootVis: cs.visibility, rootOp: cs.opacity, rootDisp: cs.display,
             galaxy: !!document.getElementById('void-god-galaxy') };`);
  await ctx.mouseClick(escBefore.x, escBefore.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'reveal for escape', 6000);
  const escOrigin = await evl(`
    var st = window.VoidSignalsPublic.instance();
    var d = document.querySelector('dialog.vs-reveal');
    var star = document.querySelector('[data-signal-id="${LIVE_ID}"]');
    return { modal: d.matches(':modal'), inDialog: d.contains(document.activeElement),
             originIsStar: st.lastFocus === star,
             originSid: st.lastFocus ? st.lastFocus.getAttribute('data-signal-id') : null };`);
  await ctx.key('Escape');
  await ctx.sleep(250);
  const escOnce = await evl(`
    return { dialogs: document.querySelectorAll('dialog.vs-reveal').length,
             open: !!window.VoidSignalsPublic.instance().reveal,
             focus: document.activeElement ? document.activeElement.getAttribute('data-signal-id') : null };`);
  await ctx.sleep(1400);
  const escSettled = await evl(`
    var root = document.getElementById('void-music-root');
    var cs = root ? getComputedStyle(root) : {};
    var a = document.activeElement;
    return { dialogs: document.querySelectorAll('dialog.vs-reveal').length,
             focus: a ? a.getAttribute('data-signal-id') : null,
             tag: a ? a.tagName + '.' + (a.className || '') : 'none',
             vmOn: document.body.classList.contains('void-music-on'),
             rootVis: cs.visibility, rootOp: cs.opacity, rootDisp: cs.display,
             galaxy: !!document.getElementById('void-god-galaxy'),
             stars: document.querySelectorAll('#void-signals-layer .vs-sig').length };`);
  say('C13 one Escape closes the reveal and leaves focus on the originating star',
    escOrigin.modal === true && escOrigin.inDialog === true && escOrigin.originIsStar === true &&
    escOnce.dialogs === 0 && !escOnce.open && escOnce.focus === LIVE_ID &&
    escSettled.dialogs === 0 && escSettled.focus === LIVE_ID &&
    escSettled.vmOn === escBefore.vmOn && escSettled.rootVis === escBefore.rootVis &&
    escSettled.rootOp === escBefore.rootOp && escSettled.galaxy === true &&
    escSettled.stars === 3,
    'origin ' + JSON.stringify(escOrigin) + ' once ' + JSON.stringify(escOnce) +
    ' settled ' + JSON.stringify(escSettled) + ' before MusicMode ' + JSON.stringify(escBefore));

  /* The claim must survive a second cycle: the window listener belongs to each reveal
     instance, so a stale or double-bound owner would show up here. */
  await ctx.mouseClick(escBefore.x, escBefore.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'reveal reopened', 6000);
  await ctx.key('Escape');
  await ctx.sleep(600);
  const escCycle = await evl(`
    var a = document.activeElement;
    return { dialogs: document.querySelectorAll('dialog.vs-reveal').length,
             open: !!window.VoidSignalsPublic.instance().reveal,
             focus: a ? a.getAttribute('data-signal-id') : null,
             vmOn: document.body.classList.contains('void-music-on') };`);
  say('C14 the Escape owner repeats: a second open closes on the first press too',
    escCycle.dialogs === 0 && !escCycle.open && escCycle.focus === LIVE_ID &&
    escCycle.vmOn === escBefore.vmOn, JSON.stringify(escCycle));

  /* ================= D. session-scoped read state ================= */

  say('D1 the opened message is remembered as read', closed.read === true);
  const readDom = await evl(`
    var b = document.querySelector('[data-signal-id="${LIVE_ID}"]');
    var other = document.querySelector('.vs-sig:not([data-signal-id="${LIVE_ID}"])');
    var holding = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if ((localStorage.getItem(k) || '').indexOf('${LIVE_ID}') >= 0) holding.push(k);
    }
    return { cls: b.className, opacity: getComputedStyle(b).opacity,
             otherCls: other ? other.className : '',
             stored: (sessionStorage.getItem('voidSignals.read.v1') || ''),
             signalKeys: Object.keys(localStorage).filter(function (k) { return /^voidSignals\\./.test(k); }).sort().join(','),
             holding: holding.join(',') };`);
  say('D2 read stars look read, unread stars stay bright',
    /is-read/.test(readDom.cls) && Number(readDom.opacity) < 0.6 && !/is-read/.test(readDom.otherCls),
    JSON.stringify(readDom));
  /* Read marks are per-session and stay in sessionStorage. The one thing allowed to
     outlive a reload is this browser's own anonymous token — a 64-hex credential, never
     a message id, a title or a body — and the shell's own keys are none of our business. */
  say('D3 read state lives in sessionStorage, and localStorage holds only the visitor token',
    readDom.stored.indexOf(LIVE_ID) !== -1 && readDom.holding === '' &&
    (readDom.signalKeys === '' || readDom.signalKeys === 'voidSignals.visitor.v1'),
    readDom.stored.slice(0, 80) + ' | voidSignals keys=' + readDom.signalKeys + ' | holding=' + readDom.holding);
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'restar after reload', 15000);
  const afterReload = await evl(`
    return { read: window.VoidSignalsPublic.readState('${LIVE_ID}'),
             cls: (document.querySelector('[data-signal-id="${LIVE_ID}"]') || {}).className || '',
             other: [].slice.call(document.querySelectorAll('.vs-sig')).filter(function (b) {
               return b.getAttribute('data-signal-id') !== '${LIVE_ID}';
             }).map(function (b) { return /is-read/.test(b.className) ? b.getAttribute('data-signal-id') : 'fresh'; }).join(',') };`);
  say('D4 read survives a reload in the same tab session',
    afterReload.read === true && /is-read/.test(afterReload.cls), JSON.stringify(afterReload));
  say('D5 other messages stay unread (no global read-all)',
    afterReload.other.indexOf('fresh') !== -1 && afterReload.other.indexOf(afterReload.read) === -1, afterReload.other);
  /* The module owns the record and reads sessionStorage once per page load, so an
     out-of-band clear only shows up in a fresh context. Clearing and reloading is the
     honest proof that `is-read` is derived data the layer removes, not a class a star
     keeps forever (the bug fixed in syncStars). */
  await evl("sessionStorage.removeItem('voidSignals.read.v1');return true;");
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'restar after clear', 15000);
  say('D6 clearing the record removes is-read and brightness returns',
    await evl(`var b=document.querySelector('[data-signal-id="${LIVE_ID}"]');
      return !!b && !/is-read/.test(b.className) && Number(getComputedStyle(b).opacity) > 0.9;`),
    await evl(`var b=document.querySelector('[data-signal-id="${LIVE_ID}"]');
      return b ? b.className + ' op=' + getComputedStyle(b).opacity + ' ss=' + (sessionStorage.getItem('voidSignals.read.v1') || 'cleared') : 'missing';`));

  /* ================= E. live feed changes ================= */

  const ids = await evl("return [].slice.call(document.querySelectorAll('.vs-sig')).map(function(b){return b.getAttribute('data-signal-id')}).join(',');");
  const secondId = ids.split(',').filter((i) => i !== LIVE_ID)[0];
  await mock('/__seed', { status: { id: secondId, status: 'hidden' } });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(700);
  say('E1 an admin hide removes its star',
    (await evl(`return !document.querySelector('[data-signal-id="${secondId}"]');`)),
    'hidden id ' + secondId);

  await mock('/__seed', { push: [{
    id: '9999999999999999999999999999aa', title: 'Ice profile check', status: 'active',
    category: 'release', importance: 'ambient',
    body: 'Fallback to the category profile: https://example.com/path?q=1 (trailing paren) end.'
  }] });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(800);
  const scoped = await evl(`
    var b = document.querySelector('[data-signal-id="9999999999999999999999999999aa"]');
    if (!b) return null;
    var cs = getComputedStyle(b);
    return { style: b.getAttribute('data-style'), a: cs.getPropertyValue('--ss-a').trim(),
             size: cs.getPropertyValue('--ss-size').trim() };`);
  say('E2 scope assignment reaches the visitor star', scoped && scoped.a === '#cfe2ee' && scoped.style === 'point',
    JSON.stringify(scoped));
  say('E3 repeat refresh never duplicates a star',
    (await evl(`
      window.VoidSignalsPublic.refresh();
      return new Promise(function (res) { setTimeout(function () {
        var ids = [].slice.call(document.querySelectorAll('.vs-sig')).map(function (b) { return b.getAttribute('data-signal-id'); });
        res(ids.length === new Set(ids).size);
      }, 900); });`)));

  await mock('/__seed', { expires: { id: '9999999999999999999999999999aa', at: Math.floor(Date.now() / 1000) - 5 } });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(700);
  say('E4 a past expires_at removes the star even if a stale list still carries it',
    await evl("return !document.querySelector('[data-signal-id=\"9999999999999999999999999999aa\"]');"));

  const soon = Math.floor(Date.now() / 1000) + 4;
  await mock('/__seed', { push: [{
    id: '8888888888888888888888888888bb', title: 'Self expiring', status: 'active',
    category: 'general', importance: 'ambient', expires_at: soon, body: 'Timed out on its own.'
  }] });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(500);
  say('E5 a fresh message arrives as a star mid-session',
    await evl("return !!document.querySelector('[data-signal-id=\"8888888888888888888888888888bb\"]');"));
  await ctx.sleep(4200);
  say('E6 the expiry timer retires the star without a refresh',
    await evl("return !document.querySelector('[data-signal-id=\"8888888888888888888888888888bb\"]');"));

  /* revoke while open */
  const openId = ids.split(',').filter((i) => i !== LIVE_ID)[1] || ids.split(',').pop();
  await evl(`window.VoidSignalsPublic.open('${LIVE_ID}');return true;`);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'reopen for revoke', 6000);
  await mock('/__seed', { status: { id: LIVE_ID, status: 'revoked' } });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(800);
  const revoked = await evl(`
    return { star: !!document.querySelector('[data-signal-id="${LIVE_ID}"]'),
             dialog: document.querySelectorAll('dialog.vs-reveal').length };`);
  say('E7 revoking removes the star and leaves no orphan surface',
    !revoked.star, JSON.stringify(revoked));
  await evl('window.VoidSignalsPublic.close();return true;');
  await mock('/__seed', { status: { id: LIVE_ID, status: 'active' } });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(700);

  /* ================= F. hostile and broken payloads ================= */

  await mock('/__seed', { push: [
    { id: '7777777777777777777777777777c1', title: 'Junk row', status: 'active', category: 'general',
      importance: 'ambient', body: 'x <a href="javascript:window.__pwned=1">click</a> javascript:alert(1) data:text/html,<script>1</script> [https://balanced.example/a(b)c]' },
    { id: '7777777777777777777777777777c2', title: '', status: 'active', category: 'general',
      importance: 'ambient', body: null }
  ] });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(900);
  const hostile = await evl(`
    var out = { stars: document.querySelectorAll('.vs-sig').length, pwned: window.__pwned,
                bad: 0, script: 0, anchors: 0, httpsOnly: true, titles: [] };
    window.VoidSignalsPublic.open('7777777777777777777777777777c1');
    var d = document.querySelector('dialog.vs-reveal');
    var links = [].slice.call(d.querySelectorAll('a'));
    out.bad = links.filter(function (a) {
      return !/^https?:/.test(a.href);
    }).length;
    out.anchors = links.length;
    out.httpsOnly = links.every(function (a) { return /^https?:/.test(a.href); });
    out.hrefs = links.map(function (a) { return a.href; }).join(',');
    out.script = d.querySelectorAll('script').length;
    out.text = d.querySelector('.vs-reveal__body').textContent;
    out.title = d.querySelector('.vs-reveal__title').textContent;
    window.VoidSignalsPublic.close();
    window.VoidSignalsPublic.open('7777777777777777777777777777c2');
    var d2 = document.querySelector('dialog.vs-reveal');
    out.emptyTitle = d2.querySelector('.vs-reveal__title').textContent;
    out.emptyBody = d2.querySelector('.vs-reveal__body').textContent;
    out.emptyGap = d2.querySelectorAll('.vs-line--gap').length;
    out.emptyLines = d2.querySelectorAll('.vs-line').length;
    window.VoidSignalsPublic.close();
    return out;`);
  say('F1 executable protocols never become links and never run',
    hostile.pwned === undefined && hostile.bad === 0 && hostile.script === 0,
    JSON.stringify({ pwned: hostile.pwned, bad: hostile.bad, script: hostile.script }));
  /* The raw markup has to survive verbatim as *text*. indexOf('<a href=') on textContent
     therefore finds the escaped source — that is the proof it was never parsed. The
     security property is that exactly one anchor exists: the benign https URL. */
  say('F2 dangerous text still shows as plain text',
    hostile.text.indexOf('javascript:alert(1)') !== -1 && hostile.text.indexOf('<a href=') !== -1 &&
    hostile.anchors === 1 && hostile.httpsOnly === true,
    JSON.stringify({ text: hostile.text.slice(0, 70), anchors: hostile.anchors, httpsOnly: hostile.httpsOnly }));
  say('F3 balanced parentheses survive the trailing-punctuation strip',
    hostile.text.indexOf('https://balanced.example/a(b)c)') !== -1 ||
    hostile.text.indexOf('[https://balanced.example/a(b)c]') !== -1, JSON.stringify(hostile.text.slice(-40)));
  /* A null body renders one gap line, and the gap line holds a single space text node so
     the paragraph cannot collapse in the floor browser. Visible copy is therefore blank
     after trimming, while the structure (one line, one gap) still exists. */
  say('F4 a null body and empty title degrade to a readable surface',
    hostile.emptyTitle === 'Signal' && hostile.emptyBody.trim() === '' &&
    hostile.emptyBody === ' ' && hostile.emptyLines === 1 && hostile.emptyGap === 1,
    JSON.stringify({ t: hostile.emptyTitle, b: hostile.emptyBody, lines: hostile.emptyLines, gap: hostile.emptyGap }));
  say('F5 malformed rows never broke the layer',
    ctx.exceptions.length === 0 && hostile.stars >= 3, 'stars=' + hostile.stars + ' exc=' + ctx.exceptions.length);

  /* The mock reads the failure mode from the query string, so the mode has to travel
     there: a JSON body was parsed as no mode at all and every F/G outage check below
     silently ran against a healthy feed. */
  await mock('/__fail?mode=500');
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(700);
  const after500 = await evl('return { c: window.VoidSignalsPublic.counts(), host: !!document.getElementById("void-signals-layer") };');
  say('F6 an outage is counted, not thrown, and the layer survives',
    after500.host && after500.c.errors >= 1 && ctx.exceptions.length === 0, JSON.stringify(after500.c));
  await mock('/__fail?mode=malformed');
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(700);
  say('F7 unparseable JSON cannot break the galaxy',
    ctx.exceptions.length === 0 && (await evl('return !!document.getElementById("void-signals-layer");')));
  await mock('/__fail?mode=empty');
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 0", 'empty feed clears stars', 8000);
  say('F8 an empty eligible set clears every star',
    (await evl("return document.querySelectorAll('#void-signals-layer .vs-sig').length;")) === 0);
  await mock('/__fail?mode=off');
  await mock('/__reset');
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(900);
  say('F9 recovery: stars return when the feed is healthy again',
    (await evl("return document.querySelectorAll('#void-signals-layer .vs-sig').length;")) === 3);

  /* ================= G. opt-outs and polling restraint ================= */

  /* Restraint is about traffic the layer starts on its own. Counters here also carry the
     refresh() calls this scenario makes on purpose, so the check is a quiet window: with
     nothing touched for 8 s, the layer must issue exactly zero requests (POLL_MS is 90 s). */
  const gBase = await evl('return window.VoidSignalsPublic.counts();');
  await ctx.sleep(8000);
  const gAfter = await evl('return window.VoidSignalsPublic.counts();');
  say('G1 polling stays restrained: no request of its own during a quiet window',
    gAfter.polls === gBase.polls && gAfter.fetches === gBase.fetches,
    JSON.stringify({ base: { polls: gBase.polls, fetches: gBase.fetches },
      after: { polls: gAfter.polls, fetches: gAfter.fetches } }));
  await ctx.navigate(MOCK + '/index.html?local-api=1&signals=0');
  await ctx.sleep(1200);
  say('G2 ?signals=0 leaves the page without the layer',
    (await evl("return !document.getElementById('void-signals-layer') && window.VoidSignalsPublic.counts().skipped === 'flag';")));
  await ctx.navigate(MOCK + '/index.html?local-api=1');
  /* The compatibility group measures the approved configuration, so wait for the real
     mount as well as the stars; otherwise H reads the body fallback it is not about. */
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length > 0 && window.VoidSignalsPublic.counts().mount === 'galaxy'",
    'back to live mode in the Galaxy container', 15000);

  /* ================= H. Chromium-70 compatibility in a real engine ================= */

  say('H1 page parsed with no syntax error (ES5-safe bundle)',
    ctx.exceptions.length === 0 && ctx.consoleErrors.filter((e) => /SyntaxError|Unexpected/.test(e)).length === 0,
    JSON.stringify(ctx.consoleErrors.slice(0, 2)));
  const compat = await evl(`
    var probe = document.getElementById('void-signals-layer');
    var cs = getComputedStyle(probe);
    var star = probe.querySelector('.vs-sig');
    var scs = getComputedStyle(star);
    return { hostPos: cs.position, hostOpacity: cs.opacity, mount: window.VoidSignalsPublic.counts().mount,
             starTransition: scs.transitionDuration, starFilter: scs.filter, starClip: scs.clipPath,
             backdrop: 'n/a', dialogSupported: typeof document.createElement('dialog').showModal === 'function' };`);
  /* In the approved Galaxy mount the layer is absolute inside the fixed container (the
     .vs-layer--body rule that makes it fixed belongs to the fallback only). The point of
     the check is that the engine kept our rules rather than dropping them. */
  say('H2 renderer produced real computed styles (no dropped rules)',
    compat.hostPos === 'absolute' && compat.mount === 'galaxy' && compat.starTransition !== '' &&
    compat.dialogSupported, JSON.stringify(compat));
  for (const vp of [[1440, 900], [1024, 768], [820, 1180], [390, 844], [360, 640]]) {
    await ctx.setViewport(vp[0], vp[1], vp[0] < 500);
    /* The layer re-places on a 260 ms resize debounce, and the emulated viewport only
       lands after that. Measuring too early reads the previous layout's coordinates
       (proved separately: stale at +200 ms, correct from +700 ms on), so give the
       debounce room and keep the assertion itself unchanged. */
    await ctx.sleep(1500);
    const fit = await evl(`
      var stars = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'));
      var out = 0, tiny = 0, off = [];
      for (var i = 0; i < stars.length; i++) {
        var r = stars[i].getBoundingClientRect();
        if (r.left < -2 || r.top < -2 || r.right > innerWidth + 2 || r.bottom > innerHeight + 2) {
          out++; off.push(Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.right) + ',' + Math.round(r.bottom));
        }
        if (r.width < 20 || r.height < 20) tiny++;
      }
      return { n: stars.length, out: out, tiny: tiny, off: off.join(' '), vw: innerWidth, vh: innerHeight,
               placed: document.getElementById('void-signals-layer').getAttribute('data-placed') };`);
    say('H3 ' + vp[0] + 'x' + vp[1] + ': every star is on screen and tappable',
      fit.n === 3 && fit.out === 0 && fit.tiny === 0, JSON.stringify(fit));
    await ctx.shot('signals-' + vp[0] + 'x' + vp[1]);
  }
  await ctx.setViewport(1440, 900, false);
  await ctx.sleep(500);

  /* ================= I. Admin edit fix inside the same shell ================= */

  /* Scoped to this one document: the shared counters below must not be polluted by the
     five earlier page loads of the same session. */
  const adminNetFrom = ctx.net.all().length;
  const adminHits = (re) => ctx.net.all().slice(adminNetFrom).filter((r) => re.test(r.url));
  await ctx.navigate(MOCK + '/index.html?local-api=1&admin=true');
  await ctx.waitFor("!!document.getElementById('va-login-form')", 'admin login mounts', 15000);
  say('I1 admin route opens the login card',
    await evl("return !document.getElementById('va-login').hidden;"));
  await evl(`
    var i = document.getElementById('va-secret');
    i.value = 'test-token';
    document.getElementById('va-login-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return true;`);
  await ctx.waitFor("!!document.getElementById('va-app') && !document.getElementById('va-app').hidden", 'admin unlocks', 15000);
  say('I2 the shell authenticates against the worker',
    await evl("return !!window.VoidAdmin || !document.getElementById('va-app').hidden;"));
  await tap('#va-tab-signals');
  await ctx.waitFor("!!document.querySelector('.vsa-title')", 'signals table renders', 15000);
  /* The unified admin splits each module into sections: the rows are rendered while the
     module shows Overview, so a title button only gets a layout box once the
     Notification management section is on screen. Clicking must follow that. */
  await tap('#va-sectab-signals-messages');
  await ctx.waitFor("!!document.querySelector('.vsa-title') && document.querySelector('.vsa-title').getBoundingClientRect().width > 0", 'signals rows visible', 15000);
  await ctx.sleep(400);

  const rowIds = await evl(`
    return [].slice.call(document.querySelectorAll('.vsa-title')).map(function (b) {
      return b.getAttribute('data-id');
    }).join(',');`);
  say('I3 signals table lists every row the worker returns', rowIds.split(',').length === 8, rowIds);
  const target = '4444444444444444444444444444dddd';

  const beforeToggle = await evl(`
    var d = document.getElementById('vsa-detail-' + '${target}');
    var b = document.querySelector('.vsa-title[data-id="${target}"]');
    return { detail: !!d, hidden: d ? d.hidden : null, expanded: b.getAttribute('aria-expanded'),
             controls: b.getAttribute('aria-controls'), title: b.textContent };`);
  say('I4 detail row exists, starts collapsed, and is wired to its own button',
    beforeToggle.detail && beforeToggle.hidden === true && beforeToggle.expanded === 'false' &&
    beforeToggle.controls === 'vsa-detail-' + target, JSON.stringify(beforeToggle));

  await tap('.vsa-title[data-id="' + target + '"]');
  await ctx.sleep(500);
  const afterToggle = await evl(`
    var d = document.getElementById('vsa-detail-' + '${target}');
    var b = document.querySelector('.vsa-title[data-id="${target}"]');
    var others = [].slice.call(document.querySelectorAll('.vsa-detail')).filter(function (x) {
      return x.id !== 'vsa-detail-${target}' && !x.hidden;
    }).map(function (x) { return x.id; });
    return { hidden: d.hidden, expanded: b.getAttribute('aria-expanded'),
             form: !!d.querySelector('form.vsa-edit'), editTitle: d.querySelector('input[name="title"]').value,
             editBody: d.querySelector('textarea[name="body"]').value,
             bodyText: d.querySelector('.vsa-detail__body').textContent, others: others };`);
  say('I5 clicking the title opens that message detail (the reported bug)',
    afterToggle.hidden === false && afterToggle.expanded === 'true' && afterToggle.form,
    JSON.stringify({ hidden: afterToggle.hidden, expanded: afterToggle.expanded, form: afterToggle.form }));
  say('I6 only that row opened, no neighbour followed',
    afterToggle.others.length === 0, JSON.stringify(afterToggle.others));
  say('I7 the form shows the stored title and body verbatim',
    afterToggle.editTitle === 'Revoked notice' &&
    afterToggle.editBody === 'revoked https://revoked.example/' &&
    afterToggle.bodyText === afterToggle.editBody, JSON.stringify({ t: afterToggle.editTitle }));

  /* labelled Edit action in the Active signals table */
  await tap('#va-sectab-signals-active');
  await ctx.waitFor("!!document.querySelector('.vsa-abtn--edit')", 'active table renders', 12000);
  const editBtns = await evl(`
    return [].slice.call(document.querySelectorAll('.vsa-abtn--edit')).map(function (b) {
      return b.getAttribute('data-id') + ':' + b.textContent;
    }).join(' | ');`);
  say('I8 the Active table offers a clearly labelled Edit action',
    editBtns.indexOf('bc30d9f543481df3cdde28de6a00b846:Edit') !== -1, editBtns);
  await evl(`
    var d = document.getElementById('vsa-detail-${LIVE_ID}');
    return d ? d.hidden : 'missing';`);
  await tap('.vsa-abtn--edit[data-id="' + LIVE_ID + '"]');
  await ctx.sleep(600);
  const viaEdit = await evl(`
    var d = document.getElementById('vsa-detail-${LIVE_ID}');
    var b = document.querySelector('.vsa-title[data-id="${LIVE_ID}"]');
    return { hidden: d ? d.hidden : 'missing', form: d ? !!d.querySelector('form.vsa-edit') : false,
             title: d ? d.querySelector('input[name="title"]').value : '',
             expanded: b ? b.getAttribute('aria-expanded') : '' };`);
  say('I9 Edit opens the correct form for that message',
    viaEdit.hidden === false && viaEdit.form && viaEdit.title === 'پیام تست', JSON.stringify(viaEdit));

  /* save through the guarded PUT, identity preserved */
  const beforeWrites = (await mock('/__writes')).writes.length;
  await evl(`
    var d = document.getElementById('vsa-detail-${LIVE_ID}');
    var input = d.querySelector('input[name="title"]');
    input.value = 'پیام تست (ویرایش آزمایشی)';
    d.querySelector('form.vsa-edit').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return true;`);
  await ctx.waitFor(`(function(){
    var d = document.getElementById('vsa-detail-${LIVE_ID}');
    var e = d.querySelector('.vsa-error');
    return (e && !e.hidden) || document.querySelectorAll('.vsa-title[data-id="${LIVE_ID}"]').length;
  })()`, 'save settles', 12000);
  await ctx.sleep(600);
  const saved = await evl(`
    var d = document.getElementById('vsa-detail-${LIVE_ID}');
    var e = d.querySelector('.vsa-error');
    var meta = [].slice.call(d.querySelectorAll('.vsa-meta__item')).map(function (n) {
      return n.textContent;
    });
    return { error: e && !e.hidden ? e.textContent : '', meta: meta.join(' | '),
             pill: (document.querySelector('.vsa-title[data-id="${LIVE_ID}"]') || {}).textContent || '' };`);
  const journaled = await mock('/__writes');
  const updateWrite = journaled.writes.filter((w) => w.kind === 'update' && w.id === LIVE_ID).pop();
  say('I10 the edit saved without an error banner', saved.error === '', JSON.stringify(saved).slice(0, 160));
  say('I11 the guarded PUT carried the expected version and no status field',
    updateWrite && updateWrite.sent.indexOf('expected_version') !== -1 &&
    updateWrite.sent.indexOf('status') === -1 && updateWrite.body.title === 'پیام تست (ویرایش آزمایشی)',
    JSON.stringify(updateWrite));
  const liveRow = await (await fetch(MOCK + '/admin/signals/messages/' + LIVE_ID, { headers: { Authorization: 'Bearer test-token' } })).json();
  say('I12 id, created_at and publication status survived the edit',
    liveRow.message.id === LIVE_ID && liveRow.message.status === 'active' &&
    liveRow.message.created_at < liveRow.message.updated_at && liveRow.message.published_at,
    JSON.stringify({ id: liveRow.message.id, st: liveRow.message.status, v: liveRow.message.state_version }));
  say('I13 version advanced by exactly one write', journaled.writes.length === beforeWrites + 1,
    beforeWrites + ' -> ' + journaled.writes.length);

  /* Stale only happens when somebody else writes first. Advance the row out of band while
     the editor is still open, then submit it: the mock must answer 409, the module must
     say so outside the node it rebuilds (shell.toast), and nothing may be written twice. */
  const raced = await (await fetch(MOCK + '/admin/signals/messages/' + LIVE_ID, {
    method: 'PUT',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'پیام تست (نسخه بیرونی)', body: 'written elsewhere', expected_version: liveRow.message.state_version })
  })).json();
  const beforeStale = (await mock('/__writes')).writes.length;
  await evl(`
    var d = document.getElementById('vsa-detail-${LIVE_ID}');
    d.querySelector('form.vsa-edit').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return true;`);
  await ctx.sleep(900);
  const stale = await evl(`
    var d = document.getElementById('vsa-detail-${LIVE_ID}');
    var e = d.querySelector('.vsa-error');
    return { inline: e && !e.hidden ? e.textContent : '',
             toasts: [].slice.call(document.querySelectorAll('.va-toast')).map(function (t) { return t.textContent; }).join(' | ') };`);
  const afterStale = await mock('/__writes');
  const lastUpdate = afterStale.writes.filter((w) => w.kind === 'update').pop();
  const stored = await (await fetch(MOCK + '/admin/signals/messages/' + LIVE_ID, { headers: { Authorization: 'Bearer test-token' } })).json();
  say('I14 a save on a stale snapshot is refused and said out loud',
    stale.inline === '' && /was not saved/.test(stale.toasts) &&
    stored.message.title === raced.message.title, JSON.stringify(stale).slice(0, 200));
  say('I15 the refusal changed nothing: one journaled attempt, version held',
    afterStale.writes.length === beforeStale + 1 &&
    lastUpdate.body.expected_version === liveRow.message.state_version &&
    stored.message.state_version === liveRow.message.state_version + 1,
    JSON.stringify({ sent: lastUpdate.body.expected_version, stored: stored.message.state_version,
      writes: afterStale.writes.length - beforeStale }));

  /* cancel is not a write */
  await tap('#va-sectab-signals-messages');
  await ctx.waitFor("!!document.querySelector('.vsa-title')", 'messages tab back', 12000);
  await tap('.vsa-title[data-id="' + target + '"]');
  await ctx.sleep(400);
  const cancelBefore = (await mock('/__writes')).writes.length;
  await evl(`
    var d = document.getElementById('vsa-detail-${target}');
    d.querySelector('textarea[name="body"]').value = 'this text is discarded';
    d.querySelector('.vsa-edit button.va-btn:not([type="submit"])').click();
    return true;`);
  await ctx.sleep(700);
  const cancelAfter = await mock('/__writes');
  const cancelDom = await evl(`
    var d = document.getElementById('vsa-detail-${target}');
    var b = document.querySelector('.vsa-title[data-id="${target}"]');
    return { hidden: d.hidden, expanded: b.getAttribute('aria-expanded') };`);
  say('I16 cancel closes the editor and sends nothing',
    cancelAfter.writes.length === cancelBefore && cancelDom.hidden === true && cancelDom.expanded === 'false',
    JSON.stringify(cancelDom) + ' writes ' + cancelBefore + '->' + cancelAfter.writes.length);
  const untouched = await (await fetch(MOCK + '/admin/signals/messages/' + target, { headers: { Authorization: 'Bearer test-token' } })).json();
  say('I17 the cancelled row still holds its original text',
    untouched.message.body === 'revoked https://revoked.example/', untouched.message.body);
  say('I18 the shared API bundle loaded once in this admin document',
    adminHits(/void-signals-api\.js/).length === 1,
    'requests=' + adminHits(/void-signals-api\.js/).length + ' ' +
    adminHits(/void-signals-(api|admin|public)\.js/).map((r) => r.url.split('/').pop()).join(','));
  await ctx.shot('admin-edit-after');

  /* ============ K. admin feed bookkeeping across a public-feed outage ============ */

  /* failMode gates only the public handlers (tests/signals-public-server.mjs:283-288), so
     this is exactly the reported case: the credential-free feed dies while /admin/signals
     keeps answering. st.publicIds is module-private, so every claim is read back from the
     DOM the operator actually sees. */
  const excAtK = ctx.exceptions.length;
  const consAtK = ctx.consoleErrors.length;
  const readPanel = () => evl(`
    var act = document.getElementById('va-sec-signals-active');
    var ov = document.getElementById('va-sec-signals-overview');
    var msg = document.getElementById('va-sec-signals-messages');
    var block = ov ? ov.querySelector('.vsa-note-block') : null;
    var note = block ? (block.querySelector('.vsa-hint') || block.querySelector('.vsa-empty')) : null;
    var err = msg ? msg.querySelector('[data-role="error"]') : null;
    var texts = act ? [].slice.call(act.querySelectorAll('.vsa-pill')).map(function (p) { return p.textContent; }) : [];
    var n = function (t) { return texts.filter(function (x) { return x === t; }).length; };
    return { inFeed: n('in public feed'), outFeed: n('not in feed'), rows: texts.length,
      ids: block ? block.querySelectorAll('.vsa-ids li').length : -1,
      note: note ? note.textContent : '', banner: (err && !err.hidden) ? err.textContent : '' };`);
  const pressRefresh = () => evl(`
    var b = [].slice.call(document.querySelectorAll('#va-sec-signals-messages .va-toolbar button'));
    for (var i = 0; i < b.length; i++) { if (b[i].textContent === 'Refresh') { b[i].click(); return true; } }
    return false;`);
  /* The visibility pills are drawn by the Active signals section, which re-renders from
     st.publicIds on entry (ensureData → renderSubsections) without a request of its own:
     entering it therefore shows exactly what the last feed read left behind. */
  const reloadAndRead = async () => {
    await tap('#va-sectab-signals-messages');
    await ctx.sleep(400);
    await pressRefresh();
    await ctx.sleep(1100);
    await tap('#va-sectab-signals-active');
    await ctx.sleep(800);
    return readPanel();
  };

  const healthy = await reloadAndRead();
  say('K1 a healthy feed is reflected in the rows and the overview',
    healthy.inFeed === 3 && healthy.outFeed === 1 && healthy.rows === 4 && healthy.ids === 3 &&
    /public galaxy is showing visitors/.test(healthy.note) && healthy.banner === '',
    JSON.stringify(healthy));

  await mock('/__fail?mode=500');
  const outage = await reloadAndRead();
  say('K2 an HTTP outage keeps the last known ids on the rows',
    outage.inFeed === 3 && outage.outFeed === 1 && outage.rows === 4, JSON.stringify(outage));
  say('K3 the overview keeps those ids and calls them unconfirmed, never empty',
    outage.ids === 3 && /last public feed read failed/.test(outage.note) &&
    outage.note.indexOf('The public feed is empty') === -1, JSON.stringify(outage.note));
  say('K4 a feed outage is not mis-reported as an admin list failure',
    outage.banner === '', outage.banner);

  await mock('/__fail?mode=malformed');
  const unparsed = await reloadAndRead();
  say('K5 unparseable JSON is not read as an empty feed',
    unparsed.inFeed === 3 && unparsed.ids === 3 && /read failed/.test(unparsed.note),
    JSON.stringify(unparsed));

  await mock('/__fail?mode=empty');
  const empt = await reloadAndRead();
  say('K6 a confirmed empty feed does clear the ids and says so',
    empt.inFeed === 0 && empt.outFeed === 4 && empt.ids === 0 &&
    empt.note.indexOf('The public feed is empty') === 0, JSON.stringify(empt));

  await mock('/__fail?mode=off');
  const back = await reloadAndRead();
  say('K7 recovery refreshes the set',
    back.inFeed === 3 && back.ids === 3 && /public galaxy is showing visitors/.test(back.note),
    JSON.stringify(back));
  const centerText = await evl(`
    var p = document.getElementById('va-panel-signals');
    return p ? String(p.textContent).toLowerCase().replace(/\\s+/g, ' ') : '';`);
  say('K8 the mounted admin never claims a public notification center',
    centerText.indexOf('notification center') === -1 && centerText.indexOf('notification management') !== -1,
    centerText.slice(0, 60));
  say('K9 the whole outage stayed quiet inside the shell',
    ctx.exceptions.length === excAtK && ctx.consoleErrors.length === consAtK,
    'exceptions+' + (ctx.exceptions.length - excAtK) + ' console+' + (ctx.consoleErrors.length - consAtK));
  await ctx.shot('admin-feed-outage');

  /* A fresh document that has never had a successful read must not assert that the feed is
     empty either: that is the initial half of the same rule. */
  await mock('/__fail?mode=500');
  await ctx.navigate(MOCK + '/index.html?local-api=1&admin=true');
  await ctx.waitFor("!!document.getElementById('va-login-form')", 'K10 reload reaches login', 15000);
  await evl(`
    var i = document.getElementById('va-secret');
    i.value = 'test-token';
    document.getElementById('va-login-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return true;`);
  await ctx.waitFor("!!document.getElementById('va-app') && !document.getElementById('va-app').hidden", 'K10 reload unlocks', 15000);
  await tap('#va-tab-signals');
  await ctx.waitFor("!!document.querySelector('#va-sec-signals-overview .vsa-note-block')", 'K10 overview mounts', 15000);
  await ctx.sleep(1400);
  const first = await readPanel();
  await mock('/__fail?mode=off');
  await mock('/__reset');
  say('K10 a first load with a dead feed reports unknown, not empty',
    first.ids === 0 && first.note.indexOf('has not been read successfully yet') !== -1 &&
    first.note.indexOf('The public feed is empty') === -1, JSON.stringify(first));

  /* ================= J. end-to-end acceptance path ================= */

  await mock('/__reset');
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'acceptance boot', 15000);
  const box = await evl(`
    var b = document.querySelector('[data-signal-id="${LIVE_ID}"]');
    var r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  await ctx.mouseClick(box.x, box.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'acceptance dialog', 8000);
  const acceptance = await evl(`
    var d = document.querySelector('dialog.vs-reveal');
    var a = d.querySelector('a.vs-link');
    return { title: d.querySelector('.vs-reveal__title').textContent,
             href: a ? a.href : null, attrs: a ? (a.target + '/' + a.rel) : null,
             cleanText: d.querySelector('.vs-reveal__body').textContent.indexOf(${JSON.stringify(LIVE_URL)}) !== -1 };`);
  say('J1 Active message → clickable star → readable dialog → safe external link',
    acceptance.title === 'پیام تست' && acceptance.href === LIVE_URL &&
    acceptance.attrs === '_blank/noopener noreferrer' && acceptance.cleanText,
    JSON.stringify(acceptance));
  say('J2 the whole path ran without a single page error',
    ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    'exceptions=' + ctx.exceptions.length + ' console=' + ctx.consoleErrors.length);
  await ctx.shot('acceptance-path');

  /* ================= L. portable anonymous visitor identity ================= */
  {
  const MANUAL_ID = '7295d5b6b259591901a8ae9201cc6c6b';
  const RELEASE_ID = '1111111111111111111111111111aaaa';
  const TOKEN_KEY = 'voidSignals.visitor.v1';
  const ALL_THREE = [RELEASE_ID, MANUAL_ID, LIVE_ID].sort().join(',');
  const TWO_LEFT = [LIVE_ID, MANUAL_ID].sort().join(',');
  const exceptionsBefore = ctx.exceptions.length;
  const consoleBefore = ctx.consoleErrors.length;

  const centre = (id) => evl(`
    var b = document.querySelector('.vs-sig[data-signal-id="${id}"]');
    if (!b) return null;
    var r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  const wipe = () => evl(`localStorage.removeItem('${TOKEN_KEY}'); sessionStorage.clear(); return true;`);
  const sky = () => evl(`
    var v = window.VoidSignalsPublic.visitor();
    return { held: v.held, state: v.state, id: v.identity_id, dismissed: v.dismissed,
             stars: [].map.call(document.querySelectorAll('.vs-sig'),
               function (b) { return b.getAttribute('data-signal-id'); }).sort().join(','),
             token: localStorage.getItem('${TOKEN_KEY}') || '',
             search: String(location.search), hash: String(location.hash) };`);
  /* A page that already holds a credential never re-presents it, so identity_id is only
     ever learned from a response. What the token still resolves to is the Worker's
     answer, and asking it directly is the honest way to compare two visits. */
  const identityBehind = (token) => fetch(MOCK + '/signals/visitor', {
    headers: { Authorization: 'Visitor ' + token }
  }).then((r) => r.json());

  await mock('/__reset');
  await wipe();
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'L boot', 15000);
  const versionAtStart = (await mock('/signals/version')).version;
  const first = await sky();
  const store1 = await mock('/__visitors');
  say('L1 a first visit mints one anonymous identity and stores only its own token',
    first.held === true && first.state === 'minted' && /^[0-9a-f]{64}$/.test(first.token) &&
    first.id && /^[0-9a-f]{32}$/.test(first.id) && store1.identities === 1 && store1.credentials === 1 &&
    first.token !== first.id,
    JSON.stringify({ held: first.held, state: first.state, id: first.id, credentials: store1.credentials }));

  await evl(`window.__auth = []; window.__origFetch = window.fetch;
    window.fetch = function (u, i) {
      if (String(u).indexOf('/signals') >= 0) {
        window.__auth.push(i && i.headers ? String(i.headers.Authorization || '(none)') : '(no init)');
      }
      return window.__origFetch.apply(this, arguments);
    };
    return true;`);
  await evl('return window.VoidSignalsPublic.refresh();');
  const auth = await evl(`var a = window.__auth.slice(0); window.fetch = window.__origFetch; return a;`);
  say('L2 the page asks only as itself: the Visitor scheme on every signal call, never a bearer secret',
    auth.length > 0 && auth.every((a) => /^Visitor [0-9a-f]{64}$/.test(a)),
    auth.map((a) => a.split(' ')[0]).join(',') + ' (' + auth.length + ' calls)');

  const clickPoint = await centre(RELEASE_ID);
  await ctx.mouseClick(clickPoint.x, clickPoint.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'L3 reveal opens', 8000);
  const reveal = await evl(`
    var d = document.querySelector('dialog.vs-reveal');
    var c = d.querySelector('.vs-reveal__carry');
    return { title: d.querySelector('.vs-reveal__title').textContent,
             carry: c ? c.textContent : null,
             hidden: !document.querySelector('.vs-sig[data-signal-id="${RELEASE_ID}"]'),
             others: document.querySelectorAll('.vs-sig').length };`);
  const store2 = await mock('/__visitors');
  const mine = (store2.dismissed || {})[first.id] || {};
  say('L3 opening an automatic message records one dismissal for this identity and takes its star',
    reveal.carry === 'Close these on my other device' && reveal.hidden && reveal.others === 2 &&
    Object.keys(mine).length === 1 && !!mine[RELEASE_ID],
    JSON.stringify({ carry: reveal.carry, gone: reveal.hidden, rest: reveal.others, mine: Object.keys(mine) }));

  await tap('dialog.vs-reveal .vs-reveal__carry');
  await ctx.waitFor("!!document.querySelector('dialog.vs-transfer')", 'L3 transfer surface', 8000);
  const transfer = await evl(`
    var d = document.querySelector('dialog.vs-transfer');
    var svg = d.querySelector('svg'), path = d.querySelector('svg path');
    var shown = (d.querySelector('.vs-transfer__code') || {}).textContent || '';
    var ticket = shown.match(/#visitor=([0-9a-f]{32})$/);
    return { open: d.hasAttribute('open'),
             address: shown,
             code: ticket ? ticket[1] : '',
             viewBox: svg ? svg.getAttribute('viewBox') : null,
             qrLabel: svg ? svg.getAttribute('aria-label') : null,
             pathLen: path ? String(path.getAttribute('d') || '').length : 0,
             degraded: !!d.querySelector('.vs-transfer__qr--empty'),
             links: d.querySelectorAll('a').length,
             pe: getComputedStyle(d).pointerEvents, z: getComputedStyle(d).zIndex };`);
  const EXPORT_CODE = transfer.code;
  const EXPORT_ADDRESS = transfer.address;
  /* What matters is not the number in a rule but which surface the engine paints on
     top and takes the click: the void-domains ID rule pins every child of the Galaxy
     container to z-index 2, so the dialogs win their layer by DOM order, the same way
     the reveal does in C8. */
  const layered = await evl(`
    var d = document.querySelector('dialog.vs-transfer');
    var r = d.querySelector('.vs-transfer__qr').getBoundingClientRect();
    var hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
    return { inside: !!(hit && d.contains(hit)), modal: d.open === true,
             pe: getComputedStyle(d).pointerEvents, dialogs: document.querySelectorAll('dialog').length };`);
  /* Picture and words are compared by re-encoding the address shown, in the page, with
     the same vendored encoder the layer used: if the grid stood for anything else —
     the bare ticket, a query form, a credential — the module path would not match. */
  const reencoded = await evl(`
    var d = document.querySelector('dialog.vs-transfer');
    var shown = (d.querySelector('.vs-transfer__code') || {}).textContent || '';
    var held = localStorage.getItem('${TOKEN_KEY}') || '';
    var q = window.qrcode(0, 'M'); q.addData(shown); q.make();
    var size = q.getModuleCount(), dd = '', r, c, runs, x;
    for (r = 0; r < size; r++) {
      c = 0;
      while (c < size) {
        if (!q.isDark(r, c)) { c++; continue; }
        runs = 1;
        while (c + runs < size && q.isDark(r, c + runs)) runs++;
        x = c;
        dd += 'M' + x + ' ' + r + 'h' + runs + 'v1h-' + runs + 'z';
        c += runs;
      }
    }
    return { same: d.querySelector('svg path').getAttribute('d') === dd,
             grid: '0 0 ' + size + ' ' + size,
             hasToken: held.length === 64 && shown.indexOf(held) >= 0 };`);
  await tap('dialog.vs-transfer .vs-transfer__close');
  await ctx.waitFor("!document.querySelector('dialog.vs-transfer')", 'L3 transfer closes', 5000);
  await evl('return window.VoidSignalsPublic.close();');
  say('L4 export shows a scannable address: the grid encodes exactly the address on screen, the page itself holds no link to it',
    transfer.open && /^[0-9a-f]{32}$/.test(EXPORT_CODE) &&
    EXPORT_ADDRESS === MOCK + '/index.html#visitor=' + EXPORT_CODE &&
    transfer.pathLen > 40 && !transfer.degraded && transfer.links === 0 &&
    /^0 0 \d{2,3} \d{2,3}$/.test(transfer.viewBox) && /scan/i.test(String(transfer.qrLabel)) &&
    layered.inside && layered.pe === 'auto' && reencoded.same && reencoded.grid === transfer.viewBox &&
    !reencoded.hasToken,
    JSON.stringify({ address: EXPORT_ADDRESS.replace(MOCK, ''), modules: transfer.viewBox,
                     pathLen: transfer.pathLen, links: transfer.links, hitInside: layered.inside,
                     modal: layered.modal, dialogs: layered.dialogs, gridMatches: reencoded.same,
                     tokenShown: reencoded.hasToken }));

  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 2", 'L5 reload', 15000);
  const reload = await sky();
  const reloaded = await identityBehind(reload.token);
  say('L5 after a reload the star is still gone with no local record: the Worker is the memory',
    reload.stars === TWO_LEFT && reloaded.identity_id === first.id &&
    reloaded.dismissed_signal_ids.join(',') === RELEASE_ID && reload.dismissed === 0 &&
    reload.token === first.token,
    JSON.stringify({ stars: reload.stars.length, sameId: reloaded.identity_id === first.id,
                     localRecords: reload.dismissed, dismissed: reloaded.dismissed_signal_ids,
                     sameToken: reload.token === first.token }));

  await wipe();
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'L6 second device', 15000);
  const other = await sky();
  const store3 = await mock('/__visitors');
  say('L6 a different device sees the message the first one closed, as its own anonymous self',
    other.stars === ALL_THREE && other.id !== first.id && other.token !== first.token &&
    store3.identities === 2 && Object.keys((store3.dismissed || {})[other.id] || {}).length === 0,
    JSON.stringify({ stars: other.stars === ALL_THREE, ids: store3.identities, creds: store3.credentials }));

  const manualPoint = await centre(MANUAL_ID);
  await ctx.mouseClick(manualPoint.x, manualPoint.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'L7 manual reveal', 8000);
  const manual = await evl(`
    var d = document.querySelector('dialog.vs-reveal');
    return { title: d.querySelector('.vs-reveal__title').textContent,
             carry: !!d.querySelector('.vs-reveal__carry'),
             stars: document.querySelectorAll('.vs-sig').length };`);
  await evl('return window.VoidSignalsPublic.close();');
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'L7 reload', 15000);
  const store4 = await mock('/__visitors');
  const otherDismissed = Object.keys((store4.dismissed || {})[other.id] || {});
  say('L7 an operator message is not dismissed by being read, and offers no carry link',
    manual.carry === false && manual.title === 'تست 2' && otherDismissed.length === 0 &&
    (await sky()).stars === ALL_THREE,
    JSON.stringify({ carry: manual.carry, title: manual.title, dismissed: otherDismissed }));

  await wipe();
  /* A camera scan opens the address in a fresh document, and that is the case being
     proved here; a scan aimed at a page that is already open is a different question,
     and it is proved as one below. Setting the hash and reloading in the same
     statement gives the fresh document without inventing a URL the layer would not
     have to handle: the reload starts before the hash-change listener can run, and the
     ticket survives in the address the new page reads. */
  await evl(`location.hash = '#visitor=${EXPORT_CODE}'; location.reload(); return true;`);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 2", 'L8 import', 15000);
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", 'L8 outcome', 8000);
  const carried = await sky();
  const outcome = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    var held = localStorage.getItem('${TOKEN_KEY}') || '';
    var text = [].map.call(d.querySelectorAll('.vs-import__line'), function (p) { return p.textContent; }).join(' ');
    return { title: d.querySelector('.vs-import__title').textContent, lines: text,
             buttons: d.querySelectorAll('.vs-import__button').length,
             modal: d.open === true,
             hasToken: held.length === 64 && String(d.textContent).indexOf(held) >= 0,
             hasTicket: String(d.textContent).indexOf('${EXPORT_CODE}') >= 0 };`);
  await tap('dialog.vs-import--result .vs-import__button');
  await ctx.waitFor("!document.querySelector('dialog.vs-import--result')", 'L8 outcome closes', 5000);
  const store5 = await mock('/__visitors');
  const carriedRecord = Object.keys((store5.dismissed || {})[first.id] || {});
  const rec = await (await fetch(MOCK + '/signals/visitor', { headers: { Authorization: 'Visitor ' + carried.token } })).json();
  say('L8 scanning the address spends the ticket before the first read and says what it did',
    carried.id === first.id && carried.stars === TWO_LEFT &&
    carried.search.indexOf('visitor') < 0 && carried.hash.indexOf('visitor') < 0 &&
    /^[0-9a-f]{64}$/.test(carried.token) && carried.token !== first.token &&
    carriedRecord.length === 1 && rec.dismissed_signal_ids.join(',') === RELEASE_ID && rec.identity_id === first.id &&
    outcome.title === 'Linked' && /One message you had already closed stays closed/.test(outcome.lines) &&
    outcome.buttons === 1 && outcome.modal === true && outcome.hasToken === false && outcome.hasTicket === false,
    JSON.stringify({ sameIdentity: carried.id === first.id, newToken: carried.token !== first.token,
                     search: carried.search, hash: carried.hash, dismissed: rec.dismissed_signal_ids,
                     said: outcome.title + ' — ' + outcome.lines.slice(0, 60) }));
  await ctx.shot('imported-device');

  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 2", 'L9 reload after import', 15000);
  const carriedAgain = await sky();
  const carriedOwn = await identityBehind(carriedAgain.token);
  const spent = ((await mock('/__visitors')).transfers || []).filter((t) => t.code === EXPORT_CODE);
  say('L9 the imported device keeps the record on its own reload and never replays the code',
    carriedAgain.stars === TWO_LEFT && carriedOwn.identity_id === first.id &&
    carriedOwn.dismissed_signal_ids.join(',') === RELEASE_ID && carriedAgain.token === carried.token &&
    spent.length === 1 && !!spent[0].used_at,
    JSON.stringify({ stars: carriedAgain.stars === TWO_LEFT, sameId: carriedOwn.identity_id === first.id,
                     dismissed: carriedOwn.dismissed_signal_ids, tickets: spent.length,
                     used: spent[0] && !!spent[0].used_at }));

  await wipe();
  await evl(`location.hash = '#visitor=${EXPORT_CODE}'; location.reload(); return true;`);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'L10 replay', 15000);
  const replay = await sky();
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", 'L10 refusal surface', 8000);
  const refusal = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return { title: d.querySelector('.vs-import__title').textContent,
             lines: [].map.call(d.querySelectorAll('.vs-import__line'), function (p) { return p.textContent; }).join(' ') };`);
  await tap('dialog.vs-import--result .vs-import__button');
  await ctx.waitFor("!document.querySelector('dialog.vs-import--result')", 'L10 refusal closes', 5000);
  /* lastError is a live field and the feed read that follows a refused import clears it,
     so the refusal is asked for directly instead of caught in passing. The debug door
     takes a code as an argument and is not a visitor action, so it stays silent. */
  const quiet = await evl(`var c = window.VoidSignalsPublic.counts();
    return { dialogs: document.querySelectorAll('dialog[open]').length, exceptions: 0,
             error: String(c.lastError), imports: c.imports };`);
  const refused = await evl(`return window.VoidSignalsPublic.importIdentity('${EXPORT_CODE}')
    .then(function (r) { return { ok: r.ok, status: r.status, code: r.code }; });`);
  say('L10 a replayed code buys nothing and explains nothing: a fresh identity, one plain refusal, no oracle',
    replay.stars === ALL_THREE && replay.id !== first.id && replay.id !== carried.id &&
    replay.search.indexOf('visitor') < 0 && replay.hash.indexOf('visitor') < 0 &&
    refused.ok === false && refused.status === 400 && refused.code === 'invalid_transfer' &&
    quiet.dialogs === 0 && refusal.title === 'That code did not work' &&
    !/expired|already|used/.test(refusal.lines) && /[0-9a-f]{32}/.test(refusal.lines) === false,
    JSON.stringify({ stars: replay.stars === ALL_THREE, refused: refused.code + '/' + refused.status,
                     minted: replay.id !== carried.id, apiDialogs: quiet.dialogs,
                     said: refusal.title + ' — ' + refusal.lines.slice(0, 72) }));

  await wipe();
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'L11 clean device', 15000);
  const beforeFail = await sky();
  await mock('/__fail?mode=500');
  await evl('return window.VoidSignalsPublic.refresh();');
  const afterFail = await sky();
  await mock('/__fail?mode=off');
  await evl('return window.VoidSignalsPublic.refresh();');
  say('L11 an outage changes neither the sky nor the identity, and the layer does not re-mint',
    beforeFail.stars === ALL_THREE && afterFail.stars === beforeFail.stars && afterFail.id === beforeFail.id,
    JSON.stringify({ before: beforeFail.stars === ALL_THREE, after: afterFail.stars === ALL_THREE,
                     sameIdentity: afterFail.id === beforeFail.id }));

  const versionNow = (await mock('/signals/version')).version;
  const kinds = ((await mock('/__writes')).writes || []).map((w) => w.kind);
  const odd = kinds.filter((k) => ['issue', 'export', 'import', 'dismiss'].indexOf(k) < 0);
  say('L12 nothing a visitor did moved the shared catalogue version or wrote a catalogue row',
    versionNow === versionAtStart && odd.length === 0 && kinds.indexOf('dismiss') > 0,
    'version=' + versionNow + '/' + versionAtStart + ' writes=' + kinds.join(','));

  await wipe();
  const storeBeforeFlag = await mock('/__visitors');
  await ctx.navigate(MOCK + '/index.html?local-api=1&signals=0');
  await ctx.sleep(1200);
  const flagged = await evl(`
    return { token: localStorage.getItem('${TOKEN_KEY}') || '',
             calls: (window.__auth || []).length,
             present: !!document.getElementById('void-signals-layer') };`);
  const storeAfterFlag = await mock('/__visitors');
  say('L13 ?signals=0 mints no identity and stores no credential',
    flagged.token === '' && flagged.present === false &&
    storeAfterFlag.identities === storeBeforeFlag.identities &&
    storeAfterFlag.credentials === storeBeforeFlag.credentials,
    JSON.stringify({ token: flagged.token.length, ids: storeAfterFlag.identities,
                     creds: storeAfterFlag.credentials }));

  /* ---------------- the consent question, in a real browser ---------------- */

  await wipe();
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'L14 device one', 15000);
  const deviceOne = await sky();
  const oneStar = await centre(RELEASE_ID);
  await ctx.mouseClick(oneStar.x, oneStar.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'L14 reveal', 8000);
  await tap('dialog.vs-reveal .vs-reveal__carry');
  await ctx.waitFor("!!document.querySelector('dialog.vs-transfer')", 'L14 transfer', 8000);
  const addressOne = await evl(`return (document.querySelector('.vs-transfer__code') || {}).textContent || '';`);
  const TICKET_ONE = (addressOne.match(/#visitor=([0-9a-f]{32})$/) || [])[1] || '';
  await tap('dialog.vs-transfer .vs-transfer__close');
  await ctx.waitFor("!document.querySelector('dialog.vs-transfer')", 'L14 transfer closes', 5000);
  await evl('return window.VoidSignalsPublic.close();');
  const oneRecord = await identityBehind(deviceOne.token);
  say('L14 a second device builds its own record and offers its own address',
    /^[0-9a-f]{32}$/.test(TICKET_ONE) && deviceOne.id !== first.id && deviceOne.token !== first.token &&
    oneRecord.dismissed_signal_ids.join(',') === RELEASE_ID,
    JSON.stringify({ ticket: TICKET_ONE.slice(0, 6) + '…', identity: deviceOne.id,
                     dismissed: oneRecord.dismissed_signal_ids }));

  await wipe();
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'L15 device two', 15000);
  const deviceTwo = await sky();
  const importCount = async () => ((await mock('/__writes')).writes || []).filter((w) => w.kind === 'import').length;
  const ticketRow = async () => ((await mock('/__visitors')).transfers || []).filter((t) => t.code === TICKET_ONE)[0];
  const importsBefore = await importCount();
  const ticketBefore = await ticketRow();
  await ctx.navigate(MOCK + '/index.html?local-api=1#visitor=' + TICKET_ONE);
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--ask')", 'L15 consent asked', 10000);
  const ask = await evl(`
    var d = document.querySelector('dialog.vs-import--ask');
    var held = localStorage.getItem('${TOKEN_KEY}') || '';
    return { title: d.querySelector('.vs-import__title').textContent,
             lines: [].map.call(d.querySelectorAll('.vs-import__line'), function (p) { return p.textContent; }).join(' '),
             labels: [].map.call(d.querySelectorAll('.vs-import__button'), function (b) { return b.textContent; }),
             primary: d.querySelectorAll('.vs-import__button--primary').length,
             modal: d.open === true,
             hasToken: held.length === 64 && String(d.textContent).indexOf(held) >= 0 };`);
  await tap('dialog.vs-import--ask .vs-import__button');
  await ctx.waitFor("!document.querySelector('dialog.vs-import--ask')", 'L15 question closed', 5000);
  await ctx.sleep(500);
  const kept = await sky();
  const importsAfterKeep = await importCount();
  const ticketAfterKeep = await ticketRow();
  say('L15 a device that already has an identity is asked first, and keeping it sends nothing',
    ask.title === 'This device already has its own Void' && ask.labels.length === 2 &&
    ask.labels[0] === 'Keep this device' && ask.primary === 1 && ask.modal === true && ask.hasToken === false &&
    importsAfterKeep === importsBefore && kept.token === deviceTwo.token && kept.id === deviceTwo.id &&
    kept.stars === ALL_THREE && !ticketAfterKeep.used_at && ticketBefore && !ticketBefore.used_at &&
    kept.hash.indexOf('visitor') < 0 && kept.search.indexOf('visitor') < 0,
    JSON.stringify({ asked: ask.title, buttons: ask.labels.join('/'), imports: importsAfterKeep - importsBefore,
                     sameToken: kept.token === deviceTwo.token, stars: kept.stars,
                     ticketStillOpen: !ticketAfterKeep.used_at, hash: kept.hash }));

  await ctx.navigate(MOCK + '/index.html?local-api=1#visitor=' + TICKET_ONE);
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--ask')", 'L16 asked again', 10000);
  await tap('dialog.vs-import--ask .vs-import__button--primary');
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", 'L16 outcome', 10000);
  const merged = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return { title: d.querySelector('.vs-import__title').textContent,
             lines: [].map.call(d.querySelectorAll('.vs-import__line'), function (p) { return p.textContent; }).join(' ') };`);
  await tap('dialog.vs-import--result .vs-import__button');
  await ctx.waitFor("!document.querySelector('dialog.vs-import--result')", 'L16 outcome closes', 5000);
  const joined = await sky();
  const joinedBehind = await identityBehind(joined.token);
  const ticketUsed = await ticketRow();
  say('L16 accepting merges onto the other identity, keeps this device’s own credential, and spends the ticket once',
    joined.token === deviceTwo.token && joined.stars === TWO_LEFT &&
    joinedBehind.identity_id === deviceOne.id &&
    joinedBehind.dismissed_signal_ids.join(',') === RELEASE_ID &&
    merged.title === 'Linked' && /One message you had already closed stays closed/.test(merged.lines) &&
    !!ticketUsed.used_at && (await importCount()) === importsBefore + 1,
    JSON.stringify({ sameToken: joined.token === deviceTwo.token, stars: joined.stars,
                     identity: joinedBehind.identity_id === deviceOne.id,
                     dismissed: joinedBehind.dismissed_signal_ids, said: merged.title + ' — ' + merged.lines.slice(0, 54),
                     spent: !!ticketUsed.used_at }));

  const traffic = (await mock('/__requests')).log || [];
  const secrets = [EXPORT_CODE, TICKET_ONE, first.token, deviceOne.token, deviceTwo.token, carried.token];
  const leaked = traffic.filter((r) => {
    const hay = String(r.target || '') + ' ' + String(r.referer || '');
    return secrets.some((s) => s && hay.indexOf(s) >= 0);
  });
  const documents = traffic.filter((r) => r.method === 'GET' && /\.html$/.test(String(r.path)));
  say('L17 neither ticket nor credential ever crossed the wire: no request target and no Referer carried one',
    traffic.length > 40 && leaked.length === 0 && documents.length >= 6 &&
    documents.every((d) => String(d.search || '').indexOf('visitor') < 0),
    JSON.stringify({ requests: traffic.length, documents: documents.length, leaked: leaked.length,
                    samples: leaked.slice(0, 2).map((l) => l.method + ' ' + l.target) }));

  say('L18 the whole identity flow ran without a page error',
    ctx.exceptions.length === exceptionsBefore && ctx.consoleErrors.length === consoleBefore,
    'exceptions=' + (ctx.exceptions.length - exceptionsBefore) +
    ' console=' + (ctx.consoleErrors.length - consoleBefore) + ' ' +
    ctx.exceptions.slice(exceptionsBefore).join(' | ').slice(0, 200));
  }
  /* ================= M. the podcast shelf rides the same QR ================= *
   *
   * Two devices, one browser tab, one mock Worker: the source is this page with a shelf in
   * its own storage, the destination is the same page after the source's keys and
   * credential are put down. What is being proved is the part no Node suite can: that a
   * real page, loading real assets under real cache keys, moves a library across without
   * asking a single extra question — and that the cloud copy goes away only once the
   * destination can say it wrote. */
  const PODCAST_KEY = 'void.podcast.v1';
  const PODCAST_SAVED = 'void.podcast.saved.v1';
  const SHELL_TOKEN_KEY = 'voidSignals.visitor.v1';
  const wipe = () => evl(`localStorage.removeItem('${SHELL_TOKEN_KEY}'); sessionStorage.clear(); return true;`);
  /* A navigation whose only difference is the fragment is a same-document hashchange, not a
     load: the exporting document would still hold its own identity in memory and answer the
     ticket with the "this device already has its own Void" question instead of spending it.
     Every hand-off in this section therefore sets the hash and reloads, which is also exactly
     what a phone does when a camera opens the address in a new tab. */
  const scan = async (code, label) => {
    await evl(`location.hash = ${JSON.stringify('#visitor=' + code)}; location.reload(); return true;`);
    await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", label || 'the outcome shown', 15000);
  };

  const libraryRows = async () => ((await mock('/__visitors')).libraries) || [];
  const exportWrites = async () => ((await mock('/__writes')).writes || []).filter((w) => w.kind === 'export').length;
  const ackWrites = async () => ((await mock('/__writes')).writes || []).filter((w) => w.kind === 'library-ack').length;
  /* The confirmation now runs on its own, detached from the visitor's answer, so a test that
     reads the cloud table right after the dialog appears is racing a request that is allowed to
     take its time. Waiting for the journal entry is the only honest way to see the settled row
     count — and the gap before it is exactly the thing M11 measures. */
  const waitAcks = async (count, ms) => {
    const until = Date.now() + (ms || 8000);
    for (;;) {
      if (await ackWrites() >= count) return true;
      if (Date.now() > until) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const seedShelf = (count) => evl(`
    var S = window.VoidPodcastStore;
    if (!S) return { error: 'no-store' };
    var st = S.create(), i, id;
    for (i = 0; i < ${count}; i++) {
      id = 'feed-' + (0x1a2b3000 + i).toString(16).slice(0, 8);
      st.registerShow({ id: id, title: 'Signal & Noise ' + i,
        feedUrl: 'https://feeds.example.org/' + i + '/feed.xml',
        artUrl: 'https://cdn.example.org/' + i + '.jpg',
        description: 'A programme about ' + 'x'.repeat(80) },
        [{ id: 'ep-' + (0x2b3c4000 + i).toString(16).slice(0, 8), title: 'Episode ' + i,
           url: 'https://cdn.example.org/' + i + '1.mp3', description: 'Notes on episode ' + i }]);
      st.subscribe(id);
      st.markOpened(id);
    }
    st.setProgress('ep-' + (0x2b3c4000).toString(16).slice(0, 8), 240, 900, false);
    st.saveEpisode({ id: 'ep-99999999', title: 'A saved episode', showTitle: 'Signal & Noise 0',
      showId: 'feed-' + (0x1a2b3000).toString(16).slice(0, 8),
      showFeedUrl: 'https://feeds.example.org/0/feed.xml',
      audioUrl: 'https://cdn.example.org/saved.mp3', audioType: 'audio/mpeg',
      durationSec: 1500, savedAt: Date.now() });
    st.setRate(1.5);
    st.setVolume(0.6);
    return { shows: st.getState().subscriptions.length, saved: st.getSaved().length,
             main: (localStorage.getItem('${PODCAST_KEY}') || '').length };`);

  await wipe();
  await evl(`localStorage.removeItem('${PODCAST_KEY}'); localStorage.removeItem('${PODCAST_SAVED}'); return true;`);
  await ctx.navigate(PAGE);
  await evl('location.reload(); return true;');
  await ctx.waitFor("!!window.VoidPodcastTransfer && document.querySelectorAll('#void-signals-layer .vs-sig').length === 3",
    'M0 clean device with the transfer module', 20000);
  const transferModule = await evl(`
    return { api: typeof window.VoidPodcastTransfer, collect: typeof window.VoidPodcastTransfer.collect,
             store: typeof window.VoidPodcastStore, shelf: localStorage.getItem('${PODCAST_KEY}') };`);
  say('M0 the transfer module is on the page and the podcast bundle is not loaded until something needs it',
    transferModule.api === 'object' && transferModule.collect === 'function' &&
    transferModule.store === 'undefined' && transferModule.shelf === null,
    JSON.stringify(transferModule));

  const firstCollect = await evl(`return window.VoidPodcastTransfer.collect().then(function (r) {
      return { reason: r.reason, shows: r.shows, store: typeof window.VoidPodcastStore };
    });`);
  say('M1 a device with nothing to send says so, and the bundle arrives on demand for the asking',
    firstCollect.reason === 'empty' && firstCollect.shows === 0 && firstCollect.store === 'object',
    JSON.stringify(firstCollect));

  await ctx.waitFor("!!document.querySelector('#void-signals-layer .vs-sig')", 'M1 stars still painted', 8000);
  const bare = await evl(`
    return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
      var d = document.querySelector('dialog.vs-transfer');
      var note = d ? (d.querySelector('.vs-transfer__note') || {}).textContent : '';
      return { code: (r.data || {}).transfer_code || '', podcast: (r.data || {}).podcast || null,
               note: String(note), rows: 0 };
    });`);
  const bareRows = await libraryRows();
  await tap('dialog.vs-transfer .vs-transfer__close');
  say('M2 an empty shelf makes the transfer exactly what it was: no sentence about shows, no row in the cloud',
    /^[0-9a-f]{32}$/.test(bare.code) && bare.podcast && bare.podcast.attached === false &&
    !/podcast show/i.test(bare.note) && bareRows.length === 0,
    JSON.stringify({ attached: bare.podcast && bare.podcast.attached, rows: bareRows.length,
                     note: bare.note.slice(-58) }));

  const shelf = await seedShelf(3);
  const sourceBytes = await evl(`return (localStorage.getItem('${PODCAST_KEY}') || '').length;`);
  const carried = await evl(`
    return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
      var d = document.querySelector('dialog.vs-transfer');
      var note = d ? (d.querySelector('.vs-transfer__note') || {}).textContent : '';
      return { code: (r.data || {}).transfer_code || '', podcast: (r.data || {}).podcast || null,
               note: String(note), again: (localStorage.getItem('${PODCAST_KEY}') || '').length };
    });`);
  const carriedRows = await libraryRows();
  const payloadShape = await evl(`
    return window.VoidPodcastTransfer.collect().then(function (r) {
      var text = JSON.stringify(r.payload);
      return { shows: r.shows, bytes: r.bytes, dataUrl: text.indexOf('data:') >= 0,
               base64: /base64/i.test(text), blobUrl: text.indexOf('blob:') >= 0 };
    });`);
  say('M3 a shelf makes the same export carry it: three shows filed against the identity, and the dialog says so',
    shelf.shows === 3 && /^[0-9a-f]{32}$/.test(carried.code) && carried.code !== bare.code &&
    carried.podcast && carried.podcast.attached === true && carried.podcast.shows === 3 &&
    /3 shows on your podcast shelf/.test(carried.note) && carriedRows.length === 1 &&
    carriedRows[0].shows === 3 && carriedRows[0].bytes > 200 && carriedRows[0].bytes < 65536,
    JSON.stringify({ podcast: carried.podcast, row: carriedRows[0], note: carried.note.slice(-72) }));
  say('M4 metadata only, and the device that exported is left exactly as it was',
    payloadShape.shows === 3 && payloadShape.bytes < 65536 && payloadShape.dataUrl === false &&
    payloadShape.base64 === false && payloadShape.blobUrl === false &&
    carried.again === sourceBytes && sourceBytes > 0,
    JSON.stringify(payloadShape) + ' storage=' + sourceBytes + '->' + carried.again);

  const exportsBefore = await exportWrites();
  const reused = await evl(`
    return window.VoidSignalsPublic.exportIdentity().then(function (r) {
      var d = document.querySelector('dialog.vs-transfer');
      return { reused: !!r.reused, code: r.code || '', shown: d ? (d.querySelector('.vs-transfer__code') || {}).textContent : '' };
    });`);
  const exportsAfter = await exportWrites();
  say('M5 asking again with nothing changed re-shows the same code and sends no second export',
    reused.reused === true && reused.code === carried.code && exportsAfter === exportsBefore,
    JSON.stringify({ reused: reused.reused, same: reused.code === carried.code,
                     exports: exportsAfter - exportsBefore }));

  await evl(`
    var st = window.VoidPodcastStore.create();
    var id = 'feed-' + (0x1a2b3009).toString(16).slice(0, 8);
    st.registerShow({ id: id, title: 'Late night addition', feedUrl: 'https://feeds.example.org/9/feed.xml' }, []);
    st.subscribe(id);
    return st.getState().subscriptions.length;`);
  const afterChange = await evl(`
    return window.VoidSignalsPublic.exportIdentity().then(function (r) {
      return { reused: !!r.reused, code: r.code || (r.data || {}).transfer_code || '',
               podcast: (r.data || {}).podcast || r.podcast || null };
    });`);
  const changedRows = await libraryRows();
  say('M6 a show added while a code sat open supersedes it rather than shipping a shelf that is short one',
    afterChange.reused === false && afterChange.code !== carried.code &&
    changedRows.length === 1 && changedRows[0].shows === 4,
    JSON.stringify({ reused: afterChange.reused, fresh: afterChange.code !== carried.code,
                     row: changedRows[0] }));
  const DEST_CODE = afterChange.code;

  /* M2–M6 make the code, so the transfer dialog they open is left standing; it belongs to the
     document this tab is about to throw away, and the scan below is a real reload. */
  await tap('dialog.vs-transfer .vs-transfer__close');
  await wipe();
  await evl(`localStorage.removeItem('${PODCAST_KEY}'); localStorage.removeItem('${PODCAST_SAVED}'); return true;`);
  await scan(DEST_CODE, 'M7 outcome shown');
  /* Read the table before the confirmation has had a chance to land. Whether it is 1 or 0 here
     depends on how fast localhost answered, which is why the assertion is about the dialog: the
     visitor is told their scan worked while the cloud row may still be standing. */
  const rowsAtDialog = await libraryRows();
  const landed = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    var state = null, saved = null;
    try { state = JSON.parse(localStorage.getItem('${PODCAST_KEY}') || 'null'); } catch (e) {}
    try { saved = JSON.parse(localStorage.getItem('${PODCAST_SAVED}') || 'null'); } catch (e) {}
    return { title: d.querySelector('.vs-import__title').textContent,
             lines: [].map.call(d.querySelectorAll('.vs-import__line'), function (p) { return p.textContent; }).join(' '),
             shows: state ? Object.keys(state.shows || {}).length : -1,
             subs: state ? (state.subscriptions || []).length : -1,
             episodes: state ? Object.keys(state.episodes || {}).length : -1,
             progress: state ? Object.keys(state.progress || {}).length : -1,
             rate: state ? state.rate : null, volume: state ? state.volume : null,
             saved: saved ? (saved.saved || []).length : -1 };`);
  say('M7 the scan alone put the library on the other device: shows, episodes, position, saved, preferences',
    landed.title === 'Linked' && landed.shows === 4 && landed.subs === 4 && landed.episodes >= 3 &&
    landed.progress === 1 && landed.rate === 1.5 && landed.volume === 0.6 && landed.saved === 1 &&
    /podcasts came with it|4 shows/i.test(landed.lines),
    JSON.stringify(landed));
  await tap('dialog.vs-import--result .vs-import__button');
  await ctx.waitFor("!document.querySelector('dialog.vs-import--result')", 'M7 outcome closes', 5000);
  const ackLanded = await waitAcks(1, 8000);
  const landedRows = await libraryRows();
  say('M8 the cloud copy is gone the moment the destination says it wrote, and nothing is held back',
    ackLanded && landedRows.length === 0 && (await evl(`return window.VoidSignalsPublic.pendingShelf();`)) === false,
    'acked=' + ackLanded + ' rows=' + landedRows.length + ' atDialog=' + rowsAtDialog.length);

  /* Now the same transfer against a device whose storage refuses the write. The refusal is
     installed as a document hook rather than with an evaluate, because the boot import runs
     before anything could be patched from outside, and it is gated on a sessionStorage
     flag so that every other navigation in this suite gets the real Storage back. */
  await ctx.stubOnNewDocument(`(function () {
    try {
      if (sessionStorage.getItem('probe:breakPodcast') !== '1') return;
      var real = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (String(k).indexOf('${PODCAST_KEY}') === 0) {
          var e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e;
        }
        return real.apply(this, arguments);
      };
    } catch (e) {}
  })();`);
  const againCode = await evl(`
    return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
      return (r.data || {}).transfer_code || '';
    });`);
  await wipe();
  await evl(`localStorage.removeItem('${PODCAST_KEY}'); localStorage.removeItem('${PODCAST_SAVED}');
    sessionStorage.setItem('probe:breakPodcast', '1'); return true;`);
  await scan(againCode, 'M9 outcome after a refused write');
  const refusedWrite = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return { title: d.querySelector('.vs-import__title').textContent,
             lines: [].map.call(d.querySelectorAll('.vs-import__line'), function (p) { return p.textContent; }).join(' '),
             pending: window.VoidSignalsPublic.pendingShelf(),
             shelf: localStorage.getItem('${PODCAST_KEY}') };`);
  const waitingRows = await libraryRows();
  say('M9 a full storage loses the shows to nobody: the link still happens, the device says it will try again, and the cloud keeps the shelf',
    refusedWrite.title === 'Linked' && /could not be written/i.test(refusedWrite.lines) &&
    refusedWrite.pending === true && refusedWrite.shelf === null &&
    waitingRows.length === 1 && waitingRows[0].delivered_at !== null,
    JSON.stringify({ said: refusedWrite.lines.slice(0, 64), pending: refusedWrite.pending,
                     row: waitingRows[0] && { shows: waitingRows[0].shows, delivered: !!waitingRows[0].delivered_at } }));
  await tap('dialog.vs-import--result .vs-import__button');

  /* A reload is the retry: a fresh document, the flag gone so the real Storage is back, and the
     credential and the held shelf still in this tab. */
  await evl(`sessionStorage.removeItem('probe:breakPodcast'); location.hash = ''; location.reload(); return true;`);
  await ctx.waitFor(`!!localStorage.getItem('${PODCAST_KEY}')`, 'M10 the retry wrote the shelf', 20000);
  const retried = await evl(`
    var state = null;
    try { state = JSON.parse(localStorage.getItem('${PODCAST_KEY}') || 'null'); } catch (e) {}
    return { shows: state ? Object.keys(state.shows || {}).length : -1,
             pending: window.VoidSignalsPublic.pendingShelf(),
             patched: String(Storage.prototype.setItem).indexOf('QuotaExceededError') >= 0 };`);
  const retriedRows = await libraryRows();
  say('M10 the next load of the same page finishes what the scan started and only then deletes the cloud copy',
    retried.shows === 4 && retried.pending === false && retried.patched === false &&
    retriedRows.length === 0,
    JSON.stringify({ shows: retried.shows, pending: retried.pending, rows: retriedRows.length }));

  /* ---------------- the three shapes the corrections were made for ----------------
     Everything above proves a shelf arrives. These prove what happens when it cannot: a
     confirmation the network is slow to carry, a device that is temporarily blind to its own
     library, and a backend older than the feature. The first version of this flow answered all
     three the same way — with a promise it had no way to keep. */
  await mock('/__reset');
  await wipe();
  await ctx.navigate(PAGE);
  await evl('location.reload(); return true;');
  await ctx.waitFor("!!window.VoidPodcastTransfer && document.querySelectorAll('#void-signals-layer .vs-sig').length === 3",
    'M11 a clean device with the transfer module', 20000);
  /* The bundle is only fetched when something asks for it, so asking is part of setting up —
     and the shelf this document remembers from M10 has to go first, or "3 shows" would be 4. */
  await evl(`localStorage.removeItem('${PODCAST_KEY}'); localStorage.removeItem('${PODCAST_SAVED}');
    return window.VoidPodcastTransfer.collect().then(function (r) { return r.reason; });`);
  await seedShelf(3);
  await mock('/__lag?library=4000');
  const slowExport = await evl(`
    return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
      var d = document.querySelector('dialog.vs-transfer');
      return { code: (r.data || {}).transfer_code || '', podcast: (r.data || {}).podcast || null,
               note: d ? String((d.querySelector('.vs-transfer__note') || {}).textContent) : '' };
    });`);
  await tap('dialog.vs-transfer .vs-transfer__close');
  await wipe();
  await evl(`localStorage.removeItem('${PODCAST_KEY}'); localStorage.removeItem('${PODCAST_SAVED}'); return true;`);
  await scan(slowExport.code, 'M11 the confirmation appeared');
  const slowLanded = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return { title: d.querySelector('.vs-import__title').textContent,
             lines: [].map.call(d.querySelectorAll('.vs-import__line'), function (p) { return p.textContent; }).join(' '),
             pending: window.VoidSignalsPublic.pendingShelf() };`);
  const slowRows = await libraryRows();
  const slowAcked = await waitAcks(1, 15000);
  const slowCleared = await libraryRows();
  await mock('/__lag?library=0');
  say('M11 a stalled acknowledgement cannot hold the answer hostage: Linked is shown while the cloud row still stands, and the row clears afterwards',
    slowExport.podcast && slowExport.podcast.attached === true && /3 show/.test(slowExport.note) &&
    slowLanded.title === 'Linked' && /podcasts came with it|3 shows/i.test(slowLanded.lines) &&
    slowRows.length === 1 && slowLanded.pending === false &&
    slowAcked === true && slowCleared.length === 0,
    JSON.stringify({ title: slowLanded.title, pending: slowLanded.pending,
                     rowsAtDialog: slowRows.length, acked: slowAcked, rowsAfter: slowCleared.length }));

  /* The blind device: the store bundle is asked for by injecting a script tag, so breaking it
     means breaking that injection, at boot, before anything could be patched from outside. A
     document hook on a flag does it, and the flag is dropped for every later navigation. */
  await ctx.stubOnNewDocument(`(function () {
    try {
      if (sessionStorage.getItem('probe:breakStore') !== '1') return;
      var real = Node.prototype.appendChild;
      Node.prototype.appendChild = function (node) {
        try {
          if (node && node.tagName === 'SCRIPT' && String(node.src || '').indexOf('podcast-store.js') >= 0) {
            node.src = 'probe-no-such-store.js';
          }
        } catch (e) {}
        return real.apply(this, arguments);
      };
    } catch (e) {}
  })();`);
  const filed = await evl(`
    return window.VoidPodcastTransfer.collect().then(function (c) {
      return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
        var d = document.querySelector('dialog.vs-transfer');
        return { reason: c.reason, shows: c.shows, podcast: (r.data || {}).podcast || null,
                 note: d ? String((d.querySelector('.vs-transfer__note') || {}).textContent) : '' };
      });
    });`);
  const filedRows = await libraryRows();
  await tap('dialog.vs-transfer .vs-transfer__close');
  await evl(`sessionStorage.setItem('probe:breakStore', '1'); location.reload(); return true;`);
  await ctx.waitFor("!!window.VoidPodcastTransfer && document.querySelectorAll('#void-signals-layer .vs-sig').length === 3",
    'M12 the blind device loaded', 20000);
  const blind = await evl(`
    return window.VoidPodcastTransfer.collect().then(function (c) {
      return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
        var d = document.querySelector('dialog.vs-transfer');
        return { reason: c.reason, ok: c.ok, store: typeof window.VoidPodcastStore,
                 code: (r.data || {}).transfer_code || '', podcast: (r.data || {}).podcast || null,
                 note: d ? String((d.querySelector('.vs-transfer__note') || {}).textContent) : '' };
      });
    });`);
  const blindRows = await libraryRows();
  const blindExports = ((await mock('/__writes')).writes || []).filter((w) => w.kind === 'export');
  say('M12 a device that cannot read its own library says so and leaves the snapshot it filed alone: no row destroyed, no claim made',
    filed.podcast && filed.podcast.attached === true && filedRows.length === 1 &&
    blind.store === 'undefined' && blind.ok === false && blind.reason === 'unavailable' &&
    blind.podcast && blind.podcast.attached === false && blind.podcast.reason === 'unavailable' &&
    !/podcast shelf/i.test(blind.note) && blindRows.length === 1 && blindRows[0].shows === 3 &&
    blindExports[blindExports.length - 1].state === 'unavailable',
    JSON.stringify({ collect: blind.reason, store: blind.store, said: blind.podcast,
                     row: blindRows[0] && { shows: blindRows[0].shows },
                     note: /podcast shelf/.test(blind.note) }));

  /* The backend older than the feature: it mints the ticket, ignores the field, and says
     nothing about shows. The page must repeat that silence rather than describe a shelf. */
  await evl(`sessionStorage.removeItem('probe:breakStore'); location.reload(); return true;`);
  await ctx.waitFor("!!window.VoidPodcastTransfer", 'M13 the sighted device loaded', 20000);
  await mock('/__shelf?state=off');
  const legacy = await evl(`
    return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
      var d = document.querySelector('dialog.vs-transfer');
      return { podcast: (r.data || {}).podcast === undefined ? 'absent' : (r.data || {}).podcast,
               code: (r.data || {}).transfer_code || '',
               note: d ? String((d.querySelector('.vs-transfer__note') || {}).textContent) : '' };
    });`);
  const legacyRows = await libraryRows();
  await tap('dialog.vs-transfer .vs-transfer__close');
  await mock('/__shelf?state=on');
  say('M13 a Worker that cannot carry a shelf gets no claim about one: no podcast answer, no sentence in the note, and the filed row untouched',
    legacy.podcast === null && /^[0-9a-f]{32}$/.test(legacy.code) &&
    !/podcast shelf/i.test(legacy.note) &&
    legacyRows.length === 1 && legacyRows[0].shows === 3,
    JSON.stringify({ podcast: legacy.podcast, code: legacy.code.slice(0, 6), rows: legacyRows.length,
                     claim: /podcast shelf/i.test(legacy.note) }));

  /* And the case the previous paragraph must not swallow: a device that really does have
     nothing still retires what it filed, or a retired shelf would sit in the cloud forever. */
  const emptied = await evl(`
    localStorage.removeItem('${PODCAST_KEY}'); localStorage.removeItem('${PODCAST_SAVED}');
    return window.VoidPodcastTransfer.collect().then(function (c) {
      return window.VoidSignalsPublic.exportIdentity(true).then(function (r) {
        var d = document.querySelector('dialog.vs-transfer');
        return { reason: c.reason, podcast: (r.data || {}).podcast || null,
                 note: d ? String((d.querySelector('.vs-transfer__note') || {}).textContent) : '' };
      });
    });`);
  const emptiedRows = await libraryRows();
  await tap('dialog.vs-transfer .vs-transfer__close');
  say('M14 looked-and-found-nothing is still an answer: an empty shelf retires the snapshot it filed',
    emptied.reason === 'empty' && emptied.podcast && emptied.podcast.attached === false &&
    !/podcast shelf/i.test(emptied.note) && emptiedRows.length === 0,
    JSON.stringify({ reason: emptied.reason, podcast: emptied.podcast, rows: emptiedRows.length }));

  const mErrors = await evl(`return window.VoidSignalsPublic.counts();`);
  say('M15 the whole shelf flow ran without a page error or an unhandled exception',
    ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    'exceptions=' + JSON.stringify(ctx.exceptions.slice(0, 2)) +
    ' console=' + JSON.stringify(ctx.consoleErrors.slice(0, 2)) +
    ' lastError=' + mErrors.lastError);
  await ctx.shot('podcast-transfer');

  await ctx.shot('visitor-identity');
  return { pass: true };
}
