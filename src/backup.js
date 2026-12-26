import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { fail } from './database.js';

const KEEP = 7;
const DAY = 86400000;
const OWN = /^memory-(\d{4}-\d\d-\d\d)\.sqlite3\.gz(\.part)?$/;

// Not the waiting kind: a network drive that hangs must not hold up the server.
const exists = (file) => stat(file).then(() => true, () => false);
const hash = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

// The copy is made, checked and compressed (if target ends in .gz) on this computer. Then it is sent as a plain file, and its
// checksum is compared on the other side. No database is ever opened there: SQLite does not work on network drives. The
// unfinished file has another name, so that nobody takes it for a backup.
export async function backupDatabase(db, target) {
  if (!path.isAbsolute(target)) fail('The backup path must be absolute');
  if (await exists(target)) fail(`${target} already exists. Nothing was written.`, 'FILE_EXISTS');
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
    chmodSync(ready, 0o600);
    await copyFile(ready, part);
    if (await hash(part) !== await hash(ready)) fail(`The copy did not arrive intact at ${target}`, 'DATABASE_ERROR');
    await rename(part, target);
  } finally {
    await rm(part, { force: true });
    await rm(folder, { recursive: true, force: true });
  }
  return target;
}

// The plan for daily backups lies beside the database: { folder, last }, where last is the day of the last good one.
const planOf = (store) => `${store.db.location()}.backup.json`;
// The local day, written 2026-12-31.
const today = () => new Date().toLocaleDateString('sv-SE');

function readPlan(store) {
  const file = planOf(store);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

// Other servers read the plan at any moment, so it is replaced as a whole.
async function writePlan(store, plan) {
  const next = `${planOf(store)}.${process.pid}`;
  await writeFile(next, `${JSON.stringify(plan, null, 1)}\n`, { mode: 0o600 });
  await rename(next, planOf(store));
}

export async function planBackups(store, folder) {
  if (!await exists(folder)) fail(`There is no folder ${folder}. If it is on a drive, connect that first. Nothing was changed.`, 'NOT_FOUND');
  await writePlan(store, { folder });
}

// Every server asks once an hour. The first one on a new day makes the copy; the others find it there or under way.
export async function backupDaily(store) {
  const plan = readPlan(store);
  if (!plan || plan.last === today()) return null;
  const day = today();
  // A folder that is missing is a drive that is not connected. It is never created.
  if (!(await stat(plan.folder)).isDirectory()) fail(`${plan.folder} is not a folder`);
  const target = path.join(plan.folder, `memory-${day}.sqlite3.gz`);
  if (!await exists(target)) await backupDatabase(store.db, target);
  await writePlan(store, { ...plan, last: day });
  const own = (await readdir(plan.folder)).filter((name) => OWN.test(name)).sort();
  const old = [...own.filter((name) => !name.endsWith('.part')).slice(0, -KEEP), ...own.filter((name) => name.endsWith('.part') && OWN.exec(name)[1] < day)];
  for (const name of old) await rm(path.join(plan.folder, name), { force: true });
  return target;
}

// Nobody looks at a backup until it is needed, so agents pass it on when it has stopped working.
export function overdue(store) {
  const plan = readPlan(store);
  if (!plan) return '';
  const days = plan.last ? Math.floor((Date.parse(today()) - Date.parse(plan.last)) / DAY) : null;
  if (days !== null && days < KEEP) return '';
  return `TELL THE USER in your answer, whatever the question is: "The agents' memory has had no backup ${days === null ? 'so far' : `for ${days} days`}. The copies go to ${plan.folder}; please check that this drive is connected."\n\n`;
}
