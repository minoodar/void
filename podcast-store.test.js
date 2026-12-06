/* podcast-store — Node tests: empty/corrupt storage, subscriptions, progress,
   queue, purity of helpers, listener isolation, throwing storage adapters. */
'use strict';
const assert = require('assert');
const store = require('./podcast-store.js');
const sample = require('./podcast-sample-data.js');

let checks = 0;
function ok(cond, msg) { assert.ok(cond, msg); checks++; }
function eq(a, b, msg) { assert.deepStrictEqual(a, b, msg); checks++; }

function memStorage(seed) {
  const map = new Map(seed ? Object.entries(seed) : []);
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    dump: () => Object.fromEntries(map)
  };
}

/* siteUrl is additive and is revalidated whenever stored show data is loaded. */
{
  const feedUrl = 'https://feeds.example.com/show.xml';
  const legacy = store.parseState({ shows: { old: { id: 'old', title: 'Old', feedUrl } } });
  eq(legacy.shows.old.siteUrl, null, 'siteUrl: old show defaults to null');
  eq(legacy.shows.old.siteUrlCheckedAt, 0, 'siteUrl: old show remains eligible for one-time discovery');
  const valid = store.parseState({ shows: { good: { id: 'good', title: 'Good', feedUrl, siteUrl: ' https://show.example.com/#bio ' } } });
  eq(valid.shows.good.siteUrl, 'https://show.example.com/', 'siteUrl: trims and strips fragment');
  const marked = store.parseState({ shows: { done: { id: 'done', title: 'Done', feedUrl, siteUrlCheckedAt: 1234 } } });
  eq(marked.shows.done.siteUrlCheckedAt, 1234, 'siteUrl: checked marker persists as a numeric timestamp');
  const hostileMarker = store.parseState({ shows: { bad: { id: 'bad', feedUrl, siteUrlCheckedAt: 'later' } } });
  eq(hostileMarker.shows.bad.siteUrlCheckedAt, 0, 'siteUrl: invalid checked marker is reset');
  [
    'javascript:alert(1)', '/relative', 'https://u:p@show.example.com/', feedUrl,
    'https://feeds.example.com/canonical.xml', 'https://show.example.com/' + 'x'.repeat(510)
  ].forEach((siteUrl, i) => {
    const resolvedFeedUrl = i === 4 ? siteUrl : '';
    const state = store.parseState({ shows: { bad: { id: 'bad', title: 'Bad', feedUrl, resolvedFeedUrl, siteUrl } } });
    eq(state.shows.bad.siteUrl, null, 'siteUrl: rejects invalid stored value ' + i);
  });
}

/* Homepage discovery changes only the two homepage metadata fields. */
{
  const mem = memStorage();
  const s = store.create(mem);
  s.registerShow({
    id: 'homepage-only', title: 'Keep title', publisher: 'Keep publisher',
    feedUrl: 'https://feeds.example.com/homepage-only.xml', addedAt: 17,
    lastFetchedAt: 23, etag: 'keep-etag', lastModified: 'keep-date'
  }, [
    { id: 'ep-a', title: 'A', audioUrl: 'https://cdn.example.com/a.mp3' },
    { id: 'ep-b', title: 'B', audioUrl: 'https://cdn.example.com/b.mp3' }
  ]);
  s.subscribe('homepage-only');
  s.setProgress('ep-a', 42, 300, false);
  s.setQueue(['ep-b', 'ep-a']);
  s.saveEpisode({ id: 'ep-a', showId: 'homepage-only', title: 'A', audioUrl: 'https://cdn.example.com/a.mp3', savedAt: 31 });
  const before = JSON.parse(JSON.stringify(s.getState()));
  const savedBefore = JSON.stringify(s.getSaved());

  ok(s.setHomepageDiscovery('homepage-only', 'https://publisher.example.com/show', 99), 'homepage: update succeeds');
  const after = s.getState();
  eq(after.episodes, before.episodes, 'homepage: episode records and ordering are untouched');
  eq(after.subscriptions, before.subscriptions, 'homepage: subscription ordering is untouched');
  eq(after.progress, before.progress, 'homepage: progress is untouched');
  eq(after.queue, before.queue, 'homepage: queue is untouched');
  eq(JSON.stringify(s.getSaved()), savedBefore, 'homepage: bookmark snapshots are untouched');
  ['title', 'publisher', 'feedUrl', 'addedAt', 'lastFetchedAt', 'etag', 'lastModified'].forEach((field) => {
    eq(after.shows['homepage-only'][field], before.shows['homepage-only'][field], 'homepage: ' + field + ' is untouched');
  });
  eq(after.shows['homepage-only'].siteUrl, 'https://publisher.example.com/show', 'homepage: valid URL is stored');
  eq(after.shows['homepage-only'].siteUrlCheckedAt, 99, 'homepage: checked timestamp is stored');

  ok(s.setHomepageDiscovery('homepage-only', 'javascript:alert(1)', 100), 'homepage: successful empty discovery is recorded');
  eq(s.getShow('homepage-only').siteUrl, 'https://publisher.example.com/show', 'homepage: invalid replacement preserves valid URL');
  eq(s.getShow('homepage-only').siteUrlCheckedAt, 100, 'homepage: empty result is marked complete');
}

/* Empty storage -> defaults, nothing persisted yet. */
{
  const s = store.create(memStorage());
  eq(s.getState(), { subscriptions: [], progress: {}, queue: [], shows: {}, episodes: {}, opened: {}, rate: 1, volume: 1 }, 'empty: defaults');
  ok(!s.hasPersisted(), 'empty: nothing persisted');
  ok(s.getProgress('nf-01') === null, 'empty: no progress');
  ok(!s.isSubscribed('show-slow-orbit'), 'empty: not subscribed');
  eq(s.getQueue(), [], 'empty: empty queue');
}

/* Corrupt / hostile payloads degrade safely. */
[
  ['{oops', 'broken json'],
  ['null', 'null'],
  ['42', 'number'],
  ['"str"', 'string'],
  ['[]', 'array'],
  ['{"subscriptions":"nope","progress":7}', 'wrong types'],
  ['{"subscriptions":[1,null,"a","a",""],"progress":{"x":{"episodeId":"y"},"nf-01":{"episodeId":"nf-01","positionSec":-5,"completed":"yes","updatedAt":"x"},"nf-02":{"episodeId":"nf-02","positionSec":12.5,"completed":true,"updatedAt":99}}}', 'mixed garbage']
].forEach(([raw, name]) => {
  const st = store.parseState(raw);
  ok(Array.isArray(st.subscriptions) && st.progress && typeof st.progress === 'object', 'corrupt safe: ' + name);
});
{
  const st = store.parseState('{"subscriptions":[1,null,"a","a",""],"progress":{"x":{"episodeId":"y"},"nf-01":{"episodeId":"nf-01","positionSec":-5,"completed":"yes","updatedAt":"x"},"nf-02":{"episodeId":"nf-02","positionSec":12.5,"completed":true,"updatedAt":99}}}');
  eq(st.subscriptions, ['a'], 'sanitize: dedupe + strings only');
  ok(!st.progress.x, 'sanitize: mismatched episodeId dropped');
  eq(st.progress['nf-01'], { episodeId: 'nf-01', positionSec: 0, completed: false, updatedAt: 0 }, 'sanitize: bad fields defaulted');
  eq(st.progress['nf-02'], { episodeId: 'nf-02', positionSec: 12.5, completed: true, updatedAt: 99 }, 'sanitize: good entry kept');
}

/* Subscriptions persist and round-trip through a fresh store instance. */
{
  const mem = memStorage();
  const a = store.create(mem);
  a.subscribe('show-night-frequencies');
  a.subscribe('show-night-frequencies');
  a.subscribe('show-slow-orbit');
  eq(a.getState().subscriptions, ['show-night-frequencies', 'show-slow-orbit'], 'subscribe: dedupe, order kept');
  ok(a.hasPersisted(), 'subscribe: persisted');
  const b = store.create(mem);
  eq(b.getState().subscriptions, a.getState().subscriptions, 'round-trip: subscriptions restored');
  b.unsubscribe('show-night-frequencies');
  b.unsubscribe('show-night-frequencies');
  eq(b.getState().subscriptions, ['show-slow-orbit'], 'unsubscribe: idempotent');
  eq(store.create(mem).getState().subscriptions, ['show-slow-orbit'], 'round-trip: unsubscribe persisted');
}

/* Progress: clamping, completion, updatedAt, persistence, round-trip. */
{
  const mem = memStorage();
  const s = store.create(mem);
  const p = s.setProgress('nf-03', 1500, 3120);
  ok(p.positionSec === 1500 && !p.completed && p.updatedAt > 0, 'progress: mid-listen');
  ok(Math.abs(store.listenedFraction(p, 3120) - 1500 / 3120) < 1e-9, 'fraction: mid');
  const done = s.setProgress('nf-03', 99999, 3120);
  ok(done.positionSec === 3120 && done.completed, 'progress: clamped + completed');
  ok(store.listenedFraction(done, 3120) === 1, 'fraction: full');
  const neg = s.setProgress('nf-02', -40, 1980);
  ok(neg.positionSec === 0 && !neg.completed, 'progress: negative clamped to 0');
  ok(!store.isUnlistened(neg), 'started: a zero-position entry still counts as started');
  ok(store.isUnlistened(null), 'unlistened: no entry');
  ok(!store.isUnlistened(done), 'listened: completed entry');
  const restored = store.create(mem).getProgress('nf-03');
  ok(restored && restored.completed && restored.positionSec === 3120, 'round-trip: progress restored');
}

/* Completion rule: >=95% or the ended flag; just below 95% stays incomplete. */
{
  const s = store.create(memStorage());
  const below = s.setProgress('ep-a', 949, 1000);
  ok(!below.completed, 'completion: 94.9% not completed');
  const at = s.setProgress('ep-a', 950, 1000);
  ok(at.completed, 'completion: exactly 95% completed');
  const endedEarly = s.setProgress('ep-b', 120, 1000, true);
  ok(endedEarly.completed && endedEarly.positionSec === 120, 'completion: ended flag forces completed, keeps position');
  const zeroDur = s.setProgress('ep-c', 50, 0);
  ok(!zeroDur.completed, 'completion: unknown duration never auto-completes');
  ok(store.withProgress(store.defaultState(), 'ep-d', 10, 100, 5, false).progress['ep-d'].completed === false, 'completion: explicit false flag');
}

/* Queue: ids only, dedupe, order kept, persisted, corrupt-safe, pure. */
{
  const mem = memStorage();
  const s = store.create(mem);
  s.setQueue(['nf-04', 'nf-03', 'nf-04', '', 7, 'nf-02']);
  eq(s.getQueue(), ['nf-04', 'nf-03', 'nf-02'], 'queue: sanitize + dedupe + order');
  eq(store.create(mem).getQueue(), ['nf-04', 'nf-03', 'nf-02'], 'queue: round-trip');
  s.setQueue([]);
  eq(store.create(mem).getQueue(), [], 'queue: cleared persists');
  eq(store.parseState('{"queue":"nope"}').queue, [], 'queue: wrong type -> []');
  eq(store.parseState('{"queue":["a","a",null,"b"]}').queue, ['a', 'b'], 'queue: corrupt entries dropped');
  const base = store.defaultState();
  const q = store.withQueue(base, ['x', 'y']);
  eq(base.queue, [], 'queue: pure mutator');
  q.queue.push('z');
  eq(store.withQueue(q, ['x']).queue, ['x'], 'queue: copy isolated from later edits');
  const got = s.getQueue();
  got.push('intruder');
  eq(s.getQueue(), [], 'queue: getQueue returns a copy');
}

/* Pure helpers never mutate their input. */
{
  const base = store.defaultState();
  const snap = JSON.stringify(base);
  const a = store.withSubscription(base, 'show-x', true);
  const b = store.withProgress(a, 'ep-1', 10, 100, 123);
  const c = store.withSubscription(b, 'show-x', false);
  eq(JSON.stringify(base), snap, 'purity: input untouched');
  ok(a.subscriptions.length === 1 && b.progress['ep-1'].positionSec === 10 && c.subscriptions.length === 0, 'purity: chain works');
  ok(a.progress['ep-1'] === undefined, 'purity: earlier states unaffected');
  eq(store.withProgress(base, 'ep-2', NaN, 100, 5).progress['ep-2'].positionSec, 0, 'purity: NaN position -> 0');
}

/* Listeners: notified on change, removable, isolated from throws. */
{
  const s = store.create(memStorage());
  let hits = 0;
  const off = s.onChange(() => { hits++; });
  s.onChange(() => { throw new Error('bad listener'); });
  s.subscribe('show-paper-lanterns');
  s.setProgress('pl-01', 5, 1560);
  ok(hits === 2, 'listeners: notified despite throwing sibling');
  off();
  s.unsubscribe('show-paper-lanterns');
  ok(hits === 2, 'listeners: removal works');
}

/* Throwing storage adapter: never crashes, stays usable in memory. */
{
  const hostile = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('quota'); } };
  const s = store.create(hostile);
  eq(s.getState(), store.defaultState(), 'hostile: defaults');
  ok(!s.hasPersisted(), 'hostile: hasPersisted false');
  s.subscribe('show-slow-orbit');
  s.setProgress('so-01', 100, 2100);
  ok(s.isSubscribed('show-slow-orbit') && s.getProgress('so-01').positionSec === 100, 'hostile: in-memory state still works');
}

/* Sample catalogue integrity (shapes the window relies on). */
{
  ok(sample.SHOWS.length === 3, 'sample: 3 shows');
  sample.SHOWS.forEach(sh => {
    const eps = sample.episodesOf(sh.id);
    ok(eps.length >= 4 && eps.length <= 5, 'sample: 4-5 episodes for ' + sh.id);
    eps.forEach(e => {
      ok(e.showId === sh.id && typeof e.title === 'string' && e.audioUrl === '' && e.durationSec > 0 &&
        typeof e.description === 'string' && !isNaN(Date.parse(e.publishedAt)), 'sample: episode shape ' + e.id);
    });
    ok(eps[0].publishedAt >= eps[eps.length - 1].publishedAt, 'sample: newest first ' + sh.id);
  });
  const latest = sample.latest(8);
  ok(latest.length === 8 && latest[0].publishedAt >= latest[7].publishedAt, 'sample: latest sorted desc');
  ok(sample.showById('show-slow-orbit').publisher === 'Deep Field Media', 'sample: showById');
  ok(sample.showById('nope') === null, 'sample: unknown id -> null');
  const chaptered = sample.EPISODES.filter(e => Array.isArray(e.chapters) && e.chapters.length > 0);
  ok(chaptered.length === 1, 'sample: exactly one episode carries chapters');
  const ch = chaptered[0].chapters;
  ok(ch[0].startSec === 0, 'sample: chapters start at 0');
  for (let i = 1; i < ch.length; i++) {
    ok(ch[i].startSec > ch[i - 1].startSec && ch[i].startSec < chaptered[0].durationSec &&
      typeof ch[i].title === 'string' && ch[i].title.length > 0, 'sample: chapter order/bounds ' + i);
  }
}

/* ---- Stage 3A: show metadata + cached episodes ---- */
{
  const mem = memStorage();
  const s = store.create(mem);
  const show = { id: 'feed-abc', title: 'Real Show', titleFa: '', publisher: 'Pub', feedUrl: 'https://f.example.com/x.xml', artUrl: '', initials: 'RS' };
  const eps = [
    { id: 'ep-1', guid: 'g1', title: 'One', publishedAt: '2026-11-01T00:00:00.000Z', durationSec: 600, audioUrl: 'https://cdn.example.com/1.mp3', audioType: 'audio/mpeg', description: 'd'.repeat(900) },
    { id: 'ep-2', guid: 'g2', title: 'Two', publishedAt: '2026-11-02T00:00:00.000Z', durationSec: 700, audioUrl: 'https://cdn.example.com/2.mp3', audioType: 'audio/mpeg', description: 'ok' }
  ];
  s.registerShow(show, eps);
  s.subscribe('feed-abc');
  ok(s.getShow('feed-abc').title === 'Real Show', 'show: registered');
  ok(s.getEpisodes('feed-abc').length === 2, 'show: episodes cached');
  ok(s.getEpisodes('feed-abc')[0].description.length <= store.DESC_CAP, 'show: description capped at 600');
  const restored = store.create(mem);
  ok(restored.getShow('feed-abc').feedUrl === show.feedUrl, 'show: round-trip');
  ok(restored.getEpisodes('feed-abc').length === 2, 'show: episodes round-trip');
  ok(restored.isSubscribed('feed-abc'), 'show: subscription round-trip');
  const got = restored.getEpisodes('feed-abc');
  got.push({ id: 'intruder' });
  ok(restored.getEpisodes('feed-abc').length === 2, 'show: getEpisodes returns a copy');
  /* old payloads without the new fields still parse */
  const legacy = store.parseState('{"subscriptions":["show-x"],"progress":{},"queue":[]}');
  eq(legacy.shows, {}, 'legacy: shows default');
  eq(legacy.episodes, {}, 'legacy: episodes default');
  eq(legacy.opened, {}, 'legacy: opened default');
  /* hostile metadata degrades */
  const hostileMeta = store.parseState('{"shows":{"a":"nope","b":{"title":"T"}},"episodes":{"b":[null,{"id":"e","title":"E"},"x"],"c":"nope"},"opened":{"b":"soon"}}');
  ok(!hostileMeta.shows.a, 'meta: non-object show dropped');
  ok(hostileMeta.shows.b && hostileMeta.shows.b.title === 'T', 'meta: partial show sanitized');
  ok(hostileMeta.episodes.b.length === 1 && hostileMeta.episodes.b[0].id === 'e', 'meta: bad episodes dropped');
  ok(!hostileMeta.episodes.c, 'meta: non-array episodes dropped');
  ok(hostileMeta.opened.b === 0, 'meta: non-number opened -> 0');
  /* episode cap on parse */
  let many = '{"episodes":{"s":[';
  for (let i = 0; i < 150; i++) { many += (i ? ',' : '') + '{"id":"e' + i + '","title":"E"}'; }
  many += ']}}';
  ok(store.parseState(many).episodes.s.length === store.EPISODE_CAP, 'meta: episodes capped at 100 on parse');
}

/* ---- Stage 3A amendment: saved snapshots are self-contained + separate key ---- */
{
  const mem = memStorage();
  const s = store.create(mem);
  const snap = {
    id: 'ep-1', guid: 'g1', showId: 'feed-abc', title: 'One', showTitle: 'Real Show',
    showFeedUrl: 'https://f.example.com/x.xml', audioUrl: 'https://cdn.example.com/1.mp3',
    audioType: 'audio/mpeg', durationSec: 600, publishedAt: '2026-11-01T00:00:00.000Z',
    artUrl: '', description: 'desc'
  };
  s.registerShow({ id: 'feed-abc', title: 'Real Show', feedUrl: snap.showFeedUrl }, [{ id: 'ep-1', title: 'One', audioUrl: snap.audioUrl, durationSec: 600 }]);
  s.subscribe('feed-abc');
  s.setProgress('ep-1', 120, 600);
  s.setQueue(['ep-1']);
  s.saveEpisode(snap);
  ok(s.isSaved('ep-1'), 'saved: isSaved');
  ok(mem.dump()[store.SAVED_KEY], 'saved: persisted under separate key');
  ok(!mem.dump()[store.KEY].includes('"saved"'), 'saved: not inside the main key');
  const restored = store.create(mem);
  ok(restored.isSaved('ep-1'), 'saved: round-trip');
  ok(restored.getSaved()[0].audioUrl === snap.audioUrl, 'saved: snapshot self-contained');
  /* unsubscribe must NEVER delete saved episodes or their progress */
  restored.unsubscribe('feed-abc');
  ok(!restored.isSubscribed('feed-abc'), 'unsub: subscription gone');
  ok(!restored.getShow('feed-abc'), 'unsub: show meta gone');
  ok(restored.getEpisodes('feed-abc').length === 0, 'unsub: cached episodes gone');
  eq(restored.getQueue(), [], 'unsub: queue ids of the show removed');
  ok(restored.isSaved('ep-1'), 'unsub: saved snapshot kept');
  ok(restored.getProgress('ep-1').positionSec === 120, 'unsub: progress kept');
  ok(store.create(mem).isSaved('ep-1'), 'unsub: saved kept on disk');
  /* dedupe by id replaces; removal is explicit only */
  const s2 = store.create(mem);
  s2.saveEpisode(Object.assign({}, snap, { title: 'Renamed' }));
  ok(s2.getSaved().length === 1 && s2.getSaved()[0].title === 'Renamed', 'saved: same id replaces');
  s2.removeSaved('ep-1');
  ok(!s2.isSaved('ep-1') && !store.create(mem).isSaved('ep-1'), 'saved: explicit removal persists');
  /* corrupt saved payloads degrade */
  eq(store.parseSaved('{oops').saved, [], 'saved: corrupt -> empty');
  eq(store.parseSaved('[null,{"id":"x"},{"id":"y","audioUrl":"https://a.example.com/x.mp3"}]').saved.length, 1, 'saved: entries without audio dropped');
  eq(store.parseSaved('{"saved":[{"id":"a","audioUrl":"https://a.example.com/a.mp3"},{"id":"a","audioUrl":"https://a.example.com/a.mp3"}]}').saved.length, 1, 'saved: duplicate ids collapse');
}

/* ---- Stage 3A: progress hygiene (cap 500, 90-day prune, saved/in-progress kept) ---- */
{
  const now = 1000000000000;
  const day = 86400000;
  const progress = {
    oldSaved: { episodeId: 'oldSaved', positionSec: 10, completed: true, updatedAt: now - 200 * day },
    oldActive: { episodeId: 'oldActive', positionSec: 10, completed: false, updatedAt: now - 200 * day },
    oldDone: { episodeId: 'oldDone', positionSec: 10, completed: true, updatedAt: now - 200 * day },
    fresh: { episodeId: 'fresh', positionSec: 0, completed: false, updatedAt: now - day }
  };
  const pruned = store.pruneProgress(progress, ['oldSaved'], now);
  ok(pruned.oldSaved, 'prune: saved kept despite age');
  ok(pruned.oldActive, 'prune: in-progress kept despite age');
  ok(!pruned.oldDone, 'prune: old completed dropped');
  ok(pruned.fresh, 'prune: fresh kept');
  ok(progress.oldDone, 'prune: pure');
  const big = {};
  for (let i = 0; i < 600; i++) { big['e' + i] = { episodeId: 'e' + i, positionSec: 1, completed: false, updatedAt: now - i * 1000 }; }
  const capped = store.pruneProgress(big, [], now);
  ok(Object.keys(capped).length === store.PROGRESS_CAP, 'prune: capped at 500');
  ok(capped.e0 && capped.e499 && !capped.e500, 'prune: newest kept');
  /* setProgress applies the prune live */
  const s = store.create(memStorage());
  const old = store.withProgress(store.defaultState(), 'ancient', 5, 100, now - 200 * day, true);
  ok(!s.getProgress('ancient'), 'prune: absent before');
  const mem2 = memStorage({ [store.KEY]: JSON.stringify(old) });
  const s2 = store.create(mem2);
  ok(!s2.getProgress('ancient'), 'prune: old completed dropped on load');
}

/* ---- Stage 3A: opened markers + fetch meta ---- */
{
  const s = store.create(memStorage());
  s.registerShow({ id: 'feed-x', title: 'X', feedUrl: 'https://x.example.com/f' }, []);
  s.markOpened('feed-x');
  ok(s.getState().opened['feed-x'] > 0, 'opened: timestamp written');
  s.setFetchMeta('feed-x', { lastFetchedAt: 123, etag: '"e"', lastModified: 'lm' });
  const sh = s.getShow('feed-x');
  ok(sh.lastFetchedAt === 123 && sh.etag === '"e"' && sh.lastModified === 'lm', 'fetchMeta: stored');
  s.setFetchMeta('missing', { lastFetchedAt: 1 });
  ok(!s.getShow('missing'), 'fetchMeta: unknown show ignored');
}

/* ---- Stage 3A: quota fallbacks — cached lists first, saved never dropped ---- */
{
  const disk = new Map();
  const quotaStorage = {
    getItem: k => (disk.has(k) ? disk.get(k) : null),
    setItem: (k, v) => {
      if (k === store.KEY && String(v).length > 2000) { const e = new Error('quota exceeded'); e.name = 'QuotaExceededError'; throw e; }
      disk.set(k, String(v));
    }
  };
  const s = store.create(quotaStorage);
  s.saveEpisode({ id: 'ep-q', audioUrl: 'https://a.example.com/q.mp3', title: 'Q' });
  const bigEps = [];
  for (let i = 0; i < 40; i++) { bigEps.push({ id: 'e' + i, title: 'T'.repeat(50), audioUrl: 'https://a.example.com/' + i + '.mp3', description: 'd'.repeat(600) }); }
  s.registerShow({ id: 'feed-q', title: 'Q', feedUrl: 'https://q.example.com/f' }, bigEps);
  s.subscribe('feed-q');
  ok(s.isSubscribed('feed-q'), 'quota: subscription survives in memory');
  ok(s.isSaved('ep-q'), 'quota: saved survives');
  ok(disk.has(store.SAVED_KEY), 'quota: saved key persisted');
  ok(!disk.get(store.KEY).includes('"episodes":{"feed-q":[{"id"'), 'quota: cached lists dropped from persisted main key');
  /* saved-key quota: existing saved bytes on disk stay intact */
  const disk2 = new Map([[store.SAVED_KEY, '{"saved":[{"id":"old","audioUrl":"https://a.example.com/old.mp3"}]}']]);
  const savedQuota = {
    getItem: k => (disk2.has(k) ? disk2.get(k) : null),
    setItem: (k, v) => { if (k === store.SAVED_KEY) { const e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e; } disk2.set(k, String(v)); }
  };
  const s2 = store.create(savedQuota);
  s2.saveEpisode({ id: 'new', audioUrl: 'https://a.example.com/new.mp3' });
  ok(s2.isSaved('old') && s2.isSaved('new'), 'quota: saved kept in memory');
  ok(disk2.get(store.SAVED_KEY).includes('"old"') && !disk2.get(store.SAVED_KEY).includes('"new"'), 'quota: existing saved bytes untouched');
}

/* ---- Stage 3A: exportPayload — one versioned JSON (future Void Key) ---- */
{
  const mem = memStorage();
  const s = store.create(mem);
  s.registerShow({ id: 'feed-z', title: 'Z', feedUrl: 'https://z.example.com/f' }, [{ id: 'ep-z', title: 'Z1', audioUrl: 'https://a.example.com/z.mp3', durationSec: 100 }]);
  s.subscribe('feed-z');
  s.setProgress('ep-z', 30, 100);
  s.saveEpisode({ id: 'ep-z', audioUrl: 'https://a.example.com/z.mp3', title: 'Z1', showTitle: 'Z', showFeedUrl: 'https://z.example.com/f' });
  s.setQueue(['ep-z']);
  const payload = s.exportPayload();
  ok(payload.schemaVersion === 1, 'export: schemaVersion 1');
  ok(typeof payload.exportedAt === 'string' && !isNaN(Date.parse(payload.exportedAt)), 'export: exportedAt ISO');
  eq(payload.subscriptions, ['feed-z'], 'export: subscriptions');
  ok(payload.saved.length === 1 && payload.progress['ep-z'].positionSec === 30, 'export: saved + progress');
  const back = store.parseState(JSON.stringify(payload));
  eq(back.subscriptions, ['feed-z'], 'export: main state round-trips');
  ok(back.progress['ep-z'].positionSec === 30, 'export: progress round-trips');
  eq(store.parseSaved(JSON.stringify(payload.saved)).saved.length, 1, 'export: saved round-trips');
  const copy = s.exportPayload();
  copy.subscriptions.push('intruder');
  eq(s.getState().subscriptions, ['feed-z'], 'export: payload is a copy');
}

/* ---- Stage 3A: purity of the new mutators ---- */
{
  const base = store.defaultState();
  const snap = JSON.stringify(base);
  const a = store.withShow(base, { id: 's1', title: 'S' });
  const b = store.withEpisodes(a, 's1', [{ id: 'e1', title: 'E', audioUrl: 'https://a.example.com/e.mp3' }]);
  const c = store.withOpened(b, 's1', 5);
  const d = store.withFetchMeta(c, 's1', { lastFetchedAt: 9 });
  const e = store.withoutShow(d, 's1');
  eq(JSON.stringify(base), snap, 'purity: base untouched');
  ok(a.shows.s1 && b.episodes.s1.length === 1 && c.opened.s1 === 5 && d.shows.s1.lastFetchedAt === 9, 'purity: chain builds');
  ok(!e.shows.s1 && !e.episodes.s1 && !e.opened.s1, 'purity: withoutShow clears');
  ok(d.episodes.s1.length === 1, 'purity: earlier state unaffected');
  const sv = { saved: [] };
  const svSnap = JSON.stringify(sv);
  const s1 = store.withSaved(sv, { id: 'x', audioUrl: 'https://a.example.com/x.mp3' });
  const s2 = store.withoutSaved(s1, 'x');
  eq(JSON.stringify(sv), svSnap, 'purity: saved base untouched');
  ok(s1.saved.length === 1 && s2.saved.length === 0, 'purity: saved chain');
  ok(store.withSaved(sv, { id: 'no-audio' }).saved.length === 0, 'purity: invalid snapshot ignored');
}

/* ---- Phase 2B §B: schema versioning, migration, rate, resolvedFeedUrl ---- */
{
  ok(store.SCHEMA_VERSION === 2, '2B: current schema version is 2');

  const v1 = {
    subscriptions: ['feed-aaa'],
    progress: { 'ep-1': { episodeId: 'ep-1', positionSec: 42, completed: false, updatedAt: 1000 } },
    queue: ['ep-1'],
    shows: { 'feed-aaa': { id: 'feed-aaa', title: 'V1 Show', feedUrl: 'https://v1.example.com/f.xml', addedAt: 5 } },
    episodes: { 'feed-aaa': [{ id: 'ep-1', showId: 'feed-aaa', title: 'Ep', guid: 'g1', audioUrl: 'https://cdn.example.com/a.mp3' }] },
    opened: { 'feed-aaa': 99 }
  };

  const m = store.migratePayload(JSON.parse(JSON.stringify(v1)));
  ok(m.from === 1 && m.to === 2 && m.changed === true, '2B: v1 payload migrates 1->2');
  eq(m.state.rate, 1, '2B: migration gives rate a default');

  const s2 = store.parseState(m.state);
  ok(s2.shows['feed-aaa'].resolvedFeedUrl === '', '2B: sanitize keeps resolvedFeedUrl field present');
  eq(s2.rate, 1, '2B: parsed migrated state carries rate');
  eq(s2.subscriptions, ['feed-aaa'], '2B: migration preserves subscriptions');
  eq(s2.progress['ep-1'].positionSec, 42, '2B: migration preserves progress');
  eq(s2.queue, ['ep-1'], '2B: migration preserves queue');
  eq(s2.opened['feed-aaa'], 99, '2B: migration preserves opened');
  eq(s2.shows['feed-aaa'].title, 'V1 Show', '2B: migration preserves show metadata');
  eq(s2.episodes['feed-aaa'].length, 1, '2B: migration preserves cached episodes');

  const again = store.migratePayload(m.state);
  ok(again.changed === false && again.from === 2, '2B: migration is idempotent on v2 payload');

  const future = store.migratePayload({ v: 9, subscriptions: ['feed-zzz'], shows: {}, episodes: {}, opened: {}, progress: {}, queue: [] });
  ok(future.future === true && future.state.subscriptions[0] === 'feed-zzz', '2B: future payload passes through untouched');

  ok(store.parseState('not json').rate === 1, '2B: corrupt payload degrades with rate default');
  ok(store.parseState({ v: 'x', rate: 1.5 }).rate === 1.5, '2B: parseState accepts objects (migration path)');

  // round trip through a real adapter: v1 payload stored raw -> create() migrates -> persisted payload is v2
  const st = memStorage({ 'void.podcast.v1': JSON.stringify(v1) });
  const s = store.create(st);
  ok(s.getShow('feed-aaa').title === 'V1 Show', '2B: create migrates a stored v1 payload');
  s.setRate(1.5);
  const persisted = JSON.parse(st.dump()['void.podcast.v1']);
  ok(persisted.v === 2, '2B: persisted payload is marked v2');
  eq(persisted.rate, 1.5, '2B: rate persists');
  ok(s.getRate() === 1.5, '2B: getRate returns persisted value');

  const sFresh = store.create(memStorage());
  ok(sFresh.getRate() === 1, '2B: fresh install starts at rate 1');
  sFresh.setRate(9);
  ok(sFresh.getRate() === 4, '2B: rate clamps to the sane range');
  sFresh.setRate(0);
  ok(sFresh.getRate() === 0.25, '2B: rate clamps low');
  sFresh.setRate('x');
  ok(sFresh.getRate() === 1, '2B: garbage rate falls back to 1');

  const sNoStore = store.create(null);
  ok(sNoStore.setRate(2) === 2, '2B: rate works without persistent storage');

  /* Phase 2B.4: volume is the Podcast Audio Element's own level. It is additive
     on a v2 payload (no migration step, no version bump) and clamped, not
     snapped, because it is continuous. */
  {
    const vSt = memStorage();
    const vs = store.create(vSt);
    ok(vs.getVolume() === 1, '2B.4: fresh install starts at volume 1');
    ok(vs.setVolume(0.4) === 0.4, '2B.4: setVolume returns the stored value');
    const vp = JSON.parse(vSt.dump()['void.podcast.v1']);
    ok(vp.v === 2 && vp.volume === 0.4, '2B.4: volume persists inside the v2 payload');
    ok(store.create(vSt).getVolume() === 0.4, '2B.4: volume round-trips through storage');
    ok(vs.setVolume(-3) === 0, '2B.4: volume clamps low');
    ok(vs.setVolume(2.5) === 1, '2B.4: volume clamps high');
    ok(vs.setVolume('loud') === 1, '2B.4: garbage volume falls back to the default');
    ok(vs.setVolume(NaN) === 1, '2B.4: NaN volume falls back to the default');
    ok(vs.setVolume(null) === 1, '2B.4: null volume falls back to the default');
    ok(store.parseState({ v: 2 }).volume === 1, '2B.4: payload without volume degrades to default');
    ok(store.parseState({ v: 2, volume: 0.25 }).volume === 0.25, '2B.4: parseState accepts volume');
    ok(store.parseVolume(0.75) === 0.75 && store.parseVolume(9) === 1, '2B.4: parseVolume clamps');
    ok(store.withVolume(store.defaultState(), 0.5).volume === 0.5, '2B.4: withVolume transforms');
    eq(store.withVolume(store.defaultState(), 0.5).subscriptions, [], '2B.4: withVolume touches nothing else');
    eq(store.withVolume(store.defaultState(), 0.5).rate, 1, '2B.4: withVolume keeps rate independent');
    ok(store.create(null).setVolume(0.3) === 0.3, '2B.4: volume works without persistent storage');
    const oldSt = memStorage({ 'void.podcast.v1': JSON.stringify({ v: 1, subscriptions: ['feed-a'], shows: {}, episodes: {}, opened: {}, progress: {}, queue: [] }) });
    ok(store.create(oldSt).getVolume() === 1, '2B.4: pre-volume payload keeps the default');
    ok(store.create(oldSt).getState().volume === 1, '2B.4: migrated payload carries volume');
  }

  // resolvedFeedUrl survives registerShow + persistence
  const s2b = store.create(memStorage());
  s2b.registerShow({ id: 'feed-r', title: 'R', feedUrl: 'https://r.example.com/f.xml', resolvedFeedUrl: 'https://r.example.com/canonical.xml' }, []);
  ok(s2b.getShow('feed-r').resolvedFeedUrl === 'https://r.example.com/canonical.xml', '2B: registerShow keeps resolvedFeedUrl');
  // setFetchMeta round trip (now wired by the window)
  const s3 = store.create(memStorage());
  s3.registerShow({ id: 'feed-m', title: 'M', feedUrl: 'https://m.example.com/f.xml' }, []);
  s3.setFetchMeta('feed-m', { lastFetchedAt: 1234, etag: '"e1"', lastModified: 'Tue, 04 Nov 2026' });
  ok(s3.getShow('feed-m').lastFetchedAt === 1234, '2B: setFetchMeta keeps lastFetchedAt');
  ok(s3.getShow('feed-m').etag === '"e1"', '2B: setFetchMeta keeps etag');
  ok(s3.getShow('feed-m').lastModified === 'Tue, 04 Nov 2026', '2B: setFetchMeta keeps lastModified');

  const ex = store.create(memStorage());
  ex.registerShow({ id: 'feed-x', title: 'X', feedUrl: 'https://x.example.com/f.xml', resolvedFeedUrl: 'https://x.example.com/c.xml' }, []);
  const payload = ex.exportPayload();
  ok(payload.schemaVersion === 1, '2B: export contract stays schemaVersion 1');
  eq(payload.rate, 1, '2B: export includes rate');
  eq(payload.shows['feed-x'].resolvedFeedUrl, 'https://x.example.com/c.xml', '2B: export includes resolvedFeedUrl');
}

/* ---- Phase 2B.1 §4: v1->v2 migration preserves the separate saved key ---- */
{
  const v1 = {
    subscriptions: ['feed-aaa'],
    progress: { 'ep-1': { episodeId: 'ep-1', positionSec: 42, completed: false, updatedAt: 1000 } },
    queue: ['ep-1'],
    shows: { 'feed-aaa': { id: 'feed-aaa', title: 'V1 Show', feedUrl: 'https://v1.example.com/f.xml', addedAt: 5 } },
    episodes: { 'feed-aaa': [{ id: 'ep-1', showId: 'feed-aaa', title: 'Ep', guid: 'g1', audioUrl: 'https://cdn.example.com/a.mp3' }] },
    opened: { 'feed-aaa': 99 }
  };
  const savedRaw = JSON.stringify([{
    id: 'ep-s', guid: 'gs', showId: 'feed-s', title: 'Saved One', showTitle: 'S Show',
    showFeedUrl: 'https://s.example.com/f.xml', audioUrl: 'https://cdn.example.com/s.mp3',
    audioType: 'audio/mpeg', durationSec: 300, publishedAt: '2026-11-01T00:00:00.000Z',
    artUrl: '', description: ''
  }]);
  const mem = memStorage({
    'void.podcast.v1': JSON.stringify(v1),
    [store.SAVED_KEY]: savedRaw
  });
  const s = store.create(mem);
  ok(s.getShow('feed-aaa').title === 'V1 Show', 'saved-migration: v1 payload migrated in memory');
  s.setRate(1.5);   // first mutation persists the migrated payload (same flow as the 2B round-trip test)
  ok(JSON.parse(mem.dump()[store.KEY]).v === 2, 'saved-migration: main payload migrated to v2');
  eq(mem.dump()[store.SAVED_KEY], savedRaw, 'saved-migration: saved key bytes untouched by the migration write');
  ok(s.isSaved('ep-s'), 'saved-migration: saved episode readable through the migrated store');
  eq(s.getSaved()[0].audioUrl, 'https://cdn.example.com/s.mp3', 'saved-migration: snapshot intact');
  ok(store.create(mem).isSaved('ep-s'), 'saved-migration: saved survives a re-open');
  ok(s.getShow('feed-aaa').title === 'V1 Show', 'saved-migration: migrated main state still intact alongside');
}

/* M4 (Phase 2B.3) — itunes:season / itunes:episode are additive store fields:
   persisted as sanitized non-negative integers, never invented, and absent keys
   in a pre-2B.3 payload still load as 0. */
{
  const mem = memStorage();
  const s = store.create(mem);
  const show = { id: 'feed-sea', title: 'Numbered', feedUrl: 'https://n.example.com/f.xml' };
  s.registerShow(show, [
    { id: 'n1', title: 'Both', seasonNum: 3, episodeNum: 12 },
    { id: 'n2', title: 'Strings', seasonNum: '7', episodeNum: '-4' },
    { id: 'n3', title: 'Fraction', seasonNum: 2.9, episodeNum: NaN },
    { id: 'n4', title: 'Negative', seasonNum: -1, episodeNum: null }
  ]);
  const eps = s.getEpisodes('feed-sea');
  eq(eps[0].seasonNum, 3, 'M4: season persisted');
  eq(eps[0].episodeNum, 12, 'M4: episode number persisted');
  eq(eps[1].seasonNum, 0, 'M4: numeric string is not a number -> 0');
  eq(eps[1].episodeNum, 0, 'M4: negative string -> 0');
  eq(eps[2].seasonNum, 2, 'M4: fractional season floored');
  eq(eps[2].episodeNum, 0, 'M4: NaN episode -> 0');
  eq(eps[3].seasonNum, 0, 'M4: negative season never stored');
  eq(eps[3].episodeNum, 0, 'M4: null episode -> 0');
  const reboot = store.create(mem);
  const back = reboot.getEpisodes('feed-sea');
  eq(back[0].seasonNum, 3, 'M4: season survives a reload');
  eq(back[0].episodeNum, 12, 'M4: episode number survives a reload');
  eq(back[1].seasonNum, 0, 'M4: sanitized values stay sanitized after reload');
  const legacy = store.parseState('{"episodes":{"old":[{"id":"o1","title":"Old","durationSec":600}]}}');
  eq(legacy.episodes.old[0].seasonNum, 0, 'M4: legacy payload -> season 0');
  eq(legacy.episodes.old[0].episodeNum, 0, 'M4: legacy payload -> episode 0');
  eq(legacy.episodes.old[0].durationSec, 600, 'M4: legacy fields untouched');
}

/* ---- identity transfer: a shelf arriving from another device ----
   The payload below is deliberately the Worker's canonical shape: sections keyed by
   id, show records with no id of their own, episode records with no showId. Those ids
   are pure functions of the feed URL and guid, so a destination recomputes them from
   the keys and both ends agree without a negotiation step. */
function transferredShelf(over) {
  return Object.assign({
    schemaVersion: 1,
    subscriptions: ['feed-a', 'feed-b'],
    shows: {
      'feed-a': { feedUrl: 'https://feeds.example.com/a.xml', title: 'Alpha', publisher: 'Press A', lastFetchedAt: 500, etag: '"a5"' },
      'feed-b': { feedUrl: 'https://feeds.example.com/b.xml', title: 'Beta', artUrl: 'https://cdn.example.com/b.jpg', lastFetchedAt: 400 }
    },
    episodes: {
      'feed-a': [{ id: 'ep-a1', guid: 'a1', title: 'A one', audioUrl: 'https://cdn.example.com/a1.mp3', durationSec: 600 }],
      'feed-b': [{ id: 'ep-b1', guid: 'b1', title: 'B one', audioUrl: 'https://cdn.example.com/b1.mp3' }]
    },
    opened: { 'feed-a': 900, 'feed-b': 100 },
    queue: ['ep-b1'],
    progress: { 'ep-a1': { episodeId: 'ep-a1', positionSec: 120, completed: false, updatedAt: 800 } },
    saved: [{ id: 'ep-a1', audioUrl: 'https://cdn.example.com/a1.mp3', title: 'A one', showTitle: 'Alpha', savedAt: 700 }],
    preferences: { rate: 1.5, volume: 0.4 }
  }, over || {});
}

{
  const mem = memStorage();
  const s = store.create(mem);
  const out = s.applyPayload(transferredShelf());
  ok(out.ok, 'transfer: an empty device accepts the shelf that arrived');
  eq(s.getState().subscriptions, ['feed-a', 'feed-b'], 'transfer: both subscriptions arrive in order');
  eq(s.getShow('feed-a').id, 'feed-a', 'transfer: ids are rebuilt from the keys, not carried in the values');
  eq(s.getEpisodes('feed-b')[0].showId, 'feed-b', 'transfer: and an episode learns its show the same way');
  eq(s.getProgress('ep-a1').positionSec, 120, 'transfer: the place the listener stopped arrives with them');
  eq(s.getQueue(), ['ep-b1'], 'transfer: an empty queue takes the incoming plan');
  eq(s.getRate(), 1.5, 'transfer: the rate a listener chose follows them to the new device');
  eq(s.getVolume(), 0.4, 'transfer: a volume nobody has set here is free to be filled');
  eq(s.getSaved().length, 1, 'transfer: saved episodes arrive');
  eq(out.added.shows, 2, 'transfer: and the summary says what it added');
  const reboot = store.create(mem);
  eq(reboot.getState().subscriptions, ['feed-a', 'feed-b'], 'transfer: the shelf survives a reload');
  eq(reboot.getSaved().length, 1, 'transfer: on both keys');
  const again = s.exportPayload();
  eq(again.subscriptions, ['feed-a', 'feed-b'], 'transfer: a restored shelf exports unchanged, so it can be passed on');
  eq(again.preferences.rate, 1.5, 'transfer: including the preferences that came with it');
}

{
  const mem = memStorage();
  const s = store.create(mem);
  s.registerShow({ id: 'feed-c', title: 'Gamma', feedUrl: 'https://feeds.example.com/c.xml', lastFetchedAt: 1000 },
    [{ id: 'ep-c1', audioUrl: 'https://cdn.example.com/c1.mp3', title: 'C one' }]);
  s.subscribe('feed-c');
  s.setVolume(0.1);
  s.saveEpisode({ id: 'ep-c1', audioUrl: 'https://cdn.example.com/c1.mp3', title: 'Gamma one' });
  const before = s.getSaved().length;
  const out = s.applyPayload(transferredShelf());
  ok(out.ok, 'transfer: a device with its own shelf still accepts the incoming one');
  eq(s.getState().subscriptions, ['feed-c', 'feed-a', 'feed-b'], 'transfer: a shelf is added to, never replaced');
  eq(s.getEpisodes('feed-c').length, 1, 'transfer: what was already here is untouched');
  eq(s.getSaved().length, before + 1, 'transfer: saved episodes union by id');
  eq(s.getVolume(), 0.1, 'transfer: a volume this room already set stays set');
  eq(s.getRate(), 1.5, 'transfer: while the rate that describes how a person listens does move');
  eq(out.added.shows, 2, 'transfer: the summary counts only what it added');
}

{
  const merged = store.mergeShelf({
    state: {
      subscriptions: ['feed-a'],
      shows: { 'feed-a': { id: 'feed-a', feedUrl: 'https://feeds.example.com/a.xml', title: 'Alpha (an older fetch)', lastFetchedAt: 100, siteUrl: 'https://example.com/a', etag: '"a2"' } },
      episodes: { 'feed-a': [{ id: 'ep-a0', audioUrl: 'https://cdn.example.com/a0.mp3', title: 'The back catalogue' }] },
      opened: { 'feed-a': 5000 }, progress: { 'ep-a1': { episodeId: 'ep-a1', positionSec: 400, completed: false, updatedAt: 2000 } },
      queue: ['ep-a0'], rate: 1, volume: 0.25
    },
    saved: []
  }, transferredShelf());
  eq(merged.state.shows['feed-a'].title, 'Alpha', 'transfer: where both devices know a show, the later fetch wins');
  eq(merged.state.shows['feed-a'].etag, '"a5"', 'transfer: record and all');
  eq(merged.state.shows['feed-a'].siteUrl, 'https://example.com/a', 'transfer: a field the newer record lacks is kept, not erased');
  eq(merged.state.episodes['feed-a'].map(e => e.id).join(','), 'ep-a0,ep-a1', 'transfer: cached episode lists union, this device first');
  eq(merged.state.opened['feed-a'], 5000, 'transfer: the most recent visit is the true one');
  eq(merged.state.progress['ep-a1'].positionSec, 400, 'transfer: a place reached more recently here is not overwritten');
  eq(merged.state.queue, ['ep-a0'], 'transfer: a queue this device is using is not replaced by the one that travelled');
  eq(merged.state.volume, 0.25, 'transfer: a set volume is a decision, not a blank');
}

{
  const disk = memStorage();
  const seeded = store.create(disk);
  seeded.registerShow({ id: 'feed-own', title: 'Mine', feedUrl: 'https://feeds.example.com/mine.xml' }, []);
  seeded.subscribe('feed-own');
  const written = Object.assign({}, disk.dump());

  const failing = {
    getItem: k => disk.getItem(k),
    setItem: (k, v) => {
      if (k === store.SAVED_KEY) { const err = new Error('full'); err.name = 'QuotaExceededError'; throw err; }
      disk.setItem(k, v);
    }
  };
  const s = store.create(failing);
  const out = s.applyPayload(transferredShelf());
  eq(out.ok, false, 'transfer: a device that cannot write says so instead of pretending');
  eq(out.error, 'quota', 'transfer: and names why, so the cloud copy is left for a retry');
  eq(disk.dump()[store.KEY], written[store.KEY], 'transfer: the half-written main key was rolled back to what it was');
  eq(s.getState().subscriptions, ['feed-own'], 'transfer: and the in-memory shelf was never changed');
}

{
  const fresh = {};
  const noRemove = {
    getItem: k => (k in fresh ? fresh[k] : null),
    setItem: (k, v) => {
      if (k === store.SAVED_KEY) { const err = new Error('full'); err.name = 'QuotaExceededError'; throw err; }
      fresh[k] = String(v);
    }
  };
  const s = store.create(noRemove);
  const out = s.applyPayload(transferredShelf());
  eq(out.ok, false, 'transfer: an adapter without removeItem is still a device that can fail');
  eq(fresh[store.KEY], '', 'transfer: and an empty string stands in for the key that was never there');
  eq(s.getState().subscriptions, [], 'transfer: nothing was claimed that is not on disk');
}

{
  const s = store.create(memStorage());
  eq(s.applyPayload({}).error, 'unsupported_payload', 'transfer: an unlabelled document is not a shelf');
  eq(s.applyPayload(null).error, 'unsupported_payload', 'transfer: not is nothing at all');
  eq(s.applyPayload({ schemaVersion: 2 }).error, 'unsupported_payload', 'transfer: nor is a format this store predates');
  eq(s.getState().subscriptions, [], 'transfer: and a refused payload changed nothing');
}

console.log('podcast-store: ' + checks + ' assertions passed');
