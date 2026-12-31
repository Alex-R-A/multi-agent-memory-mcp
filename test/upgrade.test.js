import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openStore } from '../src/database.js';
import { migrateDatabase } from '../src/migrate.js';
import { runTool } from '../src/tools.js';
import { workspace } from './helpers.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

// Builds a database exactly as version 0.2.0 stored it: bodies as UTF-16 chunks, metadata as JSON snapshots.
function oldDatabase(space, records) {
  const db = new DatabaseSync(space.database);
  db.exec(`CREATE TABLE memory_records (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, directory TEXT NOT NULL,
      category TEXT NOT NULL, content TEXT NOT NULL, title TEXT, tags TEXT NOT NULL, visibility TEXT NOT NULL, owner_session_id TEXT,
      global INTEGER NOT NULL, created_by TEXT NOT NULL, last_writer TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      revision INTEGER NOT NULL, deleted INTEGER NOT NULL);
    CREATE TABLE memory_revisions (record_id TEXT NOT NULL REFERENCES memory_records(id), revision INTEGER NOT NULL, snapshot TEXT NOT NULL,
      author TEXT NOT NULL, changed_at TEXT NOT NULL, operation TEXT NOT NULL, PRIMARY KEY (record_id, revision));
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, parent_session_id TEXT);
    CREATE TABLE memory_chunks (record_id TEXT NOT NULL, revision INTEGER NOT NULL, chunk_index INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY (record_id, revision, chunk_index), FOREIGN KEY (record_id, revision) REFERENCES memory_revisions(record_id, revision));
    CREATE TABLE write_receipts (session_id TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
      result TEXT NOT NULL, PRIMARY KEY (session_id, request_id));
    PRAGMA application_id = ${0x4d4d4350}; PRAGMA user_version = 2;`);
  records.forEach(({ id, category, visibility = 'shared', global = 0, versions }) => {
    const last = versions.at(-1);
    const row = (version, k) => ({ id, directory: space.project, category, title: version.title ?? null, tags: ['Old'],
      visibility: version.global ?? global ? 'shared' : visibility, owner_session_id: visibility === 'personal' && !version.global ? A : null,
      global: Boolean(version.global ?? global), created_by: A, last_writer: A, created_at: '2026-11-01T00:00:00.000Z',
      updated_at: `2026-11-0${k + 1}T00:00:00.000Z`, revision: k + 1, deleted: Boolean(version.deleted) });
    const now = row(last, versions.length - 1);
    db.prepare(`INSERT INTO memory_records (${Object.keys(now).join(', ')}, content) VALUES (${Object.keys(now).map(() => '?').join(', ')}, '""')`)
      .run(...Object.values({ ...now, tags: '["Old"]', global: Number(now.global), deleted: Number(now.deleted) }));
    versions.forEach((version, k) => {
      const was = row(version, k);
      db.prepare('INSERT INTO memory_revisions VALUES (?, ?, ?, ?, ?, ?)').run(id, k + 1, JSON.stringify(was), A, was.updated_at, version.deleted ? 'delete' : k ? 'update' : 'create');
      const data = Buffer.from(version.content, 'utf16le');
      for (let start = 0, chunk = 0; start < data.length; start += 32768, chunk++) {
        db.prepare('INSERT INTO memory_chunks VALUES (?, ?, ?, ?)').run(id, k + 1, chunk, data.subarray(start, start + 32768));
      }
    });
  });
  db.close();
}

const long = `Long \u{1f600} text with \0 inside. ${'caf\u00e9 '.repeat(20000)}end`;
const records = [
  { id: 'r1', category: 'prime_directives', versions: [{ title: 'No Library!', content: 'First.' }, { title: 'No Library!', content: 'Second.' }] },
  { id: 'r2', category: 'project', versions: [{ content: '# Heading\n\nBody line' }] },
  { id: 'r3', category: 'project', versions: [{ title: 'Heading: Body line', content: long }] },
  { id: 'r4', category: 'project', visibility: 'personal', versions: [{ title: 'Mine', content: 'private words' }, { title: 'Mine', content: 'public words', global: 1 }] },
  { id: 'r5', category: 'notes', versions: [{ title: 'Gone', content: 'gone' }, { title: 'Gone', content: 'gone', deleted: 1 }] },
  { id: 'r6', category: 'notes', visibility: 'personal', versions: [{ title: 'Still Mine', content: 'mine only' }] },
];

test('an upgrade keeps every version, date and access rule, and the old file', async (t) => {
  const space = workspace(t);
  oldDatabase(space, records);
  assert.throws(() => openStore(space.database), { code: 'SCHEMA_INCOMPATIBLE', message: /memory-cli migrate/ });
  const { items, backup, migrated } = await migrateDatabase(space.database);
  assert.deepEqual([items, migrated], [6, true]);
  const old = new DatabaseSync(backup, { readOnly: true });
  assert.equal(old.prepare('SELECT count(*) AS n FROM memory_revisions').get().n, 9);
  old.close();
  const store = openStore(space.database);
  t.after(() => store.close());
  const call = (session, tool, args) => { try { return runTool(store, tool, args, { session, dir: space.project }); } catch (error) { return `!${error.code}: ${error.message}`; } };
  assert.match(call(B, 'start', {}), /RULES \(follow these;[\s\S]*- prime-directives\/no-library \[directive, saved \d+d ago\]: No Library![\s\S]*prime-directives\/no-library \(full text\)\n    Second\./);
  assert.match(call(B, 'read', { name: 'prime-directives/no-library', version: 1 }), /First\./);
  assert.match(call(B, 'read', { name: 'project/heading-body-line' }), /Body line/);
  const copied = store.get("SELECT b.data FROM items i JOIN versions v ON v.item = i.id JOIN bodies b ON b.id = v.body WHERE i.name = 'project/heading-body-line-2'").data;
  assert.equal(Buffer.from(copied).toString('utf8'), long);
  assert.match(call(B, 'read', { name: 'project/mine' }), /global[\s\S]*public words/);
  assert.match(call(B, 'read', { name: 'project/mine', version: 1 }), /^!NOT_YOURS/);
  assert.match(call(B, 'read', { name: 'notes/still-mine' }), /^!NOT_FOUND/);
  assert.match(call(A, 'read', { name: 'notes/still-mine' }), /mine only/);
  assert.match(call(B, 'read', { name: 'notes/gone' }), /removed/);
  assert.match(call(B, 'find', { query: 'public words' }), /project\/mine/);
  assert.deepEqual(await migrateDatabase(space.database), { filename: space.database, migrated: false });
});

test('a failed upgrade changes nothing', async (t) => {
  const space = workspace(t);
  oldDatabase(space, records);
  const db = new DatabaseSync(space.database);
  db.exec("DELETE FROM memory_chunks WHERE record_id = 'r6'");
  await assert.rejects(migrateDatabase(space.database), { code: 'DATABASE_ERROR', message: /has no content/ });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_records').get().n, 6);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'items'").get().n, 0);
  db.close();
  assert.equal(readdirSync(path.dirname(space.database)).filter((name) => name.includes('before-v3')).length, 1);
});
