import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { migrateDatabase, openDatabase, runOperation } from '../src/memory.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function legacyFixture(t, values = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-v1-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = realpathSync.native(root);
  const filename = path.join(root, 'legacy.sqlite');
  const db = new DatabaseSync(filename);
  db.exec(`
    CREATE TABLE memory_records (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, directory TEXT NOT NULL,
      category TEXT NOT NULL, content TEXT NOT NULL, title TEXT, tags TEXT NOT NULL, visibility TEXT NOT NULL,
      owner_session_id TEXT, global INTEGER NOT NULL, created_by TEXT NOT NULL, last_writer TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL, deleted INTEGER NOT NULL
    );
    CREATE TABLE memory_revisions (
      record_id TEXT NOT NULL REFERENCES memory_records(id), revision INTEGER NOT NULL, snapshot TEXT NOT NULL,
      author TEXT NOT NULL, changed_at TEXT NOT NULL, operation TEXT NOT NULL, PRIMARY KEY (record_id, revision)
    );
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, parent_session_id TEXT);
    PRAGMA application_id = 1296909136;
    PRAGMA user_version = 1;
  `);
  const body = values.body ?? `${'a'.repeat(16383)}\u{1f642}${'b'.repeat(49148)}\u{1f642}\u0000\ud800X\udc00end`;
  const time = '2026-01-01T00:00:00.000Z';
  const first = {
    sequence: 1, id: ID, directory, category: 'project', content: body, title: 'Draft', tags: ['x\u0000y', 'z\ud800'],
    visibility: 'personal', owner_session_id: A, global: false, created_by: A, last_writer: A,
    created_at: time, updated_at: time, revision: 1, deleted: false,
  };
  const current = { ...first, content: values.current ?? 'Published', visibility: 'shared', owner_session_id: null, global: true, revision: 2 };
  db.prepare(`INSERT INTO memory_records (sequence, id, directory, category, content, title, tags, visibility,
    owner_session_id, global, created_by, last_writer, created_at, updated_at, revision, deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(1, ID, directory, current.category, JSON.stringify(current.content), current.title, JSON.stringify(current.tags),
      current.visibility, null, 1, A, A, time, time, 2, 0);
  const insert = db.prepare(`INSERT INTO memory_revisions (record_id, revision, snapshot, author, changed_at, operation)
    VALUES (?, ?, ?, ?, ?, ?)`);
  insert.run(ID, 1, JSON.stringify(first), A, time, 'create');
  insert.run(ID, 2, JSON.stringify(current), A, time, 'update');
  db.prepare('INSERT INTO sessions (session_id, parent_session_id) VALUES (?, ?)').run(B, A);
  return { db, directory, filename, body };
}

test('migration preserves historical bodies, access rules, tags, and old read cursors', (t) => {
  const { db, directory, filename, body } = legacyFixture(t);
  db.close();
  assert.throws(() => openDatabase(filename), (error) => error.code === 'SCHEMA_INCOMPATIBLE');
  const migrated = spawnSync(process.execPath, [cli, 'migrate', '--db', filename], { encoding: 'utf8' });
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.equal(JSON.parse(migrated.stdout).migrated, true);
  assert.equal(migrateDatabase(filename).migrated, false);
  const connection = openDatabase(filename);
  t.after(() => connection.db.close());
  const oldCursor = Buffer.from(JSON.stringify({ record_id: ID, revision: 1, offset: 16383 })).toString('base64url');
  const resumed = runOperation(connection.db, 'read_memory', {
    directory, session_id: B, record_id: ID, max_chars: 3, cursor: oldCursor,
  });
  assert.equal(resumed.content, '\u{1f642}bb');
  let cursor;
  let restored = '';
  for (let count = 0; count < 10; count++) {
    const page = runOperation(connection.db, 'read_memory', { directory, session_id: A, record_id: ID, revision: 1, max_chars: 32768, cursor });
    restored += page.content;
    cursor = page.next_cursor ?? undefined;
    if (cursor === undefined) break;
  }
  assert.equal(cursor, undefined);
  assert.equal(restored, body);
  assert.equal(runOperation(connection.db, 'read_memory', { directory, session_id: C, record_id: ID }).content, 'Published');
  assert.throws(() => runOperation(connection.db, 'read_memory', {
    directory, session_id: C, record_id: ID, revision: 1,
  }), (error) => error.code === 'NOT_FOUND_OR_INACCESSIBLE');
  assert.deepEqual(runOperation(connection.db, 'read_memory', { directory, session_id: A, record_id: ID, revision: 1 }).tags, ['x\u0000y', 'z\ud800']);
  assert.deepEqual(runOperation(connection.db, 'list_revisions', { directory, session_id: A, record_id: ID }).items.map((item) => item.revision), [2, 1]);
});

test('migration preserves every UTF-16 code unit across chunk boundaries', (t) => {
  const body = Array.from({ length: 0x10000 }, (_, value) => String.fromCharCode(value)).join('');
  const { db, directory, filename } = legacyFixture(t, { body });
  db.close();
  migrateDatabase(filename);
  const connection = openDatabase(filename);
  let cursor;
  let restored = '';
  for (let count = 0; count < 100; count++) {
    const page = runOperation(connection.db, 'read_memory', {
      directory, session_id: A, record_id: ID, revision: 1, max_chars: 1000, cursor,
    });
    restored += page.content;
    cursor = page.next_cursor ?? undefined;
    if (cursor === undefined) break;
  }
  connection.db.close();
  assert.equal(cursor, undefined);
  assert.equal(restored, body);
});

test('a failed migration rolls back schema and every converted revision', (t) => {
  const { db, filename, body } = legacyFixture(t);
  db.exec("CREATE TRIGGER reject_migration BEFORE UPDATE OF snapshot ON memory_revisions WHEN OLD.revision = 2 BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  db.close();
  assert.throws(() => migrateDatabase(filename), (error) => error.code === 'DATABASE_ERROR');
  const verify = new DatabaseSync(filename);
  assert.equal(verify.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(verify.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name = 'memory_chunks'").get().count, 0);
  assert.equal(JSON.parse(verify.prepare('SELECT snapshot FROM memory_revisions WHERE record_id = ? AND revision = 1').get(ID).snapshot).content, body);
  verify.close();
});

test('a killed migration leaves the original database readable', async (t) => {
  const { db, filename } = legacyFixture(t, { body: 'a'.repeat(2 * 1024 * 1024), current: 'b'.repeat(12 * 1024 * 1024) });
  db.close();
  const child = spawn(process.execPath, [cli, 'migrate', '--db', filename], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  let killed = false;
  const timer = setInterval(() => {
    try {
      if (statSync(`${filename}-journal`).size > 256 * 1024) {
        killed = child.kill('SIGKILL');
        clearInterval(timer);
      }
    } catch { /* The journal has not appeared yet. */ }
  }, 10);
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 15000);
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  }).finally(() => { clearInterval(timer); clearTimeout(watchdog); });
  assert.equal(killed, true, stderr);
  assert.equal(exit.signal, 'SIGKILL');
  const verify = new DatabaseSync(filename);
  assert.equal(verify.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(verify.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name = 'memory_chunks'").get().count, 0);
  assert.equal(verify.prepare("SELECT length(json_extract(snapshot, '$.content')) AS length FROM memory_revisions WHERE record_id = ? AND revision = 1").get(ID).length, 2 * 1024 * 1024);
  assert.equal(verify.prepare("SELECT length(json_extract(content, '$')) AS length FROM memory_records WHERE id = ?").get(ID).length, 12 * 1024 * 1024);
  verify.close();
});

test('migration rejects inconsistent current and historical content without changing the database', (t) => {
  const { db, filename } = legacyFixture(t);
  db.prepare('UPDATE memory_records SET content = ? WHERE id = ?').run(JSON.stringify('Mismatch'), ID);
  db.close();
  assert.throws(() => migrateDatabase(filename), (error) => error.code === 'DATABASE_ERROR');
  const verify = new DatabaseSync(filename);
  assert.equal(verify.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(JSON.parse(verify.prepare('SELECT content FROM memory_records WHERE id = ?').get(ID).content), 'Mismatch');
  verify.close();
});
