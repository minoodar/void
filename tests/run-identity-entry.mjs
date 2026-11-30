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
import { inflateSync } from 'node:zlib';

const MOCK = 'http://127.0.0.1:8787';
const PAGE = MOCK + '/index.html?local-api=1';
const TOKEN_KEY = 'voidSignals.visitor.v1';

/* A PNG decoder this small exists only because Chrome writes the screenshot:
   non-interlaced 8-bit RGB/RGBA is all it emits here, and the checks want the
   painted crescent itself, not a second reading of the CSS. */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png');
  let pos = 8, width = 0, height = 0, depth = 0, color = 0, interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      depth = data[8]; color = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const ch = color === 6 ? 4 : color === 2 ? 3 : 0;
  if (depth !== 8 || interlace !== 0 || !ch) throw new Error('png: unsupported ' + depth + '/' + color + '/' + interlace);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const out = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, qa = Math.abs(p - a), qb = Math.abs(p - b), qc = Math.abs(p - c);
        v += (qa <= qb && qa <= qc) ? a : (qb <= qc ? b : c);
      }
      cur[x] = v & 255;
    }
    prev = cur;
  }
  return { width, height, ch, data: out };
}

let evl;

async function mock(path, body) {
  const init = body ? { method: 'POST', body: JSON.stringify(body) } : {};
  const r = await fetch(MOCK + path, init);
  return r.json();
}

export default async function (ctx) {
  evl = async (expr) => {
    try {
      return await ctx.evaljs('(function(){' + expr + '})()');
    } catch (e) {
      e.message += ' <<in eval>> ' + expr.replace(/\s+/g, ' ').slice(0, 90);
      throw e;
    }
  };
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
    /void-identity\.css\?v=20261130c/.test(pageHtml) &&
    /<script src="void-identity\.js\?v=20261130c" defer><\/script>/.test(pageHtml) &&
    /void-signals-public\.js\?v=20261129d/.test(pageHtml) &&
    pageHtml.indexOf('void-identity.js?v=20261130c') > pageHtml.indexOf('void-signals-public.js?v=20261129d'),
    JSON.stringify({ css: /void-identity\.css\?v=20261130c/.test(pageHtml),
      js: /void-identity\.js\?v=20261130c/.test(pageHtml),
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
  /* Every rule that names the coin or its slot, comment-free. A closed panel and
     an unopened dialog may use display:none — the control may not. */
  const coinRules = bare(identityCss).split('}')
    .filter((b) => /#void-identity-(entry|stack)/.test(b.split('{')[0]));
  const coinHidden = coinRules.filter((b) => /display: *none|visibility: *hidden/.test(b));
  say('S6b rest is a drawn crescent with no disc behind it, the compass fades in on reveal, and the control is never display:none',
    /#void-identity-stack \{[^}]*overflow: hidden;/.test(identityCss) &&
    /\.vid-crescent \{[\s\S]{0,400}?opacity: 0;/.test(identityCss) &&
    /\.vid-stack\.is-rest \.vid-crescent,[\s\S]{0,160}?opacity: \.8;/.test(identityCss) &&
    /\.vid-stack\.is-peeled #void-identity-entry \.vid-glyph,[\s\S]{0,90}?opacity: 1;/.test(identityCss) &&
    /#void-identity-entry::before \{[\s\S]{0,900}?opacity: 0;/.test(identityCss) &&
    !/translate3d\(-7px, -30px, 0\)/.test(identityCss) &&
    coinRules.length > 0 && coinHidden.length === 0 &&
    !/display: *none|visibility: *hidden|style\.display/.test(identityJs) &&
    /* the decorative emblem is hidden from assistive tech; the control itself
       never is — no aria-hidden is ever written on the coin or its slot */
    !/aria-hidden/.test(identityJs.replace(/svg\.setAttribute\('aria-hidden', 'true'\)/g, '')),
    JSON.stringify({ coinRules: coinRules.length,
      hidden: coinHidden.map((b) => b.split('{')[0].replace(/\s+/g, ' ').trim()).join('|') }));
  say('S6e the machine has exactly four states, and interacting exists only while a press on the disc is alive',
    /'is-rest', 'is-interacting', 'is-peeled', 'is-panel-open'/.test(identityJs) &&
    /if \(state === 'rest'\) setState\('interacting'\);/.test(identityJs) &&
    /if \(state === 'interacting'\) setState\('rest'\);/.test(identityJs) &&
    /ev\.type === 'pointercancel' \|\| ev\.type === 'lostpointercapture'/.test(identityJs) &&
    !/'is-peeling'/.test(identityJs), '');
  say('S6c the peel is bounded: one threshold, one swallow window, no wheel or global scroll blocking',
    /var PEEL_SLOPE = 22;/.test(identityJs) &&
    /dy >= PEEL_SLOPE && dy > Math\.abs\(dx\)/.test(identityJs) &&
    /var CLICK_SWALLOW_MS = 700;/.test(identityJs) &&
    !/addEventListener\('wheel'/.test(identityJs) &&
    !/addEventListener\('mousewheel'/.test(identityJs) &&
    !/scrollingElement\.style|overflow: hidden;[\s\S]{0,40}document\.body|document\.body\.style/.test(identityJs) &&
    !/setInterval/.test(identityJs),
    '');
  say('S6d one physical input moves one rung: the press is stamped, a focus or second click from the same press cannot add another, and a trailing synthetic mouse press is folded back into the touch',
    /if \(pressUsed\) return;/.test(identityJs) &&
    /pressUsed = true;\s*setState\('peeled'\);/.test(identityJs) &&
    /ev && ev\.detail === 0/.test(identityJs) &&
    /pressUsed = false;[\s\S]{0,240}?pressState =/.test(identityJs) &&
    /pointerType === 'touch'/.test(identityJs) &&
    /Date\.now\(\) - lastTouchAt >= CLICK_SWALLOW_MS/.test(identityJs),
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
  /* The coin is a two-rung control: a press decides what the following click
     means, so tests that want the panel must reveal it first, exactly as a
     visitor does — never by writing to its state. */
  const coinState = () => evl(`
    var c = document.getElementById('void-identity-entry');
    return c ? c.getAttribute('data-state') : null;`);
  const stackBox = () => evl(`
    var s = document.getElementById('void-identity-stack');
    if (!s) return null;
    var r = s.getBoundingClientRect();
    return { x: r.left + r.width / 2, l: r.left, t: r.top, r: r.right, b: r.bottom,
             w: r.width, h: r.height };`);
  const bandPoint = async () => { const s = await stackBox(); return { x: s.x, y: s.t + 7 }; };
  const coinPoint = async () => { const s = await stackBox(); return { x: s.x, y: s.t + 22 }; };
  /* An outside tap that belongs to nothing: the open sky, and far from any star,
     so dismissing the coin cannot itself dismiss a signal. */
  const awayPoint = () => evl(`
    var stars = [].slice.call(document.querySelectorAll('.vs-sig, #void-identity-entry, .vm-fs, .vm-corner, .vid-panel'));
    var boxes = stars.map(function (n) { var r = n.getBoundingClientRect(); return { l: r.left - 44, t: r.top - 44, r: r.right + 44, b: r.bottom + 44 }; });
    for (var fy = 0.55; fy <= 0.9; fy += 0.05) {
      for (var fx = 0.15; fx <= 0.85; fx += 0.05) {
        var x = Math.round(innerWidth * fx), y = Math.round(innerHeight * fy);
        var el = document.elementFromPoint(x, y);
        if (!el) continue;
        if (!(el.id === 'void-god-galaxy' || el.tagName === 'BODY' || el.tagName === 'CANVAS')) continue;
        var clear = boxes.every(function (b) { return x < b.l || x > b.r || y < b.t || y > b.b; });
        if (clear) return { x: x, y: y };
      }
    }
    return { x: Math.round(innerWidth / 2), y: Math.round(innerHeight * 0.92) };`);
  const tap = async (pt) => {
    /* Park the pointer first and let one frame pass: a press delivered in the
       same frame as the move that precedes it can be dropped by the engine. */
    await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, buttons: 0 });
    await ctx.sleep(90);
    await ctx.mouseClick(pt.x, pt.y);
    await ctx.sleep(280);
  };
  const revealCoin = async () => {
    await ensureMusic();
    for (var i = 0; i < 3; i++) {
      if ((await coinState()) !== 'rest') return finishReveal();
      await tap(await bandPoint());
      /* A press can be spent revealing the coin through focus instead of
         through its click — one rung either way — so let the state settle before
         deciding whether this tap worked. */
      await flush();
      if ((await coinState()) !== 'rest') return finishReveal();
      await tap(await coinPoint());   /* the crescent itself, if the band did not answer */
      await flush();
    }
    /* Not a bare timeout: what the page actually holds says whether the host is
       hiding the coin, the tap missed, or the state machine really is stuck. */
    const why = await evl(`
      var s = document.getElementById('void-identity-stack');
      var c = document.getElementById('void-identity-entry');
      var r = c ? c.getBoundingClientRect() : null;
      var cs = c ? getComputedStyle(c) : null;
      return { state: c && c.getAttribute('data-state'), music: globalThis.__musicOpen(),
               parent: s && s.parentNode && (s.parentNode.id || s.parentNode.tagName),
               vis: cs && cs.visibility, op: cs && cs.opacity, pe: cs && cs.pointerEvents,
               box: r && [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
               vport: [innerWidth, innerHeight],
               mlog: (window.__musicLog || []).slice(-3).join('|') };`);
    console.log('REVEAL-FAILED ' + JSON.stringify(why));
    return false;
  };
  const finishReveal = async () => {
    await ctx.sleep(240); /* the .18s slide settles before anything is measured */
    return true;
  };
  const tuckCoin = async () => {
    await ensureMusic();
    for (var i = 0; i < 3; i++) {
      if ((await coinState()) === 'rest') return true;
      await tap(await awayPoint());
      await ctx.sleep(200);
    }
    const still = await coinState();
    if (still !== 'rest') console.log('TUCK-FAILED state=' + still + ' music=' + JSON.stringify(await musicLog()));
    await ctx.sleep(240);
    return still === 'rest';
  };
  /* Real pointer drags: the harness has no drag primitive, so the input pipeline
     itself is driven. These are CDP-synthesised gestures, not a human finger. */
  const drag = async (x0, y0, dx, dy, steps) => {
    await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y: y0, buttons: 0 });
    await ctx.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + (dx * i) / steps, y: y0 + (dy * i) / steps, buttons: 1 });
      await ctx.sleep(30);
    }
    await ctx.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x0 + dx, y: y0 + dy, button: 'left', buttons: 0, clickCount: 1 });
    await ctx.sleep(260);
  };
  const touchDrag = async (x0, y0, dy, steps) => {
    const pt = (type, x, y) => ctx.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }]
    });
    await pt('touchStart', x0, y0);
    for (let i = 1; i <= steps; i++) { await pt('touchMove', x0, y0 + (dy * i) / steps); await ctx.sleep(35); }
    await pt('touchEnd', 0, 0);
    await ctx.sleep(300);
  };
  /* A button is activated by Enter on keydown and by Space on the keypress that
     the platform synthesises from a character event. ctx.key() sends neither the
     text nor the char event, so the activation keys are dispatched the way a
     real keyboard (or a remote's D-Pad centre) does: keydown with its text, a
     char for the printable key, then keyup. Space's own key name is the
     character ' ', not 'Space'. */
  const pressKey = async (k) => {
    const map = {
      Enter: { code: 'Enter', vk: 13, key: 'Enter', text: '\r' },
      Space: { code: 'Space', vk: 32, key: ' ', text: ' ' },
      Escape: { code: 'Escape', vk: 27, key: 'Escape', text: '' },
      ArrowDown: { code: 'ArrowDown', vk: 40, key: 'ArrowDown', text: '' },
      ArrowUp: { code: 'ArrowUp', vk: 38, key: 'ArrowUp', text: '' },
      ArrowRight: { code: 'ArrowRight', vk: 39, key: 'ArrowRight', text: '' },
      Tab: { code: 'Tab', vk: 9, key: 'Tab', text: '\t' }
    }[k];
    const base = { key: map.key, code: map.code, windowsVirtualKeyCode: map.vk, nativeVirtualKeyCode: map.vk };
    await ctx.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown', text: map.text }, base));
    if (map.text === ' ') {
      await ctx.send('Input.dispatchKeyEvent', Object.assign({ type: 'char', text: ' ' }, base));
    }
    await ctx.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
    await ctx.sleep(220);
  };
  /* One harmless input event in the far left gutter: it lets Blink run the focus
     task a programmatic focus() left pending, the way any real interaction would.
     Nothing is clicked, so no state of the entry can change from it. */
  const flush = async () => {
    await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 3, y: 300, buttons: 0 });
    const f13 = { key: 'F13', code: 'F13', windowsVirtualKeyCode: 124, nativeVirtualKeyCode: 124 };
    await ctx.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, f13));
    await ctx.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, f13));
    await ctx.sleep(240); /* also lets the .18s slide settle before anything is measured */
  };
  /* The state the visitor sees, with the geometry that goes with it. */
  const coin = () => evl(`
    var s = document.getElementById('void-identity-stack');
    var c = document.getElementById('void-identity-entry');
    var p = document.getElementById('void-identity-panel');
    var fs = document.querySelector('.vm-fs');
    var b = function (n) { var r = n.getBoundingClientRect(); return { t: Math.round(r.top), b: Math.round(r.bottom), l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) }; };
    var sb = b(s), cb = b(c), fb = b(fs);
    var mid = document.elementFromPoint(sb.l + sb.w / 2, sb.t + sb.h / 2);
    var band = document.elementFromPoint(sb.l + sb.w / 2, sb.t + 7);
    var m = c.querySelector('.vid-crescent');
    var mr = m ? m.getBoundingClientRect() : null;
    var g = c.querySelector('.vid-glyph');
    var mo = globalThis.__musicOpen ? globalThis.__musicOpen() : null;
    return { state: c.getAttribute('data-state'), cls: s.className, panel: !p.hidden,
             chip: cb, stack: sb, fs: fb, gap: cb.t - fb.b,
             moon: mr ? { l: Math.round(mr.left), t: Math.round(mr.top), r: Math.round(mr.right), b: Math.round(mr.bottom), w: Math.round(mr.width), h: Math.round(mr.height),
                           opacity: getComputedStyle(m).opacity, glyphOpacity: getComputedStyle(g).opacity,
                           disc: getComputedStyle(c, '::before').opacity } : null,
             hitCentre: mid === c || c.contains(mid), hitBand: band === c || c.contains(band),
             fsClicks: Number(globalThis.__fsClicks || 0), music: mo };`);
  /* The entry is homed inside the Music root, exactly as the shipped control
     was: when the player is closed its host is hidden, so no keyboard route can
     reach the coin. Tests that drive the coin re-open the player the way a
     visitor does, through the reopen button, and never by un-hiding anything. */
  const musicOpen = () => evl(`return globalThis.__musicOpen();`);
  const ensureMusic = async () => {
    if (await musicOpen()) return true;
    /* The shell only offers the reopen affordance once it has finished leaving,
       and re-entering takes its own fade. Both are waited for by polling, so a
       host that will not come back is a reported condition and not an abort. */
    var shown = false;
    for (var i = 0; i < 20 && !shown; i++) {
      shown = await evl(`var b = document.getElementById('void-reopen'); return !!b && !b.hidden;`);
      if (!shown) await ctx.sleep(200);
    }
    if (!shown) {
      console.log('ENSURE-MUSIC-FAILED no reopen affordance: ' + JSON.stringify(await evl(`
        var b = document.getElementById('void-reopen'), r = document.getElementById('void-music-root');
        return { reopen: b ? { hidden: b.hidden, box: b.getBoundingClientRect().width } : null,
                 root: r ? { hidden: r.hidden, cls: String(r.className) } : null,
                 body: String(document.body.className) }`)));
      return false;
    }
    await clickSel('#void-reopen');
    for (var j = 0; j < 25 && !(await musicOpen()); j++) await ctx.sleep(200);
    if (!(await musicOpen())) {
      console.log('ENSURE-MUSIC-FAILED reopen click did not show the root: ' + JSON.stringify(await evl(`
        var r = document.getElementById('void-music-root');
        return { hidden: r.hidden, cls: String(r.className), disp: getComputedStyle(r).display,
                 body: String(document.body.className) }`)));
      return false;
    }
    await ctx.sleep(900); /* the .6s fade and the dock layout settle before anything is measured */
    return true;
  };
  const closePanel = async () => {
    const open = await evl(`var p=document.getElementById('void-identity-panel'); return !!p && !p.hidden;`);
    if (open) await clickSel('.vid-panel__close');
    await ctx.sleep(80);
  };
  const openPanel = async () => {
    const open = await evl(`var p=document.getElementById('void-identity-panel'); return !!p && !p.hidden;`);
    if (!open) {
      await revealCoin();
      await tap(await coinPoint());
      await flush();
    }
    const shown = await evl(`
      var p = document.getElementById('void-identity-panel');
      return !!p && !p.hidden && p.classList.contains('is-open');`);
    if (!shown) {
      await ctx.sleep(1200);   /* one more settle before deciding */
      console.log('PANEL-OPEN-FAILED state=' + await coinState() + ' music=' + JSON.stringify(await musicLog()));
    }
    return shown;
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
  await ctx.waitFor("document.getElementById('void-identity-stack').parentNode.id === 'void-music-root'",
    'identity coin inside the galaxy root', 15000);
  await ctx.sleep(2600); /* the shell's own Music boot focus runs once, late */
  /* A headless page is an unfocused document, so :focus never matches and Blink
     leaves the focus event to a task that nothing runs until the next input.
     That is an artefact of the harness, not of the entry: focus emulation makes
     the document behave like a real, focused one. */
  await ctx.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await flush();

  /* Instrumentation the checks read: what reaches the fullscreen button, so "the
     peel never toggled fullscreen" is a measurement and not an inference, and
     whether the coin's host is really showing. A navigation wipes both, so this
     is re-installed on every fresh document. */
  const installProbes = async () => {
    await evl(`
      window.__fsClicks = 0;
      document.querySelector('.vm-fs').addEventListener('click', function () { window.__fsClicks++; }, false);
      window.__musicOpen = function () {
        var r = document.getElementById('void-music-root');
        if (!r || r.hidden || !r.classList.contains('is-on')) return false;
        if (!document.body.classList.contains('void-music-on')) return false;
        /* Leaving keeps the root painted for .65s before it hides, so a control
           inside it is on its way out: the tests treat that as closed. */
        if (document.body.classList.contains('void-music-leaving')) return false;
        return getComputedStyle(r).display !== 'none';
      };
      window.__musicLog = ['open=' + globalThis.__musicOpen() + '@boot'];
      new MutationObserver(function () {
        var v = globalThis.__musicOpen();
        var last = window.__musicLog[window.__musicLog.length - 1];
        if (last.indexOf('open=' + v) === 0) return;
        window.__musicLog.push('open=' + v + '@' + Date.now());
      }).observe(document.getElementById('void-music-root'),
        { attributes: true, attributeFilter: ['hidden', 'class'] });
      return true;`);
  };
  await installProbes();
  const musicLog = () => evl(`return (window.__musicLog || []).slice(-4).join('|');`);

  /* ---- A2. rest: tucked behind the disc, still a control ---- */

  const rest = await coin();
  const restA11y = await evl(`
    var c = document.getElementById('void-identity-entry');
    var s = document.getElementById('void-identity-stack');
    var cs = getComputedStyle(c), ss = getComputedStyle(s);
    var under = document.elementFromPoint(s.getBoundingClientRect().left + 22, s.getBoundingClientRect().top + 34);
    var above = document.elementFromPoint(s.getBoundingClientRect().left + 22, s.getBoundingClientRect().top - 4);
    var band = document.elementFromPoint(s.getBoundingClientRect().left + 22, s.getBoundingClientRect().top + 7);
    var g = c.querySelector('.vid-glyph');
    var tags = [].map.call(g.children, function (n) { return n.tagName; });
    return { visibility: cs.visibility, display: cs.display, opacity: cs.opacity,
             ariaHidden: c.getAttribute('aria-hidden'), stackHidden: s.hasAttribute('aria-hidden'),
             tabIndex: c.tabIndex, offsetParent: !!c.offsetParent, pe: cs.pointerEvents,
             clip: ss.overflow, tf: cs.transform,
             bandIsCoin: band === c || c.contains(band), underIsCoin: under === c || c.contains(under),
             aboveIsCoin: above === c || c.contains(above),
             under: under ? (under.id || String(under.className).slice(0, 24)) : null,
             glyph: { tags: tags.join(','), rings: g.querySelectorAll('circle').length,
                      ticks: g.querySelectorAll('line').length, vb: g.getAttribute('viewBox'),
                      text: g.textContent, ariaHidden: g.getAttribute('aria-hidden'),
                      paths: g.querySelectorAll('path,polygon,rect').length,
                      label: (c.getAttribute('aria-label') || '') + '|' + (c.getAttribute('title') || '') } };`);
  const writesAtRest = await writes();
  say('I34 at rest the slot is the control and the only visible mark is the drawn moon: no disc, no rim, nothing translated',
    rest.state === 'rest' && rest.stack.t === 66 && rest.stack.w === 44 &&
    rest.chip.w === 44 && rest.chip.h === 44 && rest.chip.t === rest.fs.b + 8 &&
    rest.moon && rest.moon.w === 30 && rest.moon.h === 13 &&
    Math.abs((rest.moon.l + rest.moon.w / 2) - (rest.chip.l + rest.chip.w / 2)) <= 1 &&
    Math.abs((rest.moon.t + rest.moon.h / 2) - (rest.chip.t + rest.chip.h / 2)) <= 2 &&
    rest.moon.opacity === '0.8' && rest.moon.glyphOpacity === '0' && rest.moon.disc === '0' &&
    restA11y.tf === 'none',
    JSON.stringify({ chip: rest.chip, stack: rest.stack, fs: rest.fs, moon: rest.moon, tf: restA11y.tf }));
  say('I35 the whole 44×44 slot answers a tap while the moon keeps its compact box, and the strip above the slot stays inert',
    rest.hitBand === true && rest.hitCentre === true && restA11y.bandIsCoin &&
    restA11y.underIsCoin && !restA11y.aboveIsCoin,
    JSON.stringify({ hitBand: rest.hitBand, hitCentre: rest.hitCentre,
      under: restA11y.under, underIsCoin: restA11y.underIsCoin, aboveIsCoin: restA11y.aboveIsCoin }));

  /* The moon is also read off the painted pixels: one continuous warm band for
     the belly, nothing warm at the slot's top or foot, tips that thin out and
     sit higher than the belly, and a dim peak. Warmth is the champagne fill; a
     rim, a disc edge or a clipped circle would add warm pixels elsewhere. */
  const crescentPixels = await (async () => {
    const rect = await evl(`
      var s = document.getElementById('void-identity-stack').getBoundingClientRect();
      var c = document.getElementById('void-identity-entry').getBoundingClientRect();
      return { l: s.left, t: s.top, w: s.width, h: s.height, iw: window.innerWidth,
               cx: c.left + c.width / 2 };`);
    const cap = await ctx.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const png = decodePng(Buffer.from(cap.data, 'base64'));
    const scale = png.width / rect.iw;
    const warm = (x, y) => {
      const i = (y * png.width + x) * png.ch;
      return png.data[i] - png.data[i + 2] >= 8;
    };
    const x0 = Math.round(rect.l * scale), x1 = Math.round((rect.l + rect.w) * scale);
    const y0 = Math.round(rect.t * scale), y1 = Math.round((rect.t + rect.h) * scale);
    const row = (cssY) => {
      const y = Math.round((rect.t + cssY) * scale);
      let first = -1, last = -1, peak = 0, lum = 0, n = 0, runs = 0, was = false;
      for (let x = x0; x < x1; x++) {
        const w = warm(x, y);
        if (w) {
          const i = (y * png.width + x) * png.ch;
          const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2];
          if (first < 0) first = x;
          last = x;
          peak = Math.max(peak, r);
          lum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          n++;
          if (!was) runs++;
        }
        was = w;
      }
      return { first, last, width: first < 0 ? 0 : last - first + 1,
               peak, meanLum: n ? Math.round(lum / n) : 0, n, runs };
    };
    const col = (cssX) => {
      const x = Math.round(cssX * scale);
      let first = -1, last = -1;
      for (let y = y0; y < y1; y++) {
        if (!warm(x, y)) continue;
        if (first < 0) first = y;
        last = y;
      }
      return { first, last, span: first < 0 ? 0 : last - first + 1 };
    };
    return { scale, slotLeft: x0,
      belly: row(24), above: row(6), below: row(38),
      centreCol: col(rect.cx), tipCol: col(rect.cx - 12) };
  })();
  const px = crescentPixels;
  const px1 = (v) => Math.round(v * px.scale);
  const tipOk = px.tipCol.span === 0 || px.tipCol.span <= px1(2);
  say('I35b the painted mark reads as a smiling moon: one warm belly band, nothing at the slot’s top or foot, tips thinner than the belly and set higher',
    px.belly.n > 0 && px.belly.runs === 1 &&
    px.belly.width >= px1(9) && px.belly.width <= px1(22) &&
    px.belly.first >= px.slotLeft + px1(6) && px.belly.last <= px.slotLeft + px1(38) &&
    Math.abs((px.belly.first + px.belly.last) / 2 - (px.slotLeft + px1(22))) <= px1(4) &&
    px.above.n === 0 && px.below.n === 0 &&
    px.centreCol.span >= px1(2) && tipOk &&
    (px.tipCol.span === 0 || px.centreCol.last >= px.tipCol.last + px1(2)) &&
    px.belly.peak <= 200 && px.belly.meanLum <= 170,
    JSON.stringify(px));
  say('I36 a tucked coin stays a discoverable control: visible, focusable, in the tree, never aria-hidden',
    restA11y.visibility === 'visible' && restA11y.display !== 'none' && Number(restA11y.opacity) > 0.5 &&
    restA11y.ariaHidden === null && !restA11y.stackHidden && restA11y.tabIndex === 0 &&
    restA11y.offsetParent === true && restA11y.pe === 'auto' && restA11y.clip === 'hidden',
    JSON.stringify(restA11y));
  say('I37 the emblem is the Cosmic Compass: one ring, four cardinal ticks, one node, no letter and no star',
    restA11y.glyph.rings === 2 && restA11y.glyph.ticks === 4 && restA11y.glyph.paths === 0 &&
    restA11y.glyph.vb === '0 0 24 24' && restA11y.glyph.text === '' &&
    restA11y.glyph.ariaHidden === 'true' && /^Anonymous identity\|/.test(restA11y.glyph.label),
    JSON.stringify(restA11y.glyph));
  say('I38 being at rest costs nothing: no export, no import, no ticket and no new request',
    writesAtRest.filter((w) => w.kind === 'export').length === 0 &&
    writesAtRest.filter((w) => w.kind === 'import').length === 0 &&
    hits(/\/signals\/visitor\/(export|import)/).length === 0,
    JSON.stringify(writesAtRest.map((w) => w.kind)));

  /* A visitor who reaches the coin by keyboard must not be looking at a hidden
     control: the focus reveals it. Same fact, checked from the other side.
     Blink dispatches focus (and updates :focus) as a deferred task, so the coin
     is measured after that task has run, not in the same tick as focus(). */
  await evl(`document.getElementById('void-identity-entry').focus(); return true;`);
  await flush();
  await flush(); /* two pumps: the first runs the focus task, the second lets the slide finish */
  const focusReveals = await evl(`
    var c = document.getElementById('void-identity-entry');
    var r = c.getBoundingClientRect();
    var cs = getComputedStyle(c);
    var m = /rgba?\\(([^)]+)\\)/.exec(cs.outlineColor);
    var a = 1;
    if (m) { var p = m[1].split(','); if (p.length === 4) a = parseFloat(p[3]); }
    return { state: c.getAttribute('data-state'), top: Math.round(r.top),
             ring: cs.outlineWidth + ' ' + cs.outlineStyle + ' ' + cs.outlineColor,
             ringW: parseFloat(cs.outlineWidth), ringA: a,
             fs: document.activeElement === c };`);
  await tuckCoin();
  say('I39 focusing the coin reveals it and draws a thin, quiet focus ring inside the clipped window',
    focusReveals.state === 'peeled' && focusReveals.top === 66 && focusReveals.fs &&
    focusReveals.ringW >= 1 && focusReveals.ringW <= 1.5 && /solid/.test(focusReveals.ring) &&
    focusReveals.ringA <= 0.6,
    JSON.stringify(focusReveals));
  await revealCoin();

  const geo = await evl(`
    var chip = document.getElementById('void-identity-entry');
    var stack = document.getElementById('void-identity-stack');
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
      parent: stack.parentNode.id || stack.parentNode.tagName,
      /* The clip window is what carries the stacking order; the coin inside it
         paints with it. */
      chipZ: Number(getComputedStyle(stack).zIndex), layerZ: Number(getComputedStyle(layer).zIndex),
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

  /* The mint is an async POST that starts on boot; under a starved headless
     renderer it can land later than the first renders. Wait for the journal,
     but never wait on a write that must not exist. */
  let bootWrites = await writes();
  for (let i = 0; i < 25 && bootWrites.filter((w) => w.kind === 'issue').length === 0; i++) {
    await ctx.sleep(200);
    bootWrites = await writes();
  }
  const bootExports = bootWrites.filter((w) => w.kind === 'export').length;
  const bootImports = bootWrites.filter((w) => w.kind === 'import').length;
  const bootIssue = bootWrites.filter((w) => w.kind === 'issue').length;
  say('I5 boot made no transfer traffic of its own (the layer\'s single identity issue is the only write)',
    bootExports === 0 && bootImports === 0 && bootIssue === 1 &&
    hits(/\/signals\/visitor\/(export|import)/).length === 0,
    JSON.stringify({ issue: bootIssue, exports: bootExports, imports: bootImports }));

  /* ================= B. panel behaviour ================= */

  await tuckCoin();
  await tap(await bandPoint());
  await ctx.waitFor(`(function(){
    var c = document.getElementById('void-identity-entry');
    var f = document.querySelector('.vm-fs').getBoundingClientRect();
    return Math.round(c.getBoundingClientRect().top - f.bottom) === 8 &&
      getComputedStyle(document.querySelector('.vid-crescent')).opacity === '0' &&
      getComputedStyle(document.querySelector('.vid-glyph')).opacity === '1' &&
      getComputedStyle(c, '::before').opacity === '1';
  })()`, 'coin settles 8px under the disc with the compass in place', 6000);
  const onePress = await coin();
  say('I6a one press moves one rung: the moon hands over to the compass in its glass and opens nothing else',
    onePress.state === 'peeled' && !onePress.panel && onePress.gap === 8 &&
    onePress.moon.opacity === '0' && onePress.moon.glyphOpacity === '1' && onePress.moon.disc === '1',
    JSON.stringify({ state: onePress.state, panel: onePress.panel, gap: onePress.gap, moon: onePress.moon }));
  await tap(await coinPoint());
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

  /* The coin is where the visitor's attention already is: dismissal must not
     send it back under the disc. */
  const afterClose = await coin();
  say('I7b closing the panel leaves the coin revealed, and its state says so',
    afterClose.state === 'peeled' && !afterClose.panel && afterClose.gap === 8 &&
    afterClose.hitCentre && /is-peeled/.test(afterClose.cls),
    JSON.stringify({ state: afterClose.state, cls: afterClose.cls, gap: afterClose.gap }));

  await tap(await coinPoint());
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

  /* ================= B2. the downward peel ================= */

  await tuckCoin();
  const fsCentre = await evl(`
    var r = document.querySelector('.vm-fs').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`);
  const exitFs = async () => {
    await evl(`if (document.fullscreenElement) document.exitFullscreen(); return true;`);
    await ctx.sleep(500);
  };
  const peelWrites = await writes();

  /* 1 — an ordinary click on the disc is still just fullscreen. */
  const beforeTap = (await coin()).fsClicks;
  await tap(fsCentre);
  const plainClick = await coin();
  say('P1 a normal click on the fullscreen coin toggles fullscreen and never reveals the identity coin',
    plainClick.fsClicks === beforeTap + 1 && plainClick.state === 'rest' && !plainClick.panel,
    JSON.stringify({ clicks: plainClick.fsClicks, state: plainClick.state, panel: plainClick.panel }));
  await exitFs();

  /* 2 — a tiny pull is still a click. */
  await drag(fsCentre.x, fsCentre.y, 0, 12, 6);
  const tiny = await coin();
  say('P2 a 12px pull is not a peel: the coin stays tucked and the button still answers',
    tiny.state === 'rest' && tiny.fsClicks === plainClick.fsClicks + 1,
    JSON.stringify({ state: tiny.state, clicks: tiny.fsClicks }));
  await exitFs();

  /* 3 — the threshold, exactly. */
  await drag(fsCentre.x, fsCentre.y, 0, 22, 11);
  const at22 = await coin();
  say('P3 a 22px downward pull peels the coin open and suppresses the click, so fullscreen is not toggled',
    at22.state === 'peeled' && at22.gap === 8 && at22.chip.t === 66 && at22.fsClicks === tiny.fsClicks,
    JSON.stringify({ state: at22.state, gap: at22.gap, clicks: at22.fsClicks, prev: tiny.fsClicks }));
  await tuckCoin();

  /* 4 — well past it. */
  await drag(fsCentre.x, fsCentre.y, 0, 40, 10);
  const at40 = await coin();
  say('P4 a longer pull behaves the same way: one peel, no fullscreen, no panel',
    at40.state === 'peeled' && !at40.panel && at40.fsClicks === tiny.fsClicks,
    JSON.stringify({ state: at40.state, panel: at40.panel, clicks: at40.fsClicks }));

  /* 5 — sideways must not peel. */
  await tuckCoin();
  await drag(fsCentre.x, fsCentre.y, 34, 6, 8);
  const sideways = await coin();
  say('P5 a horizontal pull on the disc does not peel',
    sideways.state === 'rest', JSON.stringify({ state: sideways.state }));
  await exitFs();
  await tuckCoin();

  /* 6 — diagonals, on both sides of the dominance rule. */
  await drag(fsCentre.x, fsCentre.y, 20, 30, 10);
  const diagDown = await coin();
  await tuckCoin();
  await drag(fsCentre.x, fsCentre.y, 34, 26, 10);
  const diagSide = await coin();
  say('P6 a diagonal peel needs the vertical to dominate: 20×30 opens it, 34×26 leaves it tucked',
    diagDown.state === 'peeled' && diagSide.state === 'rest',
    JSON.stringify({ down: diagDown.state, side: diagSide.state }));
  await exitFs();
  await tuckCoin();

  /* 7 — the ends of a gesture, including the ones that never complete. */
  const synthEnds = await evl(`
    var fs = document.querySelector('.vm-fs');
    var c = document.getElementById('void-identity-entry');
    var st = function () { return c.getAttribute('data-state'); };
    var out = {};
    /* cancelled before the threshold */
    fs.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 21, isPrimary: true, button: 0, clientX: ${fsCentre.x}, clientY: ${fsCentre.y}, bubbles: true }));
    document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 21, clientX: ${fsCentre.x}, clientY: ${fsCentre.y + 9}, buttons: 1, bubbles: true }));
    out.midCancel = st();
    document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 21, bubbles: true }));
    out.afterCancel = st();
    /* lost capture while still short of it */
    fs.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 22, isPrimary: true, button: 0, clientX: ${fsCentre.x}, clientY: ${fsCentre.y}, bubbles: true }));
    out.midLost = st();
    document.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 22, clientX: ${fsCentre.x}, clientY: ${fsCentre.y + 4}, bubbles: true }));
    out.afterLost = st();
    /* the gesture object has to be gone, or the next real pull would be ignored */
    fs.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 23, isPrimary: true, button: 0, clientX: ${fsCentre.x}, clientY: ${fsCentre.y}, bubbles: true }));
    document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 23, clientX: ${fsCentre.x}, clientY: ${fsCentre.y + 30}, buttons: 1, bubbles: true }));
    out.freshPeel = st();
    document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 23, clientX: ${fsCentre.x}, clientY: ${fsCentre.y + 30}, bubbles: true }));
    out.afterUp = st();
    /* a stranded pointer (the window loses it mid-drag) leaves no listener behind */
    fs.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 24, isPrimary: true, button: 0, clientX: ${fsCentre.x}, clientY: ${fsCentre.y}, bubbles: true }));
    window.dispatchEvent(new Event('blur'));
    fs.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 25, isPrimary: true, button: 0, clientX: ${fsCentre.x}, clientY: ${fsCentre.y}, bubbles: true }));
    document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 25, clientX: ${fsCentre.x}, clientY: ${fsCentre.y + 28}, buttons: 1, bubbles: true }));
    out.afterBlur = st();
    document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 25, bubbles: true }));
    return out;`);
  await ctx.sleep(300);
  await tuckCoin();
  say('P7 a press is interacting until it resolves; a cancelled, lost or blurred gesture returns to rest and never blocks the next one',
    synthEnds.midCancel === 'interacting' && synthEnds.afterCancel === 'rest' &&
    synthEnds.midLost === 'interacting' && synthEnds.afterLost === 'rest' &&
    synthEnds.freshPeel === 'peeled' &&
    synthEnds.afterUp === 'peeled' && synthEnds.afterBlur === 'peeled',
    JSON.stringify(synthEnds));

  /* 8 — the swallowed click must expire: a later click on the disc still works. */
  const beforeLate = (await coin()).fsClicks;
  await tap(fsCentre);
  const lateClick = await coin();
  say('P8 the suppression is one-shot: the next ordinary click on the disc toggles fullscreen again',
    lateClick.fsClicks === beforeLate + 1 && lateClick.state === 'rest',
    JSON.stringify({ before: beforeLate, after: lateClick.fsClicks, state: lateClick.state }));
  await exitFs();
  await tuckCoin();

  /* 9 — real touch, with touch emulation turned on for the pair and back off
     after it. This is a synthesised CDP touch stream, not a finger. */
  await ctx.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await touchDrag(fsCentre.x, fsCentre.y, 8, 3);
  const touchShort = await coin();
  await touchDrag(fsCentre.x, fsCentre.y, 36, 8);
  const touchPeel = await coin();
  await ctx.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  say('P9 touch: a short press-release stays tucked, a downward swipe peels once and opens nothing',
    touchShort.state === 'rest' && touchPeel.state === 'peeled' && !touchPeel.panel,
    JSON.stringify({ short: touchShort.state, peel: touchPeel.state, panel: touchPeel.panel,
      clicks: touchPeel.fsClicks }));
  await exitFs();

  /* 10 — none of it touched an identity. */
  const afterPeels = await writes();
  say('P10 every peel, tap and cancelled gesture above cost zero identity traffic',
    afterPeels.filter((w) => w.kind === 'export').length === peelWrites.filter((w) => w.kind === 'export').length &&
    afterPeels.filter((w) => w.kind === 'import').length === peelWrites.filter((w) => w.kind === 'import').length &&
    hits(/\/signals\/visitor\/(export|import)/).length === 0,
    JSON.stringify({ before: peelWrites.length, after: afterPeels.length }));
  await tuckCoin();

  /* ================= B3. keyboard and D-Pad ================= */

  const volVisible = () => evl(`
    var v = document.querySelector('.vm-vol-pop');
    return v ? getComputedStyle(v).visibility === 'visible' : false;`);
  const beforeKeys = (await coin()).fsClicks;

  /* 1 — ArrowDown from the disc reveals it, and does not borrow Music's volume. */
  await evl(`document.querySelector('.vm-fs').focus(); return true;`);
  const volBefore = await volVisible();
  await pressKey('ArrowDown');
  await ctx.sleep(260);
  const kDown = await coin();
  const volAfter = await volVisible();
  const kFocus = await evl(`return document.activeElement === document.getElementById('void-identity-entry');`);
  say('D1 ArrowDown on the fullscreen coin reveals the identity coin and moves focus to it',
    kDown.state === 'peeled' && kDown.gap === 8 && kFocus,
    JSON.stringify({ state: kDown.state, gap: kDown.gap, focused: kFocus }));
  say('D2 that ArrowDown belongs to the coin: neither the volume pop nor the fullscreen button answered it',
    volBefore === false && volAfter === false && kDown.fsClicks === beforeKeys,
    JSON.stringify({ volBefore: volBefore, volAfter: volAfter, clicks: kDown.fsClicks }));

  /* 2 — Enter and Space both activate the revealed coin. */
  await pressKey('Enter');
  await ctx.sleep(300);
  const kEnter = await coin();
  say('D3 Enter on the focused coin opens the existing identity panel',
    kEnter.state === 'panel-open' && kEnter.panel &&
    (await evl(`return /vid-act/.test(String(document.activeElement.className));`)),
    JSON.stringify({ state: kEnter.state, panel: kEnter.panel }));
  await pressKey('Escape');
  await ctx.sleep(260);
  const kEsc1 = await coin();
  await pressKey('Space');
  await ctx.sleep(300);
  const kSpace = await coin();
  say('D4 Space activates it the same way, and the first Escape only closes the panel',
    kEsc1.state === 'peeled' && !kEsc1.panel && kSpace.state === 'panel-open' && kSpace.panel,
    JSON.stringify({ firstEsc: kEsc1.state, afterSpace: kSpace.state }));

  /* 3 — the dismissal ladder, one rung per press. */
  await pressKey('Escape');
  await ctx.sleep(240);
  const back1 = await coin();
  const focus1 = await evl(`return document.activeElement === document.getElementById('void-identity-entry');`);
  await pressKey('Escape');
  await ctx.sleep(240);
  const back2 = await coin();
  const focus2 = await evl(`
    var fs = document.querySelector('.vm-fs');
    return { onFs: document.activeElement === fs, cls: String(fs.className) };`);
  say('D5 the first Escape closes the panel and keeps the coin out, the second tucks it and returns focus to the disc',
    back1.state === 'peeled' && !back1.panel && focus1 &&
    back2.state === 'rest' && back2.chip.t === 66 && focus2.onFs,
    JSON.stringify({ first: back1.state, second: back2.state, focus1: focus1, focus2: focus2.onFs }));
  await pressKey('Escape');
  await ctx.sleep(240);
  const back3 = await coin();
  say('D6 a third Escape with nothing left to dismiss changes no state and opens nothing',
    back3.state === 'rest' && !back3.panel &&
    !(await evl(`return !!document.querySelector('dialog[open]');`)),
    JSON.stringify({ state: back3.state, panel: back3.panel }));

  /* 4 — ArrowUp is the way back that does not use Escape. ArrowDown belongs to
     the fullscreen disc, so the walk starts where a remote would start it. */
  await ensureMusic();
  const fsFocus = await evl(`
    var fs = document.querySelector('.vm-fs');
    fs.focus();
    return { onFs: document.activeElement === fs, box: Math.round(fs.getBoundingClientRect().width) };`);
  await pressKey('ArrowDown');
  await ctx.sleep(240);
  const up1 = await coin();
  await flush();  /* the hand-off of focus to the coin has to land before the next key */
  await pressKey('ArrowUp');
  await ctx.sleep(260);
  const up2 = await coin();
  const upFocus = await evl(`return document.activeElement === document.querySelector('.vm-fs');`);
  const upWho = await evl(`
    var a = document.activeElement;
    return a ? String(a.id || a.className || a.tagName).slice(0, 28) : 'none';`);
  say('D7 ArrowUp from the coin tucks it and hands focus back to the fullscreen disc',
    fsFocus.onFs && fsFocus.box === 44 && up1.state === 'peeled' && up2.state === 'rest' &&
    up2.chip.t === 66 && upFocus,
    JSON.stringify({ onFs: fsFocus.onFs, revealed: up1.state, after: up2.state, focus: upFocus,
                     target: upWho, music: up2.music, mlog: await musicLog() }));

  /* 5 — Tab reaches the coin without any pointer help, which is the whole point
     of a D-Pad on a television. The walk is driven by real key events from the
     disc, not by an assumed DOM order. */
  await ensureMusic();
  const tabStart = await evl(`
    var fs = document.querySelector('.vm-fs');
    var c = document.getElementById('void-identity-entry');
    var btns = [].slice.call(document.querySelectorAll('button'));
    fs.focus();
    return { role: c.tagName, inButtons: btns.indexOf(fs) > -1 && btns.indexOf(c) > -1 &&
             btns.indexOf(fs) < btns.indexOf(c), fsAt: btns.indexOf(fs), chipAt: btns.indexOf(c),
             chipTab: c.tabIndex, onFs: document.activeElement === fs, music: globalThis.__musicOpen() };`);
  await flush();
  let landed = '', hops = 0, walk = [];
  for (let i = 0; i < 25; i++) {
    await pressKey('Tab');
    hops++;
    landed = await evl(`
      var a = document.activeElement;
      return a ? String(a.id || a.tagName + '.' + a.className).slice(0, 30) : 'none';`);
    walk.push(landed);
    if (/void-identity-entry/.test(landed)) break;
  }
  const landedChip = await evl(`return document.activeElement === document.getElementById('void-identity-entry');`);
  say('D8 Tab alone carries focus to the coin, which is the whole point of a D-Pad',
    tabStart.role === 'BUTTON' && tabStart.inButtons && tabStart.onFs && landedChip && hops <= 12,
    JSON.stringify({ hops: hops, walk: walk.join('>').slice(0, 120), fsAt: tabStart.fsAt,
                     chipAt: tabStart.chipAt, onFs: tabStart.onFs, music: tabStart.music,
                     mlog: await musicLog() }));
  say('D9 the pointer route is optional in the code, not assumed',
    /global\.PointerEvent &&/.test(jsCode) && /window\.PointerEvent|global\.PointerEvent/.test(jsCode),
    '');

  const keyWrites = await writes();
  say('D10 the whole keyboard ladder made no identity request',
    keyWrites.filter((w) => w.kind === 'export').length ===
      peelWrites.filter((w) => w.kind === 'export').length &&
    keyWrites.filter((w) => w.kind === 'import').length ===
      peelWrites.filter((w) => w.kind === 'import').length,
    JSON.stringify(keyWrites.map((w) => w.kind).filter((k) => k !== 'issue' && k !== 'dismiss')));
  await tuckCoin();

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
             count: (d.querySelector('.vs-transfer__countdown') || {}).textContent || '',
             warn: (d.querySelector('.vs-transfer__warn') || {}).textContent || '',
             note: (d.querySelector('.vs-transfer__note') || {}).textContent || '',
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
  say('I12 the panel says a code was made rather than that one is open, and the surface shows the server’s five minutes with the approved warning',
    /one-time code was made/i.test(transfer.status) && !/is open/i.test(transfer.status) &&
    /five minutes/.test(transfer.status) &&
    /^Expires in (?:5:00|4:59)$/.test(transfer.count) &&
    transfer.warn === 'Anyone who scans this and accepts joins this same anonymous record on its device. ' +
      'Only share it with your own device.' &&
    /another one cancels it/i.test(transfer.note),
    JSON.stringify({ status: transfer.status, count: transfer.count, warn: transfer.warn.slice(0, 24) }));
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
  const afterCloseStatus = await evl(`return (document.querySelector('.vid-status') || {}).textContent || '';`);
  const before = await sky();
  say('I22 a second code was minted after the first was spent, and closing never claimed to cancel it',
    /^[0-9a-f]{32}$/.test(C2) && C2 !== C1 &&
    /five minutes/.test(afterCloseStatus) && !/is open/i.test(afterCloseStatus),
    C2.slice(0, 6) + '… status=' + afterCloseStatus.slice(0, 40));

  /* The second device is this browser with no record: its boot mints its own. */
  await evl(`localStorage.removeItem('${TOKEN_KEY}'); sessionStorage.clear(); return true;`);
  await ctx.navigate(PAGE);
  await ctx.waitFor("document.querySelectorAll('#void-signals-layer .vs-sig').length === 3", 'second device boot', 15000);
  await ctx.waitFor("!!document.getElementById('void-identity-entry')", 'second device entry', 15000);
  await ctx.sleep(2600);
  await installProbes();   /* a fresh document carries none of the harness probes */
  await flush();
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

  await openPanel();
  await clickSel('.vid-act--show');
  await ctx.waitFor("!!document.querySelector('dialog.vs-transfer[open]')", 'limit export 0', 8000);
  const readTicket = () => evl(`
    var s = (document.querySelector('dialog.vs-transfer .vs-transfer__code') || {}).textContent || '';
    return (s.match(/#visitor=([0-9a-f]{32})$/) || [])[1] || '';`);
  const codes = [await readTicket()];
  for (let i = 0; i < 3; i++) {
    await clickSel('dialog.vs-transfer .vs-transfer__again');
    await ctx.sleep(400);
    await ctx.waitFor("!!document.querySelector('dialog.vs-transfer[open] .vs-transfer__code')", 'replacement ' + i, 8000);
    codes.push(await readTicket());
  }
  await clickSel('dialog.vs-transfer .vs-transfer__again');
  await ctx.sleep(600);
  const limited = await evl(`
    var d = document.querySelector('dialog.vs-transfer');
    var q = d && d.querySelector('.vs-transfer__qr');
    return { open: !!d && d.hasAttribute('open'),
             code: (d && d.querySelector('.vs-transfer__code') || {}).textContent || '',
             title: (d && d.querySelector('.vs-transfer__title') || {}).textContent || '',
             note: (d && d.querySelector('.vs-transfer__note') || {}).textContent || '',
             qr: !!(q && q.parentNode),
             count: (d && d.querySelector('.vs-transfer__countdown') || {}).textContent || '' };`);
  const limitedTicket = (limited.code.match(/#visitor=([0-9a-f]{32})$/) || [])[1] || '';
  say('I26 the seventh code in the hour is refused honestly: the live surface and its QR stay, and it says the old code still works',
    limited.open && limitedTicket === codes[codes.length - 1] &&
    limited.title === 'That code still works' && /last hour/.test(limited.note) &&
    limited.qr && /Expires in/.test(limited.count) &&
    codes.length === 4 && new Set(codes).size === 4 &&
    (await ofKind('export')).length === 6,
    JSON.stringify({ title: limited.title, open: limited.open, codes: codes.length,
      distinct: new Set(codes).size, match: limitedTicket === codes[codes.length - 1],
      note: limited.note.slice(0, 40), count: limited.count, qr: limited.qr,
      exports: (await ofKind('export')).length }));

  const staleStatus = await evl(`return fetch(location.origin + '/signals/visitor/import', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transfer_code: ${JSON.stringify(codes[0])} }) }).then(function (r) { return r.status; });`);
  const liveStatus = await evl(`return fetch(location.origin + '/signals/visitor/import', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transfer_code: ${JSON.stringify(codes[codes.length - 1])} }) }).then(function (r) { return r.status; });`);
  say('I26b the server agrees: the replaced code is dead while the code the refusal protected still redeems',
    staleStatus === 400 && liveStatus === 200,
    JSON.stringify({ stale: staleStatus, live: liveStatus }));
  await closeTransfer();
  await closePanel();

  /* ================= H. small screens and motion ================= */

  await ctx.setViewport(390, 844);
  await ctx.sleep(300);
  await tuckCoin();
  const rest390 = await coin();
  await revealCoin();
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
  say('I27 at 390×844 the coin keeps the fullscreen column (44px, right aligned, 8px under when revealed, moon centred at rest) and the panel fits',
    m390.w === 44 && m390.h === 44 && Math.abs(m390.right - m390.fsRight) < 0.6 &&
    Math.abs((m390.top - m390.fsBottom) - 8) < 0.6 && m390.hit && m390.rail === 0 &&
    rest390.stack.t === 66 && rest390.chip.t === 66 && rest390.moon && rest390.moon.opacity === '0.8' &&
    rest390.hitBand && rest390.hitCentre &&
    p390.l >= 0 && p390.r <= p390.vw && p390.b <= p390.vh,
    JSON.stringify({ chip: m390, panel: p390, rest: { stack: rest390.stack, moon: rest390.moon } }));

  await ctx.setViewport(320, 568);
  await ctx.sleep(300);
  await tuckCoin();
  const rest320 = await coin();
  await revealCoin();
  const m320 = await evl(`
    var chip = document.getElementById('void-identity-entry');
    var c = chip.getBoundingClientRect();
    var hit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
    return { right: c.right, top: c.top, w: c.width, hit: hit === chip || chip.contains(hit), vw: innerWidth };`);
  await openPanel();
  const p320 = await evl(`
    var panel = document.getElementById('void-identity-panel');
    var p = panel.getBoundingClientRect();
    var box = function (el) { return el ? el.getBoundingClientRect() : null; };
    var ov = function (b) { return !b ? 0 : Math.round(
      Math.max(0, Math.min(b.right, p.right) - Math.max(b.left, p.left)) *
      Math.max(0, Math.min(b.bottom, p.bottom) - Math.max(b.top, p.top))); };
    var rail = box(document.getElementById('void-topnav'));
    var quill = box(document.getElementById('void-god-quill'));
    var open = box(document.querySelector('.vm-open'));
    return { l: p.left, t: p.top, r: p.right, b: p.bottom, w: p.width, vw: innerWidth, vh: innerHeight,
             railB: rail ? rail.bottom : null, quillB: quill ? quill.bottom : null, openT: open ? open.top : null,
             overRail: ov(rail), overQuill: ov(quill), overOpen: ov(open),
             scroll: panel.scrollHeight > panel.clientHeight + 1 };`);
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
  say('I28 at 320×568 the coin stays on screen, keeps its moon at rest, and the panel plus paste surface fit without horizontal overflow',
    Math.abs(m320.right - 306) < 0.6 && m320.top === 66 && m320.hit &&
    rest320.stack.t === 66 && rest320.chip.t === 66 && rest320.moon && rest320.moon.w === 30 &&
    rest320.hitBand &&
    p320.l >= 8 && p320.r <= 320 && p320.b <= 568 && d320.l >= 0 && d320.r <= 320 &&
    d320.b <= 568 && d320.inputW > 200 && d320.focused,
    JSON.stringify({ chip: m320, rest: { stack: rest320.stack, moon: rest320.moon }, panel: p320, dialog: d320 }));
  /* The compact rail is a top-left strip here and the music opener is anchored at
     the bottom: the panel has to live between them, covering neither. */
  say('I28b at 320×568 the open panel sits below the compact rail and above the music opener, covering no dock control and hiding no action',
    p320.t >= p320.quillB && p320.b <= p320.openT - 4 &&
    p320.overRail === 0 && p320.overQuill === 0 && p320.overOpen === 0 && !p320.scroll,
    JSON.stringify({ panel: { t: p320.t, b: p320.b }, quillB: p320.quillB, openT: p320.openT,
      overRail: p320.overRail, overQuill: p320.overQuill, overOpen: p320.overOpen, scroll: p320.scroll }));

  /* Same strip, a wider phone: the rule is keyed to the rail's compact state,
     not to 320px alone. */
  await ctx.setViewport(390, 600);
  await ctx.sleep(300);
  await tuckCoin();
  await openPanel();
  const p390c = await evl(`
    var panel = document.getElementById('void-identity-panel');
    var p = panel.getBoundingClientRect();
    var box = function (el) { return el ? el.getBoundingClientRect() : null; };
    var ov = function (b) { return !b ? 0 : Math.round(
      Math.max(0, Math.min(b.right, p.right) - Math.max(b.left, p.left)) *
      Math.max(0, Math.min(b.bottom, p.bottom) - Math.max(b.top, p.top))); };
    var rail = box(document.getElementById('void-topnav'));
    var quill = box(document.getElementById('void-god-quill'));
    var open = box(document.querySelector('.vm-open'));
    return { l: p.left, t: p.top, r: p.right, b: p.bottom, vw: innerWidth, vh: innerHeight,
             quillB: quill ? quill.bottom : null, openT: open ? open.top : null,
             overRail: ov(rail), overQuill: ov(quill), overOpen: ov(open),
             scroll: panel.scrollHeight > panel.clientHeight + 1 };`);
  await closePanel();
  say('I28c at 390×600 the compact-rail rule still holds: panel below the quill, above the opener, no overlap and no scroll',
    p390c.l >= 8 && p390c.r <= 390 && p390c.b <= 600 &&
    p390c.t >= p390c.quillB && p390c.b <= p390c.openT - 4 &&
    p390c.overRail === 0 && p390c.overQuill === 0 && p390c.overOpen === 0 && !p390c.scroll,
    JSON.stringify(p390c));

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

  /* Music mode fades .vm-corner; the entry in that same column follows it. The
     coin is revealed first so the hit test is against a target the visitor could
     actually be looking at, not against the part the clip window hides. */
  await revealCoin();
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

  /* ================= T. a device that has no Pointer Events ================= */

  /* A television remote, and any engine that never ships the interface, reaches
     the coin with keys only. The entry feature-detects window.PointerEvent, so
     removing the constructor is what such a device looks like from inside. The
     peel cannot arm there, and must not be needed: every rung still answers the
     D-Pad, and a plain click still costs one rung each. The constructor is put
     back afterwards, because the accounting that follows is pointer-driven. */
  const exBeforeT = ctx.exceptions.length;
  const peRemoved = await evl(`
    var Real = window.PointerEvent;
    window.__restorePE = function () { window.PointerEvent = Real; };
    try { delete window.PointerEvent; } catch (e) {}
    return typeof window.PointerEvent;`);
  await ensureMusic();
  await tuckCoin();

  await tap(await bandPoint());
  await flush();
  const t1a = await coin();
  await tap(await coinPoint());
  await flush();
  const t1b = await coin();
  say('T1 with no Pointer Events interface a click still moves exactly one rung: crescent reveals, coin opens',
    peRemoved === 'undefined' && t1a.state === 'peeled' && !t1a.panel &&
    t1b.state === 'panel-open' && t1b.panel,
    JSON.stringify({ pe: peRemoved, first: t1a.state, second: t1b.state, music: t1b.music }));

  await pressKey('Escape');
  await ctx.sleep(240);
  await pressKey('Escape');
  await ctx.sleep(240);
  const tuckAfterEsc = await coin();
  await evl(`var f = document.querySelector('.vm-fs'); f.focus(); return document.activeElement === f;`);
  await flush();
  await pressKey('ArrowDown');
  const t2a = await coin();
  const t2focus = await evl(`return document.activeElement === document.getElementById('void-identity-entry');`);
  await pressKey('Enter');
  const t2b = await coin();
  await pressKey('Escape');
  await ctx.sleep(240);
  await pressKey('Escape');
  await ctx.sleep(240);
  const t2c = await coin();
  const t2fs = await evl(`return document.activeElement === document.querySelector('.vm-fs');`);
  say('T2 the whole D-Pad ladder runs without Pointer Events: ArrowDown reveals, Enter opens, Escape closes then tucks',
    tuckAfterEsc.state === 'rest' && t2a.state === 'peeled' && t2focus &&
    t2b.state === 'panel-open' && t2c.state === 'rest' && t2fs,
    JSON.stringify({ tucked: tuckAfterEsc.state, down: t2a.state, focused: t2focus,
                     enter: t2b.state, back: t2c.state, onFs: t2fs }));

  const peRestored = await evl(`
    if (window.__restorePE) window.__restorePE();
    return typeof window.PointerEvent;`);
  await ctx.sleep(200);
  say('T3 no error was raised while the interface was missing, and the page is left as it was found',
    ctx.exceptions.length === exBeforeT && peRestored === 'function',
    JSON.stringify({ exceptions: ctx.exceptions.length - exBeforeT, pe: peRestored }));

  /* ================= I. accounting ================= */

  say('I31 the page never reached an admin route and never printed the token in the address',
    hits(/\/admin\//).length === 0 && (await evl('return String(location.href)')) === PAGE,
    'admin=' + hits(/\/admin\//).length + ' href=' + (await evl('return String(location.href)')));
  say('I32 no exceptions and no console errors across the whole run',
    ctx.exceptions.length === 0 && ctx.consoleErrors.length === 0,
    'exceptions=' + JSON.stringify(ctx.exceptions.slice(0, 2)) +
    ' console=' + JSON.stringify(ctx.consoleErrors.slice(0, 2)));

  const finalWrites = await writes();
  say('I33 the journal is exactly six exports, three imports, one dismissal and two issues',
    finalWrites.filter((w) => w.kind === 'export').length === 6 &&
    finalWrites.filter((w) => w.kind === 'import').length === 3 &&
    finalWrites.filter((w) => w.kind === 'dismiss').length === 1 &&
    finalWrites.filter((w) => w.kind === 'issue').length === 2,
    JSON.stringify(finalWrites.reduce((a, w) => { a[w.kind] = (a[w.kind] || 0) + 1; return a; }, {})));
}