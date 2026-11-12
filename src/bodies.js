import { createHash } from 'node:crypto';

const CHUNK_UNITS = 16 * 1024;
const MIGRATION_BYTES = 64 * 1024;

export class BodyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function boundary(value, start) {
  let end = Math.min(start + CHUNK_UNITS, value.length);
  const before = value.charCodeAt(end - 1);
  const after = value.charCodeAt(end);
  if (end < value.length && before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
  return end;
}

function writer(db, recordId, revision) {
  const insert = db.prepare('INSERT INTO memory_chunks (record_id, revision, chunk_index, data) VALUES (?, ?, ?, ?)');
  let pending = '';
  let index = 0;
  function flush(end) {
    insert.run(recordId, revision, index++, Buffer.from(pending.slice(0, end), 'utf16le'));
    pending = pending.slice(end);
  }
  return {
    append(value) {
      pending += value;
      while (pending.length > CHUNK_UNITS) flush(boundary(pending, 0));
    },
    finish() {
      while (pending.length > 0) flush(boundary(pending, 0));
      if (index === 0) throw new BodyError('DATABASE_ERROR', 'A memory revision has no content');
    },
  };
}

export function writeBody(db, recordId, revision, content) {
  const output = writer(db, recordId, revision);
  for (let start = 0; start < content.length;) {
    const end = boundary(content, start);
    output.append(content.slice(start, end));
    start = end;
  }
  output.finish();
}

export function copyBody(db, recordId, fromRevision, toRevision) {
  const result = db.prepare(`INSERT INTO memory_chunks (record_id, revision, chunk_index, data)
    SELECT record_id, ?, chunk_index, data FROM memory_chunks WHERE record_id = ? AND revision = ?`)
    .run(toRevision, recordId, fromRevision);
  if (result.changes === 0) throw new BodyError('DATABASE_ERROR', 'A memory revision has no content');
}

export function readBody(db, recordId, revision, offset, position, limit) {
  let chunkIndex = position?.chunk_index ?? 0;
  let unitOffset = position?.unit_offset ?? 0;
  let skip = position ? 0 : offset;
  let count = 0;
  let found = false;
  const parts = [];
  const rows = db.prepare(`SELECT chunk_index, data FROM memory_chunks
    WHERE record_id = ? AND revision = ? AND chunk_index >= ? ORDER BY chunk_index`)
    .iterate(recordId, revision, chunkIndex);
  for (const row of rows) {
    if (row.chunk_index !== chunkIndex || row.data.length % 2 !== 0) {
      throw new BodyError('DATABASE_ERROR', 'Memory content chunks are invalid');
    }
    found = true;
    const value = Buffer.from(row.data).toString('utf16le');
    if (unitOffset > value.length || (unitOffset > 0 && unitOffset < value.length &&
        value.charCodeAt(unitOffset - 1) >= 0xd800 && value.charCodeAt(unitOffset - 1) <= 0xdbff &&
        value.charCodeAt(unitOffset) >= 0xdc00 && value.charCodeAt(unitOffset) <= 0xdfff)) {
      throw new BodyError('INVALID_ARGUMENT', 'cursor offset is invalid');
    }
    while (unitOffset < value.length) {
      if (skip === 0 && count === limit) {
        return { content: parts.join(''), length: count, position: { chunk_index: chunkIndex, unit_offset: unitOffset } };
      }
      const width = value.codePointAt(unitOffset) > 0xffff ? 2 : 1;
      if (skip > 0) skip--;
      else {
        parts.push(value.slice(unitOffset, unitOffset + width));
        count++;
      }
      unitOffset += width;
    }
    chunkIndex++;
    unitOffset = 0;
  }
  if (!found) throw new BodyError('DATABASE_ERROR', 'A memory revision has no content');
  if (skip !== 0) throw new BodyError('INVALID_ARGUMENT', 'cursor offset is invalid');
  return { content: parts.join(''), length: count, position: null };
}

function decodeWtf8(bytes, final) {
  const output = [];
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index];
    let width;
    let value;
    let minimum;
    if (first <= 0x7f) { width = 1; value = first; minimum = 0; }
    else if (first >= 0xc2 && first <= 0xdf) { width = 2; value = first & 0x1f; minimum = 0x80; }
    else if (first >= 0xe0 && first <= 0xef) { width = 3; value = first & 0x0f; minimum = 0x800; }
    else if (first >= 0xf0 && first <= 0xf4) { width = 4; value = first & 0x07; minimum = 0x10000; }
    else throw new BodyError('DATABASE_ERROR', 'Legacy content has invalid UTF-8');
    if (index + width > bytes.length) {
      if (final) throw new BodyError('DATABASE_ERROR', 'Legacy content ends inside a UTF-8 sequence');
      break;
    }
    for (let byte = 1; byte < width; byte++) {
      const next = bytes[index + byte];
      if ((next & 0xc0) !== 0x80) throw new BodyError('DATABASE_ERROR', 'Legacy content has invalid UTF-8');
      value = (value << 6) | (next & 0x3f);
    }
    if (value < minimum || value > 0x10ffff) throw new BodyError('DATABASE_ERROR', 'Legacy content has invalid UTF-8');
    output.push(String.fromCodePoint(value));
    index += width;
  }
  return { content: output.join(''), remaining: bytes.subarray(index) };
}

export function migrateLegacyBody(db, recordId, revision) {
  db.exec('DELETE FROM temp.memory_migration_buffer');
  const inserted = db.prepare(`INSERT INTO temp.memory_migration_buffer (data)
    SELECT CAST(json_extract(snapshot, '$.content') AS BLOB) FROM memory_revisions
    WHERE record_id = ? AND revision = ? AND json_type(snapshot, '$.content') = 'text'`)
    .run(recordId, revision);
  if (inserted.changes !== 1) throw new BodyError('DATABASE_ERROR', 'Legacy revision content is missing');
  const length = db.prepare('SELECT length(data) AS length FROM temp.memory_migration_buffer').get().length;
  const slice = db.prepare('SELECT substr(data, ?, ?) AS data FROM temp.memory_migration_buffer');
  const output = writer(db, recordId, revision);
  const sourceHash = createHash('sha256');
  let remaining = Buffer.alloc(0);
  for (let offset = 0; offset < length; offset += MIGRATION_BYTES) {
    const part = Buffer.from(slice.get(offset + 1, MIGRATION_BYTES).data);
    sourceHash.update(part);
    const bytes = Buffer.concat([remaining, part]);
    const decoded = decodeWtf8(bytes, offset + MIGRATION_BYTES >= length);
    output.append(decoded.content);
    remaining = Buffer.from(decoded.remaining);
  }
  if (remaining.length !== 0) throw new BodyError('DATABASE_ERROR', 'Legacy content ends inside a UTF-8 sequence');
  output.finish();
  const storedHash = createHash('sha256');
  const encoded = db.prepare("SELECT CAST(json_extract(?, '$') AS BLOB) AS data");
  const chunks = db.prepare('SELECT data FROM memory_chunks WHERE record_id = ? AND revision = ? ORDER BY chunk_index')
    .iterate(recordId, revision);
  for (const chunk of chunks) {
    const content = Buffer.from(chunk.data).toString('utf16le');
    storedHash.update(encoded.get(JSON.stringify(content)).data);
  }
  if (sourceHash.digest('hex') !== storedHash.digest('hex')) {
    throw new BodyError('DATABASE_ERROR', 'Legacy content failed migration verification');
  }
}
