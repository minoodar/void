/* Focused tests for void-intelligence-store.js.
 *
 * Runs the real module source inside a vm context with a small in-memory
 * IndexedDB implementation, so every public operation exercises the same code
 * path as a browser. The fake models the parts the module uses: keyPath stores,
 * compound indexes, IDBKeyRange.bound, request/transaction lifecycles, version
 * upgrades, blocked and failed opens. Real-browser coverage lives in
 * run-intelligence-store.mjs.
 *
 * Run: node tests/intelligence-store.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(here, '..', 'void-intelligence-store.js'), 'utf8');

let checks = 0;
let failures = 0;
function ok(condition, name) {
  checks++;
  if (!condition) {
    failures++;
    console.log('FAIL ' + name);
  } else {
    console.log('ok   ' + name);
  }
}
function eq(actual, expected, name) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(a === b, name + (a === b ? '' : ' (got ' + a + ', want ' + b + ')'));
}

/* ---------------------------------------------------------------- */
/* fake IndexedDB                                                    */
/* ---------------------------------------------------------------- */

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function cmpKeys(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const c = cmpKeys(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

class FakeKeyRange {
  constructor(lower, upper, lowerOpen, upperOpen) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = !!lowerOpen;
    this.upperOpen = !!upperOpen;
  }
  static bound(lower, upper, lowerOpen, upperOpen) {
    return new FakeKeyRange(lower, upper, lowerOpen, upperOpen);
  }
  static only(value) {
    return new FakeKeyRange(value, value, false, false);
  }
  includes(key) {
    const low = cmpKeys(key, this.lower);
    const high = cmpKeys(key, this.upper);
    if (low < 0 || (low === 0 && this.lowerOpen)) return false;
    if (high > 0 || (high === 0 && this.upperOpen)) return false;
    return true;
  }
}

function newRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, readyState: 'pending' };
}

class FakeObjectStore {
  constructor(tx, definition) {
    this.tx = tx;
    this.def = definition;
  }
  _finish(request, producer) {
    this.tx._start();
    setTimeout(() => {
      let value;
      try {
        value = producer();
      } catch (error) {
        request.error = error;
        request.readyState = 'done';
        this.tx._fail(error);
        if (request.onerror) request.onerror({ target: request });
        return;
      }
      request.result = value;
      request.readyState = 'done';
      if (request.onsuccess) request.onsuccess({ target: request });
      this.tx._settle();
    }, 0);
  }
  get(key) {
    const request = newRequest();
    this._finish(request, () => {
      const record = this.def.records.get(key);
      return record ? clone(record) : undefined;
    });
    return request;
  }
  put(record) {
    const request = newRequest();
    this._finish(request, () => {
      if (!record || typeof record !== 'object') throw new Error('DataError');
      const key = record[this.def.keyPath];
      if (key === undefined) throw new Error('DataError');
      this.def.records.set(key, clone(record));
      return key;
    });
    return request;
  }
  delete(key) {
    const request = newRequest();
    this._finish(request, () => {
      this.def.records.delete(key);
      return undefined;
    });
    return request;
  }
  clear() {
    const request = newRequest();
    this._finish(request, () => {
      this.def.records.clear();
      return undefined;
    });
    return request;
  }
  getAll(query) {
    const request = newRequest();
    this._finish(request, () => {
      const rows = [];
      this.def.records.forEach((record) => {
        if (!query || query.includes(record[this.def.keyPath])) rows.push(clone(record));
      });
      rows.sort((a, b) => cmpKeys(a[this.def.keyPath], b[this.def.keyPath]));
      return rows;
    });
    return request;
  }
  index(name) {
    return new FakeIndex(this, name);
  }
}

class FakeIndex {
  constructor(store, name) {
    this.store = store;
    this.def = store.def.indexes[name];
    if (!this.def) throw new Error('NotFoundError');
  }
  _key(record) {
    const keyPath = this.def.keyPath;
    if (Array.isArray(keyPath)) {
      return keyPath.map((part) => record[part]);
    }
    return record[keyPath];
  }
  getAll(query) {
    const request = newRequest();
    const store = this.store;
    store._finish(request, () => {
      const rows = [];
      store.def.records.forEach((record) => {
        const key = this._key(record);
        if (!query || query.includes(key)) rows.push({ key, record: clone(record) });
      });
      rows.sort((a, b) => {
        const byIndex = cmpKeys(a.key, b.key);
        if (byIndex) return byIndex;
        return cmpKeys(a.record[store.def.keyPath], b.record[store.def.keyPath]);
      });
      return rows.map((row) => row.record);
    });
    return request;
  }
}

class FakeTransaction {
  constructor(stores, mode) {
    this.stores = stores;
    this.mode = mode;
    this.pending = 0;
    this.done = false;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
  }
  objectStore(name) {
    if (!this.stores[name]) throw new Error('NotFoundError');
    return new FakeObjectStore(this, this.stores[name]);
  }
  _start() {
    this.pending++;
  }
  _settle() {
    this.pending--;
    this._schedule();
  }
  _fail(error) {
    if (!this.error) this.error = error;
    this._schedule();
  }
  _schedule() {
    if (this.pending > 0 || this.done) return;
    setTimeout(() => {
      if (this.pending > 0 || this.done) return;
      this.done = true;
      if (this.error) {
        if (this.onerror) this.onerror({ target: this });
        if (this.onabort) this.onabort({ target: this });
      } else if (this.oncomplete) {
        this.oncomplete({ target: this });
      }
    }, 0);
  }
  abort() {
    if (this.done) return;
    this.error = this.error || new Error('AbortError');
    this.done = true;
    setTimeout(() => {
      if (this.onabort) this.onabort({ target: this });
    }, 0);
  }
}

class FakeDatabase {
  constructor(name, version, definitions) {
    this.name = name;
    this.version = version;
    this.definitions = definitions;
    this.closed = false;
    this.onversionchange = null;
  }
  get objectStoreNames() {
    const names = Object.keys(this.definitions);
    return { length: names.length, contains: (name) => names.indexOf(name) !== -1 };
  }
  createObjectStore(name, options) {
    this.definitions[name] = { keyPath: options.keyPath, indexes: {}, records: new Map() };
    return {
      createIndex: (indexName, keyPath) => {
        this.definitions[name].indexes[indexName] = { keyPath };
      }
    };
  }
  transaction(names, mode) {
    const selected = {};
    const list = typeof names === 'string' ? [names] : names;
    for (const name of list) {
      if (!this.definitions[name]) throw new Error('NotFoundError');
      selected[name] = this.definitions[name];
    }
    return new FakeTransaction(selected, mode);
  }
  close() {
    this.closed = true;
  }
}

class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
    this.openMode = 'ok';
    this.openCount = 0;
  }
  open(name, version) {
    const request = newRequest();
    this.openCount++;
    const mode = typeof this.openMode === 'function' ? this.openMode(this.openCount) : this.openMode;
    if (mode === 'throw') throw new Error('SecurityError');
    setTimeout(() => {
      if (mode === 'error') {
        request.error = new Error('UnknownError');
        if (request.onerror) request.onerror({ target: request });
        return;
      }
      if (mode === 'blocked') {
        if (request.onblocked) request.onblocked({ target: request });
        return;
      }
      let entry = this.databases.get(name);
      if (!entry || version > entry.version) {
        const database = new FakeDatabase(name, version, entry ? entry.definitions : {});
        if (request.onupgradeneeded) {
          request.result = database;
          request.transaction = { abort() {} };
          request.onupgradeneeded({ target: request, oldVersion: entry ? entry.version : 0, newVersion: version });
        }
        entry = { version, definitions: database.definitions, database };
        this.databases.set(name, entry);
      } else if (entry.database.closed) {
        entry.database = new FakeDatabase(name, entry.version, entry.definitions);
      }
      request.result = entry.database;
      if (request.onsuccess) request.onsuccess({ target: request });
    }, 0);
    return request;
  }
  deleteDatabase(name) {
    const request = newRequest();
    setTimeout(() => {
      this.databases.delete(name);
      if (request.onsuccess) request.onsuccess({ target: request });
    }, 0);
    return request;
  }
}

/* ---------------------------------------------------------------- */
/* harness helpers                                                   */
/* ---------------------------------------------------------------- */

function loadModule() {
  const sandbox = { window: {}, setTimeout, clearTimeout };
  sandbox.window.localStorage = {
    getItem() { throw new Error('localStorage must not be read by the store'); },
    setItem() { throw new Error('localStorage must not be written by the store'); },
    clear() { throw new Error('localStorage.clear must never be called'); }
  };
  sandbox.window.sessionStorage = {
    getItem() { throw new Error('sessionStorage must not be read by the store'); },
    setItem() { throw new Error('sessionStorage must not be written by the store'); },
    clear() { throw new Error('sessionStorage.clear must never be called'); }
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'void-intelligence-store.js' });
  return sandbox.window;
}

function ticker(start) {
  let value = start || 1000;
  return () => {
    value += 10;
    return value;
  };
}

function makeStore(win, options) {
  return win.VoidIntelligenceStore.create(options || {});
}

const DB = 'void-intelligence-local';

function dumpDatabase(idb) {
  const entry = idb.databases.get(DB);
  if (!entry) return null;
  const out = {};
  for (const [storeName, definition] of Object.entries(entry.definitions)) {
    out[storeName] = Array.from(definition.records.values());
  }
  return out;
}

/* ---------------------------------------------------------------- */
/* tests                                                             */
/* ---------------------------------------------------------------- */

async function testOpenReopen() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const first = makeStore(win, { indexedDB: idb, now: ticker() });
  eq(first.mode(), 'unknown', 'mode is unknown before open');
  eq(await first.open(), { ok: true, mode: 'idb' }, 'open reports idb mode');
  eq(first.mode(), 'idb', 'mode is idb after open');

  const created = await first.createConversation({ title: 'First' });
  ok(created.ok, 'conversation created');
  const appended = await first.appendTurnPair(created.conversation.id, 'hello there');
  ok(appended.ok, 'turn pair appended');
  await first.updateAssistant(created.conversation.id, appended.assistant.id, { text: 'hi back' });

  const second = makeStore(win, { indexedDB: idb, now: ticker(9000) });
  eq(await second.open(), { ok: true, mode: 'idb' }, 'second instance opens the same database');
  const list = await second.listConversations();
  eq(list.length, 1, 'reopened instance sees the conversation');
  eq(list[0].title, 'First', 'title survived reopening');
  const messages = await second.getMessages(created.conversation.id);
  eq(messages.length, 2, 'reopened instance sees both messages');
  eq(messages[0].content, 'hello there', 'user text survived');
  eq(messages[1].content, 'hi back', 'assistant text survived');
}

async function testConversationOrdering() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });

  const a = await store.createConversation({ title: 'A' });
  const b = await store.createConversation({ title: 'B' });
  const c = await store.createConversation({ title: 'C' });
  eq((await store.listConversations()).map((x) => x.title), ['C', 'B', 'A'], 'newest conversation first');

  await store.appendTurnPair(a.conversation.id, 'wake A up');
  eq((await store.listConversations()).map((x) => x.title), ['A', 'C', 'B'], 'appending moves a conversation to the top');

  await store.renameConversation(b.conversation.id, 'B renamed');
  eq((await store.listConversations())[0].title, 'B renamed', 'rename also bumps ordering');

  await store.deleteConversation(c.conversation.id);
  eq((await store.listConversations()).map((x) => x.title), ['B renamed', 'A'], 'delete removes exactly one conversation');
}

async function testMessageOrderAndPair() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const conversation = (await store.createConversation({ title: '' })).conversation;

  const one = await store.appendTurnPair(conversation.id, '  first question\nwith two lines  ');
  const two = await store.appendTurnPair(conversation.id, 'second question');
  ok(one.ok && two.ok, 'two pairs appended');

  const list = await makeStore(win, { indexedDB: idb, now: ticker() }).getMessages(conversation.id);
  eq(list.map((m) => m.role), ['user', 'assistant', 'user', 'assistant'], 'messages alternate user/assistant');
  eq(list.map((m) => m.seq), [1, 2, 3, 4], 'sequence numbers are contiguous');
  eq(list[0].content, 'first question\nwith two lines', 'text is trimmed and newlines preserved');
  eq(list[1].status, 'pending', 'assistant starts pending');
  eq(list[1].content, '', 'pending assistant has no text');

  const stored = (await store.listConversations())[0];
  eq(stored.title, 'first question with two lines', 'title derives from the first question');
}

async function testUpdateAssistant() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const conversation = (await store.createConversation({ title: 'T' })).conversation;
  const pair = await store.appendTurnPair(conversation.id, 'question');

  const badStatus = await store.updateAssistant(conversation.id, pair.assistant.id, { status: 'exploded' });
  eq(badStatus, { ok: false, error: 'invalid_status' }, 'unknown status refused');

  const onUser = await store.updateAssistant(conversation.id, pair.user.id, { text: 'nope' });
  eq(onUser, { ok: false, error: 'invalid_message' }, 'user turn cannot be updated as assistant');

  const missing = await store.updateAssistant(conversation.id, 'm-nope', { text: 'nope' });
  eq(missing, { ok: false, error: 'message_not_found' }, 'missing message refused');

  const done = await store.updateAssistant(conversation.id, pair.assistant.id, {
    text: 'the answer',
    recommendations: [
      { id: 'gf-001', title: 'One', artist: 'A' },
      { id: 'gf-002' },
      { id: 'gf-003' },
      { id: 'gf-004' },
      { id: 'gf-005' },
      { id: 'gf-006' },
      { id: 'gf-007' },
      { id: '' },
      { nope: true }
    ]
  });
  ok(done.ok, 'assistant update accepted');
  eq(done.message.status, 'done', 'status defaults to done');
  eq(done.message.content, 'the answer', 'text persisted in the result');
  eq(done.message.recommendations.length, 6, 'recommendations capped at six');

  const failed = await store.updateAssistant(conversation.id, pair.assistant.id, {
    status: 'failed',
    errorCode: 'Rate Limited!'
  });
  ok(failed.ok, 'failed update accepted');
  eq(failed.message.content, '', 'failed turn stores no text');
  eq(failed.message.errorCode, undefined, 'invalid error code is dropped');
  eq(failed.message.recommendations, undefined, 'failed turn carries no recommendations');

  const interrupted = await store.updateAssistant(conversation.id, pair.assistant.id, { status: 'interrupted' });
  ok(interrupted.ok, 'interrupted update accepted');
  eq(interrupted.message.status, 'interrupted', 'interrupted status stored');
}

async function testReplaceTurnPair() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const conversation = (await store.createConversation({ title: '' })).conversation;
  const pair = await store.appendTurnPair(conversation.id, 'old first question');
  await store.updateAssistant(conversation.id, pair.assistant.id, {
    text: 'old answer',
    recommendations: [{ id: 'gf-001' }]
  });

  const replaced = await store.replaceTurnPair(conversation.id, pair.user.id, pair.assistant.id, '  new first question  ');
  ok(replaced.ok, 'replace accepts the last pair');
  eq(replaced.user.content, 'new first question', 'user text rewritten and trimmed');
  eq(replaced.assistant.status, 'pending', 'assistant returns to pending');
  eq(replaced.assistant.content, '', 'old answer cleared');
  eq(replaced.assistant.recommendations, undefined, 'old recommendations cleared');

  const list = await store.getMessages(conversation.id);
  eq(list.map((m) => m.content), ['new first question', ''], 'stored rows carry the rewrite');
  eq(list.map((m) => m.seq), [1, 2], 'sequence numbers stay contiguous');
  eq((await store.listConversations())[0].title, 'new first question', 'derived title follows the edited question');

  await store.renameConversation(conversation.id, 'My title');
  await store.replaceTurnPair(conversation.id, pair.user.id, pair.assistant.id, 'renamed question');
  eq((await store.listConversations())[0].title, 'My title', 'a manual title is never overwritten');

  const second = await store.appendTurnPair(conversation.id, 'second question');
  eq(await store.replaceTurnPair(conversation.id, pair.user.id, pair.assistant.id, 'too late'),
    { ok: false, error: 'not_last_pair' }, 'only the last pair may be rewritten');
  ok((await store.replaceTurnPair(conversation.id, second.user.id, second.assistant.id, 'second rewritten')).ok,
    'the new last pair is editable');
  eq(await store.replaceTurnPair(conversation.id, second.assistant.id, second.user.id, 'x'),
    { ok: false, error: 'not_last_pair' }, 'ids must match the user row then the assistant row');
  eq(await store.replaceTurnPair(conversation.id, second.user.id, second.assistant.id, '   '),
    { ok: false, error: 'empty_message' }, 'blank edit refused');
}

async function testRenameAndActive() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const a = (await store.createConversation({ title: 'Alpha' })).conversation;
  const b = (await store.createConversation({ title: 'Beta' })).conversation;

  eq(await store.renameConversation(a.id, '   '), { ok: false, error: 'invalid_title' }, 'blank rename refused');
  const renamed = await store.renameConversation(a.id, '  Alpha prime  ');
  eq(renamed.conversation.title, 'Alpha prime', 'rename trims whitespace');

  eq(await store.getActiveConversationId(), '', 'no active conversation initially');
  eq((await store.setActiveConversationId(a.id)).activeConversationId, a.id, 'active set');
  eq(await store.getActiveConversationId(), a.id, 'active read back');
  eq(await store.setActiveConversationId('c-missing'), { ok: false, error: 'conversation_not_found' }, 'unknown active refused');
  eq(await store.setActiveConversationId(''), { ok: true, activeConversationId: '' }, 'active cleared');
  eq(await store.getActiveConversationId(), '', 'active stays cleared');

  await store.setActiveConversationId(b.id);
  await store.deleteConversation(b.id);
  eq(await store.getActiveConversationId(), '', 'deleting the active conversation clears the preference');
}

async function testDeleteIsolation() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const a = (await store.createConversation({ title: 'A' })).conversation;
  const b = (await store.createConversation({ title: 'B' })).conversation;
  const c = (await store.createConversation({ title: 'C' })).conversation;
  await store.appendTurnPair(a.id, 'a-q');
  await store.appendTurnPair(b.id, 'b-q');
  await store.appendTurnPair(c.id, 'c-q');

  const result = await store.deleteConversation(b.id);
  eq(result, { ok: true, deleted: 2 }, 'delete reports the message count');
  eq((await store.getMessages(b.id)).length, 0, 'deleted conversation has no messages');
  eq((await store.getMessages(a.id)).length, 2, 'other conversation messages intact');
  eq((await store.getMessages(c.id)).length, 2, 'third conversation messages intact');
  eq((await store.listConversations()).length, 2, 'two conversations remain');
  eq(await store.deleteConversation(b.id), { ok: false, error: 'conversation_not_found' }, 'second delete is a no-op');
}

async function testDeleteAllOnlyTouchesOwnDatabase() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  idb.databases.set('void-signals', {
    version: 1,
    definitions: { visitors: { keyPath: 'key', indexes: {}, records: new Map([['k', { key: 'k', value: 7 }]]) } },
    database: { closed: false }
  });
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const a = (await store.createConversation({ title: 'A' })).conversation;
  await store.appendTurnPair(a.id, 'q');
  await store.setActiveConversationId(a.id);

  eq(await store.deleteAllConversations(), { ok: true, deleted: 1 }, 'delete all reports the conversation count');
  eq((await store.listConversations()).length, 0, 'no conversations remain');
  const dumped = dumpDatabase(idb);
  eq(dumped.messages.length, 0, 'messages store emptied');
  eq(dumped.preferences.length, 0, 'active preference cleared');
  ok(idb.databases.has('void-signals'), 'unrelated Void database untouched');
  eq(idb.databases.get('void-signals').definitions.visitors.records.get('k').value, 7, 'unrelated record value untouched');
}

async function testPairAwareTrim() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const conversation = (await store.createConversation({ title: 'Long' })).conversation;

  for (let i = 0; i < 100; i++) {
    const appended = await store.appendTurnPair(conversation.id, 'q' + i);
    if (!appended.ok) throw new Error('append failed at ' + i + ': ' + JSON.stringify(appended));
    await store.updateAssistant(conversation.id, appended.assistant.id, { text: 'a' + i });
  }
  let list = await store.getMessages(conversation.id);
  eq(list.length, 200, '200 messages fit without trimming');
  eq(list[0].content, 'q0', 'oldest question still present at the limit');

  const overflow = await store.appendTurnPair(conversation.id, 'q100');
  ok(overflow.ok, 'append at the ceiling succeeds');
  eq(overflow.trimmed, 2, 'one whole pair trimmed');
  list = await store.getMessages(conversation.id);
  eq(list.length, 200, 'still exactly 200 messages');
  eq(list[0].content, 'q1', 'both oldest messages left together');
  eq(list[0].role, 'user', 'list still starts with a question');
  eq(list[1].role, 'assistant', 'first answer follows its question');
  eq(list[199].content, '', 'new assistant turn is pending');
  eq(list[198].content, 'q100', 'new question is last but one');

  const roles = list.map((m) => m.role);
  let paired = true;
  for (let i = 0; i < roles.length; i += 2) {
    if (roles[i] !== 'user' || roles[i + 1] !== 'assistant') paired = false;
  }
  ok(paired, 'every user message keeps its assistant response');

  const userTexts = list.filter((m) => m.role === 'user').map((m) => m.content);
  eq(userTexts.slice(0, 2).concat(userTexts.slice(-1)), ['q1', 'q2', 'q100'], 'surviving questions are the newest hundred');
  const assistantTexts = list.filter((m) => m.role === 'assistant').map((m) => m.content);
  eq(assistantTexts.slice(0, 1).concat(assistantTexts.slice(-2)), ['a1', 'a99', ''], 'answers stay attached to their questions');
}

async function testConversationLimit() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const ids = [];
  for (let i = 0; i < 50; i++) {
    const created = await store.createConversation({ title: 'C' + i });
    if (!created.ok) throw new Error('create failed at ' + i);
    ids.push(created.conversation.id);
  }
  const refused = await store.createConversation({ title: 'C50' });
  eq(refused, { ok: false, error: 'conversation_limit' }, '51st conversation refused');
  eq((await store.listConversations()).length, 50, 'existing conversations are not evicted');
  await store.appendTurnPair(ids[0], 'still writable');
  eq((await store.getMessages(ids[0])).length, 2, 'conversations at the ceiling stay writable');

  await store.deleteConversation(ids[49]);
  const replaced = await store.createConversation({ title: 'C50' });
  ok(replaced.ok, 'a freed slot accepts a new conversation');
}

async function testUnavailableFallbacks() {
  const win = loadModule();

  const missing = makeStore(win, { indexedDB: null, now: ticker() });
  eq(await missing.open(), { ok: true, mode: 'memory' }, 'missing IndexedDB opens in memory mode');
  const c = await missing.createConversation({ title: 'Memory' });
  ok(c.ok, 'memory conversation created');
  const pair = await missing.appendTurnPair(c.conversation.id, 'hello');
  ok(pair.ok, 'memory pair appended');
  ok((await missing.updateAssistant(c.conversation.id, pair.assistant.id, { text: 'hi' })).ok, 'memory update works');
  eq((await missing.getMessages(c.conversation.id)).length, 2, 'memory messages readable');
  eq((await missing.deleteAllConversations()).deleted, 1, 'memory delete all works');

  const throwing = new FakeIndexedDB();
  throwing.openMode = 'throw';
  eq((await makeStore(win, { indexedDB: throwing }).open()).mode, 'memory', 'throwing open degrades to memory');

  const erroring = new FakeIndexedDB();
  erroring.openMode = 'error';
  eq((await makeStore(win, { indexedDB: erroring }).open()).mode, 'memory', 'failed open degrades to memory');

  const blocked = new FakeIndexedDB();
  blocked.openMode = 'blocked';
  const blockedStore = makeStore(win, { indexedDB: blocked, openTimeoutMs: 60 });
  eq((await blockedStore.open()).mode, 'memory', 'blocked open degrades to memory');
}

async function testVersionChangeReopens() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const created = await store.createConversation({ title: 'Persist' });
  await store.appendTurnPair(created.conversation.id, 'q');

  const entry = idb.databases.get(DB);
  entry.database.onversionchange();
  eq(store.mode(), 'unknown', 'versionchange resets the instance');
  eq(await store.open(), { ok: true, mode: 'idb' }, 'next open succeeds after versionchange');
  eq((await store.listConversations()).length, 1, 'data survives the reopen');
  ok(idb.openCount >= 2, 'database was reopened');
}

async function testNoSensitiveDataStored() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  const conversation = (await store.createConversation({ title: 'Privacy' })).conversation;
  const pair = await store.appendTurnPair(conversation.id, 'a normal question');
  await store.updateAssistant(conversation.id, pair.assistant.id, {
    text: 'a normal answer',
    recommendations: [{ id: 'gf-001', title: 'Song', artist: 'Artist' }]
  });
  await store.setActiveConversationId(conversation.id);
  await store.createPrompt({ title: 'Private prompt', text: 'local only', category: 'music', favorite: true });

  const dumped = dumpDatabase(idb);
  const allowed = {
    conversations: ['id', 'title', 'createdAt', 'updatedAt'],
    messages: ['id', 'conversationId', 'role', 'content', 'createdAt', 'seq', 'status', 'recommendations'],
    preferences: ['key', 'value'],
    prompts: ['id', 'title', 'text', 'category', 'favorite', 'createdAt', 'updatedAt']
  };
  for (const storeName of Object.keys(dumped)) {
    for (const record of dumped[storeName]) {
      for (const key of Object.keys(record)) {
        ok(allowed[storeName].indexOf(key) !== -1, storeName + ' record has only allowed key ' + key);
      }
    }
  }
  const serialized = JSON.stringify(dumped);
  ok(!/vi1\./.test(serialized), 'no signed session value in storage');
  ok(!/bearer|authorization|set-cookie|cf-connecting-ip/i.test(serialized), 'no headers or credentials in storage');
  const preferenceKeys = dumped.preferences.map((record) => record.key);
  eq(preferenceKeys, ['activeConversationId'], 'preferences hold only the active conversation pointer');
}

async function testPromptCrud() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });

  const made = await store.createPrompt({
    title: '  Lyric opener  ',
    text: 'Write a first line\r\nabout rain',
    category: 'Music',
    favorite: true
  });
  ok(made.ok, 'prompt created');
  const prompt = made.prompt;
  eq(prompt.title, 'Lyric opener', 'prompt title is trimmed');
  eq(prompt.text, 'Write a first line\nabout rain', 'newlines are normalised');
  eq(prompt.category, 'music', 'category is lowercased');
  eq(prompt.favorite, true, 'favorite stored as boolean');
  ok(prompt.createdAt > 0 && prompt.updatedAt > 0, 'prompt carries timestamps');
  ok(/^p/.test(prompt.id), 'prompt id uses the prompt prefix');

  const fallback = await store.createPrompt({ title: 'Odd', text: 'x', category: 'not a category!', favorite: 'yes' });
  eq(fallback.prompt.category, 'general', 'unknown category falls back to general');
  eq(fallback.prompt.favorite, false, 'non-boolean favorite is false');

  eq((await store.listPrompts()).map((item) => item.title), ['Odd', 'Lyric opener'], 'newest prompt listed first');

  const updated = await store.updatePrompt(prompt.id, { title: 'Better opener', favorite: false });
  ok(updated.ok, 'prompt update accepted');
  eq(updated.prompt.title, 'Better opener', 'title patched');
  eq(updated.prompt.favorite, false, 'favorite patched');
  ok(updated.prompt.updatedAt > prompt.updatedAt, 'update bumps updatedAt');
  eq((await store.listPrompts())[0].title, 'Better opener', 'update moves the prompt to the top');

  const removed = await store.deletePrompt(prompt.id);
  eq(removed, { ok: true, deleted: true }, 'prompt deleted');
  eq(await store.deletePrompt(prompt.id), { ok: true, deleted: false }, 'deleting a missing prompt is harmless');
  eq((await store.listPrompts()).length, 1, 'one prompt remains');
  eq(await store.getPrompt(prompt.id), null, 'deleted prompt cannot be read');
}

async function testPromptValidation() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });

  eq(await store.createPrompt({ title: '', text: 'x' }), { ok: false, error: 'invalid_prompt' }, 'empty title refused');
  eq(await store.createPrompt({ title: 'x', text: '   ' }), { ok: false, error: 'invalid_prompt' }, 'empty text refused');
  eq(
    await store.createPrompt({ title: 'x', text: 'y'.repeat(8001) }),
    { ok: false, error: 'prompt_too_long' },
    'body over the ceiling refused'
  );

  const created = await store.createPrompt({ title: 'T', text: 'Body' });
  const id = created.prompt.id;
  eq(await store.updatePrompt(id, { title: '  ' }), { ok: false, error: 'invalid_title' }, 'blank update title refused');
  eq(await store.updatePrompt(id, { text: '  ' }), { ok: false, error: 'invalid_text' }, 'blank update text refused');
  eq(await store.updatePrompt('p-missing', { title: 'x' }), { ok: false, error: 'prompt_not_found' }, 'missing prompt update refused');

  const untouched = await store.getPrompt(id);
  eq(untouched.title, 'T', 'refused updates write nothing');
  eq(untouched.text, 'Body', 'refused updates keep the body');
}

async function testPromptLimit() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  for (let i = 0; i < 300; i++) {
    const made = await store.createPrompt({ title: 'P' + i, text: 'body ' + i });
    if (!made.ok) throw new Error('prompt create failed at ' + i);
  }
  eq(
    await store.createPrompt({ title: 'P300', text: 'one too many' }),
    { ok: false, error: 'prompt_limit' },
    '301st prompt refused'
  );
  eq((await store.listPrompts()).length, 300, 'existing prompts are not evicted');
  await store.deletePrompt((await store.listPrompts())[0].id);
  ok((await store.createPrompt({ title: 'P300', text: 'fits now' })).ok, 'a freed slot accepts a new prompt');
}

/* A version 1 database is what the panel shipped before prompts existed. Opening it with this
   module must add the prompts store and leave every conversation row byte-identical. */
async function testPromptMigrationPreservesConversations() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const oldDefinitions = {
    conversations: {
      keyPath: 'id',
      indexes: { updatedAt: { keyPath: 'updatedAt' } },
      records: new Map([['c-old', { id: 'c-old', title: 'Before prompts', createdAt: 10, updatedAt: 20 }]])
    },
    messages: {
      keyPath: 'id',
      indexes: {
        byConversationSeq: { keyPath: ['conversationId', 'seq'] },
        conversationId: { keyPath: 'conversationId' }
      },
      records: new Map([
        ['m-1', { id: 'm-1', conversationId: 'c-old', role: 'user', content: 'hello', createdAt: 11, seq: 1, status: 'done' }],
        ['m-2', { id: 'm-2', conversationId: 'c-old', role: 'assistant', content: 'hi', createdAt: 12, seq: 2, status: 'done' }]
      ])
    },
    preferences: {
      keyPath: 'key',
      indexes: {},
      records: new Map([['activeConversationId', { key: 'activeConversationId', value: 'c-old' }]])
    }
  };
  idb.databases.set(DB, { version: 1, definitions: oldDefinitions, database: new FakeDatabase(DB, 1, oldDefinitions) });

  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  eq(await store.open(), { ok: true, mode: 'idb' }, 'version 1 database opens');
  eq(idb.databases.get(DB).version, 2, 'database upgraded to version 2');
  ok(Object.prototype.hasOwnProperty.call(idb.databases.get(DB).definitions, 'prompts'), 'prompts store created');

  const conversations = await store.listConversations();
  eq(conversations.length, 1, 'conversation survived the upgrade');
  eq(conversations[0].title, 'Before prompts', 'conversation title unchanged');
  eq((await store.getMessages('c-old')).map((m) => m.content), ['hello', 'hi'], 'messages survived the upgrade');
  eq(await store.getActiveConversationId(), 'c-old', 'active pointer survived the upgrade');

  const made = await store.createPrompt({ title: 'New after upgrade', text: 'body', category: 'music' });
  ok(made.ok, 'prompts work after the upgrade');
  eq((await store.listPrompts()).length, 1, 'prompt stored in the new store');
  eq((await store.listConversations()).length, 1, 'prompt write does not touch conversations');
}

async function testMemoryPrompts() {
  const win = loadModule();
  const store = makeStore(win, { indexedDB: null, now: ticker() });
  eq(await store.open(), { ok: true, mode: 'memory' }, 'memory mode opens');
  const made = await store.createPrompt({ title: 'Memory prompt', text: 'held in the tab', category: 'writing' });
  ok(made.ok, 'memory prompt created');
  eq((await store.listPrompts()).length, 1, 'memory prompt listed');
  ok((await store.updatePrompt(made.prompt.id, { favorite: true })).prompt.favorite, 'memory prompt updated');
  eq((await store.deletePrompt(made.prompt.id)).deleted, true, 'memory prompt deleted');
  eq((await store.listPrompts()).length, 0, 'memory prompt gone');
  eq(store.limits().prompts, 300, 'prompt limit is exposed');
}

async function testPromptBackup() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  await store.open();
  const first = (await store.createPrompt({ title: 'One', text: 'Body one', category: 'music', favorite: true })).prompt;
  const second = (await store.createPrompt({ title: 'Two', text: 'Body two', category: 'writing' })).prompt;

  const exported = await store.exportPrompts();
  ok(exported.ok, 'prompt backup exported');
  eq(exported.prompts.length, 2, 'backup carries every prompt');
  eq(exported.prompts[0].id, second.id, 'backup keeps newest-first order');
  eq(Object.keys(exported.prompts[0]).sort().join(','),
    'category,createdAt,favorite,id,text,title,updatedAt', 'exported prompt has only the documented fields');

  eq(await store.inspectPrompts({ prompts: exported.prompts }), { ok: true, prompts: 2 }, 'inspect counts prompts');

  /* Merge never overwrites: the duplicate id is skipped even when its body differs. */
  const changed = { ...exported.prompts[0], text: 'changed body' };
  const fresh = {
    id: 'p-fresh', title: 'Fresh', text: 'New body', category: 'research', favorite: false,
    createdAt: 5, updatedAt: 6
  };
  const merged = await store.importPrompts({ prompts: [changed, fresh] }, 'merge');
  eq(merged, { ok: true, mode: 'merge', added: 1, skipped: 1, total: 3 }, 'merge adds only the new id');
  eq((await store.getPrompt(second.id)).text, 'Body two', 'merge keeps the local record');

  /* Replace is isolated to the prompt store. */
  const conversation = (await store.createConversation({ title: 'Keep me' })).conversation;
  await store.setActiveConversationId(conversation.id);
  const replaced = await store.importPrompts({ prompts: [fresh] }, 'replace');
  eq(replaced, { ok: true, mode: 'replace', added: 1, skipped: 0, total: 1 }, 'replace reports its counts');
  eq((await store.listPrompts()).map((p) => p.id), ['p-fresh'], 'replace leaves exactly the file records');
  eq((await store.listConversations()).length, 1, 'a prompt restore never touches conversations');
  eq(await store.getActiveConversationId(), conversation.id, 'a prompt restore keeps the active pointer');

  eq((await store.importPrompts({ prompts: [fresh] }, 'replace')).added, 1, 'replace accepts a one-record file');
}

async function testPromptBackupGuardrails() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  await store.open();
  const kept = (await store.createPrompt({ title: 'Kept', text: 'safe', category: 'general' })).prompt;
  const valid = {
    id: 'p-valid', title: 'Valid', text: 'body', category: 'music', favorite: false,
    createdAt: 10, updatedAt: 10
  };

  eq(await store.importPrompts({ prompts: [{ ...valid, favorite: 'yes' }] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'non-boolean favorite refused');
  eq(await store.importPrompts({ prompts: [{ ...valid, extra: 1 }] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'unknown record key refused');
  eq(await store.importPrompts({ prompts: [{ ...valid, title: 'x'.repeat(81) }] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'over-long title refused');
  eq(await store.importPrompts({ prompts: [{ ...valid, category: 'Music' }] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'non-identifier category refused');
  eq(await store.importPrompts({ prompts: [valid, { ...valid }] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'duplicate ids in one file refused');
  eq(await store.importPrompts({ prompts: [{ ...valid, id: '' }] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'missing id refused');
  eq(await store.importPrompts({ nope: [] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'a document without a prompts array refused');
  eq(await store.importPrompts({ prompts: [{ ...valid, text: 'x'.repeat(8001) }] }, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'over-long body refused');

  const tooMany = { prompts: [] };
  for (let i = 0; i < 301; i++) {
    tooMany.prompts.push({ ...valid, id: 'p-limit-' + i });
  }
  eq(await store.importPrompts(tooMany, 'merge'),
    { ok: false, error: 'prompt_limit' }, 'a file above the prompt ceiling is refused');

  eq((await store.listPrompts()).length, 1, 'every refused file left the library untouched');
  eq((await store.getPrompt(kept.id)).text, 'safe', 'the kept prompt is byte-identical');
}

async function testHistoryBackup() {
  const win = loadModule();
  const idb = new FakeIndexedDB();
  const store = makeStore(win, { indexedDB: idb, now: ticker() });
  await store.open();

  const older = (await store.createConversation({ title: 'Older thread' })).conversation;
  const pair = await store.appendTurnPair(older.id, 'First question');
  await store.updateAssistant(older.id, pair.assistant.id, {
    status: 'done',
    text: 'First answer',
    recommendations: [{ id: 'gf-1', title: 'Track', artist: 'Artist' }]
  });
  await store.setActiveConversationId(older.id);
  const prompt = (await store.createPrompt({ title: 'Survives', text: 'prompt body', category: 'lab' })).prompt;

  const exported = await store.exportHistory();
  ok(exported.ok, 'history backup exported');
  eq(exported.conversations.length, 1, 'backup carries the conversation');
  eq(exported.messages.length, 2, 'backup carries both turns');
  eq(Object.keys(exported.conversations[0]).sort().join(','),
    'createdAt,id,title,updatedAt', 'exported conversation has only the documented fields');
  eq(Object.keys(exported.messages[0]).sort().join(','),
    'content,conversationId,createdAt,id,role,seq,status', 'a plain turn carries no extra fields');
  eq(exported.messages[1].recommendations, [{ id: 'gf-1', title: 'Track', artist: 'Artist' }],
    'recommendations round-trip in the backup');
  ok(!('preferences' in exported) && !('activeConversationId' in exported),
    'the active pointer is not part of a history backup');

  eq(await store.inspectHistory(exported), { ok: true, conversations: 1, messages: 2 }, 'inspect counts the file');

  const skipped = await store.importHistory(exported, 'merge');
  eq(skipped, {
    ok: true, mode: 'merge', conversationsAdded: 0, conversationsSkipped: 1,
    messagesAdded: 0, messagesSkipped: 2, totalConversations: 1
  }, 'merge skips a conversation that is already here, with its messages');

  const newFile = {
    conversations: [
      { id: 'c-backup', title: 'From a file', createdAt: 40, updatedAt: 50 }
    ],
    messages: [
      { id: 'm-backup-1', conversationId: 'c-backup', role: 'user', content: 'Q from file', createdAt: 40, seq: 1, status: 'done' },
      { id: 'm-backup-2', conversationId: 'c-backup', role: 'assistant', content: 'A from file', createdAt: 41, seq: 2, status: 'done' }
    ]
  };
  const added = await store.importHistory(newFile, 'merge');
  eq(added, {
    ok: true, mode: 'merge', conversationsAdded: 1, conversationsSkipped: 0,
    messagesAdded: 2, messagesSkipped: 0, totalConversations: 2
  }, 'merge adds the new conversation and its turns');
  eq(await store.getActiveConversationId(), older.id, 'merge leaves the active pointer alone');

  const replaced = await store.importHistory(newFile, 'replace');
  eq(replaced, {
    ok: true, mode: 'replace', conversationsAdded: 1, conversationsSkipped: 0,
    messagesAdded: 2, messagesSkipped: 0, totalConversations: 1
  }, 'replace reports what it wrote');
  eq((await store.listConversations()).map((c) => c.id), ['c-backup'], 'replace keeps only the file conversations');
  eq((await store.getMessages('c-backup')).map((m) => m.content), ['Q from file', 'A from file'],
    'replace keeps the file turns in order');
  eq(await store.getActiveConversationId(), '', 'replace clears the dangling active pointer');
  eq((await store.listPrompts()).map((p) => p.id), [prompt.id], 'a history restore never touches the prompt library');

  /* Refusals: nothing may change. */
  const orphan = {
    conversations: newFile.conversations,
    messages: [{ ...newFile.messages[0], conversationId: 'c-missing' }]
  };
  eq(await store.importHistory(orphan, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'a message without its conversation refused');
  const malformed = {
    conversations: newFile.conversations,
    messages: [newFile.messages[0], { ...newFile.messages[1], status: 'exploded' }]
  };
  eq(await store.importHistory(malformed, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'unknown status refused');
  const oversizedBody = {
    conversations: newFile.conversations,
    messages: [{ ...newFile.messages[0], content: 'x'.repeat(8001) }]
  };
  eq(await store.importHistory(oversizedBody, 'merge'),
    { ok: false, error: 'invalid_backup' }, 'an over-long turn refused');

  const fiftyOne = { conversations: [], messages: [] };
  for (let i = 0; i < 51; i++) {
    fiftyOne.conversations.push({ id: 'c-' + i, title: 'C' + i, createdAt: i, updatedAt: i });
  }
  eq(await store.importHistory(fiftyOne, 'merge'),
    { ok: false, error: 'history_limit' }, 'a file above the conversation ceiling refused');
  const manyTurns = { conversations: [{ id: 'c-fat', title: 'Fat', createdAt: 1, updatedAt: 1 }], messages: [] };
  for (let i = 1; i <= 201; i++) {
    manyTurns.messages.push({
      id: 'm-fat-' + i, conversationId: 'c-fat', role: 'user', content: 'q' + i,
      createdAt: i, seq: i, status: 'done'
    });
  }
  eq(await store.importHistory(manyTurns, 'merge'),
    { ok: false, error: 'history_limit' }, 'a conversation above the message ceiling refused');

  eq((await store.listConversations()).map((c) => c.id), ['c-backup'], 'refused restores changed no conversation');
  eq((await store.getMessages('c-backup')).length, 2, 'refused restores changed no message');
  eq((await store.listPrompts()).length, 1, 'refused restores changed no prompt');
}

async function testMemoryBackup() {
  const win = loadModule();
  const source = makeStore(win, { indexedDB: null, now: ticker() });
  await source.open();
  const conversation = (await source.createConversation({ title: 'Tab thread' })).conversation;
  await source.appendTurnPair(conversation.id, 'tab question');
  await source.updateAssistant(conversation.id,
    (await source.getMessages(conversation.id))[1].id, { status: 'done', text: 'tab answer' });
  await source.createPrompt({ title: 'Tab prompt', text: 'tab body', category: 'music', favorite: true });

  const history = await source.exportHistory();
  const prompts = await source.exportPrompts();
  ok(history.ok && history.messages.length === 2, 'memory mode exports its history');
  eq(prompts.prompts.length, 1, 'memory mode exports its prompts');

  const target = makeStore(win, { indexedDB: null, now: ticker() });
  await target.open();
  eq((await target.importHistory(history, 'replace')).messagesAdded, 2, 'memory mode imports history');
  eq((await target.importPrompts(prompts, 'replace')).added, 1, 'memory mode imports prompts');
  eq((await target.listConversations()).length, 1, 'the imported conversation is readable in memory');
  eq((await target.listPrompts())[0].title, 'Tab prompt', 'the imported prompt is readable in memory');
  eq((await target.importHistory(history, 'merge')).messagesSkipped, 2, 'memory merge still skips duplicates');
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function testChromium70Syntax() {
  const code = stripComments(SOURCE);
  const forbidden = [
    ['arrow function', /=>/],
    ['const', /\bconst\b/],
    ['let', /\blet\b/],
    ['template literal', /`/],
    ['optional chaining', /\?\./],
    ['nullish coalescing', /\?\?/],
    ['async function', /\basync\b/],
    ['await', /\bawait\b/],
    ['class', /\bclass\b/],
    ['spread/rest', /\.\.\./],
    ['randomUUID', /randomUUID/],
    ['globalThis', /globalThis/],
    ['IDBTransaction.commit', /\.commit\s*\(/],
    ['getAllRecords', /getAllRecords/]
  ];
  for (const [label, pattern] of forbidden) {
    ok(!pattern.test(code), 'Chromium 70: no ' + label + ' in executable code');
  }
  ok(/crypto|getRandomValues/.test(code), 'random ids use a crypto source with a fallback');
}

function testStorageSurfaceScan() {
  const code = stripComments(SOURCE);
  ok(!/localStorage/.test(code), 'module never references localStorage');
  ok(!/sessionStorage/.test(code), 'module never references sessionStorage');
  ok(!/\bfetch\s*\(/.test(code), 'module never calls fetch');
  ok(!/XMLHttpRequest/.test(code), 'module never calls XMLHttpRequest');
  ok(!/document\.cookie/.test(code), 'module never reads or writes cookies');
  ok(!/navigator\./.test(code), 'module never reads navigator state');
  ok(!/IDBDatabase|void-signals|void-podcast|void-admin/.test(code), 'module never names another feature database');
}

async function main() {
  testChromium70Syntax();
  testStorageSurfaceScan();
  await testOpenReopen();
  await testConversationOrdering();
  await testMessageOrderAndPair();
  await testUpdateAssistant();
  await testReplaceTurnPair();
  await testRenameAndActive();
  await testDeleteIsolation();
  await testDeleteAllOnlyTouchesOwnDatabase();
  await testPairAwareTrim();
  await testConversationLimit();
  await testUnavailableFallbacks();
  await testVersionChangeReopens();
  await testNoSensitiveDataStored();
  await testPromptCrud();
  await testPromptValidation();
  await testPromptLimit();
  await testPromptMigrationPreservesConversations();
  await testMemoryPrompts();
  await testPromptBackup();
  await testPromptBackupGuardrails();
  await testHistoryBackup();
  await testMemoryBackup();

  console.log('\n' + checks + ' checks, ' + failures + ' failure(s)');
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error('test harness crashed:', error);
  process.exitCode = 1;
});
