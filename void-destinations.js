/* Void — creator and destination menu.
   The square rail mark used to be a direct link to the creator's GitHub page. It now
   opens a three-entry menu: Meet the Creator, Support / Donate, and the Zarbang store.
   Only the menu itself lives here. The GitHub and store destinations stay exactly the
   links in index.html — this module never opens a window, loads a frame, or touches a
   store asset — and the Support panel remains entirely owned by void-support.js, which
   binds its own click handler to the #void-topnav-support row. Nothing is fetched,
   stored, or measured here, and no AI surface exists yet: the triangle is reserved, not
   wired.

   Keyboard and remote: the panel is a modal <dialog>, so Escape, focus containment and
   the top layer come from the browser. Arrow keys move between the three rows, and the
   player's own shortcuts are swallowed while the menu is open — the same guard the
   Support panel uses — so a D-pad press cannot start playback underneath it. */
(function (global, doc) {
  'use strict';

  var trigger = doc.getElementById('void-topnav-creator');
  var dialog = doc.getElementById('void-destinations');
  if (!trigger || !dialog) return;

  var PLAYER_KEYS = { k: 1, m: 1, n: 1, p: 1, f: 1, w: 1, ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1 };

  function rows() {
    return [].slice.call(dialog.querySelectorAll('.void-destinations__row'));
  }

  /* The panel stays where index.html put it: a direct child of <body>, named in the two
     void-music.css allowlists and in the player's stray-element sweep, exactly like the
     Golden Folder window. That is what keeps it visible while Music Mode is open (every
     other body child is faded out) and keeps it visible when the player closes again —
     the player root itself goes [hidden], and a panel inside it would go with it. */
  function expanded(on) {
    trigger.setAttribute('aria-expanded', on ? 'true' : 'false');
  }

  function focusRow(node) {
    if (node && node.focus) { try { node.focus({ preventScroll: true }); } catch (e) {} }
  }

  function open() {
    var list;
    if (!dialog.open) {
      try { dialog.showModal(); }
      catch (e) { dialog.setAttribute('open', ''); }
    }
    expanded(true);
    list = rows();
    focusRow(list[0]);
  }

  /* refocus=false is used when the visitor's own next action already took the caret —
     following a link, or dismissing the menu by clicking past it. */
  function close(refocus) {
    if (!dialog.open) return;
    try { dialog.close(); }
    catch (e) { dialog.removeAttribute('open'); }
    expanded(false);
    if (refocus !== false) focusRow(trigger);
  }

  /* Support / Donate opens on top of this menu and keeps its own capture guard. While
     any other dialog is open, the keyboard belongs to that one. */
  function covered() {
    var open = doc.querySelectorAll('dialog[open]'), i;
    for (i = 0; i < open.length; i++) { if (open[i] !== dialog) return true; }
    return false;
  }

  trigger.addEventListener('click', function (e) {
    e.preventDefault();
    if (dialog.open) close(false); else open();
  });

  dialog.addEventListener('click', function (e) {
    if (e.target === dialog) close(false);
  });
  dialog.addEventListener('cancel', function (e) {
    e.preventDefault();
    close();
  });
  /* The native close algorithm restores focus before it fires 'close', so this only
     has to keep the trigger's state honest. */
  dialog.addEventListener('close', function () {
    expanded(false);
  });

  [].slice.call(dialog.querySelectorAll('.void-destinations__row')).forEach(function (row) {
    if (row.tagName !== 'A') return;
    row.addEventListener('click', function () { close(false); });
  });

  var closer = dialog.querySelector('.void-destinations__close');
  if (closer) closer.addEventListener('click', function () { close(); });

  /* The Support panel is its own modal. Leaving this menu first keeps exactly one
     dialog on screen: capture runs before void-support.js's bubble handler, so the
     menu is already closed when the panel opens, and the panel's own focus restore
     is not fighting a dialog underneath it. */
  var supportRow = doc.getElementById('void-topnav-support');
  if (supportRow) supportRow.addEventListener('click', function () {
    if (dialog.open) close(false);
  }, true);

  global.addEventListener('keydown', function (e) {
    if (!dialog.open || covered()) return;
    /* A sibling on this same node (the Support panel's own guard, which listens on
       window like this one) may already have acted: stopPropagation cannot skip a
       listener on the same node, so honour its preventDefault instead of closing the
       menu underneath a panel that just took the press. */
    if (e.defaultPrevented) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    var list = rows(), i = list.indexOf(doc.activeElement), step = 0, next;
    if (e.key === ' ' || e.key === 'Spacebar') {
      /* Buttons activate Space themselves; a link does not, and a remote sends Space
         just as often as Enter. */
      if (doc.activeElement && doc.activeElement.tagName === 'A') {
        e.preventDefault();
        e.stopPropagation();
        doc.activeElement.click();
      }
      return;
    }
    if (i < 0) {
      if (PLAYER_KEYS[e.key]) e.stopPropagation();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') step = 1;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') step = -1;
    if (!step) {
      /* A row is focused and this is the player's own key: it stops here, so a letter
         pressed inside the menu can never start playback behind it. */
      if (PLAYER_KEYS[e.key]) e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    next = list[(i + step + list.length) % list.length];
    focusRow(next);
  }, true);
})(typeof window !== 'undefined' ? window : globalThis, document);
