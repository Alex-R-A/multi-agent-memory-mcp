import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { backupDaily, backupDatabase, overdue } from '../src/backup.js';
import { environment, mcp, memory, repository } from './helpers.js';

const before = (days) => {
  const day = new Date();
  day.setDate(day.getDate() - days);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
};
const today = () => before(0);
const cli = (space, args) => spawnSync(process.execPath, [path.join(repository, 'src/cli.js'), '--db', space.database, ...args], { encoding: 'utf8', env: environment });

function drive(t) {
  const space = memory(t);
  const folder = path.join(space.root, 'drive');
  mkdirSync(folder);
  const plan = `${space.database}.backup.json`;
  return { ...space, folder, plan, names: () => readdirSync(folder).sort(), setLast: (last) => writeFileSync(plan, JSON.stringify({ folder, last })) };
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

test('the daily backup runs once a day, keeps seven, and touches no other file', async (t) => {
  const { store, folder, names, setLast } = drive(t);
  assert.equal(await backupDaily(store), null, 'nothing without a plan');
  const old = [9, 8, 7, 6, 5, 4, 3, 2].map((days) => `memory-${before(days)}.sqlite3.gz`);
  const others = ['notes.txt', 'memory-old.sqlite3.gz', 'my-memory-2020-01-01.sqlite3.gz', 'memory-2020-01-01.sqlite3'];
  for (const name of [...old, ...others, `memory-${before(3)}.sqlite3.gz.part`]) writeFileSync(path.join(folder, name), 'x');
  setLast(before(2));
  assert.equal(await backupDaily(store), path.join(folder, `memory-${today()}.sqlite3.gz`));
  assert.deepEqual(names(), [...others, ...old.slice(2), `memory-${today()}.sqlite3.gz`].sort());
  assert.equal(await backupDaily(store), null, 'not twice on one day');
});

test('the compressed copy opens again and holds everything', async (t) => {
  const { store, call, root, folder, setLast } = drive(t);
  for (let k = 0; k < 200; k++) call('A', 'write', { name: `n/${k}`, about: `Note ${k}`, content: 'the same words again '.repeat(50) });
  setLast(before(1));
  const packed = readFileSync(await backupDaily(store));
  const restored = path.join(root, 'restored.sqlite3');
  writeFileSync(restored, gunzipSync(packed));
  assert.equal(cli({ database: restored }, ['find', '--directory', path.join(root, 'project'), '--args', '{"query":"n/","limit":1}']).stdout.split(',')[0], '200 items');
  assert.ok(packed.length < readFileSync(restored).length / 3);
  assert.deepEqual(readdirSync(folder).length, 1);
});

test('several servers make one backup together', async (t) => {
  const { store, names, setLast } = drive(t);
  setLast(before(1));
  const results = await Promise.allSettled([1, 2, 3, 4].map(() => backupDaily(store)));
  assert.ok(results.some(({ status }) => status === 'fulfilled'));
  assert.deepEqual(names(), [`memory-${today()}.sqlite3.gz`]);
  assert.equal(await backupDaily(store), null);
});

test('a drive that is away is not created, tried again later, and reported after a week', async (t) => {
  const { store, root, plan, folder } = drive(t);
  assert.equal(overdue(store), '', 'nobody asked for backups');
  const away = path.join(root, 'away');
  writeFileSync(plan, JSON.stringify({ folder: away }));
  await assert.rejects(backupDaily(store), { code: 'ENOENT' });
  assert.equal(existsSync(away), false);
  assert.match(overdue(store), /^TELL THE USER .* no backup so far\..*away; .*\n\n$/);
  writeFileSync(plan, JSON.stringify({ folder: away, last: before(6) }));
  assert.equal(overdue(store), '');
  writeFileSync(plan, JSON.stringify({ folder: away, last: before(7) }));
  assert.match(overdue(store), /no backup for 7 days/);
  mkdirSync(away);
  await backupDaily(store);
  assert.equal(overdue(store), '');
  assert.deepEqual(readdirSync(folder), []);
});

test('one command sets it up, and the server carries on and tells agents', async (t) => {
  const space = drive(t);
  assert.match(cli(space, ['backup', '--daily', space.folder]).stdout, new RegExp(`Today's copy is .*memory-${today()}`));
  assert.deepEqual(JSON.parse(readFileSync(space.plan, 'utf8')), { folder: space.folder, last: today() });
  assert.match(cli(space, ['backup', '--daily', path.join(space.root, 'nowhere')]).stderr, /NOT_FOUND: There is no folder/);
  assert.deepEqual(JSON.parse(readFileSync(space.plan, 'utf8')).folder, space.folder, 'a folder that does not work replaces nothing');
  space.setLast(before(8));
  const { call } = mcp(t, space.database);
  assert.match(await call('start'), /^TELL THE USER.*8 days.*\n\n0 items in memory/);
  assert.doesNotMatch(await call('find', { query: 'zebra' }), /TELL THE USER/);
  for (let k = 0; k < 80 && JSON.parse(readFileSync(space.plan, 'utf8')).last !== today(); k++) await new Promise((done) => { setTimeout(done, 100); });
  assert.doesNotMatch(await call('start'), /TELL THE USER/);
});
