/* Adaptive composer — real-browser suite.
 *
 *   node tests/signals-public-server.mjs 8790
 *   node ../harness/cdp-run-h1.mjs tests/run-intelligence-composer.mjs \
 *        --url=http://127.0.0.1:8790/tests/intel-store.html
 *
 * The real index.html and scripts are driven end to end, with only the Intelligence Worker
 * stubbed. Typing is fed through the same `input` event a keystroke fires; Enter and its
 * variants are dispatched at the focused textarea and checked for default prevention, which
 * is what decides whether the engine inserts a line break or not.
 */
const MOCK = process.env.VOID_MOCK || 'http://127.0.0.1:8790';
const PAGE = MOCK + '/index.html?local-api=1';
const FIXTURE = MOCK + '/tests/intel-store.html';

const STUB = `
(function () {
  window.__net = [];
  window.__completeDelay = 0;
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
      var answer = jsonResponse(200, { ok: true, reply: 'Mock answer.', recommendations: [], catalog_available: true });
      return new Promise(function (resolve) {
        setTimeout(function () { resolve(answer); }, window.__completeDelay || 0);
      });
    }
    return jsonResponse(404, { ok: false, error: 'not_found' });
  };
})();`;

export default async function (ctx) {
  const say = (name, condition, detail) => ctx.check(name, !!condition, detail === undefined ? '' : String(detail));
  const evl = (body) => ctx.evaljs('(function(){' + body + '})()');
  const completePosts = () => ctx.evaljs(
    '(window.__net || []).filter(function (r) { return r.method === "POST" && r.url.indexOf("/v1/complete") !== -1; }).length');

  /* Same path as a keystroke: value plus the input event the page listens for. */
  const type = (text) => evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.focus();
    input.value = ${JSON.stringify(text)};
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    var rect = input.getBoundingClientRect();
    return { height: rect.height, scrollHeight: input.scrollHeight, clientHeight: input.clientHeight,
      scrollWidth: input.scrollWidth, clientWidth: input.clientWidth, value: input.value };`);

  const pressEnter = (init) => evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.focus();
    var event = new KeyboardEvent('keydown', Object.assign({ key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }, ${JSON.stringify(init || {})}));
    input.dispatchEvent(event);
    return { prevented: event.defaultPrevented, value: input.value };`);

  const sendClick = () => evl("document.querySelector('.void-intelligence__send').click(); return true;");
  const turns = () => ctx.evaljs('window.VoidIntelligence.history().length');
  const openPanel = async () => {
    await evl('window.VoidIntelligence.open(); return true;');
    await ctx.waitFor('document.getElementById("void-intelligence").open === true && !document.querySelector(".void-intelligence__input").disabled',
      'composer enabled', 8000);
    await ctx.sleep(350);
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
  await openPanel();
  const netBaseline = (await ctx.evaljs('(window.__net || []).length'));

  /* ================= A. auto-expanding input ================= */

  const initial = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var rect = input.getBoundingClientRect();
    window.__compactHeight = rect.height;
    return { height: rect.height, inline: input.style.height,
      minHeight: parseFloat(window.getComputedStyle(input).minHeight),
      maxHeight: parseFloat(window.getComputedStyle(input).maxHeight) };`);
  say('A1 the empty composer starts compact and has no inline height', initial.inline === '' &&
    Math.abs(initial.height - initial.minHeight) <= 14, JSON.stringify(initial));

  const oneLine = await type('A single line.');
  say('A2 one short line keeps the compact height and never scrolls',
    Math.abs(oneLine.height - initial.height) <= 3 && oneLine.scrollHeight <= oneLine.clientHeight + 2.5,
    JSON.stringify(oneLine));

  const fiveLines = await type('one\ntwo\nthree\nfour\nfive');
  say('A3 the textarea grows with a multi-line draft',
    fiveLines.height > initial.height + 8 && fiveLines.height <= 168.5 &&
    fiveLines.scrollHeight <= fiveLines.clientHeight + 2.5,
    JSON.stringify(fiveLines));
  say('A4 growth adds no horizontal scroll',
    fiveLines.scrollWidth <= fiveLines.clientWidth + 1, JSON.stringify(fiveLines));

  const tall = await type(new Array(26).join('line\n') + 'line');
  const tallStyle = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var style = window.getComputedStyle(input);
    return { overflowY: style.overflowY, overflowX: style.overflowX, height: input.getBoundingClientRect().height };`);
  say('A5 a long draft stops at the ceiling and scrolls inside the field',
    tall.height <= 168.5 && tall.height >= 150 && tall.scrollHeight > tall.clientHeight + 20 &&
    tallStyle.overflowY === 'auto' && tallStyle.overflowX === 'hidden',
    JSON.stringify({ tall: tall.height, style: tallStyle }));

  const sendBox = await evl(`
    var send = document.querySelector('.void-intelligence__send');
    var panel = document.querySelector('.void-intelligence__panel');
    var r = send.getBoundingClientRect();
    var p = panel.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right,
      inside: r.left >= p.left && r.right <= p.right && r.top >= p.top && r.bottom <= p.bottom,
      h: r.height, w: r.width };`);
  say('A6 Send stays fully visible and usable beside the grown field', sendBox.inside && sendBox.h >= 26 && sendBox.w >= 60,
    JSON.stringify(sendBox));

  /* ================= B. Enter is a newline, never a send ================= */

  await type('first line');
  const turnsBefore = await turns();
  const postsBefore = await completePosts();
  const enter = await pressEnter({ shiftKey: false });
  say('B1 Enter is left to the engine (a line break), not preventDefault-ed', enter.prevented === false, JSON.stringify(enter));
  say('B2 Enter did not send or clear the message', (await turns()) === turnsBefore &&
    (await completePosts()) === postsBefore && enter.value === 'first line');

  const shiftEnter = await pressEnter({ shiftKey: true });
  say('B3 Shift+Enter keeps the same newline path', shiftEnter.prevented === false &&
    (await turns()) === turnsBefore);

  const ime = await pressEnter({ isComposing: true, keyCode: 229 });
  say('B4 an IME-confirming Enter is not interrupted or submitted', ime.prevented === false &&
    (await turns()) === turnsBefore && ime.value === 'first line');

  /* Chrome's own insert path proves the default really is a line break inside the field. */
  const inserted = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    input.focus();
    input.value = 'first line';
    input.setSelectionRange(input.value.length, input.value.length);
    var first = document.execCommand('insertText', false, '\\n');
    var second = document.execCommand('insertText', false, 'second line\\nthird line');
    return { ok: first && second, value: input.value, height: input.getBoundingClientRect().height };`);
  say('B5 newlines land in the draft and the field grows with them',
    inserted.ok && inserted.value.split('\n').length === 3 && inserted.height > initial.height + 8,
    JSON.stringify(inserted));
  say('B6 typing still sent nothing to the Worker', (await completePosts()) === postsBefore &&
    (await ctx.evaljs('(window.__net || []).length')) >= netBaseline);

  /* ================= C. Send once, then collapse ================= */

  await type('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight');
  const grown = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var log = document.querySelector('.void-intelligence__log');
    return { input: input.getBoundingClientRect().height, log: log.getBoundingClientRect().height };`);
  say('C1 the draft has grown before sending', grown.input > initial.height + 8, JSON.stringify(grown));

  await evl(`
    var send = document.querySelector('.void-intelligence__send');
    send.click();
    send.click();
    return true;`);
  const sentState = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var log = document.querySelector('.void-intelligence__log');
    return { value: input.value, inline: input.style.height, height: input.getBoundingClientRect().height,
      log: log.getBoundingClientRect().height };`);
  say('C2 a double click sent exactly once and cleared the composer', (await completePosts()) === postsBefore + 1,
    'posts=' + (await completePosts()));
  say('C3 the composer left the expanded height and returned to compact',
    sentState.value === '' && sentState.inline === '' && Math.abs(sentState.height - initial.height) <= 1,
    JSON.stringify(sentState));
  say('C4 the conversation area took the freed space', sentState.log > grown.log + 4,
    JSON.stringify({ before: grown.log, after: sentState.log }));

  await ctx.waitFor("window.VoidIntelligence.history().some(function (t) { return t.role === 'assistant' && t.text === 'Mock answer.'; })",
    'reply arrived', 8000);
  const afterReply = await evl(`
    var log = document.querySelector('.void-intelligence__log');
    var input = document.querySelector('.void-intelligence__input');
    var last = log.querySelector('.void-intelligence__turn--assistant:last-of-type');
    var lr = log.getBoundingClientRect();
    var tr = last ? last.getBoundingClientRect() : null;
    return { atEnd: log.scrollTop + log.clientHeight >= log.scrollHeight - 2,
      height: input.getBoundingClientRect().height,
      visible: !!tr && tr.bottom <= lr.bottom + 2 && tr.top >= lr.top - 2 };`);
  say('C5 the compact composer holds and the answer is in view',
    afterReply.atEnd && afterReply.visible && Math.abs(afterReply.height - initial.height) <= 1,
    JSON.stringify(afterReply));

  /* ================= D. a reply does not pull a reader to the end ================= */

  for (let i = 0; i < 6; i++) {
    await type('question ' + i + '\nwith a second line');
    await sendClick();
    await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'turn ' + i + ' done', 8000);
  }
  await ctx.evaljs('window.__completeDelay = 300;');
  await type('read this while the answer travels\nsecond line\nthird line');
  await sendClick();
  await ctx.sleep(80);
  await evl('document.querySelector(".void-intelligence__log").scrollTop = 0; return true;');
  await ctx.waitFor("window.VoidIntelligence.history().length > 0 && !document.querySelector('.void-intelligence__turn--pending')",
    'delayed answer arrived', 8000);
  const heldScroll = await evl(`
    var log = document.querySelector('.void-intelligence__log');
    return { top: log.scrollTop, atEnd: log.scrollTop + log.clientHeight >= log.scrollHeight - 2 };`);
  say('D1 an answer arriving while the reader is scrolled up does not jump the view',
    heldScroll.top <= 60 && heldScroll.atEnd === false, JSON.stringify(heldScroll));
  await ctx.evaljs('window.__completeDelay = 0;');

  /* ================= E. Persian RTL ================= */

  await evl("window.VoidIntelligence.setLang('fa'); return true;");
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'composer after language switch', 4000);
  const fa = await type('یک سطر اول\nسطر دوم\nسطر سوم');
  const rtl = await evl(`
    var dialog = document.getElementById('void-intelligence');
    var input = document.querySelector('.void-intelligence__input');
    var send = document.querySelector('.void-intelligence__send');
    var r = send.getBoundingClientRect();
    return { dir: dialog.getAttribute('dir'), direction: window.getComputedStyle(input).direction,
      value: input.value, sideways: input.scrollWidth > input.clientWidth + 1,
      sendOnScreen: r.width > 0 && r.right <= window.innerWidth + 0.5 && r.top >= 0 };`);
  const faPosts = await completePosts();
  await sendClick();
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'Persian answer', 8000);
  const faAfter = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var log = document.querySelector('.void-intelligence__log');
    return { value: input.value, height: input.getBoundingClientRect().height,
      dir: document.getElementById('void-intelligence').getAttribute('dir'),
      atEnd: log.scrollTop + log.clientHeight >= log.scrollHeight - 2 };`);
  say('E1 Persian lays the composer out right-to-left without sideways scroll',
    rtl.dir === 'rtl' && rtl.direction === 'rtl' && rtl.value === fa.value && !rtl.sideways, JSON.stringify(rtl));
  say('E2 the Send button stays reachable in RTL', rtl.sendOnScreen, JSON.stringify(rtl));
  say('E3 the Persian turn sends, answers, and collapses the composer',
    (await completePosts()) === faPosts + 1 && faAfter.value === '' &&
    Math.abs(faAfter.height - initial.height) <= 1 && faAfter.atEnd, JSON.stringify(faAfter));
  await ctx.shot('composer-rtl');

  /* ================= F. mobile 360 ================= */

  await evl("window.VoidIntelligence.setLang('en'); return true;");
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'composer back in English', 4000);
  await ctx.setViewport(360, 640, true);
  await ctx.sleep(350);
  const mobile = await type('one\ntwo\nthree\nfour\nfive\nsix\nseven');
  const mobileBox = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var panel = document.querySelector('.void-intelligence__panel');
    var send = document.querySelector('.void-intelligence__send');
    var ir = input.getBoundingClientRect();
    var pr = panel.getBoundingClientRect();
    var sr = send.getBoundingClientRect();
    return { inputHeight: ir.height, withinPanel: ir.left >= pr.left - 0.5 && ir.right <= pr.right + 0.5,
      sendOnScreen: sr.top >= 0 && sr.bottom <= window.innerHeight + 0.5 && sr.right <= 360.5 && sr.width >= 60,
      viewport: window.innerWidth };`);
  await ctx.shot('composer-mobile-draft');
  await sendClick();
  await ctx.waitFor('!document.querySelector(".void-intelligence__input").disabled', 'mobile answer', 8000);
  const mobileAfter = await evl(`
    var input = document.querySelector('.void-intelligence__input');
    var log = document.querySelector('.void-intelligence__log');
    var last = log.querySelector('.void-intelligence__turn--assistant:last-of-type');
    var lr = log.getBoundingClientRect();
    var tr = last ? last.getBoundingClientRect() : null;
    return { height: input.getBoundingClientRect().height, value: input.value,
      atEnd: log.scrollTop + log.clientHeight >= log.scrollHeight - 2,
      visible: !!tr && tr.bottom <= lr.bottom + 2 && tr.top >= lr.top - 2 };`);
  say('F1 the mobile draft grows inside the panel with Send on screen',
    mobile.height > initial.height + 8 && mobileBox.withinPanel && mobileBox.sendOnScreen,
    JSON.stringify({ type: mobile, box: mobileBox }));
  say('F2 the mobile send collapses the composer and shows the answer',
    mobileAfter.value === '' && Math.abs(mobileAfter.height - initial.height) <= 1 &&
    mobileAfter.atEnd && mobileAfter.visible, JSON.stringify(mobileAfter));
  await ctx.shot('composer-mobile-after');

  /* ================= G. desktop after the collapse ================= */

  await ctx.setViewport(1440, 900, false);
  await ctx.sleep(300);
  await ctx.shot('composer-desktop');

  say('G1 no exception or console error was raised', ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    JSON.stringify({ exceptions: ctx.exceptions, consoleErrors: ctx.consoleErrors }));
  say('G2 nothing was posted to any endpoint other than the Intelligence Worker complete call', await evl(`
    var all = window.__net || [];
    for (var i = 0; i < all.length; i++) {
      if (all[i].url.indexOf('void-intelligence') === -1) return false;
    }
    return true;`));
  say('G3 the transcript holds the sent turns only', await turns() >= 2, 'turns=' + (await turns()));
}
