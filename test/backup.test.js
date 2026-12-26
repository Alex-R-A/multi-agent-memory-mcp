import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { backupDatabase } from '../src/backup.js';
import { environment, memory, repository } from './helpers.js';

function drive(t) {
  const space = memory(t);
  const folder = path.join(space.root, 'my drive');
  mkdirSync(folder);
  return { ...space, folder, names: () => readdirSync(folder).sort() };
}

test('a backup holds what was saved, is never opened where it is stored, and replaces nothing', async (t) => {
  const { store, call, folder, names } = drive(t);
  call('A', 'write', { name: 'a/b', about: 'Kept' });
  const target = path.join(folder, 'copy.sqlite3');
  // SQLite would leave its own files beside a database that it opened, so watch the folder all the time.
  const seen = new Set();
  const watch = setInterval(() => names().forEach((name) => seen.add(name)), 0);
  t.after(() => clearInterval(watch));
  await backupDatabase(store.db, target);
  names().forEach((name) => seen.add(name));
  assert.deepEqual([...seen].filter((name) => !['copy.sqlite3', 'copy.sqlite3.part'].includes(name)), []);
  assert.deepEqual(names(), ['copy.sqlite3']);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  const copy = new DatabaseSync(target, { readOnly: true });
  assert.equal(copy.prepare('SELECT about FROM items').get().about, 'Kept');
  copy.close();
  const old = readFileSync(target);
  await assert.rejects(backupDatabase(store.db, target), { code: 'FILE_EXISTS' });
  assert.deepEqual(readFileSync(target), old);
  await assert.rejects(backupDatabase(store.db, path.join(folder, 'gone', 'x.sqlite3')), { code: 'ENOENT' });
  const running = path.join(folder, 'next.sqlite3.part');
  writeFileSync(running, 'half of it');
  await assert.rejects(backupDatabase(store.db, path.join(folder, 'next.sqlite3')), /another backup is running/);
  assert.equal(readFileSync(running, 'utf8'), 'half of it', 'the other one is left alone');
});

test('a compressed backup opens again and holds everything', (t) => {
  const { store, call, root, folder, database, names } = drive(t);
  for (let k = 0; k < 200; k++) call('A', 'write', { name: `n/${k}`, about: `Note ${k}`, content: 'the same words again '.repeat(50) });
  const target = path.join(folder, 'copy.sqlite3.gz');
  const { stdout, stderr } = spawnSync(process.execPath, [path.join(repository, 'src/cli.js'), '--db', database, 'backup', target], { encoding: 'utf8', env: environment });
  assert.equal(stdout + stderr, `Copied to ${target}\n`);
  assert.deepEqual(names(), ['copy.sqlite3.gz']);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  const restored = path.join(root, 'restored.sqlite3');
  writeFileSync(restored, gunzipSync(readFileSync(target)));
  const copy = new DatabaseSync(restored);
  const all = 'SELECT v.*, b.* FROM versions v JOIN bodies b ON b.id = v.body ORDER BY v.item, v.version';
  assert.equal(copy.prepare(all).all().length, 200);
  assert.deepEqual(copy.prepare(all).all(), store.db.prepare(all).all());
  copy.close();
});
