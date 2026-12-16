// Phase A offline verification harness.
// Runs the real worker.js against an in-memory SQLite database through a small
// D1-compatible shim. No network, no wrangler, no Cloudflare account needed.
//
// Run:
//   ELECTRON_RUN_AS_NODE=1 "C:/Users/minoodar/AppData/Local/Programs/Qoder/Qoder.exe" worker/letters/test/phase-a.test.mjs

import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const currentSchemaSql = await readFile(join(root, 'schema.sql'), 'utf8');
// Exercise every migration from the pre-vote-baseline schema. The current
// schema contains these columns for new installations, while this harness
// deliberately models an upgrade from the previous deployed schema.
const schemaSql = currentSchemaSql
  .replace(/\r?\n\s*secret_ink\s+INTEGER NOT NULL DEFAULT 0,[^\r\n]*\r?\n\s*base_expires_at INTEGER DEFAULT NULL,[^\r\n]*\r?\n\s*base_votes_net INTEGER NOT NULL DEFAULT 0[^\r\n]*/, '')
  .replace(/(\bexpires_at\s+INTEGER NOT NULL),([ \t]*-- Unix timestamp in seconds)/, '$1$2');
const workerSource = (await readFile(join(root, 'worker.js'), 'utf8'))
  .replace('function createdAtEpochSeconds(value){', 'export function createdAtEpochSeconds(value){');
const wranglerToml = await readFile(join(root, 'wrangler.toml'), 'utf8');
const wranglerLocalToml = await readFile(join(root, 'wrangler.local.toml'), 'utf8');
const wranglerStagingToml = await readFile(join(root, 'wrangler.phase4-staging.toml'), 'utf8');
const migrationNames = (await readdir(join(root, 'migrations')))
  .filter(name => name.endsWith('.sql'))
  .sort();
const migrations = await Promise.all(migrationNames.map(async name => ({
  name,
  sql: await readFile(join(root, 'migrations', name), 'utf8')
})));
const migrationSql = await readFile(join(root, 'migrations', '2026-10-30-daily-limit-admin.sql'), 'utf8');
const visitorMigrationSql = await readFile(join(root, 'migrations', '2026-10-31-visitor-counter.sql'), 'utf8');
const voteMigrationSql = await readFile(join(root, 'migrations', '2026-10-31-letter-votes.sql'), 'utf8');
const voteRetractMigrationSql = await readFile(join(root, 'migrations', '2026-11-01-vote-retract.sql'), 'utf8');
const domainMigrationSql = await readFile(join(root, 'migrations', '2026-11-12-music-domains.sql'), 'utf8');

const workerUrl = 'data:text/javascript;base64,' + Buffer.from(workerSource, 'utf8').toString('base64');
const worker = await import(workerUrl);

const PROD = 'https://minoodar.github.io';
const TEST_SALT = 'phase-a-test-salt-not-a-secret';
const TTL = { '24h': 86400, '7d': 604800, '30d': 2592000, '90d': 7776000 };
const DAY_SEC = 86400;
const DAILY_LIMIT = 3;
const TEST_ADMIN_SECRET = 'phase-a-admin-secret-not-a-real-secret';

class D1Statement {
  constructor(d1, sql, params = []) {
    this.d1 = d1;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new D1Statement(this.d1, this.sql, params);
  }

  async first() {
    const row = this.d1.raw.prepare(this.sql).get(...this.params);
    return row === undefined ? null : row;
  }

  async all() {
    return {
      results: this.d1.raw.prepare(this.sql).all(...this.params),
      success: true,
      meta: { changes: 0 }
    };
  }

  async run() {
    return this.d1.runStatement(this.sql, this.params);
  }
}

class D1 {
  constructor(raw) {
    this.raw = raw;
    this.writes = 0;
  }

  prepare(sql) {
    return new D1Statement(this, sql);
  }

  runStatement(sql, params) {
    this.writes += 1;
    const result = this.raw.prepare(sql).run(...params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid)
      }
    };
  }

  async batch(statements) {
    this.raw.exec('BEGIN');
    try {
      const out = [];
      for (const statement of statements) {
        if (/^\s*SELECT\b/i.test(statement.sql)) {
          out.push({
            results: this.raw.prepare(statement.sql).all(...statement.params),
            success: true,
            meta: { changes: 0 }
          });
        } else {
          out.push(this.runStatement(statement.sql, statement.params));
        }
      }
      this.raw.exec('COMMIT');
      return out;
    } catch (error) {
      try { this.raw.exec('ROLLBACK'); } catch (e) {}
      throw error;
    }
  }
}

function createEnv(overrides = {}) {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const migration of migrations) raw.exec(migration.sql);
  return Object.assign({
    DB: new D1(raw),
    LETTER_SALT: TEST_SALT,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    INTELLIGENCE_ADMIN_SECRET: 'letters-to-intelligence-test-secret-at-least-32-chars',
    INTELLIGENCE: intelligenceBinding(),
    ENVIRONMENT: 'local-dev',
    __raw: raw
  }, overrides);
}

/* Service-binding shim. The admin proxy must reach Intelligence through
   env.INTELLIGENCE.fetch, never through a global fetch to a same-zone hostname. */
const intelligenceCalls = [];
function intelligenceBinding(handler) {
  return {
    async fetch(url, init = {}) {
      intelligenceCalls.push({ url: String(url), init });
      if (handler) return handler(String(url), init);
      return new Response(JSON.stringify({ ok: true, enabled: true, revision: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  };
}

function lastIntelligenceCall() {
  return intelligenceCalls[intelligenceCalls.length - 1] || null;
}

let ipCounter = 0;
function nextIp() {
  ipCounter += 1;
  return '198.51.100.' + ((ipCounter % 200) + 10);
}

function makeRequest(path, opts = {}) {
  const {
    method = 'GET',
    body,
    origin = PROD,
    ip = '203.0.113.10',
    headers = {}
  } = opts;
  const h = Object.assign({ 'CF-Connecting-IP': ip }, headers);
  if (origin !== null) h.Origin = origin;
  if (body !== undefined && !Object.prototype.hasOwnProperty.call(h, 'Content-Type')) {
    h['Content-Type'] = 'application/json';
  }
  return new Request('https://letters.local' + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  });
}

async function call(env, path, opts) {
  const response = await worker.default.fetch(makeRequest(path, opts), env);
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  return { status: response.status, headers: response.headers, data, text };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write('PASS  ' + name + '\n');
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    process.stdout.write('FAIL  ' + name + ' :: ' + error.message + '\n');
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function equal(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(message + ' (got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')');
  }
}

await test('created_at parser accepts supported seconds and ISO forms and rejects unsafe values', async () => {
  const parse=worker.createdAtEpochSeconds;
  equal(parse('1794130972.0'),1794130972,'zero-decimal numeric string is accepted');
  equal(parse('1794130972'),1794130972,'integer numeric string is accepted');
  equal(parse(1794130972),1794130972,'numeric Unix seconds are accepted');
  equal(parse('2023-11-14T22:13:20.987Z'),1700000000,'ISO timestamp support remains intact');
  for(const value of ['1794130972.5','','   ','not-a-timestamp','NaN','Infinity','9007199254740992',Number.MAX_SAFE_INTEGER+1,NaN,Infinity]){
    equal(parse(value),null,'invalid or unsafe timestamp is rejected: '+String(value));
  }
});

function validBody(overrides = {}) {
  return Object.assign({
    text: 'hello galaxy',
    expiry: '7d',
    request_id: randomUUID(),
    lang: 'en'
  }, overrides);
}

function tableRows(env, table) {
  return env.__raw.prepare('SELECT * FROM ' + table).all();
}

function currentHour() {
  return Math.floor(Date.now() / 1000 / 3600);
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

function visitorHit(env, opts = {}) {
  const { ip = '203.0.113.10', ua = BROWSER_UA, returning = false, body } = opts;
  const headers = ua === null ? {} : { 'User-Agent': ua };
  return call(env, '/visitors/hit', {
    method: 'POST',
    ip,
    headers,
    body: body === undefined ? { returning } : body
  });
}

function insertLetter(env, id, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const row = Object.assign({
    id,
    body: 'vote target',
    lang: null,
    created_at: now,
    expires_at: now + 7 * DAY_SEC
  }, overrides);
  env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at, base_expires_at, base_votes_net) ' +
    'VALUES (?, ?, ?, ?, ?, ?, 0)'
  ).run(row.id, row.body, row.lang, row.created_at, row.expires_at, row.expires_at);
  return row;
}

function voteRequest(env, id, type, opts = {}) {
  return call(env, '/letters/' + id + '/vote', Object.assign({
    method: 'POST',
    body: { type },
    ip: nextIp()
  }, opts));
}

function setVoteRequest(env, id, type, opts = {}) {
  return call(env, '/letters/' + id + '/vote', Object.assign({
    method: 'PUT',
    body: { type },
    ip: nextIp()
  }, opts));
}

function retractVoteRequest(env, id, opts = {}) {
  return call(env, '/letters/' + id + '/vote', Object.assign({
    method: 'DELETE',
    ip: nextIp()
  }, opts));
}

// ---------------------------------------------------------------------------
// Static and schema checks
// ---------------------------------------------------------------------------

await test('schema plus migrations create the isolated tables and the visitor tables', async () => {
  const env = createEnv();
  const names = env.__raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name);
  for (const table of ['letters', 'letter_senders', 'letter_submissions', 'letter_limits', 'tracks']) {
    assert(names.includes(table), 'missing table ' + table);
  }
  for (const counterTable of ['visitors', 'daily', 'rate']) {
    assert(names.includes(counterTable), 'visitor migration did not create ' + counterTable);
  }
  for (const voteTable of ['letter_votes', 'letter_vote_rate']) {
    assert(names.includes(voteTable), 'vote migration did not create ' + voteTable);
  }
  assert(names.includes('letter_vote_rate_v2'), 'vote baseline migration did not create the Worker rate table');
});

await test('the vote migration applies to an existing schema and is idempotent', async () => {
  const env = createEnv();
  env.__raw.exec(voteMigrationSql);
  env.__raw.exec(voteMigrationSql);
  const voteCols = env.__raw.prepare('PRAGMA table_info(letter_votes)').all().map(c => c.name);
  for (const col of ['letter_id', 'voter_hash', 'vote_type', 'created_at']) {
    assert(voteCols.includes(col), 'missing letter_votes column ' + col);
  }
  const rateCols = env.__raw.prepare('PRAGMA table_info(letter_vote_rate)').all().map(c => c.name);
  for (const col of ['voter_hash', 'bucket', 'count']) {
    assert(rateCols.includes(col), 'missing letter_vote_rate column ' + col);
  }
});

await test('the visitor migration applies to an existing schema and is idempotent', async () => {
  const env = createEnv();
  env.__raw.exec('DROP TABLE visitors');
  env.__raw.exec('DROP TABLE daily');
  env.__raw.exec('DROP TABLE rate');
  env.__raw.exec(visitorMigrationSql);
  env.__raw.exec(visitorMigrationSql);
  const names = env.__raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  for (const table of ['visitors', 'daily', 'rate']) {
    assert(names.includes(table), 'migration did not create ' + table);
  }
  const cols = env.__raw.prepare('PRAGMA table_info(visitors)').all().map(c => c.name);
  for (const col of ['ip_hash', 'hits', 'sessions', 'first_seen', 'last_seen']) {
    assert(cols.includes(col), 'missing column ' + col);
  }
});

await test('the daily-limit migration applies to an existing schema and is idempotent', async () => {
  const env = createEnv();
  env.__raw.exec('DROP TABLE letter_submissions');
  env.__raw.exec(migrationSql);
  env.__raw.exec(migrationSql);
  const names = env.__raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert(names.includes('letter_submissions'), 'migration did not create letter_submissions');
  const cols = env.__raw.prepare('PRAGMA table_info(letter_submissions)').all().map(c => c.name);
  for (const col of ['request_id', 'sender_hash', 'letter_id', 'created_at']) {
    assert(cols.includes(col), 'missing column ' + col);
  }
});

await test('wrangler.toml targets the letters Worker and its D1 binding', async () => {  assert(wranglerToml.includes('name = "void-galaxy-letters"'), 'worker name missing');
  assert(wranglerToml.includes('main = "worker.js"'), 'entrypoint must be worker.js');
  assert(/compatibility_date = "\d{4}-\d{2}-\d{2}"/.test(wranglerToml), 'compatibility_date missing');
  assert(wranglerToml.includes('binding = "DB"'), 'D1 binding DB missing');
  assert(wranglerToml.includes('database_name = "void-galaxy-letters-db"'), 'D1 database_name missing');
  assert(wranglerToml.includes('559070d9-afb4-471e-8839-78866e9437a1'), 'D1 database_id missing');
});

await test('every wrangler config routes the admin proxy through an INTELLIGENCE service binding', async () => {
  const configs = {
    'wrangler.toml': wranglerToml,
    'wrangler.local.toml': wranglerLocalToml,
    'wrangler.phase4-staging.toml': wranglerStagingToml
  };
  for (const [name, source] of Object.entries(configs)) {
    const services = /\[\[services\]\]([^\[]*)/.exec(source);
    assert(services, 'no [[services]] block in ' + name);
    assert(/binding\s*=\s*"INTELLIGENCE"/.test(services[1]), 'INTELLIGENCE binding missing in ' + name);
    assert(/service\s*=\s*"void-intelligence"/.test(services[1]), 'binding must target the void-intelligence worker in ' + name);
    assert(!/global_fetch_strictly_public/.test(source), name + ' must not fall back to public same-zone fetch');
  }
});

await test('worker source has no logging and only the bound Intelligence admin proxy fetch', async () => {
  const consoleCalls = [...workerSource.matchAll(/\bconsole\s*\.\s*(\w+)\s*\(/g)];
  assert(consoleCalls.length === 2 && consoleCalls.every(call => call[1] === 'error'), 'unexpected console usage found');
  const outbound = [...workerSource.matchAll(/\bfetch\s*\(\s*(['"`])([^'"`]+)\1/g)].map(match => match[2]);
  assert(outbound.length === 1 && outbound[0] === 'https://void-intelligence.minoodar.workers.dev', 'unexpected outbound fetch target: ' + outbound.join(','));
  const globalFetch = [...workerSource.matchAll(/(?:^|[^.\w$])fetch\s*\(\s*['"`]/g)];
  assert(globalFetch.length === 0, 'a global fetch() with a literal URL remains; use the INTELLIGENCE binding');
  const boundFetch = [...workerSource.matchAll(/\bupstream\.fetch\s*\(/g)];
  assert(boundFetch.length === 1, 'admin proxy must issue exactly one binding fetch');
  assert(!/\bXMLHttpRequest\b|\bsendBeacon\b/.test(workerSource), 'outbound request API found');
});

// ---------------------------------------------------------------------------
// validatePayload unit checks
// ---------------------------------------------------------------------------

await test('valid payload normalizes request_id and keeps TTL', async () => {
  const id = randomUUID();
  const result = worker.validatePayload(validBody({ request_id: id.toUpperCase() }));
  assert(result.ok, JSON.stringify(result));
  equal(result.data.ttl, TTL['7d'], 'ttl');
  equal(result.data.requestId, id.toLowerCase(), 'request id normalized');
  equal(result.data.text, 'hello galaxy', 'text');
});

await test('500 emoji are counted as 500 code points, not 1000 UTF-16 units', async () => {
  const emoji = '😀'.repeat(500);
  equal(emoji.length, 1000, 'precondition: UTF-16 length is 1000');
  const result = worker.validatePayload(validBody({ text: emoji }));
  assert(result.ok, JSON.stringify(result));
  equal(Array.from(result.data.text).length, 500, 'code point count');
});

await test('501 emoji are rejected', async () => {
  const result = worker.validatePayload(validBody({ text: '😀'.repeat(501) }));
  assert(!result.ok, 'expected rejection');
});

await test('Persian ZWNJ is preserved unchanged and counted as a code point', async () => {
  const text = 'می\u200Cخواهم';
  const result = worker.validatePayload(validBody({ text }));
  assert(result.ok, JSON.stringify(result));
  equal(result.data.text, text, 'ZWNJ preserved');
  assert(result.data.text.includes('\u200C'), 'ZWNJ present in stored text');
  equal(Array.from(result.data.text).length, 8, 'ZWNJ counts toward the limit');
});

await test('ZWJ emoji sequences are preserved unchanged', async () => {
  const text = '👨\u200D👩\u200D👧';
  const result = worker.validatePayload(validBody({ text }));
  assert(result.ok, JSON.stringify(result));
  equal(result.data.text, text, 'ZWJ sequence preserved');
  equal(Array.from(result.data.text).length, 5, 'family emoji is 5 code points');
});

await test('non-orthographic zero-width characters are still removed from storage', async () => {
  const result = worker.validatePayload(validBody({ text: 'ab\u200Bcd' }));
  assert(result.ok, JSON.stringify(result));
  equal(result.data.text, 'abcd', 'U+200B removed from stored body');
});

await test('hidden links split by ZWNJ are still rejected', async () => {
  const result = worker.validatePayload(validBody({ text: 'exa\u200Cmple.com' }));
  assert(!result.ok, 'ZWNJ-obfuscated domain must be rejected');
});

await test('control characters are rejected', async () => {
  const result = worker.validatePayload(validBody({ text: 'abc\u0000def' }));
  assert(!result.ok, 'control chars must be rejected');
});

await test('bidi overrides are rejected', async () => {
  const result = worker.validatePayload(validBody({ text: 'abc\u202Edef' }));
  assert(!result.ok, 'bidi override must be rejected');
});

await test('unpaired surrogates are rejected', async () => {
  const result = worker.validatePayload(validBody({ text: 'ab\uD800cd' }));
  assert(!result.ok, 'lone surrogate must be rejected');
});

await test('links and domains are rejected', async () => {
  const bad = [
    'see http://example.com now',
    'see https://example.com now',
    'ftp://example.com/file',
    '//example.com/path',
    'www.example.com is here',
    'mail me at example.com',
    'server 185.203.1.4 is up',
    'exa\u200Bmple.com hidden',
    'ｅｘａｍｐｌｅ.ｃｏｍ fullwidth'
  ];
  for (const text of bad) {
    const result = worker.validatePayload(validBody({ text }));
    assert(!result.ok, 'expected rejection for: ' + JSON.stringify(text));
  }
});

await test('plain prose is accepted and text shorter than 3 code points is rejected', async () => {
  assert(worker.validatePayload(validBody({ text: 'hello world' })).ok, 'prose rejected');
  assert(!worker.validatePayload(validBody({ text: 'ab' })).ok, 'short text accepted');
  assert(!worker.validatePayload(validBody({ text: '   ' })).ok, 'blank text accepted');
});

await test('request_id must be UUIDv4 and expiry must be whitelisted', async () => {
  assert(!worker.validatePayload(validBody({ request_id: 'not-a-uuid' })).ok, 'bad uuid accepted');
  assert(!worker.validatePayload(validBody({ expiry: '1y' })).ok, 'bad ttl accepted');
  assert(!worker.validatePayload(validBody({ expiry: 'constructor' })).ok, 'prototype key accepted');
  assert(!worker.validatePayload(validBody({ expiry: 'toString' })).ok, 'prototype key accepted');
  for (const expiry of Object.keys(TTL)) {
    const result = worker.validatePayload(validBody({ expiry }));
    assert(result.ok, 'ttl rejected: ' + expiry);
    equal(result.data.ttl, TTL[expiry], 'ttl value ' + expiry);
  }
});

await test('lang is normalized or dropped', async () => {
  const fa = worker.validatePayload(validBody({ lang: 'fa-IR' }));
  equal(fa.data.lang, 'fa-ir', 'lang normalized');
  const bad = worker.validatePayload(validBody({ lang: 'not a lang!' }));
  assert(bad.ok, 'invalid lang should not reject the letter');
  equal(bad.data.lang, null, 'invalid lang dropped');
});

await test('non-string and non-object payloads are rejected', async () => {
  assert(!worker.validatePayload(null).ok, 'null accepted');
  assert(!worker.validatePayload([]).ok, 'array accepted');
  assert(!worker.validatePayload(validBody({ text: 42 })).ok, 'number text accepted');
});

// ---------------------------------------------------------------------------
// HTTP integration checks
// ---------------------------------------------------------------------------

await test('POST /letters creates one letter and one submission', async () => {
  const env = createEnv();
  const ip = nextIp();
  const body = validBody({ text: 'a calm letter about stars', expiry: '24h', lang: 'en' });
  const response = await call(env, '/letters', { method: 'POST', ip, body });

  equal(response.status, 201, 'status');
  assert(/^[0-9a-f]{32}$/.test(response.data.id), 'id is 128-bit hex');
  equal(response.data.expires_at - response.data.created_at, TTL['24h'], 'TTL applied');
  equal(response.data.ok, true, 'ok flag');

  const letters = tableRows(env, 'letters');
  equal(letters.length, 1, 'one letter');
  equal(letters[0].body, 'a calm letter about stars', 'body stored');
  equal(letters[0].lang, 'en', 'lang stored');

  const submissions = tableRows(env, 'letter_submissions');
  equal(submissions.length, 1, 'one submission');
  equal(submissions[0].letter_id, response.data.id, 'submission points at the letter');
  equal(submissions[0].created_at, response.data.created_at, 'created_at recorded');
  assert(/^[0-9a-f]{64}$/.test(submissions[0].sender_hash), 'sender hash is 64 hex');
  equal(tableRows(env, 'letter_senders').length, 0, 'legacy claim ledger untouched');

  const limits = tableRows(env, 'letter_limits');
  equal(limits.length, 1, 'only the global counter row exists');
  equal(limits[0].scope, 'global', 'global scope');
  equal(limits[0].count, 1, 'global counter');
});

await test('identical request_id is idempotent and does not consume quota twice', async () => {
  const env = createEnv();
  const ip = nextIp();
  const body = validBody();
  const first = await call(env, '/letters', { method: 'POST', ip, body });
  equal(first.status, 201, 'first status');

  const retry = await call(env, '/letters', { method: 'POST', ip, body });
  equal(retry.status, 200, 'retry status');
  equal(retry.data.recovered, true, 'recovered flag');
  equal(retry.data.id, first.data.id, 'same id');
  equal(tableRows(env, 'letters').length, 1, 'no duplicate letter');

  const limits = tableRows(env, 'letter_limits');
  equal(limits.find(r => r.scope === 'global').count, 1, 'global count unchanged');
});

await test('uppercase request_id retry resolves to the same letter', async () => {
  const env = createEnv();
  const ip = nextIp();
  const id = randomUUID();
  const first = await call(env, '/letters', { method: 'POST', ip, body: validBody({ request_id: id }) });
  equal(first.status, 201, 'first status');
  const retry = await call(env, '/letters', { method: 'POST', ip, body: validBody({ request_id: id.toUpperCase() }) });
  equal(retry.status, 200, 'retry status');
  equal(retry.data.id, first.data.id, 'same id');
});

await test('three letters per sender in 24h are accepted and the fourth is limited', async () => {
  const env = createEnv();
  const ip = nextIp();
  const ids = [];
  for (let i = 0; i < DAILY_LIMIT; i++) {
    const res = await call(env, '/letters', { method: 'POST', ip, body: validBody() });
    equal(res.status, 201, 'accepted #' + (i + 1));
    ids.push(res.data.id);
  }
  equal(new Set(ids).size, DAILY_LIMIT, 'every letter has its own id');

  const fourth = await call(env, '/letters', { method: 'POST', ip, body: validBody() });
  equal(fourth.status, 429, 'fourth status');
  equal(fourth.data.error, 'rate_limited', 'error');
  assert(Number(fourth.data.retry_after) > 86000 && Number(fourth.data.retry_after) <= DAY_SEC,
    'retry_after is the remaining 24h window');
  equal(tableRows(env, 'letters').length, DAILY_LIMIT, 'no fourth letter');
  equal(tableRows(env, 'letter_submissions').length, DAILY_LIMIT, 'no fourth submission');
});

await test('the daily window slides: quota returns after 24 hours', async () => {
  const env = createEnv();
  const ip = nextIp();
  for (let i = 0; i < DAILY_LIMIT; i++) {
    equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 201, 'accepted #' + (i + 1));
  }
  equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 429, 'next limited');

  const now = Math.floor(Date.now() / 1000);
  env.__raw.prepare('UPDATE letter_submissions SET created_at = ?').run(now - DAY_SEC - 1);
  const after = await call(env, '/letters', { method: 'POST', ip, body: validBody() });
  equal(after.status, 201, 'quota returns after the window passes');
  equal(tableRows(env, 'letters').length, DAILY_LIMIT + 1, 'four letters stored');
});

await test('concurrent submissions cannot exceed the daily limit', async () => {
  const env = createEnv();
  const ip = nextIp();
  const results = await Promise.all(Array.from({ length: 5 }, () =>
    call(env, '/letters', { method: 'POST', ip, body: validBody() })
  ));
  const accepted = results.filter(r => r.status === 201).length;
  const limited = results.filter(r => r.status === 429).length;
  equal(accepted, DAILY_LIMIT, 'exactly the limit accepted');
  equal(limited, 5 - DAILY_LIMIT, 'the rest limited');
  equal(tableRows(env, 'letters').length, DAILY_LIMIT, 'no over-issuance');
  equal(tableRows(env, 'letter_submissions').length, DAILY_LIMIT, 'no extra submission row');
});

await test('GET /letters/quota reports a fresh sender the full allowance without writing', async () => {
  const env = createEnv();
  const ip = nextIp();
  const writesBefore = env.DB.writes;
  const res = await call(env, '/letters/quota', { ip });
  equal(res.status, 200, 'status');
  equal(res.data.ok, true, 'ok');
  equal(res.data.limit, DAILY_LIMIT, 'limit');
  equal(res.data.used, 0, 'used');
  equal(res.data.remaining, DAILY_LIMIT, 'remaining');
  equal(res.data.window_seconds, DAY_SEC, 'window');
  equal(res.data.retry_after, 0, 'no retry at full quota');
  assert(Math.abs(res.data.server_now - Math.floor(Date.now() / 1000)) < 30, 'server_now is current');
  equal(env.DB.writes, writesBefore, 'quota read performs no writes');
  equal(res.headers.get('cache-control'), 'no-store', 'never cached');
  equal(res.headers.get('access-control-allow-origin'), PROD, 'ACAO');
  const dump = JSON.stringify(res.data);
  assert(!dump.includes(ip), 'raw IP never exposed');
  const hash = await worker.getSenderHash(makeRequest('/letters', { ip }), TEST_SALT);
  assert(!dump.includes(hash), 'sender hash never exposed');
});

await test('GET /letters/quota mirrors accepted letters and the exhausted window', async () => {
  const env = createEnv();
  const ip = nextIp();
  equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 201, 'first');

  const one = await call(env, '/letters/quota', { ip });
  equal(one.data.used, 1, 'used after one');
  equal(one.data.remaining, DAILY_LIMIT - 1, 'remaining after one');
  equal(one.data.retry_after, 0, 'still accepts');

  for (let i = 1; i < DAILY_LIMIT; i++) {
    equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 201, 'accepted #' + (i + 1));
  }

  const spent = await call(env, '/letters/quota', { ip });
  equal(spent.data.used, DAILY_LIMIT, 'used at limit');
  equal(spent.data.remaining, 0, 'remaining at limit');
  assert(Number(spent.data.retry_after) > 86000 && Number(spent.data.retry_after) <= DAY_SEC,
    'retry_after is the remaining window');

  const other = await call(env, '/letters/quota', { ip: nextIp() });
  equal(other.data.remaining, DAILY_LIMIT, 'another sender is unaffected');
});

await test('GET /letters/quota follows the sliding window and is never treated as a letter id', async () => {
  const env = createEnv();
  const ip = nextIp();
  for (let i = 0; i < DAILY_LIMIT; i++) {
    equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 201, 'accepted #' + (i + 1));
  }
  const now = Math.floor(Date.now() / 1000);
  env.__raw.prepare('UPDATE letter_submissions SET created_at = ?').run(now - DAY_SEC - 1);
  const reset = await call(env, '/letters/quota', { ip });
  equal(reset.data.remaining, DAILY_LIMIT, 'window slid back to full');

  equal((await call(env, '/letters/quota', { method: 'POST', ip, body: { text: 'x' } })).status, 404,
    'POST quota is not a create route');
});

await test('GET /letters/quota fails closed without a database or salt', async () => {
  const noDb = createEnv();
  delete noDb.DB;
  equal((await call(noDb, '/letters/quota', { ip: nextIp() })).status, 503, 'missing DB');

  const noSalt = createEnv({ ENVIRONMENT: 'production' });
  delete noSalt.LETTER_SALT;
  equal((await call(noSalt, '/letters/quota', { ip: nextIp() })).status, 503, 'missing salt in production');
});

await test('a retry of an accepted request_id is recovered even at the daily cap', async () => {
  const env = createEnv();
  const ip = nextIp();
  const firstBody = validBody();
  const first = await call(env, '/letters', { method: 'POST', ip, body: firstBody });
  equal(first.status, 201, 'first');
  equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 201, 'second');

  const retry = await call(env, '/letters', { method: 'POST', ip, body: firstBody });
  equal(retry.status, 200, 'retry status');
  equal(retry.data.recovered, true, 'recovered');
  equal(retry.data.id, first.data.id, 'same letter');
  equal(tableRows(env, 'letters').length, 2, 'no extra letter');
});

await test('expired letters are never returned and idempotent retry returns 410', async () => {
  const env = createEnv();
  const ip = nextIp();
  const body = validBody();
  const created = await call(env, '/letters', { method: 'POST', ip, body });
  equal(created.status, 201, 'created');
  env.__raw.prepare('UPDATE letters SET expires_at = created_at - 1').run();

  const list = await call(env, '/letters', { ip });
  equal(list.status, 200, 'list status');
  equal(list.data.letters.length, 0, 'expired letter hidden');
  const count = await call(env, '/letters/count', { ip });
  equal(count.data.active, 0, 'count excludes expired');
  const retry = await call(env, '/letters', { method: 'POST', ip, body });
  equal(retry.status, 410, 'retry after expiry');
  equal(retry.data.error, 'expired', 'expired error');
});

await test('idempotent retry returns 410 when the referenced letter was pruned', async () => {
  const env = createEnv();
  const ip = nextIp();
  const body = validBody();
  const created = await call(env, '/letters', { method: 'POST', ip, body });
  equal(created.status, 201, 'created');
  env.__raw.prepare('DELETE FROM letters WHERE id = ?').run(created.data.id);

  const retry = await call(env, '/letters', { method: 'POST', ip, body });
  equal(retry.status, 410, 'retry after prune');
  equal(retry.data.error, 'expired', 'expired error after prune');
});

await test('GET /letters paginates newest first with a seq cursor', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const insert = env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  );
  for (let i = 1; i <= 3; i++) insert.run('id' + i, 'body ' + i, null, now, now + 3600);

  const page1 = await call(env, '/letters?limit=2', { ip: nextIp() });
  equal(page1.status, 200, 'page 1 status');
  equal(page1.data.letters.length, 2, 'page 1 length');
  equal(page1.data.letters[0].body, 'body 3', 'newest first');
  equal(typeof page1.data.next_before, 'number', 'cursor present');

  const page2 = await call(env, '/letters?limit=2&before=' + page1.data.next_before, { ip: nextIp() });
  equal(page2.status, 200, 'page 2 status');
  equal(page2.data.letters.length, 1, 'page 2 length');
  equal(page2.data.letters[0].body, 'body 1', 'oldest remains');
  equal(page2.data.next_before, null, 'no further cursor');

  const invalid = await call(env, '/letters?before=abc', { ip: nextIp() });
  equal(invalid.status, 400, 'invalid cursor rejected');
});

await test('secret_ink round-trips through creation, feed, recovery and the public route', async () => {
  const env = createEnv();
  const ip = nextIp();
  const body = validBody({ text: 'hidden words', secret_ink: true });
  const created = await call(env, '/letters', { method: 'POST', ip, body });
  equal(created.status, 201, 'secret letter created');
  equal(created.data.secret_ink, true, 'creation echoes the flag');

  const plain = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody({ text: 'plain words' }) });
  equal(plain.status, 201, 'plain letter created');
  equal(plain.data.secret_ink, false, 'missing flag is false');

  const feed = await call(env, '/letters?limit=10', { ip: nextIp() });
  const find = (id) => feed.data.letters.find((letter) => letter.id === id);
  equal(find(created.data.id).secret_ink, true, 'feed keeps the flag');
  equal(find(created.data.id).body, 'hidden words', 'feed body is not masked');
  equal(find(plain.data.id).secret_ink, false, 'feed plain letter stays false');

  const one = await call(env, '/letters/' + created.data.id, { ip: nextIp() });
  equal(one.status, 200, 'public route status');
  equal(one.data.secret_ink, true, 'public route keeps the flag');
  equal(one.data.text, 'hidden words', 'public text is not masked');

  const recovered = await call(env, '/letters', { method: 'POST', ip, body });
  equal(recovered.status, 200, 'retry is recovered');
  equal(recovered.data.recovered, true, 'recovered flag');
  equal(recovered.data.secret_ink, true, 'recovered letter keeps the flag');
});

await test('letters created before the secret_ink column report false', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const oldId = 'a'.repeat(32);
  env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).run(oldId, 'from another time', null, now, now + 3600);

  const feed = await call(env, '/letters?limit=10', { ip: nextIp() });
  equal(feed.data.letters[0].secret_ink, false, 'old row defaults to false in the feed');

  const one = await call(env, '/letters/' + oldId, { ip: nextIp() });
  equal(one.status, 200, 'public route finds the old row');
  equal(one.data.secret_ink, false, 'old row defaults to false on the public route');
  equal(one.data.text, 'from another time', 'old body is untouched');
});

await test('POST prunes expired letters opportunistically', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).run('expired-id', 'old letter', null, now - 1000, now - 500);

  const response = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody() });
  equal(response.status, 201, 'post status');
  const rows = env.__raw.prepare('SELECT id FROM letters').all();
  assert(!rows.some(r => r.id === 'expired-id'), 'expired row was not pruned');
});

await test('GET /letters and GET /letters/count perform no DB writes', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const insert = env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  );
  insert.run('expired-id', 'old letter', null, now - 1000, now - 500);
  insert.run('active-id', 'active letter', null, now - 10, now + 500);

  env.DB.writes = 0;
  const list = await call(env, '/letters', { ip: nextIp() });
  equal(list.status, 200, 'list status');
  equal(env.DB.writes, 0, 'GET /letters wrote to the database');

  const count = await call(env, '/letters/count', { ip: nextIp() });
  equal(count.status, 200, 'count status');
  equal(env.DB.writes, 0, 'GET /letters/count wrote to the database');

  const expired = env.__raw.prepare('SELECT 1 AS present FROM letters WHERE id = ?').get('expired-id');
  assert(expired && expired.present === 1, 'GET pruned or modified the expired row');
  const rows = env.__raw.prepare('SELECT COUNT(*) AS n FROM letters').get();
  equal(rows.n, 2, 'GET changed the row count');
});

await test('GET /letters/:id returns an active letter read-only', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = 'a'.repeat(32);
  env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, 'single letter body', 'fa', now - 10, now + 500);

  env.DB.writes = 0;
  const response = await call(env, '/letters/' + id, { ip: nextIp() });
  equal(response.status, 200, 'status');
  equal(response.data.id, id, 'id');
  equal(response.data.text, 'single letter body', 'text');
  equal(response.data.lang, 'fa', 'lang');
  equal(Number(response.data.created_at), now - 10, 'created_at');
  equal(Number(response.data.expires_at), now + 500, 'expires_at');
  equal(response.data.ok, undefined, 'public letter shape has no ok flag');
  equal(response.headers.get('cache-control'), 'public, max-age=30', 'cache header');
  equal(response.headers.get('access-control-allow-origin'), PROD, 'ACAO');
  equal(env.DB.writes, 0, 'single-letter GET wrote to the database');
});

await test('GET /letters/:id treats expired ids as 404 and never returns the body', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = 'b'.repeat(32);
  env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, 'faded body', null, now - 1000, now - 500);

  env.DB.writes = 0;
  const response = await call(env, '/letters/' + id, { ip: nextIp() });
  equal(response.status, 404, 'expired is not found');
  equal(response.data.error, 'not_found', 'error');
  assert(response.text.indexOf('faded body') === -1, 'expired body leaked');
  equal(env.DB.writes, 0, 'expired GET wrote to the database');
});

await test('GET /letters/:id rejects unknown and malformed ids identically', async () => {
  const env = createEnv();
  const unknown = await call(env, '/letters/' + 'c'.repeat(32), { ip: nextIp() });
  equal(unknown.status, 404, 'unknown id');
  equal(unknown.data.error, 'not_found', 'unknown error');

  env.DB.writes = 0;
  for (const path of ['/letters/active-id', '/letters/' + 'd'.repeat(31), '/letters/' + 'E'.repeat(32), '/letters/', '/letters/%20']) {
    const bad = await call(env, path, { ip: nextIp() });
    equal(bad.status, 404, 'malformed ' + path + ' status');
    equal(bad.data.error, 'not_found', 'malformed ' + path + ' error');
  }
  equal(env.DB.writes, 0, 'malformed ids reached the database');
});

await test('GET /letters/:id fails closed without a database', async () => {
  const env = createEnv();
  delete env.DB;
  const response = await call(env, '/letters/' + 'e'.repeat(32), { ip: nextIp(), origin: null });
  equal(response.status, 503, 'missing DB');
  equal(response.data.error, 'unavailable', 'error');
});

await test('global hourly ceiling returns 429 and stores nothing', async () => {
  const env = createEnv();
  const ip = nextIp();
  env.__raw.prepare(
    'INSERT INTO letter_limits (scope, bucket, count) VALUES (?, ?, ?)'
  ).run('global', currentHour(), 500);

  const response = await call(env, '/letters', { method: 'POST', ip, body: validBody() });
  equal(response.status, 429, 'status');
  equal(response.data.error, 'rate_limited', 'error');
  equal(tableRows(env, 'letters').length, 0, 'no letter');
  equal(tableRows(env, 'letter_submissions').length, 0, 'no submission');
});

await test('the daily limit is per sender: another IP is unaffected', async () => {
  const env = createEnv();
  const ipA = nextIp();
  const ipB = nextIp();
  for (let i = 0; i < DAILY_LIMIT; i++) {
    equal((await call(env, '/letters', { method: 'POST', ip: ipA, body: validBody() })).status, 201, 'A accepted #' + (i + 1));
  }
  equal((await call(env, '/letters', { method: 'POST', ip: ipA, body: validBody() })).status, 429, 'A limited');
  const b = await call(env, '/letters', { method: 'POST', ip: ipB, body: validBody() });
  equal(b.status, 201, 'B unaffected');
  equal(tableRows(env, 'letter_submissions').length, DAILY_LIMIT + 1, 'accepted submissions overall');
});

await test('CORS allows only the production origin and localhost in local-dev', async () => {
  const local = createEnv();
  const preflight = await call(local, '/letters', { method: 'OPTIONS', origin: PROD });
  equal(preflight.status, 204, 'prod preflight');
  equal(preflight.headers.get('access-control-allow-origin'), PROD, 'prod ACAO');

  const evil = await call(local, '/letters', { method: 'OPTIONS', origin: 'https://evil.example' });
  equal(evil.status, 403, 'evil preflight');
  const evilPost = await call(local, '/letters', { method: 'POST', origin: 'https://evil.example', ip: nextIp(), body: validBody() });
  equal(evilPost.status, 403, 'evil post');

  const devPreflight = await call(local, '/letters', { method: 'OPTIONS', origin: 'http://localhost:5173' });
  equal(devPreflight.status, 204, 'localhost preflight in local-dev');

  const prod = createEnv({ ENVIRONMENT: 'production' });
  const prodLocal = await call(prod, '/letters', { method: 'OPTIONS', origin: 'http://localhost:5173' });
  equal(prodLocal.status, 403, 'localhost blocked outside local-dev');
});

await test('requests without Origin still work (non-browser clients)', async () => {
  const env = createEnv();
  const response = await call(env, '/letters/count', { origin: null });
  equal(response.status, 200, 'count status');
  equal(response.data.active, 0, 'active count');
  equal(response.headers.get('cache-control'), 'no-store', 'count cache header');
});

await test('missing database or salt fails closed in production', async () => {
  const noDb = createEnv();
  delete noDb.DB;
  const r1 = await call(noDb, '/letters', { method: 'POST', ip: nextIp(), body: validBody(), origin: null });
  equal(r1.status, 503, 'missing DB');

  const noSalt = createEnv({ ENVIRONMENT: 'production' });
  delete noSalt.LETTER_SALT;
  const r2 = await call(noSalt, '/letters', { method: 'POST', ip: nextIp(), body: validBody() });
  equal(r2.status, 503, 'missing salt in production');

  const devNoSalt = createEnv();
  delete devNoSalt.LETTER_SALT;
  const r3 = await call(devNoSalt, '/letters', { method: 'POST', ip: nextIp(), body: validBody() });
  equal(r3.status, 201, 'local-dev fallback salt');
});

await test('malformed and oversized bodies are rejected', async () => {
  const env = createEnv();
  const invalid = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: '{not json' });
  equal(invalid.status, 400, 'invalid json');

  const oversized = await call(env, '/letters', {
    method: 'POST', ip: nextIp(), body: validBody({ text: 'x'.repeat(5000) })
  });
  equal(oversized.status, 413, 'oversized body');

  const tooLong = await call(env, '/letters', {
    method: 'POST', ip: nextIp(), body: validBody({ text: 'x'.repeat(501) })
  });
  equal(tooLong.status, 400, '501 codepoints');

  const badRequest = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody({ request_id: 'nope' }) });
  equal(badRequest.status, 400, 'bad request id');
});

await test('unknown routes and wrong methods return 404', async () => {
  const env = createEnv();
  equal((await call(env, '/unknown', { origin: null })).status, 404, 'unknown path');
  equal((await call(env, '/letters', { method: 'DELETE', origin: null })).status, 404, 'wrong method');
});

await test('letter text is stored as inert data, not HTML', async () => {
  const env = createEnv();
  const payload = '<script>alert(1)</script> plain text';
  const created = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody({ text: payload }) });
  equal(created.status, 201, 'created');
  const list = await call(env, '/letters', { ip: nextIp() });
  equal(list.data.letters[0].body, payload, 'text unchanged');
  assert(list.headers.get('content-type').startsWith('application/json'), 'JSON response');
  equal(list.headers.get('x-content-type-options'), 'nosniff', 'nosniff header');
});

await test('no raw IP is stored anywhere; only hashes and text', async () => {
  const env = createEnv();
  const ip = '203.0.113.77';
  const created = await call(env, '/letters', { method: 'POST', ip, body: validBody() });
  equal(created.status, 201, 'created');
  const dump = JSON.stringify([
    tableRows(env, 'letters'),
    tableRows(env, 'letter_senders'),
    tableRows(env, 'letter_submissions'),
    tableRows(env, 'letter_limits')
  ]);
  assert(!dump.includes(ip), 'raw IP found in database');
  assert(!dump.includes('203.0.113'), 'IP prefix found in database');
});

// ---------------------------------------------------------------------------
// Admin API checks
// ---------------------------------------------------------------------------

function adminAuth(secret = TEST_ADMIN_SECRET) {
  return { Authorization: 'Bearer ' + secret };
}

await test('admin endpoints reject missing, wrong, and unset secrets', async () => {
  const env = createEnv();
  equal((await call(env, '/admin/letters', { origin: null })).status, 401, 'missing header');
  equal((await call(env, '/admin/letters', { origin: null, headers: adminAuth('wrong-secret-value') })).status, 403, 'wrong secret');

  const noSecret = createEnv({ ADMIN_SECRET: undefined });
  equal((await call(noSecret, '/admin/letters', { origin: null, headers: adminAuth() })).status, 503, 'unset ADMIN_SECRET fails closed');
});

await test('GET /admin/letters lists every letter, including expired ones', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const insert = env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  );
  insert.run('active-1', 'first', 'en', now - 10, now + 500);
  insert.run('active-2', 'second', 'fa', now - 5, now + 500);
  insert.run('expired-1', 'third', null, now - 1000, now - 500);

  const admin = await call(env, '/admin/letters', { origin: null, headers: adminAuth() });
  equal(admin.status, 200, 'status');
  equal(admin.data.ok, true, 'ok');
  equal(admin.data.letters.length, 3, 'expired letter included');
  equal(admin.data.letters[0].id, 'expired-1', 'newest seq first');
  equal(admin.headers.get('cache-control'), 'no-store', 'not cacheable');

  const publicList = await call(env, '/letters', { ip: nextIp() });
  equal(publicList.data.letters.length, 2, 'public feed still hides expired');
});

await test('GET /admin/letters paginates with limit and before', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const insert = env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  );
  for (let i = 1; i <= 3; i++) insert.run('admin-' + i, 'body ' + i, null, now, now + 600);

  const page1 = await call(env, '/admin/letters?limit=2', { origin: null, headers: adminAuth() });
  equal(page1.status, 200, 'page 1');
  equal(page1.data.letters.length, 2, 'page 1 length');
  equal(typeof page1.data.next_before, 'number', 'cursor present');

  const page2 = await call(env, '/admin/letters?limit=2&before=' + page1.data.next_before, {
    origin: null, headers: adminAuth()
  });
  equal(page2.status, 200, 'page 2');
  equal(page2.data.letters.length, 1, 'page 2 length');
  equal(page2.data.next_before, null, 'no further cursor');

  equal((await call(env, '/admin/letters?limit=abc', { origin: null, headers: adminAuth() })).status, 400, 'bad limit');
});

await test('POST /admin/letters/clear resets one IP daily quota without deleting letters', async () => {
  const env = createEnv();
  const ip = nextIp();
  for (let i = 0; i < DAILY_LIMIT; i++) {
    equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 201, 'accepted #' + (i + 1));
  }
  equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 429, 'limited');

  const cleared = await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ip }
  });
  equal(cleared.status, 200, 'clear status');
  equal(cleared.data.letters_deleted, 0, 'letters kept by default');
  equal(cleared.data.submissions_cleared, DAILY_LIMIT, 'quota rows reset');
  equal(tableRows(env, 'letters').length, DAILY_LIMIT, 'letters still stored');
  assert(!JSON.stringify(cleared.data).includes(ip), 'raw IP not returned');

  equal((await call(env, '/letters', { method: 'POST', ip, body: validBody() })).status, 201, 'quota available again');
});

await test('POST /admin/letters/clear with letters:true deletes that IP letters only', async () => {
  const env = createEnv();
  const ipA = nextIp();
  const ipB = nextIp();
  const a = await call(env, '/letters', { method: 'POST', ip: ipA, body: validBody() });
  equal(a.status, 201, 'A letter');
  equal((await call(env, '/letters', { method: 'POST', ip: ipB, body: validBody() })).status, 201, 'B letter');

  const cleared = await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ip: ipA, letters: true }
  });
  equal(cleared.status, 200, 'clear status');
  equal(cleared.data.letters_deleted, 1, 'exactly A letter deleted');
  equal(tableRows(env, 'letters').length, 1, 'B letter survives');
  equal(tableRows(env, 'letter_submissions').length, 1, 'only B submission remains');
});

await test('POST /admin/letters/clear handles legacy 30-day claim rows', async () => {
  const env = createEnv();
  const ip = nextIp();
  const now = Math.floor(Date.now() / 1000);
  const hash = await worker.getSenderHash(makeRequest('/letters', { ip }), TEST_SALT);
  env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).run('legacy-letter', 'legacy body', null, now, now + 600);
  env.__raw.prepare(
    'INSERT INTO letter_senders (sender_hash, letter_id, request_id, claimed_at, next_allowed_at) VALUES (?, ?, ?, ?, ?)'
  ).run(hash, 'legacy-letter', randomUUID(), now, now + 2592000);

  const cleared = await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ip, letters: true }
  });
  equal(cleared.status, 200, 'status');
  equal(cleared.data.letters_deleted, 1, 'legacy letter deleted');
  equal(cleared.data.legacy_claims_cleared, 1, 'legacy claim deleted');
  equal(tableRows(env, 'letter_senders').length, 0, 'legacy ledger empty');
});

await test('POST /admin/letters/clear validates IP and body', async () => {
  const env = createEnv();
  equal((await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ip: 'not an ip!' }
  })).status, 400, 'invalid ip');
  equal((await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: {}
  })).status, 400, 'missing ip');
  equal((await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: ['x']
  })).status, 400, 'array body');
  equal((await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth('nope'), body: { ip: '203.0.113.9' }
  })).status, 403, 'admin auth required');
});

// ---------------------------------------------------------------------------
// Admin session, letter deletion and nuclear reset
// ---------------------------------------------------------------------------

await test('GET /admin/session proves the bearer without touching data', async () => {
  const env = createEnv();
  const ok = await call(env, '/admin/session', { origin: null, headers: adminAuth() });
  equal(ok.status, 200, 'authorized session');
  equal(ok.data.ok, true, 'ok flag');
  equal(ok.data.service, 'void-galaxy-letters', 'service name');
  equal(ok.headers.get('cache-control'), 'no-store', 'not cacheable');

  equal((await call(env, '/admin/session', { origin: null })).status, 401, 'missing bearer');
  equal((await call(env, '/admin/session', { origin: null, headers: adminAuth('wrong-secret-value') })).status, 403, 'wrong bearer');
  const noSecret = createEnv({ ADMIN_SECRET: undefined });
  equal((await call(noSecret, '/admin/session', { origin: null, headers: adminAuth() })).status, 503, 'unset secret fails closed');
});

await test('Intelligence admin proxy requires the existing login and uses only its separate service secret over the binding', async () => {
  const env = createEnv();
  intelligenceCalls.length = 0;
  let globalFetchUsed = false;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { globalFetchUsed = true; return new Response('{}', { status: 200 }); };
  try {
    const denied = await call(env, '/admin/intelligence/status', { origin: null });
    equal(denied.status, 401, 'unauthenticated panel request refused');
    equal(intelligenceCalls.length, 0, 'refused request must not reach Intelligence');
    const result = await call(env, '/admin/intelligence/status', { origin: null, headers: adminAuth() });
    equal(result.status, 200, 'authorized panel request proxied');
    const upstreamAuth = new Headers(lastIntelligenceCall().init.headers).get('authorization');
    equal(lastIntelligenceCall().url, 'https://void-intelligence.minoodar.workers.dev/admin/status', 'fixed upstream target');
    equal(upstreamAuth, 'Bearer ' + env.INTELLIGENCE_ADMIN_SECRET, 'service secret used upstream');
    assert(upstreamAuth !== 'Bearer ' + TEST_ADMIN_SECRET, 'master admin secret was forwarded');
    assert(!globalFetchUsed, 'the admin proxy must not fall back to a global fetch');
  } finally { globalThis.fetch = oldFetch; }
});

await test('Intelligence admin proxy fails closed when the INTELLIGENCE binding is absent', async () => {
  const env = createEnv({ INTELLIGENCE: undefined });
  intelligenceCalls.length = 0;
  const oldFetch = globalThis.fetch;
  let globalFetchUsed = false;
  globalThis.fetch = async () => { globalFetchUsed = true; return new Response('{}', { status: 200 }); };
  try {
    const result = await call(env, '/admin/intelligence/status', { origin: null, headers: adminAuth() });
    equal(result.status, 503, 'missing binding refuses as a server fault');
    equal(intelligenceCalls.length, 0, 'no upstream call attempted');
    assert(!globalFetchUsed, 'a missing binding must not be replaced by a hostname fetch');
  } finally { globalThis.fetch = oldFetch; }
});

await test('Intelligence admin proxy forwards status, refuses non-JSON bodies, and never leaks them', async () => {
  const unauthorized = createEnv({
    INTELLIGENCE: intelligenceBinding(() => new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401, headers: { 'Content-Type': 'application/json' }
    }))
  });
  const denied = await call(unauthorized, '/admin/intelligence/status', { origin: null, headers: adminAuth() });
  equal(denied.status, 401, 'upstream 401 is forwarded as 401');
  equal(denied.data.error, 'unauthorized', 'upstream error name is preserved');

  const edgePage = createEnv({
    INTELLIGENCE: intelligenceBinding(() => new Response('<html><title>Error 1042</title></html>', {
      status: 404, headers: { 'Content-Type': 'text/html' }
    }))
  });
  const refused = await call(edgePage, '/admin/intelligence/usage', { origin: null, headers: adminAuth() });
  equal(refused.status, 502, 'a non-JSON upstream body is unavailable, not passed through');
  equal(refused.data.error, 'unavailable', 'no upstream body reaches the panel');

  const oversized = createEnv({
    INTELLIGENCE: intelligenceBinding(() => new Response(JSON.stringify({ ok: true, pad: 'x'.repeat(9000) }), { status: 200 }))
  });
  equal((await call(oversized, '/admin/intelligence/usage', { origin: null, headers: adminAuth() })).status, 502, 'oversized body refused');

  const throwing = createEnv({ INTELLIGENCE: { fetch: async () => { throw new Error('binding unavailable'); } } });
  equal((await call(throwing, '/admin/intelligence/status', { origin: null, headers: adminAuth() })).status, 503, 'a thrown binding call is a server fault');
});

await test('Intelligence admin proxy carries the enabled mutation over the binding unchanged', async () => {
  const env = createEnv();
  intelligenceCalls.length = 0;
  const result = await call(env, '/admin/intelligence/enabled', {
    method: 'POST', origin: null, headers: adminAuth(), body: { enabled: false, revision: 3 }
  });
  equal(result.status, 200, 'mutation proxied');
  const last = lastIntelligenceCall();
  equal(last.url, 'https://void-intelligence.minoodar.workers.dev/admin/enabled', 'fixed mutation target');
  equal(last.init.method, 'POST', 'method preserved');
  equal(last.init.body, JSON.stringify({ enabled: false, revision: 3 }), 'body forwarded verbatim');
  equal(new Headers(last.init.headers).get('content-type'), 'application/json', 'json content type set');
});

await test('Intelligence admin proxy fails closed when its service secret is not configured', async () => {
  const env = createEnv({ INTELLIGENCE_ADMIN_SECRET: undefined });
  const result = await call(env, '/admin/intelligence/status', { origin: null, headers: adminAuth() });
  equal(result.status, 503, 'missing service secret refused');
  const reused = createEnv({ INTELLIGENCE_ADMIN_SECRET: TEST_ADMIN_SECRET });
  equal((await call(reused, '/admin/intelligence/status', { origin: null, headers: adminAuth() })).status, 503, 'login credential cannot double as service credential');
});

await test('DELETE /admin/letters/:id removes the letter and its submission idempotently', async () => {
  const env = createEnv();
  const first = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody() });
  const second = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody() });
  equal(first.status, 201, 'first letter');
  equal(second.status, 201, 'second letter');

  const removed = await call(env, '/admin/letters/' + first.data.id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(removed.status, 200, 'delete status');
  equal(removed.data.deleted, 1, 'one letter deleted');
  equal(removed.data.submissions_cleared, 1, 'matching submission deleted');
  equal(tableRows(env, 'letters').length, 1, 'other letter survives');
  equal(tableRows(env, 'letter_submissions').length, 1, 'other submission survives');

  const again = await call(env, '/admin/letters/' + first.data.id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(again.status, 200, 'second delete is idempotent');
  equal(again.data.deleted, 0, 'nothing left to delete');

  const malformed = await call(env, '/admin/letters/not-an-id', {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(malformed.status, 404, 'malformed id');
  equal((await call(env, '/admin/letters/' + first.data.id, { method: 'DELETE', origin: null })).status, 401, 'auth required');
});

await test('DELETE /admin/letters/:id also removes an expired letter', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = 'f'.repeat(32);
  env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, 'expired letter', null, now - 1000, now - 500);

  const removed = await call(env, '/admin/letters/' + id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(removed.status, 200, 'status');
  equal(removed.data.deleted, 1, 'expired row deleted');
  equal(tableRows(env, 'letters').length, 0, 'table empty');
});

await test('nuclear reset requires the exact confirmation phrase', async () => {
  const env = createEnv();
  for (let i = 0; i < 3; i++) {
    equal((await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody() })).status, 201, 'seed letter');
  }
  const hash = await worker.getSenderHash(makeRequest('/letters', { ip: nextIp() }), TEST_SALT);
  env.__raw.prepare(
    'INSERT INTO letter_senders (sender_hash, letter_id, request_id, claimed_at, next_allowed_at) VALUES (?, ?, ?, ?, ?)'
  ).run(hash, 'legacy-id', randomUUID(), 1, 2);
  env.__raw.prepare('INSERT INTO letter_limits (scope, bucket, count) VALUES (?, ?, ?)')
    .run('sender:' + hash, currentHour(), 2);

  const missing = await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: { all: true }
  });
  equal(missing.status, 400, 'missing confirmation');
  equal(missing.data.error, 'confirmation_required', 'error');
  equal(tableRows(env, 'letters').length, 3, 'nothing deleted without confirmation');

  const wrong = await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: { all: true, confirm: 'reset galaxy' }
  });
  equal(wrong.status, 400, 'case-sensitive confirmation');
  equal(tableRows(env, 'letters').length, 3, 'nothing deleted with wrong phrase');

  const cleared = await call(env, '/admin/letters/clear', {
    method: 'POST', origin: null, headers: adminAuth(), body: { all: true, confirm: 'RESET GALAXY' }
  });
  equal(cleared.status, 200, 'reset status');
  equal(cleared.data.mode, 'all', 'mode');
  equal(cleared.data.letters_deleted, 3, 'letters deleted');
  equal(cleared.data.submissions_cleared, 3, 'submissions deleted');
  equal(cleared.data.legacy_claims_cleared, 1, 'legacy claims deleted');
  equal(cleared.data.sender_limits_cleared, 1, 'sender limits deleted');
  equal(tableRows(env, 'letters').length, 0, 'letters table empty');
  equal(tableRows(env, 'letter_submissions').length, 0, 'submissions table empty');
  equal(tableRows(env, 'letter_senders').length, 0, 'legacy table empty');
  const limits = tableRows(env, 'letter_limits');
  assert(limits.every(row => row.scope === 'global'), 'global hourly ceiling must survive a reset');
  equal((await call(env, '/letters/count', { ip: nextIp() })).data.active, 0, 'public count is zero');
});

// ---------------------------------------------------------------------------
// Admin search, filters, sort and page mode
// ---------------------------------------------------------------------------

await test('GET /admin/letters filters, sorts and paginates without breaking the cursor mode', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const insert = env.__raw.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  );
  insert.run('1'.repeat(32), 'alpha star', 'en', now - 30, now + 500);
  insert.run('2'.repeat(32), 'beta moon', 'fa', now - 20, now + 500);
  insert.run('3'.repeat(32), 'gamma dust 100%', null, now - 10, now - 5);

  const text = await call(env, '/admin/letters?q=alpha', { origin: null, headers: adminAuth() });
  equal(text.status, 200, 'text search status');
  equal(text.data.letters.length, 1, 'text search length');
  equal(text.data.letters[0].id, '1'.repeat(32), 'text search hit');
  equal(text.data.total, 1, 'filtered total');

  const byId = await call(env, '/admin/letters?q=' + '2'.repeat(32), { origin: null, headers: adminAuth() });
  equal(byId.data.letters.length, 1, 'exact id search');
  equal(byId.data.letters[0].body, 'beta moon', 'exact id body');

  const percent = await call(env, '/admin/letters?q=' + encodeURIComponent('100%'), { origin: null, headers: adminAuth() });
  equal(percent.data.letters.length, 1, 'LIKE wildcards are escaped');

  const fa = await call(env, '/admin/letters?lang=fa', { origin: null, headers: adminAuth() });
  equal(fa.data.letters.length, 1, 'language filter');
  equal(fa.data.letters[0].lang, 'fa', 'language value');

  const active = await call(env, '/admin/letters?status=active', { origin: null, headers: adminAuth() });
  equal(active.data.letters.length, 2, 'active filter');
  const expired = await call(env, '/admin/letters?status=expired', { origin: null, headers: adminAuth() });
  equal(expired.data.letters.length, 1, 'expired filter');
  equal(expired.data.letters[0].status, 'expired', 'computed status');

  const page0 = await call(env, '/admin/letters?sort=created&order=asc&limit=2&page=0', { origin: null, headers: adminAuth() });
  equal(page0.status, 200, 'page 0 status');
  equal(page0.data.letters.length, 2, 'page 0 length');
  equal(page0.data.letters[0].id, '1'.repeat(32), 'oldest first');
  equal(page0.data.page, 0, 'page echoed');
  equal(page0.data.total, 3, 'total');
  equal(page0.data.has_more, true, 'has more');
  equal(page0.data.next_before, null, 'cursor unused in page mode');

  const page1 = await call(env, '/admin/letters?sort=created&order=asc&limit=2&page=1', { origin: null, headers: adminAuth() });
  equal(page1.data.letters.length, 1, 'page 1 length');
  equal(page1.data.letters[0].id, '3'.repeat(32), 'newest last');
  equal(page1.data.has_more, false, 'no more pages');

  const clamped = await call(env, '/admin/letters?sort=created&page=99&limit=2', { origin: null, headers: adminAuth() });
  equal(clamped.data.page, 1, 'page is clamped to the last page');
  equal(clamped.data.letters.length, 1, 'clamped page still returns rows');

  const cursor = await call(env, '/admin/letters?limit=2', { origin: null, headers: adminAuth() });
  const cursor2 = await call(env, '/admin/letters?limit=2&before=' + cursor.data.next_before, { origin: null, headers: adminAuth() });
  equal(cursor2.data.letters.length, 1, 'legacy cursor mode still works');

  for (const query of ['sort=drop', 'order=up', 'status=weird', 'lang=fa-IR-extra', 'q=%00']) {
    equal((await call(env, '/admin/letters?' + query, { origin: null, headers: adminAuth() })).status, 400, 'invalid query: ' + query);
  }
});

// ---------------------------------------------------------------------------
// Public and admin playlist tracks
// ---------------------------------------------------------------------------

const SEEDED_TRACKS = 7;

function trackBody(overrides = {}) {
  return Object.assign({
    title: 'New Track',
    artist: 'Nova',
    audio_url: 'https://example.com/audio/new-track.mp3',
    artwork_url: 'https://example.com/art/new-track.png',
    duration: '3:42',
    tags: 'Ambient, Deep, ambient'
  }, overrides);
}

await test('the tracks migration seeds the original Golden Folder playlist exactly once', async () => {
  const env = createEnv();
  const rows = tableRows(env, 'tracks');
  equal(rows.length, SEEDED_TRACKS, 'seven seeded tracks');
  equal(rows.map(row => row.position).sort((a, b) => a - b).join(','), '0,1,2,3,4,5,6', 'positions 0..6');
  env.__raw.exec(migrations.find(m => m.name.includes('admin-tracks')).sql);
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'migration is idempotent');
});

await test('GET /tracks is public, ordered and cacheable; /admin/tracks requires the bearer', async () => {
  const env = createEnv();
  const publicList = await call(env, '/tracks', { ip: nextIp() });
  equal(publicList.status, 200, 'public status');
  equal(publicList.data.ok, true, 'ok');
  equal(publicList.data.tracks.length, SEEDED_TRACKS, 'seed count');
  equal(publicList.data.tracks[0].id, 'gf-adagio', 'first seeded track');
  equal(publicList.data.tracks[0].position, 0, 'position');
  equal(publicList.data.tracks[6].id, 'gf-ave-maria', 'last seeded track');
  equal(publicList.headers.get('cache-control'), 'public, max-age=60', 'cache header');
  equal(publicList.headers.get('access-control-allow-origin'), PROD, 'ACAO');
  equal(publicList.data.tracks[0].created_at, undefined, 'public shape has no timestamps');
  equal(publicList.data.tracks[0].tags.join(','), '', 'tags are arrays');

  const admin = await call(env, '/admin/tracks', { origin: null, headers: adminAuth() });
  equal(admin.status, 200, 'admin status');
  assert(typeof admin.data.tracks[0].created_at === 'number', 'admin shape has timestamps');
  equal(admin.headers.get('cache-control'), 'no-store', 'admin not cacheable');

  equal((await call(env, '/admin/tracks', { origin: null })).status, 401, 'missing bearer');
  equal((await call(env, '/admin/tracks', { origin: null, headers: adminAuth('short') })).status, 403, 'wrong bearer');
});

await test('admin track create validates, normalizes and appends', async () => {
  const env = createEnv();
  const created = await call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: trackBody()
  });
  equal(created.status, 201, 'create status');
  equal(created.data.track.title, 'New Track', 'title');
  equal(created.data.track.artist, 'Nova', 'artist');
  equal(created.data.track.duration, 222, 'duration seconds from m:ss');
  equal(created.data.track.tags.join(','), 'ambient,deep', 'tags normalized and deduplicated');
  equal(created.data.track.position, SEEDED_TRACKS, 'appended at the end');
  assert(/^[0-9a-f]{32}$/.test(created.data.track.id), 'new id is 32 hex');

  const blankArt = await call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: trackBody({ artwork_url: '' })
  });
  equal(blankArt.status, 201, 'blank artwork accepted');
  equal(blankArt.data.track.artwork_url, null, 'blank artwork stored as null');

  const noAudio = await call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: { title: 'x' }
  });
  equal(noAudio.status, 400, 'missing audio status');
  equal(noAudio.data.error, 'audio_url_required', 'missing audio error');

  const cases = [
    [{ title: '' }, 400, 'title_required'],
    [{ title: 'x'.repeat(161) }, 400, 'title_too_long'],
    [{ audio_url: 'javascript:alert(1)' }, 400, 'audio_url_invalid'],
    [{ audio_url: 'ftp://example.com/a.mp3' }, 400, 'audio_url_invalid'],
    [{ audio_url: '//example.com/a.mp3' }, 400, 'audio_url_invalid'],
    [{ artwork_url: 'data:image/svg+xml,x' }, 400, 'artwork_url_invalid'],
    [{ duration: '3:99' }, 400, 'duration_invalid'],
    [{ tags: ['x'.repeat(25)] }, 400, 'tags_invalid']
  ];
  for (const [overrides, status, error] of cases) {
    const bad = await call(env, '/admin/tracks', {
      method: 'POST', origin: null, headers: adminAuth(), body: trackBody(overrides)
    });
    equal(bad.status, status, 'bad create status: ' + error);
    equal(bad.data.error, error, 'bad create error');
  }

  const huge = await call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: trackBody({ title: 'x'.repeat(9000) })
  });
  equal(huge.status, 413, 'oversized track body');
});

await test('admin track update is partial, revalidates and keeps omitted fields', async () => {
  const env = createEnv();
  const created = await call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: trackBody()
  });
  const id = created.data.track.id;

  const updated = await call(env, '/admin/tracks/' + id, {
    method: 'PUT', origin: null, headers: adminAuth(), body: { title: 'Renamed' }
  });
  equal(updated.status, 200, 'update status');
  equal(updated.data.track.title, 'Renamed', 'title changed');
  equal(updated.data.track.artist, 'Nova', 'artist preserved');
  equal(updated.data.track.audio_url, trackBody().audio_url, 'audio preserved');
  equal(updated.data.track.duration, 222, 'duration preserved');
  equal(updated.data.track.tags.join(','), 'ambient,deep', 'tags preserved');

  const bad = await call(env, '/admin/tracks/' + id, {
    method: 'PUT', origin: null, headers: adminAuth(), body: { audio_url: 'javascript:alert(1)' }
  });
  equal(bad.status, 400, 'invalid update');
  equal(bad.data.error, 'audio_url_invalid', 'invalid update error');

  equal((await call(env, '/admin/tracks/' + 'x'.repeat(32), {
    method: 'PUT', origin: null, headers: adminAuth(), body: { title: 'x' }
  })).status, 404, 'unknown track');
});

await test('admin reorder requires the complete current list and changes public order', async () => {
  const env = createEnv();
  const publicBefore = await call(env, '/tracks', { ip: nextIp() });
  const ids = publicBefore.data.tracks.map(track => track.id);
  const reversed = ids.slice().reverse();

  const reordered = await call(env, '/admin/tracks/reorder', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ids: reversed }
  });
  equal(reordered.status, 200, 'reorder status');
  equal(reordered.data.updated, ids.length, 'all updated');

  const publicAfter = await call(env, '/tracks', { ip: nextIp() });
  equal(publicAfter.data.tracks.map(track => track.id).join(','), reversed.join(','), 'public order reversed');

  const partial = await call(env, '/admin/tracks/reorder', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ids: ids.slice(1) }
  });
  equal(partial.status, 409, 'partial order rejected');
  equal(partial.data.error, 'incomplete_order', 'partial order error');

  const duplicate = await call(env, '/admin/tracks/reorder', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ids: [ids[0], ids[0]] }
  });
  equal(duplicate.status, 400, 'duplicate ids rejected');

  const unknown = await call(env, '/admin/tracks/reorder', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ids: ids.slice(0, -1).concat(['x'.repeat(32)]) }
  });
  equal(unknown.status, 409, 'unknown id rejected');
});

await test('admin track delete is idempotent and malformed ids never reach the database', async () => {
  const env = createEnv();
  const created = await call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: trackBody()
  });
  const id = created.data.track.id;

  const removed = await call(env, '/admin/tracks/' + id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(removed.status, 200, 'delete status');
  equal(removed.data.deleted, 1, 'deleted count');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'seed playlist remains');

  const again = await call(env, '/admin/tracks/' + id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(again.status, 200, 'second delete');
  equal(again.data.deleted, 0, 'nothing left');

  equal((await call(env, '/admin/tracks/Bad!', { method: 'DELETE', origin: null, headers: adminAuth() })).status, 404, 'malformed id');
});

await test('a missing tracks table fails closed with tracks_unavailable', async () => {
  const env = createEnv();
  env.__raw.exec('DROP TABLE tracks');
  const publicList = await call(env, '/tracks', { ip: nextIp() });
  equal(publicList.status, 503, 'public status');
  equal(publicList.data.error, 'tracks_unavailable', 'public error');
  equal(publicList.headers.get('cache-control'), 'no-store', 'public failure never cached');
  const adminList = await call(env, '/admin/tracks', { origin: null, headers: adminAuth() });
  equal(adminList.status, 503, 'admin status');
  equal(adminList.data.error, 'tracks_unavailable', 'admin error');
  equal(adminList.headers.get('cache-control'), 'no-store', 'admin failure never cached');
  const created = await call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: trackBody()
  });
  equal(created.status, 503, 'create status');
});

await test('visitor hit counts a new explorer once and every session', async () => {
  const env = createEnv();
  const first = await visitorHit(env, { ip: '203.0.113.21', returning: false });
  equal(first.status, 200, 'first hit status');
  equal(first.data.ok, true, 'first hit ok');
  equal(first.data.returning, false, 'returning echo');
  equal(first.headers.get('cache-control'), 'no-store', 'hit is never cached');

  const second = await visitorHit(env, { ip: '203.0.113.21', returning: true });
  equal(second.status, 200, 'second hit status');
  equal(second.data.returning, true, 'returning label echoed');

  const visitors = tableRows(env, 'visitors');
  equal(visitors.length, 1, 'one hashed explorer');
  equal(visitors[0].sessions, 2, 'two sessions');
  equal(visitors[0].hits, 2, 'two hits');
  const daily = tableRows(env, 'daily');
  equal(daily.length, 1, 'one day row');
  equal(daily[0].unique_new, 1, 'unique counted once');
  equal(daily[0].sessions, 2, 'sessions accumulated');
  equal(tableRows(env, 'rate').length, 1, 'rate row per hour');
  equal(tableRows(env, 'rate')[0].count, 2, 'rate count');
});

await test('visitor stats match the retired counter shape', async () => {
  const env = createEnv();
  await visitorHit(env, { ip: '203.0.113.31' });
  await visitorHit(env, { ip: '203.0.113.31' });
  await visitorHit(env, { ip: '203.0.113.32' });

  const res = await call(env, '/visitors/stats', { ip: nextIp() });
  equal(res.status, 200, 'stats status');
  equal(res.data.ok, true, 'stats ok');
  equal(res.data.unique_visitors, 2, 'unique explorers');
  equal(res.data.total_sessions, 3, 'total sessions');
  equal(res.data.returning_ratio, 0.5, 'returning share');
  assert(/no-store/.test(res.headers.get('cache-control') || ''), 'stats is never cached');

  const empty = await call(createEnv(), '/visitors/stats', { ip: nextIp() });
  equal(empty.data.unique_visitors, 0, 'empty unique');
  equal(empty.data.total_sessions, 0, 'empty sessions');
  equal(empty.data.returning_ratio, 0, 'empty ratio');
});

await test('visitor hashes and sender hashes never collide for the same IP', async () => {
  const env = createEnv();
  const ip = '203.0.113.41';
  await visitorHit(env, { ip });
  const visitorHash = tableRows(env, 'visitors')[0].ip_hash;
  const senderHash = await worker.getSenderHash(makeRequest('/letters', { ip }), TEST_SALT);
  assert(visitorHash !== senderHash, 'scopes must hash differently');
  const dump = JSON.stringify([tableRows(env, 'visitors'), tableRows(env, 'daily'), tableRows(env, 'rate')]);
  assert(!dump.includes(ip), 'raw IP must never be stored');
  assert(!dump.includes(senderHash), 'sender hash must never be stored');
});

await test('bots, missing user agents and probes are never counted', async () => {
  const env = createEnv();
  for (const ua of [null, 'Googlebot/2.1 (+http://www.google.com/bot.html)', 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/130']) {
    const res = await visitorHit(env, { ip: '203.0.113.51', ua });
    equal(res.status, 204, 'ignored user agent: ' + ua);
  }
  equal(tableRows(env, 'visitors').length, 0, 'no visitors stored');
  equal(tableRows(env, 'daily').length, 0, 'no daily rows');
  equal(tableRows(env, 'rate').length, 0, 'no rate rows');
});

await test('visitor hits are rate limited per hashed IP', async () => {
  const env = createEnv();
  const ip = '203.0.113.61';
  for (let i = 0; i < 60; i++) {
    const res = await visitorHit(env, { ip });
    equal(res.status, 200, 'hit within limit #' + i);
  }
  const limited = await visitorHit(env, { ip });
  equal(limited.status, 429, 'limit reached');
  equal(limited.data.error, 'rate_limited', 'rate limit error');
  equal(tableRows(env, 'visitors')[0].sessions, 60, 'no sessions past the limit');

  const other = await visitorHit(env, { ip: '203.0.113.62' });
  equal(other.status, 200, 'other IP unaffected');
});

await test('visitor routes fail closed without a database or salt', async () => {
  const noDb = createEnv({ DB: undefined });
  equal((await visitorHit(noDb)).status, 503, 'hit without DB');
  equal((await call(noDb, '/visitors/stats', { ip: nextIp() })).status, 503, 'stats without DB');

  const noSalt = createEnv({ LETTER_SALT: undefined, ENVIRONMENT: 'production' });
  const hitNoSalt = await visitorHit(noSalt);
  equal(hitNoSalt.status, 503, 'hit without salt');
  equal(hitNoSalt.data.error, 'unavailable', 'hit without salt error');
});

await test('visitor routes keep their methods and CORS contract', async () => {
  const env = createEnv();
  equal((await call(env, '/visitors/hit', { ip: nextIp() })).status, 404, 'GET hit is 404');
  equal((await call(env, '/visitors/stats', { method: 'POST', ip: nextIp(), body: {} })).status, 404, 'POST stats is 404');
  equal((await visitorHit(env, { ip: nextIp() })).headers.get('access-control-allow-origin'), PROD, 'hit ACAO');
  equal((await call(env, '/visitors/stats', { ip: nextIp() })).headers.get('access-control-allow-origin'), PROD, 'stats ACAO');
  const evil = await call(env, '/visitors/stats', { origin: 'https://evil.example' });
  equal(evil.status, 403, 'hostile origin rejected');
});

await test('CORS preflight advertises the admin methods and still rejects hostile origins', async () => {
  const env = createEnv();
  const preflight = await call(env, '/admin/tracks', { method: 'OPTIONS', origin: PROD });
  equal(preflight.status, 204, 'preflight status');
  const methods = preflight.headers.get('access-control-allow-methods');
  for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
    assert(methods.includes(method), 'missing method ' + method + ' in ' + methods);
  }
  equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization', 'allowed headers');
  equal((await call(env, '/tracks', { method: 'OPTIONS', origin: 'https://evil.example' })).status, 403, 'evil preflight');
  equal((await call(env, '/tracks', { origin: 'https://evil.example' })).status, 403, 'evil GET');
  const adminProd = await call(env, '/admin/tracks', { origin: PROD, headers: adminAuth() });
  equal(adminProd.headers.get('access-control-allow-origin'), PROD, 'admin ACAO');
  equal(adminProd.headers.get('vary'), 'Origin', 'Vary: Origin');
});

// ---------------------------------------------------------------------------
// Votes and dynamic lifespan
// ---------------------------------------------------------------------------

await test('a like adds 24h and reports fresh counts', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = 'a1'.repeat(16);
  const letter = insertLetter(env, id, { created_at: now - 100, expires_at: now + 7 * DAY_SEC });

  const res = await voteRequest(env, id, 'like', { ip: '203.0.113.201' });
  equal(res.status, 200, 'status');
  equal(res.data.ok, true, 'ok');
  equal(res.data.type, 'like', 'type');
  equal(res.data.votes_like, 1, 'like count');
  equal(res.data.votes_dislike, 0, 'dislike count');
  equal(Number(res.data.expires_at), letter.expires_at + DAY_SEC, 'expiry +24h');
  assert(res.data.remaining_seconds > 7 * DAY_SEC, 'remaining time grew');
  equal(res.data.capped, false, 'not capped');
  equal(res.headers.get('cache-control'), 'no-store', 'cache header');
  equal(res.headers.get('access-control-allow-origin'), PROD, 'ACAO');

  const row = env.__raw.prepare('SELECT * FROM letter_votes WHERE letter_id = ?').get(id);
  equal(row.vote_type, 'like', 'stored vote type');
  equal(row.voter_hash.length, 64, 'voter hash is sha-256 hex');
});

await test('a dislike removes 24h', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = 'b1'.repeat(16);
  const letter = insertLetter(env, id, { created_at: now - 100, expires_at: now + 7 * DAY_SEC });

  const res = await voteRequest(env, id, 'dislike', { ip: '203.0.113.204' });
  equal(res.status, 200, 'status');
  equal(res.data.type, 'dislike', 'type');
  equal(res.data.votes_dislike, 1, 'dislike count');
  equal(res.data.votes_like, 0, 'like count');
  equal(Number(res.data.expires_at), letter.expires_at - DAY_SEC, 'expiry -24h');
});

await test('lifespan is capped at 90 days and keeps an hour before fading', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);

  const capId = 'c1'.repeat(16);
  const capExpiry = now - 100 + 90 * DAY_SEC;
  insertLetter(env, capId, { created_at: now - 100, expires_at: capExpiry });
  const atCap = await voteRequest(env, capId, 'like');
  equal(atCap.status, 200, 'cap vote status');
  equal(atCap.data.capped, true, 'cap flagged');
  equal(Number(atCap.data.expires_at), capExpiry, 'stays at the 90d ceiling');

  const floorId = 'f1'.repeat(16);
  insertLetter(env, floorId, { created_at: now - 1000, expires_at: now + 1800 });
  const below = await voteRequest(env, floorId, 'dislike');
  equal(below.status, 200, 'floor vote status');
  assert(Number(below.data.expires_at) >= now + 3600 && Number(below.data.expires_at) <= now + 3602,
    'floor keeps at least an hour: ' + below.data.expires_at);
  equal(below.data.capped, true, 'floor flagged');

  const edgeId = 'e1'.repeat(16);
  insertLetter(env, edgeId, { created_at: now - 1000, expires_at: now + 7200 });
  const edge = await voteRequest(env, edgeId, 'dislike');
  assert(Number(edge.data.expires_at) >= now + 3600 && Number(edge.data.expires_at) <= now + 3602,
    'clamped to one hour: ' + edge.data.expires_at);
});

await test('one immutable vote per visitor per letter', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = 'd1'.repeat(16);
  const letter = insertLetter(env, id, { created_at: now - 50, expires_at: now + 7 * DAY_SEC });
  const ip = '203.0.113.202';

  equal((await voteRequest(env, id, 'like', { ip })).status, 200, 'first vote');
  const second = await voteRequest(env, id, 'dislike', { ip });
  equal(second.status, 409, 'second vote rejected');
  equal(second.data.error, 'already_voted', 'error');
  equal(second.data.type, 'like', 'original choice kept');
  equal(second.data.votes_like, 1, 'count unchanged');
  equal(second.data.votes_dislike, 0, 'no dislike recorded');
  equal(Number(second.data.expires_at), letter.expires_at + DAY_SEC, 'expiry moved only once');

  const other = await voteRequest(env, id, 'like', { ip: '203.0.113.203' });
  equal(other.status, 200, 'another visitor can vote');
  equal(other.data.votes_like, 2, 'count grew');
  equal(Number(other.data.expires_at), letter.expires_at + 2 * DAY_SEC, 'expiry moved twice');
  equal(tableRows(env, 'letter_votes').length, 2, 'two ledger rows');
});

await test('PUT changes vote state and DELETE retracts it idempotently', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = 'd2'.repeat(16);
  const letter = insertLetter(env, id, { created_at: now - 50, expires_at: now + 7 * DAY_SEC });
  const ip = '203.0.113.232';

  const like = await setVoteRequest(env, id, 'like', { ip });
  equal(like.status, 200, 'like status');
  equal(like.data.changed, true, 'like changed');
  equal(like.data.type, 'like');
  equal(like.data.votes_like, 1);
  equal(Number(like.data.expires_at), letter.expires_at + DAY_SEC);

  const repeated = await setVoteRequest(env, id, 'like', { ip });
  equal(repeated.status, 200, 'repeat status');
  equal(repeated.data.changed, false, 'same state is idempotent');
  equal(Number(repeated.data.expires_at), letter.expires_at + DAY_SEC, 'repeat does not shift expiry');

  const changed = await setVoteRequest(env, id, 'dislike', { ip });
  equal(changed.status, 200, 'switch status');
  equal(changed.data.type, 'dislike');
  equal(changed.data.votes_like, 0);
  equal(changed.data.votes_dislike, 1);
  equal(Number(changed.data.expires_at), letter.expires_at - DAY_SEC, 'switch reverses the net vote');

  const removed = await retractVoteRequest(env, id, { ip });
  equal(removed.status, 200, 'retract status');
  equal(removed.data.type, null);
  equal(removed.data.changed, true);
  equal(removed.data.votes_like, 0);
  equal(removed.data.votes_dislike, 0);
  equal(Number(removed.data.expires_at), letter.expires_at, 'retract restores baseline');

  const repeatedDelete = await retractVoteRequest(env, id, { ip });
  equal(repeatedDelete.status, 200);
  equal(repeatedDelete.data.changed, false, 'repeated retract is idempotent');
  equal(Number(repeatedDelete.data.expires_at), letter.expires_at);
});

await test('vote baseline migration preserves a legacy letter at the dislike floor', async () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const migration of migrations) {
    if (migration.name !== '2026-11-01-vote-retract.sql') raw.exec(migration.sql);
  }
  const now = Math.floor(Date.now() / 1000);
  const id = 'd3'.repeat(16);
  raw.prepare('INSERT INTO letters (id, body, lang, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'legacy floor', 'en', now - 100, now + 7 * DAY_SEC);
  const insertOldVote = raw.prepare(
    'INSERT INTO letter_votes (letter_id, voter_hash, vote_type, created_at) VALUES (?, ?, ?, ?)'
  );
  for (let i = 0; i < 20; i++) {
    insertOldVote.run(id, String(i).padStart(64, '0'), 'dislike', now);
  }
  const before = raw.prepare('SELECT expires_at FROM letters WHERE id = ?').get(id).expires_at;
  equal(before, now + 3600, 'legacy trigger reached floor');

  raw.exec(voteRetractMigrationSql);
  const migrated = raw.prepare('SELECT * FROM letters WHERE id = ?').get(id);
  equal(migrated.expires_at, before, 'migration leaves the current expiry unchanged');
  equal(migrated.base_expires_at, before, 'current expiry becomes baseline');
  equal(migrated.base_votes_net, -20, 'legacy net votes are snapshotted');
  equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name='letter_votes_apply_lifespan'").get().n,
    0, 'old trigger removed');

  const env = { DB: new D1(raw), LETTER_SALT: TEST_SALT, ENVIRONMENT: 'local-dev', __raw: raw };
  const next = await setVoteRequest(env, id, 'like', { ip: '203.0.113.233' });
  equal(next.status, 200, 'new vote status');
  equal(Number(next.data.expires_at), before + DAY_SEC, 'new vote shifts only from the migration snapshot');
});

await test('votes on faded, unknown or malformed ids fail closed', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const expiredId = 'ee'.repeat(16);
  insertLetter(env, expiredId, { created_at: now - 1000, expires_at: now - 500 });

  env.DB.writes = 0;
  const expired = await voteRequest(env, expiredId, 'like');
  equal(expired.status, 404, 'expired status');
  equal(expired.data.error, 'not_found', 'expired error');
  equal(env.DB.writes, 0, 'expired vote wrote to the database');

  equal((await voteRequest(env, 'ab'.repeat(16), 'like')).status, 404, 'unknown id');
  equal((await voteRequest(env, 'not-an-id', 'like')).status, 404, 'malformed id');
  equal((await voteRequest(env, 'a'.repeat(31), 'like')).status, 404, 'short id');
  equal(env.DB.writes, 0, 'rejected ids wrote to the database');
  equal((await call(env, '/letters/' + expiredId + '/vote', { origin: null })).status, 404, 'GET vote is 404');
});

await test('invalid vote bodies never reach the database', async () => {
  const env = createEnv();
  const id = '11'.repeat(16);
  insertLetter(env, id);
  env.DB.writes = 0;

  const badType = await voteRequest(env, id, 'upvote');
  equal(badType.status, 400, 'unknown type status');
  equal(badType.data.error, 'invalid_vote', 'unknown type error');

  const badJson = await call(env, '/letters/' + id + '/vote', {
    method: 'POST', ip: nextIp(), body: '{oops'
  });
  equal(badJson.status, 400, 'bad json status');
  equal(badJson.data.error, 'invalid_json', 'bad json error');

  const noType = await call(env, '/letters/' + id + '/vote', {
    method: 'POST', ip: nextIp(), body: {}
  });
  equal(noType.status, 400, 'missing type');

  const huge = await call(env, '/letters/' + id + '/vote', {
    method: 'POST', ip: nextIp(), body: { type: 'like', pad: 'x'.repeat(400) }
  });
  equal(huge.status, 413, 'oversized body');
  equal(env.DB.writes, 0, 'rejected bodies wrote to the database');
});

await test('vote counts appear in the feed and the single-letter route', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const a = 'aa'.repeat(16);
  const b = 'bb'.repeat(16);
  insertLetter(env, a, { body: 'alpha', expires_at: now + DAY_SEC });
  insertLetter(env, b, { body: 'beta', expires_at: now + DAY_SEC });

  await voteRequest(env, a, 'like', { ip: '203.0.113.211' });
  await voteRequest(env, a, 'like', { ip: '203.0.113.212' });
  await voteRequest(env, a, 'dislike', { ip: '203.0.113.213' });
  await voteRequest(env, b, 'dislike', { ip: '203.0.113.214' });

  const list = await call(env, '/letters', { origin: null });
  const rowA = list.data.letters.find(letter => letter.id === a);
  const rowB = list.data.letters.find(letter => letter.id === b);
  equal(rowA.votes_like, 2, 'feed like count');
  equal(rowA.votes_dislike, 1, 'feed dislike count');
  equal(rowB.votes_like, 0, 'feed zero likes');
  equal(rowB.votes_dislike, 1, 'feed dislike count');

  const single = await call(env, '/letters/' + a, { origin: null });
  equal(single.data.votes_like, 2, 'single like count');
  equal(single.data.votes_dislike, 1, 'single dislike count');
});

await test('the hourly vote ceiling is per hashed visitor', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const ip = '203.0.113.220';

  for (let i = 0; i < 30; i++) {
    const id = (i + 1).toString(16).padStart(32, '0');
    insertLetter(env, id, { expires_at: now + DAY_SEC });
    const res = await voteRequest(env, id, 'like', { ip });
    equal(res.status, 200, 'vote within the ceiling #' + i);
  }

  const extraId = 'ff'.repeat(16);
  insertLetter(env, extraId, { expires_at: now + DAY_SEC });
  const limited = await voteRequest(env, extraId, 'like', { ip });
  equal(limited.status, 429, 'ceiling status');
  equal(limited.data.error, 'rate_limited', 'ceiling error');
  equal(Number(env.__raw.prepare('SELECT count FROM letter_vote_rate_v2').get().count), 30, 'rate row stops at 30');
  equal(tableRows(env, 'letter_votes').length, 30, 'no vote past the ceiling');

  const other = await voteRequest(env, extraId, 'like', { ip: '203.0.113.221' });
  equal(other.status, 200, 'another visitor is unaffected');
});

await test('vote hashes are domain separated and no raw IP is stored', async () => {
  const env = createEnv();
  const ip = '198.51.100.99';
  const created = await call(env, '/letters', { method: 'POST', ip, body: validBody() });
  equal(created.status, 201, 'created letter');
  equal((await voteRequest(env, created.data.id, 'like', { ip })).status, 200, 'vote');
  equal((await visitorHit(env, { ip })).status, 200, 'visitor hit');

  const sender = tableRows(env, 'letter_submissions')[0].sender_hash;
  const voter = tableRows(env, 'letter_votes')[0].voter_hash;
  const visitor = tableRows(env, 'visitors')[0].ip_hash;
  for (const hash of [sender, voter, visitor]) {
    assert(/^[0-9a-f]{64}$/.test(hash), 'unexpected hash format: ' + hash);
  }
  assert(sender !== voter && sender !== visitor && voter !== visitor, 'hash domains overlap');

  const dump = JSON.stringify([
    tableRows(env, 'letters'),
    tableRows(env, 'letter_submissions'),
    tableRows(env, 'letter_votes'),
    tableRows(env, 'letter_vote_rate'),
    tableRows(env, 'visitors')
  ]);
  assert(!dump.includes(ip), 'raw IP found in the database');
  assert(!dump.includes('198.51.100'), 'IP prefix found in the database');
});

await test('admin delete and the nuclear reset remove votes too', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);

  const id = 'cc'.repeat(16);
  insertLetter(env, id, { expires_at: now + DAY_SEC });
  equal((await voteRequest(env, id, 'like', { ip: '203.0.113.230' })).status, 200, 'vote before delete');
  const deleted = await call(env, '/admin/letters/' + id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(deleted.status, 200, 'delete status');
  equal(deleted.data.deleted, 1, 'letter deleted');
  equal(deleted.data.votes_cleared, 1, 'votes deleted');
  equal(tableRows(env, 'letter_votes').length, 0, 'no orphan votes');

  const id2 = 'dd'.repeat(16);
  insertLetter(env, id2, { expires_at: now + DAY_SEC });
  equal((await voteRequest(env, id2, 'dislike', { ip: '203.0.113.231' })).status, 200, 'vote before reset');
  const reset = await call(env, '/admin/letters/clear', {
    method: 'POST',
    origin: null,
    headers: adminAuth(),
    body: { all: true, confirm: 'RESET GALAXY' }
  });
  equal(reset.status, 200, 'reset status');
  equal(reset.data.votes_cleared, 1, 'reset votes');
  equal(reset.data.vote_limits_cleared, 2, 'reset vote limits');
  equal(tableRows(env, 'letter_votes').length, 0, 'votes gone after reset');
  equal(tableRows(env, 'letter_vote_rate_v2').length, 0, 'vote limits gone after reset');
});

await test('expired votes are pruned with their letter on the next post', async () => {
  const env = createEnv();
  const now = Math.floor(Date.now() / 1000);
  const id = '99'.repeat(16);
  insertLetter(env, id, { created_at: now - 1000, expires_at: now + 500 });
  env.__raw.prepare(
    'INSERT INTO letter_votes (letter_id, voter_hash, vote_type, created_at) VALUES (?, ?, ?, ?)'
  ).run(id, 'f'.repeat(64), 'like', now - 600);
  env.__raw.prepare('UPDATE letters SET expires_at = ? WHERE id = ?').run(now - 500, id);

  const posted = await call(env, '/letters', { method: 'POST', ip: nextIp(), body: validBody() });
  equal(posted.status, 201, 'post status');
  equal(tableRows(env, 'letter_votes').length, 0, 'expired votes were pruned');
});

await test('vote writes recompute lifespan without a trigger and skip faded letters', async () => {
  const env = createEnv();
  const triggers = env.__raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'trigger'"
  ).all().map(r => r.name);
  assert(!triggers.includes('letter_votes_apply_lifespan'), 'legacy lifespan trigger remains');

  const now = Math.floor(Date.now() / 1000);
  const id = '77'.repeat(16);
  const row = insertLetter(env, id, { created_at: now, expires_at: now + DAY_SEC });
  const expiryOf = target => env.__raw.prepare('SELECT expires_at FROM letters WHERE id = ?')
    .get(target).expires_at;

  const liked = await setVoteRequest(env, id, 'like', { ip: '203.0.113.234' });
  equal(Number(liked.data.expires_at), row.expires_at + DAY_SEC, 'vote updates expiry');
  equal(expiryOf(id), row.expires_at + DAY_SEC, 'database matches reply');

  const faded = '78'.repeat(16);
  insertLetter(env, faded, { created_at: now - 10 * DAY_SEC, expires_at: now - 5 * DAY_SEC });
  const rejected = await setVoteRequest(env, faded, 'like', { ip: '203.0.113.235' });
  equal(rejected.status, 404, 'faded vote rejected');
  equal(expiryOf(faded), now - 5 * DAY_SEC, 'faded letters keep their expiry');
});

await test('the vote route keeps its CORS and failure contract', async () => {
  const env = createEnv();
  const id = '22'.repeat(16);
  insertLetter(env, id);

  const preflight = await call(env, '/letters/' + id + '/vote', { method: 'OPTIONS', origin: PROD });
  equal(preflight.status, 204, 'preflight status');

  const evil = await voteRequest(env, id, 'like', { origin: 'https://evil.example', ip: '203.0.113.240' });
  equal(evil.status, 403, 'hostile origin');

  const noDb = createEnv({ DB: undefined });
  equal((await voteRequest(noDb, id, 'like')).status, 503, 'missing DB');

  const noSalt = createEnv({ LETTER_SALT: undefined, ENVIRONMENT: 'production' });
  equal((await voteRequest(noSalt, id, 'like')).status, 503, 'missing salt');
});

// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Music Domains Phase 4 transactional regression coverage.
const clearedDomainEnvs = new WeakSet();
function seedDomainTrack(env, id, title = id) {
  if (!clearedDomainEnvs.has(env)) {
    env.__raw.exec('DELETE FROM track_domains; DELETE FROM domain_audit_changes; DELETE FROM domain_audit_targets; DELETE FROM domain_track_deletions; DELETE FROM domain_audit_batches; DELETE FROM domain_accepted_tracks; DELETE FROM domain_acceptance; DELETE FROM tracks;');
    clearedDomainEnvs.add(env);
  }
  env.__raw.prepare('INSERT INTO tracks(id,title,artist,audio_url,position,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(id, title, 'Test Artist', 'https://example.test/' + id + '.mp3', 1, 1, 1);
}
function domainAdmin(env, path, method = 'GET', body) {
  return call(env, path, { method, body, headers: { Authorization: 'Bearer ' + TEST_ADMIN_SECRET } });
}
async function currentDomainVersion(env) {
  return Number(env.__raw.prepare('SELECT version FROM domain_state WHERE singleton_id=1').get().version);
}

await test('Music domains migration is repeatable and core tables exist', async () => {
  const env = createEnv();
  env.__raw.exec(domainMigrationSql);
  for (const name of ['track_domains','domain_state','domain_audit_batches','domain_audit_targets','domain_audit_changes','domain_track_deletions','domain_acceptance','domain_accepted_tracks']) {
    equal(env.__raw.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name=?").get(name).n, 1, name + ' exists');
  }
});

await test('domain status is disabled when flag is off and schema failures are graceful', async () => {
  const env = createEnv({ MUSIC_DOMAINS_ENABLED: '0' });
  const disabled = await call(env, '/site/domain-status');
  equal(disabled.status, 200, 'disabled status is successful'); equal(disabled.data.enabled, false, 'flag defaults off');
  equal((await call(env, '/tracks/domains')).status, 503, 'catalog unavailable while disabled');
  env.__raw.exec('DROP TRIGGER IF EXISTS domain_membership_insert; DROP TRIGGER IF EXISTS domain_membership_delete; DROP TRIGGER IF EXISTS domain_tracks_insert; DROP TRIGGER IF EXISTS domain_tracks_delete; DROP TABLE domain_audit_changes; DROP TABLE domain_audit_targets; DROP TABLE domain_audit_batches; DROP TABLE domain_accepted_tracks; DROP TABLE domain_acceptance; DROP TABLE domain_track_deletions; DROP TABLE track_domains; DROP TABLE domain_state;');
  env.MUSIC_DOMAINS_ENABLED = '1';
  equal((await call(env, '/site/domain-status')).data.enabled, false, 'missing schema is disabled');
  equal((await call(env, '/tracks')).status, 200, 'legacy tracks route remains available');
});

await test('domain listing, batch assignment, accurate idempotency and unknown-track rollback', async () => {
  const env = createEnv({ MUSIC_DOMAINS_ENABLED: '1' }); seedDomainTrack(env, 'domain-track-a'); seedDomainTrack(env, 'domain-track-b');
  const first = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'domain-track-a',domains:['inner','flow']},{id:'domain-track-b',domains:['beyond']}] });
  equal(first.status, 200, 'valid batch succeeds'); equal(first.data.committed, true, 'batch commits'); equal(first.data.applied, 3, 'three membership changes');
  const second = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'domain-track-a',domains:['inner','flow']}] });
  equal(second.data.applied, 0, 'repeat is idempotent'); equal(second.data.already_present, 2, 'repeat reports present memberships');
  const listing = await call(env, '/tracks/domains'); equal(listing.status, 200, 'domain list loads'); equal(listing.data.tracks.length, 2, 'classified tracks returned');
  const before = env.__raw.prepare('SELECT COUNT(*) n FROM domain_audit_batches').get().n;
  const bad = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'domain-track-a',domains:['beyond']},{id:'unknown-domain-track',domains:['inner']}] });
  equal(bad.status, 404, 'unknown track is rejected'); equal(bad.data.committed, false, 'bad batch reports rollback'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains').get().n, 3, 'no membership partially committed'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM domain_audit_batches').get().n, before, 'no audit batch partially committed');
  const remove = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'remove', items:[{id:'domain-track-a',domains:['flow']}] }); equal(remove.data.applied, 1, 'remove reports applied change');
});

await test('readiness accepts exact unclassified snapshot and rejects stale version', async () => {
  const env = createEnv({ MUSIC_DOMAINS_ENABLED: '1' }); seedDomainTrack(env, 'accept-a'); seedDomainTrack(env, 'accept-b');
  const initial = await domainAdmin(env, '/admin/domain-readiness'); equal(initial.data.ready, false, 'unclassified tracks block readiness'); equal(initial.data.unclassified.length, 2, 'unclassified IDs listed');
  const accepted = await domainAdmin(env, '/admin/domain-release/accept', 'POST', { expected_state_version: initial.data.state_version }); equal(accepted.status, 200, 'snapshot accepted'); equal(accepted.data.accepted_ids.length, 2, 'exact IDs stored');
  seedDomainTrack(env, 'accept-new'); const changed = await domainAdmin(env, '/admin/domain-readiness'); equal(changed.data.ready, false, 'new unclassified track invalidates readiness');
  const stale = await domainAdmin(env, '/admin/domain-release/accept', 'POST', { expected_state_version: initial.data.state_version }); equal(stale.status, 409, 'stale snapshot rejected'); equal(stale.data.committed, false, 'stale request reports no commit');
  const refreshed = await domainAdmin(env, '/admin/domain-readiness'); const acceptedNew = await domainAdmin(env, '/admin/domain-release/accept', 'POST', { expected_state_version: refreshed.data.state_version }); equal(acceptedNew.status, 200, 'current exact snapshot accepted'); equal(acceptedNew.data.accepted_ids.length, 3, 'current unclassified set captured'); equal((await domainAdmin(env, '/admin/domain-readiness')).data.ready, true, 'readiness follows exact snapshot');
});

await test('audit is created and eligible Undo reverses only the original membership change', async () => {
  const env = createEnv(); seedDomainTrack(env, 'undo-good');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-good',domains:['inner']}] });
  const audit = await domainAdmin(env, '/admin/domain-audit'); assert(audit.data.records.some(r => r.batch_id===add.data.batch_id && r.domain==='inner'), 'audit change exists');
  const undo = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo', 'POST', {}); equal(undo.status, 200, 'eligible undo succeeds'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains WHERE track_id=?').get('undo-good').n, 0, 'membership reversed');
  const repeat = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo', 'POST', {}); equal(repeat.status, 409, 'repeat undo rejected'); equal(repeat.data.details.reason, 'already_undone', 'repeat reason explained');
  equal(env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_batches WHERE undo_of_batch_id=?").get(add.data.batch_id).n, 1, 'single undo record');
});

await test('conflicting Undo is rejected without a partial undo record', async () => {
  const env = createEnv(); seedDomainTrack(env, 'undo-conflict');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-conflict',domains:['flow']}] });
  await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'remove', items:[{id:'undo-conflict',domains:['flow']}] });
  await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-conflict',domains:['flow']}] });
  const before = env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_batches WHERE operation='undo'").get().n;
  const rejected = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo', 'POST', {}); equal(rejected.status, 409, 'changed membership blocks undo'); equal(rejected.data.committed, false, 'conflict reports no commit'); assert(rejected.data.details.reason.includes('conflict'), 'conflict reason is informative');
  equal(env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_batches WHERE operation='undo'").get().n, before, 'rejected undo leaves no audit marker');
});

await test('two concurrent Undo requests cannot both succeed', async () => {
  const env = createEnv(); seedDomainTrack(env, 'undo-race');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-race',domains:['beyond']}] });
  const rs = await Promise.all([domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo','POST',{}),domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo','POST',{})]);
  equal(rs.filter(r=>r.status===200).length, 1, 'only one undo succeeds'); equal(rs.filter(r=>r.status===409).length, 1, 'other request conflicts');
});

await test('track deletion removes memberships and acceptance but preserves snapshots and blocks Undo recreation', async () => {
  const env = createEnv(); seedDomainTrack(env, 'deleted-track','Deleted Snapshot Title');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'deleted-track',domains:['inner']}] });
  seedDomainTrack(env, 'accepted-delete','Accepted Snapshot');
  const preAccept=await domainAdmin(env,'/admin/domain-readiness');
  const accepted=await domainAdmin(env,'/admin/domain-release/accept','POST',{expected_state_version:preAccept.data.state_version}); equal(accepted.status,200,'unclassified snapshot accepted before deletion');
  env.__raw.exec('PRAGMA foreign_keys=OFF');
  const del = await domainAdmin(env, '/admin/tracks/deleted-track', 'DELETE'); equal(del.status, 200, 'track deleted'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains WHERE track_id=?').get('deleted-track').n, 0, 'membership removed');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM domain_track_deletions WHERE track_id=?').get('deleted-track').n, 1, 'deletion snapshot preserved');
  equal(env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_changes WHERE track_id=? AND title_snapshot=? AND track_ref IS NULL").get('deleted-track','Deleted Snapshot Title').n, 2, 'both audit snapshots survive without FK');
  const delAccepted=await domainAdmin(env,'/admin/tracks/accepted-delete','DELETE'); equal(delAccepted.status,200,'accepted unclassified track deleted'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM domain_accepted_tracks WHERE track_id=?').get('accepted-delete').n,0,'accepted ID explicitly removed with foreign keys off');
  const undo = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo','POST',{}); equal(undo.status, 409, 'deleted target cannot be recreated'); equal(undo.data.details.reason, 'track_deleted', 'deletion conflict explained');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM tracks WHERE id=?').get('deleted-track').n, 0, 'undo does not recreate track');
});

await test('batch limit boundary and API validation errors', async () => {
  const env = createEnv();
  const boundary = Array.from({length:200},(_,i)=>({id:'limit-'+i,domains:['inner']}));
  boundary.forEach((item)=>seedDomainTrack(env,item.id));
  const exact = await domainAdmin(env, '/admin/domain-classifications','POST',{operation:'add',items:boundary}); equal(exact.status,200,'200 target boundary accepted'); equal(exact.data.applied,200,'200 targets commit completely');
  const over = Array.from({length:201},(_,i)=>({id:'over-'+i,domains:['inner']}));
  const tooMany = await domainAdmin(env, '/admin/domain-classifications','POST',{operation:'add',items:over}); equal(tooMany.status,400,'201 targets rejected'); equal(tooMany.data.committed,false,'oversized batch not committed');
  const malformed = await call(env,'/admin/domain-classifications',{method:'POST',body:'{',headers:{Authorization:'Bearer '+TEST_ADMIN_SECRET}}); equal(malformed.status,400,'malformed JSON rejected');
  const unauth = await call(env,'/admin/domain-readiness'); equal(unauth.status,401,'admin endpoint remains protected');
});

await test('membership counters match actual D1-target operations from 1 through 200 and rollback stays atomic', async () => {
  const env = createEnv({ MUSIC_DOMAINS_ENABLED: '1' });
  for (const size of [1, 3, 20, 200]) {
    const items = Array.from({length:size}, (_,i) => ({id:'count-'+size+'-'+i,domains:['inner']}));
    items.forEach(x => seedDomainTrack(env, x.id));
    const before = Number(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains').get().n);
    const added = await domainAdmin(env, '/admin/domain-classifications', 'POST', {operation:'add',items});
    const after = Number(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains').get().n);
    equal(added.status, 200, size+'-target batch succeeds'); equal(added.data.applied, size, size+'-target API count'); equal(after-before, size, size+' actual membership inserts');
    const repeat = await domainAdmin(env, '/admin/domain-classifications', 'POST', {operation:'add',items});
    equal(repeat.data.applied, 0, size+' repeated batch has no changes'); equal(repeat.data.already_present, size, size+' repeated count');
  }
  const over = Array.from({length:201}, (_,i) => ({id:'count-over-'+i,domains:['inner']}));
  over.forEach(x => seedDomainTrack(env, x.id));
  const beforeOver = Number(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains').get().n);
  const rejected = await domainAdmin(env, '/admin/domain-classifications', 'POST', {operation:'add',items:over});
  equal(rejected.status, 400, '201-target batch rejected'); equal(Number(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains').get().n), beforeOver, '201-target batch made no memberships');
  const partial = [
    {id:'count-rollback-a',domains:['flow']},
    {id:'count-rollback-b',domains:['beyond']},
    {id:'count-rollback-missing',domains:['inner']}
  ];
  seedDomainTrack(env, 'count-rollback-a'); seedDomainTrack(env, 'count-rollback-b');
  const beforePartial = Number(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains').get().n);
  const failed = await domainAdmin(env, '/admin/domain-classifications', 'POST', {operation:'add',items:partial});
  equal(failed.status, 404, 'unknown track batch rejected'); equal(failed.data.applied, 0, 'failed batch reports no changes'); equal(Number(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains').get().n), beforePartial, 'failed batch rolled back all memberships');
});

await test('readiness accepts exact unclassified snapshot and rejects stale version', async () => {
  const env = createEnv({ MUSIC_DOMAINS_ENABLED: '1' }); seedDomainTrack(env, 'accept-a'); seedDomainTrack(env, 'accept-b');
  const initial = await domainAdmin(env, '/admin/domain-readiness'); equal(initial.data.ready, false, 'unclassified tracks block readiness'); equal(initial.data.unclassified.length, 2, 'unclassified IDs listed');
  const accepted = await domainAdmin(env, '/admin/domain-release/accept', 'POST', { expected_state_version: initial.data.state_version }); equal(accepted.status, 200, 'snapshot accepted'); equal(accepted.data.accepted_ids.length, 2, 'exact IDs stored');
  seedDomainTrack(env, 'accept-new'); const changed = await domainAdmin(env, '/admin/domain-readiness'); equal(changed.data.ready, false, 'new unclassified track invalidates readiness');
  const stale = await domainAdmin(env, '/admin/domain-release/accept', 'POST', { expected_state_version: initial.data.state_version }); equal(stale.status, 409, 'stale snapshot rejected'); equal(stale.data.committed, false, 'stale request reports no commit');
  const refreshed = await domainAdmin(env, '/admin/domain-readiness'); const acceptedNew = await domainAdmin(env, '/admin/domain-release/accept', 'POST', { expected_state_version: refreshed.data.state_version }); equal(acceptedNew.status, 200, 'current exact snapshot accepted'); equal(acceptedNew.data.accepted_ids.length, 3, 'current unclassified set captured'); equal((await domainAdmin(env, '/admin/domain-readiness')).data.ready, true, 'readiness follows exact snapshot');
});

await test('audit is created and eligible Undo reverses only the original membership change', async () => {
  const env = createEnv(); seedDomainTrack(env, 'undo-good');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-good',domains:['inner']}] });
  const audit = await domainAdmin(env, '/admin/domain-audit'); assert(audit.data.records.some(r => r.batch_id===add.data.batch_id && r.domain==='inner'), 'audit change exists');
  const undo = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo', 'POST', {}); equal(undo.status, 200, 'eligible undo succeeds'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains WHERE track_id=?').get('undo-good').n, 0, 'membership reversed');
  const repeat = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo', 'POST', {}); equal(repeat.status, 409, 'repeat undo rejected'); equal(repeat.data.details.reason, 'already_undone', 'repeat reason explained');
  equal(env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_batches WHERE undo_of_batch_id=?").get(add.data.batch_id).n, 1, 'single undo record');
});

await test('conflicting Undo is rejected without a partial undo record', async () => {
  const env = createEnv(); seedDomainTrack(env, 'undo-conflict');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-conflict',domains:['flow']}] });
  await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'remove', items:[{id:'undo-conflict',domains:['flow']}] });
  await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-conflict',domains:['flow']}] });
  const before = env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_batches WHERE operation='undo'").get().n;
  const rejected = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo', 'POST', {}); equal(rejected.status, 409, 'changed membership blocks undo'); equal(rejected.data.committed, false, 'conflict reports no commit'); assert(rejected.data.details.reason.includes('conflict'), 'conflict reason is informative');
  equal(env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_batches WHERE operation='undo'").get().n, before, 'rejected undo leaves no audit marker');
});

await test('two concurrent Undo requests cannot both succeed', async () => {
  const env = createEnv(); seedDomainTrack(env, 'undo-race');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'undo-race',domains:['beyond']}] });
  const rs = await Promise.all([domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo','POST',{}),domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo','POST',{})]);
  equal(rs.filter(r=>r.status===200).length, 1, 'only one undo succeeds'); equal(rs.filter(r=>r.status===409).length, 1, 'other request conflicts');
});

await test('track deletion removes memberships and acceptance but preserves snapshots and blocks Undo recreation', async () => {
  const env = createEnv(); seedDomainTrack(env, 'deleted-track','Deleted Snapshot Title');
  const add = await domainAdmin(env, '/admin/domain-classifications', 'POST', { operation:'add', items:[{id:'deleted-track',domains:['inner']}] });
  seedDomainTrack(env, 'accepted-delete','Accepted Snapshot');
  const preAccept=await domainAdmin(env,'/admin/domain-readiness');
  const accepted=await domainAdmin(env,'/admin/domain-release/accept','POST',{expected_state_version:preAccept.data.state_version}); equal(accepted.status,200,'unclassified snapshot accepted before deletion');
  env.__raw.exec('PRAGMA foreign_keys=OFF');
  const del = await domainAdmin(env, '/admin/tracks/deleted-track', 'DELETE'); equal(del.status, 200, 'track deleted'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains WHERE track_id=?').get('deleted-track').n, 0, 'membership removed');
  equal(del.data.deleted, 1, 'one deleted track reported independent of trigger updates');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM domain_track_deletions WHERE track_id=?').get('deleted-track').n, 1, 'deletion snapshot preserved');
  equal(env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_changes WHERE track_id=? AND title_snapshot=? AND track_ref IS NULL").get('deleted-track','Deleted Snapshot Title').n, 2, 'both audit snapshots survive without FK');
  const delAccepted=await domainAdmin(env,'/admin/tracks/accepted-delete','DELETE'); equal(delAccepted.status,200,'accepted unclassified track deleted'); equal(env.__raw.prepare('SELECT COUNT(*) n FROM domain_accepted_tracks WHERE track_id=?').get('accepted-delete').n,0,'accepted ID explicitly removed with foreign keys off');
  equal(delAccepted.data.deleted,1,'single unclassified track deletion count');
  const undo = await domainAdmin(env, '/admin/domain-audit/'+add.data.batch_id+'/undo','POST',{}); equal(undo.status, 409, 'deleted target cannot be recreated'); equal(undo.data.details.reason, 'track_deleted', 'deletion conflict explained');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM tracks WHERE id=?').get('deleted-track').n, 0, 'undo does not recreate track');
});

await test('track deletion converts ISO created_at to exact Unix seconds in snapshot', async () => {
  const env=createEnv(); seedDomainTrack(env,'iso-created-at');
  env.__raw.prepare('UPDATE tracks SET created_at=? WHERE id=?').run('2023-11-14T22:13:20.987Z','iso-created-at');
  const del=await domainAdmin(env,'/admin/tracks/iso-created-at','DELETE');
  equal(del.status,200,'ISO timestamp track deletion succeeds');
  const snapshot=env.__raw.prepare('SELECT created_at_snapshot FROM domain_track_deletions WHERE track_id=?').get('iso-created-at');
  equal(snapshot.created_at_snapshot,1700000000,'snapshot stores parsed and floored Unix seconds');
});

await test('track deletion preserves numeric and numeric-string Unix seconds', async () => {
  const env=createEnv(); seedDomainTrack(env,'numeric-created-at'); seedDomainTrack(env,'numeric-string-created-at');
  env.__raw.prepare('UPDATE tracks SET created_at=? WHERE id=?').run(1700000123,'numeric-created-at');
  env.__raw.prepare('UPDATE tracks SET created_at=? WHERE id=?').run('1700000456','numeric-string-created-at');
  const numeric=await domainAdmin(env,'/admin/tracks/numeric-created-at','DELETE');
  const numericString=await domainAdmin(env,'/admin/tracks/numeric-string-created-at','DELETE');
  equal(numeric.status,200,'numeric Unix timestamp deletion succeeds');
  equal(numericString.status,200,'numeric-string Unix timestamp deletion succeeds');
  equal(env.__raw.prepare('SELECT created_at_snapshot FROM domain_track_deletions WHERE track_id=?').get('numeric-created-at').created_at_snapshot,1700000123,'numeric seconds remain unchanged');
  equal(env.__raw.prepare('SELECT created_at_snapshot FROM domain_track_deletions WHERE track_id=?').get('numeric-string-created-at').created_at_snapshot,1700000456,'numeric-string seconds remain unchanged');
});

await test('track deletion accepts zero-decimal Unix seconds and preserves deletion integrity', async () => {
  const env=createEnv(); seedDomainTrack(env,'decimal-created-at','Decimal Snapshot'); seedDomainTrack(env,'neighbor-track','Neighbor Track');
  env.__raw.prepare('UPDATE tracks SET created_at=? WHERE id=?').run('1794130972.0','decimal-created-at');
  const add=await domainAdmin(env,'/admin/domain-classifications','POST',{operation:'add',items:[{id:'decimal-created-at',domains:['inner']}]});
  equal(add.status,200,'membership creation succeeds before deletion');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains WHERE track_id=? AND domain=?').get('decimal-created-at','inner').n,1,'membership exists before deletion');
  const del=await domainAdmin(env,'/admin/tracks/decimal-created-at','DELETE');
  equal(del.status,200,'zero-decimal Unix timestamp deletion succeeds'); equal(del.data.deleted,1,'one track deleted');
  equal(env.__raw.prepare('SELECT created_at_snapshot FROM domain_track_deletions WHERE track_id=?').get('decimal-created-at').created_at_snapshot,1794130972,'snapshot stores integer Unix seconds');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM tracks WHERE id=?').get('decimal-created-at').n,0,'target track is removed');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM track_domains WHERE track_id=?').get('decimal-created-at').n,0,'target memberships are removed');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM tracks WHERE id=?').get('neighbor-track').n,1,'neighbor track remains intact');
  const repeated=await domainAdmin(env,'/admin/tracks/decimal-created-at','DELETE');
  equal(repeated.status,200,'repeated deletion remains successful'); equal(repeated.data.deleted,0,'repeated deletion remains idempotent');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM domain_track_deletions WHERE track_id=?').get('decimal-created-at').n,1,'repeat does not duplicate snapshot');
  equal(env.__raw.prepare('SELECT COUNT(*) n FROM tracks WHERE id=?').get('neighbor-track').n,1,'repeat leaves neighboring track intact');
});

await test('invalid track created_at is rejected before D1 batch with no partial deletion', async () => {
  const env=createEnv();
  for(const [id,value] of [['invalid-created-at','not-a-timestamp'],['empty-created-at',''],['fractional-created-at','1794130972.5'],['nan-created-at','NaN'],['infinity-created-at','Infinity']]){
    seedDomainTrack(env,id);
    env.__raw.prepare('UPDATE tracks SET created_at=? WHERE id=?').run(value,id);
  }
  let batches=0; const originalBatch=env.DB.batch.bind(env.DB);
  env.DB.batch=async statements=>{batches+=1;return originalBatch(statements);};
  for(const id of ['invalid-created-at','empty-created-at','fractional-created-at','nan-created-at','infinity-created-at']){
    const del=await domainAdmin(env,'/admin/tracks/'+id,'DELETE');
    equal(del.status,422,id+' receives controlled client error');
    equal(del.data.error,'invalid_track_created_at',id+' error identifies invalid timestamp');
    equal(env.__raw.prepare('SELECT COUNT(*) n FROM tracks WHERE id=?').get(id).n,1,id+' track remains intact');
    equal(env.__raw.prepare('SELECT COUNT(*) n FROM domain_track_deletions WHERE track_id=?').get(id).n,0,id+' has no deletion snapshot');
  }
  equal(batches,0,'invalid timestamp aborts before any D1 batch');
  equal(env.__raw.prepare("SELECT COUNT(*) n FROM domain_audit_batches WHERE operation='track_delete'").get().n,0,'no deletion audit batch written');
});

await test('multiple track deletions report tracks deleted, not trigger side effects', async () => {
  const env=createEnv(); seedDomainTrack(env,'multi-del-a'); seedDomainTrack(env,'multi-del-b');
  await domainAdmin(env,'/admin/domain-classifications','POST',{operation:'add',items:[{id:'multi-del-a',domains:['inner','flow']},{id:'multi-del-b',domains:['beyond']}]});
  const beforeTracks=Number(env.__raw.prepare("SELECT COUNT(*) n FROM tracks WHERE id IN ('multi-del-a','multi-del-b')").get().n);
  const beforeMemberships=Number(env.__raw.prepare("SELECT COUNT(*) n FROM track_domains WHERE track_id IN ('multi-del-a','multi-del-b')").get().n);
  const a=await domainAdmin(env,'/admin/tracks/multi-del-a','DELETE'); const b=await domainAdmin(env,'/admin/tracks/multi-del-b','DELETE');
  equal(a.data.deleted,1,'first delete counts one track'); equal(b.data.deleted,1,'second delete counts one track');
  equal(beforeTracks-Number(env.__raw.prepare("SELECT COUNT(*) n FROM tracks WHERE id IN ('multi-del-a','multi-del-b')").get().n),2,'two tracks actually deleted');
  equal(beforeMemberships-Number(env.__raw.prepare("SELECT COUNT(*) n FROM track_domains WHERE track_id IN ('multi-del-a','multi-del-b')").get().n),3,'three memberships actually deleted');
});

// ---------------------------------------------------------------------------
// Void Signals: persistent notifications, lifecycle, Star Profiles, admin API
// ---------------------------------------------------------------------------

function sigAdmin(env, path, method = 'GET', body) {
  return call(env, path, {
    method,
    body,
    headers: { Authorization: 'Bearer ' + TEST_ADMIN_SECRET }
  });
}

function sigMessage(overrides = {}) {
  return Object.assign({ title: 'Void update', body: 'Three new signals are listening.' }, overrides);
}

function ageSignal(env, id, column, value) {
  env.__raw.prepare('UPDATE signal_messages SET ' + column + ' = ? WHERE id = ?').run(value, id);
}

const SIG_NOW = Math.floor(Date.now() / 1000);

await test('signals: every management route requires the admin credential', async () => {
  const env = createEnv();
  const anon = await call(env, '/admin/signals/messages');
  equal(anon.status, 401, 'unauthenticated admin read is refused');
  const wrong = await call(env, '/admin/signals/messages', { headers: { Authorization: 'Bearer not-the-secret' } });
  equal(wrong.status, 403, 'wrong credential is refused');
  // A query flag is a UI hint, never proof of authorization.
  const flagged = await call(env, '/admin/signals/messages?admin=true');
  equal(flagged.status, 401, '?admin=true does not authorize');
  const control = await call(env, '/admin/signals/messages', {
    headers: { Authorization: 'Bearer ' + TEST_ADMIN_SECRET }
  });
  equal(control.status, 200, 'the same route opens with the credential');
  const unconfigured = createEnv({ ADMIN_SECRET: '' });
  const unavailable = await call(unconfigured, '/admin/signals/messages', {
    headers: { Authorization: 'Bearer ' + TEST_ADMIN_SECRET }
  });
  equal(unavailable.status, 503, 'missing secret reports unavailable instead of opening the route');
  equal(unavailable.data.error, 'unavailable', 'missing secret error code');
});

await test('signals: public endpoints expose no write path', async () => {
  const env = createEnv();
  for (const [method, path] of [['POST', '/signals/messages'], ['PUT', '/signals/messages'], ['DELETE', '/signals/messages'], ['POST', '/signals/version']]) {
    const res = await call(env, path, { method, body: { title: 'x', body: 'yyyy' } });
    equal(res.status, 405, method + ' ' + path + ' refused');
    equal(res.data.error, 'method_not_allowed', method + ' ' + path + ' error code');
  }
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ status: 'active' }));
  equal(created.status, 201, 'control: admin create works');
  const id = created.data.message.id;
  const poke = await call(env, '/signals/messages/' + id, { method: 'DELETE' });
  equal(poke.status, 405, 'single-message route is read-only too');
});

await test('signals: creation returns a stable opaque id and persists the row', async () => {
  const env = createEnv();
  const first = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage());
  equal(first.status, 201, 'draft created');
  equal(first.data.message.status, 'draft', 'default status is draft');
  assert(/^[0-9a-f]{32}$/.test(first.data.message.id), 'id is 32-hex');
  const second = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ title: 'Other' }));
  assert(second.data.message.id !== first.data.message.id, 'ids are never reused or derived from content');
  const rows = tableRows(env, 'signal_messages');
  equal(rows.length, 2, 'both rows persisted in D1');
  const again = await sigAdmin(env, '/admin/signals/messages/' + first.data.message.id, 'GET');
  equal(again.data.message.title, 'Void update', 'stored title survives');
  // Identity must survive editing, and the store must be the only source of identity.
  const edited = await sigAdmin(env, '/admin/signals/messages/' + first.data.message.id, 'PUT',
    { title: 'Renamed', body: 'Renamed signal text here.' });
  equal(edited.status, 200, 'edit accepted');
  equal(edited.data.message.id, first.data.message.id, 'id is stable across edits');
  equal(edited.data.message.status, 'draft', 'edit does not change lifecycle');
});

await test('signals: drafts and unapproved content never reach the public feed', async () => {
  const env = createEnv();
  const draft = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ metadata: { occasion: 'quiet' } }));
  const id = draft.data.message.id;
  const list = await call(env, '/signals/messages');
  equal(list.status, 200, 'public list answers');
  equal(list.data.messages.length, 0, 'draft is not listed');
  const single = await call(env, '/signals/messages/' + id);
  equal(single.status, 404, 'draft is not fetchable by id');
  equal(single.data.error, 'message_not_available', 'unknown and unavailable share one code');
  const state = await call(env, '/signals/state');
  equal(state.data.messages.length, 0, 'state carries no drafts');
  const adminView = await sigAdmin(env, '/admin/signals/messages');
  equal(adminView.data.items.length, 1, 'admin still sees the draft');
  const body = JSON.stringify(state.data);
  assert(body.indexOf('draft') === -1, 'no lifecycle status leaks into the public payload');
  assert(body.indexOf('created_by') === -1, 'no admin attribution leaks into the public payload');
});

await test('signals: publishing is an explicit action and content edits cannot publish', async () => {
  const env = createEnv();
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage());
  const id = created.data.message.id;
  const sneaky = await sigAdmin(env, '/admin/signals/messages/' + id, 'PUT', { status: 'active' });
  equal(sneaky.status, 400, 'status cannot be set through the edit route');
  equal(sneaky.data.error, 'status_requires_transition', 'edit explains the explicit action');
  const publish = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'publish' });
  equal(publish.status, 200, 'publish accepted');
  equal(publish.data.message.status, 'active', 'status is active');
  assert(publish.data.message.published_at >= SIG_NOW, 'publication timestamp recorded');
  const list = await call(env, '/signals/messages');
  equal(list.data.messages.length, 1, 'now publicly eligible');
  equal(list.data.messages[0].type, 'ambient', 'renderer-compatible type field present');
  const adminList = await sigAdmin(env, '/admin/signals/messages?status=active');
  equal(adminList.data.items.length, 1, 'admin status filter works');
  equal(adminList.data.total.active, 1, 'status counts reported');
});

await test('signals: scheduled messages never appear before their time', async () => {
  const env = createEnv();
  const missing = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'scheduled' }));
  equal(missing.status, 400, 'scheduling without a time is refused');
  equal(missing.data.error, 'scheduled_at_required', 'scheduled_at_required reported');
  const past = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'scheduled', scheduled_at: SIG_NOW - 60 }));
  equal(past.status, 400, 'a past schedule is refused');
  equal(past.data.error, 'scheduled_at_in_past', 'scheduled_at_in_past reported');
  const future = SIG_NOW + 3600;
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'scheduled', scheduled_at: future }));
  equal(created.status, 201, 'future schedule accepted');
  equal(created.data.message.scheduled_at, future, 'schedule stored');
  const before = await call(env, '/signals/messages');
  equal(before.data.messages.length, 0, 'not visible before scheduled_at');
  const early = await call(env, '/signals/messages/' + created.data.message.id);
  equal(early.status, 404, 'not fetchable before scheduled_at');
  ageSignal(env, created.data.message.id, 'scheduled_at', SIG_NOW - 5);
  const after = await call(env, '/signals/messages');
  equal(after.data.messages.length, 1, 'eligible once server time passes scheduled_at');
  equal(after.data.messages[0].id, created.data.message.id, 'same stable id at activation');
});

await test('signals: hide, restore and revoke keep the public feed honest', async () => {
  const env = createEnv();
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', importance: 'important' }));
  const id = created.data.message.id;
  equal((await call(env, '/signals/messages')).data.messages.length, 1, 'visible while active');
  const hidden = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'hide' });
  equal(hidden.status, 200, 'active -> hidden accepted');
  equal(hidden.data.message.status, 'hidden', 'hidden recorded');
  equal((await call(env, '/signals/messages')).data.messages.length, 0, 'hidden never listed');
  equal((await call(env, '/signals/messages/' + id)).status, 404, 'hidden never fetchable');
  const restored = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST',
    { action: 'publish', expected_version: hidden.data.message.state_version });
  equal(restored.status, 200, 'hidden -> active accepted while eligible');
  equal((await call(env, '/signals/messages')).data.messages.length, 1, 'restored message visible');
  equal(restored.data.message.published_at, hidden.data.message.published_at,
    'original publication time survives a hide/restore cycle');
  const revoked = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'revoke' });
  equal(revoked.status, 200, 'active -> revoked accepted');
  equal((await call(env, '/signals/messages')).data.messages.length, 0, 'revoked never listed');
  const revive = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'publish' });
  equal(revive.status, 409, 'revoked is terminal');
  equal(revive.data.error, 'invalid_transition', 'terminal state explained');
});

await test('signals: lifecycle validation rejects transitions that are not defined', async () => {
  const env = createEnv();
  const draft = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage());
  const bad = await sigAdmin(env, '/admin/signals/messages/' + draft.data.message.id + '/transition', 'POST', { action: 'hide' });
  equal(bad.status, 409, 'draft -> hidden is not a defined transition');
  equal(bad.data.error, 'invalid_transition', 'invalid_transition reported');
  assert(Array.isArray(bad.data.allowed), 'rejection lists what is allowed from here');
  const unknown = await sigAdmin(env, '/admin/signals/messages/' + draft.data.message.id + '/transition', 'POST', { action: 'explode' });
  equal(unknown.status, 400, 'unknown action refused');
  equal(unknown.data.error, 'action_invalid', 'action_invalid reported');
  const missing = await sigAdmin(env, '/admin/signals/messages/deadbeefdeadbeefdeadbeefdeadbeef/transition', 'POST',
    { action: 'publish' });
  equal(missing.status, 404, 'unknown id refused');
  equal(missing.data.error, 'signal_not_found', 'signal_not_found reported');
});

await test('signals: expiration is enforced by server time and outlives read state', async () => {
  const env = createEnv();
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', expires_at: SIG_NOW + 120 }));
  const id = created.data.message.id;
  equal((await call(env, '/signals/messages')).data.messages.length, 1, 'visible inside the window');
  const badExpiry = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ expires_at: SIG_NOW - 10 }));
  equal(badExpiry.status, 400, 'a past expiry is refused');
  equal(badExpiry.data.error, 'expires_in_past', 'expires_in_past reported');
  ageSignal(env, id, 'expires_at', SIG_NOW - 2);
  equal((await call(env, '/signals/messages')).data.messages.length, 0, 'expired message not listed');
  equal((await call(env, '/signals/messages/' + id)).status, 404, 'expired message not fetchable');
  const admin = await sigAdmin(env, '/admin/signals/messages/' + id, 'GET');
  equal(admin.data.message.expired, true, 'admin sees the expiry flag');
  const publishAgain = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'publish' });
  equal(publishAgain.status, 409, 'an expired message cannot be published as-is');
  equal(publishAgain.data.error, 'already_expired', 'expiry explained before the transition table');
  // The sweep inside the mutation materialised the terminal state; the row survives.
  const rows = tableRows(env, 'signal_messages');
  equal(rows.length, 1, 'expiry never deletes the row');
  equal(rows[0].status, 'expired', 'expiry materialised on the row');
});

await test('signals: reading a message cannot change lifecycle state', async () => {
  const env = createEnv();
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ status: 'active' }));
  const id = created.data.message.id;
  const before = tableRows(env, 'signal_messages')[0];
  const writesBefore = env.DB.writes;
  for (let i = 0; i < 4; i += 1) {
    await call(env, '/signals/messages');
    await call(env, '/signals/messages/' + id);
    await call(env, '/signals/state');
    await call(env, '/signals/version');
    await sigAdmin(env, '/admin/signals/messages');
    await sigAdmin(env, '/admin/signals/messages/' + id, 'GET');
  }
  equal(env.DB.writes, writesBefore, 'no GET performs a write, so reads cannot consume or expire a message');
  const after = tableRows(env, 'signal_messages')[0];
  equal(after.status, before.status, 'status unchanged by reads');
  equal(after.state_version, before.state_version, 'row version unchanged by reads');
  equal(after.updated_at, before.updated_at, 'timestamps unchanged by reads');
});

await test('signals: concurrent transitions are settled by the guarded statement', async () => {
  const env = createEnv();
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage());
  const id = created.data.message.id;
  const version = created.data.message.state_version;
  const [a, b] = await Promise.all([
    sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'publish', expected_version: version }),
    sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'schedule', expected_version: version, scheduled_at: SIG_NOW + 7200 })
  ]);
  const codes = [a.status, b.status].sort();
  equal(codes[0], 200, 'exactly one writer wins');
  equal(codes[1], 409, 'the losing writer is rejected, not silently applied');
  const row = tableRows(env, 'signal_messages')[0];
  assert(row.state_version === version + 1, 'row advanced exactly once');
  const stale = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST',
    { action: 'hide', expected_version: version });
  equal(stale.data.error, 'stale_snapshot', 'stale write reports stale_snapshot');
  equal(stale.data.current_version, version + 1, 'stale write reports the current version');
});

await test('signals: content stays plain text and bounded', async () => {
  const env = createEnv();
  const markup = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ body: 'inject <script>alert(1)</script> please' }));
  equal(markup.status, 201, 'angle brackets are text, not a refusal');
  equal(markup.data.message.body, 'inject <script>alert(1)</script> please',
    'markup survives verbatim as stored text; inertness is the renderer job');
  const heart = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ title: '<3 a heart', body: 'a legitimate bracket-bearing title' }));
  equal(heart.status, 201, 'a title the old rule refused is now accepted');
  equal(heart.data.message.title, '<3 a heart', 'nothing is escaped or rewritten');
  const control = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ body: 'hidden  direction ‮text' }));
  equal(control.status, 400, 'control and bidi characters rejected');
  equal(control.data.error, 'control_characters_prohibited', 'control error code');
  const long = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ body: 'x'.repeat(501) }));
  equal(long.status, 400, 'over-long body rejected');
  equal(long.data.error, 'body_too_long', 'body length error code');
  const short = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ body: 'hi' }));
  equal(short.data.error, 'body_too_short', 'body floor enforced');
  const blank = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ title: '   ' }));
  equal(blank.data.error, 'title_too_short', 'whitespace-only title rejected');
  const persian = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ title: 'می‌رود', body: 'متن نمونه برای نشانه‌ی فارسی.' }));
  equal(persian.status, 201, 'non-latin text accepted');
  equal(persian.data.message.title, 'می‌رود', 'ZWNJ survives, exactly as in letters');
  const joiner = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ title: 'a\u200Cb', body: 'three letters long' }));
  equal(joiner.data.message.title, 'a\u200Cb', 'ZWNJ is stored rather than stripped');
  const stripped = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ title: 'a\u200Bb', body: 'plain \u2060text here' }));
  equal(stripped.status, 201, 'invisible spacing characters accepted then removed');
  equal(stripped.data.message.title, 'ab', 'zero-width space stripped from stored title');
  equal(stripped.data.message.body, 'plain text here', 'word joiner stripped from stored body');
});

await test('signals: request bodies are size limited', async () => {
  const env = createEnv();
  const huge = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ body: 'y'.repeat(9000) }));
  equal(huge.status, 413, 'oversized body refused');
  equal(huge.data.error, 'payload_too_large', 'payload_too_large reported');
  equal(tableRows(env, 'signal_messages').length, 0, 'refused body wrote nothing');
});

await test('signals: metadata stays a renderer hint and cannot carry presentation', async () => {
  const env = createEnv();
  const presentation = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ metadata: { brightness: 2 } }));
  equal(presentation.status, 400, 'presentation settings do not belong in a message');
  equal(presentation.data.error, 'presentation_belongs_in_a_profile', 'boundary named explicitly');
  const unknownKey = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ metadata: { html: '<b>' } }));
  equal(unknownKey.data.error, 'metadata_key_not_allowed', 'unknown metadata keys refused');
  const ok = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ metadata: { lang: 'FA', icon: 'moon', occasion: 'release' } }));
  equal(ok.status, 201, 'allowed metadata accepted');
  equal(ok.data.message.metadata.lang, 'fa', 'metadata lang normalised');
  equal(ok.data.message.metadata.icon, 'moon', 'metadata icon stored');
  const shape = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ metadata: 'nope' }));
  equal(shape.data.error, 'metadata_must_be_object', 'metadata must be an object');
});

await test('signals: public feed filters hostile origins and reports one version', async () => {
  const env = createEnv();
  await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ status: 'active' }));
  const hostile = await call(env, '/signals/messages', { origin: 'https://evil.example' });
  equal(hostile.status, 403, 'unlisted origin refused');
  const list = await call(env, '/signals/messages');
  const probe = await call(env, '/signals/version');
  equal(probe.status, 200, 'version probe answers');
  equal(probe.data.version, list.data.version, 'probe and feed agree on one version');
  const before = probe.data.version;
  await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ status: 'active', title: 'Another' }));
  const after = await call(env, '/signals/version');
  assert(after.data.version > before, 'a publication moves the version counter');
  assert(list.headers.get('cache-control') === 'no-store', 'eligibility is never cached');
});

await test('signals: star profiles only publish on explicit activation', async () => {
  const env = createEnv();
  const created = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Aurora', settings: { preset: 'spiral', color: 'ice', brightness: 1.4 } });
  equal(created.status, 201, 'profile created');
  equal(created.data.profile.published, false, 'a new profile is not public');
  equal(created.data.profile.current_version, 1, 'version 1 exists');
  equal(created.data.profile.active_version, 0, 'nothing activated');
  const unactivated = await call(env, '/signals/profile');
  equal(Object.keys(unactivated.data.profiles).length, 0, 'unapproved profile is never exposed publicly');
  const activate = await sigAdmin(env, '/admin/signals/profiles/' + created.data.profile.id + '/activate', 'POST', {});
  equal(activate.status, 200, 'activation accepted');
  equal(activate.data.active_version, 1, 'version 1 activated');
  equal(activate.data.previous_active_version, 0, 'previous state reported');
  const publicView = await call(env, '/signals/profile');
  const stored = publicView.data.profiles[created.data.profile.id];
  assert(stored, 'activated profile now visible');
  equal(stored.settings.brightness, 1.4, 'activated settings served publicly');
  equal(stored.version, 1, 'public payload names the active version');
  // A later save must not move the public configuration on its own.
  const saved = await sigAdmin(env, '/admin/signals/profiles/' + created.data.profile.id, 'PUT',
    { settings: { preset: 'spiral', color: 'ice', brightness: 0.5 } });
  equal(saved.data.saved_version, 2, 'save creates version 2');
  equal(saved.data.active_version, 1, 'save leaves version 1 active');
  equal((await call(env, '/signals/profile')).data.profiles[created.data.profile.id].settings.brightness, 1.4,
    'public still sees the activated version');
  const activateTwo = await sigAdmin(env, '/admin/signals/profiles/' + created.data.profile.id + '/activate', 'POST', {});
  equal(activateTwo.data.active_version, 2, 'explicit activation publishes version 2');
  equal(activateTwo.data.previous_active_version, 1, 'recovery pointer returned');
  equal((await call(env, '/signals/profile')).data.profiles[created.data.profile.id].settings.brightness, 0.5,
    'public follows the newly activated version');
  // Restore copies version 1 forward instead of rewinding history.
  const restore = await sigAdmin(env, '/admin/signals/profiles/' + created.data.profile.id + '/restore', 'POST',
    { version: 1, activate: true });
  equal(restore.status, 200, 'restore accepted');
  equal(restore.data.profile.current_version, 3, 'restore appends a version');
  equal(restore.data.settings.brightness, 1.4, 'restored settings match the chosen version');
  equal(restore.data.active_version, 3, 'restore with activate publishes the copy');
  const history = await sigAdmin(env, '/admin/signals/profiles/' + created.data.profile.id + '/versions', 'GET');
  equal(history.data.versions.length, 3, 'all three versions retained');
  equal(history.data.versions.filter(v => v.active).length, 1, 'exactly one version is active');
  const bogus = await sigAdmin(env, '/admin/signals/profiles/' + created.data.profile.id + '/activate', 'POST',
    { version: 9 });
  equal(bogus.status, 409, 'activating a version that does not exist is refused');
  equal(bogus.data.error, 'version_not_found', 'version_not_found reported');
});

await test('signals: profile values are validated on the Worker', async () => {
  const env = createEnv();
  const badPreset = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Broken', settings: { preset: 'chaos' } });
  equal(badPreset.status, 400, 'unknown preset refused');
  equal(badPreset.data.error, 'preset_invalid', 'preset error named');
  const reservedPreset = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Broken', settings: { preset: 'custom' } });
  equal(reservedPreset.data.error, 'preset_invalid', 'the reserved preset stays unassignable');
  const badColor = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Broken', settings: { color: '#ff0000' } });
  equal(badColor.data.error, 'color_invalid', 'raw colours refused, palette ids required');
  const badType = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Broken', settings: { size: 'huge' } });
  equal(badType.data.error, 'size_must_be_number', 'non-numeric size refused');
  const unknown = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Broken', settings: { background: 'url(x)' } });
  equal(unknown.data.error, 'setting_not_allowed', 'unknown settings keys refused');
  const oversized = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Clamped', settings: { size: 99, brightness: -5, glowTransitionMs: 300.7, drift: 4 } });
  equal(oversized.status, 201, 'out-of-range numbers are clamped, not rejected');
  equal(oversized.data.settings.size, 2.2, 'size clamped to the control ceiling');
  equal(oversized.data.settings.brightness, 0.3, 'brightness clamped to the control floor');
  equal(oversized.data.settings.glowTransitionMs, 301, 'transition rounded to whole milliseconds');
  equal(oversized.data.settings.drift, 1.2, 'drift clamped to the control ceiling');
  equal(oversized.data.settings.schema, 1, 'settings carry a schema version');
  assert(JSON.stringify(oversized.data.settings).indexOf('"preset"') === -1,
    'unspecified keys are absent rather than guessed');
});

await test('signals: profile identity is stable and duplication stays unpublished', async () => {
  const env = createEnv();
  const a = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Original', settings: { preset: 'heart', color: 'ember' } });
  const id = a.data.profile.id;
  const renamed = await sigAdmin(env, '/admin/signals/profiles/' + id, 'PUT',
    { name: 'Renamed', settings: { preset: 'heart', color: 'ember' } });
  equal(renamed.data.profile.id, id, 'renaming never changes profile identity');
  equal(renamed.data.profile.name, 'Renamed', 'rename persisted');
  const copy = await sigAdmin(env, '/admin/signals/profiles/' + id + '/duplicate', 'POST', {});
  equal(copy.status, 201, 'duplicate created');
  assert(copy.data.profile.id !== id, 'duplicate gets its own id');
  equal(copy.data.profile.published, false, 'a duplicate is never live on creation');
  const copied = await sigAdmin(env, '/admin/signals/profiles/' + copy.data.profile.id, 'GET');
  equal(copied.data.draft_settings.color, 'ember', 'duplicate copies the current settings');
  equal(copied.data.profile.published, false, 'the copy still has no active version');
  const list = await sigAdmin(env, '/admin/signals/profiles');
  equal(list.data.items.length, 2, 'both profiles listed');
  const missing = await sigAdmin(env, '/admin/signals/profiles/deadbeefdeadbeefdeadbeefdeadbeef', 'GET');
  equal(missing.status, 404, 'unknown profile id');
});

await test('signals: assignments are validated and gate activation', async () => {
  const env = createEnv();
  const profile = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Global look', settings: { preset: 'geometric' } });
  const id = profile.data.profile.id;
  const early = await sigAdmin(env, '/admin/signals/assignments', 'POST', { scope: 'global', profile_id: id });
  equal(early.status, 409, 'an unactivated profile cannot be assigned');
  equal(early.data.error, 'profile_not_active', 'profile_not_active explained');
  const badScope = await sigAdmin(env, '/admin/signals/assignments', 'POST', { scope: 'everywhere', profile_id: id });
  equal(badScope.data.error, 'scope_invalid', 'unknown scope refused');
  const badCategory = await sigAdmin(env, '/admin/signals/assignments', 'POST',
    { scope: 'category:nonsense', profile_id: id });
  equal(badCategory.data.error, 'category_unknown', 'unknown category refused');
  await sigAdmin(env, '/admin/signals/profiles/' + id + '/activate', 'POST', {});
  const assigned = await sigAdmin(env, '/admin/signals/assignments', 'POST',
    { scope: 'category:release', profile_id: id });
  equal(assigned.status, 200, 'category assignment accepted once activated');
  const publicView = await call(env, '/signals/profile');
  equal(publicView.data.assignments.byCategory.release, id, 'public config carries the assignment');
  const listed = await sigAdmin(env, '/admin/signals/assignments');
  equal(listed.data.items.length, 1, 'assignment listed');
  const inUse = await sigAdmin(env, '/admin/signals/profiles/' + id, 'DELETE',
    { confirm: 'DELETE PROFILE' });
  equal(inUse.status, 409, 'an assigned profile is protected');
  equal(inUse.data.error, 'profile_in_use', 'profile_in_use reported with counts');
  const cleared = await sigAdmin(env, '/admin/signals/assignments', 'POST', { scope: 'category:release', profile_id: null });
  equal(cleared.status, 200, 'assignment cleared');
  const removed = await sigAdmin(env, '/admin/signals/profiles/' + id, 'DELETE', { confirm: 'DELETE PROFILE' });
  equal(removed.status, 200, 'detached profile deletable');
  equal(tableRows(env, 'star_profile_versions').length, 0, 'versions cascaded with the profile');
});

await test('signals: a message can point at a profile and survives its removal', async () => {
  const env = createEnv();
  const profile = await sigAdmin(env, '/admin/signals/profiles', 'POST',
    { name: 'Per-message', settings: { preset: 'constellation', glow: 1.75 } });
  await sigAdmin(env, '/admin/signals/profiles/' + profile.data.profile.id + '/activate', 'POST', {});
  const badRef = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', profile_id: 'nope' }));
  equal(badRef.data.error, 'profile_id_invalid', 'malformed profile reference refused');
  const ghost = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', profile_id: 'deadbeefdeadbeefdeadbeefdeadbeef' }));
  equal(ghost.status, 404, 'unknown profile reference refused at write time');
  const message = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', profile_id: profile.data.profile.id }));
  equal(message.data.message.profile_id, profile.data.profile.id, 'reference stored');
  const state = await call(env, '/signals/state');
  equal(state.data.messages[0].profile_id, profile.data.profile.id, 'reference delivered publicly');
  equal(state.data.profiles[profile.data.profile.id].settings.glow, 1.75, 'referenced settings delivered');
  const detach = await sigAdmin(env, '/admin/signals/messages/' + message.data.message.id, 'PUT',
    { profile_id: null });
  equal(detach.data.message.profile_id, null, 'reference cleared');
});

await test('signals: hard deletion is explicit and recoverable states are preferred', async () => {
  const env = createEnv();
  const created = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ status: 'active' }));
  const id = created.data.message.id;
  const sloppy = await sigAdmin(env, '/admin/signals/messages/' + id, 'DELETE', {});
  equal(sloppy.status, 400, 'deletion without confirmation refused');
  equal(sloppy.data.error, 'confirmation_required', 'confirmation_required reported');
  equal(tableRows(env, 'signal_messages').length, 1, 'row untouched by the refused call');
  const gone = await sigAdmin(env, '/admin/signals/messages/' + id, 'DELETE',
    { confirm: 'DELETE SIGNAL', expected_version: created.data.message.state_version });
  equal(gone.status, 200, 'confirmed deletion applied');
  equal(tableRows(env, 'signal_messages').length, 0, 'row removed');
  const again = await sigAdmin(env, '/admin/signals/messages/' + id, 'GET');
  equal(again.status, 404, 'deleted message gone from admin view too');
  const stale = await sigAdmin(env, '/admin/signals/messages/' + id, 'DELETE',
    { confirm: 'DELETE SIGNAL', expected_version: created.data.message.state_version });
  equal(stale.status, 404, 'second delete reports absence');
});

await test('signals: the active ceiling and the public page bound hold', async () => {
  const env = createEnv();
  for (let i = 0; i < 60; i += 1) {
    const made = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ status: 'active', title: 'Sig ' + i }));
    equal(made.status, 201, 'active message ' + i + ' created');
  }
  equal(tableRows(env, 'signal_messages').length, 60, 'ceiling reached exactly');
  const over = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ status: 'active', title: 'One too many' }));
  equal(over.status, 409, 'the ceiling is enforced inside the statement');
  equal(over.data.error, 'active_limit_reached', 'active_limit_reached reported');
  equal(tableRows(env, 'signal_messages').length, 60, 'refused publication wrote no row');
  const drafts = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ title: 'Draft still fine' }));
  equal(drafts.status, 201, 'the ceiling only binds active rows');
  const page = await call(env, '/signals/messages?limit=3');
  equal(page.data.messages.length, 3, 'limit honoured for the Notification Center');
  const big = await call(env, '/signals/messages?limit=9999');
  equal(big.data.messages.length, 60, 'an oversized page is capped, never an error');
  const junk = await call(env, '/signals/messages?limit=abc');
  equal(junk.status, 200, 'a malformed limit still serves the capped feed');
  equal(junk.data.messages.length, 60, 'malformed limit falls back to the cap');
});

// ---------------------------------------------------------------------------
// Automatic publication events: Golden Folder -> Music Signal
//
// These speak the two languages the mechanism is made of: the HTTP route an
// operator uses, and the statement the Worker actually runs. The second is
// reachable here only because a Worker's module exports are not a network
// surface -- nothing in this file can be called from a browser.
// ---------------------------------------------------------------------------

const AUTO_TTL = 24 * 60 * 60;

async function addTrack(env, overrides = {}) {
  return call(env, '/admin/tracks', {
    method: 'POST', origin: null, headers: adminAuth(), body: trackBody(overrides)
  });
}

await test('events: a new Golden Folder track publishes exactly one Music Signal', async () => {
  const env = createEnv();
  equal(tableRows(env, 'signal_messages').length, 0, 'the signals table starts empty');
  const before = await call(env, '/signals/version');

  const made = await addTrack(env, { title: 'First Light', artist: 'Reza' });
  equal(made.status, 201, 'the track was published');
  const rows = tableRows(env, 'signal_messages');
  equal(rows.length, 1, 'exactly one Signal row for one new track');
  const row = rows[0];
  equal(row.category, 'music', 'category is music');
  equal(row.status, 'active', 'delivered immediately, never left sitting as a draft');
  equal(row.importance, 'ambient', 'an automatic event stays quiet; only the operator raises the volume');
  equal(row.created_by, 'auto:golden_folder', 'attributed to the source, not to a person');
  equal(row.metadata, '{}', 'no presentation invented on the visitor`s behalf');
  equal(row.profile_id, null, 'no Star Profile attached');
  equal(row.state_version, 1, 'a fresh row is at version one');
  equal(row.published_at, row.created_at, 'publication is creation');
  equal(row.scheduled_at, null, 'not scheduled');
  equal(row.expires_at, row.published_at + AUTO_TTL, 'eligibility ends 24 hours after publication');
  equal(row.title, 'First Light', 'the title is the track title');
  assert(row.body.indexOf('First Light') > -1, 'the body names the track');
  assert(row.body.indexOf('Reza') > -1, 'the body names the artist');
  assert(/^[0-9a-f]{32}$/.test(row.id), 'the derived id keeps the shape every Signal id has');
  equal(row.audio_url, undefined, 'the Signal row has no audio column to leak into');
  assert(row.body.indexOf('example.com') === -1, 'the announcement never copies the audio URL');
  equal(row.id, await worker.signalEventId(env, 'golden_folder', made.data.track.id),
    'the id is derived from the source identity alone');

  const after = await call(env, '/signals/version');
  equal(Number(after.data.version), Number(before.data.version) + 1, 'the change counter moved exactly once');
  const feed = await call(env, '/signals/messages');
  const delivered = feed.data.messages.filter(m => m.id === row.id);
  equal(delivered.length, 1, 'the event reaches public delivery');
  equal(Object.keys(delivered[0]).sort().join(','),
    'automatic,body,category,expires_at,id,importance,metadata,profile_id,published_at,title,type',
    'the public payload keeps the shape the Notification Center already renders, plus ' +
    'the one field a visitor needs to know whether opening this may dismiss anything');
  equal(delivered[0].automatic, true, 'an announcement says so, because created_by is not public');
});

await test('events: the id is a function of source and source id, so a replayed event collides', async () => {
  const env = createEnv();
  const shape = { source: 'golden_folder', sourceId: 'gf-adagio', category: 'music', title: 'Adagio', body: 'Adagio is new.' };
  const first = await worker.autoSignalOf(env, shape);
  equal(first.error, undefined, 'a well-formed event is accepted');
  equal(first.actor, 'auto:golden_folder', 'the actor is the source, never a caller-supplied label');
  const again = await worker.autoSignalOf(env, Object.assign({}, shape, { title: 'Adagio (remaster)' }));
  equal(again.id, first.id, 'different text for the same source identity is the same event');
  const otherSource = await worker.autoSignalOf(env, Object.assign({}, shape, { source: 'podcast' }));
  assert(otherSource.id !== first.id, 'the same id under another source is another event');
  const otherTrack = await worker.autoSignalOf(env, Object.assign({}, shape, { sourceId: 'gf-ave-maria' }));
  assert(otherTrack.id !== first.id, 'a different track is a different event');
  assert(first.id !== 'gf-adagio', 'the source id is not reused as the event id');

  const twice = await env.DB.batch([
    worker.autoSignalStatement(env, first, SIG_NOW),
    worker.autoSignalStatement(env, first, SIG_NOW)
  ]);
  equal(twice[0].meta.changes, 1, 'the first statement inserts');
  equal(twice[1].meta.changes, 0, 'the replay collides instead of erroring');
  equal(tableRows(env, 'signal_messages').length, 1, 'a replay cannot announce the same event twice');
});

await test('events: the ingestion helper refuses anything that is not an approved automatic source', async () => {
  const env = createEnv();
  const ok = { source: 'golden_folder', sourceId: 'a'.repeat(32), category: 'music', title: 'A title', body: 'An announcement.' };
  equal((await worker.autoSignalOf(env, ok)).error, undefined, 'golden_folder is an approved source');
  equal((await worker.autoSignalOf(env, Object.assign({}, ok, {
    source: 'podcast', category: 'podcast'
  }))).error, undefined, 'podcast is approved and shares this one mechanism');
  equal((await worker.autoSignalOf(env, Object.assign({}, ok, { source: 'browser' }))).error,
    'source_unknown', 'a source outside the allowlist is refused');
  equal((await worker.autoSignalOf(env, Object.assign({}, ok, { category: 'breaking' }))).error,
    'category_unknown', 'an unknown category is refused');
  equal((await worker.autoSignalOf(env, { source: 'golden_folder', category: 'music', title: 'A title', body: 'An announcement.' })).error,
    'source_id_required', 'an event with no source identity is refused');
});

await test('events: event text keeps the Signal contract it already had', async () => {
  const env = createEnv();
  const ok = { source: 'golden_folder', sourceId: 'a'.repeat(32), category: 'music', title: 'A title', body: 'An announcement.' };
  equal((await worker.autoSignalOf(env, Object.assign({}, ok, { title: '   ' }))).error,
    'title_too_short', 'a blank title is refused');
  equal((await worker.autoSignalOf(env, Object.assign({}, ok, { body: 'ab' }))).error,
    'body_too_short', 'a two-character body is refused');
  equal((await worker.autoSignalOf(env, Object.assign({}, ok, { body: 42 }))).error,
    'body_must_be_string', 'a non-string body is refused before it reaches SQL');
  const spaced = await worker.autoSignalOf(env, Object.assign({}, ok, { title: '  Two   spaces  ' }));
  equal(spaced.title, 'Two spaces', 'whitespace collapses exactly as admin text does');
});

await test('events: administrative saves after publication never emit another Signal', async () => {
  const env = createEnv({ MUSIC_DOMAINS_ENABLED: '1' });
  const made = await addTrack(env, { title: 'First Light', artist: 'Reza' });
  const id = made.data.track.id;
  const events = () => tableRows(env, 'signal_messages').filter(r => r.created_by === 'auto:golden_folder').length;
  equal(events(), 1, 'the insertion itself announced once');

  const renamed = await call(env, '/admin/tracks/' + id, {
    method: 'PUT', origin: null, headers: adminAuth(), body: { title: 'First Light (reprise)' }
  });
  equal(renamed.status, 200, 'a title correction is a normal save');
  equal(events(), 1, 'a metadata update emits no new Signal');

  const replaced = await call(env, '/admin/tracks/' + id, {
    method: 'PUT', origin: null, headers: adminAuth(), body: { audio_url: 'https://example.com/audio/take-two.mp3' }
  });
  equal(replaced.status, 200, 'an audio replacement is a normal save');
  equal(replaced.data.track.audio_url, 'https://example.com/audio/take-two.mp3', 'the new audio is live');
  equal(events(), 1, 'a new audio URL is not a new publication');

  const domain = await call(env, '/admin/domain-classifications', {
    method: 'POST', origin: null, headers: adminAuth(), body: { operation: 'add', items: [{ id: id, domains: ['flow'] }] }
  });
  equal(domain.status, 200, 'the domain assignment applied');
  equal(events(), 1, 'a domain reassignment emits no new Signal');

  const ids = (await call(env, '/tracks', { ip: nextIp() })).data.tracks.map(t => t.id);
  const reordered = await call(env, '/admin/tracks/reorder', {
    method: 'POST', origin: null, headers: adminAuth(), body: { ids: ids.slice().reverse() }
  });
  equal(reordered.status, 200, 'the playlist reordered');
  equal(events(), 1, 'reordering emits no new Signal');

  const row = tableRows(env, 'signal_messages').filter(r => r.created_by === 'auto:golden_folder')[0];
  equal(row.state_version, 1, 'the announcement is left completely alone by an administrative save');
  equal(row.title, 'First Light', 'it keeps the text of the moment it announced');
  equal(row.published_at, row.created_at, 'publication time is still the insertion itself');
  equal(row.expires_at, row.published_at + AUTO_TTL,
    'and the 24-hour window is still measured from that publication, not from the saves');
});

await test('events: deleting a track withdraws its own Signal and nothing else', async () => {
  const env = createEnv();
  const a = await addTrack(env, { title: 'Aurora', artist: 'Nova' });
  const b = await addTrack(env, {
    title: 'Meridian', artist: 'Nova', audio_url: 'https://example.com/audio/meridian.mp3'
  });
  const echo = 'New in the Golden Folder: Aurora by Nova.';
  const manual = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', title: echo, body: echo }));
  equal(manual.status, 201, 'a manual message that says the same words is allowed');
  const idA = await worker.signalEventId(env, 'golden_folder', a.data.track.id);
  const idB = await worker.signalEventId(env, 'golden_folder', b.data.track.id);
  const before = tableRows(env, 'signal_messages').filter(r => r.id === idA)[0].state_version;

  const removed = await call(env, '/admin/tracks/' + a.data.track.id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(removed.status, 200, 'delete status');
  equal(removed.data.deleted, 1, 'the deletion count still counts the track, not the withdrawal');
  const rows = tableRows(env, 'signal_messages');
  equal(rows.filter(r => r.id === idA)[0].status, 'revoked', 'its own announcement was withdrawn');
  equal(rows.filter(r => r.id === idB)[0].status, 'active', 'another track`s announcement is untouched');
  equal(rows.filter(r => r.id === manual.data.message.id)[0].status, 'active',
    'a manual message with identical text survives the deletion');
  equal(rows.filter(r => r.id === idA)[0].state_version, before + 1, 'the withdrawal is a real state change');
  const feed = await call(env, '/signals/messages');
  assert(!feed.data.messages.some(m => m.id === idA), 'the withdrawn event left public delivery');
  assert(feed.data.messages.some(m => m.id === idB), 'the surviving event is still delivered');
  assert(feed.data.messages.some(m => m.id === manual.data.message.id), 'the manual message is still delivered');
  equal((await call(env, '/signals/messages/' + idA)).status, 404,
    'a withdrawn event answers like an unknown one');
});

await test('events: withdrawal is idempotent and not blocked by an admin hide', async () => {
  const env = createEnv();
  const made = await addTrack(env, { title: 'Vela', artist: 'Nova' });
  const id = await worker.signalEventId(env, 'golden_folder', made.data.track.id);
  const event = () => tableRows(env, 'signal_messages').filter(r => r.id === id)[0];
  const hidden = await sigAdmin(env, '/admin/signals/messages/' + id + '/transition', 'POST', { action: 'hide' });
  equal(hidden.status, 200, 'the operator hid the announcement');
  const version = event().state_version;

  const removed = await call(env, '/admin/tracks/' + made.data.track.id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(removed.status, 200, 'a hidden event does not block the deletion');
  equal(event().status, 'revoked', 'withdrawal reaches the row whatever state it was left in');
  const again = await call(env, '/admin/tracks/' + made.data.track.id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(again.data.deleted, 0, 'the repeat delete reports absence');
  equal(event().state_version, version + 1, 'the repeat delete did not touch the row again');

  const seeded = await call(env, '/admin/tracks/gf-adagio', {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(seeded.status, 200, 'a seeded track that predates events deletes normally');
  equal(seeded.data.deleted, 1, 'and still counts as one track');
  equal(tableRows(env, 'signal_messages').filter(r => r.status === 'revoked').length, 1,
    'no other row was touched by any of these deletions');
});

await test('events: when the Signal cannot be written the Track is not published either', async () => {
  const env = createEnv();
  env.__raw.exec('DROP TABLE signal_messages');
  const broken = await addTrack(env, { title: 'Orphan', artist: 'Nova' });
  equal(broken.status, 503, 'the batch failing is a server problem, not a silent success');
  equal(broken.data.error, 'signals_unavailable', 'and it is named honestly');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'the transaction rolled back, so no track survived it');
});

await test('events: the active ceiling refuses the pair instead of publishing a track nobody will hear about', async () => {
  const env = createEnv();
  for (let i = 0; i < 60; i += 1) {
    const made = await sigAdmin(env, '/admin/signals/messages', 'POST',
      sigMessage({ status: 'active', title: 'Busy ' + i }));
    equal(made.status, 201, 'filled the ceiling ' + i);
  }
  const blocked = await addTrack(env, { title: 'Parked', artist: 'Nova' });
  equal(blocked.status, 409, 'the ceiling is reported');
  equal(blocked.data.error, 'active_limit_reached', 'as an explicit limit, not as a generic failure');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'no track was left without its event');
  equal(tableRows(env, 'signal_messages').length, 60, 'and no row squeezed past the ceiling');
});

await test('events: legitimate punctuation survives the track and the Signal unchanged', async () => {
  const env = createEnv();
  const titles = [
    '<Adagio>', 'A < B > C', '<3', 'Requiem for <a> & “quoted”', 'آوا کهکشان', '🎧🎹 duo', 'nº 5, op. 63'
  ];
  for (const title of titles) {
    const made = await addTrack(env, { title: title, artist: 'Nova' });
    equal(made.status, 201, 'accepted as a track title: ' + title);
    equal(made.data.track.title, title, 'the playlist stored it verbatim: ' + title);
  }
  const rows = tableRows(env, 'signal_messages');
  equal(rows.length, titles.length, 'one announcement per new track');
  for (let i = 0; i < titles.length; i += 1) {
    equal(rows[i].title, titles[i], 'the Signal title is the track title, verbatim: ' + titles[i]);
  }
  const listing = await sigAdmin(env, '/admin/signals/messages');
  equal(listing.status, 200, 'the admin list reads back');
  equal(listing.data.items.filter(i => i.title === '<Adagio>').length, 1, 'angle brackets round-trip through admin');
  const feed = await call(env, '/signals/messages');
  equal(feed.data.messages.filter(m => m.title === '<3').length, 1, 'and through the public feed');
  equal(JSON.parse(JSON.stringify(rows.map(r => r.title))).join('|'), titles.join('|'),
    'nothing was escaped, entity-encoded or silently rewritten');
});

await test('events: what no renderer can display is refused on both surfaces alike', async () => {
  const env = createEnv();
  for (const title of ['Alert\u0000', 'bidi \u202e override', '\u001B escape']) {
    const track = await addTrack(env, { title: title, artist: 'Nova' });
    equal(track.status, 400, 'refused as a track title: ' + JSON.stringify(title));
    equal(track.data.error, 'title_invalid', 'with the track error code');
    const signal = await sigAdmin(env, '/admin/signals/messages', 'POST', sigMessage({ title: title }));
    equal(signal.status, 400, 'refused as a Signal title too: ' + JSON.stringify(title));
  }
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'no control-character title reached the playlist');
  equal(tableRows(env, 'signal_messages').length, 0, 'and none reached the Signals table');

  const surrogate = await addTrack(env, { title: 'x\ud800y', artist: 'Nova' });
  const stored = surrogate.status === 201 ? surrogate.data.track.title : '';
  assert(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(stored),
    'a lone surrogate never survives in a stored title, whatever layer caught it');
});

await test('events: a long title is excerpted for the Signal, never truncated in the playlist', async () => {
  const env = createEnv();
  const long = 'A'.repeat(160);
  const made = await addTrack(env, { title: long, artist: 'Nova' });
  equal(made.status, 201, 'the playlist ceiling still applies, not the Signal ceiling');
  equal(made.data.track.title.length, 160, 'the track keeps all 160 units');
  const row = tableRows(env, 'signal_messages')[0];
  equal(Array.from(row.title).length, 120, 'the Signal respects its own 120-codepoint ceiling');
  assert(row.title.endsWith('A'.repeat(119) + '…'), 'the excerpt is marked, not silently cut');
  assert(made.data.track.title.indexOf('…') === -1, 'the mark exists only in the announcement');
  const body = await addTrack(env, { title: 'B'.repeat(160), artist: 'C'.repeat(160) });
  equal(body.status, 201, 'a full-length title and artist still announce');
  assert(body.data.track.artist.length === 160, 'artist keeps its own ceiling');
  assert(Array.from(tableRows(env, 'signal_messages')[1].body).length <= 500,
    'and the announcement body stays inside the Signal body ceiling');
  const tooLong = await addTrack(env, { title: 'A'.repeat(161) });
  equal(tooLong.status, 400, 'the track ceiling is unchanged by all of this');
  equal(tooLong.data.error, 'title_too_long', 'title_too_long as before');
});

await test('events: excerpting cuts at a character boundary, never inside an emoji', async () => {
  const env = createEnv();
  const mixed = '\u{1F3A7}'.repeat(39) + 'a'.repeat(82);
  equal(mixed.length, 160, 'exactly at the playlist ceiling in UTF-16 units');
  equal(Array.from(mixed).length, 121, 'one codepoint past the Signal ceiling');
  const made = await addTrack(env, { title: mixed, artist: 'Nova' });
  equal(made.status, 201, 'the track published');
  const row = tableRows(env, 'signal_messages')[0];
  equal(row.title, '\u{1F3A7}'.repeat(39) + 'a'.repeat(80) + '…', 'the Signal excerpt is whole characters');
  assert(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(row.title), 'no orphan half of a pair was left behind');
  const zw = 'A' + String.fromCharCode(0x200B) + 'B';
  const zwsp = await addTrack(env, { title: zw, artist: 'Nova' });
  equal(zwsp.status, 201, 'a zero-width does not block the track');
  equal(zwsp.data.track.title, zw, 'the playlist keeps what it was given');
  equal(tableRows(env, 'signal_messages')[1].title, 'AB',
    'the Signal strips it, exactly as admin Signal text always has');
});

await test('events: without a salt the automatic path fails closed instead of inventing an id', async () => {
  const env = createEnv({ LETTER_SALT: null, ENVIRONMENT: 'production' });
  equal(await worker.signalEventId(env, 'golden_folder', 'a'.repeat(32)), null, 'no id, no guess');
  equal((await worker.autoSignalOf(env, {
    source: 'golden_folder', sourceId: 'a'.repeat(32), category: 'music', title: 'A title', body: 'An announcement.'
  })).error, 'salt_unavailable', 'the event itself is refused');
  const made = await addTrack(env, { title: 'Unanchored', artist: 'Nova' });
  equal(made.status, 503, 'the operator is told the publication could not be completed');
  equal(made.data.error, 'salt_unavailable', 'and why');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'no track was published without its event');
  equal(tableRows(env, 'signal_messages').length, 0, 'no un-anchored Signal exists to be found later');
  const blocked = await call(env, '/admin/tracks/gf-adagio', {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(blocked.status, 503, 'deletion cannot be completed blind either');
  equal(blocked.data.error, 'signals_unavailable', 'reported as the same outage');
  equal(blocked.data.deleted, 0, 'and it says plainly that nothing was deleted');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'the playlist is left exactly as it was');
});

await test('events: an announcement retires after 24 hours without anyone withdrawing it', async () => {
  const env = createEnv();
  const made = await addTrack(env, { title: 'Brief', artist: 'Nova' });
  const id = await worker.signalEventId(env, 'golden_folder', made.data.track.id);
  const row = tableRows(env, 'signal_messages').filter(r => r.id === id)[0];
  equal(row.expires_at, row.published_at + AUTO_TTL, 'the window is 24 hours from publication');
  ageSignal(env, id, 'expires_at', row.published_at - 1);
  const feed = await call(env, '/signals/messages');
  assert(!feed.data.messages.some(m => m.id === id), 'a past window is not delivered');
  equal((await call(env, '/signals/messages/' + id)).status, 404, 'nor fetched by id');
  const listed = await sigAdmin(env, '/admin/signals/messages');
  const shown = listed.data.items.filter(i => i.id === id)[0];
  equal(shown.status, 'active', 'the row was never rewritten, only its window closed');
  equal(shown.expired, true, 'and the admin list says it expired');
  equal(shown.eligible, false, 'with the public answer, not a guess');
  equal(shown.created_by, 'auto:golden_folder', 'still attributable to the track that made it');
  const removed = await call(env, '/admin/tracks/' + made.data.track.id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(removed.status, 200, 'deleting the track afterwards still works');
  equal(tableRows(env, 'signal_messages').filter(r => r.id === id)[0].status, 'revoked',
    'and the withdrawal is not blocked by an expiry it never needed');
});

await test('events: a replayed event collides, a genuinely repeated publication announces again', async () => {
  const env = createEnv();
  const one = await addTrack(env, { title: 'Twice', artist: 'Nova' });
  const two = await addTrack(env, { title: 'Twice', artist: 'Nova' });
  equal(one.status, 201, 'first submission');
  equal(two.status, 201, 'second submission');
  assert(one.data.track.id !== two.data.track.id,
    'the playlist has no natural key, so a resubmitted form is a second track');
  const rows = tableRows(env, 'signal_messages');
  equal(rows.length, 2, 'and each publication has its own event');
  assert(rows[0].id !== rows[1].id, 'the two events have two ids');
  const replay = await env.DB.batch([worker.autoSignalStatement(env, {
    id: rows[0].id, title: rows[0].title, body: rows[0].body, category: 'music', actor: 'auto:golden_folder'
  }, SIG_NOW)]);
  equal(replay[0].meta.changes, 0, 'replaying the first event against itself adds nothing');
  const del = await call(env, '/admin/tracks/' + one.data.track.id, {
    method: 'DELETE', origin: null, headers: adminAuth()
  });
  equal(del.status, 200, 'deleting the first track');
  const after = tableRows(env, 'signal_messages');
  equal(after.filter(r => r.status === 'revoked').length, 1, 'withdrew exactly one event');
  equal(after.filter(r => r.status === 'active').length, 1, 'the other is still live');
});

/* Filling the Galaxy is the only way to reach the ceiling, and the ceiling is a
 * count, so these tests need real rows. State that an operator's action cannot
 * produce but a clock can — an expired window, a stored status — is moved with
 * the same direct-update helper the expiry tests already use. */
async function fillSignals(env, count) {
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const made = await sigAdmin(env, '/admin/signals/messages', 'POST',
      sigMessage({ status: 'active', title: 'Fill ' + i }));
    equal(made.status, 201, 'filled a slot ' + i);
    ids.push(made.data.message.id);
  }
  return ids;
}

function retireSignals(env, at) {
  env.__raw.prepare('UPDATE signal_messages SET expires_at = ?').run(at);
}

function retireSomeSignals(env, at, count) {
  env.__raw.prepare('UPDATE signal_messages SET expires_at = ? WHERE id IN ' +
    "(SELECT id FROM signal_messages WHERE status = 'active' AND expires_at IS NULL LIMIT ?)").run(at, count);
}

function restateSignals(env, status) {
  env.__raw.prepare('UPDATE signal_messages SET status = ?').run(status);
}

function restateSomeSignals(env, status, count) {
  env.__raw.prepare('UPDATE signal_messages SET status = ? WHERE id IN ' +
    "(SELECT id FROM signal_messages WHERE status = 'active' LIMIT ?)").run(status, count);
}

const eligibleRows = env => tableRows(env, 'signal_messages')
  .filter(r => r.status === 'active' && (r.expires_at === null || r.expires_at > SIG_NOW)).length;

await test('events: an expired announcement frees the slot it was holding', async () => {
  const env = createEnv();
  const first = await addTrack(env, { title: 'Dusk', artist: 'Nova' });
  equal(first.status, 201, 'the track published with its event');
  await fillSignals(env, 59);
  equal(tableRows(env, 'signal_messages').length, 60, 'sixty stored rows, the ceiling exactly');
  retireSignals(env, SIG_NOW - 1);
  const feed = await call(env, '/signals/messages');
  equal(feed.data.messages.length, 0, 'none of them is delivered any more');
  equal(eligibleRows(env), 0, 'and none of them is eligible');

  const second = await addTrack(env, { title: 'Dawn', artist: 'Nova' });
  equal(second.status, 201, 'a closed window does not reserve a Galaxy slot');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS + 2, 'the track really was written');
  equal(tableRows(env, 'signal_messages').length, 61, 'with exactly one new event beside the retired ones');
  const after = await call(env, '/signals/messages');
  equal(after.data.messages.length, 1, 'and only the new event reaches the Galaxy');
});

await test('events: a hidden announcement holds no Galaxy slot', async () => {
  const env = createEnv();
  await fillSignals(env, 60);
  restateSignals(env, 'hidden');
  equal(eligibleRows(env), 0, 'nothing is active any more, and nothing is delivered');
  const made = await addTrack(env, { title: 'Behind The Curtain', artist: 'Nova' });
  equal(made.status, 201, 'sixty withheld rows do not block a publication');
  const feed = await call(env, '/signals/messages');
  equal(feed.data.messages.length, 1, 'the Galaxy shows only the new event');
});

await test('events: a revoked announcement holds no Galaxy slot', async () => {
  const env = createEnv();
  await fillSignals(env, 60);
  restateSignals(env, 'revoked');
  const made = await addTrack(env, { title: 'After The Recall', artist: 'Nova' });
  equal(made.status, 201, 'withdrawal is terminal, but it is not a reservation');
  equal(tableRows(env, 'signal_messages').length, 61, 'the withdrawn rows stay behind as history');
  const again = await addTrack(env, { title: 'And Again', artist: 'Nova' });
  equal(again.status, 201, 'and they never come back to take capacity');
});

await test('events: genuinely eligible announcements still cap at sixty', async () => {
  const env = createEnv();
  const ids = await fillSignals(env, 60);
  equal(eligibleRows(env), 60, 'every row is active inside its window');
  const blocked = await addTrack(env, { title: 'Parked', artist: 'Nova' });
  equal(blocked.status, 409, 'the cap still caps');
  equal(blocked.data.error, 'active_limit_reached', 'and says which cap');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'the refused publication wrote no track');
  equal(tableRows(env, 'signal_messages').length, 60, 'and wrote no orphan event either');

  ageSignal(env, ids[0], 'expires_at', SIG_NOW - 1);
  equal(eligibleRows(env), 59, 'closing one window frees one slot');
  const opened = await addTrack(env, { title: 'One Slot Freed', artist: 'Nova' });
  equal(opened.status, 201, 'and the next publication takes it');
});

await test('events: an automatic announcement releases its own slot at the end of its day', async () => {
  const env = createEnv();
  const first = await addTrack(env, { title: 'Nightwatch', artist: 'Nova' });
  equal(first.status, 201, 'the publication took a slot');
  const auto = tableRows(env, 'signal_messages').filter(r => r.created_by === 'auto:golden_folder')[0];
  equal(auto.expires_at - auto.published_at, AUTO_TTL, 'and its window is exactly 24 hours');

  await fillSignals(env, 59);
  equal(eligibleRows(env), 60, 'the Galaxy is now exactly full');
  const blocked = await addTrack(env, { title: 'Locked Out', artist: 'Nova' });
  equal(blocked.status, 409, 'so a new track is refused');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS + 1, 'with nothing half-published');

  // The day passing is the only thing that happens here: no operator action, no cleanup job.
  ageSignal(env, auto.id, 'expires_at', SIG_NOW - 1);
  equal(eligibleRows(env), 59, 'the announcement stopped holding a slot by itself');

  const second = await addTrack(env, { title: 'Daylight', artist: 'Nova' });
  equal(second.status, 201, 'and the next publication goes through');
  equal(eligibleRows(env), 60, 'back to exactly full, with the retired row still not counted');
  equal(tableRows(env, 'signal_messages').length, 61, 'sixty-one stored rows: nothing was deleted to free space');

  const feed = await call(env, '/signals/messages');
  equal(feed.data.messages.filter(m => m.id === auto.id).length, 0, 'the retired announcement is not delivered');
  equal((await call(env, '/signals/messages/' + auto.id)).status, 404, 'nor fetched by id');
  equal(tableRows(env, 'signal_messages').filter(r => r.id === auto.id)[0].status, 'active',
    'a public read stays read-only: the closed window is not rewritten by the clock');
  equal(eligibleRows(env), 60, 'and it holds no slot either way, before or after the reads');
});

await test('events: capacity counts the eligible subset, not the stored total', async () => {
  const env = createEnv();
  await fillSignals(env, 60);
  restateSomeSignals(env, 'hidden', 20);
  restateSomeSignals(env, 'revoked', 10);
  retireSomeSignals(env, SIG_NOW - 1, 10);
  equal(eligibleRows(env), 20, 'twenty of the sixty are still something a visitor could see');
  await fillSignals(env, 40);
  equal(tableRows(env, 'signal_messages').length, 100, 'one hundred stored rows');
  equal(eligibleRows(env), 60, 'and exactly sixty of them eligible');

  const blocked = await addTrack(env, { title: 'Squeezed Out', artist: 'Nova' });
  equal(blocked.status, 409, 'the cap applies to the eligible sixty, not to the stored hundred');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'nothing was published');

  retireSomeSignals(env, SIG_NOW - 1, 1);
  const made = await addTrack(env, { title: 'Room At Last', artist: 'Nova' });
  equal(made.status, 201, 'retiring one more row is enough');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS + 1, 'and the track really is there');
});

await test('events: the administrative ceiling follows the same capacity rule', async () => {
  const env = createEnv();
  const ids = await fillSignals(env, 60);
  const refused = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', title: 'One Too Many' }));
  equal(refused.status, 409, 'a full Galaxy refuses the manual path as it always did');
  equal(refused.data.error, 'active_limit_reached', 'with the same answer');

  ageSignal(env, ids[0], 'expires_at', SIG_NOW - 1);
  const allowed = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', title: 'Borrowed Slot' }));
  equal(allowed.status, 201, 'and it hands a slot back on the same terms the automatic path uses');

  const draft = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'draft', title: 'Not Published' }));
  equal(draft.status, 201, 'a draft never needed a slot');
});

await test('events: the publication reads nothing after the transaction and answers from what it wrote', async () => {
  const env = createEnv();
  const issued = [];
  const realPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    issued.push(sql);
    return realPrepare(sql);
  };

  const made = await addTrack(env, { title: 'No Reread', artist: 'Nova', tags: 'Ambient, Deep, ambient' });
  equal(made.status, 201, 'the track published');
  assert(!issued.some(s => /DELETE FROM tracks/i.test(s)), 'no compensating delete was needed at any point');

  const wrote = issued.findIndex(s => /INSERT INTO tracks/i.test(s));
  assert(wrote !== -1, 'the track INSERT ran');
  assert(!issued.slice(wrote + 1).some(s => /^\s*SELECT\b/i.test(s)),
    'nothing at all is read after the batch, so no post-transaction round trip can fail and make the answer ambiguous');

  const stored = tableRows(env, 'tracks').filter(r => r.id === made.data.track.id)[0];
  assert(stored, 'the row is really there');
  equal(made.data.track.title, stored.title, 'title is what was stored');
  equal(made.data.track.artist, stored.artist, 'artist is what was stored');
  equal(made.data.track.audio_url, stored.audio_url, 'audio_url is what was stored');
  equal(made.data.track.artwork_url, stored.artwork_url, 'artwork_url is what was stored');
  equal(made.data.track.duration, Number(stored.duration), 'duration is what was stored');
  equal(made.data.track.position, Number(stored.position), 'position is what was stored');
  equal(made.data.track.created_at, Number(stored.created_at), 'created_at is what was stored');
  equal(made.data.track.updated_at, Number(stored.updated_at), 'updated_at is what was stored');
  equal(JSON.stringify(made.data.track.tags), stored.tags, 'tags are returned parsed, exactly as a read row would be');
  assert(Array.isArray(made.data.track.tags) && made.data.track.tags.length === 2,
    'and the duplicated tag was still normalised away by the same validator');
});

await test('events: a batch that fails answers 503 and has published nothing', async () => {
  const env = createEnv();
  const realBatch = env.DB.batch.bind(env.DB);
  env.DB.batch = () => Promise.reject(new Error('injected: D1 unavailable'));

  const failed = await addTrack(env, { title: 'Never Half', artist: 'Nova' });
  equal(failed.status, 503, 'the error boundary answers a server problem, not a success');
  equal(failed.data.error, 'unavailable', 'and names it as the general unavailability it is');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS, 'no track row was written');
  equal(tableRows(env, 'signal_messages').length, 0, 'and no event row was written before it either');
  const feed = await call(env, '/signals/messages');
  equal(feed.data.messages.length, 0, 'and the Galaxy has nothing to show for the attempt');

  // The same answer now always means the same thing: because both halves live in
  // one statement pair, a 503 can never accompany a track that was published.
  env.DB.batch = realBatch;
  const recovered = await addTrack(env, { title: 'Retried Safely', artist: 'Nova' });
  equal(recovered.status, 201, 'the operator can retry the same form');
  equal(tableRows(env, 'tracks').length, SEEDED_TRACKS + 1, 'once, and the pair is complete');
  equal(tableRows(env, 'signal_messages').length, 1, 'with exactly one announcement for it');
});

await test('events: the gate publishes a track only beside an eligible event that it owns', async () => {
  const env = createEnv();
  const source = 'g'.repeat(32);
  const event = await worker.autoSignalOf(env, {
    source: 'golden_folder', sourceId: source, category: 'music',
    title: 'Gated', body: 'A gated publication.'
  });
  assert(!event.error, 'the event validates: ' + event.error);

  let n = 0;
  const statements = () => worker.autoTrackPublicationStatements(env, event, {
    id: ('0000000000000000000000000000000' + (++n)),
    title: 'Gated',
    artist: 'Nova',
    audio_url: 'https://example.com/audio/gated.mp3',
    artwork_url: null,
    duration: 222,
    tags: '[]',
    position: 99,
    created_at: SIG_NOW,
    updated_at: SIG_NOW
  });
  const trackCount = () => tableRows(env, 'tracks').length;
  const moveTo = (status, expires) => env.__raw
    .prepare('UPDATE signal_messages SET status = ?, expires_at = ?, created_by = ? WHERE id = ?')
    .run(status, expires, event.actor, event.id);

  const fresh = await env.DB.batch(statements());
  equal(fresh[0].meta.changes, 1, 'the event wrote');
  equal(fresh[1].meta.changes, 1, 'the gated track wrote beside it');
  equal(trackCount(), SEEDED_TRACKS + 1, 'one track');

  moveTo('revoked', SIG_NOW + AUTO_TTL);
  const withdrawn = await env.DB.batch(statements());
  equal(withdrawn[0].meta.changes, 0, 'a withdrawn event is not written twice');
  equal(withdrawn[1].meta.changes, 0, 'and it does not license a new track');
  equal(trackCount(), SEEDED_TRACKS + 1, 'nothing was published');

  moveTo('hidden', SIG_NOW + AUTO_TTL);
  equal((await env.DB.batch(statements()))[1].meta.changes, 0, 'a withheld event gates it too');

  moveTo('active', SIG_NOW - 1);
  equal((await env.DB.batch(statements()))[1].meta.changes, 0, 'an event whose window closed gates it');

  env.__raw.prepare('UPDATE signal_messages SET expires_at = ?, created_by = ? WHERE id = ?')
    .run(SIG_NOW + AUTO_TTL, 'admin', event.id);
  equal((await env.DB.batch(statements()))[1].meta.changes, 0,
    'a row some other author holds does not license this source');

  env.__raw.prepare('UPDATE signal_messages SET created_by = ? WHERE id = ?').run(event.actor, event.id);
  const replay = await env.DB.batch(statements());
  equal(replay[0].meta.changes, 0, 'the pre-existing event collides instead of duplicating');
  equal(replay[1].meta.changes, 1, 'but it is eligible and owned, so the track publishes beside it');
  equal(trackCount(), SEEDED_TRACKS + 2, 'and that is the only pair the gate ever let through');
  equal(tableRows(env, 'signal_messages').length, 1, 'still exactly one event row for one event');
});

/* ---------------- visitor identity: minting, transfer, dismissal ---------------- */

/* A device in these tests is a token plus the network it comes from, which is the
 * whole of what the Worker can see. The helper always speaks the Visitor scheme, so
 * a call that forgets a credential proves the route refuses it rather than silently
 * acting as somebody else. */
function visitorCall(env, path, opts = {}) {
  const { token, method = 'POST', body = {}, ip, headers = {} } = opts;
  return call(env, path, {
    method,
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
    ip,
    headers: Object.assign(token ? { Authorization: 'Visitor ' + token } : {}, headers)
  });
}

async function issueVisitor(env, ip) {
  const made = await visitorCall(env, '/signals/visitor', { ip });
  equal(made.status, 201, 'a first call mints an identity');
  assert(/^[0-9a-f]{64}$/.test(made.data.visitor_token), 'the credential is 64 hex characters');
  assert(/^[0-9a-f]{32}$/.test(made.data.identity_id), 'the principal is a separate, shorter, opaque id');
  return made.data;
}

function autoIds(env) {
  return tableRows(env, 'signal_messages').filter(r => r.created_by === 'auto:golden_folder').map(r => r.id);
}

async function announce(env, title) {
  const before = autoIds(env);
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const made = await addTrack(env, { title: title, audio_url: 'https://example.com/audio/' + slug + '.mp3' });
  equal(made.status, 201, 'the publication of ' + title + ' went through');
  const fresh = autoIds(env).filter(id => before.indexOf(id) === -1);
  equal(fresh.length, 1, 'and it announced itself exactly once');
  return fresh[0];
}

async function deliveredIds(env, token) {
  const feed = await visitorCall(env, '/signals/messages', { token: token, method: 'GET' });
  equal(feed.status, 200, 'the feed answers');
  return feed.data.messages.map(m => m.id);
}

async function dismiss(env, token, id) {
  return visitorCall(env, '/signals/visitor/dismiss', { token: token, body: { id: id } });
}

await test('visitor: each device is minted once, and only the keyed hash of its credential is stored', async () => {
  const env = createEnv();
  const first = await issueVisitor(env, '198.51.100.11');
  const second = await issueVisitor(env, '198.51.100.12');
  assert(first.visitor_token !== second.visitor_token, 'two devices never receive the same credential');
  assert(first.identity_id !== second.identity_id, 'and they are not the same visitor');
  assert(first.visitor_token !== first.identity_id, 'a credential is not the principal wearing it');

  const renew = await visitorCall(env, '/signals/visitor', { token: first.visitor_token, ip: '198.51.100.11' });
  equal(renew.status, 200, 'presenting a credential that resolves renews instead of minting');
  equal(renew.data.renewed, true, 'and the answer says so');
  equal(renew.data.identity_id, first.identity_id, 'the same identity comes back');
  equal(renew.data.visitor_token, undefined, 'a renew hands out no credential to match the one already held');
  equal(tableRows(env, 'signal_visitors').length, 2, 'so a chatty client cannot grow the principal table');

  const hashFirst = await worker.visitorTokenHash(first.visitor_token, TEST_SALT);
  const hashSecond = await worker.visitorTokenHash(second.visitor_token, TEST_SALT);
  const rows = tableRows(env, 'signal_visitor_credentials');
  equal(rows.length, 2, 'one credential row per device, renewals included');
  assert(rows.every(r => r.credential_hash === hashFirst || r.credential_hash === hashSecond),
    'the stored keys are exactly the hashes of the tokens that were handed out');
  assert(rows.every(r => r.credential_hash !== first.visitor_token && r.credential_hash !== second.visitor_token),
    'and not one of them holds a bearer token itself');
  assert(hashFirst !== await worker.visitorCodeHash(first.visitor_token, TEST_SALT),
    'the visitor domain and the transfer domain are separate hash spaces');

  // The requirement this exists to satisfy: identity is not a function of address.
  const sameNetA = await issueVisitor(env, '198.51.100.99');
  const sameNetB = await issueVisitor(env, '198.51.100.99');
  assert(sameNetA.identity_id !== sameNetB.identity_id, 'one network is not one visitor');
  assert(sameNetA.visitor_token !== sameNetB.visitor_token, 'and no credential is derived from the address either');
  assert(sameNetA.visitor_token.indexOf('198.51.100.99') === -1, 'a credential contains no trace of it');
  const stored = tableRows(env, 'signal_visitor_credentials');
  assert(stored.every(r => r.issuer_hash === null || /^[0-9a-f]{64}$/.test(r.issuer_hash)),
    'where an abuse bucket is recorded it is a keyed one, never an address in the clear');
});

await test('visitor: dismissing an announcement hides it for that identity and for nobody else', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const me = await issueVisitor(env, '198.51.100.21');
  const other = await issueVisitor(env, '198.51.100.22');

  assert((await deliveredIds(env, me.visitor_token)).indexOf(id) >= 0, 'it is in the sky to begin with');
  const answer = await dismiss(env, me.visitor_token, id);
  equal(answer.status, 202, 'the dismissal is accepted');
  equal(answer.data.ok, true, 'and the whole answer is that');
  equal(Object.keys(answer.data).sort().join(','), 'ok,server_time',
    'nothing in it reports what became of the message');

  equal((await deliveredIds(env, me.visitor_token)).indexOf(id), -1, 'this visitor is never shown it again');
  assert((await deliveredIds(env, other.visitor_token)).indexOf(id) >= 0, 'the next visitor still is');
  assert((await deliveredIds(env, null)).indexOf(id) >= 0, 'and so is a reader with no credential at all');

  const kept = tableRows(env, 'signal_visitor_dismissals');
  equal(kept.length, 1, 'one record, for the identity that asked');
  equal(kept[0].identity_id, me.identity_id, 'and it is keyed to the principal, not to a device or an address');
  equal(kept[0].signal_id, id, 'pointing at the announcement, not at its text');

  // A reload is not a new visitor: the tab forgets, the identity does not.
  const afterReload = await visitorCall(env, '/signals/visitor', { token: me.visitor_token, ip: '198.51.100.21' });
  equal(afterReload.data.identity_id, me.identity_id, 'the same identity answers after a refresh');
  equal(afterReload.data.dismissed_count, 1, 'and it remembers one dismissal');
  equal((await deliveredIds(env, me.visitor_token)).indexOf(id), -1, 'so the reload still does not show it');
});

await test('visitor: a transferred identity carries its dismissals onto the next device', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const phone = await issueVisitor(env, '198.51.100.31');
  equal((await dismiss(env, phone.visitor_token, id)).status, 202, 'the phone dismissed it');

  const exported = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(exported.status, 201, 'the phone exports deliberately, on request');
  assert(/^[0-9a-f]{32}$/.test(exported.data.transfer_code), 'the ticket is a short opaque code');
  assert(exported.data.transfer_code !== phone.visitor_token, 'a ticket is not a credential, so a QR is safe to photograph');
  equal(exported.data.expires_at - exported.data.server_time, 300, 'and it lives exactly five minutes by design');

  const tablet = await issueVisitor(env, '198.51.100.32');
  assert((await deliveredIds(env, tablet.visitor_token)).indexOf(id) >= 0, 'the tablet had never dismissed anything');
  const imported = await visitorCall(env, '/signals/visitor/import', {
    token: tablet.visitor_token, body: { transfer_code: exported.data.transfer_code }
  });
  equal(imported.status, 200, 'the tablet accepts the ticket');
  equal(imported.data.identity_id, phone.identity_id, 'and now wears the phone identity');
  equal(imported.data.visitor_token, null, 'a device that already held a credential is not issued a second one');
  equal(imported.data.dismissed_count, 1, 'with the dismissal already attached');
  equal((await deliveredIds(env, tablet.visitor_token)).indexOf(id), -1, 'so the announcement is already hidden here');
  equal((await deliveredIds(env, phone.visitor_token)).indexOf(id), -1, 'and nothing was taken off the phone');

  const outsider = await issueVisitor(env, '198.51.100.33');
  assert((await deliveredIds(env, outsider.visitor_token)).indexOf(id) >= 0,
    'a third visitor is untouched by what these two transferred between themselves');
});

await test('visitor: a device with nothing to present can still accept a ticket', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const phone = await issueVisitor(env, '198.51.100.41');
  await dismiss(env, phone.visitor_token, id);
  const exported = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal((await dismiss(env, phone.visitor_token, id)).status, 202, 'a second click is answered the same way');

  // This is the ordinary case: a new handset with empty storage and a QR to scan.
  const fresh = await visitorCall(env, '/signals/visitor/import', {
    body: { transfer_code: exported.data.transfer_code }
  });
  equal(fresh.status, 200, 'the ticket alone authorises the import, because holding it is the proof');
  assert(/^[0-9a-f]{64}$/.test(fresh.data.visitor_token), 'and the device is issued its own credential in the same call');
  equal(fresh.data.identity_id, phone.identity_id, 'wearing the identity that was handed over');
  equal(fresh.data.dismissed_count, 1, 'with exactly the dismissals that came with it');
  equal((await deliveredIds(env, fresh.data.visitor_token)).indexOf(id), -1, 'so the sky is already as they left it');
  const rows = tableRows(env, 'signal_visitor_dismissals');
  equal(rows.length, 1, 'and the repeated click on the phone never became a second record');
});

await test('visitor: manual Signals sit outside the dismissal rule entirely', async () => {
  const env = createEnv();
  const manual = await sigAdmin(env, '/admin/signals/messages', 'POST',
    sigMessage({ status: 'active', title: 'Housekeeping', created_by: 'Reza' }));
  equal(manual.status, 201, 'the operator published a message themselves');
  const auto = await announce(env, 'Nightwatch');
  const visitor = await issueVisitor(env, '198.51.100.51');

  const answer = await dismiss(env, visitor.visitor_token, manual.data.message.id);
  equal(answer.status, 202, 'the click is answered exactly as though it had worked');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'but nothing was recorded against it');
  assert((await deliveredIds(env, visitor.visitor_token)).indexOf(manual.data.message.id) >= 0,
    'and the operator message keeps being delivered to this visitor forever');

  equal((await dismiss(env, visitor.visitor_token, auto)).status, 202, 'an automatic one is accepted identically');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 1, 'and that is the only row there is');
});

await test('visitor: an announcement that has ended its own lifecycle never accumulates a dismissal', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const visitor = await issueVisitor(env, '198.51.100.52');
  const unknown = '0123456789abcdef0123456789abcdef';

  for (const [state, label] of [['revoked', 'withdrawn'], ['hidden', 'withheld'], ['expired', 'retired'],
    ['draft', 'unpublished'], ['scheduled', 'not yet published']]) {
    env.__raw.prepare('UPDATE signal_messages SET status = ? WHERE id = ?').run(state, id);
    if (state === 'scheduled') {
      env.__raw.prepare('UPDATE signal_messages SET scheduled_at = ? WHERE id = ?').run(SIG_NOW + 3600, id);
    }
    equal((await dismiss(env, visitor.visitor_token, id)).status, 202, label + ' answers the same way');
    equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'and ' + label + ' records nothing');
  }
  equal((await dismiss(env, visitor.visitor_token, unknown)).status, 202, 'so does an id that was never a message');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'which records nothing either');
  equal((await visitorCall(env, '/signals/visitor/dismiss', {
    token: visitor.visitor_token, body: { id: unknown, extra: 'ignored' }
  })).status, 202, 'and unknown fields change nothing about that');
  env.__raw.prepare("UPDATE signal_messages SET status = 'active', scheduled_at = NULL WHERE id = ?").run(id);
  equal((await dismiss(env, visitor.visitor_token, id)).status, 202, 'the same id is dismissable once it is live again');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 1, 'and now the record exists');
  let refused = false;
  try {
    env.__raw.prepare('INSERT INTO signal_visitor_dismissals (identity_id, signal_id, dismissed_at) VALUES (?,?,?)')
      .run(visitor.identity_id, unknown, SIG_NOW);
  } catch (e) { refused = true; }
  assert(refused, 'the storage itself refuses a dismissal pointing at nothing, so the uniform answer is not a way to fill the table');
});

await test('visitor: a dismissal moves nothing in the shared catalogue', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  await fillSignals(env, 59);
  equal(eligibleRows(env), 60, 'the Galaxy is exactly full');
  const before = await call(env, '/signals/version');
  const row = tableRows(env, 'signal_messages').find(r => r.id === id);
  const snapshot = JSON.stringify(row);
  const visitor = await issueVisitor(env, '198.51.100.61');

  equal((await dismiss(env, visitor.visitor_token, id)).status, 202, 'one visitor hides one announcement');

  equal(JSON.stringify(tableRows(env, 'signal_messages').find(r => r.id === id)), snapshot,
    'not one column of the message moved');
  const after = await call(env, '/signals/version');
  equal(Number(after.data.version), Number(before.data.version),
    'and the global change counter did not move, so nobody else refetches because of this click');
  equal(eligibleRows(env), 60, 'the hidden row still occupies its slot: one visitor hiding a message frees nothing');
  const refused = await addTrack(env, { title: 'Locked Out', audio_url: 'https://example.com/audio/locked-out.mp3' });
  equal(refused.status, 409, 'so the sixty-slot ceiling still refuses a new publication for everybody');
  const list = await sigAdmin(env, '/admin/signals/messages');
  equal(list.status, 200, 'the operator can still read the catalogue');
  assert(JSON.stringify(list.data).toLowerCase().indexOf('dismiss') === -1,
    'and it carries no trace of any visitor action anywhere in the payload');
});

await test('visitor: a second device learns of a dismissal that the global counter cannot report', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const phone = await issueVisitor(env, '198.51.100.71');
  const before = await visitorCall(env, '/signals/version', { token: phone.visitor_token, method: 'GET' });
  equal(before.data.visitor.dismissed_count, 0, 'a polling device starts from nothing dismissed');
  equal(before.data.visitor.dismissal_version, 0, 'with a zero marker');
  const catalogue = Number(before.data.version);

  equal((await dismiss(env, phone.visitor_token, id)).status, 202, 'the phone dismisses');
  const after = await visitorCall(env, '/signals/version', { token: phone.visitor_token, method: 'GET' });
  equal(Number(after.data.version), catalogue, 'the catalogue counter is unchanged');
  equal(after.data.visitor.dismissed_count, 1, 'but the per-identity tuple moved, which is what a poll compares');
  assert(after.data.visitor.dismissal_version > 0, 'and its marker is a real timestamp');

  const exported = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  const tablet = await visitorCall(env, '/signals/visitor/import', {
    body: { transfer_code: exported.data.transfer_code }
  });
  assert(/^[0-9a-f]{64}$/.test(tablet.data.visitor_token), 'a second device joins with its own credential');
  const theirs = await visitorCall(env, '/signals/version', { token: tablet.data.visitor_token, method: 'GET' });
  equal(theirs.data.visitor.dismissed_count, 1, 'and it is told the same number on its very first poll');
  const anon = await visitorCall(env, '/signals/version', { method: 'GET' });
  equal(anon.data.visitor, undefined, 'a caller without a credential sees none of this, exactly as before');
  assert((await deliveredIds(env, tablet.data.visitor_token)).indexOf(id) === -1,
    'which is not merely metadata: the second device stops being served the row it never saw');
});

await test('visitor: a transfer ticket works once and cannot be guessed, reused or tampered with', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const phone = await issueVisitor(env, '198.51.100.81');
  await dismiss(env, phone.visitor_token, id);
  const exported = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  const code = exported.data.transfer_code;

  for (const bad of [undefined, null, '', '   ', 123, {}, [], true, 'zz'.repeat(16), 'a'.repeat(31),
    'a'.repeat(33), 'a'.repeat(32) + 'a']) {
    const refused = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: bad } });
    equal(refused.status, 400, 'a malformed ticket is refused');
    equal(refused.data.error, 'invalid_transfer', 'with the same answer an invented one gets');
  }
  const invented = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: 'f'.repeat(32) } });
  equal(invented.status, 400, 'a well-formed ticket that was never issued is refused');
  equal(invented.data.error, 'invalid_transfer', 'and it is indistinguishable from a malformed one');

  const spent = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: code } });
  equal(spent.status, 200, 'the real ticket works once');
  const bound = tableRows(env, 'signal_visitor_credentials').filter(r => r.identity_id === spent.data.identity_id).length;
  equal(bound, 2, 'the phone and the device that just claimed the ticket carry that identity, and only those two');
  const replay = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: code } });
  equal(replay.status, 400, 'and never twice');
  equal(replay.data.error, invented.data.error, 'a spent ticket answers exactly like an invented one');
  equal(tableRows(env, 'signal_visitors').length, 1, 'a replay minted no identity: the visitor table still holds only the phone');
  equal(tableRows(env, 'signal_visitor_credentials').filter(r => r.identity_id === spent.data.identity_id).length, bound,
    'a replay bound no device either, which is the whole reason the spend decides the request before anything is written');

  const second = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  env.__raw.prepare('UPDATE signal_visitor_transfers SET expires_at = ? WHERE code_hash = ?')
    .run(SIG_NOW - 1, await worker.visitorCodeHash(second.data.transfer_code, TEST_SALT));
  const stale = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: second.data.transfer_code } });
  equal(stale.status, 400, 'a ticket that has aged out is refused');
  equal(stale.data.error, 'invalid_transfer', 'again with no clue about which of the three it was');
  equal(tableRows(env, 'signal_visitor_credentials').length, 2,
    'and none of these attempts bound a single extra device');
});

await test('visitor: a ticket lives exactly five minutes on the server clock, and the expiry edge is exclusive', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.101');
  const setExpiry = async (code, at) => {
    env.__raw.prepare('UPDATE signal_visitor_transfers SET expires_at = ? WHERE code_hash = ?')
      .run(at, await worker.visitorCodeHash(code, TEST_SALT));
  };

  const first = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(first.status, 201, 'a ticket is issued');
  equal(first.data.expires_at - first.data.server_time, 300, 'with a lifetime of exactly 300 seconds');

  const second = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(second.status, 201, 'a second ticket is issued');
  await setExpiry(second.data.transfer_code, Math.floor(Date.now() / 1000) + 299);
  const nearly = await visitorCall(env, '/signals/visitor/import', { token: phone.visitor_token, body: { transfer_code: second.data.transfer_code } });
  equal(nearly.status, 200, 'with 299 seconds left it still redeems');

  const third = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(third.status, 201, 'a third ticket is issued');
  await setExpiry(third.data.transfer_code, Math.floor(Date.now() / 1000));
  const gone = await visitorCall(env, '/signals/visitor/import', { token: phone.visitor_token, body: { transfer_code: third.data.transfer_code } });
  equal(gone.status, 400, 'at its expiry second it is refused, because the boundary is exclusive');
  equal(gone.data.error, 'invalid_transfer', 'and the refusal names nothing about why');
  const invented = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: 'f'.repeat(32) } });
  equal(invented.data.error, gone.data.error, 'an expired ticket answers exactly like a code that never existed');
});

await test('visitor: a replacement retires the previous ticket, and only the hourly budget refuses', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.102');
  const liveRows = () => tableRows(env, 'signal_visitor_transfers').filter(r => !r.used_at);

  const first = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(first.status, 201, 'the first ticket opens');
  const second = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(second.status, 201, 'a second export is a deliberate replacement, not a refusal');
  equal(tableRows(env, 'signal_visitor_transfers').length, 2, 'both issuances are recorded as rows');
  equal(liveRows().length, 1, 'but at most one of them can be redeemed at a time');

  const old = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: first.data.transfer_code } });
  equal(old.status, 400, 'the replaced code is refused');
  equal(old.data.error, 'invalid_transfer', 'with the uniform answer, so superseded is indistinguishable from spent');
  equal(tableRows(env, 'signal_visitors').length, 1, 'and that refusal minted no identity');
  equal(tableRows(env, 'signal_visitor_credentials').length, 1, 'and bound no device: a retired code never half-delivers');

  const current = await visitorCall(env, '/signals/visitor/import', { token: phone.visitor_token, body: { transfer_code: second.data.transfer_code } });
  equal(current.status, 200, 'while the replacement still redeems');
  equal(current.data.identity_id, phone.identity_id, 'onto the identity it was made for');
  equal(liveRows().length, 0, 'and spending it leaves nothing live behind');

  const third = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(third.status, 201, 'a spent ticket does not block the next export');
});

await test('visitor: simultaneous exports leave exactly one live ticket', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.103');
  const answers = [];
  for (let i = 0; i < 4; i += 1) answers.push(visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token }));
  const made = await Promise.all(answers);
  equal(made.map(a => a.status).join(','), '201,201,201,201', 'all four fit the hourly budget');
  equal(tableRows(env, 'signal_visitor_transfers').length, 4, 'one row per issuance');
  const live = tableRows(env, 'signal_visitor_transfers').filter(r => !r.used_at);
  equal(live.length, 1, 'however they interleave, exactly one ticket stays redeemable');

  const codes = made.map(a => a.data.transfer_code);
  const hashes = [];
  for (const code of codes) hashes.push(await worker.visitorCodeHash(code, TEST_SALT));
  const survivor = hashes.indexOf(live[0].code_hash);
  assert(survivor >= 0, 'and the survivor is one of the codes this identity was handed');

  const results = [];
  for (const code of codes) results.push(await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: code } }));
  equal(results.filter(r => r.status === 200).length, 1, 'exactly one concurrent outcome binds a device');
  equal(results[survivor].status, 200, 'and it is the survivor');
  equal(results.filter(r => r.status === 400 && r.data.error === 'invalid_transfer').length, 3,
    'the rest answer uniformly, with no clue which was which');
});

await test('visitor: an export racing an import resolves either way without a partial receiver', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.104');
  const liveRows = () => tableRows(env, 'signal_visitor_transfers').filter(r => !r.used_at);

  // The old code is claimed before the replacement is written: the import wins, and
  // the export that follows is a normal replacement of an already-spent ticket.
  const early = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal((await visitorCall(env, '/signals/visitor/import', { token: phone.visitor_token, body: { transfer_code: early.data.transfer_code } })).status, 200,
    'the old code redeems first');
  const later = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(later.status, 201, 'and the export still succeeds afterwards');
  equal(liveRows().length, 1, 'leaving the fresh ticket as the only live one');
  equal((await visitorCall(env, '/signals/visitor/import', { token: phone.visitor_token, body: { transfer_code: early.data.transfer_code } })).status, 400,
    'a replay of the old code stays dead');

  // The replacement lands first: the older code is retired under a scanner that is
  // still holding it, and that scanner must get a whole refusal, not a half-binding.
  const stale = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  const fresh = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(fresh.status, 201, 'the replacement is issued');
  const visitorsBefore = tableRows(env, 'signal_visitors').length;
  const credentialsBefore = tableRows(env, 'signal_visitor_credentials').length;
  const lost = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: stale.data.transfer_code } });
  equal(lost.status, 400, 'the scanner holding the retired code is refused');
  equal(lost.data.error, 'invalid_transfer', 'uniformly');
  equal(tableRows(env, 'signal_visitors').length, visitorsBefore, 'with no identity minted on the way out');
  equal(tableRows(env, 'signal_visitor_credentials').length, credentialsBefore, 'and no credential bound');
  const bound = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: fresh.data.transfer_code } });
  equal(bound.status, 200, 'while the replacement still redeems in full');
  equal(bound.data.identity_id, phone.identity_id, 'onto the same identity');
  assert(/^[0-9a-f]{64}$/.test(bound.data.visitor_token), 'and the new handset receives its own credential');
  equal(tableRows(env, 'signal_visitor_credentials').length, credentialsBefore + 1, 'exactly one device joined');
});

await test('visitor: the identity row owns the capability, and losing it loses everything that pointed at it', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const phone = await issueVisitor(env, '198.51.100.191');
  await dismiss(env, phone.visitor_token, id);
  const exported = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  equal(exported.status, 201, 'this visitor holds a credential, a dismissal and a live ticket');
  equal(tableRows(env, 'signal_visitor_transfers').filter(r => !r.used_at).length, 1, 'and the ticket is unspent');

  // The one foreign key the feature has, proved rather than assumed: a credential may
  // not name an identity that is not in signal_visitors, which is why import writes the
  // identity before it writes the credential.
  let stranded = false;
  try {
    env.__raw.prepare('INSERT INTO signal_visitor_credentials (credential_hash, identity_id, created_at, last_seen_at) ' +
      'VALUES (?, ?, ?, ?)').run('c'.repeat(64), 'e'.repeat(32), SIG_NOW, SIG_NOW);
  } catch (e) { stranded = /FOREIGN KEY/i.test(String(e && e.message)); }
  assert(stranded, 'sqlite refuses a credential that points at an identity which does not exist');

  // Retiring the principal therefore takes its capability and its history with it: an
  // identity cannot be deleted and leave a QR code behind that still opens a door.
  env.__raw.prepare('DELETE FROM signal_visitors WHERE identity_id = ?').run(phone.identity_id);
  equal(tableRows(env, 'signal_visitor_credentials').length, 0, 'the device lost its credential');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'the dismissal record went with it');
  equal(tableRows(env, 'signal_visitor_transfers').length, 0, 'and so did the ticket that was still live');

  const after = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: exported.data.transfer_code } });
  equal(after.status, 400, 'a retired identity cannot be rejoined with the code issued for it');
  equal(after.data.error, 'invalid_transfer', 'answered exactly like every other unusable ticket');
  const doc = await visitorCall(env, '/signals/visitor', { token: phone.visitor_token, method: 'GET' });
  equal(doc.status, 401, 'and the old credential resolves to nothing at all');
  equal((await deliveredIds(env, phone.visitor_token)).indexOf(id) >= 0, true,
    'the announcement is visible again to that device, because the visitor it belonged to is gone; this is a new anonymous visitor, not a forgotten one');
});

await test('visitor: the hourly budget counts every issuance, and a refusal never touches the live ticket', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.91');
  const codes = [];

  async function exportTicket(expect, label) {
    const made = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
    equal(made.status, expect, label);
    if (made.status === 201) codes.push(made.data.transfer_code);
    return made;
  }

  await exportTicket(201, 'the first ticket opens');
  await exportTicket(201, 'each replacement is accepted, because supersede happens server-side');
  await exportTicket(201, 'the third opens inside the hour');
  await exportTicket(201, 'the fourth opens inside the hour');
  await exportTicket(201, 'the fifth opens inside the hour');
  await exportTicket(201, 'the sixth is the last one the hourly window allows');
  equal(tableRows(env, 'signal_visitor_transfers').length, 6, 'six rows exist, one per issuance, spent or not');

  const seventh = await exportTicket(429, 'the seventh in the hour is refused');
  equal(seventh.data.error, 'transfer_limit', 'refusing on the named hourly budget');
  equal(Number(seventh.data.retry_after), 3600, 'and saying roughly when to come back');
  equal(tableRows(env, 'signal_visitor_transfers').length, 6, 'with nothing half-created behind it');

  // The ordering that matters: the refusal must leave the ticket that was already
  // live untouched, because a visitor who cannot get a new code still has the old one.
  const stillWorks = await visitorCall(env, '/signals/visitor/import', {
    token: phone.visitor_token, body: { transfer_code: codes[codes.length - 1] }
  });
  equal(stillWorks.status, 200, 'and the refused export left the previous live ticket redeemable');
  equal(stillWorks.data.identity_id, phone.identity_id, 'onto the same identity');
  equal(tableRows(env, 'signal_visitor_transfers').filter(r => !r.used_at).length, 0,
    'after which nothing is left dangling as a live capability');
});

await test('visitor: one network cannot mint identities without limit', async () => {
  const env = createEnv();
  const ip = '198.51.100.120';
  let last = null;
  for (let i = 0; i < 20; i += 1) {
    last = await visitorCall(env, '/signals/visitor', { ip: ip });
    equal(last.status, 201, 'minted ' + (i + 1) + ' from this network');
  }
  const blocked = await visitorCall(env, '/signals/visitor', { ip: ip });
  equal(blocked.status, 429, 'the twenty-first is refused');
  equal(blocked.data.error, 'too_many_identities', 'naming the budget');
  equal(Number(blocked.data.retry_after), 3600, 'and saying roughly when to come back');
  equal(tableRows(env, 'signal_visitors').length, 20, 'nothing was minted past the cap');
  equal(tableRows(env, 'signal_visitor_credentials').length, 20, 'and no orphan row was left either');
  const elsewhere = await visitorCall(env, '/signals/visitor', { ip: '198.51.100.121' });
  equal(elsewhere.status, 201, 'a different network pays for none of this');
  const renew = await visitorCall(env, '/signals/visitor', { token: last.data.visitor_token, ip: ip });
  equal(renew.status, 200, 'a device minted before the cap still renews, so the budget is about new identities');
  equal(renew.data.identity_id, last.data.identity_id, 'and it keeps its own history');
});

await test('visitor: the identity document is the record, and a dismissed message is not fetchable by id', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const me = await issueVisitor(env, '198.51.100.131');
  const other = await issueVisitor(env, '198.51.100.132');
  await dismiss(env, me.visitor_token, id);

  const doc = await visitorCall(env, '/signals/visitor', { token: me.visitor_token, method: 'GET' });
  equal(doc.status, 200, 'a visitor can read its own state');
  equal(doc.data.identity_id, me.identity_id, 'the document names the principal');
  assert(doc.data.dismissed_signal_ids.indexOf(id) >= 0, 'and lists what it has dismissed, which is how a fresh tab restores the dimming');
  equal(doc.data.dismissed_count, 1, 'with the same counters the poll returns');
  assert(JSON.stringify(doc.data).indexOf(me.visitor_token) === -1, 'the credential is not repeated to its own holder');

  const anonymous = await visitorCall(env, '/signals/visitor', { method: 'GET' });
  equal(anonymous.status, 401, 'and the document needs a credential');
  equal(anonymous.data.error, 'visitor_required', 'which it says plainly');

  const byId = await visitorCall(env, '/signals/messages/' + id, { token: me.visitor_token, method: 'GET' });
  equal(byId.status, 404, 'for this visitor the message is simply not there');
  equal(byId.data.error, 'message_not_available', 'the same answer every other kind of invisible message gives');
  const forOther = await visitorCall(env, '/signals/messages/' + id, { token: other.visitor_token, method: 'GET' });
  equal(forOther.status, 200, 'which is not how it looks to anybody else');
  const plain = await visitorCall(env, '/signals/messages/' + id, { method: 'GET' });
  equal(plain.status, 200, 'nor to a reader without a credential');

  const state = await visitorCall(env, '/signals/state', { token: me.visitor_token, method: 'GET' });
  equal(state.status, 200, 'the combined read still answers');
  equal(state.data.messages.filter(m => m.id === id).length, 0, 'through the same lens');
  assert(state.data.visitor.dismissed_count === 1, 'and it reports the per-identity counters too');
  const profiled = await visitorCall(env, '/signals/profile', { token: me.visitor_token, method: 'GET' });
  equal(profiled.status, 200, 'even the presentation read carries them, so one poll can gate everything');
});

await test('visitor: the two credential schemes never stand in for each other', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const me = await issueVisitor(env, '198.51.100.141');

  const asAdmin = await call(env, '/admin/signals/messages', {
    headers: { Authorization: 'Visitor ' + me.visitor_token }
  });
  equal(asAdmin.status, 401, 'a visitor credential opens no management route');
  const asVisitor = await dismiss(env, TEST_ADMIN_SECRET, id);
  equal(asVisitor.status, 401, 'and the admin secret is not a device token');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'neither attempt recorded anything');

  for (const header of ['visitor ' + 'a'.repeat(64), 'Visitor  ' + 'a'.repeat(64) + '  ',
    'Visitor ' + 'a'.repeat(63), 'Visitor ' + 'g'.repeat(64), 'Bearer ' + me.visitor_token,
    'Visitor', 'Visitor ,']) {
    const read = await call(env, '/signals/messages', { headers: { Authorization: header } });
    equal(read.status, 200, 'an unparsable credential still reads publicly: ' + header);
    equal(read.data.visitor, undefined, 'and is treated as no credential at all');
  }
  const written = await dismiss(env, 'a'.repeat(63), id);
  equal(written.status, 401, 'the same leniency is not a way to write: a malformed credential is refused');
  const unknown = await dismiss(env, 'a'.repeat(64), id);
  equal(unknown.status, 401, 'and so is a well-formed one that was never issued');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'nothing accumulated from the probing');

  const forged = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: 'a'.repeat(32) } });
  equal(forged.status, 400, 'a guessed ticket is refused without ever having been issued');
  equal(tableRows(env, 'signal_visitors').length, 1, 'and no identity appeared out of the attempts');
});

await test('visitor: the credential is issued once and never appears in a response again', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const mint = await visitorCall(env, '/signals/visitor', { ip: '198.51.100.151' });
  const token = mint.data.visitor_token;
  assert(JSON.stringify(mint.data).indexOf(token) >= 0, 'the minting response carries it, once, to the device that asked');

  await dismiss(env, token, id);
  const surfaces = [
    ['renew', await visitorCall(env, '/signals/visitor', { token: token })],
    ['document', await visitorCall(env, '/signals/visitor', { token: token, method: 'GET' })],
    ['feed', await visitorCall(env, '/signals/messages', { token: token, method: 'GET' })],
    ['version', await visitorCall(env, '/signals/version', { token: token, method: 'GET' })],
    ['state', await visitorCall(env, '/signals/state', { token: token, method: 'GET' })],
    ['profile', await visitorCall(env, '/signals/profile', { token: token, method: 'GET' })],
    ['export', await visitorCall(env, '/signals/visitor/export', { token: token })],
    ['dismiss', await dismiss(env, token, id)],
    ['admin list', await sigAdmin(env, '/admin/signals/messages')],
    ['admin detail', await sigAdmin(env, '/admin/signals/messages/' + id)]
  ];
  for (const [label, response] of surfaces) {
    assert(JSON.stringify(response.data).indexOf(token) === -1, 'the credential leaks into no ' + label + ' response');
  }
  const dumped = JSON.stringify(tableRows(env, 'signal_visitor_credentials')) +
    JSON.stringify(tableRows(env, 'signal_visitor_dismissals')) +
    JSON.stringify(tableRows(env, 'signal_visitor_transfers')) +
    JSON.stringify(tableRows(env, 'signal_visitors'));
  assert(dumped.indexOf(token) === -1, 'nor is it stored anywhere in the database');
  equal(mint.headers.get('Cache-Control'), 'no-store', 'and the one response that does carry it is not cacheable');
});

await test('visitor: malformed and anonymous writes are refused before they reach storage', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const me = await issueVisitor(env, '198.51.100.161');

  const anonDismiss = await visitorCall(env, '/signals/visitor/dismiss', { body: { id: id } });
  equal(anonDismiss.status, 401, 'there is no unauthenticated dismissal write');
  equal(anonDismiss.data.error, 'visitor_required', 'and it says which capability is missing');
  const anonExport = await visitorCall(env, '/signals/visitor/export', {});
  equal(anonExport.status, 401, 'nor is there an unauthenticated export: only a visitor can hand over an identity');
  const anonImport = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: 'a'.repeat(32) } });
  equal(anonImport.status, 400, 'a new device may import with nothing but the ticket, which is the whole proof');
  equal(anonImport.data.error, 'invalid_transfer', 'and an invented ticket is answered like every other unusable one');

  for (const body of [{}, { id: '' }, { id: 'nope' }, { id: 42 }, { id: null }, []]) {
    const refused = await visitorCall(env, '/signals/visitor/dismiss', { token: me.visitor_token, body: body });
    equal(refused.status, 400, 'a malformed dismissal body is refused: ' + JSON.stringify(body));
    equal(refused.data.error, 'invalid_id', 'and names the field, never the message');
  }
  for (const body of ['not json', '{', '']) {
    const refused = await visitorCall(env, '/signals/visitor/dismiss', { token: me.visitor_token, body: body });
    equal(refused.status, 400, 'body that is not JSON at all is refused too: ' + body);
    equal(refused.data.error, 'invalid_json', 'with the same answer the rest of the Worker gives');
  }
  for (const body of [{}, { transfer_code: 'zz' }, []]) {
    const refused = await visitorCall(env, '/signals/visitor/import', { body: body });
    equal(refused.status, 400, 'a malformed import body is refused: ' + JSON.stringify(body));
    equal(refused.data.error, 'invalid_transfer', 'which never mentions whether some real ticket exists');
  }
  for (const body of ['not json', '{', '']) {
    const refused = await visitorCall(env, '/signals/visitor/import', { body: body });
    equal(refused.status, 400, 'a body that is not JSON at all is refused here too: ' + body);
    equal(refused.data.error, 'invalid_json', 'with the same answer the rest of the Worker gives');
  }
  equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'none of it touched storage');
  equal(tableRows(env, 'signal_visitor_transfers').length, 0, 'and none of it created a ticket');

  const oversized = await visitorCall(env, '/signals/visitor/dismiss', {
    token: me.visitor_token, body: JSON.stringify({ id: id, padding: 'x'.repeat(5000) })
  });
  equal(oversized.status, 413, 'the ordinary body ceiling applies here too');
  equal(oversized.data.error, 'payload_too_large', 'with the same answer the rest of the Worker gives');
});

await test('visitor: storage is bounded, and the sweep cannot resurrect an announcement', async () => {
  const env = createEnv();
  const kept = await announce(env, 'Nightwatch');
  const gone = await announce(env, 'Daylight');
  const phone = await issueVisitor(env, '198.51.100.171');
  const spare = await issueVisitor(env, '198.51.100.172');
  equal((await dismiss(env, phone.visitor_token, kept)).status, 202, 'the phone dismisses one');
  equal((await dismiss(env, spare.visitor_token, gone)).status, 202, 'the spare dismisses the other');
  const spareTicket = (await visitorCall(env, '/signals/visitor/export', { token: spare.visitor_token })).data.transfer_code;
  equal(!!spareTicket, true, 'and opens a ticket that is never spent');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 2, 'two records for two identities');

  // Nine months of a calendar, done in one statement: the dismissal ages past its own
  // retention, and so does the announcement it referred to.
  env.__raw.prepare('UPDATE signal_visitor_dismissals SET dismissed_at = ?').run(SIG_NOW - 91 * DAY_SEC);
  ageSignal(env, kept, 'expires_at', SIG_NOW - 1);
  ageSignal(env, gone, 'expires_at', SIG_NOW - 1);
  env.__raw.prepare('UPDATE signal_visitor_credentials SET last_seen_at = ?, created_at = ? WHERE identity_id = ?')
    .run(SIG_NOW - 181 * DAY_SEC, SIG_NOW - 181 * DAY_SEC, spare.identity_id);
  env.__raw.prepare('UPDATE signal_visitors SET created_at = ? WHERE identity_id = ?')
    .run(SIG_NOW - 181 * DAY_SEC, spare.identity_id);
  const exportedAgo = await visitorCall(env, '/signals/visitor/export', { token: phone.visitor_token });
  env.__raw.prepare('UPDATE signal_visitor_transfers SET created_at = ?, expires_at = ? WHERE code_hash = ?')
    .run(SIG_NOW - 3 * DAY_SEC, SIG_NOW - 2 * DAY_SEC,
      await worker.visitorCodeHash(exportedAgo.data.transfer_code, TEST_SALT));

  const renew = await visitorCall(env, '/signals/visitor', { token: phone.visitor_token, ip: '198.51.100.171' });
  equal(renew.status, 200, 'an ordinary action by a live device runs the sweep');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 0, 'and every stale record is gone');
  equal(tableRows(env, 'signal_visitor_credentials').length, 1, 'the idle device lost its credential');
  equal(tableRows(env, 'signal_visitors').length, 2,
    'but the identity itself stays while a scannable ticket still names it: deleting the row would cascade the ticket away and destroy a capability somebody is holding');
  equal(tableRows(env, 'signal_visitor_transfers').length, 1,
    'of the two tickets only the aged one is gone: a live unspent ticket is retired by its own clock, not by this sweep');
  equal(renew.data.dismissed_count, 0, 'the phone now reports no history, because there genuinely is none');
  equal((await deliveredIds(env, phone.visitor_token)).indexOf(kept), -1,
    'yet neither announcement came back: they are absent because their own day ended, not because a record survived');

  // The ticket outliving its identity is the whole point: this is how somebody who
  // left a phone in a drawer for half a year gets their own visitor back instead of a
  // stranger. What they cannot get back is the dismissal history, which aged out with
  // the rest of it, so the recovery is honest about starting fresh.
  const revived = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: spareTicket } });
  equal(revived.status, 200, 'the unspent ticket still works after the sweep took everything else');
  equal(revived.data.identity_id, spare.identity_id, 'and names the same visitor it always did');
  equal(revived.data.dismissed_count, 0, 'carrying no history, because none survived');
  assert(/^[0-9a-f]{64}$/.test(revived.data.visitor_token), 'the scanning device is issued its own credential');
  equal(tableRows(env, 'signal_visitor_credentials').length, 2, 'the revived device and the phone');
  equal(tableRows(env, 'signal_visitor_transfers').filter(r => !r.used_at).length, 0,
    'and the ticket has spent itself doing it: one capability, used exactly once');

  const orphan = await visitorCall(env, '/signals/visitor', { token: 'b'.repeat(64), ip: '198.51.100.173' });
  equal(orphan.status, 201, 'a device whose credential was swept is issued a fresh identity rather than an error');
  assert(orphan.data.renewed !== true, 'and it really is a new mint');
  assert(orphan.data.identity_id !== spare.identity_id, 'the abandoned identity was not quietly resurrected');
});

await test('visitor: a database without the identity tables degrades instead of failing', async () => {
  const env = createEnv();
  const id = await announce(env, 'Nightwatch');
  const me = await issueVisitor(env, '198.51.100.181');
  equal((await dismiss(env, me.visitor_token, id)).status, 202, 'the feature works before the tables go');
  for (const table of ['signal_visitor_transfers', 'signal_visitor_dismissals',
    'signal_visitor_credentials', 'signal_visitors']) {
    env.__raw.exec('DROP TABLE ' + table);
  }

  assert((await deliveredIds(env, null)).indexOf(id) >= 0, 'the public feed still answers');
  const stale = await visitorCall(env, '/signals/messages', { token: me.visitor_token, method: 'GET' });
  equal(stale.status, 200, 'and a credential that can no longer be resolved reads as anonymous');
  equal(stale.data.visitor, undefined, 'with no trace of the feature in the body');
  assert(stale.data.messages.filter(m => m.id === id).length === 1,
    'which means the announcement is visible again rather than silently lost');

  const mint = await visitorCall(env, '/signals/visitor', {});
  equal(mint.status, 503, 'minting says plainly that it cannot');
  equal(mint.data.error, 'signals_unavailable', 'and names the outage, not a caller error');
  const doc = await visitorCall(env, '/signals/visitor', { token: me.visitor_token, method: 'GET' });
  equal(doc.status, 401, 'a read of identity state asks for a credential it has no way to check');
  const exported = await visitorCall(env, '/signals/visitor/export', { token: me.visitor_token });
  equal(exported.status, 401, 'and so does an export, because nobody is recognised');
  const dismissed = await dismiss(env, me.visitor_token, id);
  equal(dismissed.status, 401, 'and a dismissal is refused rather than half-applied');
  equal(tableRows(env, 'signal_messages').length, 1, 'and nothing about the catalogue changed during the outage');
});

await test('visitor: without a salt no identity is minted and the feed stays plain', async () => {
  const env = createEnv({ LETTER_SALT: null, ENVIRONMENT: 'production' });
  const mint = await visitorCall(env, '/signals/visitor', { ip: '198.51.100.191' });
  equal(mint.status, 503, 'minting refuses rather than keying nothing');
  equal(mint.data.error, 'identity_unavailable', 'and says the feature is unavailable');
  equal((await visitorCall(env, '/signals/visitor/export', { token: 'a'.repeat(64) })).status, 503, 'so does an export');
  equal((await dismiss(env, 'a'.repeat(64), '0'.repeat(32))).status, 503, 'and a dismissal');
  equal(tableRows(env, 'signal_visitors').length, 0, 'no half-keyed identity was written');
  equal(tableRows(env, 'signal_visitor_credentials').length, 0, 'and no credential row points at nothing');
  const plain = await call(env, '/signals/messages');
  equal(plain.status, 200, 'the plain public feed is untouched');
  equal(plain.data.visitor, undefined, 'and describes no identity it cannot resolve');
  const withToken = await visitorCall(env, '/signals/messages', { token: 'a'.repeat(64), method: 'GET' });
  equal(withToken.status, 200, 'a caller that arrives with a credential is still served, anonymously');
});

await test('visitor: dismissal is capped per identity, and the cap cannot be filled by probing', async () => {
  const env = createEnv();
  const visitor = await issueVisitor(env, '198.51.100.201');
  // Two hundred and one live announcements, written straight to the catalogue: the
  // ceiling is about storage, and reaching it through the admin route would take two
  // hundred transactions to prove one number. lower(hex(i)) keeps the ids inside the
  // 32-hex shape every Signal id has, so nothing here is a special case.
  env.__raw.prepare(
    'INSERT INTO signal_messages (id, title, body, category, importance, status, state_version, ' +
    'created_at, updated_at, published_at, expires_at, created_by, metadata) ' +
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 201) ' +
    "SELECT substr('00000000' || lower(hex(i)), -8) || substr('00000000' || lower(hex(i)), -8) || " +
    "substr('00000000' || lower(hex(i)), -8) || substr('00000000' || lower(hex(i)), -8), " +
    "'Bulk ' || i, 'Announcement number ' || i, 'ambient', 'normal', 'active', 1, ?, ?, ?, ?, 'auto:golden_folder', '{}' FROM n"
  ).run(SIG_NOW, SIG_NOW, SIG_NOW, SIG_NOW + 3600);
  equal(tableRows(env, 'signal_messages').length, 201, 'the catalogue holds two hundred and one announcements');
  env.__raw.prepare(
    'INSERT INTO signal_visitor_dismissals (identity_id, signal_id, dismissed_at) SELECT ?, id, ? FROM signal_messages LIMIT 200'
  ).run(visitor.identity_id, SIG_NOW);
  equal(tableRows(env, 'signal_visitor_dismissals').length, 200, 'this identity has dismissed two hundred of them');

  const kept = new Set(tableRows(env, 'signal_visitor_dismissals').map(r => r.signal_id));
  const remaining = tableRows(env, 'signal_messages').filter(m => !kept.has(m.id));
  equal(remaining.length, 1, 'exactly one announcement is still undismissed');
  equal(remaining[0].created_by, 'auto:golden_folder', 'and it is automatic, so the author rule is not what stops it');

  const overflow = await dismiss(env, visitor.visitor_token, remaining[0].id);
  equal(overflow.status, 202, 'the next click is answered as though it had worked');
  equal(tableRows(env, 'signal_visitor_dismissals').length, 200, 'but the budget is the budget, and it is one number');
  const doc = await visitorCall(env, '/signals/visitor', { token: visitor.visitor_token, method: 'GET' });
  equal(doc.data.dismissed_count, 200, 'the identity document reports the same bound the storage holds');
  equal(doc.data.dismissed_signal_ids.length, 200, 'and its page is the whole record, not a window over it');
  const feed = await deliveredIds(env, visitor.visitor_token);
  assert(feed.every(m => String(m).length === 32), 'what is left of the feed is still addressed by id');
  equal(kept.has(remaining[0].id), false, 'and the one message the cap refused stays exactly where it was');
});

/* ---------------- the podcast library that rides a transfer ---------------- */

/* A shelf, in the shape a device exports for itself: sections keyed by the same
 * ids podcast-store.js uses on disk. Those ids are pure functions of the feed URL
 * and guid, which is exactly why they survive the trip between two machines. */
const SHELF_SHOW = 'feed-9a8b7c6d';
const SHELF_FEED = 'https://feeds.example.org/signal-and-noise/feed.xml';
const SHELF_EP1 = 'ep-11111111';
const SHELF_EP2 = 'ep-22222222';
const SHELF_SAVED = 'ep-33333333';

function podcastLibrary(overrides) {
  return Object.assign({
    schemaVersion: 1,
    subscriptions: [SHELF_SHOW],
    shows: {
      [SHELF_SHOW]: {
        id: SHELF_SHOW, title: 'Signal & Noise', titleFa: 'سیگنال', publisher: 'Example Press',
        feedUrl: SHELF_FEED, siteUrl: 'https://example.org/shows/noise',
        artUrl: 'https://cdn.example.org/art/noise.png', initials: 'SN',
        addedAt: SIG_NOW * 1000 - 4000000, lastFetchedAt: SIG_NOW * 1000 - 60000,
        etag: 'W/"noise-7"', siteUrlCheckedAt: SIG_NOW * 1000 - 900000
      }
    },
    episodes: {
      [SHELF_SHOW]: [
        {
          id: SHELF_EP1, showId: SHELF_SHOW, guid: 'ep-1', title: 'Episode One',
          publishedAt: 'Fri, 01 Nov 2026 09:00:00 GMT',
          audioUrl: 'https://cdn.example.org/media/ep1.mp3', audioType: 'audio/mpeg',
          durationSec: 1830, description: 'The pilot hour, recorded in a stairwell.',
          artUrl: 'https://cdn.example.org/art/ep1.jpg'
        },
        { id: SHELF_EP2, showId: SHELF_SHOW, guid: 'ep-2', title: 'Episode Two', audioUrl: 'https://cdn.example.org/media/ep2.mp3', seasonNum: 1, episodeNum: 2 }
      ]
    },
    opened: { [SHELF_SHOW]: SIG_NOW * 1000 - 120000 },
    queue: [SHELF_EP2],
    progress: {
      [SHELF_EP1]: { episodeId: SHELF_EP1, positionSec: 312, completed: false, updatedAt: SIG_NOW * 1000 - 90000 }
    },
    saved: [
      { id: SHELF_SAVED, showId: SHELF_SHOW, showTitle: 'Signal & Noise', guid: 'ep-9', title: 'Episode Nine', audioUrl: 'https://cdn.example.org/media/ep9.mp3', savedAt: SIG_NOW * 1000 - 800000 }
    ],
    preferences: { rate: 1.25, volume: 0.8 }
  }, overrides || {});
}

function exportShelf(env, token, library, state) {
  worker.visitorLibraryResetProbe();
  return visitorCall(env, '/signals/visitor/export', {
    token: token,
    body: library === undefined ? (state ? { library_state: state } : {}) : { podcast_library: library }
  });
}

function shelfRows(env) {
  return tableRows(env, 'signal_visitor_library');
}

function shelfPayload(env) {
  return JSON.parse(shelfRows(env)[0].payload);
}

// Audio never travels, so a snapshot must hold no inlined bytes at all and every
// reference in it must still be a link a device can fetch for itself.
function assertMetadataOnly(serialized, message) {
  assert(serialized.indexOf('data:') === -1, message + ': no inlined document travelled');
  assert(serialized.indexOf('base64') === -1, message + ': no encoded media travelled');
  const payload = JSON.parse(serialized);
  const records = Object.values(payload.shows).concat(payload.saved || []);
  for (const list of Object.values(payload.episodes)) records.push.apply(records, list);
  for (const rec of records) {
    for (const field of ['feedUrl', 'resolvedFeedUrl', 'siteUrl', 'artUrl', 'audioUrl', 'chaptersUrl', 'showFeedUrl']) {
      if (rec[field]) {
        assert(/^https?:\/\//.test(rec[field]), message + ': ' + field + ' stayed an http(s) reference');
      }
    }
  }
  return payload;
}

await test('podcast: a transfer carries the identity and the shelf in one handshake', async () => {
  const env = createEnv();
  const source = await issueVisitor(env, '198.51.100.151');
  const made = await exportShelf(env, source.visitor_token, podcastLibrary());
  equal(made.status, 201, 'the export answers the way it always did');
  equal(made.data.podcast.attached, true, 'and reports that a shelf came with the ticket');
  equal(made.data.podcast.shows, 1, 'one subscribed show');
  equal(made.data.podcast.episodes, 2, 'with two cached episodes');
  equal(shelfRows(env).length, 1, 'exactly one snapshot row exists');
  const row = shelfRows(env)[0];
  const payload = assertMetadataOnly(row.payload, 'the stored snapshot');
  assert(row.bytes <= 65536, 'the snapshot is bounded, got ' + row.bytes + ' bytes');
  equal(row.bytes, new TextEncoder().encode(row.payload).length, 'the byte column is the UTF-8 length');
  equal(row.shows, 1, 'and the show count is kept beside it for operators');
  equal(payload.shows[SHELF_SHOW].title, 'Signal & Noise', 'the title is intact');
  equal(payload.shows[SHELF_SHOW].titleFa, 'سیگنال', 'including the Persian subtitle');
  equal(payload.subscriptions.join(','), SHELF_SHOW, 'the subscription keeps its order');

  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: made.data.transfer_code } });
  equal(imported.status, 200, 'a device with nothing to present still accepts the ticket');
  assert(/^[0-9a-f]{64}$/.test(imported.data.visitor_token), 'the identity moved to it');
  assert(imported.data.podcast_library, 'and the shelf arrived in the same response, with no second step');
  const carried = imported.data.podcast_library;
  equal(carried.shows[SHELF_SHOW].artUrl, 'https://cdn.example.org/art/noise.png', 'cover art travels as a reference');
  equal(carried.episodes[SHELF_SHOW].length, 2, 'both cached episodes');
  equal(carried.queue.join(','), SHELF_EP2, 'the queue keeps its order');
  equal(carried.progress[SHELF_EP1].positionSec, 312, 'and so does the place the listener stopped');
  equal(carried.preferences.rate, 1.25, 'playback preferences ride along');
  equal(carried.saved[0].id, SHELF_SAVED, 'saved episodes too');
  equal(shelfRows(env).length, 1, 'nothing is duplicated by being read');
  equal(shelfRows(env)[0].delivered_at !== null, true, 'the read is recorded, so a lost retry stays distinguishable');
});


async function readShelf(env, token, action) {
  worker.visitorLibraryResetProbe();
  return visitorCall(env, '/signals/visitor/library', { token: token, body: { action: action } });
}

function expireShelf(env, secondsAgo) {
  env.__raw.prepare('UPDATE signal_visitor_library SET expires_at = ?').run(SIG_NOW - secondsAgo);
}

await test('podcast: an empty or absent shelf leaves a transfer exactly as it was', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.152');
  const id = await announce(env, 'Lowlight');
  await dismiss(env, phone.visitor_token, id);

  // A client from before this feature sends a body with no podcast_library in it,
  // which has to be indistinguishable from sending nothing at all.
  const silent = await call(env, '/signals/visitor/export', {
    method: 'POST', headers: { Authorization: 'Visitor ' + phone.visitor_token }
  });
  equal(silent.status, 201, 'a bodyless export still mints a ticket');
  equal(silent.data.podcast.attached, false, 'and reports plainly that no shelf came with it');
  equal(silent.data.podcast.reason, 'not_sent', 'so an operator can tell the two cases apart');
  equal(shelfRows(env).length, 0, 'and nothing is written for it');

  // An unlabelled document is refused rather than guessed at, because a payload that
  // reads as "empty" is the one that deletes an existing snapshot.
  const blank = await exportShelf(env, phone.visitor_token, {});
  equal(blank.status, 400, 'a body that does not say what format it is gets no ticket at all');
  equal(blank.data.error, 'library_version_unsupported', 'named as such, so a client can fix itself');
  equal(tableRows(env, 'signal_visitor_transfers').length, 1, 'and nothing was minted for the refusal');
  equal(shelfRows(env).length, 0, 'nor was anything written behind it');

  const empty = await exportShelf(env, phone.visitor_token, podcastLibrary({
    subscriptions: [], shows: {}, episodes: {}, opened: {}, queue: [], progress: {}, saved: [], preferences: {}
  }));
  equal(empty.status, 201, 'an unsubscribed-to-nothing device transfers too');
  equal(empty.data.podcast.reason, 'empty', 'and the answer says the shelf it was given held nothing');
  equal(shelfRows(env).length, 0, 'and an empty shelf is stored as no shelf at all');

  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: empty.data.transfer_code } });
  equal(imported.status, 200, 'the ticket works as it always did');
  equal(imported.data.podcast_library === undefined, true, 'and carries no podcast key to confuse an old reader');
  const tablet = imported.data.visitor_token;
  const feed = await visitorCall(env, '/signals/messages', { token: tablet, method: 'GET' });
  equal(feed.data.messages.map(m => m.id).indexOf(id) >= 0, false,
    'the notification half of the transfer is untouched by the podcast half');
});

await test('podcast: a stale snapshot cannot ride a newer ticket', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.153');
  const first = await exportShelf(env, phone.visitor_token, podcastLibrary());
  equal(shelfRows(env).length, 1, 'the first ticket has a shelf attached');
  const attached = shelfRows(env)[0];

  const second = await exportShelf(env, phone.visitor_token, podcastLibrary({ saved: [], preferences: { rate: 1 } }));
  equal(shelfRows(env).length, 1, 'the replacement shares the row rather than stacking a second one');
  assert(second.data.transfer_code !== first.data.transfer_code, 'and it is a different ticket');
  assert(shelfRows(env)[0].payload !== attached.payload, 'holding the snapshot the second export actually described');

  // Unsubscribing between two QR codes is the case that would otherwise ship a shelf
  // its owner deleted: no body means no snapshot, not yesterday's.
  const third = await exportShelf(env, phone.visitor_token);
  equal(third.data.podcast.cleared, true, 'the export with no shelf reports that it removed the old one');
  equal(shelfRows(env).length, 0, 'and really does remove it');
});

await test('podcast: a device that could not read its own shelf leaves the one it filed alone', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.159');
  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());
  const filed = shelfRows(env)[0];
  assert(made.data.podcast.attached === true && filed, 'a shelf is filed with the first ticket');

  /* A podcast bundle that loaded too slowly is not an owner who unsubscribed, and the
     Worker cannot tell the two apart unless the client says. Without the signal the
     owner's own retry would destroy the snapshot it is retrying for. */
  const blind = await exportShelf(env, phone.visitor_token, undefined, 'unavailable');
  equal(blind.status, 201, 'the transfer still gets its ticket');
  equal(blind.data.podcast.attached, false, 'this ticket carries no shelf');
  equal(blind.data.podcast.reason, 'unavailable', 'named as a device that could not look, not one that had nothing');
  equal(shelfRows(env).length, 1, 'the snapshot filed a moment ago survives it');
  equal(shelfRows(env)[0].payload, filed.payload, 'byte for byte, rather than rewritten by the failure');
  assert(blind.data.transfer_code !== made.data.transfer_code, 'while the older ticket is superseded as it always was');

  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: blind.data.transfer_code } });
  equal(imported.status, 200, 'and a scan of the second code still moves the identity');
  equal(imported.data.podcast_library.shows[SHELF_SHOW].feedUrl, SHELF_FEED,
    'on a device that is handed the shelf the failed read did not take away');

  // The opposite answer stays the opposite answer: looking and finding nothing clears.
  const empty = await exportShelf(env, phone.visitor_token, podcastLibrary({
    subscriptions: [], shows: {}, episodes: {}, opened: {}, queue: [], progress: {}, saved: [], preferences: {}
  }));
  equal(empty.data.podcast.reason, 'empty', 'a device that looked and found nothing says so');
  equal(shelfRows(env).length, 0, 'and that is what retires the snapshot');
});

await test('podcast: the cloud copy is deleted when the restore is confirmed and survives until then', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.154');
  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());
  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: made.data.transfer_code } });
  const tablet = imported.data.visitor_token;
  equal(shelfRows(env).length, 1, 'import alone does not delete anything — the device has only received the payload');

  const retried = await readShelf(env, tablet, 'read');
  equal(retried.status, 200, 'a device that failed to write can ask again');
  equal(retried.data.podcast_library.shows[SHELF_SHOW].feedUrl, SHELF_FEED, 'and gets the same shelf back');

  const ack = await readShelf(env, tablet, 'ack');
  equal(ack.data.cleared, true, 'confirming the restore clears the cloud copy');
  equal(shelfRows(env).length, 0, 'immediately, not at the next sweep');
  const after = await readShelf(env, tablet, 'read');
  equal(after.data.podcast_library, null, 'and a late retry finds nothing rather than an error');
  equal((await readShelf(env, tablet, 'ack')).data.cleared, false, 'confirming twice changes nothing and says so');
});

await test('podcast: retrying a restore cannot extend how long its metadata is kept', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.155');
  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());
  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: made.data.transfer_code } });
  const tablet = imported.data.visitor_token;

  equal(shelfRows(env)[0].expires_at > made.data.expires_at, true, 'the first delivery re-arms the row for one retry window');
  const armed = shelfRows(env)[0].expires_at;
  const stamped = shelfRows(env)[0].delivered_at;

  await readShelf(env, tablet, 'read');
  await readShelf(env, tablet, 'read');
  equal(shelfRows(env)[0].expires_at, armed, 'however many times it retries, the deadline does not move');
  /* The re-arm is gated in the statement and not only in the code above it, so two
     devices reading the same shelf at once cannot both count as a first delivery. */
  equal(shelfRows(env)[0].delivered_at, stamped, 'and the moment of that first delivery is never restated');

  expireShelf(env, 1);
  const late = await readShelf(env, tablet, 'read');
  equal(late.data.podcast_library, null, 'once the window closes the payload is unreachable, row or no row');
  await visitorCall(env, '/signals/visitor/dismiss', { token: tablet, body: { id: 'a'.repeat(32) } });
  equal(shelfRows(env).length, 0, 'and the ordinary visitor sweep takes it away rather than a scheduler');
});

await test('podcast: a snapshot is readable only by the device the identity now belongs to', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.156');
  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());

  const anonymous = await visitorCall(env, '/signals/visitor/library', { body: { action: 'read' } });
  equal(anonymous.status, 401, 'nothing is served to a caller with no credential');
  equal(anonymous.data.error, 'visitor_required', 'and the answer does not mention podcasts');

  const stranger = await issueVisitor(env, '198.51.100.157');
  const wrong = await readShelf(env, stranger.visitor_token, 'read');
  equal(wrong.status, 200, 'a second visitor is refused without an existence oracle');
  equal(wrong.data.podcast_library, null, 'they receive nothing, and not a signal that somebody has something');

  // The code is the only other handle a curious device has, and by the time a payload
  // is reachable the code is already spent — so there is deliberately no route that
  // takes one.
  const byCode = await visitorCall(env, '/signals/visitor/library', {
    token: stranger.visitor_token, body: { action: 'read', transfer_code: made.data.transfer_code }
  });
  equal(byCode.data.podcast_library, null, 'a spent ticket is not a second key to someone else\'s shelf');

  const tampered = await visitorCall(env, '/signals/visitor/library', { token: stranger.visitor_token, body: { action: 'steal' } });
  equal(tampered.data.error, 'invalid_action', 'and the route accepts two actions and no others');
});

await test('podcast: an expired snapshot never reaches a device, and its transfer still works', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.158');
  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());
  expireShelf(env, 1);

  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: made.data.transfer_code } });
  equal(imported.status, 200, 'a shelf whose window closed does not stop the identity from moving');
  equal(imported.data.podcast_library === undefined, true, 'and the device is handed nothing stale');
  equal(shelfRows(env).length, 0, 'the sweep that ran during the import took the dead row with it');

  const abandoned = await exportShelf(env, imported.data.visitor_token, podcastLibrary());
  equal(abandoned.data.podcast.attached, true, 'a fresh ticket with a fresh shelf');
  expireShelf(env, 1);
  await visitorCall(env, '/signals/visitor/dismiss', { token: imported.data.visitor_token, body: { id: 'a'.repeat(32) } });
  equal(shelfRows(env).length, 0, 'a QR nobody ever scanned leaves nothing behind once its window passes');
});

await test('podcast: a database without the library table transfers identities as it did', async () => {
  const env = createEnv();
  env.__raw.exec('DROP TABLE signal_visitor_library');
  worker.visitorLibraryResetProbe();
  equal(worker.visitorLibraryProbeState().ready, false, 'the gate starts cold rather than assuming a schema');
  const phone = await issueVisitor(env, '198.51.100.159');
  const id = await announce(env, 'Undertow');
  await dismiss(env, phone.visitor_token, id);

  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());
  equal(made.status, 201, 'an un-migrated database still issues a ticket');
  equal(made.data.podcast.unsupported, true, 'and says the shelf could not be attached rather than failing');
  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: made.data.transfer_code } });
  equal(imported.status, 200, 'the transfer completes');
  equal(imported.data.podcast_library === undefined, true, 'with no podcast payload and no error');
  const feed = await visitorCall(env, '/signals/messages', { token: imported.data.visitor_token, method: 'GET' });
  equal(feed.data.messages.map(m => m.id).indexOf(id) >= 0, false, 'and the dismissals moved as always');
  equal((await readShelf(env, imported.data.visitor_token, 'ack')).data.unsupported, true,
    'even the confirmation route degrades instead of throwing');

  env.__raw.exec('DROP TABLE IF EXISTS signal_visitor_library');
  worker.visitorLibraryResetProbe();
  equal(worker.visitorLibraryProbeState().ready, false, 'a failed probe is re-checked rather than cached as truth forever');
});

await test('podcast: only the metadata a destination can use is kept, and nothing else', async () => {
  const clean = worker.normalizeVisitorLibrary(podcastLibrary({
    shows: {
      [SHELF_SHOW]: Object.assign({}, podcastLibrary().shows[SHELF_SHOW], {
        id: SHELF_SHOW, subscriberCount: 9001, feedUrl: 'https://feeds.example.org/signal-and-noise/feed.xml',
        artUrl: 'data:image/png;base64,AAAA', title: 'Signal   &\u200e Noise \u2028',
        evil: { nested: true }
      })
    }
  }));
  assert(!clean.error, 'an ordinary shelf with junk in it is accepted, not refused');
  const kept = clean.value.shows[SHELF_SHOW];
  equal(kept.id === undefined, true, 'the key is the id, so the value does not also carry one');
  equal(kept.subscriberCount === undefined && kept.evil === undefined, true, 'fields the local store has never heard of are dropped');
  equal(kept.artUrl === undefined, true, 'an inlined image is refused where a reference belongs');
  equal(kept.title, 'Signal & Noise', 'invisible control characters and runs of whitespace do not survive');

  // Built from text rather than a literal: "__proto__" in an object literal sets a
  // prototype, and the payload a Worker actually sees is parsed JSON, where it is an
  // ordinary own property. This is the shape that has to be refused.
  const hostile = JSON.parse(JSON.stringify({
    schemaVersion: 1,
    subscriptions: [SHELF_SHOW],
    shows: {
      'feed-11111111': { feedUrl: 'javascript:alert(1)', title: 'script' },
      'feed-22222222': { feedUrl: 'https://feeds.example.org/a.xml', artUrl: '//cdn.example.org/a.png' },
      'feed-33333333': { feedUrl: 'https://user:hunter2@feeds.example.org/b.xml', title: 'userinfo' },
      'feed-44444444': { feedUrl: SHELF_FEED, title: 'ok', siteUrl: 'blob:https://example.org/xyz' },
      'feed-too-long': { feedUrl: SHELF_FEED, title: 'malformed id' }
    }
  }));
  Object.defineProperty(hostile.shows, '__proto__', {
    value: { feedUrl: SHELF_FEED, title: 'prototype' }, enumerable: true, writable: true, configurable: true
  });
  const refused = worker.normalizeVisitorLibrary(hostile);
  assert(!refused.error, 'a hostile payload is sanitised rather than rejected, so a broken client cannot wedge a transfer');
  const keptIds = Object.keys(refused.value.shows);
  equal(keptIds.join(','), 'feed-22222222,feed-44444444',
    'a show survives only when both its id is an id and its feed is a fetchable http(s) URL');
  equal(refused.value.shows['feed-22222222'].artUrl === undefined, true, 'a protocol-relative cover is dropped from a record that otherwise passed');
  equal(refused.value.shows['feed-44444444'].siteUrl === undefined, true, 'and so is a blob: link inside it');
  equal(refused.value.subscriptions.join(','), '', 'a subscription to a show that did not survive is not a subscription');
  assert(JSON.stringify(refused.value.shows).indexOf('__proto__') === -1,
    'and nothing is ever filed under a name a destination would set as a property on itself');

  const orphan = podcastLibrary({
    episodes: Object.assign({}, podcastLibrary().episodes, {
      'feed-55555555': [{ id: SHELF_EP1, title: 'An episode of a show nobody subscribes to', audioUrl: 'https://cdn.example.org/media/stray.mp3' }]
    }),
    progress: {
      [SHELF_EP1]: { episodeId: SHELF_EP1, positionSec: 10, completed: false, updatedAt: SIG_NOW },
      [SHELF_EP2]: { episodeId: SHELF_EP1, positionSec: 99, completed: false, updatedAt: SIG_NOW }
    },
    queue: [SHELF_EP2, SHELF_EP2, 'ep-deadbeef']
  });
  const tidied = worker.normalizeVisitorLibrary(orphan).value;
  equal(Object.keys(tidied.episodes).length, 1, 'a cached list under an unknown show id is dropped with it');
  equal(tidied.progress[SHELF_EP2] === undefined, true, 'a progress entry whose own id disagrees with its key is refused rather than renamed');
  equal(tidied.progress[SHELF_EP1].positionSec, 10, 'while the honest one is kept');
  equal(tidied.queue.join(','), SHELF_EP2, 'the queue is deduplicated and cannot name an episode that is not there');

  const mismatched = worker.normalizeVisitorLibrary(Object.assign(podcastLibrary(), { schemaVersion: 2 }));
  equal(mismatched.error, 'library_version_unsupported', 'a future format is named, so a client can tell the user to update');
  equal(worker.normalizeVisitorLibrary(Object.assign(podcastLibrary(), { schemaVersion: 0 })).error, 'library_version_unsupported', 'including a version that predates this one');
  equal(worker.normalizeVisitorLibrary('everything is a file').error, 'library_invalid', 'and a payload that is not an object at all is simply invalid');
});

await test('podcast: an oversized shelf is trimmed from what a destination can rebuild', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.160');

  const fat = { schemaVersion: 1, subscriptions: [], shows: {}, episodes: {}, opened: {}, queue: [], progress: {}, saved: [], preferences: { rate: 1.5 } };
  const paragraph = 'A long synopsis a destination can fetch from the publisher again. ';
  for (let i = 0; i < 200; i++) {
    const id = 'feed-' + (i + 1).toString(16).padStart(8, '0');
    fat.subscriptions.push(id);
    fat.shows[id] = {
      feedUrl: 'https://feeds.example.org/show-' + i + '/feed.xml',
      title: 'Show number ' + i + ': ' + 'recorded under the stars ',
      etag: 'W/"' + 'v'.repeat(60) + i + '"'
    };
    fat.episodes[id] = [];
    if (i < 50) {
      for (let n = 0; n < 2; n++) {
        fat.episodes[id].push({
          id: 'ep-' + (i * 10 + n).toString(16).padStart(8, '0'), guid: 'g-' + i + '-' + n,
          title: 'Episode ' + n, audioUrl: 'https://cdn.example.org/' + i + '/' + n + '.mp3',
          description: paragraph + paragraph
        });
      }
    }
  }
  const inputBytes = new TextEncoder().encode(JSON.stringify(fat)).length;
  assert(inputBytes > 65536 && inputBytes < 131072,
    'this shelf is over the storage cap but inside what a client may post, got ' + inputBytes + ' bytes');
  const trimmed = worker.normalizeVisitorLibrary(fat);
  assert(!trimmed.error, 'even a shelf nobody could really have is transferred rather than refused');
  const serialized = JSON.stringify(trimmed.value);
  const keptBytes = new TextEncoder().encode(serialized).length;
  assert(keptBytes <= 65536, 'the snapshot fits under the cap, got ' + keptBytes + ' bytes');
  assert(serialized.indexOf('long synopsis') === -1, 'the synopses go first, because the publisher still has them');
  equal(Object.keys(trimmed.value.shows).length, 200, 'what cannot be rebuilt — the subscriptions themselves — is kept whole');
  equal(trimmed.value.subscriptions.length, 200, 'in the owner\'s order, not truncated to what fit');
  equal(trimmed.value.preferences.rate, 1.5, 'preferences are never the part that gets cut');
  let keptEpisodes = 0;
  for (const list of Object.values(trimmed.value.episodes)) {
    for (const rec of list) {
      keptEpisodes += 1;
      assert(rec.id && rec.audioUrl && rec.description === undefined,
        'an episode that stays keeps what a destination needs to play it and drops only what it can refetch');
    }
  }
  assert(keptEpisodes > 0, 'a cached list is trimmed rather than dropped wholesale, kept ' + keptEpisodes + ' of 100');

  const sent = await exportShelf(env, phone.visitor_token, fat);
  equal(sent.data.podcast.attached, true, 'and such a shelf rides an ordinary ticket');
  equal(sent.data.podcast.shows, 200, 'every subscription is counted as it was stored');
  assert(sent.data.podcast.bytes <= 65536, 'the stored row is inside the same cap the client was given');

  // The transport guard is separate from the shape guard: a body nobody meant to send
  // is refused before it is parsed, not truncated.
  const enormous = await call(env, '/signals/visitor/export', {
    method: 'POST',
    ip: '198.51.100.160',
    headers: { Authorization: 'Visitor ' + phone.visitor_token },
    body: JSON.stringify({ podcast_library: { schemaVersion: 1, shows: { [SHELF_SHOW]: { feedUrl: SHELF_FEED, title: 'x'.repeat(200000) } } } })
  });
  equal(enormous.status, 413, 'a body far beyond any shelf is refused outright');
  equal(enormous.data.error, 'payload_too_large', 'with the honest name for what happened');
});

await test('podcast: a transfer with a shelf moves the notifications with it, unchanged', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.161');
  const kept = await announce(env, 'Daywatch');
  const dropped = await announce(env, 'Rainwatch');
  await dismiss(env, phone.visitor_token, dropped);
  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());
  equal(tableRows(env, 'signal_visitor_transfers').filter(r => !r.used_at).length, 1,
    'attaching a snapshot added no ticket and spent none');

  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: made.data.transfer_code } });
  const tablet = imported.data.visitor_token;
  equal(imported.data.dismissed_count, 1, 'the dismissal count arrived as it always has');
  const ids = await deliveredIds(env, tablet);
  equal(ids.indexOf(kept) >= 0, true, 'the announcement nobody dismissed is still there');
  equal(ids.indexOf(dropped) >= 0, false, 'and the one they dismissed stays dismissed on the new device');
  equal(shelfRows(env)[0].identity_id, imported.data.identity_id, 'the shelf is filed under the identity, not the code');
  assert(shelfRows(env)[0].payload.indexOf(made.data.transfer_code) === -1, 'and it never contains the ticket that carried it');
});

function skyVersion(env) {
  const row = env.__raw.prepare('SELECT version FROM signal_state WHERE singleton_id = 1').get();
  return row ? Number(row.version) : 0;
}

await test('podcast: one visitor packing up a shelf is nobody else\'s business', async () => {
  const env = createEnv();
  const phone = await issueVisitor(env, '198.51.100.162');
  const before = skyVersion(env);

  const made = await exportShelf(env, phone.visitor_token, podcastLibrary());
  equal(skyVersion(env), before, 'attaching a snapshot moved no shared counter');
  const imported = await visitorCall(env, '/signals/visitor/import', { body: { transfer_code: made.data.transfer_code } });
  equal(imported.status, 200, 'the transfer went through');
  equal(skyVersion(env), before, 'so did delivering it');

  // The only foreign key this feature adds, proved on the way out: a principal cannot
  // be retired and leave a shelf behind that a later identity might be handed.
  env.__raw.prepare('DELETE FROM signal_visitors WHERE identity_id = ?').run(phone.identity_id);
  equal(shelfRows(env).length, 0, 'retiring the identity takes the snapshot with it');
  equal(skyVersion(env), before, 'and none of it refetched anybody\'s sky');
});

await test('podcast: when only part of a shelf can fit, the shows at the top of the list are the part that does', async () => {
  const wide = { schemaVersion: 1, subscriptions: [], shows: {}, episodes: {}, opened: {}, queue: [], progress: {}, saved: [] };
  for (let i = 0; i < 200; i++) {
    const id = 'feed-' + (i + 1).toString(16).padStart(8, '0');
    wide.subscriptions.push(id);
    wide.shows[id] = {
      feedUrl: 'https://feeds.example.org/show-' + i + '/feed.xml',
      title: 'A deliberately long show title that goes on '.repeat(4) + i,
      etag: 'W/"' + 'v'.repeat(180) + i + '"'
    };
    wide.opened[id] = SIG_NOW * 1000 - i;
  }
  const cut = worker.normalizeVisitorLibrary(wide);
  assert(!cut.error, 'a shelf too wide to describe is still carried, not refused');
  const kept = Object.keys(cut.value.shows);
  assert(kept.length < 200 && kept.length >= 1, 'some shows had to be left out, got ' + kept.length);
  equal(kept.join(','), wide.subscriptions.slice(0, kept.length).join(','),
    'the ones kept are the ones the owner put first, in order');
  equal(cut.value.subscriptions.join(','), kept.join(','), 'and the subscription list is trimmed to match, so it never names a show that is not there');
  equal(Object.keys(cut.value.opened).length, kept.length, 'every surviving record keeps the rest of its own data');
  const first = cut.value.shows[kept[0]];
  assert(first.feedUrl && first.etag && first.title, 'records survive whole or not at all');
  assert(first.title.length <= 200, 'each field is capped on its own, so a cut never leaves half a title behind');
});

const failed = results.filter(r => !r.ok);
process.stdout.write('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed\n');
if (failed.length) {
  process.stdout.write('FAILURES:\n');
  for (const failure of failed) process.stdout.write('- ' + failure.name + ': ' + failure.error + '\n');
  process.exitCode = 1;
}
