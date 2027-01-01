import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDatabase, openStore } from '../src/database.js';
import { TOOLS, VERSION } from '../src/definitions.js';
import { environment, mcp, repository, workspace } from './helpers.js';

const cli = path.join(repository, 'src', 'cli.js');
const run = (space, args, { input, env = environment } = {}) =>
  spawnSync(process.execPath, [cli, '--db', space.database, ...args], { cwd: space.project, encoding: 'utf8', env, input });
const runAsync = (space, args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [cli, '--db', space.database, ...args], { cwd: space.project, env: environment });
  let out = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
  child.once('close', () => resolve(out));
});
const item = (name, content = 'text') => JSON.stringify({ name, about: `about ${name}`, content });

test('the server lists eight tools, explains itself and answers in plain text', async (t) => {
  assert.equal(JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8')).version, VERSION);
  const space = workspace(t);
  createDatabase(space.database);
  const { ready, request, call } = mcp(t, space.database, { cwd: space.project });
  assert.match((await ready).instructions, /^Memory shared by every agent[\s\S]*Before your first reply in a session, call start/);
  const { result } = await request('tools/list', {});
  assert.deepEqual(result.tools.map((tool) => tool.name), ['start', 'find', 'read', 'write', 'edit', 'mark', 'children', 'feedback']);
  assert.deepEqual(result.tools.map((tool) => tool.inputSchema), Object.values(TOOLS).map((tool) => tool.input));
  // raised for 0.7.0's until, quote, for and brief; shortening existing texts needs an A/B trial instead
  assert.ok(JSON.stringify(result.tools).length < 10500, 'the definitions every session loads stay small');
  assert.equal(await call('write', { name: 'a/b', about: 'x', content: 'y' }), `Saved a/b v1 (shared) in ${space.project}`);
  assert.match(await call('start'), new RegExp(`^1 item in memory for ${space.project}:`));
  assert.match(await call('write', { nam: 'a/b' }), /^!INVALID_ARGUMENT: write has no argument nam\./);
  assert.match(await call('read', { name: 'a/zzz' }), /^!NOT_FOUND/);
});

test('sessions come from the host: Claude Code by environment, Codex by request', async (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  const server = (id) => mcp(t, space.database, { cwd: space.project, env: { ...environment, CLAUDE_CODE_SESSION_ID: id } }).call;
  const mine = { name: 'my/plan', about: 'my plan', content: 'x', personal: true };
  await server('S1')('write', mine);
  assert.match(await server('S1')('read', { name: 'my/plan' }), /personal/, 'the same session after a restart');
  assert.match(await server('S2')('read', { name: 'my/plan' }), /^!NOT_FOUND/);
  const codex = mcp(t, space.database, { cwd: space.project }).call;
  const parent = { threadId: 'P', sessionId: 'P' };
  const child = { threadId: 'C', sessionId: 'P' };
  await codex('write', { ...mine, name: 'my/codex' }, parent);
  assert.match(await codex('read', { name: 'my/codex' }, parent), /personal/);
  assert.match(await codex('read', { name: 'my/codex' }, child), /^!NOT_FOUND/);
  const reply = await codex('children', { level: 'full' }, parent);
  const key = /key is (\w+)/.exec(reply)[1];
  assert.match(await codex('read', { name: 'my/codex' }, child), /^!KEY_NEEDED/);
  assert.match(await codex('read', { name: 'my/codex', key }, child), /personal/);
  assert.match(await codex('read', { name: 'my/codex' }, parent), /personal/);
});

test('an oversized request closes the connection without changing memory', async (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  const server = mcp(t, space.database, { cwd: space.project });
  assert.match(await server.call('write', { name: 'a/large', about: 'x', content: 'x'.repeat(9 * 1024 * 1024) }), /^Saved/);
  await assert.rejects(server.call('write', { name: 'a/huge', about: 'x', content: 'x'.repeat(11 * 1024 * 1024) }));
  const { code, stderr } = await server.closed;
  assert.equal(code, 1);
  assert.match(stderr, /TRANSPORT_ERROR/);
  assert.match(run(space, ['find', '--args', '{"query":"a/"}']).stdout, /^1 item\n/);
});

test('the command line shares the store, reads arguments from a pipe and reports failure by exit code', (t) => {
  const space = workspace(t);
  assert.match(run(space, ['start']).stderr, /^DATABASE_NOT_FOUND.*memory-cli init/);
  assert.match(run(space, ['init']).stdout, /^Created/);
  assert.match(run(space, ['init']).stderr, /^DATABASE_EXISTS/);
  assert.match(run(space, ['write', '--args', '-'], { input: item('a/b') }).stdout, /^Saved a\/b v1/);
  assert.match(run(space, ['read', '--args', '{"name":"a/b"}'], { env: { ...environment, MEMORY_MCP_DATABASE: '/nowhere/x' } }).stdout, /text/);
  const failed = run(space, ['read', '--args', '{"name":"a/c"}']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^NOT_FOUND/);
  assert.match(run(space, ['read', '--args', '[]']).stderr, /JSON object/);
  assert.match(run(space, ['nonsense']).stderr, /Unknown command/);
});

test('output that nobody reads to the end is not a failure', async (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  const args = [cli, '--db', space.database, '--directory', space.project, 'write', '--session', 'S', '--args', item('a/b', 'kept')];
  const child = spawn(process.execPath, args, { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.destroy();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.once('close', resolve));
  assert.deepEqual({ code, stderr }, { code: 0, stderr: '' });
  assert.match(run(space, ['read', '--args', '{"name":"a/b"}']).stdout, /kept/);
});

test('processes writing at the same time lose nothing', async (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  await Promise.all(Array.from({ length: 8 }, (_, k) => runAsync(space, ['write', '--session', `S${k}`, '--args', item(`n/${k}`)])));
  assert.match(run(space, ['find', '--args', '{"query":"n/"}']).stdout, /^8 items/);
  const same = await Promise.all(Array.from({ length: 4 }, () => runAsync(space, ['write', '--session', 'S', '--args', item('n/same')])));
  assert.equal(same.filter((out) => out.startsWith('Saved')).length, 1);
  assert.equal(same.filter((out) => out.startsWith('Already saved')).length, 3);
  const rivals = await Promise.all(Array.from({ length: 4 }, (_, k) => runAsync(space, ['write', '--session', `R${k}`, '--args', item('n/rival', `by ${k}`)])));
  assert.equal(rivals.filter((out) => out.startsWith('Saved')).length, 1);
  assert.equal(rivals.filter((out) => out.startsWith('ALREADY_EXISTS')).length, 3);
  const adds = await Promise.all(Array.from({ length: 4 }, (_, k) => runAsync(space, ['edit', '--session', `E${k}`, '--args', JSON.stringify({ name: 'n/same', new: `line ${k}` })])));
  assert.equal(adds.filter((out) => out.startsWith('Saved')).length, 4);
  const text = run(space, ['read', '--args', '{"name":"n/same"}']).stdout;
  for (let k = 0; k < 4; k++) assert.match(text, new RegExp(`line ${k}`));
});

test('a process killed in the middle of a save leaves the item as it was', async (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  run(space, ['write', '--session', 'S', '--args', item('a/b', 'before')]);
  const script = `import { openStore } from './src/database.js'; import { runTool } from './src/tools.js'; import { save, byId } from './src/items.js';
    const store = openStore(${JSON.stringify(space.database)});
    store.write(() => { save(store, { ...byId(store, 1), about: 'half' }, 'half', { author: 'S' }); process.kill(process.pid, 'SIGKILL'); });`;
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: repository, env: environment }).signal, 'SIGKILL');
  assert.match(run(space, ['read', '--args', '{"name":"a/b"}']).stdout, /v1[\s\S]*about a\/b[\s\S]*before/);
  assert.match(run(space, ['find', '--args', '{"query":"half"}']).stdout, /^Nothing found/);
  assert.match(run(space, ['edit', '--session', 'S', '--args', '{"name":"a/b","new":"after"}']).stdout, /v2/);
});

test('a failure inside a save rolls back the item, its history and the search index', (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  run(space, ['write', '--session', 'S', '--args', item('a/b', 'before')]);
  const db = new DatabaseSync(space.database);
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON seen WHEN NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'simulated'); END");
  assert.match(run(space, ['edit', '--session', 'S', '--args', '{"name":"a/b","new":"zebra"}']).stderr, /^DATABASE_ERROR: simulated/);
  db.exec('DROP TRIGGER broken');
  db.close();
  assert.match(run(space, ['find', '--args', '{"query":"zebra"}']).stdout, /^Nothing found/);
  assert.match(run(space, ['read', '--args', '{"name":"a/b","history":true}']).stdout, /^a\/b history, newest first\nv1[^\n]*\n$/);
});

test('a reader still answers while another process is saving, and a blocked save says to repeat', (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  run(space, ['write', '--session', 'S', '--args', item('a/b')]);
  const busy = openStore(space.database);
  t.after(() => busy.close());
  busy.db.exec('BEGIN IMMEDIATE');
  const store = openStore(space.database);
  t.after(() => store.close());
  store.db.exec('PRAGMA busy_timeout = 50');
  assert.equal(store.read(() => store.get('SELECT count(*) AS n FROM items').n), 1);
  assert.throws(() => store.write(() => 1), { code: 'DATABASE_BUSY', message: /Repeat the same call/ });
  busy.db.exec('ROLLBACK');
  assert.equal(store.write(() => 1), 1);
  busy.db.exec('PRAGMA user_version = 99');
  assert.throws(() => store.read(() => 1), { code: 'SCHEMA_INCOMPATIBLE' });
});

test('the hook prints what start returns and works after child agents were used', (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  run(space, ['write', '--session', 'S', '--args', JSON.stringify({ name: 'r/x', about: 'no library', content: 'No library.', kind: 'instruction' })]);
  run(space, ['children', '--session', 'S', '--args', '{"level":"none"}']);
  const { stdout, status } = run(space, ['hook'], { input: JSON.stringify({ session_id: 'S', cwd: space.project, source: 'compact', hook_event_name: 'SessionStart' }) });
  assert.equal(status, 0);
  assert.match(stdout, /just compacted[\s\S]*RULES \(follow these;[\s\S]*- r\/x \[instruction, saved just now by you\]: no library \(\+1c\)[\s\S]*RULE TEXT[\s\S]*No library\./);
  assert.ok(stdout.length < 10000, 'Claude Code cuts longer hook output');
});
