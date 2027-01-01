import { backupDatabase } from './backup.js';
import { ABOUT_LIMIT, connect, fail, MemoryError, SCHEMA, SCHEMA_VERSION, Store } from './database.js';
import { save } from './items.js';
import { clip, firstLine, slug } from './text.js';

const KIND = { prime_directives: 'directive', user_instructions: 'instruction', goals: 'goal' };

function bodyOf(db, record, revision) {
  const chunks = db.prepare('SELECT data FROM memory_chunks WHERE record_id = ? AND revision = ? ORDER BY chunk_index').all(record, revision);
  if (!chunks.length) fail(`Revision ${revision} of record ${record} has no content`, 'DATABASE_ERROR');
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.data))).toString('utf16le').toWellFormed();
}

function convert(db, store) {
  const names = new Set();
  const goalCount = new Map();
  const records = db.prepare('SELECT * FROM memory_records ORDER BY sequence').all();
  for (const record of records) {
    const revisions = db.prepare('SELECT revision, snapshot, author, changed_at, operation FROM memory_revisions WHERE record_id = ? ORDER BY revision').all(record.id);
    if (revisions.length !== record.revision) fail(`Record ${record.id} is missing part of its history`, 'DATABASE_ERROR');
    const topic = slug(record.category) || 'note';
    const base = `${topic}/${slug(record.title ?? firstLine(bodyOf(db, record.id, record.revision), 60)) || record.id.slice(0, 8)}`;
    const key = (name) => `${record.directory}\0${name.toLowerCase()}`;
    let name = base;
    for (let k = 2; names.has(key(name)); k++) name = `${base}-${k}`;
    names.add(key(name));
    const kind = KIND[record.category] ?? 'note';
    const position = kind === 'goal' ? (goalCount.get(record.directory) ?? 0) + 1 : null;
    if (position) goalCount.set(record.directory, position);
    let item = { dir: record.directory, name, kind, position, created_at: record.created_at };
    for (const { revision, snapshot, author, changed_at, operation } of revisions) {
      const was = JSON.parse(snapshot);
      const body = bodyOf(db, record.id, revision);
      item = save(store, { ...item, owner: was.visibility === 'personal' ? was.owner_session_id : null, global: Number(was.global),
        state: was.deleted ? 'removed' : 'open', about: clip(was.title ?? firstLine(body), ABOUT_LIMIT), tags: JSON.stringify(was.tags) },
      body, { why: operation === 'delete' ? 'deleted' : null, author, at: changed_at });
    }
  }
  const { items, versions } = store.get('SELECT (SELECT count(*) FROM items) AS items, (SELECT count(*) FROM versions) AS versions');
  const expected = db.prepare('SELECT count(*) AS n FROM memory_revisions').get().n;
  if (items !== records.length || versions !== expected) fail('The converted records do not add up', 'DATABASE_ERROR');
  return items;
}

const counts = (db) => db.prepare(`SELECT (SELECT count(*) FROM items) AS items, (SELECT count(*) FROM versions) AS versions,
  (SELECT count(*) FROM bodies) AS bodies, (SELECT count(*) FROM aliases) AS aliases, (SELECT count(*) FROM seen) AS seen,
  (SELECT count(*) FROM child_keys) AS child_keys, (SELECT count(*) FROM search) AS search`).get();

export async function migrateDatabase(explicit) {
  const { db, filename, version } = connect(explicit);
  try {
    if (version === SCHEMA_VERSION) return { filename, migrated: false };
    if (version !== 2 && version !== 3) fail(`Only version 2 or 3 databases can be upgraded; this one is version ${version}`, 'SCHEMA_INCOMPATIBLE');
    const saved = await backupDatabase(db, `${filename}.before-v${version === 2 ? 3 : 4}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('PRAGMA user_version').get().user_version !== version) fail('Another process upgraded this database', 'SCHEMA_INCOMPATIBLE');
      if (version === 2) {
        db.exec(SCHEMA);
        const items = convert(db, new Store(db));
        db.exec(`DROP TABLE memory_chunks; DROP TABLE memory_revisions; DROP TABLE memory_records; DROP TABLE sessions;
          DROP TABLE write_receipts; PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`);
        try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* Another connection is open; the database works either way. */ }
        const after = counts(db);
        return { filename, migrated: true, items, ...after, backup: saved };
      }
      const before = counts(db);
      db.exec(`ALTER TABLE items ADD COLUMN until TEXT;
        ALTER TABLE items ADD COLUMN for_roles TEXT;
        ALTER TABLE versions ADD COLUMN quote TEXT;
        CREATE INDEX items_until ON items(until) WHERE until IS NOT NULL;
        PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`);
      try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* Another connection is open; the database works either way. */ }
      const after = counts(db);
      if (JSON.stringify(before) !== JSON.stringify(after)) fail('The upgrade changed the stored counts', 'DATABASE_ERROR');
      return { filename, migrated: true, ...after, backup: saved };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* Nothing to undo. */ }
      throw error instanceof MemoryError ? error : new MemoryError('DATABASE_ERROR', error.message);
    }
  } finally {
    db.close();
  }
}
