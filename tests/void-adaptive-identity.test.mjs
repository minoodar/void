import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'void-adaptive-identity.js'), 'utf8');
const css = readFileSync(join(root, 'void-adaptive-identity.css'), 'utf8');
const html = readFileSync(join(root, 'index.html'), 'utf8');

function detect({ ua = '', platform = '', width = 390, height = 844, touch = 0, standalone = false, portrait, dpad = false } = {}) {
  const env = {
    navigator: { userAgent: ua, platform, maxTouchPoints: touch, standalone },
    screen: { width, height },
    window: { innerWidth: width, innerHeight: height, matchMedia: query => ({ matches: query.includes('portrait') ? height >= width : standalone }) },
    dpad,
  };
  return load().api.detect({ ...env, portrait });
}

function load({ geometry = { cx: 640, cy: 405, portrait: false }, missingHost = false } = {}) {
  let timerId = 0;
  const timers = new Map(), listeners = new Map();
  const docListeners = new Map();
  const body = { children: [], appendChild(node) { node.parentNode = this; this.children.push(node); }, removeChild(node) { this.children = this.children.filter(x => x !== node); node.parentNode = null; } };
  const document = {
    readyState: 'complete', body, documentElement: { clientWidth: 1280, clientHeight: 900 },
    createElement() {
      const classes = new Set();
      return { className: '', dataset: {}, style: {}, parentNode: null, innerHTML: '', setAttribute() {},
        classList: { add(v) { classes.add(v); }, remove(v) { classes.delete(v); }, contains(v) { return classes.has(v); } } };
    },
    addEventListener(name, fn) { docListeners.set(name, fn); },
    removeEventListener(name, fn) { if (docListeners.get(name) === fn) docListeners.delete(name); }
  };
  const window = {
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36', platform: 'Win32', maxTouchPoints: 0 },
    screen: { width: 1280, height: 900 }, innerWidth: 1280, innerHeight: 900,
    VoidApertureHost: missingHost ? null : { discGeometry: () => geometry },
    setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) { fn(); },
    addEventListener(name, fn) { listeners.set(name, fn); }
  };
  vm.runInNewContext(source, { window, document, Number, Object, String, RegExp });
  return {
    api: window.VoidAdaptiveIdentity, body, window, document, timers, listeners, docListeners,
    advance(ms) {
      for (const [id, timer] of [...timers]) if (timer.delay <= ms) { timers.delete(id); timer.fn(); }
    }
  };
}

test('Android TV Landscape requires TV UA, remote/D-pad hint, no touch and large display', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Linux; Android 12; Android TV) AppleWebKit/537.36 Chrome/120 Safari/537.36', width: 1920, height: 1080 });
  assert.equal(state.device, 'android-tv');
  assert.equal(state.os, 'android');
  assert.equal(state.browser, 'chrome');
  assert.equal(state.orientation, 'landscape');
});

test('large Android display without TV-specific evidence is not called Android TV', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Safari/537.36', width: 1920, height: 1080 });
  assert.equal(state.device, 'large-display');
});

test('Android Mobile Portrait is classified independently from its browser', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', width: 412, height: 915, touch: 5 });
  assert.equal(state.device, 'mobile'); assert.equal(state.os, 'android'); assert.equal(state.browser, 'chrome');
  assert.equal(state.orientation, 'portrait');
});

test('Android Mobile Landscape keeps the mobile class after rotation', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', width: 915, height: 412, touch: 5 });
  assert.equal(state.device, 'mobile'); assert.equal(state.orientation, 'landscape');
});

test('iPhone Safari is identified as iOS in a normal browser tab', () => {
  const state = detect({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1', width: 393, height: 852, touch: 5 });
  assert.equal(state.device, 'mobile'); assert.equal(state.os, 'ios'); assert.equal(state.browser, 'safari');
  assert.equal(state.execution, 'browser');
});

test('iPhone Standalone / PWA uses the standalone navigator signal', () => {
  const state = detect({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1', width: 393, height: 852, touch: 5, standalone: true });
  assert.equal(state.os, 'ios'); assert.equal(state.execution, 'standalone');
});

test('iPhone standalone display-mode media query is also recognized', () => {
  const env = {
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1', maxTouchPoints: 5 },
    screen: { width: 393, height: 852 },
    window: { innerWidth: 393, innerHeight: 852, matchMedia: q => ({ matches: q.includes('orientation') || q.includes('standalone') }) }
  };
  assert.equal(load().api.detect(env).execution, 'standalone');
});

test('Desktop Chrome reports desktop, Windows and Chrome separately', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', platform: 'Win32', width: 1920, height: 1080 });
  assert.equal(state.device, 'desktop'); assert.equal(state.os, 'windows'); assert.equal(state.browser, 'chrome');
});

test('Desktop non-Chrome browser is identified without a device-brand logo', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:120.0) Gecko/20100101 Firefox/120.0', platform: 'MacIntel', width: 1440, height: 900 });
  assert.equal(state.device, 'desktop'); assert.equal(state.os, 'macos'); assert.equal(state.browser, 'firefox');
});

test('iPad is classified as a tablet using its touch-capable Mac platform', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', platform: 'MacIntel', width: 820, height: 1180, touch: 5 });
  assert.equal(state.device, 'tablet'); assert.equal(state.os, 'ios'); assert.equal(state.browser, 'safari');
});

test('Android tablet uses touch and tablet-sized display evidence', () => {
  const state = detect({ ua: 'Mozilla/5.0 (Linux; Android 14; Tablet) AppleWebKit/537.36 Chrome/120 Safari/537.36', width: 1280, height: 800, touch: 10 });
  assert.equal(state.device, 'tablet'); assert.equal(state.os, 'android');
});

test('incomplete device information remains generic and does not guess Android TV', () => {
  const state = detect({});
  assert.equal(state.device, 'other'); assert.equal(state.os, 'other'); assert.equal(state.browser, 'other');
});

test('rotation during display updates the badge to the renderer-owned disc centre', () => {
  const geometry = { cx: 320, cy: 338, portrait: true };
  const h = load({ geometry });
  const badge = h.body.children[0];
  assert.ok(badge); assert.equal(badge.style.left, '320px'); assert.equal(badge.style.top, '338px');
  assert.equal(badge.dataset.orientation, 'portrait');
  geometry.cx = 640; geometry.cy = 405; geometry.portrait = false;
  h.listeners.get('orientationchange')();
  assert.equal(badge.style.left, '640px'); assert.equal(badge.style.top, '405px');
  assert.equal(badge.dataset.orientation, 'landscape');
});

test('badge fades after its one-shot interval, never blocks input, and does not delay audio', () => {
  const h = load();
  const badge = h.body.children[0];
  assert.ok(badge.classList.contains('is-visible'));
  assert.equal(badge.style.left, '640px'); assert.equal(badge.style.top, '405px');
  assert.equal(h.api.displayMs, 2350);
  assert.equal(h.timers.size, 1);
  assert.match(css, /pointer-events:\s*none/);
  assert.doesNotMatch(source, /AudioContext|HTMLAudioElement|VoidMusic\.toggle/);
  h.advance(2350);
  assert.equal(badge.classList.contains('is-visible'), false);
  h.advance(430);
  assert.equal(h.body.children.length, 0);
});

test('failed centre detection leaves the main page untouched', () => {
  const h = load({ missingHost: true });
  assert.equal(h.body.children.length, 0);
  assert.equal(h.api.mount(), false);
  assert.equal(h.timers.size, 0);
});

test('the badge script follows the host geometry provider and has its stylesheet in the head', () => {
  const hostAt = html.indexOf('src="void-aperture-host.js');
  const badgeAt = html.indexOf('src="void-adaptive-identity.js');
  assert.ok(hostAt >= 0 && badgeAt > hostAt);
  assert.match(html.slice(0, html.indexOf('</head>')), /href="void-adaptive-identity\.css/);
  assert.match(source, /VoidApertureHost[\s\S]{0,100}discGeometry/);
});

test('first user interaction dismisses the badge early', () => {
  const h = load();
  const badge = h.body.children[0];
  h.docListeners.get('pointerdown')();
  assert.equal(badge.classList.contains('is-visible'), false);
  assert.equal(h.timers.size, 1);
});
