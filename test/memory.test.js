import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initializeDatabase, openDatabase, runOperation } from '../src/memory.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-test-'));
  const project = path.join(root, 'project');
  const child = path.join(project, 'src');
  const nested = path.join(child, 'nested');
  const sibling = path.join(root, 'project2');
  for (const directory of [nested, sibling]) mkdirSync(directory, { recursive: true });
  const database = path.join(root, 'memory.sqlite3');
  initializeDatabase(database);
  const connection = openDatabase(database);
  t.after(() => {
    connection.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, child, nested, sibling, database, db: connection.db };
}

function add(db, directory, sessionId, entries) {
  return runOperation(db, 'add_memories', { directory, session_id: sessionId, entries }).items;
}

function isError(code) {
  return (error) => error.code === code;
}

test('initialization refuses an existing file and ordinary opens never create one', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-init-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const existing = path.join(root, 'existing.sqlite3');
  const missing = path.join(root, 'missing.sqlite3');
  writeFileSync(existing, 'not a database');
  assert.throws(() => initializeDatabase(existing), isError('DATABASE_EXISTS'));
  assert.equal(readFileSync(existing, 'utf8'), 'not a database');
  assert.throws(() => openDatabase(missing), isError('DATABASE_NOT_FOUND'));
  assert.throws(() => openDatabase(path.join(existing, 'nested')), isError('DATABASE_ERROR'));
  assert.throws(() => openDatabase(root), isError('DATABASE_ERROR'));
  assert.throws(() => readFileSync(missing), { code: 'ENOENT' });
});

test('null does not silently select optional argument defaults', (t) => {
  const { db, project } = fixture(t);
  assert.throws(() => runOperation(db, 'new_session_id', null), isError('INVALID_ARGUMENT'));
  assert.throws(() => add(db, project, A, [{ category: 'project', content: 'data', visibility: null }]), isError('INVALID_ARGUMENT'));
  assert.throws(() => runOperation(db, 'list_memories', { directory: project, directory_scope: null }), isError('INVALID_ARGUMENT'));
  assert.throws(() => runOperation(db, 'list_memories', { directory: project, personal_owner: null }), isError('INVALID_ARGUMENT'));
});

test('a batch rolls back all records and revisions if a later insert fails', (t) => {
  const { db, project } = fixture(t);
  db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON memory_records WHEN NEW.category = 'reject' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  assert.throws(() => add(db, project, A, [
    { category: 'prime_directives', content: 'First directive' },
    { category: 'reject', content: 'Second directive' },
  ]), isError('DATABASE_ERROR'));
  assert.equal(db.prepare('SELECT count(*) AS count FROM memory_records').get().count, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM memory_revisions').get().count, 0);
});

test('ancestor inheritance, descendant tags, globals, and pagination exclude unrelated private records', (t) => {
  const { db, project, child, nested, sibling } = fixture(t);
  const [ancestor] = add(db, project, A, [{ category: 'project', content: 'Ancestor' }]);
  const [local] = add(db, child, A, [{ category: 'environment', content: 'Local' }]);
  const [descendant] = add(db, nested, A, [{ category: 'project', content: 'Nested', tags: ['Stra\u00dfe', 'STRASSE', 'two words'] }]);
  add(db, sibling, A, [{ category: 'project', content: 'Sibling', tags: ['strasse'] }]);
  const [global] = add(db, sibling, A, [{ category: 'user_instructions', content: 'Global', global: true }]);
  const [privateRecord] = add(db, project, A, [{ category: 'project', content: 'Secret scratch', visibility: 'personal' }]);

  const visible = runOperation(db, 'list_memories', { directory: child, session_id: B, limit: 100 });
  assert.deepEqual(new Set(visible.items.map((item) => item.record_id)), new Set([ancestor.record_id, local.record_id, global.record_id]));
  assert.ok(!JSON.stringify(visible).includes(privateRecord.record_id));
  assert.ok(!JSON.stringify(visible).includes('Secret scratch'));

  const search = runOperation(db, 'list_memories', { directory: project, session_id: B, tag: 'STRASSE' });
  assert.equal(search.directory_scope, 'descendants');
  assert.deepEqual(search.items.map((item) => item.record_id), [descendant.record_id]);
  assert.deepEqual(search.items[0].tags, ['Stra\u00dfe', 'two words']);
  assert.equal('excerpt' in search.items[0], false);

  const first = runOperation(db, 'list_memories', { directory: child, session_id: B, limit: 1 });
  const second = runOperation(db, 'list_memories', { directory: child, session_id: B, limit: 1, cursor: first.next_cursor });
  assert.notEqual(first.items[0].record_id, second.items[0].record_id);
  assert.throws(() => runOperation(db, 'list_memories', { directory: child, session_id: A, limit: 1, cursor: first.next_cursor }), isError('INVALID_ARGUMENT'));
});

test('directory inheritance follows the physical target of a symlink', (t) => {
  const { db, project, sibling } = fixture(t);
  const link = path.join(project, 'linked');
  symlinkSync(sibling, link, 'dir');
  add(db, project, A, [{ category: 'prime_directives', content: 'Logical parent' }]);
  add(db, sibling, A, [{ category: 'prime_directives', content: 'Physical target' }]);
  const context = runOperation(db, 'get_context', { directory: link });
  assert.deepEqual(context.items.map((item) => item.content), ['Physical target']);
});

test('a child can read permitted parent records but cannot write them', (t) => {
  const { db, project } = fixture(t);
  const [parent] = add(db, project, A, [{ category: 'project', content: 'Parent private', visibility: 'personal' }]);
  const [child] = add(db, project, B, [{ category: 'project', content: 'Child private', visibility: 'personal' }]);
  runOperation(db, 'register_session', { session_id: B, parent_session_id: A });
  assert.equal(runOperation(db, 'read_memory', { directory: project, session_id: B, record_id: parent.record_id }).content, 'Parent private');
  assert.throws(() => runOperation(db, 'read_memory', { directory: project, session_id: A, record_id: child.record_id }), isError('NOT_FOUND_OR_INACCESSIBLE'));
  assert.throws(() => runOperation(db, 'read_memory', { directory: project, session_id: C, record_id: parent.record_id }), isError('NOT_FOUND_OR_INACCESSIBLE'));
  assert.throws(() => runOperation(db, 'update_memory', {
    directory: project, session_id: B, record_id: parent.record_id, expected_revision: 1, changes: { content: 'Changed' },
  }), isError('NOT_FOUND_OR_INACCESSIBLE'));
  const own = runOperation(db, 'list_memories', { directory: project, session_id: B, personal_owner: 'own' });
  assert.deepEqual(own.items.map((item) => item.record_id), [child.record_id]);
  assert.throws(() => runOperation(db, 'register_session', { session_id: B, parent_session_id: C }), isError('SESSION_CONFLICT'));
});

test('read cursors pin revisions, stale edits fail, and deleted history remains readable', (t) => {
  const { db, project } = fixture(t);
  const [record] = add(db, project, A, [{ category: 'project', content: 'A\u{1f642}BC' }]);
  const first = runOperation(db, 'read_memory', { directory: project, record_id: record.record_id, max_chars: 2 });
  const changed = runOperation(db, 'update_memory', {
    directory: project, session_id: B, record_id: record.record_id, expected_revision: 1, changes: { content: 'New content' },
  });
  assert.equal(changed.revision, 2);
  const second = runOperation(db, 'read_memory', { directory: project, record_id: record.record_id, max_chars: 2, cursor: first.next_cursor });
  assert.equal(first.content + second.content, 'A\u{1f642}BC');
  assert.equal(second.revision, 1);
  assert.throws(() => runOperation(db, 'update_memory', {
    directory: project, session_id: A, record_id: record.record_id, expected_revision: 1, changes: { content: 'Stale' },
  }), isError('REVISION_CONFLICT'));
  runOperation(db, 'delete_memory', { directory: project, session_id: A, record_id: record.record_id, expected_revision: 2 });
  assert.throws(() => runOperation(db, 'read_memory', { directory: project, record_id: record.record_id }), isError('NOT_FOUND_OR_INACCESSIBLE'));
  assert.equal(runOperation(db, 'read_memory', { directory: project, record_id: record.record_id, include_deleted: true, revision: 1 }).content, 'A\u{1f642}BC');
  assert.deepEqual(runOperation(db, 'list_revisions', { directory: project, record_id: record.record_id, include_deleted: true }).items.map((item) => item.revision), [3, 2, 1]);
});

test('memory bodies preserve embedded nulls and unpaired surrogate code units', (t) => {
  const { db, project } = fixture(t);
  const original = 'before\u0000middle\ud800after';
  const updated = '\u0000updated\udc00';
  const [record] = add(db, project, A, [{ category: 'project', content: original }]);
  assert.equal(runOperation(db, 'read_memory', { directory: project, record_id: record.record_id }).content, original);
  runOperation(db, 'update_memory', {
    directory: project, session_id: A, record_id: record.record_id, expected_revision: 1, changes: { content: updated },
  });
  assert.equal(runOperation(db, 'read_memory', { directory: project, record_id: record.record_id }).content, updated);
  assert.equal(runOperation(db, 'read_memory', { directory: project, record_id: record.record_id, revision: 1 }).content, original);
  assert.throws(() => add(db, project, A, [{ category: 'invalid\u0000category', content: 'data' }]), isError('INVALID_ARGUMENT'));
  assert.throws(() => add(db, project, A, [{ category: 'project', title: 'bad\ud800', content: 'data' }]), isError('INVALID_ARGUMENT'));
});

test('promoting a personal record to global keeps its earlier revision private', (t) => {
  const { db, project, sibling } = fixture(t);
  const [record] = add(db, project, A, [{ category: 'project', content: 'Private draft', visibility: 'personal' }]);
  const published = runOperation(db, 'update_memory', {
    directory: project, session_id: A, record_id: record.record_id, expected_revision: 1,
    changes: { content: 'Published', global: true },
  });
  assert.equal(published.visibility, 'shared');
  assert.equal(runOperation(db, 'read_memory', { directory: sibling, session_id: B, record_id: record.record_id }).content, 'Published');
  assert.throws(() => runOperation(db, 'read_memory', { directory: project, session_id: B, record_id: record.record_id, revision: 1 }), isError('NOT_FOUND_OR_INACCESSIBLE'));
  assert.deepEqual(runOperation(db, 'list_revisions', { directory: project, session_id: B, record_id: record.record_id }).items.map((item) => item.revision), [2]);
  rmSync(project, { recursive: true });
  const changed = runOperation(db, 'update_memory', {
    directory: project, session_id: B, record_id: record.record_id, expected_revision: 2, changes: { content: 'Still global' },
  });
  assert.equal(changed.revision, 3);
  assert.equal(runOperation(db, 'read_memory', { directory: sibling, record_id: record.record_id }).content, 'Still global');
  assert.equal(runOperation(db, 'read_memory', { directory: project, session_id: A, record_id: record.record_id, revision: 1 }).content, 'Private draft');
  assert.throws(() => runOperation(db, 'read_memory', { directory: project, session_id: B, record_id: record.record_id, revision: 1 }), isError('NOT_FOUND_OR_INACCESSIBLE'));
  assert.deepEqual(runOperation(db, 'list_revisions', { directory: project, session_id: A, record_id: record.record_id }).items.map((item) => item.revision), [3, 2, 1]);
});

test('context prioritizes directives and counts only visible omissions', (t) => {
  const { db, project, child } = fixture(t);
  add(db, project, A, [{ category: 'prime_directives', title: 'P', content: 'ABCD' }]);
  add(db, child, B, [{ category: 'project', content: 'Own', visibility: 'personal' }]);
  add(db, child, A, [{ category: 'project', content: 'Hidden', visibility: 'personal' }]);
  const context = runOperation(db, 'get_context', { directory: child, session_id: B, max_content_chars: 3 });
  assert.equal(context.items.length, 1);
  assert.equal(context.items[0].title, 'P');
  assert.equal(context.items[0].content, 'AB');
  assert.equal(context.items[0].truncated, true);
  assert.equal(context.omitted_count, 1);
  assert.equal(JSON.stringify(context).includes('Hidden'), false);
});

test('context reads one snapshot while another connection registers a parent and writes', (t) => {
  const { db, database, project } = fixture(t);
  db.exec('PRAGMA journal_mode = WAL');
  const [parent] = add(db, project, A, [{ category: 'project', content: 'Parent', visibility: 'personal' }]);
  const peer = openDatabase(database);
  const originalPrepare = db.prepare.bind(db);
  let interleaved = false;
  db.prepare = (sql) => {
    const statement = originalPrepare(sql);
    if (sql !== 'SELECT parent_session_id FROM sessions WHERE session_id = ?' || interleaved) return statement;
    return {
      get(...args) {
        const result = statement.get(...args);
        interleaved = true;
        runOperation(peer.db, 'register_session', { session_id: B, parent_session_id: A });
        add(peer.db, project, A, [{ category: 'project', content: 'New shared' }]);
        return result;
      },
    };
  };
  let context;
  try {
    context = runOperation(db, 'get_context', { directory: project, session_id: B });
  } finally {
    db.prepare = originalPrepare;
    peer.db.close();
  }
  assert.equal(interleaved, true);
  assert.deepEqual(context.items, []);
  const after = runOperation(db, 'get_context', { directory: project, session_id: B });
  assert.deepEqual(new Set(after.items.map((item) => item.content)), new Set(['Parent', 'New shared']));
  assert.ok(after.items.some((item) => item.record_id === parent.record_id));
});

test('an existing connection refuses an incompatible schema for reads and writes', (t) => {
  const { db, project } = fixture(t);
  db.exec('PRAGMA user_version = 2');
  assert.throws(() => runOperation(db, 'get_context', { directory: project, session_id: A }), isError('SCHEMA_INCOMPATIBLE'));
  assert.throws(() => add(db, project, A, [{ category: 'project', content: 'New' }]), isError('SCHEMA_INCOMPATIBLE'));
});
