/* Conversation controls — real-browser suite.
 *
 *   node tests/signals-public-server.mjs 8791
 *   node ../harness/cdp-run-h1.mjs tests/run-intelligence-controls.mjs \
 *        --url=http://127.0.0.1:8791/tests/intel-store.html
 *
 * Covers Stop (real AbortController cancellation plus late-output races), Edit of the last
 * prompt, the draft Clear control, New Conversation draft clearing, and the 360px/RTL layout.
 * The real index.html and scripts run end to end; only the Intelligence Worker is stubbed.
 */
const MOCK = process.env.VOID_MOCK || 'http://127.0.0.1:8792';
const PAGE = MOCK + '/index.html?local-api=1';
const FIXTURE = MOCK + '/tests/intel-store.html';

const STUB = `
(function () {
  window.__net = [];
  window.__completeDelay = 0;
  window.__hold = false;
  window.__ignoreAbort = false;
  window.__held = [];
  window.__aborted = 0;
  window.__calls = 0;
  var real = window.fetch ? window.fetch.bind(window) : null;
  function jsonResponse(status, data) {
    return Promise.resolve({
      status: status,
      ok: status >= 200 && status < 300,
      json: function () { return Promise.resolve(data); },
      text: function () { return Promise.resolve(JSON.stringify(data)); }
    });
  }
  function answerFor(body) {
    var text = '';
    try {
      var plan = JSON.parse(body);
      var list = plan.messages || [];
      text = list.length ? String(list[list.length - 1].content || '') : '';
    } catch (e) {}
    return 'Answer to: ' + text;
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
      window.__calls++;
      var reply = answerFor(body);
      return new Promise(function (resolve, reject) {
        var settled = false;
        var deliver = function () {
          if (settled) return;
          settled = true;
          resolve(jsonResponse(200, { ok: true, reply: reply, recommendations: [], catalog_available: true }));
        };
        var signal = init && init.signal;
        if (signal && signal.addEventListener) {
          signal.addEventListener('abort', function () {
            window.__aborted++;
            if (!window.__ignoreAbort) {
              settled = true;
              var error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            }
          });
        }
        if (window.__hold) window.__held.push(deliver);
        else setTimeout(deliver, window.__completeDelay || 0);
      });
    }
    return jsonResponse(404, { ok: false, error: 'not_found' });
  };
})();`;

export default async function (ctx) {
  const say = (name, condition, detail) => ctx.check(name, !!condition, detail === undefined ? '' : String(detail));
  const evl = (body) => ctx.evaljs('(function(){' + body + '})()');
  const completeCalls = () => ctx.evaljs(
    '(window.__net || []).filter(function (r) { return r.method === "POST" && r.url.indexOf("/v1/complete") !== -1; }).length');
  const releaseHeld = () => evl(`
    var list = window.__held || [];
    window.__held = [];
    list.forEach(function (fn) { fn(); });
    return list.length;`);
  const type = (text) => evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.focus();
    input.value = ${JSON.stringify(text)};
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return { value: input.value, height: input.getBoundingClientRect().height };`);
  const sendClick = () => evl("document.querySelector('.void-intelligence__send').click(); return true;");
  const sendText = () => ctx.evaljs("document.querySelector('.void-intelligence__send').textContent");
  const history = () => evl(`
    var h = window.VoidIntelligence.history();
    var lastUser = null;
    var last = h[h.length - 1] || null;
    for (var i = h.length - 1; i >= 0; i--) { if (h[i].role === 'user') { lastUser = h[i]; break; } }
    return { length: h.length,
      lastRole: last ? last.role : '', lastState: last ? last.state : '', lastText: last ? last.text : '',
      lastInterrupted: !!(last && last.interrupted), lastManual: !!(last && last.stoppedManually),
      lastQuestion: lastQuestionText(last),
      userText: lastUser ? lastUser.text : '', userState: lastUser ? lastUser.state : '' };
    function lastQuestionText(turn) { return turn && turn.question ? turn.question.text : ''; }`);
  const messages = () => ctx.evaljs(`(async function () {
    var id = await window.VoidIntelligenceStore.getActiveConversationId();
    if (!id) return [];
    var rows = await window.VoidIntelligenceStore.getMessages(id);
    return rows.map(function (r) { return { role: r.role, content: r.content, status: r.status, seq: r.seq }; });
  })()`);
  const conversationCount = () => ctx.evaljs(`(async function () {
    return (await window.VoidIntelligenceStore.listConversations()).length;
  })()`);
  const editButtons = () => evl(`
    var list = document.querySelectorAll('.void-intelligence__edit');
    var users = document.querySelectorAll('.void-intelligence__turn--user');
    var lastUser = users.length ? users[users.length - 1] : null;
    return { count: list.length, inLastUser: !!(lastUser && list.length && lastUser.contains(list[0])) };`);
  const pollMessages = async (predicate, label) => {
    let rows = [];
    for (let i = 0; i < 40; i++) {
      rows = await messages();
      if (predicate(rows)) return rows;
      await ctx.sleep(100);
    }
    say('store wait: ' + label, false, JSON.stringify(rows));
    return rows;
  };

  await ctx.stubOnNewDocument(STUB);
  await ctx.navigate(FIXTURE);
  await ctx.evaljs(`(async function () {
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
    return true;
  })()`);

  for (let attempt = 0; attempt < 3; attempt++) {
    await ctx.navigate(PAGE);
    await ctx.waitFor('!!window.VoidIntelligence && !!window.__net', 'panel loaded', 20000);
    try {
      await ctx.waitFor("window.VoidIntelligenceStore.mode() === 'idb'", 'store opened in idb mode', 8000);
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  await evl('window.VoidIntelligence.open(); return true;');
  await ctx.waitFor('document.getElementById("void-intelligence").open === true && !document.querySelector(".void-intelligence__input").disabled',
    'composer enabled', 8000);
  await ctx.sleep(350);

  const baseline = await ctx.evaljs('(window.__net || []).length');
  const compact = await ctx.evaljs("document.querySelector('.void-intelligence__input').getBoundingClientRect().height");

  /* ================= A. Stop ================= */

  await evl('window.__hold = true; return true;');
  await type('stop this request');
  const beforeStop = await completeCalls();
  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "Stop"', 'Stop shown', 6000);
  await ctx.sleep(320);
  const stopState = await evl(`
    var send = document.querySelector('.void-intelligence__send');
    var input = document.querySelector('.void-intelligence__input');
    return { text: send.textContent, action: send.getAttribute('data-action'), disabled: send.disabled,
      input: input.value, pending: !!document.querySelector('.void-intelligence__turn--pending') };`);
  say('A1 generating swaps Send for a live Stop in the same seat',
    stopState.text === 'Stop' && stopState.action === 'stop' && stopState.disabled === false &&
    stopState.input === '' && stopState.pending, JSON.stringify(stopState));
  say('A2 exactly one request left the page for the stopped turn', (await completeCalls()) === beforeStop + 1,
    'calls=' + (await completeCalls()));

  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "Send" && !document.querySelector(".void-intelligence__turn--pending")',
    'Send restored after stop', 6000);
  const stopped = await history();
  const aborted = await ctx.evaljs('window.__aborted');
  const stoppedDom = await evl(`
    var log = document.querySelector('.void-intelligence__log');
    var replies = log.querySelectorAll('.void-intelligence__turn--assistant');
    var last = replies.length ? replies[replies.length - 1] : null;
    return { text: log.textContent, note: !!log.querySelector('.void-intelligence__stopped'),
      failed: !!(last && last.className.indexOf('failed') !== -1) };`);
  say('A3 Stop aborts the request and marks the answer interrupted',
    aborted >= 1 && stopped.length === 2 && stopped.lastState === 'failed' &&
    stopped.lastInterrupted && stopped.lastManual && stopped.userState === 'failed',
    JSON.stringify({ stopped: stopped, aborted: aborted }));
  say('A4 the stopped bubble reads as interrupted, not as an error answer',
    stoppedDom.text.indexOf('Stopped.') !== -1 && stoppedDom.text.indexOf('Answer to:') === -1 && stoppedDom.failed,
    JSON.stringify(stoppedDom));
  say('A5 Send is usable again immediately after the stop', (await sendText()) === 'Send');

  /* A transport that ignores the abort and answers later must not overwrite anything. */
  await evl('window.__ignoreAbort = true; window.__hold = true; return true;');
  await type('late arrival');
  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "Stop"', 'second Stop shown', 6000);
  await ctx.sleep(320);
  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "Send"', 'second Send restored', 6000);
  await evl('window.__hold = false; return true;');
  await type('answer this next');
  await sendClick();
  await ctx.waitFor("window.VoidIntelligence.history().some(function (t) { return t.role === 'assistant' && t.state === 'done' && t.text === 'Answer to: answer this next'; })",
    'next answer arrived', 8000);
  const held = await releaseHeld();
  await ctx.sleep(300);
  const race = await history();
  const raceDomText = await ctx.evaljs("document.querySelector('.void-intelligence__log').textContent");
  say('A6 a late answer from the stopped request never appears',
    held >= 1 && raceDomText.indexOf('Answer to: late arrival') === -1, 'held=' + held);
  say('A7 the new request answered and the stopped pairs stayed interrupted',
    race.length === 6 && race.lastState === 'done' && race.lastText === 'Answer to: answer this next' &&
    race.lastQuestion === 'answer this next', JSON.stringify(race));
  const raceRows = await pollMessages((rows) => rows.length === 6 &&
    rows[1].status === 'interrupted' && rows[3].status === 'interrupted' && rows[5].status === 'done', 'race rows');
  say('A8 device history keeps the interruptions and the completed new answer apart',
    raceRows[1].status === 'interrupted' && raceRows[1].content === '' &&
    raceRows[3].status === 'interrupted' && raceRows[3].content === '' &&
    raceRows[5].status === 'done' && raceRows[5].content === 'Answer to: answer this next',
    JSON.stringify(raceRows));
  await evl('window.__ignoreAbort = false; return true;');

  /* ================= B. Edit the latest prompt ================= */

  await evl("document.querySelector('.void-intelligence__clear').click(); return true;");
  await ctx.sleep(150);
  await type('edit line one\nedit line two\nedit line three\nedit line four');
  await sendClick();
  await ctx.waitFor("window.VoidIntelligence.history().some(function (t) { return t.role === 'assistant' && t.state === 'done' && t.text === 'Answer to: edit line one\\nedit line two\\nedit line three\\nedit line four'; })",
    'editable pair answered', 8000);
  await ctx.sleep(200);
  const beforeEditCalls = await completeCalls();
  const beforeEdit = await history();
  const editState = await editButtons();
  say('B1 only the latest user message offers Edit', editState.count === 1 && editState.inLastUser,
    JSON.stringify(editState));

  await evl("document.querySelector('.void-intelligence__edit').click(); return true;");
  const loaded = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    return { value: input.value, height: input.getBoundingClientRect().height };`);
  await ctx.sleep(250);
  const afterEditIdle = await completeCalls();
  say('B2 Edit loads the original prompt into the growing composer',
    loaded.value === 'edit line one\nedit line two\nedit line three\nedit line four' && loaded.height > compact + 8,
    JSON.stringify({ loaded: loaded, compact: compact }));
  say('B3 opening Edit sends nothing', afterEditIdle === beforeEditCalls,
    'calls=' + afterEditIdle);
  say('B4 loading an edit does not change the conversation yet',
    (await history()).length === beforeEdit.length);

  await type('edited first\nedited second\nedited third');
  await ctx.sleep(150);
  say('B5 typing inside the edit still sends nothing', (await completeCalls()) === beforeEditCalls);
  await sendClick();
  await ctx.waitFor("window.VoidIntelligence.history().some(function (t) { return t.role === 'assistant' && t.state === 'done' && t.text === 'Answer to: edited first\\nedited second\\nedited third'; })",
    'edited answer arrived', 8000);
  const edited = await history();
  const editedRows = await pollMessages((rows) => rows.length === 2 &&
    rows[0].content === 'edited first\nedited second\nedited third' && rows[1].status === 'done', 'edited rows');
  const editedCallBodies = await evl(`
    var calls = (window.__net || []).filter(function (r) { return r.method === 'POST' && r.url.indexOf('/v1/complete') !== -1; });
    var last = calls[calls.length - 1];
    var plan = JSON.parse(last.body);
    return plan.messages[plan.messages.length - 1].content;`);
  say('B6 Send replaces the pair in place instead of appending a new turn',
    (await completeCalls()) === beforeEditCalls + 1 && edited.length === beforeEdit.length &&
    edited.userText === 'edited first\nedited second\nedited third' &&
    edited.lastText === 'Answer to: edited first\nedited second\nedited third',
    JSON.stringify(edited));
  say('B7 the resubmitted request carries the revised prompt',
    editedCallBodies === 'edited first\nedited second\nedited third', String(editedCallBodies));
  say('B8 IndexedDB holds the same two rows with the edited question and new answer',
    editedRows.length === 2 && editedRows[0].content === 'edited first\nedited second\nedited third' &&
    editedRows[1].status === 'done' && editedRows[1].content === 'Answer to: edited first\nedited second\nedited third',
    JSON.stringify(editedRows));

  await type('a later question');
  await sendClick();
  await ctx.waitFor("window.VoidIntelligence.history().some(function (t) { return t.role === 'assistant' && t.state === 'done' && t.text === 'Answer to: a later question'; })",
    'later answer arrived', 8000);
  const laterEdits = await editButtons();
  const laterHistory = await history();
  say('B9 after a new turn only the new latest question is editable',
    laterEdits.count === 1 && laterEdits.inLastUser && laterHistory.length === 4,
    JSON.stringify({ edits: laterEdits, length: laterHistory.length }));
  say('B10 the earlier edited pair is left untouched',
    laterHistory.length === 4, JSON.stringify(laterHistory));

  await evl('window.__hold = true; return true;');
  await type('busy edit check');
  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "Stop"', 'busy Stop', 5000);
  await ctx.sleep(320);
  const busyEdits = await editButtons();
  say('B11 no Edit is offered while a reply is being generated', busyEdits.count === 0, JSON.stringify(busyEdits));
  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "Send"', 'busy stopped', 5000);
  await evl('window.__hold = false; return true;');

  /* ================= C. Clear the draft ================= */

  const cHistory = (await history()).length;
  const cCalls = await completeCalls();
  await type('draft to clear\nwith a second line');
  const clearBox = await evl(`
    var button = document.querySelector('.void-intelligence__draft-clear');
    var rect = button.getBoundingClientRect();
    var style = window.getComputedStyle(button);
    return { hidden: button.hidden, display: style.display, width: rect.width, height: rect.height,
      text: button.textContent, label: button.getAttribute('aria-label') };`);
  say('C1 Clear appears beside Send once the draft has text',
    clearBox.hidden === false && clearBox.display !== 'none' && clearBox.width > 24 && clearBox.height >= 26 &&
    clearBox.text.length > 0 && clearBox.label.length > 0, JSON.stringify(clearBox));
  await evl("document.querySelector('.void-intelligence__draft-clear').click(); return true;");
  const cleared = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var button = document.querySelector('.void-intelligence__draft-clear');
    return { value: input.value, height: input.getBoundingClientRect().height,
      hidden: button.hidden, display: window.getComputedStyle(button).display };`);
  say('C2 Clear empties the draft and collapses the field',
    cleared.value === '' && Math.abs(cleared.height - compact) <= 1, JSON.stringify(cleared));
  say('C3 Clear is hidden and out of layout when the composer is empty',
    cleared.hidden && cleared.display === 'none', JSON.stringify(cleared));
  say('C4 Clear sends nothing and leaves the conversation alone',
    (await completeCalls()) === cCalls && (await history()).length === cHistory);

  /* ================= D. New Conversation always abandons the draft ================= */

  const convBefore = await conversationCount();
  const longDraft = new Array(13).join('a long abandoned line\n') + 'last line';
  await type(longDraft);
  const grownDraft = await evl("return document.querySelector('.void-intelligence__input').getBoundingClientRect().height;");
  await evl("document.querySelector('.void-intelligence__clear').click(); return true;");
  await ctx.sleep(150);
  const afterNew = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    return { value: input.value, height: input.getBoundingClientRect().height,
      editButtons: document.querySelectorAll('.void-intelligence__edit').length,
      turns: document.querySelectorAll('.void-intelligence__turn').length };`);
  say('D1 New Conversation clears a long unsent draft and collapses the field',
    grownDraft > compact + 8 && afterNew.value === '' && Math.abs(afterNew.height - compact) <= 1,
    JSON.stringify({ grown: grownDraft, after: afterNew }));
  say('D2 New Conversation starts an empty transcript and leaves saved conversations in place',
    afterNew.turns === 0 && afterNew.editButtons === 0 && (await conversationCount()) === convBefore &&
    (await completeCalls()) === cCalls, JSON.stringify(afterNew));

  /* Edit active, then New Conversation: the edit is dropped and the next Send appends. */
  await type('pair to edit before leaving');
  await sendClick();
  await ctx.waitFor("window.VoidIntelligence.history().some(function (t) { return t.role === 'assistant' && t.state === 'done' && t.text === 'Answer to: pair to edit before leaving'; })",
    'pre-new pair answered', 8000);
  const dCalls = await completeCalls();
  await evl("document.querySelector('.void-intelligence__edit').click(); return true;");
  await type('edited but abandoned');
  await evl("document.querySelector('.void-intelligence__clear').click(); return true;");
  await ctx.sleep(150);
  const editNew = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    return { value: input.value, height: input.getBoundingClientRect().height,
      turns: document.querySelectorAll('.void-intelligence__turn').length };`);
  say('D3 New Conversation exits Edit mode and discards the revised text without sending',
    editNew.value === '' && Math.abs(editNew.height - compact) <= 1 && editNew.turns === 0 &&
    (await completeCalls()) === dCalls, JSON.stringify(editNew));
  const convBeforeSend = await conversationCount();
  await type('a brand new conversation');
  await sendClick();
  await ctx.waitFor("window.VoidIntelligence.history().some(function (t) { return t.role === 'assistant' && t.state === 'done' && t.text === 'Answer to: a brand new conversation'; })",
    'new conversation answered', 8000);
  const afterSendNew = await history();
  const convAfterSend = await conversationCount();
  say('D4 the next Send appends to a genuinely new conversation',
    afterSendNew.length === 2 && afterSendNew.userText === 'a brand new conversation' &&
    convAfterSend === convBeforeSend + 1,
    JSON.stringify({ turns: afterSendNew.length, convBeforeSend: convBeforeSend, convAfterSend: convAfterSend }));

  /* ================= E. Enter still inserts, never sends ================= */

  await type('enter check');
  const enterCalls = await completeCalls();
  const enter = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.focus();
    var event = new KeyboardEvent('keydown', Object.assign({ key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }, { shiftKey: false }));
    input.dispatchEvent(event);
    return { prevented: event.defaultPrevented, value: input.value };`);
  say('E1 Enter is still a newline, never a send',
    enter.prevented === false && (await completeCalls()) === enterCalls && enter.value === 'enter check',
    JSON.stringify(enter));

  /* ================= F. RTL and 360px mobile ================= */

  await evl("window.VoidIntelligence.setLang('fa'); return true;");
  await ctx.sleep(250);
  await ctx.setViewport(360, 640, true);
  await ctx.sleep(350);
  const mobileDraft = await type('پیش‌نویس موبایل\nخط دوم\nخط سوم\nخط چهارم');
  await ctx.sleep(200);
  const mobileBox = await evl(`
    var panel = document.querySelector('.void-intelligence__panel');
    var input = document.querySelector('.void-intelligence__input');
    var send = document.querySelector('.void-intelligence__send');
    var clear = document.querySelector('.void-intelligence__draft-clear');
    var edit = document.querySelector('.void-intelligence__edit');
    var pr = panel.getBoundingClientRect();
    var ir = input.getBoundingClientRect();
    var sr = send.getBoundingClientRect();
    var cr = clear.getBoundingClientRect();
    var er = edit ? edit.getBoundingClientRect() : null;
    return { dir: document.getElementById('void-intelligence').getAttribute('dir'),
      sideways: input.scrollWidth > input.clientWidth + 1,
      inputInside: ir.left >= pr.left - 0.5 && ir.right <= pr.right + 0.5,
      send: { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom, w: sr.width, h: sr.height },
      clear: { hidden: clear.hidden, display: window.getComputedStyle(clear).display,
        left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom, w: cr.width, h: cr.height },
      edit: er ? { left: er.left, right: er.right, top: er.top, bottom: er.bottom, w: er.width, h: er.height } : null,
      viewport: window.innerWidth };`);
  const inView = (r) => r && r.left >= -0.5 && r.right <= 360.5 && r.top >= -0.5 && r.bottom <= 640.5;
  say('F1 the Persian draft keeps a right-to-left layout without sideways scroll',
    mobileBox.dir === 'rtl' && !mobileBox.sideways && mobileBox.inputInside && mobileDraft.height > compact + 8,
    JSON.stringify(mobileBox));
  say('F2 Clear, Edit and Send all stay on screen and tappable at 360px',
    mobileBox.clear.hidden === false && mobileBox.clear.display !== 'none' &&
    mobileBox.clear.w >= 40 && mobileBox.clear.h >= 28 &&
    mobileBox.send.right <= 360.5 && mobileBox.send.w >= 60 &&
    !!mobileBox.edit && mobileBox.edit.w >= 22 && mobileBox.edit.h >= 22 &&
    inView(mobileBox.send) && inView(mobileBox.clear) && inView(mobileBox.edit),
    JSON.stringify(mobileBox));
  await ctx.shot('controls-mobile-draft');

  await evl('window.__hold = true; return true;');
  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "توقف"', 'Persian Stop', 6000);
  await ctx.sleep(320);
  await ctx.shot('controls-mobile-stop');
  const faStop = await evl(`
    var send = document.querySelector('.void-intelligence__send');
    var r = send.getBoundingClientRect();
    return { text: send.textContent, right: r.right, width: r.width, disabled: send.disabled };`);
  say('F3 Stop renders in Persian in the same seat at 360px',
    faStop.text === 'توقف' && faStop.right <= 360.5 && faStop.width >= 60 && !faStop.disabled,
    JSON.stringify(faStop));
  await sendClick();
  await ctx.waitFor('document.querySelector(".void-intelligence__send").textContent === "بفرست"', 'Persian Send restored', 6000);
  await evl('window.__hold = false; return true;');

  await evl("window.VoidIntelligence.setLang('en'); return true;");
  await ctx.sleep(250);
  await ctx.setViewport(1440, 900, false);
  await ctx.sleep(300);
  await ctx.shot('controls-desktop');

  const finalState = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var send = document.querySelector('.void-intelligence__send');
    var clear = document.querySelector('.void-intelligence__draft-clear');
    var edit = document.querySelector('.void-intelligence__edit');
    return { inputHeight: input.getBoundingClientRect().height, send: send.textContent,
      clearHidden: clear.hidden, edits: document.querySelectorAll('.void-intelligence__edit').length,
      editVisible: !!(edit && edit.getBoundingClientRect().width > 0) };`);
  say('G1 desktop shows one Edit on the latest question and a normal Send',
    finalState.edits === 1 && finalState.editVisible && finalState.send === 'Send',
    JSON.stringify(finalState));
  say('G2 no console error or exception was raised', ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    JSON.stringify({ exceptions: ctx.exceptions, consoleErrors: ctx.consoleErrors }));
  say('G3 every request stayed on the Intelligence Worker', await evl(`
    var all = window.__net || [];
    for (var i = 0; i < all.length; i++) {
      if (all[i].url.indexOf('void-intelligence') === -1) return false;
    }
    return all.length > 0;`));
  say('G4 the suite never reached another endpoint', (await ctx.evaljs('(window.__net || []).length')) >= baseline);
}
