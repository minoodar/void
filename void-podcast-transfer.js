/* ======================================================================
   Void — the podcast library that rides an identity transfer

   Scanning a Void QR code moves an anonymous identity from one device to another.
   This module is the half that makes the shows move with it: on the device that
   makes the code it reads this browser's own podcast shelf, and on the device that
   spends the code it writes the shelf it was handed back into the same store.

   What it guarantees:
   - Podcast audio is never part of this. The payload is whatever podcast-store.js
     already keeps locally, which is metadata and links only; nothing here reads a
     file, a Blob or a data: URL, and a Worker route could not accept one.
   - The source device is left exactly as it was. collect() only ever calls
     exportPayload(), which returns a copy.
   - The destination is never made worse. restore() merges the incoming shelf into
     what the device already had and writes both storage keys or neither, and it
     reports honestly whether the write took. The cloud copy is confirmed away only
     after that answer is yes.
   - No questions are asked. There is no dialog, checkbox or export file anywhere in
     this file: a transfer that carries shows is the same scan it was before.
   - A browser with no localStorage, no podcast bundle, or no Promise gets a null
     back and an ordinary identity transfer, exactly as if this module were absent.

   ES5 only, on purpose: this loads next to the public layer, which has to run on the
   Chromium-70 Android TV build as well as on a phone.
   ====================================================================== */
(function (global) {
  'use strict';

  if (global.VoidPodcastTransfer) return global.VoidPodcastTransfer;

  var doc = global.document;
  /* The version that carries mergeShelf and applyPayload. A device that has not
     opened the podcast window has not loaded the store yet, so this file names the
     same cache key index.html and void-domains.js use — the two must move together. */
  var STORE_SRC = 'podcast-store.js?v=20261206c&void-release=ca8075a11d64fdde3a1f84ce25c6c05dc6e9b9ce';
  var PENDING_KEY = 'voidSignals.pendingShelf.v1';
  /* The Worker stores up to 65536 bytes and has its own ladder for anything bigger.
     Stopping well short of that here means a real shelf arrives intact rather than
     trimmed by a server that cannot see what the owner would rather have kept. */
  var MAX_BYTES = 49152;
  var LOAD_TIMEOUT_MS = 8000;

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function list(v) { return Array.isArray(v) ? v.slice() : []; }
  function map(v) { return isObj(v) ? v : {}; }

  function byteLength(value) {
    var text;
    try { text = JSON.stringify(value); } catch (e) { return Infinity; }
    if (typeof text !== 'string') { return Infinity; }
    if (typeof global.TextEncoder === 'function') { return new global.TextEncoder().encode(text).length; }
    /* UTF-8 without a TextEncoder: three bytes per non-ASCII character is the worst
       a Persian title can do, and over-estimating only trims a little earlier. */
    return text.replace(/[^\x00-\x7F]/g, 'xxx').length;
  }

  function clone(value) {
    var copy, i;
    if (Array.isArray(value)) {
      copy = [];
      for (i = 0; i < value.length; i++) { copy.push(clone(value[i])); }
      return copy;
    }
    if (isObj(value)) {
      copy = {};
      Object.keys(value).forEach(function (k) { copy[k] = clone(value[k]); });
      return copy;
    }
    return value;
  }

  /* The store instance, whoever owns it. If the podcast window is open its instance
     is the live one and the transfer writes through it, so the library on screen
     updates without a reload. Otherwise a throwaway instance is made over the same two
     storage keys — throwaway on purpose: an instance caches the state it read at
     creation, and a shelf written by the podcast window, by another tab, or by a
     transfer that landed after this one was made, must not be read as a stale copy. */
  function localStore() {
    var win = global.VoidPodcastWindow, live;
    if (win && typeof win.getStore === 'function') {
      try {
        live = win.getStore();
        if (live && typeof live.applyPayload === 'function') { return live; }
      } catch (e) { /* a window that cannot answer is a window that is not open */ }
    }
    if (global.VoidPodcastStore && typeof global.VoidPodcastStore.create === 'function') {
      try {
        live = global.VoidPodcastStore.create();
        if (live && typeof live.applyPayload === 'function') { return live; }
      } catch (e) { /* a store that cannot be read is a store with nothing to send */ }
    }
    return null;
  }

  var loading = null;
  /* Resolves to a store instance that reads the shelf as it is right now, or to null.
     The instance is made after the bundle lands and never kept, so a shelf written by
     the podcast window, by another tab, or by an earlier half of this very transfer is
     always the one that gets read. */
  function ensureStore() {
    var live = localStore();
    if (live) { return Promise.resolve(live); }
    if (!doc || typeof doc.createElement !== 'function' || typeof Promise !== 'function') {
      return Promise.resolve(null);
    }
    if (!loading) {
      loading = new Promise(function (resolve) {
        var settled = false;
        function finish(ok) {
          if (settled) { return; }
          settled = true;
          resolve(!!ok);
        }
        try {
          var tag = doc.createElement('script');
          tag.src = STORE_SRC;
          tag.async = true;
          tag.onload = function () { finish(true); };
          tag.onerror = function () { finish(false); };
          (doc.head || doc.documentElement || doc.body).appendChild(tag);
          setTimeout(function () { finish(true); }, LOAD_TIMEOUT_MS);
        } catch (e) { finish(false); }
      });
    }
    return loading.then(function (present) { return present ? localStore() : null; });
  }

  /* Canonical envelope: the sections the Worker's whitelist knows, with the ids in
     the keys the way podcast-store.js keeps them. exportedAt is dropped because it
     describes a moment on one device, and a shelf that is otherwise unchanged should
     look unchanged the second time round too. */
  function shape(raw) {
    var src = isObj(raw) ? raw : {};
    var prefs = isObj(src.preferences) ? src.preferences : src;
    return {
      schemaVersion: 1,
      subscriptions: list(src.subscriptions),
      shows: map(src.shows),
      episodes: map(src.episodes),
      opened: map(src.opened),
      queue: list(src.queue),
      progress: map(src.progress),
      saved: list(src.saved),
      preferences: (typeof prefs.rate === 'number' || typeof prefs.volume === 'number')
        ? { rate: prefs.rate, volume: prefs.volume }
        : {}
    };
  }

  /* Playback speed and volume are never a reason to move a shelf: every device has
     them, so counting them would file a cloud snapshot for a visitor who has never
     opened a podcast. */
  function empty(shelf) {
    return !Object.keys(shelf.shows).length && !shelf.subscriptions.length &&
      !Object.keys(shelf.episodes).length && !Object.keys(shelf.opened).length &&
      !shelf.queue.length && !Object.keys(shelf.progress).length &&
      !shelf.saved.length;
  }

  function dropDescriptions(shelf) {
    var out = clone(shelf), key, i;
    Object.keys(out.episodes).forEach(function (k) {
      var keep = [];
      for (i = 0; i < out.episodes[k].length; i++) {
        var ep = clone(out.episodes[k][i]);
        delete ep.description;
        keep.push(ep);
      }
      out.episodes[k] = keep;
    });
    for (i = 0; i < out.saved.length; i++) { delete out.saved[i].description; }
    return out;
  }

  function dropCached(shelf) {
    var out = dropDescriptions(shelf);
    out.episodes = {};
    return out;
  }

  /* The last resort keeps the shows at the top of the owner's own list and gives up
     everything a destination can rebuild from a publisher: cached episodes, saved
     snapshots, the queue and the playback positions. */
  function keepFirstShows(shelf, count) {
    var out = dropCached(shelf), ids = Object.keys(out.shows), keep = {}, i;
    count = Math.max(1, Math.min(count, ids.length));
    out.subscriptions = [];
    for (i = 0; i < count; i++) { keep[ids[i]] = true; out.subscriptions.push(ids[i]); }
    Object.keys(out.shows).forEach(function (k) { if (!keep[k]) { delete out.shows[k]; } });
    out.opened = {};
    out.queue = [];
    out.progress = {};
    out.saved = [];
    return out;
  }

  function candidates(shelf) {
    var out = [shelf, dropDescriptions(shelf), dropCached(shelf)];
    var keep = Math.ceil(Object.keys(shelf.shows).length / 2);
    while (out.length < 12 && keep >= 1) {
      out.push(keepFirstShows(shelf, keep));
      if (keep === 1) { break; }
      keep = Math.ceil(keep / 2);
    }
    return out;
  }

  function reduce(shelf) {
    var all = candidates(shelf), i, bytes, picked;
    /* Always at least one show: a payload that cannot carry a single subscription is
       not a transfer, and sending it would only be refused by the Worker. */
    for (i = 0; i < all.length; i++) {
      bytes = byteLength(all[i]);
      if (bytes <= MAX_BYTES) {
        picked = { payload: all[i], bytes: bytes, level: i, shows: Object.keys(all[i].shows).length };
        return picked;
      }
    }
    return null;
  }

  function session() {
    try { return global.sessionStorage || null; } catch (e) { return null; }
  }

  function readPending() {
    var s = session(), raw, held;
    if (!s) { return null; }
    try {
      raw = s.getItem(PENDING_KEY);
      if (!raw) { return null; }
      held = JSON.parse(raw);
      /* Deliberately short-lived on this side too: a shelf waiting to be written is
         the owner's own data on the owner's own device, and it should not outlive the
         session that was asked to restore it. */
      if (!isObj(held) || typeof held.at !== 'number' || Date.now() - held.at > 6 * 60 * 60 * 1000) {
        s.removeItem(PENDING_KEY);
        return null;
      }
      return isObj(held.payload) ? held.payload : null;
    } catch (e) { return null; }
  }

  function writePending(payload) {
    var s = session();
    if (!s) { return false; }
    try { s.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), payload: payload })); return true; }
    catch (e) { return false; }
  }

  function erasePending() {
    var s = session();
    if (!s) { return; }
    try { s.removeItem(PENDING_KEY); } catch (e) { /* nothing to clean up next time either */ }
  }

  /* FNV-1a over the payload, in the same 8-hex form the store uses for its ids. A live
     ticket carries one snapshot, so the page needs only to know whether the shelf has
     changed since it was minted — and holding a whole 48 KB payload in memory to answer
     that would be the pointlessly expensive way to ask a yes/no question. */
  function fingerprint(text) {
    var h = 0x811c9dc5, i;
    for (i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i) & 0xff;
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  /* The source side. Never throws and never blocks a transfer: every failure answers
     with a reason, and the caller ships a ticket without a shelf. */
  function collect() {
    return ensureStore().then(function (store) {
      var raw, shelf, trimmed, json;
      if (!store || typeof store.exportPayload !== 'function') {
        return { ok: false, reason: 'unavailable', shows: 0 };
      }
      try { raw = store.exportPayload(); } catch (e) { return { ok: false, reason: 'unreadable', shows: 0 }; }
      shelf = shape(raw);
      if (empty(shelf)) { return { ok: true, payload: null, reason: 'empty', shows: 0 }; }
      trimmed = reduce(shelf);
      if (!trimmed) { return { ok: false, reason: 'too_large', shows: Object.keys(shelf.shows).length }; }
      try { json = JSON.stringify(trimmed.payload); } catch (e) { return { ok: false, reason: 'unreadable', shows: 0 }; }
      return {
        ok: true, payload: trimmed.payload, reason: 'sent', shows: trimmed.shows,
        bytes: trimmed.bytes, trimmed: trimmed.level > 0, signature: fingerprint(json)
      };
    }, function () { return { ok: false, reason: 'unavailable', shows: 0 }; });
  }

  /* The destination side. resolve() with ok:false is the ordinary answer for a device
     whose storage refused the write; the caller keeps the cloud copy and tries again. */
  function restore(payload) {
    var shelf = isObj(payload) && payload.schemaVersion === 1 ? payload : null;
    if (!shelf) { return Promise.resolve({ ok: false, error: 'unsupported_payload' }); }
    return ensureStore().then(function (store) {
      var out;
      if (!store || typeof store.applyPayload !== 'function') { return { ok: false, error: 'no-store' }; }
      try { out = store.applyPayload(shelf); } catch (e) { return { ok: false, error: 'write_failed' }; }
      return isObj(out) ? out : { ok: false, error: 'write_failed' };
    }, function () { return { ok: false, error: 'no-store' }; });
  }

  global.VoidPodcastTransfer = {
    PENDING_KEY: PENDING_KEY,
    MAX_BYTES: MAX_BYTES,
    STORE_SRC: STORE_SRC,
    collect: collect,
    restore: restore,
    shape: shape,
    reduce: reduce,
    pending: readPending,
    setPending: writePending,
    clearPending: erasePending,
    store: localStore
  };
})(typeof window !== 'undefined' ? window : this);
