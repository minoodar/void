/* Prompt library UI — real-browser suite.
 *
 *   node tests/signals-public-server.mjs 8788
 *   node ../harness/cdp-run-h1.mjs tests/run-intelligence-prompts.mjs \
 *        --url=http://127.0.0.1:8788/tests/intel-store.html
 *
 * The real index.html, void-intelligence.js, void-intelligence-store.js and the real
 * DOM are driven end to end, with only the Intelligence Worker stubbed (window.fetch,
 * installed before every document). A stored conversation is seeded so the suite can
 * prove that the prompt library never changes the active conversation, never loses an
 * unsent draft, and never reaches the network on its own.
 */
const MOCK = process.env.VOID_MOCK || 'http://127.0.0.1:8788';
const PAGE = MOCK + '/index.html?local-api=1';
const NOIDB = MOCK + '/index.html?local-api=1&noidb=1';
const FIXTURE = MOCK + '/tests/intel-store.html';
const DB = 'void-intelligence-local';

const LONG_TITLE = ('A prompt title that keeps going well past the point where a card should ' +
  'wrap, so the row has to stay one line and ellipsize').slice(0, 80);
const LONG_BODY = ('Describe the room as if the listener has just walked in out of the rain. ' +
  'Keep every sentence short. Let the light do the talking. ').repeat(40).slice(0, 3000);
const XSS_TITLE = '<img src=x onerror="window.__xss=1">';
const XSS_BODY = '<svg onload="window.__xss=1">line</svg>';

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
      var names = ['conversations', 'messages', 'preferences', 'prompts'];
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
  const completes = async () => (await net()).filter((entry) => entry.url.indexOf('/v1/complete') !== -1);
  const rowCount = () => ctx.evaljs("document.querySelectorAll('.void-intelligence__prompts-item').length");
  const itemSelector = (id) => '.void-intelligence__prompts-item[data-id="' + id + '"]';
  const itemText = (id) => evl(`
    var item = document.querySelector('${itemSelector(id)}');
    var name = item && item.querySelector('.void-intelligence__prompts-item-title');
    return name ? name.textContent : null;`);
  const clickItemButton = (id, cls) => evl(`
    var item = document.querySelector('${itemSelector(id)}');
    var button = item && item.querySelector('${cls}');
    if (!button) return false;
    button.click();
    return true;`);
  const openPanel = async () => {
    await evl('window.VoidIntelligence.open(); return true;');
    await ctx.waitFor('document.getElementById("void-intelligence").open === true && !document.querySelector(".void-intelligence__input").disabled',
      'composer enabled', 8000);
  };
  const openPrompts = async () => {
    await evl("document.querySelector('.void-intelligence__prompts-open').click(); return true;");
    await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('data-view') === 'prompts'",
      'prompt view open', 4000);
  };
  const closePrompts = async () => {
    await evl("document.querySelector('.void-intelligence__prompts-back').click(); return true;");
    await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
      'prompt view closed', 4000);
  };
  const escapeWindow = () => evl(`
    var target = document.activeElement && document.activeElement.dispatchEvent
      ? document.activeElement : document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return true;`);
  const startForm = async () => {
    await evl("document.querySelector('.void-intelligence__prompts-new').click(); return true;");
    await ctx.waitFor("document.querySelector('.void-intelligence__prompts-form').hidden === false",
      'prompt form open', 4000);
  };
  const fillForm = async (title, category, text) => {
    await evl(`
      var name = document.querySelector('.void-intelligence__prompts-form .void-intelligence__prompts-name');
      var cat = document.querySelector('.void-intelligence__prompts-form .void-intelligence__prompts-category');
      var body = document.querySelector('.void-intelligence__prompts-form .void-intelligence__prompts-text');
      name.value = ${JSON.stringify(title)};
      cat.value = ${JSON.stringify(category)};
      body.value = ${JSON.stringify(text)};
      return true;`);
  };
  const saveForm = async () => {
    await evl("document.querySelector('.void-intelligence__prompts-form-save').click(); return true;");
    await ctx.waitFor("document.querySelector('.void-intelligence__prompts-form').hidden === true",
      'form closed after save', 6000);
  };
  const createPrompt = async (title, category, text) => {
    await startForm();
    await fillForm(title, category, text);
    await saveForm();
    /* Distinct updatedAt stamps keep the newest-first assertions unambiguous. */
    await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 30); })');
  };
  const chip = async (filter) => {
    await evl("document.querySelector('.void-intelligence__prompts-chip[data-filter=\"" + filter + "\"]').click(); return true;");
    await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 120); })');
  };

  /* ================= setup: clean origin, warmed storage, one conversation ================= */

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
    var created = await store.createConversation({ title: 'Kept thread' });
    var pair = await store.appendTurnPair(created.conversation.id, 'Oldest question');
    await store.updateAssistant(created.conversation.id, pair.assistant.id,
      { status: 'done', text: 'Oldest answer', recommendations: [] });
    await store.setActiveConversationId(created.conversation.id);
    return { id: created.conversation.id };
  })()`);
  say('0.1 one stored conversation seeded and active', !!(seeded && seeded.id), JSON.stringify(seeded));
  const conversationId = seeded.id;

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

  /* ================= A. entry point, empty state, view isolation ================= */

  await openPanel();
  await ctx.waitFor('window.__net.some(function (n) { return n.url.indexOf("/v1/session") !== -1; })',
    'session resolved once the panel opens', 8000);
  const netBaseline = (await net()).length;

  say('A1 the prompt control sits in the existing header beside history', await evl(`
    var heads = document.querySelectorAll('.void-intelligence__head-actions .void-intelligence__prompts-open');
    var history = document.querySelector('.void-intelligence__head-actions .void-intelligence__history-open');
    var btn = heads[0];
    return heads.length === 1 && !!history && !!btn && !btn.disabled &&
      btn.getAttribute('aria-expanded') === 'false';`));
  say('A2 the view starts closed inside the same window', await evl(`
    var dialog = document.getElementById('void-intelligence');
    return !dialog.hasAttribute('data-view') &&
      getComputedStyle(document.querySelector('.void-intelligence__prompts')).display === 'none' &&
      document.querySelectorAll('dialog[open]').length === 1;`));

  await openPrompts();
  say('A3 the library replaces the conversation inside the same panel', await evl(`
    var dialog = document.getElementById('void-intelligence');
    var button = document.querySelector('.void-intelligence__prompts-open');
    var section = document.querySelector('.void-intelligence__prompts');
    return dialog.open === true && dialog.getAttribute('data-view') === 'prompts' &&
      button.getAttribute('aria-expanded') === 'true' &&
      getComputedStyle(section).display === 'flex' &&
      getComputedStyle(document.querySelector('.void-intelligence__log')).display === 'none' &&
      getComputedStyle(document.querySelector('.void-intelligence__composer')).display === 'none' &&
      !!section.closest('#void-intelligence') && document.querySelectorAll('dialog[open]').length === 1;`));
  say('A4 an empty library explains itself', await evl(`
    var empty = document.querySelector('.void-intelligence__prompts-empty');
    return empty.hidden === false &&
      empty.textContent.indexOf('No prompts yet') !== -1 &&
      document.querySelectorAll('.void-intelligence__prompts-item').length === 0;`));
  say('A5 browsing the library leaves the filament mark speaking', await evl(`
    var dialog = document.getElementById('void-intelligence');
    return dialog.getAttribute('data-presence') === 'speaking' &&
      getComputedStyle(document.querySelector('.void-intelligence__presence')).display !== 'none';`));
  say('A6 the category row offers All, Favorites and the twelve categories', await evl(`
    var chips = document.querySelectorAll('.void-intelligence__prompts-chip');
    var labels = Array.prototype.map.call(chips, function (c) { return c.textContent; });
    return chips.length === 14 && labels[0] === 'All' && labels[1] === 'Favorites' &&
      labels[2] === 'Music' && labels[13] === 'General';`), 'chips');

  await evl("document.querySelector('.void-intelligence__history-open').click(); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('data-view') === 'history'",
    'history opened over the prompt view', 4000);
  say('A7 history and prompts share one view slot', await evl(`
    var section = document.querySelector('.void-intelligence__prompts');
    return getComputedStyle(section).display === 'none' &&
      document.querySelector('.void-intelligence__prompts-open').getAttribute('aria-expanded') === 'false';`));
  await evl("document.querySelector('.void-intelligence__history-back').click(); return true;");
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'history closed', 4000);

  await openPrompts();
  await escapeWindow();
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'Escape closed the view', 4000);
  say('A8 Escape leaves the library but keeps the panel open',
    await ctx.evaljs("document.getElementById('void-intelligence').open === true"));

  /* ================= B. an unsent draft survives view switches ================= */

  await evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.value = 'an unsent draft';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`);
  await openPrompts();
  await closePrompts();
  await openPrompts();
  await closePrompts();
  say('B1 an unsent message survives both views', await ctx.evaljs(
    "document.querySelector('.void-intelligence__input').value === 'an unsent draft'"));
  say('B2 the active conversation is untouched by view switches', await evl(`
    return window.VoidIntelligence.history().length === 2 &&
      window.VoidIntelligence.history()[1].text === 'Oldest answer';`));
  const activeBefore = await ctx.evaljs('window.VoidIntelligenceStore.getActiveConversationId()');
  say('B3 the stored active conversation is untouched', activeBefore === conversationId, String(activeBefore));
  say('B4 no Worker call is made while opening and closing the library', (await net()).length === netBaseline,
    netBaseline + ' vs ' + (await net()).length);

  /* ================= C. create, edit, star, filter, search ================= */

  await evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`);
  await openPrompts();
  await startForm();
  say('C1 New opens a compact form inside the panel', await evl(`
    var section = document.querySelector('.void-intelligence__prompts');
    var form = document.querySelector('.void-intelligence__prompts-form');
    return form.hidden === false && section.classList.contains('is-editing') &&
      document.querySelector('.void-intelligence__prompts-new').hidden === true &&
      document.querySelector('.void-intelligence__prompts-list').getBoundingClientRect().height === 0;`));
  await evl("document.querySelector('.void-intelligence__prompts-form-save').click(); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__prompts-form-note').hidden === false",
    'required note shown', 4000);
  say('C2 saving an empty form is refused with a sentence', await evl(`
    var note = document.querySelector('.void-intelligence__prompts-form-note');
    return note.textContent.indexOf('required') !== -1 &&
      document.querySelector('.void-intelligence__prompts-form').hidden === false;`));

  await fillForm('Lyric opener', 'music', 'Write a first line about rain and the quiet hours.');
  await saveForm();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'first prompt drawn', 6000);
  say('C3 a saved prompt joins the list and closes the form', await evl(`
    var item = document.querySelector('.void-intelligence__prompts-item');
    return item.getAttribute('data-favorite') !== 'true' &&
      item.querySelector('.void-intelligence__prompts-item-title').textContent === 'Lyric opener' &&
      item.querySelector('.void-intelligence__prompts-cat').textContent === 'Music' &&
      item.querySelector('.void-intelligence__prompts-preview').textContent ===
        'Write a first line about rain and the quiet hours.';`));

  await createPrompt('Scene study', 'writing', 'Describe a train station at dawn.');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 2",
    'second prompt drawn', 6000);
  await createPrompt(LONG_TITLE, 'general', LONG_BODY);
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 3",
    'third prompt drawn', 6000);

  const namesNow = await evl(`
    return Array.prototype.map.call(
      document.querySelectorAll('.void-intelligence__prompts-item .void-intelligence__prompts-item-title'),
      function (node) { return node.textContent; });`);
  say('C4 the list is newest first', JSON.stringify(namesNow) === JSON.stringify([LONG_TITLE, 'Scene study', 'Lyric opener']),
    JSON.stringify(namesNow));

  let db = await dump();
  const byTitle = (title) => (db.prompts || []).filter((p) => p.title === title)[0] || {};
  const lyric = byTitle('Lyric opener');
  const scene = byTitle('Scene study');
  const long = byTitle(LONG_TITLE);
  say('C5 the stored record has the documented shape', !!lyric.id && lyric.category === 'music' &&
    lyric.favorite === false && typeof lyric.createdAt === 'number' &&
    typeof lyric.updatedAt === 'number' && Object.keys(lyric).sort().join(',') ===
    'category,createdAt,favorite,id,text,title,updatedAt', JSON.stringify(lyric));

  await clickItemButton(scene.id, '.void-intelligence__prompts-edit');
  await ctx.waitFor("document.querySelector('.void-intelligence__prompts-form').hidden === false",
    'edit form open', 4000);
  say('C6 Edit opens the form filled with the saved prompt', await evl(`
    return document.querySelector('.void-intelligence__prompts-name').value === 'Scene study' &&
      document.querySelector('.void-intelligence__prompts-category').value === 'writing' &&
      document.querySelector('.void-intelligence__prompts-text').value === 'Describe a train station at dawn.' &&
      document.querySelector('.void-intelligence__prompts-title').textContent === 'Edit prompt';`));
  await evl(`
    document.querySelector('.void-intelligence__prompts-name').value = 'Scene study revised';
    return true;`);
  await saveForm();
  await ctx.waitFor("Array.prototype.some.call(document.querySelectorAll('.void-intelligence__prompts-item-title'), function (n) { return n.textContent === 'Scene study revised'; })",
    'edited title drawn', 6000);
  db = await dump();
  say('C7 the edit is stored and bumps the row to the top', (db.prompts.filter((p) => p.id === scene.id)[0] || {}).title ===
    'Scene study revised' && (await itemText(scene.id)) === 'Scene study revised');

  await clickItemButton(lyric.id, '.void-intelligence__prompts-star');
  await ctx.waitFor("document.querySelector('" + itemSelector(lyric.id) + "').getAttribute('data-favorite') === 'true'",
    'favorite marked', 4000);
  db = await dump();
  say('C8 the star writes the favorite flag', (db.prompts.filter((p) => p.id === lyric.id)[0] || {}).favorite === true &&
    (await evl("return document.querySelector('" + itemSelector(lyric.id) + " .void-intelligence__prompts-star').getAttribute('aria-pressed') === 'true'")));

  await chip('favorites');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'favorites filtered', 4000);
  say('C9 the Favorites chip shows only starred prompts',
    (await rowCount()) === 1 && (await itemText(lyric.id)) === 'Lyric opener');
  await chip('all');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 3",
    'all prompts back', 4000);

  await evl(`
    var search = document.querySelector('.void-intelligence__prompts-search');
    search.value = 'quiet';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`);
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'search narrowed', 4000);
  say('C10 search matches the prompt body', (await itemText(lyric.id)) === 'Lyric opener');
  await evl(`
    var search = document.querySelector('.void-intelligence__prompts-search');
    search.value = 'zzzz';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`);
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 0",
    'search emptied the list', 4000);
  say('C11 a miss is explained, not silent', await evl(`
    var empty = document.querySelector('.void-intelligence__prompts-empty');
    return empty.hidden === false && empty.textContent.indexOf('No prompt matches') !== -1;`));
  await evl(`
    var search = document.querySelector('.void-intelligence__prompts-search');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`);
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 3",
    'search cleared', 4000);

  await chip('music');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'music filter applied', 4000);
  say('C12 the Music chip is discoverable and narrows the list', (await itemText(lyric.id)) === 'Lyric opener');
  await chip('writing');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'writing filter applied', 4000);
  say('C13 switching category replaces the filter', (await itemText(scene.id)) === 'Scene study revised');
  await chip('all');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 3",
    'unfiltered again', 4000);

  /* ================= D. copy and insert never send ================= */

  await evl(`
    window.__clip = null;
    var writer = { writeText: function (t) { window.__clip = String(t); return Promise.resolve(); } };
    try { Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: function () { return writer; } }); } catch (e) {}
    try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: writer }); } catch (e) {}
    return !!(navigator.clipboard && navigator.clipboard.writeText);`);
  await clickItemButton(lyric.id, '.void-intelligence__prompts-copy');
  await ctx.waitFor("document.querySelector('" + itemSelector(lyric.id) + " .void-intelligence__prompts-copy').textContent === 'Copied'",
    'copy confirmed', 4000);
  say('D1 Copy puts the full prompt text on the clipboard', await ctx.evaljs(
    "window.__clip === 'Write a first line about rain and the quiet hours.'"), await ctx.evaljs('window.__clip'));

  await evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.value = 'Ref ';
    input.setSelectionRange(4, 4);
    return true;`);
  await clickItemButton(lyric.id, '.void-intelligence__prompts-use');
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'view closed after insert', 4000);
  say('D2 Use inserts at the caret and closes the view', await ctx.evaljs(
    "document.querySelector('.void-intelligence__input').value === 'Ref Write a first line about rain and the quiet hours.'"));
  say('D3 selecting a prompt does not send it', (await completes()).length === 0);

  await openPrompts();
  await evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`);
  await clickItemButton(long.id, '.void-intelligence__prompts-use');
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'long insert closed the view', 4000);
  const clamped = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var notice = document.querySelector('.void-intelligence__notice');
    return { length: input.value.length,
      trimmed: notice.hidden === false && notice.textContent.indexOf('longer than one message') !== -1,
      count: document.querySelector('.void-intelligence__count').textContent };`);
  say('D4 a prompt longer than one message is clamped and explained',
    clamped.length === 1800 && clamped.trimmed && clamped.count === '0', JSON.stringify(clamped));
  say('D5 the trim is still not a send', (await completes()).length === 0);

  await evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`);

  /* ================= E. the conversation is untouched ================= */

  db = await dump();
  say('E1 conversations and messages are exactly as seeded',
    db.conversations.length === 1 && db.messages.length === 2 &&
    db.conversations[0].id === conversationId, JSON.stringify({
      c: db.conversations.length, m: db.messages.length }));
  say('E2 the prompt view never rewrites the active pointer',
    (await ctx.evaljs('window.VoidIntelligenceStore.getActiveConversationId()')) === conversationId);
  say('E3 the composer holds the insert, the conversation holds its own turns',
    (await ctx.evaljs('window.VoidIntelligence.history().length')) === 2);

  /* ================= F. delete needs confirmation ================= */

  await openPrompts();
  await clickItemButton(scene.id, '.void-intelligence__prompts-remove');
  await ctx.waitFor("document.querySelector('.void-intelligence__prompts-confirm').hidden === false",
    'delete confirmation shown', 4000);
  say('F1 delete asks first and names the prompt as text', await evl(`
    var text = document.querySelector('.void-intelligence__prompts-confirm-text').textContent;
    return text.indexOf('Scene study revised') !== -1 &&
      document.querySelectorAll('.void-intelligence__prompts-item').length === 3;`));
  await evl("document.querySelector('.void-intelligence__prompts-cancel').click(); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__prompts-confirm').hidden === true",
    'confirmation dismissed', 4000);
  db = await dump();
  say('F2 cancelling deletes nothing', db.prompts.length === 3 && (await rowCount()) === 3);

  await clickItemButton(scene.id, '.void-intelligence__prompts-remove');
  await ctx.waitFor("document.querySelector('.void-intelligence__prompts-confirm').hidden === false",
    'confirmation again', 4000);
  await evl("document.querySelector('.void-intelligence__prompts-confirm-delete').click(); return true;");
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 2",
    'prompt removed', 6000);
  db = await dump();
  say('F3 confirming deletes just that prompt', db.prompts.length === 2 &&
    !db.prompts.some((p) => p.id === scene.id) &&
    db.prompts.some((p) => p.id === lyric.id), JSON.stringify(db.prompts.map((p) => p.title)));

  /* ================= G. stored markup is text ================= */

  await evl(`(function () {
    return window.VoidIntelligenceStore.createPrompt({
      title: ${JSON.stringify(XSS_TITLE)},
      text: ${JSON.stringify(XSS_BODY)},
      category: 'lab'
    }).then(function () { return true; });
  })()`);
  await closePrompts();
  await openPrompts();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 3",
    'markup prompt drawn', 6000);
  say('G1 a markup-shaped title and body render as literal text', await evl(`
    var item = null;
    var names = document.querySelectorAll('.void-intelligence__prompts-item-title');
    for (var i = 0; i < names.length; i++) {
      if (names[i].textContent === ${JSON.stringify(XSS_TITLE)}) item = names[i].closest('.void-intelligence__prompts-item');
    }
    if (!item) return false;
    var preview = item.querySelector('.void-intelligence__prompts-preview');
    return preview.textContent === ${JSON.stringify(XSS_BODY)} && names[0].children.length === 0;`));
  say('G2 the payload never executes or becomes elements', await evl(`
    return !('__xss' in window) &&
      document.querySelectorAll('.void-intelligence__prompts-list img').length === 0 &&
      document.querySelectorAll('.void-intelligence__prompts-list svg').length === 0;`));

  /* ================= H. long titles and bodies ================= */

  say('H1 the 80-character title is kept as one clipped row', await evl(`
    var item = document.querySelector('${itemSelector(long.id)}');
    var name = item && item.querySelector('.void-intelligence__prompts-item-title');
    var preview = item && item.querySelector('.void-intelligence__prompts-preview');
    if (!name || !preview) return false;
    return name.textContent.length === 80 && preview.textContent.length <= 401 &&
      preview.scrollHeight > 0;`));
  say('H2 the long body is clipped, the row does not overflow', await evl(`
    var list = document.querySelector('.void-intelligence__prompts-list');
    var item = document.querySelector('${itemSelector(long.id)}');
    var rect = list.getBoundingClientRect();
    var row = item.getBoundingClientRect();
    return list.scrollWidth <= list.clientWidth + 1 &&
      row.right <= rect.right + 1 && row.left >= rect.left - 1;`));
  say('H3 the full long body is still stored intact', (await (async () => {
    const current = await dump();
    const record = current.prompts.filter((p) => p.id === long.id)[0] || {};
    return record.text === LONG_BODY;
  })()));

  /* ================= R. right-to-left and left-to-right ================= */

  await ctx.evaljs('new Promise(function (resolve) { requestAnimationFrame(function () { setTimeout(resolve, 120); }); })');
  await ctx.shot('prompts-desktop');

  await evl("window.VoidIntelligence.setLang('fa'); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('dir') === 'rtl'",
    'panel switched to RTL', 4000);
  await ctx.waitFor("document.querySelector('.void-intelligence__prompts-title').textContent === 'کتابخانهٔ پرامپت'",
    'Persian prompt labels', 4000);
  say('R1 Persian lays the library out right-to-left', await evl(`
    var panel = document.getElementById('void-intelligence');
    var chips = document.querySelectorAll('.void-intelligence__prompts-chip');
    return panel.getAttribute('dir') === 'rtl' &&
      document.querySelector('.void-intelligence__prompts-new').textContent === 'تازه' &&
      chips[0].textContent === 'همه' &&
      chips[1].textContent === 'ستاره‌دار' &&
      document.querySelectorAll('.void-intelligence__prompts-item').length === 3;`));
  say('R2 Persian text stays auto-directional inside the rows', await evl(`
    var names = document.querySelectorAll('.void-intelligence__prompts-item-title');
    var previews = document.querySelectorAll('.void-intelligence__prompts-preview');
    for (var i = 0; i < names.length; i++) {
      if (names[i].getAttribute('dir') !== 'auto') return false;
    }
    for (var j = 0; j < previews.length; j++) {
      if (previews[j].getAttribute('dir') !== 'auto') return false;
    }
    return true;`));

  await evl("window.VoidIntelligence.setLang('en'); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__prompts-title').textContent === 'Prompt library'",
    'English labels restored', 4000);
  say('R3 English lays the library out left-to-right', await evl(`
    return document.getElementById('void-intelligence').getAttribute('dir') === 'ltr' &&
      document.querySelector('.void-intelligence__prompts-chip').textContent === 'All';`));

  /* ================= M. the phone width ================= */

  await ctx.setViewport(360, 640, true);
  await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 180); })');
  say('M1 the library fits a 360px phone screen', await evl(`
    var panel = document.querySelector('.void-intelligence__panel');
    var rect = panel.getBoundingClientRect();
    var list = document.querySelector('.void-intelligence__prompts-list');
    var items = list.querySelectorAll('.void-intelligence__prompts-item');
    var inside = rect.left >= -1 && rect.top >= -1 &&
      rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1;
    var noScroll = list.scrollWidth <= list.clientWidth + 1;
    var rowsFit = true;
    for (var i = 0; i < items.length; i++) {
      if (items[i].getBoundingClientRect().right > rect.right + 1) rowsFit = false;
    }
    return inside && noScroll && rowsFit;`));
  await ctx.shot('prompts-mobile');
  await ctx.setViewport(1280, 900, false);

  /* ================= P. persistence across a reload ================= */

  await ctx.navigate(PAGE);
  await ctx.waitFor('!!window.VoidIntelligence && window.VoidIntelligenceStore.mode() === "idb"',
    'modules after reload', 20000);
  await openPanel();
  await openPrompts();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 3",
    'prompts after reload', 6000);
  say('P1 prompts survive a reload', await evl(`
    var names = Array.prototype.map.call(
      document.querySelectorAll('.void-intelligence__prompts-item-title'),
      function (node) { return node.textContent; });
    return names.indexOf('Lyric opener') !== -1 && names.indexOf(${JSON.stringify(XSS_TITLE)}) !== -1;`));
  await chip('favorites');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'favorite filter after reload', 4000);
  say('P2 the favorite flag survives the reload', (await itemText(lyric.id)) === 'Lyric opener');
  await chip('all');
  say('P3 the conversation was not disturbed by any of this', await ctx.evaljs(
    'window.VoidIntelligenceStore.getActiveConversationId()') === conversationId &&
    (await ctx.evaljs('window.VoidIntelligence.history().length')) === 2);

  /* ================= N. the wire stays out of the library ================= */

  let entries = await net();
  say('N1 opening, searching, editing and inserting call no completion', (await completes()).length === 0,
    JSON.stringify(entries.map((entry) => entry.url)));
  say('N2 the only Worker traffic is the existing session mint',
    entries.every((entry) => entry.url.indexOf('/v1/session') !== -1), JSON.stringify(entries.map((entry) => entry.url)));
  let bodyClean = true;
  for (const entry of entries) {
    if (entry.body.indexOf(lyric.id) !== -1 || entry.body.indexOf(conversationId) !== -1) bodyClean = false;
    if (entry.body.indexOf('Lyric opener') !== -1 || entry.body.indexOf('favorite') !== -1) bodyClean = false;
  }
  say('N3 no prompt id, title, category or flag leaves the page', bodyClean);

  /* ================= S. an explicit send carries only the message ================= */

  await evl("window.__queueReply('An answer about rain.'); return true;");
  await evl("window.__send('A line about rain, please'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 4 && window.VoidIntelligence.history()[3].state === "done"',
    'explicit send completed', 8000);
  const wire = (await completes())[0] || { body: '' };
  let parsed = null;
  try { parsed = JSON.parse(wire.body); } catch (e) {}
  say('S1 only a deliberate Send reaches the Worker', (await completes()).length === 1);
  say('S2 the payload carries the message, not the library', !!parsed &&
    Object.keys(parsed).sort().join(',') === 'lang,messages' &&
    JSON.stringify(parsed.messages).indexOf('A line about rain, please') !== -1);
  say('S3 no prompt record rides along', wire.body.indexOf(lyric.id) === -1 &&
    wire.body.indexOf('Lyric opener') === -1 && wire.body.indexOf('favorite') === -1 &&
    wire.body.indexOf('"category"') === -1);
  db = await dump();
  say('S4 the send appended to the one conversation, it did not create another',
    db.conversations.length === 1 && db.messages.length === 4 &&
    (await ctx.evaljs('window.VoidIntelligenceStore.getActiveConversationId()')) === conversationId,
    JSON.stringify({ c: db.conversations.length, m: db.messages.length }));

  /* ================= T. the empty state after clearing ================= */

  await evl(`(function () {
    var store = window.VoidIntelligenceStore;
    return store.listPrompts().then(function (rows) {
      return Promise.all(rows.map(function (row) { return store.deletePrompt(row.id); }));
    }).then(function () { return true; });
  })()`);
  await closePrompts();
  await openPrompts();
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 0",
    'library cleared', 6000);
  say('T1 an emptied library returns to its empty state', await evl(`
    var empty = document.querySelector('.void-intelligence__prompts-empty');
    return empty.hidden === false && empty.textContent.indexOf('No prompts yet') !== -1 &&
      document.querySelector('.void-intelligence__prompts-new').hidden === false;`));

  /* ================= K. IndexedDB unavailable ================= */

  await ctx.navigate(NOIDB);
  await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore', 'modules without IndexedDB', 20000);
  await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'memory'", 'store degrades to memory', 8000);
  await openPanel();
  await openPrompts();
  say('K1 memory mode says plainly that nothing is being kept', await evl(`
    var note = document.querySelector('.void-intelligence__prompts-note');
    return note.hidden === false &&
      note.textContent.indexOf('not keeping the prompt library') !== -1 &&
      note.textContent.indexOf('last only while this tab is open') !== -1;`));
  await createPrompt('Tab-local prompt', 'music', 'Held in memory only.');
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'memory prompt listed', 6000);
  say('K2 the library still works while the database is unavailable', await evl(`
    var item = document.querySelector('.void-intelligence__prompts-item');
    return item.querySelector('.void-intelligence__prompts-item-title').textContent === 'Tab-local prompt';`));
  say('K3 no Worker call is made in memory mode either',
    (await net()).every((entry) => entry.url.indexOf('/v1/session') !== -1));
  await ctx.shot('prompts-memory');
}
