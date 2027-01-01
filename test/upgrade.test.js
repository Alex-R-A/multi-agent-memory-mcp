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

// Builds a database exactly as version 0.6.1 (schema v3) stored it, before until, for_roles and quote existed.
function v3Database(space) {
  const db = new DatabaseSync(space.database);
  db.exec(`CREATE TABLE items (
      id INTEGER PRIMARY KEY,
      dir TEXT NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      owner TEXT,
      global INTEGER NOT NULL DEFAULT 0 CHECK (global IN (0, 1)),
      kind TEXT NOT NULL CHECK (kind IN ('note', 'decision', 'goal', 'directive', 'instruction', 'file', 'secret')),
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'working', 'done', 'doubtful', 'removed')),
      about TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL,
      size INTEGER NOT NULL,
      position REAL,
      source TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      author TEXT NOT NULL,
      CHECK (owner IS NULL OR global = 0)
    ) STRICT;
    CREATE UNIQUE INDEX items_place ON items(dir, name, ifnull(owner, '')) WHERE state != 'removed';
    CREATE INDEX items_name ON items(name);
    CREATE INDEX items_global ON items(id) WHERE global = 1;
    CREATE INDEX items_removed ON items(dir) WHERE state = 'removed';
    CREATE TABLE bodies (id INTEGER PRIMARY KEY, data BLOB NOT NULL) STRICT;
    CREATE TABLE versions (
      item INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      body INTEGER NOT NULL REFERENCES bodies(id),
      format TEXT NOT NULL CHECK (format IN ('text', 'binary', 'sealed')),
      about TEXT NOT NULL,
      state TEXT NOT NULL,
      owner TEXT,
      why TEXT,
      author TEXT NOT NULL,
      at TEXT NOT NULL,
      call TEXT,
      PRIMARY KEY (item, version)
    ) STRICT;
    CREATE TABLE aliases (
      name TEXT NOT NULL COLLATE NOCASE,
      item INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      PRIMARY KEY (name, item)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE seen (
      who TEXT NOT NULL,
      item INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      day INTEGER NOT NULL,
      PRIMARY KEY (who, item)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX seen_day ON seen(day);
    CREATE TABLE child_keys (
      session TEXT NOT NULL,
      key TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('none', 'shared', 'full')),
      PRIMARY KEY (session, key)
    ) STRICT, WITHOUT ROWID;
    CREATE VIRTUAL TABLE search USING fts5(
      name, about, tags, body, content='', contentless_delete=1, tokenize='porter unicode61'
    );
    PRAGMA application_id = ${0x4d4d4350}; PRAGMA user_version = 3;`);
  const insertItem = db.prepare(`INSERT INTO items (dir, name, owner, global, kind, state, about, tags, version, size, position, source, created_at, updated_at, author)
    VALUES (?, ?, NULL, 0, ?, 'open', ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`);
  const insertBody = db.prepare('INSERT INTO bodies (data) VALUES (?)');
  const insertVersion = db.prepare(`INSERT INTO versions (item, version, body, format, about, state, owner, why, author, at, call)
    VALUES (?, ?, ?, 'text', ?, 'open', NULL, ?, ?, ?, NULL)`);
  const one = String(insertItem.run(space.project, 'note/v3', 'note', 'Version three note', '["old"]', 1, 11, '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', A).lastInsertRowid);
  const b1 = String(insertBody.run(Buffer.from('v3 body one', 'utf8')).lastInsertRowid);
  insertVersion.run(one, 1, b1, 'Version three note', null, A, '2026-12-02T00:00:00.000Z');
  const two = String(insertItem.run(space.project, 'rules/v3', 'directive', 'Rule from v3', '["r"]', 2, 15, '2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z', A).lastInsertRowid);
  const b2 = String(insertBody.run(Buffer.from('old rule body', 'utf8')).lastInsertRowid);
  const b3 = String(insertBody.run(Buffer.from('new rule body', 'utf8')).lastInsertRowid);
  insertVersion.run(two, 1, b2, 'Rule from v3', 'first', A, '2026-12-03T00:00:00.000Z');
  insertVersion.run(two, 2, b3, 'Rule from v3', 'second', A, '2026-12-04T00:00:00.000Z');
  db.prepare('INSERT INTO aliases (name, item) VALUES (?, ?)').run('note/old-name', one);
  db.prepare('INSERT INTO seen (who, item, version, day) VALUES (?, ?, ?, ?)').run(A, one, 1, 20000);
  db.prepare('INSERT INTO seen (who, item, version, day) VALUES (?, ?, ?, ?)').run(A, two, 2, 20000);
  db.prepare('INSERT INTO child_keys (session, key, level) VALUES (?, ?, ?)').run('S', 'k', 'shared');
  const insertSearch = db.prepare('INSERT INTO search (rowid, name, about, tags, body) VALUES (?, ?, ?, ?, ?)');
  insertSearch.run(Number(one), 'note/v3', 'Version three note', 'old', 'v3 body one');
  insertSearch.run(Number(two), 'rules/v3', 'Rule from v3', 'r', 'new rule body');
  db.close();
}

test('a version 3 upgrade keeps every row and version and old items read the same', async (t) => {
  const space = workspace(t);
  v3Database(space);
  assert.throws(() => openStore(space.database), { code: 'SCHEMA_INCOMPATIBLE', message: /memory-cli migrate/ });
  const before = (() => {
    const db = new DatabaseSync(space.database, { readOnly: true });
    const count = (table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    const counts = { items: count('items'), versions: count('versions'), bodies: count('bodies'), aliases: count('aliases'), seen: count('seen'), child_keys: count('child_keys'), search: count('search') };
    db.close();
    return counts;
  })();
  const result = await migrateDatabase(space.database);
  assert.equal(result.migrated, true);
  assert.equal(result.items, 2);
  assert.equal(result.versions, 3);
  assert.equal(result.bodies, 3);
  assert.equal(result.aliases, 1);
  assert.equal(result.seen, 2);
  assert.equal(result.child_keys, 1);
  assert.equal(readdirSync(path.dirname(space.database)).filter((name) => name.includes('before-v4')).length, 1);
  const db = new DatabaseSync(space.database, { readOnly: true });
  const count = (table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  assert.deepEqual({ items: count('items'), versions: count('versions'), bodies: count('bodies'), aliases: count('aliases'), seen: count('seen'), child_keys: count('child_keys'), search: count('search') }, before);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
  assert.equal(db.prepare("SELECT until FROM items WHERE name = 'note/v3'").get().until, null);
  assert.equal(db.prepare("SELECT for_roles FROM items WHERE name = 'rules/v3'").get().for_roles, null);
  assert.equal(db.prepare("SELECT quote FROM versions WHERE item = 1 AND version = 1").get().quote, null);
  db.close();
  const store = openStore(space.database);
  t.after(() => store.close());
  const call = (tool, args) => runTool(store, tool, args, { session: B, dir: space.project });
  const read = call('read', { name: 'note/v3' });
  assert.match(read, /Version three note[\s\S]*v3 body one/);
  assert.match(call('read', { name: 'rules/v3', version: 1 }), /old rule body/);
  assert.match(call('read', { name: 'rules/v3', version: 2 }), /new rule body/);
  assert.equal(store.get("SELECT count(*) AS n FROM versions WHERE item = 2").n, 2);
  assert.deepEqual(await migrateDatabase(space.database), { filename: space.database, migrated: false });
});
