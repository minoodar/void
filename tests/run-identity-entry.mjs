/* Real-shell browser suite for the anonymous identity entry.
 *
 *   node <harness>/cdp-run-h1.mjs tests/run-identity-entry.mjs \
 *        --url=http://127.0.0.1:8787/index.html?local-api=1
 *
 * The untouched index.html and the real Signals layer run against
 * tests/signals-public-server.mjs. No deployed Worker and no production D1 is
 * contacted. Everything the entry does goes through the public layer:
 * exportIdentity() for the code, connectDevice() (receiveTransfer) for the
 * other direction — the consent-bypassing import path is never exercised here
 * because the UI has no way to call it.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const MOCK = 'http://127.0.0.1:8787';
const PAGE = MOCK + '/index.html?local-api=1';
const TOKEN_KEY = 'voidSignals.visitor.v1';

let evl;

async function mock(path, body) {
  const init = body ? { method: 'POST', body: JSON.stringify(body) } : {};
  const r = await fetch(MOCK + path, init);
  return r.json();
}

export default async function (ctx) {
  evl = async (expr) => ctx.evaljs('(function(){' + expr + '})()');
  const say = (name, ok, detail) => ctx.check(name, !!ok, detail === undefined ? '' : String(detail));

  /* ---- static gates: the entry cannot reach what it must not ---- */

  const read = (rel) => readFile(new URL('../' + rel, import.meta.url), 'utf8');
  const [identityJs, identityCss, pageHtml, lettersJs, publicJs] = await Promise.all([
    read('void-identity.js'), read('void-identity.css'), read('index.html'),
    read('void-letters.js'), read('void-signals-public.js')
  ]);
  const bare = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const jsCode = bare(identityJs);
  say('S1 the entry never calls the consent-bypassing import, never touches stored tokens, never makes its own requests',
    !/importIdentity/.test(jsCode) && !/localStorage|sessionStorage/.test(jsCode) &&
    !/visitor_token|voidSignals\.visitor/.test(jsCode) &&
    !/fetch\s*\(|XMLHttpRequest|sendBeacon/.test(jsCode) &&
    !/VoidSignalsApi/.test(jsCode) && /VoidSignalsPublic/.test(jsCode),
    JSON.stringify({ importIdentity: /importIdentity/.test(jsCode),
      storage: /localStorage|sessionStorage/.test(jsCode),
      token: /visitor_token|voidSignals\.visitor/.test(jsCode),
      network: /fetch\s*\(|XMLHttpRequest|sendBeacon/.test(jsCode) }));
  say('S2 the entry draws no QR of its own and mints no ticket of its own',
    !/qrcode|qrElement|transfer_code|transferUrl/.test(jsCode) &&
    /exportIdentity/.test(jsCode) && /connectDevice/.test(jsCode),
    JSON.stringify({ qr: /qrcode|qrElement|transfer_code|transferUrl/.test(jsCode) }));
  say('S3 index.html loads the pair, the entry script deferred last, and the layer cache key moved with connectDevice',
    /void-identity\.css\?v=20261129c/.test(pageHtml) &&
    /<script src="void-identity\.js\?v=20261129c" defer><\/script>/.test(pageHtml) &&
    /void-signals-public\.js\?v=20261129d/.test(pageHtml) &&
    pageHtml.indexOf('void-identity.js?v=20261129c') > pageHtml.indexOf('void-signals-public.js?v=20261129d'),
    JSON.stringify({ css: /void-identity\.css\?v=20261129c/.test(pageHtml),
      js: /void-identity\.js\?v=20261129c/.test(pageHtml),
      layer: /void-signals-public\.js\?v=20261129d/.test(pageHtml) }));
  say('S4 connectDevice is the consent-safe receiveTransfer, and the raw import stays where it was',
    /connectDevice: function \(code\) \{ return receiveTransfer\(code\); \}/.test(publicJs) &&
    /importIdentity: function \(code\) \{ return importVisitor\(code\); \}/.test(publicJs),
    '');
  say('S5 the star placer keeps its own rectangle clear of the entry',
    /add\('#void-identity-entry', 10, 10\);/.test(lettersJs), '');
  say('S6 the chip is positioned in the fullscreen column with an 8px gap and safe-area fallbacks',
    /top: 66px;/.test(identityCss) &&
    /top: calc\(max\(14px, env\(safe-area-inset-top, 0px\)\) \+ 52px\);/.test(identityCss) &&
    /right: max\(14px, env\(safe-area-inset-right, 0px\)\);/.test(identityCss) &&
    /box-sizing: border-box;[\s\S]*?width: 44px;[\s\S]*?height: 44px;/.test(identityCss),
    '');
  const writes = async () => (await mock('/__writes')).writes;
  const ofKind = async (kind) => (await writes()).filter((w) => w.kind === kind);
  const hits = (re) => ctx.net.all().filter((r) => re.test(r.url));

  const centre = (sel) => evl(`
    var b = document.querySelector(${JSON.stringify(sel)});
    if (!b) return null;
    var r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2,
             l: r.left, t: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom };`);
  const clickSel = async (sel) => {
    const c = await centre(sel);
    if (!c) return false;
    await ctx.mouseClick(c.x, c.y);
    return true;
  };
  const clickText = async (sel, text) => {
    const c = await evl(`
      var bs = document.querySelectorAll(${JSON.stringify(sel)});
      for (var i = 0; i < bs.length; i++) {
        if (bs[i].textContent.trim() === ${JSON.stringify(text)}) {
          var r = bs[i].getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      return null;`);
    if (!c) return false;
    await ctx.mouseClick(c.x, c.y);
    return true;
  };
  const closePanel = async () => {
    const open = await evl(`var p=document.getElementById('void-identity-panel'); return !!p && !p.hidden;`);
    if (open) await clickSel('.vid-panel__close');
    await ctx.sleep(80);
  };
  const openPanel = async () => {
    const open = await evl(`var p=document.getElementById('void-identity-panel'); return !!p && !p.hidden;`);
    if (!open) await clickSel('#void-identity-entry');
    await ctx.waitFor("(function(){var p=document.getElementById('void-identity-panel');return !!p && !p.hidden && p.classList.contains('is-open');})()",
      'identity panel open', 5000);
  };
  const closeTransfer = async () => {
    if (await evl(`return !!document.querySelector('dialog.vs-transfer');`)) {
      await clickSel('dialog.vs-transfer .vs-transfer__close');
      await ctx.waitFor("!document.querySelector('dialog.vs-transfer')", 'transfer dialog closed', 5000);
    }
  };
  const closeResult = async () => {
    if (await evl(`return !!document.querySelector('dialog.vs-import');`)) {
      await clickText('dialog.vs-import .vs-import__button', 'Done');
      await ctx.waitFor("!document.querySelector('dialog.vs-import')", 'result closed', 5000);
    }
  };
  /* A device that already holds a record is asked first. The answer is a real
     click on the layer's own consent surface, not a call into it. */
  const answerConsent = async (accept) => {
    await ctx.waitFor("!!document.querySelector('dialog.vs-import--ask')", 'consent asked', 8000);
    const ok = await clickText('dialog.vs-import--ask .vs-import__button',
      accept ? 'Use the other device' : 'Keep this device');
    await ctx.waitFor("!document.querySelector('dialog.vs-import--ask')", 'consent answered', 8000);
    return ok;
  };
  const submitCode = async (text) => {
    await openPanel();
    await clickSel('.vid-act--connect');
    await ctx.waitFor("!!document.querySelector('dialog.vid-connect[open]')", 'connect dialog open', 5000);
    await evl(`var i=document.getElementById('vid-connect-input');
      i.value=${JSON.stringify(text)};
      i.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
    await clickSel('dialog.vid-connect .vid-connect__button--primary');
    return true;
  };
  const sky = () => evl(`
    var v = window.VoidSignalsPublic.visitor();
    return { held: v.held, state: v.state, id: v.identity_id, dismissed: v.dismissed,
             stars: [].map.call(document.querySelectorAll('.vs-sig'),
               function (b) { return b.getAttribute('data-signal-id'); }).sort().join(','),
             token: localStorage.getItem('${TOKEN_KEY}') || '',
             search: String(location.search), hash: String(location.hash) };`);
  const identityBehind = (token) => fetch(MOCK + '/signals/visitor', {
    headers: { Authorization: 'Visitor ' + token }
  }).then((r) => r.json());

  /* ================= A. boot and placement ================= */

  await mock('/__reset');
  /* The harness pre-navigates to PAGE, so a record from that first load can
     outlive the reset. Section A is a fresh device: no record, no token. */
  await evl(`try { localStorage.clear(); sessionStorage.clear(); } catch (e) {} return true;`);
  await ctx.navigate(PAGE);
  await ctx.waitFor("!!document.getElementById('void-music-root')", 'shell root', 15000);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'stars mounted', 15000);
  await ctx.waitFor("!!document.getElementById('void-identity-entry')", 'identity entry', 15000);
  await ctx.waitFor("document.getElementById('void-identity-entry').parentNode.id === 'void-music-root'",
    'identity entry inside the galaxy root', 15000);
  await ctx.sleep(2600); /* the shell's own Music boot focus runs once, late */

  const geo = await evl(`
    var chip = document.getElementById('void-identity-entry');
    var fs = document.querySelector('.vm-fs');
    var layer = document.getElementById('void-signals-layer');
    var panel = document.getElementById('void-identity-panel');
    var b = function (n) { var r = n.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    var cr = b(chip), fr = b(fs);
    var hit = document.elementFromPoint(cr.l + cr.w / 2, cr.t + cr.h / 2);
    var links = [].slice.call(document.querySelectorAll('#void-topnav .void-topnav__link')).map(function (n) {
      var r = n.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom };
    });
    var overlap = function (a, r) {
      return Math.max(0, Math.min(a.r, r.r) - Math.max(a.l, r.l)) *
             Math.max(0, Math.min(a.b, r.b) - Math.max(a.t, r.t));
    };
    var corner = [].slice.call(document.querySelectorAll('#void-music-root .vm-corner > *')).map(function (n) {
      var r = n.getBoundingClientRect();
      return { cls: n.className, l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
    });
    return {
      chip: cr, fs: fr, panelHidden: panel.hidden,
      expanded: chip.getAttribute('aria-expanded'),
      haspopup: chip.getAttribute('aria-haspopup'), controls: chip.getAttribute('aria-controls'),
      parent: chip.parentNode.id || chip.parentNode.tagName,
      chipZ: Number(getComputedStyle(chip).zIndex), layerZ: Number(getComputedStyle(layer).zIndex),
      hitIsChip: hit === chip || chip.contains(hit),
      fsOverlap: overlap(cr, fr),
      cornerOverlap: corner.filter(function (n) { return n.w > 0 && overlap(cr, n) > 0; }).map(function (n) { return n.cls; }),
      railOverlap: links.filter(function (r) { return overlap(cr, r) > 0; }).length,
      avoid: chip.hasAttribute('data-void-signals-avoid')
    };`);

  say('I1 the entry is a real shell control: 44×44 inside the Galaxy root, above the star layer, top-right column',
    geo.parent === 'void-music-root' && geo.chip.w === 44 && geo.chip.h === 44 &&
    geo.chipZ > geo.layerZ && geo.avoid && geo.panelHidden === true,
    JSON.stringify({ parent: geo.parent, chip: geo.chip, z: geo.chipZ, layerZ: geo.layerZ, avoid: geo.avoid }));
  say('I2 directly below fullscreen, right edges aligned, 8px gap, nothing else in that column',
    Math.abs(geo.chip.r - geo.fs.r) < 0.6 && Math.abs((geo.chip.t - geo.fs.b) - 8) < 0.6 &&
    geo.cornerOverlap.length === 0 && geo.railOverlap === 0 && geo.fsOverlap === 0,
    JSON.stringify({ chip: geo.chip, fs: geo.fs, cornerOverlap: geo.cornerOverlap, railOverlap: geo.railOverlap }));
  say('I3 a real hit at the chip centre lands on the chip (not the Galaxy or a star)',
    geo.hitIsChip, JSON.stringify(geo.chip));
  say('I4 the chip presents itself as a collapsed dialog opener',
    geo.expanded === 'false' && geo.haspopup === 'dialog' &&
    geo.controls === 'void-identity-panel',
    JSON.stringify({ expanded: geo.expanded, haspopup: geo.haspopup, controls: geo.controls }));

  const bootWrites = await writes();
  const bootExports = bootWrites.filter((w) => w.kind === 'export').length;
  const bootImports = bootWrites.filter((w) => w.kind === 'import').length;
  const bootIssue = bootWrites.filter((w) => w.kind === 'issue').length;
  say('I5 boot made no transfer traffic of its own (the layer\'s single identity issue is the only write)',
    bootExports === 0 && bootImports === 0 && bootIssue === 1 &&
    hits(/\/signals\/visitor\/(export|import)/).length === 0,
    JSON.stringify({ issue: bootIssue, exports: bootExports, imports: bootImports }));

  /* ================= B. panel behaviour ================= */

  await clickSel('#void-identity-entry');
  await ctx.waitFor("(function(){var p=document.getElementById('void-identity-panel');return !!p && !p.hidden && p.classList.contains('is-open');})()",
    'panel opens', 5000);
  const panel = await evl(`
    var p = document.getElementById('void-identity-panel');
    var r = p.getBoundingClientRect();
    var chip = document.getElementById('void-identity-entry');
    return { open: !p.hidden, expanded: chip.getAttribute('aria-expanded'),
             focus: document.activeElement && document.activeElement.className,
             r: { l: r.left, t: r.top, r: r.right, b: r.bottom },
             inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
             belowChip: r.top >= chip.getBoundingClientRect().bottom + 4,
             text: p.textContent, ops: p.querySelectorAll('button').length };`);
  const overRail = await evl(`
    var p = document.getElementById('void-identity-panel');
    var pr = p.getBoundingClientRect();
    var links = [].slice.call(document.querySelectorAll('#void-topnav .void-topnav__link'));
    var bad = [];
    for (var i = 0; i < links.length; i++) {
      var lr = links[i].getBoundingClientRect();
      if (lr.left < pr.right && lr.right > pr.left && lr.top < pr.bottom && lr.bottom > pr.top) bad.push(i);
    }
    return { overlap: bad.length, panel: { l: pr.left, r: pr.right }, railLeft: links[0] ? links[0].getBoundingClientRect().left : null };`);
  say('I6b the open panel keeps clear of the right rail, which paints above the Galaxy root',
    overRail.overlap === 0, JSON.stringify(overRail));
  say('I6 a real click opens the panel under the chip, inside the viewport, focus on the first action',
    panel.open && panel.expanded === 'true' && panel.inside && panel.belowChip &&
    /vid-act--show/.test(panel.focus) && panel.ops === 3,
    JSON.stringify({ open: panel.open, focus: panel.focus, rect: panel.r, ops: panel.ops }));

  await ctx.key('Escape');
  await ctx.waitFor("document.getElementById('void-identity-panel').hidden", 'Escape closes', 5000);
  const afterEsc = await evl(`
    var chip = document.getElementById('void-identity-entry');
    return { focused: document.activeElement === chip, expanded: chip.getAttribute('aria-expanded') };`);
  say('I7 Escape closes the panel and returns focus to the chip',
    afterEsc.focused && afterEsc.expanded === 'false', JSON.stringify(afterEsc));

  await clickSel('#void-identity-entry');
  await ctx.waitFor("!document.getElementById('void-identity-panel').hidden", 'panel reopens', 5000);
  await ctx.mouseClick(1435, 300);
  await ctx.sleep(120);
  const afterOutside = await evl(`
    return { hidden: document.getElementById('void-identity-panel').hidden,
             transfer: !!document.querySelector('dialog.vs-transfer'),
             reveal: !!document.querySelector('dialog.vs-reveal') };`);
  say('I8 a click outside closes the panel and opens nothing else',
    afterOutside.hidden && !afterOutside.transfer && !afterOutside.reveal,
    JSON.stringify(afterOutside));

  const noTrafficYet = await writes();
  say('I9 opening, closing and keyboard-only navigation made no identity write',
    noTrafficYet.filter((w) => w.kind === 'export').length === 0 &&
    noTrafficYet.filter((w) => w.kind === 'import').length === 0 &&
    hits(/\/signals\/visitor\/(export|import)/).length === 0,
    'exports=' + hits(/\/signals\/visitor\/export/).length + ' imports=' + hits(/\/signals\/visitor\/import/).length);

  /* ================= C. showing the code ================= */

  await openPanel();
  await clickSel('.vid-act--show');
  await ctx.waitFor("!!document.querySelector('dialog.vs-transfer[open]')", 'transfer surface', 8000);
  const transfer = await evl(`
    var d = document.querySelector('dialog.vs-transfer');
    var svg = d.querySelector('svg'), path = d.querySelector('svg path');
    var shown = (d.querySelector('.vs-transfer__code') || {}).textContent || '';
    var held = localStorage.getItem('${TOKEN_KEY}') || '';
    var q = window.qrcode(0, 'M'); q.addData(shown); q.make();
    var size = q.getModuleCount(), dd = '', r, c, runs, x;
    for (r = 0; r < size; r++) {
      c = 0;
      while (c < size) {
        if (!q.isDark(r, c)) { c++; continue; }
        runs = 1;
        while (c + runs < size && q.isDark(r, c + runs)) runs++;
        x = c;
        dd += 'M' + x + ' ' + r + 'h' + runs + 'v1h-' + runs + 'z';
        c += runs;
      }
    }
    return { shown: shown, viewBox: svg ? svg.getAttribute('viewBox') : null,
             same: path ? path.getAttribute('d') === dd : false,
             grid: '0 0 ' + size + ' ' + size,
             links: d.querySelectorAll('a').length,
             hasToken: held.length === 64 && shown.indexOf(held) >= 0,
             ticket: (shown.match(/#visitor=([0-9a-f]{32})$/) || [])[1] || '',
             status: (document.querySelector('.vid-status') || {}).textContent || '' };`);
  const C1 = transfer.ticket;
  say('I10 the entry alone mints one ticket and the layer draws the surface',
    /^[0-9a-f]{32}$/.test(C1) && transfer.links === 0 && !transfer.hasToken &&
    (await ofKind('export')).length === 1,
    JSON.stringify({ code: C1.slice(0, 6) + '…', links: transfer.links, tokenShown: transfer.hasToken }));
  say('I11 the QR encodes exactly the address on screen, which carries the one-time ticket in the fragment only',
    transfer.shown === MOCK + '/index.html#visitor=' + C1 &&
    /^0 0 \d{2,3} \d{2,3}$/.test(transfer.viewBox) && transfer.grid === transfer.viewBox && transfer.same,
    JSON.stringify({ shown: transfer.shown.replace(MOCK, ''), grid: transfer.grid, matches: transfer.same }));
  say('I12 the panel reports the code as one-time while it is open',
    /one-time code is open/i.test(transfer.status), transfer.status);
  await closeTransfer();

  /* ================= D. consent on this same device ================= */

  const beforeDecline = (await writes()).length;
  await submitCode(C1);
  const declined = await answerConsent(false);
  await ctx.sleep(150);
  const afterDecline = await evl(`
    var d = document.querySelector('dialog.vid-connect');
    return { open: !!d && d.hasAttribute('open'),
             error: (document.querySelector('.vid-connect__error') || {}).textContent || '',
             input: (document.getElementById('vid-connect-input') || {}).value,
             result: !!document.querySelector('dialog.vs-import--result') };`);
  const declineWrites = await writes();
  say('I13 declining the existing-identity prompt leaves everything untouched: no import, ticket still live, a sentence instead of silence',
    declined && afterDecline.open && /Nothing was changed/.test(afterDecline.error) &&
    afterDecline.input === '' && !afterDecline.result &&
    declineWrites.filter((w) => w.kind === 'import').length === 0 &&
    declineWrites.length === beforeDecline,
    JSON.stringify({ open: afterDecline.open, error: afterDecline.error, writes: declineWrites.length }));

  await evl(`var i=document.getElementById('vid-connect-input');
    i.value=${JSON.stringify(C1)}; return true;`);
  await clickText('dialog.vid-connect .vid-connect__button--primary', 'Connect');
  await answerConsent(true);
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", 'result surface', 8000);
  const already = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return { heading: (d.querySelector('.vs-import__title') || {}).textContent || '',
             body: d.textContent, connectOpen: !!document.querySelector('dialog.vid-connect[open]') };`);
  const importWrites = await ofKind('import');
  say('I14 accepting on the code\'s own device says "Already connected" after exactly one import',
    /Already connected/.test(already.heading) && !already.connectOpen &&
    importWrites.length === 1 && importWrites[0].presenter === true &&
    importWrites[0].identity_id === (await sky()).id,
    JSON.stringify({ heading: already.heading, imports: importWrites.length,
      presenter: importWrites[0] && importWrites[0].presenter }));
  await closeResult();

  /* Replay: the ticket was spent by the accept above. */
  await submitCode(C1);
  await answerConsent(true);
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", 'replay result', 8000);
  const replay = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return { heading: (d.querySelector('.vs-import__title') || {}).textContent || '', body: d.textContent };`);
  say('I15 replaying the spent ticket is refused in the same uniform sentence as any bad code',
    /did not work/.test(replay.heading) && !/expired|spent|used|unknown/i.test(replay.heading) &&
    (await ofKind('import')).length === 1,
    JSON.stringify({ heading: replay.heading, imports: (await ofKind('import')).length }));
  await closeResult();

  /* A valid-shaped code that was never issued takes the same branch. Time-based
     expiry is not simulated here; the mock treats spent, unknown and expired as one
     answer, which is also the Worker contract. */
  const unknown = randomBytes(16).toString('hex');
  await submitCode(unknown);
  await answerConsent(true);
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", 'unknown result', 8000);
  const unknownRes = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return (d.querySelector('.vs-import__title') || {}).textContent || '';`);
  say('I16 an unused-looking 32-hex code that was never issued gets the identical refusal',
    /did not work/.test(unknownRes) && (await ofKind('import')).length === 1,
    unknownRes);
  await closeResult();

  /* ================= E. input validation ================= */

  const beforeBad = (await writes()).length;
  const requestsBeforeBad = hits(/\/signals\/visitor\/(export|import)/).length;
  await openPanel();
  await clickSel('.vid-act--connect');
  await ctx.waitFor("!!document.querySelector('dialog.vid-connect[open]')", 'connect dialog', 5000);
  const rects = await evl(`
    var d = document.querySelector('dialog.vid-connect');
    var r = d.getBoundingClientRect(), i = document.getElementById('vid-connect-input');
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, inputValue: i.value,
             focusInput: document.activeElement === i };`);
  say('I17 the connect surface opens centred, with the cursor already in the paste field',
    rects.l >= 0 && rects.t >= 0 && rects.r <= 1440 && rects.b <= 900 && rects.focusInput,
    JSON.stringify(rects));

  await evl(`var i=document.getElementById('vid-connect-input');
    i.value='this is not a code'; return true;`);
  await clickSel('dialog.vid-connect .vid-connect__button--primary');
  await ctx.sleep(150);
  const bad = await evl(`
    return { error: (document.querySelector('.vid-connect__error') || {}).textContent || '',
             open: !!document.querySelector('dialog.vid-connect[open]'),
             input: document.getElementById('vid-connect-input').value };`);
  say('I18 text that is not a ticket is refused in the dialog, the field is cleared, and nothing is sent or navigated',
    /not a Void transfer code/.test(bad.error) && bad.open && bad.input === '' &&
    (await writes()).length === beforeBad &&
    hits(/\/signals\/visitor\/(export|import)/).length === requestsBeforeBad,
    JSON.stringify(bad));

  await evl(`var i=document.getElementById('vid-connect-input');
    i.value='https://example.com/somewhere?next=1'; return true;`);
  await clickSel('dialog.vid-connect .vid-connect__button--primary');
  await ctx.sleep(150);
  const urlBad = await evl(`
    return { error: (document.querySelector('.vid-connect__error') || {}).textContent || '',
             href: String(location.href), imports: !!document.querySelector('dialog.vs-import') };`);
  say('I19 a pasted URL without a ticket is never followed: no navigation, no request',
    /not a Void transfer code/.test(urlBad.error) && urlBad.href === PAGE &&
    (await writes()).length === beforeBad && !urlBad.imports,
    JSON.stringify({ error: urlBad.error, href: urlBad.href }));
  await clickText('dialog.vid-connect .vid-connect__button', 'Cancel');
  await ctx.waitFor("!document.querySelector('dialog.vid-connect[open]')", 'connect dialog closed', 5000);

  const leak = await evl(`
    var token = localStorage.getItem('${TOKEN_KEY}') || '';
    var nodes = [document.getElementById('void-identity-entry'),
      document.getElementById('void-identity-panel'), document.querySelector('dialog.vid-connect')];
    var text = nodes.map(function (n) { return n ? n.outerHTML + ' ' + n.textContent : ''; }).join(' ');
    return { token: token.length, printed: token.length > 0 && text.indexOf(token) >= 0,
             hex64: /[0-9a-f]{64}/i.test(text), shown: text.length };`);
  say('I20 the permanent token never appears in the entry, the panel or the connect surface',
    leak.token === 64 && !leak.printed && !leak.hex64,
    JSON.stringify({ tokenLen: leak.token, printed: leak.printed, hex64: leak.hex64 }));

  /* ================= F. carrying a dismissal to a second device ================= */

  await closePanel();
  const starId = await evl(`
    var b = document.querySelector('#void-signals-layer .vs-sig');
    if (!b) return null;
    var r = b.getBoundingClientRect();
    return { id: b.getAttribute('data-signal-id'), x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  await ctx.mouseClick(starId.x, starId.y);
  await ctx.waitFor("!!document.querySelector('dialog.vs-reveal')", 'star opens its message', 8000);
  await ctx.sleep(200);
  if (await evl(`return !!document.querySelector('dialog.vs-reveal .vs-reveal__close');`)) {
    await clickSel('dialog.vs-reveal .vs-reveal__close');
  }
  const dismissed = (await ofKind('dismiss'));
  say('I21 the star was really dismissed under this identity before anything is carried',
    dismissed.length === 1 && dismissed[0].id === starId.id,
    JSON.stringify({ dismissals: dismissed.length, id: starId.id.slice(0, 6) }));

  await openPanel();
  await clickSel('.vid-act--show');
  await ctx.waitFor("!!document.querySelector('dialog.vs-transfer[open]')", 'second transfer', 8000);
  const C2 = await evl(`
    var shown = (document.querySelector('dialog.vs-transfer .vs-transfer__code') || {}).textContent || '';
    return (shown.match(/#visitor=([0-9a-f]{32})$/) || [])[1] || '';`);
  await closeTransfer();
  const before = await sky();
  say('I22 a second code was minted for the same identity', /^[0-9a-f]{32}$/.test(C2) && C2 !== C1,
    C2.slice(0, 6) + '…');

  /* The second device is this browser with no record: its boot mints its own. */
  await evl(`localStorage.removeItem('${TOKEN_KEY}'); sessionStorage.clear(); return true;`);
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'second device boot', 15000);
  await ctx.waitFor("!!document.getElementById('void-identity-entry')", 'second device entry', 15000);
  await ctx.sleep(2600);
  const second = await sky();
  say('I23 the second device starts with its own fresh identity and all three stars',
    second.state === 'minted' && second.token !== before.token && second.dismissed === 0 &&
    second.stars.split(',').length === 3 && (await ofKind('issue')).length === 2,
    JSON.stringify({ state: second.state, issues: (await ofKind('issue')).length, stars: second.stars }));

  await submitCode(C2);
  await answerConsent(true);
  await ctx.waitFor("!!document.querySelector('dialog.vs-import--result')", 'link result', 8000);
  const linked = await evl(`
    var d = document.querySelector('dialog.vs-import--result');
    return { heading: (d.querySelector('.vs-import__title') || {}).textContent || '',
             body: d.textContent };`);
  say('I24 accepting on a second device that already had a record says "Linked" and names the carried message',
    /Linked/.test(linked.heading) && /One message you had already closed stays closed here too/.test(linked.body),
    JSON.stringify({ heading: linked.heading }));
  await closeResult();
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 2", 'carried sky', 8000);
  const carried = await sky();
  const imports = await ofKind('import');
  say('I25 the carried identity is the same record, the device keeps its own token, and the closed star stays closed',
    imports.length === 2 && imports[1].presenter === true &&
    imports[1].identity_id === dismissed[0].identity_id &&
    carried.token === second.token && carried.held === true &&
    carried.stars.split(',').length === 2 && carried.id === dismissed[0].identity_id,
    JSON.stringify({ imports: imports.length, sameIdentity: imports[1].identity_id === dismissed[0].identity_id,
      tokenKept: carried.token === second.token, stars: carried.stars }));

  /* ================= G. limits on the entry's own surface ================= */

  for (let i = 0; i < 3; i++) {
    await openPanel();
    await clickSel('.vid-act--show');
    await ctx.waitFor("!!document.querySelector('dialog.vs-transfer[open]')", 'limit export ' + i, 8000);
    await closeTransfer();
  }
  await openPanel();
  await clickSel('.vid-act--show');
  await ctx.sleep(400);
  const limited = await evl(`
    var s = document.querySelector('.vid-status');
    return { text: s ? s.textContent : '', dialog: !!document.querySelector('dialog.vs-transfer'),
             disabled: document.querySelector('.vid-act--show').disabled };`);
  say('I26 the fourth live code is refused on the panel itself, without opening an empty surface',
    /Several codes were made recently/.test(limited.text) && !limited.dialog && !limited.disabled &&
    (await ofKind('export')).length === 5,
    JSON.stringify({ status: limited.text, exports: (await ofKind('export')).length }));
  await closePanel();

  /* ================= H. small screens and motion ================= */

  await ctx.setViewport(390, 844);
  await ctx.sleep(300);
  const m390 = await evl(`
    var chip = document.getElementById('void-identity-entry');
    var fs = document.querySelector('.vm-fs');
    var c = chip.getBoundingClientRect(), f = fs.getBoundingClientRect();
    var hit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
    var links = [].slice.call(document.querySelectorAll('#void-topnav .void-topnav__link')).map(function (n) { return n.getBoundingClientRect(); });
    return { w: c.width, h: c.height, right: c.right, top: c.top, fsRight: f.right, fsBottom: f.bottom,
             hit: hit === chip || chip.contains(hit),
             rail: links.filter(function (r) { return Math.max(0, Math.min(r.right, c.right) - Math.max(r.left, c.left)) *
               Math.max(0, Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top)) > 0; }).length };`);
  await openPanel();
  const p390 = await evl(`
    var p = document.getElementById('void-identity-panel').getBoundingClientRect();
    return { l: p.left, t: p.top, r: p.right, b: p.bottom, w: p.width, vw: innerWidth, vh: innerHeight };`);
  await closePanel();
  say('I27 at 390×844 the chip keeps the fullscreen column (44px, right aligned, 8px under) and the panel fits',
    m390.w === 44 && m390.h === 44 && Math.abs(m390.right - m390.fsRight) < 0.6 &&
    Math.abs((m390.top - m390.fsBottom) - 8) < 0.6 && m390.hit && m390.rail === 0 &&
    p390.l >= 0 && p390.r <= p390.vw && p390.b <= p390.vh,
    JSON.stringify({ chip: m390, panel: p390 }));

  await ctx.setViewport(320, 568);
  await ctx.sleep(300);
  const m320 = await evl(`
    var chip = document.getElementById('void-identity-entry');
    var c = chip.getBoundingClientRect();
    var hit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
    return { right: c.right, top: c.top, w: c.width, hit: hit === chip || chip.contains(hit), vw: innerWidth };`);
  await openPanel();
  const p320 = await evl(`
    var p = document.getElementById('void-identity-panel').getBoundingClientRect();
    return { l: p.left, r: p.right, b: p.bottom, w: p.width, vw: innerWidth, vh: innerHeight };`);
  await clickSel('.vid-act--connect');
  await ctx.waitFor("!!document.querySelector('dialog.vid-connect[open]')", 'narrow connect dialog', 5000);
  const d320 = await evl(`
    var d = document.querySelector('dialog.vid-connect').getBoundingClientRect();
    var i = document.getElementById('vid-connect-input');
    var r = i.getBoundingClientRect();
    return { l: d.left, r: d.right, b: d.bottom, vw: innerWidth, vh: innerHeight,
             inputW: r.width, focused: document.activeElement === i };`);
  await clickText('dialog.vid-connect .vid-connect__button', 'Cancel');
  await ctx.waitFor("!document.querySelector('dialog.vid-connect[open]')", 'narrow dialog closed', 5000);
  await closePanel();
  say('I28 at 320×568 the chip stays on screen and the panel plus paste surface fit without horizontal overflow',
    Math.abs(m320.right - 306) < 0.6 && m320.top === 66 && m320.hit &&
    p320.l >= 8 && p320.r <= 320 && p320.b <= 568 && d320.l >= 0 && d320.r <= 320 &&
    d320.b <= 568 && d320.inputW > 200 && d320.focused,
    JSON.stringify({ chip: m320, panel: p320, dialog: d320 }));

  await ctx.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await openPanel();
  const still = await evl(`
    var p = document.getElementById('void-identity-panel');
    var c = document.getElementById('void-identity-entry');
    return { panel: getComputedStyle(p).transitionDuration, chip: getComputedStyle(c).transitionDuration };`);
  await closePanel();
  await ctx.send('Emulation.setEmulatedMedia', { features: [] });
  say('I29 reduced motion removes the panel and chip transitions',
    parseFloat(still.panel) <= 0.0001 && parseFloat(still.chip) <= 0.0001, JSON.stringify(still));

  /* Music mode fades .vm-corner; the entry in that same column follows it. */
  const quietNow = await evl(`
    var root = document.getElementById('void-music-root');
    var chip = document.getElementById('void-identity-entry');
    root.classList.add('is-quiet');
    var cs = getComputedStyle(chip);
    var r = chip.getBoundingClientRect();
    var hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { pe: cs.pointerEvents, hitChip: hit === chip || chip.contains(hit) };`);
  await ctx.sleep(700);
  const quietFaded = await evl(`
    var root = document.getElementById('void-music-root');
    var chip = document.getElementById('void-identity-entry');
    var out = { opacity: getComputedStyle(chip).opacity };
    root.classList.remove('is-quiet');
    return out;`);
  say('I30 while Music is playing the entry leaves the picture and the hit test, like the rest of its column',
    quietNow.pe === 'none' && !quietNow.hitChip && quietFaded.opacity === '0',
    JSON.stringify({ now: quietNow, faded: quietFaded }));

  /* The artwork preview hides the corner, fullscreen included; the entry beside
     it must not be the one control left over the cover. The fade is .5s, so the
     hit test is read at once and the settled state after the transition. */
  const artLive = await evl(`
    var root = document.getElementById('void-music-root');
    var chip = document.getElementById('void-identity-entry');
    root.classList.add('is-art-live');
    var cs = getComputedStyle(chip);
    var r = chip.getBoundingClientRect();
    var hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { pe: cs.pointerEvents, hitChip: hit === chip || chip.contains(hit) };`);
  await ctx.sleep(700);
  artLive.opacity = await evl(`return getComputedStyle(document.getElementById('void-identity-entry')).opacity;`);
  await evl(`document.getElementById('void-music-root').classList.remove('is-art-live'); return true;`);
  await ctx.sleep(700);
  const artBack = await evl(`
    var cs = getComputedStyle(document.getElementById('void-identity-entry'));
    return { pe: cs.pointerEvents, opacity: cs.opacity };`);
  say('I30b the artwork preview hides the entry with its column and restores it afterwards',
    artLive.pe === 'none' && artLive.opacity === '0' && !artLive.hitChip &&
    artBack.pe === 'auto' && artBack.opacity === '1',
    JSON.stringify({ art: artLive, back: artBack }));

  /* ================= I. accounting ================= */

  say('I31 the page never reached an admin route and never printed the token in the address',
    hits(/\/admin\//).length === 0 && (await evl('return String(location.href)')) === PAGE,
    'admin=' + hits(/\/admin\//).length + ' href=' + (await evl('return String(location.href)')));
  say('I32 no exceptions and no console errors across the whole run',
    ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    'exceptions=' + JSON.stringify(ctx.exceptions.slice(0, 2)) +
    ' console=' + JSON.stringify(ctx.consoleErrors.slice(0, 2)));

  const finalWrites = await writes();
  say('I33 the journal is exactly five exports, two imports, one dismissal and two issues',
    finalWrites.filter((w) => w.kind === 'export').length === 5 &&
    finalWrites.filter((w) => w.kind === 'import').length === 2 &&
    finalWrites.filter((w) => w.kind === 'dismiss').length === 1 &&
    finalWrites.filter((w) => w.kind === 'issue').length === 2,
    JSON.stringify(finalWrites.reduce((a, w) => { a[w.kind] = (a[w.kind] || 0) + 1; return a; }, {})));
}