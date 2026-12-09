/* Local conversation history UI — real-browser suite (Phase 4).
 *
 *   node tests/signals-public-server.mjs 8788
 *   node ../harness/cdp-run-h1.mjs tests/run-intelligence-history.mjs \
 *        --url=http://127.0.0.1:8788/tests/intel-store.html
 *
 * The real index.html, void-intelligence.js, void-intelligence-store.js and the real
 * DOM are driven end to end. Five conversations are seeded straight into IndexedDB on
 * the fixture page, then the panel's own history view is exercised. Only the
 * Intelligence Worker is stubbed (window.fetch, installed before every document), so
 * no deployed Worker, D1 or Cloudflare setting is contacted.
 */
const MOCK = process.env.VOID_MOCK || 'http://127.0.0.1:8788';
const PAGE = MOCK + '/index.html?local-api=1';
const NOIDB = MOCK + '/index.html?local-api=1&noidb=1';
const FIXTURE = MOCK + '/tests/intel-store.html';
const DB = 'void-intelligence-local';

const LONG_TITLE = ('A conversation title about the quiet hours after midnight, long titles, ' +
  'and where the words go when they run out of room').slice(0, 80);
const XSS_SEED = '<img src=x onerror="window.__xss=1">';
const XSS_RENAME = '<svg onload="window.__xss=1">';

/* Runs before every document: a Worker double, a request journal, and test helpers. */
const STUB = `
(function () {
  window.__net = [];
  var real = window.fetch ? window.fetch.bind(window) : null;
  function jsonResponse(status, data) {
    return Promise.resolve({
      status: status,
      ok: status >= 200 && status < 300,
      json: function () { return Promise.resolve(data); },
      text: function () { return Promise.resolve(JSON.stringify(data)); }
    });
  }
  window.__completeQueue = [];
  window.fetch = function (input, init) {
    var url = String(typeof input === 'string' ? input : (input && input.url) || '');
    if (url.indexOf('void-intelligence') === -1) {
      return real ? real(input, init) : Promise.reject(new Error('no fetch'));
    }
    var body = init && init.body ? String(init.body) : '';
    window.__net.push({ url: url, method: (init && init.method) || 'GET', body: body });
    if (url.indexOf('/v1/session') !== -1) {
      return jsonResponse(200, { ok: true, token: 'test-session-token',
        expires_at: Math.floor(Date.now() / 1000) + 900, ttl_seconds: 900 });
    }
    if (url.indexOf('/v1/complete') !== -1) {
      var next = window.__completeQueue.shift();
      if (!next) {
        next = { status: 200, data: { ok: true, reply: 'Mock answer.', recommendations: [], catalog_available: true } };
      }
      return jsonResponse(next.status, next.data);
    }
    return jsonResponse(404, { ok: false, error: 'not_found' });
  };
  window.__queueReply = function (reply) {
    window.__completeQueue.push({ status: 200, data: { ok: true, reply: reply, recommendations: [], catalog_available: true } });
  };
  window.__send = function (text) {
    var input = document.querySelector('.void-intelligence__input');
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.void-intelligence__send').click();
  };
  window.__dump = function () {
    return new Promise(function (resolve) {
      var names = ['conversations', 'messages', 'preferences'];
      var request = indexedDB.open('void-intelligence-local');
      request.onerror = function () { resolve({ error: 'open_failed' }); };
      request.onsuccess = function () {
        var db = request.result;
        var tx = db.transaction(names, 'readonly');
        var out = {};
        var done = 0;
        names.forEach(function (name) {
          var read = tx.objectStore(name).getAll();
          read.onsuccess = function () {
            out[name] = read.result;
            done++;
            if (done === names.length) { db.close(); resolve(out); }
          };
          read.onerror = function () { resolve({ error: 'read_failed' }); };
        });
      };
    });
  };
  if (location.search.indexOf('noidb=1') !== -1) {
    var realIDB = window.indexedDB;
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      value: {
        open: function (name) {
          if (name === 'void-intelligence-local') throw new Error('SecurityError');
          return realIDB.open(name);
        },
        deleteDatabase: function (name) { return realIDB.deleteDatabase(name); }
      }
    });
  }
})();`;

export default async function (ctx) {
  const say = (name, condition, detail) => ctx.check(name, !!condition, detail === undefined ? '' : String(detail));
  const evl = (body) => ctx.evaljs('(function(){' + body + '})()');
  const dump = () => ctx.evaljs('window.__dump()');
  const net = () => ctx.evaljs('window.__net || []');
  const completeCalls = (list) => list.filter((entry) => entry.url.indexOf('/v1/complete') !== -1);
  const names = () => evl(`
    return Array.prototype.map.call(
      document.querySelectorAll('.void-intelligence__history-item .void-intelligence__history-name'),
      function (node) { return node.textContent; });`);
  const listCount = () => ctx.evaljs("document.querySelectorAll('.void-intelligence__history-item').length");
  const openPanel = async () => {
    await evl('window.VoidIntelligence.open(); return true;');
    await ctx.waitFor('document.getElementById("void-intelligence").open === true && !document.querySelector(".void-intelligence__input").disabled',
      'composer enabled', 8000);
  };
  const openHistory = async () => {
    await evl("document.querySelector('.void-intelligence__history-open').click(); return true;");
    await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('data-view') === 'history'",
      'history view open', 4000);
  };
  const closeHistory = async () => {
    await evl("document.querySelector('.void-intelligence__history-back').click(); return true;");
    await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
      'history view closed', 4000);
  };
  const escapeWindow = () => evl(`
    var target = document.activeElement && document.activeElement.dispatchEvent
      ? document.activeElement : document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return true;`);
  const itemSelector = (id) => '.void-intelligence__history-item[data-id="' + id + '"]';
  const clickItemButton = (id, cls) => evl(`
    var item = document.querySelector('${itemSelector(id)}');
    var button = item && item.querySelector('${cls}');
    if (!button) return false;
    button.click();
    return true;`);

  /* ================= setup: clean origin, warmed storage, five conversations ================= */

  await ctx.stubOnNewDocument(STUB);
  await ctx.navigate(FIXTURE);
  const seeded = await ctx.evaljs(`(async function () {
    async function clear(name) {
      var present = await indexedDB.databases();
      if (!present.some(function (entry) { return entry.name === name; })) return;
      await new Promise(function (resolve) {
        var request = indexedDB.open(name);
        request.onerror = function () { resolve(); };
        request.onsuccess = function () {
          var db = request.result;
          var names = Array.prototype.slice.call(db.objectStoreNames);
          if (!names.length) { db.close(); resolve(); return; }
          var tx = db.transaction(names, 'readwrite');
          names.forEach(function (storeName) { tx.objectStore(storeName).clear(); });
          tx.oncomplete = tx.onerror = tx.onabort = function () { db.close(); resolve(); };
        };
      });
    }
    await clear('void-intelligence-local');
    /* A throwaway profile can stall the IndexedDB backend for several seconds on its first
       use (observed ~6s), which would trip the store's 5s open fallback. Warm it here so
       the page under test sees steady-state storage, not headless cold start. */
    await new Promise(function (resolve) {
      var warm = indexedDB.open('warmup-probe', 1);
      warm.onupgradeneeded = function () { warm.result.createObjectStore('rows', { keyPath: 'k' }); };
      warm.onerror = function () { resolve(); };
      warm.onsuccess = function () {
        warm.result.close();
        var drop = indexedDB.deleteDatabase('warmup-probe');
        drop.onsuccess = drop.onerror = drop.onblocked = function () { resolve(); };
      };
    });

    var store = window.VoidIntelligenceStore;
    await store.open();
    function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
    async function make(title, question, answer) {
      var created = await store.createConversation({ title: title });
      var pair = await store.appendTurnPair(created.conversation.id, question);
      await store.updateAssistant(created.conversation.id, pair.assistant.id,
        { status: 'done', text: answer, recommendations: [] });
      await sleep(40);
      return created.conversation.id;
    }
    var A = await make('Oldest thread', 'Oldest question', 'Oldest answer');
    var B = await make('Middle thread', 'Middle question', 'Middle answer');
    var P = await make('شب و باران', 'یک پرسش قدیمی', 'یک پاسخ قدیمی');
    var X = await make('${XSS_SEED}', 'XSS question', 'XSS answer');
    var C = await make('${LONG_TITLE}', 'Newest question', 'Newest answer');
    await store.setActiveConversationId(A);
    var list = await store.listConversations();
    return { A: A, B: B, P: P, X: X, C: C, count: list.length };
  })()`);
  say('0.1 five conversations seeded, the oldest active', seeded && seeded.count === 5, JSON.stringify(seeded));
  const ids = { A: seeded.A, B: seeded.B, P: seeded.P, X: seeded.X, C: seeded.C };

  /* A fresh headless profile occasionally stalls IndexedDB past the store's 5s open
     budget, so the first document can legitimately degrade to memory mode. Reload and
     watch the store come up in idb mode; that returning visit is the steady state. */
  let storageReady = false;
  for (let attempt = 0; attempt < 3 && !storageReady; attempt++) {
    await ctx.navigate(PAGE);
    await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore && !!window.__net',
      'panel and store modules loaded', 20000);
    try {
      await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'idb'", 'store opened in idb mode', 8000);
      storageReady = true;
    } catch (error) {
      console.log('STORAGE-COLD-START', attempt + 1);
      if (attempt === 2) throw error;
    }
  }
  await ctx.waitFor('window.VoidIntelligence.history().length === 2', 'active conversation restored on startup', 10000);
  say('0.2 startup restore keeps the panel closed and sends nothing',
    (await ctx.evaljs("document.getElementById('void-intelligence').open === false")) && (await net()).length === 0);

  /* ================= A. entry point, open and close ================= */

  await openPanel();
  await ctx.waitFor('window.__net.some(function (n) { return n.url.indexOf("/v1/session") !== -1; })',
    'session resolved once the panel opens', 8000);
  const netBaseline = (await net()).length;

  say('A1 history control lives in the existing header', await evl(`
    var btn = document.querySelector('.void-intelligence__head-actions .void-intelligence__history-open');
    return !!btn && !btn.disabled && btn.getAttribute('aria-expanded') === 'false';`));
  say('A2 the history view starts closed', await evl(`
    return !document.getElementById('void-intelligence').hasAttribute('data-view') &&
      getComputedStyle(document.querySelector('.void-intelligence__history')).display === 'none';`));

  await openHistory();
  say('A3 opening history swaps the conversation for the list inside the same window', await evl(`
    var dialog = document.getElementById('void-intelligence');
    var button = document.querySelector('.void-intelligence__history-open');
    return dialog.hasAttribute('data-view') && dialog.open === true &&
      button.getAttribute('aria-expanded') === 'true' &&
      getComputedStyle(document.querySelector('.void-intelligence__history')).display === 'flex' &&
      getComputedStyle(document.querySelector('.void-intelligence__log')).display === 'none' &&
      getComputedStyle(document.querySelector('.void-intelligence__composer')).display === 'none' &&
      document.querySelectorAll('dialog[open]').length === 1;`));
  say('A4 the list is not a second dialog', await evl(`
    var section = document.querySelector('.void-intelligence__history');
    return !!section && !!section.closest('#void-intelligence') &&
      !section.closest('dialog:not(#void-intelligence)');`));

  await closeHistory();
  say('A5 the back control returns to the conversation', await evl(`
    return getComputedStyle(document.querySelector('.void-intelligence__log')).display !== 'none' &&
      getComputedStyle(document.querySelector('.void-intelligence__composer')).display !== 'none' &&
      document.querySelector('.void-intelligence__history-open').getAttribute('aria-expanded') === 'false';`));

  await openHistory();
  await escapeWindow();
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'Escape closed the history view', 4000);
  say('A6 Escape leaves the history view but keeps the panel open',
    await ctx.evaljs("document.getElementById('void-intelligence').open === true"));

  await evl("document.querySelector('.void-intelligence__history-open').click(); return true;");
  await evl("document.querySelector('.void-intelligence__history-open').click(); return true;");
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'button toggled closed', 4000);
  say('A7 the header control toggles the view both ways', true);

  await openHistory();
  await evl("document.querySelector('.void-intelligence__close').click(); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').open === false", 'panel closed', 4000);
  await openPanel();
  say('A8 closing from the history view reopens on the conversation', await evl(`
    var dialog = document.getElementById('void-intelligence');
    return dialog.open === true && !dialog.hasAttribute('data-view') &&
      getComputedStyle(document.querySelector('.void-intelligence__log')).display !== 'none' &&
      document.querySelector('.void-intelligence__history-open').getAttribute('aria-expanded') === 'false';`));

  /* ================= B. list: newest first, active marked, localized time ================= */

  await ctx.setViewport(1280, 900, false);
  await openHistory();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 5",
    'five conversations drawn', 6000);

  const listed = await names();
  const expected = [LONG_TITLE, XSS_SEED, 'شب و باران', 'Middle thread', 'Oldest thread'];
  say('B1 conversations are listed newest first', JSON.stringify(listed) === JSON.stringify(expected),
    JSON.stringify(listed));
  say('B2 every row carries a compact date and time', await evl(`
    var times = document.querySelectorAll('.void-intelligence__history-time');
    if (times.length !== 5) return false;
    for (var i = 0; i < times.length; i++) {
      if (!times[i].textContent || !/[0-9۰-۹]/.test(times[i].textContent)) return false;
    }
    return true;`));
  say('B3 the active conversation is marked and no other is', await evl(`
    var current = document.querySelectorAll('.void-intelligence__history-item[aria-current="true"]');
    return current.length === 1 && current[0].getAttribute('data-id') === '${ids.A}' &&
      current[0].querySelector('.void-intelligence__history-name').textContent === 'Oldest thread';`));
  say('B4 titles are direction-neutral for mixed scripts', await evl(`
    var items = document.querySelectorAll('.void-intelligence__history-name');
    for (var i = 0; i < items.length; i++) {
      if (items[i].getAttribute('dir') !== 'auto') return false;
    }
    return true;`));
  say('B5 the filament mark keeps speaking with the list open', await evl(`
    var dialog = document.getElementById('void-intelligence');
    var presence = document.querySelector('.void-intelligence__presence');
    var rect = presence.getBoundingClientRect();
    return dialog.getAttribute('data-presence') === 'speaking' &&
      getComputedStyle(presence).display !== 'none' &&
      rect.width > 0 && rect.height > 0;`));
  /* Capture after a real frame has painted the swapped view. */
  await ctx.evaljs('new Promise(function (resolve) { requestAnimationFrame(function () { setTimeout(resolve, 120); }); })');
  await ctx.shot('phase4-history-desktop');

  /* ================= C. resume a stored conversation ================= */

  await clickItemButton(ids.B, '.void-intelligence__history-pick');
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'history closed after the pick', 6000);
  await ctx.waitFor('window.VoidIntelligence.history().length === 2', 'chosen conversation loaded', 6000);
  const resumed = await ctx.evaljs('window.VoidIntelligence.history()');
  say('C1 the chosen conversation loads in its original order',
    resumed[0].role === 'user' && resumed[0].text === 'Middle question' &&
    resumed[1].role === 'assistant' && resumed[1].text === 'Middle answer' &&
    resumed[0].state === 'done' && resumed[1].state === 'done', JSON.stringify(resumed));
  say('C2 the visible log shows that conversation', await evl(`
    var log = document.querySelector('.void-intelligence__log');
    return log.textContent.indexOf('Middle question') !== -1 &&
      log.textContent.indexOf('Middle answer') !== -1 &&
      log.textContent.indexOf('Oldest answer') === -1;`));
  const activePref = await ctx.evaljs('window.VoidIntelligenceStore.getActiveConversationId()');
  say('C3 the choice is saved as the active conversation', activePref === ids.B, String(activePref));
  let dbC = await dump();
  say('C4 picking a conversation writes no new messages and no duplicate',
    dbC.conversations.length === 5 && dbC.messages.length === 10 &&
    dbC.messages.filter((m) => m.conversationId === ids.B).length === 2,
    JSON.stringify({ c: dbC.conversations.length, m: dbC.messages.length }));

  await openHistory();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 5",
    'list after resume', 4000);
  say('C5 the resumed conversation is the one now marked active', await evl(`
    var current = document.querySelectorAll('.void-intelligence__history-item[aria-current="true"]');
    return current.length === 1 && current[0].getAttribute('data-id') === '${ids.B}';`));
  await clickItemButton(ids.B, '.void-intelligence__history-pick');
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'same pick closes the view', 4000);
  dbC = await dump();
  say('C6 picking the already-open conversation only closes the view',
    dbC.messages.filter((m) => m.conversationId === ids.B).length === 2 &&
    (await ctx.evaljs('window.VoidIntelligence.history()')).length === 2);
  say('C7 no Worker call is made while browsing history', (await net()).length === netBaseline,
    netBaseline + ' vs ' + (await net()).length);

  /* ================= D. New preserves every stored conversation ================= */

  await openHistory();
  await evl("document.querySelector('.void-intelligence__history-new').click(); return true;");
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'New closed the history view', 4000);
  await ctx.waitFor('window.VoidIntelligence.history().length === 0', 'conversation view cleared', 4000);
  let dbD = await dump();
  say('D1 New clears the conversation view only',
    (await ctx.evaljs("document.querySelectorAll('.void-intelligence__turn').length")) === 0 &&
    dbD.conversations.length === 5 && dbD.messages.length === 10,
    JSON.stringify({ c: dbD.conversations.length, m: dbD.messages.length }));
  await ctx.waitFor('window.VoidIntelligenceStore.getActiveConversationId().then(function (id) { return id === ""; })',
    'active preference cleared', 4000);
  say('D2 New clears the saved active pointer but deletes nothing', true);
  await openHistory();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 5",
    'all conversations still listed', 4000);
  say('D3 every stored conversation is still in the list', await evl(`
    return document.querySelectorAll('.void-intelligence__history-item[aria-current="true"]').length === 0;`));
  say('D4 an empty conversation rests the filament mark', await ctx.evaljs(
    "document.getElementById('void-intelligence').getAttribute('data-presence') === 'idle'"));
  await closeHistory();

  /* ================= E. rename, cancel, and reload persistence ================= */

  await openHistory();
  await clickItemButton(ids.A, '.void-intelligence__history-rename');
  await ctx.waitFor("!!document.querySelector('.void-intelligence__history-input')", 'rename field opened', 4000);
  say('E1 rename opens an inline field holding the current title', await evl(`
    var field = document.querySelector('.void-intelligence__history-input');
    return !!field && field.value === 'Oldest thread' && field.getAttribute('dir') === 'auto' &&
      field.getAttribute('maxlength') === '80';`));
  await evl(`
    var field = document.querySelector('.void-intelligence__history-input');
    field.focus();
    field.value = 'Renamed oldest';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return true;`);
  await ctx.waitFor("Array.prototype.some.call(document.querySelectorAll('.void-intelligence__history-name'), function (n) { return n.textContent === 'Renamed oldest'; })",
    'renamed title drawn', 6000);
  let dbE = await dump();
  say('E2 Enter saves the new title',
    (dbE.conversations.filter((c) => c.id === ids.A)[0] || {}).title === 'Renamed oldest',
    JSON.stringify(dbE.conversations.filter((c) => c.id === ids.A)));

  await clickItemButton(ids.B, '.void-intelligence__history-rename');
  await ctx.waitFor("!!document.querySelector('.void-intelligence__history-input')", 'second rename field', 4000);
  await evl(`
    var field = document.querySelector('.void-intelligence__history-input');
    field.focus();
    field.value = 'Should not stick';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return true;`);
  await ctx.waitFor("!document.querySelector('.void-intelligence__history-input')", 'rename field closed', 4000);
  dbE = await dump();
  say('E3 Escape cancels a rename without writing',
    (dbE.conversations.filter((c) => c.id === ids.B)[0] || {}).title === 'Middle thread' &&
    (await names()).indexOf('Middle thread') !== -1 &&
    (await names()).indexOf('Should not stick') === -1,
    JSON.stringify(dbE.conversations.filter((c) => c.id === ids.B)));

  await ctx.navigate(PAGE);
  await ctx.waitFor('!!window.VoidIntelligence && window.VoidIntelligenceStore.mode() === "idb"',
    'modules after reload', 20000);
  await openPanel();
  await openHistory();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 5",
    'list after reload', 6000);
  const afterReload = await names();
  say('E4 the renamed title survives a reload', afterReload.indexOf('Renamed oldest') !== -1 &&
    afterReload.indexOf('Middle thread') !== -1, JSON.stringify(afterReload));

  /* ================= X. titles are text, never markup ================= */

  say('X1 a stored markup-shaped title renders as literal text', await evl(`
    var item = document.querySelector('${itemSelector(ids.X)}');
    var name = item && item.querySelector('.void-intelligence__history-name');
    return !!name && name.textContent === '${XSS_SEED}' &&
      name.children.length === 0 && item.querySelectorAll('img').length === 0 &&
      document.querySelectorAll('.void-intelligence__history-list img').length === 0;`));
  say('X2 the seed payload never executed', await evl("return !('__xss' in window);"));

  await clickItemButton(ids.B, '.void-intelligence__history-rename');
  await ctx.waitFor("!!document.querySelector('.void-intelligence__history-input')", 'rename field for XSS test', 4000);
  await evl(`
    var field = document.querySelector('.void-intelligence__history-input');
    field.focus();
    field.value = '${XSS_RENAME}';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return true;`);
  await ctx.waitFor("Array.prototype.some.call(document.querySelectorAll('.void-intelligence__history-name'), function (n) { return n.textContent === " + JSON.stringify(XSS_RENAME) + "; })",
    'markup-shaped rename drawn as text', 6000);
  say('X3 a markup-shaped rename is stored and shown as text', await evl(`
    var names = document.querySelectorAll('.void-intelligence__history-name');
    var found = null;
    for (var i = 0; i < names.length; i++) {
      if (names[i].textContent === '${XSS_RENAME}') found = names[i];
    }
    return !!found && found.children.length === 0 &&
      document.querySelectorAll('.void-intelligence__history-list svg').length === 0 &&
      !('__xss' in window);`));
  dbE = await dump();
  say('X4 the stored title is the literal string',
    (dbE.conversations.filter((c) => c.id === ids.B)[0] || {}).title === XSS_RENAME);

  /* ================= R. right-to-left and left-to-right ================= */

  await evl("window.VoidIntelligence.setLang('fa'); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('dir') === 'rtl'",
    'panel switched to RTL', 4000);
  await ctx.waitFor("document.querySelector('.void-intelligence__history-title').textContent === 'تاریخچهٔ گفت‌وگوها'",
    'Persian history labels', 4000);
  say('R1 Persian lays the history view out right-to-left', await evl(`
    var panel = document.getElementById('void-intelligence');
    return panel.getAttribute('dir') === 'rtl' &&
      document.querySelector('.void-intelligence__history-title').textContent === 'تاریخچهٔ گفت‌وگوها' &&
      document.querySelector('.void-intelligence__history-new').textContent === 'تازه' &&
      document.querySelector('.void-intelligence__history-delete-all').textContent === 'حذف همهٔ گفت‌وگوها' &&
      document.querySelectorAll('.void-intelligence__history-item').length === 5;`));
  say('R2 the Persian title is shown as-is with auto direction', await evl(`
    var names = document.querySelectorAll('.void-intelligence__history-name');
    var persian = null;
    for (var i = 0; i < names.length; i++) {
      if (names[i].textContent === 'شب و باران') persian = names[i];
    }
    return !!persian && persian.getAttribute('dir') === 'auto' && persian.children.length === 0;`));

  await evl("window.VoidIntelligence.setLang('en'); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__history-title').textContent === 'Conversation history'",
    'English labels restored', 4000);
  say('R3 English lays the history view out left-to-right', await evl(`
    var panel = document.getElementById('void-intelligence');
    return panel.getAttribute('dir') === 'ltr' &&
      document.querySelector('.void-intelligence__history-delete-all').textContent === 'Delete all conversations' &&
      document.querySelectorAll('.void-intelligence__history-item').length === 5;`));

  /* ================= M. long titles and the mobile width ================= */

  const m1 = await evl(`
    var item = document.querySelector('${itemSelector(ids.C)}');
    var name = item && item.querySelector('.void-intelligence__history-name');
    if (!name) return { ok: false, reason: 'row not found' };
    var style = getComputedStyle(name);
    return { ok: true, len: name.textContent.length, scroll: name.scrollWidth,
      client: name.clientWidth, ellipsis: style.textOverflow, nowrap: style.whiteSpace,
      view: document.getElementById('void-intelligence').getAttribute('data-view') };`);
  say('M1 the 80-character title is kept on one row', !!m1 && m1.ok && m1.len === 80 &&
    m1.ellipsis === 'ellipsis' && m1.nowrap === 'nowrap', JSON.stringify(m1));

  await ctx.setViewport(360, 640, true);
  await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 150); })');
  say('M2 the long title is ellipsized at phone width', await evl(`
    var item = document.querySelector('${itemSelector(ids.C)}');
    var name = item && item.querySelector('.void-intelligence__history-name');
    return !!name && name.scrollWidth > name.clientWidth;`));
  say('M3 the history view fits a 360px phone screen', await evl(`
    var panel = document.querySelector('.void-intelligence__panel');
    var rect = panel.getBoundingClientRect();
    var list = document.querySelector('.void-intelligence__history-list');
    var items = list.querySelectorAll('.void-intelligence__history-item');
    var inside = rect.left >= -1 && rect.top >= -1 &&
      rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1;
    var noScroll = list.scrollWidth <= list.clientWidth + 1;
    var rowsFit = true;
    for (var i = 0; i < items.length; i++) {
      if (items[i].getBoundingClientRect().right > rect.right + 1) rowsFit = false;
    }
    return inside && noScroll && rowsFit;`));
  await ctx.shot('phase4-history-mobile');
  await ctx.setViewport(1280, 900, false);

  /* ================= F. delete one, with cancel ================= */

  say('F0 the list is English again before deletion', await ctx.evaljs(
    "document.querySelector('.void-intelligence__history-title').textContent === 'Conversation history'"));
  await clickItemButton(ids.X, '.void-intelligence__history-remove');
  await ctx.waitFor("!document.querySelector('.void-intelligence__history-confirm').hidden",
    'delete confirmation shown', 4000);
  say('F1 delete asks first and names the conversation as text', await evl(`
    var text = document.querySelector('.void-intelligence__history-confirm-text').textContent;
    var strip = document.querySelector('.void-intelligence__history-confirm');
    return text.indexOf('${XSS_SEED}') !== -1 && strip.querySelectorAll('img').length === 0 &&
      document.querySelectorAll('.void-intelligence__history-item').length === 5;`));
  await ctx.shot('phase4-history-confirm');

  await evl("document.querySelector('.void-intelligence__history-cancel').click(); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__history-confirm').hidden === true",
    'confirmation dismissed', 4000);
  let dbF = await dump();
  say('F2 cancelling deletes nothing', dbF.conversations.length === 5 && dbF.messages.length === 10 &&
    (await listCount()) === 5, JSON.stringify({ c: dbF.conversations.length, m: dbF.messages.length }));

  await clickItemButton(ids.X, '.void-intelligence__history-remove');
  await ctx.waitFor("!document.querySelector('.void-intelligence__history-confirm').hidden",
    'confirmation shown again', 4000);
  await evl("document.querySelector('.void-intelligence__history-confirm-delete').click(); return true;");
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 4",
    'conversation removed from the list', 6000);
  dbF = await dump();
  const others = [ids.A, ids.B, ids.P, ids.C].map((id) =>
    dbF.messages.filter((m) => m.conversationId === id).length);
  say('F3 confirming deletes just that conversation', dbF.conversations.length === 4 &&
    dbF.messages.filter((m) => m.conversationId === ids.X).length === 0 &&
    !dbF.conversations.some((c) => c.id === ids.X), JSON.stringify({ c: dbF.conversations.length }));
  say('F4 the other conversations keep every message', others.join(',') === '2,2,2,2', others.join(','));

  /* ================= G. delete all, with cancel, then the empty state ================= */

  await evl("document.querySelector('.void-intelligence__history-delete-all').click(); return true;");
  await ctx.waitFor("!document.querySelector('.void-intelligence__history-confirm').hidden",
    'delete-all confirmation shown', 4000);
  say('G1 delete-all explains that the removal is permanent', await ctx.evaljs(`
    document.querySelector('.void-intelligence__history-confirm-text').textContent ===
      'Delete every conversation from this browser? This cannot be undone.'`));
  await evl("document.querySelector('.void-intelligence__history-cancel').click(); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__history-confirm').hidden === true",
    'delete-all cancelled', 4000);
  let dbG = await dump();
  say('G2 cancelling delete-all deletes nothing', dbG.conversations.length === 4 &&
    dbG.messages.length === 8, JSON.stringify({ c: dbG.conversations.length, m: dbG.messages.length }));

  await evl("document.querySelector('.void-intelligence__history-delete-all').click(); return true;");
  await ctx.waitFor("!document.querySelector('.void-intelligence__history-confirm').hidden",
    'delete-all confirmation again', 4000);
  await evl("document.querySelector('.void-intelligence__history-confirm-delete').click(); return true;");
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 0",
    'all conversations removed', 8000);
  dbG = await dump();
  say('G3 confirming delete-all empties the local store',
    dbG.conversations.length === 0 && dbG.messages.length === 0 &&
    (dbG.preferences || []).length === 0, JSON.stringify({ c: dbG.conversations.length, m: dbG.messages.length }));
  say('G4 the empty state is shown and delete-all is withdrawn', await evl(`
    var empty = document.querySelector('.void-intelligence__history-empty');
    var all = document.querySelector('.void-intelligence__history-delete-all');
    return empty.hidden === false &&
      empty.textContent.indexOf('No conversations here yet') !== -1 &&
      all.hidden === true;`));
  say('G5 the conversation view behind the list is cleared too',
    await ctx.evaljs('window.VoidIntelligence.history().length === 0') &&
    (await ctx.evaljs("document.querySelectorAll('.void-intelligence__turn').length === 0")));

  /* ================= N. the wire stays out of it ================= */

  const entries = await net();
  const completes = completeCalls(entries);
  const conversationIds = [ids.A, ids.B, ids.P, ids.X, ids.C];
  let bodyClean = true;
  for (const entry of entries) {
    if (conversationIds.some((id) => entry.body.indexOf(id) !== -1)) bodyClean = false;
    if (entry.body.indexOf(DB) !== -1) bodyClean = false;
    if (entry.body.indexOf(LONG_TITLE.slice(0, 24)) !== -1) bodyClean = false;
  }
  say('N1 no completion request is made anywhere in the history flow', completes.length === 0,
    JSON.stringify(entries.map((entry) => entry.url)));
  say('N2 the only Worker traffic is the existing session mint',
    entries.every((entry) => entry.url.indexOf('/v1/session') !== -1), JSON.stringify(entries.map((entry) => entry.url)));
  say('N3 no local id, title or database name leaves the page', bodyClean);

  /* ================= K. IndexedDB unavailable: the list still explains itself ================= */

  await ctx.navigate(NOIDB);
  await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore', 'modules without IndexedDB', 20000);
  await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'memory'", 'store degrades to memory', 8000);
  await openPanel();
  await ctx.waitFor('window.__net.some(function (n) { return n.url.indexOf("/v1/session") !== -1; })',
    'session in memory mode', 8000);
  await evl("window.__queueReply('Memory answer.'); return true;");
  await evl("window.__send('does history work without a database?'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 2 && window.VoidIntelligence.history()[1].state === "done"',
    'memory-mode answer completed', 8000);
  await openHistory();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 1",
    'memory-mode conversation listed', 6000);
  say('K1 the list works in memory mode', await evl(`
    var name = document.querySelector('.void-intelligence__history-name');
    return !!name && name.textContent === 'does history work without a database?';`));
  say('K2 memory mode says plainly that nothing is being kept', await evl(`
    var note = document.querySelector('.void-intelligence__history-note');
    return note.hidden === false &&
      note.textContent.indexOf('not keeping saved history right now') !== -1 &&
      note.textContent.indexOf('last only while this tab is open') !== -1;`));
  await ctx.shot('phase4-history-memory');
}
