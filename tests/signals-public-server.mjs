/* Mock Void Signals Worker + static file server for the browser suite.
 *
 * Listens on 127.0.0.1:8787 so the real index.html can be driven with
 * ?local-api=1, which is the page's own supported way to aim at a local worker.
 * Nothing here touches the deployed Worker or its D1: rows live in memory and
 * every write is journaled for the tests to assert against.
 *
 *   node tests/signals-public-server.mjs [port]
 */
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, extname } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] || 8787);
const TOKEN = 'Bearer test-token';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain'
};

let version = 4;
let now = () => Math.floor(Date.now() / 1000);
let failMode = 'off';
/* How long a catalogue read takes to answer, set by /__lag?ms=. A layer that waits on
   a re-read can only be caught by a fixture able to keep that read waiting; the ticket
   and the writes are never lagged, so what is slow is exactly what is being measured. */
let readLag = 0;
/* Two fixtures the shelf flow needs in order to be tested against a real backend rather
   than only against a cooperative one: a way to keep the acknowledgement waiting (so a
   page that waits on it can be caught out), and a way to stand up a Worker from before
   the feature, which mints a ticket but has no idea what podcast_library means. */
let libraryLag = 0;
let shelfSupported = true;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let writes = [];

/* Six rows spanning every status, and bodies that carry the URL cases the
   acceptance path needs. The ids are opaque 32-hex like the Worker's own. */
function seed() {
  const t = now();
  return [
    {
      id: 'bc30d9f543481df3cdde28de6a00b846', title: 'پیام تست', status: 'active', created_by: 'Reza',
      category: 'event', importance: 'important', state_version: 1,
      created_at: t - 3600, updated_at: t - 3600, published_at: t - 3600,
      scheduled_at: null, expires_at: null, profile_id: null,
      metadata: { lang: 'fa' },
      body: 'با این لینک میتوانید یک پادکست درجه یک را اضافه کنید ' +
        'https://minoodar.github.io/void/?follow=https%3A%2F%2Frss.com%2Fpodcasts%2Fdivan-khial%2F'
    },
    {
      id: '7295d5b6b259591901a8ae9201cc6c6b', title: 'تست 2', status: 'active', created_by: 'Reza',
      category: 'general', importance: 'ambient', state_version: 1,
      created_at: t - 900, updated_at: t - 900, published_at: t - 900,
      scheduled_at: null, expires_at: null, profile_id: null, metadata: { lang: 'fa' },
      body: 'این یک پیام تست است'
    },
    {
      id: '1111111111111111111111111111aaaa', title: 'Release notes', status: 'active', created_by: 'auto:golden_folder',
      category: 'release', importance: 'important', state_version: 3,
      created_at: t - 600, updated_at: t - 60, published_at: t - 60,
      scheduled_at: null, expires_at: t + 3600, profile_id: 'p-gold',
      metadata: {},
      body: 'Two lines here.\nSecond line with (parens) https://en.wikipedia.org/wiki/Void_(astronomy) and a tail.\n\n- bullet row'
    },
    {
      id: '2222222222222222222222222222bbbb', title: 'Draft never shown', status: 'draft', created_by: 'Reza',
      category: 'general', importance: 'ambient', state_version: 1,
      created_at: t - 30, updated_at: t - 30, published_at: null,
      scheduled_at: null, expires_at: null, profile_id: null, metadata: {},
      body: 'not public yet https://draft.example/'
    },
    {
      id: '3333333333333333333333333333cccc', title: 'Hidden note', status: 'hidden', created_by: 'Reza',
      category: 'general', importance: 'ambient', state_version: 2,
      created_at: t - 700, updated_at: t - 200, published_at: t - 700,
      scheduled_at: null, expires_at: null, profile_id: null, metadata: {},
      body: 'hidden https://hidden.example/'
    },
    {
      id: '4444444444444444444444444444dddd', title: 'Revoked notice', status: 'revoked', created_by: 'auto:golden_folder',
      category: 'maintenance', importance: 'important', state_version: 4,
      created_at: t - 800, updated_at: t - 400, published_at: t - 800,
      scheduled_at: null, expires_at: null, profile_id: null, metadata: {},
      body: 'revoked https://revoked.example/'
    },
    {
      id: '5555555555555555555555555555eeee', title: 'Already expired', status: 'active', created_by: 'Reza',
      category: 'general', importance: 'ambient', state_version: 2,
      created_at: t - 5000, updated_at: t - 100, published_at: t - 5000,
      scheduled_at: null, expires_at: t - 60, profile_id: null, metadata: {},
      body: 'gone https://expired.example/'
    },
    {
      id: '6666666666666666666666666666ffff', title: 'Scheduled ahead', status: 'scheduled', created_by: 'Reza',
      category: 'event', importance: 'ambient', state_version: 1,
      created_at: t - 10, updated_at: t - 10, published_at: null,
      scheduled_at: t + 3600, expires_at: null, profile_id: null, metadata: {},
      body: 'soon https://scheduled.example/'
    }
  ];
}

let rows = seed();

const profiles = {
  'p-gold': {
    id: 'p-gold', name: 'Gold default', version: 2,
    settings: {
      preset: 'organic', style: 'spark', color: 'gold', motion: 'animated', size: 1.15,
      brightness: 1.2, glow: 1.4, softness: 0.2, motionIntensity: 1.1,
      glowTransitionMs: 900, drift: 0.5
    }
  },
  'p-ice': {
    id: 'p-ice', name: 'Ice', version: 1,
    settings: {
      preset: 'circular', style: 'point', color: 'ice', motion: 'static', size: 0.8,
      brightness: 0.9, glow: 0.6, softness: 0, motionIntensity: 0.4,
      glowTransitionMs: 400, drift: 0.1
    }
  }
};
let assignments = { global: 'p-gold', byCategory: { release: 'p-ice' }, byImportance: {} };

/* ---------------- visitor identity (mock) ----------------
 * The Worker stores only keyed hashes; a mock that hashed would be a mock that
 * proves nothing about storage, so here the token is the map key and the difference
 * is written down rather than hidden. The behaviour that matters for the page — one
 * identity per device, dismissals attached to the identity and to nobody else, a
 * ticket that works once — is reproduced exactly, including the caps. */
const AUTOMATIC = new Set(['auto:golden_folder', 'auto:podcast']);
const TRANSFER_TTL = 300;
const TRANSFER_MAX_WINDOW = 6;
const ISSUE_MAX_WINDOW = 20;
let visitors = {};   // identity_id -> { created_at, last_seen_at, dismissed: {} }
let credentials = {}; // token -> identity_id
let transfers = {};   // code -> { identity_id, created_at, expires_at, used_at }
/* The podcast shelf a ticket carries. Keyed by identity, not by code: a code is spent the
   moment a shelf becomes readable, and a spent code must not stay a way to read somebody's
   library. Same shape as signal_visitor_library in worker.js, including the rule that the
   row is only deleted when a device says the write took. */
let libraries = {};   // identity_id -> { payload, expires_at, delivered_at }
const LIBRARY_GRACE = 1800;

function hex(len) {
  let s = '';
  while (s.length < len) s += Math.random().toString(16).slice(2);
  return s.slice(0, len);
}
function visitorOf(req) {
  const m = /^Visitor\s+([0-9a-f]{64})\s*$/i.exec(String(req.headers.authorization || ''));
  if (!m) return null;
  const identity = credentials[m[1].toLowerCase()];
  return identity ? { token: m[1].toLowerCase(), identity_id: identity } : null;
}
function dismissedFor(req) {
  const v = visitorOf(req);
  return v && visitors[v.identity_id] ? visitors[v.identity_id].dismissed : {};
}
function ipOf(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'peer').split(',')[0].trim();
}
function visitorLens(req) {
  const v = visitorOf(req);
  if (!v || !visitors[v.identity_id]) return undefined;
  const dismissed = visitors[v.identity_id].dismissed;
  const times = Object.keys(dismissed).map((k) => dismissed[k]);
  return {
    identity_id: v.identity_id,
    dismissed_count: times.length,
    dismissal_version: times.length ? Math.max.apply(null, times) : 0
  };
}

const VISITOR_DISMISS_MAX = 200;

function identityOf(req) {
  const v = visitorOf(req);
  return v && visitors[v.identity_id] ? v.identity_id : null;
}
function lensOf(identityId) {
  const dismissed = visitors[identityId].dismissed;
  const ids = Object.keys(dismissed);
  return {
    dismissed_count: ids.length,
    dismissal_version: ids.length ? Math.max.apply(null, ids.map((k) => dismissed[k])) : 0
  };
}
function issueCount(ip) {
  return Object.keys(visitors).filter((id) => visitors[id].issuer === ip && now() - visitors[id].created_at < 3600).length;
}
function recentTickets(identityId) {
  return Object.keys(transfers).filter((c) => transfers[c].identity_id === identityId && now() - transfers[c].created_at < 3600).length;
}

/* The four write routes, shaped exactly like the Worker's answers so the page is
   tested against the contract it will meet in production, not against a friendlier
   invention. Caps are reproduced for the paths the browser can actually reach. */
function visitorIssue(req, res) {
  const identityId = identityOf(req);
  if (identityId) {
    visitors[identityId].last_seen_at = now();
    return json(res, 200, Object.assign({ ok: true, renewed: true, identity_id: identityId },
      lensOf(identityId), { server_time: now() }));
  }
  const ip = ipOf(req);
  if (issueCount(ip) >= ISSUE_MAX_WINDOW) {
    return json(res, 429, { ok: false, error: 'too_many_identities', retry_after: 3600 });
  }
  const token = hex(64);
  const fresh = hex(32);
  visitors[fresh] = { created_at: now(), last_seen_at: now(), issuer: ip, dismissed: {} };
  credentials[token] = fresh;
  writes.push({ kind: 'issue', identity_id: fresh, ip: ip });
  return json(res, 201, {
    ok: true, renewed: false, identity_id: fresh, visitor_token: token,
    dismissed_count: 0, dismissal_version: 0, server_time: now()
  });
}

async function visitorExport(req, res) {
  const identityId = identityOf(req);
  if (!identityId) return json(res, 401, { ok: false, error: 'visitor_required' });
  const body = await readBody(req);
  const shelf = shelfSupported && body ? body.podcast_library : null;
  const state = shelfSupported && body && body.library_state ? String(body.library_state) : '';
  /* A body that carries no library at all is an older client and changes nothing. A body
     that carries an empty one is a device saying "I have no shows", which retires the
     snapshot a previous export attached — the same split worker.js makes. */
  const sent = shelf !== undefined && shelf !== null;
  const normalized = sent && typeof shelf === 'object' && !Array.isArray(shelf) &&
    Object.keys(shelf.shows || {}).length + (shelf.subscriptions || []).length > 0 ? shelf : null;
  /* Only the hourly budget refuses. A replacement is intentional, so it retires the
     previous live ticket instead — and only after the new one is certain to exist, so
     a refused export leaves the old code redeemable, as the Worker does. */
  if (recentTickets(identityId) >= TRANSFER_MAX_WINDOW) {
    return json(res, 429, { ok: false, error: 'transfer_limit', retry_after: 3600 });
  }
  const code = hex(32);
  transfers[code] = { identity_id: identityId, created_at: now(), expires_at: now() + TRANSFER_TTL, used_at: null };
  Object.keys(transfers).forEach((c) => {
    if (c !== code && transfers[c].identity_id === identityId && !transfers[c].used_at && transfers[c].expires_at > now()) {
      transfers[c].used_at = now();
    }
  });
  let podcast = null;
  if (!shelfSupported) {
    /* A Worker from before the feature: it reads no shelf field, stores nothing, and
       answers with no podcast key at all. Any snapshot already filed is nobody's
       business here, so it is left exactly where it is. */
  } else if (normalized) {
    libraries[identityId] = {
      payload: normalized, expires_at: transfers[code].expires_at, delivered_at: null
    };
    podcast = { attached: true, shows: Object.keys(normalized.shows || {}).length || (normalized.subscriptions || []).length };
  } else if (state === 'unavailable') {
    /* The Worker's third answer: a device that could not read its own shelf says nothing
       about the snapshot it filed earlier, so that one stays where it is. */
    podcast = { attached: false, reason: 'unavailable', cleared: false };
  } else {
    const cleared = !!libraries[identityId];
    delete libraries[identityId];
    podcast = sent ? { attached: false, reason: normalized === null ? 'empty' : 'not_sent', cleared: cleared }
                   : { attached: false, reason: 'not_sent' };
  }
  writes.push({
    kind: 'export', identity_id: identityId, code: code, shows: (podcast && podcast.shows) || 0,
    /* Which of the three answers this export actually was, so a test can say
       "the snapshot survived an unavailable export" instead of guessing from the table. */
    state: !shelfSupported ? 'unsupported' : (normalized ? 'sent' : (state === 'unavailable' ? 'unavailable' : (sent ? 'empty' : 'not_sent')))
  });
  const answer = { ok: true, transfer_code: code, expires_at: transfers[code].expires_at, server_time: now() };
  if (podcast) answer.podcast = podcast;
  return json(res, 201, answer);
}

/* POST /signals/visitor/library — the destination's own door onto its own shelf, for the
   one job the import response could not do: arrive later, once the storage has room. */
async function visitorLibrary(req, res) {
  const identityId = identityOf(req);
  if (!identityId) return json(res, 401, { ok: false, error: 'visitor_required' });
  const body = await readBody(req);
  if (libraryLag) await sleep(libraryLag);
  const action = body && body.action === 'ack' ? 'ack' : 'read';
  const row = libraries[identityId];
  if (action === 'ack') {
    const cleared = !!row;
    delete libraries[identityId];
    writes.push({ kind: 'library-ack', identity_id: identityId, cleared: cleared });
    return json(res, 200, { ok: true, action: 'ack', cleared: cleared, server_time: now() });
  }
  if (!row || row.expires_at <= now()) {
    if (row) delete libraries[identityId];
    return json(res, 200, { ok: true, action: 'read', podcast_library: null, server_time: now() });
  }
  /* The Worker's rule, mirrored: the first device to be handed the shelf — whether by a
     scan or by this read — starts the grace window, and no later read extends it. A
     device that keeps failing to write must not be able to keep its metadata alive in
     the cloud by asking for it again. */
  if (row.delivered_at === null) {
    row.delivered_at = now();
    row.expires_at = now() + LIBRARY_GRACE;
  }
  return json(res, 200, { ok: true, action: 'read', podcast_library: row.payload, server_time: now() });
}

async function visitorImport(req, res) {
  const body = await readBody(req);
  const code = body && typeof body.transfer_code === 'string' ? body.transfer_code.trim().toLowerCase() : '';
  const ticket = /^[0-9a-f]{32}$/.test(code) ? transfers[code] : null;
  /* Unknown, spent and expired all answer the same way, exactly as the Worker does:
     an export must not become a way to ask whether somebody else has scanned it. */
  if (!ticket || ticket.used_at || ticket.expires_at <= now()) {
    return json(res, 400, { ok: false, error: 'invalid_transfer' });
  }
  ticket.used_at = now();
  const presenter = visitorOf(req);
  const identityId = ticket.identity_id;
  if (!visitors[identityId]) visitors[identityId] = { created_at: now(), last_seen_at: now(), issuer: 'imported', dismissed: {} };
  visitors[identityId].last_seen_at = now();
  let token = null;
  if (presenter) {
    credentials[presenter.token] = identityId;
  } else {
    token = hex(64);
    credentials[token] = identityId;
  }
  writes.push({ kind: 'import', identity_id: identityId, presenter: !!presenter });
  /* The shelf travels with the identity it belongs to, in the same answer that hands this
     device its credential — which is what makes a second scan, a second prompt and a
     separate podcast handoff all unnecessary. An expired row is dropped here rather than
     delivered and then deleted. */
  const row = libraries[identityId];
  const carried = row && row.expires_at > now() ? row.payload : null;
  if (row && !carried) delete libraries[identityId];
  if (carried) {
    /* Delivered once, then held for the grace window: the device has the payload but has
       not yet said it wrote it, and that is exactly the period a retry needs. A second
       delivery does not buy a second window, same as the Worker's own helper. */
    if (row.delivered_at === null) {
      row.delivered_at = now();
      row.expires_at = now() + LIBRARY_GRACE;
    }
    writes.push({ kind: 'library-delivered', identity_id: identityId });
  }
  return json(res, 200, Object.assign({ ok: true, identity_id: identityId, visitor_token: token },
    lensOf(identityId), carried ? { podcast_library: carried, podcast: { shows: Object.keys(carried.shows || {}).length } } : {},
    { server_time: now() }));
}

async function visitorDismiss(req, res) {
  const identityId = identityOf(req);
  if (!identityId) return json(res, 401, { ok: false, error: 'visitor_required' });
  const body = await readBody(req);
  const id = body && typeof body.id === 'string' ? body.id.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{32}$/.test(id)) return json(res, 400, { ok: false, error: 'invalid_id' });
  const row = rows.find((r) => r.id === id);
  const dismissed = visitors[identityId].dismissed;
  /* Same gate as the Worker: only a row this identity could have been served, and
     only an automatic author, leaves a record. The answer never says which. */
  if (row && eligible(row) && AUTOMATIC.has(row.created_by || '') &&
      !(id in dismissed) && Object.keys(dismissed).length < VISITOR_DISMISS_MAX) {
    dismissed[id] = now();
    writes.push({ kind: 'dismiss', identity_id: identityId, id: id });
  }
  return json(res, 202, { ok: true, server_time: now() });
}

function eligible(row) {
  if (row.expires_at !== null && row.expires_at <= now()) return false;
  if (row.status === 'active') return true;
  return row.status === 'scheduled' && row.scheduled_at !== null && row.scheduled_at <= now();
}

function publicRow(row) {
  return {
    id: row.id, title: row.title, body: row.body, category: row.category,
    importance: row.importance, type: row.importance,
    automatic: AUTOMATIC.has(row.created_by || ''),
    published_at: row.published_at, expires_at: row.expires_at,
    profile_id: row.profile_id, metadata: row.metadata || {}
  };
}
function adminRow(row) {
  return Object.assign(publicRow(row), {
    status: row.status, state_version: row.state_version, created_at: row.created_at,
    updated_at: row.updated_at, scheduled_at: row.scheduled_at,
    expired: row.expires_at !== null && row.expires_at <= now(),
    eligible: eligible(row), next_transition: row.status === 'active' ? ['hide', 'revoke'] : []
  });
}
const feed = (dismissed) => rows.filter((row) => eligible(row) && !(dismissed && dismissed[row.id]))
  .sort((a, b) => (b.published_at || 0) - (a.published_at || 0))
  .map(publicRow);

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

/* A real, decodable tone: 8 kHz mono PCM. The music auto-hide suite is defined by
   *actively playing*, so it cannot be proven on a mocked flag — the browser has to reach
   the native `playing` event from an actual source. Generated per request instead of
   committed as a binary test asset. */
function toneWav(sec) {
  const rate = 8000, n = rate * sec, body = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 0.7 * (i / rate));
    body.writeInt16LE(Math.round(32767 * 0.35 * env * Math.sin(2 * Math.PI * 220 * (i / rate))), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + body.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(body.length, 40);
  return Buffer.concat([head, body]);
}

function readBody(req) {
  return new Promise((done) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { done(raw ? JSON.parse(raw) : {}); } catch (e) { done({}); }
    });
  });
}

function authorized(req) {
  return String(req.headers.authorization || '') === TOKEN;
}

/* The shell loads other tabs on boot; these answer benignly so a signal
   failure cannot be hidden behind unrelated "offline" noise.
   The shell authenticates with `Authorization: Bearer <secret>` and no body, like the
   real worker (worker/letters/worker.js:472-477 reads the header only and serves
   /admin/session as a GET), so a body-token check here would 401 every login. */
async function handleAdmin(req, res, path) {
  if (path === '/admin/session') {
    writes.push({ kind: 'session', at: now() });
    return authorized(req)
      ? json(res, 200, { ok: true, role: 'owner', scopes: ['signals', 'letters', 'tracks'] })
      : json(res, 401, { ok: false, error: 'unauthorized' });
  }
  if (!authorized(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
  if (/^\/admin\/(tracks|letters|domain-|visitors)/.test(path)) {
    return json(res, 200, { ok: true, items: [], tracks: [], letters: [], total: 0, count: 0 });
  }
  const del = /^\/admin\/signals\/messages\/([0-9a-f]{32})$/.exec(path);
  if (del && req.method === 'DELETE') {
    const row = rows.find((r) => r.id === del[1]);
    writes.push({ kind: 'delete', id: del[1] });
    if (!row) return json(res, 404, { ok: false, error: 'signal_not_found' });
    rows = rows.filter((r) => r.id !== del[1]);
    version++;
    return json(res, 200, { ok: true, removed: del[1], version });
  }
  const m = /^\/admin\/signals\/messages\/([0-9a-f]{32})(\/transition)?$/.exec(path);
  const list = /^\/admin\/signals\/messages$/.exec(path);
  if (list && req.method === 'GET') {
    return json(res, 200, {
      ok: true, version, items: rows.map(adminRow), total: rows.length,
      limit: 50, offset: 0, server_time: now(),
      totals: { active: rows.filter((r) => r.status === 'active').length, all: rows.length }
    });
  }
  if (list && req.method === 'POST') {
    const b = await readBody(req);
    const id = Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32);
    rows.push({
      id, title: b.title, body: b.body, category: b.category || 'general',
      importance: b.importance || 'ambient', status: b.status || 'draft',
      state_version: 1, created_at: now(), updated_at: now(), created_by: b.created_by || 'tester',
      published_at: (b.status || 'draft') === 'active' ? now() : null,
      scheduled_at: b.scheduled_at || null, expires_at: null,
      profile_id: null, metadata: {}
    });
    version++;
    writes.push({ kind: 'create', id, at: now() });
    return json(res, 201, { ok: true, message: adminRow(rows[rows.length - 1]), version });
  }
  if (m && req.method === 'GET') {
    const row = rows.find((r) => r.id === m[1]);
    return row ? json(res, 200, {
      ok: true, message: adminRow(row), profile: null,
      allowed_transitions: ['hide', 'revoke'], version, server_time: now()
    }) : json(res, 404, { ok: false, error: 'signal_not_found' });
  }
  if (m && req.method === 'PUT') {
    const row = rows.find((r) => r.id === m[1]);
    if (!row) return json(res, 404, { ok: false, error: 'signal_not_found' });
    const b = await readBody(req);
    writes.push({ kind: 'update', id: row.id, body: b, sent: Object.keys(b).sort() });
    if (b.expected_version !== row.state_version) {
      return json(res, 409, { ok: false, error: 'stale_snapshot', current_version: row.state_version });
    }
    if (b.status || b.expires_at !== undefined) {
      return json(res, 400, { ok: false, error: 'status_requires_transition' });
    }
    if (typeof b.title !== 'string' || !b.title.trim()) {
      return json(res, 400, { ok: false, error: 'title_required' });
    }
    /* No markup rule here: the Worker stopped refusing angle brackets because
       every renderer writes signal text with textContent, and this fixture has
       to answer the way the Worker does, not the way it used to. */
    row.title = b.title;
    row.body = String(b.body || '');
    row.state_version++;
    row.updated_at = now();
    version++;
    return json(res, 200, { ok: true, message: adminRow(row), version });
  }
  if (m && m[2] && req.method === 'POST') {
    const row = rows.find((r) => r.id === m[1]);
    const b = await readBody(req);
    writes.push({ kind: 'transition', id: row && row.id, action: b.action });
    if (!row) return json(res, 404, { ok: false, error: 'signal_not_found' });
    if (b.expected_version !== row.state_version) {
      return json(res, 409, { ok: false, error: 'stale_snapshot', current_version: row.state_version });
    }
    const next = { hide: 'hidden', revoke: 'revoked', publish: 'active', reopen: 'draft', schedule: 'scheduled' }[b.action];
    if (!next) return json(res, 400, { ok: false, error: 'invalid_transition' });
    row.status = next;
    if (next === 'active') row.published_at = now();
    row.state_version++;
    row.updated_at = now();
    version++;
    return json(res, 200, { ok: true, message: adminRow(row), action: b.action, version });
  }
  if (/^\/admin\/signals\/profiles$/.test(path)) {
    return json(res, 200, {
      ok: true, version, items: Object.values(profiles).map((p) => ({
        id: p.id, name: p.name, current_version: p.version, active_version: p.version,
        settings: p.settings, scopes: []
      }))
    });
  }
  if (/^\/admin\/signals\/assignments$/.test(path)) {
    return json(res, 200, { ok: true, version, items: [] });
  }
  if (/^\/admin\/signals\/state$/.test(path)) {
    return json(res, 200, { ok: true, version });
  }
  return json(res, 404, { ok: false, error: 'not_found', path });
}

async function handlePublic(req, res, path, query) {
  if (failMode === '500') return json(res, 503, { ok: false, error: 'unavailable' });
  if (failMode === 'malformed') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('this is not json {{{');
  }
  if (failMode === 'empty') return json(res, 200, { ok: true, version, messages: [], profiles: {}, assignments: {} });
  const dismissed = dismissedFor(req);
  if (req.method === 'POST') {
    if (path === '/signals/visitor') return visitorIssue(req, res);
    if (path === '/signals/visitor/export') return visitorExport(req, res);
    if (path === '/signals/visitor/library') return visitorLibrary(req, res);
    if (path === '/signals/visitor/import') return visitorImport(req, res);
    if (path === '/signals/visitor/dismiss') return visitorDismiss(req, res);
    /* Mirrors the Worker: a read-only resource dislikes the verb, an unknown path is
       simply not there. PUT/DELETE/PATCH fall through to 405 below. */
    if (path === '/signals' || path === '/signals/version' || path === '/signals/messages' ||
        path.indexOf('/signals/messages/') === 0 || path === '/signals/profile' || path === '/signals/state') {
      return json(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    return json(res, 404, { ok: false, error: 'not_found', path });
  }
  if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method_not_allowed' });
  if (path === '/signals/version') {
    const body = { ok: true, version, server_time: now() };
    const lens = visitorLens(req);
    if (lens) body.visitor = lens;
    return json(res, 200, body);
  }
  if (path === '/signals/visitor') {
    const identityId = identityOf(req);
    if (!identityId) return json(res, 401, { ok: false, error: 'visitor_required' });
    const ids = Object.keys(visitors[identityId].dismissed);
    return json(res, 200, Object.assign({
      ok: true, identity_id: identityId,
      dismissed_signal_ids: ids.sort((a, b) => visitors[identityId].dismissed[b] - visitors[identityId].dismissed[a] || (a < b ? -1 : 1)),
      server_time: now()
    }, lensOf(identityId)));
  }
  if (path === '/signals/messages') {
    if (readLag) await sleep(readLag);
    const limit = Math.min(60, Math.max(1, Number(query.get('limit')) || 60));
    return json(res, 200, { ok: true, version, server_time: now(), messages: feed(dismissed).slice(0, limit) });
  }
  if (path === '/signals/state') {
    if (readLag) await sleep(readLag);
    const body = { ok: true, version, server_time: now(), messages: feed(dismissed), profiles, assignments };
    const lens = visitorLens(req);
    if (lens) body.visitor = lens;
    return json(res, 200, body);
  }
  const one = /^\/signals\/messages\/([0-9a-f]{32})$/.exec(path);
  if (one) {
    const row = rows.find((r) => r.id === one[1]);
    /* Uniform refusal: an ineligible row, a row this visitor already closed, and a
       missing row are indistinguishable. */
    if (!row || !eligible(row) || dismissed[row.id]) {
      return json(res, 404, { ok: false, error: 'message_not_available' });
    }
    return json(res, 200, { ok: true, message: publicRow(row) });
  }
  const asset = /^\/signals\/profile$/.exec(path);
  if (asset) {
    const body = { ok: true, version, profiles, assignments };
    const lens = visitorLens(req);
    if (lens) body.visitor = lens;
    return json(res, 200, body);
  }
  return json(res, 404, { ok: false, error: 'not_found', path });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1:' + PORT);
  const path = decodeURIComponent(url.pathname);
  /* The target and the Referer are recorded verbatim, the credential only as a
     yes-or-no: a fixture that logs a bearer secret would be the same mistake the
     Worker is being checked for not making. */
  if (server.log.length < 5000) {
    server.log.push({
      method: req.method, path,
      target: String(req.url || ''),
      search: url.search,
      referer: String(req.headers.referer || ''),
      authorization: !!req.headers.authorization
    });
  }
  if (path === '/__writes') return json(res, 200, { writes });
  if (path === '/__requests') return json(res, 200, { log: server.log });
  if (path === '/__visitors') {
    return json(res, 200, {
      identities: Object.keys(visitors).length,
      credentials: Object.keys(credentials).length,
      transfers: Object.keys(transfers).map((c) => ({
        code: c, identity_id: transfers[c].identity_id, used_at: transfers[c].used_at, expires_at: transfers[c].expires_at
      })),
      /* Rows, not payloads: a test needs to see that a shelf exists, how big it is and
         whether it was confirmed away. The payload itself is read through the product's
         own endpoint, which is the only way to prove that route requires a credential. */
      libraries: Object.keys(libraries).map((id) => ({
        identity_id: id, shows: Object.keys(libraries[id].payload.shows || {}).length,
        bytes: JSON.stringify(libraries[id].payload).length,
        expires_at: libraries[id].expires_at, delivered_at: libraries[id].delivered_at
      })),
      dismissed: Object.keys(visitors).reduce((acc, id) => {
        acc[id] = visitors[id].dismissed;
        return acc;
      }, {})
    });
  }
  if (req.method === 'OPTIONS') {
    /* The page sends Authorization and a JSON body, so a cross-origin probe would
       preflight. Same answer as the Worker, so a suite pointed at another origin
       cannot fail on plumbing instead of behaviour. */
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '600',
      'Cache-Control': 'no-store'
    });
    return res.end();
  }
  if (path === '/__tone.wav') {
    /* ?sec= picks the length in seconds. Any other query makes the URL unique, which is how
       one generated file becomes several tracks: the player's duplicate check keys on the
       URL, so an identical address is never queued twice. */
    const sec = Math.max(1, Math.min(30, Number(url.searchParams.get('sec')) || 4));
    const buf = toneWav(sec);
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    return res.end(buf);
  }
  if (path === '/__reset') {
    rows = seed();
    version = 4;
    writes = [];
    server.log = [];
    failMode = 'off';
    readLag = 0;
    libraryLag = 0;
    shelfSupported = true;
    libraries = {};
    visitors = {};
    credentials = {};
    transfers = {};
    return json(res, 200, { ok: true });
  }
  if (path === '/__fail') {
    failMode = url.searchParams.get('mode') || 'off';
    return json(res, 200, { ok: true, failMode });
  }
  if (path === '/__lag') {
    readLag = Math.max(0, Math.min(60000, Number(url.searchParams.get('ms')) || 0));
    if (url.searchParams.has('library')) {
      libraryLag = Math.max(0, Math.min(60000, Number(url.searchParams.get('library')) || 0));
    }
    return json(res, 200, { ok: true, readLag, libraryLag });
  }
  if (path === '/__shelf') {
    shelfSupported = url.searchParams.get('state') !== 'off';
    return json(res, 200, { ok: true, shelfSupported });
  }
  if (path === '/__seed') {
    const b = await readBody(req);
    if (b.version !== undefined) version = Number(b.version);
    if (b.assignments) assignments = b.assignments;
    if (b.push) rows = rows.concat(b.push.map((r) => Object.assign({
      state_version: 1, created_at: now(), updated_at: now(), scheduled_at: null,
      expires_at: null, profile_id: null, metadata: {}, published_at: now()
    }, r, { status: r.status || 'active' })));
    if (b.status) {
      const row = rows.find((r) => r.id === b.status.id);
      if (row) {
        row.status = b.status.status;
        row.state_version++;
        if (row.status === 'active') row.published_at = now();
      }
    }
    if (b.expires) {
      const row = rows.find((r) => r.id === b.expires.id);
      if (row) {
        row.expires_at = b.expires.at;
        row.state_version++;
      }
    }
    if (!b.quiet) version++;
    return json(res, 200, { ok: true, version, eligible: feed().length });
  }
  if (path.indexOf('/admin/') === 0) return handleAdmin(req, res, path);
  if (path.indexOf('/signals') === 0) return handlePublic(req, res, path, url.searchParams);
  if (path === '/tracks/domains') return json(res, 200, { ok: true, tracks: {} });
  if (path === '/tracks') return json(res, 200, { ok: true, tracks: [], items: [] });
  if (path === '/letters/count') return json(res, 200, { ok: true, count: 0 });
  if (path.indexOf('/void/') === 0 || path === '/') {
    /* Pages serves the app under /void/, so the same tree answers both roots. */
    return serveFile(path.replace(/^\/void/, '') || '/index.html', res);
  }
  return serveFile(path, res);
});

function serveFile(path, res) {
  const rel = path === '/' ? '/index.html' : path;
  const file = join(root, rel);
  if (!file.startsWith(root) || extname(file) === '.sql' || rel.indexOf('secrets') >= 0) {
    return json(res, 403, { ok: false, error: 'refused' });
  }
  return stat(file).then((s) => {
    if (!s.isFile()) throw new Error('not a file');
    return readFile(file);
  }).then((buf) => {
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(buf);
  }).catch(() => json(res, 404, { ok: false, error: 'no_such_file', path: rel }));
}

server.log = [];
server.listen(PORT, '127.0.0.1', () => {
  console.log('signals mock worker + static server on http://127.0.0.1:' + PORT);
  console.log('eligible rows:', feed().length, '| version', version);
});
