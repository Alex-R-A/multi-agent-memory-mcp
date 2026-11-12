import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('failed revision writes roll back an update or delete without publishing personal data', (t) => {
  const { db, project } = fixture(t);
  const [record] = add(db, project, A, [{ category: 'project', content: 'Private', visibility: 'personal' }]);
  db.exec("CREATE TRIGGER reject_revision BEFORE INSERT ON memory_revisions WHEN NEW.operation != 'create' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  assert.throws(() => runOperation(db, 'update_memory', {
    directory: project, session_id: A, record_id: record.record_id, expected_revision: 1,
    changes: { content: 'Published', global: true },
  }), isError('DATABASE_ERROR'));
  assert.throws(() => runOperation(db, 'delete_memory', {
    directory: project, session_id: A, record_id: record.record_id, expected_revision: 1,
  }), isError('DATABASE_ERROR'));
  const current = runOperation(db, 'read_memory', { directory: project, session_id: A, record_id: record.record_id });
  assert.equal(current.content, 'Private');
  assert.equal(current.revision, 1);
  assert.equal(current.visibility, 'personal');
  assert.throws(() => runOperation(db, 'read_memory', { directory: project, session_id: B, record_id: record.record_id }), isError('NOT_FOUND_OR_INACCESSIBLE'));
  assert.deepEqual(runOperation(db, 'list_revisions', { directory: project, session_id: A, record_id: record.record_id }).items.map((item) => item.revision), [1]);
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

test('parent segments after symlinks use physical paths for records and databases', (t) => {
  const { db, project, sibling } = fixture(t);
  const target = path.join(sibling, 'child');
  mkdirSync(target);
  const link = path.join(project, 'linked');
  symlinkSync(target, link, 'dir');
  const physicalParent = `${link}${path.sep}..`;
  const [record] = add(db, physicalParent, A, [{ category: 'project', content: 'Physical' }]);
  assert.equal(record.source_directory, realpathSync.native(sibling));
  assert.equal(runOperation(db, 'get_context', { directory: sibling }).items[0].record_id, record.record_id);

  const databasePath = `${physicalParent}${path.sep}routed.sqlite`;
  assert.equal(initializeDatabase(databasePath).database_path, path.join(realpathSync.native(sibling), 'routed.sqlite'));
  const opened = openDatabase(databasePath);
  assert.equal(opened.databasePath, path.join(realpathSync.native(sibling), 'routed.sqlite'));
  opened.db.close();

  const removed = path.join(sibling, 'removed');
  mkdirSync(removed);
  const [missing] = add(db, removed, A, [{ category: 'project', content: 'Before' }]);
  rmSync(removed, { recursive: true });
  runOperation(db, 'update_memory', {
    directory: `${physicalParent}${path.sep}removed`, session_id: A, record_id: missing.record_id,
    expected_revision: 1, changes: { content: 'After' },
  });
  assert.throws(() => runOperation(db, 'update_memory', {
    directory: `${physicalParent}${path.sep}absent${path.sep}..${path.sep}removed`, session_id: A,
    record_id: missing.record_id, expected_revision: 2, changes: { content: 'Wrong' },
  }), isError('DIRECTORY_ERROR'));
  assert.equal(runOperation(db, 'read_memory', { directory: removed, record_id: missing.record_id }).content, 'After');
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

test('small reads do not load every large body or expand an entire body into characters', (t) => {
  const { db, database, project } = fixture(t);
  const records = add(db, project, A, Array.from({ length: 6 }, (_, index) => ({
    category: 'project', content: String(index).repeat(7 * 1024 * 1024), tags: ['lookup'],
  })));
  const script = `
    const { openDatabase, runOperation } = await import(process.argv[1]);
    const connection = openDatabase(process.argv[2]);
    const directory = process.argv[3];
    const list = runOperation(connection.db, 'list_memories', { directory, tag: 'lookup', limit: 1 });
    const context = runOperation(connection.db, 'get_context', { directory, max_items: 1, max_content_chars: 1 });
    const read = runOperation(connection.db, 'read_memory', { directory, record_id: process.argv[4], max_chars: 1 });
    process.stdout.write(JSON.stringify({ list: list.items.length, context: context.items[0].content,
      content: read.content, has_next: Boolean(read.next_cursor) }));
    connection.db.close();
  `;
  const child = spawnSync(process.execPath, [
    '--max-old-space-size=48', '--input-type=module', '-e', script,
    new URL('../src/memory.js', import.meta.url).href, database, project, records[0].record_id,
  ], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { list: 1, context: '0', content: '0', has_next: true });
});

test('memory bodies preserve embedded nulls and unpaired surrogate code units', (t) => {
  const { db, project } = fixture(t);
  const original = 'before\u0000middle\ud800after\u{1f642}\udc00';
  const updated = '\u0000updated\udc00';
  const [record] = add(db, project, A, [{ category: 'project', content: original }]);
  assert.equal(runOperation(db, 'read_memory', { directory: project, record_id: record.record_id }).content, original);
  let cursor;
  const characters = Array.from(original);
  for (const [index, character] of characters.entries()) {
    const page = runOperation(db, 'read_memory', { directory: project, record_id: record.record_id, max_chars: 1, cursor });
    assert.equal(page.content, character);
    if (index + 1 === characters.length) assert.equal(page.next_cursor, null);
    else assert.ok(page.next_cursor);
    cursor = page.next_cursor ?? undefined;
  }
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

test('personal context and lists prioritize the latest write even when timestamps tie', (t) => {
  const { db, project } = fixture(t);
  const [first, second] = add(db, project, A, [
    { category: 'project', content: 'First', visibility: 'personal' },
    { category: 'project', content: 'Second', visibility: 'personal' },
  ]);
  assert.equal(runOperation(db, 'get_context', { directory: project, session_id: A, max_items: 1 }).items[0].record_id, second.record_id);
  runOperation(db, 'update_memory', {
    directory: project, session_id: A, record_id: first.record_id, expected_revision: 1, changes: { content: 'First updated' },
  });
  db.exec("UPDATE memory_records SET updated_at = '2026-01-01T00:00:00.000Z'");
  assert.equal(runOperation(db, 'get_context', { directory: project, session_id: A, max_items: 1 }).items[0].record_id, first.record_id);
  assert.equal(runOperation(db, 'list_memories', { directory: project, session_id: A, limit: 1 }).items[0].record_id, first.record_id);
});

test('list cursors from the previous ordering are rejected instead of silently returning the wrong page', (t) => {
  const { db, project } = fixture(t);
  add(db, project, A, [
    { category: 'project', content: 'First' },
    { category: 'project', content: 'Second' },
  ]);
  const oldRequest = {
    requestedDirectory: realpathSync.native(project), sessionId: A, scope: 'ancestors', categories: null,
    tag: null, visibility: 'all', includeDeleted: false, limit: 1,
  };
  const oldKey = createHash('sha256').update(JSON.stringify(oldRequest)).digest('hex');
  const oldCursor = Buffer.from(JSON.stringify({ key: oldKey, offset: 1 })).toString('base64url');
  assert.throws(() => runOperation(db, 'list_memories', {
    directory: project, session_id: A, limit: 1, cursor: oldCursor,
  }), isError('INVALID_ARGUMENT'));
  const first = runOperation(db, 'list_memories', { directory: project, session_id: A, limit: 1 });
  const second = runOperation(db, 'list_memories', { directory: project, session_id: A, limit: 1, cursor: first.next_cursor });
  assert.notEqual(first.items[0].record_id, second.items[0].record_id);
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

test('context and list body reads stay in the same snapshot as their metadata', (t) => {
  const { db, database, project } = fixture(t);
  db.exec('PRAGMA journal_mode = WAL');
  const [record] = add(db, project, A, [{ category: 'project', content: 'First' }]);
  const peer = openDatabase(database);
  const originalPrepare = db.prepare.bind(db);
  let nextRevision = 1;
  let interleaved = 0;
  db.prepare = (sql) => {
    const statement = originalPrepare(sql);
    if (sql !== 'SELECT content FROM memory_records WHERE id = ?') return statement;
    return {
      get(...args) {
        runOperation(peer.db, 'update_memory', {
          directory: project, session_id: A, record_id: record.record_id, expected_revision: nextRevision,
          changes: { content: nextRevision === 1 ? 'Second' : 'Third' },
        });
        nextRevision++;
        interleaved++;
        return statement.get(...args);
      },
    };
  };
  let context;
  let list;
  try {
    context = runOperation(db, 'get_context', { directory: project });
    list = runOperation(db, 'list_memories', { directory: project });
  } finally {
    db.prepare = originalPrepare;
    peer.db.close();
  }
  assert.equal(interleaved, 2);
  assert.equal(context.items[0].revision, 1);
  assert.equal(context.items[0].content, 'First');
  assert.equal(list.items[0].revision, 2);
  assert.equal(list.items[0].excerpt, 'Second');
  const current = runOperation(db, 'read_memory', { directory: project, record_id: record.record_id });
  assert.equal(current.revision, 3);
  assert.equal(current.content, 'Third');
});

test('an existing connection refuses an incompatible schema for reads and writes', (t) => {
  const { db, project } = fixture(t);
  db.exec('PRAGMA user_version = 2');
  assert.throws(() => runOperation(db, 'get_context', { directory: project, session_id: A }), isError('SCHEMA_INCOMPATIBLE'));
  assert.throws(() => add(db, project, A, [{ category: 'project', content: 'New' }]), isError('SCHEMA_INCOMPATIBLE'));
});
