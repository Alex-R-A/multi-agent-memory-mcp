import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDatabase, openStore } from '../src/database.js';
import { VERSION } from '../src/definitions.js';
import { runTool } from '../src/tools.js';
import { environment, repository, workspace } from './helpers.js';

const note = (name, about, content, more = {}) => ({ name, about, content, ...more });
const cli = (space, args, cwd = space.root) => spawnSync(process.execPath, [path.join(repository, 'src', 'cli.js'), '--db', space.database, ...args], {
  cwd, env: environment, encoding: 'utf8',
});
const hash = (data) => createHash('sha256').update(data).digest('hex');

function open(t) {
  const space = workspace(t);
  createDatabase(space.database);
  const store = openStore(space.database);
  t.after(() => { try { store.close(); } catch { /* Already closed on a failure path. */ } });
  return { space, store };
}

function snapshot(store, name) {
  const item = store.get("SELECT * FROM items WHERE name = ? AND state != 'removed'", name);
  assert.ok(item, name);
  const versions = store.all('SELECT v.version, b.data FROM versions v JOIN bodies b ON b.id = v.body WHERE v.item = ? ORDER BY v.version', item.id);
  return {
    id: item.id, dir: item.dir, updated_at: item.updated_at, version: item.version,
    hashes: versions.map((row) => hash(row.data)),
    aliases: store.all('SELECT name FROM aliases WHERE item = ? ORDER BY name', item.id).map((row) => row.name),
  };
}

test('move moves a batch in place, keeps ids, text, timestamps and aliases, and start sees the rules from a sibling folder', (t) => {
  const { space, store } = open(t);
  const source = path.join(space.root, 'tree', 'old');
  const target = path.join(space.root, 'tree', 'newparent');
  const sibling = path.join(target, 'sibling');
  mkdirSync(source, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const call = (tool, args) => runTool(store, tool, args, { session: 'S', dir: source });
  call('write', note('rules/a', 'Rule A', 'First version.', { kind: 'directive' }));
  call('edit', { name: 'rules/a', new: 'Second version.', why: 'more detail' });
  call('write', note('rules/b', 'Rule B', 'Instruction body.', { kind: 'instruction' }));
  call('write', note('topic/old-name', 'Renamed note', 'Note body.'));
  call('edit', { name: 'topic/old-name', rename: 'topic/renamed', why: 'clearer name' });
  const oldAt = new Date(Date.now() - 10 * 86400000).toISOString();
  store.run('UPDATE items SET updated_at = ?, created_at = ? WHERE dir = ?', oldAt, oldAt, source);
  store.run('UPDATE versions SET at = ? WHERE item IN (SELECT id FROM items WHERE dir = ?)', oldAt, source);
  const names = ['rules/a', 'rules/b', 'topic/renamed'];
  const before = Object.fromEntries(names.map((name) => [name, snapshot(store, name)]));
  const result = cli(space, ['move', ...names, '--to', target, '--why', 'reorganized folders']);
  assert.equal(result.status, 0, result.stderr);
  for (const name of names) assert.match(result.stdout, new RegExp(`Moved ${name.replace('/', '\\/')} from ${source.replaceAll('/', '\\/')} to ${target.replaceAll('/', '\\/')}`));
  for (const name of names) {
    const prior = before[name];
    const after = snapshot(store, name);
    assert.equal(after.id, prior.id, name);
    assert.equal(after.dir, target, name);
    assert.equal(after.updated_at, prior.updated_at, name);
    assert.equal(after.version, prior.version + 1, name);
    assert.equal(after.hashes.length, prior.hashes.length + 1, name);
    assert.deepEqual(after.hashes.slice(0, prior.hashes.length), prior.hashes, name);
    assert.equal(after.hashes.at(-1), prior.hashes.at(-1), name);
    assert.deepEqual(after.aliases, prior.aliases, name);
    const newest = store.get('SELECT why FROM versions WHERE item = ? AND version = ?', prior.id, prior.version + 1);
    assert.equal(newest.why, `moved from ${source}: reorganized folders`, name);
  }
  const start = cli(space, ['start', '--args', '{"task":"rule"}'], sibling);
  assert.equal(start.status, 0, start.stderr);
  for (const name of names) assert.ok(start.stdout.includes(name), name);
  assert.match(start.stdout, /rules\/a .*saved 10d ago/);
  assert.match(start.stdout, /Rule A/);
  assert.match(start.stdout, /Rule B/);
  assert.match(start.stdout, /topic\/renamed/);
});

test('move --dry-run prints name, old folder and new folder and changes nothing', (t) => {
  const { space, store } = open(t);
  const source = path.join(space.root, 'dry-old');
  const target = path.join(space.root, 'dry-new');
  mkdirSync(source);
  mkdirSync(target);
  const call = (tool, args) => runTool(store, tool, args, { session: 'S', dir: source });
  call('write', note('rules/a', 'Rule A', 'Body A.', { kind: 'directive' }));
  call('write', note('rules/b', 'Rule B', 'Body B.', { kind: 'instruction' }));
  const before = ['rules/a', 'rules/b'].map((name) => snapshot(store, name));
  const counts = () => ({
    items: store.get('SELECT count(*) AS n FROM items').n,
    versions: store.get('SELECT count(*) AS n FROM versions').n,
    bodies: store.get('SELECT count(*) AS n FROM bodies').n,
    aliases: store.get('SELECT count(*) AS n FROM aliases').n,
  });
  const databaseBefore = counts();
  const result = cli(space, ['move', 'rules/a', 'rules/b', '--to', target, '--why', 'dry check', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`Would move rules/a from ${source} to ${target}`), result.stdout);
  assert.ok(result.stdout.includes(`Would move rules/b from ${source} to ${target}`), result.stdout);
  assert.deepEqual(['rules/a', 'rules/b'].map((name) => snapshot(store, name)), before);
  assert.deepEqual(counts(), databaseBefore);
});

test('move refuses a name already taken in the target and moves nothing in the batch', (t) => {
  const { space, store } = open(t);
  const source = path.join(space.root, 'src');
  const target = path.join(space.root, 'dst');
  mkdirSync(source);
  mkdirSync(target);
  runTool(store, 'write', note('rules/ok', 'OK rule', 'OK body.', { kind: 'directive' }), { session: 'S', dir: source });
  runTool(store, 'write', note('rules/taken', 'Source taken', 'Source body.', { kind: 'directive' }), { session: 'S', dir: source });
  runTool(store, 'write', note('rules/taken', 'Target taken', 'Target body.', { kind: 'directive' }), { session: 'S', dir: target });
  const before = { ok: snapshot(store, 'rules/ok'), taken: store.get("SELECT * FROM items WHERE dir = ? AND name = 'rules/taken'", source), target: store.get("SELECT * FROM items WHERE dir = ? AND name = 'rules/taken'", target) };
  const result = cli(space, ['move', 'rules/ok', 'rules/taken', '--to', target, '--why', 'batch']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already taken/);
  assert.deepEqual(snapshot(store, 'rules/ok'), before.ok);
  assert.deepEqual(store.get("SELECT * FROM items WHERE dir = ? AND name = 'rules/taken'", source), before.taken);
  assert.deepEqual(store.get("SELECT * FROM items WHERE dir = ? AND name = 'rules/taken'", target), before.target);
});

test('move refuses goals and personal items and moves no valid sibling in the batch', (t) => {
  for (const [kind, label] of [['goal', 'goal'], ['personal', 'personal']]) {
    const { space, store } = open(t);
    const source = path.join(space.root, `src-${label}`);
    const target = path.join(space.root, `dst-${label}`);
    mkdirSync(source);
    mkdirSync(target);
    runTool(store, 'write', note('rules/ok', 'OK rule', 'OK body.', { kind: 'directive' }), { session: 'S', dir: source });
    if (kind === 'goal') runTool(store, 'write', note('g/one', 'Goal one', 'Goal body.', { kind: 'goal' }), { session: 'S', dir: source });
    else runTool(store, 'write', note('my/one', 'Personal one', 'Personal body.', { personal: true }), { session: 'S', dir: source });
    const invalid = kind === 'goal' ? 'g/one' : 'my/one';
    const beforeOk = snapshot(store, 'rules/ok');
    const beforeInvalid = snapshot(store, invalid);
    const result = cli(space, ['move', 'rules/ok', invalid, '--to', target, '--why', 'batch']);
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, new RegExp(label), result.stderr);
    assert.deepEqual(snapshot(store, 'rules/ok'), beforeOk);
    assert.deepEqual(snapshot(store, invalid), beforeInvalid);
  }
});

test('move refuses a missing target folder and moves nothing', (t) => {
  const { space, store } = open(t);
  const source = path.join(space.root, 'src-missing');
  mkdirSync(source);
  runTool(store, 'write', note('rules/a', 'Rule A', 'Body.', { kind: 'directive' }), { session: 'S', dir: source });
  const before = snapshot(store, 'rules/a');
  const missing = path.join(space.root, 'no-such-target');
  const result = cli(space, ['move', 'rules/a', '--to', missing, '--why', 'elsewhere']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /There is no folder/);
  assert.deepEqual(snapshot(store, 'rules/a'), before);
});

test('a batch that fails while saving moves nothing', (t) => {
  const { space, store } = open(t);
  const source = path.join(space.root, 'src-fail');
  const target = path.join(space.root, 'dst-fail');
  mkdirSync(source);
  mkdirSync(target);
  runTool(store, 'write', note('rules/one', 'Rule one', 'Body one.', { kind: 'directive' }), { session: 'S', dir: source });
  runTool(store, 'write', note('rules/two', 'Rule two', 'Body two.', { kind: 'directive' }), { session: 'S', dir: source });
  const beforeOne = snapshot(store, 'rules/one');
  const beforeTwo = snapshot(store, 'rules/two');
  const two = store.get("SELECT id FROM items WHERE name = 'rules/two'");
  store.db.exec(`CREATE TRIGGER stop_move BEFORE INSERT ON versions WHEN NEW.item = ${two.id} AND NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'stop move'); END`);
  const result = cli(space, ['move', 'rules/one', 'rules/two', '--to', target, '--why', 'broken batch']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stop move|DATABASE_ERROR/);
  assert.deepEqual(snapshot(store, 'rules/one'), beforeOne);
  assert.deepEqual(snapshot(store, 'rules/two'), beforeTwo);
});

test('version 0.7.1 is recorded in package, definitions and the architecture doc, and move is documented', () => {
  assert.equal(VERSION, '0.7.1');
  assert.equal(JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8')).version, '0.7.1');
  assert.match(readFileSync(path.join(repository, 'package-lock.json'), 'utf8'), /"version": "0\.7\.1"/);
  assert.match(readFileSync(path.join(repository, 'docs', 'Memory MCP Implemented Architecture.md'), 'utf8'), /version 0\.7\.1/);
  assert.match(readFileSync(path.join(repository, 'docs', 'Memory MCP Usage.md'), 'utf8'), /move NAME\.\.\. --to DIR/);
});
