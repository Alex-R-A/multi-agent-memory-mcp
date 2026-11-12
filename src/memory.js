import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BodyError, copyBody, migrateLegacyBody, readBody, writeBody } from './bodies.js';

export const SERVER_INFO = { name: 'memoria-maxima-mcp', version: '0.2.0' };
const APPLICATION_ID = 0x4d4d4350;
const SCHEMA_VERSION = 2;
const databasePaths = new WeakMap();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORT_TABLES = `
  CREATE TABLE memory_chunks (
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    chunk_index INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (record_id, revision, chunk_index),
    FOREIGN KEY (record_id, revision) REFERENCES memory_revisions(record_id, revision)
  );
  CREATE TABLE write_receipts (
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL,
    PRIMARY KEY (session_id, request_id)
  );
`;

export class MemoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

function invalid(message) {
  throw new MemoryError('INVALID_ARGUMENT', message);
}

function object(value, name, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${name} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`Unknown ${name} field: ${key}`);
  }
  return value;
}

function text(value, name, maxLength = Infinity) {
  if (typeof value !== 'string' || value.trim().length === 0) invalid(`${name} must be a nonempty string`);
  if (value.length > maxLength) invalid(`${name} must be at most ${maxLength} UTF-16 code units`);
  return value;
}

function metadataText(value, name, maxLength) {
  text(value, name, maxLength);
  if (value.includes('\0') || !value.isWellFormed()) invalid(`${name} contains an unsupported character`);
  return value;
}

function uuid(value, name, required = true) {
  if (value === undefined && !required) return null;
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) invalid(`${name} must be a UUID`);
  return value.toLowerCase();
}

function positiveInteger(value, name, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    invalid(`${name} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function boolean(value, name, fallback = false) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') invalid(`${name} must be a boolean`);
  return value;
}

function absolute(value, name) {
  text(value, name);
  if (!path.isAbsolute(value)) invalid(`${name} must be an absolute path`);
  return value;
}

function directory(value, allowMissing = false) {
  const supplied = absolute(value, 'directory');
  let current = supplied;
  const missing = [];
  while (true) {
    try {
      const resolved = realpathSync.native(current);
      if (!statSync(resolved).isDirectory()) invalid('directory must be a directory');
      return path.join(resolved, ...missing);
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT' && path.dirname(current) !== current) {
        if (path.basename(current) === '..') throw new MemoryError('DIRECTORY_ERROR', `Cannot access directory: ${supplied}`);
        missing.unshift(path.basename(current));
        current = path.dirname(current);
        continue;
      }
      if (error instanceof MemoryError) throw error;
      throw new MemoryError('DIRECTORY_ERROR', `Cannot access directory: ${supplied}`);
    }
  }
}

function isWithin(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function tags(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) invalid('tags must be an array of at most 50 strings');
  const result = [];
  const seen = new Set();
  for (const tag of value) {
    text(tag, 'tag', 128);
    const key = tag.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(tag);
    }
  }
  return result;
}

function title(value) {
  if (value === undefined || value === null) return null;
  return metadataText(value, 'title', 512);
}

function databaseError(error) {
  if (error instanceof MemoryError) return error;
  if (error instanceof BodyError) return new MemoryError(error.code, error.message);
  if (/\b(?:locked|busy)\b/i.test(error.message)) {
    return new MemoryError('DATABASE_BUSY', 'The database is busy');
  }
  return new MemoryError('DATABASE_ERROR', error.message);
}

export function resolveDatabasePath(explicit) {
  const configured = explicit ?? process.env.MEMORY_MCP_DATABASE ?? path.join(homedir(), '.memory-mcp', 'memory.sqlite3');
  return absolute(configured, 'database path');
}

export function initializeDatabase(databasePath) {
  const filename = resolveDatabasePath(databasePath);
  let descriptor;
  try {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    descriptor = openSync(filename, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new MemoryError('DATABASE_EXISTS', 'Database path already exists');
    throw databaseError(error);
  }
  closeSync(descriptor);
  let db;
  try {
    db = new DatabaseSync(filename, { timeout: 5000 });
    db.exec(`
      PRAGMA foreign_keys = ON;
      BEGIN IMMEDIATE;
      CREATE TABLE memory_records (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        directory TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        title TEXT,
        tags TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('shared', 'personal')),
        owner_session_id TEXT,
        global INTEGER NOT NULL CHECK (global IN (0, 1)),
        created_by TEXT NOT NULL,
        last_writer TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL,
        deleted INTEGER NOT NULL CHECK (deleted IN (0, 1))
      );
      CREATE TABLE memory_revisions (
        record_id TEXT NOT NULL REFERENCES memory_records(id),
        revision INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        author TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        operation TEXT NOT NULL,
        PRIMARY KEY (record_id, revision)
      );
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        parent_session_id TEXT
      );
      ${SUPPORT_TABLES}
      PRAGMA application_id = ${APPLICATION_ID};
      PRAGMA user_version = ${SCHEMA_VERSION};
      COMMIT;
    `);
  } catch (error) {
    if (db) {
      try { db.exec('ROLLBACK'); } catch { /* No transaction remains. */ }
    }
    throw databaseError(error);
  } finally {
    db?.close();
  }
  return { database_path: realpathSync.native(filename), schema_version: SCHEMA_VERSION };
}

function connectDatabase(databasePath) {
  const filename = resolveDatabasePath(databasePath);
  let actualPath;
  try {
    actualPath = realpathSync.native(filename);
    if (!statSync(actualPath).isFile()) throw new MemoryError('DATABASE_ERROR', `Database path is not a regular file: ${filename}`);
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    if (error.code === 'ENOENT') throw new MemoryError('DATABASE_NOT_FOUND', `Database does not exist: ${filename}`);
    throw new MemoryError('DATABASE_ERROR', `Cannot access database path: ${filename} (${error.code ?? 'unknown error'})`);
  }
  let db;
  try {
    db = new DatabaseSync(actualPath, { timeout: 5000 });
    db.exec('PRAGMA foreign_keys = ON');
    const applicationId = db.prepare('PRAGMA application_id').get().application_id;
    if (applicationId !== APPLICATION_ID) {
      throw new MemoryError('SCHEMA_INCOMPATIBLE', 'Database is not a compatible memory database');
    }
    databasePaths.set(db, actualPath);
    return { db, databasePath: actualPath };
  } catch (error) {
    db?.close();
    throw databaseError(error);
  }
}

export function openDatabase(databasePath) {
  const connection = connectDatabase(databasePath);
  try {
    const version = connection.db.prepare('PRAGMA user_version').get().user_version;
    if (version !== SCHEMA_VERSION) {
      throw new MemoryError('SCHEMA_INCOMPATIBLE', version === 1
        ? 'Database requires migration with memory-cli migrate' : 'Database is not a compatible memory database');
    }
    return connection;
  } catch (error) {
    connection.db.close();
    throw databaseError(error);
  }
}

export function migrateDatabase(databasePath) {
  const { db, databasePath: actualPath } = connectDatabase(databasePath);
  let active = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    active = true;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version === SCHEMA_VERSION) {
      db.exec('COMMIT');
      active = false;
      return { database_path: actualPath, schema_version: version, migrated: false };
    }
    if (version !== 1) throw new MemoryError('SCHEMA_INCOMPATIBLE', 'Database cannot be migrated by this version');
    const inconsistent = db.prepare(`SELECT m.id FROM memory_records AS m
      LEFT JOIN memory_revisions AS r ON r.record_id = m.id AND r.revision = m.revision
      WHERE r.record_id IS NULL OR json_type(m.content, '$') IS NOT 'text'
        OR json_type(r.snapshot, '$.content') IS NOT 'text'
        OR CAST(json_extract(m.content, '$') AS BLOB) != CAST(json_extract(r.snapshot, '$.content') AS BLOB)
      LIMIT 1`).get();
    if (inconsistent) throw new MemoryError('DATABASE_ERROR', 'Current record and revision content do not match');
    db.exec(`${SUPPORT_TABLES} CREATE TEMP TABLE memory_migration_buffer (data BLOB NOT NULL)`);
    const select = db.prepare('SELECT rowid, record_id, revision FROM memory_revisions WHERE rowid > ? ORDER BY rowid LIMIT 1');
    const strip = db.prepare("UPDATE memory_revisions SET snapshot = json_remove(snapshot, '$.content') WHERE record_id = ? AND revision = ?");
    let after = 0;
    for (let row = select.get(after); row; row = select.get(after)) {
      migrateLegacyBody(db, row.record_id, row.revision);
      strip.run(row.record_id, row.revision);
      after = row.rowid;
    }
    db.exec(`UPDATE memory_records SET content = '""'; DROP TABLE temp.memory_migration_buffer;
      PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`);
    active = false;
    return { database_path: actualPath, schema_version: SCHEMA_VERSION, migrated: true };
  } catch (error) {
    if (active) {
      try { db.exec('ROLLBACK'); } catch { /* No transaction remains. */ }
    }
    throw databaseError(error);
  } finally {
    db.close();
  }
}

function write(db, callback, receipt = null) {
  let active = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    active = true;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version !== SCHEMA_VERSION) throw new MemoryError('SCHEMA_INCOMPATIBLE', 'Database schema changed');
    let result;
    const prior = receipt && db.prepare('SELECT operation, fingerprint, result FROM write_receipts WHERE session_id = ? AND request_id = ?')
      .get(receipt.sessionId, receipt.requestId);
    if (prior) {
      if (prior.operation !== receipt.operation || prior.fingerprint !== receipt.fingerprint) {
        throw new MemoryError('REQUEST_ID_CONFLICT', 'Request ID was already used for a different operation');
      }
      result = JSON.parse(prior.result);
    } else {
      result = callback();
      if (receipt) db.prepare(`INSERT INTO write_receipts (session_id, request_id, operation, fingerprint, result)
        VALUES (?, ?, ?, ?, ?)`).run(receipt.sessionId, receipt.requestId, receipt.operation, receipt.fingerprint, JSON.stringify(result));
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (active) {
      try { db.exec('ROLLBACK'); } catch { /* No transaction remains. */ }
    }
    throw databaseError(error);
  }
}

function read(db, callback) {
  let active = false;
  try {
    db.exec('BEGIN');
    active = true;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version !== SCHEMA_VERSION) throw new MemoryError('SCHEMA_INCOMPATIBLE', 'Database schema changed');
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (active) {
      try { db.exec('ROLLBACK'); } catch { /* No transaction remains. */ }
    }
    throw databaseError(error);
  }
}

function fromRow(row) {
  return {
    ...row,
    ...('content' in row ? { content: JSON.parse(row.content) } : {}),
    tags: JSON.parse(row.tags),
    global: Boolean(row.global),
    deleted: Boolean(row.deleted),
  };
}

function snapshot(db, record, author, operation) {
  const state = { ...record };
  delete state.content;
  delete state.change_sequence;
  db.prepare(`INSERT INTO memory_revisions
    (record_id, revision, snapshot, author, changed_at, operation) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(record.id, record.revision, JSON.stringify(state), author, record.updated_at, operation);
}

function owners(db, sessionId) {
  if (sessionId === null) return [];
  const row = db.prepare('SELECT parent_session_id FROM sessions WHERE session_id = ?').get(sessionId);
  return row?.parent_session_id ? [sessionId, row.parent_session_id] : [sessionId];
}

function canSee(record, permittedOwners) {
  return record.visibility === 'shared' || permittedOwners.includes(record.owner_session_id);
}

function inScope(record, requestedDirectory, scope) {
  if (record.global) return true;
  return scope === 'ancestors'
    ? isWithin(requestedDirectory, record.directory)
    : isWithin(record.directory, requestedDirectory);
}

function visibleRecords(db, requestedDirectory, sessionId, scope, includeDeleted) {
  const permittedOwners = owners(db, sessionId);
  const rows = db.prepare(`SELECT m.sequence, m.id, m.directory, m.category, m.title, m.tags,
    m.visibility, m.owner_session_id, m.global, m.created_by, m.last_writer, m.created_at,
    m.updated_at, m.revision, m.deleted, r.rowid AS change_sequence FROM memory_records AS m
    LEFT JOIN memory_revisions AS r ON r.record_id = m.id AND r.revision = m.revision
    WHERE (m.visibility = 'shared' OR m.owner_session_id = ? OR m.owner_session_id = ?)
      AND (? = 1 OR m.deleted = 0) ORDER BY m.sequence`).all(
    permittedOwners[0] ?? null,
    permittedOwners[1] ?? null,
    includeDeleted ? 1 : 0,
  );
  return rows.map(fromRow).filter((record) => inScope(record, requestedDirectory, scope));
}

function accessibleRecord(db, recordId, requestedDirectory, sessionId, includeDeleted) {
  const row = db.prepare(`SELECT id, directory, visibility, owner_session_id, global, deleted, revision
    FROM memory_records WHERE id = ?`).get(recordId);
  if (!row) throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  const record = row;
  if ((!includeDeleted && record.deleted) || !canSee(record, owners(db, sessionId)) || !inScope(record, requestedDirectory, 'ancestors')) {
    throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  }
  return record;
}

function editableRecord(db, recordId, origin, sessionId, expectedRevision) {
  const row = db.prepare('SELECT * FROM memory_records WHERE id = ?').get(recordId);
  if (!row) throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  const record = fromRow(row);
  if (record.deleted || record.directory !== origin || (record.visibility === 'personal' && record.owner_session_id !== sessionId)) {
    throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  }
  if (record.revision !== expectedRevision) {
    throw new MemoryError('REVISION_CONFLICT', `Current revision is ${record.revision}`);
  }
  return record;
}

function metadata(record) {
  return {
    record_id: record.id,
    source_directory: record.directory,
    category: record.category,
    title: record.title,
    tags: record.tags,
    visibility: record.visibility,
    owner_session_id: record.owner_session_id,
    global: record.global,
    revision: record.revision,
    created_at: record.created_at,
    updated_at: record.updated_at,
    deleted: record.deleted,
  };
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decodeCursor(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) invalid('cursor is invalid');
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid('cursor is invalid');
    return parsed;
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    invalid('cursor is invalid');
  }
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function receiptFor(operation, input, sessionId) {
  if (input.request_id === undefined) return null;
  const requestId = metadataText(input.request_id, 'request_id', 128);
  const args = { ...input, session_id: sessionId };
  delete args.request_id;
  return { operation, sessionId, requestId, fingerprint: fingerprint({ operation, args: canonical(args) }) };
}

function listState(items, identify) {
  const hash = createHash('sha256');
  for (const item of items) hash.update(JSON.stringify(identify(item))).update('\n');
  return hash.digest('hex');
}

function page(items, limit, cursor, key, state) {
  let offset = 0;
  if (cursor !== undefined) {
    const decoded = decodeCursor(cursor);
    if (decoded.key !== key || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0) invalid('cursor does not match this request');
    if (decoded.state !== state) throw new MemoryError('PAGINATION_CHANGED', 'Visible results changed; restart the list');
    offset = decoded.offset;
  }
  const selected = items.slice(offset, offset + limit);
  return {
    items: selected,
    next_cursor: offset + selected.length < items.length ? encodeCursor({ key, state, offset: offset + selected.length }) : null,
  };
}

function fitsResult(db, result, maxBytes) {
  const structured = { ...result, database_path: databasePaths.get(db) ?? '' };
  const payload = {
    content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured,
    resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
  };
  return Buffer.byteLength(JSON.stringify(payload), 'utf8') <= maxBytes;
}

function boundedPage(db, items, limit, cursor, key, state, maxBytes, mapItem, extra = {}) {
  const requested = page(items, limit, cursor, key, state);
  const start = cursor === undefined ? 0 : decodeCursor(cursor).offset;
  const result = (selected, limited = false) => ({
    ...extra,
    items: selected,
    next_cursor: start + selected.length < items.length ? encodeCursor({ key, state, offset: start + selected.length }) : null,
    response_limited: limited,
  });
  const selected = [];
  if (!fitsResult(db, result(selected), maxBytes)) throw new MemoryError('RESPONSE_LIMIT_TOO_SMALL', 'Response limit cannot fit list metadata');
  let limited = false;
  for (const item of requested.items) {
    const mapped = mapItem(item);
    const candidate = [...selected, mapped];
    if (!fitsResult(db, result(candidate), maxBytes)) {
      if (typeof mapped.excerpt === 'string') {
        const characters = Array.from(mapped.excerpt);
        const shortened = (length) => ({ ...mapped, excerpt: characters.slice(0, length).join(''), excerpt_truncated: true });
        if (fitsResult(db, result([...selected, shortened(0)]), maxBytes)) {
          let low = 0;
          let high = characters.length;
          while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (fitsResult(db, result([...selected, shortened(middle)]), maxBytes)) low = middle;
            else high = middle - 1;
          }
          selected.push(shortened(low));
          limited = true;
          break;
        }
      }
      if (selected.length === 0) throw new MemoryError('RESPONSE_LIMIT_TOO_SMALL', 'Response limit cannot fit one list item');
      limited = true;
      break;
    }
    selected.push(candidate[candidate.length - 1]);
  }
  return result(selected, limited);
}

function textPage(value, offset, limit) {
  let start = 0;
  let skipped = 0;
  while (skipped < offset && start < value.length) {
    start += value.codePointAt(start) > 0xffff ? 2 : 1;
    skipped++;
  }
  if (skipped !== offset) invalid('cursor offset is invalid');
  let end = start;
  let length = 0;
  while (length < limit && end < value.length) {
    end += value.codePointAt(end) > 0xffff ? 2 : 1;
    length++;
  }
  return { content: Array.from(value.slice(start, end)).join(''), length, truncated: end < value.length };
}

function newSessionId(input) {
  object(input, 'arguments', []);
  return { session_id: randomUUID() };
}

function registerSession(db, input) {
  object(input, 'arguments', ['session_id', 'parent_session_id']);
  const sessionId = uuid(input.session_id, 'session_id');
  const parentId = uuid(input.parent_session_id, 'parent_session_id', false);
  if (parentId === sessionId) invalid('A session cannot be its own parent');
  return write(db, () => {
    const current = db.prepare('SELECT parent_session_id FROM sessions WHERE session_id = ?').get(sessionId);
    if (current && current.parent_session_id !== parentId) {
      throw new MemoryError('SESSION_CONFLICT', 'Session is already registered with a different parent');
    }
    if (!current) db.prepare('INSERT INTO sessions (session_id, parent_session_id) VALUES (?, ?)').run(sessionId, parentId);
    return { session_id: sessionId, parent_session_id: parentId };
  });
}

function addMemories(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'entries', 'request_id']);
  absolute(input.directory, 'directory');
  const sessionId = uuid(input.session_id, 'session_id');
  if (!Array.isArray(input.entries) || input.entries.length === 0 || input.entries.length > 100) {
    invalid('entries must contain between 1 and 100 records');
  }
  const entries = input.entries.map((entry) => {
    object(entry, 'entry', ['category', 'content', 'title', 'tags', 'visibility', 'global']);
    const visibility = entry.visibility === undefined ? 'shared' : entry.visibility;
    if (visibility !== 'shared' && visibility !== 'personal') invalid('visibility must be shared or personal');
    const global = boolean(entry.global, 'global');
    if (global && visibility === 'personal') invalid('A global record must be shared');
    return {
      category: metadataText(entry.category, 'category', 128),
      content: text(entry.content, 'content'),
      title: title(entry.title),
      tags: tags(entry.tags),
      visibility,
      global,
    };
  });
  return write(db, () => {
    const origin = directory(input.directory);
    const insert = db.prepare(`INSERT INTO memory_records
      (id, directory, category, content, title, tags, visibility, owner_session_id, global,
       created_by, last_writer, created_at, updated_at, revision, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`);
    const result = [];
    for (const entry of entries) {
      const id = randomUUID();
      const now = new Date().toISOString();
      insert.run(id, origin, entry.category, '""', entry.title, JSON.stringify(entry.tags),
        entry.visibility, entry.visibility === 'personal' ? sessionId : null, entry.global ? 1 : 0,
        sessionId, sessionId, now, now);
      const record = fromRow(db.prepare('SELECT * FROM memory_records WHERE id = ?').get(id));
      snapshot(db, record, sessionId, 'create');
      writeBody(db, id, record.revision, entry.content);
      result.push(metadata(record));
    }
    return { items: result };
  }, receiptFor('add_memories', input, sessionId));
}

function listMemories(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'directory_scope', 'categories', 'tag', 'visibility', 'personal_owner', 'include_deleted', 'limit', 'cursor', 'max_response_bytes']);
  const requestedDirectory = directory(input.directory);
  const sessionId = uuid(input.session_id, 'session_id', false);
  const tag = input.tag === undefined ? null : text(input.tag, 'tag', 128);
  const scope = input.directory_scope === undefined ? (tag === null ? 'ancestors' : 'descendants') : input.directory_scope;
  if (scope !== 'ancestors' && scope !== 'descendants') invalid('directory_scope must be ancestors or descendants');
  const visibility = input.visibility === undefined ? 'all' : input.visibility;
  if (!['all', 'shared', 'personal'].includes(visibility)) invalid('visibility must be all, shared, or personal');
  const owner = input.personal_owner;
  if (owner !== undefined && (!['own', 'parent'].includes(owner) || sessionId === null || visibility === 'shared')) {
    invalid('personal_owner requires a session and personal or all visibility');
  }
  let categories = null;
  if (input.categories !== undefined) {
    if (!Array.isArray(input.categories)) invalid('categories must be an array');
    categories = input.categories.map((category) => text(category, 'category', 128));
  }
  const includeDeleted = boolean(input.include_deleted, 'include_deleted');
  const limit = positiveInteger(input.limit, 'limit', 25, 100);
  const maxBytes = positiveInteger(input.max_response_bytes, 'max_response_bytes', 65536, 262144);
  const parentId = owners(db, sessionId)[1] ?? null;
  const records = visibleRecords(db, requestedDirectory, sessionId, scope, includeDeleted)
    .filter((record) => visibility === 'all' || record.visibility === visibility)
    .filter((record) => owner === undefined || (record.visibility === 'personal' && record.owner_session_id === (owner === 'own' ? sessionId : parentId)))
    .filter((record) => categories === null || categories.includes(record.category))
    .filter((record) => tag === null || record.tags.some((value) => value.toUpperCase() === tag.toUpperCase()))
    .sort((a, b) => b.change_sequence - a.change_sequence);
  const key = fingerprint({ requestedDirectory, sessionId, scope, categories, tag: tag?.toUpperCase() ?? null,
    visibility, owner, includeDeleted, limit, maxBytes, order: 'revision_sequence_v3' });
  const state = listState(records, (record) => [record.id, record.revision]);
  return boundedPage(db, records, limit, input.cursor, key, state, maxBytes, (record) => {
    if (tag !== null) return metadata(record);
    const excerpt = readBody(db, record.id, record.revision, 0, null, 180);
    return { ...metadata(record), excerpt: excerpt.content, excerpt_truncated: excerpt.position !== null };
  }, { directory_scope: scope });
}

function readMemory(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'revision', 'max_chars', 'cursor', 'include_deleted', 'max_response_bytes']);
  const requestedDirectory = directory(input.directory, true);
  const sessionId = uuid(input.session_id, 'session_id', false);
  const recordId = uuid(input.record_id, 'record_id');
  const includeDeleted = boolean(input.include_deleted, 'include_deleted');
  const maxChars = positiveInteger(input.max_chars, 'max_chars', 4096, 32768);
  const maxBytes = positiveInteger(input.max_response_bytes, 'max_response_bytes', 65536, 262144);
  const current = accessibleRecord(db, recordId, requestedDirectory, sessionId, includeDeleted);
  let revision = input.revision === undefined ? current.revision : positiveInteger(input.revision, 'revision', 1, Number.MAX_SAFE_INTEGER);
  let offset = 0;
  let position = null;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(input.cursor);
    if (decoded.record_id !== recordId || !Number.isSafeInteger(decoded.revision) || decoded.revision < 1 ||
        !Number.isSafeInteger(decoded.offset) || decoded.offset < 0 ||
        (input.revision !== undefined && decoded.revision !== revision)) invalid('cursor does not match this record');
    revision = decoded.revision;
    offset = decoded.offset;
    if (decoded.chunk_index !== undefined || decoded.unit_offset !== undefined) {
      if (!Number.isSafeInteger(decoded.chunk_index) || decoded.chunk_index < 0 ||
          !Number.isSafeInteger(decoded.unit_offset) || decoded.unit_offset < 0) invalid('cursor does not match this record');
      position = { chunk_index: decoded.chunk_index, unit_offset: decoded.unit_offset };
    }
  }
  const row = db.prepare('SELECT snapshot FROM memory_revisions WHERE record_id = ? AND revision = ?').get(recordId, revision);
  if (!row) throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  const record = JSON.parse(row.snapshot);
  if (!canSee(record, owners(db, sessionId)) || !inScope(record, requestedDirectory, 'ancestors')) {
    throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  }
  const result = (length, limited = false) => {
    const page = readBody(db, recordId, revision, offset, position, length);
    return {
      ...metadata(record),
      content: page.content,
      next_cursor: page.position ? encodeCursor({ record_id: recordId, revision, offset: offset + page.length, ...page.position }) : null,
      response_limited: limited,
    };
  };
  const full = result(maxChars);
  if (fitsResult(db, full, maxBytes)) return full;
  let low = 1;
  let high = Array.from(full.content).length;
  if (high === 0 || !fitsResult(db, result(low), maxBytes)) {
    throw new MemoryError('RESPONSE_LIMIT_TOO_SMALL', 'Response limit cannot fit record metadata and one character');
  }
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fitsResult(db, result(middle), maxBytes)) low = middle;
    else high = middle - 1;
  }
  return result(low, true);
}

function updateMemory(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'expected_revision', 'changes', 'request_id']);
  absolute(input.directory, 'directory');
  const sessionId = uuid(input.session_id, 'session_id');
  const recordId = uuid(input.record_id, 'record_id');
  const expected = positiveInteger(input.expected_revision, 'expected_revision', undefined, Number.MAX_SAFE_INTEGER);
  if (expected === undefined) invalid('expected_revision is required');
  const changes = object(input.changes, 'changes', ['content', 'title', 'tags', 'global']);
  if (Object.keys(changes).length === 0) invalid('changes must contain at least one field');
  if ('content' in changes) text(changes.content, 'content');
  if ('title' in changes) title(changes.title);
  const nextTags = 'tags' in changes ? tags(changes.tags) : null;
  if ('global' in changes) boolean(changes.global, 'global');
  return write(db, () => {
    const origin = directory(input.directory, true);
    const record = editableRecord(db, recordId, origin, sessionId, expected);
    const global = 'global' in changes ? changes.global : record.global;
    const visibility = global ? 'shared' : record.visibility;
    db.prepare(`UPDATE memory_records SET title = ?, tags = ?, global = ?, visibility = ?,
      owner_session_id = ?, last_writer = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`)
      .run('title' in changes ? changes.title : record.title,
        JSON.stringify(nextTags ?? record.tags), global ? 1 : 0, visibility,
        visibility === 'personal' ? record.owner_session_id : null, sessionId, new Date().toISOString(), recordId);
    const updated = fromRow(db.prepare('SELECT * FROM memory_records WHERE id = ?').get(recordId));
    snapshot(db, updated, sessionId, 'update');
    if ('content' in changes) writeBody(db, recordId, updated.revision, changes.content);
    else copyBody(db, recordId, record.revision, updated.revision);
    return metadata(updated);
  }, receiptFor('update_memory', input, sessionId));
}

function deleteMemory(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'expected_revision', 'request_id']);
  absolute(input.directory, 'directory');
  const sessionId = uuid(input.session_id, 'session_id');
  const recordId = uuid(input.record_id, 'record_id');
  const expected = positiveInteger(input.expected_revision, 'expected_revision', undefined, Number.MAX_SAFE_INTEGER);
  if (expected === undefined) invalid('expected_revision is required');
  return write(db, () => {
    const origin = directory(input.directory, true);
    const record = editableRecord(db, recordId, origin, sessionId, expected);
    db.prepare('UPDATE memory_records SET deleted = 1, last_writer = ?, updated_at = ?, revision = revision + 1 WHERE id = ?')
      .run(sessionId, new Date().toISOString(), recordId);
    const updated = fromRow(db.prepare('SELECT * FROM memory_records WHERE id = ?').get(recordId));
    snapshot(db, updated, sessionId, 'delete');
    copyBody(db, recordId, record.revision, updated.revision);
    return metadata(updated);
  }, receiptFor('delete_memory', input, sessionId));
}

function listRevisions(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'include_deleted', 'limit', 'cursor', 'max_response_bytes']);
  const requestedDirectory = directory(input.directory, true);
  const sessionId = uuid(input.session_id, 'session_id', false);
  const recordId = uuid(input.record_id, 'record_id');
  const includeDeleted = boolean(input.include_deleted, 'include_deleted');
  const limit = positiveInteger(input.limit, 'limit', 25, 100);
  const maxBytes = positiveInteger(input.max_response_bytes, 'max_response_bytes', 65536, 262144);
  accessibleRecord(db, recordId, requestedDirectory, sessionId, includeDeleted);
  const permittedOwners = owners(db, sessionId);
  const revisions = db.prepare('SELECT revision, snapshot, author, changed_at, operation FROM memory_revisions WHERE record_id = ? ORDER BY revision DESC')
    .all(recordId)
    .filter((row) => {
      const record = JSON.parse(row.snapshot);
      return canSee(record, permittedOwners) && inScope(record, requestedDirectory, 'ancestors');
    })
    .map(({ revision, author, changed_at, operation }) => ({ revision, author, changed_at, operation }));
  const key = fingerprint({ requestedDirectory, sessionId, recordId, includeDeleted, limit, maxBytes, order: 'revision_state_v2' });
  const state = listState(revisions, (item) => item.revision);
  return boundedPage(db, revisions, limit, input.cursor, key, state, maxBytes, (item) => item);
}

function getContext(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'categories', 'max_items', 'max_content_chars', 'max_response_bytes', 'include_ancestors']);
  const requestedDirectory = directory(input.directory);
  const sessionId = uuid(input.session_id, 'session_id', false);
  const maxItems = positiveInteger(input.max_items, 'max_items', 25, 100);
  const maxChars = positiveInteger(input.max_content_chars, 'max_content_chars', 8000, 32768);
  const maxBytes = positiveInteger(input.max_response_bytes, 'max_response_bytes', 65536, 262144);
  const includeAncestors = boolean(input.include_ancestors, 'include_ancestors', true);
  let categories = null;
  if (input.categories !== undefined) {
    if (!Array.isArray(input.categories)) invalid('categories must be an array');
    categories = input.categories.map((category) => text(category, 'category', 128));
  }
  const rank = (record) => {
    if (record.category === 'prime_directives') return 0;
    if (record.category === 'user_instructions') return 1;
    if (record.visibility === 'personal' && record.owner_session_id === sessionId) return 2;
    if (record.visibility === 'personal') return 3;
    if (record.category === 'project' || record.category === 'environment') return 4;
    return 5;
  };
  const distance = (record) => record.global
    ? Number.MAX_SAFE_INTEGER
    : path.relative(record.directory, requestedDirectory).split(path.sep).filter(Boolean).length;
  const records = visibleRecords(db, requestedDirectory, sessionId, 'ancestors', false)
    .filter((record) => includeAncestors || record.global || record.directory === requestedDirectory)
    .filter((record) => categories === null || categories.includes(record.category))
    .sort((a, b) => rank(a) - rank(b) || distance(a) - distance(b) ||
      (rank(a) === 2 || rank(a) === 3 ? b.change_sequence - a.change_sequence : a.sequence - b.sequence));
  const items = [];
  let remaining = maxChars;
  let responseLimited = false;
  const result = (candidate, limited = false) => ({
    items: candidate,
    omitted_count: records.length - candidate.length,
    personal_context_available: sessionId !== null,
    response_limited: limited,
  });
  const fits = (candidate) => fitsResult(db, result(candidate), maxBytes);
  if (!fits(items)) throw new MemoryError('RESPONSE_LIMIT_TOO_SMALL', 'Response limit cannot fit context metadata');
  for (const record of records) {
    if (items.length >= maxItems || remaining === 0) break;
    const shownTitle = textPage(record.title ?? '', 0, remaining);
    const shownContent = readBody(db, record.id, record.revision, 0, null, remaining - shownTitle.length);
    const titleChars = Array.from(shownTitle.content);
    const bodyChars = Array.from(shownContent.content);
    const item = (titleCount, bodyCount) => ({
      ...metadata(record),
      title: record.title === null ? null : titleChars.slice(0, titleCount).join(''),
      title_truncated: shownTitle.truncated || titleCount < titleChars.length,
      content: bodyChars.slice(0, bodyCount).join(''),
      truncated: shownContent.position !== null || bodyCount < bodyChars.length,
    });
    const canFit = (titleCount, bodyCount) => fits([...items, item(titleCount, bodyCount)]);
    if (!canFit(0, 0)) { responseLimited = true; break; }
    const prefix = (length, test) => {
      let low = 0;
      let high = length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (test(middle)) low = middle;
        else high = middle - 1;
      }
      return low;
    };
    const titleCount = prefix(titleChars.length, (count) => canFit(count, 0));
    const bodyCount = titleCount === titleChars.length ? prefix(bodyChars.length, (count) => canFit(titleCount, count)) : 0;
    items.push(item(titleCount, bodyCount));
    remaining -= titleCount + bodyCount;
    if (titleCount < titleChars.length || bodyCount < bodyChars.length) { responseLimited = true; break; }
  }
  return result(items, responseLimited);
}

export function runOperation(db, operation, input) {
  const args = input === undefined ? {} : input;
  switch (operation) {
    case 'new_session_id': return newSessionId(args);
    case 'register_session': return registerSession(db, args);
    case 'add_memories': return addMemories(db, args);
    case 'list_memories': return read(db, () => listMemories(db, args));
    case 'read_memory': return read(db, () => readMemory(db, args));
    case 'update_memory': return updateMemory(db, args);
    case 'delete_memory': return deleteMemory(db, args);
    case 'list_revisions': return read(db, () => listRevisions(db, args));
    case 'get_context': return read(db, () => getContext(db, args));
    default: throw new MemoryError('UNKNOWN_OPERATION', `Unknown operation: ${operation}`);
  }
}
