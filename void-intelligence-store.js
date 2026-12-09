/* Void — Intelligence local store (conversations + prompt library).
 *
 * A device-local history and prompt library for the Intelligence panel. Nothing
 * here talks to a network, and nothing here is shared between devices or
 * origins: every byte lives in this browser's IndexedDB database
 * `void-intelligence-local`, on the origin that served the page. Two origins
 * are two histories, by design.
 *
 * Schema (version 2):
 *   conversations  keyPath id, index updatedAt
 *   messages       keyPath id, index byConversationSeq + conversationId
 *   preferences    keyPath key (only activeConversationId)
 *   prompts        keyPath id, index updatedAt
 *
 * The prompts record model is intentionally small so a future, explicitly
 * approved manual import/export can read and write it without a redesign:
 *   { id, title, text, category, favorite, createdAt, updatedAt }
 * `category` is a short lowercase identifier ('music', 'writing', …) chosen by
 * the panel; `favorite` is a boolean. Version 1 databases are upgraded in
 * place: the three conversation stores are never recreated or cleared, and the
 * prompts store is added on the same upgrade transaction.
 *
 * The store is deliberately independent of void-intelligence.js. It exposes a
 * small, explicit surface and knows nothing about the panel, its transport or
 * its workers. It never touches localStorage, sessionStorage or the storage of
 * any other Void feature (Signals, Podcast, Admin).
 *
 * Records are whitelisted field by field. The store has no field for a bearer
 * value, a challenge answer, a visitor identifier, a request header or any
 * credential; there is no place to put one and no code path that reads one.
 *
 * Compatibility floor: Chromium 70. ES5 syntax only — no optional chaining, no
 * nullish coalescing, no arrow functions, no template literals, no const/let,
 * no async/await, no crypto.randomUUID, no IDBTransaction.commit() and no
 * IDBObjectStore.getAllRecords(). Promises themselves are required.
 *
 * Failure policy: IndexedDB missing, refused, blocked by another tab or broken
 * mid-flight degrades this instance to an in-memory store with the same API.
 * The caller never sees an exception and the panel never depends on storage.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'void-intelligence-local';
  var DB_VERSION = 2;
  var STORE_CONVERSATIONS = 'conversations';
  var STORE_MESSAGES = 'messages';
  var STORE_PREFERENCES = 'preferences';
  var STORE_PROMPTS = 'prompts';

  var MAX_CONVERSATIONS = 50;
  var MAX_MESSAGES = 200;
  var MAX_MESSAGE_CHARS = 8000;
  var MAX_TITLE_CHARS = 80;
  var MAX_RECOMMENDATIONS = 6;
  var MAX_PROMPTS = 300;
  var MAX_PROMPT_TITLE_CHARS = 80;
  var MAX_PROMPT_TEXT_CHARS = 8000;
  var MAX_CATEGORY_CHARS = 40;
  var DEFAULT_CATEGORY = 'general';
  var OPEN_TIMEOUT_MS = 5000;
  var ACTIVE_KEY = 'activeConversationId';
  var SEQ_MAX = 9007199254740991;

  var ROLE_USER = 'user';
  var ROLE_ASSISTANT = 'assistant';
  var STATUS_DONE = 'done';
  var STATUS_PENDING = 'pending';
  var STATUS_INTERRUPTED = 'interrupted';
  var STATUS_FAILED = 'failed';

  function noop() {}

  function asText(value, maxChars) {
    if (typeof value !== 'string') return '';
    var text = value.replace(/\r\n?/g, '\n').replace(/^\s+|\s+$/g, '');
    if (maxChars > 0 && text.length > maxChars) text = text.slice(0, maxChars);
    return text;
  }

  function asUint(value) {
    var n = Number(value);
    return n > 0 && n < SEQ_MAX ? Math.floor(n) : 0;
  }

  function cloneRecord(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /* Collision resistance without a modern-only API: the clock is in the id (so
     ids sort roughly by age for a human reading a dump), the random half is 12
     bytes, and the counter separates two ids minted inside the same
     millisecond. crypto.getRandomValues is used when present; the Math.random
     arm is a last resort for engines that expose IndexedDB without a crypto
     object, and it is still combined with the clock and the counter. */
  var idCounter = 0;
  var idRandom = null;

  function randomHex(bytes) {
    var out = '';
    var buf;
    var i;
    if (idRandom && typeof idRandom.getRandomValues === 'function') {
      try {
        buf = new Uint8Array(bytes);
        idRandom.getRandomValues(buf);
        for (i = 0; i < bytes; i++) out += (buf[i] + 256).toString(16).slice(1);
        return out;
      } catch (e) {
        /* fall through to the arithmetic arm */
      }
    }
    for (i = 0; i < bytes; i++) {
      out += (Math.floor(Math.random() * 256) + 256).toString(16).slice(1);
    }
    return out;
  }

  function newId(prefix, clock) {
    idCounter = (idCounter + 1) % 1679616;
    return prefix + '-' + clock().toString(36) + '-' + randomHex(12) + '-' + idCounter.toString(36);
  }

  function cleanRecommendations(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    var i;
    for (i = 0; i < list.length && out.length < MAX_RECOMMENDATIONS; i++) {
      var item = list[i];
      if (!item || typeof item !== 'object') continue;
      var id = asText(item.id, 64);
      if (!id) continue;
      out.push({
        id: id,
        title: asText(item.title, 120),
        artist: asText(item.artist, 120)
      });
    }
    return out;
  }

  function cleanErrorCode(value) {
    var code = asText(value, 40);
    return /^[a-z0-9_]+$/.test(code) ? code : '';
  }

  function isStatus(value) {
    return value === STATUS_DONE || value === STATUS_INTERRUPTED ||
      value === STATUS_FAILED || value === STATUS_PENDING;
  }

  function deriveTitle(text) {
    var flat = asText(text, MAX_TITLE_CHARS);
    flat = flat.replace(/\s+/g, ' ');
    return flat.length > 60 ? flat.slice(0, 60) : flat;
  }

  /* A category is a short identifier, never a display label: the panel owns the
     translation, the record keeps a stable value an import can round-trip. */
  function cleanCategory(value) {
    var category = asText(value, MAX_CATEGORY_CHARS).toLowerCase();
    return /^[a-z0-9_-]+$/.test(category) ? category : DEFAULT_CATEGORY;
  }

  /* Reads are normalised too, so a hand-edited or half-written record can never
     hand the panel a number where it expects text or a truthy string where it
     expects a boolean. */
  function normalizePrompt(record) {
    record.id = String(record.id || '');
    record.title = asText(record.title, MAX_PROMPT_TITLE_CHARS);
    record.text = typeof record.text === 'string' ? record.text.replace(/\r\n?/g, '\n') : '';
    record.category = cleanCategory(record.category);
    record.favorite = record.favorite === true;
    record.createdAt = asUint(record.createdAt);
    record.updatedAt = asUint(record.updatedAt);
    return record;
  }

  function byUpdatedDesc(a, b) {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  }

  function bySequence(a, b) {
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.createdAt - b.createdAt;
  }

  /* Removes whole question/answer units until the list fits, never a question
     without its answer. A unit starts at a user turn and runs to the next user
     turn, so every assistant turn that answers it leaves in the same pass. A
     list that somehow begins with an assistant turn (an import from a hand
     edited file, never a state this store writes) drops that orphan first. */
  function trimToLimit(list) {
    var removed = [];
    if (list.length <= MAX_MESSAGES) return { kept: list, removed: removed };
    var working = list.slice();
    var cut = 0;
    while (working.length - cut > MAX_MESSAGES) {
      if (working[cut].role === ROLE_USER) {
        cut++;
        while (cut < working.length && working[cut].role !== ROLE_USER) cut++;
      } else {
        cut++;
      }
    }
    removed = working.slice(0, cut);
    return { kept: working.slice(cut), removed: removed };
  }

  /* ---------------------------------------------------------------- */
  /* in-memory facade — same shape as the IndexedDB one               */
  /* ---------------------------------------------------------------- */

  function memoryFacade(memory) {
    function records(map) {
      var out = [];
      var key;
      for (key in map) {
        if (Object.prototype.hasOwnProperty.call(map, key)) out.push(cloneRecord(map[key]));
      }
      return out;
    }
    function messagesOf(conversationId) {
      return records(memory.messages).filter(function (message) {
        return message.conversationId === conversationId;
      });
    }
    return {
      getConversation: function (id) {
        return Promise.resolve(memory.conversations[id] ? cloneRecord(memory.conversations[id]) : null);
      },
      listConversations: function () {
        return Promise.resolve(records(memory.conversations));
      },
      putConversation: function (record) {
        memory.conversations[record.id] = cloneRecord(record);
        return Promise.resolve();
      },
      deleteConversation: function (id) {
        delete memory.conversations[id];
        return Promise.resolve();
      },
      listMessages: function (conversationId) {
        return Promise.resolve(messagesOf(conversationId));
      },
      putMessage: function (record) {
        memory.messages[record.id] = cloneRecord(record);
        return Promise.resolve();
      },
      deleteMessage: function (id) {
        delete memory.messages[id];
        return Promise.resolve();
      },
      listPrompts: function () {
        return Promise.resolve(records(memory.prompts));
      },
      getPrompt: function (id) {
        return Promise.resolve(memory.prompts[id] ? cloneRecord(memory.prompts[id]) : null);
      },
      putPrompt: function (record) {
        memory.prompts[record.id] = cloneRecord(record);
        return Promise.resolve();
      },
      deletePrompt: function (id) {
        delete memory.prompts[id];
        return Promise.resolve();
      },
      getActive: function () {
        return Promise.resolve(memory.active || '');
      },
      setActive: function (value) {
        memory.active = value;
        return Promise.resolve();
      },
      clearActive: function () {
        memory.active = '';
        return Promise.resolve();
      }
    };
  }

  /* ---------------------------------------------------------------- */
  /* IndexedDB facade                                                 */
  /* ---------------------------------------------------------------- */

  function requestPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('request_failed')); };
    });
  }

  function idbFacade(tx, keyRange) {
    function storeOf(name) { return tx.objectStore(name); }
    function messagesIn(conversationId) {
      var index = storeOf(STORE_MESSAGES).index('byConversationSeq');
      if (keyRange) {
        try {
          return requestPromise(index.getAll(keyRange.bound([conversationId, 0], [conversationId, SEQ_MAX])));
        } catch (e) {
          /* a key range the engine refused falls back to a filtered read */
        }
      }
      return requestPromise(index.getAll()).then(function (all) {
        return all.filter(function (message) {
          return message.conversationId === conversationId;
        });
      });
    }
    return {
      getConversation: function (id) { return requestPromise(storeOf(STORE_CONVERSATIONS).get(id)); },
      listConversations: function () { return requestPromise(storeOf(STORE_CONVERSATIONS).getAll()); },
      putConversation: function (record) {
        return requestPromise(storeOf(STORE_CONVERSATIONS).put(cloneRecord(record))).then(noop);
      },
      deleteConversation: function (id) {
        return requestPromise(storeOf(STORE_CONVERSATIONS).delete(id)).then(noop);
      },
      listMessages: messagesIn,
      putMessage: function (record) {
        return requestPromise(storeOf(STORE_MESSAGES).put(cloneRecord(record))).then(noop);
      },
      deleteMessage: function (id) {
        return requestPromise(storeOf(STORE_MESSAGES).delete(id)).then(noop);
      },
      listPrompts: function () { return requestPromise(storeOf(STORE_PROMPTS).getAll()); },
      getPrompt: function (id) { return requestPromise(storeOf(STORE_PROMPTS).get(id)); },
      putPrompt: function (record) {
        return requestPromise(storeOf(STORE_PROMPTS).put(cloneRecord(record))).then(noop);
      },
      deletePrompt: function (id) {
        return requestPromise(storeOf(STORE_PROMPTS).delete(id)).then(noop);
      },
      getActive: function () {
        return requestPromise(storeOf(STORE_PREFERENCES).get(ACTIVE_KEY)).then(function (record) {
          return record && typeof record.value === 'string' ? record.value : '';
        });
      },
      setActive: function (value) {
        return requestPromise(storeOf(STORE_PREFERENCES).put({ key: ACTIVE_KEY, value: value })).then(noop);
      },
      clearActive: function () {
        return requestPromise(storeOf(STORE_PREFERENCES).delete(ACTIVE_KEY)).then(noop);
      }
    };
  }

  /* ---------------------------------------------------------------- */
  /* engine — one implementation, two facades                         */
  /* ---------------------------------------------------------------- */

  function createStore(options) {
    options = options || {};
    var provideIdb = options.indexedDB !== undefined;
    var idb = provideIdb ? options.indexedDB : (global.indexedDB || null);
    var keyRange = options.keyRange !== undefined ? options.keyRange : (global.IDBKeyRange || null);
    var clock = typeof options.now === 'function' ? options.now : function () { return Date.now(); };
    var openTimeoutMs = asUint(options.openTimeoutMs) || OPEN_TIMEOUT_MS;
    var memory = { conversations: {}, messages: {}, prompts: {}, active: '' };
    var mode = 'unknown';
    var db = null;
    var opening = null;
    idRandom = options.crypto !== undefined ? options.crypto : (global.crypto || null);

    function degrade() {
      mode = 'memory';
      db = null;
      return mode;
    }

    function upgrade(database) {
      var conversations;
      var messages;
      if (!database.objectStoreNames.contains(STORE_CONVERSATIONS)) {
        conversations = database.createObjectStore(STORE_CONVERSATIONS, { keyPath: 'id' });
        conversations.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!database.objectStoreNames.contains(STORE_MESSAGES)) {
        messages = database.createObjectStore(STORE_MESSAGES, { keyPath: 'id' });
        messages.createIndex('byConversationSeq', ['conversationId', 'seq'], { unique: false });
        messages.createIndex('conversationId', 'conversationId', { unique: false });
      }
      if (!database.objectStoreNames.contains(STORE_PREFERENCES)) {
        database.createObjectStore(STORE_PREFERENCES, { keyPath: 'key' });
      }
      /* Added in version 2. A version 1 database keeps its three conversation
         stores untouched: this only creates the one store that is missing, on
         the same upgrade transaction. */
      if (!database.objectStoreNames.contains(STORE_PROMPTS)) {
        var prompts = database.createObjectStore(STORE_PROMPTS, { keyPath: 'id' });
        prompts.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    }

    function open() {
      if (mode === 'idb') return Promise.resolve('idb');
      if (mode === 'memory') return Promise.resolve('memory');
      if (opening) return opening;
      if (!idb || typeof idb.open !== 'function') { degrade(); return Promise.resolve('memory'); }

      opening = new Promise(function (resolve) {
        var settled = false;
        var timer = null;
        function finish(resultMode) {
          if (settled) return;
          settled = true;
          if (timer) { clearTimeout(timer); timer = null; }
          opening = null;
          mode = resultMode;
          resolve(resultMode);
        }
        function fallBack() { db = null; finish(degrade()); }

        timer = setTimeout(function () {
          /* A request that never answers is indistinguishable from a blocked
             one; the panel must not wait for either. */
          fallBack();
        }, openTimeoutMs);

        var request;
        try {
          request = idb.open(DB_NAME, DB_VERSION);
        } catch (e) {
          fallBack();
          return;
        }
        request.onupgradeneeded = function (event) {
          try {
            upgrade(request.result);
          } catch (e) {
            try { request.transaction.abort(); } catch (ignored) {}
            fallBack();
          }
        };
        request.onsuccess = function () {
          db = request.result;
          db.onversionchange = function () {
            /* Another tab wants a newer schema: let it, and reopen lazily on
               the next call. Until then this instance stays usable. */
            try { db.close(); } catch (ignored) {}
            db = null;
            mode = 'unknown';
          };
          finish('idb');
        };
        request.onerror = function () { fallBack(); };
        request.onblocked = function () { fallBack(); };
      });
      return opening;
    }

    function withTransaction(storeNames, writeMode, work) {
      return open().then(function (current) {
        if (current === 'memory') {
          return Promise.resolve(work(memoryFacade(memory)));
        }
        return new Promise(function (resolve, reject) {
          var tx;
          try {
            tx = db.transaction(storeNames, writeMode ? 'readwrite' : 'readonly');
          } catch (e) {
            reject(e);
            return;
          }
          var settled = false;
          var result;
          tx.oncomplete = function () {
            if (settled) return;
            settled = true;
            resolve(result);
          };
          tx.onerror = function () {
            if (settled) return;
            settled = true;
            reject(tx.error || new Error('transaction_failed'));
          };
          tx.onabort = function () {
            if (settled) return;
            settled = true;
            reject(tx.error || new Error('transaction_aborted'));
          };
          Promise.resolve(work(idbFacade(tx, keyRange))).then(function (value) {
            result = value;
          }, function (error) {
            if (settled) return;
            settled = true;
            try { tx.abort(); } catch (ignored) {}
            reject(error);
          });
        });
      });
    }

    function read(storeNames, work, empty) {
      return withTransaction(storeNames, false, work).catch(function () {
        return empty;
      });
    }

    function write(storeNames, work) {
      return withTransaction(storeNames, true, work).catch(function () {
        return { ok: false, error: 'storage_failed' };
      });
    }

    /* ---------------- public operations ---------------- */

    function listConversations() {
      return read([STORE_CONVERSATIONS], function (tx) {
        return tx.listConversations().then(function (records) {
          records.forEach(function (record) {
            record.createdAt = asUint(record.createdAt);
            record.updatedAt = asUint(record.updatedAt);
            record.title = asText(record.title, MAX_TITLE_CHARS);
            record.id = String(record.id || '');
          });
          return records.sort(byUpdatedDesc);
        });
      }, []);
    }

    function getMessages(conversationId) {
      var id = asText(conversationId, 96);
      if (!id) return Promise.resolve([]);
      return read([STORE_MESSAGES], function (tx) {
        return tx.listMessages(id).then(function (records) {
          records.forEach(function (message) {
            message.seq = asUint(message.seq);
            message.createdAt = asUint(message.createdAt);
            message.content = typeof message.content === 'string' ? message.content : '';
          });
          return records.sort(bySequence);
        });
      }, []);
    }

    function createConversation(attributes) {
      var source = attributes && typeof attributes === 'object' ? attributes : {};
      var title = asText(source.title, MAX_TITLE_CHARS);
      return write([STORE_CONVERSATIONS], function (tx) {
        return tx.listConversations().then(function (records) {
          if (records.length >= MAX_CONVERSATIONS) {
            /* The owner's rule: a new conversation never deletes an old one.
               At the ceiling this refuses; only an explicit delete frees a
               slot. */
            return { ok: false, error: 'conversation_limit' };
          }
          var at = clock();
          var conversation = {
            id: newId('c', clock),
            title: title,
            createdAt: at,
            updatedAt: at
          };
          return tx.putConversation(conversation).then(function () {
            return { ok: true, conversation: conversation };
          });
        });
      });
    }

    function appendTurnPair(conversationId, userText) {
      var conversationKey = asText(conversationId, 96);
      var body = asText(userText, 0);
      if (!conversationKey) return Promise.resolve({ ok: false, error: 'conversation_not_found' });
      if (!body) return Promise.resolve({ ok: false, error: 'empty_message' });
      if (body.length > MAX_MESSAGE_CHARS) return Promise.resolve({ ok: false, error: 'message_too_long' });

      return write([STORE_CONVERSATIONS, STORE_MESSAGES], function (tx) {
        return tx.getConversation(conversationKey).then(function (conversation) {
          if (!conversation) return { ok: false, error: 'conversation_not_found' };
          return tx.listMessages(conversationKey).then(function (records) {
            var ordered = records.sort(bySequence);
            var lastSeq = ordered.length ? asUint(ordered[ordered.length - 1].seq) : 0;
            var at = clock();
            var question = {
              id: newId('m', clock),
              conversationId: conversationKey,
              role: ROLE_USER,
              content: body,
              createdAt: at,
              seq: lastSeq + 1,
              status: STATUS_DONE
            };
            var reply = {
              id: newId('m', clock),
              conversationId: conversationKey,
              role: ROLE_ASSISTANT,
              content: '',
              createdAt: at,
              seq: lastSeq + 2,
              status: STATUS_PENDING
            };
            var combined = ordered.concat([question, reply]).sort(bySequence);
            var trimmed = trimToLimit(combined);

            if (!conversation.title) conversation.title = deriveTitle(body);
            conversation.updatedAt = at;

            var chain = Promise.resolve();
            trimmed.removed.forEach(function (message) {
              chain = chain.then(function () { return tx.deleteMessage(message.id); });
            });
            chain = chain
              .then(function () { return tx.putMessage(question); })
              .then(function () { return tx.putMessage(reply); })
              .then(function () { return tx.putConversation(conversation); });

            return chain.then(function () {
              return {
                ok: true,
                conversation: conversation,
                user: question,
                assistant: reply,
                trimmed: trimmed.removed.length
              };
            });
          });
        });
      });
    }

    function updateAssistant(conversationId, messageId, patch) {
      var conversationKey = asText(conversationId, 96);
      var id = asText(messageId, 96);
      var changes = patch && typeof patch === 'object' ? patch : {};
      if (!conversationKey || !id) return Promise.resolve({ ok: false, error: 'message_not_found' });

      return write([STORE_CONVERSATIONS, STORE_MESSAGES], function (tx) {
        return tx.getConversation(conversationKey).then(function (conversation) {
          if (!conversation) return { ok: false, error: 'conversation_not_found' };
          return tx.listMessages(conversationKey).then(function (records) {
            var message = null;
            var i;
            for (i = 0; i < records.length; i++) {
              if (records[i].id === id) { message = records[i]; break; }
            }
            if (!message) return { ok: false, error: 'message_not_found' };
            if (message.role !== ROLE_ASSISTANT) return { ok: false, error: 'invalid_message' };

            var nextStatus = changes.status === undefined ? STATUS_DONE : changes.status;
            if (nextStatus !== STATUS_DONE && nextStatus !== STATUS_FAILED && nextStatus !== STATUS_INTERRUPTED) {
              return { ok: false, error: 'invalid_status' };
            }
            var nextText = changes.text === undefined ? message.content : asText(changes.text, 0);
            if (nextText.length > MAX_MESSAGE_CHARS) return { ok: false, error: 'message_too_long' };

            message.status = nextStatus;
            message.content = nextStatus === STATUS_DONE ? nextText : '';
            if (nextStatus === STATUS_DONE) {
              message.recommendations = cleanRecommendations(changes.recommendations);
            } else {
              delete message.recommendations;
            }
            if (nextStatus === STATUS_FAILED) {
              var code = cleanErrorCode(changes.errorCode);
              if (code) message.errorCode = code;
              else delete message.errorCode;
            } else {
              delete message.errorCode;
            }
            conversation.updatedAt = clock();

            return tx.putMessage(message)
              .then(function () { return tx.putConversation(conversation); })
              .then(function () { return { ok: true, message: message, conversation: conversation }; });
          });
        });
      });
    }

    function renameConversation(conversationId, title) {
      var conversationKey = asText(conversationId, 96);
      var nextTitle = asText(title, MAX_TITLE_CHARS);
      if (!conversationKey) return Promise.resolve({ ok: false, error: 'conversation_not_found' });
      if (!nextTitle) return Promise.resolve({ ok: false, error: 'invalid_title' });

      return write([STORE_CONVERSATIONS], function (tx) {
        return tx.getConversation(conversationKey).then(function (conversation) {
          if (!conversation) return { ok: false, error: 'conversation_not_found' };
          conversation.title = nextTitle;
          conversation.updatedAt = clock();
          return tx.putConversation(conversation).then(function () {
            return { ok: true, conversation: conversation };
          });
        });
      });
    }

    function deleteConversation(conversationId) {
      var conversationKey = asText(conversationId, 96);
      if (!conversationKey) return Promise.resolve({ ok: false, error: 'conversation_not_found' });

      return write([STORE_CONVERSATIONS, STORE_MESSAGES, STORE_PREFERENCES], function (tx) {
        return tx.getConversation(conversationKey).then(function (conversation) {
          if (!conversation) return { ok: false, error: 'conversation_not_found' };
          return tx.listMessages(conversationKey).then(function (records) {
            var chain = Promise.resolve();
            records.forEach(function (message) {
              chain = chain.then(function () { return tx.deleteMessage(message.id); });
            });
            return chain.then(function () {
              return tx.deleteConversation(conversationKey);
            }).then(function () {
              return tx.getActive();
            }).then(function (active) {
              if (active !== conversationKey) return { ok: true, deleted: records.length };
              return tx.clearActive().then(function () {
                return { ok: true, deleted: records.length };
              });
            });
          });
        });
      });
    }

    function deleteAllConversations() {
      return write([STORE_CONVERSATIONS, STORE_MESSAGES, STORE_PREFERENCES], function (tx) {
        return tx.listConversations().then(function (conversations) {
          return Promise.all(conversations.map(function (conversation) {
            return tx.listMessages(conversation.id).then(function (records) {
              var chain = Promise.resolve();
              records.forEach(function (message) {
                chain = chain.then(function () { return tx.deleteMessage(message.id); });
              });
              return chain.then(function () { return tx.deleteConversation(conversation.id); });
            });
          })).then(function () {
            return tx.clearActive();
          }).then(function () {
            return { ok: true, deleted: conversations.length };
          });
        });
      });
    }

    function getActiveConversationId() {
      return read([STORE_PREFERENCES, STORE_CONVERSATIONS], function (tx) {
        return tx.getActive().then(function (active) {
          if (!active) return '';
          return tx.getConversation(active).then(function (conversation) {
            return conversation ? active : '';
          });
        });
      }, '');
    }

    function setActiveConversationId(conversationId) {
      var id = asText(conversationId, 96);
      if (!id) {
        return write([STORE_PREFERENCES], function (tx) {
          return tx.clearActive().then(function () { return { ok: true, activeConversationId: '' }; });
        });
      }
      return write([STORE_PREFERENCES, STORE_CONVERSATIONS], function (tx) {
        return tx.getConversation(id).then(function (conversation) {
          if (!conversation) return { ok: false, error: 'conversation_not_found' };
          return tx.setActive(id).then(function () {
            return { ok: true, activeConversationId: id };
          });
        });
      });
    }

    /* ---------------- prompt library ----------------
       A prompt is written whole on create and patched field by field on update.
       Unknown keys are ignored, so nothing a caller passes can become a stored
       column the model or the panel does not know about. */

    function listPrompts() {
      return read([STORE_PROMPTS], function (tx) {
        return tx.listPrompts().then(function (records) {
          records.forEach(normalizePrompt);
          return records.sort(byUpdatedDesc);
        });
      }, []);
    }

    function getPrompt(promptId) {
      var id = asText(promptId, 96);
      if (!id) return Promise.resolve(null);
      return read([STORE_PROMPTS], function (tx) {
        return tx.getPrompt(id).then(function (record) {
          return record ? normalizePrompt(record) : null;
        });
      }, null);
    }

    function createPrompt(attributes) {
      var source = attributes && typeof attributes === 'object' ? attributes : {};
      var title = asText(source.title, MAX_PROMPT_TITLE_CHARS);
      var text = asText(source.text, 0);
      if (!title || !text) return Promise.resolve({ ok: false, error: 'invalid_prompt' });
      if (text.length > MAX_PROMPT_TEXT_CHARS) return Promise.resolve({ ok: false, error: 'prompt_too_long' });

      return write([STORE_PROMPTS], function (tx) {
        return tx.listPrompts().then(function (records) {
          if (records.length >= MAX_PROMPTS) {
            /* Same rule as conversations: a new prompt never evicts an old one. */
            return { ok: false, error: 'prompt_limit' };
          }
          var at = clock();
          var prompt = {
            id: newId('p', clock),
            title: title,
            text: text,
            category: cleanCategory(source.category),
            favorite: source.favorite === true,
            createdAt: at,
            updatedAt: at
          };
          return tx.putPrompt(prompt).then(function () {
            return { ok: true, prompt: cloneRecord(prompt) };
          });
        });
      });
    }

    function updatePrompt(promptId, patch) {
      var id = asText(promptId, 96);
      var changes = patch && typeof patch === 'object' ? patch : {};
      if (!id) return Promise.resolve({ ok: false, error: 'prompt_not_found' });

      var nextTitle = null;
      var nextText = null;
      if (changes.title !== undefined) {
        nextTitle = asText(changes.title, MAX_PROMPT_TITLE_CHARS);
        if (!nextTitle) return Promise.resolve({ ok: false, error: 'invalid_title' });
      }
      if (changes.text !== undefined) {
        nextText = asText(changes.text, 0);
        if (!nextText) return Promise.resolve({ ok: false, error: 'invalid_text' });
        if (nextText.length > MAX_PROMPT_TEXT_CHARS) return Promise.resolve({ ok: false, error: 'prompt_too_long' });
      }

      return write([STORE_PROMPTS], function (tx) {
        return tx.getPrompt(id).then(function (record) {
          if (!record) return { ok: false, error: 'prompt_not_found' };
          normalizePrompt(record);
          if (nextTitle !== null) record.title = nextTitle;
          if (nextText !== null) record.text = nextText;
          if (changes.category !== undefined) record.category = cleanCategory(changes.category);
          if (changes.favorite !== undefined) record.favorite = changes.favorite === true;
          record.updatedAt = clock();
          return tx.putPrompt(record).then(function () {
            return { ok: true, prompt: cloneRecord(record) };
          });
        });
      });
    }

    function deletePrompt(promptId) {
      var id = asText(promptId, 96);
      if (!id) return Promise.resolve({ ok: false, error: 'prompt_not_found' });

      return write([STORE_PROMPTS], function (tx) {
        return tx.getPrompt(id).then(function (record) {
          if (!record) return { ok: true, deleted: false };
          return tx.deletePrompt(id).then(function () {
            return { ok: true, deleted: true };
          });
        });
      });
    }

    return {
      open: function () { return open().then(function (value) { return { ok: true, mode: value }; }); },
      mode: function () { return mode; },
      listConversations: listConversations,
      getMessages: getMessages,
      createConversation: createConversation,
      appendTurnPair: appendTurnPair,
      updateAssistant: updateAssistant,
      renameConversation: renameConversation,
      deleteConversation: deleteConversation,
      deleteAllConversations: deleteAllConversations,
      getActiveConversationId: getActiveConversationId,
      setActiveConversationId: setActiveConversationId,
      listPrompts: listPrompts,
      getPrompt: getPrompt,
      createPrompt: createPrompt,
      updatePrompt: updatePrompt,
      deletePrompt: deletePrompt,
      limits: function () {
        return { conversations: MAX_CONVERSATIONS, messages: MAX_MESSAGES, prompts: MAX_PROMPTS };
      }
    };
  }

  var store = createStore();
  /* A factory exists for tests and for a future second instance; the page uses
     the singleton above. */
  store.create = createStore;
  global.VoidIntelligenceStore = store;
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : this));
