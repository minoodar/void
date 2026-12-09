/* Device-local Intelligence transcript — real-browser integration suite.
 *
 *   node tests/signals-public-server.mjs 8788
 *   node ../harness/cdp-run-h1.mjs tests/run-intelligence-persistence.mjs \
 *        --url=http://127.0.0.1:8788/tests/intel-store.html
 *
 * The real index.html, void-intelligence.js, void-intelligence-store.js and the real
 * DOM are driven end to end. Only the Intelligence Worker is stubbed (window.fetch,
 * installed before every document by the CDP harness), so no deployed Worker, D1 or
 * Cloudflare setting is contacted. Everything else the page loads is the tree being
 * tested; ?local-api=1 aims the other Void clients at the local mock server.
 */
const MOCK = process.env.VOID_MOCK || 'http://127.0.0.1:8788';
const PAGE = MOCK + '/index.html?local-api=1';
const NOIDB = MOCK + '/index.html?local-api=1&noidb=1';
const FIXTURE = MOCK + '/tests/intel-store.html';
const DB = 'void-intelligence-local';

/* Runs before every document: a Worker double, a request journal, and test helpers.
   The journal is what proves that no local identifier reaches the Worker. */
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
  window.__queueReply = function (reply, recommendations) {
    window.__completeQueue.push({ status: 200, data: { ok: true, reply: reply,
      recommendations: recommendations || [], catalog_available: true } });
  };
  window.__queueError = function (status, code) {
    window.__completeQueue.push({ status: status, data: { ok: false, error: code } });
  };
  window.__queueRaw = function (status, data) {
    window.__completeQueue.push({ status: status, data: data });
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
    window.__realIDB = realIDB;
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
  const inPage = (body) => ctx.evaljs('(async function(){' + body + '})()');
  const dump = () => ctx.evaljs('window.__dump()');
  const net = () => ctx.evaljs('window.__net || []');
  const completeCalls = (list) => list.filter((entry) => entry.url.indexOf('/v1/complete') !== -1);
  const waitDb = (predicate, label, timeout) => ctx.waitFor(
    'window.__dump().then(function (d) { ' + predicate + ' })', label, timeout || 6000);
  /* getAll() yields primary-key order, which is a random id; every assertion that talks
     about turns uses seq. */
  const ordered = (db) => (db.messages || []).slice().sort((a, b) => a.seq - b.seq);
  const lastUserBubble = () => evl(`
    var all = document.querySelectorAll('.void-intelligence__turn--user .void-intelligence__text');
    return all.length ? all[all.length - 1].textContent : '';`);
  const lastAnswerBubble = () => evl(`
    var all = document.querySelectorAll('.void-intelligence__turn--assistant .void-intelligence__text');
    return all.length ? all[all.length - 1].textContent : '';`);
  const historyNow = () => ctx.evaljs('window.VoidIntelligence.history()');
  const sendLabel = () => evl(`return document.querySelector('.void-intelligence__send').textContent;`);

  /* ================= setup: clean origin, sentinels, stub ================= */

  await ctx.stubOnNewDocument(STUB);
  await ctx.navigate(FIXTURE);
  const seeded = await ctx.evaljs(`(async function () {
    /* Records are cleared in place rather than dropping databases: deleteDatabase can
       resolve as "blocked" while a stale tab still holds a connection, and the pending
       deletion then lands after the next page opens the store, breaking every write. */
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
    await clear('void-signals-test');
    /* A throwaway profile can stall the IndexedDB backend for several seconds on its first
       use (observed ~6s), which would trip the store's 5s open fallback and legitimately
       run the session in memory mode. Warm the subsystem here so the page under test sees
       steady-state storage, not headless-profile cold start. */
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
    await new Promise(function (resolve, reject) {
      var open = indexedDB.open('void-signals-test', 1);
      open.onupgradeneeded = function () {
        if (!open.result.objectStoreNames.contains('rows')) open.result.createObjectStore('rows', { keyPath: 'key' });
      };
      open.onerror = function () { reject(new Error('seed open failed')); };
      open.onsuccess = function () {
        var db = open.result;
        var tx = db.transaction('rows', 'readwrite');
        tx.objectStore('rows').put({ key: 'sentinel', value: 'keep' });
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { reject(new Error('seed write failed')); };
      };
    });
    localStorage.setItem('void.test.ai.sentinel', 'local-keep');
    sessionStorage.setItem('void.test.ai.sentinel', 'page-keep');
    return true;
  })()`);
  say('0.1 clean origin and foreign-storage sentinel prepared', seeded === true);

  /* ================= A. send, save, and prove the wire stays clean ========= */

  await ctx.navigate(PAGE);
  /* Headless cold starts occasionally stall the IndexedDB backend past the store's 5s
     open budget, so the first document legitimately degrades to memory (the panel keeps
     working, nothing is persisted). That is a returning-visit scenario, not the steady
     state under test, so reload and watch the store come up in idb mode. */
  let storageReady = false;
  for (let attempt = 0; attempt < 3 && !storageReady; attempt++) {
    if (attempt) await ctx.navigate(PAGE);
    await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore && !!window.__net',
      'panel and store modules loaded', 20000);
    try {
      await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'idb'", 'store opened in idb mode', 8000);
      storageReady = true;
    } catch (error) {
      const state = await ctx.evaljs(`(async function () {
        return { mode: window.VoidIntelligenceStore.mode(),
          databases: (await indexedDB.databases()).map(function (d) { return d.name + '@' + d.version; }) };
      })()`);
      console.log('STORAGE-COLD-START', attempt + 1, JSON.stringify(state));
      if (attempt === 2) throw error;
    }
  }
  say('A1 panel stays closed on startup', await ctx.evaljs("document.getElementById('void-intelligence').open === false"));
  say('A2 no request is made on page load', (await net()).length === 0, JSON.stringify(await net()));
  say('A3 footnote can now say the transcript is saved on this device', await evl(`
    var text = document.querySelector('.void-intelligence__footnote').textContent;
    return text.indexOf('saved in this browser on this device') !== -1;`));

  await evl('window.VoidIntelligence.open(); return true;');
  await ctx.waitFor('document.querySelector(".void-intelligence__input") && !document.querySelector(".void-intelligence__input").disabled',
    'composer enabled', 8000);
  await ctx.waitFor('window.__net.some(function (n) { return n.url.indexOf("/v1/session") !== -1; })',
    'session resolved', 8000);

  await evl(`window.__queueReply('Try Nights of the Ring.', [{ id: 'gf-001', title: 'Nights of the Ring', artist: 'A. Rahimi' }]); return true;`);
  await evl(`window.__send('What should I listen to tonight?'); return true;`);
  await ctx.waitFor('window.VoidIntelligence.history().length === 2 && window.VoidIntelligence.history()[1].state === "done"',
    'first answer completed', 8000);

  let history = await historyNow();
  say('A4 the visible exchange is user then assistant', history.length === 2 && history[0].role === 'user' &&
    history[0].text === 'What should I listen to tonight?' && history[1].text === 'Try Nights of the Ring.',
    JSON.stringify(history));
  say('A5 the answer is rendered in the log', (await lastUserBubble()) === 'What should I listen to tonight?' &&
    (await lastAnswerBubble()).indexOf('Nights of the Ring') !== -1);

  await waitDb("return d.messages && d.messages.length === 2 && d.messages.some(function (m) { return m.role === 'assistant' && m.status === 'done'; });",
    'pair written and answer completed in IndexedDB');
  let db = await dump();
  let rows = ordered(db);
  say('A6 the pair is stored with the question first',
    rows[0].role === 'user' && rows[0].content === 'What should I listen to tonight?',
    JSON.stringify(rows));
  say('A7 the completed answer and its validated pick are stored',
    rows[1].status === 'done' && rows[1].content === 'Try Nights of the Ring.' &&
    rows[1].recommendations && rows[1].recommendations[0].id === 'gf-001',
    JSON.stringify(rows[1]));
  say('A8 the conversation title is derived from the first question',
    db.conversations.length === 1 && db.conversations[0].title === 'What should I listen to tonight?',
    JSON.stringify(db.conversations));
  const conversationId = db.conversations[0].id;

  const callsA = completeCalls(await net());
  let payloadClean = callsA.length === 1;
  let payloadDetail = '';
  for (const call of callsA) {
    const body = JSON.parse(call.body);
    const keys = Object.keys(body).sort().join(',');
    if (keys !== 'lang,messages') payloadClean = false;
    for (const message of body.messages || []) {
      if (Object.keys(message).sort().join(',') !== 'content,role') payloadClean = false;
    }
    if (call.body.indexOf(conversationId) !== -1 || call.body.indexOf(DB) !== -1) payloadClean = false;
    payloadDetail = call.body;
  }
  say('A9 complete payload is the unchanged role/content transcript', payloadClean, payloadDetail);

  /* ================= B. close and reopen ================= */

  await evl("document.querySelector('.void-intelligence__close').click(); return true;");
  say('B1 closing the panel keeps the conversation in the page', await evl(`
    return document.getElementById('void-intelligence').open === false &&
           window.VoidIntelligence.history().length === 2;`));
  await evl('window.VoidIntelligence.open(); return true;');
  say('B2 reopening the panel restores it from page memory',
    (await historyNow()).length === 2);

  /* ================= C. reload restores without sending ================= */

  await ctx.navigate(PAGE);
  await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore', 'modules after reload', 20000);
  await ctx.waitFor('window.VoidIntelligence.history().length === 2', 'stored conversation restored', 10000);
  history = await historyNow();
  say('C1 reload restores the same two turns in order',
    history[0].role === 'user' && history[1].role === 'assistant' &&
    history[0].text === 'What should I listen to tonight?', JSON.stringify(history));
  say('C2 restored answer keeps its text and picks', history[1].text === 'Try Nights of the Ring.' &&
    history[1].recommendations && history[1].recommendations[0].id === 'gf-001');
  say('C3 restore does not open the panel', await ctx.evaljs("document.getElementById('void-intelligence').open === false"));
  say('C4 restore sends nothing and retries nothing', (await net()).length === 0, JSON.stringify(await net()));

  /* ================= D. resume the stored conversation ================= */

  await evl('window.VoidIntelligence.open(); return true;');
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'composer enabled again', 8000);
  await ctx.waitFor('window.__net.some(function (n) { return n.url.indexOf("/v1/session") !== -1; })',
    'session after reopen', 8000);
  await evl("window.__queueReply('Second answer.'); return true;");
  await evl("window.__send('And with lyrics?'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 4 && window.VoidIntelligence.history()[3].state === "done"',
    'second answer completed', 8000);
  await waitDb("return d.messages && d.messages.length === 4 && d.messages.filter(function (m) { return m.status === 'pending'; }).length === 0;",
    'resumed pair stored and completed');
  db = await dump();
  rows = ordered(db);
  say('D1 the resumed turn is appended to the same conversation', db.conversations.length === 1 &&
    rows.length === 4 && rows[3].content === 'Second answer.',
    JSON.stringify({ conversations: db.conversations.length, messages: rows.length }));
  const callsD = completeCalls(await net());
  const lastD = callsD.length ? JSON.parse(callsD[callsD.length - 1].body) : null;
  say('D2 the resumed request still carries only the last done turns',
    !!lastD && lastD.messages.length === 3 && lastD.messages[2].role === 'user' &&
    Object.keys(lastD).sort().join(',') === 'lang,messages', JSON.stringify(lastD));

  /* ================= E. interrupted reply recovery ================= */

  await ctx.navigate(FIXTURE);
  const seededPair = await ctx.evaljs(`(async function () {
    var store = window.VoidIntelligenceStore;
    await store.deleteAllConversations();
    var created = await store.createConversation({ title: 'Last visit' });
    var pair = await store.appendTurnPair(created.conversation.id, 'old question');
    await store.setActiveConversationId(created.conversation.id);
    return { conversation: created.conversation.id, assistant: pair.assistant.id };
  })()`);
  say('E1 seeded a conversation whose answer is still pending', !!seededPair && !!seededPair.assistant);

  await ctx.navigate(PAGE);
  await ctx.waitFor('!!window.VoidIntelligence && window.VoidIntelligence.history().length === 2',
    'interrupted conversation restored', 15000);
  history = await historyNow();
  const interruptedBubble = await lastAnswerBubble();
  say('E2 the pending answer is shown as interrupted, not as an answer',
    history[1].state === 'failed' && history[1].interrupted === true &&
    interruptedBubble.indexOf('stopped when the page closed') !== -1,
    JSON.stringify({ turn: history[1], bubble: interruptedBubble }));
  say('E3 recovery does not arm a retry', (await sendLabel()) === 'Send', await sendLabel());
  say('E4 recovery sends nothing', (await net()).length === 0);
  await waitDb("return d.messages && d.messages.some(function (m) { return m.role === 'assistant' && m.status === 'interrupted'; });",
    'pending status rewritten to interrupted');

  await evl('window.VoidIntelligence.open(); return true;');
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'composer enabled', 8000);
  await ctx.waitFor('window.__net.some(function (n) { return n.url.indexOf("/v1/session") !== -1; })', 'session for resume', 8000);
  await evl("window.__queueReply('Picked up again.'); return true;");
  await evl("window.__send('continue'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 4 && window.VoidIntelligence.history()[3].state === "done"',
    'recovered conversation answered', 8000);
  db = await dump();
  const callsE = completeCalls(await net());
  const lastE = callsE.length ? JSON.parse(callsE[callsE.length - 1].body) : null;
  say('E5 the interrupted answer is not sent back to the Worker',
    !!lastE && lastE.messages.length === 2 && lastE.messages[0].role === 'user' && lastE.messages[1].role === 'user',
    JSON.stringify(lastE));
  say('E6 the conversation continues in the same record',
    db.conversations.length === 1 && db.messages.length === 4, JSON.stringify({ c: db.conversations.length, m: db.messages.length }));

  /* ================= F. failure, stable code, manual retry ================= */

  await evl("window.__queueError(502, 'provider_failed'); return true;");
  await evl("window.__send('this will fail'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 6 && window.VoidIntelligence.history()[5].state === "failed"',
    'failed answer surfaced', 8000);
  await waitDb("return d.messages && d.messages.length === 6 && d.messages.some(function (m) { return m.status === 'failed' && m.errorCode === 'provider_failed'; });",
    'failed turn stored with its code');
  db = await dump();
  rows = ordered(db);
  say('F1 the failure is stored as a stable code, not a sentence',
    rows[5].status === 'failed' && rows[5].errorCode === 'provider_failed' &&
    rows[5].content === '', JSON.stringify(rows[5]));
  say('F2 the visible error is localized from that code',
    (await lastAnswerBubble()).indexOf('did not answer') !== -1, await lastAnswerBubble());
  say('F3 Try again is offered', (await sendLabel()) === 'Try again', await sendLabel());

  await evl("window.__queueReply('Recovered answer.'); return true;");
  await evl("document.querySelector('.void-intelligence__send').click(); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 8 && window.VoidIntelligence.history()[7].state === "done"',
    'manual retry completed', 8000);
  await waitDb("return d.messages && d.messages.length === 8 && d.messages.filter(function (m) { return m.status === 'pending'; }).length === 0;",
    'retry pair stored and completed');
  db = await dump();
  rows = ordered(db);
  const idsF = rows.map((m) => m.id);
  const seqsF = rows.map((m) => m.seq);
  const failedF = rows.filter((m) => m.status === 'failed');
  say('F4 retry adds exactly one new pair and rewrites no old record',
    idsF.length === 8 && new Set(idsF).size === 8 && seqsF.join(',') === '1,2,3,4,5,6,7,8' &&
    failedF.length === 1 && failedF[0].errorCode === 'provider_failed' &&
    rows[7].status === 'done' && rows[7].content === 'Recovered answer.' &&
    rows[6].role === 'user' && rows[6].content === 'this will fail',
    JSON.stringify({ seqs: seqsF, failed: failedF.length }));

  /* ================= G. automatic session remint writes once ================= */

  const beforeG = (await dump()).messages.length;
  const callsBeforeG = completeCalls(await net()).length;
  await evl(`window.__queueRaw(401, { ok: false, error: 'token_expired' });
    window.__queueReply('After remint.'); return true;`);
  await evl("window.__send('one more'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 10 && window.VoidIntelligence.history()[9].text === "After remint."',
    'remint retry completed', 8000);
  await waitDb("return d.messages && d.messages.length === 10 && d.messages.filter(function (m) { return m.status === 'pending'; }).length === 0;",
    'remint pair stored');
  db = await dump();
  const callsG = completeCalls(await net());
  say('G1 the automatic remint keeps a single stored pair', db.messages.length === beforeG + 2,
    beforeG + ' -> ' + db.messages.length);
  say('G2 the session remint is visible as exactly two calls and one pair',
    callsG.length === callsBeforeG + 2, callsBeforeG + ' -> ' + callsG.length);

  /* ================= H. new conversation preserves every record ================= */

  db = await dump();
  const beforeH = db.conversations.length;
  const oldMessages = db.messages.length;
  const oldId = db.conversations[0].id;
  await evl("document.querySelector('.void-intelligence__clear').click(); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 0', 'new conversation surfaced', 4000);
  await waitDb("return d.preferences.length === 0;", 'active pointer cleared');
  db = await dump();
  say('H1 New conversation deletes nothing', db.conversations.length === beforeH && db.messages.length === oldMessages,
    JSON.stringify({ conversations: db.conversations.length, messages: db.messages.length }));

  await evl("window.__queueReply('Fresh start.'); return true;");
  await evl("window.__send('A brand new thread'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 2 && window.VoidIntelligence.history()[1].state === "done"',
    'new thread answered', 8000);
  await waitDb("return d.conversations.length === " + (beforeH + 1) +
    " && d.messages.filter(function (m) { return m.status === 'pending'; }).length === 0;", 'second conversation created');
  db = await dump();
  const oldStill = db.messages.filter((m) => m.conversationId === oldId);
  say('H2 the next send starts a second, separate conversation',
    db.conversations.length === beforeH + 1 && db.messages.length === oldMessages + 2,
    JSON.stringify({ conversations: db.conversations.length, messages: db.messages.length }));
  say('H3 every message of the old conversation is untouched', oldStill.length === oldMessages);

  /* ================= I. Persian and English ================= */

  await evl("window.VoidIntelligence.setLang('fa'); return true;");
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'composer after language switch', 4000);
  await evl("window.__queueReply('پیشنهاد شبانه.'); return true;");
  await evl("window.__send('یک سؤال تازه'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 4 && window.VoidIntelligence.history()[3].state === "done"',
    'Persian turn answered', 8000);
  say('I1 Persian lays the panel out right-to-left', await evl(`
    return document.getElementById('void-intelligence').getAttribute('dir') === 'rtl';`));
  say('I2 Persian question and answer render unchanged', (await lastUserBubble()) === 'یک سؤال تازه' &&
    (await lastAnswerBubble()) === 'پیشنهاد شبانه.', JSON.stringify({ q: await lastUserBubble(), a: await lastAnswerBubble() }));
  say('I3 the device footnote is localized', await evl(`
    return document.querySelector('.void-intelligence__footnote').textContent.indexOf('همین مرورگر') !== -1;`));

  await evl("window.VoidIntelligence.setLang('en'); return true;");
  await evl("window.__queueReply('An English answer.'); return true;");
  await evl("window.__send('An English question'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 6 && window.VoidIntelligence.history()[5].state === "done"',
    'English turn answered', 8000);
  say('I4 English lays the panel out left-to-right', await evl(`
    return document.getElementById('void-intelligence').getAttribute('dir') === 'ltr';`));
  say('I5 English renders unchanged', (await lastUserBubble()) === 'An English question' &&
    (await lastAnswerBubble()) === 'An English answer.');

  await waitDb("return d.messages.length === " + (oldMessages + 6) +
    " && d.messages.filter(function (m) { return m.status === 'pending'; }).length === 0;", 'multilingual turns persisted');
  await ctx.navigate(PAGE);
  await ctx.waitFor('window.VoidIntelligence && window.VoidIntelligence.history().length === 6',
    'multilingual conversation restored', 12000);
  history = await historyNow();
  say('I6 restored order and Persian text survive a reload',
    history[2].text === 'یک سؤال تازه' && history[3].text === 'پیشنهاد شبانه.' &&
    history[4].text === 'An English question' && history[5].text === 'An English answer.',
    JSON.stringify(history.map((t) => t.text)));
  say('I7 the multilingual reload sends nothing', (await net()).length === 0);

  /* ================= J. security and foreign storage ================= */

  db = await dump();
  const serialized = JSON.stringify(db);
  say('J1 no session or challenge token is stored',
    serialized.indexOf('test-session-token') === -1 && serialized.indexOf('vi1.') === -1 &&
    !/bearer|authorization|cookie|turnstile|cf-connecting-ip/i.test(serialized));
  say('J2 no local conversation id appears in any Worker request', await ctx.evaljs(`
    (function () {
      return window.__net.every(function (entry) {
        return entry.url.indexOf('/v1') === -1 || entry.body.indexOf('conversationId') === -1;
      });
    })()`));
  const foreign = await ctx.evaljs(`(async function () {
    var rows = await new Promise(function (resolve, reject) {
      var request = indexedDB.open('void-signals-test', 1);
      request.onerror = function () { reject(new Error('open failed')); };
      request.onsuccess = function () {
        var read = request.result.transaction('rows', 'readonly').objectStore('rows').get('sentinel');
        read.onsuccess = function () { request.result.close(); resolve(read.result); };
        read.onerror = function () { reject(new Error('read failed')); };
      };
    });
    return { foreign: rows && rows.value,
      local: localStorage.getItem('void.test.ai.sentinel'),
      page: sessionStorage.getItem('void.test.ai.sentinel') };
  })()`);
  say('J3 unrelated Signals-style IndexedDB is untouched',
    foreign.foreign === 'keep', JSON.stringify(foreign));
  say('J4 localStorage and sessionStorage sentinels are untouched',
    foreign.local === 'local-keep' && foreign.page === 'page-keep', JSON.stringify(foreign));

  /* ================= K. IndexedDB unavailable ================= */

  const messagesBeforeK = db.messages.length;
  await ctx.navigate(NOIDB);
  await ctx.waitFor('!!window.VoidIntelligence && !!window.VoidIntelligenceStore', 'modules without IndexedDB', 20000);
  await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'memory'", 'store degrades to memory', 8000);
  await evl('window.VoidIntelligence.open(); return true;');
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'composer enabled in memory mode', 8000);
  await evl("window.__queueReply('Memory answer.'); return true;");
  await evl("window.__send('does this work without a database?'); return true;");
  await ctx.waitFor('window.VoidIntelligence.history().length === 2 && window.VoidIntelligence.history()[1].state === "done"',
    'memory-mode answer completed', 8000);
  say('K1 the assistant still answers with IndexedDB unavailable',
    (await lastAnswerBubble()) === 'Memory answer.', await lastAnswerBubble());
  say('K2 the footnote falls back to the tab-scoped sentence', await evl(`
    return document.querySelector('.void-intelligence__footnote').textContent.indexOf('stays in this tab') !== -1;`));
  const untouched = await ctx.evaljs(`new Promise(function (resolve) {
    var request = window.__realIDB.open('void-intelligence-local');
    request.onsuccess = function () {
      var db = request.result;
      var read = db.transaction('messages', 'readonly').objectStore('messages').count();
      read.onsuccess = function () { db.close(); resolve(read.result); };
    };
    request.onerror = function () { resolve(-1); };
  })`);
  say('K3 memory mode writes nothing to the stored history', untouched === messagesBeforeK,
    messagesBeforeK + ' vs ' + untouched);
}
