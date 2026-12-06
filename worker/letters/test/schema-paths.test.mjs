import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const migrationsDir = path.join(root, "migrations");
const read = (p) => fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
const currentSchema = read(path.join(root, "schema.sql"));
const legacySchema = read(path.join(root, "test", "fixtures", "historical-schema.sql"));
const migrationNames = [
  "2026-10-30-admin-tracks.sql",
  "2026-10-30-daily-limit-admin.sql",
  "2026-10-31-letter-votes.sql",
  "2026-10-31-visitor-counter.sql",
  "2026-11-01-vote-retract.sql",
  "2026-11-05-reconcile-golden-folder.sql",
  "2026-11-05-secret-ink.sql",
  "2026-11-12-music-domains.sql",
  "2026-11-26-void-signals.sql",
  "2026-11-28-signal-visitor-identity.sql",
  "2026-12-06-visitor-podcast-library.sql"
];
const requiredColumns = {
  letters: ["seq", "id", "body", "lang", "created_at", "expires_at", "secret_ink", "base_expires_at", "base_votes_net", "presence"],
  tracks: ["id", "title", "artist", "audio_url", "artwork_url", "duration", "tags", "position", "created_at", "updated_at"],
  letter_votes: ["letter_id", "voter_hash", "vote_type", "created_at"],
  letter_vote_rate: ["voter_hash", "bucket", "count"],
  letter_vote_rate_v2: ["voter_hash", "bucket", "count"],
  visitors: ["ip_hash", "hits", "sessions", "first_seen", "last_seen"],
  daily: ["day", "unique_new", "sessions"],
  rate: ["ip_hash", "hour", "count"],
  track_domains: ["track_id", "domain", "assigned_at"],
  domain_state: ["singleton_id", "version"],
  domain_audit_batches: ["batch_id", "operation", "created_at", "undo_of_batch_id", "undone_by_batch_id"],
  domain_audit_targets: ["batch_id", "track_id", "track_ref", "title_snapshot"],
  domain_audit_changes: ["batch_id", "track_id", "track_ref", "title_snapshot", "domain", "previous_assigned", "new_assigned", "changed_at"],
  domain_track_deletions: ["batch_id", "track_id", "title_snapshot", "artist_snapshot", "created_at_snapshot", "deleted_at"],
  domain_acceptance: ["singleton_id", "accepted_at", "state_version", "accepted_count"],
  domain_accepted_tracks: ["track_id", "title_snapshot", "accepted_at"],
  signal_messages: ["id", "title", "body", "category", "importance", "status", "state_version", "created_at", "updated_at", "published_at", "scheduled_at", "expires_at", "profile_id", "created_by", "metadata"],
  star_profiles: ["id", "name", "current_version", "active_version", "created_at", "updated_at"],
  star_profile_versions: ["profile_id", "version", "settings", "created_at", "created_by"],
  star_profile_assignments: ["scope", "profile_id", "updated_at"],
  signal_state: ["singleton_id", "version"],
  signal_visitors: ["identity_id", "created_at", "last_seen_at"],
  signal_visitor_credentials: ["credential_hash", "identity_id", "issuer_hash", "created_at", "last_seen_at"],
  signal_visitor_dismissals: ["identity_id", "signal_id", "dismissed_at"],
  signal_visitor_transfers: ["code_hash", "identity_id", "created_at", "expires_at", "used_at"],
  signal_visitor_library: ["identity_id", "payload", "bytes", "shows", "created_at", "expires_at", "delivered_at"]
};

function database() { return new DatabaseSync(":memory:"); }
function runSql(db, sql) { db.exec(sql); }
function applyMigrations(db) {
  for (const name of migrationNames) runSql(db, read(path.join(migrationsDir, name)));
}
function schemaSignature(db) {
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const tableNames = objects.filter(x => x.type === "table").map(x => x.name);
  const tables = tableNames.map(name => ({
    name,
    columns: db.prepare("PRAGMA table_info(" + JSON.stringify(name) + ")").all().map(c => ({
      name: c.name, type: c.type.toUpperCase(), notnull: c.notnull, default: c.dflt_value === "NULL" ? null : c.dflt_value, pk: c.pk
    })).sort((a,b) => a.name.localeCompare(b.name)),
    checks: ((objects.find(o => o.type === "table" && o.name === name)?.sql || "").match(/CHECK\s*\([^)]*\)/gi) || []).map(x => x.replace(/\s+/g, " ").toLowerCase()).sort(),
    foreignKeys: db.prepare("PRAGMA foreign_key_list(" + JSON.stringify(name) + ")").all().map(f => ({
      table: f.table, from: f.from, to: f.to, on_update: f.on_update, on_delete: f.on_delete, match: f.match
    })).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    indexes: db.prepare("PRAGMA index_list(" + JSON.stringify(name) + ")").all().map(i => ({
      name: i.name, unique: i.unique, origin: i.origin, partial: i.partial,
      columns: db.prepare("PRAGMA index_info(" + JSON.stringify(i.name) + ")").all().map(c => c.name)
    })).sort((a,b) => a.name.localeCompare(b.name))
  }));
  const definitions = objects.filter(o => o.type === "trigger" || o.type === "index")
    .map(o => [o.type, o.name, o.tbl_name, (o.sql || "").replace(/--[^\r\n]*/g, "").replace(/DEFAULT NULL/gi, "").replace(/\s+/g, " ").replace(/\s+([,)])/g, "$1").replace(/([,(])\s+/g, "$1").trim().toLowerCase()]);
  return { tables, definitions };
}
function assertWorkerSchema(db) {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x => x.name));
  for (const [table, columns] of Object.entries(requiredColumns)) {
    assert.ok(names.has(table), "missing table " + table);
    const actual = db.prepare("PRAGMA table_info(" + JSON.stringify(table) + ")").all().map(c => c.name);
    assert.deepEqual([...actual].sort(), [...columns].sort(), "columns for " + table);
  }
  const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(x => x.name);
  assert.ok(!triggers.includes("letter_votes_apply_lifespan"), "obsolete lifespan trigger must be absent");
  for (const name of ["domain_tracks_insert", "domain_tracks_delete", "domain_membership_insert", "domain_membership_delete", "domain_audit_target_validate", "domain_acceptance_version_guard"]) {
    assert.ok(triggers.includes(name), "missing Music Domains trigger " + name);
  }
  for (const name of ["signal_messages_insert", "signal_messages_update", "signal_messages_delete", "star_profile_versions_insert", "star_profiles_update", "star_profile_assignments_insert", "star_profile_assignments_update", "star_profile_assignments_delete"]) {
    assert.ok(triggers.includes(name), "missing Void Signals change-counter trigger " + name);
  }
  // The visitor tables hold one visitor's bookkeeping, not the shared catalogue. A
  // trigger here would bump signal_state.version on a dismissal, which is exactly the
  // cross-visitor effect the design forbids, so none of them may carry one.
  const triggeredOn = db.prepare("SELECT DISTINCT tbl_name FROM sqlite_master WHERE type='trigger'").all().map(x => x.tbl_name);
  for (const name of ["signal_visitors", "signal_visitor_credentials", "signal_visitor_dismissals", "signal_visitor_transfers", "signal_visitor_library"]) {
    assert.ok(!triggeredOn.includes(name), "visitor table " + name + " must not carry a change-counter trigger");
  }
  const statusCheck = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='signal_messages'").get().sql.match(/CHECK\s*\(status[^)]*\)/i) || [""])[0].replace(/\s+/g, " ").toLowerCase();
  for (const state of ["draft", "scheduled", "active", "hidden", "revoked", "expired"]) {
    assert.ok(statusCheck.includes("'" + state + "'"), "signal_messages status CHECK must allow " + state);
  }
}
test("Path A: fresh current schema.sql satisfies Worker requirements", () => {
  const db = database();
  runSql(db, currentSchema);
  assertWorkerSchema(db);
  db.close();
});
test("Path B: historical baseline plus ordered release migrations matches fresh schema", () => {
  const db = database();
  runSql(db, legacySchema);
  db.exec("INSERT INTO letters(id,body,lang,created_at,expires_at) VALUES('fixture-letter','preserve me','en',100,9000000)");
  db.exec("INSERT INTO letter_senders(sender_hash,letter_id,request_id,claimed_at,next_allowed_at) VALUES('sender','fixture-letter','req',100,200)");
  db.exec("INSERT INTO letter_limits(scope,bucket,count) VALUES('global',0,1)");
  applyMigrations(db);
  assertWorkerSchema(db);
  assert.equal(db.prepare("SELECT body FROM letters WHERE id='fixture-letter'").get().body, "preserve me");
  assert.equal(db.prepare("SELECT count(*) AS n FROM letter_senders WHERE sender_hash='sender'").get().n, 1);
  assert.equal(db.prepare("SELECT count FROM letter_limits WHERE scope='global' AND bucket=0").get().count, 1);
  const fresh = database();
  runSql(fresh, currentSchema);
  assert.deepEqual(schemaSignature(db), schemaSignature(fresh), "legacy upgrade effective schema must match fresh snapshot");
  fresh.close();
  db.close();
});
