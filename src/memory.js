import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const APPLICATION_ID = 0x4d4d4350;
const SCHEMA_VERSION = 1;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export function openDatabase(databasePath) {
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
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION) {
      throw new MemoryError('SCHEMA_INCOMPATIBLE', 'Database is not a compatible memory database');
    }
    return { db, databasePath: actualPath };
  } catch (error) {
    db?.close();
    throw databaseError(error);
  }
}

function write(db, callback) {
  let active = false;
  try {
    db.exec('BEGIN IMMEDIATE');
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
  db.prepare(`INSERT INTO memory_revisions
    (record_id, revision, snapshot, author, changed_at, operation) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(record.id, record.revision, JSON.stringify(record), author, record.updated_at, operation);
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

function page(items, limit, cursor, key) {
  let offset = 0;
  if (cursor !== undefined) {
    const decoded = decodeCursor(cursor);
    if (decoded.key !== key || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0) invalid('cursor does not match this request');
    offset = decoded.offset;
  }
  const selected = items.slice(offset, offset + limit);
  return {
    items: selected,
    next_cursor: offset + selected.length < items.length ? encodeCursor({ key, offset: offset + selected.length }) : null,
  };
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
  object(input, 'arguments', ['directory', 'session_id', 'entries']);
  const origin = directory(input.directory);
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
    const insert = db.prepare(`INSERT INTO memory_records
      (id, directory, category, content, title, tags, visibility, owner_session_id, global,
       created_by, last_writer, created_at, updated_at, revision, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`);
    const result = [];
    for (const entry of entries) {
      const id = randomUUID();
      const now = new Date().toISOString();
      insert.run(id, origin, entry.category, JSON.stringify(entry.content), entry.title, JSON.stringify(entry.tags),
        entry.visibility, entry.visibility === 'personal' ? sessionId : null, entry.global ? 1 : 0,
        sessionId, sessionId, now, now);
      const record = fromRow(db.prepare('SELECT * FROM memory_records WHERE id = ?').get(id));
      snapshot(db, record, sessionId, 'create');
      result.push(metadata(record));
    }
    return { items: result };
  });
}

function listMemories(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'directory_scope', 'categories', 'tag', 'visibility', 'personal_owner', 'include_deleted', 'limit', 'cursor']);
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
  const parentId = owners(db, sessionId)[1] ?? null;
  const records = visibleRecords(db, requestedDirectory, sessionId, scope, includeDeleted)
    .filter((record) => visibility === 'all' || record.visibility === visibility)
    .filter((record) => owner === undefined || (record.visibility === 'personal' && record.owner_session_id === (owner === 'own' ? sessionId : parentId)))
    .filter((record) => categories === null || categories.includes(record.category))
    .filter((record) => tag === null || record.tags.some((value) => value.toUpperCase() === tag.toUpperCase()))
    .sort((a, b) => b.change_sequence - a.change_sequence);
  const key = fingerprint({ requestedDirectory, sessionId, scope, categories, tag: tag?.toUpperCase() ?? null,
    visibility, owner, includeDeleted, limit, order: 'revision_sequence_v1' });
  const result = page(records, limit, input.cursor, key);
  const body = tag === null ? db.prepare('SELECT content FROM memory_records WHERE id = ?') : null;
  result.items = result.items.map((record) => ({
    ...metadata(record),
    ...(body ? { excerpt: textPage(JSON.parse(body.get(record.id).content), 0, 180).content } : {}),
  }));
  return { ...result, directory_scope: scope };
}

function readMemory(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'revision', 'max_chars', 'cursor', 'include_deleted']);
  const requestedDirectory = directory(input.directory, true);
  const sessionId = uuid(input.session_id, 'session_id', false);
  const recordId = uuid(input.record_id, 'record_id');
  const includeDeleted = boolean(input.include_deleted, 'include_deleted');
  const maxChars = positiveInteger(input.max_chars, 'max_chars', 4096, 32768);
  const current = accessibleRecord(db, recordId, requestedDirectory, sessionId, includeDeleted);
  let revision = input.revision === undefined ? current.revision : positiveInteger(input.revision, 'revision', 1, Number.MAX_SAFE_INTEGER);
  let offset = 0;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(input.cursor);
    if (decoded.record_id !== recordId || !Number.isSafeInteger(decoded.revision) || decoded.revision < 1 ||
        !Number.isSafeInteger(decoded.offset) || decoded.offset < 0 ||
        (input.revision !== undefined && decoded.revision !== revision)) invalid('cursor does not match this record');
    revision = decoded.revision;
    offset = decoded.offset;
  }
  const row = db.prepare('SELECT snapshot FROM memory_revisions WHERE record_id = ? AND revision = ?').get(recordId, revision);
  if (!row) throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  const record = JSON.parse(row.snapshot);
  if (!canSee(record, owners(db, sessionId)) || !inScope(record, requestedDirectory, 'ancestors')) {
    throw new MemoryError('NOT_FOUND_OR_INACCESSIBLE', 'Record is missing or inaccessible');
  }
  const page = textPage(record.content, offset, maxChars);
  return {
    ...metadata(record),
    content: page.content,
    next_cursor: page.truncated ? encodeCursor({ record_id: recordId, revision, offset: offset + page.length }) : null,
  };
}

function updateMemory(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'expected_revision', 'changes']);
  const origin = directory(input.directory, true);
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
    const record = editableRecord(db, recordId, origin, sessionId, expected);
    const global = 'global' in changes ? changes.global : record.global;
    const visibility = global ? 'shared' : record.visibility;
    db.prepare(`UPDATE memory_records SET content = ?, title = ?, tags = ?, global = ?, visibility = ?,
      owner_session_id = ?, last_writer = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`)
      .run(JSON.stringify(changes.content ?? record.content), 'title' in changes ? changes.title : record.title,
        JSON.stringify(nextTags ?? record.tags), global ? 1 : 0, visibility,
        visibility === 'personal' ? record.owner_session_id : null, sessionId, new Date().toISOString(), recordId);
    const updated = fromRow(db.prepare('SELECT * FROM memory_records WHERE id = ?').get(recordId));
    snapshot(db, updated, sessionId, 'update');
    return metadata(updated);
  });
}

function deleteMemory(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'expected_revision']);
  const origin = directory(input.directory, true);
  const sessionId = uuid(input.session_id, 'session_id');
  const recordId = uuid(input.record_id, 'record_id');
  const expected = positiveInteger(input.expected_revision, 'expected_revision', undefined, Number.MAX_SAFE_INTEGER);
  if (expected === undefined) invalid('expected_revision is required');
  return write(db, () => {
    editableRecord(db, recordId, origin, sessionId, expected);
    db.prepare('UPDATE memory_records SET deleted = 1, last_writer = ?, updated_at = ?, revision = revision + 1 WHERE id = ?')
      .run(sessionId, new Date().toISOString(), recordId);
    const updated = fromRow(db.prepare('SELECT * FROM memory_records WHERE id = ?').get(recordId));
    snapshot(db, updated, sessionId, 'delete');
    return metadata(updated);
  });
}

function listRevisions(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'record_id', 'include_deleted', 'limit', 'cursor']);
  const requestedDirectory = directory(input.directory, true);
  const sessionId = uuid(input.session_id, 'session_id', false);
  const recordId = uuid(input.record_id, 'record_id');
  const includeDeleted = boolean(input.include_deleted, 'include_deleted');
  const limit = positiveInteger(input.limit, 'limit', 25, 100);
  accessibleRecord(db, recordId, requestedDirectory, sessionId, includeDeleted);
  const permittedOwners = owners(db, sessionId);
  const revisions = db.prepare('SELECT revision, snapshot, author, changed_at, operation FROM memory_revisions WHERE record_id = ? ORDER BY revision DESC')
    .all(recordId)
    .filter((row) => {
      const record = JSON.parse(row.snapshot);
      return canSee(record, permittedOwners) && inScope(record, requestedDirectory, 'ancestors');
    })
    .map(({ revision, author, changed_at, operation }) => ({ revision, author, changed_at, operation }));
  const key = fingerprint({ requestedDirectory, sessionId, recordId, includeDeleted, limit });
  return page(revisions, limit, input.cursor, key);
}

function getContext(db, input) {
  object(input, 'arguments', ['directory', 'session_id', 'categories', 'max_items', 'max_content_chars', 'include_ancestors']);
  const requestedDirectory = directory(input.directory);
  const sessionId = uuid(input.session_id, 'session_id', false);
  const maxItems = positiveInteger(input.max_items, 'max_items', 25, 100);
  const maxChars = positiveInteger(input.max_content_chars, 'max_content_chars', 8000, 32768);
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
  const body = db.prepare('SELECT content FROM memory_records WHERE id = ?');
  for (const record of records) {
    if (items.length >= maxItems || remaining === 0) break;
    const shownTitle = textPage(record.title ?? '', 0, remaining);
    remaining -= shownTitle.length;
    const shownContent = textPage(JSON.parse(body.get(record.id).content), 0, remaining);
    remaining -= shownContent.length;
    items.push({
      ...metadata(record),
      title: record.title === null ? null : shownTitle.content,
      title_truncated: shownTitle.truncated,
      content: shownContent.content,
      truncated: shownContent.truncated,
    });
  }
  return {
    items,
    omitted_count: records.length - items.length,
    personal_context_available: sessionId !== null,
  };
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
