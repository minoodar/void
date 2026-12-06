/* ======================================================================
   Void — anonymous identity entry, as a second coin under Fullscreen.

   A 44×44 coin in the top-right column, 8 px under the fullscreen control.
   At rest only a small warm crescent is drawn — the moon, not a disc edge —
   and a downward peel from the fullscreen coin, a tap on that crescent, or
   ArrowDown from fullscreen reveals the Cosmic Compass. A second activation
   opens the panel, and the panel's two actions are the only things that ever
   touch an identity.

   Everything identity-related is delegated to the public Signals layer
   (window.VoidSignalsPublic): exportIdentity() mints the one-time ticket and
   draws the QR, and connectDevice() runs the consent-safe receiveTransfer()
   flow, which asks before replacing an identity that already exists here.
   This file never reads the visitor token, never writes storage, and never
   calls the consent-bypassing import path.

   The gesture state machine has one authoritative variable (`state`) and one
   short-lived recognition object (`gesture`). Reveal, tuck and dismissal are
   always the same transition, so no input can move two states at once.
   Pointer Events are feature-detected: a D-Pad-only device (Android TV,
   Chromium 70) gets the keyboard route and never needs them.
   ====================================================================== */
(function () {
  'use strict';

  var doc = document;
  var global = window;
  var CODE_RE = /^[0-9a-f]{32}$/;
  var CHIP_ID = 'void-identity-entry';
  var PANEL_ID = 'void-identity-panel';
  var STACK_ID = 'void-identity-stack';
  var FS_SEL = '.vm-fs';

  /* The revealed box is the approved geometry (44×44, 8 px under fullscreen).
     The peel is recognised by travel alone: PEEL_SLOPE px down, dominating the
     horizontal. */
  var PEEL_SLOPE = 22;
  var CLICK_SWALLOW_MS = 700;

  var stack, chip, panel, stateLine, statusLine, showBtn, connectBtn;
  var connectDlg, connectInput, connectError, connectGo, connectCancel;
  var busy = false;
  var state = 'rest';
  var gesture = null;
  var pressState = null;
  /* Whether the press already moved the coin. The focus a pointerdown causes
     also reveals it, so the state alone cannot tell one physical input from
     two — this can. */
  var pressUsed = false;
  var lastTouchAt = -1e4;
  var swallowTimer = 0;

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
      return 'Several codes were made in the last hour, so no new one can be made yet. A code made earlier is ' +
        'still valid for five minutes after it was made. Wait an hour before making another.';
    }
    if (code === 'network' || code === 'timeout') {
      return 'Void could not reach the network. Nothing changed; try again.';
    }
    if (code === 'no-api') return 'The Signals layer is not running on this page.';
    return 'The code could not be made. Nothing changed; try again.';
  }

  /* ---------------- the state machine ---------------- */

  /* One transition per call, one authoritative variable. `interacting` is not a
     state a visitor can be left in: it exists only while a pointer press that
     began on the fullscreen coin is still alive, and clearGesture() always ends
     it. A release below the threshold, a cancellation or a lost capture all
     return it to rest. */
  function setState(next) {
    if (state === next) return false;
    state = next;
    if (stack) {
      stack.classList.remove('is-rest', 'is-interacting', 'is-peeled', 'is-panel-open');
      stack.classList.add('is-' + state);
    }
    if (chip) {
      chip.setAttribute('data-state', state);
      chip.setAttribute('aria-expanded', state === 'panel-open' ? 'true' : 'false');
    }
    return true;
  }

  function fsButton() {
    return doc.querySelector(FS_SEL);
  }

  function focusChip() {
    if (chip && chip.focus) { try { chip.focus(); } catch (e) {} }
  }

  function focusFs() {
    var fs = fsButton();
    if (fs && fs.focus) { try { fs.focus(); } catch (e) {} }
  }

  /* ---------------- panel ---------------- */

  function openPanel() {
    if (!panel) return;
    if (!panel.hidden) return;
    panel.hidden = false;
    refreshState();
    setState('panel-open');
    /* One frame so the transition runs from the closed state. */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { panel.classList.add('is-open'); });
    });
    var first = panel.querySelector('.vid-act');
    if (first && first.focus) first.focus();
  }

  /* Closing the panel never tucks the coin: the visitor is left looking at the
     revealed control, which is where their attention already is. */
  function closePanel(restoreFocus) {
    if (!panel || panel.hidden) return;
    panel.classList.remove('is-open');
    panel.hidden = true;
    setState('peeled');
    if (restoreFocus !== false) focusChip();
  }

  /* The single activation ladder: crescent → revealed coin → panel. A pointer
     press on the tucked coin also moves focus to it, and that focus reveals it,
     so the click is judged against the state the visitor actually pressed. One
     press may move one rung: the flag says whether this press has spoken, so a
     touch pair followed by its synthetic mouse click, or a second click event
     for any other reason, cannot travel two rungs at once. A keyboard
     activation arrives with no pointer detail and is its own input. */
  function activateChip(ev) {
    var pressed;
    if (ev && ev.detail === 0) { pressState = null; pressUsed = false; }
    pressed = pressState;
    if (pressUsed) return;
    pressUsed = true;
    if (pressed === 'rest' || state === 'rest') {
      setState('peeled');
      focusChip();
      return;
    }
    if (state === 'peeled') { openPanel(); return; }
    if (state === 'panel-open') { closePanel(true); }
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
        /* Never say a code "is open": the panel cannot know whether the visitor has
           since closed the surface, spent the code, or let it run out, and a claim of
           an open ticket is exactly the kind of false reassurance this dialog must not
           give. The surface itself carries what closing and replacing mean.
           The shows are named only when the Worker took them: an answer of attached:false
           would otherwise be the panel claiming a copy that never left the device. */
        setStatus('A one-time code was made' + (r.podcast && r.podcast.attached && r.podcast.shows
          ? ' and it carries ' + r.podcast.shows + ' podcast show' + (r.podcast.shows === 1 ? '' : 's')
          : '') + '. It expires five minutes after it was made.');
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
    else focusChip();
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

  /* ---------------- the downward peel ---------------- */

  /* The gesture starts on the fullscreen coin and is recognised only from a real
     downward drag: at least PEEL_SLOPE px of vertical travel, dominating the
     horizontal. A normal click never reaches the threshold, so fullscreen keeps
     toggling fullscreen. Once crossed, the gesture is consumed and the click that
     the browser is about to deliver is swallowed at document capture — which is
     the only place that runs before the button's own handler. */
  function onFsPointerDown(fs, ev) {
    if (gesture || state === 'panel-open') return;
    if (ev.button || ev.isPrimary === false) return;
    gesture = { id: ev.pointerId, x: ev.x, y: ev.y, node: fs };
    /* A press on the disc is an interaction even before it travels: the coin
       stays tucked, but the machine now knows a gesture is in flight, so a
       cancellation is distinguishable from the visitor never having pressed. */
    if (state === 'rest') setState('interacting');
    /* Capture is asked for because it keeps the coin's own move stream intact
       when the finger leaves the disc, and it stops hover flicker on the way
       down. It is not relied on: the move and end listeners sit on the
       document, so a gesture is never left half-recognised if the engine
       declines the capture. */
    try { fs.setPointerCapture(gesture.id); } catch (e) {}
    doc.addEventListener('pointermove', onFsPointerMove);
    doc.addEventListener('pointerup', onFsPointerEnd);
    doc.addEventListener('pointercancel', onFsPointerEnd);
    doc.addEventListener('lostpointercapture', onFsPointerEnd);
  }

  function crosses(gestureAt) {
    var dy = gestureAt.y - gesture.y, dx = gestureAt.x - gesture.x;
    return dy >= PEEL_SLOPE && dy > Math.abs(dx);
  }

  function onFsPointerMove(ev) {
    if (!gesture || ev.pointerId !== gesture.id) return;
    if (state !== 'rest' && state !== 'interacting') return;
    if (crosses(ev)) {
      gesture.consumed = true;
      setState('peeled');
    }
  }

  function onFsPointerEnd(ev) {
    if (!gesture || (ev && ev.pointerId !== undefined && ev.pointerId !== gesture.id)) return;
    /* Cancellation and a lost capture are the platform taking the gesture away,
       not the visitor completing it. The coin goes back to rest even if the
       pointer had already crossed the threshold. */
    if (ev && (ev.type === 'pointercancel' || ev.type === 'lostpointercapture')) {
      clearGesture();
      return;
    }
    /* A fast drag can have its last move merged into the up event by the input
       pipeline, so the release position is measured too: a real 22 px pull peels
       whether or not the engine delivered the frame that crossed it. */
    if (ev && (state === 'rest' || state === 'interacting') && crosses(ev)) {
      gesture.consumed = true;
      setState('peeled');
    }
    var consumed = gesture.consumed === true;
    clearGesture();
    if (consumed) armClickSwallow();
  }

  function clearGesture() {
    var g = gesture;
    gesture = null;
    doc.removeEventListener('pointermove', onFsPointerMove);
    doc.removeEventListener('pointerup', onFsPointerEnd);
    doc.removeEventListener('pointercancel', onFsPointerEnd);
    doc.removeEventListener('lostpointercapture', onFsPointerEnd);
    /* A gesture that ends without a peel (short release, cancellation, a lost
       capture, the window losing focus) never leaves the machine half-open. */
    if (state === 'interacting') setState('rest');
    if (!g || !g.node) return;
    try {
      if (g.node.hasPointerCapture && g.node.hasPointerCapture(g.id)) g.node.releasePointerCapture(g.id);
    } catch (e) {}
  }

  function armClickSwallow() {
    doc.addEventListener('click', swallowClick, true);
    if (swallowTimer) clearTimeout(swallowTimer);
    /* The click either arrives or it does not; either way the listener is gone
       within a second, so nothing can be swallowed later by mistake. */
    swallowTimer = setTimeout(function () {
      swallowTimer = 0;
      doc.removeEventListener('click', swallowClick, true);
    }, CLICK_SWALLOW_MS);
  }

  function swallowClick(ev) {
    if (swallowTimer) { clearTimeout(swallowTimer); swallowTimer = 0; }
    doc.removeEventListener('click', swallowClick, true);
    ev.stopPropagation();
    if (ev.cancelable) ev.preventDefault();
  }

  function onCoinPointerDown(ev) {
    var t = ev.target, fs;
    if (ev.pointerType === 'touch' || ev.pointerType === 'pen') lastTouchAt = Date.now();
    /* A mouse pointerdown that trails a touch by less than the swallow window
       belongs to the same physical press, so the press already recorded keeps
       its meaning and the coin does not move twice. */
    if (ev.pointerType !== 'mouse' || Date.now() - lastTouchAt >= CLICK_SWALLOW_MS) {
      pressUsed = false;
      /* Which surface the visitor pressed decides what the following click means,
         recorded before any focus movement can change the state under it. */
      pressState = (t && stack.contains(t)) ? state : null;
      if (global.PointerEvent && t && t.closest) {
        fs = t.closest(FS_SEL);
        if (fs) onFsPointerDown(fs, ev);
      }
    }
    onOutside(ev);
  }

  /* ---------------- building ---------------- */

  /* The rest moon: one filled path, no ring, no mask, no disc. The tips ride
     high and the belly dips low, so the mark smiles instead of reading as the
     edge of a hidden circle. The fill is a light: a vertical gradient whose
     upper edge catches the champagne tone and whose belly settles darker,
     so the shape reads lit rather than flat. */
  function buildCrescent() {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = doc.createElementNS(NS, 'svg');
    var defs = doc.createElementNS(NS, 'defs');
    var grad = doc.createElementNS(NS, 'linearGradient');
    var path = doc.createElementNS(NS, 'path');
    grad.setAttribute('id', 'vid-crescent-light');
    grad.setAttribute('x1', '0');
    grad.setAttribute('y1', '0');
    grad.setAttribute('x2', '0');
    grad.setAttribute('y2', '1');
    [['0', '#e6cd9c'], ['0.52', '#c9aa72'], ['1', '#947443']].forEach(function (s) {
      var stop = doc.createElementNS(NS, 'stop');
      stop.setAttribute('offset', s[0]);
      stop.setAttribute('stop-color', s[1]);
      grad.appendChild(stop);
    });
    defs.appendChild(grad);
    svg.appendChild(defs);
    svg.setAttribute('class', 'vid-crescent');
    svg.setAttribute('viewBox', '0 0 48 20');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    path.setAttribute('d', 'M3 5 C9 17, 27 19.5, 45 4.6 C34 13, 12.5 13.4, 3 5 Z');
    svg.appendChild(path);
    return svg;
  }

  /* Cosmic Compass: one fine ring, four cardinal ticks, one central node. No
     letters, no star, no drawing-tool shape, and the same emblem in every state. */
  function buildGlyph() {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = doc.createElementNS(NS, 'svg');
    var parts = [
      ['circle', { cx: '12', cy: '12', r: '9.2' }, { fill: 'none', 'stroke-width': '1' }],
      ['line', { x1: '12', y1: '4.6', x2: '12', y2: '8.1' }, { 'stroke-width': '1.1' }],
      ['line', { x1: '12', y1: '15.9', x2: '12', y2: '19.4' }, { 'stroke-width': '1.1' }],
      ['line', { x1: '4.6', y1: '12', x2: '8.1', y2: '12' }, { 'stroke-width': '1.1' }],
      ['line', { x1: '15.9', y1: '12', x2: '19.4', y2: '12' }, { 'stroke-width': '1.1' }],
      ['circle', { cx: '12', cy: '12', r: '1.8' }, { fill: 'currentColor' }]
    ];
    svg.setAttribute('class', 'vid-glyph');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    parts.forEach(function (p) {
      var n = doc.createElementNS(NS, p[0]), k;
      for (k in p[1]) n.setAttribute(k, p[1][k]);
      for (k in p[2]) n.setAttribute(k, p[2][k]);
      if (p[0] !== 'circle' || p[1].r !== '1.8') n.setAttribute('stroke', 'currentColor');
      n.setAttribute('stroke-linecap', 'round');
      svg.appendChild(n);
    });
    return svg;
  }

  function buildChip() {
    var btn = doc.createElement('button');
    btn.id = CHIP_ID;
    btn.type = 'button';
    btn.className = 'vid-coin';
    btn.setAttribute('aria-label', 'Anonymous identity');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', PANEL_ID);
    btn.setAttribute('data-void-signals-avoid', '');
    btn.setAttribute('data-state', state);
    btn.title = 'Anonymous identity';
    btn.appendChild(buildCrescent());
    btn.appendChild(buildGlyph());
    /* Three empty specks of the same champagne light, drifting off both tips and
       the belly while the moon is at rest. The drift is a stylesheet keyframe
       pair (transform and opacity only); under reduced motion they are not
       drawn at all. */
    for (var m = 1; m <= 3; m++) {
      var mote = doc.createElement('span');
      mote.className = 'vid-mote vid-mote--' + m;
      btn.appendChild(mote);
    }
    btn.addEventListener('click', activateChip);
    /* A control that is reached by Tab must not stay half-hidden. The reveal is
       the transition, so a press whose focus got here first spends the press:
       the click that follows must not move the coin a second time. */
    btn.addEventListener('focus', function () {
      if (state !== 'rest') return;
      pressUsed = true;
      setState('peeled');
    });
    return btn;
  }

  function buildStack() {
    var s = doc.createElement('div');
    s.id = STACK_ID;
    s.className = 'vid-stack is-rest';
    /* The stack is only the slot and its clip; the button inside it stays in
       the accessibility tree at every state, rest included, and carries the
       star-field keep-out attribute itself. */
    return s;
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
    close.addEventListener('click', function () { closePanel(true); });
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
    /* The shelf is promised conditionally and not flatly: this panel cannot know, when it
       is built, whether the backend in front of it can carry one, and a visitor whose
       Worker predates the feature or whose bundle would not load must not have been told
       their shows were on their way. What Void actually took is said in the status line
       below and in the code's own dialog. */
    a.textContent = 'A one-time code for another device, gone in minutes. ' +
      'Your podcast shows move with it when Void can carry them.';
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
     every <body> child that is not on its allowlist. So the stack starts in
     <body> and re-homes into #void-music-root the moment it exists — the same
     contract the star layer uses. The peel is bound to the document, not to the
     fullscreen button, so it does not matter which of them is built first. */
  function ensureMount() {
    var root = doc.getElementById('void-music-root');
    var want = root || doc.body;
    if (stack.parentNode !== want) want.appendChild(stack);
    if (panel.parentNode !== want) want.appendChild(panel);
    if (connectDlg.parentNode !== want) want.appendChild(connectDlg);
  }

  /* Window capture, because Music mode owns keys in a document capture shortcut
     while it is open: ArrowUp and ArrowDown there drive the volume, and Escape
     exits Music. This entry takes a key only when one of the two coins is the
     target and the coin is the surface that should answer. Anything else keeps
     the key, so volume, seek and every other shortcut are untouched. */
  function onCommonKey(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var k = ev.key;
    var t = ev.target;
    var onFs = !!(t && t.closest && t.closest(FS_SEL));
    var onChip = !!(t && (t === chip || (chip.contains && chip.contains(t))));
    if (k === 'ArrowDown' && onFs && state !== 'panel-open') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setState('peeled');
      focusChip();
      return;
    }
    if (k === 'ArrowUp' && onChip && state !== 'panel-open') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setState('rest');
      focusFs();
      return;
    }
    if (k !== 'Escape') return;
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
      closePanel(true);
      return;
    }
    /* The coin is revealed and nothing is open: this Escape tucks it, and the
       focus goes back where the visitor came from. */
    if (state === 'peeled' && !doc.querySelector('dialog[open]')) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setState('rest');
      focusFs();
    }
  }

  function onOutside(ev) {
    var t = ev.target;
    if (!t) return;
    if (stack.contains(t) || panel.contains(t)) return;
    /* A modal surface opened from the panel (a transfer code, the consent
       question, the result) owns the click; closing the panel behind it would
       take the visitor's place away when the surface closes. The fullscreen
       coin owns its own pointerdown, which is where a peel begins. */
    if (t.closest && (t.closest('dialog') || t.closest(FS_SEL))) return;
    if (state === 'panel-open') { closePanel(false); return; }
    if (state === 'peeled') setState('rest');
  }

  function start() {
    chip = buildChip();
    stack = buildStack();
    stack.appendChild(chip);
    panel = buildPanel();
    connectDlg = buildConnect();
    ensureMount();

    var mo = new MutationObserver(function () { ensureMount(); });
    mo.observe(doc.body, { childList: true });

    global.addEventListener('keydown', onCommonKey, true);
    doc.addEventListener('pointerdown', onCoinPointerDown, true);
    /* A pointer that leaves the page mid-drag must not leave the gesture
       listeners behind. A device without Pointer Events never registers one. */
    global.addEventListener('blur', clearGesture);
    refreshState();
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
  else start();

}());
