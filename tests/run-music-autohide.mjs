/* Music-aware notification auto-hide — real-browser suite.
 *
 *   node tests/signals-public-server.mjs 8787
 *   node cdp-run.mjs tests/run-music-autohide.mjs --url=about:blank
 *
 * `about:blank` and not the page URL: the suite installs its stub with
 * stubOnNewDocument and then navigates itself, and a `--url` page load would happen
 * before the stub exists.
 *
 * The rule under test is about *actively playing* Music, so nothing here mocks it:
 * tests/signals-public-server.mjs serves a generated WAV at /__tone.wav, the real
 * void-music.js loads it into its own Audio element, and the browser reaches the
 * native play/pause/ended events. The veil is then read off the page — the class,
 * the computed visibility, and whether a real hit-test still lands on a star.
 *
 * The mock is the only backend: no deployed Worker and no production D1 is contacted.
 * __VOID_API_BASE__ is pinned to the origin this page is served from, so a suite run
 * on a port other than 8787 cannot quietly talk to a different tree's fixture.
 */
const MOCK = process.env.VOID_MOCK || 'http://127.0.0.1:8787';
const PAGE = MOCK + '/index.html?local-api=1';
const RUN = Date.now().toString(36);
const AUTO_ID = 'a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0';
const MAN_ID = 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1';
const EXPIRE_ID = 'c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2';
const REVOKE_ID = 'd3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3';

let evl;

async function mock(path, body) {
  const init = body ? { method: 'POST', body: JSON.stringify(body) } : {};
  const r = await fetch(MOCK + path, init);
  return r.json();
}

export default async function (ctx) {
  evl = async (expr) => ctx.evaljs('(function(){' + expr + '})()');
  const say = (name, ok, detail) => ctx.check(name, !!ok, detail === undefined ? '' : String(detail));
  const tone = (sec, n) => MOCK + '/__tone.wav?run=' + RUN + '&sec=' + sec + '&n=' + n;

  /* What the presentation layer actually looks like right now. */
  const sky = () => evl(`
    var h = document.getElementById('void-signals-layer');
    if (!h) return { missing: true };
    var cs = getComputedStyle(h), star = h.querySelector('.vs-sig');
    var reach = null;
    if (star) {
      var b = star.getBoundingClientRect();
      var top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      reach = !!(top && (top === star || star.contains(top)));
    }
    return { veiled: h.classList.contains('vs-layer--veiled'), vis: cs.visibility,
             op: Math.round(parseFloat(cs.opacity) * 100) / 100,
             trans: cs.transitionDuration, stars: h.querySelectorAll('.vs-sig').length,
             reach: reach, mount: window.VoidSignalsPublic.counts().mount };`);
  const ids = () => evl(`return [].slice.call(
      document.querySelectorAll('#void-signals-layer .vs-sig')).map(function (b) {
        return b.getAttribute('data-signal-id'); }).sort().join(',');`);
  const player = async () => JSON.parse(await evl(`return JSON.stringify({
      playing: VoidMusic.getState().playing, owner: VoidMusic.sessionOwner(),
      current: VoidMusic.getState().current, tracks: VoidMusic.getState().tracks,
      ended: VoidMusic.getState().ended, paused: VoidMusic.getAudio() ? VoidMusic.getAudio().paused : null });`));
  const signalCount = async () => (await mock('/__requests')).log
    .filter((r) => String(r.path).indexOf('/signals') === 0).length;
  /* Which /signals paths the layer asked for, in order. Comparing two snapshots gives the
     reads that happened inside a window, so a claim like "the veil fetched nothing" can be
     checked against the specific path rather than against a total that the 90s health poll
     also moves. */
  const signalPaths = async () => (await mock('/__requests')).log
    .filter((r) => String(r.path).indexOf('/signals') === 0)
    .map((r) => String(r.path).split('?')[0]);
  /* The layer's own counters: a read it did not initiate cannot raise `fetches`, and only
     poll() raises `polls`. Together they name the kind of read that landed in a window. */
  const tally = () => evl(`var c = window.VoidSignalsPublic.counts();
      return JSON.stringify({ fetches: c.fetches, polls: c.polls, errors: c.errors });`);
  const writeKinds = async () => (await mock('/__writes')).writes.map((w) => w.kind);

  /* Every star node is tagged, so a later check can prove the veil never rebuilt them. */
  const tagNodes = () => evl(`
    var i = 0, n = document.querySelectorAll('#void-signals-layer .vs-sig'), out = {};
    for (; i < n.length; i++) { n[i].__tag = ++window.__tagSeed;
      out[n[i].getAttribute('data-signal-id')] = [n[i].__tag, n[i].style.left, n[i].style.top]; }
    return JSON.stringify(out);`);

  const playTones = async (list) => evl(`
    return VoidMusic.add(${JSON.stringify(list.map((t, i) => ({ url: tone(t.sec, t.n), title: 'Tone ' + i })))})
      .then(function () { return JSON.stringify(VoidMusic.getState()); });`);
  /* Getting to "Music is actively playing" only through doors the visitor has: a group add
     auto-starts when nothing is current, but an add on top of a finished current track does
     not, so the fallback is next() — the same call the dock button makes. */
  const startMusic = async (list) => {
    await playTones(list);
    const before = await player();
    if (before.playing !== true) await evl('return VoidMusic.next();');
    await ctx.waitFor('VoidMusic.getState().playing === true', 'native playback started', 15000);
    return before.playing === true ? 'the add started it' : 'next() started it';
  };
  const veilOn = async (label, ms) => ctx.waitFor(`(function () {
      var h = document.getElementById('void-signals-layer');
      return !!h && h.classList.contains('vs-layer--veiled'); })()`, label, ms || 4000);
  const veilOff = async (label, ms) => ctx.waitFor(`(function () {
      var h = document.getElementById('void-signals-layer');
      return !!h && !h.classList.contains('vs-layer--veiled'); })()`, label, ms || 4000);

  /* ================= M0 · the page and the fixtures are the real thing ================= */

  await ctx.stubOnNewDocument(`
    Object.defineProperty(window, '__VOID_API_BASE__',
      { value: ${JSON.stringify(MOCK)}, writable: false, configurable: false });
    window.__tagSeed = 0;`);
  await mock('/__reset');
  await mock('/__seed', { push: [
    { id: AUTO_ID, title: 'Automatic arrival', body: 'Published by the machine, not typed.',
      status: 'active', category: 'release', importance: 'ambient', created_by: 'auto:golden_folder' },
    { id: MAN_ID, title: 'Operator note', body: 'Written by a person.',
      status: 'active', category: 'general', importance: 'important', created_by: 'Reza' }
  ] });
  await ctx.navigate(PAGE);
  await ctx.waitFor('!!window.VoidMusic && !!window.VoidSignalsPublic', 'engine + layer globals', 20000);
  await ctx.waitFor("!!document.getElementById('void-signals-layer') && document.querySelectorAll('#void-signals-layer .vs-sig').length > 0",
    'stars painted', 20000);
  await ctx.sleep(600);

  /* The shell enters Galaxy mode itself, on the first animation frame after `load`
     (index.html boot() -> VoidMusic.enter()), and that is also what builds #void-music-root.
     A headless tab can sit in the background long enough that the frame never arrives, so
     the suite issues the page's own call and says whether it had to: the player has to be
     built before there is any playback state to react to. */
  const selfEntered = await evl('return !!document.getElementById("void-music-root");');
  await evl(`return (!document.getElementById('void-music-root') &&
      typeof VoidMusic.enter === 'function') ? VoidMusic.enter() : true;`);
  await ctx.waitFor("!!document.getElementById('void-music-root')", 'the shell built #void-music-root', 15000);
  await ctx.waitFor(`(function () { var h = document.getElementById('void-signals-layer');
      return !!h && h.parentNode.id === 'void-music-root'; })()`, 'the sky followed the container', 15000);
  await ctx.sleep(500);

  const sky0 = await sky();
  say('M0 the real shell booted with a visible, reachable sky',
    !sky0.missing && sky0.veiled === false && sky0.vis === 'visible' && sky0.reach === true &&
      sky0.mount === 'galaxy' && (await ids()).indexOf(AUTO_ID) >= 0,
    'shell entered on its own: ' + selfEntered + ' ' + JSON.stringify(sky0));
  /* Tag the nodes and their places now, before any playback: M8 proves the veil moved the
     same objects rather than rebuilding them. */
  const tags0 = await tagNodes();
  await evl('window.__tags = ' + JSON.stringify(tags0) + '; return true;');
  /* Read marks and dismissal counters are the persistence semantics of this layer; a
     baseline here is what lets M8 prove the veil never touched them. */
  const persist0 = JSON.parse(await evl(`return JSON.stringify({
      dismissals: window.VoidSignalsPublic.counts().dismissals,
      visitorHeld: window.VoidSignalsPublic.counts().visitorHeld,
      read: [${JSON.stringify(AUTO_ID)}, ${JSON.stringify(MAN_ID)}].map(function (id) {
        return window.VoidSignalsPublic.readState(id); }) });`));
  say('M0b the field is painted and placed',
    Object.keys(JSON.parse(tags0)).length > 1, tags0);
  say('M1a the audio fixture is a real, decodable WAV',
    await evl(`return fetch(${JSON.stringify(tone(1, 'probe'))}).then(function (r) {
        return r.arrayBuffer(); }).then(function (b) {
          var v = new Uint8Array(b);
          return v.length > 44 && v[0] === 82 && v[1] === 73 && v[2] === 70 && v[3] === 70 &&
                 v[8] === 87 && v[9] === 65 && v[10] === 86 && v[11] === 69; });`));

  /* ================= M1 · case 1: Music starts → the applicable sky hides ================= */

  const startedBy = await startMusic([{ sec: 12, n: 1 }, { sec: 12, n: 2 }]);
  const t0 = Date.now();
  await veilOn('the veil was applied');
  const veilMs = Date.now() - t0;
  const sky1 = await sky();
  /* The guarantees that decide the behaviour are discrete: the class is on, the field is
     out of the picture (visibility:hidden) and out of the hit test. The fade underneath is
     decoration and is measured after it, because a compositor-driven value cannot be read
     at the instant the class lands. */
  const faded = await ctx.waitFor(`(function () { var h = document.getElementById('void-signals-layer');
      return !!h && parseFloat(getComputedStyle(h).opacity) === 0; })()`, 'fade completed', 4000).catch(() => false);
  const sky1b = await sky();
  say('M1 (case 1) active Music playback hides every star, and makes them unhittable',
    sky1.veiled === true && sky1.vis === 'hidden' && sky1.reach === false &&
      sky1.stars > 0 && sky1b.op === 0,
    JSON.stringify(sky1) + ' then ' + JSON.stringify(sky1b) + ' after ' + veilMs +
      'ms of playback (' + startedBy + '); fade to 0: ' + faded);

  /* ================= M2 · case 2: keeps playing → stays hidden, asks nothing ================= */

  const reads0 = await signalPaths();
  const tally0 = JSON.parse(await tally());
  const wrote0 = await writeKinds();
  await ctx.sleep(2200);
  const sky2 = await sky(), p2 = await player();
  /* The window is compared by path, not only by count: the layer polls /signals/version on
     its own 90s timer, and that read has nothing to do with the veil. Anything else that
     appeared here would mean the hide asked the backend for something. */
  const grew = (await signalPaths()).slice(reads0.length);
  const tally1 = JSON.parse(await tally());
  say('M2 (case 2) it stays hidden for as long as Music plays, and the veil asked for nothing',
    p2.playing === true && sky2.veiled === true && sky2.vis === 'hidden' && sky2.reach === false &&
      grew.filter((p) => p !== '/signals/version').length === 0,
    JSON.stringify(sky2) + ' reads during the window=' + JSON.stringify(grew) +
      ' fetches ' + tally0.fetches + '->' + tally1.fetches + ' polls ' + tally0.polls + '->' + tally1.polls);

  /* ================= M3 · case 6: a track change must not flicker the field =============== */

  await evl(`window.__rec = [];
    window.__recTimer = setInterval(function () {
      var h = document.getElementById('void-signals-layer');
      if (!h) return;
      var cs = getComputedStyle(h), star = h.querySelector('.vs-sig'), hit = 0;
      if (star) {
        var b = star.getBoundingClientRect();
        var top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        hit = (top && (top === star || star.contains(top))) ? 1 : 0;
      }
      window.__rec.push([Math.round(performance.now()),
        h.classList.contains('vs-layer--veiled') ? 1 : 0, cs.visibility,
        Math.round(parseFloat(cs.opacity) * 100) / 100, hit]);
    }, 50);
    return true;`);
  const beforeSwitch = await evl('return VoidMusic.getState().current;');
  await evl('return VoidMusic.next();');
  await ctx.sleep(1800);
  const rec = JSON.parse(await evl('clearInterval(window.__recTimer); return JSON.stringify(window.__rec);'));
  /* A flicker is the field becoming presentable again, and that is exactly what the class
     and `visibility` decide. The opacity column is recorded but not part of the claim: a
     background tab can hold a fade at its starting value, and a star inside a
     `visibility:hidden` field is not on screen at that moment anyway. */
  const leaked = rec.filter((r) => r[1] === 0 || r[2] !== 'hidden' || r[4] === 1);
  const lowOp = rec.reduce((m, r) => Math.min(m, r[3]), 1);
  const afterSwitch = await player();
  say('M3a (case 6) the track really changed and playback never stopped',
    afterSwitch.current !== beforeSwitch && afterSwitch.playing === true,
    JSON.stringify({ was: beforeSwitch, now: afterSwitch.current, playing: afterSwitch.playing }));
  say('M3 (case 6) sampled every 50ms across the switch, the sky never came back',
    rec.length > 12 && leaked.length === 0,
    'samples=' + rec.length + ' leaked=' + leaked.length + ' lowestOpacity=' + lowOp +
    ' ' + JSON.stringify(rec.slice(0, 6)));

  /* ================= M4 · case 3: Music pauses → the still-valid notifications return ===== */

  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === false', 'playback paused', 8000);
  const t1 = Date.now();
  await veilOff('the veil was lifted');
  const backMs = Date.now() - t1;
  await ctx.waitFor(`(function () { var h = document.getElementById('void-signals-layer');
      return !!h && parseFloat(getComputedStyle(h).opacity) > 0.9; })()`, 'opacity restored', 4000);
  const sky4 = await sky();
  say('M4 (case 3) a pause brings the field back, faded in rather than popped',
    sky4.veiled === false && sky4.vis === 'visible' && sky4.op > 0.9 && sky4.reach === true,
    JSON.stringify(sky4) + ' ' + backMs + 'ms after the pause edge');

  /* ================= M5 · case 4: Music resumes → hidden again ============================ */

  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === true', 'playback resumed', 10000);
  await veilOn('the veil came back');
  const sky5 = await sky();
  say('M5 (case 4) resuming hides the field again, and takes it out of the hit test',
    sky5.veiled === true && sky5.vis === 'hidden' && sky5.reach === false, JSON.stringify(sky5));

  /* ================= M6 · cases 9 and 10: expiry and revocation while hidden ============== */

  const soon = Math.floor(Date.now() / 1000) + 3;
  await mock('/__seed', { push: [
    { id: EXPIRE_ID, title: 'Self expiring', body: 'Ends while the sky is hidden.',
      status: 'active', category: 'event', importance: 'ambient', created_by: 'Reza', expires_at: soon },
    { id: REVOKE_ID, title: 'Will be withdrawn', body: 'Withdrawn while the sky is hidden.',
      status: 'active', category: 'event', importance: 'ambient', created_by: 'Reza' }
  ] });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(800);
  const staged = await ids();
  say('M6a both staged messages are in the field before they are taken away',
    staged.indexOf(EXPIRE_ID) >= 0 && staged.indexOf(REVOKE_ID) >= 0, staged);
  await mock('/__seed', { status: { id: REVOKE_ID, status: 'revoked' } });
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(3600);
  const duringHide = await ids();
  say('M6 (cases 9+10) expiry and revocation retire their stars while hidden',
    duringHide.indexOf(EXPIRE_ID) < 0 && duringHide.indexOf(REVOKE_ID) < 0, duringHide);

  /* ================= M7 · case 5: Music ends naturally → the field returns ================ */

  /* The queue wraps in this engine, and a one-track queue redraws itself rather than
     finishing, so a natural end has to be arranged rather than waited for: a two-second tone
     is made the only entry in the library, the player is advanced onto it through its own
     next(), and the library is emptied while that tone plays. The element then reaches its
     real `ended` with nothing left to draw, which is exactly what the last track of a real
     queue does. No seek and no faked clock — the WAV is served whole and without byte-range
     support, so a seek is not something this fixture can promise. */
  const tailUrl = tone(2, 'tail');
  await evl(`return VoidMusic.add([{ url: ${JSON.stringify(tailUrl) }, title: 'Last tone' }]);`);
  const tailId = await evl(`var S = VoidMusic._test.S;
      var tr = S.tracks.filter(function (t) { return t.url === ${JSON.stringify(tailUrl)}; })[0];
      if (!tr) return null;
      S.tracks.length = 0; S.tracks.push(tr); S.bag.length = 0;
      return tr.id;`);
  await evl('return VoidMusic.next();');
  await ctx.waitFor(`VoidMusic.getState().current === ${JSON.stringify(tailId)} &&
      VoidMusic.getState().playing === true`, 'the short tail tone is the only track', 15000);
  const emptied = await evl(`var S = VoidMusic._test.S;
      S.tracks.length = 0; S.bag.length = 0; return S.tracks.length;`);
  const stopWait = await ctx.waitFor(`(function () { var st = VoidMusic.getState();
      return st.playing === false && st.ended === true; })()`, 'the last track ended on its own', 15000);
  const t2 = Date.now();
  await veilOff('the veil lifted after the natural end');
  const fadeBack = await ctx.waitFor(`(function () { var h = document.getElementById('void-signals-layer');
      return !!h && parseFloat(getComputedStyle(h).opacity) > 0.9; })()`, 'the field faded back in', 4000);
  const sky7 = await sky();
  say('M7 (case 5) when playback ends by itself the field comes back, opaque again',
    tailId !== null && emptied === 0 && stopWait === true && fadeBack === true &&
      sky7.veiled === false && sky7.vis === 'visible' && sky7.op > 0.9 && sky7.reach === true,
    JSON.stringify(sky7) + ' tail tone ' + tailId + ', library emptied to ' + emptied +
      ' tracks, ended: ' + stopWait + ', ' + (Date.now() - t2) + 'ms after `ended` was observed');

  /* ================= M8 · nothing was rebuilt, nothing was asked, nothing was written ===== */

  const wrote1 = await writeKinds();
  say('M8a a veil cycle writes nothing and dismisses nothing',
    JSON.stringify(wrote1) === JSON.stringify(wrote0), 'writes=' + JSON.stringify(wrote1));
  const persist1 = JSON.parse(await evl(`return JSON.stringify({
      dismissals: window.VoidSignalsPublic.counts().dismissals,
      visitorHeld: window.VoidSignalsPublic.counts().visitorHeld,
      read: [${JSON.stringify(AUTO_ID)}, ${JSON.stringify(MAN_ID)}].map(function (id) {
        return window.VoidSignalsPublic.readState(id); }) });`));
  say('M8b read marks and dismissal counters are exactly what they were before playback',
    JSON.stringify(persist1) === JSON.stringify(persist0),
    'before=' + JSON.stringify(persist0) + ' after=' + JSON.stringify(persist1));
  /* The object identity is the claim: a node that was re-created would lose its tag.
     Positions are reported, not asserted — the dock grows when playback starts and the
     place() pass legitimately steers stars clear of it. */
  say('M8 the very same star nodes survived every hide and return, without reconstruction',
    await evl(`var before = JSON.parse(window.__tags || '{}'), i = 0,
        n = document.querySelectorAll('#void-signals-layer .vs-sig'),
        counted = 0, rebuilt = 0, moved = 0;
      for (; i < n.length; i++) {
        var id = n[i].getAttribute('data-signal-id');
        if (!before[id]) continue;   /* arrived after the tag: outside this claim */
        counted++;
        if (before[id][0] !== n[i].__tag) rebuilt++;
        if (before[id][1] !== n[i].style.left || before[id][2] !== n[i].style.top) moved++;
      }
      window.__m8 = JSON.stringify({ counted: counted, rebuilt: rebuilt, moved: moved });
      return counted >= 2 && rebuilt === 0;`),
    'counted/rebuilt/moved=' + await evl('return window.__m8 || "{}";'));

  /* ================= M9 · case 12: manual and automatic obey the same rule ================ */

  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === true', 'playback again', 10000);
  await veilOn('hidden again');
  const both = await evl(`
    var h = document.getElementById('void-signals-layer');
    var a = h.querySelector('[data-signal-id="${AUTO_ID}"]');
    var m = h.querySelector('[data-signal-id="${MAN_ID}"]');
    function reach(el) { if (!el) return 'absent';
      var b = el.getBoundingClientRect(), t = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return !!(t && (t === el || el.contains(t))); }
    return JSON.stringify({ auto: !!a, manual: !!m, autoReach: reach(a), manualReach: reach(m),
      vis: getComputedStyle(h).visibility });`);
  say('M9 (case 12) one rule covers an automatic arrival and an operator message alike',
    JSON.parse(both).auto && JSON.parse(both).manual &&
      JSON.parse(both).autoReach === false && JSON.parse(both).manualReach === false &&
      JSON.parse(both).vis === 'hidden', both);

  /* ================= M10 · case 11: an independently dismissed message stays dismissed ==== */

  await evl('return window.VoidSignalsPublic.close();');
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === false', 'paused for the click', 10000);
  await veilOff('visible for the click');
  await ctx.clickSelector(`#void-signals-layer [data-signal-id="${AUTO_ID}"]`);
  await ctx.waitFor(`!!document.querySelector('dialog.vs-reveal')`, 'the message opened', 8000);
  await evl('return window.VoidSignalsPublic.close();');
  const dismissed = await ids();
  say('M10a clicking an automatic arrival dismissed it on its own, before any veil',
    dismissed.indexOf(AUTO_ID) < 0, dismissed + ' writes=' + JSON.stringify(await writeKinds()));
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === true', 'playback for the dismissal check', 10000);
  await veilOn('hidden with the dismissal in place');
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === false', 'paused again', 10000);
  await veilOff('back after the dismissal check');
  const afterDismissCycle = await ids();
  const readsAfterDismiss = await signalCount();
  await evl('return window.VoidSignalsPublic.refresh();');
  await ctx.sleep(900);
  say('M10 (case 11) a message the visitor closed on their own is not brought back',
    afterDismissCycle.indexOf(AUTO_ID) < 0 && (await ids()).indexOf(AUTO_ID) < 0,
    afterDismissCycle + ' | still absent after a refresh (' +
      (await signalCount()) + ' signal reads vs ' + readsAfterDismiss + ' before)');

  /* ================= M11 · case 7 and 8: Podcast playback is not Music ==================== */

  /* M7 drew the queue empty, and Music reclaims the session by starting a track, so put two
     back: two, because next() has to land on a different one than the current. */
  const refilled = await startMusic([{ sec: 12, n: 11 }, { sec: 12, n: 12 }]);
  await ctx.waitFor('VoidMusic.getState().playing === true && VoidMusic.sessionOwner() === "music"',
    'Music playing again before the guest arrives', 15000);
  await veilOn('hidden by Music before the guest arrives');
  const podcast = await evl(`
    var g = new Audio(${JSON.stringify(tone(10, 'p'))});
    g.loop = true; window.__guest = g;
    return g.play().then(function () { return 'played'; }, function (e) { return 'blocked:' + e.name; });`);
  await ctx.sleep(400);
  const guestRunning = podcast === 'played' && await evl(`
    return !!window.__guest && window.__guest.paused === false && window.__guest.currentTime > 0;`);
  await evl('return VoidMusic.hostGuest(window.__guest, { title: "Episode One", artist: "A Void show" });');
  await ctx.waitFor('VoidMusic.sessionOwner() === "guest"', 'the guest claimed the session', 6000);
  await veilOff('the veil lifted when the guest took over');
  const podcastSky = await sky(), podcastPlayer = await player();
  say('M11a a real podcast guest holds the session with its own audio running',
    guestRunning && podcastPlayer.owner === 'guest' && podcastPlayer.playing === false,
    JSON.stringify({ podcast, guest: podcastPlayer }) + ' music had restarted with ' + refilled);
  say('M11 (cases 7+8) Podcast playback alone leaves the notifications visible',
    podcastSky.veiled === false && podcastSky.vis === 'visible' && podcastSky.reach === true,
    JSON.stringify(podcastSky));

  /* Music takes the session back mid-podcast: the veil must follow playback, not a label. */
  const musicBefore = await evl('return VoidMusic.getState().current;');
  await evl('return VoidMusic.next();');
  await ctx.waitFor('VoidMusic.getState().playing === true && VoidMusic.sessionOwner() === "music"',
    'Music reclaimed the session', 12000);
  await veilOn('hidden by Music again');
  const backToMusic = await sky(), musicAfter = await evl('return VoidMusic.getState().current;');
  say('M11c handing the session back to Music hides the field again, only because of Music',
    backToMusic.veiled === true && backToMusic.vis === 'hidden' && musicAfter !== musicBefore,
    JSON.stringify(backToMusic) + ' track ' + musicBefore + ' -> ' + musicAfter);
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === false', 'paused after the guest test', 10000);
  await evl(`if (window.__guest) { window.__guest.pause(); window.__guest.src = ''; }
    return true;`);
  await veilOff('visible after the guest test');

  /* ================= M12 · reduced motion: the rule still holds, without a fade =========== */

  await ctx.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await ctx.sleep(900);
  /* The declared stillness is read off the stylesheet, not off getComputedStyle: Chrome
     answers `transition-duration` with the time a running fade has left, and a tab that
     produces no frames can hold one open indefinitely. A rule inside the reduced-motion
     block that matches the layer and says `transition: none` is the fact; the computed
     number would only be evidence about the compositor. */
  const rmDecl = JSON.parse(await evl(`var h = document.getElementById('void-signals-layer'), out = [];
      [].slice.call(document.styleSheets).forEach(function (sheet) {
        var rules; try { rules = sheet.cssRules; } catch (e) { return; }
        [].slice.call(rules || []).forEach(function (rule) {
          if (rule.type !== 4 || !/prefers-reduced-motion/.test(rule.media.mediaText)) return;
          [].slice.call(rule.cssRules).forEach(function (inner) {
            if (!inner.selectorText || !/transition:\\s*none/.test(inner.style.cssText)) return;
            [].slice.call(inner.selectorText.split(',')).forEach(function (sel) {
              sel = sel.trim();
              if (sel.indexOf('.vs-layer') === 0 && h.matches(sel)) out.push(sel + ' {' + inner.style.cssText + '}');
            });
          });
        });
      });
      return JSON.stringify({ matches: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        layer: h.matches('.vs-layer'), rules: out });`));
  say('M12a reduced motion is what this page is told, and the layer declares no fade under it',
    rmDecl.matches === true && rmDecl.layer === true && rmDecl.rules.length > 0, JSON.stringify(rmDecl));
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === true', 'playback under reduced motion', 12000);
  await veilOn('hidden under reduced motion');
  const rmSky = await sky();
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === false', 'paused under reduced motion', 12000);
  await veilOff('visible again under reduced motion');
  const rmBack = await sky();
  say('M12b prefers-reduced-motion still hides the sky and still brings it back',
    rmSky.veiled === true && rmSky.vis === 'hidden' && rmSky.reach === false &&
      rmBack.veiled === false && rmBack.vis === 'visible' && rmBack.reach === true,
    JSON.stringify({ hidden: rmSky, shown: rmBack }));
  await ctx.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  /* ================= M13 · the boundary: a dialog the visitor opened stays open ============ */

  await evl(`return window.VoidSignalsPublic.open(${JSON.stringify(MAN_ID)});`);
  await ctx.waitFor(`!!document.querySelector('dialog.vs-reveal')`, 'a message opened on purpose', 8000);
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === true', 'playback with a message open', 12000);
  await veilOn('the field hid while a message was open');
  const midRead = JSON.parse(await evl(`
    var d = document.querySelector('dialog.vs-reveal');
    var h = document.getElementById('void-signals-layer');
    return JSON.stringify({ open: !!(d && d.open), dialogVis: d ? getComputedStyle(d).visibility : 'none',
      skyVeiled: h.classList.contains('vs-layer--veiled'),
      skyVis: getComputedStyle(h).visibility, revealed: window.VoidSignalsPublic.counts().revealed });`));
  say('M13 (documented boundary) a message opened before playback is not snatched away mid-read',
    midRead.open && midRead.dialogVis === 'visible' && midRead.skyVeiled === true &&
      midRead.skyVis === 'hidden' && midRead.revealed === MAN_ID, JSON.stringify(midRead));
  await evl('return window.VoidSignalsPublic.close();');
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === false', 'playback stopped', 10000);
  await veilOff('the field is back for the last checks');

  /* ============ M13b · a sky that mounts while Music is already running ================== */

  /* start() is also reached without a page load: a skip on a TV, a restart after an error.
     Then the play edge happened before this layer was listening, and the single sync start()
     does has to put the veil up. The field is taken down and started again over a running
     track, and read the moment the new host exists — before any event could have arrived. */
  await startMusic([{ sec: 12, n: 31 }]);
  await veilOn('the old field was hidden');
  await evl('return window.VoidSignalsPublic.stop();');
  const gone = await evl(`return !document.getElementById('void-signals-layer');`);
  await evl(`window.VoidSignalsPublic.start({ force: true }); return true;`);
  await ctx.waitFor(`!!document.getElementById('void-signals-layer')`, 'the sky remounted', 12000);
  const sky13b = await sky();
  /* A remounted layer draws its stars from its own feed read, so the first frame is bare.
     The veil is what must be on at that frame; the hit test needs a star to aim at. */
  await ctx.waitFor(`document.querySelectorAll('#void-signals-layer .vs-sig').length > 0`,
    'the remounted sky painted its stars', 12000);
  const reach13b = (await sky()).reach;
  await evl('return VoidMusic.toggle();');
  await ctx.waitFor('VoidMusic.getState().playing === false', 'playback paused after the remount', 10000);
  await veilOff('the remounted field came back');
  const back13b = await sky();
  say('M13b a sky that mounts over running Music is veiled from its first frame',
    gone === true && sky13b.veiled === true && sky13b.vis === 'hidden' &&
      reach13b === false && back13b.veiled === false && back13b.vis === 'visible' &&
      back13b.reach === true,
    JSON.stringify({ hostRemoved: gone, mounted: sky13b, reach: reach13b, afterPause: back13b }));

  /* ================= M14 · the whole visit asked and wrote exactly what it should ========= */

  /* One identity is issued by the boot itself, one dismissal is the click in M10. Nothing
     else was ever asked for, and no export or import happened on the way. */
  const finalWrites = await writeKinds();
  say('M14 the writes of this whole visit are the boot identity and the one dismissal',
    finalWrites.filter((w) => w === 'dismiss').length === 1 &&
      finalWrites.filter((w) => w === 'issue').length === 1 &&
      finalWrites.filter((w) => w !== 'dismiss' && w !== 'issue').length === 0,
    JSON.stringify(finalWrites));
  say('M14b no star disappeared from the field for good: the survivors are the seeded set',
    await evl(`var ids = [].slice.call(document.querySelectorAll('#void-signals-layer .vs-sig'))
        .map(function (b) { return b.getAttribute('data-signal-id'); });
      return ids.indexOf(${JSON.stringify(MAN_ID)}) >= 0 &&
             ids.indexOf(${JSON.stringify(AUTO_ID)}) < 0 &&
             ids.indexOf(${JSON.stringify(EXPIRE_ID)}) < 0 &&
             ids.indexOf(${JSON.stringify(REVOKE_ID)}) < 0;`),
    await ids());
  say('M14c no exceptions and no console errors across the whole suite',
    ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    'ex=' + ctx.exceptions.length + ' ce=' + ctx.consoleErrors.length + ' ' +
      String(ctx.consoleErrors[0] || '').slice(0, 120));

  await ctx.shot('music-autohide-final');
};
