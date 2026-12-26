import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { fail } from './database.js';

const hash = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

// The copy is made, checked and compressed (if target ends in .gz) on this computer. Then it is sent as a plain file, and its
// checksum is compared on the other side. No database is ever opened there: SQLite does not work on network drives. The
// unfinished file has another name, so that nobody takes it for a backup.
export async function backupDatabase(db, target) {
  if (!path.isAbsolute(target)) fail('The backup path must be absolute');
  if (existsSync(target)) fail(`${target} already exists. Nothing was written.`, 'FILE_EXISTS');
  const part = `${target}.part`;
  try {
    await (await open(part, 'wx', 0o600)).close();
  } catch (error) {
    if (error.code === 'EEXIST') fail(`${part} exists: another backup is running, or one was interrupted. Then delete that file.`, 'FILE_EXISTS');
    throw error;
  }
  const folder = await mkdtemp(path.join(tmpdir(), 'memory-backup-'));
  const local = path.join(folder, 'copy.sqlite3');
  try {
    await backup(db, local);
    const copy = new DatabaseSync(local);
    try {
      const check = copy.prepare('PRAGMA integrity_check').get().integrity_check;
      if (check !== 'ok') fail(`The copy is damaged: ${check}`, 'DATABASE_ERROR');
    } finally {
      copy.close();
    }
    const ready = target.endsWith('.gz') ? `${local}.gz` : local;
    if (ready !== local) await pipeline(createReadStream(local), createGzip(), createWriteStream(ready));
    await chmod(ready, 0o600);
    await copyFile(ready, part);
    if (await hash(part) !== await hash(ready)) fail(`The copy did not arrive intact at ${target}`, 'DATABASE_ERROR');
    await rename(part, target);
  } finally {
    await rm(part, { force: true });
    await rm(folder, { recursive: true, force: true });
  }
  return target;
}
