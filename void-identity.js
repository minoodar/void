/* ======================================================================
   Void — anonymous identity entry.

   One glass button in the fullscreen column (void-identity.css puts it at
   right 14, 8px under the fullscreen control) and two actions: show this
   device's transfer code, or take a code from another device.

   Everything that touches an identity is delegated to the public Signals
   layer (window.VoidSignalsPublic): exportIdentity() mints the one-time
   ticket and draws the QR, and connectDevice() runs the consent-safe
   receiveTransfer() flow, which asks before replacing an identity that
   already exists here. This file never reads the visitor token, never
   writes storage, and never calls the consent-bypassing import path.

   Frontend only: no Worker, no API contract, no identity storage.
   ====================================================================== */
(function () {
  'use strict';

  var doc = document;
  var global = window;
  var CODE_RE = /^[0-9a-f]{32}$/;
  var CHIP_ID = 'void-identity-entry';
  var PANEL_ID = 'void-identity-panel';

  var chip, panel, stateLine, statusLine, showBtn, connectBtn;
  var connectDlg, connectInput, connectError, connectGo, connectCancel;
  var busy = false;

  /* ---------------- tickets ---------------- */

  /* A transfer ticket is 32 lowercase hex characters. A pasted value may be the
     ticket alone or an address that carries it in the fragment (or, for an old
     build, the query). Nothing else is accepted, and nothing pasted is ever
     navigated to: the extracted code is the only thing that leaves this input. */
  function parseTicket(raw) {
    var s = String(raw || '').trim();
    var m;
    if (CODE_RE.test(s.toLowerCase())) return s.toLowerCase();
    m = s.match(/[#?&]visitor=([0-9a-f]{32})(?![0-9a-f])/i);
    return m ? m[1].toLowerCase() : '';
  }

  /* ---------------- the layer ---------------- */

  function layer() {
    return global.VoidSignalsPublic || null;
  }

  function identityState() {
    var api = layer(), v;
    if (!api || typeof api.visitor !== 'function') return null;
    try { v = api.visitor(); } catch (e) { return null; }
    return v && typeof v === 'object' ? v : null;
  }

  function stateText() {
    var v = identityState();
    if (!v) return 'The Signals layer is not running on this page.';
    if (v.state === 'no-storage') {
      return 'This browser will not keep a record, so nothing can be carried from it.';
    }
    if (v.state === 'unavailable') {
      return 'A record could not be made right now. Nothing was lost.';
    }
    if (v.held) return 'This browser holds its own anonymous record.';
    return 'No record yet. One is made the first time you act.';
  }

  function refreshState() {
    if (stateLine) stateLine.textContent = stateText();
  }

  function setStatus(text) {
    if (statusLine) statusLine.textContent = String(text || '');
  }

  function statusFor(r) {
    var code = r && r.code;
    if (code === 'identity_unavailable') {
      return 'This browser could not make a record, so there is no code to show.';
    }
    if (code === 'transfer_limit') {
      return 'Several codes were made recently. Wait an hour before another.';
    }
    if (code === 'network' || code === 'timeout') {
      return 'Void could not reach the network. Nothing changed; try again.';
    }
    if (code === 'no-api') return 'The Signals layer is not running on this page.';
    return 'The code could not be made. Nothing changed; try again.';
  }

  /* ---------------- panel ---------------- */

  function openPanel() {
    if (!panel || !panel.hidden) return;
    panel.hidden = false;
    refreshState();
    chip.setAttribute('aria-expanded', 'true');
    /* One frame so the transition runs from the closed state. */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { panel.classList.add('is-open'); });
    });
    var first = panel.querySelector('.vid-act');
    if (first && first.focus) first.focus();
  }

  function closePanel(restoreFocus) {
    if (!panel || panel.hidden) return;
    panel.classList.remove('is-open');
    panel.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
    if (restoreFocus !== false && chip && chip.focus) chip.focus();
  }

  function togglePanel() {
    if (panel && !panel.hidden) closePanel();
    else openPanel();
  }

  /* ---------------- show a transfer code ---------------- */

  function onShow() {
    var api = layer();
    if (!api || typeof api.exportIdentity !== 'function') {
      setStatus('The Signals layer is not running on this page.');
      return;
    }
    if (busy) return;
    busy = true;
    showBtn.disabled = true;
    setStatus('Preparing a one-time code…');
    Promise.resolve(api.exportIdentity()).then(function (r) {
      busy = false;
      showBtn.disabled = false;
      if (r && r.ok) {
        setStatus('A one-time code is open. It works once and expires in ten minutes.');
      } else {
        setStatus(statusFor(r));
      }
      refreshState();
    }, function () {
      busy = false;
      showBtn.disabled = false;
      setStatus('Void could not reach the network. Nothing changed; try again.');
    });
  }

  /* ---------------- take a code from another device ---------------- */

  function clearConnectError() {
    if (connectError) connectError.textContent = '';
  }

  function showConnectError(text) {
    if (connectError) connectError.textContent = text;
  }

  function setConnectBusy(on) {
    busy = on;
    if (connectGo) connectGo.disabled = on;
    if (connectCancel) connectCancel.disabled = on;
    if (connectInput) connectInput.disabled = on;
    connectGo.textContent = on ? 'Connecting…' : 'Connect';
  }

  function openConnect() {
    if (!connectDlg) return;
    clearConnectError();
    setConnectBusy(false);
    connectInput.value = '';
    if (typeof connectDlg.showModal === 'function') {
      try { connectDlg.showModal(); } catch (e) { connectDlg.setAttribute('open', ''); }
    } else {
      connectDlg.setAttribute('open', '');
    }
    if (connectInput.focus) connectInput.focus();
  }

  function closeConnect() {
    if (!connectDlg || !connectDlg.hasAttribute('open')) return;
    try {
      if (typeof connectDlg.close === 'function') connectDlg.close();
      else connectDlg.removeAttribute('open');
    } catch (e) {
      connectDlg.removeAttribute('open');
    }
    if (panel && !panel.hidden && connectBtn && connectBtn.focus) connectBtn.focus();
    else if (chip && chip.focus) chip.focus();
  }

  function submitConnect() {
    var api, code;
    if (busy) return;
    api = layer();
    /* Submitted: the field is cleared whatever the answer, so a credential never
       sits in the DOM waiting to be photographed. */
    code = parseTicket(connectInput.value);
    connectInput.value = '';
    if (!code) {
      showConnectError('That is not a Void transfer code. Paste the whole link or its 32-character code.');
      if (connectInput.focus) connectInput.focus();
      return;
    }
    clearConnectError();
    if (!api || typeof api.connectDevice !== 'function') {
      showConnectError('The Signals layer is not running on this page.');
      return;
    }
    setConnectBusy(true);
    Promise.resolve(api.connectDevice(code)).then(function (r) {
      setConnectBusy(false);
      if (r && r.ok) {
        closeConnect();
        setStatus('Connected. This device now follows the identity you carried over.');
        refreshState();
        return;
      }
      if (r && r.code === 'declined') {
        showConnectError('Nothing was changed. This device keeps its own identity.');
        if (connectInput.focus) connectInput.focus();
        return;
      }
      /* Every other refusal is explained by the layer's own result surface. */
      closeConnect();
      setStatus(r && r.code === 'too_many_identities'
        ? 'Too many devices asked from this network just now. Try again later.'
        : 'Nothing was linked. The layer explains why.');
    }, function () {
      setConnectBusy(false);
      showConnectError('Void could not reach the network. Nothing was changed; try again.');
    });
  }

  /* ---------------- building ---------------- */

  function buildChip() {
    var btn = doc.createElement('button');
    var svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    var a = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
    var b = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
    btn.id = CHIP_ID;
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Anonymous identity');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', PANEL_ID);
    btn.setAttribute('data-void-signals-avoid', '');
    btn.title = 'Anonymous identity';
    svg.setAttribute('class', 'vid-glyph');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    a.setAttribute('cx', '9'); a.setAttribute('cy', '12'); a.setAttribute('r', '5.2');
    a.setAttribute('fill', 'none'); a.setAttribute('stroke', 'currentColor'); a.setAttribute('stroke-width', '1.3');
    b.setAttribute('cx', '15'); b.setAttribute('cy', '12'); b.setAttribute('r', '5.2');
    b.setAttribute('fill', 'none'); b.setAttribute('stroke', 'currentColor'); b.setAttribute('stroke-width', '1.3');
    b.setAttribute('opacity', '.55');
    svg.appendChild(a);
    svg.appendChild(b);
    btn.appendChild(svg);
    btn.addEventListener('click', togglePanel);
    return btn;
  }

  function buildPanel() {
    var p = doc.createElement('div');
    var head = doc.createElement('div');
    var title = doc.createElement('h2');
    var close = doc.createElement('button');
    var note = doc.createElement('p');
    var a, b;
    p.id = PANEL_ID;
    p.className = 'vid-panel';
    p.hidden = true;
    p.setAttribute('role', 'dialog');
    p.setAttribute('aria-labelledby', 'void-identity-title');
    head.className = 'vid-panel__head';
    title.id = 'void-identity-title';
    title.className = 'vid-panel__title';
    title.textContent = 'This device’s identity';
    close.type = 'button';
    close.className = 'vid-panel__close';
    close.textContent = 'Close';
    close.setAttribute('aria-label', 'Close the identity panel');
    close.addEventListener('click', function () { closePanel(); });
    stateLine = doc.createElement('p');
    stateLine.className = 'vid-panel__state';
    statusLine = doc.createElement('p');
    statusLine.className = 'vid-status';
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');
    showBtn = doc.createElement('button');
    showBtn.type = 'button';
    showBtn.className = 'vid-act vid-act--show';
    showBtn.appendChild(doc.createTextNode('Show transfer QR'));
    a = doc.createElement('span');
    a.className = 'vid-act__hint';
    a.textContent = 'A one-time code for another device, gone in minutes.';
    showBtn.appendChild(a);
    showBtn.addEventListener('click', onShow);
    connectBtn = doc.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'vid-act vid-act--connect';
    connectBtn.appendChild(doc.createTextNode('Connect another device'));
    b = doc.createElement('span');
    b.className = 'vid-act__hint';
    b.textContent = 'Paste a code this device was given somewhere else.';
    connectBtn.appendChild(b);
    connectBtn.addEventListener('click', openConnect);
    note.className = 'vid-panel__note';
    note.textContent = 'Anonymous: a random record in this browser only. No account, no name, no location.';
    head.appendChild(title);
    head.appendChild(close);
    p.appendChild(head);
    p.appendChild(stateLine);
    p.appendChild(statusLine);
    p.appendChild(showBtn);
    p.appendChild(connectBtn);
    p.appendChild(note);
    return p;
  }

  function buildConnect() {
    var dlg = doc.createElement('dialog');
    var head = doc.createElement('div');
    var title = doc.createElement('h2');
    var body = doc.createElement('div');
    var label = doc.createElement('label');
    var foot = doc.createElement('div');
    dlg.id = 'vid-connect-dialog';
    dlg.className = 'vid-connect';
    dlg.setAttribute('aria-labelledby', 'vid-connect-title');
    head.className = 'vid-connect__head';
    title.id = 'vid-connect-title';
    title.className = 'vid-connect__title';
    title.textContent = 'Connect another device';
    body.className = 'vid-connect__body';
    label.className = 'vid-connect__label';
    label.setAttribute('for', 'vid-connect-input');
    label.textContent = 'Paste the transfer link or the 32-character code from the other device.';
    connectInput = doc.createElement('input');
    connectInput.id = 'vid-connect-input';
    connectInput.className = 'vid-connect__input';
    connectInput.type = 'text';
    connectInput.setAttribute('autocomplete', 'off');
    connectInput.setAttribute('autocapitalize', 'off');
    connectInput.setAttribute('autocorrect', 'off');
    connectInput.setAttribute('spellcheck', 'false');
    connectInput.setAttribute('aria-describedby', 'vid-connect-error');
    connectInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        submitConnect();
      }
    });
    connectError = doc.createElement('p');
    connectError.id = 'vid-connect-error';
    connectError.className = 'vid-connect__error';
    connectError.setAttribute('role', 'alert');
    foot.className = 'vid-connect__foot';
    connectCancel = doc.createElement('button');
    connectCancel.type = 'button';
    connectCancel.className = 'vid-connect__button';
    connectCancel.textContent = 'Cancel';
    connectCancel.addEventListener('click', closeConnect);
    connectGo = doc.createElement('button');
    connectGo.type = 'button';
    connectGo.className = 'vid-connect__button vid-connect__button--primary';
    connectGo.textContent = 'Connect';
    connectGo.addEventListener('click', submitConnect);
    dlg.addEventListener('cancel', function (ev) {
      ev.preventDefault();
      if (!busy) closeConnect();
    });
    dlg.addEventListener('click', function (ev) {
      if (ev.target === dlg && !busy) closeConnect();
    });
    head.appendChild(title);
    body.appendChild(label);
    body.appendChild(connectInput);
    body.appendChild(connectError);
    foot.appendChild(connectCancel);
    foot.appendChild(connectGo);
    dlg.appendChild(head);
    dlg.appendChild(body);
    dlg.appendChild(foot);
    return dlg;
  }

  /* ---------------- mounting ---------------- */

  /* The Galaxy root is built after this file runs, and Music mode force-hides
     every <body> child that is not on its allowlist. So the entry starts in
     <body> and re-homes into #void-music-root the moment it exists — the same
     contract the star layer uses. */
  function ensureMount() {
    var root = doc.getElementById('void-music-root');
    var want = root || doc.body;
    if (chip.parentNode !== want) want.appendChild(chip);
    if (panel.parentNode !== want) want.appendChild(panel);
    if (connectDlg.parentNode !== want) want.appendChild(connectDlg);
  }

  /* Window capture, because Music mode owns Escape in a document capture
     shortcut while it is open. The entry only takes the key when it is the
     surface that should close: its own paste dialog, or the panel with no
     other dialog above it. Anything else keeps the key. */
  function onCommonKey(ev) {
    if (ev.key !== 'Escape' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (connectDlg && connectDlg.hasAttribute('open')) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (!busy) closeConnect();
      return;
    }
    if (panel && !panel.hidden) {
      if (doc.querySelector('dialog[open]')) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      closePanel();
    }
  }

  function onOutside(ev) {
    if (!panel || panel.hidden) return;
    var t = ev.target;
    if (panel.contains(t) || chip.contains(t)) return;
    /* A modal surface opened from the panel (a transfer code, the consent
       question, the result) owns the click; closing the panel behind it would
       take the visitor's place away when the surface closes. */
    if (t && t.closest && t.closest('dialog')) return;
    closePanel(false);
  }

  function start() {
    chip = buildChip();
    panel = buildPanel();
    connectDlg = buildConnect();
    ensureMount();

    var mo = new MutationObserver(function () { ensureMount(); });
    mo.observe(doc.body, { childList: true });

    global.addEventListener('keydown', onCommonKey, true);
    doc.addEventListener('pointerdown', onOutside, true);
    refreshState();
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
  else start();

}());
