// Void Galaxy Music — "Message to God" letters service.
// Deployed as the standalone Worker `void-galaxy-letters`.
//
// Privacy: a raw IP is used only in memory to derive
//   HMAC-SHA-256(LETTER_SALT, "letters:v1|" + ip)   (letter senders)
//   HMAC-SHA-256(LETTER_SALT, "visitors:v1|" + ip)  (visitor counting)
//   HMAC-SHA-256(LETTER_SALT, "votes:v1|" + ip)     (letter votes)
//   HMAC-SHA-256(LETTER_SALT, "admin:v1|" + ip)     (failed admin logins)
// and is never stored or logged. The domain prefix keeps the hash spaces
// independent, so one row can never be matched against another.
//
// One more hash space, for automatic publication events rather than for clients:
//   HMAC-SHA-256(LETTER_SALT, "signals:v1|" + source + "|" + sourceId)
// Its pre-image is a public source id, never an IP address. It gives every
// automatic Signal a stable identity so a replayed event collides instead of
// announcing twice, and so the owning row can be found again without a source
// column. The salt never leaves the Worker and the id is never derived in the page.
//
// The visitor counter lives here too: /visitors/hit and /visitors/stats read the
// visitors/daily/rate tables of this same database (see migrations).

const PROD_ORIGINS = new Set([
  'https://minoodar.github.io',
  'https://void.runs-at.dev'
]);
// Phase A design assumption, not a proven production ceiling.
const GLOBAL_HOURLY_LIMIT = 500;
// Three letters per sender inside a sliding 24h window. Enforced by the guarded
// claim INSERT, not by this number alone; the quota route reports it verbatim.
const DAILY_SENDER_LIMIT = 3;
const DAY_SEC = 86400;
// Idempotency is kept for the longest possible letter lifetime (90d).
const SUBMISSION_RETENTION_SEC = 7776000;
const MAX_BODY_BYTES = 4096;
const MAX_TRACK_BODY_BYTES = 8192;
const DEFAULT_PAGE = 20;
const MAX_PAGE = 50;
const MAX_ADMIN_PAGE = 500;
const MAX_TRACKS = 200;
const PRUNE_PER_RUN = 25;
const VISITOR_HIT_LIMIT = 60;
const VISITOR_WINDOW_SEC = 3600;
// Failed admin logins per IP per hour; a successful login is never counted.
const ADMIN_AUTH_HOURLY_LIMIT = 10;
const DEV_SALT = 'DEV_FALLBACK_SALT_DO_NOT_USE_IN_PROD';
const RESET_CONFIRMATION = 'RESET GALAXY';
const TRACK_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LETTER_SORTS = Object.freeze({
  seq: 'seq',
  created: 'created_at',
  expires: 'expires_at',
  id: 'id'
});

const TTL_MAP = Object.freeze({
  '24h': 86400,
  '7d': 604800,
  '30d': 2592000,
  '90d': 7776000
});

// Symbolic presence is a fixed vocabulary, never free text: only these names
// may reach the database, and anything else reads back as 'none'.
const PRESENCE_VALUES = Object.freeze({
  none: 1,
  human: 1,
  moon: 1,
  root: 1,
  unknown: 1
});

function presenceOf(value) {
  return typeof value === 'string' && PRESENCE_VALUES[value] === 1 ? value : 'none';
}

const VOTE_TYPES = Object.freeze({ like: 1, dislike: 1 });
const VOTE_HOURLY_LIMIT = 30;
// A letter can never outlive 90 days from creation and always keeps a small
// minimum before it fades, no matter how many dislikes arrive.
const MAX_LIFETIME_SEC = 7776000;
const MIN_REMAINING_SEC = 3600;

// Reject non-printable controls and bidi embedding/override markers.
const CONTROL_OR_BIDI_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
// ZWNJ/ZWJ are legitimate Persian and emoji orthography, so the stored body
// keeps them. Only non-orthographic zero-width characters are removed from
// storage; a derived copy with every zero-width character removed is used for
// link detection so they cannot split a URL. Unpaired surrogates are rejected.
const STORAGE_ZERO_WIDTH_REGEX = /[\u200B\u2060\uFEFF]/g;
const DETECTION_ZERO_WIDTH_REGEX = /[\u200B-\u200D\u2060\uFEFF]/g;
const LONE_SURROGATE_REGEX = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LINK_DETECTOR_REGEX = /(?:https?:\/\/|ftp:\/\/|\/\/|www\.)[^\s/$.?#].[^\s]*|[a-z0-9-]+\.(?:com|org|net|edu|gov|io|co|me|info|biz|dev|app|ai|xyz)\b|\b\d{1,3}(?:\.\d{1,3}){3}\b/i;
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Public letter ids are 32 lowercase hex characters (see randomId()).
const LETTER_ID_REGEX = /^[0-9a-f]{32}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors = corsFor(origin, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: cors.allowed ? 204 : 403, headers: cors.headers });
    }

    try {
      if (origin && !cors.allowed) return json({ ok: false, error: 'forbidden' }, 403, cors.headers);
      if (url.pathname === '/letters/count' && request.method === 'GET') {
        return await countLetters(env, cors);
      }
      // Must stay above /letters/:id, or "quota" is read as a letter id.
      if (url.pathname === '/letters/quota' && request.method === 'GET') {
        return await senderQuota(request, env, cors);
      }
      if (url.pathname.startsWith('/letters/') && url.pathname.endsWith('/vote') &&
          ['POST', 'PUT', 'DELETE'].indexOf(request.method) !== -1) {
        const id = url.pathname.slice('/letters/'.length, -'/vote'.length);
        if (request.method === 'POST') return await voteLetter(request, id, env, cors);
        if (request.method === 'PUT') return await putVote(request, id, env, cors);
        return await deleteVote(request, id, env, cors);
      }
      if (url.pathname.startsWith('/letters/') && request.method === 'GET') {
        return await getLetterById(url.pathname.slice('/letters/'.length), env, cors);
      }
      if (url.pathname === '/letters' && request.method === 'GET') {
        return await listLetters(url, env, cors);
      }
      if (url.pathname === '/letters' && request.method === 'POST') {
        return await createLetter(request, env, cors);
      }
      if (url.pathname === '/tracks' && request.method === 'GET') {
        return await listTracks(env, cors, false);
      }
      if (url.pathname === '/site/domain-status' && request.method === 'GET') return await musicDomainStatus(env,cors);
      if (url.pathname === '/tracks/domains' && request.method === 'GET') return await musicDomainTracks(env,cors);
      if (url.pathname === '/visitors/hit' && request.method === 'POST') {
        return await recordVisitorHit(request, env, cors);
      }
      if (url.pathname === '/visitors/stats' && request.method === 'GET') {
        return await visitorStats(env, cors);
      }
      if (url.pathname === '/site/updates' && request.method === 'GET') {
        return await siteUpdates(url, env, cors);
      }
      // Void Signals public reads: eligible messages and active presentation only.
      // Must stay above the admin block; /signals never overlaps an admin path.
      if (url.pathname === '/signals' || url.pathname.indexOf('/signals/') === 0) {
        return await signalsPublic(request, url, env, cors);
      }

      // One guard for every management route: no handler below can forget auth.
      if (url.pathname.startsWith('/admin/')) {
        const headers = adminHeaders(cors);
        // Before the secret check, so a blocked caller learns nothing about it.
        if (await adminAuthBlocked(request, env)) {
          return json({ ok: false, error: 'rate_limited' }, 429, headers);
        }
        const auth = await adminAuthorized(request, env);
        if (!auth.ok) {
          // Count only a presented-but-wrong credential: 503 is a server fault and a
          // missing header is a probe, not a guess.
          if (auth.status === 403 || (auth.status === 401 && request.headers.get('Authorization'))) await adminAuthFailed(request, env);
          return json({ ok: false, error: auth.status === 503 ? 'unavailable' : 'forbidden' }, auth.status, headers);
        }
        if (url.pathname === '/admin/domain-readiness' && request.method === 'GET') return await adminDomainReadiness(env,cors);
        if (url.pathname === '/admin/domain-tracks' && request.method === 'GET') return await adminDomainTracks(env,cors);
        if (url.pathname === '/admin/domain-audit' && request.method === 'GET') return await adminDomainAudit(env,cors);
        if (url.pathname === '/admin/domain-classifications' && request.method === 'POST') return await adminDomainMutate(request,env,cors);
        if (url.pathname === '/admin/domain-release/accept' && request.method === 'POST') return await adminDomainAccept(request,env,cors);
        if (url.pathname.startsWith('/admin/domain-audit/') && url.pathname.endsWith('/undo') && request.method === 'POST') return await adminDomainUndo(url.pathname.slice('/admin/domain-audit/'.length,-'/undo'.length),env,cors);
        if (url.pathname === '/admin/session' && request.method === 'GET') {
          return json({ ok: true, service: 'void-galaxy-letters' }, 200, headers);
        }
        if (url.pathname === '/admin/intelligence/status' && request.method === 'GET') return await proxyIntelligenceAdmin('/admin/status', 'GET', null, env, cors);
        if (url.pathname === '/admin/intelligence/usage' && request.method === 'GET') return await proxyIntelligenceAdmin('/admin/usage', 'GET', null, env, cors);
        if (url.pathname === '/admin/intelligence/enabled' && request.method === 'POST') return await proxyIntelligenceAdmin('/admin/enabled', 'POST', request, env, cors);
        if (url.pathname === '/admin/letters' && request.method === 'GET') {
          return await adminListLetters(url, env, cors);
        }
        if (url.pathname === '/admin/letters/clear' && request.method === 'POST') {
          return await adminClearLetters(request, env, cors);
        }
        if (url.pathname.startsWith('/admin/letters/') && request.method === 'DELETE') {
          return await adminDeleteLetter(url.pathname.slice('/admin/letters/'.length), env, cors);
        }
        if (url.pathname === '/admin/tracks' && request.method === 'GET') {
          return await listTracks(env, cors, true);
        }
        if (url.pathname === '/admin/tracks' && request.method === 'POST') {
          return await createTrack(request, env, cors);
        }
        if (url.pathname === '/admin/tracks/reorder' && request.method === 'POST') {
          return await reorderTracks(request, env, cors);
        }
        if (url.pathname.startsWith('/admin/tracks/') && (request.method === 'PUT' || request.method === 'DELETE')) {
          return await mutateTrack(url.pathname.slice('/admin/tracks/'.length), request, env, cors);
        }
        // Every signals management route dispatches through one entry point, so none
        // of them can exist outside the adminAuthorized guard above.
        if (url.pathname === '/admin/signals' || url.pathname.indexOf('/admin/signals/') === 0) {
          return await adminSignals(request, url, env, cors);
        }
        return json({ ok: false, error: 'not_found' }, 404, headers);
      }
      return json({ ok: false, error: 'not_found' }, 404, cors.headers);
    } catch (e) {
      logUnhandled(request, url, e);
      return json({ ok: false, error: 'unavailable' }, 503, cors.headers);
    }
  }
};

// Logs only the method, a route label, and the error name/message. Never the
// request body, letter text, IP, hashes, or secrets; ids are masked.
function logUnhandled(request, url, e) {
  try {
    const route = url.pathname.replace(/[0-9a-f]{32}/gi, ':id').slice(0, 80);
    const name = e && e.name ? String(e.name) : 'Error';
    const message = e && e.message ? String(e.message).slice(0, 300) : '';
    console.error('unhandled_error', request.method, route, name, message);
  } catch (_) { /* logging must never break the response */ }
}

function isLocalEnv(env) {
  return env.ENVIRONMENT === 'local-dev' || env.ALLOW_LOCAL === '1';
}

function corsFor(origin, env) {
  const local = isLocalEnv(env) && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const allowed = PROD_ORIGINS.has(origin) || local;
  const headers = { Vary: 'Origin' };
  if (allowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return { allowed, headers };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff'
    }, headers)
  });
}

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

async function hashIp(ip, salt, scope) {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(salt),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(`${scope || 'letters'}:v1|${ip}`));
  return Array.from(new Uint8Array(signature))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') ||
         request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
         '127.0.0.1';
}

export async function getSenderHash(request, secretSalt) {
  return await hashIp(clientIp(request), secretSalt || DEV_SALT);
}

/* The automatic-event mechanism, exported for the offline harness. A Worker's
 * module exports are not reachable over the network — only this file's own code
 * calls them — and no route is added for them. They are public here because the
 * idempotency guarantee has to be provable at the statement level, not inferred
 * from one HTTP call per event, and the publication gate has to be testable for
 * the states a fresh random source id can never reach on its own. */
export { signalEventId, autoSignalOf, autoSignalStatement, autoTrackPublicationStatements };

export function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Invalid JSON body' };
  }

  const { text, expiry, request_id, lang, secret_ink, presence } = payload;

  if (typeof request_id !== 'string' || !UUID_V4_REGEX.test(request_id)) {
    return { ok: false, error: 'Valid UUIDv4 request_id is required' };
  }

  if (typeof expiry !== 'string' || !Object.prototype.hasOwnProperty.call(TTL_MAP, expiry)) {
    return { ok: false, error: 'Invalid expiry duration. Must be 24h, 7d, 30d, or 90d' };
  }

  if (typeof text !== 'string') {
    return { ok: false, error: 'Field "text" must be a string' };
  }

  if (LONE_SURROGATE_REGEX.test(text)) {
    return { ok: false, error: 'Text contains invalid Unicode' };
  }

  if (CONTROL_OR_BIDI_REGEX.test(text)) {
    return { ok: false, error: 'Control characters and bidi overrides are prohibited' };
  }

  // NFC for storage; ZWNJ/ZWJ stay in the body for Persian and emoji.
  const normalized = text.normalize('NFC').replace(STORAGE_ZERO_WIDTH_REGEX, '').trim();
  const storedCount = Array.from(normalized).length;
  // Derived copy for the visible-length floor and link checks: every zero-width
  // character is removed here, so ZWNJ/ZWJ cannot split a URL.
  const detectionText = normalized.replace(DETECTION_ZERO_WIDTH_REGEX, '');
  const visibleCount = Array.from(detectionText).length;

  if (visibleCount < 3) {
    return { ok: false, error: 'Message is too short (min 3 codepoints)' };
  }
  if (storedCount > 500) {
    return { ok: false, error: 'Message exceeds maximum limit of 500 codepoints' };
  }

  // NFKC catches full-width/compatibility obfuscation before link detection.
  const linkProbe = detectionText.normalize('NFKC');
  if (LINK_DETECTOR_REGEX.test(linkProbe)) {
    return { ok: false, error: 'Hyperlinks, domains, and protocol references are prohibited' };
  }

  let validLang = null;
  if (typeof lang === 'string') {
    const cleanLang = lang.trim().toLowerCase();
    if (/^[a-z]{2,3}(-[a-z0-9]{2,4})?$/.test(cleanLang)) validLang = cleanLang;
  }

  // Missing presence is how older clients submit: a normal, unmarked letter.
  // A present value outside the five names — null, empty or whitespace-padded
  // strings, wrong casing, unknown names, or non-strings — is rejected.
  let validPresence = 'none';
  if (presence !== undefined) {
    if (typeof presence !== 'string' || PRESENCE_VALUES[presence] !== 1) {
      return { ok: false, error: 'invalid_presence' };
    }
    validPresence = presence;
  }

  return {
    ok: true,
    data: {
      text: normalized,
      ttl: TTL_MAP[expiry],
      requestId: request_id.toLowerCase(),
      lang: validLang,
      // Strict boolean: anything else (including a missing field, which is how
      // older clients submit) is a normal, fully visible letter.
      secretInk: secret_ink === true,
      presence: validPresence
    }
  };
}

async function readJsonBody(request, maxBytes) {
  const max = maxBytes || MAX_BODY_BYTES;
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > max) {
    return { ok: false, status: 413, error: 'payload_too_large' };
  }
  let raw;
  try {
    raw = await request.text();
  } catch (e) {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
  // raw.length is UTF-16 code units, not bytes: Persian and emoji doubled the cap.
  if (new TextEncoder().encode(raw).length > max) {
    return { ok: false, status: 413, error: 'payload_too_large' };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (e) {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
}

function resolveSalt(env) {
  if (env.LETTER_SALT) return env.LETTER_SALT;
  if (isLocalEnv(env)) return DEV_SALT;
  return null;
}

async function findSubmission(env, senderHash, requestId) {
  return await env.DB
    .prepare('SELECT letter_id, created_at FROM letter_submissions WHERE sender_hash = ? AND request_id = ?')
    .bind(senderHash, requestId)
    .first();
}

async function recentSubmissionStats(env, senderHash, now) {
  return await env.DB
    .prepare('SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM letter_submissions ' +
      'WHERE sender_hash = ? AND created_at > ?')
    .bind(senderHash, now - DAY_SEC)
    .first();
}

function dailyRetryAfter(stats, now) {
  const oldest = Number(stats && stats.oldest) || now;
  return Math.max(1, oldest + DAY_SEC - now);
}

// IPv6 subscribers rotate the low 64 bits (RFC 4941), so a per-address counter
// resets for free. Hash the /64 prefix; IPv4 stays per-address.
function adminIpKey(raw) {
  let ip = String(raw).trim().toLowerCase();
  const close = ip.indexOf(']');
  if (ip[0] === '[' && close !== -1) ip = ip.slice(1, close);
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  if (ip.indexOf(':') === -1) return ip;
  const dbl = ip.indexOf('::');
  const groups = s => (s ? s.split(':').filter(Boolean) : []);
  const head = groups(dbl === -1 ? ip : ip.slice(0, dbl));
  const tail = groups(dbl === -1 ? '' : ip.slice(dbl + 2));
  const parts = tail.length ? tail : head;
  const last = parts[parts.length - 1] || '';
  if (last.indexOf('.') !== -1) {
    const o = last.split('.').map(Number);
    if (o.length !== 4 || o.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return ip;
    parts.splice(parts.length - 1, 1, ((o[0] << 8) | o[1]).toString(16), ((o[2] << 8) | o[3]).toString(16));
  }
  const fill = 8 - head.length - tail.length;
  if (dbl === -1 ? head.length !== 8 : fill < 1) return ip;
  const all = head.concat(new Array(fill).fill('0'), tail);
  if (all.slice(0, 5).every(g => g === '0') && all[5] === 'ffff') {
    const n = all.slice(6).map(g => parseInt(g, 16));
    return [(n[0] >> 8) & 255, n[0] & 255, (n[1] >> 8) & 255, n[1] & 255].join('.');
  }
  return all.slice(0, 4).map(g => g.padStart(4, '0')).join(':') + '::/64';
}

// Reuses letter_limits with hourly buckets, so pruneBuckets already collects
// these rows and no schema change is needed. Only the HMAC of the IP is stored.
async function adminAuthScope(request, env) {
  if (!env || !env.DB) return null;
  const salt = resolveSalt(env);
  if (!salt) return null;
  return 'admin:' + await hashIp(adminIpKey(clientIp(request)), salt, 'admin');
}

// Fail-open: an unreadable counter must never lock the owner out of the dashboard.
async function adminAuthBlocked(request, env) {
  try {
    const scope = await adminAuthScope(request, env);
    if (!scope) return false;
    const now = Math.floor(Date.now() / 1000);
    const row = await env.DB
      .prepare('SELECT count FROM letter_limits WHERE scope = ? AND bucket = ?')
      .bind(scope, Math.floor(now / 3600))
      .first();
    return Number(row && row.count) >= ADMIN_AUTH_HOURLY_LIMIT;
  } catch (e) {
    return false;
  }
}

async function adminAuthFailed(request, env) {
  try {
    const scope = await adminAuthScope(request, env);
    if (!scope) return;
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      'INSERT INTO letter_limits (scope, bucket, count) VALUES (?, ?, 1) ' +
      'ON CONFLICT(scope, bucket) DO UPDATE SET count = count + 1 WHERE count < ?'
    ).bind(scope, Math.floor(now / 3600), ADMIN_AUTH_HOURLY_LIMIT).run();
  } catch (e) {
    // A counter write must never turn a login attempt into a 503.
  }
}

async function adminAuthorized(request, env) {
  const secret = env && env.ADMIN_SECRET;
  if (typeof secret !== 'string' || secret.length < 16) return { ok: false, status: 503 };
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) return { ok: false, status: 401 };
  const encoder = new TextEncoder();
  const [given, expected] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(match[1])),
    crypto.subtle.digest('SHA-256', encoder.encode(secret))
  ]);
  const a = new Uint8Array(given);
  const b = new Uint8Array(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0 ? { ok: true } : { ok: false, status: 403 };
}

function adminHeaders(cors) {
  return Object.assign({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, cors.headers);
}

/* The existing admin credential ends at this Worker. A distinct secret only
   configured server-side authorizes the Intelligence Worker, reached through the
   INTELLIGENCE service binding rather than a same-zone public hostname. */
async function proxyIntelligenceAdmin(path, method, request, env, cors) {
  const secret = env && env.INTELLIGENCE_ADMIN_SECRET;
  const upstream = env && env.INTELLIGENCE;
  if (typeof secret !== 'string' || secret.length < 32 || secret === env.ADMIN_SECRET) {
    return json({ ok: false, error: 'unavailable' }, 503, adminHeaders(cors));
  }
  if (!upstream || typeof upstream.fetch !== 'function') {
    return json({ ok: false, error: 'unavailable' }, 503, adminHeaders(cors));
  }
  let body;
  if (request) {
    const raw = await request.text();
    if (raw.length > 2048) return json({ ok: false, error: 'invalid_body' }, 400, adminHeaders(cors));
    try { body = JSON.parse(raw); } catch (_) { return json({ ok: false, error: 'invalid_body' }, 400, adminHeaders(cors)); }
    if (!body || typeof body.enabled !== 'boolean' || !Number.isSafeInteger(body.revision) || body.revision < 1) {
      return json({ ok: false, error: 'invalid_body' }, 400, adminHeaders(cors));
    }
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 10000) : 0;
  try {
    // The host is a placeholder under a service binding: only the path reaches the
    // peer Worker, which routes on it. An absolute URL is still required.
    const response = await upstream.fetch('https://void-intelligence.minoodar.workers.dev' + path, {
      method,
      headers: Object.assign({ Authorization: 'Bearer ' + secret, Accept: 'application/json' }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: controller ? controller.signal : undefined
    });
    const text = await response.text();
    if (text.length > 8192) return json({ ok: false, error: 'unavailable' }, 502, adminHeaders(cors));
    let payload;
    try { payload = JSON.parse(text); } catch (_) { payload = null; }
    if (!payload || typeof payload !== 'object') return json({ ok: false, error: 'unavailable' }, 502, adminHeaders(cors));
    return json(payload, response.status, adminHeaders(cors));
  } catch (_) {
    return json({ ok: false, error: 'unavailable' }, 503, adminHeaders(cors));
  } finally { if (timer) clearTimeout(timer); }
}

async function findActiveLetterById(env, id, now) {
  return await env.DB
    .prepare('SELECT id, created_at, expires_at, secret_ink, presence FROM letters WHERE id = ? AND expires_at > ?')
    .bind(id, now)
    .first();
}

function recoveredResponse(letter, headers) {
  return json({
    ok: true,
    id: letter.id,
    created_at: Number(letter.created_at),
    expires_at: Number(letter.expires_at),
    secret_ink: Number(letter.secret_ink) === 1,
    presence: presenceOf(letter.presence),
    recovered: true
  }, 200, headers);
}

async function createLetter(request, env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const salt = resolveSalt(env);
  if (!salt) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const body = await readJsonBody(request);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);

  const validated = validatePayload(body.value);
  if (!validated.ok) return json({ ok: false, error: validated.error }, 400, headers);

  const { text, ttl, requestId, lang, secretInk, presence } = validated.data;
  const senderHash = await getSenderHash(request, salt);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + ttl;
  const hour = Math.floor(now / 3600);

  // Idempotent retry: the same sender + request_id always maps to one letter.
  const existing = await findSubmission(env, senderHash, requestId);
  if (existing) {
    const letter = await findActiveLetterById(env, existing.letter_id, now);
    if (letter) return recoveredResponse(letter, headers);
    return json({ ok: false, error: 'expired' }, 410, headers);
  }

  // Sliding 24h per-sender ceiling (DAILY_SENDER_LIMIT letters).
  const recent = await recentSubmissionStats(env, senderHash, now);
  if (Number(recent && recent.count) >= DAILY_SENDER_LIMIT) {
    return json({
      ok: false,
      error: 'rate_limited',
      retry_after: dailyRetryAfter(recent, now)
    }, 429, headers);
  }

  // Cheap global pre-check; the guarded increment below is the hard ceiling.
  const globalRow = await env.DB
    .prepare('SELECT count FROM letter_limits WHERE scope = ? AND bucket = ?')
    .bind('global', hour)
    .first();
  if (Number(globalRow && globalRow.count) >= GLOBAL_HOURLY_LIMIT) {
    return json({
      ok: false,
      error: 'rate_limited',
      retry_after: 3600 - (now % 3600)
    }, 429, headers);
  }

  const id = randomId();

  // The count is repeated inside the INSERT so two concurrent requests cannot
  // both slip past the per-sender ceiling; the batch is transactional.
  const claimStmt = env.DB.prepare(
    'INSERT INTO letter_submissions (request_id, sender_hash, letter_id, created_at) ' +
    'SELECT ?, ?, ?, ? ' +
    'WHERE (SELECT COUNT(*) FROM letter_submissions WHERE sender_hash = ? AND created_at > ?) < ? ' +
    'ON CONFLICT(request_id) DO NOTHING'
  ).bind(requestId, senderHash, id, now, senderHash, now - DAY_SEC, DAILY_SENDER_LIMIT);

  const insertStmt = env.DB.prepare(
    'INSERT INTO letters (id, body, lang, created_at, expires_at, base_expires_at, base_votes_net, secret_ink, presence) ' +
    'SELECT ?, ?, ?, ?, ?, ?, 0, ?, ? ' +
    'WHERE EXISTS (SELECT 1 FROM letter_submissions WHERE sender_hash = ? AND request_id = ? AND letter_id = ?) ' +
    'ON CONFLICT(id) DO NOTHING'
  ).bind(
    id, text, lang, now, expiresAt, expiresAt, secretInk ? 1 : 0,
    presence === 'none' ? null : presence,
    senderHash, requestId, id
  );

  const bumpGlobal = env.DB.prepare(
    'INSERT INTO letter_limits (scope, bucket, count) VALUES (?, ?, 1) ' +
    'ON CONFLICT(scope, bucket) DO UPDATE SET count = count + 1 WHERE count < ?'
  ).bind('global', hour, GLOBAL_HOURLY_LIMIT);

  // Votes go before their letters: the subquery must still see the expired
  // rows, which pruneLetters removes later in the same batch.
  const pruneVotes = env.DB.prepare(
    'DELETE FROM letter_votes WHERE letter_id IN ' +
    '(SELECT id FROM letters WHERE expires_at < ? LIMIT ?)'
  ).bind(now, PRUNE_PER_RUN);

  const pruneLetters = env.DB.prepare(
    'DELETE FROM letters WHERE seq IN ' +
    '(SELECT seq FROM letters WHERE expires_at < ? ORDER BY expires_at LIMIT ?)'
  ).bind(now, PRUNE_PER_RUN);

  const pruneBuckets = env.DB.prepare('DELETE FROM letter_limits WHERE bucket < ?').bind(hour - 2);

  const pruneVoteRate = env.DB.prepare('DELETE FROM letter_vote_rate_v2 WHERE bucket < ?').bind(hour - 2);

  const pruneSubmissions = env.DB.prepare(
    'DELETE FROM letter_submissions WHERE request_id IN ' +
    '(SELECT request_id FROM letter_submissions WHERE created_at < ? LIMIT ?)'
  ).bind(now - SUBMISSION_RETENTION_SEC, PRUNE_PER_RUN);

  // D1 batch is documented as transactional; the guarded statements use
  // meta.changes so both ceilings still hold if two requests race.
  const results = await env.DB.batch([
    claimStmt, insertStmt, bumpGlobal, pruneVotes, pruneLetters, pruneBuckets,
    pruneVoteRate, pruneSubmissions
  ]);

  const claimChanges = changesOf(results[0]);
  const letterChanges = changesOf(results[1]);
  const globalChanges = changesOf(results[2]);

  if (claimChanges === 0) {
    // Either the same request_id raced ahead of us or the daily ceiling filled.
    const current = await findSubmission(env, senderHash, requestId);
    if (current) {
      const letter = await findActiveLetterById(env, current.letter_id, now);
      if (letter) return recoveredResponse(letter, headers);
      return json({ ok: false, error: 'expired' }, 410, headers);
    }
    const stats = await recentSubmissionStats(env, senderHash, now);
    return json({
      ok: false,
      error: 'rate_limited',
      retry_after: dailyRetryAfter(stats, now)
    }, 429, headers);
  }

  if (letterChanges === 0) {
    console.error('letter_insert_no_rows');
    return json({ ok: false, error: 'unavailable' }, 503, headers);
  }

  if (globalChanges === 0) {
    // The global ceiling refused this request after the claim was written:
    // remove exactly this submission and letter so no over-limit content survives.
    await env.DB.batch([
      env.DB.prepare(
        'DELETE FROM letters WHERE id = ? AND EXISTS ' +
        '(SELECT 1 FROM letter_submissions WHERE sender_hash = ? AND request_id = ? AND letter_id = ?)'
      ).bind(id, senderHash, requestId, id),
      env.DB.prepare('DELETE FROM letter_submissions WHERE sender_hash = ? AND request_id = ?')
        .bind(senderHash, requestId)
    ]);
    return json({
      ok: false,
      error: 'rate_limited',
      retry_after: 3600 - (now % 3600)
    }, 429, headers);
  }

  return json({
    ok: true,
    id,
    created_at: now,
    expires_at: expiresAt,
    secret_ink: secretInk,
    presence
  }, 201, headers);
}

function changesOf(result) {
  const meta = result && result.meta;
  const changes = meta && meta.changes;
  return changes == null ? 0 : Number(changes);
}

/* ---------------------------------------------------------------- */
/* Votes and dynamic lifespan                                        */
/* ---------------------------------------------------------------- */

// Counts are always derived from letter_votes, so there is no separate tally
// that a crash or a race could desynchronise.
async function letterVoteState(env, id, now) {
  return await env.DB.prepare(
    'SELECT l.id, l.created_at, l.expires_at, ' +
    "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'like') AS votes_like, " +
    "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'dislike') AS votes_dislike " +
    'FROM letters l WHERE l.id = ? AND l.expires_at > ?'
  ).bind(id, now).first();
}

function votePayload(letter, now) {
  const expiresAt = Number(letter.expires_at);
  return {
    expires_at: expiresAt,
    remaining_seconds: Math.max(0, expiresAt - now),
    votes_like: Number(letter.votes_like) || 0,
    votes_dislike: Number(letter.votes_dislike) || 0
  };
}

function alreadyVotedResponse(letter, voteType, now, headers) {
  return json(Object.assign({
    ok: false,
    error: 'already_voted',
    type: voteType
  }, votePayload(letter, now)), 409, headers);
}

function voteRateLimited(now, headers) {
  return json({
    ok: false,
    error: 'rate_limited',
    retry_after: 3600 - (now % 3600)
  }, 429, headers);
}

const PRUNE_VOTES_SQL =
  'DELETE FROM letter_votes WHERE letter_id IN (SELECT id FROM letters WHERE expires_at < ?)';

function lifespanStmt(env, id, now) {
  return env.DB.prepare(
    'UPDATE letters SET expires_at = MIN(created_at + ?, ' +
    'MAX(? + ?, COALESCE(base_expires_at, expires_at) + ? * (' +
    "(SELECT COUNT(*) FROM letter_votes WHERE letter_id = ? AND vote_type = 'like') - " +
    "(SELECT COUNT(*) FROM letter_votes WHERE letter_id = ? AND vote_type = 'dislike') - " +
    'COALESCE(base_votes_net, 0)))) ' +
    'WHERE id = ? AND expires_at > ?'
  ).bind(MAX_LIFETIME_SEC, now, MIN_REMAINING_SEC, DAY_SEC, id, id, id, now);
}

async function voteContext(request, rawId, env, cors, needsBody) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return { err: json({ ok: false, error: 'unavailable' }, 503, headers) };
  if (!LETTER_ID_REGEX.test(rawId)) return { err: json({ ok: false, error: 'not_found' }, 404, headers) };
  const salt = resolveSalt(env);
  if (!salt) return { err: json({ ok: false, error: 'unavailable' }, 503, headers) };
  let type = null;
  if (needsBody) {
    const body = await readJsonBody(request, 256);
    if (!body.ok) return { err: json({ ok: false, error: body.error }, body.status, headers) };
    type = body.value && body.value.type;
    if (!Object.prototype.hasOwnProperty.call(VOTE_TYPES, type)) {
      return { err: json({ ok: false, error: 'invalid_vote' }, 400, headers) };
    }
  }
  const voterHash = await hashIp(clientIp(request), salt, 'votes');
  const now = Math.floor(Date.now() / 1000);
  return { headers, type, voterHash, now, hour: Math.floor(now / 3600) };
}

async function bumpVoteRate(env, voterHash, hour) {
  const result = await env.DB.prepare(
    'INSERT INTO letter_vote_rate_v2 (voter_hash, bucket, count) VALUES (?, ?, 1) ' +
    'ON CONFLICT(voter_hash, bucket) DO UPDATE SET count = count + 1 WHERE count < ?'
  ).bind(voterHash, hour, VOTE_HOURLY_LIMIT).run();
  return changesOf(result) > 0;
}

async function storedVote(env, id, voterHash) {
  const row = await env.DB.prepare(
    'SELECT vote_type FROM letter_votes WHERE letter_id = ? AND voter_hash = ?'
  ).bind(id, voterHash).first();
  return row && (row.vote_type === 'like' || row.vote_type === 'dislike') ? row.vote_type : null;
}

function voteSuccess(id, type, changed, capped, letter, now, headers) {
  return json(Object.assign({
    ok: true,
    id,
    type,
    changed: !!changed,
    capped: !!capped
  }, votePayload(letter, now)), 200, headers);
}

async function putVote(request, rawId, env, cors) {
  const context = await voteContext(request, rawId, env, cors, true);
  if (context.err) return context.err;
  const { headers, type, voterHash, now, hour } = context;
  const letter = await letterVoteState(env, rawId, now);
  if (!letter) return json({ ok: false, error: 'not_found' }, 404, headers);

  const existing = await storedVote(env, rawId, voterHash);
  if (existing === type) return voteSuccess(rawId, type, false, false, letter, now, headers);
  if (!(await bumpVoteRate(env, voterHash, hour))) return voteRateLimited(now, headers);

  const results = await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO letter_votes (letter_id, voter_hash, vote_type, created_at) ' +
      'SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM letters WHERE id = ? AND expires_at > ?) ' +
      'ON CONFLICT(letter_id, voter_hash) DO UPDATE SET ' +
      'vote_type = excluded.vote_type, created_at = excluded.created_at'
    ).bind(rawId, voterHash, type, now, rawId, now),
    lifespanStmt(env, rawId, now),
    env.DB.prepare(PRUNE_VOTES_SQL).bind(now),
    env.DB.prepare('DELETE FROM letter_vote_rate_v2 WHERE bucket < ?').bind(hour - 2)
  ]);
  const final = await letterVoteState(env, rawId, now);
  if (!final) return json({ ok: false, error: 'not_found' }, 404, headers);
  const finalType = await storedVote(env, rawId, voterHash);
  const capped = finalType === 'like'
    ? Number(final.expires_at) >= Number(final.created_at) + MAX_LIFETIME_SEC
    : finalType === 'dislike' && Number(final.expires_at) <= now + MIN_REMAINING_SEC;
  return voteSuccess(rawId, finalType, changesOf(results[0]) > 0, capped, final, now, headers);
}

async function deleteVote(request, rawId, env, cors) {
  const context = await voteContext(request, rawId, env, cors, false);
  if (context.err) return context.err;
  const { headers, voterHash, now, hour } = context;
  const letter = await letterVoteState(env, rawId, now);
  if (!letter) return json({ ok: false, error: 'not_found' }, 404, headers);

  const existing = await storedVote(env, rawId, voterHash);
  if (!existing) return voteSuccess(rawId, null, false, false, letter, now, headers);
  if (!(await bumpVoteRate(env, voterHash, hour))) return voteRateLimited(now, headers);

  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM letter_votes WHERE letter_id = ? AND voter_hash = ?')
      .bind(rawId, voterHash),
    lifespanStmt(env, rawId, now),
    env.DB.prepare(PRUNE_VOTES_SQL).bind(now),
    env.DB.prepare('DELETE FROM letter_vote_rate_v2 WHERE bucket < ?').bind(hour - 2)
  ]);
  const final = await letterVoteState(env, rawId, now);
  if (!final) return json({ ok: false, error: 'not_found' }, 404, headers);
  const finalType = await storedVote(env, rawId, voterHash);
  const capped = finalType === 'like'
    ? Number(final.expires_at) >= Number(final.created_at) + MAX_LIFETIME_SEC
    : finalType === 'dislike' && Number(final.expires_at) <= now + MIN_REMAINING_SEC;
  return voteSuccess(rawId, finalType, changesOf(results[0]) > 0, capped, final, now, headers);
}

// POST /letters/:id/vote  { "type": "like" | "dislike" }
// A like adds 24h, a dislike removes 24h. One immutable vote per hashed
// visitor per letter; the update and the vote row commit in one batch.
async function voteLetter(request, rawId, env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);
  if (!LETTER_ID_REGEX.test(rawId)) return json({ ok: false, error: 'not_found' }, 404, headers);

  const salt = resolveSalt(env);
  if (!salt) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const body = await readJsonBody(request, 256);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);
  const type = body.value && body.value.type;
  if (!Object.prototype.hasOwnProperty.call(VOTE_TYPES, type)) {
    return json({ ok: false, error: 'invalid_vote' }, 400, headers);
  }

  const voterHash = await hashIp(clientIp(request), salt, 'votes');
  const now = Math.floor(Date.now() / 1000);
  const hour = Math.floor(now / 3600);

  const letter = await letterVoteState(env, rawId, now);
  if (!letter) return json({ ok: false, error: 'not_found' }, 404, headers);

  const existing = await env.DB
    .prepare('SELECT vote_type FROM letter_votes WHERE letter_id = ? AND voter_hash = ?')
    .bind(rawId, voterHash)
    .first();
  if (existing) return alreadyVotedResponse(letter, existing.vote_type, now, headers);

  const rate = await env.DB
    .prepare('SELECT count FROM letter_vote_rate_v2 WHERE voter_hash = ? AND bucket = ?')
    .bind(voterHash, hour)
    .first();
  if (Number(rate && rate.count) >= VOTE_HOURLY_LIMIT) return voteRateLimited(now, headers);

  // The guarded increment is the hard ceiling if two requests race.
  const bumpRate = await env.DB.prepare(
    'INSERT INTO letter_vote_rate_v2 (voter_hash, bucket, count) VALUES (?, ?, 1) ' +
    'ON CONFLICT(voter_hash, bucket) DO UPDATE SET count = count + 1 WHERE count < ?'
  ).bind(voterHash, hour, VOTE_HOURLY_LIMIT).run();
  if (changesOf(bumpRate) === 0) return voteRateLimited(now, headers);

  const insertVote = env.DB.prepare(
    'INSERT INTO letter_votes (letter_id, voter_hash, vote_type, created_at) ' +
    'SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM letters WHERE id = ? AND expires_at > ?) ' +
    'ON CONFLICT(letter_id, voter_hash) DO NOTHING'
  ).bind(rawId, voterHash, type, now, rawId, now);

  // The ±24h shift is applied by letter_votes_apply_lifespan (see the
  // original schema trigger for old deployments. The explicit recomputation
  // keeps the legacy POST endpoint correct after that trigger is removed.
  const results = await env.DB.batch([
    insertVote,
    lifespanStmt(env, rawId, now),
    env.DB.prepare(
      'DELETE FROM letter_votes WHERE letter_id IN (SELECT id FROM letters WHERE expires_at < ?)'
    ).bind(now),
    env.DB.prepare('DELETE FROM letter_vote_rate_v2 WHERE bucket < ?').bind(hour - 2)
  ]);

  if (changesOf(results[0]) === 0) {
    // Lost a race with another tab, or the letter faded between the reads.
    const current = await letterVoteState(env, rawId, now);
    if (!current) return json({ ok: false, error: 'not_found' }, 404, headers);
    const raced = await env.DB
      .prepare('SELECT vote_type FROM letter_votes WHERE letter_id = ? AND voter_hash = ?')
      .bind(rawId, voterHash)
      .first();
    return alreadyVotedResponse(current, raced ? raced.vote_type : type, now, headers);
  }

  const final = await letterVoteState(env, rawId, now);
  if (!final) return json({ ok: false, error: 'not_found' }, 404, headers);

  const capped = type === 'like'
    ? Number(final.expires_at) >= Number(final.created_at) + MAX_LIFETIME_SEC
    : Number(final.expires_at) <= now + MIN_REMAINING_SEC;

  return json(Object.assign({
    ok: true,
    id: rawId,
    type,
    capped
  }, votePayload(final, now)), 200, headers);
}

function parseLimit(raw) {
  if (raw === null || raw === '') return DEFAULT_PAGE;
  if (!/^\d+$/.test(raw)) return null;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(n, MAX_PAGE);
}

function parseCursor(raw) {
  if (raw === null || raw === '') return null;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

async function listLetters(url, env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const limit = parseLimit(url.searchParams.get('limit'));
  const before = parseCursor(url.searchParams.get('before'));
  if (limit === null || before === undefined) {
    return json({ ok: false, error: 'invalid_query' }, 400, headers);
  }

  const now = Math.floor(Date.now() / 1000);
  const columns =
    'SELECT l.seq, l.id, l.body, l.lang, l.secret_ink, l.presence, l.created_at, l.expires_at, ' +
    "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'like') AS votes_like, " +
    "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'dislike') AS votes_dislike " +
    'FROM letters l ';
  const result = before === null
    ? await env.DB.prepare(
        columns + 'WHERE l.expires_at > ? ORDER BY l.seq DESC LIMIT ?'
      ).bind(now, limit).all()
    : await env.DB.prepare(
        columns + 'WHERE l.expires_at > ? AND l.seq < ? ORDER BY l.seq DESC LIMIT ?'
      ).bind(now, before, limit).all();

  const letters = ((result && result.results) || []).map(function (row) {
    return Object.assign({}, row, {
      secret_ink: Number(row.secret_ink) === 1,
      presence: presenceOf(row.presence)
    });
  });
  const nextBefore = letters.length === limit ? Number(letters[letters.length - 1].seq) : null;

  // Strictly read-only: expired rows are filtered above. Pruning happens only
  // in POST /letters.
  return json({ letters, next_before: nextBefore }, 200, headers);
}

// Public single-letter route behind share links (?letter=<id>). Read-only like
// the feed: expired and unknown ids are the same 404, and the id must match our
// 32-hex format so arbitrary strings never reach the database.
async function getLetterById(rawId, env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'public, max-age=30' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);
  if (!LETTER_ID_REGEX.test(rawId)) return json({ ok: false, error: 'not_found' }, 404, headers);

  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB
    .prepare(
      'SELECT l.id, l.body AS text, l.lang, l.secret_ink, l.presence, l.created_at, l.expires_at, ' +
      "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'like') AS votes_like, " +
      "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'dislike') AS votes_dislike " +
      'FROM letters l WHERE l.id = ? AND l.expires_at > ?'
    )
    .bind(rawId, now)
    .first();
  if (!row) return json({ ok: false, error: 'not_found' }, 404, headers);
  return json({
    id: row.id,
    text: row.text,
    created_at: Number(row.created_at),
    expires_at: Number(row.expires_at),
    lang: row.lang || null,
    secret_ink: Number(row.secret_ink) === 1,
    presence: presenceOf(row.presence),
    votes_like: Number(row.votes_like) || 0,
    votes_dislike: Number(row.votes_dislike) || 0
  }, 200, headers);
}

async function countLetters(env, cors) {
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, cors.headers);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB
    .prepare('SELECT COUNT(*) AS active FROM letters WHERE expires_at > ?')
    .bind(now)
    .first();
  return json(
    { active: Number(row && row.active) || 0 },
    200,
    Object.assign({ 'Cache-Control': 'no-store' }, cors.headers)
  );
}

/* The sender's own remaining capacity, derived from the same HMAC identity and
   the same sliding window the submit path enforces. It is per-IP by design, so
   it must never be cached by a shared proxy; the response carries no hash. */
async function senderQuota(request, env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);
  const salt = resolveSalt(env);
  if (!salt) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const senderHash = await getSenderHash(request, salt);
  const now = Math.floor(Date.now() / 1000);
  const stats = await recentSubmissionStats(env, senderHash, now);
  const used = Math.min(DAILY_SENDER_LIMIT, Math.max(0, Number(stats && stats.count) || 0));
  const remaining = DAILY_SENDER_LIMIT - used;
  return json({
    ok: true,
    limit: DAILY_SENDER_LIMIT,
    used,
    remaining,
    window_seconds: DAY_SEC,
    retry_after: remaining === 0 ? dailyRetryAfter(stats, now) : 0,
    server_now: now
  }, 200, headers);
}

/* Visitor counting. Same contract the retired void-galaxy-counter served, but
   stored in this database so one Worker owns every number. The client sends one
   hit per browser session; `returning` only labels the reply, because the
   database already knows whether this hash was seen before. */
async function recordVisitorHit(request, env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  const ua = request.headers.get('user-agent') || '';
  // Link previews, crawlers and headless probes must not move the number.
  if (!ua || /bot|crawler|spider|headless/i.test(ua)) {
    return new Response(null, { status: 204, headers });
  }
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);
  const salt = resolveSalt(env);
  if (!salt) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const visitorHash = await hashIp(clientIp(request), salt, 'visitors');

  let body = null;
  try { body = await request.json(); } catch (e) {}
  const returning = !!(body && body.returning);

  const now = Math.floor(Date.now() / 1000);
  const hour = Math.floor(now / VISITOR_WINDOW_SEC);
  const day = new Date(now * 1000).toISOString().slice(0, 10);

  const rate = await env.DB
    .prepare('SELECT count FROM rate WHERE ip_hash = ? AND hour = ?')
    .bind(visitorHash, hour)
    .first();
  if (rate && Number(rate.count) >= VISITOR_HIT_LIMIT) {
    return json({ ok: false, error: 'rate_limited' }, 429, headers);
  }

  const existing = await env.DB
    .prepare('SELECT 1 FROM visitors WHERE ip_hash = ?')
    .bind(visitorHash)
    .first();

  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO visitors (ip_hash, hits, sessions, first_seen, last_seen) VALUES (?, 1, 1, ?, ?) ' +
      'ON CONFLICT(ip_hash) DO UPDATE SET hits = hits + 1, sessions = sessions + 1, last_seen = excluded.last_seen'
    ).bind(visitorHash, now, now),
    env.DB.prepare(
      'INSERT INTO daily (day, unique_new, sessions) VALUES (?, ?, 1) ' +
      'ON CONFLICT(day) DO UPDATE SET unique_new = unique_new + excluded.unique_new, sessions = sessions + 1'
    ).bind(day, existing ? 0 : 1),
    env.DB.prepare(
      'INSERT INTO rate (ip_hash, hour, count) VALUES (?, ?, 1) ' +
      'ON CONFLICT(ip_hash, hour) DO UPDATE SET count = count + 1'
    ).bind(visitorHash, hour),
    // Two hours of rate rows are enough to enforce a sliding window.
    env.DB.prepare('DELETE FROM rate WHERE hour < ?').bind(hour - 2)
  ]);

  return json({ ok: true, returning }, 200, headers);
}

async function visitorStats(env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);
  const rows = await env.DB.batch([
    env.DB.prepare(
      'SELECT COUNT(*) AS u, COALESCE(SUM(sessions), 0) AS s, ' +
      'COALESCE(SUM(CASE WHEN sessions > 1 THEN 1 ELSE 0 END), 0) AS r FROM visitors'
    )
  ]);
  const first = (rows[0] && rows[0].results && rows[0].results[0]) || {};
  const unique = Number(first.u) || 0;
  const sessions = Number(first.s) || 0;
  const returning = Number(first.r) || 0;
  return json({
    ok: true,
    unique_visitors: unique,
    total_sessions: sessions,
    returning_ratio: unique ? returning / unique : 0
  }, 200, headers);
}

// One foreground refresh for the public UI: active letter count, visitor
// totals, and letters newer than the client's sequence cursor. No schema or
// write is involved; the endpoint is deliberately not cacheable.
async function siteUpdates(url, env, cors) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const after = parseCursor(url.searchParams.get('after'));
  const limit = parseLimit(url.searchParams.get('limit'));
  if (after === undefined || limit === null || url.searchParams.has('before')) {
    return json({ ok: false, error: 'invalid_query' }, 400, headers);
  }

  const now = Math.floor(Date.now() / 1000);
  const letterColumns =
    'SELECT l.seq, l.id, l.body, l.lang, l.secret_ink, l.presence, l.created_at, l.expires_at, ' +
    "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'like') AS votes_like, " +
    "(SELECT COUNT(*) FROM letter_votes v WHERE v.letter_id = l.id AND v.vote_type = 'dislike') AS votes_dislike " +
    'FROM letters l ';
  const lettersStmt = after === null
    ? env.DB.prepare(letterColumns + 'WHERE l.expires_at > ? ORDER BY l.seq DESC LIMIT ?').bind(now, limit)
    : env.DB.prepare(letterColumns + 'WHERE l.seq > ? AND l.expires_at > ? ORDER BY l.seq ASC LIMIT ?').bind(after, now, limit);

  const rows = await env.DB.batch([
    lettersStmt,
    env.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM letters'),
    env.DB.prepare('SELECT COUNT(*) AS active FROM letters WHERE expires_at > ?').bind(now),
    env.DB.prepare(
      'SELECT COUNT(*) AS u, COALESCE(SUM(sessions), 0) AS s, ' +
      'COALESCE(SUM(CASE WHEN sessions > 1 THEN 1 ELSE 0 END), 0) AS r FROM visitors'
    )
  ]);
  const letters = ((rows[0] && rows[0].results) || []).map(function (row) {
    return Object.assign({}, row, {
      secret_ink: Number(row.secret_ink) === 1,
      presence: presenceOf(row.presence)
    });
  });
  const latestSeq = Number(rows[1] && rows[1].results && rows[1].results[0] && rows[1].results[0].latest_seq) || 0;
  const active = Number(rows[2] && rows[2].results && rows[2].results[0] && rows[2].results[0].active) || 0;
  const visitorRow = (rows[3] && rows[3].results && rows[3].results[0]) || {};
  const unique = Number(visitorRow.u) || 0;
  const nextAfter = after === null
    ? (letters.length ? Number(letters[0].seq) : latestSeq)
    : (letters.length < limit ? latestSeq : Number(letters[letters.length - 1].seq));

  return json({
    ok: true,
    letters,
    next_after: nextAfter,
    active,
    unique_visitors: unique,
    total_sessions: Number(visitorRow.s) || 0,
    returning_ratio: unique ? (Number(visitorRow.r) || 0) / unique : 0
  }, 200, headers);
}

function adminQueryError(headers) {
  return json({ ok: false, error: 'invalid_query' }, 400, headers);
}
// Admin listing keeps the original `before` seq cursor (used by the existing
// contract) and adds page-based mode whenever a sort column is requested.
// Filters and totals are identical in both modes; nothing is ever pruned here.
async function adminListLetters(url, env, cors) {
  const headers = adminHeaders(cors);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_PAGE;
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) return adminQueryError(headers);
    const n = parseInt(rawLimit, 10);
    if (!Number.isFinite(n) || n < 1) return adminQueryError(headers);
    limit = Math.min(n, MAX_ADMIN_PAGE);
  }

  const rawPage = url.searchParams.get('page');
  let page = 0;
  if (rawPage !== null && rawPage !== '') {
    if (!/^\d+$/.test(rawPage)) return adminQueryError(headers);
    page = parseInt(rawPage, 10);
    if (!Number.isFinite(page) || page > 100000) return adminQueryError(headers);
  }

  const before = parseCursor(url.searchParams.get('before'));
  if (before === undefined) return adminQueryError(headers);

  const rawSort = url.searchParams.get('sort');
  const sortColumn = rawSort ? LETTER_SORTS[rawSort] : null;
  if (rawSort && !sortColumn) return adminQueryError(headers);
  const rawOrder = url.searchParams.get('order');
  if (rawOrder && rawOrder !== 'asc' && rawOrder !== 'desc') return adminQueryError(headers);
  const order = rawOrder === 'asc' ? 'ASC' : 'DESC';

  const q = (url.searchParams.get('q') || '').trim();
  if (q.length > 120 || CONTROL_OR_BIDI_REGEX.test(q)) return adminQueryError(headers);

  const lang = (url.searchParams.get('lang') || '').trim().toLowerCase();
  if (lang && !/^[a-z]{2,3}(-[a-z0-9]{2,4})?$/.test(lang)) return adminQueryError(headers);

  const status = url.searchParams.get('status');
  if (status && status !== 'all' && status !== 'active' && status !== 'expired') {
    return adminQueryError(headers);
  }

  const now = Math.floor(Date.now() / 1000);
  const where = [];
  const args = [];
  if (q) {
    if (LETTER_ID_REGEX.test(q)) {
      where.push('id = ?');
      args.push(q);
    } else {
      where.push("body LIKE ? ESCAPE '\\'");
      args.push('%' + q.replace(/[\\%_]/g, '\\$&') + '%');
    }
  }
  if (lang) { where.push('lang = ?'); args.push(lang); }
  if (status === 'active') { where.push('expires_at > ?'); args.push(now); }
  else if (status === 'expired') { where.push('expires_at <= ?'); args.push(now); }
  const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';

  const totalRow = await env.DB.prepare('SELECT COUNT(*) AS total FROM letters' + whereSql)
    .bind(...args).first();
  const total = Number(totalRow && totalRow.total) || 0;

  const columns = 'SELECT seq, id, body, lang, created_at, expires_at FROM letters';
  let rows = [];
  let offset = 0;
  let nextBefore = null;

  if (sortColumn) {
    const maxPage = total > 0 ? Math.floor((total - 1) / limit) : 0;
    page = Math.min(page, maxPage);
    offset = page * limit;
    const result = await env.DB.prepare(
      columns + whereSql + ' ORDER BY ' + sortColumn + ' ' + order + ', seq ' + order + ' LIMIT ? OFFSET ?'
    ).bind(...args, limit, offset).all();
    rows = (result && result.results) || [];
  } else if (before === null) {
    const result = await env.DB.prepare(columns + whereSql + ' ORDER BY seq DESC LIMIT ?')
      .bind(...args, limit).all();
    rows = (result && result.results) || [];
  } else {
    const seqWhere = where.length ? whereSql + ' AND seq < ?' : ' WHERE seq < ?';
    const result = await env.DB.prepare(columns + seqWhere + ' ORDER BY seq DESC LIMIT ?')
      .bind(...args, before, limit).all();
    rows = (result && result.results) || [];
  }

  if (!sortColumn && rows.length === limit) nextBefore = Number(rows[rows.length - 1].seq);

  const letters = rows.map(row => Object.assign({}, row, {
    status: Number(row.expires_at) > now ? 'active' : 'expired'
  }));

  return json({
    ok: true,
    letters,
    next_before: nextBefore,
    total,
    page: sortColumn ? page : null,
    limit,
    has_more: sortColumn ? offset + letters.length < total : nextBefore !== null
  }, 200, headers);
}

async function adminDeleteLetter(rawId, env, cors) {
  const headers = adminHeaders(cors);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);
  if (!LETTER_ID_REGEX.test(rawId)) return json({ ok: false, error: 'not_found' }, 404, headers);

  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM letter_votes WHERE letter_id = ?').bind(rawId),
    env.DB.prepare('DELETE FROM letters WHERE id = ?').bind(rawId),
    env.DB.prepare('DELETE FROM letter_submissions WHERE letter_id = ?').bind(rawId),
    env.DB.prepare('DELETE FROM letter_senders WHERE letter_id = ?').bind(rawId)
  ]);

  return json({
    ok: true,
    id: rawId,
    deleted: changesOf(results[1]),
    submissions_cleared: changesOf(results[2]),
    legacy_claims_cleared: changesOf(results[3]),
    votes_cleared: changesOf(results[0])
  }, 200, headers);
}

async function adminClearLetters(request, env, cors) {
  const headers = adminHeaders(cors);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const salt = resolveSalt(env);
  if (!salt) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const body = await readJsonBody(request);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);
  const payload = body.value;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return json({ ok: false, error: 'invalid_body' }, 400, headers);
  }

  // Nuclear reset: every letter-side row goes. Global hourly buckets stay, so
  // clearing the galaxy does not also remove the service-wide abuse ceiling.
  if (payload.all === true) {
    if (payload.confirm !== RESET_CONFIRMATION) {
      return json({ ok: false, error: 'confirmation_required' }, 400, headers);
    }
    const results = await env.DB.batch([
      env.DB.prepare('DELETE FROM letters'),
      env.DB.prepare('DELETE FROM letter_submissions'),
      env.DB.prepare('DELETE FROM letter_senders'),
      env.DB.prepare("DELETE FROM letter_limits WHERE scope <> 'global'"),
      env.DB.prepare('DELETE FROM letter_votes'),
      env.DB.prepare('DELETE FROM letter_vote_rate'),
      env.DB.prepare('DELETE FROM letter_vote_rate_v2')
    ]);
    return json({
      ok: true,
      mode: 'all',
      letters_deleted: changesOf(results[0]),
      submissions_cleared: changesOf(results[1]),
      legacy_claims_cleared: changesOf(results[2]),
      sender_limits_cleared: changesOf(results[3]),
      votes_cleared: changesOf(results[4]),
      vote_limits_cleared: changesOf(results[5]) + changesOf(results[6])
    }, 200, headers);
  }

  const ip = typeof payload.ip === 'string' ? payload.ip.trim() : '';
  if (!/^[0-9A-Fa-f:.]{2,64}$/.test(ip)) {
    return json({ ok: false, error: 'invalid_ip' }, 400, headers);
  }

  const includeLetters = payload.letters === true;
  const senderHash = await hashIp(ip, salt);
  const statements = [];

  if (includeLetters) {
    // Votes are keyed by letter id, so they go before the letters they hang on.
    statements.push(env.DB.prepare(
      'DELETE FROM letter_votes WHERE letter_id IN (SELECT letter_id FROM letter_submissions WHERE sender_hash = ?)'
    ).bind(senderHash));
    statements.push(env.DB.prepare(
      'DELETE FROM letter_votes WHERE letter_id IN (SELECT letter_id FROM letter_senders WHERE sender_hash = ?)'
    ).bind(senderHash));
    statements.push(env.DB.prepare(
      'DELETE FROM letters WHERE id IN (SELECT letter_id FROM letter_submissions WHERE sender_hash = ?)'
    ).bind(senderHash));
    statements.push(env.DB.prepare(
      'DELETE FROM letters WHERE id IN (SELECT letter_id FROM letter_senders WHERE sender_hash = ?)'
    ).bind(senderHash));
  }
  statements.push(env.DB.prepare('DELETE FROM letter_submissions WHERE sender_hash = ?').bind(senderHash));
  statements.push(env.DB.prepare('DELETE FROM letter_senders WHERE sender_hash = ?').bind(senderHash));
  statements.push(env.DB.prepare('DELETE FROM letter_limits WHERE scope = ?').bind('sender:' + senderHash));

  const results = await env.DB.batch(statements);
  const offset = includeLetters ? 4 : 0;
  const lettersDeleted = includeLetters
    ? changesOf(results[2]) + changesOf(results[3])
    : 0;
  const votesCleared = includeLetters
    ? changesOf(results[0]) + changesOf(results[1])
    : 0;

  return json({
    ok: true,
    letters_included: includeLetters,
    letters_deleted: lettersDeleted,
    votes_cleared: votesCleared,
    submissions_cleared: changesOf(results[offset]),
    legacy_claims_cleared: changesOf(results[offset + 1]),
    limits_cleared: changesOf(results[offset + 2])
  }, 200, headers);
}

/* ------------------------------------------------------------------ */
/* Playlist tracks                                                      */
/* ------------------------------------------------------------------ */

function isMissingTracksTable(error) {
  return /no such table:\s*tracks\b/i.test(String((error && error.message) || error || ''));
}

function parseTrackTags(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value.filter(tag => typeof tag === 'string') : [];
  } catch (e) {
    return [];
  }
}

function trackFromRow(row, includeMeta) {
  const track = {
    id: row.id,
    title: row.title,
    artist: row.artist || '',
    audio_url: row.audio_url,
    artwork_url: row.artwork_url || null,
    duration: row.duration === null || row.duration === undefined ? null : Number(row.duration),
    tags: parseTrackTags(row.tags),
    position: Number(row.position)
  };
  if (includeMeta) {
    track.created_at = Number(row.created_at);
    track.updated_at = Number(row.updated_at);
  }
  return track;
}

function trackRows(result) {
  return ((result && result.results) || []).map(row => trackFromRow(row, true));
}

async function listTracks(env, cors, admin) {
  const headers = admin
    ? adminHeaders(cors)
    : Object.assign({ 'Cache-Control': 'public, max-age=60' }, cors.headers);
  /* A failure must never be cached alongside the 60-second success response. */
  const failureHeaders = admin
    ? adminHeaders(cors)
    : Object.assign({ 'Cache-Control': 'no-store' }, cors.headers);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, failureHeaders);

  try {
    const result = await env.DB.prepare(
      'SELECT id, title, artist, audio_url, artwork_url, duration, tags, position, created_at, updated_at ' +
      'FROM tracks ORDER BY position ASC, id ASC'
    ).all();
    const tracks = trackRows(result).map(track => admin ? track : {
      id: track.id,
      title: track.title,
      artist: track.artist,
      audio_url: track.audio_url,
      artwork_url: track.artwork_url,
      duration: track.duration,
      tags: track.tags,
      position: track.position
    });
    return json({ ok: true, tracks }, 200, headers);
  } catch (e) {
    if (isMissingTracksTable(e)) {
      return json({ ok: false, error: 'tracks_unavailable' }, 503, failureHeaders);
    }
    throw e;
  }
}


const MUSIC_DOMAINS = ['inner', 'flow', 'beyond'];
const DOMAIN_MAX_BATCH = 200;
function domainEnabled(env) { return !!env && (env.MUSIC_DOMAINS_ENABLED === '1' || env.MUSIC_DOMAINS_ENABLED === true); }
function domainJson(payload, status, cors, admin) { return json(payload, status, Object.assign({ 'Cache-Control': 'no-store' }, admin ? adminHeaders(cors) : cors.headers)); }
function domainBatchId() { return crypto.randomUUID(); }
async function domainSchemaReady(env) {
  try { await env.DB.prepare('SELECT s.version FROM domain_state s JOIN track_domains d ON 1=0 LIMIT 1').first(); return true; }
  catch (_) { return false; }
}
async function domainSnapshot(env) {
  const [state, unclassified, memberships] = await Promise.all([
    env.DB.prepare('SELECT version FROM domain_state WHERE singleton_id=1').first(),
    env.DB.prepare("SELECT t.id,t.title FROM tracks t LEFT JOIN track_domains d ON d.track_id=t.id WHERE d.track_id IS NULL ORDER BY t.position,t.id").all(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM track_domains').first()
  ]);
  const unknown=(unclassified.results||[]).map(x=>({id:x.id,title:x.title}));
  const accepted=await env.DB.prepare('SELECT track_id FROM domain_accepted_tracks ORDER BY track_id').all();
  const acceptedIds=(accepted.results||[]).map(x=>x.track_id);
  const exact=unknown.length===acceptedIds.length && unknown.every(x=>acceptedIds.includes(x.id));
  const acceptance=await env.DB.prepare('SELECT state_version,accepted_count FROM domain_acceptance WHERE singleton_id=1').first();
  const validAcceptance=!!acceptance && Number(acceptance.state_version)===Number(state.version) && Number(acceptance.accepted_count)===unknown.length && exact;
  return {state_version:Number(state.version), unclassified:unknown, membership_count:Number(memberships.n)||0, accepted_ids:acceptedIds, accepted:validAcceptance, ready:unknown.length===0||validAcceptance};
}
async function musicDomainStatus(env,cors) {
  if(!domainEnabled(env)||!env.DB) return domainJson({ok:true,enabled:false},200,cors,false);
  if(!await domainSchemaReady(env)) return domainJson({ok:true,enabled:false},200,cors,false);
  try { const s=await domainSnapshot(env); return domainJson({ok:true,enabled:s.ready,ready:s.ready,state_version:s.state_version,unclassified_count:s.unclassified.length},200,cors,false); }
  catch(_) { return domainJson({ok:true,enabled:false},200,cors,false); }
}
async function musicDomainTracks(env,cors) {
  if(!domainEnabled(env)||!env.DB||!await domainSchemaReady(env)) return domainJson({ok:false,error:'domains_unavailable'},503,cors,false);
  try {
    const rows=await env.DB.prepare("SELECT t.id,t.title,t.artist,t.audio_url,t.artwork_url,t.duration,t.tags,t.position,d.domain FROM tracks t JOIN track_domains d ON d.track_id=t.id ORDER BY t.position,t.id,d.domain").all();
    const map=new Map(); for(const r of rows.results||[]){let x=map.get(r.id);if(!x){x={id:r.id,title:r.title,artist:r.artist,audio_url:r.audio_url,artwork_url:r.artwork_url,duration:r.duration===null?null:Number(r.duration),tags:parseTrackTags(r.tags),position:Number(r.position),domains:[]};map.set(r.id,x);}x.domains.push(r.domain);}
    return domainJson({ok:true,tracks:Array.from(map.values())},200,cors,false);
  } catch(_) { return domainJson({ok:false,error:'domains_unavailable'},503,cors,false); }
}
async function adminDomainReadiness(env,cors) { const h=adminHeaders(cors); if(!await domainSchemaReady(env))return json({ok:false,error:'domains_unavailable'},503,h); try{return json({ok:true,...await domainSnapshot(env)},200,h);}catch(_){return json({ok:false,error:'domains_unavailable'},503,h);} }
async function adminDomainTracks(env,cors) { const h=adminHeaders(cors); if(!await domainSchemaReady(env))return json({ok:false,error:'domains_unavailable'},503,h); const r=await env.DB.prepare("SELECT t.id,t.title,t.artist,t.position,COALESCE(GROUP_CONCAT(d.domain,','),'') domains FROM tracks t LEFT JOIN track_domains d ON d.track_id=t.id GROUP BY t.id ORDER BY t.position,t.id").all();return json({ok:true,tracks:(r.results||[]).map(x=>({...x,domains:x.domains?x.domains.split(','):[]}))},200,h); }
async function adminDomainAudit(env,cors) { const h=adminHeaders(cors); if(!await domainSchemaReady(env))return json({ok:false,error:'domains_unavailable'},503,h); const r=await env.DB.prepare("SELECT b.batch_id,b.operation,b.created_at,b.undo_of_batch_id,b.undone_by_batch_id,c.track_id,c.title_snapshot,c.domain,c.previous_assigned,c.new_assigned FROM domain_audit_batches b LEFT JOIN domain_audit_changes c ON c.batch_id=b.batch_id ORDER BY b.created_at DESC,c.track_id LIMIT 1000").all();return json({ok:true,records:r.results||[]},200,h); }
async function adminDomainMutate(request,env,cors) {
 const h=adminHeaders(cors); if(!await domainSchemaReady(env))return json({ok:false,error:'domains_unavailable'},503,h);
 let b;try{b=await request.json();}catch(_){return json({ok:false,error:'invalid_json'},400,h);}
 const op=b&&b.operation, items=b&&b.items;
 if(!['add','remove','set'].includes(op)||!Array.isArray(items)||!items.length||items.length>DOMAIN_MAX_BATCH)return json({ok:false,error:'validation_failed',committed:false,applied:0,details:{items:'must contain 1..200 tracks'}},400,h);
 const ids=new Set();for(const it of items){if(!it||typeof it.id!=='string'||!TRACK_ID_REGEX.test(it.id)||ids.has(it.id)||!Array.isArray(it.domains)||it.domains.some(d=>!MUSIC_DOMAINS.includes(d))||new Set(it.domains).size!==it.domains.length)return json({ok:false,error:'validation_failed',committed:false,applied:0,details:{track_id:it&&it.id||null,reason:'invalid_or_duplicate_target'}},400,h);ids.add(it.id);}
 const now=Math.floor(Date.now()/1000), id=domainBatchId(), stmts=[env.DB.prepare('INSERT INTO domain_audit_batches(batch_id,operation,created_at) VALUES(?,?,?)').bind(id,op,now)];
 for(const it of items) stmts.push(env.DB.prepare(`INSERT INTO domain_audit_targets(batch_id,track_id,track_ref,title_snapshot) SELECT ?,?,(SELECT id FROM tracks WHERE id=?),ifnull((SELECT title FROM tracks WHERE id=?),char(0))`).bind(id,it.id,it.id,it.id));
 for(const it of items) for(const d of (op==='set'?MUSIC_DOMAINS:it.domains)) { const next=op==='set'?Number(it.domains.includes(d)):Number(op==='add'); stmts.push(env.DB.prepare('INSERT INTO domain_audit_changes(batch_id,track_id,track_ref,title_snapshot,domain,previous_assigned,new_assigned,changed_at) SELECT ?,t.id,t.id,t.title,?,EXISTS(SELECT 1 FROM track_domains x WHERE x.track_id=t.id AND x.domain=?),?,? FROM tracks t WHERE t.id=? AND EXISTS(SELECT 1 FROM track_domains x WHERE x.track_id=t.id AND x.domain=?)<>?').bind(id,d,d,next,now,it.id,d,next)); }
 for(const it of items) for(const d of (op==='set'?MUSIC_DOMAINS:it.domains)) { if(op==='remove'||(op==='set'&&!it.domains.includes(d))) stmts.push(env.DB.prepare('DELETE FROM track_domains WHERE track_id=? AND domain=?').bind(it.id,d)); else stmts.push(env.DB.prepare('INSERT INTO track_domains(track_id,domain,assigned_at) SELECT id,?,? FROM tracks WHERE id=? ON CONFLICT(track_id,domain) DO NOTHING').bind(d,now,it.id)); }
 try{const out=await env.DB.batch(stmts);const auditCount=items.reduce((n,it)=>n+(op==='set'?3:it.domains.length),0);const applied=out.slice(1+items.length,1+items.length+auditCount).reduce((n,x)=>n+changesOf(x),0);const attempted=items.reduce((n,it)=>n+(op==='set'?3:it.domains.length),0);return json({ok:true,committed:true,batch_id:id,applied,already_present:attempted-applied},200,h);}catch(e){return json({ok:false,error:/unknown_track/.test(String(e&&e.message))?'unknown_track':'transaction_failed',committed:false,applied:0,details:{reason:'batch_rolled_back'}},/unknown_track/.test(String(e&&e.message))?404:409,h);}
}
async function adminDomainUndo(batchId,env,cors) {
 const h=adminHeaders(cors);if(!await domainSchemaReady(env))return json({ok:false,error:'domains_unavailable'},503,h);if(!/^[0-9a-f-]{36}$/i.test(batchId))return json({ok:false,error:'not_found'},404,h);
 const undo=domainBatchId(),now=Math.floor(Date.now()/1000);
 const stmts=[env.DB.prepare("INSERT INTO domain_audit_batches(batch_id,operation,created_at,undo_of_batch_id) SELECT ?, 'undo', ?, b.batch_id FROM domain_audit_batches b WHERE b.batch_id=? AND b.operation IN ('add','remove','set') AND b.undone_by_batch_id IS NULL AND NOT EXISTS(SELECT 1 FROM domain_audit_targets a LEFT JOIN tracks t ON t.id=a.track_id WHERE a.batch_id=b.batch_id AND (t.id IS NULL OR a.track_ref IS NULL)) AND NOT EXISTS(SELECT 1 FROM domain_audit_changes c LEFT JOIN domain_audit_targets a ON a.batch_id=c.batch_id AND a.track_id=c.track_id LEFT JOIN tracks t ON t.id=c.track_id LEFT JOIN track_domains d ON d.track_id=c.track_id AND d.domain=c.domain WHERE c.batch_id=b.batch_id AND (a.track_id IS NULL OR t.id IS NULL OR COALESCE(d.track_id IS NOT NULL,0)<>c.new_assigned OR EXISTS(SELECT 1 FROM domain_audit_changes newer JOIN domain_audit_batches newer_batch ON newer_batch.batch_id=newer.batch_id WHERE newer.track_id=c.track_id AND newer.domain=c.domain AND newer_batch.rowid>b.rowid)))").bind(undo,now,batchId),
 env.DB.prepare("UPDATE domain_audit_batches SET undone_by_batch_id=? WHERE batch_id=? AND operation IN ('add','remove','set') AND undone_by_batch_id IS NULL AND EXISTS(SELECT 1 FROM domain_audit_batches u WHERE u.batch_id=? AND u.undo_of_batch_id=domain_audit_batches.batch_id) AND NOT EXISTS(SELECT 1 FROM domain_audit_changes c LEFT JOIN tracks t ON t.id=c.track_id LEFT JOIN track_domains d ON d.track_id=c.track_id AND d.domain=c.domain WHERE c.batch_id=? AND (t.id IS NULL OR COALESCE(d.track_id IS NOT NULL,0)<>c.new_assigned))").bind(undo,batchId,undo,batchId),
 env.DB.prepare("INSERT INTO domain_audit_changes(batch_id,track_id,track_ref,title_snapshot,domain,previous_assigned,new_assigned,changed_at) SELECT ?,c.track_id,c.track_ref,c.title_snapshot,c.domain,c.new_assigned,c.previous_assigned,? FROM domain_audit_changes c JOIN domain_audit_batches o ON o.batch_id=c.batch_id AND o.undone_by_batch_id=?").bind(undo,now,undo),
 env.DB.prepare("DELETE FROM track_domains WHERE EXISTS(SELECT 1 FROM domain_audit_changes c JOIN domain_audit_batches o ON o.batch_id=c.batch_id AND o.undone_by_batch_id=? WHERE c.track_id=track_domains.track_id AND c.domain=track_domains.domain AND c.new_assigned=1)").bind(undo),
 env.DB.prepare("INSERT INTO track_domains(track_id,domain,assigned_at) SELECT c.track_id,c.domain,? FROM domain_audit_changes c JOIN domain_audit_batches o ON o.batch_id=c.batch_id AND o.undone_by_batch_id=? WHERE c.new_assigned=0 ON CONFLICT(track_id,domain) DO NOTHING").bind(now,undo)];
 try{const out=await env.DB.batch(stmts);if(!changesOf(out[0])){const state=await env.DB.prepare("SELECT b.operation,b.undone_by_batch_id,EXISTS(SELECT 1 FROM domain_audit_targets a LEFT JOIN tracks t ON t.id=a.track_id WHERE a.batch_id=b.batch_id AND (t.id IS NULL OR a.track_ref IS NULL)) AS deleted_target,EXISTS(SELECT 1 FROM domain_audit_changes c LEFT JOIN domain_audit_targets a ON a.batch_id=c.batch_id AND a.track_id=c.track_id LEFT JOIN tracks t ON t.id=c.track_id LEFT JOIN track_domains d ON d.track_id=c.track_id AND d.domain=c.domain WHERE c.batch_id=b.batch_id AND (a.track_id IS NULL OR t.id IS NULL OR COALESCE(d.track_id IS NOT NULL,0)<>c.new_assigned OR EXISTS(SELECT 1 FROM domain_audit_changes newer JOIN domain_audit_batches newer_batch ON newer_batch.batch_id=newer.batch_id WHERE newer.track_id=c.track_id AND newer.domain=c.domain AND newer_batch.rowid>b.rowid))) AS state_conflict FROM domain_audit_batches b WHERE b.batch_id=?").bind(batchId).first();const reason=!state?'batch_not_found':state.undone_by_batch_id?'already_undone':state.deleted_target?'track_deleted':!['add','remove','set'].includes(state.operation)?'not_undoable':'membership_or_audit_conflict';return json({ok:false,error:'undo_conflict',committed:false,applied:0,details:{reason,message:reason==='track_deleted'?'A track in this batch was deleted; Undo will not recreate it.':reason==='already_undone'?'This batch has already been undone.':'The current memberships no longer match the batch snapshot.'}},state?409:404,h);}if(!changesOf(out[1]))throw new Error('undo_marker_conflict');return json({ok:true,committed:true,batch_id:undo,undo_of:batchId,applied:changesOf(out[2])},200,h);}catch(e){return json({ok:false,error:/UNIQUE|unique|undo_marker_conflict/i.test(String(e&&e.message))?'undo_conflict':'transaction_failed',committed:false,applied:0,details:{reason:'transaction_rolled_back'}},409,h);}
}
async function adminDomainAccept(request,env,cors){const h=adminHeaders(cors);if(!await domainSchemaReady(env))return json({ok:false,error:'domains_unavailable'},503,h);let b;try{b=await request.json();}catch(_){return json({ok:false,error:'invalid_json'},400,h);}if(!Number.isSafeInteger(b&&b.expected_state_version)||b.expected_state_version<0)return json({ok:false,error:'validation_failed'},400,h);const now=Math.floor(Date.now()/1000);try{const out=await env.DB.batch([env.DB.prepare('DELETE FROM domain_accepted_tracks WHERE EXISTS(SELECT 1 FROM domain_state WHERE singleton_id=1 AND version=?)').bind(b.expected_state_version),env.DB.prepare("INSERT INTO domain_accepted_tracks(track_id,title_snapshot,accepted_at) SELECT t.id,t.title,? FROM tracks t LEFT JOIN track_domains d ON d.track_id=t.id WHERE d.track_id IS NULL AND EXISTS(SELECT 1 FROM domain_state WHERE singleton_id=1 AND version=?)").bind(now,b.expected_state_version),env.DB.prepare("INSERT INTO domain_acceptance(singleton_id,accepted_at,state_version,accepted_count) SELECT 1,?,version,(SELECT COUNT(*) FROM domain_accepted_tracks) FROM domain_state WHERE singleton_id=1 AND version=? ON CONFLICT(singleton_id) DO UPDATE SET accepted_at=excluded.accepted_at,state_version=excluded.state_version,accepted_count=excluded.accepted_count").bind(now,b.expected_state_version)]);if(!changesOf(out[2]))return json({ok:false,error:'stale_snapshot',committed:false},409,h);const snap=await domainSnapshot(env);return json({ok:true,accepted_ids:snap.accepted_ids,state_version:snap.state_version},200,h);}catch(e){return json({ok:false,error:'transaction_failed',committed:false},409,h);}}

/* Track text and Signal text are one contract now: the same two refusals, and
 * nothing else. Angle brackets pass both, so a legitimate title can no longer
 * be accepted as a track and then fail as the announcement of that track. A
 * title longer than the Signal ceiling is excerpted at composition time, which
 * leaves the stored track title untouched. */
function validText(value, field, max) {
  if (typeof value !== 'string') return { ok: false, error: field + '_invalid' };
  if (LONE_SURROGATE_REGEX.test(value)) return { ok: false, error: field + '_invalid' };
  const clean = value.normalize('NFC').trim();
  if (!clean) return { ok: false, error: field + '_required' };
  if (clean.length > max) return { ok: false, error: field + '_too_long' };
  if (CONTROL_OR_BIDI_REGEX.test(clean)) return { ok: false, error: field + '_invalid' };
  return { ok: true, value: clean };
}

function optionalText(value, field, max) {
  if (value === undefined || value === null || value === '') return { ok: true, value: '' };
  if (typeof value !== 'string') return { ok: false, error: field + '_invalid' };
  if (LONE_SURROGATE_REGEX.test(value)) return { ok: false, error: field + '_invalid' };
  const clean = value.normalize('NFC').trim();
  if (!clean) return { ok: true, value: '' };
  if (clean.length > max) return { ok: false, error: field + '_too_long' };
  if (CONTROL_OR_BIDI_REGEX.test(clean)) return { ok: false, error: field + '_invalid' };
  return { ok: true, value: clean };
}

// Absolute http(s) URLs or same-origin relative paths. The Worker never calls
// these URLs; the browser does, so schemes that execute code are refused.
function validMediaUrl(value, field, required) {
  if (value === undefined || value === null || value === '') {
    return required ? { ok: false, error: field + '_required' } : { ok: true, value: null };
  }
  if (typeof value !== 'string') return { ok: false, error: field + '_invalid' };
  const clean = value.trim();
  if (!clean || clean.length > 2048) return { ok: false, error: field + '_invalid' };
  if (/[\u0000-\u001F\u007F]/.test(clean)) return { ok: false, error: field + '_invalid' };

  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) {
    let parsed;
    try { parsed = new URL(clean); } catch (e) { return { ok: false, error: field + '_invalid' }; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: field + '_invalid' };
    }
    if (parsed.username || parsed.password) return { ok: false, error: field + '_invalid' };
    return { ok: true, value: clean };
  }
  if (clean.startsWith('//')) return { ok: false, error: field + '_invalid' };
  if (!/^[A-Za-z0-9._~!$&'()*+,;=:@%\/?#-]+$/.test(clean)) {
    return { ok: false, error: field + '_invalid' };
  }
  return { ok: true, value: clean };
}

function validDuration(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  let total = null;
  if (typeof value === 'number') {
    total = value;
  } else if (typeof value === 'string') {
    const raw = value.trim();
    if (/^\d+$/.test(raw)) total = Number(raw);
    else {
      const parts = /^(\d{1,3}):([0-5]\d)$/.exec(raw);
      if (!parts) return { ok: false, error: 'duration_invalid' };
      total = Number(parts[1]) * 60 + Number(parts[2]);
    }
  }
  if (!Number.isInteger(total) || total < 0 || total > 359999) {
    return { ok: false, error: 'duration_invalid' };
  }
  return { ok: true, value: total };
}

function validTags(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: [] };
  let list;
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') list = value.split(',');
  else return { ok: false, error: 'tags_invalid' };

  const tags = [];
  for (const item of list) {
    if (typeof item !== 'string') return { ok: false, error: 'tags_invalid' };
    const tag = item.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!tag) continue;
    if (tag.length > 24 || CONTROL_OR_BIDI_REGEX.test(tag)) {
      return { ok: false, error: 'tags_invalid' };
    }
    if (tags.indexOf(tag) < 0) tags.push(tag);
    if (tags.length > 12) return { ok: false, error: 'tags_invalid' };
  }
  return { ok: true, value: tags };
}

function buildTrackPayload(raw, existing) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_body' };
  }
  const base = existing ? trackFromRow(existing, false) : {};
  const pick = key => Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : base[key];

  const title = validText(pick('title'), 'title', 160);
  if (!title.ok) return title;
  const artist = optionalText(pick('artist'), 'artist', 160);
  if (!artist.ok) return artist;
  const audio = validMediaUrl(pick('audio_url'), 'audio_url', true);
  if (!audio.ok) return audio;
  const artwork = validMediaUrl(pick('artwork_url'), 'artwork_url', false);
  if (!artwork.ok) return artwork;
  const duration = validDuration(pick('duration'));
  if (!duration.ok) return duration;
  const tags = validTags(pick('tags'));
  if (!tags.ok) return tags;

  return {
    ok: true,
    data: {
      title: title.value,
      artist: artist.value,
      audio_url: audio.value,
      artwork_url: artwork.value,
      duration: duration.value,
      tags: tags.value
    }
  };
}

async function readTrackBody(request) {
  const body = await readJsonBody(request, MAX_TRACK_BODY_BYTES);
  if (!body.ok) return body;
  if (!body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
    return { ok: false, status: 400, error: 'invalid_body' };
  }
  return body;
}

async function createTrack(request, env, cors) {
  const headers = adminHeaders(cors);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const body = await readTrackBody(request);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);

  const validated = buildTrackPayload(body.value, null);
  if (!validated.ok) return json({ ok: false, error: validated.error }, 400, headers);

  try {
    const countRow = await env.DB.prepare('SELECT COUNT(*) AS total FROM tracks').first();
    if (Number(countRow && countRow.total) >= MAX_TRACKS) {
      return json({ ok: false, error: 'track_limit' }, 409, headers);
    }
    const maxRow = await env.DB.prepare('SELECT COALESCE(MAX(position), -1) AS max FROM tracks').first();
    const position = Number(maxRow && maxRow.max) + 1;
    const now = Math.floor(Date.now() / 1000);
    const id = randomId();
    const data = validated.data;

    /* Committing the row IS publication: GET /tracks has no WHERE clause, so a
       track in the table is a playable track. The Music Signal therefore belongs
       in the same batch, written before the Track and gating it. One INSERT pair
       also fixes the emit point — editing a title and swapping an audio URL are
       the one whole-row UPDATE in mutateTrack, so anything that announced from an
       UPDATE would re-announce on every administrative save. */
    const event = await autoSignalOf(env, {
      source: 'golden_folder',
      sourceId: id,
      category: 'music',
      title: fitSignalText(data.title, SIGNAL_LIMITS.title),
      body: autoTrackAnnouncement(data)
    });
    if (event.error) {
      // Only a missing LETTER_SALT can reach here in practice; anything the
      // caller could have caused was already refused by buildTrackPayload.
      return json({ ok: false, error: event.error }, event.error === 'salt_unavailable' ? 503 : 422, headers);
    }

    /* One object of values, used twice: it is exactly what gets written and
       exactly what gets answered. The response therefore no longer depends on a
       second read that could arrive after the publication or fail while saying
       that it succeeded. `tags` stays in its stored JSON form here and is parsed
       by the same trackFromRow that parses a row read back from the table. */
    const committed = {
      id: id,
      title: data.title,
      artist: data.artist,
      audio_url: data.audio_url,
      artwork_url: data.artwork_url,
      duration: data.duration,
      tags: JSON.stringify(data.tags),
      position: position,
      created_at: now,
      updated_at: now
    };

    const batch = await env.DB.batch(autoTrackPublicationStatements(env, event, committed));

    // Zero means the event could not be written and no eligible row already
    // carries it, so the Track statement wrote nothing either and the transaction
    // committed an empty pair. The Galaxy being full is the only reachable cause,
    // because this request mints its own source id and the gate names the author.
    if (changesOf(batch[1]) === 0) {
      return json({ ok: false, error: 'active_limit_reached' }, 409, headers);
    }

    return json({ ok: true, track: trackFromRow(committed, true) }, 201, headers);
  } catch (e) {
    if (isMissingTracksTable(e)) {
      return json({ ok: false, error: 'tracks_unavailable' }, 503, headers);
    }
    // Publishing is now inseparable from announcing, so the signals migration is
    // a prerequisite for adding a track, not only for reading the Galaxy.
    if (isMissingSignalsTable(e)) {
      return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    }
    throw e;
  }
}

function createdAtEpochSeconds(value){
  if(typeof value==='number')return Number.isSafeInteger(value)?value:null;
  if(typeof value!=='string'||!value.trim())return null;
  const input=value.trim();
  if(/^[+-]?\d+(?:\.0+)?$/.test(input)){
    const seconds=Number(input);
    return Number.isSafeInteger(seconds)?seconds:null;
  }
  const iso=input.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2}))?$/i);
  if(!iso)return null;
  const year=Number(iso[1]),month=Number(iso[2]),day=Number(iso[3]);
  const daysInMonth=new Date(Date.UTC(year,month,0)).getUTCDate();
  if(month<1||month>12||day<1||day>daysInMonth)return null;
  if(iso[4]&&(Number(iso[4])>23||Number(iso[5])>59||Number(iso[6])>59))return null;
  const milliseconds=Date.parse(input);
  if(!Number.isFinite(milliseconds))return null;
  const seconds=Math.floor(milliseconds/1000);
  return Number.isSafeInteger(seconds)?seconds:null;
}
async function deleteTrackWithDomainHistory(rawId,env){const old=await env.DB.prepare('SELECT id,title,artist,created_at FROM tracks WHERE id=?').bind(rawId).first();if(!old)return {deleted:0};const createdAtSnapshot=createdAtEpochSeconds(old.created_at);if(createdAtSnapshot===null)return {deleted:0,error:'invalid_created_at'};const bid=domainBatchId(),now=Math.floor(Date.now()/1000);const withdraw=await autoSignalWithdraw(env,'golden_folder',old.id,now);
// A withdrawal that cannot be computed is not a withdrawal that is unnecessary:
// without the salt the event id is unknowable, and deleting anyway would leave the
// announcement in the feed for the rest of its day. Creation already fails
// closed for the same missing salt, so deletion does too.
if(withdraw===null)return {deleted:0,error:'salt_unavailable'};const stmts=[
env.DB.prepare("INSERT INTO domain_audit_batches(batch_id,operation,created_at) VALUES(?,'track_delete',?)").bind(bid,now),
env.DB.prepare('INSERT INTO domain_audit_targets(batch_id,track_id,track_ref,title_snapshot) VALUES(?,?,?,?)').bind(bid,old.id,old.id,old.title),
env.DB.prepare('INSERT INTO domain_track_deletions(batch_id,track_id,title_snapshot,artist_snapshot,created_at_snapshot,deleted_at) VALUES(?,?,?,?,?,?)').bind(bid,old.id,old.title,old.artist||'',createdAtSnapshot,now),
env.DB.prepare("INSERT INTO domain_audit_changes(batch_id,track_id,track_ref,title_snapshot,domain,previous_assigned,new_assigned,changed_at) SELECT ?,d.track_id,d.track_id,?,d.domain,1,0,? FROM track_domains d WHERE d.track_id=?").bind(bid,old.title,now,old.id),
env.DB.prepare('DELETE FROM track_domains WHERE track_id=?').bind(old.id),
env.DB.prepare('DELETE FROM domain_accepted_tracks WHERE track_id=?').bind(old.id),
env.DB.prepare('UPDATE domain_audit_targets SET track_ref=NULL WHERE track_ref=?').bind(old.id),
env.DB.prepare('UPDATE domain_audit_changes SET track_ref=NULL WHERE track_ref=?').bind(old.id),
env.DB.prepare('DELETE FROM tracks WHERE id=?').bind(old.id)];
stmts.push(env.DB.prepare('SELECT changes() AS direct_changes'));
// The count is read straight after the deletion, before anything else can change
// rows on this connection, and its position is remembered rather than hard-coded.
const counted=stmts.length-1;
// Withdrawal rides in the same batch as the deletion that caused it, so a track
// can never be gone while its announcement is still being delivered.
if(withdraw)stmts.push(withdraw);
const r=await env.DB.batch(stmts);const last=r[counted];return {deleted:Number(last&&last.results&&last.results[0]&&last.results[0].direct_changes)||0,batch_id:bid};}
async function mutateTrack(rawId, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);
  if (!TRACK_ID_REGEX.test(rawId)) return json({ ok: false, error: 'not_found' }, 404, headers);

  try {
    const existing = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(rawId).first();

    if (request.method === 'DELETE') {
      const result = await deleteTrackWithDomainHistory(rawId,env);
      if(result.error==='invalid_created_at')return json({ok:false,error:'invalid_track_created_at',deleted:0},422,headers);
      if(result.error==='salt_unavailable')return json({ok:false,error:'signals_unavailable',deleted:0},503,headers);
      if(!result.deleted)return json({ok:true,id:rawId,deleted:0},200,headers);
      return json({ok:true,id:rawId,deleted:result.deleted,audit_batch_id:result.batch_id},200,headers);
    }

    if (!existing) return json({ ok: false, error: 'not_found' }, 404, headers);
    const body = await readTrackBody(request);
    if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);

    const validated = buildTrackPayload(body.value, existing);
    if (!validated.ok) return json({ ok: false, error: validated.error }, 400, headers);

    const data = validated.data;
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      'UPDATE tracks SET title = ?, artist = ?, audio_url = ?, artwork_url = ?, duration = ?, tags = ?, updated_at = ? ' +
      'WHERE id = ?'
    ).bind(
      data.title, data.artist, data.audio_url, data.artwork_url,
      data.duration, JSON.stringify(data.tags), now, rawId
    ).run();

    const row = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(rawId).first();
    return json({ ok: true, track: trackFromRow(row, true) }, 200, headers);
  } catch (e) {
    if (isMissingTracksTable(e)) {
      return json({ ok: false, error: 'tracks_unavailable' }, 503, headers);
    }
    // Only the DELETE branch can reach the signals tables, and it does so in the
    // same batch as the deletion: no track disappears while its announcement
    // stays live, and no announcement is withdrawn while the track is kept.
    if (isMissingSignalsTable(e)) {
      return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    }
    throw e;
  }
}

async function reorderTracks(request, env, cors) {
  const headers = adminHeaders(cors);
  if (!env || !env.DB) return json({ ok: false, error: 'unavailable' }, 503, headers);

  const body = await readTrackBody(request);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);
  const ids = body.value.ids;
  if (!Array.isArray(ids) || ids.length > MAX_TRACKS) {
    return json({ ok: false, error: 'invalid_order' }, 400, headers);
  }
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !TRACK_ID_REGEX.test(id) || seen.has(id)) {
      return json({ ok: false, error: 'invalid_order' }, 400, headers);
    }
    seen.add(id);
  }

  try {
    const result = await env.DB.prepare('SELECT id FROM tracks').all();
    const stored = (result && result.results) || [];
    if (stored.length !== ids.length || stored.some(row => !seen.has(row.id))) {
      // Reordering a stale list would create duplicate positions; make the
      // client reload instead of silently accepting a partial order.
      return json({ ok: false, error: 'incomplete_order' }, 409, headers);
    }

    const now = Math.floor(Date.now() / 1000);
    const statements = ids.map((id, index) => env.DB.prepare(
      'UPDATE tracks SET position = ?, updated_at = ? WHERE id = ?'
    ).bind(index, now, id));
    await env.DB.batch(statements);
    return json({ ok: true, updated: ids.length }, 200, headers);
  } catch (e) {
    if (isMissingTracksTable(e)) {
      return json({ ok: false, error: 'tracks_unavailable' }, 503, headers);
    }
    throw e;
  }
}

/* ---------------------------------------------------------------- */
/* Void Signals: persistent notification messages + Star Profiles     */
/* ---------------------------------------------------------------- */
/* Layer boundaries (iteration-3 brief section 2):                       */
/*   * signal_messages carries content and lifecycle only. Read state is */
/*     browser session scope and never reaches D1, so opening a message  */
/*     cannot consume, expire or re-rank it.                             */
/*   * star_profiles / star_profile_versions carry presentation only. A  */
/*     message points at a profile by stable id, so no visual setting    */
/*     is ever stored inside message content or metadata.                */
/*   * signal_state.version is the single change counter a public client */
/*     compares before it refetches anything.                            */
/* Every GET here is strictly read-only: lifecycle is materialised only  */
/* inside mutation routes, and public retrieval independently enforces   */
/* eligibility through SIGNAL_ELIGIBLE_WHERE.                            */

const SIGNAL_ID_REGEX = /^[0-9a-f]{32}$/;
const MAX_SIGNAL_BODY_BYTES = 8192;
const SIGNAL_LIMITS = Object.freeze({ title: 120, body: 500, name: 64, actor: 32 });
const SIGNAL_IMPORTANCES = Object.freeze({ ambient: 1, important: 1 });
// 'music' and 'podcast' are the automatic categories. The vocabulary lives here,
// not in a CHECK constraint, exactly as the signals migration intended.
const SIGNAL_CATEGORIES = Object.freeze({
  general: 1, release: 1, event: 1, milestone: 1, maintenance: 1, music: 1, podcast: 1
});
const SIGNAL_ACTIONS = Object.freeze({ publish: 1, schedule: 1, hide: 1, revoke: 1, reopen: 1 });
const SIGNAL_TARGETS = Object.freeze({
  publish: 'active', schedule: 'scheduled', hide: 'hidden', revoke: 'revoked', reopen: 'draft'
});
// draft -> active | scheduled, scheduled -> active | draft, active -> hidden |
// revoked | expired, hidden -> active (only while eligible), expired -> draft.
// revoked is terminal. Anything not listed here is rejected.
const SIGNAL_TRANSITIONS = Object.freeze({
  draft: ['scheduled', 'active', 'revoked'],
  scheduled: ['active', 'draft', 'revoked'],
  active: ['hidden', 'revoked', 'expired'],
  hidden: ['active', 'revoked'],
  revoked: [],
  expired: ['draft']
});
const SIGNAL_DELETE_CONFIRM = 'DELETE SIGNAL';
const SIGNAL_PROFILE_DELETE_CONFIRM = 'DELETE PROFILE';
const SIGNAL_PUBLIC_MAX = 60;
const SIGNAL_ADMIN_MAX = 200;
const SIGNAL_MAX_ACTIVE = 60;
const SIGNAL_MIN_LEAD_SEC = 30;
const SIGNAL_MAX_LIFETIME_SEC = 31536000;
// metadata is renderer hints only. Every presentation key is refused outright, so
// the content/profile boundary is enforced in code rather than by convention.
const SIGNAL_METADATA_KEYS = Object.freeze({ lang: 1, icon: 1, tone: 1, occasion: 1 });
const SIGNAL_PRESENTATION_KEYS = Object.freeze({
  preset: 1, style: 1, color: 1, colour: 1, size: 1, brightness: 1, glow: 1, softness: 1,
  motion: 1, motionIntensity: 1, glowTransitionMs: 1, drift: 1, experimental: 1, activeProfile: 1
});
const SIGNAL_SETTINGS_SCHEMA = 1;
const SIGNAL_PROFILE_ENUMS = Object.freeze({
  preset: ['organic', 'constellation', 'circular', 'spiral', 'geometric', 'heart', 'star'],
  style: ['spark', 'point', 'bloom', 'hairline'],
  color: ['gold', 'silver', 'white', 'ember', 'ice'],
  motion: ['animated', 'static']
});
// Bounds match the Star Studio controls exactly, so a hand-made request cannot push
// the renderer outside the range the admin UI is able to produce.
const SIGNAL_PROFILE_RANGES = Object.freeze({
  size: [0.5, 2.2, 1], brightness: [0.3, 1.6, 1], glow: [0, 2, 1], softness: [0, 1, 0],
  motionIntensity: [0, 1.6, 1], glowTransitionMs: [120, 2600, 900], drift: [0, 1.2, 0.35]
});
const SIGNAL_SETTINGS_KEYS = Object.freeze(
  ['preset', 'style', 'color', 'motion'].concat(Object.keys(SIGNAL_PROFILE_RANGES))
);
const SIGNAL_ELIGIBLE_WHERE =
  "(status = 'active' OR (status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ?))" +
  ' AND (expires_at IS NULL OR expires_at > ?)';
/* What one slot of SIGNAL_MAX_ACTIVE means: a row visitors can still be shown.
 * A stored status of 'active' whose window has closed is delivered by nothing —
 * SIGNAL_ELIGIBLE_WHERE already hides it — so it must not hold a slot either,
 * otherwise expired announcements from the automatic sources would squeeze the
 * Galaxy full and start refusing new tracks. Scheduled rows are excluded here as
 * they always were: they are not published yet, and the materialise step turns
 * them eligible. One parameter: the same clock the enclosing statement binds. */
const SIGNAL_CAPACITY_WHERE = "(status = 'active' AND (expires_at IS NULL OR expires_at > ?))";
const SIGNAL_COLUMNS =
  'id, title, body, category, importance, status, state_version, created_at, updated_at, ' +
  'published_at, scheduled_at, expires_at, profile_id, created_by, metadata';
const SIGNAL_INSERT_COLUMNS = SIGNAL_COLUMNS;

/* Automatic publication events. An event is the pair (source, canonical source
 * id); the row that carries it is named by that pair, so the same event can
 * announce exactly once and the row stays findable for withdrawal without
 * adding a source column. The lifetime is fixed here rather than per source so
 * no integration can choose to announce forever, and it is measured from the
 * publication instant: the statement below writes expires_at = published_at +
 * TTL, and an administrative edit never recomputes it. 'signals' is the hash
 * domain; hashIp appends its own ':v1', so a future namespace bump is a new scope. */
const SIGNAL_EVENT_NS = 'signals';
// Owner decision 2026-11-28: an automatic announcement lives for 24 hours.
const SIGNAL_AUTO_TTL_SEC = DAY_SEC;
const SIGNAL_AUTO_SOURCES = Object.freeze({ golden_folder: 1, podcast: 1 });
/* The author namespace those sources write into. An announcement is addressed
 * 'auto:<source>', so "did a machine produce this row?" is answerable from the row
 * alone — which is exactly what keeps a dismissal automatic-only: an admin's own
 * message is exempt by construction, not because someone remembered to flag it. */
const SIGNAL_AUTO_PREFIX = 'auto:';

function signalAutomaticAuthor(createdBy) {
  if (typeof createdBy !== 'string' || createdBy.indexOf(SIGNAL_AUTO_PREFIX) !== 0) return false;
  return SIGNAL_AUTO_SOURCES[createdBy.slice(SIGNAL_AUTO_PREFIX.length)] === 1;
}

// The 32-hex prefix of the event's HMAC is the row id: it satisfies
// SIGNAL_ID_REGEX, so every existing route, admin filter and public lookup
// accepts a derived id without knowing it is derived.
async function signalEventId(env, source, sourceId) {
  const salt = resolveSalt(env);
  if (!salt) return null;
  return (await hashIp(source + '|' + sourceId, salt, SIGNAL_EVENT_NS)).slice(0, 32);
}

// An excerpt is visible as an excerpt. Silent shortening would misrepresent the
// source item, so a long title is cut on a code-point boundary and marked.
function fitSignalText(value, max) {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  return chars.slice(0, max - 1).join('') + '…';
}

/* The whole of the shared ingestion interface: validate one automatic event and
 * bind it to its derived id. It writes nothing — the caller puts the returned
 * statement in the same batch as its own source write, which is what makes
 * "published but unannounced" and "announced but unpublished" both impossible. */
async function autoSignalOf(env, event) {
  if (!event || SIGNAL_AUTO_SOURCES[event.source] !== 1) return { error: 'source_unknown' };
  if (typeof event.sourceId !== 'string' || !event.sourceId) return { error: 'source_id_required' };
  if (SIGNAL_CATEGORIES[event.category] !== 1) return { error: 'category_unknown' };
  const title = signalText(event.title, 'title', 1, SIGNAL_LIMITS.title);
  if (title.error) return { error: title.error };
  const body = signalText(event.body, 'body', 3, SIGNAL_LIMITS.body);
  if (body.error) return { error: body.error };
  const actor = signalActor(SIGNAL_AUTO_PREFIX + event.source);
  if (actor.error) return { error: actor.error };
  const id = await signalEventId(env, event.source, event.sourceId);
  if (!id) return { error: 'salt_unavailable' };
  return { id: id, title: title.value, body: body.value, category: event.category, actor: actor.value };
}

// The composition is deliberately narrow: what the item is and who made it. No
// audio URL, no artwork, no position, no administrative field — a public Signal
// must not carry anything that lets a reader reach inside the playlist. A track
// title and artist are each capped at 160 units, so this never overflows a body.
function autoTrackAnnouncement(data) {
  const named = '“' + data.title + '”';
  return data.artist
    ? 'New in the Golden Folder: ' + named + ' by ' + data.artist + '.'
    : 'New in the Golden Folder: ' + named + '.';
}

// Mirrors the column order of SIGNAL_COLUMNS, and the value order
// adminSignalsCreate uses, so an automatic row is indistinguishable in shape
// from a hand-published one apart from its id and its attribution.
function autoSignalStatement(env, event, now) {
  const values = [
    event.id, event.title, event.body, event.category, 'ambient', 'active', 1,
    now, now, now, null, now + SIGNAL_AUTO_TTL_SEC, null, event.actor, '{}'
  ];
  return env.DB.prepare(
    'INSERT INTO signal_messages (' + SIGNAL_INSERT_COLUMNS + ') SELECT ' +
    values.map(() => '?').join(',') +
    ' WHERE (SELECT COUNT(*) FROM signal_messages WHERE ' + SIGNAL_CAPACITY_WHERE + ') < ' +
    SIGNAL_MAX_ACTIVE +
    ' ON CONFLICT(id) DO NOTHING'
  ).bind(...values, now);
}

/* The pair that publishes a Golden Folder track, in the order that makes the
 * invariant structural rather than asserted: the event is written first, and the
 * Track row is inserted only if a Signal that is actually being delivered now
 * carries this event. Inside one batch that row is either the one the previous
 * statement just wrote or, for a deterministic source id, one that already
 * existed and is still eligible.
 *
 * So the two statements agree by construction: if the ceiling blocked the event,
 * no eligible row exists, this statement writes nothing, and the transaction
 * commits neither half of the pair. That replaces the post-transaction probe and
 * compensating DELETE, which needed two more round trips and could themselves
 * fail after the Track was already committed — the one way a published track
 * could be left without its announcement. Nothing here reads after the batch and
 * nothing here undoes anything after the batch. */
function autoTrackPublicationStatements(env, event, committed) {
  const now = committed.created_at;
  const values = [
    committed.id, committed.title, committed.artist, committed.audio_url, committed.artwork_url,
    committed.duration, committed.tags, committed.position, committed.created_at, committed.updated_at
  ];
  const track = env.DB.prepare(
    'INSERT INTO tracks (id, title, artist, audio_url, artwork_url, duration, tags, position, created_at, updated_at) ' +
    'SELECT ' + values.map(() => '?').join(',') + ' ' +
    'WHERE EXISTS (SELECT 1 FROM signal_messages WHERE id = ? AND created_by = ? AND ' +
    SIGNAL_ELIGIBLE_WHERE + ')'
  ).bind(...values, event.id, event.actor, now, now);
  return [autoSignalStatement(env, event, now), track];
}

/* Withdrawal walks the same derivation the event was created from, then names
 * the automatic author in the WHERE clause. A source can therefore only ever
 * reach the row its own identity produced — never a manual message that happens
 * to carry similar text. Revoking is terminal, which is what withdrawal means:
 * the upstream item is gone and cannot be corrected by re-publishing it. */
async function autoSignalWithdraw(env, source, sourceId, now) {
  const id = await signalEventId(env, source, sourceId);
  if (!id) return null;
  return env.DB.prepare(
    "UPDATE signal_messages SET status = 'revoked', updated_at = ?, state_version = state_version + 1 " +
    "WHERE id = ? AND created_by = ? AND status IN ('draft', 'scheduled', 'active', 'hidden')"
  ).bind(now, id, SIGNAL_AUTO_PREFIX + source);
}

/* An un-migrated database has to read as "this feature is unavailable", not as a
 * crash: the visitor tables are the newest family, and a release that deploys the
 * Worker before the migration is applied must still serve the public feed. The
 * longer names come first so the alternation cannot settle for a prefix. */
function isMissingSignalsTable(error) {
  return /no such table:\s*(signal_visitor_credentials|signal_visitor_dismissals|signal_visitor_transfers|signal_visitor_library|signal_visitors|signal_messages|star_profiles|star_profile_versions|star_profile_assignments|signal_state)\b/i
    .test(String((error && error.message) || error || ''));
}

function signalNowSec() {
  return Math.floor(Date.now() / 1000);
}

function signalInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

/* Signal text is data, never structure, and the guarantee is kept where the
 * rendering happens rather than in the corpus: every consumer writes this text
 * with textContent, and tests/signals-public-static.test.mjs fails the build if
 * the public layer ever reaches for innerHTML or eval. So angle brackets are
 * allowed — refusing them used to reject legitimate titles such as "<3" or a
 * track named "<Adagio>", and a third-party feed cannot be held to that rule.
 * What is still refused is what no renderer can display faithfully: lone
 * surrogates, control and bidi overrides. Zero-widths go, text is stored NFC. */
function signalText(value, field, min, max) {
  if (typeof value !== 'string') return { error: field + '_must_be_string' };
  if (LONE_SURROGATE_REGEX.test(value)) return { error: 'invalid_unicode' };
  if (CONTROL_OR_BIDI_REGEX.test(value)) return { error: 'control_characters_prohibited' };
  const normalized = value.normalize('NFC').replace(STORAGE_ZERO_WIDTH_REGEX, '')
    .replace(/\s+/g, ' ').trim();
  const count = Array.from(normalized).length;
  if (count < min) return { error: field + '_too_short' };
  if (count > max) return { error: field + '_too_long' };
  return { value: normalized };
}

function signalName(value) {
  if (typeof value !== 'string') return { error: 'name_must_be_string' };
  const clean = value.normalize('NFC').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  if (Array.from(clean).length < 2) return { error: 'name_too_short' };
  if (Array.from(clean).length > SIGNAL_LIMITS.name) return { error: 'name_too_long' };
  return { value: clean };
}

// Attribution is a self-declared label, not an authenticated identity: the admin
// credential is one shared secret, so there is no per-actor identity to derive it
// from. Recorded for the audit trail only and never used for authorization.
function signalActor(value) {
  if (value === undefined || value === null || value === '') return { value: null };
  if (typeof value !== 'string') return { error: 'created_by_must_be_string' };
  const clean = value.normalize('NFC').replace(/[<>"']/g, '').replace(/\s+/g, ' ').trim()
    .slice(0, SIGNAL_LIMITS.actor);
  return { value: clean || null };
}

function parseSignalMetadata(raw) {
  let value;
  try {
    value = JSON.parse(raw || '{}');
  } catch (e) {
    return {};
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const key of Object.keys(SIGNAL_METADATA_KEYS)) {
    const v = value[key];
    if (typeof v === 'string' && v.length <= 40) out[key] = v;
  }
  return out;
}

function signalMetadataOf(input) {
  if (input === undefined || input === null) return { value: {} };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'metadata_must_be_object' };
  const keys = Object.keys(input);
  if (keys.length > 8) return { error: 'metadata_too_large' };
  const out = {};
  for (const key of keys) {
    if (SIGNAL_PRESENTATION_KEYS[key] === 1) return { error: 'presentation_belongs_in_a_profile' };
    if (SIGNAL_METADATA_KEYS[key] !== 1) return { error: 'metadata_key_not_allowed' };
    const v = input[key];
    if (typeof v !== 'string' || v.length > 40) return { error: 'metadata_value_invalid' };
    if (key === 'lang') {
      const lang = v.trim().toLowerCase();
      if (!/^[a-z]{2,3}(-[a-z0-9]{2,4})?$/.test(lang)) return { error: 'metadata_lang_invalid' };
      out.lang = lang;
    } else {
      out[key] = v.normalize('NFC');
    }
  }
  return { value: out };
}

// Key-ordered JSON so stored settings are byte-stable across versions and cheap to diff.
function signalSettingsJson(settings) {
  const parts = [];
  for (const key of SIGNAL_SETTINGS_KEYS) {
    if (settings[key] !== undefined) parts.push(JSON.stringify(key) + ':' + JSON.stringify(settings[key]));
  }
  return '{' + parts.join(',') + '}';
}

function normalizeSignalSettings(input) {
  let value = input;
  if (value === undefined || value === null) value = {};
  if (typeof value !== 'object' || Array.isArray(value)) return { error: 'settings_must_be_object' };
  const keys = Object.keys(value);
  if (keys.length > SIGNAL_SETTINGS_KEYS.length) return { error: 'settings_too_large' };
  const out = { schema: SIGNAL_SETTINGS_SCHEMA };
  for (const key of keys) {
    if (SIGNAL_SETTINGS_KEYS.indexOf(key) === -1) return { error: 'setting_not_allowed' };
    const enumList = SIGNAL_PROFILE_ENUMS[key];
    if (enumList) {
      const v = typeof value[key] === 'string' ? value[key].trim().toLowerCase() : '';
      if (enumList.indexOf(v) === -1) return { error: key + '_invalid' };
      out[key] = v;
      continue;
    }
    const range = SIGNAL_PROFILE_RANGES[key];
    const n = Number(value[key]);
    if (!Number.isFinite(n)) return { error: key + '_must_be_number' };
    out[key] = key === 'glowTransitionMs'
      ? Math.min(range[1], Math.max(range[0], Math.round(n)))
      : Math.min(range[1], Math.max(range[0], Math.round(n * 1000) / 1000));
  }
  return { value: out };
}

function parseSignalSettings(raw) {
  let value;
  try {
    value = JSON.parse(raw || '{}');
  } catch (e) {
    return { schema: SIGNAL_SETTINGS_SCHEMA };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { schema: SIGNAL_SETTINGS_SCHEMA };
  const valid = normalizeSignalSettings(value);
  return valid.error ? { schema: SIGNAL_SETTINGS_SCHEMA } : valid.value;
}

// Narrowest match wins at render time: message profile, then category, then
// importance, then global, then the renderer defaults.
function signalScopeParts(scope) {
  if (typeof scope !== 'string') return { error: 'scope_invalid' };
  const clean = scope.trim().toLowerCase();
  if (clean === 'global') return { value: 'global' };
  const cat = /^category:([a-z][a-z0-9_-]{0,31})$/.exec(clean);
  if (cat) return SIGNAL_CATEGORIES[cat[1]] === 1 ? { value: clean } : { error: 'category_unknown' };
  const imp = /^importance:([a-z][a-z0-9_-]{0,31})$/.exec(clean);
  if (imp) return SIGNAL_IMPORTANCES[imp[1]] === 1 ? { value: clean } : { error: 'importance_unknown' };
  return { error: 'scope_invalid' };
}

function signalPublicRow(row) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    category: row.category,
    importance: row.importance,
    // Iteration-2 renderer compatibility: type is the delivery model.
    type: row.importance,
    /* Did an integration put this row in the sky? The client needs the answer to
       decide whether opening it may dismiss anything, and it cannot infer it from
       this payload, which deliberately carries no created_by. */
    automatic: signalAutomaticAuthor(row.created_by),
    published_at: signalInt(row.published_at),
    expires_at: signalInt(row.expires_at),
    profile_id: row.profile_id || null,
    metadata: parseSignalMetadata(row.metadata)
  };
}

function signalAdminRow(row, now) {
  const out = signalPublicRow(row);
  out.status = row.status;
  out.state_version = Number(row.state_version) || 0;
  out.created_at = Number(row.created_at) || 0;
  out.updated_at = Number(row.updated_at) || 0;
  out.scheduled_at = signalInt(row.scheduled_at);
  out.created_by = row.created_by || null;
  out.expired = out.expires_at !== null && out.expires_at <= now;
  out.eligible = (row.status === 'active' ||
    (row.status === 'scheduled' && out.scheduled_at !== null && out.scheduled_at <= now)) && !out.expired;
  out.next_transition = (SIGNAL_TRANSITIONS[row.status] || []).filter(state => state !== 'expired');
  return out;
}

async function signalVersionOf(env) {
  const row = await env.DB.prepare('SELECT version FROM signal_state WHERE singleton_id = 1').first();
  return row ? Number(row.version) || 0 : 0;
}

// Only activated profile versions are ever described, so a saved-but-unactivated
// profile cannot reach a public client even by reference.
async function signalProfileConfig(env) {
  const profiles = {};
  const rows = await env.DB.prepare(
    'SELECT p.id, p.name, p.active_version, v.settings FROM star_profiles p ' +
    'JOIN star_profile_versions v ON v.profile_id = p.id AND v.version = p.active_version ' +
    'WHERE p.active_version > 0'
  ).all();
  for (const row of (rows && rows.results) || []) {
    profiles[row.id] = {
      id: row.id,
      name: row.name,
      version: Number(row.active_version) || 0,
      settings: parseSignalSettings(row.settings)
    };
  }
  const assignments = { global: null, byCategory: {}, byImportance: {} };
  const aRows = await env.DB.prepare('SELECT scope, profile_id FROM star_profile_assignments').all();
  for (const row of (aRows && aRows.results) || []) {
    if (!profiles[row.profile_id]) continue;
    if (row.scope === 'global') assignments.global = row.profile_id;
    else if (row.scope.indexOf('category:') === 0) assignments.byCategory[row.scope.slice(9)] = row.profile_id;
    else if (row.scope.indexOf('importance:') === 0) assignments.byImportance[row.scope.slice(11)] = row.profile_id;
  }
  return { profiles, assignments };
}

/* One page of the public feed. `identityId` is optional and only ever subtracts:
 * the eligibility predicate below stays the single global authority, and the extra
 * clause removes the rows this one visitor asked to stop seeing. Nothing is
 * written, no other visitor's result can change, and the sixty-slot capacity never
 * notices — a dismissed announcement still holds its global slot for its owner. */
async function signalEligibleMessages(env, now, limit, identityId) {
  const page = Math.min(SIGNAL_PUBLIC_MAX, Math.max(1, Number(limit) || SIGNAL_PUBLIC_MAX));
  const result = await env.DB.prepare(
    'SELECT ' + SIGNAL_COLUMNS + ' FROM signal_messages WHERE ' + SIGNAL_ELIGIBLE_WHERE +
    visitorDismissalClause(identityId) +
    ' ORDER BY COALESCE(published_at, created_at) DESC, id ASC LIMIT ' + page
  ).bind(now, now, ...(identityId ? [identityId] : [])).all();
  return ((result && result.results) || []).map(signalPublicRow);
}

// no-store is deliberate: eligibility depends on server time, so a cached body could
// keep serving a message that has just expired or been revoked.
function signalsJson(payload, status, cors) {
  const headers = {};
  const source = (cors && cors.headers) || {};
  for (const key of Object.keys(source)) headers[key] = source[key];
  headers['Cache-Control'] = 'no-store';
  return json(payload, status, headers);
}

/* ---------------------- visitor identity and dismissal ---------------------- */

/* Owner decision 2026-11-28, Option A: a portable anonymous visitor identity.
 * Dismissing an automatic announcement on one device must hide it on every device
 * carrying the same identity, for good, without an account and without touching
 * anybody else's sky. Nothing in this schema could carry that promise: every other
 * "who" here is an IP-derived HMAC bucket, which changes with the network and dies
 * with the browser profile.
 *
 * The model, and why each piece sits where it does:
 *   * The device holds a 32-byte random token. It is a bearer credential, so it is
 *     never logged, never stored, and never appears in a body except the one
 *     addressed to the device that has just asked for it — and that body is no-store.
 *   * Storage keys on HMAC-SHA-256(token) in its own hash domain. A dumped table is
 *     not a bag of spendable identities, and the token is not recoverable from it.
 *   * identity_id is the principal: server-issued, opaque, and shared by one
 *     person's devices. Several credentials can carry one identity, so moving an
 *     identity rebinds a credential without rewriting a single dismissal.
 *   * Nothing about identity is a function of the client address. The issuer bucket
 *     is an address-derived HMAC used only to cap how many identities one network
 *     may mint per hour; it appears in no lookup that decides visibility.
 *   * A QR carries a transfer ticket, never a credential: single-use, five-minute,
 *     stored only as a hash, and it moves one identity rather than accumulating
 *     rights. At most one ticket per identity can be redeemed at a time: issuing a
 *     replacement retires the previous one in the same transaction, and a refused
 *     issuance leaves it untouched.
 *   * Dismissals live beside the catalogue, never inside it: no signal_messages row
 *     is written, so the global change counter does not move and no capacity slot
 *     changes.
 * Without LETTER_SALT none of this can be keyed, so every route here answers 503 and
 * the client reads the plain unauthenticated feed — dismissal simply stops
 * persisting, which is exactly the behaviour from before this feature existed. */

const VISITOR_TOKEN_BYTES = 32;
const VISITOR_TOKEN_REGEX = /^[0-9a-f]{64}$/;
const VISITOR_CODE_REGEX = /^[0-9a-f]{32}$/;
const VISITOR_ID_REGEX = /^[0-9a-f]{32}$/;
// Its own scheme, not the admin's: one credential type can never stand in for the
// other, so an operator token cannot dismiss as a visitor and a visitor token cannot
// reach a management route.
const VISITOR_HEADER_REGEX = /^Visitor\s+([0-9a-f]{64})\s*$/i;
const VISITOR_HASH_SCOPE = 'visitor';
const VISITOR_CODE_SCOPE = 'visitor-code';
const VISITOR_ISSUER_SCOPE = 'visitor-issuer';
/* Abuse budgets, all of them generous against real use: a visitor mints one
 * identity, exports a ticket when they deliberately change device, and dismisses at
 * most a handful of announcements a day. */
const VISITOR_ISSUE_WINDOW_SEC = 3600;
const VISITOR_ISSUE_MAX_PER_WINDOW = 20;
const VISITOR_TRANSFER_TTL_SEC = 300;
const VISITOR_TRANSFER_MAX_PER_WINDOW = 6;
const VISITOR_DISMISS_MAX = 200;
const VISITOR_DISMISSED_PAGE_MAX = 200;
/* Retention. An automatic announcement is eligible for 24 hours after publication,
 * so a dismissal older than that can no longer change what anyone is served; 90 days
 * keeps the promise with three months of margin. A credential ages out only after
 * 180 days with no write from that device — which is why last_seen_at moves on POSTs
 * and never on a read. */
const VISITOR_DISMISSAL_RETENTION_SEC = 90 * DAY_SEC;
const VISITOR_CREDENTIAL_IDLE_SEC = 180 * DAY_SEC;
const VISITOR_TRANSFER_RETIRE_SEC = DAY_SEC;

/* ---- The podcast library that rides a transfer ticket ---------------------
   Audio never travels. What is stored is what a device needs to rebuild its own
   shelf: feed URLs, display metadata, ordering, queue and playback position. The
   destination streams each episode from its publisher, exactly as the source
   does. Field names and limits mirror podcast-store.js so the two ends agree
   without a translation layer.

   Every reference must be an absolute http(s) URL with no credentials in it. A
   data: document is how an audio file or an artwork blob smuggles itself into a
   JSON payload, so it is refused rather than resized, and a relative URL would
   resolve against the Worker instead of the publisher. */
const VISITOR_LIBRARY_MAX_BYTES = 65536;                 // triple the client's own ceiling
// Reading the request before normalizing it has to allow for the JSON the client
// wraps around the payload and for the whitespace a browser does not remove.
const VISITOR_LIBRARY_BODY_MAX_BYTES = 2 * VISITOR_LIBRARY_MAX_BYTES;
const VISITOR_LIBRARY_SHOWS_MAX = 200;
const VISITOR_LIBRARY_EPISODES_PER_SHOW_MAX = 100;       // podcast-store.js EPISODE_CAP
const VISITOR_LIBRARY_EPISODES_MAX = 500;
const VISITOR_LIBRARY_PROGRESS_MAX = 500;                // podcast-store.js PROGRESS_CAP
const VISITOR_LIBRARY_SAVED_MAX = 100;
const VISITOR_LIBRARY_QUEUE_MAX = 100;
// Until a device actually receives the payload it lives exactly as long as the
// ticket that carried it. Delivery re-arms this shorter window instead of
// extending anything, so a restore that failed mid-way can be retried without the
// snapshot ever outliving the transfer it belongs to. Confirmation deletes it.
const VISITOR_LIBRARY_GRACE_SEC = 30 * 60;

/* Field names and limits are podcast-store.js's own — sanitizeShow,
 * sanitizeEpisode, sanitizeSnapshot, parseState — because the payload is the
 * document a device already exports for itself (exportPayload()), stored as given
 * and handed back to be read by the same local code that wrote it. Nothing is
 * renamed in transit, so neither end needs a translation layer, and a destination
 * re-runs its own guards over every field it is handed.
 *
 * Ids live in the keys, not the values, exactly as they do on disk: a show id is
 * "feed-" plus FNV-1a of the normalized feed URL, an episode id is "ep-" plus
 * FNV-1a of the feed URL and guid. Both are pure functions of portable data, so
 * they mean the same thing on every device. The strict patterns are what stop a
 * payload naming a key that a destination would then set as a property on an
 * object — a show called __proto__ is not an id. */
const LIB_TEXT = 0, LIB_URL = 1, LIB_INT = 2, LIB_BOOL = 3, LIB_SHOW_ID = 4, LIB_EPISODE_ID = 5;
const VISITOR_SHOW_ID_REGEX = /^feed-[0-9a-f]{8}$/;
const VISITOR_EPISODE_ID_REGEX = /^ep-[0-9a-f]{8}$/;
// U+200B..U+200F covers zero-width joiners, marks and the left/right overrides a
// title can hide a direction change behind; U+2061..U+2064 are the invisible
// math operators. Letters uses its own narrower set; a shelf carries strings whose
// only job is to be read back on another screen, so nothing invisible survives.
const LIB_INVISIBLE_REGEX = /[\u200B-\u200F\u2060-\u2064\uFEFF]/g;
const LIB_TIMESTAMP_MAX = 4102444800000; // 2100-01-01, in milliseconds
const LIB_SHOW = {
  title: [LIB_TEXT, 200], titleFa: [LIB_TEXT, 200], publisher: [LIB_TEXT, 120],
  feedUrl: [LIB_URL], resolvedFeedUrl: [LIB_URL], siteUrl: [LIB_URL],
  artUrl: [LIB_URL], initials: [LIB_TEXT, 4], etag: [LIB_TEXT, 200],
  lastModified: [LIB_TEXT, 100], addedAt: [LIB_INT], lastFetchedAt: [LIB_INT],
  siteUrlCheckedAt: [LIB_INT]
};
const LIB_EPISODE = {
  id: [LIB_EPISODE_ID], guid: [LIB_TEXT, 500], title: [LIB_TEXT, 300], titleFa: [LIB_TEXT, 300],
  publishedAt: [LIB_TEXT, 40], description: [LIB_TEXT, 600], audioUrl: [LIB_URL],
  audioType: [LIB_TEXT, 100], artUrl: [LIB_URL], chaptersUrl: [LIB_URL],
  durationSec: [LIB_INT], seasonNum: [LIB_INT], episodeNum: [LIB_INT]
};
const LIB_SNAPSHOT = {
  id: [LIB_EPISODE_ID], showId: [LIB_SHOW_ID], showTitle: [LIB_TEXT, 200], title: [LIB_TEXT, 300],
  showFeedUrl: [LIB_URL], audioUrl: [LIB_URL], audioType: [LIB_TEXT, 100],
  durationSec: [LIB_INT], publishedAt: [LIB_TEXT, 40], artUrl: [LIB_URL],
  description: [LIB_TEXT, 600], savedAt: [LIB_INT], guid: [LIB_TEXT, 500]
};
const LIB_PROGRESS = {
  episodeId: [LIB_EPISODE_ID], positionSec: [LIB_INT], completed: [LIB_BOOL], updatedAt: [LIB_INT]
};

function libraryText(value, max) {
  if (typeof value !== 'string') return null;
  const clean = value.normalize('NFC').replace(CONTROL_OR_BIDI_REGEX, '')
    .replace(LIB_INVISIBLE_REGEX, '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, max) : null;
}

/* The store keeps wall-clock milliseconds (Date.now()), so the ceiling has to be
 * expressed in them: an epoch-second limit would quietly discard every timestamp a
 * shelf carries, and a destination would lose the ordering it restores by. */
function libraryInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return n <= LIB_TIMESTAMP_MAX ? Math.floor(n) : null; // 2100-01-01: no absurd timestamps
}

// A reference, or nothing. The hostname test rejects "https://", the credentials
// test rejects a token hidden as userinfo, and the scheme test rejects data:,
// blob: and javascript: before any of them reaches a destination device.
function libraryUrl(value) {
  if (typeof value !== 'string') return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch (e) {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!url.hostname || url.username || url.password) return null;
  return url.href.length <= 2048 ? url.href : null;
}

function libraryId(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

// One record against one shape. Unknown keys are dropped, an unusable value is
// dropped with them, and a record missing what it is named for is dropped whole —
// an episode with no id has no progress to carry, and a show with no feed URL is a
// title nobody can re-fetch.
function libraryRecord(source, shape, require) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const out = {};
  for (const field of Object.keys(shape)) {
    const raw = source[field];
    if (raw === undefined || raw === null || raw === '') continue;
    const rule = shape[field];
    let value = null;
    if (rule[0] === LIB_TEXT) value = libraryText(raw, rule[1]);
    else if (rule[0] === LIB_URL) value = libraryUrl(raw);
    else if (rule[0] === LIB_INT) value = libraryInt(raw);
    else if (rule[0] === LIB_BOOL) value = raw === true ? true : (raw === false ? false : null);
    else if (rule[0] === LIB_SHOW_ID) value = libraryId(raw, VISITOR_SHOW_ID_REGEX);
    else if (rule[0] === LIB_EPISODE_ID) value = libraryId(raw, VISITOR_EPISODE_ID_REGEX);
    if (value === null || value === false) continue;
    out[field] = value;
  }
  if (require) {
    for (const field of require) if (out[field] === undefined) return null;
  }
  return Object.keys(out).length ? out : null;
}

function libraryObjectMap(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// shows: { showId: record }. The key is checked the same way a field is, because a
// destination will use it as a property name, and "__proto__" is not a show id.
function libraryShows(map) {
  const out = {};
  if (!map) return out;
  for (const key of Object.keys(map)) {
    if (Object.keys(out).length >= VISITOR_LIBRARY_SHOWS_MAX) break;
    if (!VISITOR_SHOW_ID_REGEX.test(key)) continue;
    const rec = libraryRecord(map[key], LIB_SHOW, ['feedUrl']);
    if (rec) out[key] = rec;
  }
  return out;
}

// episodes: { showId: [record] }. A show that did not survive takes its cached
// episode list with it — an episode of a show nobody subscribes to is not a shelf,
// it is somebody else's leftover.
function libraryEpisodes(map, showIds) {
  const out = {};
  if (!map) return out;
  let total = 0;
  for (const key of Object.keys(map)) {
    if (!VISITOR_SHOW_ID_REGEX.test(key) || showIds.indexOf(key) < 0) continue;
    if (total >= VISITOR_LIBRARY_EPISODES_MAX) break;
    const kept = [];
    const seen = new Set();
    const list = Array.isArray(map[key]) ? map[key] : [];
    for (const raw of list) {
      if (kept.length >= VISITOR_LIBRARY_EPISODES_PER_SHOW_MAX) break;
      if (total >= VISITOR_LIBRARY_EPISODES_MAX) break;
      const rec = libraryRecord(raw, LIB_EPISODE, ['id']);
      if (!rec || seen.has(rec.id)) continue;
      seen.add(rec.id);
      kept.push(rec);
      total += 1;
    }
    if (kept.length) out[key] = kept;
  }
  return out;
}

// opened: { showId: epoch }, the store's own "last opened here" marker.
function libraryOpened(map, showIds) {
  const out = {};
  if (!map) return out;
  for (const key of Object.keys(map)) {
    if (!VISITOR_SHOW_ID_REGEX.test(key) || showIds.indexOf(key) < 0) continue;
    const when = libraryInt(map[key]);
    if (when !== null) out[key] = when;
  }
  return out;
}

// subscriptions and queue are ordered lists of ids, and their order is the point:
// it is the owner's arrangement, so it is preserved rather than sorted.
function libraryIdList(list, pattern, limit, known) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (out.length >= limit) break;
    const id = libraryId(raw, pattern);
    if (!id || seen.has(id)) continue;
    if (known && !known.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// progress: { episodeId: record }. Exactly as parseState demands, a record whose
// own episodeId disagrees with the key it is filed under is discarded rather than
// silently renamed, so no entry can end up describing a different episode. An
// episode that fell out of the cached list keeps its place here: losing where
// somebody stopped listening is worse than one id a destination cannot resolve.
function libraryProgress(map) {
  const out = {};
  if (!map) return out;
  for (const key of Object.keys(map)) {
    if (Object.keys(out).length >= VISITOR_LIBRARY_PROGRESS_MAX) break;
    if (!VISITOR_EPISODE_ID_REGEX.test(key)) continue;
    const rec = libraryRecord(map[key], LIB_PROGRESS, ['episodeId']);
    if (!rec || rec.episodeId !== key) continue;
    out[key] = rec;
  }
  return out;
}

function librarySaved(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (out.length >= VISITOR_LIBRARY_SAVED_MAX) break;
    // audioUrl is part of what makes a snapshot a snapshot: the store refuses one
    // without it, so carrying it across would deliver nothing.
    const rec = libraryRecord(raw, LIB_SNAPSHOT, ['id', 'audioUrl']);
    if (!rec || seen.has(rec.id)) continue;
    seen.add(rec.id);
    out.push(rec);
  }
  return out;
}

function libraryPrefs(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const rate = Number(input.rate);
  if (Number.isFinite(rate) && rate >= 0.5 && rate <= 2) out.rate = Math.round(rate * 100) / 100;
  const volume = Number(input.volume);
  if (Number.isFinite(volume) && volume >= 0 && volume <= 1) {
    out.volume = Math.round(volume * 100) / 100;
  }
  return out;
}

function libraryBytes(payload) {
  return new TextEncoder().encode(JSON.stringify(payload)).length;
}

/* Whether this database has the library table yet. The answer is cached per
 * isolate because it is asked on every visitor request and only ever changes when
 * the owner applies a migration; a false answer is re-checked on a delay so a warm
 * isolate picks the table up without waiting to be recycled.
 *
 * This exists so the Worker and the schema can be released in either order. A
 * missing table degrades the feature to what it was yesterday — an identity
 * transfer with no shelf attached — and never turns into a failed transfer. */
let visitorLibraryTable = { ready: false, probedAt: 0 };
async function visitorLibraryAvailable(env) {
  const now = signalNowSec();
  if (visitorLibraryTable.ready) return true;
  if (visitorLibraryTable.probedAt && now - visitorLibraryTable.probedAt < 600) return false;
  visitorLibraryTable.probedAt = now;
  try {
    const row = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'signal_visitor_library' LIMIT 1"
    ).first();
    visitorLibraryTable.ready = !!(row && row.name);
  } catch (e) {
    visitorLibraryTable.ready = false;
  }
  return visitorLibraryTable.ready;
}

// Exposed for the offline harness: a test must be able to prove the gate is a
// real probe and not a constant, including on a database without the table.
function visitorLibraryProbeState() {
  return { ready: visitorLibraryTable.ready, probedAt: visitorLibraryTable.probedAt };
}

function visitorLibraryResetProbe() {
  visitorLibraryTable = { ready: false, probedAt: 0 };
}

/* A library is a preference, not a corpus. The caps above are generous for a real
 * shelf; this ladder exists because a payload that outgrows the ticket must still
 * deliver the subscriptions it was built for, so the sections a destination can
 * rebuild from the publisher go first and the show list is only cut at the very
 * end. An empty library is not an error: it has to look exactly like a transfer
 * from before shelves travelled. */
function normalizeVisitorLibrary(input) {
  if (input === undefined || input === null) return { value: null };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'library_invalid' };
  if (input.schemaVersion !== 1) return { error: 'library_version_unsupported' };

  const shows = libraryShows(libraryObjectMap(input.shows));
  const showIds = Object.keys(shows);
  const episodes = libraryEpisodes(libraryObjectMap(input.episodes), showIds);
  const episodeIds = new Set();
  for (const key of Object.keys(episodes)) {
    for (const rec of episodes[key]) episodeIds.add(rec.id);
  }
  const opened = libraryOpened(libraryObjectMap(input.opened), showIds);
  const prefs = libraryPrefs(input.preferences);
  const base = {
    schemaVersion: 1,
    subscriptions: libraryIdList(input.subscriptions, VISITOR_SHOW_ID_REGEX,
      VISITOR_LIBRARY_SHOWS_MAX, new Set(showIds)),
    shows: shows,
    episodes: episodes,
    opened: opened,
    queue: libraryIdList(input.queue, VISITOR_EPISODE_ID_REGEX, VISITOR_LIBRARY_QUEUE_MAX, episodeIds),
    progress: libraryProgress(libraryObjectMap(input.progress)),
    saved: librarySaved(input.saved),
    preferences: prefs
  };
  if (!showIds.length && !base.subscriptions.length && !Object.keys(episodes).length &&
      !Object.keys(opened).length && !base.queue.length && !Object.keys(base.progress).length &&
      !base.saved.length && !Object.keys(prefs).length) {
    return { value: null, empty: true };
  }
  for (const candidate of visitorLibraryLadder(base, episodeIds)) {
    if (libraryBytes(candidate) <= VISITOR_LIBRARY_MAX_BYTES) return { value: candidate };
  }
  return { error: 'library_too_large' };
}

function visitorLibraryLadder(base, episodeIds) {
  const out = [base, trimVisitorLibrary(base, 1, 0, episodeIds), trimVisitorLibrary(base, 2, 0, episodeIds)];
  let keep = Math.ceil(Object.keys(base.shows).length / 2);
  while (keep >= 1 && out.length < 12) {
    out.push(trimVisitorLibrary(base, 3, keep, episodeIds));
    if (keep === 1) break;
    keep = Math.ceil(keep / 2);
  }
  return out;
}

function stripDescription(rec) {
  const copy = Object.assign({}, rec);
  delete copy.description;
  return copy;
}

// level 1 = as given but without episode synopses; level 2 = also no cached
// episode list, since a destination fetches each feed on its own; level 3 = also
// no saved episodes, queue or playback position, and only the first `keep` shows.
// Everything a destination would have to re-derive from a publisher is given up
// before anything it cannot.
function trimVisitorLibrary(payload, level, keep, episodeIds) {
  const all = Object.keys(payload.shows);
  const showIds = level >= 3 ? all.slice(0, Math.max(1, keep || 1)) : all;
  const keeps = new Set(showIds);
  const shows = {};
  for (const id of showIds) shows[id] = payload.shows[id];

  const episodes = {};
  if (level < 2) {
    for (const id of showIds) {
      const list = payload.episodes[id];
      if (!Array.isArray(list) || !list.length) continue;
      episodes[id] = level === 1 ? list.map(stripDescription) : list.slice();
    }
  }
  const opened = {};
  for (const id of showIds) if (payload.opened[id] !== undefined) opened[id] = payload.opened[id];
  const saved = level >= 3 ? [] : (level === 1 ? payload.saved.map(stripDescription) : payload.saved.slice());
  const relevant = level >= 3 ? null : episodeIds;
  const progress = {};
  if (relevant) {
    for (const id of Object.keys(payload.progress)) {
      if (!relevant.has(id)) continue;
      progress[id] = payload.progress[id];
    }
  }
  return {
    schemaVersion: 1,
    subscriptions: payload.subscriptions.filter(function (id) { return keeps.has(id); }),
    shows: shows,
    episodes: episodes,
    opened: opened,
    queue: level >= 3 ? [] : payload.queue.filter(function (id) { return relevant.has(id); }),
    progress: progress,
    saved: saved,
    preferences: payload.preferences
  };
}

// A bearer credential deserves more entropy than an identifier: randomId()'s 16
// bytes name a row, they do not authorise one.
function randomVisitorToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(VISITOR_TOKEN_BYTES));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

/* Exported for the offline harness only, on the precedent above: a Worker's module
 * exports are not reachable over the network, and the tests have to be able to prove
 * that the stored key is the hash of the token a client was handed rather than the
 * token itself. */
export { randomVisitorToken, visitorTokenHash, visitorCodeHash, normalizeVisitorLibrary,
  visitorLibraryResetProbe, visitorLibraryProbeState };

function visitorTokenHash(token, salt) {
  return hashIp(token, salt, VISITOR_HASH_SCOPE);
}

function visitorCodeHash(code, salt) {
  return hashIp(code, salt, VISITOR_CODE_SCOPE);
}

function visitorTokenFromRequest(request) {
  const match = VISITOR_HEADER_REGEX.exec(String(request.headers.get('Authorization') || ''));
  return match && VISITOR_TOKEN_REGEX.test(match[1]) ? match[1].toLowerCase() : null;
}

// The whole of the per-visitor lens, and the only place it is spelled. It subtracts
// rows; it never adds one, and it is absent entirely for an anonymous read.
function visitorDismissalClause(identityId) {
  return identityId
    ? ' AND id NOT IN (SELECT signal_id FROM signal_visitor_dismissals WHERE identity_id = ?)'
    : '';
}

/* Resolves a presented credential to the identity it carries, or to nothing.
 * Strictly read-only: a public GET must not become a write, so activity is recorded
 * by the POST handlers instead. An unparseable or unknown token is not an error but
 * an anonymous request — a device whose credential has aged out gets a fresh
 * identity on its next issue rather than a failure it can do nothing about. */
async function resolveVisitor(request, env) {
  const token = visitorTokenFromRequest(request);
  if (!token) return null;
  const salt = resolveSalt(env);
  if (!salt) return null;
  const credentialHash = await visitorTokenHash(token, salt);
  let row;
  try {
    row = await env.DB.prepare(
      'SELECT identity_id, last_seen_at FROM signal_visitor_credentials WHERE credential_hash = ?'
    ).bind(credentialHash).first();
  } catch (e) {
    // A database where the visitor tables have not been created yet reads as
    // anonymous, so the ordinary public feed still works for the very same request
    // made without a header.
    if (isMissingSignalsTable(e)) return null;
    throw e;
  }
  if (!row || typeof row.identity_id !== 'string' || !VISITOR_ID_REGEX.test(row.identity_id)) return null;
  return {
    identityId: row.identity_id,
    credentialHash: credentialHash,
    lastSeenAt: Number(row.last_seen_at) || 0
  };
}

async function visitorRequire(request, env, cors, now) {
  if (!resolveSalt(env)) return { response: signalsJson({ ok: false, error: 'identity_unavailable' }, 503, cors) };
  const visitor = await resolveVisitor(request, env);
  if (!visitor) return { response: signalsJson({ ok: false, error: 'visitor_required' }, 401, cors) };
  return { visitor: visitor };
}

// Once a minute is enough to tell an active device from an abandoned one, and a busy
// visitor should not rewrite the same second on every action.
function visitorTouchStatement(env, visitor, now) {
  if (visitor.lastSeenAt >= now - 60) return null;
  return env.DB.prepare('UPDATE signal_visitor_credentials SET last_seen_at = ? WHERE credential_hash = ? AND last_seen_at < ?')
    .bind(now, visitor.credentialHash, now - 60);
}

/* Bounded storage, swept on the write paths rather than by a job: every statement
 * removes only rows that can no longer matter, each anchored on an indexed column.
 * The order is the point — credentials age out first, then the bookkeeping of any
 * identity left without one, then the identity itself, so no child row is ever
 * stranded pointing at a deleted parent.
 * A live unspent ticket is the one thing a sweep must never take: it is the only way
 * back to an identity whose devices all went idle, so the identity, its dismissal
 * history and the ticket are kept together until the ticket itself ages out. */
async function visitorRetentionStatements(env, now) {
  const orphan = 'SELECT v.identity_id FROM signal_visitors v WHERE NOT EXISTS ' +
    '(SELECT 1 FROM signal_visitor_credentials c WHERE c.identity_id = v.identity_id)';
  // Identities a still-scannable ticket could bring back to life.
  const reclaimable = 'SELECT identity_id FROM signal_visitor_transfers ' +
    'WHERE used_at IS NULL AND expires_at > ?';
  const statements = [
    env.DB.prepare('DELETE FROM signal_visitor_transfers WHERE expires_at < ?').bind(now - VISITOR_TRANSFER_RETIRE_SEC),
    env.DB.prepare('DELETE FROM signal_visitor_dismissals WHERE dismissed_at < ?').bind(now - VISITOR_DISMISSAL_RETENTION_SEC),
    env.DB.prepare('DELETE FROM signal_visitor_credentials WHERE last_seen_at < ?').bind(now - VISITOR_CREDENTIAL_IDLE_SEC),
    // Spent tickets are history, not a route back: once a device has claimed one it
    // may go, even while its identity is momentarily credential-less.
    env.DB.prepare('DELETE FROM signal_visitor_transfers WHERE used_at IS NOT NULL AND identity_id IN (' + orphan + ')'),
    env.DB.prepare('DELETE FROM signal_visitor_dismissals WHERE identity_id IN (' + orphan +
      ') AND identity_id NOT IN (' + reclaimable + ')').bind(now),
    env.DB.prepare('DELETE FROM signal_visitors WHERE created_at < ? AND NOT EXISTS ' +
      '(SELECT 1 FROM signal_visitor_credentials c WHERE c.identity_id = signal_visitors.identity_id) AND ' +
      'identity_id NOT IN (' + reclaimable + ')')
      .bind(now - VISITOR_CREDENTIAL_IDLE_SEC, now)
  ];
  /* Nobody else ever deletes a library snapshot, so this is the only thing that
   * bounds the table: a transfer that was abandoned mid-way leaves a row, and the
   * next visitor request of any kind sweeps it once its own expiry has passed. */
  if (await visitorLibraryAvailable(env)) {
    statements.push(env.DB.prepare('DELETE FROM signal_visitor_library WHERE expires_at < ?').bind(now));
  }
  return statements;
}

async function visitorDismissalState(env, identityId) {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS dismissed_count, MAX(dismissed_at) AS latest ' +
    'FROM signal_visitor_dismissals WHERE identity_id = ?'
  ).bind(identityId).first();
  /* Neither number alone is monotonic, so a device compares the pair: an insert
   * moves the count, and even a second dismissal in the same second as the newest
   * one still moves it, while a retention sweep moves the count the other way. This
   * is the per-identity marker the global signal_state.version deliberately cannot
   * be — one visitor's click must never look like a change to the shared catalogue,
   * and a version that only counts catalogue changes cannot tell a second device
   * that the first one has just dismissed something. */
  return {
    dismissed_count: Number((row && row.dismissed_count) || 0),
    dismissal_version: Number((row && row.latest) || 0)
  };
}

/* ------------------------------- POST routes ------------------------------- */

async function visitorIssue(request, env, cors, now) {
  const salt = resolveSalt(env);
  if (!salt) return signalsJson({ ok: false, error: 'identity_unavailable' }, 503, cors);
  const existing = await resolveVisitor(request, env);
  if (existing) {
    // Presenting a credential that already resolves is a renew, not a mint: the same
    // dismissals come back and nothing new is created, so a client that calls this
    // on every load cannot inflate the identity table.
    const touch = visitorTouchStatement(env, existing, now);
    await env.DB.batch((await visitorRetentionStatements(env, now)).concat(touch ? [touch] : []));
    const state = await visitorDismissalState(env, existing.identityId);
    return signalsJson({
      ok: true, renewed: true, identity_id: existing.identityId,
      dismissed_count: state.dismissed_count, dismissal_version: state.dismissal_version,
      server_time: now
    }, 200, cors);
  }
  const token = randomVisitorToken();
  const credentialHash = await visitorTokenHash(token, salt);
  const issuerHash = await hashIp(clientIp(request), salt, VISITOR_ISSUER_SCOPE);
  const identityId = randomId();
  const retention = await visitorRetentionStatements(env, now);
  // The cap is inside the INSERT rather than in a check before it: two devices
  // behind one network arriving in the same second must not both pass a counted
  // test and mint past the limit together.
  const mintIdentity = env.DB.prepare(
    'INSERT INTO signal_visitors (identity_id, created_at, last_seen_at) SELECT ?, ?, ? ' +
    'WHERE (SELECT COUNT(*) FROM signal_visitor_credentials WHERE issuer_hash = ? AND created_at >= ?) < ?'
  ).bind(identityId, now, now, issuerHash, now - VISITOR_ISSUE_WINDOW_SEC, VISITOR_ISSUE_MAX_PER_WINDOW);
  const mintCredential = env.DB.prepare(
    'INSERT INTO signal_visitor_credentials (credential_hash, identity_id, issuer_hash, created_at, last_seen_at) ' +
    'SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM signal_visitors WHERE identity_id = ?)'
  ).bind(credentialHash, identityId, issuerHash, now, now, identityId);
  const out = await env.DB.batch(retention.concat([mintIdentity, mintCredential]));
  if (!changesOf(out[retention.length])) {
    return signalsJson({ ok: false, error: 'too_many_identities', retry_after: VISITOR_ISSUE_WINDOW_SEC }, 429, cors);
  }
  if (!changesOf(out[retention.length + 1])) {
    return signalsJson({ ok: false, error: 'identity_unavailable' }, 503, cors);
  }
  // The only place the token exists outside the device: a no-store body, addressed
  // to the caller that just asked, after its hash has already been written.
  return signalsJson({
    ok: true, renewed: false, identity_id: identityId, visitor_token: token,
    dismissed_count: 0, dismissal_version: 0, server_time: now
  }, 201, cors);
}

async function visitorExport(request, env, cors, now) {
  const guard = await visitorRequire(request, env, cors, now);
  if (guard.response) return guard.response;
  const visitor = guard.visitor;
  /* The body is optional on purpose. A client that knows nothing about podcasts
   * posts {} and gets exactly the ticket it always got, which is what lets the
   * Worker and the frontend ship in either order. */
  const library = await readVisitorLibraryBody(request);
  if (library.error) return signalsJson({ ok: false, error: library.error }, library.status, cors);
  const code = randomId();
  const codeHash = await visitorCodeHash(code, resolveSalt(env));
  const expiresAt = now + VISITOR_TRANSFER_TTL_SEC;
  const retention = await visitorRetentionStatements(env, now);
  // Only the hourly budget can refuse here. Live-ticket staleness is handled by
  // supersede, not refusal, so a second export is always an intentional replacement.
  const mint = env.DB.prepare(
    'INSERT INTO signal_visitor_transfers (code_hash, identity_id, created_at, expires_at) SELECT ?, ?, ?, ? ' +
    'WHERE (SELECT COUNT(*) FROM signal_visitor_transfers WHERE identity_id = ? AND created_at >= ?) < ?'
  ).bind(codeHash, visitor.identityId, now, expiresAt,
    visitor.identityId, now - VISITOR_ISSUE_WINDOW_SEC, VISITOR_TRANSFER_MAX_PER_WINDOW);
  // The supersede statement runs after the mint in the same batch, which D1 executes
  // as one transaction. It is gated on the new row existing, so a refused mint (no
  // change) leaves the previous live ticket redeemable, and a failed batch rolls
  // back whole. Rows are marked spent rather than deleted, keeping one uniform
  // invalid_transfer answer for superseded, expired and unknown codes.
  const revoke = env.DB.prepare(
    'UPDATE signal_visitor_transfers SET used_at = ? ' +
    'WHERE identity_id = ? AND used_at IS NULL AND expires_at > ? AND code_hash <> ? ' +
    'AND EXISTS (SELECT 1 FROM signal_visitor_transfers WHERE code_hash = ?)'
  ).bind(now, visitor.identityId, now, codeHash, codeHash);
  const out = await env.DB.batch(retention.concat([mint, revoke]));
  if (!changesOf(out[retention.length])) {
    return signalsJson({ ok: false, error: 'transfer_limit', retry_after: VISITOR_ISSUE_WINDOW_SEC }, 429, cors);
  }
  // The snapshot is attached only once the ticket provably exists, so a refused
  // mint never leaves a payload nobody can redeem.
  const podcast = await attachVisitorLibrary(env, visitor.identityId, library.value, now,
    expiresAt, library.reason);
  return signalsJson({
    ok: true, transfer_code: code, expires_at: expiresAt, server_time: now, podcast: podcast
  }, 201, cors);
}

/* The library as the exporting device sent it, or null for "no snapshot with this
 * request". A blank body and a body that merely carries {} mean the same thing:
 * an older client, whose transfer must go through untouched. */
async function readVisitorLibraryBody(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > VISITOR_LIBRARY_BODY_MAX_BYTES) return { error: 'payload_too_large', status: 413 };
  let raw;
  try {
    raw = await request.text();
  } catch (e) {
    return { error: 'invalid_json', status: 400 };
  }
  if (!raw || !raw.trim()) return { value: null, reason: 'not_sent' };
  if (new TextEncoder().encode(raw).length > VISITOR_LIBRARY_BODY_MAX_BYTES) {
    return { error: 'payload_too_large', status: 413 };
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch (e) {
    return { error: 'invalid_json', status: 400 };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { value: null, reason: 'not_sent' };
  if (body.podcast_library === undefined || body.podcast_library === null) {
    /* Three different answers hide in an absent payload, and only two of them are
       permission to clear. "This device has no shelf" and "this device is older than
       shelves" both retire the stored snapshot; "this device could not read its own
       shelf just now" says nothing about the shelf, so it must not destroy the one the
       owner filed a moment ago. */
    return { value: null, reason: body.library_state === 'unavailable' ? 'unavailable' : 'not_sent' };
  }
  const normalized = normalizeVisitorLibrary(body.podcast_library);
  if (normalized.error) return { error: normalized.error, status: 400 };
  return { value: normalized.value, reason: normalized.empty ? 'empty' : 'sent' };
}

/* One row per identity, describing the newest ticket. That single rule is what
 * makes a stale snapshot impossible: exporting again with no library clears what
 * a previous export attached, so a QR can never carry a shelf its owner stopped
 * subscribing to. Addressed by identity rather than by the code, because the code
 * is spent the moment the payload becomes readable. The one exception is a device
 * that reports its own shelf as unreadable: an absence of evidence is not evidence
 * of absence, and a slow script load must not cost somebody their snapshot. */
async function attachVisitorLibrary(env, identityId, payload, now, expiresAt, reason) {
  if (!await visitorLibraryAvailable(env)) return { attached: false, unsupported: true };
  if (!payload) {
    if (reason === 'unavailable') return { attached: false, reason: 'unavailable' };
    const cleared = await env.DB.prepare(
      'DELETE FROM signal_visitor_library WHERE identity_id = ?').bind(identityId).run();
    return { attached: false, reason: reason || 'not_sent', cleared: changesOf(cleared) > 0 };
  }
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > VISITOR_LIBRARY_MAX_BYTES) return { attached: false, reason: 'too_large' };
  const shows = Object.keys(payload.shows).length || payload.subscriptions.length;
  let episodes = 0;
  for (const key of Object.keys(payload.episodes)) episodes += payload.episodes[key].length;
  await env.DB.prepare(
    'INSERT INTO signal_visitor_library (identity_id, payload, bytes, shows, created_at, expires_at, delivered_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(identity_id) DO UPDATE SET payload = excluded.payload, ' +
    'bytes = excluded.bytes, shows = excluded.shows, created_at = excluded.created_at, ' +
    'expires_at = excluded.expires_at, delivered_at = NULL'
  ).bind(identityId, json, bytes, shows, now, expiresAt).run();
  return { attached: true, shows: shows, episodes: episodes, bytes: bytes };
}

/* Import spends a ticket and moves the identity it names onto the device making the
 * call — either the credential it already holds, or a freshly minted one when it has
 * none, which is the ordinary case for a new handset scanning the QR.
 * The spend runs in a transaction of its own and the binding only starts after it,
 * because every statement in a D1 batch executes whether the one before it changed
 * anything or not: a replay of a ticket somebody already spent would fail its own
 * spend, then happily satisfy "was this ticket spent?" and bind the forged device to
 * the victim's identity. Consuming first therefore has to decide the whole request.
 * The cost of that ordering is that a failure in the second transaction leaves a
 * spent ticket with no device attached; the code is single-use by design, so the
 * owner simply exports a fresh one. Nothing about that is a security loss, and no
 * amount of retrying can turn it into one. */
async function visitorImport(request, env, cors, now) {
  const salt = resolveSalt(env);
  if (!salt) return signalsJson({ ok: false, error: 'identity_unavailable' }, 503, cors);
  const parsed = await readJsonBody(request, MAX_BODY_BYTES);
  if (!parsed.ok) return signalsJson({ ok: false, error: parsed.error }, parsed.status, cors);
  const value = (parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) ? parsed.value : {};
  const code = typeof value.transfer_code === 'string' ? value.transfer_code.trim().toLowerCase() : '';
  if (!VISITOR_CODE_REGEX.test(code)) return signalsJson({ ok: false, error: 'invalid_transfer' }, 400, cors);
  const codeHash = await visitorCodeHash(code, salt);
  const presenter = await resolveVisitor(request, env);
  const issuerHash = await hashIp(clientIp(request), salt, VISITOR_ISSUER_SCOPE);
  const token = presenter ? null : randomVisitorToken();
  const credentialHash = presenter ? presenter.credentialHash : await visitorTokenHash(token, salt);
  const spendSql = 'UPDATE signal_visitor_transfers SET used_at = ? WHERE code_hash = ? ' +
    'AND used_at IS NULL AND expires_at > ?';
  // A brand-new credential is a mint, so it pays into the same hourly budget as
  // POST /signals/visitor; rebinding a device that already has one creates nothing
  // and is charged nothing.
  const spend = presenter
    ? env.DB.prepare(spendSql).bind(now, codeHash, now)
    : env.DB.prepare(spendSql + ' AND (SELECT COUNT(*) FROM signal_visitor_credentials WHERE issuer_hash = ? AND created_at >= ?) < ?')
        .bind(now, codeHash, now, issuerHash, now - VISITOR_ISSUE_WINDOW_SEC, VISITOR_ISSUE_MAX_PER_WINDOW);
  const probe = env.DB.prepare('SELECT COUNT(*) AS recent FROM signal_visitor_credentials WHERE issuer_hash = ? AND created_at >= ?')
    .bind(issuerHash, now - VISITOR_ISSUE_WINDOW_SEC);
  // The credential row cannot exist before the identity it names does, so the row is
  // written first and only then pointed at. The sweep below deliberately never deletes
  // an identity a live ticket still names, which makes this an insurance statement
  // rather than a routine one: it is what keeps the bind true in a database somebody
  // has cleaned up by hand.
  const rearm = env.DB.prepare(
    'INSERT OR IGNORE INTO signal_visitors (identity_id, created_at, last_seen_at) ' +
    'SELECT t.identity_id, ?, ? FROM signal_visitor_transfers t WHERE t.code_hash = ?'
  ).bind(now, now, codeHash);
  const carriedIdentity = '(SELECT identity_id FROM signal_visitor_transfers WHERE code_hash = ?)';
  const spent = '(SELECT used_at FROM signal_visitor_transfers WHERE code_hash = ?) IS NOT NULL';
  const bind = presenter
    ? env.DB.prepare('UPDATE signal_visitor_credentials SET identity_id = ' + carriedIdentity + ', last_seen_at = ? ' +
        'WHERE credential_hash = ? AND ' + spent)
        .bind(codeHash, now, presenter.credentialHash, codeHash)
    : env.DB.prepare('INSERT INTO signal_visitor_credentials (credential_hash, identity_id, issuer_hash, created_at, last_seen_at) ' +
        'SELECT ?, ' + carriedIdentity + ', ?, ?, ? WHERE ' + spent)
        .bind(credentialHash, codeHash, issuerHash, now, now, codeHash);
  const retention = await visitorRetentionStatements(env, now);
  // Transaction one consumes the ticket and nothing else. Whatever it changes, it
  // changes for this request alone: the UPDATE only matches while used_at is still
  // NULL, so two devices presenting the same code cannot both get past this point.
  const consumed = await env.DB.batch(retention.concat(presenter ? [spend] : [probe, spend]));
  if (!changesOf(consumed[consumed.length - 1])) {
    if (!presenter) {
      const probeRow = ((consumed[retention.length].results || [])[0]) || {};
      if (Number(probeRow.recent || 0) >= VISITOR_ISSUE_MAX_PER_WINDOW) {
        return signalsJson({ ok: false, error: 'too_many_identities', retry_after: VISITOR_ISSUE_WINDOW_SEC }, 429, cors);
      }
    }
    // One answer for unknown, already spent and expired. A ticket that has stopped
    // working must not report which of those it is, or export becomes a probe for
    // whether somebody else has scanned it yet.
    return signalsJson({ ok: false, error: 'invalid_transfer' }, 400, cors);
  }
  // Transaction two binds a device to the identity that ticket named. Splitting it
  // from the spend is what makes a replay impossible: in D1 every statement in a
  // batch runs whether the one before it changed anything or not, so a replayed code
  // would have failed its own spend and still satisfied "has this ticket been spent",
  // handing an unrelated device the victim's identity. The spent gate stays here for
  // the same reason in reverse — the pair is only ever correct together.
  try {
    await env.DB.batch(presenter ? [bind] : [rearm, bind]);
  } catch (e) {
    if (!isMissingSignalsTable(e)) throw e;
    return signalsJson({ ok: false, error: 'identity_unavailable' }, 503, cors);
  }
  // Read back rather than echo, and rather than trusting a change count: a device
  // that imports the ticket belonging to the identity it already carries writes the
  // same value it already had, and SQLite reports that as zero rows changed even
  // though the binding is exactly right. The absence of the credential afterwards is
  // the only failure this path can actually have.
  const carried = await env.DB.prepare(
    'SELECT identity_id FROM signal_visitor_credentials WHERE credential_hash = ?'
  ).bind(credentialHash).first();
  if (!carried || typeof carried.identity_id !== 'string' || !VISITOR_ID_REGEX.test(carried.identity_id)) {
    return signalsJson({ ok: false, error: 'identity_unavailable' }, 503, cors);
  }
  const state = await visitorDismissalState(env, carried.identity_id);
  /* The snapshot travels with the identity it belongs to, in the same response that
   * hands the device its new credential: no extra scan, no extra prompt, and no way
   * for a payload to be read by a device that did not just spend the ticket. */
  const podcastLibrary = await deliverVisitorLibrary(env, carried.identity_id, now);
  const body = {
    ok: true, identity_id: carried.identity_id, visitor_token: token,
    dismissed_count: state.dismissed_count, dismissal_version: state.dismissal_version,
    server_time: now
  };
  if (podcastLibrary) {
    body.podcast_library = podcastLibrary;
    body.podcast = { shows: Object.keys(podcastLibrary.shows || {}).length };
  }
  return signalsJson(body, 200, cors);
}

/* Read the pending snapshot for an identity and note that a device has now had it.
 * The first read re-arms the row's expiry to the retry window; a later read leaves
 * it alone, so a device that keeps failing to write cannot stretch how long its
 * metadata sits in the cloud. */
async function deliverVisitorLibrary(env, identityId, now) {
  if (!await visitorLibraryAvailable(env)) return null;
  const row = await env.DB.prepare(
    'SELECT payload, shows, delivered_at FROM signal_visitor_library WHERE identity_id = ? AND expires_at > ?'
  ).bind(identityId, now).first();
  if (!row || typeof row.payload !== 'string') return null;
  if (row.delivered_at === null || row.delivered_at === undefined) {
    /* The guard belongs in the statement, not in the test above it: two devices reading
       the same shelf in the same second both see a null, and a re-arm counted twice would
       stretch the lifetime this table is supposed to bound. With the predicate in the SQL
       the second one changes nothing, whichever order the two reads land in. */
    await env.DB.prepare('UPDATE signal_visitor_library SET delivered_at = ?, expires_at = ? ' +
      'WHERE identity_id = ? AND delivered_at IS NULL')
      .bind(now, now + VISITOR_LIBRARY_GRACE_SEC, identityId).run();
  }
  let parsed;
  try {
    parsed = JSON.parse(row.payload);
  } catch (e) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) return null;
  return parsed;
}

/* The retry channel for a destination that received the snapshot but could not
 * write it — storage full, a tab closed mid-import. It is addressed by the
 * caller's own credential and never by a transfer code, because the code has
 * already been spent by then. A confirmation deletes the row, which is the only
 * thing that satisfies "delete after successful restoration". */
async function visitorLibrary(request, env, cors, now) {
  const guard = await visitorRequire(request, env, cors, now);
  if (guard.response) return guard.response;
  const parsed = await readJsonBody(request, MAX_BODY_BYTES);
  if (!parsed.ok) return signalsJson({ ok: false, error: parsed.error }, parsed.status, cors);
  const value = (parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) ? parsed.value : {};
  const action = typeof value.action === 'string' ? value.action.trim().toLowerCase() : 'read';
  if (action !== 'read' && action !== 'ack') return signalsJson({ ok: false, error: 'invalid_action' }, 400, cors);
  const identityId = guard.visitor.identityId;
  if (!await visitorLibraryAvailable(env)) {
    return signalsJson({ ok: true, action: action, podcast_library: null, unsupported: true, server_time: now }, 200, cors);
  }
  if (action === 'ack') {
    const out = await env.DB.prepare(
      'DELETE FROM signal_visitor_library WHERE identity_id = ?').bind(identityId).run();
    return signalsJson({ ok: true, action: 'ack', cleared: changesOf(out) > 0, server_time: now }, 200, cors);
  }
  const library = await deliverVisitorLibrary(env, identityId, now);
  return signalsJson({ ok: true, action: 'read', podcast_library: library, server_time: now }, 200, cors);
}

async function visitorDismiss(request, env, cors, now) {
  const guard = await visitorRequire(request, env, cors, now);
  if (guard.response) return guard.response;
  const parsed = await readJsonBody(request, MAX_BODY_BYTES);
  if (!parsed.ok) return signalsJson({ ok: false, error: parsed.error }, parsed.status, cors);
  const value = (parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) ? parsed.value : {};
  const id = typeof value.id === 'string' ? value.id.trim().toLowerCase() : '';
  if (!SIGNAL_ID_REGEX.test(id)) return signalsJson({ ok: false, error: 'invalid_id' }, 400, cors);
  const identityId = guard.visitor.identityId;
  // The author list is derived from the approved sources, so a future integration
  // inherits the same rule and a hand-written admin message stays outside it without
  // anybody remembering to exclude it here.
  const authors = Object.keys(SIGNAL_AUTO_SOURCES).map(source => SIGNAL_AUTO_PREFIX + source);
  const retention = await visitorRetentionStatements(env, now);
  // Eligibility, not existence: the same predicate that decides what a visitor can be
  // served decides what they can dismiss. A withdrawn, retired, unpublished or
  // not-yet-due message is nothing anybody clicked, so it accumulates no record and
  // the storage one visitor can force stays bounded by what is actually on screen.
  const insert = env.DB.prepare(
    'INSERT INTO signal_visitor_dismissals (identity_id, signal_id, dismissed_at) SELECT ?, ?, ? ' +
    'WHERE (SELECT COUNT(*) FROM signal_visitor_dismissals WHERE identity_id = ?) < ? ' +
    'AND EXISTS (SELECT 1 FROM signal_messages WHERE id = ? AND created_by IN (' +
    authors.map(() => '?').join(', ') + ') AND ' + SIGNAL_ELIGIBLE_WHERE + ') ' +
    'ON CONFLICT(identity_id, signal_id) DO NOTHING'
  ).bind(identityId, id, now, identityId, VISITOR_DISMISS_MAX, id, ...authors, now, now);
  await env.DB.batch(retention.concat([insert]));
  // Deliberately uniform. Unknown id, revoked id, a manual message, a repeat click
  // and a visitor over budget all answer the same way, so this route cannot be used
  // to find out whether an id exists — the same reason the message GET is uniform —
  // and it says nothing at all about whether the target was automatic. Whether the
  // click was recorded is not this client's business: it hides the star locally and
  // the identity's own list is the long-term record.
  return signalsJson({ ok: true, server_time: now }, 202, cors);
}

/* -------------------------------- GET state -------------------------------- */

async function visitorStateResponse(env, cors, now, identityId) {
  const result = await env.DB.prepare(
    'SELECT signal_id FROM signal_visitor_dismissals WHERE identity_id = ? ' +
    'ORDER BY dismissed_at DESC, signal_id ASC LIMIT ' + VISITOR_DISMISSED_PAGE_MAX
  ).bind(identityId).all();
  const state = await visitorDismissalState(env, identityId);
  // Bounded by VISITOR_DISMISS_MAX, which is the per-identity dismissal cap, so this
  // page is the complete record rather than a window that could hide a dismissal and
  // resurrect a notification the visitor already closed.
  return signalsJson({
    ok: true, identity_id: identityId,
    dismissed_signal_ids: ((result && result.results) || []).map(row => row.signal_id),
    dismissed_count: state.dismissed_count, dismissal_version: state.dismissal_version,
    server_time: now
  }, 200, cors);
}

async function signalsPublic(request, url, env, cors) {
  if (!env || !env.DB) return signalsJson({ ok: false, error: 'signals_unavailable' }, 503, cors);
  const path = url.pathname;
  const now = signalNowSec();
  try {
    if (request.method === 'POST') {
      // Only these five exist, and none of them is reachable without either a
      // credential or a ticket: there is no unauthenticated dismissal write.
      if (path === '/signals/visitor') return await visitorIssue(request, env, cors, now);
      if (path === '/signals/visitor/export') return await visitorExport(request, env, cors, now);
      if (path === '/signals/visitor/import') return await visitorImport(request, env, cors, now);
      if (path === '/signals/visitor/dismiss') return await visitorDismiss(request, env, cors, now);
      if (path === '/signals/visitor/library') return await visitorLibrary(request, env, cors, now);
      /* Every other POST target is either a read-only resource or nothing. A
       * resource that exists answers 405 exactly as it did before any write route
       * existed here, which is the contract a client could already have been built
       * on; an unknown path stays 404 rather than pretending to be a resource that
       * merely dislikes the verb. PUT/DELETE/PATCH never reach this branch, so the
       * routes above remain the whole of the public write surface. */
      if (path === '/signals' || path === '/signals/version' || path === '/signals/messages' ||
          path.indexOf('/signals/messages/') === 0 || path === '/signals/profile' ||
          path === '/signals/state') {
        return signalsJson({ ok: false, error: 'method_not_allowed' }, 405, cors);
      }
      return signalsJson({ ok: false, error: 'not_found' }, 404, cors);
    }
    if (request.method !== 'GET') return signalsJson({ ok: false, error: 'method_not_allowed' }, 405, cors);
    /* One optional lens over an unchanged catalogue. A request whose credential
     * resolves sees its own dismissals subtracted and carries a per-identity marker
     * back; every other request gets exactly the response this endpoint gave before
     * identities existed, which is what keeps the API contract intact. */
    const visitor = await resolveVisitor(request, env);
    const identityId = visitor ? visitor.identityId : null;
    if (path === '/signals/version') {
      const body = { ok: true, version: await signalVersionOf(env) };
      if (identityId) body.visitor = await visitorDismissalState(env, identityId);
      return signalsJson(body, 200, cors);
    }
    if (path === '/signals/visitor') {
      if (!resolveSalt(env)) return signalsJson({ ok: false, error: 'identity_unavailable' }, 503, cors);
      if (!identityId) return signalsJson({ ok: false, error: 'visitor_required' }, 401, cors);
      return await visitorStateResponse(env, cors, now, identityId);
    }
    if (path === '/signals/messages') {
      return signalsJson({
        ok: true, version: await signalVersionOf(env),
        messages: await signalEligibleMessages(env, now, url.searchParams.get('limit'), identityId)
      }, 200, cors);
    }
    if (path.indexOf('/signals/messages/') === 0) {
      const id = decodeURIComponent(path.slice('/signals/messages/'.length));
      if (!SIGNAL_ID_REGEX.test(id)) return signalsJson({ ok: false, error: 'invalid_id' }, 400, cors);
      const row = await env.DB.prepare(
        'SELECT ' + SIGNAL_COLUMNS + ' FROM signal_messages WHERE id = ? AND ' + SIGNAL_ELIGIBLE_WHERE +
        visitorDismissalClause(identityId)
      ).bind(id, now, now, ...(identityId ? [identityId] : [])).first();
      // One code for "not visible to you": hidden, revoked, expired, unknown and now
      // dismissed-by-you must not be distinguishable, or the feed leaks admin state —
      // and a dismissal must never look like a revocation to anybody else.
      if (!row) return signalsJson({ ok: false, error: 'message_not_available' }, 404, cors);
      return signalsJson({ ok: true, version: await signalVersionOf(env), message: signalPublicRow(row) }, 200, cors);
    }
    if (path === '/signals/profile' || path === '/signals/state') {
      const config = await signalProfileConfig(env);
      const body = { ok: true, version: await signalVersionOf(env), server_time: now };
      Object.assign(body, config);
      if (identityId) body.visitor = await visitorDismissalState(env, identityId);
      if (path === '/signals/state') {
        body.messages = await signalEligibleMessages(env, now, url.searchParams.get('limit'), identityId);
      }
      return signalsJson(body, 200, cors);
    }
    return signalsJson({ ok: false, error: 'not_found' }, 404, cors);
  } catch (e) {
    if (isMissingSignalsTable(e)) {
      return signalsJson({ ok: false, error: 'signals_unavailable' }, 503, cors);
    }
    throw e;
  }
}

/* ---------------------------- admin: messages ---------------------------- */

function signalTimestamps(value, now) {
  const scheduledAt = signalInt(value.scheduled_at);
  const expiresAt = signalInt(value.expires_at);
  const out = { scheduledAt: null, expiresAt: null };
  if (value.scheduled_at !== undefined && value.scheduled_at !== null && value.scheduled_at !== '') {
    if (scheduledAt === null) return { error: 'scheduled_at_must_be_integer' };
    if (scheduledAt < now + SIGNAL_MIN_LEAD_SEC) return { error: 'scheduled_at_in_past' };
    if (scheduledAt > now + 5 * SIGNAL_MAX_LIFETIME_SEC) return { error: 'scheduled_at_too_far' };
    out.scheduledAt = scheduledAt;
  }
  const expiresIn = signalInt(value.expires_in);
  if (value.expires_in !== undefined && value.expires_in !== null && value.expires_in !== '') {
    if (expiresIn === null || expiresIn < 60 || expiresIn > SIGNAL_MAX_LIFETIME_SEC) {
      return { error: 'expires_in_invalid' };
    }
    out.expiresAt = now + expiresIn;
  }
  if (value.expires_at !== undefined && value.expires_at !== null && value.expires_at !== '') {
    if (expiresAt === null) return { error: 'expires_at_must_be_integer' };
    if (expiresAt <= now) return { error: 'expires_in_past' };
    if (expiresAt > now + SIGNAL_MAX_LIFETIME_SEC) return { error: 'expires_at_too_far' };
    out.expiresAt = expiresAt;
  }
  if (out.scheduledAt !== null && out.expiresAt !== null && out.expiresAt <= out.scheduledAt) {
    return { error: 'expires_before_scheduled' };
  }
  return out;
}

async function adminSignalsList(url, env, cors) {
  const headers = adminHeaders(cors);
  const now = signalNowSec();
  const where = [];
  const params = [];
  const status = (url.searchParams.get('status') || '').trim().toLowerCase();
  if (status && status !== 'all') {
    if (Object.prototype.hasOwnProperty.call(SIGNAL_TRANSITIONS, status)) {
      where.push('status = ?');
      params.push(status);
    } else {
      return json({ ok: false, error: 'status_invalid' }, 400, headers);
    }
  }
  const category = (url.searchParams.get('category') || '').trim().toLowerCase();
  if (category && category !== 'all') {
    if (SIGNAL_CATEGORIES[category] !== 1) return json({ ok: false, error: 'category_unknown' }, 400, headers);
    where.push('category = ?');
    params.push(category);
  }
  const importance = (url.searchParams.get('importance') || '').trim().toLowerCase();
  if (importance && importance !== 'all') {
    if (SIGNAL_IMPORTANCES[importance] !== 1) return json({ ok: false, error: 'importance_unknown' }, 400, headers);
    where.push('importance = ?');
    params.push(importance);
  }
  const limit = Math.min(SIGNAL_ADMIN_MAX, Math.max(1, Number(url.searchParams.get('limit')) || SIGNAL_ADMIN_MAX));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';
  try {
    const rows = await env.DB.prepare(
      'SELECT ' + SIGNAL_COLUMNS + ' FROM signal_messages' + clause +
      ' ORDER BY updated_at DESC, id ASC LIMIT ' + limit + ' OFFSET ' + offset
    ).bind(...params).all();
    const counts = await env.DB.prepare(
      'SELECT status, COUNT(*) AS n FROM signal_messages GROUP BY status'
    ).all();
    const byStatus = { draft: 0, scheduled: 0, active: 0, hidden: 0, revoked: 0, expired: 0 };
    for (const row of (counts && counts.results) || []) {
      if (byStatus[row.status] !== undefined) byStatus[row.status] = Number(row.n) || 0;
    }
    const items = ((rows && rows.results) || []).map(row => signalAdminRow(row, now));
    return json({
      ok: true, items, total: byStatus, limit, offset,
      version: await signalVersionOf(env), server_time: now
    }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

async function adminSignalsCreate(request, env, cors) {
  const headers = adminHeaders(cors);
  const body = await readJsonBody(request, MAX_SIGNAL_BODY_BYTES);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);
  const value = body.value;
  const title = signalText(value.title, 'title', 1, SIGNAL_LIMITS.title);
  if (title.error) return json({ ok: false, error: title.error }, 400, headers);
  const text = signalText(value.body, 'body', 3, SIGNAL_LIMITS.body);
  if (text.error) return json({ ok: false, error: text.error }, 400, headers);
  const category = value.category === undefined || value.category === null
    ? 'general' : String(value.category).trim().toLowerCase();
  if (SIGNAL_CATEGORIES[category] !== 1) return json({ ok: false, error: 'category_unknown' }, 400, headers);
  const rawImportance = value.importance !== undefined && value.importance !== null
    ? value.importance
    : (value.type !== undefined && value.type !== null ? value.type : 'ambient');
  const importance = String(rawImportance).trim().toLowerCase();
  if (SIGNAL_IMPORTANCES[importance] !== 1) return json({ ok: false, error: 'importance_unknown' }, 400, headers);
  const metadata = signalMetadataOf(value.metadata);
  if (metadata.error) return json({ ok: false, error: metadata.error }, 400, headers);
  const actor = signalActor(value.created_by);
  if (actor.error) return json({ ok: false, error: actor.error }, 400, headers);
  const requested = value.status === undefined ? 'draft' : String(value.status).trim().toLowerCase();
  if (requested === 'expired') return json({ ok: false, error: 'status_invalid' }, 400, headers);
  if (['draft', 'scheduled', 'active'].indexOf(requested) === -1) {
    return json({ ok: false, error: 'status_invalid' }, 400, headers);
  }
  const when = signalTimestamps(value, signalNowSec());
  if (when.error) return json({ ok: false, error: when.error }, 400, headers);
  if (requested === 'scheduled' && when.scheduledAt === null) {
    return json({ ok: false, error: 'scheduled_at_required' }, 400, headers);
  }
  const profileId = value.profile_id === undefined || value.profile_id === null || value.profile_id === ''
    ? null : String(value.profile_id);
  if (profileId !== null && !SIGNAL_ID_REGEX.test(profileId)) {
    return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
  }
  const now = signalNowSec();
  const id = randomId();
  try {
    if (profileId) {
      const known = await env.DB.prepare('SELECT id FROM star_profiles WHERE id = ?').bind(profileId).first();
      if (!known) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    }
    const values = [id, title.value, text.value, category, importance, requested, 1, now, now,
      requested === 'active' ? now : null, when.scheduledAt, when.expiresAt,
      profileId, actor.value, JSON.stringify(metadata.value)];
    let sql = 'INSERT INTO signal_messages (' + SIGNAL_INSERT_COLUMNS + ') SELECT ' +
      values.map(() => '?').join(',');
    // The ceiling lives inside the statement, so two concurrent admins cannot both
    // slip past a count-then-insert pair, and it counts what a visitor can still be
    // shown, so an announcement whose window has closed no longer reserves a slot.
    const params = values.slice();
    if (requested === 'active') {
      sql += ' WHERE (SELECT COUNT(*) FROM signal_messages WHERE ' + SIGNAL_CAPACITY_WHERE + ') < ' +
        SIGNAL_MAX_ACTIVE;
      params.push(now);
    }
    const inserted = await env.DB.prepare(sql).bind(...params).run();
    if (changesOf(inserted) === 0) {
      return json({ ok: false, error: 'active_limit_reached' }, 409, headers);
    }
    const row = await env.DB.prepare(
      'SELECT ' + SIGNAL_COLUMNS + ' FROM signal_messages WHERE id = ?'
    ).bind(id).first();
    return json({ ok: true, message: signalAdminRow(row, now), version: await signalVersionOf(env) }, 201, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

async function adminSignalsDetail(id, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'invalid_id' }, 400, headers);
  const now = signalNowSec();
  try {
    const row = await env.DB.prepare(
      'SELECT ' + SIGNAL_COLUMNS + ' FROM signal_messages WHERE id = ?'
    ).bind(id).first();
    if (!row) return json({ ok: false, error: 'signal_not_found' }, 404, headers);
    let profile = null;
    if (row.profile_id) {
      const p = await env.DB.prepare(
        'SELECT id, name, current_version, active_version FROM star_profiles WHERE id = ?'
      ).bind(row.profile_id).first();
      if (p) {
        profile = {
          id: p.id, name: p.name, current_version: Number(p.current_version) || 0,
          active_version: Number(p.active_version) || 0,
          published: Number(p.active_version) > 0
        };
      }
    }
    return json({
      ok: true, message: signalAdminRow(row, now), profile,
      allowed_transitions: (SIGNAL_TRANSITIONS[row.status] || []).filter(s => s !== 'expired'),
      version: await signalVersionOf(env), server_time: now
    }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

// Content edit only: status never changes here, so publishing stays an explicit
// action and editing a draft can never take it live by accident.
async function adminSignalsUpdate(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'invalid_id' }, 400, headers);
  const body = await readJsonBody(request, MAX_SIGNAL_BODY_BYTES);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);
  const value = body.value;
  if (value.status !== undefined) return json({ ok: false, error: 'status_requires_transition' }, 400, headers);
  const fields = [];
  const params = [];
  if (value.title !== undefined) {
    const title = signalText(value.title, 'title', 1, SIGNAL_LIMITS.title);
    if (title.error) return json({ ok: false, error: title.error }, 400, headers);
    fields.push('title = ?');
    params.push(title.value);
  }
  if (value.body !== undefined) {
    const text = signalText(value.body, 'body', 3, SIGNAL_LIMITS.body);
    if (text.error) return json({ ok: false, error: text.error }, 400, headers);
    fields.push('body = ?');
    params.push(text.value);
  }
  if (value.category !== undefined) {
    const category = String(value.category).trim().toLowerCase();
    if (SIGNAL_CATEGORIES[category] !== 1) return json({ ok: false, error: 'category_unknown' }, 400, headers);
    fields.push('category = ?');
    params.push(category);
  }
  if (value.importance !== undefined || value.type !== undefined) {
    const importance = String(value.importance !== undefined ? value.importance : value.type).trim().toLowerCase();
    if (SIGNAL_IMPORTANCES[importance] !== 1) return json({ ok: false, error: 'importance_unknown' }, 400, headers);
    fields.push('importance = ?');
    params.push(importance);
  }
  if (value.metadata !== undefined) {
    const metadata = signalMetadataOf(value.metadata);
    if (metadata.error) return json({ ok: false, error: metadata.error }, 400, headers);
    fields.push('metadata = ?');
    params.push(JSON.stringify(metadata.value));
  }
  if (value.profile_id !== undefined) {
    const profileId = value.profile_id === null || value.profile_id === '' ? null : String(value.profile_id);
    if (profileId !== null && !SIGNAL_ID_REGEX.test(profileId)) {
      return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
    }
    if (profileId) {
      const known = await env.DB.prepare('SELECT id FROM star_profiles WHERE id = ?').bind(profileId).first();
      if (!known) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    }
    fields.push('profile_id = ?');
    params.push(profileId);
  }
  const now = signalNowSec();
  if (value.scheduled_at !== undefined || value.expires_at !== undefined || value.expires_in !== undefined) {
    const current = await env.DB.prepare(
      'SELECT scheduled_at, expires_at FROM signal_messages WHERE id = ?'
    ).bind(id).first();
    if (!current) return json({ ok: false, error: 'signal_not_found' }, 404, headers);
    const probe = {};
    if (value.scheduled_at !== undefined) probe.scheduled_at = value.scheduled_at;
    else if (current.scheduled_at !== null) probe.scheduled_at = current.scheduled_at;
    if (value.expires_at !== undefined) probe.expires_at = value.expires_at;
    else if (value.expires_in !== undefined) probe.expires_in = value.expires_in;
    else if (current.expires_at !== null) probe.expires_at = current.expires_at;
    if (value.expires_at === null || value.expires_in === null) delete probe.expires_at;
    const when = signalTimestamps(probe, now);
    if (when.error) return json({ ok: false, error: when.error }, 400, headers);
    fields.push('scheduled_at = ?', 'expires_at = ?');
    params.push(when.scheduledAt, when.expiresAt);
  }
  if (!fields.length) return json({ ok: false, error: 'nothing_to_update' }, 400, headers);
  const expected = signalInt(value.expected_version);
  fields.push('updated_at = ?');
  params.push(now);
  fields.push('state_version = state_version + 1');
  let guard = 'id = ?';
  const guardParams = [id];
  if (expected !== null) {
    guard += ' AND state_version = ?';
    guardParams.push(expected);
  }
  try {
    const result = await env.DB.prepare(
      'UPDATE signal_messages SET ' + fields.join(', ') + ' WHERE ' + guard
    ).bind(...params.concat(guardParams)).run();
    if (changesOf(result) === 0) {
      const conflict = await env.DB.prepare(
        'SELECT state_version FROM signal_messages WHERE id = ?'
      ).bind(id).first();
      if (!conflict) return json({ ok: false, error: 'signal_not_found' }, 404, headers);
      return json({
        ok: false, error: 'stale_snapshot', current_version: Number(conflict.state_version) || 0
      }, 409, headers);
    }
    const row = await env.DB.prepare(
      'SELECT ' + SIGNAL_COLUMNS + ' FROM signal_messages WHERE id = ?'
    ).bind(id).first();
    return json({ ok: true, message: signalAdminRow(row, signalNowSec()), version: await signalVersionOf(env) }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

function signalSourceStates(target) {
  return Object.keys(SIGNAL_TRANSITIONS).filter(status =>
    status !== 'expired' && SIGNAL_TRANSITIONS[status].indexOf(target) !== -1
  );
}

async function adminSignalsTransition(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'invalid_id' }, 400, headers);
  const body = await readJsonBody(request, MAX_SIGNAL_BODY_BYTES);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);
  const value = body.value;
  const action = typeof value.action === 'string' ? value.action.trim().toLowerCase() : '';
  if (SIGNAL_ACTIONS[action] !== 1) return json({ ok: false, error: 'action_invalid' }, 400, headers);
  const target = SIGNAL_TARGETS[action];
  const now = signalNowSec();
  let scheduledAt = null;
  if (action === 'schedule') {
    const when = signalTimestamps({ scheduled_at: value.scheduled_at }, now);
    if (when.error) return json({ ok: false, error: when.error }, 400, headers);
    if (when.scheduledAt === null) return json({ ok: false, error: 'scheduled_at_required' }, 400, headers);
    scheduledAt = when.scheduledAt;
  }
  const sources = signalSourceStates(target);
  const expected = signalInt(value.expected_version);
  // One guarded statement: target status, source-status list, row version and the
  // expiry window all live in the SQL, so two concurrent admins cannot both win.
  const set = ['status = ?', 'updated_at = ?', 'state_version = state_version + 1'];
  const params = [target, now];
  if (target === 'active') {
    // First publication wins: restoring a hidden message keeps its original date.
    set.push('published_at = COALESCE(published_at, ?)');
    params.push(now);
    set.push('scheduled_at = NULL');
  } else if (action === 'schedule') {
    set.push('scheduled_at = ?');
    params.push(scheduledAt);
  }
  let sql = 'UPDATE signal_messages SET ' + set.join(', ') +
    ' WHERE id = ? AND status IN (' + sources.map(() => '?').join(',') + ')';
  params.push(id);
  params.push(...sources);
  if (target === 'active') {
    sql += ' AND (expires_at IS NULL OR expires_at > ?)';
    params.push(now);
  }
  if (expected !== null) {
    sql += ' AND state_version = ?';
    params.push(expected);
  }
  try {
    // Materialise due rows first, so a stored status never contradicts server time.
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE signal_messages SET status = 'active', published_at = COALESCE(published_at, ?), " +
        'updated_at = ?, state_version = state_version + 1 ' +
        "WHERE status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ?"
      ).bind(now, now, now),
      env.DB.prepare(
        "UPDATE signal_messages SET status = 'expired', updated_at = ?, state_version = state_version + 1 " +
        "WHERE status IN ('active','scheduled','hidden') AND expires_at IS NOT NULL AND expires_at <= ?"
      ).bind(now, now)
    ]);
    const result = await env.DB.prepare(sql).bind(...params).run();
    if (changesOf(result) === 0) {
      const row = await env.DB.prepare(
        'SELECT status, state_version, expires_at FROM signal_messages WHERE id = ?'
      ).bind(id).first();
      if (!row) return json({ ok: false, error: 'signal_not_found' }, 404, headers);
      if (expected !== null && Number(row.state_version) !== expected) {
        return json({ ok: false, error: 'stale_snapshot', current_version: Number(row.state_version) || 0 }, 409, headers);
      }
      if (row.expires_at !== null && Number(row.expires_at) <= now) {
        return json({ ok: false, error: 'already_expired', current_status: row.status }, 409, headers);
      }
      return json({
        ok: false, error: 'invalid_transition', from: row.status, to: target,
        allowed: (SIGNAL_TRANSITIONS[row.status] || []).filter(s => s !== 'expired')
      }, 409, headers);
    }
    const row = await env.DB.prepare(
      'SELECT ' + SIGNAL_COLUMNS + ' FROM signal_messages WHERE id = ?'
    ).bind(id).first();
    return json({
      ok: true, message: signalAdminRow(row, now), action,
      version: await signalVersionOf(env), server_time: now
    }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

// Hard deletion is separate from deactivation on purpose: revoke and hide stay the
// recoverable options, this needs an explicit confirmation phrase and a matching
// expected_version so a stale dashboard row cannot delete the wrong message.
async function adminSignalsDelete(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'invalid_id' }, 400, headers);
  const body = await readJsonBody(request, MAX_SIGNAL_BODY_BYTES);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status, headers);
  const value = body.value || {};
  if (value.confirm !== SIGNAL_DELETE_CONFIRM) {
    return json({ ok: false, error: 'confirmation_required' }, 400, headers);
  }
  const expected = signalInt(value.expected_version);
  try {
    let sql = 'DELETE FROM signal_messages WHERE id = ?';
    const params = [id];
    if (expected !== null) {
      sql += ' AND state_version = ?';
      params.push(expected);
    }
    const result = await env.DB.prepare(sql).bind(...params).run();
    if (changesOf(result) === 0) {
      const row = await env.DB.prepare('SELECT state_version FROM signal_messages WHERE id = ?').bind(id).first();
      if (!row) return json({ ok: false, error: 'signal_not_found' }, 404, headers);
      return json({ ok: false, error: 'stale_snapshot', current_version: Number(row.state_version) || 0 }, 409, headers);
    }
    return json({ ok: true, deleted: id, version: await signalVersionOf(env) }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

/* ---------------------------- admin: profiles ---------------------------- */

function signalProfileRow(row) {
  return {
    id: row.id,
    name: row.name,
    current_version: Number(row.current_version) || 0,
    active_version: Number(row.active_version) || 0,
    published: (Number(row.active_version) || 0) > 0,
    created_at: Number(row.created_at) || 0,
    updated_at: Number(row.updated_at) || 0,
    message_count: Number(row.message_count) || 0,
    scopes: row.scopes ? String(row.scopes).split(',') : []
  };
}

const SIGNAL_PROFILE_SELECT =
  'SELECT p.id, p.name, p.current_version, p.active_version, p.created_at, p.updated_at, ' +
  '(SELECT COUNT(*) FROM signal_messages m WHERE m.profile_id = p.id) AS message_count, ' +
  '(SELECT GROUP_CONCAT(a.scope) FROM star_profile_assignments a WHERE a.profile_id = p.id) AS scopes ' +
  'FROM star_profiles p ';

async function readSignalBody(request, headers) {
  const body = await readJsonBody(request, MAX_SIGNAL_BODY_BYTES);
  if (!body.ok) return { error: body.error, status: body.status, headers };
  const value = body.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'invalid_json_body', status: 400, headers };
  }
  return { value };
}

async function adminSignalProfiles(env, cors) {
  const headers = adminHeaders(cors);
  try {
    const rows = await env.DB.prepare(SIGNAL_PROFILE_SELECT + 'ORDER BY p.name LIMIT 100').all();
    const items = ((rows && rows.results) || []).map(signalProfileRow);
    return json({ ok: true, items, version: await signalVersionOf(env) }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

async function adminSignalProfileCreate(request, env, cors) {
  const headers = adminHeaders(cors);
  const body = await readSignalBody(request, headers);
  if (body.error) return json({ ok: false, error: body.error }, body.status, headers);
  const name = signalName(body.value.name);
  if (name.error) return json({ ok: false, error: name.error }, 400, headers);
  const settings = normalizeSignalSettings(body.value.settings);
  if (settings.error) return json({ ok: false, error: settings.error }, 400, headers);
  const actor = signalActor(body.value.created_by);
  if (actor.error) return json({ ok: false, error: actor.error }, 400, headers);
  let settingsJson = signalSettingsJson(settings.value);
  // Copying an existing profile is the "start from this" path; the copy is always
  // created unpublished so duplication can never take a look live by accident.
  const source = body.value.from_profile_id;
  if (source !== undefined && source !== null && source !== '') {
    if (!SIGNAL_ID_REGEX.test(String(source))) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
    const src = await env.DB.prepare(
      'SELECT p.id, v.settings FROM star_profiles p ' +
      'JOIN star_profile_versions v ON v.profile_id = p.id AND v.version = p.current_version WHERE p.id = ?'
    ).bind(String(source)).first();
    if (!src) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    settingsJson = src.settings;
  }
  const now = signalNowSec();
  const id = randomId();
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO star_profiles (id, name, current_version, active_version, created_at, updated_at) ' +
        "VALUES (?, ?, 1, 0, ?, ?)"
      ).bind(id, name.value, now, now),
      env.DB.prepare(
        'INSERT INTO star_profile_versions (profile_id, version, settings, created_at, created_by) ' +
        'VALUES (?, 1, ?, ?, ?)'
      ).bind(id, settingsJson, now, actor.value)
    ]);
    const row = await env.DB.prepare(SIGNAL_PROFILE_SELECT + 'WHERE p.id = ?').bind(id).first();
    return json({ ok: true, profile: signalProfileRow(row), settings: parseSignalSettings(settingsJson) }, 201, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

async function adminSignalProfileDetail(id, env, cors, wantVersions) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
  try {
    const row = await env.DB.prepare(SIGNAL_PROFILE_SELECT + 'WHERE p.id = ?').bind(id).first();
    if (!row) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    const out = { ok: true, profile: signalProfileRow(row), version: await signalVersionOf(env) };
    if (row.active_version > 0) {
      const active = await env.DB.prepare(
        'SELECT settings FROM star_profile_versions WHERE profile_id = ? AND version = ?'
      ).bind(id, Number(row.active_version)).first();
      out.active_settings = active ? parseSignalSettings(active.settings) : null;
    } else {
      out.active_settings = null;
    }
    const current = await env.DB.prepare(
      'SELECT settings FROM star_profile_versions WHERE profile_id = ? AND version = ?'
    ).bind(id, Number(row.current_version)).first();
    out.draft_settings = current ? parseSignalSettings(current.settings) : null;
    if (wantVersions) {
      const versions = await env.DB.prepare(
        'SELECT version, settings, created_at, created_by FROM star_profile_versions ' +
        'WHERE profile_id = ? ORDER BY version DESC LIMIT 50'
      ).bind(id).all();
      out.versions = ((versions && versions.results) || []).map(v => ({
        version: Number(v.version),
        settings: parseSignalSettings(v.settings),
        created_at: Number(v.created_at) || 0,
        created_by: v.created_by || null,
        active: Number(v.version) === Number(row.active_version)
      }));
    }
    return json(out, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

// Saving creates a new version and leaves active_version untouched: the public keeps
// the previously activated configuration until an explicit activate call.
async function adminSignalProfileSave(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
  const body = await readSignalBody(request, headers);
  if (body.error) return json({ ok: false, error: body.error }, body.status, headers);
  const value = body.value;
  if (value.settings === undefined) return json({ ok: false, error: 'settings_required' }, 400, headers);
  const settings = normalizeSignalSettings(value.settings);
  if (settings.error) return json({ ok: false, error: settings.error }, 400, headers);
  let name = null;
  if (value.name !== undefined) {
    const parsed = signalName(value.name);
    if (parsed.error) return json({ ok: false, error: parsed.error }, 400, headers);
    name = parsed.value;
  }
  const actor = signalActor(value.created_by);
  if (actor.error) return json({ ok: false, error: actor.error }, 400, headers);
  const now = signalNowSec();
  const expected = signalInt(value.expected_version);
  const settingsJson = signalSettingsJson(settings.value);
  try {
    let guard = 'WHERE id = ?';
    const params = [now, name, id];
    if (expected !== null) {
      guard += ' AND current_version = ?';
      params.push(expected);
    }
    // The new version number is read inside the insert statement, so two saves in
    // flight cannot be handed the same number by a stale read.
    const batch = await env.DB.batch([
      env.DB.prepare(
        'UPDATE star_profiles SET current_version = current_version + 1, updated_at = ?, ' +
        'name = COALESCE(?, name) ' + guard
      ).bind(...params),
      env.DB.prepare(
        'INSERT INTO star_profile_versions (profile_id, version, settings, created_at, created_by) ' +
        'SELECT id, current_version, ?, ?, ? FROM star_profiles WHERE id = ?'
      ).bind(settingsJson, now, actor.value, id),
      env.DB.prepare(SIGNAL_PROFILE_SELECT + 'WHERE p.id = ?').bind(id)
    ]);
    const row = ((batch[2] && batch[2].results) || [])[0];
    if (!row) {
      return json({ ok: false, error: changesOf(batch[0]) === 0 ? 'stale_or_missing_profile' : 'profile_not_found' },
        changesOf(batch[0]) === 0 ? 409 : 404, headers);
    }
    const profile = signalProfileRow(row);
    return json({
      ok: true, profile, saved_version: profile.current_version,
      active_version: profile.active_version, published: profile.published,
      settings: parseSignalSettings(settingsJson), version: await signalVersionOf(env)
    }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    if (/UNIQUE constraint failed:\s*star_profile_versions/i.test(String((e && e.message) || ''))) {
      return json({ ok: false, error: 'stale_snapshot' }, 409, headers);
    }
    throw e;
  }
}

// Activate publishes an already-saved version. The previously active version stays in
// star_profile_versions, which is what makes restoration possible later.
async function adminSignalProfileActivate(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
  const body = await readSignalBody(request, headers);
  if (body.error) return json({ ok: false, error: body.error }, body.status, headers);
  const wanted = signalInt(body.value.version);
  const expected = signalInt(body.value.expected_version);
  const now = signalNowSec();
  try {
    const before = await env.DB.prepare(
      'SELECT id, current_version, active_version FROM star_profiles WHERE id = ?'
    ).bind(id).first();
    if (!before) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    const targetVersion = wanted === null ? Number(before.current_version) : wanted;
    if (targetVersion < 1 || targetVersion > Number(before.current_version)) {
      return json({ ok: false, error: 'version_not_found', current_version: Number(before.current_version) }, 409, headers);
    }
    let sql = 'UPDATE star_profiles SET active_version = ?, updated_at = ? WHERE id = ? ' +
      'AND EXISTS (SELECT 1 FROM star_profile_versions v WHERE v.profile_id = star_profiles.id AND v.version = ?)';
    const params = [targetVersion, now, id, targetVersion];
    if (expected !== null) {
      sql += ' AND current_version = ?';
      params.push(expected);
    }
    const result = await env.DB.prepare(sql).bind(...params).run();
    if (changesOf(result) === 0) {
      return json({ ok: false, error: 'stale_snapshot' }, 409, headers);
    }
    const stored = await env.DB.prepare(
      'SELECT settings FROM star_profile_versions WHERE profile_id = ? AND version = ?'
    ).bind(id, targetVersion).first();
    return json({
      ok: true, profile_id: id, active_version: targetVersion,
      previous_active_version: Number(before.active_version) || 0,
      settings: parseSignalSettings(stored ? stored.settings : '{}'),
      version: await signalVersionOf(env), server_time: now
    }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

// Restore copies an older version forward as a new current version instead of
// rewinding history, so the version that was active a moment ago is still there.
async function adminSignalProfileRestore(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
  const body = await readSignalBody(request, headers);
  if (body.error) return json({ ok: false, error: body.error }, body.status, headers);
  const from = signalInt(body.value.version);
  if (from === null || from < 1) return json({ ok: false, error: 'version_required' }, 400, headers);
  const activate = body.value.activate === true;
  const actor = signalActor(body.value.created_by);
  if (actor.error) return json({ ok: false, error: actor.error }, 400, headers);
  const now = signalNowSec();
  try {
    const exists = await env.DB.prepare(
      'SELECT version FROM star_profile_versions WHERE profile_id = ? AND version = ?'
    ).bind(id, from).first();
    if (!exists) return json({ ok: false, error: 'version_not_found' }, 404, headers);
    const batch = await env.DB.batch([
      env.DB.prepare('UPDATE star_profiles SET current_version = current_version + 1, updated_at = ? WHERE id = ?')
        .bind(now, id),
      env.DB.prepare(
        'INSERT INTO star_profile_versions (profile_id, version, settings, created_at, created_by) ' +
        'SELECT p.id, p.current_version, v.settings, ?, ? FROM star_profiles p ' +
        'JOIN star_profile_versions v ON v.profile_id = p.id AND v.version = ? WHERE p.id = ?'
      ).bind(now, actor.value, from, id),
      env.DB.prepare(SIGNAL_PROFILE_SELECT + 'WHERE p.id = ?').bind(id)
    ]);
    if (changesOf(batch[1]) === 0) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    const row = ((batch[2] && batch[2].results) || [])[0];
    const profile = signalProfileRow(row);
    let active = profile.active_version;
    if (activate) {
      await env.DB.prepare('UPDATE star_profiles SET active_version = ?, updated_at = ? WHERE id = ?')
        .bind(profile.current_version, now, id).run();
      active = profile.current_version;
      profile.active_version = active;
      profile.published = true;
    }
    const stored = await env.DB.prepare(
      'SELECT settings FROM star_profile_versions WHERE profile_id = ? AND version = ?'
    ).bind(id, profile.current_version).first();
    return json({
      ok: true, profile, restored_from: from, active_version: active,
      settings: parseSignalSettings(stored ? stored.settings : '{}'),
      version: await signalVersionOf(env)
    }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

async function adminSignalProfileDuplicate(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
  const body = await readSignalBody(request, headers);
  if (body.error) return json({ ok: false, error: body.error }, body.status, headers);
  const actor = signalActor(body.value.created_by);
  if (actor.error) return json({ ok: false, error: actor.error }, 400, headers);
  const now = signalNowSec();
  try {
    const src = await env.DB.prepare(
      'SELECT p.name, v.settings FROM star_profiles p ' +
      'JOIN star_profile_versions v ON v.profile_id = p.id AND v.version = p.current_version WHERE p.id = ?'
    ).bind(id).first();
    if (!src) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    let label = src.name;
    if (body.value.name !== undefined) {
      const parsed = signalName(body.value.name);
      if (parsed.error) return json({ ok: false, error: parsed.error }, 400, headers);
      label = parsed.value;
    } else {
      label = signalName(src.name + ' copy').value || 'Copied profile';
    }
    const newId = randomId();
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO star_profiles (id, name, current_version, active_version, created_at, updated_at) ' +
        'VALUES (?, ?, 1, 0, ?, ?)'
      ).bind(newId, label, now, now),
      env.DB.prepare(
        'INSERT INTO star_profile_versions (profile_id, version, settings, created_at, created_by) VALUES (?, 1, ?, ?, ?)'
      ).bind(newId, src.settings, now, actor.value)
    ]);
    const row = await env.DB.prepare(SIGNAL_PROFILE_SELECT + 'WHERE p.id = ?').bind(newId).first();
    return json({ ok: true, profile: signalProfileRow(row), copied_from: id }, 201, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

async function adminSignalProfileDelete(id, request, env, cors) {
  const headers = adminHeaders(cors);
  if (!SIGNAL_ID_REGEX.test(id)) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
  const body = await readSignalBody(request, headers);
  if (body.error) return json({ ok: false, error: body.error }, body.status, headers);
  if (body.value.confirm !== SIGNAL_PROFILE_DELETE_CONFIRM) {
    return json({ ok: false, error: 'confirmation_required' }, 400, headers);
  }
  try {
    const usage = await env.DB.prepare(
      'SELECT (SELECT COUNT(*) FROM star_profile_assignments WHERE profile_id = ?) AS scopes, ' +
      '(SELECT COUNT(*) FROM signal_messages WHERE profile_id = ?) AS messages'
    ).bind(id, id).first();
    if (usage && ((Number(usage.scopes) || 0) > 0 || (Number(usage.messages) || 0) > 0)) {
      return json({
        ok: false, error: 'profile_in_use', assignment_count: Number(usage.scopes) || 0,
        message_count: Number(usage.messages) || 0
      }, 409, headers);
    }
    const known = await env.DB.prepare('SELECT id FROM star_profiles WHERE id = ?').bind(id).first();
    if (!known) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM star_profile_versions WHERE profile_id = ?').bind(id),
      env.DB.prepare('DELETE FROM star_profiles WHERE id = ?').bind(id)
    ]);
    return json({ ok: true, deleted: id, version: await signalVersionOf(env) }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

/* --------------------------- admin: assignments --------------------------- */

async function adminSignalAssignments(env, cors) {
  const headers = adminHeaders(cors);
  try {
    const rows = await env.DB.prepare(
      'SELECT a.scope, a.profile_id, a.updated_at, p.name FROM star_profile_assignments a ' +
      'LEFT JOIN star_profiles p ON p.id = a.profile_id ORDER BY a.scope'
    ).all();
    const items = ((rows && rows.results) || []).map(row => ({
      scope: row.scope, profile_id: row.profile_id,
      name: row.name || null, updated_at: Number(row.updated_at) || 0
    }));
    return json({ ok: true, items, version: await signalVersionOf(env) }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

async function adminSignalAssign(request, env, cors) {
  const headers = adminHeaders(cors);
  const body = await readSignalBody(request, headers);
  if (body.error) return json({ ok: false, error: body.error }, body.status, headers);
  const scope = signalScopeParts(body.value.scope);
  if (scope.error) return json({ ok: false, error: scope.error }, 400, headers);
  const now = signalNowSec();
  const profileId = body.value.profile_id === undefined || body.value.profile_id === null || body.value.profile_id === ''
    ? null : String(body.value.profile_id);
  try {
    if (profileId === null) {
      const result = await env.DB.prepare('DELETE FROM star_profile_assignments WHERE scope = ?')
        .bind(scope.value).run();
      return json({ ok: true, scope: scope.value, profile_id: null, cleared: changesOf(result) }, 200, headers);
    }
    if (!SIGNAL_ID_REGEX.test(profileId)) return json({ ok: false, error: 'profile_id_invalid' }, 400, headers);
    const target = await env.DB.prepare(
      'SELECT id, active_version, current_version FROM star_profiles WHERE id = ?'
    ).bind(profileId).first();
    if (!target) return json({ ok: false, error: 'profile_not_found' }, 404, headers);
    // An unactivated profile has nothing public to serve, so pointing a scope at one
    // would silently fall back at render time. Refuse instead.
    if ((Number(target.active_version) || 0) < 1) {
      return json({ ok: false, error: 'profile_not_active' }, 409, headers);
    }
    await env.DB.prepare(
      'INSERT INTO star_profile_assignments (scope, profile_id, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(scope) DO UPDATE SET profile_id = excluded.profile_id, updated_at = excluded.updated_at'
    ).bind(scope.value, profileId, now).run();
    return json({ ok: true, scope: scope.value, profile_id: profileId, version: await signalVersionOf(env) }, 200, headers);
  } catch (e) {
    if (isMissingSignalsTable(e)) return json({ ok: false, error: 'signals_unavailable' }, 503, headers);
    throw e;
  }
}

/* ------------------------------ dispatching ------------------------------ */

// One entry point keeps every signals route inside the single adminAuthorized guard.
async function adminSignals(request, url, env, cors) {
  if (!env || !env.DB) return json({ ok: false, error: 'signals_unavailable' }, 503, adminHeaders(cors));
  const rest = url.pathname.slice('/admin/signals'.length);
  const method = request.method;
  const msgCol = /^\/messages(?:\/([^/]+))?(\/transition)?$/.exec(rest);
  if (msgCol) {
    const id = msgCol[1] ? decodeURIComponent(msgCol[1]) : '';
    if (msgCol[2] === '/transition') {
      if (method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405, adminHeaders(cors));
      return await adminSignalsTransition(id, request, env, cors);
    }
    if (!id) {
      if (method === 'GET') return await adminSignalsList(url, env, cors);
      if (method === 'POST') return await adminSignalsCreate(request, env, cors);
      return json({ ok: false, error: 'method_not_allowed' }, 405, adminHeaders(cors));
    }
    if (method === 'GET') return await adminSignalsDetail(id, env, cors);
    if (method === 'PUT') return await adminSignalsUpdate(id, request, env, cors);
    if (method === 'DELETE') return await adminSignalsDelete(id, request, env, cors);
    return json({ ok: false, error: 'method_not_allowed' }, 405, adminHeaders(cors));
  }
  const profCol = /^\/profiles(?:\/([^/]+))?(\/activate|\/restore|\/duplicate|\/versions)?$/.exec(rest);
  if (profCol) {
    const id = profCol[1] ? decodeURIComponent(profCol[1]) : '';
    const tail = profCol[2] || '';
    if (tail) {
      if (method !== 'POST' && !(tail === '/versions' && method === 'GET')) {
        return json({ ok: false, error: 'method_not_allowed' }, 405, adminHeaders(cors));
      }
      if (tail === '/versions') return await adminSignalProfileDetail(id, env, cors, true);
      if (tail === '/activate') return await adminSignalProfileActivate(id, request, env, cors);
      if (tail === '/restore') return await adminSignalProfileRestore(id, request, env, cors);
      return await adminSignalProfileDuplicate(id, request, env, cors);
    }
    if (!id) {
      if (method === 'GET') return await adminSignalProfiles(env, cors);
      if (method === 'POST') return await adminSignalProfileCreate(request, env, cors);
      return json({ ok: false, error: 'method_not_allowed' }, 405, adminHeaders(cors));
    }
    if (method === 'GET') return await adminSignalProfileDetail(id, env, cors, false);
    if (method === 'PUT') return await adminSignalProfileSave(id, request, env, cors);
    if (method === 'DELETE') return await adminSignalProfileDelete(id, request, env, cors);
    return json({ ok: false, error: 'method_not_allowed' }, 405, adminHeaders(cors));
  }
  if (rest === '/assignments') {
    if (method === 'GET') return await adminSignalAssignments(env, cors);
    if (method === 'POST') return await adminSignalAssign(request, env, cors);
    return json({ ok: false, error: 'method_not_allowed' }, 405, adminHeaders(cors));
  }
  return json({ ok: false, error: 'not_found' }, 404, adminHeaders(cors));
}
