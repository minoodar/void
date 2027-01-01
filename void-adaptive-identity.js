/* Small, one-shot identity mark at the production Void disc centre. */
(function (global, doc) {
  'use strict';
  var DISPLAY_MS = 2350, REMOVE_MS = 430, node = null, hideTimer = 0, removeTimer = 0, state = null;

  function detect(env) {
    env = env || {};
    var nav = env.navigator || {}, win = env.window || {}, screen = env.screen || {};
    var ua = String(nav.userAgent || ''), platform = String(nav.platform || '');
    var android = /Android/i.test(ua) || /Android/i.test(platform);
    var ios = /iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(platform) && Number(nav.maxTouchPoints) > 1);
    var os = android ? 'android' : ios ? 'ios' : /Windows/i.test(ua) || /Win/i.test(platform) ? 'windows' :
      /Mac OS|Macintosh/i.test(ua) || /Mac/i.test(platform) ? 'macos' : /Linux/i.test(ua) || /Linux/i.test(platform) ? 'linux' : 'other';
    var iosChrome = /CriOS/i.test(ua), iosFirefox = /FxiOS/i.test(ua), iosEdge = /EdgiOS/i.test(ua);
    var opera = /OPR\//i.test(ua) || /Opera/i.test(ua), firefox = /Firefox\//i.test(ua) || iosFirefox;
    var edge = /Edg\//i.test(ua) || iosEdge, chrome = /Chrome\//i.test(ua) || iosChrome;
    var safari = /Safari\//i.test(ua) && !chrome && !firefox && !edge && !opera;
    var browser = safari ? 'safari' : chrome ? 'chrome' : firefox ? 'firefox' : edge ? 'edge' : opera ? 'opera' : 'other';
    var width = Number(screen.width || win.innerWidth || 0), height = Number(screen.height || win.innerHeight || 0);
    var largeDisplay = Math.max(width, height) >= 1280 || (Math.max(width, height) >= 1100 && Math.min(width, height) >= 650);
    var touchPoints = Number(nav.maxTouchPoints || 0);
    var tvUA = /Android\s*TV|GoogleTV|\bAFT[A-Z0-9-]*\b|BRAVIA|SHIELD\s+Android\s+TV|MiTV/i.test(ua);
    var dpadHint = tvUA || /remote.?control|d.?pad|leanback/i.test(ua);
    var androidTV = android && tvUA && dpadHint && touchPoints === 0 && largeDisplay;
    var mobileUA = /Mobi|iPhone|iPod|Windows Phone/i.test(ua), tabletUA = /iPad|Tablet/i.test(ua);
    var tablet = tabletUA || (ios && !/iPhone|iPod/i.test(ua) && touchPoints > 1) ||
      (android && !mobileUA && touchPoints > 0 && Math.min(width, height) >= 600);
    var device = androidTV ? 'android-tv' : tablet ? 'tablet' :
      (mobileUA || (android && !largeDisplay && touchPoints > 0)) ? 'mobile' :
      android ? (largeDisplay ? 'large-display' : 'android') :
      /Windows|Mac|Linux/i.test(os) ? 'desktop' : largeDisplay ? 'large-display' : 'other';
    var portrait = typeof env.portrait === 'boolean' ? env.portrait :
      (typeof win.matchMedia === 'function' ? !!win.matchMedia('(orientation: portrait)').matches : height >= width);
    var standalone = nav.standalone === true;
    try { standalone = standalone || !!(win.matchMedia && win.matchMedia('(display-mode: standalone)').matches); } catch (e) {}
    return { device: device, os: os, browser: browser, orientation: portrait ? 'portrait' : 'landscape',
      execution: standalone ? 'standalone' : 'browser', largeDisplay: largeDisplay, dpadHint: dpadHint };
  }

  function centre() {
    try {
      var host = global.VoidApertureHost;
      if (!host || typeof host.discGeometry !== 'function') return null;
      var g = host.discGeometry();
      return g && Number.isFinite(g.cx) && Number.isFinite(g.cy) ? g : null;
    } catch (e) { return null; }
  }
  function update() {
    if (!node) return false;
    var g = centre();
    if (!g) { dismiss(); return false; }
    node.style.left = g.cx + 'px'; node.style.top = g.cy + 'px';
    node.dataset.orientation = g.portrait ? 'portrait' : 'landscape';
    if (state) state.orientation = node.dataset.orientation;
    return true;
  }
  function dismiss() {
    if (!node || node.dataset.dismissed === 'true') return;
    node.dataset.dismissed = 'true'; node.classList.remove('is-visible');
    global.clearTimeout(hideTimer); global.clearTimeout(removeTimer);
    removeTimer = global.setTimeout(function () {
      if (node && node.parentNode) node.parentNode.removeChild(node);
      node = null;
    }, REMOVE_MS);
  }
  function onInteraction() {
    dismiss();
    doc.removeEventListener('pointerdown', onInteraction, true);
    doc.removeEventListener('touchstart', onInteraction, true);
    doc.removeEventListener('keydown', onInteraction, true);
  }
  function mount() {
    try {
      if (node || !doc.body || !doc.createElement) return false;
      var g = centre();
      if (!g) return false;
      state = detect({ navigator: global.navigator, window: global, screen: global.screen, portrait: !!g.portrait });
      var badge = doc.createElement('div');
      badge.className = 'void-adaptive-identity'; badge.setAttribute('aria-hidden', 'true');
      badge.dataset.device = state.device; badge.dataset.os = state.os;
      badge.dataset.browser = state.browser; badge.dataset.execution = state.execution;
      badge.innerHTML = '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true"><circle class="vai-orbit" cx="24" cy="24" r="17.5"/><path class="vai-mark" d="M24 9.5 27.2 20.8 38.5 24 27.2 27.2 24 38.5 20.8 27.2 9.5 24 20.8 20.8 24 9.5Z"/><circle class="vai-core" cx="24" cy="24" r="2.2"/><path class="vai-ray" d="M24 1.5v4M24 42.5v4M1.5 24h4M42.5 24h4"/></svg>';
      doc.body.appendChild(badge); node = badge; update();
      global.requestAnimationFrame(function () { if (node) node.classList.add('is-visible'); });
      doc.addEventListener('pointerdown', onInteraction, true);
      doc.addEventListener('touchstart', onInteraction, true);
      doc.addEventListener('keydown', onInteraction, true);
      global.addEventListener('resize', update, { passive: true });
      global.addEventListener('orientationchange', update, { passive: true });
      if (global.visualViewport) global.visualViewport.addEventListener('resize', update, { passive: true });
      hideTimer = global.setTimeout(dismiss, DISPLAY_MS);
      return true;
    } catch (e) {
      if (node && node.parentNode) node.parentNode.removeChild(node);
      node = null; return false;
    }
  }
  var api = { detect: detect, mount: mount, dismiss: dismiss,
    getState: function () { return state && Object.assign({}, state); }, displayMs: DISPLAY_MS };
  global.VoidAdaptiveIdentity = api;
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})(window, document);
