/* ======================================================================
   Void — public Signals layer (visitors)

   Renders the messages the Worker already says are eligible as ambient stars
   orbiting the Galaxy core, and opens one of them in a Void-glass surface
   where its plain-text URLs become real, safe anchors.

   Boundaries this file keeps:
   - /signals/* only. No admin path, no ADMIN_SECRET, no Bearer credential: the one
     credential that ever leaves this page is this browser's own anonymous visitor
     token, sent to the Worker origin as `Authorization: Visitor …` and nowhere else.
   - Signal text is data, never markup. Nothing here assigns innerHTML, so a
     body cannot inject an element even if the server-side guard is bypassed.
     The transfer QR is built element by element from our own module grid.
   - Eligibility is the Worker's decision: what the feed returns is shown, what
     it stops returning is removed. This file never decides who sees a message;
     dismissal is a request, and the answer that lasts is the server's.
   - The token is a bearer credential. It is stored in localStorage because a
     dismissal has to survive a reload, it is never read back into a URL, a log, a
     console call or a message body, and it is only ever produced by the Worker.
   - Star appearance comes from the assigned star profile, so the owner tunes
     it in the admin studio instead of in this file.
   ====================================================================== */
(function (global) {
  'use strict';

  if (global.VoidSignalsPublic) return global.VoidSignalsPublic;

  var doc = global.document;
  var LAYER_ID = 'void-signals-layer';
  var READ_KEY = 'voidSignals.read.v1';
  var READ_CAP = 240;
  /* The token outlives the tab on purpose: a dismissal the owner promised survives a
     reload, and sessionStorage does not. One key, one value, and `?signals=0` is the
     visitor's own opt-out of all of it. */
  var TOKEN_KEY = 'voidSignals.visitor.v1';
  var VISITOR_TOKEN_REGEX = /^[0-9a-f]{64}$/;
  var VISITOR_CODE_REGEX = /^[0-9a-f]{32}$/;
  /* Cheap and enough: /signals/version is a one-row read, and only a change
     makes the feed get fetched again. Nothing polls while the tab is hidden. */
  var POLL_MS = 90000;
  var RETRY_MS = 5 * 60000;
  var MAX_STARS = 14;
  var SEP_PX = 56;
  var EDGE_PX = 30;
  var RESIZE_DEBOUNCE_MS = 260;
  var GOLDEN = 2.399963229728653;
  /* Music-aware auto-hide. A track switch makes the engine report a stop for a moment while
     the next source loads, so an un-veil waits this long after a stop and then re-reads the
     player. A real pause is only one grace period behind the fade the visitor already sees. */
  var VEIL_CLASS = 'vs-layer--veiled';
  var VEIL_GRACE_MS = 450;

  /* Interactive chrome a star must never sit on. Measured, not assumed: the
     dock and rail change size with viewport, language and playback state. */
  var AVOID_SELECTORS = [
    '#void-topnav', '.vm-dock', '#void-galaxy-stats', '#void-god-quill',
    '#void-god-discover', '[data-void-signals-avoid]'
  ];

  /* RFC 3986 body characters, so a link only ends at whitespace or a quote.
     Prose punctuation is peeled off afterwards by stripTail. */
  var URL_SCAN = /(https?:\/\/[^\s<>"'`]+)/gi;

  /* 'Music' and 'Podcast' are the labels of the automatic publication events;
     the two sources share this renderer and differ only by category. */
  var CATEGORY_LABEL = {
    general: 'Signal', release: 'Release', event: 'Event',
    milestone: 'Milestone', maintenance: 'Maintenance',
    music: 'Music', podcast: 'Podcast'
  };

  var COLOR_RIMS = {
    gold: ['#f6c86a', '#b8862f', '#fff8e8'],
    silver: ['#dce6f0', '#93a6bd', '#ffffff'],
    white: ['#f2f5f8', '#c3ccd6', '#ffffff'],
    ember: ['#f0b072', '#a9663a', '#ffe9cf'],
    ice: ['#cfe2ee', '#7f9db4', '#f4fbff']
  };

  /* ---------------- small helpers ---------------- */

  function el(tag, cls) {
    var node = doc.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }

  function num(v, dflt) {
    v = Number(v);
    return isFinite(v) ? v : dflt;
  }

  /* FNV-1a: stable across sessions, so a star keeps its place and its tint. */
  function hash32(s) {
    var h = 2166136261, i;
    s = String(s);
    for (i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function unit(seed) {
    return (hash32(seed) % 100000) / 100000;
  }

  function clamp(v, a, b) {
    return v < a ? a : v > b ? b : v;
  }

  function hasClass(node, name) {
    return (' ' + node.className + ' ').indexOf(' ' + name + ' ') >= 0;
  }

  function addClass(node, name) {
    if (!hasClass(node, name)) node.className = (node.className ? node.className + ' ' : '') + name;
  }

  function removeClass(node, name) {
    node.className = (' ' + node.className + ' ').replace(' ' + name + ' ', ' ').replace(/^\s+|\s+$/g, '');
  }

  function ssGet() {
    try {
      return global.sessionStorage;
    } catch (e) {
      return null; /* private mode: the layer works, read marks just reset */
    }
  }

  /* ---------------- the visitor's own anonymous identity ---------------- */

  function lsGet() {
    try {
      return global.localStorage;
    } catch (e) {
      /* Blocked storage is not an error worth making: the layer renders, the stars
         behave as they did before, and only cross-reload dismissal is unavailable. */
      return null;
    }
  }

  function visitorToken() {
    var raw = state.token;
    return raw && VISITOR_TOKEN_REGEX.test(raw) ? raw : '';
  }

  /* One rule for every writer, because a half-written token is worse than none: it
     would be sent as a credential the Worker cannot resolve, and every read would look
     like it belonged to nobody. */
  function rememberVisitor(token, identityId) {
    var clean = typeof token === 'string' ? token.trim().toLowerCase() : '';
    if (!VISITOR_TOKEN_REGEX.test(clean)) return false;
    state.token = clean;
    var s = lsGet();
    if (s) {
      try {
        s.setItem(TOKEN_KEY, clean);
      } catch (e) { /* quota or private mode: this page keeps working from memory */ }
    }
    if (typeof identityId === 'string' && VISITOR_CODE_REGEX.test(identityId)) state.identityId = identityId;
    return true;
  }

  function forgetVisitor() {
    state.token = '';
    state.identityId = '';
    var s = lsGet();
    if (s) {
      try {
        s.removeItem(TOKEN_KEY);
      } catch (e) { /* nothing left to clear */ }
    }
  }

  function restoreVisitor() {
    var s = lsGet(), raw;
    if (!s) return '';
    try {
      raw = s.getItem(TOKEN_KEY);
    } catch (e) {
      return '';
    }
    if (typeof raw === 'string' && VISITOR_TOKEN_REGEX.test(raw.trim().toLowerCase())) state.token = raw.trim().toLowerCase();
    return state.token;
  }

  /* The address a scan opens: this page, with the one-time ticket in the fragment.
     A fragment is the only place an address can put something secret without sending
     it anywhere — GitHub's request log, a CDN, a proxy and every Referer header
     never see it — and a camera can open it directly. The permanent visitor token is
     never part of any address, link or message: only the single-use ticket is, and
     the reader below takes it out of the address bar before anything else runs. */
  function transferUrl(code) {
    var url;
    code = String(code || '').trim().toLowerCase();
    if (!VISITOR_CODE_REGEX.test(code)) return '';
    try {
      url = new global.URL(String(global.location.href));
    } catch (e) {
      return '';
    }
    url.search = '';
    url.hash = '';
    return url.href + '#visitor=' + code;
  }

  /* One key in a `a=1&b=2` list, taken out and put back without the rest changing.
     Hand-rolled rather than URLSearchParams because the ticket is lowercase hex and
     needs no decoding, and because this file has to behave the same in every harness
     that loads it. An empty `visitor` with no value is still removed. */
  function takeKey(source, key) {
    var parts = String(source || '').split('&'), out = '', i, pair;
    for (i = parts.length - 1; i >= 0; i--) {
      pair = parts[i];
      if (pair === key) { parts.splice(i, 1); }
      else if (pair.indexOf(key + '=') === 0) {
        out = pair.slice(key.length + 1);
        parts.splice(i, 1);
      }
    }
    return { value: out.trim().toLowerCase(), rest: parts.join('&') };
  }

  /* A ticket in the address — fragment or query — is a credential somebody scanned,
     typed or pasted, so it is taken out of the history entry immediately and spent
     right after: a reload, a bookmark or a screenshot of the address bar cannot
     replay it. The query form is read as well as the fragment so that an address
     from an earlier build still lands, but nothing this page writes uses it. */
  function takeVisitorParam() {
    var url, rawHash, rawSearch, inHash, inSearch, code, prior;
    try {
      url = new global.URL(String(global.location.href));
    } catch (e) {
      return '';
    }
    rawHash = String(url.hash || '').replace(/^#/, '');
    rawSearch = String(url.search || '').replace(/^\?/, '');
    inHash = takeKey(rawHash, 'visitor');
    inSearch = takeKey(rawSearch, 'visitor');
    if (inHash.rest !== rawHash) url.hash = inHash.rest ? '#' + inHash.rest : '';
    if (inSearch.rest !== rawSearch) url.search = inSearch.rest;
    if (inHash.rest === rawHash && inSearch.rest === rawSearch) return '';
    /* Both forms are removed even when only one of them was spent, because leaving
       `visitor=` anywhere in the address tells a later reader that this page takes
       credentials there. */
    try {
      prior = global.history.state;
    } catch (e) {
      prior = null;
    }
    try {
      /* Anything the page itself had put in the history entry is handed back
         untouched, so rewriting the address cannot reset another script's state. */
      global.history.replaceState(prior === undefined ? {} : prior, doc.title || '',
        url.pathname + url.search + url.hash);
    } catch (e) { /* a sandboxed history: the value is not spent either way */ }
    /* The fragment is the form a scan carries, so it answers first; a code in the
       query is read as well so an address from an earlier build still lands. */
    code = VISITOR_CODE_REGEX.test(inHash.value) ? inHash.value : inSearch.value;
    return VISITOR_CODE_REGEX.test(code) ? code : '';
  }

  /* The import is the whole of what a scanned code does. It is deliberately not
     automatic on a plain page load: nothing moves an identity without a code. */
  /* ---------------- the shelf on the device that spent the code ----------------

     The shows arrive inside the same response that hands this device its identity, so
     there is nothing to ask and no second step to take. What is decided here is only what
     to do when the write does not take: the payload is held for this tab and the cloud
     copy is left alone, so the next load of this page finishes what the scan started. */

  function shelfModule() {
    var t = global.VoidPodcastTransfer;
    return t && typeof t.restore === 'function' ? t : null;
  }

  function holdShelf(t, payload) {
    if (!t || typeof t.setPending !== 'function') return;
    try { t.setPending(payload); } catch (e) { /* a tab that cannot hold it retries from the cloud */ }
  }

  function releaseShelf(t) {
    if (!t || typeof t.clearPending !== 'function') return;
    try { t.clearPending(); } catch (e) { /* nothing to clean up */ }
  }

  function heldShelf(t) {
    if (!t || typeof t.pending !== 'function') return null;
    try { return t.pending(); } catch (e) { return null; }
  }

  /* Confirmation is what deletes the cloud copy, so it is sent only for a shelf this
     device can prove it wrote. It is never waited for: the identity is already here and
     the shows are already on this disk, and a request with no timeout anywhere in the
     transport must not decide whether a visitor is told their scan worked — that is
     exactly how record 19.8.3 lost a "Linked" message over a link that had succeeded. An
     ack that does not land leaves the row and keeps the payload held, so the next load
     confirms it or finishes the write it was meant to prove. */
  function ackShelf(t, payload) {
    var client = apiClient();
    if (!client || !client.visitor || typeof client.visitor.library !== 'function') return;
    client.visitor.library('ack').then(function (r) {
      if (r && r.ok === true) { releaseShelf(t); return; }
      holdShelf(t, payload);
    }, function (e) {
      noteError(e && e.message ? e.message : e);
      holdShelf(t, payload);
    });
  }

  function writeShelf(t, payload) {
    return Promise.resolve(t.restore(payload)).then(function (out) {
      if (!out || out.ok !== true) {
        holdShelf(t, payload);
        return { ok: false, error: (out && out.error) || 'write_failed' };
      }
      ackShelf(t, payload);
      return { ok: true, added: (out && out.added) || null };
    }, function () {
      holdShelf(t, payload);
      return { ok: false, error: 'write_failed' };
    });
  }

  function applyIncomingLibrary(r) {
    var t = shelfModule();
    var payload = r && r.ok && r.data ? r.data.podcast_library : null;
    if (!t) return Promise.resolve(r);
    if (!payload) {
      /* No shelf in the answer means the exporting device had nothing to send, or the
         Worker had no table for it. Either way an older transfer just happened. */
      if (r && r.ok) r.library = null;
      return Promise.resolve(r);
    }
    return writeShelf(t, payload).then(function (out) {
      if (r) r.library = out;
      return r;
    });
  }

  /* A scan whose write failed is not a failed transfer: the identity is already here and
     the shelf is waiting in this tab. Called on boot, when a token exists but nothing else
     about the transfer does. */
  function retryPendingShelf() {
    var t = shelfModule(), client = apiClient(), payload;
    if (!t || !visitorToken()) return Promise.resolve(null);
    payload = heldShelf(t);
    if (!payload) return Promise.resolve(null);
    if (!client || !client.visitor || typeof client.visitor.library !== 'function') return writeShelf(t, payload);
    /* Read from the cloud first: its copy is the one the exporting device actually sent,
       and a locally held payload may be the older of the two. A network that says nothing
       falls back to what this tab is already holding. */
    return client.visitor.library('read').then(function (r) {
      return writeShelf(t, (r && r.ok && r.data && r.data.podcast_library) || payload);
    }, function () { return writeShelf(t, payload); });
  }

  function importVisitor(code, refresh) {
    var client = apiClient();
    code = String(code || '').trim().toLowerCase();
    if (!client || !VISITOR_CODE_REGEX.test(code)) {
      return Promise.resolve({ ok: false, code: 'invalid_transfer' });
    }
    state.imports++;
    return client.visitor.import(code).then(function (r) {
      state.lastImport = r.status;
      if (!r.ok) {
        noteError(r.code);
        return r;
      }
      if (r.data.visitor_token) rememberVisitor(r.data.visitor_token, r.data.identity_id);
      if (r.data.identity_id) state.identityId = r.data.identity_id;
      /* This device just spent the ticket it was showing, so that surface is no
         longer a live answer: forgetting it means the next ask makes a new code. */
      if (state.lastTransfer && state.lastTransfer.code === code) state.lastTransfer = null;
      /* Re-read rather than patch the sky locally: the server has just moved this
         device onto another identity, and what that identity has dismissed is its
         answer, not ours. From start() the caller reads the feed itself, so the
         first paint happens once.
         Asked, not waited for — the same way poll() re-reads. Chained in front of the
         visitor's answer it hung behind a second request that has no timeout anywhere
         in the transport, and one Production accept lost the "Linked" message that way
         while the link itself had succeeded (record 19.8.3). Nothing downstream reads
         this promise, so its only effect is on when the visitor is told. */
      if (refresh === false) return applyIncomingLibrary(r);
      loadFeed(true);
      return applyIncomingLibrary(r);
    }, function (e) {
      noteError(e && e.message ? e.message : e);
      return { ok: false, code: 'network' };
    });
  }

  /* ---------------- what the device that scanned does ---------------- */

  /* Scanning is the visitor's own action, so a device that holds no identity of its
     own finishes the link without asking twice. A device that already has one is
     asked first, because pointing this browser's credential at another visitor's
     history replaces something the visitor never agreed to lose: an existing
     identity is never overwritten quietly. */
  function receiveTransfer(code, beforeFirstPaint) {
    var was;
    code = String(code || '').trim().toLowerCase();
    if (!VISITOR_CODE_REGEX.test(code)) return Promise.resolve({ ok: false, code: 'invalid_transfer' });
    if (visitorToken()) return askTransferConsent(code);
    was = state.identityId;
    return importVisitor(code, beforeFirstPaint === true ? false : true).then(function (r) {
      showTransferResult(r, was);
      return r;
    });
  }

  function askTransferConsent(code) {
    return new Promise(function (resolve) {
      showNotice(function () {
        return buildNotice('vs-import--ask', 'This device already has its own Void', [
          'Scanning connects it to the other device instead. The messages you closed there stay closed here, and the list this device had been building stops being used. The shows on that device are added to the ones this device already has; no audio moves.',
          'Nothing on the other device changes, and no other visitor sees anything.'
        ], false, [
          { label: 'Keep this device', value: false },
          { label: 'Use the other device', value: true, primary: true }
        ], function (accepted) {
          var was = state.identityId;
          closeNotice();
          if (!accepted) {
            state.declines++;
            resolve({ ok: false, code: 'declined' });
            return;
          }
          importVisitor(code, true).then(function (r) {
            showTransferResult(r, was);
            resolve(r);
          });
        });
      }, 'ask');
    });
  }

  /* One small surface, built element by element like everything else here, so that
     what a transfer did is said in words instead of left in a console. Escape, the
     backdrop and the buttons all answer; `dflt` is the safe one. */
  function buildNotice(cls, heading, lines, dflt, buttons, onPick) {
    var dlg = el('dialog', 'vs-import ' + cls), head, title, body, foot, btn, i;
    dlg.setAttribute('aria-labelledby', 'vs-import-title');
    head = el('div', 'vs-import__head');
    title = el('h2', 'vs-import__title');
    title.id = 'vs-import-title';
    title.textContent = heading;
    body = el('div', 'vs-import__body');
    foot = el('div', 'vs-import__foot');
    for (i = 0; i < lines.length; i++) {
      var p = el('p', 'vs-import__line');
      p.textContent = lines[i];
      body.appendChild(p);
    }
    for (i = 0; i < buttons.length; i++) {
      btn = el('button', 'vs-import__button' + (buttons[i].primary ? ' vs-import__button--primary' : ''));
      btn.type = 'button';
      btn.textContent = buttons[i].label;
      bindNotice(btn, buttons[i].value, onPick);
      foot.appendChild(btn);
    }
    head.appendChild(title);
    dlg.appendChild(head);
    dlg.appendChild(body);
    dlg.appendChild(foot);
    on(dlg, 'cancel', function (ev) { ev.preventDefault(); onPick(dflt); }, state.noticeListeners);
    on(dlg, 'click', function (ev) { if (ev.target === dlg) onPick(dflt); }, state.noticeListeners);
    on(global, 'keydown', function (ev) {
      if (ev.key !== 'Escape' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      onPick(dflt);
    }, state.noticeListeners, true);
    return dlg;
  }

  /* Separate so the value is captured per button instead of read off a loop variable
     that has already moved on by the time anybody clicks. */
  function bindNotice(btn, value, onPick) {
    on(btn, 'click', function () { onPick(value); }, state.noticeListeners);
  }

  /* The builder is called after the previous surface is gone, and not before: a
     dialog built first would have its listeners cleared by the teardown of the one
     it replaces, and every button on it would then do nothing. */
  function showNotice(build, kind) {
    var host, dlg, focus;
    closeNotice();
    dlg = build();
    ensureMount();
    host = (state.host && state.host.parentNode) || doc.body;
    state.notice = { dialog: dlg, kind: kind };
    state.notices++;
    host.appendChild(dlg);
    if (typeof dlg.showModal === 'function') {
      try { dlg.showModal(); } catch (e) { dlg.setAttribute('open', ''); }
    } else {
      dlg.setAttribute('open', '');
    }
    focus = dlg.querySelector('.vs-import__button--primary') || dlg.querySelector('.vs-import__button');
    if (focus && focus.focus) focus.focus();
    return true;
  }

  function closeNotice() {
    var dlg = state.notice && state.notice.dialog;
    state.notice = null;
    clearBucket(state.noticeListeners);
    if (dlg && dlg.parentNode) dlg.parentNode.removeChild(dlg);
    return !!dlg;
  }

  /* The outcome in the visitor's own words. Every refusal of a ticket is the same
     sentence, on purpose: a code that is unknown, already spent or expired must not
     report which of those it is, or exporting becomes a way to ask whether somebody
     else has scanned it yet. */
  /* What happened to the shows, said in the dialog that already exists. No new surface and
     no question: a transfer that carried nothing says nothing, and a write this device
     could not finish says so instead of claiming a library that is not there. */
  function shelfLine(r) {
    var lib = r && r.library, add, shows, episodes, saved, resumed, parts;
    if (!lib) return '';
    if (lib.ok !== true) {
      return 'The messages moved. The shows could not be written on this device yet, so Void holds ' +
        'them and tries again the next time this page opens. Nothing on the other device changed.';
    }
    add = lib.added || {};
    shows = num(add.shows, 0);
    episodes = num(add.episodes, 0);
    saved = num(add.saved, 0);
    resumed = num(add.resumed, 0);
    parts = [];
    if (shows) parts.push(shows + (shows === 1 ? ' show' : ' shows'));
    if (episodes) parts.push(episodes + (episodes === 1 ? ' episode' : ' episodes') + ' listed');
    if (saved) parts.push(saved + ' saved');
    if (resumed) parts.push(resumed + ' left open');
    if (!parts.length) return 'The shows from the other device were already on this one.';
    return 'Your podcasts came with it: ' + parts.join(', ') + '.';
  }

  function showTransferResult(r, wasIdentityId) {
    var data, count, heading, lines;
    r = r || {};
    data = r.data || {};
    count = num(data.dismissed_count, 0);
    if (r.ok) {
      heading = wasIdentityId && data.identity_id === wasIdentityId ? 'Already connected' : 'Linked';
      lines = [
        heading === 'Already connected'
          ? 'This is the device the code came from, so there was nothing to carry. Your messages stay as they are.'
          : count === 1
            ? 'One message you had already closed stays closed here too.'
            : count > 1
              ? 'The ' + count + ' messages you had already closed stay closed here too.'
              : 'Nothing had been closed on the other device yet, so there was nothing to carry over.'
      ];
      if (shelfLine(r)) lines.push(shelfLine(r));
      lines.push('This device now keeps its own anonymous record. No account, no name and no location is involved.');
    } else if (r.code === 'invalid_transfer') {
      heading = 'That code did not work';
      lines = ['A transfer code works once and stops working after a few minutes. Ask the other device for a fresh one and scan it again.'];
    } else if (r.code === 'too_many_identities') {
      heading = 'Not right now';
      lines = ['Too many devices have asked for identities from this network in the last hour. Try again later, or use this device’s own connection.'];
    } else {
      heading = 'Void could not reach the network';
      lines = ['Nothing was linked and nothing was changed. Try again in a moment.'];
    }
    showNotice(function () {
      return buildNotice('vs-import--result', heading, lines, true,
        [{ label: 'Done', value: true, primary: true }], closeNotice);
    }, 'result');
    return heading;
  }

  /* Ask the Worker for an identity only when this page has none. A token that exists
     is never re-sent to /signals/visitor: presenting it would be a renew, and a renew
     is worth nothing here. */
  function ensureIdentity() {
    var client = apiClient();
    if (!client) return Promise.resolve(false);
    if (visitorToken()) {
      state.identityState = 'held';
      return Promise.resolve(true);
    }
    if (!lsGet()) {
      state.identityState = 'no-storage';
      return Promise.resolve(false);
    }
    if (state.identityPending) return state.identityPending;
    state.identityPending = client.visitor.issue().then(function (r) {
      state.identityPending = null;
      if (!r.ok) {
        /* No identity is not a broken sky: the feed simply belongs to nobody, which is
           exactly what it did before this feature existed. */
        state.identityState = 'unavailable';
        noteError(r.code);
        return false;
      }
      state.identityState = r.data.renewed ? 'renewed' : 'minted';
      if (r.data.visitor_token) rememberVisitor(r.data.visitor_token, r.data.identity_id);
      if (r.data.identity_id) state.identityId = r.data.identity_id;
      return true;
    }, function (e) {
      state.identityPending = null;
      state.identityState = 'unavailable';
      noteError(e && e.message ? e.message : e);
      return false;
    });
    return state.identityPending;
  }

  /* Clicking an automatic signal is the dismissal. The star goes at once because a
     visitor who just closed a message should not be shown it twice in one visit, and
     the record that matters is the Worker's: if the write never lands, the next
     server-side read still lists it, and the reload is the honest retry. */
  function dismissSignal(id) {
    var client = apiClient();
    id = String(id || '');
    if (!id) return Promise.resolve(false);
    hideLocally(id);
    syncStars();
    if (!client || !visitorToken()) return Promise.resolve(false);
    state.dismissals++;
    return client.visitor.dismiss(id).then(function (r) {
      if (!r.ok) {
        /* A visitor with no identity gets one and one retry, so a first click on a
           brand-new browser is not silently lost. */
        if (r.status === 401 && !state.dismissalRetried) {
          state.dismissalRetried = true;
          return ensureIdentity().then(function (got) {
            return got ? client.visitor.dismiss(id).then(function () { return true; }, function () { return false; }) : false;
          });
        }
        noteError(r.code);
        return false;
      }
      return true;
    }, function (e) {
      noteError(e && e.message ? e.message : e);
      return false;
    });
  }

  /* This visit only: the server is the durable answer, so nothing here is written to
     storage and nothing here can resurrect a message the Worker has stopped sending. */
  function hideLocally(id) {
    if (!Object.prototype.hasOwnProperty.call(state.dismissedThisVisit, id)) {
      state.dismissedThisVisit[id] = true;
    }
  }

  function hiddenThisVisit(id) {
    /* hasOwnProperty rather than a truthy read: an id that happens to name something
       on Object.prototype must not come back as "already dismissed". */
    return Object.prototype.hasOwnProperty.call(state.dismissedThisVisit, String(id));
  }

  /* ---------------- the transfer surface ---------------- */

  /* The vendored encoder (void-qr.js, already on the page for the Support panel) gives
     a module grid; the grid becomes one <path> built element by element, so no string
     of markup is ever assigned and nothing the Worker said can reach the DOM. */
  function qrModules(text) {
    if (typeof global.qrcode !== 'function') return null;
    var q, size, row, col, modules = [];
    try {
      q = global.qrcode(0, 'M');
      q.addData(text);
      q.make();
      size = q.getModuleCount();
    } catch (e) {
      return null;
    }
    if (!size || size > 60) return null;
    for (row = 0; row < size; row++) {
      modules.push([]);
      for (col = 0; col < size; col++) modules[row].push(!!q.isDark(row, col));
    }
    return modules;
  }

  function qrElement(modules) {
    var NS = 'http://www.w3.org/2000/svg', size = modules.length;
    var svg = doc.createElementNS(NS, 'svg'), d = '', r, c, runs, x;
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Void address to scan');
    for (r = 0; r < size; r++) {
      c = 0;
      while (c < size) {
        if (!modules[r][c]) { c++; continue; }
        runs = 1;
        while (c + runs < size && modules[r][c + runs]) runs++;
        x = c;
        d += 'M' + x + ' ' + r + 'h' + runs + 'v1h-' + runs + 'z';
        c += runs;
      }
    }
    var path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    return svg;
  }

  /* An explicit action, one code at a time, shown once and closable. What leaves this
     surface is an address whose only secret is the single-use ticket in its fragment:
     no link on the page carries it, no request sends it, and both the picture and the
     text are gone when the surface closes — or the moment the ticket runs out, since
     an address that no longer works should not stay on screen looking usable. */
  var TRANSFER_WARNING = 'Anyone who scans this and accepts joins this same anonymous record on its device. ' +
    'Only share it with your own device.';

  function clockText(sec) {
    var s = sec > 0 ? Math.floor(sec) : 0;
    var r = s % 60;
    return Math.floor(s / 60) + ':' + (r < 10 ? '0' + r : String(r));
  }

  function buildTransfer(code, expiresAt, serverTime, remainingSec, offer) {
    var dlg = el('dialog', 'vs-transfer');
    var head = el('div', 'vs-transfer__head');
    var title = el('h2', 'vs-transfer__title');
    var close = el('button', 'vs-transfer__close');
    var body = el('div', 'vs-transfer__body');
    var note = el('p', 'vs-transfer__note');
    var warn = el('p', 'vs-transfer__note vs-transfer__warn');
    var frame = el('div', 'vs-transfer__qr');
    var text = el('code', 'vs-transfer__code');
    var foot = el('div', 'vs-transfer__foot');
    var count = el('span', 'vs-transfer__countdown');
    var again = el('button', 'vs-transfer__again');
    var address = transferUrl(code);
    var payload = address || code;
    var shelfShows = offer && offer.podcast ? num(offer.podcast.shows, 0) : 0;
    var shelfSig = offer ? String(offer.signature || '') : '';
    /* Lifetime comes from the server's own pair, never from this device's clock: a
       handset whose clock is ten minutes off must still see the true five minutes.
       Re-showing an already-open code starts from what is left of it, not from a
       fresh five minutes, so the countdown never gains time it does not have. */
    var ttl = (num(expiresAt, 0) > 0 && num(serverTime, 0) > 0) ? Math.max(0, expiresAt - serverTime) : null;
    if (remainingSec !== undefined && remainingSec !== null && ttl !== null) ttl = Math.max(0, num(remainingSec, ttl));
    var openedAt = Date.now();
    dlg.setAttribute('aria-labelledby', 'vs-transfer-title');
    title.id = 'vs-transfer-title';
    title.textContent = 'Use your Void on another device';
    close.type = 'button';
    close.textContent = 'Close';
    close.setAttribute('aria-label', 'Close the transfer code');
    note.textContent = 'Scan this with the other device and it opens Void there and finishes the link on its own. ' +
      'The code works once and stops working in five minutes; making another one cancels it immediately. ' +
      'Copy the address below if you cannot scan it. Closing this window does not cancel the code. ' +
      /* What a scan carries is stated here rather than left implied, because the shows
         now ride along without asking: an unannounced copy of someone's listening life
         in the cloud for five minutes is not something this page gets to mention only
         after the fact. */
      (shelfShows > 0
        ? 'Nothing about you is shared except which messages you have already closed, and the ' +
          shelfShows + ' show' + (shelfShows === 1 ? '' : 's') + ' on your podcast shelf — titles, feeds ' +
          'and where you left off. No episode audio and no file from this device is part of it.'
        : 'Nothing about you is shared except which messages you have already closed.');
    warn.textContent = TRANSFER_WARNING;
    text.textContent = payload;
    text.setAttribute('spellcheck', 'false');
    again.type = 'button';
    again.textContent = 'Give me another code';
    count.setAttribute('aria-hidden', 'true');
    var modules = qrModules(payload);
    if (modules) frame.appendChild(qrElement(modules));
    else {
      /* No encoder on this page: the code under it is still a complete answer, so the
         surface degrades to copy-and-paste instead of failing. */
      frame.textContent = '';
      addClass(frame, 'vs-transfer__qr--empty');
    }
    body.appendChild(note);
    body.appendChild(warn);
    body.appendChild(frame);
    body.appendChild(text);
    head.appendChild(title);
    head.appendChild(close);
    foot.appendChild(count);
    foot.appendChild(again);
    dlg.appendChild(head);
    dlg.appendChild(body);
    dlg.appendChild(foot);
    function expire() {
      if (state.transfer && state.transfer.timer) global.clearInterval(state.transfer.timer);
      if (state.transfer) state.transfer.timer = 0;
      if (state.transfer && state.transfer.dialog === dlg) state.transfer.expired = true;
      state.lastTransfer = null;
      if (frame.parentNode) frame.parentNode.removeChild(frame);
      if (text.parentNode) text.parentNode.removeChild(text);
      count.textContent = '';
      title.textContent = 'That code expired';
      warn.textContent = '';
      note.textContent = 'The address has stopped working, so it is no longer shown. ' +
        'Closing the window never cancelled it; time ran out. Make a new code to try again.';
      again.textContent = 'Make a new code';
    }
    function tick() {
      var left = ttl - Math.floor((Date.now() - openedAt) / 1000);
      if (left <= 0) { expire(); return; }
      count.textContent = 'Expires in ' + clockText(left);
    }
    function fail(code) {
      if (state.transfer && state.transfer.dialog === dlg && state.transfer.expired) {
        title.textContent = 'No new code right now';
        note.textContent = code === 'transfer_limit'
          ? 'Several codes were made in the last hour, so another has to wait. That code has expired; try again later.'
          : 'A new code could not be made. Nothing changed here; try again.';
        return;
      }
      /* A refused replacement changes nothing, so the surface must not act as though
         the code in it died: the server left it live, warning and all, and saying so
         is the truth. */
      title.textContent = 'That code still works';
      note.textContent = code === 'transfer_limit'
        ? 'No new code can be made yet, because several were made in the last hour. ' +
          'This one is unchanged and works until it expires.'
        : 'A new code could not be made. This one is unchanged and works until it expires.';
    }
    on(close, 'click', function () { closeTransfer(); }, state.transferListeners);
    on(again, 'click', function () { exportIdentity(true); }, state.transferListeners);
    on(dlg, 'cancel', function (ev) { ev.preventDefault(); closeTransfer(); }, state.transferListeners);
    on(dlg, 'click', function (ev) { if (ev.target === dlg) closeTransfer(); }, state.transferListeners);
    on(global, 'keydown', function (ev) {
      if (ev.key !== 'Escape' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      closeTransfer();
    }, state.transferListeners, true);
    state.transfer = {
      dialog: dlg, code: code, address: payload, expires_at: expiresAt || null,
      server_time: serverTime || null, expired: false, timer: 0, fail: fail
    };
    state.lastTransfer = {
      code: code, expires_at: expiresAt || null, server_time: serverTime || null,
      ttl: ttl, openedAt: openedAt,
      /* What that ticket carries, so the next ask can tell whether the shelf on screen is
         still the shelf on the device. The payload itself is not kept: the fingerprint is
         enough to answer a question about sameness. */
      podcast: offer && offer.podcast ? offer.podcast : null,
      signature: shelfSig
    };
    if (ttl !== null) {
      count.textContent = 'Expires in ' + clockText(ttl);
      state.transfer.timer = global.setInterval(tick, 1000);
    }
    return dlg;
  }

  function closeTransfer() {
    var t = state.transfer;
    var dlg = t && t.dialog;
    if (!dlg) return false;
    if (t.timer) global.clearInterval(t.timer);
    state.transfer = null;
    clearBucket(state.transferListeners);
    if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
    return true;
  }

  function showTransfer(code, expiresAt, serverTime, remainingSec, offer) {
    var host, dlg;
    closeTransfer();
    if (!code) return false;
    ensureMount();
    host = (state.host && state.host.parentNode) || doc.body;
    dlg = buildTransfer(code, expiresAt, serverTime, remainingSec, offer);
    host.appendChild(dlg);
    if (typeof dlg.showModal === 'function') {
      try { dlg.showModal(); } catch (e) { dlg.setAttribute('open', ''); }
    } else {
      dlg.setAttribute('open', '');
    }
    var closeBtn = dlg.querySelector('.vs-transfer__close');
    if (closeBtn && closeBtn.focus) closeBtn.focus();
    return true;
  }

  /* POST /signals/visitor/export needs this device's credential, so the offer is
     conditional on having one: without an identity there is nothing to carry over. */
  /* `fresh` is the "make another one" action: it must never fall back to the code
     already on screen, because the visitor asked to replace it. Everything else
     reuses what is still alive instead of churning tickets against the hourly cap. */
  /* Under this much life left, a code already on screen is worth less than a new one:
     the scanning device has seconds to finish, and a shelf that changed in that window
     could not ride on the old ticket anyway. */
  var REUSE_MIN_SEC = 240;

  /* The shelf this device would send, or null for "nothing to carry". A page whose transfer
     module never arrived is the same as a reader that threw: it cannot look, which is not the
     same as having looked and found nothing. Only an answer that actually saw an empty library
     is allowed to retire the snapshot the owner filed a moment ago. */
  function shelfOffer() {
    var t = global.VoidPodcastTransfer;
    if (!t || typeof t.collect !== 'function') return Promise.resolve({ payload: null, reason: 'unavailable', shows: 0 });
    function unreadable() { return { payload: null, reason: 'unavailable', shows: 0 }; }
    try {
      return Promise.resolve(t.collect()).then(function (info) {
        if (info && info.ok === true && info.payload) return info;
        /* Could not look is not the same as looked and found nothing. Saying which one
           this was is what stops a bundle that loaded slowly from retiring the snapshot
           this owner filed minutes ago, while a genuinely empty shelf still clears. */
        if (info && info.ok === false && (info.reason === 'unavailable' || info.reason === 'unreadable')) {
          return unreadable();
        }
        return null;
      }, unreadable);
    } catch (e) { return Promise.resolve(unreadable()); }
  }

  function mintTransfer(client, fresh, shelf) {
    var payload = shelf && shelf.payload ? shelf.payload : null;
    var unreadable = !payload && !!(shelf && shelf.reason === 'unavailable');
    var offer = {
      /* Nothing is claimed until the Worker has answered, because an older deployment
         ignores the field it is not built to read: it mints a real ticket while carrying
         no shelf, and this page must not describe shows that never left the device. */
      podcast: null,
      signature: shelf && shelf.signature ? String(shelf.signature) : ''
    };
    state.exports++;
    return client.visitor.export(payload, unreadable ? 'unavailable' : null).then(function (r) {
      if (!r.ok) {
        /* The old ticket is still live server-side; leave its surface standing and
           say so, rather than closing it as though the refusal had revoked it. */
        if (fresh && state.transfer && typeof state.transfer.fail === 'function') state.transfer.fail(r.code);
        noteError(r.code);
        return r;
      }
      /* The Worker's answer is the only one this page repeats. A database whose library
         table is not there yet reports attached:false, and a Worker from before the
         feature reports nothing at all; both have to leave the note silent, because a
         ticket that physically cannot carry a shelf must not be described as carrying one. */
      if (r.data && r.data.podcast) offer.podcast = r.data.podcast;
      showTransfer(r.data.transfer_code, r.data.expires_at, r.data.server_time, null, offer);
      return r;
    }, function (e) {
      noteError(e && e.message ? e.message : e);
      return { ok: false, code: 'network' };
    });
  }

  function exportIdentity(fresh) {
    var client = apiClient(), held = null, left = null;
    if (!client) return Promise.resolve({ ok: false, code: 'no-api' });
    if (!visitorToken()) {
      return ensureIdentity().then(function (got) {
        if (!got) return { ok: false, code: 'identity_unavailable' };
        return exportIdentity(fresh);
      });
    }
    /* Reuse only a code that is still inside its lifetime: an expired surface stops
       being an answer the moment it expires, and a closed one is not revoked, so
       re-opening it shows what is left rather than quietly minting a replacement.
       A replacement is what retires the previous code server-side. */
    if (!fresh && state.lastTransfer && state.lastTransfer.code) {
      held = state.lastTransfer;
      left = held.ttl === null ? null : held.ttl - Math.floor((Date.now() - held.openedAt) / 1000);
      if (left !== null && left < REUSE_MIN_SEC) held = null;
    }
    return shelfOffer().then(function (shelf) {
      var sig = shelf && shelf.signature ? String(shelf.signature) : '';
      /* A show added while a code sat open is the one case where reusing it would lie: the
         other device would link and find the shelf short by whatever was added. So the
         fingerprint decides — same shelf, same code; different shelf, a new code that
         supersedes the one on screen. */
      if (held && (left === null || sig === String(held.signature || ''))) {
        showTransfer(held.code, held.expires_at, held.server_time, left,
          { podcast: held.podcast || null, signature: held.signature || '' });
        return { ok: true, reused: true, code: held.code, podcast: held.podcast || null };
      }
      return mintTransfer(client, fresh, shelf);
    });
  }

  /* ---------------- session-scoped read state ---------------- */

  var readMap = {};

  function loadRead() {
    var s = ssGet(), raw, list, i;
    if (!s) return;
    try {
      raw = s.getItem(READ_KEY);
      if (!raw) return;
      list = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!list || !list.length) return;
    for (i = 0; i < list.length; i++) {
      if (typeof list[i] === 'string' && list[i]) readMap[list[i]] = true;
    }
  }

  function saveRead() {
    var s = ssGet(), ids = [], k;
    if (!s) return;
    for (k in readMap) {
      if (Object.prototype.hasOwnProperty.call(readMap, k)) ids.push(k);
    }
    if (ids.length > READ_CAP) ids = ids.slice(ids.length - READ_CAP);
    try {
      s.setItem(READ_KEY, JSON.stringify(ids));
    } catch (e) { /* quota: read state stays in memory for this page */ }
  }

  function isRead(id) {
    return !!readMap[String(id)];
  }

  function markRead(id) {
    id = String(id);
    if (readMap[id]) return false;
    readMap[id] = true;
    saveRead();
    return true;
  }

  /* ---------------- text → safely clickable text ---------------- */

  /* A trailing . , ; : ! ? ' " & is almost always the sentence, not the address.
     A closer is judged by balance instead: one without an opener is prose, so
     "(see …/a)" loses its paren while …/Foo_(bar) keeps its. */
  var URL_TAIL = /[.,;:!?'">&]+$/;
  function stripTail(candidate) {
    var url = candidate, before, i, open, close;
    for (i = 0; i < 6; i++) {
      before = url;
      url = url.replace(URL_TAIL, '');
      if (url === before) break;
    }
    for (i = 0; i < 4; i++) {
      before = url;
      open = (url.match(/\(/g) || []).length;
      close = (url.match(/\)/g) || []).length;
      if (close > open && url.charAt(url.length - 1) === ')') url = url.slice(0, -1);
      if (url.charAt(url.length - 1) === ']' && (url.match(/\[/g) || []).length === 0) url = url.slice(0, -1);
      if (url.charAt(url.length - 1) === '>') url = url.slice(0, -1);
      if (url === before) break;
    }
    return url;
  }

  /* new URL() parses, the allowlist decides. javascript:, data:, blob: and every
     other scheme fail here even if URL_SCAN is ever widened — and a hand-typed
     "javascript:…" never matches the scan in the first place. */
  function safeUrl(raw) {
    var parsed, host;
    if (!raw) return null;
    try {
      parsed = new global.URL(raw);
    } catch (e) {
      return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    host = parsed.hostname;
    if (!host || host.length < 2) return null;
    if (host.indexOf('.') < 0 && host.charAt(0) !== '[' && host !== 'localhost') return null;
    return parsed.href;
  }

  /* One line → ordered runs of plain text and links, never a markup string.
     A character peeled off the end of a URL stays in the text run that follows
     it, so the line can be rebuilt by concatenation with nothing lost or
     doubled. */
  function splitLine(line) {
    var parts = [], last = 0, raw, url, end, m;
    line = String(line == null ? '' : line);
    URL_SCAN.lastIndex = 0;
    while ((m = URL_SCAN.exec(line)) !== null) {
      raw = m[0];
      url = stripTail(raw);
      if (!url || !safeUrl(url)) continue;
      end = m.index + url.length;
      if (m.index > last) parts.push({ kind: 'text', value: line.slice(last, m.index) });
      parts.push({ kind: 'link', value: url });
      last = end;
      URL_SCAN.lastIndex = end;
    }
    if (last < line.length) parts.push({ kind: 'text', value: line.slice(last) });
    return parts;
  }

  function linkNode(url) {
    var a = el('a', 'vs-link');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = url;
    a.setAttribute('title', 'Open in a new tab');
    return a;
  }

  function linkifyInto(node, line) {
    var parts = splitLine(line), i;
    for (i = 0; i < parts.length; i++) {
      if (parts[i].kind === 'link') node.appendChild(linkNode(parts[i].value));
      else node.appendChild(doc.createTextNode(parts[i].value));
    }
    return node;
  }

  /* Each body line keeps its own paragraph: a two-line message reads as two
     lines, and a blank source line stays as spacing rather than vanishing. */
  function renderBodyInto(host, body) {
    var lines = String(body == null ? '' : body).replace(/\r\n?/g, '\n').split('\n');
    var i, p;
    host.textContent = '';
    for (i = 0; i < lines.length; i++) {
      p = el('p', 'vs-line');
      if (!lines[i]) {
        p.className = 'vs-line vs-line--gap';
        p.appendChild(doc.createTextNode(' '));
      } else {
        if (/^\s*([•▪‣◦*\-–])\s/.test(lines[i])) addClass(p, 'vs-line--list');
        linkifyInto(p, lines[i]);
      }
      host.appendChild(p);
    }
    return lines.length;
  }

  /* ---------------- star profile → presentation tokens ---------------- */

  function baseSettings() {
    var api = global.VoidSignalsApi;
    var d = (api && api.DEFAULTS) || {};
    return {
      preset: d.preset || 'organic', style: d.style || 'spark', color: d.color || 'gold',
      motion: d.motion || 'animated', size: num(d.size, 1), brightness: num(d.brightness, 1),
      glow: num(d.glow, 1), softness: num(d.softness, 0),
      motionIntensity: num(d.motionIntensity, 1),
      glowTransitionMs: num(d.glowTransitionMs, 900), drift: num(d.drift, 0.35)
    };
  }

  var RANGES = {
    size: [0.5, 2.2], brightness: [0.3, 1.6], glow: [0, 2], softness: [0, 1],
    motionIntensity: [0, 1.6], glowTransitionMs: [120, 2600], drift: [0, 1.2]
  };
  var ENUMS = {
    preset: ['organic', 'constellation', 'circular', 'spiral', 'geometric', 'heart', 'star'],
    style: ['spark', 'point', 'bloom', 'hairline'],
    color: ['gold', 'silver', 'white', 'ember', 'ice'],
    motion: ['animated', 'static']
  };

  /* The API module owns the contract; this local copy only runs if an older
     bundle is on the page, so a bad setting can never reach the CSS. */
  function clampSettings(settings) {
    var api = global.VoidSignalsApi, base = baseSettings(), out = {}, k, v;
    if (api && api.fullSettings) {
      try {
        return api.fullSettings(settings || {});
      } catch (e) { /* fall through to the local clamp */ }
    }
    for (k in base) {
      if (!Object.prototype.hasOwnProperty.call(base, k)) continue;
      v = settings && settings[k] !== undefined ? settings[k] : base[k];
      if (RANGES[k]) out[k] = clamp(num(v, base[k]), RANGES[k][0], RANGES[k][1]);
      else out[k] = ENUMS[k].indexOf(String(v)) >= 0 ? String(v) : base[k];
    }
    return out;
  }

  /* A message's own profile wins; otherwise the most specific assignment the
     admin made, mirroring the way profiles are scoped: category, then
     importance, then global. Only activated profiles ever reach this payload,
     so a saved-but-unactivated id simply falls through. */
  function profileFor(payload, msg) {
    var a = payload && payload.assignments, profiles = payload && payload.profiles, id;
    if (!profiles) return null;
    if (msg.profile_id && profiles[msg.profile_id]) return profiles[msg.profile_id].settings || null;
    if (!a) return null;
    id = (a.byCategory && a.byCategory[msg.category]) ||
      (a.byImportance && a.byImportance[msg.importance]) || a.global || null;
    if (!id || !profiles[id]) return null;
    return profiles[id].settings || null;
  }

  /* The --ss-* motion tokens are the whole contract with the stylesheet:
     `--ss-breath` is half a cycle, `--ss-motion` drives the scale swing (up to 1.6,
     which is what Motion depth means), `--ss-amp` drives the opacity swing and
     `--ss-opcap` is the ceiling it swings under, both capped so no keyframe needs
     min(), which is newer than this page's Chromium 70 floor. A calm device gets a
     third of the amplitude on a longer cycle: still alive, never a repaint contest
     with the Galaxy. */
  function tokenMap(settings, still) {
    var rim = COLOR_RIMS[settings.color] || COLOR_RIMS.gold;
    var quiet = !still && calm();
    var amp = still ? 0 : clamp(settings.motionIntensity * (quiet ? 0.34 : 1), 0, 1.6);
    var period = (still ? 7.5 : clamp(4.6 / Math.max(0.35, settings.motionIntensity), 2.6, 8)) * (quiet ? 1.9 : 1);
    return {
      '--ss-a': rim[0], '--ss-b': rim[1], '--ss-core': rim[2],
      '--ss-size': String(settings.size), '--ss-bright': String(settings.brightness),
      /* The opacity the star breathes around. Brightness above 1 is real (it drives the
         halo), but opacity clamps at 1 on the way in, so a bright profile used to spend
         the whole cycle pressed against the ceiling: the brightness half of the breath
         was invisible. Same reason --ss-amp is pre-capped — min() is younger than this
         page's Chromium 70 floor. */
      '--ss-opcap': Math.min(1, settings.brightness).toFixed(2),
      '--ss-glow': String(settings.glow),
      '--ss-soft': (settings.softness * 2.4).toFixed(2) + 'px',
      '--ss-motion': still ? '0' : amp.toFixed(2),
      '--ss-amp': still ? '0' : Math.min(1, amp).toFixed(2),
      '--ss-breath': period.toFixed(2) + 's',
      '--ss-glow-ms': Math.round(settings.glowTransitionMs) + 'ms',
      '--ss-drift': still ? '0.00' : (settings.drift * (quiet ? 0.5 : 1)).toFixed(2)
    };
  }

  /* Same token names the Star Studio stage consumes, so what the owner tunes in
     the admin preview is literally what a visitor sees. `inherit` is the token
     map the layer already provides: a star only restates what differs. */
  function writeTokens(node, settings, still, inherit) {
    var t = tokenMap(settings, still), k;
    for (k in t) {
      if (!Object.prototype.hasOwnProperty.call(t, k)) continue;
      if (inherit && t[k] === inherit[k]) {
        /* Giving the token back to the layer means removing the star's own copy. A node
           that was painted still and is now animated used to keep `--ss-motion: 0` inline
           forever, and an inline zero outranks the layer: the star stayed dead while the
           profile said it should breathe. */
        node.style.removeProperty(k);
        continue;
      }
      node.style.setProperty(k, t[k]);
    }
  }

  /* ---------------- geometry ---------------- */

  function orb() {
    var vd = global.VoidDomains, g = null, w = num(global.innerWidth, 1280), h = num(global.innerHeight, 720);
    try {
      if (vd && vd.getOrbGeometry) g = vd.getOrbGeometry();
    } catch (e) {
      g = null;
    }
    if (g && isFinite(g.cx) && isFinite(g.cy) && isFinite(g.R) && g.R > 0) {
      return { cx: g.cx, cy: g.cy, R: g.R, hole: num(g.hole, 0), w: w, h: h, live: true };
    }
    /* No live visualizer (closed panel, lightweight mode, TV): the CSS orb the
       page would draw is the reference, at the same constants. */
    return { cx: w / 2, cy: h * 0.45, R: Math.min(w, h) * 0.37, hole: 0, w: w, h: h, live: false };
  }

  function reservedRects() {
    var out = [], i, nodes, j, r, k, whole;
    for (i = 0; i < AVOID_SELECTORS.length; i++) {
      nodes = doc.querySelectorAll(AVOID_SELECTORS[i]);
      for (j = 0; j < nodes.length; j++) {
        if (nodes[j].id === LAYER_ID || !nodes[j].getBoundingClientRect) continue;
        r = nodes[j].getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) continue;
        out.push({
          left: r.left - 12, top: r.top - 12,
          right: r.right + 12, bottom: r.bottom + 12,
          area: (r.width + 24) * (r.height + 24)
        });
      }
    }
    /* A near-full-screen element is not chrome to route around, it already owns
       the screen; reserving it would leave nowhere to place anything. */
    whole = num(global.innerWidth, 1) * num(global.innerHeight, 1);
    for (k = out.length - 1; k >= 0; k--) {
      if (out[k].area > whole * 0.35) out.splice(k, 1);
    }
    return out;
  }

  function inRect(x, y, half, rects) {
    var i;
    for (i = 0; i < rects.length; i++) {
      if (x + half > rects[i].left && x - half < rects[i].right &&
        y + half > rects[i].top && y - half < rects[i].bottom) return true;
    }
    return false;
  }

  function tooClose(x, y, placed) {
    var i, dx, dy;
    for (i = 0; i < placed.length; i++) {
      dx = x - placed[i].x;
      dy = y - placed[i].y;
      if (dx * dx + dy * dy < SEP_PX * SEP_PX) return true;
    }
    return false;
  }

  /* Where a star of an arrangement wants to sit: an angle, and a fraction of the ring
     band (0 is just clear of the disc, 1 is the outer edge). Pixels are place()'s
     business; this is the one definition of the seven figures, shared with the Star
     Studio preview through VoidSignalsPublic.studio so a slider tunes the shape the sky
     actually draws. `nudge` is the escape step place() takes when a slot is covered:
     organic wanders the way it always did, a shaped figure slides along itself so the
     pattern survives being squeezed rather than collapsing into noise. */
  var TAU = Math.PI * 2;
  var ARRANGEMENTS = {
    organic: 1, constellation: 1, circular: 1, spiral: 1, geometric: 1, heart: 1, star: 1
  };

  /* place() asks for a way out when a slot is covered; a shaped figure takes it along
     itself. The step alternates outward and inward — a nudge that only ever grew pushed
     the lower half of a ring off the screen, and every one of those stars then fell
     through to the organic fallback, so a "circular" sky was half organic. */
  function escape(nudge, step) {
    var k = Math.ceil(nudge / 2) * step;
    return nudge % 2 === 1 ? -k : k;
  }

  function arrange(preset, i, n, seedA, seedR, nudge) {
    var t, ang, q, hx, hy;
    n = n > 1 ? n : 1;
    if (preset === 'circular') {
      return {
        ang: (i / n) * TAU - Math.PI / 2 + seedA * 0.06 + nudge * 0.055,
        rad: 0.42 + (seedR - 0.5) * 0.16 + escape(nudge, 0.05)
      };
    }
    if (preset === 'spiral') {
      t = i / n;
      return {
        ang: -1.1 + t * TAU * 2.2 + seedA * 0.10 + nudge * 0.05,
        rad: 0.04 + t * 0.86 + (seedR - 0.5) * 0.06 + escape(nudge, 0.045)
      };
    }
    if (preset === 'constellation') {
      /* Three short arms: a field that reads as figures rather than as noise. */
      t = Math.floor(i / 3);
      return {
        ang: (i % 3) * 2.094 + 0.5 + t * 0.34 + seedA * 0.24 + nudge * 0.05,
        rad: 0.12 + (i % 3) * 0.22 + t * 0.12 + seedR * 0.08 + escape(nudge, 0.05)
      };
    }
    if (preset === 'geometric') {
      /* A square frame: its boundary sits between 1 and sqrt(2) from the centre, and
         that ratio is the whole figure. The radius is read from the nudged angle so an
         escape step travels along the frame rather than off it. */
      ang = (i / n) * TAU + 0.7853982 + seedA * 0.05 + nudge * 0.03;
      q = 1 / Math.max(Math.abs(Math.cos(ang)), Math.abs(Math.sin(ang)));
      return { ang: ang, rad: 0.24 + (q - 1) * 1.55 + seedR * 0.05 + escape(nudge, 0.02) };
    }
    if (preset === 'heart') {
      t = (i / n) * TAU + nudge * 0.045;
      hx = 16 * Math.pow(Math.sin(t), 3);
      hy = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
      q = Math.sqrt(hx * hx + hy * hy) / 17;
      return {
        ang: Math.atan2(-hy, hx) + seedA * 0.04,
        rad: 0.05 + clamp(q, 0, 1) * 0.88 + escape(nudge, 0.03)
      };
    }
    if (preset === 'star') {
      /* Five points, read off the angle rather than the index: three signals or fourteen
         trace the same outline instead of a different polygon each time. */
      ang = (i / n) * TAU - Math.PI / 2 + seedA * 0.04 + nudge * 0.04;
      q = (((ang * 5 / TAU) % 1) + 1) % 1;
      return { ang: ang, rad: 0.18 + Math.abs(q - 0.5) * 1.44 + seedR * 0.04 + escape(nudge, 0.02) };
    }
    /* organic, and anything this build does not know: the golden-angle walk. */
    return { ang: i * GOLDEN + seedA * 0.9 + nudge * 0.235, rad: ((seedR + nudge * 0.11) % 1) * 0.82 };
  }

  function arrangementOf(presetFor, id) {
    var p = typeof presetFor === 'function' ? presetFor(id) : presetFor;
    return Object.prototype.hasOwnProperty.call(ARRANGEMENTS, p) ? p : 'organic';
  }

  /* Stars orbit the core rather than land on it. Two promises hold for every figure:
     order comes from the sorted id list, so an unrelated arrival cannot reshuffle the
     sky, and a star is counted inside its own arrangement, so a category-scoped figure
     is not shuffled by how many unrelated messages sort before it. A candidate is
     rejected if it would cover the disc, a control, or another star; when the figure
     cannot fit at all it falls back to the organic walk, and only then to a position
     that shares a little room. Nothing is ever dropped for spacing alone: a star close
     to its neighbour is still a notification, and a star that was skipped is one this
     visitor never sees. */
  function place(idList, g, rects, presetFor) {
    var out = [], i, t, key, k, ok, cand;
    var half = 13;
    var ring = Math.max(g.R, g.hole * 0.9);
    var inner = ring * 1.16 + 10;
    var outer = ring * 1.95;

    /* Polar → screen for one candidate, with the vertical squash that fits wide-but-short
       viewports. The squash shortens the vertical radius, so the offset is pushed back out
       to `inner`: that keeps the promise the disc guard is built on. */
    function screenOf(a, rad) {
      var r = inner + (outer - inner) * clamp(rad, 0, 0.98);
      var ox = Math.cos(a) * r;
      var oy = Math.sin(a) * r * 0.9;
      var m = Math.sqrt(ox * ox + oy * oy);
      if (m < inner) {
        ox = ox * (inner / (m || 1));
        oy = oy * (inner / (m || 1));
      }
      return { x: g.cx + ox, y: g.cy + oy };
    }

    /* tight=true keeps every guard; tight=false is the crowded fallback and gives up
       separation only, never the disc, the edge or a reserved area. */
    function attempt(id, key, slot, total, seedA, seedR, tight) {
      var p, s, j;
      for (j = 0; j < 26; j++) {
        p = arrange(key, slot, total, seedA, seedR, j);
        s = screenOf(p.ang, p.rad);
        if (s.x < EDGE_PX || s.y < EDGE_PX || s.x > g.w - EDGE_PX || s.y > g.h - EDGE_PX) continue;
        if (inRect(s.x, s.y, half, rects)) continue;
        if (tight && tooClose(s.x, s.y, out)) continue;
        out.push({ id: id, x: Math.round(s.x * 10) / 10, y: Math.round(s.y * 10) / 10 });
        return true;
      }
      return false;
    }

    var keys = [], group = {}, total = {};
    for (i = 0; i < idList.length; i++) {
      key = arrangementOf(presetFor, idList[i]);
      keys.push(key);
      total[key] = (total[key] || 0) + 1;
    }
    for (i = 0; i < idList.length; i++) {
      var seedR = unit('r' + idList[i]);
      var seedA = unit('a' + idList[i]);
      key = keys[i];
      group[key] = (group[key] || 0) + 1;
      k = group[key] - 1;
      cand = key === 'organic' ? [[key, k, total[key]]] : [[key, k, total[key]], ['organic', i, idList.length]];
      ok = false;
      for (t = 0; t < cand.length && !ok; t++) {
        ok = attempt(idList[i], cand[t][0], cand[t][1], cand[t][2], seedA, seedR, true);
      }
      /* The figure cannot be honoured anywhere on this viewport without two stars
         sharing room. Keep the shape and let them touch. */
      for (t = 0; t < cand.length && !ok; t++) {
        ok = attempt(idList[i], cand[t][0], cand[t][1], cand[t][2], seedA, seedR, false);
      }
      /* Still nowhere at all — a viewport smaller than the disc itself. Keep the message
         reachable in the list and let a resize try again. */
      if (!ok) out.push({ id: idList[i], x: null, y: null });
    }
    return out;
  }

  /* ---------------- module state ---------------- */

  var state = {
    started: false, api: null, host: null, version: null, fetches: 0, polls: 0,
    errors: 0, lastError: '', skipped: '', geometry: 'none', placed: 0, unplaced: 0, booted: false,
    items: {}, order: [], nodes: {}, profile: {},
    globalSettings: baseSettings(), globalTokens: {}, motionOff: false,
    motionCalm: false, motionReason: '',
    timer: 0, retryAt: 0, expiry: {}, reveal: null, revealFor: null, mount: 'none',
    veiled: false, veilTimer: 0,
    lastFocus: null, layerListeners: [], revealListeners: [], transferListeners: [],
    noticeListeners: [],
    /* Identity. The token lives in localStorage and in this field; the rest is this
       visit's bookkeeping for the counters the suite reads. */
    token: '', identityId: '', identityState: '', identityPending: null,
    dismissedThisVisit: {}, dismissalRetried: false, transfer: null, lastTransfer: null, notice: null,
    dismissals: 0, exports: 0, imports: 0, lastImport: 0, notices: 0, declines: 0
  };

  function on(target, ev, fn, bucket, capture) {
    target.addEventListener(ev, fn, !!capture);
    bucket.push([target, ev, fn, capture]);
  }

  function clearBucket(bucket) {
    var i;
    for (i = 0; i < bucket.length; i++) {
      try {
        bucket[i][0].removeEventListener(bucket[i][1], bucket[i][2], !!bucket[i][3]);
      } catch (e) { /* node already detached */ }
    }
    bucket.length = 0;
  }

  /* The stars belong to the Galaxy surface: #void-music-root is fixed and inset 0 and
     already holds #void-god-galaxy. Inside that container the shell owns the ordering
     (void-domains.css gives every child z-index 2, above the disc at 0 and under the
     rail at 1100), so the layer's own 950 only decides where the body fallback sits.
     Mounting on document.body instead puts the layer under the galaxy surface, so a
     real click lands on #void-god-galaxy rather than the star — and body.void-music-on
     force-hides every direct body child outside its allowlist. */
  /* The container is a host only while it is *rendered*. void-music.js builds
     #void-music-root on the first Galaxy open and gives it [hidden] again on exit, and
     void-music.css turns [hidden] into display:none — which takes the whole subtree,
     stars included, out of the page and out of the tab order, so a visitor in the silent
     sky would find an empty Galaxy. The layer therefore follows the container's rendered
     state in both directions, which is the rule void-support.js already applies to its
     dialog. */
  function galaxyHost() {
    var root = doc.getElementById('void-music-root');
    return (root && !root.hidden) ? root : null;
  }

  function ensureMount() {
    var host = state.host, root;
    if (!host) return false;
    root = galaxyHost();
    var want = root || doc.body;
    if (host.parentNode === want) return false;
    if (root) removeClass(host, 'vs-layer--body'); else addClass(host, 'vs-layer--body');
    want.appendChild(host);
    state.mount = root ? 'galaxy' : 'body';
    rehostSurfaces();
    return true;
  }

  /* The layer follows the container; the surfaces it already opened have to follow too.
     A message opened in the moment before the shell builds #void-music-root is a direct
     child of <body> at that instant, and Music mode force-hides and disarms every body
     child outside its allowlist — so the visitor would have an open dialog that paints
     under the Galaxy, takes no click, and cannot even be closed. Re-parenting a modal
     dialog inside the same document keeps its place in the top layer and keeps it open,
     which is what makes this a move rather than a reopen. The trip works both ways: when
     the container stops rendering, a dialog left inside it would be invisible and
     unclosable, and the layer only sits on <body> while Music mode is off, so nothing is
     sweeping body children at that moment. */
  function rehostSurfaces() {
    var host = (state.host && state.host.parentNode) || null, nodes, i, moved = 0, focus;
    if (!host) return 0;
    nodes = doc.querySelectorAll('dialog.vs-reveal, dialog.vs-transfer, dialog.vs-import');
    for (i = 0; i < nodes.length; i++) {
      if (nodes[i].parentNode === host) continue;
      host.appendChild(nodes[i]);
      moved++;
    }
    /* Moving a node takes the caret with it, and a dialog nobody can see the caret in is
       a dialog a keyboard or a remote cannot answer. */
    if (moved && doc.activeElement === doc.body) {
      focus = host.querySelector('dialog[open] button');
      if (focus && focus.focus) focus.focus();
    }
    return moved;
  }

  function mountHost() {
    var host = doc.getElementById(LAYER_ID), root;
    if (host) {
      state.host = host;
      state.mount = host.parentNode === galaxyHost() ? 'galaxy' : 'body';
      ensureMount();
      return host;
    }
    root = galaxyHost();
    host = el('div', 'vs-layer' + (root ? '' : ' vs-layer--body'));
    host.id = LAYER_ID;
    host.setAttribute('role', 'group');
    host.setAttribute('aria-label', 'Void signals');
    state.mount = root ? 'galaxy' : 'body';
    (root || doc.body).appendChild(host);
    return host;
  }

  function reducedMotion() {
    try {
      return !!(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      return false; /* no matchMedia: the CSS query still applies where it exists */
    }
  }

  /* Why a star might not move, in the order a request beats a measurement.
     `reduced-motion` is what the visitor asked for; `lowfx` is what this machine
     measured; `profile` is the owner's own `motion: static`. Only the first stops
     the sky outright — see calm(). */
  function motionReason() {
    var tv = global.VoidTv;
    if (reducedMotion()) return 'reduced-motion';
    if (tv && tv.lowfx && tv.lowfx()) return 'lowfx';
    return '';
  }

  /* A visitor who asked for reduced motion gets still stars, everywhere. A device that
     merely measured badly used to get the same silence, which no visitor could tell
     apart from a broken sky — so LowFX now only dampens, in tokenMap() and in the CSS
     that lifts void-tv.css's blanket clamp off these two nodes. */
  function forceStill() {
    return motionReason() === 'reduced-motion';
  }

  function calm() {
    return motionReason() === 'lowfx';
  }

  function stillFor(msg) {
    return forceStill() || settingsFor(msg).motion === 'static';
  }

  function settingsFor(msg) {
    var own = state.profile[msg.id];
    return own || state.globalSettings;
  }

  /* The arrangement a star follows comes from the same profile that paints it, so an
     Arrangement change moves the sky and not only the studio preview. Keyed by id,
     because place() works from the sorted id list it is given. */
  function placeArrangement(id) {
    var s = state.profile[id] || state.globalSettings;
    return (s && s.preset) || 'organic';
  }

  /* ---------------- music-aware presentation ---------------- */

  /* The engine's own state, re-read rather than remembered: `playing` is the music element
     not being paused, and `sessionOwner()` says whether Music holds that element or a
     Podcast guest does. A guest always has the music element paused, so podcast playback on
     its own can never answer true here, and this layer never has to guess from an element's
     existence, a URL, a buffer state or a stale flag. */
  function musicPlaying() {
    var vm = global.VoidMusic, st;
    if (!vm || !vm.getState || !vm.sessionOwner) return false;
    try {
      st = vm.getState();
      return !!(st && st.playing) && vm.sessionOwner() === 'music';
    } catch (e) {
      return false; /* an unreadable player is not a reason to hide anybody's messages */
    }
  }

  /* One class on the layer: the stars keep their nodes, their places and their read state,
     and nothing is dismissed, deleted or re-fetched by a veil. */
  function setVeil(on) {
    if (!state.host || state.veiled === on) return state.veiled;
    state.veiled = on;
    if (on) addClass(state.host, VEIL_CLASS); else removeClass(state.host, VEIL_CLASS);
    return on;
  }

  function syncPresentation() {
    if (state.veilTimer) { global.clearTimeout(state.veilTimer); state.veilTimer = 0; }
    if (musicPlaying()) return setVeil(true);
    if (!state.veiled) return setVeil(false);
    /* Already veiled and the player just reported a stop: hold the sky down for one grace
       period, then ask the player again. A switch resumes inside it and never flickers. */
    state.veilTimer = global.setTimeout(function () {
      state.veilTimer = 0;
      if (!musicPlaying()) setVeil(false);
    }, VEIL_GRACE_MS);
  }

  function starLabel(msg) {
    return (isRead(msg.id) ? 'Read signal: ' : 'New signal: ') + (msg.title || 'Untitled signal');
  }

  function makeStar(msg, pos, quiet) {
    var btn = el('button', 'vs-sig vs-sig--' + (msg.importance === 'important' ? 'important' : 'ambient'));
    var core = el('span', 'vs-core');
    var glyph = el('span', 'vs-glyph');
    var still = stillFor(msg);
    btn.type = 'button';
    btn.setAttribute('data-signal-id', msg.id);
    btn.setAttribute('aria-label', starLabel(msg));
    btn.setAttribute('data-style', settingsFor(msg).style);
    if (still) addClass(btn, 'is-still');
    btn.style.left = pos.x + 'px';
    btn.style.top = pos.y + 'px';
    writeTokens(btn, settingsFor(msg), still, state.globalTokens);
    /* Per-star phase so a cluster never breathes in lockstep. */
    btn.style.setProperty('--vs-phase', (-unit('d' + msg.id) * 6).toFixed(2) + 's');
    btn.style.setProperty('--vs-tilt', (unit('t' + msg.id) * 44 - 22).toFixed(1) + 'deg');
    core.appendChild(glyph);
    btn.appendChild(core);
    if (isRead(msg.id)) addClass(btn, 'is-read');
    /* Only a signal that arrived during this visit gets the flourish: a first
       paint of six old messages should not flicker the whole sky at once. */
    if (quiet) {
      addClass(btn, 'is-in');
    } else {
      addClass(btn, 'is-arriving');
      global.setTimeout(function () {
        removeClass(btn, 'is-arriving');
        addClass(btn, 'is-in');
      }, 1200);
    }
    on(btn, 'click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      openMessage(msg.id);
    }, state.layerListeners);
    return btn;
  }

  function syncStars() {
    var host = state.host, g, rects, ids = [], spots, i, msg, pos, node, still, id;
    if (!host) return 0;
    ensureMount();
    for (i = 0; i < state.order.length; i++) {
      /* A star this visitor just closed goes with the click, not at the next read:
         the removal pass below takes any node whose id is missing from this list. */
      id = state.order[i];
      if (state.items[id] && !hiddenThisVisit(id)) ids.push(id);
    }
    if (ids.length > MAX_STARS) ids = ids.slice(0, MAX_STARS);
    g = orb();
    rects = reservedRects();
    spots = place(ids, g, rects, placeArrangement);
    state.geometry = g.live ? 'webgl' : 'fallback';
    state.placed = 0;
    state.unplaced = 0;
    for (i = 0; i < ids.length; i++) {
      id = ids[i];
      msg = state.items[id];
      pos = spots[i];
      if (pos.x === null) {
        /* Counted rather than silent: a figure that cannot fit this viewport is a fact
           the owner can see, not a message that quietly stopped existing. */
        state.unplaced++;
        if (state.nodes[id]) {
          host.removeChild(state.nodes[id]);
          delete state.nodes[id];
        }
        continue;
      }
      state.placed++;
      node = state.nodes[id];
      still = stillFor(msg);
      if (!node) {
        node = makeStar(msg, pos, !state.booted);
        state.nodes[id] = node;
        host.appendChild(node);
      } else {
        node.style.left = pos.x + 'px';
        node.style.top = pos.y + 'px';
        node.setAttribute('data-style', settingsFor(msg).style);
        if (still) addClass(node, 'is-still'); else removeClass(node, 'is-still');
        writeTokens(node, settingsFor(msg), still, state.globalTokens);
      }
      node.setAttribute('aria-label', starLabel(msg));
      /* Both directions: read state lives in sessionStorage, so a node that outlives
         its own entry (cleared elsewhere, or a fresh visit) has to brighten again. */
      if (isRead(msg.id)) addClass(node, 'is-read'); else removeClass(node, 'is-read');
    }
    for (id in state.nodes) {
      if (!Object.prototype.hasOwnProperty.call(state.nodes, id)) continue;
      if (ids.indexOf(id) >= 0) continue;
      host.removeChild(state.nodes[id]);
      delete state.nodes[id];
    }
    host.setAttribute('data-count', String(ids.length));
    host.setAttribute('data-placed', String(state.placed));
    host.setAttribute('data-unplaced', String(state.unplaced));
    host.setAttribute('data-geometry', state.geometry);
    return state.placed;
  }

  /* One message, one star: a repeated poll updates the node, never adds a twin. */
  function setItems(messages) {
    var seen = {}, i, id, msg, next = [], k;
    messages = messages || [];
    for (i = 0; i < messages.length; i++) {
      msg = messages[i];
      id = msg && msg.id != null ? String(msg.id) : '';
      if (!id || seen[id]) continue;
      if (hiddenThisVisit(id)) { seen[id] = true; continue; }
      if (typeof msg.title !== 'string' && typeof msg.body !== 'string') continue;
      seen[id] = true;
      state.items[id] = msg;
      next.push(id);
    }
    next.sort();
    state.order = next;
    for (k in state.profile) {
      if (!Object.prototype.hasOwnProperty.call(state.profile, k)) continue;
      if (!seen[k]) delete state.profile[k];
    }
    for (k in state.items) {
      if (!Object.prototype.hasOwnProperty.call(state.items, k)) continue;
      if (seen[k]) continue;
      delete state.items[k];
      if (state.expiry[k]) {
        global.clearTimeout(state.expiry[k]);
        delete state.expiry[k];
      }
      if (state.revealFor === k) closeReveal();
    }
    syncStars();
    return next.length;
  }

  function scheduleExpiry() {
    var now = Math.floor(Date.now() / 1000), i, id, msg, delay;
    for (i = 0; i < state.order.length; i++) {
      id = state.order[i];
      msg = state.items[id];
      if (!msg || !msg.expires_at || state.expiry[id]) continue;
      delay = Math.max(1000, (num(msg.expires_at, 0) - now) * 1000);
      if (delay > 2147000000) continue; /* beyond a timer's reach: the next poll covers it */
      (function (messageId) {
        state.expiry[messageId] = global.setTimeout(function () {
          delete state.expiry[messageId];
          if (!state.items[messageId]) return;
          delete state.items[messageId];
          state.order = state.order.filter(function (x) { return x !== messageId; });
          syncStars();
        }, delay);
      })(id);
    }
  }

  function applyProfile(payload) {
    var i, id, msg;
    state.globalSettings = clampSettings((payload.assignments && payload.assignments.global &&
      payload.profiles[payload.assignments.global] && payload.profiles[payload.assignments.global].settings) || {});
    state.motionOff = forceStill();
    state.motionCalm = calm();
    /* Readable from the outside on purpose: "the stars do not move" is otherwise a bug
       report with no evidence attached to it. */
    state.motionReason = motionReason() ||
      (state.globalSettings.motion === 'static' ? 'profile' : 'live');
    state.globalTokens = tokenMap(state.globalSettings, state.motionOff);
    for (i = 0; i < state.order.length; i++) {
      id = state.order[i];
      msg = state.items[id];
      if (!msg) continue;
      if (payload.profiles && Object.keys(payload.profiles).length) {
        /* Only a real assignment belongs in the map. Storing the built-in defaults for an
           unassigned message shadowed the global profile behind `settingsFor`'s fallback,
           so a star kept the previous profile's Arrangement and Motion: the sky painted
           half old, half new. */
        var own = profileFor(payload, msg);
        if (own) state.profile[id] = clampSettings(own);
        else delete state.profile[id];
      }
    }
    if (state.host) {
      writeTokens(state.host, state.globalSettings, state.motionOff, null);
      state.host.setAttribute('data-style', state.globalSettings.style);
      state.host.setAttribute('data-preset', state.globalSettings.preset);
      state.host.setAttribute('data-color', state.globalSettings.color);
      state.host.setAttribute('data-motion', state.motionOff ? 'static' : 'animated');
      state.host.setAttribute('data-motion-reason', state.motionReason);
    }
    syncStars();
  }

  /* ---------------- the reveal surface ---------------- */

  function categoryLabel(msg) {
    var name = CATEGORY_LABEL[String(msg.category || 'general')] || 'Signal';
    return msg.importance === 'important' ? name + ' · needs a look' : name;
  }

  /* A fresh node every time: re-appending the same <dialog> would re-enter the
     previous message's listeners along with its old text. */
  function buildReveal(msg) {
    var dlg = el('dialog', 'vs-reveal vs-reveal--' + (msg.importance === 'important' ? 'important' : 'ambient'));
    var head = el('div', 'vs-reveal__head');
    var kind = el('span', 'vs-reveal__kind');
    var close = el('button', 'vs-reveal__close');
    var title = el('h2', 'vs-reveal__title');
    var body = el('div', 'vs-reveal__body');
    var foot = el('div', 'vs-reveal__foot');
    var dismiss = el('button', 'vs-reveal__dismiss');
    dlg.setAttribute('aria-labelledby', 'vs-reveal-title');
    var meta = msg.metadata || {};
    if (meta.lang) dlg.setAttribute('lang', String(meta.lang).slice(0, 20));
    if (meta.occasion) dlg.setAttribute('data-occasion', String(meta.occasion).slice(0, 24));
    kind.textContent = categoryLabel(msg);
    close.type = 'button';
    close.textContent = 'Close';
    close.setAttribute('aria-label', 'Close this signal');
    dismiss.type = 'button';
    dismiss.textContent = 'Back to the galaxy';
    title.id = 'vs-reveal-title';
    title.textContent = msg.title || 'Signal';
    renderBodyInto(body, msg.body);
    head.appendChild(kind);
    head.appendChild(close);
    /* The affordance lives here rather than on the page: a message is the only moment
       a visitor has a reason to mention which messages they have already closed, and
       an operator's own message is not one of those moments. */
    if (msg.automatic === true) {
      var carry = el('button', 'vs-reveal__carry');
      carry.type = 'button';
      carry.textContent = 'Close these on my other device';
      on(carry, 'click', function (ev) {
        ev.preventDefault();
        closeReveal();
        exportIdentity();
      }, state.revealListeners);
      foot.appendChild(carry);
    }
    foot.appendChild(dismiss);
    dlg.appendChild(head);
    dlg.appendChild(title);
    dlg.appendChild(body);
    dlg.appendChild(foot);
    on(close, 'click', function () { closeReveal(); }, state.revealListeners);
    on(dismiss, 'click', function () { closeReveal(); }, state.revealListeners);
    /* Handled rather than defaulted so the close is one path, and so Escape and
       a backdrop click both land in it. */
    on(dlg, 'cancel', function (ev) {
      ev.preventDefault();
      closeReveal();
    }, state.revealListeners);
    on(dlg, 'click', function (ev) {
      if (ev.target === dlg) closeReveal();
    }, state.revealListeners);
    /* Music Mode owns a keydown router on document in the capture phase
       (void-music.js:2955 -> onKey), and a bare Escape with no pop open calls exit() and
       then stopImmediatePropagation(). Document capture runs before the event reaches the
       dialog, so left alone the first Escape leaves Music Mode, never fires cancel, and
       leaves the message open over a torn-down view. Window capture runs before document
       capture, which is how every other top-layer window on this page keeps its Escape
       (index.html:1635, void-invite.js:165, signals-preview/signals-layer.js:1149).
       Guarded by the reveal's own lifetime: bound when it opens, released by closeReveal(). */
    on(global, 'keydown', function (ev) {
      if (ev.key !== 'Escape' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      closeReveal();
    }, state.revealListeners, true);
    return dlg;
  }

  function closeReveal() {
    var dlg = state.reveal, back = state.lastFocus;
    if (!dlg) return false;
    state.reveal = null;
    state.revealFor = null;
    state.lastFocus = null;
    clearBucket(state.revealListeners);
    if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
    try {
      if (back && back.focus && doc.contains(back)) back.focus();
    } catch (e) { /* the star was removed while the message was open */ }
    return true;
  }

  function openMessage(id) {
    var msg = state.items[id], host, dlg, closeBtn;
    if (!msg) return false;
    if (state.revealFor === id && state.reveal) return true;
    closeReveal();
    markRead(id);
    /* Clicking an announcement is the dismissal. `=== true` and not "not false" on
       purpose: a Worker that does not send the field gets the old behaviour, and an
       operator's own message is never sent to the dismissal route at all. */
    if (msg.automatic === true) dismissSignal(id);
    /* A sibling of the star layer inside the mount container. Not inside the layer
       (it is pointer-events:none) and not on <html> or <body>: void-music.css sweeps
       the direct children of both in Music Mode (visibility/opacity/pointer-events
       with !important), which would blank the surface the visitor just opened.
       #void-music-root is allowlisted there, and is where the app keeps its own
       Galaxy-view dialogs. */
    ensureMount();
    host = (state.host && state.host.parentNode) || doc.body;
    dlg = buildReveal(msg);
    state.reveal = dlg;
    state.revealFor = id;
    state.lastFocus = doc.activeElement;
    host.appendChild(dlg);
    if (typeof dlg.showModal === 'function') {
      try {
        dlg.showModal();
      } catch (e) {
        dlg.setAttribute('open', ''); /* already-open or unsupported: still readable */
      }
    } else {
      addClass(dlg, 'vs-reveal--plain');
      dlg.setAttribute('open', '');
    }
    syncStars();
    closeBtn = dlg.querySelector('.vs-reveal__close');
    if (closeBtn && closeBtn.focus) closeBtn.focus();
    return true;
  }

  /* ---------------- data ---------------- */

  function apiClient() {
    if (state.api) return state.api;
    var api = global.VoidSignalsApi;
    if (!api || !api.forPage) return null;
    /* The transport asks for the token on every request, so an import that happens
       after the first paint is already reflected in the next read. */
    state.api = api.forPage(visitorToken);
    return state.api;
  }

  function noteError(text) {
    state.errors++;
    state.lastError = String(text || 'unavailable');
    state.retryAt = Date.now() + RETRY_MS;
  }

  /* Every public method already resolves; a rejection here would mean the
     fetch wrapper itself threw, which must not reach the Galaxy. */
  function loadFeed(withProfile) {
    var client = apiClient();
    if (!client) {
      state.skipped = 'no-api';
      return Promise.resolve(false);
    }
    state.fetches++;
    return (withProfile && client.state ? client.state(40) : client.feed(40)).then(function (r) {
      if (!r || !r.ok) {
        noteError(r && r.error);
        return false;
      }
      var payload = r.data || {};
      state.lastError = '';
      state.retryAt = 0;
      state.version = num(payload.version, state.version);
      setItems(payload.messages || []);
      if (payload.profiles) applyProfile(payload);
      scheduleExpiry();
      state.booted = true;
      state.polls++;
      return true;
    }, function (e) {
      noteError(e && e.message ? e.message : e);
      return false;
    });
  }

  function poll() {
    var client = apiClient();
    if (!client || doc.hidden) return;
    state.fetches++;
    client.health().then(function (r) {
      if (!r || !r.ok) {
        noteError(r && r.error);
        return;
      }
      var v = num(r.data && r.data.version, state.version);
      if (state.version !== null && v === state.version) return;
      loadFeed(true);
    });
  }

  var resizeTimer = 0;

  function onResize() {
    if (resizeTimer) global.clearTimeout(resizeTimer);
    resizeTimer = global.setTimeout(function () {
      resizeTimer = 0;
      syncStars();
    }, RESIZE_DEBOUNCE_MS);
  }

  /* Entering the Galaxy broadcasts after the container is already visible, so the layer
     can move in on the event. Exiting does not: exit() clears body.void-music-on at once
     but only sets root.hidden when its leaving transition lands, with no event after it.
     Watching that one attribute brings the stars back without a timer that would have to
     guess the transition's length, and it stands down as soon as the layer is where it
     belongs. */
  function watchContainer() {
    var root;
    if (!global.MutationObserver || state.containerWatch) return;
    root = doc.getElementById('void-music-root');
    if (!root) return;
    state.containerWatch = new global.MutationObserver(function () {
      if (ensureMount()) syncStars();
      if (state.host && state.host.parentNode === galaxyHost() && state.containerWatch) {
        state.containerWatch.disconnect();
        state.containerWatch = null;
      }
    });
    try {
      state.containerWatch.observe(root, { attributes: true, attributeFilter: ['hidden'] });
    } catch (e) {
      state.containerWatch = null;
    }
  }

  function onMusicMode(e) {
    if (e && e.detail && e.detail.open) syncStars(); else watchContainer();
  }

  function start(opts) {
    opts = opts || {};
    if (state.started) return state;
    var tv = global.VoidTv;
    if (!global.VoidSignalsApi) {
      state.skipped = 'no-api';
      return state;
    }
    /* On a TV the D-pad would gain a stop for every signal, and the orb is
       already the only thing a viewer can reach. */
    if (!opts.force && tv && tv.tv) {
      state.skipped = 'tv';
      return state;
    }
    state.started = true;
    state.skipped = '';
    state.host = mountHost();
    loadRead();
    restoreVisitor();
    applyProfile({ profiles: {}, assignments: {} });
    /* The player already broadcasts every play-state and ownership change, so the sky only
       listens: no polling, no extra request, and one sync for a page that opens while
       Music is already running. */
    on(global, 'voidmusic:playing', syncPresentation, state.layerListeners);
    on(global, 'voidmusic:ownerchange', syncPresentation, state.layerListeners);
    on(global, 'voidmusic:mode', onMusicMode, state.layerListeners);
    syncPresentation();
    on(global, 'resize', onResize, state.layerListeners);
    on(global, 'online', function () { loadFeed(true); }, state.layerListeners);
    on(doc, 'visibilitychange', function () {
      if (doc.hidden) return;
      if (!state.retryAt || Date.now() >= state.retryAt) poll();
    }, state.layerListeners);
    /* The shell builds #void-music-root when the Galaxy view opens, which can be
       after this layer already mounted on the body fallback. A body-level layer
       then paints under that root (z-index 1000) and stops receiving clicks, so
       one observer moves it into the container as soon as the container exists. */
    if (global.MutationObserver && doc.body && state.mount !== 'galaxy') {
      watchContainer();
      state.galaxyWatch = new global.MutationObserver(function () {
        if (!ensureMount()) return;
        /* One job only: follow the layer into the container, then stand down. Leaving an
           observer on <body> for the whole visit would re-run on every shell mutation. */
        state.galaxyWatch.disconnect();
        state.galaxyWatch = null;
        syncStars();
      });
      try {
        state.galaxyWatch.observe(doc.body, { childList: true });
      } catch (e) {
        state.galaxyWatch = null;
      }
    }
    /* The order is the feature: a code that arrived in the address is spent before
       the first read, and an identity is asked for only when this browser has neither.
       Either way the sky is painted once, from what the Worker says this device may
       see — and a failure of either step still paints it, just as somebody else would. */
    var incoming = takeVisitorParam();
    var boot = incoming ? receiveTransfer(incoming, true) : Promise.resolve(null);
    boot.then(ensureIdentity).then(function () {
      loadFeed(true);
      /* A shelf an earlier scan could not write is retried once this device has its
         identity again: the cloud copy is still waiting for exactly this, and the visitor
         never agreed to lose their library to a write that happened to fail. A load that
         is itself the scan needs no retry — it has the payload in hand already, and a
         second read of the same shelf in the same minute would only fail the same way. */
      if (incoming) return null;
      return retryPendingShelf();
    });
    /* A scan aimed at a Void this device already has open never reloads it: the
       address differs only by its fragment, so the browser fires hashchange and
       stops. Without this listener the second device would show the page and quietly
       do nothing with the code somebody just aimed at it. */
    on(global, 'hashchange', function () {
      var late = takeVisitorParam();
      if (!late) return;
      receiveTransfer(late, false);
    }, state.layerListeners);
    state.timer = global.setInterval(function () {
      if (state.retryAt && Date.now() < state.retryAt) return;
      poll();
    }, num(opts.pollMs, POLL_MS));
    return state;
  }

  function stop() {
    var k;
    if (state.timer) global.clearInterval(state.timer);
    state.timer = 0;
    if (resizeTimer) global.clearTimeout(resizeTimer);
    resizeTimer = 0;
    if (state.galaxyWatch) {
      state.galaxyWatch.disconnect();
      state.galaxyWatch = null;
    }
    if (state.containerWatch) {
      state.containerWatch.disconnect();
      state.containerWatch = null;
    }
    clearBucket(state.layerListeners);
    clearBucket(state.transferListeners);
    clearBucket(state.noticeListeners);
    closeTransfer();
    state.lastTransfer = null;
    closeNotice();
    for (k in state.expiry) {
      if (Object.prototype.hasOwnProperty.call(state.expiry, k)) global.clearTimeout(state.expiry[k]);
    }
    state.expiry = {};
    /* The veil lives on the host node, and the host node goes with it, so the remembered
       flag has to go too: leave it true and a later start() would believe a class that no
       longer exists is still on the sky. */
    if (state.veilTimer) { global.clearTimeout(state.veilTimer); state.veilTimer = 0; }
    state.veiled = false;
    closeReveal();
    if (state.host && state.host.parentNode) state.host.parentNode.removeChild(state.host);
    state.host = null;
    state.mount = 'none';
    state.nodes = {};
    state.items = {};
    state.order = [];
    state.profile = {};
    state.started = false;
    state.booted = false;
    state.placed = 0;
    state.unplaced = 0;
    return state;
  }

  global.VoidSignalsPublic = {
    READ_KEY: READ_KEY,
    TOKEN_KEY: TOKEN_KEY,
    MAX_STARS: MAX_STARS,
    start: start,
    stop: stop,
    refresh: function () { return loadFeed(true); },
    open: openMessage,
    close: closeReveal,
    readState: isRead,
    /* Deliberately the only three doors to the credential: the token itself is never
       returned by anything here, because a page-level debug helper that hands back a
       bearer credential is a way to leak it that does not need a bug in this file. */
    visitor: function () {
      return {
        held: !!visitorToken(),
        identity_id: state.identityId || null,
        state: state.identityState || 'unknown',
        dismissed: Object.keys(state.dismissedThisVisit).length
      };
    },
    exportIdentity: exportIdentity,
    /* The podcast half, exposed so a test — or a visitor with a console open — can see
       what is waiting to be written rather than guessing from a sentence in a dialog.
       It reports whether something is held, never the payload itself. */
    retryShelf: retryPendingShelf,
    pendingShelf: function () { var t = shelfModule(); return !!heldShelf(t); },
    /* The consent-safe import: the identity entry's Connect action goes through
       here, never through importIdentity below, so a device that already holds a
       record is asked before it is replaced. */
    connectDevice: function (code) { return receiveTransfer(code); },
    importIdentity: function (code) { return importVisitor(code); },
    closeTransfer: closeTransfer,
    closeNotice: closeNotice,
    dismiss: dismissSignal,
    /* The Star Studio preview runs this code rather than a copy of it: the figure a
       profile draws (`arrange`) and the --ss-* tokens that animate it (`tokens`) both
       come from here, so a slider can no longer look right in the admin and do nothing
       in the sky. Read-only — nothing in this object starts, stops, fetches or mutates. */
    studio: {
      arrange: arrange,
      tokens: tokenMap,
      place: place,
      /* The keep-outs are part of the layout, not an implementation detail: a preview that
         ignores them shows stars over the dock and then disagrees with the sky. */
      rects: reservedRects,
      maxStars: MAX_STARS,
      motionReason: motionReason
    },
    instance: function () { return state; },
    counts: function () {
      return {
        eligible: state.order.length,
        placed: state.placed,
        unplaced: state.unplaced,
        version: state.version,
        fetches: state.fetches,
        polls: state.polls,
        errors: state.errors,
        lastError: state.lastError,
        skipped: state.skipped,
        geometry: state.geometry,
        motionOff: !!state.motionOff,
        motionReason: state.motionReason || motionReason(),
        calm: !!state.motionCalm,
        mount: state.mount,
        revealed: state.revealFor || null,
        transfer: !!(state.transfer && state.transfer.code),
        notice: state.notice ? state.notice.kind : null,
        visitorHeld: !!visitorToken(),
        dismissals: state.dismissals,
        exports: state.exports,
        imports: state.imports,
        notices: state.notices,
        declines: state.declines
      };
    },
    __test: {
      splitLine: splitLine,
      safeUrl: safeUrl,
      stripTail: stripTail,
      renderBodyInto: renderBodyInto,
      profileFor: profileFor,
      clampSettings: clampSettings,
      tokenMap: tokenMap,
      place: place,
      arrange: arrange,
      arrangementOf: arrangementOf,
      calm: calm,
      motionReason: motionReason,
      orb: orb,
      reservedRects: reservedRects,
      isRead: isRead,
      markRead: markRead,
      categoryLabel: categoryLabel,
      settingsFor: settingsFor,
      visitorToken: visitorToken,
      rememberVisitor: rememberVisitor,
      forgetVisitor: forgetVisitor,
      restoreVisitor: restoreVisitor,
      takeVisitorParam: takeVisitorParam,
      transferUrl: transferUrl,
      takeKey: takeKey,
      receiveTransfer: receiveTransfer,
      closeNotice: closeNotice,
      hiddenThisVisit: hiddenThisVisit,
      qrModules: qrModules
    }
  };

  /* The layer belongs to the page, so it starts with the page: nothing has to
     remember to call start(). ?signals=0 is the opt-out, same shape as the
     ?podcast=0 flag the Voice Thread uses. */
  function autoStart() {
    try {
      if (/[?&]signals=(?:0|false)(?:&|#|$)/.test(String(global.location.search || ''))) {
        state.skipped = 'flag';
        return;
      }
    } catch (e) { /* no location.search: start anyway */ }
    start();
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', autoStart);
  else autoStart();
})(typeof window !== 'undefined' ? window : globalThis);
