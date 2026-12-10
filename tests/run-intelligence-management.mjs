/* Settings gateway and backup — real-browser suite.
 *
 *   node tests/signals-public-server.mjs 8788
 *   node ../harness/cdp-run-h1.mjs tests/run-intelligence-management.mjs \
 *        --url=http://127.0.0.1:8788/tests/intel-store.html
 *
 * The real index.html, scripts and DOM are driven end to end, with only the Intelligence
 * Worker stubbed. Downloads are captured before Chrome touches the disk (the anchor's click
 * is recorded and the Blob is read back), so the exported JSON is the bytes the page built.
 * Import files are handed to the same hidden input the gateway clicks, through DataTransfer.
 */
const MOCK = process.env.VOID_MOCK || 'http://127.0.0.1:8788';
const PAGE = MOCK + '/index.html?local-api=1';
const NOIDB = MOCK + '/index.html?local-api=1&noidb=1';
const FIXTURE = MOCK + '/tests/intel-store.html';

const now = Date.now();
const REPLACE_FILE = {
  format: 'void-intelligence-history',
  version: 1,
  exportedAt: now,
  conversations: [{ id: 'mgmt-replace', title: 'Replacement thread', createdAt: now, updatedAt: now }],
  messages: [
    { id: 'mgmt-replace-u', conversationId: 'mgmt-replace', role: 'user', content: 'Who is listening?', createdAt: now, seq: 1, status: 'done' },
    { id: 'mgmt-replace-a', conversationId: 'mgmt-replace', role: 'assistant', content: 'The room.', createdAt: now + 1, seq: 2, status: 'done' }
  ]
};
const SOLO_PROMPT_FILE = {
  format: 'void-intelligence-prompts',
  version: 1,
  exportedAt: now,
  prompts: [{
    id: 'mgmt-solo', title: 'Solo prompt', text: 'Say only this.',
    category: 'general', favorite: false, createdAt: now, updatedAt: now
  }]
};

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
      return jsonResponse(200, { ok: true, reply: 'Mock answer.', recommendations: [], catalog_available: true });
    }
    return jsonResponse(404, { ok: false, error: 'not_found' });
  };
  /* Downloads: record the anchor, keep the Blob, never leave the page. */
  window.__downloads = [];
  window.__lastBlob = null;
  var anchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.download) {
      window.__downloads.push({ name: this.download, href: String(this.href) });
      return;
    }
    return anchorClick.apply(this, arguments);
  };
  var createObjectURL = URL.createObjectURL;
  URL.createObjectURL = function (blob) {
    window.__lastBlob = blob;
    return createObjectURL.call(URL, blob);
  };
  URL.revokeObjectURL = function () {};
  /* Headless Chrome has no file chooser: a real input.click() would leave the input empty and
     the suite could never hand it a file. Record the click instead; the suite then fills the
     same input and fires the same change event a picker would. */
  window.__fileClicks = 0;
  var inputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') { window.__fileClicks++; return; }
    return inputClick.apply(this, arguments);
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
  const manageOpen = () => ctx.evaljs("document.querySelector('.void-intelligence__manage').open === true");
  const manageClosed = () => ctx.evaljs("document.querySelector('.void-intelligence__manage').open !== true");
  const statusText = () => ctx.evaljs("document.querySelector('.void-intelligence__manage-status').textContent");
  const gear = (action) => evl("document.querySelector('.void-intelligence__gear')." + action + "; return true;");

  const openPanel = async () => {
    await evl('window.VoidIntelligence.open(); return true;');
    await ctx.waitFor('document.getElementById("void-intelligence").open === true && !document.querySelector(".void-intelligence__input").disabled',
      'composer enabled', 8000);
  };
  const openManage = async () => {
    await gear('click()');
    await ctx.waitFor("document.querySelector('.void-intelligence__manage').open === true", 'gateway open', 4000);
  };
  const closeManage = async () => {
    await evl("document.querySelector('.void-intelligence__manage-close').click(); return true;");
    await ctx.waitFor("document.querySelector('.void-intelligence__manage').open !== true", 'gateway closed', 4000);
  };
  const waitStatus = (fragment, label) => ctx.waitFor(
    "document.querySelector('.void-intelligence__manage-status').hidden === false && " +
    "document.querySelector('.void-intelligence__manage-status').textContent.indexOf(" + JSON.stringify(fragment) + ") !== -1",
    label || ('status ' + fragment), 6000);
  const clickExport = async (selector) => {
    await evl("document.querySelector('" + selector + "').click(); return true;");
  };
  const readLastBlob = () => evl(`
    if (!window.__lastBlob) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result)); };
      reader.onerror = function () { resolve(null); };
      reader.readAsText(window.__lastBlob);
    });`);
  const importJson = async (selector, payload) => {
    await evl(`
      document.querySelector('${selector}').click();
      var input = document.querySelector('.void-intelligence__manage-file');
      var file = new File([${JSON.stringify(JSON.stringify(payload))}], 'backup.json', { type: 'application/json' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;`);
  };
  const importOversized = async (selector) => {
    await evl(`
      document.querySelector('${selector}').click();
      var input = document.querySelector('.void-intelligence__manage-file');
      var file = new File([new Uint8Array(5 * 1024 * 1024 + 512)], 'huge.json', { type: 'application/json' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;`);
  };
  const selectMode = (value) => evl(`
    var inputs = document.querySelectorAll('.void-intelligence__manage-mode input');
    for (var i = 0; i < inputs.length; i++) {
      if (inputs[i].value === '${value}') inputs[i].click();
    }
    return true;`);
  const clickRestore = () => evl("document.querySelector('.void-intelligence__manage-restore').click(); return true;");
  const clickReplace = () => evl("document.querySelector('.void-intelligence__manage-confirm-replace').click(); return true;");
  const activeClass = () => ctx.evaljs('(document.activeElement && document.activeElement.className) || ""');
  /* Headless CDP key events never reach this page (a probe records zero keydowns), so the
     Escape is dispatched at the focused node the way the other suites do it. The gateway
     listens on keydown, which is the same path a hardware key takes. */
  const escape = () => evl(`
    var manage = document.querySelector('.void-intelligence__manage');
    var target = manage && manage.contains(document.activeElement) ? document.activeElement : manage;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return true;`);

  /* ================= setup: clean origin, seeded data ================= */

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
    var first = await store.createPrompt({ title: 'Lyric opener', text: 'Open with rain.', category: 'music' });
    await store.updatePrompt(first.prompt.id, { favorite: true });
    await store.createPrompt({ title: 'Clip fixer', text: 'Tighten this line.', category: 'writing' });
    return { conversationId: created.conversation.id };
  })()`);
  say('0.1 seeded conversation and two prompts', !!(seeded && seeded.conversationId), JSON.stringify(seeded));
  const conversationId = seeded.conversationId;

  for (let attempt = 0; attempt < 3; attempt++) {
    await ctx.navigate(PAGE);
    await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore && !!window.__dump',
      'panel and store modules loaded', 20000);
    try {
      await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'idb'", 'store opened in idb mode', 8000);
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  await ctx.waitFor('window.VoidIntelligence.history().length === 2', 'active conversation restored', 10000);
  await openPanel();
  const netBaseline = (await net()).length;

  /* ================= A. the one new control ================= */

  say('A1 the gear is a single control at the end of the head action row', await evl(`
    var gears = document.querySelectorAll('.void-intelligence__gear');
    var gear = gears[0];
    if (!gear) return false;
    var row = document.querySelector('.void-intelligence__head-actions');
    var close = document.querySelector('.void-intelligence__close');
    var composer = document.querySelector('.void-intelligence__composer');
    var icons = row ? row.querySelectorAll('button') : [];
    var neighbor = icons[icons.length - 2];
    if (!row || gear.parentNode !== row || !close || !neighbor) return false;
    var r = gear.getBoundingClientRect();
    var n = neighbor.getBoundingClientRect();
    return gears.length === 1 &&
      icons[icons.length - 1] === close && neighbor === gear &&
      gear.tagName === 'BUTTON' && gear.type === 'button' &&
      gear.getAttribute('aria-haspopup') === 'dialog' &&
      gear.getAttribute('aria-expanded') === 'false' &&
      gear.getAttribute('aria-label') === 'Settings and data' &&
      r.width === n.width && r.height === n.height && r.height >= 30 &&
      Math.abs((r.top + r.bottom) / 2 - (n.top + n.bottom) / 2) <= 1 &&
      !composer.contains(gear) &&
      !document.querySelector('.void-intelligence__foot');`));
  say('A2 the composer holds the counter, a hidden Clear, and Send', await evl(`
    var actions = document.querySelector('.void-intelligence__actions');
    var clear = actions.querySelector('.void-intelligence__draft-clear');
    return actions.children.length === 3 &&
      !!actions.querySelector('.void-intelligence__count') &&
      !!clear && clear.hidden &&
      !!actions.querySelector('.void-intelligence__send');`));
  say('A3 no backup control is visible while the gateway is closed', await evl(`
    var manage = document.querySelector('.void-intelligence__manage');
    var actions = document.querySelectorAll('.void-intelligence__manage-action');
    for (var i = 0; i < actions.length; i++) {
      if (actions[i].offsetParent !== null) return false;
    }
    return manage.open !== true && actions.length === 4;`));
  say('A4 the privacy sentence keeps its full text', await evl(`
    var note = document.querySelector('.void-intelligence__footnote');
    return note.textContent.indexOf('No microphone') === 0 &&
      note.textContent.indexOf('this browser on this device') !== -1;`));
  say('A5 the subtitle is one short, single line', await evl(`
    var hint = document.querySelector('.void-intelligence__hint');
    var size = parseFloat(window.getComputedStyle(hint).fontSize);
    return hint.textContent === 'Explore music. Create something new.' &&
      hint.offsetParent !== null &&
      hint.scrollWidth <= hint.clientWidth + 1 &&
      hint.getBoundingClientRect().height <= size * 1.6 + 0.5;`));
  say('A6 the title line carries a silent Void Admin icon link', await evl(`
    var link = document.querySelector('.void-intelligence__admin-entry');
    var title = document.querySelector('.void-intelligence__title');
    var titles = document.querySelector('.void-intelligence__titles');
    var actions = document.querySelector('.void-intelligence__head-actions');
    if (!link || !title || !titles || !actions) return false;
    var lr = link.getBoundingClientRect();
    var tr = title.getBoundingClientRect();
    var ar = actions.getBoundingClientRect();
    var svg = link.querySelector('svg');
    return titles.contains(link) && link.previousElementSibling === title &&
      link.tagName === 'A' && link.tabIndex === 0 &&
      link.textContent.trim() === '' && !link.hasAttribute('title') &&
      link.getAttribute('href') === 'https://minoodar.github.io/void/?admin=true' &&
      link.pathname === '/void/' && link.search === '?admin=true' &&
      link.target === '_blank' && link.rel === 'noopener noreferrer' &&
      link.getAttribute('aria-label') === 'Open Void Admin in a new tab' &&
      !!svg && svg.getAttribute('aria-hidden') === 'true' &&
      lr.width > 0 && lr.width <= 24 && lr.height <= 24 &&
      lr.left >= tr.right - 0.5 && lr.left - tr.right <= 8 &&
      Math.abs((lr.top + lr.bottom) / 2 - (tr.top + tr.bottom) / 2) <= 2 &&
      lr.right <= ar.left + 0.5;`));
  say('A7 the icon leaves the title on one line and the head unbroken', await evl(`
    var title = document.querySelector('.void-intelligence__title');
    var head = document.querySelector('.void-intelligence__head');
    var link = document.querySelector('.void-intelligence__admin-entry');
    var size = parseFloat(window.getComputedStyle(title).fontSize);
    var tr = title.getBoundingClientRect();
    var lr = link.getBoundingClientRect();
    return title.getClientRects().length === 1 &&
      tr.height <= size * 1.8 + 0.5 &&
      lr.top >= tr.top - 0.5 && lr.bottom <= tr.bottom + 0.5 &&
      head.scrollWidth <= head.clientWidth + 1;`));
  await ctx.shot('admin-entry-desktop');

  /* ================= B. open, focus, close ================= */

  await openManage();
  say('B1 the gateway opens inside the open panel', await evl(`
    return document.getElementById('void-intelligence').open === true &&
      document.querySelector('.void-intelligence__manage').open === true &&
      document.querySelector('.void-intelligence__gear').getAttribute('aria-expanded') === 'true';`));
  say('B2 focus lands on the first section action', (await activeClass()).indexOf('manage-history') !== -1, await activeClass());
  say('B3 the gateway carries the three sections and four actions', await evl(`
    var sections = document.querySelectorAll('.void-intelligence__manage-section');
    var actions = document.querySelectorAll('.void-intelligence__manage-action');
    return sections.length === 3 && actions.length === 4 &&
      !!document.querySelector('.void-intelligence__manage-export-history') &&
      !!document.querySelector('.void-intelligence__manage-import-history') &&
      !!document.querySelector('.void-intelligence__manage-export-prompts') &&
      !!document.querySelector('.void-intelligence__manage-import-prompts');`));

  await escape();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage').open !== true", 'Escape closes gateway', 4000);
  say('B4 Escape closes only the gateway and returns focus to the gear', await evl(`
    return document.getElementById('void-intelligence').open === true &&
      document.activeElement === document.querySelector('.void-intelligence__gear') &&
      document.querySelector('.void-intelligence__gear').getAttribute('aria-expanded') === 'false';`));

  await openManage();
  await evl("document.querySelector('.void-intelligence__manage').click(); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__manage').open !== true", 'backdrop click closes gateway', 4000);
  say('B5 a click on the gateway backdrop closes it', await manageClosed());

  /* ================= C. navigation to the existing faces ================= */

  await openManage();
  await evl("document.querySelector('.void-intelligence__manage-history').click(); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('data-view') === 'history'",
    'history view open', 4000);
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__history-item').length === 1",
    'history list drawn', 6000);
  say('C1 the history section opens the existing history view', await evl(`
    return document.querySelector('.void-intelligence__manage').open !== true &&
      document.querySelector('.void-intelligence__history-name').textContent === 'Kept thread';`));

  await openManage();
  await evl("document.querySelector('.void-intelligence__manage-prompts').click(); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('data-view') === 'prompts'",
    'prompt view open', 4000);
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 2",
    'prompt list drawn', 6000);
  say('C2 the prompt section opens the existing library, with the gear still reachable', await evl(`
    return document.querySelectorAll('.void-intelligence__prompts-item').length === 2 &&
      document.querySelector('.void-intelligence__gear').offsetParent !== null;`));

  await evl("document.querySelector('.void-intelligence__prompts-back').click(); return true;");
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')", 'back to conversation', 4000);

  /* ================= D. exports ================= */

  await openManage();
  await clickExport('.void-intelligence__manage-export-history');
  await waitStatus('Exported 1 conversations and 2 messages.', 'history export status');
  const historyJson = await readLastBlob();
  let historyBackup = null;
  try { historyBackup = JSON.parse(historyJson); } catch (e) {}
  say('D1 the history export is a complete versioned JSON document', !!historyBackup &&
    historyBackup.format === 'void-intelligence-history' && historyBackup.version === 1 &&
    typeof historyBackup.exportedAt === 'number' &&
    historyBackup.conversations.length === 1 && historyBackup.messages.length === 2 &&
    historyBackup.conversations[0].id === conversationId, String(historyJson).slice(0, 120));
  say('D2 the download keeps the agreed name shape', await evl(`
    var list = window.__downloads;
    return list.length === 1 && /^void-history-\\d{8}-\\d{4}\\.json$/.test(list[0].name) &&
      list[0].href.indexOf('blob:') === 0;`));

  await clickExport('.void-intelligence__manage-export-prompts');
  await waitStatus('Exported 2 prompts.', 'prompt export status');
  const promptsJson = await readLastBlob();
  let promptsBackup = null;
  try { promptsBackup = JSON.parse(promptsJson); } catch (e) {}
  say('D3 the prompt export is a complete versioned JSON document', !!promptsBackup &&
    promptsBackup.format === 'void-intelligence-prompts' && promptsBackup.version === 1 &&
    promptsBackup.prompts.length === 2 &&
    promptsBackup.prompts.some(function (item) { return item.title === 'Lyric opener' && item.favorite === true; }),
    String(promptsJson).slice(0, 120));
  say('D4 the prompt download keeps the agreed name shape', await evl(`
    var list = window.__downloads;
    return list.length === 2 && /^void-prompts-\\d{8}-\\d{4}\\.json$/.test(list[1].name);`));

  /* ================= E. prompt merge, duplicate, replace ================= */

  await evl(`return window.VoidIntelligenceStore.listPrompts().then(function (rows) {
    return Promise.all(rows.map(function (row) { return window.VoidIntelligenceStore.deletePrompt(row.id); }));
  }).then(function () { return true; });`);
  await importJson('.void-intelligence__manage-import-prompts', promptsBackup);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false",
    'prompt preview shown', 6000);
  say('E1 the preview counts the file before anything is written', await evl(`
    var text = document.querySelector('.void-intelligence__manage-preview-text').textContent;
    return text === 'Prompt library backup · 2 prompts.';`));
  let db = await dump();
  say('E2 preview writes nothing', db.prompts.length === 0, 'prompts=' + db.prompts.length);

  await clickRestore();
  await waitStatus('Added 2 prompts.', 'prompt merge done');
  db = await dump();
  say('E3 Restore merges the prompts into the existing store', db.prompts.length === 2 &&
    db.prompts.some(function (row) { return row.title === 'Lyric opener' && row.favorite === true; }));

  await importJson('.void-intelligence__manage-import-prompts', promptsBackup);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false", 'second preview', 6000);
  await clickRestore();
  await waitStatus('2 already in this browser', 'prompt duplicates skipped');
  db = await dump();
  say('E4 merging the same file changes nothing and says so', db.prompts.length === 2);

  await importJson('.void-intelligence__manage-import-prompts', SOLO_PROMPT_FILE);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false", 'solo preview', 6000);
  await selectMode('replace');
  await clickRestore();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-confirm').hidden === false",
    'replace confirmation shown', 4000);
  say('E5 Replace asks a second question and defaults focus to Cancel', await evl(`
    var confirm = document.querySelector('.void-intelligence__manage-confirm');
    var cancel = document.querySelector('.void-intelligence__manage-confirm-cancel');
    return confirm.hidden === false &&
      document.activeElement === cancel &&
      document.querySelector('.void-intelligence__manage-preview').hidden === true;`));
  await clickReplace();
  await waitStatus('Restored 1 prompts.', 'prompt replace done');
  db = await dump();
  say('E6 Replace rewrites only the prompt library', db.prompts.length === 1 &&
    db.prompts[0].id === 'mgmt-solo' && db.conversations.length === 1,
    JSON.stringify({ prompts: db.prompts.map(function (p) { return p.id; }), conversations: db.conversations.length }));

  /* ================= F. history merge, duplicates, replace ================= */

  await evl(`return window.VoidIntelligenceStore.deleteAllConversations().then(function () { return true; })`);
  await importJson('.void-intelligence__manage-import-history', historyBackup);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false",
    'history preview', 6000);
  say('F1 the history preview counts conversations and messages', await evl(`
    return document.querySelector('.void-intelligence__manage-preview-text').textContent ===
      'History backup · 1 conversations · 2 messages.';`));
  db = await dump();
  say('F2 the preview still wrote nothing', db.conversations.length === 0 && db.messages.length === 0);

  await clickRestore();
  await waitStatus('Added 1 conversations and 2 messages.', 'history merge done');
  db = await dump();
  say('F3 Restore brings the conversation and its messages back', db.conversations.length === 1 &&
    db.messages.length === 2 && db.conversations[0].id === conversationId);

  await importJson('.void-intelligence__manage-import-history', historyBackup);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false", 'history duplicate preview', 6000);
  await clickRestore();
  await waitStatus('1 already in this browser', 'history duplicates skipped');
  db = await dump();
  say('F4 a duplicate conversation is skipped whole, with its messages', db.conversations.length === 1 &&
    db.messages.length === 2);

  await importJson('.void-intelligence__manage-import-history', REPLACE_FILE);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false", 'replace preview', 6000);
  await selectMode('replace');
  await clickRestore();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-confirm').hidden === false",
    'history replace confirmation', 4000);
  await escape();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-confirm').hidden === true",
    'Escape cancels the confirmation', 4000);
  say('F5 Escape backs out of the confirmation, not the gateway', await evl(`
    return document.querySelector('.void-intelligence__manage').open === true &&
      document.querySelector('.void-intelligence__manage-preview').hidden === false &&
      document.activeElement === document.querySelector('.void-intelligence__manage-restore');`));
  await clickRestore();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-confirm').hidden === false",
    'confirmation again', 4000);
  await clickReplace();
  await waitStatus('Restored 1 conversations and 2 messages.', 'history replace done');
  db = await dump();
  say('F6 Replace swaps the history, leaves prompts alone and clears the active pointer', db.conversations.length === 1 &&
    db.conversations[0].id === 'mgmt-replace' && db.messages.length === 2 &&
    db.prompts.length === 1 &&
    !(await ctx.evaljs('window.VoidIntelligenceStore.getActiveConversationId()')));
  say('F7 the in-memory transcript does not outlive a replaced history',
    (await ctx.evaljs('window.VoidIntelligence.history().length')) === 0);

  /* ================= G. guardrails ================= */

  await importJson('.void-intelligence__manage-import-prompts', historyBackup);
  await waitStatus('not a Void backup', 'wrong format refused');
  say('G1 a history file is refused by the prompt gateway', await evl(`
    return document.querySelector('.void-intelligence__manage-preview').hidden === true;`));

  const malformed = JSON.parse(JSON.stringify(REPLACE_FILE));
  malformed.conversations[0].injected = 'x';
  await importJson('.void-intelligence__manage-import-history', malformed);
  await waitStatus('not a Void backup', 'unknown key refused');

  const newer = JSON.parse(JSON.stringify(REPLACE_FILE));
  newer.version = 2;
  await importJson('.void-intelligence__manage-import-history', newer);
  await waitStatus('newer version of Void', 'newer version refused');

  await importOversized('.void-intelligence__manage-import-history');
  await waitStatus('larger than 5 MB', 'oversized file refused');

  const tooMany = {
    format: 'void-intelligence-prompts', version: 1, exportedAt: now,
    prompts: []
  };
  for (let i = 0; i < 301; i++) {
    tooMany.prompts.push({
      id: 'bulk-' + i, title: 'Bulk ' + i, text: 'Line ' + i,
      category: 'general', favorite: false, createdAt: now, updatedAt: now
    });
  }
  await importJson('.void-intelligence__manage-import-prompts', tooMany);
  await waitStatus('would exceed the local limits', 'over-limit file refused');

  const partial = JSON.parse(JSON.stringify(REPLACE_FILE));
  partial.conversations.push({ id: 'mgmt-broken', title: null, createdAt: now, updatedAt: now });
  await importJson('.void-intelligence__manage-import-history', partial);
  await waitStatus('not a Void backup', 'partly invalid file refused');
  db = await dump();
  say('G2 refused files changed nothing at all', db.conversations.length === 1 &&
    db.conversations[0].id === 'mgmt-replace' && db.messages.length === 2 && db.prompts.length === 1);

  /* ================= H. Escape layering and focus restoration ================= */

  await importJson('.void-intelligence__manage-import-history', REPLACE_FILE);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false", 'layering preview', 6000);
  await escape();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === true",
    'Escape cancels the preview', 4000);
  say('H1 the first Escape leaves the empty gateway', await evl(`
    return document.querySelector('.void-intelligence__manage').open === true &&
      document.activeElement === document.querySelector('.void-intelligence__manage-import-history');`));
  await escape();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage').open !== true", 'second Escape closes', 4000);
  say('H2 the second Escape closes the gateway and restores the gear', await evl(`
    return document.getElementById('void-intelligence').open === true &&
      document.activeElement === document.querySelector('.void-intelligence__gear');`));

  /* ================= I. direction ================= */

  await evl("window.VoidIntelligence.setLang('fa'); return true;");
  await openManage();
  say('I1 Persian reaches the gateway in RTL', await evl(`
    var panel = document.getElementById('void-intelligence');
    var manage = document.querySelector('.void-intelligence__manage');
    var title = document.querySelector('.void-intelligence__manage-title');
    var dir = window.getComputedStyle(manage).direction;
    return panel.getAttribute('dir') === 'rtl' && dir === 'rtl' &&
      document.querySelector('.void-intelligence__gear').getAttribute('aria-label') === 'تنظیمات و داده‌ها' &&
      title.textContent === 'تنظیمات و داده‌ها' &&
      document.querySelector('.void-intelligence__hint').textContent === 'موسیقی را کشف کن. چیزی تازه بساز.' &&
      document.querySelector('.void-intelligence__manage-history').textContent.indexOf('تاریخچه') !== -1;`));
  say('I1b the RTL head row mirrors with the gear beside Close', await evl(`
    var row = document.querySelector('.void-intelligence__head-actions').getBoundingClientRect();
    var close = document.querySelector('.void-intelligence__close').getBoundingClientRect();
    var gear = document.querySelector('.void-intelligence__gear').getBoundingClientRect();
    var clear = document.querySelector('.void-intelligence__clear').getBoundingClientRect();
    return close.right <= gear.left + 0.5 && gear.right <= clear.left + 0.5 &&
      row.left <= close.left && clear.right <= row.right + 0.5;`));
  say('I1c the admin icon follows the RTL title with its Persian label', await evl(`
    var link = document.querySelector('.void-intelligence__admin-entry');
    var title = document.querySelector('.void-intelligence__title');
    var titles = document.querySelector('.void-intelligence__titles');
    var lr = link.getBoundingClientRect();
    var tr = title.getBoundingClientRect();
    var tbr = titles.getBoundingClientRect();
    return window.getComputedStyle(link).direction === 'rtl' &&
      link.getAttribute('aria-label') === 'باز کردن مدیریت Void Admin در تب تازه' &&
      link.textContent.trim() === '' &&
      tr.right <= tbr.right + 0.5 &&
      lr.right <= tr.left + 0.5 && tr.left - lr.right <= 8 &&
      Math.abs((lr.top + lr.bottom) / 2 - (tr.top + tr.bottom) / 2) <= 2;`));
  await closeManage();
  await ctx.shot('header-rtl');
  await evl("window.VoidIntelligence.setLang('en'); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-title').textContent === 'Settings & data'",
    'English restored', 4000);
  say('I2 English lays the gateway out left-to-right', await evl(`
    return document.getElementById('void-intelligence').getAttribute('dir') === 'ltr' &&
      window.getComputedStyle(document.querySelector('.void-intelligence__manage')).direction === 'ltr' &&
      document.querySelector('.void-intelligence__hint').textContent === 'Explore music. Create something new.';`));
  say('I2b the LTR head row keeps the gear last before Close', await evl(`
    var row = document.querySelector('.void-intelligence__head-actions').getBoundingClientRect();
    var close = document.querySelector('.void-intelligence__close').getBoundingClientRect();
    var gear = document.querySelector('.void-intelligence__gear').getBoundingClientRect();
    var clear = document.querySelector('.void-intelligence__clear').getBoundingClientRect();
    return clear.right <= gear.left + 0.5 && gear.right <= close.left + 0.5 &&
      clear.left >= row.left - 0.5 && close.right <= row.right + 0.5;`));
  await ctx.shot('header-ltr');

  /* ================= J. sizes ================= */

  await ctx.setViewport(360, 640, true);
  await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 160); })');
  say('J1b the 360px head wraps to a full-width tool row', await evl(`
    var head = document.querySelector('.void-intelligence__head').getBoundingClientRect();
    var titles = document.querySelector('.void-intelligence__titles').getBoundingClientRect();
    var row = document.querySelector('.void-intelligence__head-actions');
    var rect = row.getBoundingClientRect();
    var hint = document.querySelector('.void-intelligence__hint');
    var title = document.querySelector('.void-intelligence__title');
    var link = document.querySelector('.void-intelligence__admin-entry');
    var lr = link.getBoundingClientRect();
    var buttons = row.querySelectorAll('button');
    var smallest = 999;
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i].getBoundingClientRect();
      if (!b.width || !b.height) return false;
      if (b.width < smallest) smallest = b.width;
      if (b.left < -0.5 || b.right > window.innerWidth + 0.5) return false;
    }
    var size = parseFloat(window.getComputedStyle(hint).fontSize);
    return buttons.length === 5 &&
      rect.top >= titles.bottom - 0.5 &&
      rect.width >= head.width - 1 &&
      rect.right <= head.right + 0.5 && rect.left >= head.left - 0.5 &&
      smallest >= 30 &&
      link.offsetParent !== null && lr.width <= 24 && lr.height <= 24 &&
      lr.left >= 0 && lr.right <= window.innerWidth + 0.5 && lr.bottom <= rect.top + 0.5 &&
      title.getClientRects().length === 1 &&
      hint.offsetParent !== null && hint.scrollWidth <= hint.clientWidth + 1 &&
      hint.getBoundingClientRect().height <= size * 1.6 + 0.5;`));
  await ctx.shot('header-mobile');
  await evl("window.VoidIntelligence.setLang('fa'); return true;");
  await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 160); })');
  say('J1c the 360px head mirrors in RTL with the subtitle on one line', await evl(`
    var panel = document.getElementById('void-intelligence');
    var titles = document.querySelector('.void-intelligence__titles').getBoundingClientRect();
    var row = document.querySelector('.void-intelligence__head-actions').getBoundingClientRect();
    var close = document.querySelector('.void-intelligence__close').getBoundingClientRect();
    var gear = document.querySelector('.void-intelligence__gear').getBoundingClientRect();
    var clear = document.querySelector('.void-intelligence__clear').getBoundingClientRect();
    var history = document.querySelector('.void-intelligence__history-open').getBoundingClientRect();
    var prompts = document.querySelector('.void-intelligence__prompts-open').getBoundingClientRect();
    var hint = document.querySelector('.void-intelligence__hint');
    var title = document.querySelector('.void-intelligence__title').getBoundingClientRect();
    var link = document.querySelector('.void-intelligence__admin-entry');
    var lr = link.getBoundingClientRect();
    var size = parseFloat(window.getComputedStyle(hint).fontSize);
    return panel.getAttribute('dir') === 'rtl' &&
      row.top >= titles.bottom - 0.5 &&
      Math.abs(close.left - row.left) <= 1 &&
      close.left < gear.left && gear.left < clear.left &&
      clear.left < history.left && history.left < prompts.left &&
      prompts.right <= row.right + 0.5 &&
      link.offsetParent !== null && lr.width <= 24 && lr.height <= 24 &&
      lr.left >= 0 && lr.right <= window.innerWidth + 0.5 && lr.bottom <= row.top + 0.5 &&
      lr.right <= title.left + 0.5 && title.right <= titles.right + 0.5 &&
      hint.textContent === 'موسیقی را کشف کن. چیزی تازه بساز.' &&
      hint.scrollWidth <= hint.clientWidth + 1 &&
      hint.getBoundingClientRect().height <= size * 1.6 + 0.5 &&
      gear.width >= 30 && close.width >= 30;`));
  await ctx.shot('header-mobile-rtl');
  await evl("window.VoidIntelligence.setLang('en'); return true;");
  await ctx.waitFor("document.querySelector('.void-intelligence__hint').textContent === 'Explore music. Create something new.'",
    'English header restored', 4000);
  await evl("document.querySelector('.void-intelligence__history-open').click(); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('data-view') === 'history'",
    'header history opens at 360', 4000);
  await evl("document.querySelector('.void-intelligence__history-back').click(); return true;");
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'history closes at 360', 4000);
  await evl("document.querySelector('.void-intelligence__prompts-open').click(); return true;");
  await ctx.waitFor("document.getElementById('void-intelligence').getAttribute('data-view') === 'prompts'",
    'header prompt library opens at 360', 4000);
  await evl("document.querySelector('.void-intelligence__prompts-back').click(); return true;");
  await ctx.waitFor("!document.getElementById('void-intelligence').hasAttribute('data-view')",
    'prompt library closes at 360', 4000);
  say('J1d every head action stays reachable at 360px', await evl(`
    return document.querySelector('.void-intelligence__history-open').offsetParent !== null &&
      document.querySelector('.void-intelligence__prompts-open').offsetParent !== null &&
      document.querySelector('.void-intelligence__gear').offsetParent !== null;`));
  await openManage();
  say('J1 the gateway becomes a bottom sheet at 360px', await evl(`
    var manage = document.querySelector('.void-intelligence__manage');
    var rect = manage.getBoundingClientRect();
    return rect.left >= -1 && rect.right <= window.innerWidth + 1 &&
      rect.bottom <= window.innerHeight + 1 && rect.bottom >= window.innerHeight - 2 &&
      rect.width >= window.innerWidth - 2 &&
      document.querySelector('.void-intelligence__manage-export-history').offsetParent !== null;`));
  await ctx.shot('management-mobile');
  await ctx.setViewport(1280, 900, false);
  await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 160); })');
  say('J2 the desktop gateway stays compact', await evl(`
    var rect = document.querySelector('.void-intelligence__manage').getBoundingClientRect();
    return rect.width <= 440 && rect.height <= window.innerHeight;`));
  await ctx.shot('management-desktop');

  await closeManage();
  await ctx.setViewport(1280, 560, false);
  await ctx.evaljs('new Promise(function (resolve) { setTimeout(resolve, 160); })');
  say('J3 a short window hides the sentence, never the gear', await evl(`
    var note = document.querySelector('.void-intelligence__footnote');
    var gear = document.querySelector('.void-intelligence__gear');
    var rect = gear.getBoundingClientRect();
    return window.getComputedStyle(note).display === 'none' &&
      gear.offsetParent !== null && rect.width > 0 && rect.height > 0 &&
      rect.bottom <= window.innerHeight + 1;`));
  await openManage();
  await escape();
  await ctx.waitFor("document.querySelector('.void-intelligence__manage').open !== true", 'short window closes', 4000);
  await ctx.setViewport(1280, 900, false);

  /* ================= K. the wire stays out of backups ================= */

  const entries = await net();
  say('K1 backup traffic never grows the wire', entries.length === netBaseline,
    JSON.stringify({ before: netBaseline, after: entries.length }));
  say('K2 no backup action asks the Worker for anything', entries.every((entry) =>
    entry.url.indexOf('/v1/session') !== -1), JSON.stringify(entries.map((entry) => entry.url)));
  const leaks = entries.filter((entry) =>
    entry.body.indexOf('void-intelligence-history') !== -1 ||
    entry.body.indexOf('void-intelligence-prompts') !== -1 ||
    entry.body.indexOf('mgmt-replace') !== -1 ||
    entry.body.indexOf('Lyric opener') !== -1 ||
    entry.body.indexOf('Solo prompt') !== -1);
  say('K3 no backup content or metadata was posted anywhere', leaks.length === 0,
    JSON.stringify(leaks.map((entry) => entry.url)));
  say('K4 the page never threw while the gateway was used', ctx.exceptions.length === 0,
    JSON.stringify(ctx.exceptions.slice(0, 3)));

  /* ================= L. memory-only fallback ================= */

  await ctx.navigate(NOIDB);
  await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore', 'modules without IndexedDB', 20000);
  await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'memory'", 'store degrades to memory', 8000);
  await openPanel();
  await openManage();
  say('L1 memory mode discloses that a backup lasts only while the tab is open', await evl(`
    var note = document.querySelector('.void-intelligence__manage-memory');
    return note.hidden === false &&
      note.textContent.indexOf('not keeping data right now') !== -1 &&
      note.textContent.indexOf('lasts only while this tab is open') !== -1;`));
  await clickExport('.void-intelligence__manage-export-prompts');
  await waitStatus('Exported 0 prompts.', 'memory export status');
  const memoryExport = JSON.parse(await readLastBlob() || '{}');
  say('L2 export still works by reading the tab-local copy', memoryExport.format === 'void-intelligence-prompts' &&
    memoryExport.prompts.length === 0);
  await importJson('.void-intelligence__manage-import-prompts', SOLO_PROMPT_FILE);
  await ctx.waitFor("document.querySelector('.void-intelligence__manage-preview').hidden === false", 'memory preview', 6000);
  await clickRestore();
  await waitStatus('Added 1 prompts.', 'memory import done');
  say('L3 import works in memory mode, and still says nothing is kept', await evl(`
    var note = document.querySelector('.void-intelligence__manage-memory');
    return note.hidden === false && window.VoidIntelligenceStore.mode() === 'memory';`));
  await closeManage();
  await evl("document.querySelector('.void-intelligence__prompts-open').click(); return true;");
  await ctx.waitFor("document.querySelectorAll('.void-intelligence__prompts-item').length === 1",
    'memory prompt listed', 6000);
  say('L4 the merged prompt is readable in the tab-local library', await evl(`
    return document.querySelector('.void-intelligence__prompts-item-title').textContent === 'Solo prompt';`));
  say('L5 memory mode makes no Worker call either',
    (await net()).every((entry) => entry.url.indexOf('/v1/session') !== -1));
  await ctx.shot('management-memory');
}
