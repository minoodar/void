/* Real-browser IndexedDB suite for void-intelligence-store.js.
 *
 * Serves nothing by itself. Point it at tests/intel-store.html over a local
 * HTTP origin, because browsers restrict IndexedDB on file:// URLs:
 *
 *   python -m http.server 8791 --bind 127.0.0.1
 *   node ../harness/cdp-run-h1.mjs tests/run-intelligence-store.mjs \
 *        --url=http://127.0.0.1:8791/tests/intel-store.html
 *
 * The page has no application shell: this suite exercises the module, the
 * browser's IndexedDB and a reload. It does not touch index.html, the panel,
 * the Worker or any deployed origin.
 */
export default async function (ctx) {
  const url = ctx.config.url;
  const say = (name, condition, detail) => ctx.check(name, !!condition, detail === undefined ? '' : String(detail));
  const inPage = (body) => ctx.evaljs('(async function(){' + body + '})()');

  const allowedKeys = {
    conversations: ['id', 'title', 'createdAt', 'updatedAt'],
    messages: ['id', 'conversationId', 'role', 'content', 'createdAt', 'seq', 'status', 'recommendations'],
    preferences: ['key', 'value']
  };

  /* ================= A. first visit ================= */

  await ctx.waitFor('!!window.VoidIntelligenceStore', 'store module loaded');
  say('A1 fixture loaded the module over HTTP', await ctx.evaljs('!!window.__storeFixture.loaded'));

  const first = await inPage(`
    await new Promise(function (resolve) {
      var request = indexedDB.deleteDatabase('void-intelligence-local');
      request.onsuccess = request.onerror = request.onblocked = function () { resolve(); };
    });
    var store = window.__first = VoidIntelligenceStore.create({
      now: (function () { var t = 1700000000000; return function () { t += 1000; return t; }; })()
    });
    var opened = await store.open();
    var created = await store.createConversation({ title: 'Browser visit one' });
    var pair = await store.appendTurnPair(created.conversation.id, 'سؤال من المتصفح');
    var updated = await store.updateAssistant(created.conversation.id, pair.assistant.id, {
      text: 'جواب من المتصفح',
      recommendations: [{ id: 'gf-001', title: 'Nights of the Ring', artist: 'A. Rahimi' }]
    });
    await store.setActiveConversationId(created.conversation.id);
    var list = await store.listConversations();
    var messages = await store.getMessages(created.conversation.id);
    localStorage.setItem('void.test.sentinel', 'local-keep');
    sessionStorage.setItem('void.test.sentinel', 'page-keep');
    return {
      mode: opened.mode,
      list: list.length,
      title: list[0] && list[0].title,
      messages: messages.length,
      reply: messages[1] && messages[1].content,
      status: messages[1] && messages[1].status,
      created: created.ok && pair.ok && updated.ok
    };
  `);
  say('A2 real IndexedDB opens in idb mode', first.mode === 'idb', first.mode);
  say('A3 conversation and turn pair are stored', first.created && first.list === 1 && first.messages === 2,
    JSON.stringify({ created: first.created, list: first.list, messages: first.messages }));
  say('A4 assistant answer is persisted', first.reply === 'جواب من المتصفح' && first.status === 'done',
    JSON.stringify({ reply: first.reply, status: first.status }));

  /* ================= B. reload ================= */

  await ctx.navigate(url);
  await ctx.waitFor('!!window.VoidIntelligenceStore', 'store module after reload');

  const second = await inPage(`
    var store = VoidIntelligenceStore.create({ now: function () { return Date.now(); } });
    var opened = await store.open();
    var list = await store.listConversations();
    var messages = list.length ? await store.getMessages(list[0].id) : [];
    var active = await store.getActiveConversationId();
    return {
      mode: opened.mode,
      list: list.length,
      title: list[0] && list[0].title,
      messages: messages.length,
      question: messages[0] && messages[0].content,
      reply: messages[1] && messages[1].content,
      activeMatches: !!list[0] && active === list[0].id
    };
  `);
  say('B1 database reopens after a page reload', second.mode === 'idb', second.mode);
  say('B2 conversation survived the reload', second.list === 1 && second.title === 'Browser visit one',
    JSON.stringify({ list: second.list, title: second.title }));
  say('B3 messages survived the reload', second.messages === 2 && second.question === 'سؤال من المتصفح' &&
    second.reply === 'جواب من المتصفح', JSON.stringify(second));
  say('B4 active conversation preference survived', second.activeMatches);

  /* ================= C. delete all is confined ================= */

  const wiped = await inPage(`
    var store = VoidIntelligenceStore.create({});
    var result = await store.deleteAllConversations();
    var list = await store.listConversations();
    return {
      deleted: result.deleted,
      remaining: list.length,
      local: localStorage.getItem('void.test.sentinel'),
      page: sessionStorage.getItem('void.test.sentinel'),
      foreign: localStorage.getItem('void.test.sentinel') === 'local-keep' &&
               sessionStorage.getItem('void.test.sentinel') === 'page-keep'
    };
  `);
  say('C1 delete all removes every stored conversation', wiped.deleted === 1 && wiped.remaining === 0,
    JSON.stringify({ deleted: wiped.deleted, remaining: wiped.remaining }));
  say('C2 localStorage and sessionStorage sentinels untouched',
    wiped.local === 'local-keep' && wiped.page === 'page-keep', JSON.stringify(wiped));

  /* ================= D. fifty-conversation ceiling ================= */

  const ceiling = await inPage(`
    var store = VoidIntelligenceStore.create({ now: function () { var t = 1800000000000; return function () { t += 100; return t; }; }() });
    var made = 0;
    for (var i = 0; i < 50; i++) {
      var created = await store.createConversation({ title: 'ceiling ' + i });
      if (created.ok) made++;
    }
    var overflow = await store.createConversation({ title: 'ceiling 50' });
    var list = await store.listConversations();
    return { made: made, error: overflow.error, count: list.length };
  `);
  say('D1 fifty conversations are accepted', ceiling.made === 50, ceiling.made);
  say('D2 the fifty-first is refused without evicting', ceiling.error === 'conversation_limit' && ceiling.count === 50,
    JSON.stringify(ceiling));

  /* ================= E. pair-aware trimming at 200 ================= */

  const trim = await inPage(`
    var store = VoidIntelligenceStore.create({ now: function () { var t = 1900000000000; return function () { t += 10; return t; }; }() });
    await store.deleteAllConversations();
    var conversation = (await store.createConversation({ title: 'trim' })).conversation;
    for (var i = 0; i < 100; i++) {
      var appended = await store.appendTurnPair(conversation.id, 'q' + i);
      if (!appended.ok) return { fail: 'append ' + i + ': ' + appended.error };
    }
    var overflow = await store.appendTurnPair(conversation.id, 'q100');
    var list = await store.getMessages(conversation.id);
    var alternating = list.length % 2 === 0;
    for (var k = 0; k < list.length; k += 2) {
      if (list[k].role !== 'user' || list[k + 1].role !== 'assistant') alternating = false;
    }
    return {
      ok: overflow.ok,
      trimmed: overflow.trimmed,
      length: list.length,
      first: list[0].content,
      lastQuestion: list[list.length - 2].content,
      alternating: alternating
    };
  `);
  say('E1 100 pairs fit without trimming', !trim.fail, trim.fail);
  say('E2 appending past 200 trims exactly one pair', trim.ok && trim.trimmed === 2, JSON.stringify(trim));
  say('E3 the log stays at 200 messages', trim.length === 200, trim.length);
  say('E4 the oldest complete pair left first', trim.first === 'q1', trim.first);
  say('E5 the newest question is present', trim.lastQuestion === 'q100', trim.lastQuestion);
  say('E6 questions and answers remain paired', trim.alternating);

  /* ================= F. raw database audit ================= */

  const dump = await ctx.evaljs(`new Promise(function (resolve) {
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
        read.onerror = function () { resolve({ error: 'read_failed:' + name }); };
      });
    };
  })`);
  let keysOk = true;
  let keyDetail = '';
  let recordCount = 0;
  for (const name of Object.keys(allowedKeys)) {
    for (const record of dump[name] || []) {
      recordCount++;
      for (const key of Object.keys(record)) {
        if (allowedKeys[name].indexOf(key) === -1) {
          keysOk = false;
          keyDetail += name + '.' + key + ' ';
        }
      }
    }
  }
  const serialized = JSON.stringify(dump);
  say('F1 raw IndexedDB holds only whitelisted fields', keysOk && !dump.error, keyDetail || dump.error || (recordCount + ' records'));
  say('F2 no credential-shaped value is stored', !/vi1\.|bearer|authorization|set-cookie|cf-connecting-ip/i.test(serialized));
  say('F3 preferences hold only the active pointer',
    (dump.preferences || []).every((record) => record.key === 'activeConversationId'),
    JSON.stringify(dump.preferences));

  /* ================= G. memory fallback ================= */

  const memory = await inPage(`
    var store = VoidIntelligenceStore.create({ indexedDB: null });
    var opened = await store.open();
    var conversation = await store.createConversation({ title: 'memory' });
    var pair = await store.appendTurnPair(conversation.conversation.id, 'memory question');
    var updated = await store.updateAssistant(conversation.conversation.id, pair.assistant.id, { text: 'memory answer' });
    var list = await store.getMessages(conversation.conversation.id);
    return {
      mode: opened.mode,
      ok: conversation.ok && pair.ok && updated.ok,
      messages: list.length,
      reply: list[1] && list[1].content
    };
  `);
  say('G1 missing IndexedDB still answers every call', memory.mode === 'memory' && memory.ok, JSON.stringify(memory));
  say('G2 memory fallback keeps its own messages', memory.messages === 2 && memory.reply === 'memory answer',
    JSON.stringify(memory));

  /* ================= H. the page singleton ================= */

  const singleton = await inPage(`
    var opened = await window.VoidIntelligenceStore.open();
    return { mode: opened.mode, limits: window.VoidIntelligenceStore.limits(), api: typeof window.VoidIntelligenceStore.appendTurnPair };
  `);
  say('H1 published singleton uses real IndexedDB', singleton.mode === 'idb', singleton.mode);
  say('H2 published ceiling is 50 conversations / 200 messages',
    singleton.limits && singleton.limits.conversations === 50 && singleton.limits.messages === 200,
    JSON.stringify(singleton.limits));
  say('H3 published API surface is complete', singleton.api === 'function', singleton.api);

  say('I1 no uncaught page exceptions', ctx.exceptions.length === 0, JSON.stringify(ctx.exceptions));
  say('I2 no console errors', ctx.consoleErrors.length === 0, JSON.stringify(ctx.consoleErrors));
}
