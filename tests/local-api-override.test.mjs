/* Void — the local API override may only be chosen by a loopback page.
 *
 * The boot script in index.html is executed for real, once per hostname, and the
 * page's own transport files are loaded into the same context so the checks cover
 * what actually decides where the Visitor token and the Admin Bearer go.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const bootMatch = /<script>([\s\S]*?__VOID_API_BASE__[\s\S]*?)<\/script>/.exec(html);
if (!bootMatch) throw new Error('index.html carries no API base boot script');
const boot = bootMatch[1];

const PROD_BASE = 'https://void-galaxy-letters.minoodar.workers.dev';
const LOCAL_BASE = 'http://127.0.0.1:8787';
const TOKEN = 'a'.repeat(64);

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (e) {
    failures.push(name + ': ' + (e && e.message ? e.message : e));
    console.log('FAIL ' + name + ' — ' + (e && e.message ? e.message : e));
  }
}

function equal(actual, expected, label) {
  if (actual !== expected) throw new Error(label + ' (got ' + JSON.stringify(actual) + ')');
}

async function asyncCheck(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (e) {
    failures.push(name + ': ' + (e && e.message ? e.message : e));
    console.log('FAIL ' + name + ' — ' + (e && e.message ? e.message : e));
  }
}

/* A page as the boot script sees it: location supplies the hostname and search,
   and window is the same object the page's globals are read from. */
function makePage(host, search, prior) {
  const win = {
    location: { hostname: host, search: search },
    document: { title: '', write() {} }
  };
  win.window = win;
  if (prior !== undefined) win.__VOID_API_BASE__ = prior;
  vm.createContext(win);
  vm.runInContext(boot, win, { filename: 'index.html#boot' });
  return win;
}

function loadInto(win, file) {
  vm.runInContext(readFileSync(join(root, file), 'utf8'), win, { filename: file });
}

function captureFetch(win) {
  const calls = [];
  win.fetch = function (url, init) {
    calls.push({ url: String(url), init: init || {} });
    return Promise.resolve({
      status: 200,
      text: function () { return Promise.resolve('{"ok":true}'); }
    });
  };
  return calls;
}

/* ---------------- the approved hosts keep their dev behaviour ---------------- */

check('http://localhost with ?local-api=1 may point at the local worker', () => {
  const p = makePage('localhost', '?local-api=1');
  equal(p.__VOID_API_BASE__, LOCAL_BASE, 'base');
  equal(p.__VOID_LOCAL_API__, true, 'flag');
});

check('http://127.0.0.1 with ?local-api=1 may point at the local worker', () => {
  const p = makePage('127.0.0.1', '?local-api=1');
  equal(p.__VOID_API_BASE__, LOCAL_BASE, 'base');
  equal(p.__VOID_LOCAL_API__, true, 'flag');
});

check('http://[::1] with ?local-api=1 may point at the local worker', () => {
  const p = makePage('[::1]', '?local-api=1');
  equal(p.__VOID_API_BASE__, LOCAL_BASE, 'base');
  equal(p.__VOID_LOCAL_API__, true, 'flag');
});

check('an approved host with no parameter keeps the deployed Worker', () => {
  const p = makePage('localhost', '');
  equal(p.__VOID_API_BASE__, '', 'base');
  equal(p.__VOID_LOCAL_API__, false, 'flag');
});

check('a loopback page that pre-set a base (the preview shim) keeps it', () => {
  const p = makePage('127.0.0.1', '', 'http://127.0.0.1:8991/__sim');
  equal(p.__VOID_API_BASE__, 'http://127.0.0.1:8991/__sim', 'base');
});

/* ---------------- production refuses the override ---------------- */

check('https://minoodar.github.io with ?local-api=1 is refused', () => {
  const p = makePage('minoodar.github.io', '?local-api=1');
  equal(p.__VOID_API_BASE__, '', 'base');
  equal(p.__VOID_LOCAL_API__, false, 'flag');
});

check('production with a pre-existing base is refused', () => {
  const p = makePage('minoodar.github.io', '?local-api=1', LOCAL_BASE);
  equal(p.__VOID_API_BASE__, '', 'base');
});

check('production without the parameter keeps production configuration', () => {
  const p = makePage('minoodar.github.io', '');
  equal(p.__VOID_API_BASE__, '', 'base');
  equal(p.__VOID_LOCAL_API__, false, 'flag');
});

check('production refuses with the parameter spelled true', () => {
  const p = makePage('minoodar.github.io', '?admin=true&local-api=true');
  equal(p.__VOID_API_BASE__, '', 'base');
});

/* ---------------- hostnames are matched exactly, never by suffix ---------------- */

for (const host of ['localhost.evil.example', 'notlocalhost', '127.0.0.1.nip.io', '::1', '[::1].evil.example', 'minoodar.github.io']) {
  check('host ' + host + ' is not treated as loopback', () => {
    const p = makePage(host, '?local-api=1');
    equal(p.__VOID_API_BASE__, '', 'base');
  });
}

/* ---------------- a later assignment cannot move the API ---------------- */

check('a later assignment cannot change the base', () => {
  const p = makePage('minoodar.github.io', '');
  p.__VOID_API_BASE__ = LOCAL_BASE;
  equal(p.__VOID_API_BASE__, '', 'base after assignment');
});

check('re-defining the base after boot is refused', () => {
  const p = makePage('minoodar.github.io', '');
  let threw = false;
  try { Object.defineProperty(p, '__VOID_API_BASE__', { value: LOCAL_BASE }); } catch (e) { threw = true; }
  equal(threw, true, 'defineProperty');
  equal(p.__VOID_API_BASE__, '', 'base');
});

/* The boot script cannot redefine a non-configurable property that a host
   defined before it ran. These cases pin exactly what it can and cannot repair. */

function frozenPage(host, search, descriptor) {
  const win = {
    location: { hostname: host, search: search },
    document: { title: '', write() {} }
  };
  win.window = win;
  Object.defineProperty(win, '__VOID_API_BASE__', descriptor);
  vm.createContext(win);
  vm.runInContext(boot, win, { filename: 'index.html#boot' });
  return win;
}

check('a non-writable frozen value on a loopback page is left untouched', () => {
  const win = frozenPage('127.0.0.1', '?local-api=1', { value: 'http://127.0.0.1:8787', writable: false, configurable: false });
  equal(win.__VOID_API_BASE__, 'http://127.0.0.1:8787', 'base');
});

check('a frozen-but-writable hostile value on production is moved to the deployed Worker', () => {
  const win = frozenPage('minoodar.github.io', '?local-api=1', { value: LOCAL_BASE, writable: true, configurable: false });
  equal(win.__VOID_API_BASE__, '', 'base');
});

/* Documented residual limitation: a non-configurable, non-writable value can only
   be produced by a privileged script that already holds page authority. No script
   could repair it, and the boot script must not appear to. */
check('a non-writable frozen hostile value on production cannot be repaired', () => {
  const win = frozenPage('minoodar.github.io', '?local-api=1', { value: LOCAL_BASE, writable: false, configurable: false });
  equal(win.__VOID_API_BASE__, LOCAL_BASE, 'base stays frozen');
});

/* ---------------- where the credentials actually go ---------------- */

await asyncCheck('production: the Visitor header goes to the deployed Worker', async () => {
  const p = makePage('minoodar.github.io', '?local-api=1', LOCAL_BASE);
  loadInto(p, 'void-signals-api.js');
  const calls = captureFetch(p);
  const r = await p.VoidSignalsApi.forPage(function () { return TOKEN; }).visitor.doc();
  equal(r.ok, true, 'call ok');
  equal(calls.length, 1, 'one call');
  equal(calls[0].url, PROD_BASE + '/signals/visitor', 'url');
  equal(calls[0].init.headers.Authorization, 'Visitor ' + TOKEN, 'header');
});

await asyncCheck('production: the letters base the Admin Bearer uses is the deployed Worker', async () => {
  const p = makePage('minoodar.github.io', '?local-api=1', LOCAL_BASE);
  loadInto(p, 'void-letters-api.js');
  equal(p.VoidLettersApi.base, PROD_BASE, 'letters base');
});

await asyncCheck('loopback: the Visitor header follows the local override', async () => {
  const p = makePage('127.0.0.1', '?local-api=1');
  loadInto(p, 'void-signals-api.js');
  const calls = captureFetch(p);
  await p.VoidSignalsApi.forPage(function () { return TOKEN; }).visitor.doc();
  equal(calls[0].url, LOCAL_BASE + '/signals/visitor', 'url');
});

await asyncCheck('loopback: the letters base the Admin Bearer uses follows the override', async () => {
  const p = makePage('localhost', '?local-api=1');
  loadInto(p, 'void-letters-api.js');
  equal(p.VoidLettersApi.base, LOCAL_BASE, 'letters base');
});

check('the Admin transport derives its base from VoidLettersApi.base', () => {
  const admin = readFileSync(join(root, 'void-admin.js'), 'utf8');
  if (!/api\s*&&\s*typeof\s+api\.base\s*===\s*'string'\s*\?\s*api\.base\s*:\s*DEFAULT_BASE/.test(admin)) {
    throw new Error('void-admin.js no longer derives its base from VoidLettersApi.base');
  }
});

console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length) {
  for (const f of failures) console.log(' - ' + f);
  process.exit(1);
}
