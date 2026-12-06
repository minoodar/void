// Public Signals layer: static gates and pure-logic units.
//
// Runs in a node:vm sandbox with a stubbed fetch and a minimal document. No
// browser, no network, no production data. The behavioural half (stars on the
// page, dialog, links, read state, admin edit) lives in run-signals-public.mjs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const apiSource = readFileSync(join(root, 'void-signals-api.js'), 'utf8');
const publicSource = readFileSync(join(root, 'void-signals-public.js'), 'utf8');
const publicCss = readFileSync(join(root, 'void-signals-public.css'), 'utf8');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');
const adminSource = readFileSync(join(root, 'void-admin.js'), 'utf8');
const adminJs = readFileSync(join(root, 'void-signals-admin.js'), 'utf8');
const adminCss = readFileSync(join(root, 'void-signals-admin.css'), 'utf8');
const identitySource = readFileSync(join(root, 'void-identity.js'), 'utf8');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS  ' + name);
  } catch (e) {
    failed++;
    failures.push(name + ': ' + (e && e.message ? e.message : String(e)));
    console.log('FAIL  ' + name + '\n      ' + (e && e.message ? e.message : e));
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function equal(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error((msg || 'values differ') + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}
/* Comments are prose, not code: a gate must not trip on the word innerHTML in a
   sentence. Newlines are preserved so reported line numbers stay true. */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^\s*\/\/.*$/gm, '');
}

function match(re, msg, files) {
  for (const f of files) {
    const lines = stripComments(f.source).split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        throw new Error(msg + ' — ' + f.name + ':' + (i + 1) + '  ' + lines[i].trim().slice(0, 88));
      }
    }
  }
}

/* ---------------- sandbox ---------------- */

function makeDom() {
  const created = [];
  function node(tag) {
    const n = {
      tagName: String(tag).toUpperCase(),
      className: '',
      id: '',
      type: '',
      href: '',
      rel: '',
      target: '',
      textContent: '',
      hidden: false,
      children: [],
      style: {
        props: {},
        setProperty(k, v) { this.props[k] = v; },
        removeProperty(k) { delete this.props[k]; }
      },
      dataset: {},
      attrs: {},
      listeners: {},
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k === 'class') this.className = String(v);
      },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      removeChild(c) {
        const i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
      removeEventListener(ev, fn) {
        const l = this.listeners[ev] || [];
        const i = l.indexOf(fn);
        if (i >= 0) l.splice(i, 1);
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
      focus() {},
      contains() { return false; },
      parentNode: null
    };
    created.push(n);
    return n;
  }
  const body = node('body');
  return {
    created,
    body,
    document: {
      readyState: 'complete',
      hidden: false,
      body,
      documentElement: node('html'),
      activeElement: null,
      createElement: (t) => node(t),
      createElementNS: (ns, t) => node(t),
      createTextNode: (v) => ({ nodeType: 3, textContent: String(v) }),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      contains() { return false; }
    }
  };
}

function loadPublic(over) {
  const dom = makeDom();
  const session = new Map();
  const local = new Map();
  const history = [];
  const env = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, URL, TextEncoder,
    fetch: () => Promise.resolve({ status: 200, text: async () => '{"ok":true}' }),
    location: { search: '', href: 'https://minoodar.github.io/void/' },
    history: { replaceState: (s, t, url) => history.push(String(url)) },
    sessionStorage: {
      getItem: (k) => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, String(v)),
      removeItem: (k) => session.delete(k)
    },
    localStorage: {
      getItem: (k) => (local.has(k) ? local.get(k) : null),
      setItem: (k, v) => local.set(k, String(v)),
      removeItem: (k) => local.delete(k)
    },
    document: dom.document,
    innerWidth: 1280,
    innerHeight: 720,
    matchMedia: () => ({ matches: false })
  };
  Object.assign(env, over || {});
  env.window = env;
  env.globalThis = env;
  vm.createContext(env);
  vm.runInContext(publicSource, env);
  return { env, dom, session, local, history, P: env.VoidSignalsPublic };
}

function loadApi(base) {
  const calls = [];
  const env = {
    console, setTimeout, clearTimeout,
    fetch: (url, init) => {
      calls.push({ url: String(url), init });
      return Promise.resolve({ status: 200, text: async () => '{"ok":true,"version":7,"messages":[]}' });
    }
  };
  if (base !== undefined) env.__VOID_API_BASE__ = base;
  env.window = env;
  vm.createContext(env);
  vm.runInContext(apiSource, env);
  return { env, calls, api: env.VoidSignalsApi };
}

/* ---------------- A. the API-origin correction ---------------- */

const WORKER = 'https://void-galaxy-letters.minoodar.workers.dev';

await test('createForPage falls back to the Worker when the page sets no base', async () => {
  const { api, calls } = loadApi('');
  await api.forPage().feed(20);
  equal(calls.length, 1, 'one request');
  equal(calls[0].url, WORKER + '/signals/messages?limit=20');
});

await test('an unset __VOID_API_BASE__ also falls back', async () => {
  const { api, calls } = loadApi(undefined);
  await api.forPage().health();
  equal(calls[0].url, WORKER + '/signals/version');
});

await test('a local base still wins and its trailing slash is trimmed', async () => {
  const { api, calls } = loadApi('http://127.0.0.1:8787/');
  await api.forPage().message('abc');
  equal(calls[0].url, 'http://127.0.0.1:8787/signals/messages/abc');
});

await test('Pages never asks github.io for /signals', async () => {
  const { api, calls } = loadApi('');
  await api.forPage().state(40);
  assert(calls[0].url.indexOf('github.io') < 0, 'relative path leaked the Pages origin: ' + calls[0].url);
  equal(calls[0].url, WORKER + '/signals/state?limit=40');
});

const GOOD_TOKEN = 'bc30d9f543481df3cdde28de6a00b846'.repeat(2);

await test('the visitor client carries only its own anonymous credential', async () => {
  const { api, calls } = loadApi('');
  const c = api.forPage(() => GOOD_TOKEN);
  await c.health();
  await c.feed(10);
  await c.message('x');
  await c.profile();
  await c.state(10);
  equal(calls.length, 5);
  for (const call of calls) {
    assert(call.url.indexOf('/admin/') < 0, 'admin path reached from forPage(): ' + call.url);
    equal(call.init.headers.Authorization, 'Visitor ' + GOOD_TOKEN, 'credential scheme on ' + call.url);
    assert(!call.init.headers['X-Admin-Token'], 'admin token header sent');
    assert(!/^Bearer/i.test(String(call.init.headers.Authorization)), 'bearer credential from the page client');
    equal(call.init.credentials, 'omit', call.url);
    equal(call.init.method, 'GET', call.url);
  }
});

await test('a value that is not a token never becomes a header', async () => {
  const { api, calls } = loadApi('');
  for (const bad of ['', 'nope', GOOD_TOKEN.toUpperCase(), GOOD_TOKEN.slice(0, 63), GOOD_TOKEN + '0',
    'Bearer hunter2', 'https://example.invalid/?t=' + GOOD_TOKEN]) {
    const c = api.forPage(() => bad);
    await c.feed(10);
    const call = calls[calls.length - 1];
    assert(!call.init.headers.Authorization, 'header sent for value: ' + JSON.stringify(bad));
    const needle = encodeURIComponent(String(bad));
    assert(!needle || call.url.indexOf(needle) < 0, 'the stray value leaked into the URL: ' + call.url);
  }
  equal(calls.length, 7);
});

await test('a client with no token supplier stays exactly as anonymous as before', async () => {
  const { api, calls } = loadApi('');
  const c = api.forPage();
  await c.feed(10);
  await c.state(10);
  equal(calls.length, 2);
  for (const call of calls) {
    assert(!call.init.headers.Authorization, 'unpaid credential sent: ' + call.url);
  }
});

await test('the visitor write surface is four POSTs and one GET, all under /signals', async () => {
  const { api, calls } = loadApi('');
  const v = api.forPage(() => GOOD_TOKEN).visitor;
  await v.doc();
  await v.issue();
  await v.export();
  await v.import('bc30d9f543481df3cdde28de6a00b846');
  await v.dismiss('7295d5b6b259591901a8ae9201cc6c6b');
  equal(calls.map((call) => call.init.method + ' ' + call.url.replace('https://void-galaxy-letters.minoodar.workers.dev', '')).join('\n'), [
    'GET /signals/visitor',
    'POST /signals/visitor',
    'POST /signals/visitor/export',
    'POST /signals/visitor/import',
    'POST /signals/visitor/dismiss'
  ].join('\n'));
  for (const call of calls) {
    equal(call.init.headers.Authorization, 'Visitor ' + GOOD_TOKEN, call.url);
    assert(call.url.indexOf('/admin/') < 0, 'admin path: ' + call.url);
    assert(call.url.indexOf(GOOD_TOKEN) < 0, 'token placed in a URL: ' + call.url);
    assert(JSON.stringify(call.init.body || '').indexOf(GOOD_TOKEN) < 0, 'token placed in a body');
    equal(call.init.credentials, 'omit', call.url);
  }
  equal(calls[3].init.body, JSON.stringify({ transfer_code: 'bc30d9f543481df3cdde28de6a00b846' }), 'import body');
  equal(calls[4].init.body, JSON.stringify({ id: '7295d5b6b259591901a8ae9201cc6c6b' }), 'dismiss body');
  equal(calls[1].init.body, JSON.stringify({}), 'issue body');
});

/* ---------------- B. URL safety (pure) ---------------- */

const T = () => loadPublic().P.__test;

await test('https, http and percent-encoded queries survive intact', async () => {
  const { splitLine } = T();
  const url = 'https://minoodar.github.io/void/?follow=https%3A%2F%2Frss.com%2Fpodcasts%2Fdivan-khial%2F';
  const parts = splitLine('add a podcast: ' + url + ' now');
  equal(parts.map((p) => p.kind).join(','), 'text,link,text');
  equal(parts[0].value, 'add a podcast: ');
  equal(parts[1].value, url, 'the production message URL must survive exactly');
  equal(parts[2].value, ' now');
  assert(splitLine('plain http://a.example/x').some((p) => p.kind === 'link'), 'http is allowed');
});

await test('http is allowed, an executable scheme is not', async () => {
  const { safeUrl } = T();
  equal(safeUrl('http://example.com/a'), 'http://example.com/a');
  equal(safeUrl('javascript:alert(1)'), null);
  equal(safeUrl('data:text/html,<script>'), null);
  equal(safeUrl('vbscript:msgbox(1)'), null);
  equal(safeUrl('blob:https://a.b/c'), null);
  equal(safeUrl('file:///etc/passwd'), null);
});

await test('a javascript: URL written into prose is never linked', async () => {
  const { splitLine } = T();
  const parts = splitLine('click javascript:alert(document.cookie) please');
  equal(parts.length, 1, 'nothing should be linkified');
  equal(parts[0].kind, 'text');
  assert(parts[0].value.indexOf('javascript:') === 6, 'original text is preserved verbatim');
});

await test('sentence punctuation is not swallowed by the link', async () => {
  const { stripTail, splitLine } = T();
  equal(stripTail('https://a.b/c.'), 'https://a.b/c');
  equal(stripTail('https://a.b/c,'), 'https://a.b/c');
  equal(stripTail('https://a.b/c...'), 'https://a.b/c');
  equal(stripTail('https://a.b/c;'), 'https://a.b/c');
  equal(stripTail('https://a.b/x?a=1&'), 'https://a.b/x?a=1');
  equal(stripTail('https://a.b/x?a=1&b=2'), 'https://a.b/x?a=1&b=2', 'a real query separator must survive');
  const parts = splitLine('see https://a.b/c, then go');
  equal(parts.map((p) => p.kind).join(','), 'text,link,text');
  equal(parts[1].value, 'https://a.b/c');
  equal(parts[2].value, ', then go', 'the comma returns to the prose');
});

/* The whole point of splitting a line is that the reader sees the same line. */
await test('a linkified line rebuilds to the original characters', async () => {
  const { splitLine } = T();
  const lines = [
    'کهکشان باز است https://minoodar.github.io/void/?follow=https%3A%2F%2Frss.com%2Fpodcasts%2Fdivan-khial%2F',
    'see https://a.b/c, then go.',
    '(try https://x.example/p_(q)) ok',
    'two https://a.one/1 and http://b.two/2?x=1&y=2 ends https://c.three/',
    'no link at all',
    'javascript:alert(1) stays prose',
    'trailing https://d.four/x...'
  ];
  for (const line of lines) {
    const rebuilt = splitLine(line).map((p) => p.value).join('');
    equal(rebuilt, line, 'lost or doubled characters in: ' + line);
  }
});

await test('balanced parentheses stay, an unbalanced closer goes', async () => {
  const { stripTail } = T();
  equal(stripTail('https://en.wikipedia.org/wiki/Foo_(bar)'), 'https://en.wikipedia.org/wiki/Foo_(bar)');
  equal(stripTail('https://a.b/c)'), 'https://a.b/c');
  equal(stripTail('https://a.b/c))'), 'https://a.b/c');
});

await test('Persian text against a link keeps both', async () => {
  const { splitLine } = T();
  const parts = splitLine('لینک https://void.example/x. بعد از آن');
  equal(parts.map((p) => p.kind).join(','), 'text,link,text');
  equal(parts[0].value, 'لینک ');
  equal(parts[1].value, 'https://void.example/x');
  equal(parts[2].value, '. بعد از آن');
});

await test('two links in one line keep the text between them', async () => {
  const { splitLine } = T();
  const parts = splitLine('a https://x.one/1 and https://x.two/2 b');
  equal(parts.map((p) => p.kind).join(','), 'text,link,text,link,text');
  equal(parts[2].value, ' and ');
});

await test('a hostless or single-label host is refused', async () => {
  const { safeUrl } = T();
  equal(safeUrl('https://nosuchsinglelabel'), null);
  equal(safeUrl('https://localhost:8787/x'), 'https://localhost:8787/x', 'loopback stays linkable');
  equal(safeUrl(''), null);
  equal(safeUrl(null), null);
});

/* ---------------- C. placement around the core ---------------- */

const GEO = { cx: 640, cy: 324, R: 266, hole: 120, w: 1280, h: 720, live: true };

await test('no star lands on the central disc', async () => {
  const { place } = T();
  const ids = ['a1', 'b2', 'c3', 'd4', 'e5', 'f6', 'g7', 'h8'];
  const spots = place(ids, GEO, []);
  equal(spots.length, ids.length);
  const inner = Math.max(GEO.R, GEO.hole * 0.9) * 1.16;
  for (const s of spots) {
    assert(s.x !== null, 'every id gets a spot on this viewport');
    const d = Math.hypot(s.x - GEO.cx, s.y - GEO.cy);
    assert(d > inner, 'star at ' + Math.round(d) + 'px is inside ' + Math.round(inner) + 'px');
  }
});

await test('stars stay inside the viewport and apart from each other', async () => {
  const { place } = T();
  const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10'];
  const spots = place(ids, GEO, []).filter((s) => s.x !== null);
  for (const s of spots) {
    assert(s.x >= 30 && s.x <= GEO.w - 30 && s.y >= 30 && s.y <= GEO.h - 30,
      'outside the edge guard: ' + s.x + ',' + s.y);
  }
  for (let i = 0; i < spots.length; i++) {
    for (let j = i + 1; j < spots.length; j++) {
      assert(Math.hypot(spots[i].x - spots[j].x, spots[i].y - spots[j].y) >= 55.9,
        'two stars share a spot');
    }
  }
});

await test('reserved chrome is routed around', async () => {
  const { place } = T();
  const dock = { left: 0, top: 600, right: 420, bottom: 720, area: 50400 };
  const spots = place(['s1', 's2', 's3'], GEO, [dock]).filter((s) => s.x !== null);
  assert(spots.length >= 1, 'placement still succeeds with one corner reserved');
  for (const s of spots) {
    assert(!(s.x > dock.left && s.x < dock.right && s.y > dock.top && s.y < dock.bottom),
      'a star was placed over the music dock: ' + s.x + ',' + s.y);
  }
});

await test('placement is deterministic for the same id set', async () => {
  const { place } = T();
  const ids = ['q1', 'q2', 'q3', 'q4'];
  const a = JSON.stringify(place(ids, GEO, []));
  const b = JSON.stringify(place(ids, GEO, []));
  equal(a, b, 'a repeat poll must not move the sky');
});

await test('a star that cannot be placed is skipped, not crash-inducing', async () => {
  const { place } = T();
  const tiny = { cx: 50, cy: 50, R: 40, hole: 0, w: 100, h: 100, live: false };
  const spots = place(['t1', 't2', 't3'], tiny, []);
  equal(spots.length, 3);
  for (const s of spots) assert(s.x === null || (s.x >= 30 && s.y >= 30), 'bad fallback spot');
});

/* ---------------- D. profile → tokens ---------------- */

await test('category beats importance beats global', async () => {
  const { profileFor } = T();
  const payload = {
    profiles: {
      g: { settings: { color: 'white' } },
      i: { settings: { color: 'ember' } },
      c: { settings: { color: 'ice' } },
      p: { settings: { color: 'silver' } }
    },
    assignments: { global: 'g', byCategory: { event: 'c' }, byImportance: { important: 'i' } }
  };
  equal(profileFor(payload, { category: 'event', importance: 'important' }).color, 'ice');
  equal(profileFor(payload, { category: 'general', importance: 'important' }).color, 'ember');
  equal(profileFor(payload, { category: 'general', importance: 'ambient' }).color, 'white');
  equal(profileFor(payload, { profile_id: 'p', category: 'general', importance: 'ambient' }).color, 'silver',
    'a message profile outranks every assignment');
  assert(profileFor({ profiles: {}, assignments: {} }, {}) === null, 'no profile is a valid answer');
});

await test('an out-of-range or invented setting cannot reach CSS', async () => {
  const { clampSettings, tokenMap } = T();
  const s = clampSettings({ size: 99, color: 'hotpink', style: 'javascript', motion: 'yes', drift: -5 });
  assert(s.size <= 2.2, 'size escaped its range: ' + s.size);
  equal(s.color, 'gold');
  equal(s.style, 'spark');
  equal(s.motion, 'animated');
  equal(s.drift, 0);
  const t = tokenMap(s, false);
  for (const k of Object.keys(t)) {
    assert(!/[<>;"'()]|url\(|expression/.test(String(t[k])), 'unsafe token value ' + k + '=' + t[k]);
  }
});

await test('static motion zeroes the animated tokens', async () => {
  const { tokenMap, clampSettings } = T();
  const t = tokenMap(clampSettings({ motion: 'static', drift: 1, motionIntensity: 1.6 }), true);
  equal(t['--ss-motion'], '0');
  equal(t['--ss-drift'], '0.00');
  const live = tokenMap(clampSettings({ motion: 'animated', drift: 0.5, motionIntensity: 1.2 }), false);
  assert(live['--ss-motion'] !== '0' && live['--ss-drift'] !== '0.00', 'animated profile lost its motion');
});

/* ---------------- E. session read state ---------------- */

await test('read marks persist for the session and nowhere else', async () => {
  const h = loadPublic();
  const { markRead, isRead } = h.P.__test;
  equal(isRead('m1'), false);
  equal(markRead('m1'), true);
  equal(markRead('m1'), false, 'a second open is not a second write');
  equal(JSON.parse(h.session.get('voidSignals.read.v1')).indexOf('m1') >= 0, true);
  const again = loadPublic({});
  equal(again.P.__test.isRead('m1'), false, 'a fresh session starts unread');
});

await test('corrupt read storage is ignored, not fatal', async () => {
  const h = loadPublic({});
  h.session.set('voidSignals.read.v1', '{not json');
  const again = (() => {
    const session = new Map([['voidSignals.read.v1', '{not json']]);
    const env = {
      console, setTimeout, clearTimeout, setInterval, clearInterval, URL,
      fetch: () => Promise.resolve({ status: 200, text: async () => '{}' }),
      location: { search: '' },
      sessionStorage: {
        getItem: (k) => (session.has(k) ? session.get(k) : null),
        setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k)
      },
      document: makeDom().document, innerWidth: 1280, innerHeight: 720
    };
    env.window = env;
    vm.createContext(env);
    vm.runInContext(publicSource, env);
    return env.VoidSignalsPublic;
  })();
  equal(again.__test.isRead('anything'), false);
});

await test('a non-array read payload cannot poison the map', async () => {
  const session = new Map([['voidSignals.read.v1', '{"a":1}']]);
  const env = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, URL,
    fetch: () => Promise.resolve({ status: 200, text: async () => '{}' }),
    location: { search: '' },
    sessionStorage: {
      getItem: (k) => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k)
    },
    document: makeDom().document, innerWidth: 1280, innerHeight: 720
  };
  env.window = env;
  vm.createContext(env);
  vm.runInContext(publicSource, env);
  equal(env.VoidSignalsPublic.__test.isRead('a'), false);
});

/* ---------------- E2. the portable anonymous identity ---------------- */

const TOK = 'bc30d9f543481df3cdde28de6a00b846'.repeat(2);
const ID = '1111111111111111111111111111aaaa';
const KEY = 'voidSignals.visitor.v1';

await test('only a full-length token is kept, and only in its own key', async () => {
  const { P, local } = loadPublic();
  const T = P.__test;
  equal(T.rememberVisitor(TOK.toUpperCase(), ID), true, 'upper case should be accepted then normalised');
  equal(T.visitorToken(), TOK, 'stored token is not the lower-case form');
  equal(local.get(KEY), TOK, 'storage holds something else');
  equal(local.size, 1, 'a second key was written');
  for (const junk of ['', 'short', TOK + '0', 'not-hex-' + TOK.slice(4), 'Bearer hunter2', TOK.replace('b', '-'), null, undefined, 42]) {
    const fresh = loadPublic();
    equal(fresh.P.__test.rememberVisitor(junk, ID), false, 'accepted ' + JSON.stringify(junk));
    equal(fresh.P.__test.visitorToken(), '', 'a bad value became a credential: ' + JSON.stringify(junk));
    equal(fresh.local.size, 0, 'a bad value was persisted: ' + JSON.stringify(junk));
  }
});

await test('restore reads back the stored credential and ignores junk', async () => {
  const good = loadPublic();
  good.local.set(KEY, TOK);
  equal(good.P.__test.restoreVisitor(), TOK, 'a stored token was not restored');
  equal(good.P.visitor().held, true, 'the public probe disagrees');
  equal(good.P.visitor().identity_id, null, 'identity_id must come from a response, not storage');
  for (const junk of ['x', TOK.slice(0, 63), TOK.toUpperCase() + 'g', '', '  ' + TOK + '  ']) {
    const s = loadPublic();
    s.local.set(KEY, junk);
    const restored = s.P.__test.restoreVisitor();
    if (junk.trim() === TOK) {
      equal(restored, TOK, 'padded token should survive trimming');
    } else {
      equal(restored, '', 'junk restored as a credential: ' + JSON.stringify(junk));
      equal(s.P.visitor().held, false, 'junk counted as an identity');
    }
  }
});

await test('forgetting removes the credential from storage as well as memory', async () => {
  const { P, local } = loadPublic();
  P.__test.rememberVisitor(TOK, ID);
  equal(P.visitor().held, true, 'not held before forgetting');
  P.__test.forgetVisitor();
  equal(P.__test.visitorToken(), '', 'the token survived forgetVisitor()');
  equal(local.has(KEY), false, 'the token survived in localStorage');
  equal(P.visitor().identity_id, null, 'the identity id survived');
});

await test('a page with no localStorage still renders and mints nothing', async () => {
  const throwing = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); }, removeItem() {} };
  const { P, local } = loadPublic({ localStorage: throwing });
  equal(P.__test.restoreVisitor(), '', 'a blocked store reported a token');
  equal(P.__test.rememberVisitor(TOK, ID), true, 'a blocked store must not look like a failed mint');
  equal(P.__test.visitorToken(), TOK, 'the token is useless in memory for this visit');
  equal(local.size, 0, 'something was persisted anyway');
});

await test('a ?visitor= code is spent and then removed from the address', async () => {
  const code = '7295d5b6b259591901a8ae9201cc6c6b';
  const { P, history } = loadPublic({
    location: { search: '?visitor=' + code + '&podcast=1', href: 'https://minoodar.github.io/void/?visitor=' + code + '&podcast=1' }
  });
  equal(P.__test.takeVisitorParam(), code, 'the code was not handed back for spending');
  equal(history.length, 1, 'the address was not rewritten');
  assert(history[0].indexOf('visitor') < 0, 'the credential stayed in the URL: ' + history[0]);
  assert(history[0].indexOf('podcast=1') >= 0, 'the other parameter was dropped: ' + history[0]);
});

await test('a ?visitor= value that is not a code is stripped but never spent', async () => {
  for (const junk of ['nope', 'x'.repeat(31), TOK, encodeURIComponent('https://evil.invalid/?a=b'), '']) {
    const { P, history } = loadPublic({
      location: { search: '?visitor=' + junk, href: 'https://minoodar.github.io/void/?visitor=' + junk }
    });
    equal(P.__test.takeVisitorParam(), '', 'a non-code was treated as a credential: ' + junk);
    equal(history.length, 1, 'a non-code was left in the address: ' + junk);
    assert(history[0].indexOf('visitor') < 0, 'the value stayed in the URL: ' + history[0]);
  }
});

/* ---------------- E3. the address a scan opens ---------------- */

const SCAN_CODE = '7295d5b6b259591901a8ae9201cc6c6b';
const OTHER_ID = '22222222222222222222bbbbbb';
const IMPORT_MINT = { status: 200, body: { ok: true, identity_id: ID, visitor_token: TOK, dismissed_count: 3, dismissal_version: 3, server_time: 1 } };
const IMPORT_PRESENT = { status: 200, body: { ok: true, identity_id: OTHER_ID, visitor_token: null, dismissed_count: 2, dismissal_version: 2, server_time: 1 } };

/* The ticks a scan needs: the import answers, the surface paints, the follow-up read
   runs. A promise chain that has not been given its turns is a test that passes by
   accident, so every scan test waits the same four. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0)).then(() => new Promise((r) => setTimeout(r, 0)))
  .then(() => new Promise((r) => setTimeout(r, 0))).then(() => new Promise((r) => setTimeout(r, 0)));

function scanAnswers(over) {
  const rules = over || {};
  const imported = [];
  const SKY = { status: 200, body: { ok: true, version: 7, messages: [], profiles: {}, assignments: {} } };
  let stateReads = 0;
  let libraryReads = 0;
  return {
    imported,
    respond: (url) => {
      const u = String(url);
      if (/\/signals\/visitor\/import$/.test(u)) {
        imported.push(u);
        return rules.import === null ? { status: 200, body: IMPORT_MINT.body } : (rules.import || IMPORT_MINT);
      }
      if (/\/signals\/visitor\/export$/.test(u)) {
        return (typeof rules.export === 'function' ? rules.export() : rules.export) ||
          { status: 201, body: { ok: true, transfer_code: SCAN_CODE, expires_at: 1795700000, server_time: 1795699000 } };
      }
      /* The shelf's own door: the confirmation that deletes the cloud copy and the later
         read that retries a failed write. A rule may answer it, refuse it, hold it back or
         never answer at all, because whether a visitor is told their scan worked may not
         depend on this request. */
      if (/\/signals\/visitor\/library$/.test(u)) {
        return (typeof rules.library === 'function' ? rules.library(++libraryReads) : rules.library) ||
          { status: 200, body: { ok: true, action: 'ack', cleared: true, server_time: 1 } };
      }
      if (/\/signals\/visitor$/.test(u)) return rules.issue || { status: 201, body: { ok: true, identity_id: ID, visitor_token: TOK } };
      /* An empty sky on purpose: FEED_PAYLOAD is declared further down this file and
         a scan test runs before that line executes. Nothing here is about stars. */
      if (/\/signals\/version$/.test(u)) return { status: 200, body: { ok: true, version: 7 } };
      /* The catalogue re-read is the one request the confirmation must not be made to
         wait for, so it is the one a rule may shape. A rule is either an answer shape
         or a function of how many reads this page has asked for, so that a test can
         break the background re-read without breaking the page’s own first one. */
      if (/\/signals\/state\?/.test(u)) {
        const shape = typeof rules.state === 'function' ? rules.state(++stateReads) : rules.state;
        return shape || SKY;
      }
      return SKY;
    }
  };
}

function titleOf(dom) {
  const all = nodeWith(dom, 'vs-import__title');
  return all.length ? all[all.length - 1].textContent : '';
}

function linesOf(dom) {
  return nodeWith(dom, 'vs-import__line').map((n) => n.textContent).join(' ');
}

await test('the transfer address is this page plus the ticket, in the fragment', () => {
  const { P } = loadPublic();
  const T = P.__test;
  equal(T.transferUrl(SCAN_CODE), 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE, 'wrong address');
  equal(T.transferUrl(SCAN_CODE.toUpperCase()), 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE, 'a code was not normalised');
  for (const junk of ['', 'nope', SCAN_CODE.slice(1), SCAN_CODE + '0', TOK, 'zz30d9f543481df3cdde28de6a00b846']) {
    equal(T.transferUrl(junk), '', 'an address was built from ' + JSON.stringify(junk));
  }
  const busy = loadPublic({ location: { search: '?podcast=0&visitor=x', href: 'https://minoodar.github.io/void/?podcast=0&visitor=x#galaxy' } });
  equal(busy.P.__test.transferUrl(SCAN_CODE), 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    'the page’s own parameters rode along in the address');
  const localhost = loadPublic({ location: { search: '?local-api=1', href: 'http://127.0.0.1:8787/index.html?local-api=1' } });
  equal(localhost.P.__test.transferUrl(SCAN_CODE), 'http://127.0.0.1:8787/index.html#visitor=' + SCAN_CODE,
    'a non-Pages build produced an address for the wrong origin');
});

await test('the address a device shows is the address its QR encodes', async () => {
  let encoded = '';
  const { dom, P } = await loadBoth({
    stored: { [KEY]: TOK },
    qrcode: () => ({
      addData(t) { encoded = String(t); },
      make() {}, getModuleCount: () => 21, isDark: () => false
    }),
    respond: scanAnswers().respond
  });
  const r = await P.exportIdentity();
  await settle();
  equal(r.ok, true, 'the export did not reach the surface');
  equal(encoded, 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE, 'the QR does not encode an address: ' + encoded);
  const shown = nodeWith(dom, 'vs-transfer__code')[0];
  assert(!!shown, 'the surface shows no address');
  equal(shown.textContent, encoded, 'the address on the screen is not the address in the picture');
  assert(encoded.indexOf(TOK) < 0, 'the QR encodes the permanent credential');
  assert(encoded.indexOf('?') < 0, 'the address carries a query string: ' + encoded);
  equal(nodeWith(dom, 'vs-transfer__qr')[0].children.length, 1, 'the grid was never placed in the frame');
  const note = nodeWith(dom, 'vs-transfer__note')[0];
  assert(/scan/i.test(note.textContent) && /once/i.test(note.textContent), 'the surface does not say how the code works');
});

/* ---------------- E3b. the countdown, the expiry and what closing means ----------------
   The Worker is the authority on a ticket's life: it stamps five minutes from its own
   clock and refuses anything at or past the expiry second. Everything here is about
   the surface being honest about that — a device with a wrong clock must still read
   the true five minutes, a dead code must stop being scannable, and closing must not
   pretend to do something the server never hears about. */

const TTL_BASE = 1795699000;
const TTL_ANSWERS = { status: 201, body: { ok: true, transfer_code: SCAN_CODE, expires_at: TTL_BASE + 300, server_time: TTL_BASE } };
const SHARE_WARNING = 'Anyone who scans this and accepts joins this same anonymous record on its device. ' +
  'Only share it with your own device.';

function clockAt(seconds) { return { now: seconds * 1000 }; }

async function openTransfer(clock, answer) {
  const page = await loadBoth({
    stored: { [KEY]: TOK },
    clock: clock,
    respond: scanAnswers({ export: answer || TTL_ANSWERS }).respond
  });
  const r = await page.P.exportIdentity();
  await settle();
  return Object.assign({ r }, page);
}

const exportsOf = (page) => page.requests.filter((r) => /\/signals\/visitor\/export$/.test(r.url));

await test('the countdown is the server’s five minutes, whatever this device’s clock says', async () => {
  for (const skewMs of [-600000, 0, 600000, 86400000]) {
    const page = await openTransfer({ now: TTL_BASE * 1000 + skewMs });
    equal(page.r.ok, true, 'the export did not reach the surface at skew ' + skewMs);
    const count = nodeWith(page.dom, 'vs-transfer__countdown')[0];
    assert(!!count, 'no countdown was painted at skew ' + skewMs);
    equal(count.textContent, 'Expires in 5:00', 'the countdown read this device’s clock at skew ' + skewMs);
    equal(count.getAttribute('aria-hidden'), 'true', 'the countdown is exposed as a live region');
    assert(!nodeWith(page.dom, 'vs-transfer')[0].getAttribute('aria-live'), 'the dialog announces every second');
    equal(page.transferTimers().length, 1, 'expected one countdown timer at skew ' + skewMs);
    page.P.stop();
    equal(page.transferTimers().length, 0, 'stop() left a countdown timer armed');
  }
});

await test('the surface carries the sharing warning, the honest close, and the replacement notice', async () => {
  const page = await openTransfer(clockAt(TTL_BASE));
  const dlg = nodeWith(page.dom, 'vs-transfer')[0];
  equal(dlg.getAttribute('aria-labelledby'), 'vs-transfer-title', 'the dialog is not labelled by its title');
  const title = nodeWith(page.dom, 'vs-transfer__title')[0];
  equal(title.id, 'vs-transfer-title', 'the labelled title has no id to point at');
  const warn = nodeWith(page.dom, 'vs-transfer__warn')[0];
  assert(!!warn, 'no sharing warning was painted');
  equal(warn.textContent, SHARE_WARNING, 'the sharing warning is not the approved sentence');
  const note = nodeWith(page.dom, 'vs-transfer__note')[0];
  assert(/five minutes/.test(note.textContent), 'the note does not say how long the code lives');
  assert(/does not cancel/i.test(note.textContent), 'the note does not say closing leaves the code alive');
  assert(/another one cancels it/i.test(note.textContent), 'the note does not say a replacement retires this code');
  page.P.stop();
});

await test('an expired code removes its picture and address, and offers a fresh one', async () => {
  const clock = clockAt(TTL_BASE);
  const page = await openTransfer(clock);
  const count = nodeWith(page.dom, 'vs-transfer__countdown')[0];
  const tick = page.transferTimers()[0].fn;
  clock.now += 120000;
  tick();
  equal(count.textContent, 'Expires in 3:00', 'the countdown did not follow the clock: ' + count.textContent);
  clock.now += 179000;
  tick();
  equal(count.textContent, 'Expires in 0:01', 'the last second was not counted');
  clock.now += 1000;
  tick();
  assert(nodeWith(page.dom, 'vs-transfer__qr')[0].parentNode === null, 'the QR survived expiry');
  assert(nodeWith(page.dom, 'vs-transfer__code')[0].parentNode === null, 'the scannable address survived expiry');
  equal(nodeWith(page.dom, 'vs-transfer__title')[0].textContent, 'That code expired', 'the surface still looks usable');
  equal(count.textContent, '', 'a countdown was painted after expiry');
  equal(nodeWith(page.dom, 'vs-transfer__warn')[0].textContent, '', 'the warning outlived the code it describes');
  equal(nodeWith(page.dom, 'vs-transfer__again')[0].textContent, 'Make a new code', 'no re-issue action was offered');
  equal(page.transferTimers().length, 0, 'the dead countdown kept ticking');

  const again = await page.P.exportIdentity();
  await settle();
  equal(again.ok, true, 'the re-issue did not reach the surface');
  equal(exportsOf(page).length, 2, 'the expired ticket was reused instead of asking for a new one');
  equal(nodeWith(page.dom, 'vs-transfer__countdown').slice(-1)[0].textContent, 'Expires in 5:00',
    'the replacement did not start a fresh five minutes');
  equal(page.transferTimers().length, 1, 'the replacement left a duplicate countdown timer');
  page.P.stop();
});

await test('closing neither revokes the ticket nor leaves a timer, and re-showing keeps what is left', async () => {
  const clock = clockAt(TTL_BASE);
  const page = await openTransfer(clock);
  const before = page.requests.filter((r) => /\/signals\/visitor\/(revoke|import)/.test(r.url)).length;
  clock.now += 60000;
  page.transferTimers()[0].fn();
  const reshow = await page.P.exportIdentity();
  await settle();
  equal(reshow.ok, true, 'the open surface could not be re-shown');
  equal(nodeWith(page.dom, 'vs-transfer__countdown').slice(-1)[0].textContent, 'Expires in 4:00',
    're-showing an open surface restarted its five minutes');
  equal(exportsOf(page).length, 1, 're-showing an open surface minted a new ticket');
  click(nodeWith(page.dom, 'vs-transfer__close').slice(-1)[0]);
  assert(nodeWith(page.dom, 'vs-transfer')[0].parentNode === null, 'the dialog was left open');
  equal(page.transferTimers().length, 0, 'the countdown kept running after close');
  equal(page.requests.filter((r) => /\/signals\/visitor\/(revoke|import)/.test(r.url)).length, before,
    'closing called the server, which would have made it a revocation');

  const again = await page.P.exportIdentity();
  await settle();
  equal(again.ok, true, 'the still-live code could not be shown again');
  equal(exportsOf(page).length, 1, 're-opening after close minted a replacement, cancelling the code the visitor kept');
  equal(nodeWith(page.dom, 'vs-transfer__countdown')[0].textContent, 'Expires in 4:00',
    'the reopened countdown started over instead of showing what was left');
  equal(page.transferTimers().length, 1, 'the reopened surface has a duplicate countdown timer');

  clock.now += 240000;
  page.transferTimers()[0].fn();
  assert(nodeWith(page.dom, 'vs-transfer__code').slice(-1)[0].parentNode === null, 'the address survived its real expiry');
  const third = await page.P.exportIdentity();
  await settle();
  equal(third.ok, true, 'no code could be made after the old one expired');
  equal(exportsOf(page).length, 2, 'an expired code was reused instead of replaced');
  page.P.stop();
});

await test('a refused replacement keeps the live surface and says the code still works', async () => {
  let attempts = 0;
  const page = await openTransfer(clockAt(TTL_BASE), () => {
    attempts += 1;
    return attempts === 1 ? TTL_ANSWERS : { status: 429, body: { ok: false, error: 'transfer_limit', retry_after: 3600 } };
  });
  const code = nodeWith(page.dom, 'vs-transfer__code')[0];
  const shown = code.textContent;
  const refused = await page.P.exportIdentity(true);
  await settle();
  equal(refused.ok, false, 'the refused replacement read as a success');
  equal(exportsOf(page).length, 2, 'the replacement was not actually attempted');
  assert(nodeWith(page.dom, 'vs-transfer__qr')[0].parentNode !== null, 'the refused mint tore down the QR');
  assert(nodeWith(page.dom, 'vs-transfer__code')[0].parentNode !== null, 'the refused mint tore down the address');
  equal(nodeWith(page.dom, 'vs-transfer__code')[0].textContent, shown, 'the surface now shows something other than the live code');
  equal(nodeWith(page.dom, 'vs-transfer__title')[0].textContent, 'That code still works', 'the refusal was not explained honestly');
  assert(/last hour/.test(nodeWith(page.dom, 'vs-transfer__note')[0].textContent), 'the refusal did not name the budget');
  equal(nodeWith(page.dom, 'vs-transfer__warn')[0].textContent, SHARE_WARNING, 'the sharing warning vanished from a still-live code');
  equal(page.transferTimers().length, 1, 'the refusal left a wrong number of countdown timers');
  page.P.stop();
});

await test('a response without a server stamp stays scannable but never invents a countdown', async () => {
  const page = await openTransfer(clockAt(TTL_BASE),
    { status: 201, body: { ok: true, transfer_code: SCAN_CODE, expires_at: TTL_BASE + 300 } });
  equal(page.r.ok, true, 'the export did not reach the surface');
  assert(nodeWith(page.dom, 'vs-transfer__qr').slice(-1)[0].parentNode !== null, 'the QR was dropped for missing metadata');
  equal(nodeWith(page.dom, 'vs-transfer__code').slice(-1)[0].textContent, 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    'the address was dropped for missing metadata');
  equal(nodeWith(page.dom, 'vs-transfer__countdown')[0].textContent, '', 'a countdown was invented without a server stamp');
  equal(page.transferTimers().length, 0, 'a countdown timer was armed without a server stamp');
  assert(nodeWith(page.dom, 'vs-transfer__warn')[0].textContent === SHARE_WARNING, 'the warning depends on metadata it should not');
  page.P.stop();
});

await test('a scanned address spends the ticket before the first read and leaves no trace', async () => {
  const { dom, P, requests, history, local } = await loadBoth({
    href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    stored: {},
    respond: scanAnswers().respond
  });
  await settle();
  equal(history.length, 1, 'the address was not rewritten');
  assert(history[0].indexOf('visitor') < 0, 'the ticket stayed in the address: ' + history[0]);
  equal(requests[0].url, 'https://worker.test/signals/visitor/import',
    'the first thing a scan does is not spend the ticket: ' + requests[0].url);
  assert(String(requests[0].init.body || '').indexOf(SCAN_CODE) >= 0, 'the ticket never reached the import call');
  assert(!requests[0].init.headers || !requests[0].init.headers.Authorization,
    'a device with no credential presented one');
  equal(local.get(KEY), TOK, 'the credential the Worker minted was not stored');
  equal(P.visitor().held, true, 'the scan left the device with no identity');
  equal(P.counts().notice, 'result', 'the scan did not say what it did');
  equal(titleOf(dom), 'Linked', 'wrong headline for a successful link: ' + titleOf(dom));
  assert(/3 messages/.test(linesOf(dom)), 'the outcome does not count what came over: ' + linesOf(dom));
});

await test('a fragment ticket is read ahead of a stale query and both are stripped', () => {
  const T = loadPublic({
    location: { search: '?visitor=' + TOK, href: 'https://minoodar.github.io/void/?visitor=' + TOK + '#visitor=' + SCAN_CODE }
  });
  equal(T.P.__test.takeVisitorParam(), SCAN_CODE, 'the fragment form was not preferred');
  assert(T.history[0].indexOf('visitor') < 0, 'a ticket survived in the rewritten address: ' + T.history[0]);
  const stale = loadPublic({ location: { search: '', href: 'https://minoodar.github.io/void/index.html#visitor=not-a-code' } });
  equal(stale.P.__test.takeVisitorParam(), '', 'a fragment that is not a code was spent');
  equal(stale.history.length, 1, 'a non-code fragment was left in the address: ' + stale.history[0]);
  assert(stale.history[0].indexOf('visitor') < 0, 'the non-code stayed: ' + stale.history[0]);
  assert(stale.history[0].indexOf('index.html') >= 0, 'the path itself was rewritten away: ' + stale.history[0]);
  const untouched = loadPublic({ location: { search: '?podcast=1', href: 'https://minoodar.github.io/void/?podcast=1' } });
  equal(untouched.P.__test.takeVisitorParam(), '', 'a plain page reported a ticket');
  equal(untouched.history.length, 0, 'a page with no ticket rewrote its own history entry');
});

await test('a device that already has an identity is asked before anything is overwritten', async () => {
  const keep = scanAnswers();
  const first = await loadBoth({
    href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    stored: { [KEY]: TOK },
    historyState: { voidView: 'galaxy' },
    respond: keep.respond
  });
  await settle();
  equal(first.requests.filter((q) => /\/import$/.test(q.url)).length, 0, 'a scanned ticket was spent without asking');
  equal(first.P.visitor().held, true, 'the device lost its identity just for being asked');
  const asked = nodeWith(first.dom, 'vs-import--ask')[0];
  assert(!!asked, 'the surface did not ask');
  equal(first.P.counts().notice, 'ask', 'the surface is not the question');
  equal(first.states[0], first.env.history.state, 'the page’s own history entry was replaced by an empty object');
  const buttons = nodeWith(first.dom, 'vs-import__button');
  equal(buttons.length, 2, 'the question does not have two answers');
  click(buttons[0]);
  await settle();
  equal(first.requests.filter((q) => /\/import$/.test(q.url)).length, 0, 'keeping this device still sent something');
  equal(first.P.counts().declines, 1, 'the refusal was not recorded');
  equal(first.P.counts().notice, null, 'the question stayed on screen');
  equal(first.local.get(KEY), TOK, 'declining changed the credential');
  equal(asked.parentNode, null, 'declining left the dialog mounted');

  const take = scanAnswers({ import: IMPORT_PRESENT });
  const second = await loadBoth({
    href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    stored: { [KEY]: TOK },
    respond: take.respond
  });
  await settle();
  const yes = nodeWith(second.dom, 'vs-import__button');
  equal(yes.length, 2, 'the question was not asked');
  click(yes[1]);
  await settle();
  const spent = second.requests.filter((q) => /\/import$/.test(q.url));
  equal(spent.length, 1, 'accepting did not spend the ticket exactly once');
  equal(spent[0].init.headers.Authorization, 'Visitor ' + TOK, 'the accepting device did not present its own credential');
  equal(second.local.get(KEY), TOK, 'a present import changed this device’s credential');
  equal(second.P.visitor().identity_id, OTHER_ID, 'the device did not move onto the identity the ticket named');
  equal(titleOf(second.dom), 'Linked', 'the outcome of an accepted transfer is wrong: ' + titleOf(second.dom));
});

await test('every refusal of a ticket is the same sentence, whoever it was for', async () => {
  const refusals = [
    { code: 'invalid_transfer', status: 400, headline: 'That code did not work' },
    { code: 'too_many_identities', status: 429, headline: 'Not right now' },
    { code: 'identity_unavailable', status: 503, headline: 'Void could not reach the network' }
  ];
  for (const refusal of refusals) {
    const { dom, P, requests, local } = await loadBoth({
      href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
      stored: {},
      respond: scanAnswers({ import: { status: refusal.status, body: { ok: false, error: refusal.code } } }).respond
    });
    await settle();
    equal(requests.filter((q) => /\/import$/.test(q.url)).length, 1, 'the ticket was tried more than once');
    equal(P.counts().notice, 'result', 'a refusal said nothing');
    equal(titleOf(dom), refusal.headline, 'wrong headline for ' + refusal.code + ': ' + titleOf(dom));
    const said = linesOf(dom);
    assert(said.length > 20, refusal.code + ' leaves the visitor with no sentence');
    assert(!/expired/.test(said) || refusal.code !== 'invalid_transfer', 'a refusal told you the code had expired');
    assert(!/already/.test(said) || refusal.code !== 'invalid_transfer', 'a refusal told you the code was used');
    assert(!/[0-9a-f]{32}/.test(said), 'the refusal repeats the ticket: ' + said);
    /* A device that could not link goes on being an ordinary visitor: the refusal
       must not leave it unable to close a message ever again. */
    assert(requests.some((q) => /\/signals\/visitor$/.test(q.url)), refusal.code + ' left the device with no identity of its own');
    assert(/^[0-9a-f]{64}$/.test(String(local.get(KEY) || '')), refusal.code + ' left nothing stored for the next visit');
    equal(P.visitor().held, true, refusal.code + ' left the visitor unrecognised to itself');
    click(nodeWith(dom, 'vs-import__button')[0]);
    await settle();
    equal(P.counts().notice, null, 'Done did not close the refusal');
  }
});

await test('a scan aimed at a Void that is already open is taken as a scan', async () => {
  const answers = scanAnswers({ import: IMPORT_PRESENT });
  const { env, dom, P, fireWindow, history } = await loadBoth({ stored: {}, respond: answers.respond });
  await settle();
  equal(answers.imported.length, 0, 'a plain visit spent a ticket that was never offered');
  equal(history.length, 0, 'a page with no ticket rewrote its own history entry');
  env.location.href = 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE;
  fireWindow('hashchange');
  await settle();
  /* The page has had an identity since it loaded, so the late scan is answered the
     same way a scan of an already-known device is: by asking, not by switching. */
  equal(answers.imported.length, 0, 'a late scan overwrote the identity this page already had');
  equal(P.counts().notice, 'ask', 'a late scan said nothing about what it would change');
  equal(history.length, 1, 'the late ticket was not taken out of the address');
  assert(history[0].indexOf('visitor') < 0, 'the late ticket stayed in the address: ' + history[0]);
  click(nodeWith(dom, 'vs-import__button')[1]);
  await settle();
  equal(answers.imported.length, 1, 'accepting a late scan did not spend the ticket');
  equal(nodeWith(dom, 'vs-import__title').pop().textContent, 'Linked', 'a late scan said nothing about what it did');
});

/* ---------------- E3b. the confirmation answers from the import, not from the re-read ---------------- */

/* Record 19.8.3: three Production attempts of the same accept, and one of them never
   told the visitor anything. The answer was chained behind the catalogue re-read a
   link kicks off — a request the transport gives no timeout at all, so a read that is
   merely late also keeps the confirmation late, and one that never lands keeps it
   forever. These runs put the confirmation beside a re-read that is late and one that
   fails outright, and hold both to the same rule: the import answers, the visitor is
   told, and the sky is repainted whenever the Worker gets around to it. */

/* The harness stubs the layer’s setTimeout so a 90 s poll cannot keep the suite alive;
   a lagged response is a real timer, so waiting for one is made from the host’s own. */
const wait = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

/* nodeWith() sees every node the layer has ever built, including the ones it took down,
   which is what a test of a replaced notice needs to tell apart. A dialog the visitor
   can still see is one still reachable from <body>. */
function mounted(dom, cls) {
  const hit = [];
  (function walk(n) {
    if ((' ' + n.className + ' ').indexOf(' ' + cls + ' ') >= 0) hit.push(n);
    n.children.forEach(walk);
  })(dom.body);
  return hit;
}

/* The accept path from §6: a device that already has its own identity, a ticket aimed
   at it, and the visitor choosing the other device. Returns the pieces a test then
   reads, so each test decides for itself how long to wait. */
async function acceptScan(over) {
  /* The ticket an already-known device is offered came from another device, so the
     default answer names somebody else’s identity; a test that wants a refusal or the
     device’s own identity passes its own `import` rule. */
  const answers = scanAnswers(Object.assign({ import: IMPORT_PRESENT }, over || {}));
  const loaded = await loadBoth({
    href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    stored: { [KEY]: TOK },
    respond: answers.respond
  });
  await settle();
  const buttons = nodeWith(loaded.dom, 'vs-import__button');
  equal(buttons.length, 2, 'the fix let a scan overwrite an existing identity without asking first');
  equal(answers.imported.length, 0, 'a ticket was spent before anybody answered for it');
  /* How many catalogue reads the page had asked for before anybody answered. Tests
     below count from here, because the harness itself does one read while it boots. */
  const before = loaded.requests.filter((q) => /\/signals\/state\?/.test(q.url)).length;
  click(buttons[1]);
  return {
    answers, loaded, buttons, before,
    reads: () => loaded.requests.filter((q) => /\/signals\/state\?/.test(q.url))
  };
}

await test('a confirmed link is told at once, while the catalogue re-read is still in flight', async () => {
  const run = await acceptScan({ state: { lag: 400 } });
  await settle();
  equal(run.loaded.P.counts().imports, 1, 'the import did not run exactly once');
  equal(run.loaded.P.counts().notice, 'result', 'the visitor was told nothing while a read was in flight');
  equal(titleOf(run.loaded.dom), 'Linked', 'wrong headline for a confirmed link: ' + titleOf(run.loaded.dom));
  equal(mounted(run.loaded.dom, 'vs-import__title').length, 1, 'the question is still mounted under the answer');
  equal(run.loaded.local.get(KEY), TOK, 'the confirmation arrived with a different credential in hand');
  equal(run.loaded.P.visitor().identity_id, OTHER_ID, 'the device did not move onto the identity the ticket named');
  /* Exactly the two reads this path always made: the background re-read the link
     starts, and the page’s own first paint at the end of its boot chain. A third
     would mean the confirmation now asks for the sky twice. */
  equal(run.reads().length - run.before, 2, 'accepting a link did not leave the catalogue to be re-read');
  const built = run.loaded.P.counts().notices;
  await wait(520);
  equal(run.loaded.P.counts().notices, built, 'the late re-read built a notice of its own');
  equal(run.loaded.P.counts().notice, 'result', 'the late re-read took the answer away');
  equal(titleOf(run.loaded.dom), 'Linked', 'the late re-read changed the answer the visitor already had');
});

await test('a catalogue re-read that never answers cannot take the confirmation with it', async () => {
  /* The Production shape: the request goes out and no answer ever comes back, and no
     timeout exists anywhere to give up on it. Waiting must not be able to matter. The
     second read only — the first is the page painting its own sky before anybody
     answered, and this is about the one the accept starts. */
  const run = await acceptScan({ state: (n) => (n === 2 ? { hangs: true } : null) });
  await settle();
  await wait(250);
  equal(run.loaded.P.counts().notice, 'result', 'a re-read that never answered left the visitor with no answer');
  equal(titleOf(run.loaded.dom), 'Linked', 'a re-read that never answered changed what the visitor was told');
  equal(mounted(run.loaded.dom, 'vs-import__title').length, 1, 'the question came back under the answer');
  equal(run.loaded.P.counts().notices, 2, 'the visitor was told more than once for one accept');
  equal(run.reads().length - run.before, 2, 'and yet the sky was not asked for again after the link');
});

await test('a catalogue re-read that is refused outright cannot take the confirmation with it', async () => {
  const escaped = [];
  const hook = (reason) => escaped.push(String((reason && reason.message) || reason));
  process.on('unhandledRejection', hook);
  const run = await acceptScan({ state: { reject: 'the catalogue read never answered' } });
  await settle();
  await wait(80);
  process.off('unhandledRejection', hook);
  equal(run.loaded.P.counts().notice, 'result', 'a failed re-read left the visitor with no answer');
  equal(titleOf(run.loaded.dom), 'Linked', 'a failed re-read dressed a link as something else');
  assert(run.loaded.P.counts().errors >= 1, 'the failed re-read went unrecorded');
  /* The wording of a transport failure is the shared client’s, not this layer’s: all
     that is being proved here is that it was written down while the answer stayed up. */
  assert(String(run.loaded.P.counts().lastError).length > 3, 'the failed re-read left no last error behind');
  equal(escaped.length, 0, 'the background re-read rejected all the way out of the layer: ' + escaped.join(', '));
  equal(run.loaded.P.counts().notices, 2, 'the visitor was told more than once for one accept');
});

await test('a refused ticket keeps its own sentence even when the re-read is what breaks', async () => {
  const run = await acceptScan({
    import: { status: 429, body: { ok: false, error: 'too_many_identities' } },
    state: { reject: 'the catalogue read never answered' }
  });
  await settle();
  await wait(80);
  equal(run.answers.imported.length, 1, 'a refusal was tried more than once');
  equal(titleOf(run.loaded.dom), 'Not right now', 'a refusal was dressed as a success: ' + titleOf(run.loaded.dom));
  assert(!/Linked/.test(linesOf(run.loaded.dom)), 'a refusal said the words of a link: ' + linesOf(run.loaded.dom));
  equal(run.loaded.local.get(KEY), TOK, 'a refusal changed this device’s own credential');
  assert(run.loaded.P.visitor().identity_id !== OTHER_ID, 'a refusal moved the device onto the ticket’s identity');
  /* One read only — the page’s own first paint, once its boot chain reaches that
     point. A second would mean a link that never happened still asked for the sky. */
  equal(run.reads().length - run.before, 1, 'a refused link started a catalogue re-read anyway');
});

await test('answering the same question twice does not tell the visitor twice', async () => {
  const run = await acceptScan({ state: { lag: 300 } });
  click(run.buttons[1]);
  click(run.buttons[0]);
  await settle();
  await wait(400);
  equal(run.answers.imported.length, 1, 'one answer spent the ticket twice');
  equal(run.loaded.P.counts().imports, 1, 'the import ran twice for one answer');
  equal(run.loaded.P.counts().notices, 2, 'the visitor was told more than once: ' + run.loaded.P.counts().notices);
  equal(mounted(run.loaded.dom, 'vs-import--result').length, 1, 'more than one confirmation is mounted');
  equal(mounted(run.loaded.dom, 'vs-import--ask').length, 0, 'the question is still on screen as well');
});

await test('the controls of the confirmation still work after the background read lands', async () => {
  const run = await acceptScan({ state: { lag: 250 } });
  await settle();
  const done = mounted(run.loaded.dom, 'vs-import__button');
  equal(done.length, 1, 'the confirmation offers no way out');
  const result = mounted(run.loaded.dom, 'vs-import--result')[0];
  assert(!!result, 'no confirmation is mounted to close');
  await wait(400);
  click(done[0]);
  await settle();
  equal(run.loaded.P.counts().notice, null, 'Done did not close the confirmation that arrived first');
  equal(result.parentNode, null, 'the closed confirmation is still mounted');
});

await test('a cold device that scans still paints its sky exactly once', async () => {
  const answers = scanAnswers({ state: { lag: 200 } });
  const loaded = await loadBoth({
    href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    stored: {},
    respond: answers.respond
  });
  await settle();
  equal(answers.imported.length, 1, 'a cold scan did not spend its ticket');
  equal(titleOf(loaded.dom), 'Linked', 'a cold scan did not say what it did');
  /* Two, and only two: the harness’s own read while it boots, and the page’s first
     paint. A scan answered before the first paint is still answered once, because
     `refresh === false` there hands the read back to boot rather than doing its own. */
  equal(loaded.requests.filter((q) => /\/signals\/(state|messages)\?/.test(q.url)).length, 2,
    'a first-paint scan changed how often the catalogue is read');
  await wait(300);
  equal(loaded.requests.filter((q) => /\/signals\/(state|messages)\?/.test(q.url)).length, 2,
    'the lag alone changed the number of catalogue reads');
});

await test('nothing on the page, in an address or in a request line carries the permanent token', async () => {
  const { env, dom, requests, history, local } = await loadBoth({
    href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    stored: {},
    qrcode: () => ({ addData() {}, make() {}, getModuleCount: () => 21, isDark: () => false }),
    respond: scanAnswers().respond
  });
  await settle();
  await env.VoidSignalsPublic.exportIdentity();
  await settle();
  const places = [];
  places.push(['href', String(env.location.href)]);
  places.push(['title', String(dom.document.title || '')]);
  history.forEach((h, i) => places.push(['history ' + i, h]));
  requests.forEach((q, i) => places.push(['request ' + i, q.url]));
  dom.created.forEach((n, i) => {
    places.push(['text ' + i, String(n.textContent || '')]);
    places.push(['attr ' + i, Object.keys(n.attrs).map((k) => k + '=' + n.attrs[k]).join(' ')]);
  });
  for (const [where, value] of places) {
    assert(value.indexOf(TOK) < 0, 'the permanent credential reached ' + where + ': ' + value.slice(0, 120));
  }
  equal(local.get(KEY), TOK, 'the credential that should be in storage is not there');
});


await test('a click hides the star for this visit even with no client to record it', async () => {
  const { P } = loadPublic();
  equal(P.__test.hiddenThisVisit('7295d5b6b259591901a8ae9201cc6c6b'), false, 'unknown id reported dismissed');
  await P.dismiss('7295d5b6b259591901a8ae9201cc6c6b');
  equal(P.__test.hiddenThisVisit('7295d5b6b259591901a8ae9201cc6c6b'), true, 'the click did not hide the star');
  equal(P.visitor().dismissed, 1, 'the dismissal was not counted');
  equal(P.counts().dismissals, 0, 'a write was counted without a credential');
  await P.dismiss('7295d5b6b259591901a8ae9201cc6c6b');
  equal(P.visitor().dismissed, 1, 'a repeat click counted twice');
});

await test('a name from Object.prototype is never a dismissal record', async () => {
  const { P } = loadPublic();
  for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    equal(P.__test.hiddenThisVisit(name), false, name + ' read back as dismissed');
  }
  await P.dismiss('constructor');
  equal(P.__test.hiddenThisVisit('constructor'), true, 'the real key was not recorded');
});

await test('the QR grid comes from the vendored encoder, or from nothing at all', async () => {
  const { P } = loadPublic();
  equal(P.__test.qrModules('anything'), null, 'a grid was produced with no encoder loaded');
  const withQr = loadPublic({
    qrcode: () => ({ addData() {}, make() {}, getModuleCount: () => 5, isDark: (r, c) => r === c || r + c === 4 })
  });
  const grid = withQr.P.__test.qrModules('https://minoodar.github.io/void/?visitor=' + 'a'.repeat(32));
  equal(grid.length, 5, 'wrong row count');
  equal(grid[0].length, 5, 'wrong column count');
  equal(grid[0][0], true, 'a dark module read as light');
  equal(grid[0][1], false, 'a light module read as dark');
  const big = loadPublic({ qrcode: () => ({ addData() {}, make() {}, getModuleCount: () => 61, isDark: () => true }) });
  equal(big.P.__test.qrModules('x'.repeat(400)), null, 'an oversized grid was accepted');
  const broken = loadPublic({ qrcode: () => { throw new Error('encoder missing'); } });
  equal(broken.P.__test.qrModules('x'), null, 'a throwing encoder was fatal');
});

/* ---------------- F. Chromium 70 floor ---------------- */

const publicPair = [
  { name: 'void-signals-public.js', source: publicSource },
  { name: 'void-signals-public.css', source: publicCss }
];
const publicJs = [{ name: 'void-signals-public.js', source: publicSource }];
const publicCssOnly = [{ name: 'void-signals-public.css', source: publicCss }];

await test('public JS avoids syntax newer than Chromium 70', async () => {
  match(/\?\./, 'optional chaining (Chrome 80)', publicPair);
  match(/\?\?/, 'nullish coalescing (Chrome 80)', publicPair);
  match(/\.replaceAll\(/, 'String.replaceAll (Chrome 85)', publicPair);
  match(/\.at\(/, 'Array/String.at (Chrome 92)', publicPair);
  match(/Object\.hasOwn\(/, 'Object.hasOwn (Chrome 93)', publicPair);
  match(/\.allSettled\(/, 'Promise.allSettled (Chrome 76)', publicPair);
  match(/\.matchAll\(/, 'String.matchAll (Chrome 74)', publicPair);
  match(/ResizeObserver/, 'ResizeObserver (Chrome 73)', publicPair);
  match(/IntersectionObserver/, 'IntersectionObserver stays unused', publicPair);
});

await test('public CSS avoids properties newer than Chromium 70', async () => {
  match(/\binset\s*:/, 'inset shorthand (Chrome 87)', publicCssOnly);
  match(/:has\(/, ':has() (Chrome 105)', publicCssOnly);
  match(/:is\(|:where\(/, ':is()/:where() (Chrome 88)', publicCssOnly);
  match(/[^-a-z]gap\s*:/, 'flex/grid gap (Chrome 84)', publicCssOnly);
  match(/[^-a-z]min\(|[^-a-z]max\(|[^-a-z]clamp\(/, 'math functions (Chrome 79)', publicCssOnly);
  match(/:focus-visible/, ':focus-visible (Chrome 86)', publicCssOnly);
  match(/aspect-ratio/, 'aspect-ratio (Chrome 88)', publicCssOnly);
  match(/overflow:\s*clip/, 'overflow:clip (Chrome 90)', publicCssOnly);
});

await test('backdrop-filter is never the only contrast', async () => {
  const i = publicCss.indexOf('backdrop-filter');
  assert(i > 0, 'expected a backdrop-filter rule');
  assert(publicCss.slice(i - 260, i).indexOf('@supports') >= 0, 'backdrop-filter must sit inside @supports');
  const block = publicCss.slice(publicCss.indexOf('dialog.vs-reveal'), i);
  assert(/background:\s*rgba\(/.test(block), 'the panel needs a solid fallback fill: ' + block);
});

await test('the dialog path degrades without showModal', async () => {
  assert(/typeof dlg\.showModal === 'function'/.test(publicSource), 'no showModal guard');
  assert(/vs-reveal--plain/.test(publicSource) && /vs-reveal--plain/.test(publicCss),
    'no non-modal fallback style');
});

/* ---------------- G. security boundaries ---------------- */

await test('signal text never reaches a markup parser', async () => {
  match(/innerHTML/, 'innerHTML in the public module', publicJs);
  match(/outerHTML/, 'outerHTML in the public module', publicJs);
  match(/insertAdjacentHTML/, 'insertAdjacentHTML in the public module', publicJs);
  match(/document\.write/, 'document.write in the public module', publicJs);
  match(/\beval\(/, 'eval in the public module', publicJs);
});

await test('the public layer holds no admin surface', async () => {
  match(/\/admin\//, 'admin endpoint in a public file', publicPair);
  match(/ADMIN_SECRET/, 'an admin secret in a public file', publicJs);
  match(/Authorization/, 'an authorization header in the public layer', publicJs);
  match(/Bearer/, 'a bearer credential in the public layer', publicPair);
  match(/X-Admin-Token/, 'an admin token header in the public layer', publicPair);
  /* Portable identity replaces the old "no persistent storage" rule, because a
     dismissal that survives a refresh has to survive something. The scope is the
     point: one handle, one key, holding exactly this browser's own token, while read
     state stays in sessionStorage. */
  const calls = publicSource.match(/\.(setItem|getItem|removeItem)\(\s*([A-Za-z_$][\w$]*)/g) || [];
  assert(calls.length >= 5, 'no storage calls were found at all: ' + calls.join(' | '));
  const strayKeys = calls.filter((call) => !/(TOKEN_KEY|READ_KEY)$/.test(call));
  equal(strayKeys.length, 0, 'storage call with an unexpected key: ' + strayKeys.join(' | '));
  equal((publicSource.match(/global\.localStorage/g) || []).length, 1, 'a second localStorage handle');
  equal((publicSource.match(/localStorage\.\w+/g) || []).length, 0, 'localStorage reached outside its accessor');
  assert(/var TOKEN_KEY = 'voidSignals\.visitor\.v1';/.test(publicSource), 'the token key is not the namespaced one');
  assert(!/localStorage[\s\S]{0,80}(body|title|message)/i.test(publicSource), 'message text reached persistent storage');
});

await test('every link the layer builds is a new tab without opener access', async () => {
  assert(/a\.target = '_blank'/.test(publicSource), 'links must open in a new tab');
  assert(/a\.rel = 'noopener noreferrer'/.test(publicSource), 'links must drop window.opener');
});

await test('admin CSS stays scoped to the admin root', async () => {
  /* Keyframe bodies are steps, not selectors; a naive split sees "to {" as one. */
  const css = stripComments(adminCss).replace(/@(-webkit-)?keyframes[^{]*\{[\s\S]*?\n\}/g, '');
  const rules = css.split('}').filter((b) => b.indexOf('{') > 0);
  const loose = rules.filter((b) => {
    const sel = b.slice(0, b.indexOf('{')).trim();
    return sel && sel.charAt(0) !== '@' && sel.indexOf('#void-admin-root') !== 0;
  });
  equal(loose.length, 0, 'unscoped admin selectors: ' + loose.map((b) => b.slice(0, 40)).join(' | '));
});

/* ---------------- H. the wiring ---------------- */

await test('index.html loads the public layer before void-admin.js', async () => {
  const pub = indexHtml.indexOf('void-signals-public.js');
  const adm = indexHtml.indexOf('src="void-admin.js');
  assert(pub > 0, 'public layer is not referenced by index.html');
  assert(indexHtml.indexOf('void-signals-api.js') > 0, 'public client is not referenced');
  assert(indexHtml.indexOf('void-signals-public.css') > 0, 'public stylesheet is not referenced');
  /* Deferred scripts run in document order, so the public copy exists by the time
     the admin bundle decides what to inject. */
  assert(pub < adm, 'the admin bundle would load its own copy first');
});

await test('the admin bundle skips a module the page already has', async () => {
  assert(/BUNDLE_GLOBALS/.test(adminSource), 'no dedupe map in void-admin.js');
  assert(/VoidSignalsApi/.test(adminSource) && /VoidSignalsAdminExtra/.test(adminSource),
    'dedupe map does not cover the real globals');
});

await test('every public tag carries a cache key', async () => {
  const tags = indexHtml.match(/(void-signals-(?:public|api)\.[a-z]+)\?v=([0-9a-z]+)/g) || [];
  equal(tags.length, 3, 'expected css + api + public, each versioned');
  for (const t of tags) assert(/[?&]v=\d{8}[a-z]?/.test(t), 'weak cache key: ' + t);
});

await test('the admin edit affordances survived into this diff', async () => {
  assert(/function setDetailOpen/.test(adminJs), 'no single writer for the detail row');
  assert(!/addEventListener\('click', onMessagesClick\);\s*\n\s*if \(hosts\.messages\)/.test(adminJs),
    'the duplicate host-level toggle may be back');
  assert(/rowAction\('Edit', 'edit'/.test(adminJs), 'the Active table lost its Edit action');
  assert(/aria-controls/.test(adminJs), 'the title button lost aria-controls');
});

/* ---------------- I. the layer against the real client envelope ----------------
   The browser suite found this layer reading r.value while the shared client
   resolves { ok, status, data }. Nothing else here would catch that, so the whole
   chain runs in one context: real void-signals-api.js in front of a scripted fetch. */

const FEED_PAYLOAD = {
  ok: true,
  version: 12,
  server_time: 1795700000,
  messages: [
    {
      id: 'bc30d9f543481df3cdde28de6a00b846', title: 'پیام تست',
      body: 'با این لینک میتوانید یک پادکست درجه یک را اضافه کنید ' +
        'https://minoodar.github.io/void/?follow=https%3A%2F%2Frss.com%2Fpodcasts%2Fdivan-khial%2F',
      category: 'event', importance: 'important', type: 'important',
      published_at: 1795690000, expires_at: null, profile_id: null, metadata: { lang: 'fa' }
    },
    {
      id: '1111111111111111111111111111aaaa', title: 'Release notes',
      body: 'Two lines.\nSecond with (parens) https://en.wikipedia.org/wiki/Void_(astronomy) end.',
      category: 'release', importance: 'important', type: 'important',
      published_at: 1795691000, expires_at: 1795800000, profile_id: 'p-gold', metadata: {}
    },
    {
      id: '7295d5b6b259591901a8ae9201cc6c6b', title: 'تست 2', body: 'این یک پیام تست است',
      category: 'general', importance: 'ambient', type: 'ambient',
      published_at: 1795692000, expires_at: null, profile_id: null, metadata: {}
    }
  ],
  profiles: {
    'p-base': {
      id: 'p-base', name: 'Base', version: 1,
      settings: { size: 1, glow: 1, style: 'spark', color: 'gold', preset: 'organic' }
    },
    'p-gold': {
      id: 'p-gold', name: 'Gold', version: 2,
      settings: { size: 1.4, glow: 1.5, style: 'bloom', color: 'ember' }
    }
  },
  assignments: { global: 'p-base', byCategory: { release: 'p-gold' }, byImportance: {} }
};

async function loadBoth(opts) {
  const want = opts || {};
  const dom = makeDom();
  const session = new Map();
  const local = new Map(want.stored ? Object.entries(want.stored) : []);
  const calls = [];
  const requests = [];
  const history = [];
  const states = [];
  const winListeners = {};
  /* Enough of a MutationObserver to prove the layer watches for the container and
     lets go of it on stop(). Real mutation delivery is the browser suite's job. */
  const observers = [];
  function FakeObserver(cb) {
    const self = this;
    self.cb = cb;
    self.active = false;
    observers.push(self);
    self.observe = function (target, opts) {
      self.target = target;
      self.opts = opts;
      self.active = true;
    };
    self.disconnect = function () { self.active = false; };
  }
  const musicRoot = want.galaxy ? dom.document.createElement('div') : null;
  if (musicRoot) {
    musicRoot.id = 'void-music-root';
    dom.body.appendChild(musicRoot);
    dom.document.getElementById = (id) => (id === 'void-music-root' ? musicRoot : null);
  }
  /* A page with a controllable clock can hold the transfer countdown still long enough
     to read it, and fire its ticks on demand. Pages without one keep the stub timers
     the rest of this file was written against. */
  const timers = new Map();
  const timerLog = { armed: [], cleared: [] };
  let timerSeq = 0;
  function armTimer(kind) {
    return function (fn, ms) {
      const id = kind + (++timerSeq);
      timers.set(id, { fn: fn, ms: ms });
      timerLog.armed.push({ id: id, ms: ms });
      return id;
    };
  }
  function disarmTimer(id) {
    timers.delete(id);
    timerLog.cleared.push(id);
  }
  const env = {
    console, URL, TextEncoder,
    /* The layer arms a 90 s poll and per-message expiry timers; a vm context
       shares the host event loop, so real timers here would keep the suite
       alive for hours. Nothing under test depends on a timer firing. */
    setTimeout: want.clock ? armTimer('t') : () => 0,
    clearTimeout: want.clock ? disarmTimer : () => {},
    setInterval: want.clock ? armTimer('i') : () => 0,
    clearInterval: want.clock ? disarmTimer : () => {},
    fetch: (url, init) => {
      calls.push(String(url));
      requests.push({ url: String(url), init: init || {} });
      if (typeof want.respond === 'function') {
        const answered = want.respond(String(url), init || {});
        const reply = () => Promise.resolve({
          status: answered && answered.status ? answered.status : 200,
          text: async () => JSON.stringify(answered && answered.body ? answered.body : {})
        });
        /* A rule may hold an answer back (`lag`, milliseconds on a real timer — the
           layer’s own setTimeout is stubbed to nothing here), refuse it outright
           (`reject`), or never answer at all (`hangs`). Those are the three shapes the
           re-read took in Production: late, refused, and one that simply stopped, which
           is the one the transport has no timeout for. */
        if (answered && answered.hangs) return new Promise(function () {});
        if (answered && answered.reject) {
          return new Promise(function (_res, rej) {
            const fail = () => rej(new Error(String(answered.reject)));
            if (answered.lag) globalThis.setTimeout(fail, answered.lag); else fail();
          });
        }
        if (answered && answered.lag) {
          return new Promise(function (res) { globalThis.setTimeout(() => res(reply()), answered.lag); });
        }
        return reply();
      }
      const body = /\/signals\/version$/.test(String(url))
        ? { ok: true, version: FEED_PAYLOAD.version }
        : /\/signals\/messages\?/.test(String(url))
          ? { ok: true, version: FEED_PAYLOAD.version, messages: FEED_PAYLOAD.messages }
          : FEED_PAYLOAD;
      return Promise.resolve({ status: 200, text: async () => JSON.stringify(body) });
    },
    location: { search: want.search || '', href: want.href || 'https://minoodar.github.io/void/' },
    history: {
      state: want.historyState === undefined ? null : want.historyState,
      replaceState: (entry, title, url) => {
        history.push(String(url));
        states.push(entry);
      }
    },
    sessionStorage: {
      getItem: (k) => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, String(v)),
      removeItem: (k) => session.delete(k)
    },
    document: dom.document,
    innerWidth: 1280,
    innerHeight: 720,
    matchMedia: () => ({ matches: false }),
    MutationObserver: FakeObserver,
    addEventListener: (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); },
    removeEventListener: (ev, fn) => {
      const l = winListeners[ev] || [];
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
    },
    __VOID_API_BASE__: 'https://worker.test'
  };
  /* Only a page that was given a store has one: the tests that say nothing about
     identity must go on seeing the same environment they were written against. */
  if (want.stored) {
    env.localStorage = {
      getItem: (k) => (local.has(k) ? local.get(k) : null),
      setItem: (k, v) => local.set(k, String(v)),
      removeItem: (k) => local.delete(k)
    };
  }
  if (want.qrcode) env.qrcode = want.qrcode;
  /* A page with the podcast transfer module on it. Tests that say nothing about a shelf go on
     not having one, which is also the honest shape of the question: the layer has to work on a
     build where this module never arrived. */
  if (want.shelf) env.VoidPodcastTransfer = want.shelf;
  if (want.clock) {
    const clock = want.clock;
    const HostDate = Date;
    env.Date = class extends HostDate {
      static now() { return clock.now; }
    };
  }
  env.window = env;
  env.globalThis = env;
  vm.createContext(env);
  vm.runInContext(apiSource, env);
  vm.runInContext(publicSource, env);
  await env.VoidSignalsPublic.refresh();
  return {
    env, dom, musicRoot, observers, P: env.VoidSignalsPublic, calls, requests, history, states, local,
    timers, timerLog,
    transferTimers: () => Array.from(timers.values()).filter((t) => t.ms === 1000),
    fire: () => observers.forEach((o) => { if (o.active) o.cb([]); }),
    fireWindow: (ev, detail) => (winListeners[ev] || []).slice()
      .forEach((fn) => fn(detail || { type: ev, target: env, preventDefault() {}, stopPropagation() {} }))
  };
}

function nodeWith(dom, cls) {
  return dom.created.filter((n) => (' ' + n.className + ' ').indexOf(' ' + cls + ' ') >= 0);
}

function click(node) {
  (node.listeners.click || []).slice().forEach((fn) => {
    fn({ target: node, preventDefault() {}, stopPropagation() {} });
  });
}

function hostOf(dom) {
  return dom.body.children.filter((n) => n.id === 'void-signals-layer')[0];
}

await test('the layer prefers the existing Galaxy container over the body', async () => {
  const { musicRoot, observers, P } = await loadBoth({ galaxy: true });
  const host = musicRoot.children.filter((n) => n.id === 'void-signals-layer')[0];
  assert(host, 'the host was mounted inside #void-music-root');
  assert(!/vs-layer--body/.test(host.className), 'the body fallback class is not used');
  equal(host.hidden, false, 'a layer with stars is revealed');
  equal(host.children.length, 3, 'the stars live in that host');
  equal(observers.length, 0, 'a layer already in place watches nothing');
  P.stop();
  assert(!musicRoot.children.length, 'stop() removes only our own node');
});

await test('without the Galaxy container the body fallback still works', async () => {
  const { dom, P } = await loadBoth();
  const host = hostOf(dom);
  assert(host, 'the host fell back to the body');
  assert(/vs-layer--body/.test(host.className), 'the fallback class is set');
  P.stop();
});

/* The shell builds #void-music-root the first time the Galaxy view opens, which
   is after DOMContentLoaded. A body-level layer then sits under that root (z-index
   1000) and stops taking clicks, so the watcher has to move it. */
await test('a Galaxy container built after boot reclaims the layer', async () => {
  const { dom, observers, fire, P } = await loadBoth();
  const host = hostOf(dom);
  equal(P.counts().mount, 'body', 'the layer started on the body fallback');
  equal(observers.length, 1, 'start() watches the body for the container');
  assert(observers[0].active && observers[0].target === dom.body, 'watching body childList');
  const musicRoot = dom.document.createElement('div');
  musicRoot.id = 'void-music-root';
  dom.body.appendChild(musicRoot);
  dom.document.getElementById = (id) => (id === 'void-music-root' ? musicRoot : null);
  fire();
  equal(P.counts().mount, 'galaxy', 'the watcher moved it without waiting for the next poll');
  equal(host.parentNode, musicRoot, 'the host is now a child of the container');
  assert(!/vs-layer--body/.test(host.className), 'and the fallback class is gone');
  equal(musicRoot.children.filter((n) => n.id === 'void-signals-layer').length, 1, 'one host, not two');
  equal(host.children.length, 3, 'the stars travelled with it');
  equal(observers[0].active, false, 'the watcher stands down once the layer is in place');
  fire();
  equal(musicRoot.children.length, 1, 'a later body mutation adds nothing');
  P.stop();
  equal(observers.length, 1, 'stop() has no observer left to release');
  equal(P.counts().mount, 'none', 'stop() forgets the mount');
});

await test('a Worker payload becomes stars through the shared client', async () => {
  const { env, dom, P, calls } = await loadBoth();
  const counts = P.counts();
  equal(counts.errors, 0, 'no error recorded: ' + counts.lastError);
  equal(counts.eligible, 3, 'eligible taken from the payload');
  equal(counts.version, 12, 'version read from the payload');
  const host = hostOf(dom);
  assert(host, 'the layer host is in the body');
  const ids = host.children.map((n) => n.attrs['data-signal-id']).sort();
  equal(ids.join(','), FEED_PAYLOAD.messages.map((m) => m.id).sort().join(','), 'star ids follow the feed');
  assert(calls.some((u) => /\/signals\/state\?limit=40$/.test(u)), 'boot used the combined state endpoint');
  P.stop();
  assert(!hostOf(dom), 'stop() takes the host out of the body');
  const after = env.VoidSignalsPublic.counts();
  equal(after.eligible, 0, 'stop() empties the item set');
  equal(after.placed, 0, 'nothing is left placed');
  assert(!after.revealed, 'no surface stays open after stop()');
});

await test('the profile the Worker ships reaches the star tokens', async () => {
  const { dom, P } = await loadBoth();
  const host = hostOf(dom);
  equal(host.attrs['data-color'], 'gold', 'the global profile sets the layer baseline');
  equal(host.style.props['--ss-size'], '1', 'global size written once on the host');
  const star = host.children.filter((n) => n.attrs['data-signal-id'] === '1111111111111111111111111111aaaa')[0];
  equal(star.attrs['data-style'], 'bloom', 'style came from the category profile');
  equal(star.style.props['--ss-size'], '1.4', 'the override is written on the star');
  equal(star.style.props['--ss-a'], '#f0b072', 'ember came through as the token pair');
  const plain = host.children.filter((n) => n.attrs['data-signal-id'] === '7295d5b6b259591901a8ae9201cc6c6b')[0];
  equal(plain.attrs['data-style'], 'spark', 'an unmatched message keeps the global profile');
  assert(!plain.style.props['--ss-size'], 'and writes no duplicate tokens');
  P.stop();
});

await test('opening a star from that payload builds a safe clickable link', async () => {
  const { dom, P } = await loadBoth();
  assert(P.open('bc30d9f543481df3cdde28de6a00b846'), 'open reported success');
  const dlg = dom.created.filter((n) => n.className.indexOf('vs-reveal') === 0)[0];
  assert(dlg, 'a reveal surface was built');
  const layerHost = hostOf(dom);
  assert(dlg.parentNode === layerHost.parentNode, 'the reveal is a sibling of the layer host in the same container');
  assert(dlg.parentNode !== layerHost, 'never inside the layer itself, which is pointer-events:none');
  equal(dom.created.filter((n) => n.tagName === 'H2')[0].textContent, 'پیام تست');
  const links = dom.created.filter((n) => n.tagName === 'A');
  equal(links.length, 1, 'one anchor for the one URL in that body');
  equal(links[0].href, 'https://minoodar.github.io/void/?follow=https%3A%2F%2Frss.com%2Fpodcasts%2Fdivan-khial%2F');
  equal(links[0].target, '_blank');
  equal(links[0].rel, 'noopener noreferrer');
  equal(P.readState('bc30d9f543481df3cdde28de6a00b846'), true, 'opening marks it read');
  P.close();
  P.stop();
});

/* The one browser run could not teach: Music Mode routes keydown on document in the
   capture phase (void-music.js:2955), so a bare Escape never reaches the dialog and the
   router leaves Music Mode instead. The reveal has to claim it on the window first, and
   only a bare Escape, or every other shell shortcut goes with it. */
await test('the reveal claims a bare Escape on the window before the Music Mode router', async () => {
  const { env, P } = await loadBoth();
  const added = [], removed = [];
  env.addEventListener = function (ev, fn, cap) { added.push([ev, fn, !!cap]); };
  env.removeEventListener = function (ev, fn, cap) { removed.push([ev, fn, !!cap]); };
  const fire = (props) => {
    let prevented = 0, stopped = 0;
    added.filter((r) => r[0] === 'keydown').forEach((r) => r[1].call(env, Object.assign({
      ctrlKey: false, metaKey: false, altKey: false,
      preventDefault: () => { prevented++; },
      stopPropagation: () => { stopped++; }
    }, props)));
    return { prevented, stopped, keys: added.filter((r) => r[0] === 'keydown').length };
  };
  P.open('bc30d9f543481df3cdde28de6a00b846');
  const owner = added.filter((r) => r[0] === 'keydown');
  equal(owner.length, 1, 'exactly one keydown owner per open reveal');
  equal(owner[0][2], true, 'bound in the capture phase, the only phase ahead of document capture');
  const esc = fire({ key: 'Escape' });
  equal(esc.prevented, 1, 'a bare Escape is claimed so the router never runs');
  equal(esc.stopped, 1, 'and propagation is halted at the window');
  assert(!P.instance().reveal, 'the first Escape closes the reveal');
  P.open('7295d5b6b259591901a8ae9201cc6c6b');
  equal(fire({ key: 'm' }).prevented, 0, 'other shortcuts are left to the shell');
  assert(!!P.instance().reveal, 'and the surface stays open for them');
  equal(fire({ key: 'Escape', ctrlKey: true }).prevented, 0, 'a modified Escape is not ours');
  assert(!!P.instance().reveal, 'so the reveal survives it');
  P.close();
  const off = removed.filter((r) => r[0] === 'keydown');
  equal(off.length, added.filter((r) => r[0] === 'keydown').length,
    'every window listener the reveal bound was released, one per open');
  assert(off.length > 0 && off.every((r) => r[2]), 'each released with the capture flag it was bound with');
  P.stop();
  equal(removed.filter((r) => r[0] === 'keydown').length,
    added.filter((r) => r[0] === 'keydown').length, 'nothing left dangling after stop()');
});

await test('the layer reads the client envelope from one field only', async () => {
  assert(!/r\.value|result\.value/.test(publicSource),
    'the client resolves { ok, status, data }; reading .value yields undefined');
  assert(/r\.data/.test(publicSource), 'no envelope read found at all');
});

/* Additions the two floor gates above do not cover: the mount watcher has to be
   feature-guarded, and globalThis (Chrome 71) is only ever reached in the footer. */
await test('the mount watcher and the module footer stay on the floor', async () => {
  assert(/global\.MutationObserver &&/.test(publicSource), 'the container watcher is feature-guarded');
  assert(!/structuredClone/.test(publicSource), 'structuredClone (Chrome 98)');
  const gti = publicSource.split('\n').filter((l) => l.indexOf('globalThis') !== -1);
  equal(gti.length, 1, 'globalThis (Chrome 71) appears only in the UMD footer');
  assert(/typeof window !== 'undefined' \? window : globalThis/.test(gti[0] || ''),
    'and only as the non-browser fallback: ' + String(gti[0]).trim());
});

/* ---------------- I4. admin public-feed bookkeeping ---------------- */

/* The guard is the whole of fix A, so it is tested as shipped code: the function is
   lifted verbatim out of void-signals-admin.js and run against the same st shape the
   module builds. Nothing here reimplements the rule it checks. */
function adminFn(name) {
  const at = adminJs.indexOf('function ' + name + '(');
  if (at === -1) throw new Error(name + ' is not in void-signals-admin.js');
  let depth = 0;
  for (let i = adminJs.indexOf('{', at); i < adminJs.length; i++) {
    if (adminJs[i] === '{') depth++;
    else if (adminJs[i] === '}') {
      depth--;
      if (depth === 0) return adminJs.slice(at, i + 1);
    }
  }
  throw new Error('unbalanced braces while reading ' + name);
}

function feedKeeper() {
  const st = { publicIds: [], publicFeedOk: false };
  const ctx = vm.createContext({ st, Object });
  vm.runInContext(adminFn('applyPublicFeed') + '\nthis.run = applyPublicFeed;', ctx);
  /* Mirrors what void-signals-api.js actually resolves for a healthy feed: the worker
     answers every /signals/messages with ok, version and a messages list. */
  return {
    st,
    run: (res) => ctx.run(res),
    ok: (messages) => ({ ok: true, status: 200, data: { version: 4, messages } })
  };
}

await test('a successful feed populates the ids and marks the read fresh', async () => {
  const k = feedKeeper();
  equal(k.run(k.ok([{ id: 'aaa' }, { id: 'bbb' }])), true, 'a valid feed must be accepted');
  equal(k.st.publicIds.join(','), 'aaa,bbb');
  equal(k.st.publicFeedOk, true);
});

await test('a later failed read keeps the last known ids', async () => {
  const k = feedKeeper();
  k.run(k.ok([{ id: 'aaa' }, { id: 'bbb' }]));
  for (const bad of [{ ok: false, status: 0, error: 'network' }, { ok: false, status: 403 },
    { ok: false, status: 200, data: null }, undefined, null]) {
    equal(k.run(bad), false, 'a refused feed must not count as a read');
    equal(k.st.publicIds.join(','), 'aaa,bbb', JSON.stringify(bad) + ' cleared the preserved ids');
    equal(k.st.publicFeedOk, false, JSON.stringify(bad) + ' left the ids marked fresh');
  }
});

await test('a successful empty feed clears the ids', async () => {
  const k = feedKeeper();
  k.run(k.ok([{ id: 'aaa' }]));
  equal(k.run(k.ok([])), true, 'an empty feed is still a successful read');
  equal(k.st.publicIds.length, 0);
  equal(k.st.publicFeedOk, true, 'the panel has to be allowed to say the feed is empty');
});

await test('a malformed response never masquerades as a successful empty feed', async () => {
  const k = feedKeeper();
  k.run(k.ok([{ id: 'aaa' }, { id: 'bbb' }]));
  /* A 200 with ok:true is not by itself a feed. void-signals-api.js does normalize a
     missing list to [], so what the guard can require — and what the worker always
     supplies (worker/letters/worker.js:2138-2142 answers version and messages together) —
     is a version alongside a real list. Without both, the ids stay as they were. */
  const shapeless = [
    { ok: true, status: 200, data: {} },
    { ok: true, status: 200, data: { version: 9 } },
    { ok: true, status: 200, data: { messages: [] } },
    { ok: true, status: 200, data: { version: 9, messages: 'aaa,bbb' } },
    { ok: true, status: 200, data: { version: 9, messages: { 0: { id: 'aaa' } } } },
    { ok: true, status: 200, data: { version: 9, messages: null } },
    { ok: true, status: 200, data: null }
  ];
  for (const res of shapeless) {
    equal(k.run(res), false, 'accepted a non-feed payload: ' + JSON.stringify(res));
    equal(k.st.publicIds.join(','), 'aaa,bbb', 'a non-feed payload emptied the ids');
    equal(k.st.publicFeedOk, false, 'a non-feed payload was recorded as a read');
  }
  /* The boundary, stated rather than assumed: version + an empty list is the worker's own
     answer for "nothing eligible", so it is a confirmed empty feed and does clear. */
  equal(k.run({ ok: true, status: 200, data: { version: 9, messages: [] } }), true);
  equal(k.st.publicIds.length, 0);
  /* Entries without an id are skipped rather than becoming undefined pills. */
  equal(k.run({ ok: true, status: 200, data: { version: 4, messages: [{ id: 'ccc' }, null, {}, { id: 'ddd' }] } }), true);
  equal(k.st.publicIds.join(','), 'ccc,ddd');
});

await test('recovery after a failed read refreshes the set', async () => {
  const k = feedKeeper();
  k.run(k.ok([{ id: 'aaa' }]));
  k.run({ ok: false, status: 503 });
  equal(k.run(k.ok([{ id: 'eee' }, { id: 'fff' }])), true, 'the healthy feed was ignored');
  equal(k.st.publicIds.join(','), 'eee,fff', 'stale ids survived a confirmed fresh read');
  equal(k.st.publicFeedOk, true);
});

await test('both admin feed readers route through the guard, no inline clearing is left', async () => {
  const code = stripComments(adminJs);
  const assigns = code.split('\n').filter((l) => /st\.publicIds\s*=/.test(l));
  equal(assigns.length, 2, 'the ids are written by the guard and by reset() only: ' +
    assigns.map((l) => l.trim()).join(' | '));
  assert(/st\.publicIds = \[\];\s*\n\s*st\.publicFeedOk = false;/.test(code),
    'reset() must drop the preserved ids and the freshness flag together');
  equal((code.match(/applyPublicFeed\(res\[1\]\)/g) || []).length, 2,
    'the messages refresh and the overview entry both consult the guard');
  equal((code.match(/data\.messages/g) || []).length, 1,
    'the feed envelope is unwrapped in one place only: the guard');
  assert(!/data\.messages\.map/.test(code),
    'a mapped read of the envelope is the shape that cleared the ids before');
  assert(!/feed\.ok \? /.test(code), 'a failed feed read must not fall through to an empty list');
});

await test('admin copy describes the galaxy feed, never a visitor notification center', async () => {
  for (const f of [{ name: 'void-signals-admin.js', source: adminJs },
    { name: 'index.html', source: indexHtml }]) {
    match(/notification\s*[- ]?\s*center|notification\s*[- ]?\s*centre/i,
      'claims a public notification surface that does not exist in this release', [f]);
  }
  assert(/these are the message ids the public galaxy is showing visitors:/.test(adminJs),
    'the fresh-feed hint no longer names the public galaxy as the consumer of these ids');
  assert(/The last public feed read failed/.test(adminJs),
    'a preserved-but-unconfirmed id list has to be labelled stale');
  assert(/The public feed is empty: visitors currently see no signals\./.test(adminJs) &&
    /has not been read successfully yet/.test(adminJs),
    'emptiness may only be stated after a confirmed read, otherwise the panel says unknown');
  /* The admin section keeps its own name; it must not be described as visitor-facing. */
  assert(/'Notification management'/.test(adminJs),
    'the admin section is still called Notification management (an admin tool, not a public surface)');
});

/* ---------------- J. the shelf on a transfer: what may be claimed, and when ----------------
   The corrections this section covers are all questions about a promise: whether the visitor's
   answer waits for a request the transport has no timeout for, whether a page repeats a promise
   the Worker never made, and whether "I could not look" is being reported as "there is nothing
   here". None of that needs a browser to be asked precisely. */

const SHELF = { schemaVersion: 1, shows: { 'feed-1a2b3c4d': { title: 'Divan', feedUrl: 'https://rss.example.org/f.xml' } } };
const QR_STUB = () => () => ({ addData() {}, make() {}, getModuleCount: () => 21, isDark: () => false });
const IMPORT_SHELF = { status: 200, body: Object.assign({}, IMPORT_MINT.body, { podcast_library: SHELF }) };

function shelfStub(over) {
  const w = over || {};
  const log = { collected: 0, wrote: 0, holds: 0, clears: 0 };
  let held = null;
  const answer = w.collect === undefined ? { ok: true, payload: SHELF, reason: 'sent', shows: 1, signature: 'ab'.repeat(32) } : w.collect;
  return {
    log: log,
    held: () => held,
    collect: function () {
      log.collected++;
      if (answer === 'throw') throw new Error('probe: collect exploded');
      if (answer === 'reject') return Promise.reject(new Error('probe: collect rejected'));
      return Promise.resolve(answer);
    },
    restore: function () {
      log.wrote++;
      return w.write === false ? Promise.resolve({ ok: false, error: 'no-store' })
        : Promise.resolve({ ok: true, added: { shows: 1, episodes: 0 } });
    },
    setPending: function (p) { log.holds++; held = p; },
    clearPending: function () { log.clears++; held = null; },
    pending: function () { return held; }
  };
}

function lastBody(page, path) {
  const hits = page.requests.filter((q) => {
    const re = new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
    return re.test(q.url);
  });
  if (!hits.length) return null;
  try { return JSON.parse(hits[hits.length - 1].init.body); } catch (e) { return null; }
}

function noteOf(page) {
  /* The warning paragraph shares the note class, so the sentence about what a scan carries is
     found by excluding it rather than by counting nodes. */
  const all = nodeWith(page.dom, 'vs-transfer__note')
    .filter((n) => (' ' + n.className + ' ').indexOf('vs-transfer__warn') < 0);
  return String(all.length ? all[all.length - 1].textContent : '');
}

async function scanWith(shelf, rules) {
  const page = await loadBoth(Object.assign({
    href: 'https://minoodar.github.io/void/#visitor=' + SCAN_CODE,
    stored: {}, shelf: shelf
  }, rules ? { respond: scanAnswers(rules).respond } : {}));
  await settle();
  await settle();
  return page;
}

async function exportWith(shelf, answer) {
  const page = await loadBoth({
    stored: { [KEY]: TOK }, shelf: shelf, qrcode: QR_STUB(),
    respond: scanAnswers({ export: answer }).respond
  });
  const r = await page.P.exportIdentity(true);
  await settle();
  return { page: page, r: r, note: noteOf(page), body: lastBody(page, '/signals/visitor/export') };
}

await test('a scan is confirmed on the write it proved, not on an acknowledgement the cloud never returns', async () => {
  const shelf = shelfStub();
  const page = await scanWith(shelf, { library: { hangs: true }, import: IMPORT_SHELF });
  equal(shelf.log.wrote, 1, 'the library was never written to this device');
  equal(titleOf(page.dom), 'Linked',
    'a request that never answered decided whether the visitor was told their scan worked');
  assert(/podcasts came with it/i.test(linesOf(page.dom)), 'the answer says nothing about the shows: ' + linesOf(page.dom));
  equal(shelf.log.clears, 0, 'a confirmation that never came back released the held payload');
  equal(shelf.log.holds, 0, 'a write that succeeded was recorded as a failure');
  page.P.stop();
});

await test('the acknowledgement is still sent, and one the cloud refuses puts the payload back', async () => {
  const shelf = shelfStub();
  const page = await scanWith(shelf, { library: { status: 503, body: { ok: false, error: 'unavailable' } }, import: IMPORT_SHELF });
  const ack = lastBody(page, '/signals/visitor/library');
  equal(ack && ack.action, 'ack', 'no confirmation was ever attempted: the cloud copy would outlive the transfer');
  equal(titleOf(page.dom), 'Linked', 'a refused confirmation changed the answer the visitor was given');
  equal(shelf.log.holds, 1, 'a confirmation the cloud refused left the payload released');
  equal(shelf.log.clears, 0, 'the payload was cleared on a refusal');
  page.P.stop();
});

await test('a confirmed write is what tells the cloud to let go of the shelf', async () => {
  const shelf = shelfStub();
  const page = await scanWith(shelf, { import: IMPORT_SHELF });
  equal(titleOf(page.dom), 'Linked', 'the scan did not land');
  equal(lastBody(page, '/signals/visitor/library').action, 'ack', 'no confirmation was sent');
  equal(shelf.log.clears, 1, 'an accepted confirmation left the payload held');
  equal(shelf.log.holds, 0, 'a successful confirmation was treated as a failure');
  page.P.stop();
});

await test('a write that failed still holds the payload and still says so instead of claiming shows', async () => {
  const shelf = shelfStub({ write: false });
  const page = await scanWith(shelf, { import: IMPORT_SHELF });
  equal(titleOf(page.dom), 'Linked', 'a failed write was allowed to fail the link');
  assert(/could not be written/i.test(linesOf(page.dom)), 'the answer hides the failed write: ' + linesOf(page.dom));
  equal(lastBody(page, '/signals/visitor/library'), null, 'a write this device cannot prove was confirmed anyway');
  equal(shelf.log.holds, 1, 'nothing was left behind for the next load to retry');
  page.P.stop();
});

await test('the exporting page claims shows only when the Worker says it took them', async () => {
  const legacy = await exportWith(shelfStub(), {
    status: 201, body: { ok: true, transfer_code: SCAN_CODE, expires_at: 1795700000, server_time: 1795699000 }
  });
  assert(legacy.body && legacy.body.podcast_library, 'a device with shows stopped sending them');
  assert(!/podcast shelf/i.test(legacy.note), 'the page advertised shows an older Worker never accepted: ' + legacy.note.slice(-70));

  const unattached = await exportWith(shelfStub(), {
    status: 201, body: { ok: true, transfer_code: SCAN_CODE, expires_at: 1795700000, server_time: 1795699000,
      podcast: { attached: false, reason: 'unavailable' } }
  });
  assert(!/podcast shelf/i.test(unattached.note), 'the page advertised a shelf the cloud refused to hold');

  const taken = await exportWith(shelfStub(), {
    status: 201, body: { ok: true, transfer_code: SCAN_CODE, expires_at: 1795700000, server_time: 1795699000,
      podcast: { attached: true, shows: 2 } }
  });
  assert(/2 shows on your podcast shelf/.test(taken.note), 'a Worker that took the shelf is not repeated: ' + taken.note.slice(-70));
});

await test('a device that could not read its shelf asks for silence, not for deletion', async () => {
  const blind = await exportWith(shelfStub({ collect: { ok: false, reason: 'unavailable', shows: 0 } }), null);
  equal(blind.body && blind.body.podcast_library, undefined, 'a blind device sent a library');
  equal(blind.body && blind.body.library_state, 'unavailable', 'a blind device said nothing, which the cloud reads as permission to clear');
  assert(!/podcast shelf/i.test(blind.note), 'a blind device promised shows: ' + blind.note.slice(-70));

  const threw = await exportWith(shelfStub({ collect: 'throw' }), null);
  equal(threw.body && threw.body.library_state, 'unavailable', 'a collect that exploded was reported as an empty library');

  const empty = await exportWith(shelfStub({ collect: { ok: true, payload: null, reason: 'empty', shows: 0 } }), null);
  equal(empty.body && empty.body.library_state, undefined, 'a device that looked and found nothing asked for the unavailable answer');
  assert(empty.body && Object.keys(empty.body).length === 0, 'an empty shelf sent something: ' + JSON.stringify(empty.body));

  const missing = await exportWith(null, null);
  equal(missing.body && missing.body.library_state, 'unavailable',
    'a page whose transfer module never arrived was allowed to retire the shelf its owner filed');
});

await test('the identity panel promises a shelf only as a possibility', async () => {
  assert(/when Void can carry them/i.test(identitySource),
    'the panel still tells every visitor their shows move with the code, whatever the backend can do');
  assert(!/Your podcast shows move with it\./.test(identitySource),
    'the unconditional sentence is back: ' + (identitySource.match(/A one-time code[^']*/) || [''])[0]);
});

console.log('\n' + passed + '/' + (passed + failed) + ' checks passed');
if (failed) {
  console.log('FAILURES:');
  for (const f of failures) console.log('- ' + f);
  process.exitCode = 1;
}
