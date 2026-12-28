/* Void — unified admin dashboard.
   Hidden route: ?admin=true (or ?admin=1). The secret is verified against the
   letters worker's ADMIN_SECRET and kept in sessionStorage only. Every request
   carries `Authorization: Bearer <secret>`; nothing here runs for visitors. */
(function (global) {
  'use strict';

  var ADMIN_ROUTE = /[?&]admin=(?:1|true)(?:&|#|$)/.test(global.location.search);
  if (!ADMIN_ROUTE || global.__voidAdminBooted) return;
  global.__voidAdminBooted = true;

  var TOKEN_KEY = 'voidAdmin.token.v1';
  var DEFAULT_BASE = 'https://void-galaxy-letters.minoodar.workers.dev';
  var RESET_WORD = 'RESET GALAXY';
  var REQUEST_TIMEOUT_MS = 20000;
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var ICONS = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    edit: '<path d="M4 20h4l10-10-4-4L4 16v4Z"/><path d="M13.5 6.5l4 4"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
    reset: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4"/><circle cx="12" cy="12" r="4"/>',
    music: '<path d="M9 18V5l10-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
    signal: '<path d="M12 3l2.2 5.1 5.5.5-4.2 3.6 1.2 5.4L12 15l-4.7 2.6 1.2-5.4L4.3 8.6l5.5-.5L12 3Z"/><path d="M18.5 17.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z"/>'
  };

  var TRACK_MESSAGES = {
    title_required: 'A title is required.',
    title_too_long: 'The title is too long (160 characters max).',
    title_invalid: 'The title contains characters the worker refuses.',
    artist_too_long: 'The artist name is too long (160 characters max).',
    artist_invalid: 'The artist name contains characters the worker refuses.',
    audio_url_required: 'An audio URL is required.',
    audio_url_invalid: 'The audio URL must be an http(s) URL or a relative path.',
    artwork_url_invalid: 'The artwork URL must be an http(s) URL or a relative path.',
    duration_invalid: 'Duration must be seconds or m:ss (for example 3:45).',
    tags_invalid: 'Tags must be comma-separated, 24 characters each, 12 max.',
    track_limit: 'The playlist is full (200 tracks).',
    incomplete_order: 'The playlist changed elsewhere. Reloading…',
    tracks_unavailable: 'The tracks table is missing. Run the 2026-10-30-admin-tracks.sql migration.',
    invalid_body: 'The worker rejected the request body.'
  };

  /* Login failures are classified by transport first, then by HTTP status, so a
     blocked/unstable network path is never reported as a wrong secret. */
  var LOGIN_MESSAGES = {
    network: 'ارتباط با سرور مدیریت برقرار نشد. ممکن است مسیر اتصال شبکه به سرویس Cloudflare محدود یا ناپایدار باشد. اتصال اینترنت یا VPN را بررسی کنید و دوباره تلاش کنید.',
    timeout: 'زمان انتظار برای پاسخ سرور به پایان رسید. احتمالاً ارتباط شبکه با سرویس ناپایدار است. لطفاً دوباره تلاش کنید.',
    forbidden: 'رمز مدیریت صحیح نیست. لطفاً رمز را بررسی کنید.',
    unauthorized: 'درخواست احراز هویت معتبر نیست. لطفاً دوباره وارد شوید.',
    rateLimited: 'تعداد تلاش\u200cهای ورود از این اتصال بیش از حد مجاز بود. برای محافظت از سرویس مدیریت، ورود موقتاً محدود شده است. لطفاً تا یک ساعت دیگر دوباره تلاش کنید.',
    unavailable: 'سرویس مدیریت در حال حاضر آماده پاسخ\u200cگویی نیست. لطفاً کمی بعد دوباره تلاش کنید.'
  };

  var state = {
    token: '',
    tracks: [],
    letters: {
      q: '',
      lang: '',
      status: 'all',
      sort: 'created',
      order: 'desc',
      page: 0,
      limit: 25,
      total: 0,
      rows: [],
      hasMore: false
    },
    originTitle: document.title
  };

  /* Every admin module is one entry here, at the same level. Modules register
     themselves; the shell owns navigation, feedback and the shared chrome only. */
  var modules = [];
  var moduleIndex = {};
  var activeModuleId = 'music';
  var activeSectionId = {};

  var dom = {};
  var root = null;
  var letterSeq = 0;
  var trackSeq = 0;
  var previewSeq = 0;
  var searchTimer = 0;
  var reorderTimer = 0;
  var previewTimer = 0;
  var editingId = null;
  var pendingDomainAssignment = null;
  var confirmResolve = null;
  var sortButtons = [];
  var loginInFlight = false;
  var loginListeners = [];

  /* ---------------------------------------------------------------- */
  /* tiny helpers                                                      */
  /* ---------------------------------------------------------------- */

  function byId(name) { return document.getElementById(name); }

  function icon(name) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'va-ico');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.innerHTML = ICONS[name] || '';
    return svg;
  }

  function hydrateIcons(scope) {
    var slots = scope.querySelectorAll('[data-icon]');
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i];
      var svg = icon(slot.getAttribute('data-icon'));
      slot.parentNode.replaceChild(svg, slot);
    }
  }

  function readToken() {
    try { return global.sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }
  function writeToken(value) {
    try { global.sessionStorage.setItem(TOKEN_KEY, value); } catch (e) {}
  }
  function clearToken() {
    try { global.sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
  }

  function baseUrl() {
    var api = global.VoidLettersApi;
    var base = api && typeof api.base === 'string' ? api.base : DEFAULT_BASE;
    return String(base).replace(/\/+$/, '');
  }

  function mediaUrl(value) {
    if (typeof value !== 'string' || !value) return null;
    try {
      var url = new URL(value, global.location.href);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch (e) { return null; }
  }

  function cosmicUrl(title, key) {
    var art = global.VoidArtwork;
    try {
      return art && typeof art.cosmic === 'function' ? art.cosmic(title || '', key || '') : null;
    } catch (e) { return null; }
  }

  function pad2(value) { return value < 10 ? '0' + value : String(value); }

  function fmtTime(seconds) {
    var n = Number(seconds);
    if (!isFinite(n) || n <= 0) return '—';
    var d = new Date(n * 1000);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function formatDuration(seconds) {
    var total = Number(seconds);
    if (seconds === null || seconds === undefined || seconds === '' || !isFinite(total) || total < 0) return '';
    var m = Math.floor(total / 60);
    var s = Math.floor(total % 60);
    return m + ':' + pad2(s);
  }

  function displayUrl(value) {
    var text = String(value || '');
    return text.length <= 72 ? text : text.slice(0, 38) + '…' + text.slice(-30);
  }

  function shortId(id) {
    var text = String(id || '');
    return text.length > 16 ? text.slice(0, 8) + '…' + text.slice(-4) : text;
  }

  function splitTags(raw) {
    var out = [];
    var seen = {};
    var parts = String(raw || '').split(',');
    for (var i = 0; i < parts.length && out.length < 12; i++) {
      var tag = parts[i].normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
      if (!tag || tag.length > 24 || seen[tag]) continue;
      seen[tag] = true;
      out.push(tag);
    }
    return out;
  }

  function toast(message, kind) {
    var node = document.createElement('div');
    node.className = 'va-toast' + (kind === 'error' ? ' va-toast--error' : '');
    node.textContent = message;
    dom.toasts.appendChild(node);
    setTimeout(function () {
      if (node.parentNode) node.parentNode.removeChild(node);
    }, kind === 'error' ? 5200 : 3200);
  }

  function trackMessage(code, status) {
    return TRACK_MESSAGES[code] || ('Could not save the track (' + (code || status) + ').');
  }

  /* ---------------------------------------------------------------- */
  /* transport                                                         */
  /* ---------------------------------------------------------------- */

  function api(path, options) {
    options = options || {};
    var headers = { Accept: 'application/json' };
    var token = options.token !== undefined ? options.token : state.token;
    if (token) headers.Authorization = 'Bearer ' + token;
    var init = {
      method: options.method || 'GET',
      headers: headers,
      mode: 'cors',
      credentials: 'omit'
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    var controller = typeof global.AbortController === 'function' ? new global.AbortController() : null;
    var timer = 0;
    if (controller) {
      init.signal = controller.signal;
      timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, REQUEST_TIMEOUT_MS);
    }
    function networkResult() {
      clearTimeout(timer);
      var timedOut = !!(controller && controller.signal && controller.signal.aborted);
      return { status: 0, data: null, network: true, timeout: timedOut };
    }
    return global.fetch(baseUrl() + path, init).then(function (response) {
      return response.text().then(function (raw) {
        clearTimeout(timer);
        var data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (e) { data = null; }
        return { status: response.status, data: data, network: false, timeout: false };
      }, networkResult);
    }, networkResult);
  }

  function authFailure(response) {
    if (response.status !== 401 && response.status !== 403) return false;
    lock('The admin session ended. Enter the secret again.');
    return true;
  }

  function setConn(connected) {
    dom.conn.className = 'va-conn ' + (connected ? 'is-on' : 'is-off');
    var label = dom.conn.querySelector('span');
    if (label) label.textContent = connected ? 'Connected' : 'Offline';
  }

  /* ---------------------------------------------------------------- */
  /* login / lock                                                      */
  /* ---------------------------------------------------------------- */

  function loginError(message) {
    if (!message) {
      dom.loginError.hidden = true;
      dom.loginError.textContent = '';
      return;
    }
    dom.loginError.hidden = false;
    dom.loginError.textContent = message;
  }

  function loginFailureMessage(response) {
    if (response.timeout) return LOGIN_MESSAGES.timeout;
    if (response.network) return LOGIN_MESSAGES.network;
    if (response.status === 403) return LOGIN_MESSAGES.forbidden;
    if (response.status === 401) return LOGIN_MESSAGES.unauthorized;
    if (response.status === 429) return LOGIN_MESSAGES.rateLimited;
    if (response.status === 503) return LOGIN_MESSAGES.unavailable;
    var code = response.status ? ' (HTTP ' + response.status + ')' : '';
    return 'پاسخ سرور مدیریت غیرمنتظره بود' + code + '. لطفاً دوباره تلاش کنید.';
  }

  function setLoginBusy(busy, label) {
    dom.loginSubmit.disabled = !!busy;
    dom.loginSubmit.textContent = busy ? (label || 'Unlocking…') : 'Unlock';
  }

  function showLogin(message) {
    dom.app.hidden = true;
    dom.login.hidden = false;
    setLoginBusy(false);
    loginError(message || '');
    setTimeout(function () {
      try { dom.secret.focus({ preventScroll: true }); } catch (e) {}
    }, 40);
  }

  function showApp() {
    loginError('');
    dom.login.hidden = true;
    dom.app.hidden = false;
    renderModuleNav();
    document.title = 'Control Room · Void';
    var tab = byId('va-tab-' + activeModuleId);
    for (var i = 0; i < loginListeners.length; i++) {
      try { loginListeners[i]({ authorized: true, module: activeModuleId }); } catch (e) {}
    }
    setTimeout(function () {
      try { if (tab) tab.focus({ preventScroll: true }); } catch (e) {}
    }, 30);
  }

  function lock(message) {
    clearToken();
    state.token = '';
    state.tracks = [];
    state.letters.rows = [];
    state.letters.total = 0;
    for (var i = 0; i < modules.length; i++) {
      modules[i].loaded = false;
      setCount(modules[i].id, null);
      if (typeof modules[i].reset === 'function') modules[i].reset();
    }
    if (dom.trackList) dom.trackList.textContent = '';
    for (var j = 0; j < loginListeners.length; j++) {
      try { loginListeners[j]({ authorized: false, module: activeModuleId }); } catch (e) {}
    }
    setConn(false);
    showLogin(message || 'Locked. Enter the secret to continue.');
  }

  function onLogin(event) {
    event.preventDefault();
    if (loginInFlight) return;
    var secret = dom.secret.value.trim();
    if (!secret) {
      loginError('Enter the admin secret.');
      dom.secret.focus();
      return;
    }
    if (/\s/.test(secret)) {
      loginError('The secret cannot contain spaces.');
      dom.secret.focus();
      return;
    }
    loginInFlight = true;
    setLoginBusy(true, 'Unlocking…');
    loginError('');
    api('/admin/session', { token: secret }).then(function (response) {
      loginInFlight = false;
      if (response.status === 200 && response.data && response.data.ok) {
        state.token = secret;
        writeToken(secret);
        dom.secret.value = '';
        setLoginBusy(false);
        showApp();
        loadAll();
        toast('Connected to the letters worker.');
        return;
      }
      setLoginBusy(false);
      loginError(loginFailureMessage(response));
      dom.secret.focus();
    });
  }

  function verifyStoredToken() {
    state.token = readToken();
    if (!state.token) {
      showLogin('');
      return;
    }
    dom.login.hidden = false;
    dom.app.hidden = true;
    loginInFlight = true;
    setLoginBusy(true, 'Verifying session…');
    api('/admin/session', { token: state.token }).then(function (response) {
      loginInFlight = false;
      if (response.status === 200 && response.data && response.data.ok) {
        showApp();
        loadAll();
        return;
      }
      if (response.status === 401 || response.status === 403) {
        clearToken();
        state.token = '';
      }
      showLogin(loginFailureMessage(response));
    });
  }

  function closeAdmin() {
    clearToken();
    state.token = '';
    root.hidden = true;
    document.body.classList.remove('void-admin-on');
    document.title = state.originTitle || document.title;
    try {
      var url = new URL(global.location.href);
      url.searchParams.delete('admin');
      global.history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch (e) {}
  }

  /* ---------------------------------------------------------------- */
  /* tabs                                                              */
  /* ---------------------------------------------------------------- */

  /* ---------------------------------------------------------------- */
  /* shell: modules and sections                                       */
  /* ---------------------------------------------------------------- */

  function sectionIdOf(moduleId) {
    var mod = moduleIndex[moduleId];
    if (!mod) return '';
    return activeSectionId[moduleId] || (mod.sections[0] && mod.sections[0].id) || '';
  }

  function ensureModuleDom(mod) {
    var panel = byId('va-panel-' + mod.id);
    if (!panel) {
      panel = document.createElement('section');
      panel.className = 'va-panel';
      panel.id = 'va-panel-' + mod.id;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', 'va-tab-' + mod.id);
      panel.hidden = true;
      var nav = document.createElement('div');
      nav.className = 'va-secnav';
      nav.id = 'va-secnav-' + mod.id;
      nav.setAttribute('role', 'tablist');
      nav.setAttribute('aria-label', mod.label + ' sections');
      panel.appendChild(nav);
      dom.app.appendChild(panel);
    }
    var handles = { panel: panel, sections: {} };
    for (var i = 0; i < mod.sections.length; i++) {
      var sec = mod.sections[i];
      var body = byId('va-sec-' + mod.id + '-' + sec.id);
      if (!body) {
        body = document.createElement('div');
        body.className = 'va-section';
        body.id = 'va-sec-' + mod.id + '-' + sec.id;
        body.setAttribute('role', 'region');
        body.setAttribute('aria-labelledby', 'va-sectab-' + mod.id + '-' + sec.id);
        body.hidden = true;
        panel.appendChild(body);
      }
      handles.sections[sec.id] = body;
    }
    return handles;
  }

  function registerModule(def) {
    if (!def || !def.id || moduleIndex[def.id]) return null;
    var mod = {
      id: def.id,
      label: def.label || def.id,
      icon: def.icon || '',
      sections: def.sections || [],
      enter: def.enter || null,
      reset: def.reset || null,
      perSection: !!def.perSection,
      count: null,
      countNode: null,
      loaded: false
    };
    if (!mod.sections.length) mod.sections = [{ id: 'main', label: mod.label }];
    modules.push(mod);
    moduleIndex[mod.id] = mod;
    activeSectionId[mod.id] = mod.sections[0].id;
    var handles = ensureModuleDom(mod);
    if (typeof def.mount === 'function') {
      try { def.mount(handles, shell); } catch (e) {
        toast('Module "' + mod.label + '" failed to initialise: ' + (e && e.message ? e.message : e), 'error');
      }
    }
    if (dom.modules) renderModuleNav();
    return mod;
  }

  function setCount(moduleId, value) {
    var mod = moduleIndex[moduleId];
    if (!mod || !mod.countNode) return;
    mod.count = value;
    mod.countNode.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
  }

  function renderModuleNav() {
    if (!dom.modules) return;
    dom.modules.textContent = '';
    for (var i = 0; i < modules.length; i++) {
      var mod = modules[i];
      var btn = document.createElement('button');
      btn.className = 'va-tab';
      btn.id = 'va-tab-' + mod.id;
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-controls', 'va-panel-' + mod.id);
      btn.setAttribute('aria-selected', mod.id === activeModuleId ? 'true' : 'false');
      btn.tabIndex = mod.id === activeModuleId ? 0 : -1;
      if (mod.icon) {
        var slot = document.createElement('span');
        slot.setAttribute('data-icon', mod.icon);
        btn.appendChild(slot);
      }
      btn.appendChild(document.createTextNode(mod.label));
      var count = document.createElement('span');
      count.className = 'va-tab__count';
      count.id = 'va-count-' + mod.id;
      count.textContent = '—';
      btn.appendChild(count);
      mod.countNode = count;
      if (mod.count !== null) setCount(mod.id, mod.count);
      dom.modules.appendChild(btn);
      if (mod.sections.length > 1) renderSectionNav(mod);
    }
    hydrateIcons(dom.modules);
  }

  function renderSectionNav(mod) {
    var host = byId('va-secnav-' + mod.id);
    if (!host) return;
    host.textContent = '';
    for (var i = 0; i < mod.sections.length; i++) {
      var sec = mod.sections[i];
      var on = sec.id === sectionIdOf(mod.id);
      var btn = document.createElement('button');
      btn.className = 'va-sectab' + (on ? ' is-on' : '');
      btn.id = 'va-sectab-' + mod.id + '-' + sec.id;
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-controls', 'va-sec-' + mod.id + '-' + sec.id);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.tabIndex = on ? 0 : -1;
      btn.textContent = sec.label;
      host.appendChild(btn);
    }
  }

  function showSection(moduleId) {
    var mod = moduleIndex[moduleId];
    if (!mod) return;
    var current = sectionIdOf(moduleId);
    for (var i = 0; i < mod.sections.length; i++) {
      var sec = mod.sections[i];
      var on = sec.id === current;
      var body = byId('va-sec-' + moduleId + '-' + sec.id);
      if (body) body.hidden = !on;
      var tab = byId('va-sectab-' + moduleId + '-' + sec.id);
      if (tab) {
        tab.classList.toggle('is-on', on);
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on ? 0 : -1;
      }
    }
  }

  function setSection(moduleId, sectionId, refresh) {
    var mod = moduleIndex[moduleId];
    if (!mod) return;
    var found = false;
    for (var i = 0; i < mod.sections.length; i++) if (mod.sections[i].id === sectionId) found = true;
    if (!found) return;
    activeSectionId[moduleId] = sectionId;
    showSection(moduleId);
    if (moduleId === activeModuleId) {
      writeRoute();
      enterSection(mod, refresh);
    }
  }

  function enterSection(mod, refresh) {
    if (!mod.enter) return;
    if (!refresh && mod.loaded && !mod.perSection) return;
    try { mod.enter(sectionIdOf(mod.id), !!refresh); } catch (e) {
      toast('This module failed to load: ' + (e && e.message ? e.message : e), 'error');
    }
    mod.loaded = true;
  }

  function setModule(moduleId, options) {
    var opts = options || {};
    if (!moduleIndex[moduleId]) moduleId = modules.length ? modules[0].id : '';
    if (!moduleId) return;
    activeModuleId = moduleId;
    for (var i = 0; i < modules.length; i++) {
      var mod = modules[i];
      var on = mod.id === activeModuleId;
      var tab = byId('va-tab-' + mod.id);
      if (tab) {
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on ? 0 : -1;
      }
      var panel = byId('va-panel-' + mod.id);
      if (panel) panel.hidden = !on;
      if (on) showSection(mod.id);
    }
    if (!opts.silent) writeRoute();
    var active = moduleIndex[activeModuleId];
    if (active) {
      showSection(active.id);
      enterSection(active, !!opts.refresh);
    }
  }

  function onModuleKey(event) {
    var keys = { ArrowRight: 1, ArrowLeft: 1, Home: 1, End: 1 };
    if (!keys[event.key]) return;
    event.preventDefault();
    var pos = 0;
    for (var i = 0; i < modules.length; i++) if (modules[i].id === activeModuleId) pos = i;
    if (event.key === 'ArrowRight') pos = (pos + 1) % modules.length;
    else if (event.key === 'ArrowLeft') pos = (pos - 1 + modules.length) % modules.length;
    else if (event.key === 'Home') pos = 0;
    else pos = modules.length - 1;
    setModule(modules[pos].id);
    var tab = byId('va-tab-' + modules[pos].id);
    if (tab) { try { tab.focus({ preventScroll: true }); } catch (e) { tab.focus(); } }
  }

  function onSectionKey(moduleId, event) {
    var keys = { ArrowRight: 1, ArrowLeft: 1, Home: 1, End: 1 };
    if (!keys[event.key]) return;
    var mod = moduleIndex[moduleId];
    if (!mod || mod.sections.length < 2) return;
    event.preventDefault();
    var current = sectionIdOf(moduleId);
    var pos = 0;
    for (var i = 0; i < mod.sections.length; i++) if (mod.sections[i].id === current) pos = i;
    if (event.key === 'ArrowRight') pos = (pos + 1) % mod.sections.length;
    else if (event.key === 'ArrowLeft') pos = (pos - 1 + mod.sections.length) % mod.sections.length;
    else if (event.key === 'Home') pos = 0;
    else pos = mod.sections.length - 1;
    var next = mod.sections[pos].id;
    setSection(moduleId, next);
    var tab = byId('va-sectab-' + moduleId + '-' + next);
    if (tab) { try { tab.focus({ preventScroll: true }); } catch (e) { tab.focus(); } }
  }

  function bindSectionNavs() {
    var navs = document.querySelectorAll('.va-secnav');
    for (var i = 0; i < navs.length; i++) {
      (function (nav) {
        var moduleId = nav.id.replace('va-secnav-', '');
        nav.addEventListener('click', function (event) {
          var tab = event.target && event.target.closest ? event.target.closest('.va-sectab') : null;
          if (!tab) return;
          setSection(moduleId, tab.id.replace('va-sectab-' + moduleId + '-', ''));
        });
        nav.addEventListener('keydown', function (event) { onSectionKey(moduleId, event); });
      })(navs[i]);
    }
  }

  /* #/module/section keeps refresh and a shared link on the same workspace. */
  function writeRoute() {
    if (!activeModuleId) return;
    try {
      var hash = '#admin/' + activeModuleId + '/' + sectionIdOf(activeModuleId);
      if (global.location.hash !== hash) global.history.replaceState(null, '', hash);
    } catch (e) {}
  }

  function readRoute() {
    var m = /^#admin\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?/i.exec(global.location.hash || '');
    if (!m) return null;
    var mod = moduleIndex[m[1]];
    if (!mod) return null;
    var section = m[2] ? null : '';
    for (var i = 0; i < mod.sections.length; i++) if (m[2] && mod.sections[i].id === m[2]) section = m[2];
    if (m[2] && !section) section = mod.sections[0].id;
    return { module: mod.id, section: section || sectionIdOf(mod.id) };
  }

  function applyRoute(options) {
    var route = readRoute();
    if (route) {
      activeSectionId[route.module] = route.section;
      setModule(route.module, { silent: true, refresh: !!(options && options.refresh) });
    } else {
      setModule(activeModuleId, { silent: true, refresh: !!(options && options.refresh) });
    }
    writeRoute();
  }

  function refreshCurrent() {
    var mod = moduleIndex[activeModuleId];
    if (mod) { enterSection(mod, true); return; }
    if (state.token) setModule(activeModuleId, { refresh: true });
  }

  /* Only the workspace on screen is fetched; the others load when opened. */
  function loadAll() {
    applyRoute({ refresh: true });
  }

  /* ---------------------------------------------------------------- */
  /* tracks                                                            */
  /* ---------------------------------------------------------------- */

  function findTrack(id) {
    for (var i = 0; i < state.tracks.length; i++) if (state.tracks[i].id === id) return state.tracks[i];
    return null;
  }

  function loadTracks() {
    var seq = ++trackSeq;
    dom.tracksList.classList.add('is-busy');
    api('/admin/tracks').then(function (response) {
      if (seq !== trackSeq) return;
      dom.tracksList.classList.remove('is-busy');
      if (response.network) {
        setConn(false);
        toast('Could not reach the worker.', 'error');
        return;
      }
      if (authFailure(response)) return;
      if (response.status === 200 && response.data && response.data.ok && Array.isArray(response.data.tracks)) {
        state.tracks = response.data.tracks;
        dom.tracksNote.hidden = true;
        renderTracks();
        setConn(true);
        return;
      }
      if (response.status === 503 && response.data && response.data.error === 'tracks_unavailable') {
        state.tracks = [];
        dom.tracksNote.hidden = false;
        dom.tracksNote.textContent = 'The tracks table is missing. Run migration 2026-10-30-admin-tracks.sql on the letters database, then press Refresh.';
        renderTracks();
        setConn(true);
        return;
      }
      toast('Could not load the playlist (' + response.status + ').', 'error');
    });
  }

  function renderTracks() {
    dom.trackList.textContent = '';
    setCount('music', state.tracks.length);
    dom.tracksEmpty.hidden = state.tracks.length > 0 || !dom.tracksNote.hidden;
    for (var i = 0; i < state.tracks.length; i++) {
      dom.trackList.appendChild(trackRow(state.tracks[i], i, state.tracks.length));
    }
  }

  function trackRow(track, index, total) {
    var li = document.createElement('li');
    li.className = 'va-track';
    li.setAttribute('data-id', track.id);

    var art = document.createElement('img');
    art.className = 'va-track__art';
    art.alt = '';
    art.loading = 'lazy';
    var fallback = cosmicUrl(track.title, track.id);
    art.src = mediaUrl(track.artwork_url) || fallback || '';
    art.addEventListener('error', function () {
      if (!fallback || art.src === fallback) return;
      art.src = fallback;
    });

    var main = document.createElement('div');
    main.className = 'va-track__main';

    var headline = document.createElement('div');
    headline.className = 'va-track__headline';
    var title = document.createElement('span');
    title.className = 'va-track__title';
    title.textContent = track.title || 'Untitled';
    var duration = document.createElement('span');
    duration.className = 'va-track__dur';
    duration.textContent = formatDuration(track.duration) || '—';
    headline.appendChild(title);
    headline.appendChild(duration);
    main.appendChild(headline);

    if (track.artist) {
      var artist = document.createElement('div');
      artist.className = 'va-track__artist';
      artist.textContent = track.artist;
      main.appendChild(artist);
    }

    var url = document.createElement('div');
    url.className = 'va-track__url';
    url.textContent = displayUrl(track.audio_url);
    url.title = track.audio_url || '';
    main.appendChild(url);

    if (track.tags && track.tags.length) {
      var tags = document.createElement('ul');
      tags.className = 'va-tags';
      for (var t = 0; t < track.tags.length; t++) {
        var tag = document.createElement('li');
        tag.className = 'va-tag';
        tag.textContent = track.tags[t];
        tags.appendChild(tag);
      }
      main.appendChild(tags);
    }

    var actions = document.createElement('div');
    actions.className = 'va-track__actions';
    actions.appendChild(actionButton('up', 'Move up', index === 0));
    actions.appendChild(actionButton('down', 'Move down', index === total - 1));
    actions.appendChild(actionButton('edit', 'Edit track', false));
    actions.appendChild(actionButton('delete', 'Delete track', false, 'is-danger'));

    li.appendChild(art);
    li.appendChild(main);
    li.appendChild(actions);
    return li;
  }

  function actionButton(action, label, disabled, extra) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'va-iconbtn' + (extra ? ' ' + extra : '');
    button.setAttribute('data-act', action);
    button.title = label;
    button.setAttribute('aria-label', label);
    button.disabled = !!disabled;
    button.appendChild(icon(action === 'delete' ? 'trash' : action));
    return button;
  }

  function onTrackListClick(event) {
    var target = event.target;
    var button = target && target.closest ? target.closest('button[data-act]') : null;
    if (!button || !dom.trackList.contains(button)) return;
    var row = button.closest('.va-track');
    if (!row) return;
    var id = row.getAttribute('data-id');
    var action = button.getAttribute('data-act');
    var track = findTrack(id);
    if (!track) return;
    if (action === 'edit') openTrackDialog(track);
    else if (action === 'delete') deleteTrack(track);
    else if (action === 'up' || action === 'down') moveTrack(id, action === 'up' ? -1 : 1);
  }

  function moveTrack(id, delta) {
    var index = -1;
    for (var i = 0; i < state.tracks.length; i++) {
      if (state.tracks[i].id === id) { index = i; break; }
    }
    var target = index + delta;
    if (index < 0 || target < 0 || target >= state.tracks.length) return;
    var moved = state.tracks.splice(index, 1)[0];
    state.tracks.splice(target, 0, moved);
    renderTracks();
    scheduleReorder();
    var next = null;
    for (var c = 0; c < dom.trackList.children.length; c++) {
      if (dom.trackList.children[c].getAttribute('data-id') === id) { next = dom.trackList.children[c]; break; }
    }
    if (next) {
      var buttons = next.querySelectorAll('button[data-act]');
      for (var b = 0; b < buttons.length; b++) {
        if (buttons[b].getAttribute('data-act') === (delta < 0 ? 'up' : 'down')) {
          try { buttons[b].focus({ preventScroll: true }); } catch (e) {}
          break;
        }
      }
    }
  }

  function scheduleReorder() {
    clearTimeout(reorderTimer);
    reorderTimer = setTimeout(saveOrder, 450);
  }

  function saveOrder() {
    var ids = [];
    for (var i = 0; i < state.tracks.length; i++) ids.push(state.tracks[i].id);
    api('/admin/tracks/reorder', { method: 'POST', body: { ids: ids } }).then(function (response) {
      if (response.network) {
        setConn(false);
        toast('Could not save the order. Check the connection.', 'error');
        return;
      }
      if (authFailure(response)) return;
      if (response.status === 200 && response.data && response.data.ok) {
        setConn(true);
        toast('Playlist order saved.');
        return;
      }
      if (response.status === 409 && response.data && response.data.error === 'incomplete_order') {
        toast('The playlist changed elsewhere. Reloading…', 'error');
        loadTracks();
        return;
      }
      toast('Could not save the order (' + response.status + ').', 'error');
      loadTracks();
    });
  }

  function deleteTrack(track) {
    askConfirm(
      'Delete track?',
      '“' + track.title + '” will leave the Golden Folder for every visitor. The audio file itself is untouched.',
      'Delete track',
      true
    ).then(function (confirmed) {
      if (!confirmed) return;
      api('/admin/tracks/' + encodeURIComponent(track.id), { method: 'DELETE' }).then(function (response) {
        if (response.network) {
          toast('Could not reach the worker.', 'error');
          return;
        }
        if (authFailure(response)) return;
        if (response.status === 200 && response.data && response.data.ok) {
          toast('Track removed.');
          loadTracks();
          return;
        }
        toast('Could not delete the track (' + response.status + ').', 'error');
      });
    });
  }

  /* ---- track editor ---- */

  function trackError(message) {
    if (!message) {
      dom.trackError.hidden = true;
      dom.trackError.textContent = '';
      return;
    }
    dom.trackError.hidden = false;
    dom.trackError.textContent = message;
  }

  function setTrackBusy(busy) {
    dom.trackSave.disabled = !!busy;
    dom.trackSave.textContent = busy ? 'Saving…' : 'Save track';
    dom.trackCancel.disabled = !!busy;
  }

  function openTrackDialog(track) {
    editingId = track ? track.id : null;
    dom.trackHeading.textContent = track ? 'Edit track' : 'Add track';
    dom.trTitle.value = track ? track.title || '' : '';
    dom.trArtist.value = track ? track.artist || '' : '';
    dom.trAudio.value = track ? track.audio_url || '' : '';
    dom.trArtwork.value = track ? track.artwork_url || '' : '';
    dom.trDuration.value = track && track.duration !== null && track.duration !== undefined
      ? formatDuration(track.duration)
      : '';
    dom.trTags.value = track && track.tags ? track.tags.join(', ') : '';
    pendingDomainAssignment = null;
    dom.trDomain.value = '';
    dom.trDomain.disabled = false;
    dom.trackDomainField.hidden = !!track;
    dom.trackDomainRetry.hidden = true;
    dom.trackDomainRetry.disabled = false;
    dom.trackDomainRetry.textContent = 'Retry domain assignment';
    trackError('');
    setTrackBusy(false);
    dom.artImg.hidden = true;
    dom.artOrb.hidden = false;
    dom.artCaption.textContent = 'Cosmic cover';
    if (!dom.trackDialog.open) dom.trackDialog.showModal();
    updatePreview();
    try {
      dom.trTitle.focus({ preventScroll: true });
      dom.trTitle.select();
    } catch (e) {}
  }

  function queuePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(updatePreview, 320);
  }

  function updatePreview() {
    clearTimeout(previewTimer);
    var seq = ++previewSeq;
    var title = dom.trTitle.value.trim();
    var audio = mediaUrl(dom.trAudio.value.trim());
    var custom = mediaUrl(dom.trArtwork.value.trim());
    var fallback = cosmicUrl(title || 'Void Galaxy', dom.trAudio.value.trim()) ||
      cosmicUrl(title || 'Void Galaxy', 'preview');

    function show(url, caption) {
      if (seq !== previewSeq) return;
      if (url) {
        dom.artImg.src = url;
        dom.artImg.hidden = false;
        dom.artOrb.hidden = true;
      } else {
        dom.artImg.hidden = true;
        dom.artOrb.hidden = false;
      }
      dom.artCaption.textContent = caption;
    }

    if (custom) { show(custom, 'Custom artwork'); return; }
    if (!audio) { show(fallback, 'Cosmic cover'); return; }
    show(fallback, 'Reading embedded cover…');
    var art = global.VoidArtwork;
    if (!art || typeof art.extractId3 !== 'function') { show(fallback, 'Cosmic cover'); return; }
    art.extractId3(audio).then(function (found) {
      if (seq !== previewSeq) return;
      if (found && found.url) show(found.url, 'Embedded cover');
      else show(fallback, 'Cosmic cover · no embedded artwork');
    }, function () {
      if (seq !== previewSeq) return;
      show(fallback, 'Cosmic cover · artwork not readable');
    });
  }

  function showPendingDomainFailure(message) {
    if (!pendingDomainAssignment) return;
    trackError('Track created, but ' + pendingDomainAssignment.domain.toUpperCase() + ' membership is not confirmed. ' + message);
    dom.trackDomainRetry.hidden = false;
    dom.trackDomainRetry.disabled = false;
    dom.trackDomainRetry.textContent = 'Retry domain assignment';
    dom.trackSave.disabled = true;
    dom.trackSave.textContent = 'Track saved';
    dom.trackCancel.disabled = false;
    dom.trDomain.disabled = true;
    loadTracks();
    loadDomainAdmin();
  }

  function assignPendingTrackDomain() {
    if (!pendingDomainAssignment) return;
    var pending = pendingDomainAssignment;
    if (!pending.trackId) {
      dom.trackDomainRetry.hidden = true;
      dom.trackSave.disabled = true;
      dom.trackSave.textContent = 'Finding saved Track...';
      api('/admin/tracks').then(function (lookup) {
        var tracks = lookup.data && lookup.data.tracks || [];
        var matches = lookup.status === 200 && lookup.data && lookup.data.ok ? tracks.filter(function (track) {
          return track.title === pending.title && track.artist === pending.artist && track.audio_url === pending.audio_url;
        }) : [];
        if (matches.length !== 1 || !matches[0].id) {
          showPendingDomainFailure('The saved Track could not be identified uniquely. Retry the lookup, or classify it later in Music domains.');
          return;
        }
        pending.trackId = matches[0].id;
        assignPendingTrackDomain();
      });
      return;
    }
    dom.trackDomainRetry.hidden = true;
    dom.trackDomainRetry.disabled = true;
    dom.trackSave.disabled = true;
    dom.trackSave.textContent = 'Assigning...';
    api('/admin/domain-classifications', {
      method: 'POST',
      body: { operation: 'add', items: [{ id: pending.trackId, domains: [pending.domain] }] }
    }).then(function (response) {
      if (response.status === 200 && response.data && response.data.ok && response.data.committed !== false) {
        return api('/admin/domain-tracks').then(function (check) {
          var tracks = check.data && check.data.tracks || [];
          var saved = check.status === 200 && check.data && check.data.ok && tracks.some(function (track) {
            return track.id === pending.trackId && Array.isArray(track.domains) && track.domains.indexOf(pending.domain) !== -1;
          });
          if (!saved) {
            showPendingDomainFailure('A fresh read did not confirm the membership. Retry is safe, or classify this Track later.');
            return;
          }
          pendingDomainAssignment = null;
          dom.trDomain.disabled = false;
          dom.trackDialog.close();
          toast('Track added and assigned to ' + pending.domain.toUpperCase() + '.');
          loadTracks();
          loadDomainAdmin();
        });
      }
      var message = response.network
        ? 'The connection failed. Retrying is safe.'
        : (response.status === 401 || response.status === 403)
          ? 'Admin access needs to be unlocked again before retrying.'
          : 'The Worker did not confirm the membership. You can retry or classify this Track later.';
      showPendingDomainFailure(message);
    });
  }

  function onTrackSubmit(event) {
    event.preventDefault();
    if (pendingDomainAssignment) { assignPendingTrackDomain(); return; }
    var payload = {
      title: dom.trTitle.value.trim(),
      artist: dom.trArtist.value.trim(),
      audio_url: dom.trAudio.value.trim(),
      artwork_url: dom.trArtwork.value.trim(),
      duration: dom.trDuration.value.trim(),
      tags: splitTags(dom.trTags.value)
    };
    if (!payload.title) {
      trackError('Add a title.');
      dom.trTitle.focus();
      return;
    }
    if (!payload.audio_url) {
      trackError('Add the audio URL.');
      dom.trAudio.focus();
      return;
    }
    var path = editingId ? '/admin/tracks/' + encodeURIComponent(editingId) : '/admin/tracks';
    var method = editingId ? 'PUT' : 'POST';
    trackError('');
    setTrackBusy(true);
    api(path, { method: method, body: payload }).then(function (response) {
      setTrackBusy(false);
      if (response.network) {
        trackError('Could not reach the worker. Check the connection.');
        return;
      }
      if (response.status === 401 || response.status === 403) {
        dom.trackDialog.close();
        lock('The admin session ended. Enter the secret again.');
        return;
      }
      if ((response.status === 200 || response.status === 201) && response.data && response.data.ok) {
        if (!editingId && dom.trDomain.value) {
          var createdTrack = response.data.track || {};
          pendingDomainAssignment = {
            trackId: createdTrack.id || response.data.id || response.data.track_id || null,
            title: payload.title,
            artist: payload.artist,
            audio_url: payload.audio_url,
            domain: dom.trDomain.value
          };
          dom.trDomain.disabled = true;
          assignPendingTrackDomain();
          return;
        }
        dom.trackDialog.close();
        toast(editingId ? 'Track updated.' : 'Track added. Classify it later in Music domains if needed.');
        loadTracks();
        if (!editingId) loadDomainAdmin();
        return;
      }
      var code = response.data && response.data.error;
      if (response.status === 503 && code === 'tracks_unavailable') {
        trackError(TRACK_MESSAGES.tracks_unavailable);
        return;
      }
      trackError(trackMessage(code, response.status));
    });
  }

  /* ---------------------------------------------------------------- */
  /* letters                                                           */
  /* ---------------------------------------------------------------- */

  function lettersPath() {
    var l = state.letters;
    var parts = ['limit=' + l.limit, 'page=' + l.page, 'sort=' + l.sort, 'order=' + l.order];
    if (l.q) parts.push('q=' + encodeURIComponent(l.q));
    if (l.lang) parts.push('lang=' + encodeURIComponent(l.lang));
    if (l.status && l.status !== 'all') parts.push('status=' + encodeURIComponent(l.status));
    return '/admin/letters?' + parts.join('&');
  }

  function setLettersBusy(busy) {
    dom.panelLetters.setAttribute('aria-busy', busy ? 'true' : 'false');
    dom.tableWrap.classList.toggle('is-busy', !!busy);
  }

  function loadLetters() {
    var seq = ++letterSeq;
    setLettersBusy(true);
    api(lettersPath()).then(function (response) {
      if (seq !== letterSeq) return;
      setLettersBusy(false);
      if (response.network) {
        setConn(false);
        toast('Could not reach the worker.', 'error');
        return;
      }
      if (authFailure(response)) return;
      if (response.status === 200 && response.data && response.data.ok && Array.isArray(response.data.letters)) {
        state.letters.rows = response.data.letters;
        state.letters.total = Number(response.data.total) || 0;
        state.letters.page = Number(response.data.page) || 0;
        state.letters.hasMore = !!response.data.has_more;
        renderLetters();
        setConn(true);
        return;
      }
      toast('Could not load letters (' + response.status + ').', 'error');
    });
  }

  function cell(text) {
    var td = document.createElement('td');
    if (text !== undefined) td.textContent = text;
    return td;
  }

  function renderLetters() {
    dom.letterRows.textContent = '';
    setCount('letters', state.letters.total);
    var summary = byId('va-letters-summary');
    if (summary) {
      summary.textContent = state.letters.total
        ? state.letters.total + (state.letters.total === 1 ? ' letter' : ' letters') +
          ' in this filter. Deleting one letter never reveals who wrote it.'
        : 'No letters match this filter.';
    }
    dom.lettersTotal.textContent = state.letters.total
      ? state.letters.total + (state.letters.total === 1 ? ' letter' : ' letters')
      : '';
    dom.lettersEmpty.hidden = state.letters.rows.length > 0;
    for (var i = 0; i < state.letters.rows.length; i++) {
      dom.letterRows.appendChild(letterRow(state.letters.rows[i]));
    }
    var pages = Math.max(1, Math.ceil(state.letters.total / state.letters.limit));
    dom.pageInfo.textContent = 'Page ' + (state.letters.page + 1) + ' of ' + pages;
    dom.prev.disabled = state.letters.page <= 0;
    dom.next.disabled = !state.letters.hasMore;
    updateSortIndicators();
  }

  function letterRow(letter) {
    var tr = document.createElement('tr');
    tr.setAttribute('data-id', letter.id);

    var statusCell = cell();
    var pill = document.createElement('span');
    var expired = letter.status === 'expired';
    pill.className = 'va-pill ' + (expired ? 'va-pill--expired' : 'va-pill--active');
    pill.textContent = expired ? 'Expired' : 'Active';
    statusCell.appendChild(pill);

    var idCell = cell();
    var idWrap = document.createElement('div');
    idWrap.className = 'va-idcell';
    var idText = document.createElement('code');
    idText.className = 'va-id';
    idText.textContent = shortId(letter.id);
    idText.title = letter.id;
    var copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'va-iconbtn va-copy';
    copy.setAttribute('data-copy', letter.id);
    copy.title = 'Copy letter ID';
    copy.setAttribute('aria-label', 'Copy letter ID');
    copy.appendChild(icon('copy'));
    idWrap.appendChild(idText);
    idWrap.appendChild(copy);
    idCell.appendChild(idWrap);

    var langCell = cell();
    if (letter.lang) {
      var lang = document.createElement('span');
      lang.className = 'va-lang';
      lang.textContent = String(letter.lang).toUpperCase();
      langCell.appendChild(lang);
    } else {
      langCell.textContent = '—';
    }

    var msgCell = cell();
    var body = typeof letter.body === 'string' ? letter.body : '';
    var msg = document.createElement('div');
    msg.className = 'va-msg' + (body.length > 140 ? ' is-clamped' : '');
    msg.setAttribute('dir', 'auto');
    msg.textContent = body;
    msgCell.appendChild(msg);
    if (body.length > 140) {
      var more = document.createElement('button');
      more.type = 'button';
      more.className = 'va-msg__more';
      more.textContent = 'Show full message';
      more.addEventListener('click', function () {
        var expanded = !msg.classList.toggle('is-clamped');
        more.textContent = expanded ? 'Show less' : 'Show full message';
      });
      msgCell.appendChild(more);
    }

    var actionCell = cell();
    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'va-iconbtn is-danger';
    del.setAttribute('data-del', letter.id);
    del.title = 'Delete letter';
    del.setAttribute('aria-label', 'Delete letter');
    del.appendChild(icon('trash'));
    actionCell.appendChild(del);

    tr.appendChild(statusCell);
    tr.appendChild(idCell);
    tr.appendChild(cell(fmtTime(letter.created_at)));
    tr.appendChild(cell(fmtTime(letter.expires_at)));
    tr.appendChild(langCell);
    tr.appendChild(msgCell);
    tr.appendChild(actionCell);
    return tr;
  }

  function updateSortIndicators() {
    for (var i = 0; i < sortButtons.length; i++) {
      var button = sortButtons[i];
      var active = button.getAttribute('data-sort') === state.letters.sort;
      button.classList.toggle('is-active', active);
      var mark = button.querySelector('span');
      if (mark) mark.textContent = active ? (state.letters.order === 'asc' ? '↑' : '↓') : '';
    }
  }

  function onSortClick(event) {
    var button = event.currentTarget;
    var sort = button.getAttribute('data-sort');
    var letters = state.letters;
    if (letters.sort === sort) {
      letters.order = letters.order === 'asc' ? 'desc' : 'asc';
    } else {
      letters.sort = sort;
      letters.order = sort === 'id' ? 'asc' : 'desc';
    }
    letters.page = 0;
    loadLetters();
  }

  function applySearch() {
    clearTimeout(searchTimer);
    var next = dom.q.value.trim();
    if (next === state.letters.q) return;
    state.letters.q = next;
    state.letters.page = 0;
    loadLetters();
  }

  function copyText(text) {
    if (global.navigator.clipboard && typeof global.navigator.clipboard.writeText === 'function') {
      global.navigator.clipboard.writeText(text).then(function () {
        toast('Letter ID copied.');
      }, function () {
        toast('Could not copy the ID.', 'error');
      });
      return;
    }
    try {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      toast(ok ? 'Letter ID copied.' : 'Could not copy the ID.', ok ? undefined : 'error');
    } catch (e) {
      toast('Could not copy the ID.', 'error');
    }
  }

  function onLetterRowsClick(event) {
    var target = event.target;
    var copy = target && target.closest ? target.closest('button[data-copy]') : null;
    if (copy) {
      copyText(copy.getAttribute('data-copy'));
      return;
    }
    var del = target && target.closest ? target.closest('button[data-del]') : null;
    if (del) {
      var row = del.closest('tr');
      if (row) deleteLetter(row.getAttribute('data-id'));
    }
  }

  function deleteLetter(id) {
    askConfirm(
      'Delete letter?',
      'This removes the letter permanently; its share link stops working immediately.',
      'Delete letter',
      true
    ).then(function (confirmed) {
      if (!confirmed) return;
      api('/admin/letters/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (response) {
        if (response.network) {
          toast('Could not reach the worker.', 'error');
          return;
        }
        if (authFailure(response)) return;
        if (response.status === 200 && response.data && response.data.ok) {
          toast(response.data.deleted ? 'Letter deleted.' : 'That letter was already gone.');
          loadLetters();
          return;
        }
        toast('Could not delete the letter (' + response.status + ').', 'error');
      });
    });
  }

  /* ---- nuclear reset ---- */

  function openReset() {
    dom.resetInput.value = '';
    dom.resetOk.disabled = true;
    dom.resetOk.textContent = 'Reset galaxy';
    dom.resetError.hidden = true;
    if (!dom.resetDialog.open) dom.resetDialog.showModal();
    setTimeout(function () {
      try { dom.resetInput.focus({ preventScroll: true }); } catch (e) {}
    }, 30);
  }

  function onResetSubmit() {
    if (dom.resetInput.value !== RESET_WORD) return;
    dom.resetOk.disabled = true;
    dom.resetOk.textContent = 'Resetting…';
    dom.resetError.hidden = true;
    api('/admin/letters/clear', { method: 'POST', body: { all: true, confirm: RESET_WORD } }).then(function (response) {
      dom.resetOk.textContent = 'Reset galaxy';
      if (response.network) {
        dom.resetError.hidden = false;
        dom.resetError.textContent = 'Could not reach the worker. Check the connection.';
        dom.resetOk.disabled = false;
        return;
      }
      if (response.status === 401 || response.status === 403) {
        dom.resetDialog.close();
        lock('The admin session ended. Enter the secret again.');
        return;
      }
      if (response.status === 200 && response.data && response.data.ok) {
        dom.resetDialog.close();
        var removed = Number(response.data.letters_deleted) || 0;
        toast('Galaxy reset. ' + removed + (removed === 1 ? ' letter' : ' letters') + ' removed.');
        state.letters.page = 0;
        loadLetters();
        return;
      }
      dom.resetError.hidden = false;
      dom.resetError.textContent = 'Reset failed (' + response.status + ').';
      dom.resetOk.disabled = false;
    });
  }

  /* ---- reusable confirmation ---- */

  function askConfirm(title, text, label, danger) {
    dom.confirmHeading.textContent = title;
    dom.confirmText.textContent = text;
    dom.confirmOk.textContent = label;
    dom.confirmOk.className = 'va-btn ' + (danger ? 'va-btn--danger' : 'va-btn--primary');
    if (dom.confirmDialog.open) dom.confirmDialog.close();
    dom.confirmDialog.showModal();
    return new Promise(function (resolve) { confirmResolve = resolve; });
  }

  function settleConfirm(value) {
    var resolve = confirmResolve;
    confirmResolve = null;
    if (dom.confirmDialog.open) dom.confirmDialog.close();
    if (resolve) resolve(value);
  }

  /* ---- reusable prompt: same dialog language, caller-supplied body ---- */

  var promptDialog = null;

  function ensurePromptDialog() {
    if (promptDialog) return promptDialog;
    promptDialog = document.createElement('dialog');
    promptDialog.className = 'va-dialog va-dialog--sm';
    var head = document.createElement('div');
    head.className = 'va-dialog__head';
    var heading = document.createElement('h2');
    head.appendChild(heading);
    var body = document.createElement('div');
    body.className = 'va-dialog__body';
    var foot = document.createElement('div');
    foot.className = 'va-dialog__foot';
    var cancel = document.createElement('button');
    cancel.className = 'va-btn';
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    var ok = document.createElement('button');
    ok.className = 'va-btn va-btn--primary';
    ok.type = 'button';
    foot.appendChild(cancel);
    foot.appendChild(ok);
    promptDialog.appendChild(head);
    promptDialog.appendChild(body);
    promptDialog.appendChild(foot);
    cancel.addEventListener('click', function () { promptDialog.close(); });
    promptDialog.__heading = heading;
    promptDialog.__body = body;
    promptDialog.__ok = ok;
    (root || document.body).appendChild(promptDialog);
    return promptDialog;
  }

  function askPrompt(title, node, label) {
    var dlg = ensurePromptDialog();
    dlg.__heading.textContent = title;
    dlg.__body.textContent = '';
    dlg.__body.appendChild(node);
    dlg.__ok.textContent = label || 'Confirm';
    if (dlg.open) dlg.close();
    dlg.showModal();
    var first = node.querySelector('input, textarea, select');
    if (first) {
      window.setTimeout(function () {
        try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); }
      }, 40);
    }
    return new Promise(function (resolve) {
      function accept() {
        dlg.__ok.removeEventListener('click', accept);
        dlg.removeEventListener('close', close);
        resolve(true);
        dlg.close();
      }
      function close() {
        dlg.__ok.removeEventListener('click', accept);
        dlg.removeEventListener('close', close);
        resolve(false);
      }
      dlg.__ok.addEventListener('click', accept);
      dlg.addEventListener('close', close);
    });
  }

  /* ---------------------------------------------------------------- */
  /* shell                                                             */
  /* ---------------------------------------------------------------- */

  var TEMPLATE = [
    '<div class="va-stars" aria-hidden="true"></div>',
    '<div class="va-shell">',
    '  <header class="va-top">',
    '    <div class="va-brand">',
    '      <span class="va-brand__orb" aria-hidden="true"></span>',
    '      <span class="va-brand__text"><strong>Void</strong><span>Control Room</span></span>',
    '    </div>',
    '    <div class="va-top__right">',
    '      <span class="va-conn" id="va-conn" title="Worker connection"><i></i><span>Not connected</span></span>',
    '      <button class="va-iconbtn" id="va-refresh" type="button" title="Refresh" aria-label="Refresh"><span data-icon="refresh"></span></button>',
    '      <button class="va-iconbtn" id="va-lock" type="button" title="Lock session" aria-label="Lock session"><span data-icon="lock"></span></button>',
    '      <button class="va-iconbtn" id="va-close" type="button" title="Close admin" aria-label="Close admin"><span data-icon="close"></span></button>',
    '    </div>',
    '  </header>',
    '  <section class="va-login" id="va-login" hidden>',
    '    <form class="va-login__card" id="va-login-form" novalidate>',
    '      <span class="va-login__orb" aria-hidden="true"></span>',
    '      <h1>Enter the control room</h1>',
    '      <p>This dashboard manages the Golden Folder playlist and the galaxy\u2019s letters. The secret is verified by the letters worker and kept in this tab\u2019s session memory only.</p>',
    '      <label class="va-field" for="va-secret"><span>Admin secret</span>',
    '        <span class="va-field__wrap">',
    '          <input id="va-secret" type="password" name="secret" autocomplete="current-password" spellcheck="false" minlength="16" placeholder="\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022">',
    '          <button class="va-reveal" id="va-reveal" type="button" aria-label="Show secret" aria-pressed="false">Show</button>',
    '        </span>',
    '      </label>',
    '      <p class="va-login__error" id="va-login-error" role="alert" dir="auto" hidden></p>',
    '      <button class="va-btn va-btn--primary va-login__submit" id="va-login-submit" type="submit">Unlock</button>',
    '    </form>',
    '  </section>',
    '  <section class="va-app" id="va-app" hidden aria-label="Admin dashboard">',
    '    <div class="va-tabs" id="va-modules" role="tablist" aria-label="Admin modules"></div>',
    '    <section class="va-panel" id="va-panel-music" role="tabpanel" aria-labelledby="va-tab-music">',
    '      <div class="va-secnav" id="va-secnav-music" role="tablist" aria-label="Music sections"></div>',
    '      <div class="va-section" id="va-sec-music-tracks" role="region" aria-labelledby="va-sectab-music-tracks">',
    '      <div class="va-panelhead">',
    '        <div>',
    '          <h2>Golden Folder playlist</h2>',
    '          <p>Every visitor sees this list. Use an absolute <code>https://</code> stream or a path relative to the site; the order here is the order visitors see.</p>',
    '        </div>',
    '        <button class="va-btn va-btn--primary" id="va-add-track" type="button"><span data-icon="plus"></span>Add track</button>',
    '      </div>',
    '      <div class="va-note" id="va-tracks-note" hidden></div>',
    '      <ul class="va-tracks" id="va-track-list" aria-label="Playlist tracks"></ul>',
    '      <p class="va-empty" id="va-tracks-empty" hidden>No tracks in the playlist. Add the first one.</p>',
    '      </div>',
    '      <div class="va-section va-domains" id="va-sec-music-domains" role="region" aria-labelledby="va-sectab-music-domains" hidden>',
    '        <div class="va-domains__head"><div><h3 id="va-domains-title">Music domains</h3><p id="va-domains-readiness" role="status">Checking domain readiness…</p></div><button class="va-btn" id="va-domains-refresh" type="button">Refresh domains</button></div>',
    '        <div id="va-domains-tracks" class="va-domains__tracks"></div>',
    '        <button class="va-btn va-btn--primary" id="va-domains-save" type="button">Save classifications</button>',
    '        <p class="va-hint">Classification is always manual: nothing here assigns a domain on its own.</p>',
    '      </div>',
    '      <div class="va-section va-domains" id="va-sec-music-audit" role="region" aria-labelledby="va-sectab-music-audit" hidden>',
    '        <div class="va-domains__head"><div><h3>Release gate</h3><p id="va-domains-unclassified"></p></div><button class="va-btn" id="va-domains-accept" type="button" hidden>Accept exact unclassified snapshot…</button></div>',
    '        <details open><summary>Domain audit history</summary><ol id="va-domains-audit"></ol></details>',
    '      </div>',

    '    </section>',
    '    <section class="va-panel" id="va-panel-letters" role="tabpanel" aria-labelledby="va-tab-letters" hidden>',
    '      <div class="va-secnav" id="va-secnav-letters" role="tablist" aria-label="Letters sections"></div>',
    '      <div class="va-section" id="va-sec-letters-messages" role="region" aria-labelledby="va-sectab-letters-messages">',
    '      <div class="va-panelhead">',
    '        <div>',
    '          <h2>Letters to the galaxy</h2>',
    '          <p>Active and expired messages. Search, sort, read in full, or delete one.</p>',
    '        </div>',
    '      </div>',
    '      <div class="va-toolbar">',
    '        <label class="va-search" for="va-q"><span class="va-sr">Search letters</span><span data-icon="search"></span><input id="va-q" type="search" maxlength="120" autocomplete="off" placeholder="Search text or paste a 32-character ID"></label>',
    '        <label class="va-select"><span>Language</span><select id="va-lang"><option value="">All</option><option value="fa">Persian</option><option value="en">English</option></select></label>',
    '        <label class="va-select"><span>Status</span><select id="va-status"><option value="all">All</option><option value="active">Active</option><option value="expired">Expired</option></select></label>',
    '        <span class="va-toolbar__count" id="va-letters-total"></span>',
    '      </div>',
    '      <div class="va-table-wrap" id="va-table-wrap">',
    '        <table class="va-table">',
    '          <thead><tr>',
    '            <th scope="col">Status</th>',
    '            <th scope="col"><button class="va-sort" type="button" data-sort="id">ID<span></span></button></th>',
    '            <th scope="col"><button class="va-sort" type="button" data-sort="created">Created<span></span></button></th>',
    '            <th scope="col"><button class="va-sort" type="button" data-sort="expires">Expires<span></span></button></th>',
    '            <th scope="col">Lang</th>',
    '            <th scope="col">Message</th>',
    '            <th scope="col"><span class="va-sr">Actions</span></th>',
    '          </tr></thead>',
    '          <tbody id="va-letter-rows"></tbody>',
    '        </table>',
    '        <p class="va-empty" id="va-letters-empty" hidden>No letters match this filter.</p>',
    '      </div>',
    '      <div class="va-pager">',
    '        <button class="va-btn" id="va-prev" type="button" disabled>\u2190 Previous</button>',
    '        <span id="va-page-info">Page 1 of 1</span>',
    '        <button class="va-btn" id="va-next" type="button" disabled>Next \u2192</button>',
    '      </div>',
    '      </div>',
    '      <div class="va-section" id="va-sec-letters-moderation" role="region" aria-labelledby="va-sectab-letters-moderation" hidden>',
    '        <div class="va-panelhead"><div><h2>Moderation</h2><p>Deletion is immediate and irreversible. Nothing here changes what a visitor can submit.</p></div></div>',
    '        <div class="va-cards">',
    '          <div class="va-card"><h3>One letter</h3><p>Use the delete control on a row in Messages. The sender hash stays salted, so a letter cannot be traced back to a person.</p><button class="va-btn" id="va-goto-messages" type="button">Open Messages</button></div>',
    '          <div class="va-card va-card--danger"><h3>Whole galaxy</h3><p>Clears every letter and vote in the database. Visitor counts are never touched.</p><button class="va-btn va-btn--danger-ghost" id="va-reset" type="button"><span data-icon="reset"></span>Reset galaxy\u2026</button></div>',
    '        </div>',
    '        <p class="va-note" id="va-letters-summary" role="status"></p>',
    '      </div>',
    '    </section>',
    '  </section>',
    '  <footer class="va-foot">Session-only access \u00b7 the secret never enters the URL or local storage</footer>',
    '</div>',
    '<dialog class="va-dialog" id="va-track-dialog" aria-labelledby="va-track-heading">',
    '  <form class="va-form" id="va-track-form" novalidate>',
    '    <div class="va-dialog__head">',
    '      <h2 id="va-track-heading">Add track</h2>',
    '      <button class="va-iconbtn" id="va-track-x" type="button" aria-label="Close"><span data-icon="close"></span></button>',
    '    </div>',
    '    <div class="va-form__grid">',
    '      <div class="va-artpreview">',
    '        <div class="va-artpreview__frame"><img id="va-art-img" alt="" hidden><span class="va-artpreview__orb" id="va-art-orb" aria-hidden="true"></span></div>',
    '        <small id="va-art-caption">Cosmic cover</small>',
    '      </div>',
    '      <div class="va-form__fields">',
    '        <label class="va-field va-field--wide" for="va-tr-title"><span>Title</span><input id="va-tr-title" type="text" maxlength="160" required autocomplete="off"></label>',
    '        <label class="va-field va-field--wide" for="va-tr-artist"><span>Artist</span><input id="va-tr-artist" type="text" maxlength="160" autocomplete="off"></label>',
    '        <label class="va-field va-field--wide" for="va-tr-audio"><span>Audio URL</span><input id="va-tr-audio" type="text" maxlength="2048" required autocomplete="off" spellcheck="false" placeholder="https://\u2026 or ./audio/track.mp3"></label>',
    '        <label class="va-field va-field--wide" for="va-tr-artwork"><span>Artwork URL <em>optional</em></span><input id="va-tr-artwork" type="text" maxlength="2048" autocomplete="off" spellcheck="false" placeholder="Empty = embedded cover, then cosmic cover"></label>',
    '        <label class="va-field" for="va-tr-duration"><span>Duration</span><input id="va-tr-duration" type="text" maxlength="8" autocomplete="off" placeholder="3:45"></label>',
    '        <label class="va-field" for="va-tr-tags"><span>Tags</span><input id="va-tr-tags" type="text" maxlength="300" autocomplete="off" placeholder="calm, piano"></label>',
    '        <label class="va-field va-field--wide" id="va-track-domain-field" for="va-tr-domain"><span>Music domain <em>optional</em></span><select id="va-tr-domain"><option value="">No domain (classify later)</option><option value="inner">INNER</option><option value="flow">FLOW</option><option value="beyond">BEYOND</option></select></label>',
    '        <p class="va-form__error" id="va-track-error" role="alert" hidden></p>',
    '        <button class="va-btn" id="va-track-domain-retry" type="button" hidden>Retry domain assignment</button>',
    '      </div>',
    '    </div>',
    '    <div class="va-dialog__foot">',
    '      <button class="va-btn" id="va-track-cancel" type="button">Cancel</button>',
    '      <button class="va-btn va-btn--primary" id="va-track-save" type="submit">Save track</button>',
    '    </div>',
    '  </form>',
    '</dialog>',
    '<dialog class="va-dialog va-dialog--sm" id="va-confirm-dialog" aria-labelledby="va-confirm-heading">',
    '  <div class="va-dialog__head"><h2 id="va-confirm-heading">Delete?</h2></div>',
    '  <div class="va-dialog__body"><p id="va-confirm-text"></p></div>',
    '  <div class="va-dialog__foot">',
    '    <button class="va-btn" id="va-confirm-cancel" type="button">Cancel</button>',
    '    <button class="va-btn va-btn--danger" id="va-confirm-ok" type="button">Delete</button>',
    '  </div>',
    '</dialog>',
    '<dialog class="va-dialog va-dialog--sm va-dialog--danger" id="va-reset-dialog" aria-labelledby="va-reset-heading">',
    '  <div class="va-dialog__head"><h2 id="va-reset-heading">Nuclear Galaxy Reset</h2><button class="va-iconbtn" id="va-reset-x" type="button" aria-label="Close"><span data-icon="close"></span></button></div>',
    '  <div class="va-dialog__body">',
    '    <div class="va-warning"><span data-icon="reset"></span><span>This permanently deletes <strong>every letter</strong>, every submission record and the legacy sender ledger. The global hourly abuse counter stays intact. There is no undo.</span></div>',
    '    <label class="va-field" for="va-reset-input"><span>Type <code>RESET GALAXY</code> to confirm</span><input id="va-reset-input" type="text" autocomplete="off" spellcheck="false" placeholder="RESET GALAXY"></label>',
    '    <p class="va-form__error" id="va-reset-error" role="alert" hidden></p>',
    '  </div>',
    '  <div class="va-dialog__foot">',
    '    <button class="va-btn" id="va-reset-cancel" type="button">Cancel</button>',
    '    <button class="va-btn va-btn--danger" id="va-reset-ok" type="button" disabled>Reset galaxy</button>',
    '  </div>',
    '</dialog>',
    '<div class="va-toasts" id="va-toasts" aria-live="polite" aria-atomic="false"></div>'
  ].join('\n');

  function cacheDom() {
    dom.conn = byId('va-conn');
    dom.refresh = byId('va-refresh');
    dom.lock = byId('va-lock');
    dom.close = byId('va-close');
    dom.login = byId('va-login');
    dom.loginForm = byId('va-login-form');
    dom.secret = byId('va-secret');
    dom.reveal = byId('va-reveal');
    dom.loginError = byId('va-login-error');
    dom.loginSubmit = byId('va-login-submit');
    dom.app = byId('va-app');
    dom.modules = byId('va-modules');
    dom.panelLetters = byId('va-panel-letters');
    dom.tracksNote = byId('va-tracks-note');
    dom.trackList = byId('va-track-list');
    dom.tracksList = dom.trackList;
    dom.tracksEmpty = byId('va-tracks-empty');
    dom.addTrack = byId('va-add-track');
    dom.q = byId('va-q');
    dom.lang = byId('va-lang');
    dom.status = byId('va-status');
    dom.lettersTotal = byId('va-letters-total');
    dom.tableWrap = byId('va-table-wrap');
    dom.letterRows = byId('va-letter-rows');
    dom.lettersEmpty = byId('va-letters-empty');
    dom.pageInfo = byId('va-page-info');
    dom.prev = byId('va-prev');
    dom.next = byId('va-next');
    dom.reset = byId('va-reset');
    dom.trackDialog = byId('va-track-dialog');
    dom.trackForm = byId('va-track-form');
    dom.trackHeading = byId('va-track-heading');
    dom.trackX = byId('va-track-x');
    dom.trackCancel = byId('va-track-cancel');
    dom.trackSave = byId('va-track-save');
    dom.trackError = byId('va-track-error');
    dom.trackDomainField = byId('va-track-domain-field');
    dom.trackDomainRetry = byId('va-track-domain-retry');
    dom.trDomain = byId('va-tr-domain');
    dom.trTitle = byId('va-tr-title');
    dom.trArtist = byId('va-tr-artist');
    dom.trAudio = byId('va-tr-audio');
    dom.trArtwork = byId('va-tr-artwork');
    dom.trDuration = byId('va-tr-duration');
    dom.trTags = byId('va-tr-tags');
    dom.artImg = byId('va-art-img');
    dom.artOrb = byId('va-art-orb');
    dom.artCaption = byId('va-art-caption');
    dom.confirmDialog = byId('va-confirm-dialog');
    dom.confirmHeading = byId('va-confirm-heading');
    dom.confirmText = byId('va-confirm-text');
    dom.confirmOk = byId('va-confirm-ok');
    dom.confirmCancel = byId('va-confirm-cancel');
    dom.resetDialog = byId('va-reset-dialog');
    dom.resetInput = byId('va-reset-input');
    dom.resetOk = byId('va-reset-ok');
    dom.resetCancel = byId('va-reset-cancel');
    dom.resetX = byId('va-reset-x');
    dom.resetError = byId('va-reset-error');
    dom.toasts = byId('va-toasts');
    sortButtons = dom.panelLetters.querySelectorAll('.va-sort');
  }

  function loadDomainAdmin() {
    var host=byId('va-domains-tracks'), ready=byId('va-domains-readiness'); if(!host||!ready)return;
    Promise.all([api('/admin/domain-readiness'),api('/admin/domain-tracks'),api('/admin/domain-audit')]).then(function(rs){
      var rr=rs[0],tr=rs[1],au=rs[2];if(rr.status!==200||!rr.data||!rr.data.ok||tr.status!==200||!tr.data||!tr.data.ok){ready.textContent='Music domains unavailable. Apply migration 2026-11-12-music-domains.sql and enable the feature flag.';host.textContent='';return;}
      var snap=rr.data;ready.textContent='Readiness: '+(snap.ready?'ready':'incomplete')+' · state '+snap.state_version+' · '+snap.unclassified.length+' unclassified';
      var un=byId('va-domains-unclassified');un.textContent=snap.unclassified.length?'Unclassified: '+snap.unclassified.map(function(x){return x.title+' ('+x.id+')';}).join(', '):'All tracks have domain classifications.';
      var accept=byId('va-domains-accept');accept.hidden=!snap.unclassified.length;accept.dataset.version=String(snap.state_version);
      host.textContent='';(tr.data.tracks||[]).forEach(function(t){var row=document.createElement('fieldset');row.className='va-domains__row';row.dataset.id=t.id;var legend=document.createElement('legend');legend.textContent=t.title+' · '+t.id;row.appendChild(legend);['inner','flow','beyond'].forEach(function(d){var label=document.createElement('label'),box=document.createElement('input');box.type='checkbox';box.value=d;box.checked=t.domains.includes(d);label.append(box,document.createTextNode(d.toUpperCase()));row.appendChild(label);});host.appendChild(row);});
      var list=byId('va-domains-audit');list.textContent='';(au.data&&au.data.records||[]).slice(0,30).forEach(function(rec){if(!rec.batch_id)return;var li=document.createElement('li');li.textContent=rec.operation+' · '+(rec.title_snapshot||rec.track_id||'batch')+' · '+new Date(Number(rec.created_at)*1000).toLocaleString();if(['add','remove','set'].includes(rec.operation)&&!rec.undone_by_batch_id){var b=document.createElement('button');b.type='button';b.className='va-btn';b.textContent='Undo';b.dataset.undo=rec.batch_id;li.appendChild(b);}list.appendChild(li);});
    }).catch(function(){ready.textContent='Music domain service unavailable.';});
  }
  function saveDomainAdmin(){var items=[];document.querySelectorAll('.va-domains__row').forEach(function(row){items.push({id:row.dataset.id,domains:Array.from(row.querySelectorAll('input:checked')).map(function(x){return x.value;})});});if(!items.length)return;api('/admin/domain-classifications',{method:'POST',body:{operation:'set',items:items}}).then(function(r){if(r.status===200&&r.data&&r.data.ok){toast('Domain classifications saved ('+r.data.applied+' changes).','success');loadDomainAdmin();}else toast('Domain batch failed; no changes were committed.','error');});}
  function bind() {
    dom.loginForm.addEventListener('submit', onLogin);
    dom.reveal.addEventListener('click', function () {
      var showing = dom.secret.type === 'text';
      dom.secret.type = showing ? 'password' : 'text';
      dom.reveal.textContent = showing ? 'Show' : 'Hide';
      dom.reveal.setAttribute('aria-pressed', showing ? 'false' : 'true');
      dom.reveal.setAttribute('aria-label', showing ? 'Show secret' : 'Hide secret');
    });

    dom.modules.addEventListener('click', function (event) {
      var tab = event.target && event.target.closest ? event.target.closest('.va-tab') : null;
      if (!tab) return;
      setModule(tab.id.replace('va-tab-', ''));
    });
    dom.modules.addEventListener('keydown', onModuleKey);
    bindSectionNavs();
    var gotoMessages = byId('va-goto-messages');
    if (gotoMessages) gotoMessages.addEventListener('click', function () { setSection('letters', 'messages'); });
    byId('va-domains-refresh').addEventListener('click', function () { loadDomainAdmin(true); });
    byId('va-domains-save').addEventListener('click',saveDomainAdmin);
    byId('va-domains-accept').addEventListener('click', function () {
      var version = Number(this.dataset.version);
      askConfirm('Accept this snapshot?', 'Accept exactly the unclassified track IDs listed now. Tracks added afterwards are not included.', 'Accept snapshot').then(function (yes) {
        if (!yes) return;
        api('/admin/domain-release/accept', { method: 'POST', body: { expected_state_version: version } }).then(function (r) {
          if (r.status === 200 && r.data && r.data.ok) { toast('Exact unclassified snapshot accepted.', 'success'); loadDomainAdmin(true); }
          else toast('Acceptance rejected; refresh and review the current unclassified tracks.', 'error');
        });
      });
    });
    byId('va-domains-audit').addEventListener('click', function (event) {
      var id = event.target && event.target.dataset && event.target.dataset.undo;
      if (!id) return;
      askConfirm('Undo this batch?', 'The change is reversed only if no conflicting membership edit happened since.', 'Undo batch').then(function (yes) {
        if (!yes) return;
        api('/admin/domain-audit/' + encodeURIComponent(id) + '/undo', { method: 'POST', body: {} }).then(function (r) {
          if (r.status === 200 && r.data && r.data.ok) { toast('Batch undone.', 'success'); loadDomainAdmin(true); }
          else toast('Undo conflict; no changes were applied.', 'error');
        });
      });
    });
    dom.refresh.addEventListener('click', function () {
      if (!state.token) return;
      refreshCurrent();
    });
    dom.lock.addEventListener('click', function () {
      lock('Session locked. Enter the secret to continue.');
    });
    dom.close.addEventListener('click', closeAdmin);

    dom.trackList.addEventListener('click', onTrackListClick);
    dom.addTrack.addEventListener('click', function () { openTrackDialog(null); });

    dom.trackX.addEventListener('click', function () { dom.trackDialog.close(); });
    dom.trackCancel.addEventListener('click', function () { dom.trackDialog.close(); });
    dom.trackForm.addEventListener('submit', onTrackSubmit);
    dom.trackDomainRetry.addEventListener('click', assignPendingTrackDomain);
    dom.trTitle.addEventListener('input', queuePreview);
    dom.trAudio.addEventListener('input', queuePreview);
    dom.trArtwork.addEventListener('input', queuePreview);
    dom.artImg.addEventListener('error', function () {
      var fallback = cosmicUrl(dom.trTitle.value.trim() || 'Void Galaxy', dom.trAudio.value.trim());
      if (!fallback || dom.artImg.src === fallback) return;
      dom.artImg.src = fallback;
      dom.artCaption.textContent = 'Cosmic cover · artwork could not load';
    });

    dom.q.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(applySearch, 300);
    });
    dom.q.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      applySearch();
    });
    dom.lang.addEventListener('change', function () {
      state.letters.lang = dom.lang.value;
      state.letters.page = 0;
      loadLetters();
    });
    dom.status.addEventListener('change', function () {
      state.letters.status = dom.status.value;
      state.letters.page = 0;
      loadLetters();
    });
    dom.prev.addEventListener('click', function () {
      if (state.letters.page <= 0) return;
      state.letters.page -= 1;
      loadLetters();
    });
    dom.next.addEventListener('click', function () {
      if (!state.letters.hasMore) return;
      state.letters.page += 1;
      loadLetters();
    });
    for (var i = 0; i < sortButtons.length; i++) {
      sortButtons[i].addEventListener('click', onSortClick);
    }
    dom.letterRows.addEventListener('click', onLetterRowsClick);

    dom.reset.addEventListener('click', openReset);
    dom.resetInput.addEventListener('input', function () {
      dom.resetOk.disabled = dom.resetInput.value !== RESET_WORD;
    });
    dom.resetOk.addEventListener('click', onResetSubmit);
    dom.resetCancel.addEventListener('click', function () { dom.resetDialog.close(); });
    dom.resetX.addEventListener('click', function () { dom.resetDialog.close(); });

    dom.confirmOk.addEventListener('click', function () { settleConfirm(true); });
    dom.confirmCancel.addEventListener('click', function () { settleConfirm(false); });
    dom.confirmDialog.addEventListener('cancel', function (event) {
      event.preventDefault();
      settleConfirm(false);
    });
    dom.confirmDialog.addEventListener('close', function () {
      if (!confirmResolve) return;
      var resolve = confirmResolve;
      confirmResolve = null;
      resolve(false);
    });
  }

  var domainLoaded = false;

  function registerBuiltins() {
    registerModule({
      id: 'music',
      label: 'Music',
      icon: 'music',
      sections: [
        { id: 'tracks', label: 'Golden Folder' },
        { id: 'domains', label: 'Music Domains' },
        { id: 'audit', label: 'Audit and readiness' }
      ],
      enter: function (section, refresh) {
        if (section === 'tracks') {
          if (refresh || !state.tracks.length) loadTracks();
          return;
        }
        if (refresh || !domainLoaded) {
          domainLoaded = true;
          loadDomainAdmin();
        }
      },
      reset: function () { domainLoaded = false; }
    });

    registerModule({
      id: 'letters',
      label: 'Letters',
      icon: 'mail',
      sections: [
        { id: 'messages', label: 'Messages' },
        { id: 'moderation', label: 'Moderation' }
      ],
      enter: function (section, refresh) {
        if (refresh || !state.letters.rows.length) loadLetters();
      }
    });

    registerModule({
      id: 'intelligence',
      label: 'Void Intelligence',
      icon: 'signal',
      sections: [{ id: 'overview', label: 'Service and usage' }],
      perSection: true,
      enter: function () { loadIntelligenceAdmin(); },
      mount: function (handles) {
        var host = handles.sections.overview;
        host.innerHTML = '<div class="va-cards"><article class="va-card"><h3>AI service</h3>' +
          '<p id="va-intelligence-state" role="status" aria-live="polite">Loading current service status…</p>' +
          '<p id="va-intelligence-updated"></p><button id="va-intelligence-toggle" class="va-btn va-btn--primary" type="button" disabled>Loading…</button></article>' +
          '<article class="va-card"><h3>Usage overview</h3><p>Aggregate request and model usage. Token counts are shown only when the model reported them for every successful request in that period.</p>' +
          '<button id="va-intelligence-refresh" class="va-btn" type="button">Refresh usage</button></article></div>' +
          '<div id="va-intelligence-usage" aria-live="polite"></div>';
        host.querySelector('#va-intelligence-refresh').addEventListener('click', loadIntelligenceAdmin);
        host.querySelector('#va-intelligence-toggle').addEventListener('click', toggleIntelligenceAdmin);
        state.intelligenceHost = host;
      }
    });
  }

  function intelligenceApi(path, options) { return api('/admin/intelligence/' + path, options); }

  function intFormat(value) {
    return value === null || value === undefined ? 'Unavailable' : Number(value).toLocaleString();
  }

  function loadIntelligenceAdmin() {
    var host = state.intelligenceHost;
    if (!host || !state.token) return;
    var stateNode = host.querySelector('#va-intelligence-state');
    var updatedNode = host.querySelector('#va-intelligence-updated');
    var toggle = host.querySelector('#va-intelligence-toggle');
    stateNode.textContent = 'Loading current service status…';
    toggle.disabled = true;
    Promise.all([intelligenceApi('status'), intelligenceApi('usage')]).then(function (responses) {
      var status = responses[0], usage = responses[1];
      if (status.status !== 200 || !status.data || !status.data.ok) {
        stateNode.textContent = 'Service status or usage is unavailable. Check Worker configuration and migration status.';
        updatedNode.textContent = '';
        toggle.textContent = 'Unavailable';
        toggle.disabled = true;
      } else {
        var enabled = status.data.enabled === true;
        stateNode.textContent = enabled ? 'Enabled — new AI requests are allowed.' : 'Disabled — new AI requests are blocked.';
        updatedNode.textContent = 'Last status change: ' + fmtTime(status.data.updated_at) + ' · Usage tracking since: ' + fmtTime(status.data.tracking_since);
        toggle.textContent = enabled ? 'Disable service' : 'Enable service';
        toggle.setAttribute('aria-pressed', enabled ? 'true' : 'false');
        toggle.disabled = false;
        toggle.dataset.enabled = enabled ? 'true' : 'false';
        toggle.dataset.revision = String(status.data.revision);
      }
      renderIntelligenceUsage(host.querySelector('#va-intelligence-usage'), usage.status === 200 && usage.data && usage.data.ok ? usage.data : null);
    });
  }

  function renderIntelligenceUsage(host, data) {
    host.textContent = '';
    if (!data) { host.textContent = 'Usage data unavailable.'; return; }
    var periods = [
      ['All time (since tracking began)', data.all_time],
      ['Today (UTC)', data.today],
      ['This month (UTC)', data.this_month]
    ];
    periods.forEach(function (item) {
      var section = document.createElement('section');
      section.className = 'va-section';
      section.setAttribute('aria-label', item[0]);
      var heading = document.createElement('h2');
      heading.textContent = item[0];
      section.appendChild(heading);
      var grid = document.createElement('div');
      grid.className = 'va-cards';
      var values = item[1] || {};
      [
        ['Requests', values.requests], ['Successful', values.successes], ['Failed', values.failures],
        ['Input tokens', values.input_tokens], ['Output tokens', values.output_tokens], ['Total tokens', values.total_tokens],
        ['Estimated Workers AI Neurons', values.neurons_estimated]
      ].forEach(function (metric) {
        var card = document.createElement('div'); card.className = 'va-stat';
        var key = document.createElement('span'); key.className = 'va-stat__k'; key.textContent = metric[0];
        var value = document.createElement('strong'); value.className = 'va-stat__v'; value.textContent = intFormat(metric[1]);
        card.appendChild(key); card.appendChild(value); grid.appendChild(card);
      });
      section.appendChild(grid); host.appendChild(section);
    });
  }

  function toggleIntelligenceAdmin() {
    var host = state.intelligenceHost;
    if (!host) return;
    var button = host.querySelector('#va-intelligence-toggle');
    var currentlyEnabled = button.dataset.enabled === 'true';
    var next = !currentlyEnabled;
    askConfirm(next ? 'Enable Void Intelligence?' : 'Disable Void Intelligence?',
      next ? 'New requests will be accepted by the AI service.' : 'New AI requests will be refused. Requests already running will continue.',
      next ? 'Enable' : 'Disable', !next).then(function (confirmed) {
        if (!confirmed) return;
        button.disabled = true;
        intelligenceApi('enabled', { method: 'POST', body: { enabled: next, revision: Number(button.dataset.revision) } }).then(function (response) {
          if (response.status === 200 && response.data && response.data.ok) toast('Void Intelligence service status updated.');
          else if (response.status === 409) toast('The service state changed elsewhere. Status was refreshed.', 'error');
          else toast('Could not update Void Intelligence service status.', 'error');
          loadIntelligenceAdmin();
        });
      });
  }

  var shell = {
    version: 1,
    registerModule: registerModule,
    hasModule: function (id) { return !!moduleIndex[id]; },
    listModules: function () { return modules.map(function (m) { return m.id; }); },
    go: function (moduleId, sectionId) {
      if (!moduleIndex[moduleId]) return false;
      activeSectionId[moduleId] = sectionId || sectionIdOf(moduleId);
      setModule(moduleId);
      if (sectionId) setSection(moduleId, sectionId);
      return true;
    },
    current: function () { return { module: activeModuleId, section: sectionIdOf(activeModuleId) }; },
    onLoginState: function (fn) { loginListeners.push(fn); },
    authorized: function () { return !!state.token; },
    baseUrl: baseUrl,
    api: api,
    toast: toast,
    confirm: askConfirm,
    prompt: askPrompt,
    setCount: setCount,
    setBusy: function (moduleId, sectionId, busy) {
      var host = byId('va-sec-' + moduleId + '-' + (sectionId || sectionIdOf(moduleId)));
      if (host) host.classList.toggle('is-busy', !!busy);
    },
    el: function (tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },
    icon: icon,
    hydrateIcons: hydrateIcons,
    fmtTime: fmtTime,
    shortId: shortId,
    signalsErrors: null
  };

  function boot() {
    root = document.createElement('div');
    root.id = 'void-admin-root';
    root.innerHTML = TEMPLATE;
    document.body.appendChild(root);
    document.body.classList.add('void-admin-on');
    hydrateIcons(root);
    cacheDom();
    registerBuiltins();
    global.VoidAdminShell = shell;
    if (typeof global.VoidSignalsAdmin === 'function') {
      try { global.VoidSignalsAdmin(shell); } catch (e) {
        toast('Void Signals module failed to load: ' + (e && e.message ? e.message : e), 'error');
      }
    } else {
      toast('Void Signals module scripts did not load, so that module is unavailable.', 'error');
    }
    renderModuleNav();
    bind();
    updateSortIndicators();
    global.addEventListener('hashchange', function () {
      if (!state.token || dom.app.hidden) return;
      applyRoute();
    });
    verifyStoredToken();
  }

  /* Admin-only module bundles. Visitors never fetch these: the whole file already
     returned unless ?admin=true, and these tags are injected here rather than
     committed into the public HTML head. async=false keeps execution in order. */
  var MODULE_STAMP = 'ca8075a11d64fdde3a1f84ce25c6c05dc6e9b9ce';
  var ADMIN_BUNDLES = ['void-signals-api.js', 'void-star-studio.js', 'void-signals-admin.js'];
  /* The visitor Signals layer loads the same API module with its own cache key, so an
     admin page already has it. A second copy would only re-define the same global. */
  var BUNDLE_GLOBALS = {
    'void-signals-api.js': 'VoidSignalsApi',
    'void-star-studio.js': 'VoidSignalsAdminExtra',
    'void-signals-admin.js': 'VoidSignalsAdmin'
  };

  function inject(src, kind) {
    var node = document.createElement(kind === 'css' ? 'link' : 'script');
    if (kind === 'css') {
      node.rel = 'stylesheet';
      node.href = src;
    } else {
      node.src = src;
      node.async = false;
    }
    (document.head || document.documentElement).appendChild(node);
    return node;
  }

  var bundlesDone = 0;
  var pageReady = document.readyState !== 'loading';
  var booted = false;

  function maybeBoot() {
    if (booted || !pageReady || bundlesDone < ADMIN_BUNDLES.length) return;
    booted = true;
    boot();
  }

  function bundleSettled() {
    bundlesDone += 1;
    maybeBoot();
  }

  inject('void-signals-admin.css?v=' + MODULE_STAMP, 'css');
  for (var b = 0; b < ADMIN_BUNDLES.length; b++) {
    if (BUNDLE_GLOBALS[ADMIN_BUNDLES[b]] && global[BUNDLE_GLOBALS[ADMIN_BUNDLES[b]]]) {
      bundlesDone += 1;
      continue;
    }
    var tag = inject(ADMIN_BUNDLES[b] + '?v=' + MODULE_STAMP);
    /* load and error are mutually exclusive, so a missing file cannot hang the shell */
    tag.addEventListener('load', bundleSettled);
    tag.addEventListener('error', bundleSettled);
  }
  if (pageReady) maybeBoot();
  else document.addEventListener('DOMContentLoaded', function () { pageReady = true; maybeBoot(); });
})(window);
