import { closeSync, existsSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const APPLICATION_ID = 0x4d4d4350;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
export const SCHEMA_VERSION = 4;
export const KINDS = ['note', 'decision', 'goal', 'directive', 'instruction', 'file', 'secret'];
export const RULES = ['directive', 'instruction'];
export const STATES = ['open', 'working', 'done', 'doubtful', 'removed'];
export const LEVELS = ['none', 'shared', 'full'];
export const NAME_LIMIT = 120;
export const ABOUT_LIMIT = 200;
// Agents cannot count characters, so a summary somewhat over the stated limit is accepted.
export const ABOUT_ACCEPTED = 300;

const list = (values) => values.map((value) => `'${value}'`).join(', ');

// Bodies are stored once and shared by versions that did not change them.
// The search index keeps no copy of the text (content=''), which makes it about a third of the size.
export const SCHEMA = `
  CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    dir TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    owner TEXT,
    global INTEGER NOT NULL DEFAULT 0 CHECK (global IN (0, 1)),
    kind TEXT NOT NULL CHECK (kind IN (${list(KINDS)})),
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN (${list(STATES)})),
    about TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    until TEXT,
    for_roles TEXT,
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
  CREATE INDEX items_until ON items(until) WHERE until IS NOT NULL;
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
    quote TEXT,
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
    level TEXT NOT NULL CHECK (level IN (${list(LEVELS)})),
    PRIMARY KEY (session, key)
  ) STRICT, WITHOUT ROWID;
  CREATE VIRTUAL TABLE search USING fts5(
    name, about, tags, body, content='', contentless_delete=1, tokenize='porter unicode61'
  );
`;

export class MemoryError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'MemoryError';
    this.code = code;
  }
}

export function fail(message, code = 'INVALID_ARGUMENT') {
  throw new MemoryError(code, message);
}

// Only SQLite's own errors are renamed, so that a mistake in this code is not reported as a damaged database.
function databaseError(error) {
  if (error.code !== 'ERR_SQLITE_ERROR') return error;
  if ([SQLITE_BUSY, SQLITE_LOCKED].includes(error.errcode & 0xff)) {
    return new MemoryError('DATABASE_BUSY', 'Another agent is saving right now. Nothing was done. Repeat the same call.');
  }
  return new MemoryError('DATABASE_ERROR', error.message, { cause: error });
}

export class Store {
  // What each session had seen at its last call, by author. See news in tools.js.
  looks = new Map();

  // Issues met in the present call that did not stop it, and the last refusal of each session. See log.js.
  issues = [];

  refusals = new Map();

  // Refused saves waiting for a later save of the same name, by session. See runTool in tools.js.
  unsaved = new Map();

  // Set by runTool, so that a refused save is logged when the store closes.
  flushUnsaved = null;

  #statements = new Map();

  #files = null;

  constructor(db) {
    this.db = db;
    this.file = db.location();
  }

  #prepare(sql) {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  get(sql, ...values) { return this.#prepare(sql).get(...values); }

  all(sql, ...values) { return this.#prepare(sql).all(...values); }

  // The first column of every row, without building an object per row.
  column(sql, ...values) {
    const statement = this.#prepare(sql);
    statement.setReturnArrays(true);
    return statement.all(...values).map((row) => row[0]);
  }

  run(sql, ...values) { return this.#prepare(sql).run(...values); }

  // If the database or its write-ahead file is removed or replaced while it is open, saves go into a file that has no name
  // any more: they look fine here and reach nobody else.
  #inodes() {
    const inodes = [this.file, `${this.file}-wal`].map((file) => statSync(file, { throwIfNoEntry: false })?.ino);
    if (this.#files?.some((known, k) => known !== undefined && known !== inodes[k])) {
      fail('The database file, or the -wal file beside it, was removed or replaced while this session had it open. Nothing was done, because it would reach nobody. What was saved in the last minutes may be missing too. Tell the user: this memory server must be reconnected.', 'DATABASE_LOST');
    }
    return inodes;
  }

  #transaction(begin, callback) {
    let active = false;
    try {
      this.#inodes();
      this.db.exec(begin);
      active = true;
      const version = this.get('PRAGMA user_version').user_version;
      if (version !== SCHEMA_VERSION) fail('The database was changed by another version of this server. Restart this session.', 'SCHEMA_INCOMPATIBLE');
      const result = callback();
      this.db.exec('COMMIT');
      this.#files = this.#inodes();
      return result;
    } catch (error) {
      if (active) {
        try { this.db.exec('ROLLBACK'); } catch { /* SQLite already rolled back. */ }
      }
      throw databaseError(error);
    }
  }

  read(callback) { return this.#transaction('BEGIN', callback); }

  write(callback) { return this.#transaction('BEGIN IMMEDIATE', callback); }

  issue(issue, detail, extra = {}) {
    const frames = String(new Error().stack ?? '').split('\n')
      .filter((line) => /^\s+at /.test(line) && !line.includes('node:') && !line.includes('/src/database.js:'));
    const match = frames.length ? /\/src\/([^:\s)]+):(\d+)(?::\d+)?/.exec(frames[0]) : null;
    this.issues.push({ issue, detail, ...(match ? { where: `src/${match[1]}:${match[2]}` } : {}), ...extra });
  }

  close() {
    try { this.flushUnsaved?.(); } finally {
      this.flushUnsaved = null;
      this.#statements.clear();
      this.db.close();
    }
  }
}

// Rows that should not exist. Looking for them walks the whole database, so it is done with a backup and not while agents wait.
export const contradictions = (store) => Object.entries({
  'items missing from the search': "SELECT count(*) AS n FROM items WHERE state != 'removed' AND id NOT IN (SELECT rowid FROM search)",
  'items without their current version': 'SELECT count(*) AS n FROM items i LEFT JOIN versions v ON v.item = i.id AND v.version = i.version WHERE v.item IS NULL',
  'versions without their text': 'SELECT count(*) AS n FROM versions v LEFT JOIN bodies b ON b.id = v.body WHERE b.id IS NULL',
}).map(([what, sql]) => [store.get(sql).n, what]).filter(([n]) => n).map(([n, what]) => `${n} ${what}`);

function resolveDatabasePath(explicit) {
  const filename = explicit ?? process.env.MEMORY_MCP_DATABASE ?? path.join(homedir(), '.memory-mcp', 'memory.sqlite3');
  if (!path.isAbsolute(filename)) fail('The database path must be absolute');
  return filename;
}

// Where the database is or would be. The log lies beside it, also when the database cannot be opened.
export function databaseFile(explicit) {
  const filename = resolveDatabasePath(explicit);
  return existsSync(filename) ? realpathSync.native(filename) : filename;
}

export function createDatabase(explicit) {
  const filename = resolveDatabasePath(explicit);
  try {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    closeSync(openSync(filename, 'wx', 0o600));
  } catch (error) {
    if (error.code === 'EEXIST') fail(`${filename} already exists`, 'DATABASE_EXISTS');
    throw error;
  }
  const db = new DatabaseSync(filename, { timeout: 5000 });
  try {
    db.exec(`PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; ${SCHEMA}
      PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`);
  } finally {
    db.close();
  }
  return realpathSync.native(filename);
}

export function connect(explicit) {
  const filename = resolveDatabasePath(explicit);
  if (!existsSync(filename)) fail(`No database at ${filename}. Create one with: memory-cli init`, 'DATABASE_NOT_FOUND');
  const actual = realpathSync.native(filename);
  if (!statSync(actual).isFile()) fail(`${filename} is not a file`, 'DATABASE_ERROR');
  let db;
  try {
    db = new DatabaseSync(actual, { timeout: 5000 });
    db.exec('PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON');
    if (db.prepare('PRAGMA application_id').get().application_id !== APPLICATION_ID) {
      fail(`${filename} is not a memory database`, 'SCHEMA_INCOMPATIBLE');
    }
    return { db, filename: actual, version: db.prepare('PRAGMA user_version').get().user_version };
  } catch (error) {
    db?.close();
    throw databaseError(error);
  }
}

export function openStore(explicit) {
  const { db, version } = connect(explicit);
  if (version !== SCHEMA_VERSION) {
    db.close();
    fail(version < SCHEMA_VERSION ? 'The database is from an older version. Upgrade it with: memory-cli migrate'
      : 'The database is from a newer version of this server', 'SCHEMA_INCOMPATIBLE');
  }
  return new Store(db);
}
