/* void-podcast-transfer — Node tests against a fake browser realm.
 *
 *   node tests/podcast-transfer.test.mjs
 *
 * The module is a browser file, so it runs in a vm context whose window has only what a
 * page has: two storages, a document that can be told to load or fail to load a script,
 * and a clock this file controls. Nothing here reaches a network or a Worker — the shapes
 * that leave this file are checked against the Worker's own whitelist in
 * worker/letters/test/phase-a.test.mjs, and inside a real browser by
 * tests/run-signals-public.mjs.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SRC = readFileSync(join(ROOT, 'void-podcast-transfer.js'), 'utf8');

let checks = 0;
/* Objects made inside a vm have that realm's prototypes, which is why this compares
   normalised copies rather than reaching for deepStrictEqual. */
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const out = {};
    Object.keys(v).sort().forEach((k) => { out[k] = canon(v[k]); });
    return out;
  }
  return v;
}
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; };
const eq = (a, b, msg) => {
  assert.deepEqual(canon(a), canon(b), msg + ' — got ' + JSON.stringify(canon(a)));
  checks++;
};

function memStorage(opts) {
  const o = opts || {};
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => {
      if (o.fail && o.fail(String(k), String(v))) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(String(k), String(v));
    },
    removeItem: (k) => { map.delete(String(k)); }
  };
}

function emptyShelf() {
  return { schemaVersion: 1, subscriptions: [], shows: {}, episodes: {}, opened: {}, queue: [], progress: {}, saved: [], preferences: {} };
}

function shelf(titles, extra) {
  const out = emptyShelf();
  (titles || []).forEach((title, i) => {
    const id = 'feed-' + (0x1a2b3000 + i).toString(16).slice(0, 8);
    out.subscriptions.push(id);
    out.shows[id] = {
      title, addedAt: 1700000000000 + i, lastFetchedAt: 1700000001000 + i,
      feedUrl: 'https://feeds.example.org/' + i + '/feed.xml',
      artUrl: 'https://cdn.example.org/' + i + '.jpg'
    };
    out.episodes[id] = [{
      id: 'ep-' + (0x2b3c4000 + i).toString(16).slice(0, 8), title: title + ' — episode one',
      url: 'https://cdn.example.org/' + i + '1.mp3', description: 'x'.repeat(400)
    }];
  });
  return Object.assign(out, extra || {});
}

/* A page. Options:
     store: an instance to have ready at load, null for a bundle that yields nothing,
            or {raw: obj} for a bundle older than this feature;
     lazy: do not install the bundle until a script tag is appended;
     load: 'ok' | 'fail' — what happens to an injected script tag;
     noDocument / noStorage / noSession / storage / session: the usual hostile browsers. */
function page(opts) {
  const o = opts || {};
  const seen = { scripts: [], storeCreations: 0, live: { shelf: emptyShelf() } };
  const clock = { now: 1700000000000 };
  const context = {
    setTimeout, clearTimeout, TextEncoder, console,
    Date: { now: () => clock.now },
    localStorage: o.noStorage ? undefined : memStorage(o.storage),
    sessionStorage: o.noSession ? undefined : memStorage(o.session)
  };
  const live = seen.live;
  function use(instance) {
    context.VoidPodcastStore = {
      create() {
        seen.storeCreations++;
        return instance;
      }
    };
  }
  function make() {
    if (o.store === null) return null;
    if (o.store && o.store.raw) return o.store.raw;
    /* `live` models the real store: an instance caches the shelf it read when it was made,
       so two instances can hold two different shelves and only a fresh read tells the truth. */
    if (o.live) {
      return {
        exportPayload: () => live.shelf,
        applyPayload: (p) => { live.shelf = p; return { ok: true, added: { shows: Object.keys(p.shows || {}).length } }; }
      };
    }
    return Object.assign({
      exportPayload: () => emptyShelf(),
      applyPayload: (p) => ({ ok: true, added: { shows: Object.keys(p.shows || {}).length } })
    }, o.store || {});
  }
  if (!o.lazy && o.store !== undefined) use(make());
  if (!o.noDocument) {
    context.document = {
      createElement: () => ({ async: false, onload: null, onerror: null }),
      head: {
        appendChild(tag) {
          seen.scripts.push(tag);
          if (o.load === 'ok') {
            use(make());
            if (tag.onload) tag.onload();
          } else if (o.load === 'fail' && tag.onerror) {
            tag.onerror();
          }
        }
      },
      documentElement: {},
      body: {}
    };
  }
  vm.createContext(context);
  /* The module hangs itself off `window`, so in this realm window has to be the global
     itself — the way it is in a browser — rather than a second object that quietly
     swallows the export. */
  context.window = context;
  vm.runInContext(SRC, context);
  seen.module = context.VoidPodcastTransfer;
  seen.context = context;
  seen.clock = clock;
  seen.use = use;
  seen.make = make;
  return seen;
}

/* ---------------- 1. a page with no podcast bundle and no way to get one ---------------- */
{
  const p = page({ noDocument: true });
  eq(await p.module.collect(), { ok: false, reason: 'unavailable', shows: 0 },
    'no bundle, no document: collect says unavailable instead of throwing');
  eq(await p.module.restore({ schemaVersion: 1, shows: {}, subscriptions: [] }), { ok: false, error: 'no-store' },
    'and the destination side says it kept nothing rather than pretending');
}

/* ---------------- 2. the bundle is fetched on demand, once ---------------- */
{
  const p = page({ lazy: true, load: 'ok', store: { exportPayload: () => shelf(['Signal & Noise']) } });
  eq(p.module.store(), null, 'the store really was absent before collect reached for it');
  const got = await p.module.collect();
  eq(p.scripts.length, 1, 'exactly one script tag was injected');
  ok(/^podcast-store\.js\?v=/.test(p.scripts[0].src), 'the injected file is the podcast store', p.scripts[0].src);
  ok(got.ok && got.shows === 1, 'the shelf was read as soon as the bundle arrived', JSON.stringify(got));
  const again = await p.module.collect();
  eq(p.scripts.length, 1, 'a second collect does not fetch the bundle again');
  eq(p.storeCreations, 2, 'every read asks for its own store, because an instance caches the shelf it read when it was made');
  eq(again.signature, got.signature, 'and the same shelf fingerprints the same way twice');
}

/* ---------------- 2b. a shelf written in between is seen, not cached ---------------- */
{
  const p = page({ lazy: true, load: 'ok', live: true });
  p.live.shelf = shelf(['Signal & Noise']);
  const first = await p.module.collect();
  p.live.shelf = shelf(['Signal & Noise', 'A show added after the first read']);
  const second = await p.module.collect();
  ok(first.shows === 1 && second.shows === 2 && second.signature !== first.signature,
    'a show subscribed elsewhere changes the next read, so an open ticket is superseded rather than re-shipped short',
    JSON.stringify({ first: first.shows, second: second.shows }));
  p.live.shelf = Object.assign(emptyShelf(), { preferences: { rate: 1.5, volume: 0.4 } });
  eq(await p.module.collect(), { ok: true, payload: null, reason: 'empty', shows: 0 },
    'a device that has only ever set a playback speed has nothing to send');
}

/* ---------------- 3. a bundle that will not load ---------------- */
{
  const p = page({ lazy: true, load: 'fail', store: { exportPayload: () => shelf(['Signal & Noise']) } });
  eq(await p.module.collect(), { ok: false, reason: 'unavailable', shows: 0 },
    'a failed script load leaves an ordinary identity transfer, not a broken dialog');
  eq((await p.module.restore(shelf(['A']))).error, 'no-store', 'and the payload is kept by the caller');
}

/* ---------------- 4. an empty shelf is reported, never sent ---------------- */
{
  const p = page({ store: { exportPayload: () => emptyShelf() } });
  eq(await p.module.collect(), { ok: true, payload: null, reason: 'empty', shows: 0 },
    'an empty shelf sends nothing and is not an error');
}

/* ---------------- 5. a normal shelf, and everything that rides on it ---------------- */
{
  const p = page({ store: { exportPayload: () => shelf(['Alpha', 'Beta'], {
    preferences: { rate: 1.5, volume: 0.4 },
    saved: [{ id: 'ep-33333333', title: 'Saved one', url: 'https://cdn.example.org/s.mp3', description: 'y'.repeat(400) }],
    progress: { 'ep-11111111': { t: 120, duration: 600, updatedAt: 1700000000000 } },
    opened: { 'feed-1a2b3000': 1700000009000 }
  }) } });
  const got = await p.module.collect();
  ok(got.ok && got.reason === 'sent' && !got.trimmed, 'a two-show shelf goes out whole', JSON.stringify(got));
  eq(got.shows, 2, 'both shows counted');
  ok(got.bytes < p.module.MAX_BYTES, 'and it is well under the limit: ' + got.bytes);
  eq(Object.keys(got.payload.episodes).length, 2, 'cached episode lists travel');
  eq(got.payload.saved.length, 1, 'saved episodes travel');
  eq(got.payload.preferences, { rate: 1.5, volume: 0.4 }, 'playback preferences travel');
  eq(got.payload.progress['ep-11111111'].t, 120, 'and so does where an episode was left');
  ok(/^[0-9a-f]{8}$/.test(got.signature), 'the signature is eight hex characters', got.signature);
}

/* ---------------- 6. a shelf too big for one request ---------------- */
{
  const titles = [];
  for (let i = 0; i < 120; i++) titles.push('A programme with a reasonably long name ' + i);
  const first = shelf(titles).subscriptions[0];
  const p = page({ store: { exportPayload: () => shelf(titles) } });
  const got = await p.module.collect();
  ok(got.ok && got.trimmed, 'an oversized shelf is trimmed rather than refused', JSON.stringify({ ok: got.ok, trimmed: got.trimmed }));
  ok(got.bytes <= p.module.MAX_BYTES, 'the payload fits under the client ceiling: ' + got.bytes + ' <= ' + p.module.MAX_BYTES);
  eq(got.shows, 120, 'and a shelf only a little too big keeps every show on it');
  eq(got.payload.subscriptions[0], first, 'the owner’s own order is the order it was kept in');
  const every = Object.keys(got.payload.episodes).reduce((acc, k) => acc.concat(got.payload.episodes[k]), []);
  ok(every.length > 0 && every.every((e) => e.description === undefined),
    'episode text is given up before shows are', every.length);
}
{
  const titles = [];
  for (let i = 0; i < 500; i++) titles.push('A programme with a reasonably long name ' + i);
  const p = page({ store: { exportPayload: () => shelf(titles) } });
  const got = await p.module.collect();
  ok(got.ok && got.trimmed && got.shows < 500 && got.shows > 1,
    'a shelf far too big gives up shows rather than the whole transfer', got.shows);
  eq(got.payload.subscriptions, Object.keys(got.payload.shows), 'what it kept still agrees with itself');
  ok(got.bytes <= p.module.MAX_BYTES, 'and it still fits: ' + got.bytes);
  eq(Object.keys(got.payload.episodes).length, 0, 'a shelf cut this far has no cached episodes left');
}

/* ---------------- 7. a shelf that cannot be made to fit ---------------- */
{
  const huge = emptyShelf();
  huge.subscriptions = ['feed-00000001'];
  huge.shows = { 'feed-00000001': { title: 't'.repeat(70000), feedUrl: 'https://feeds.example.org/x/feed.xml' } };
  const p = page({ store: { exportPayload: () => huge } });
  const got = await p.module.collect();
  eq({ ok: got.ok, reason: got.reason, shows: got.shows }, { ok: false, reason: 'too_large', shows: 1 },
    'one unsendable show is reported rather than truncated into nonsense');
}

/* ---------------- 8. the shape a page can actually hand over ---------------- */
{
  const p = page({ noDocument: true });
  eq(p.module.shape(null).schemaVersion, 1, 'a missing shelf still shapes into a versioned document');
  eq(Object.keys(p.module.shape([1, 2]).shows), [], 'an array is not a shelf');
  eq(p.module.shape({ shows: { a: { title: 'A' } }, rate: 2, volume: 0.5 }).preferences,
    { rate: 2, volume: 0.5 }, 'flat rate and volume are gathered into preferences');
  eq(p.module.shape({ saved: 'nope' }).saved, [], 'a saved list that is not a list is dropped');
  ok(!('exportedAt' in p.module.shape({ exportedAt: 1, shows: {} })),
    'a moment on one device is not part of a shelf, so an unchanged shelf stays unchanged');
}

/* ---------------- 9. the destination writes, or says it did not ---------------- */
{
  let received = null;
  const p = page({ store: { applyPayload: (payload) => { received = payload; return { ok: true, added: { shows: 2 } }; } } });
  const incoming = shelf(['Alpha', 'Beta']);
  const out = await p.module.restore(incoming);
  eq(out.ok, true, 'a destination with room accepts the shelf');
  eq(received.subscriptions, incoming.subscriptions, 'the store was handed what the cloud sent, unchanged');
  eq(out.added, { shows: 2 }, 'and the counts it reports are the store’s own, not this file’s');
}
{
  const p = page({ store: { applyPayload: () => ({ ok: false, error: 'quota' }) } });
  eq(await p.module.restore(shelf(['Alpha'])), { ok: false, error: 'quota' },
    'a refused write comes back as the answer rather than being swallowed');
}
{
  let calls = 0;
  const p = page({ store: { applyPayload: () => { calls++; return { ok: true }; } } });
  eq(await p.module.restore({ schemaVersion: 2, shows: {} }), { ok: false, error: 'unsupported_payload' },
    'a payload from a future build is not written');
  eq(await p.module.restore(null), { ok: false, error: 'unsupported_payload' },
    'and neither is nothing at all');
  eq(calls, 0, 'the store never saw either');
}
{
  const p = page({ store: { applyPayload: () => { throw new Error('storage exploded'); } } });
  eq(await p.module.restore(shelf(['Alpha'])), { ok: false, error: 'write_failed' },
    'a store that throws is a failed write, not a crashed page');
}

/* ---------------- 10. holding a shelf for the next load ---------------- */
{
  const p = page({ store: { exportPayload: () => emptyShelf() } });
  const payload = shelf(['Alpha']);
  ok(p.module.setPending(payload), 'the pending marker was written');
  eq(p.module.pending().subscriptions, payload.subscriptions, 'and reads back as the same shelf');
  p.clock.now += 7 * 60 * 60 * 1000;
  eq(p.module.pending(), null, 'a marker older than the transfer it belongs to is not used');
  eq(p.context.sessionStorage.map.size, 0, 'and it was taken out of storage, not just ignored');
}
{
  let key;
  const p = page({ store: { exportPayload: () => emptyShelf() }, session: { fail: (k) => k === key } });
  key = p.module.PENDING_KEY;
  eq(p.module.setPending(shelf(['Alpha'])), false, 'a storage that refuses the marker says so');
  eq(p.module.pending(), null, 'and nothing is held');
}
{
  const p = page({ store: { exportPayload: () => emptyShelf() }, noSession: true });
  eq(p.module.setPending(shelf(['Alpha'])), false, 'private mode holds nothing');
  eq(p.module.pending(), null, 'and asks for nothing');
}

/* ---------------- 11. an older cached bundle may not be used as a new one ---------------- */
{
  const p = page({ store: { raw: { subscribe: function () {} } } });
  eq(await p.module.collect(), { ok: false, reason: 'unavailable', shows: 0 },
    'a store from before this feature has no export API, so nothing is sent');
  eq(await p.module.restore(shelf(['Alpha'])), { ok: false, error: 'no-store' },
    'and the destination refuses rather than half-writing a library');
  eq(p.module.pending(), null, 'it leaves nothing behind to retry, either');
}

/* ---------------- 12. the keys and order this file depends on elsewhere ---------------- */
{
  const domains = readFileSync(join(ROOT, 'void-domains.js'), 'utf8');
  const bundled = (domains.match(/podcast-store\.js\?v=([\w.-]+)/) || [])[1];
  const mine = (SRC.match(/STORE_SRC = 'podcast-store\.js\?v=([\w.-]+)'/) || [])[1];
  eq(mine, bundled, 'the store this file injects is the same cached file the podcast window loads');

  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  const order = ['void-signals-api.js', 'void-podcast-transfer.js', 'void-signals-public.js']
    .map((f) => html.indexOf('src="' + f));
  ok(order.every((i) => i > -1), 'the api, the transfer module and the public layer are all on the page');
  ok(order[0] < order[1] && order[1] < order[2], 'the transfer module loads before the layer that calls it');
  const keys = [...html.matchAll(/(void-signals-api|void-podcast-transfer|void-signals-public|void-identity|void-domains)\.js\?v=([\w.-]+)/g)]
    .reduce((acc, m) => { acc[m[1]] = m[2]; return acc; }, {});
  for (const f of Object.keys(keys)) {
    eq(keys[f], '20261206c', f + '.js is served under a cache key that has never been used before', f);
  }
  eq(Object.keys(keys).length, 5, 'all five changed files were accounted for', JSON.stringify(keys));
}

console.log('podcast-transfer: ' + checks + ' assertions passed');
