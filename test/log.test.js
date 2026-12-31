import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { VERSION } from '../src/definitions.js';
import { CODES, ISSUES } from '../src/log.js';
import { environment, mcp, memory, repository } from './helpers.js';

process.env.MEMORY_KEY = 'test-key';
const agent = { host: 'claude-code 2' };
const logOf = ({ database }) => (existsSync(`${database}.log`)
  ? readFileSync(`${database}.log`, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const names = (space) => logOf(space).map(({ issue }) => issue);
const cli = (space, args, input) => spawnSync(process.execPath, [path.join(repository, 'src', 'cli.js'), '--db', space.database, ...args], { cwd: space.root, env: environment, encoding: 'utf8', input });
const ticket = { kind: 'bug', title: 'read cuts long lines', details: 'I called read with lines="4" and expected the whole line.' };

test('normal work, with its ordinary refusals, writes no log at all', (t) => {
  const space = memory(t, agent);
  const { call, project } = space;
  writeFileSync(path.join(project, 'a.txt'), 'text of a file');
  for (const [who, tool, args] of [
    ['A', 'start', { task: 'nothing here yet' }], ['A', 'find', { query: 'zebra' }], ['A', 'read', { name: 'no/such' }],
    ['A', 'write', { name: 'a/b', about: 'one', content: 'text', tags: ['x', ' x '] }], ['A', 'write', { name: 'f/a', about: 'file', file: 'a.txt' }],
    ['A', 'write', { name: 's/a', about: 'secret', content: 'pw 12345678', kind: 'secret' }], ['A', 'edit', { name: 's/a', about: 'a secret', why: 'x' }],
    ['B', 'start', {}], ['B', 'write', { name: 'a/b', about: 'two', content: 'other' }], ['B', 'edit', { name: 'a/b', about: 'two', why: 'x' }],
    ['B', 'edit', { name: 'a/b', old: 'nope', new: 'x', why: 'x' }], ['B', 'read', { name: 'a/b' }], ['B', 'read', { name: ['f/a', 's/a'] }],
    ['B', 'edit', { name: 'a/b', old: 'text', new: 'more', why: 'x' }], ['B', 'mark', { name: 'a/b', state: 'removed', why: 'x' }], ['B', 'read', { name: 'f/a' }],
    ['A', 'write', { name: 'g/a', about: 'goal', kind: 'goal' }], ['A', 'mark', { name: 'g/a', state: 'working' }], ['A', 'children', { level: 'shared' }],
    ['A', 'feedback', ticket],
  ]) call(who, tool, args);
  assert.deepEqual(names(space), []);
  assert.equal(cli(space, ['log']).stdout, 'No issues in the last 30 days.\n');
  assert.equal(existsSync(`${space.database}.log`), false, 'reading it creates nothing either');
});

// How to bring about each issue. Every session has called start before.
const PROVOKE = {
  fault: ({ call, store }) => {
    store.db.exec("CREATE TRIGGER broken BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'simulated'); END");
    assert.match(call('A', 'write', { name: 'a/b', about: 'x' }), /^!DATABASE_ERROR: simulated/);
  },
  'no-backup': (space) => cli(space, ['backup', path.join(space.root, 'no-such-drive', 'copy.gz')]),
  contradiction: (space) => {
    space.call('A', 'write', { name: 'a/b', about: 'x' });
    space.store.db.exec('DELETE FROM search');
    assert.match(cli(space, ['backup', path.join(space.root, 'copy.gz')]).stdout, /^Copied to .*\nPROBLEM .*: 1 items missing from the search/);
  },
  stuck: ({ call }, t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    for (const wait of [0, 10, 5000, 5000, 5000]) {
      now += wait;
      call('A', 'mark', { name: 'no/such', state: 'done' });
    }
  },
  misfit: ({ call }) => call('A', 'write', { nam: 'a/b' }),
  blocked: ({ call, project }) => {
    writeFileSync(path.join(project, '.env'), 'x');
    call('A', 'write', { name: 'a/env', about: 'x', file: '.env' });
  },
  'no-start': ({ call }) => call('NEW', 'find', { query: 'zebra' }),
  'rules-cut': ({ call }) => {
    for (let k = 0; k < 30; k++) call('A', 'write', { name: `rule/${k}`, about: `Rule ${k} ${'x'.repeat(250)}`, content: 'y'.repeat(700), kind: 'instruction' });
    call('A', 'start');
  },
  collision: ({ call }) => {
    call('A', 'write', { name: 'g/a', about: 'goal', kind: 'goal' });
    call('A', 'mark', { name: 'g/a', state: 'working' });
    call('B', 'mark', { name: 'g/a', state: 'working' });
  },
  'no-session': ({ call }) => call('A', 'start', {}, { unnamed: true }),
  'moved-folder': ({ call, project, root }) => {
    call('A', 'write', { name: 'a/b', about: 'x' });
    mkdirSync(path.join(root, 'new'));
    renameSync(project, path.join(root, 'new', 'project'));
    call('B', 'start', {}, { dir: path.join(root, 'new', 'project') });
  },
  'wide-folder': ({ call }) => {
    call('A', 'start', {}, { dir: '/' });
    call('A', 'write', { name: 'a/b', about: 'x' }, { dir: '/' });
  },
  cut: ({ call }) => call('A', 'write', { name: 'a/b', about: 'x', tags: ['y'.repeat(101)] }),
  unreadable: ({ call, project }) => {
    const file = path.join(project, 'a.txt');
    writeFileSync(file, 'x');
    call('A', 'write', { name: 'f/a', about: 'x', file });
    chmodSync(file, 0);
    assert.match(call('A', 'read', { name: 'f/a' }), /the original cannot be read/);
  },
  'secret-unchecked': ({ call }, t) => {
    call('A', 'write', { name: 's/a', about: 'x', content: 'pw 12345678', kind: 'secret' });
    t.after(() => { process.env.MEMORY_KEY = 'test-key'; });
    process.env.MEMORY_KEY = 'another';
    call('A', 'edit', { name: 's/a', about: 'y', why: 'x' });
  },
  slow: ({ call }, t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => { now += 1500; return now; });
    call('A', 'find', { query: 'zebra' });
  },
  long: ({ call }) => {
    call('A', 'write', { name: 'a/b', about: 'x' });
    for (let k = 0; k < 40; k++) call('A', 'edit', { name: 'a/b', about: `x${k}`, why: 'z'.repeat(800) });
    call('A', 'read', { name: 'a/b', history: true });
  },
  'found-elsewhere': ({ call, other }) => {
    call('A', 'write', { name: 'k/port', about: 'kiosk port', content: 'kiosk port 9444', directory: other });
    assert.match(call('A', 'find', { query: 'kiosk port' }), /^No item here has all your words\. Elsewhere:/);
  },
  'not-saved': ({ call }) => {
    call('A', 'write', { name: 'n/saved', about: 'first' });
    assert.match(call('A', 'write', { name: 'n/saved', about: 'second' }), /^!ALREADY_EXISTS/);
    for (let k = 0; k < 5; k++) call('A', 'find', { query: 'zebra' });
  },
  'import-skipped': (space) => {
    const folder = path.join(space.root, '.serena', 'memories');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'empty.md'), '\n');
    writeFileSync(path.join(folder, 'held.md'), 'Deploy: password: heron77');
    assert.match(cli(space, ['import', 'serena']).stdout, /0 added/);
  },
};

test('every defined issue is logged when it happens, once and as nothing else', async (t) => {
  assert.deepEqual(Object.keys(PROVOKE).sort(), Object.keys(ISSUES).sort(), 'each issue has a case here');
  for (const [issue, provoke] of Object.entries(PROVOKE)) {
    await t.test(issue, (t) => {
      const space = memory(t, agent);
      for (const who of ['A', 'B']) space.call(who, 'start');
      provoke(space, t);
      assert.deepEqual(names(space), [issue]);
      t.mock.restoreAll();
      const { stdout } = cli(space, ['log']);
      assert.ok(stdout.startsWith('1 issue in the last 30 days, 1 new') && stdout.includes(`\n${issue}, 1: ${ISSUES[issue].description} (look at: ${ISSUES[issue].lookAt})\n  NEW `), stdout);
      assert.ok(stdout.includes(`memory ${VERSION}`), stdout);
      assert.match(stdout, /expected \d+, actual \d+/, stdout);
      const [entry] = logOf(space);
      assert.equal(entry.version, VERSION);
      assert.equal(typeof entry.expected, 'number');
      assert.equal(typeof entry.actual, 'number');
      assert.match(entry.where, /^src\/[a-z]+\.js:\d+/);
      assert.equal(entry.lookAt, ISSUES[issue].lookAt);
    });
  }
});

test('no error code in the source is left without a decision whether it is logged', () => {
  const folder = path.join(repository, 'src');
  const used = readdirSync(folder).flatMap((name) => [...readFileSync(path.join(folder, name), 'utf8')
    .matchAll(/(?:fail\((?:[^\n]*?), |new MemoryError\(|report\(error, )'([A-Z_]+)'/g)].map((match) => match[1]));
  assert.ok(new Set(used).size > 20, 'the pattern still finds them');
  const known = Object.values(CODES).flat();
  assert.deepEqual([...new Set(used)].filter((code) => !known.includes(code)), []);
  assert.equal(new Set(known).size, known.length, 'none is in two groups');
});

test('a repeated issue is written once, and the log never holds a password', (t) => {
  const space = memory(t, agent);
  const { call } = space;
  for (let k = 0; k < 5; k++) call('A', 'write', { nam: 'x' });
  assert.equal(names(space).filter((issue) => issue === 'misfit').length, 1);
  call('A', 'write', { name: 'db/hunter2xyz9', about: 'x', content: 'password hunter2xyz9', kind: 'secret' });
  call('A', 'write', { name: 'a/b', about: 'x', content: 'password: hunter2xyz9', bad: 1 });
  call('A', 'feedback', { ...ticket, details: 'password: hunter2xyz9' });
  assert.equal(names(space).filter((issue) => issue === 'misfit').length, 3);
  assert.equal(readFileSync(`${space.database}.log`, 'utf8').includes('hunter2'), false);
});

test('a save is refused when the database was taken away from under the server', (t) => {
  for (const lose of [(file) => renameSync(file, `${file}.old`), (file) => { rmSync(`${file}-wal`); rmSync(`${file}-shm`); }]) {
    const space = memory(t, agent);
    space.call('A', 'start');
    assert.match(space.call('A', 'write', { name: 'a/b', about: 'x' }), /^Saved/);
    lose(space.database);
    assert.match(space.call('A', 'write', { name: 'a/c', about: 'x' }), /^!DATABASE_LOST: .*Nothing was done/);
    assert.deepEqual(names(space), ['fault']);
  }
});

test('whoever works on this server is told of tickets and issues at the start, until the log was read', (t) => {
  const space = memory(t, agent);
  const start = (dir) => /ABOUT THIS MEMORY SERVER.*/.exec(space.call('M', 'start', {}, { dir }))?.[0];
  assert.equal(start(repository), undefined);
  space.call('A', 'start');
  space.call('A', 'write', { nam: 'x' });
  space.call('A', 'feedback', ticket);
  assert.match(start(repository), /tell the user: 1 open ticket, see find with query="ticket\/" \(to close one, mark it done and say why\); 1 new issue in its log \(1 misfit\), see: node .*cli\.js log/);
  assert.match(start(path.join(repository, 'src')), /1 open ticket/);
  assert.equal(start(space.project), undefined, 'nobody else is bothered');
  assert.match(cli(space, ['log', '--session', 'A']).stdout, /^1 issue in session A[\s\S]*write \(nam\).*write has no argument nam/);
  assert.match(start(repository), /1 new issue/, 'a look at one session does not settle it');
  assert.match(cli(space, ['log']).stdout, /1 new since/);
  assert.match(cli(space, ['log']).stdout, /^1 issue in the last 30 days, 0 new/);
  assert.doesNotMatch(start(repository), /issue/);
  space.call('M', 'mark', { name: 'ticket/read-cuts-long-lines', state: 'done', why: 'fixed' }, { dir: repository });
  assert.equal(start(repository), undefined);
});

test('a ticket reaches the folder of this server from any project, and the same one is not filed twice', (t) => {
  const { call, project, other } = memory(t, agent);
  call('A', 'children', { level: 'none' });
  assert.match(call('A', 'feedback', ticket), /^Filed as ticket\/read-cuts-long-lines\./, 'also from an agent that is refused for want of a key');
  assert.match(call('A', 'feedback', ticket), /^Already filed/);
  assert.match(call('B', 'feedback', { ...ticket, details: 'It cut mine too.' }, { dir: other }), /^Added to the ticket/);
  assert.match(call('B', 'find', { query: 'ticket/' }, { dir: other }), /1 item\nticket\/read-cuts-long-lines {2}\(open\)/, 'tickets are visible from any project');
  const read = () => call('M', 'read', { name: 'ticket/read-cuts-long-lines' }, { dir: repository });
  const text = read();
  for (const part of ['Bug: read cuts long lines', 'expected the whole line', `Filed from ${project} by session A, claude-code 2`, 'It cut mine too', `Filed from ${other}`]) assert.ok(text.includes(part), part);
  const close = { name: 'ticket/read-cuts-long-lines', state: 'done' };
  assert.match(call('M', 'mark', close, { dir: repository }), /^!INVALID_ARGUMENT: why is required to close a ticket/);
  assert.match(call('M', 'mark', { ...close, why: 'lines are whole now' }, { dir: repository }), /is now done/);
  call('B', 'feedback', { ...ticket, details: 'It is back.' });
  assert.match(read(), /\[note\][\s\S]*It is back/, 'a ticket that comes back is open again');
  assert.match(call('A', 'feedback', { ...ticket, title: ' ' }), /^!INVALID_ARGUMENT/);
  assert.match(call('A', 'feedback', { ...ticket, kind: 'question' }), /^!INVALID_ARGUMENT/);
});

test('whoever files something again under another title learns what became of the first ticket', (t) => {
  const { call } = memory(t, agent);
  const file = (title) => call('A', 'feedback', { kind: 'feature', title, details: 'I needed it.' });
  assert.doesNotMatch(file('No last-opened date per item, so stale entries cannot be listed'), /Earlier/);
  assert.doesNotMatch(file('Cannot show two entries side by side'), /Earlier/, 'another subject');
  const second = file('No way to see when an item was last opened');
  assert.match(second, /^Filed as ticket\/no-way[\s\S]*Earlier tickets[^\n]*\n  ticket\/no-last-opened-date\S* \(open\): Feature request: No last-opened date/);
  const first = /ticket\/no-last-opened\S*/.exec(second)[0];
  call('M', 'mark', { name: first, state: 'removed', why: 'it would cost a save with every read' }, { dir: repository });
  assert.match(file('An item does not say when it was last opened'), /\(declined, because: it would cost a save with every read\)/);
  const again = call('B', 'feedback', { kind: 'feature', title: 'No last-opened date per item, so stale entries cannot be listed', details: 'I needed it too.' });
  assert.match(again, /^Added to the ticket ticket\/no-last-opened\S*, which existed already \(declined, because: it would cost a save with every read\) and is open again\./);
  const reopened = call('M', 'read', { name: first }, { dir: repository });
  assert.match(reopened, /I needed it\.[\s\S]*I needed it too\./);
  assert.doesNotMatch(reopened, /declined/, 'open again');
  assert.equal(call('M', 'find', { query: 'ticket/' }, { dir: repository }).split(`${first}  `).length, 2, 'one item, not two of the same name');
  assert.match(call('M', 'read', { name: 'ticket/no-way-to-see-when-an-item-was-last-opened' }, { dir: repository }), /Perhaps the same as ticket\/no-last-opened[\s\S]*with memory \d+\.\d+\.\d+, code of 20\d\d-/);
});

test('the server logs what never reaches a tool', async (t) => {
  const space = memory(t);
  const server = mcp(t, space.database, { cwd: space.project });
  await server.ready;
  await assert.rejects(server.call('search', {}));
  await server.call('start');
  const lost = mcp(t, `${space.database}x`, { cwd: space.project });
  lost.ready.catch(() => {});
  assert.equal((await lost.closed).code, 1);
  assert.deepEqual(logOf(space).map(({ code, detail }) => `${code}: ${detail}`), ['UNKNOWN_TOOL: Tool search not found']);
  assert.deepEqual(logOf({ database: `${space.database}x` }).map(({ code }) => code), ['DATABASE_NOT_FOUND']);
});

test('the server recognises Claude Code, and logs when it does not say which session is calling', async (t) => {
  const space = memory(t);
  const modernClient = { name: 'claude-code', version: '2.1.358' };
  const named = mcp(t, space.database, { cwd: space.project, modernClient, env: { ...environment, CLAUDE_CODE_SESSION_ID: 'S1' } });
  await named.call('start');
  assert.match(await named.call('feedback', ticket), /^Filed/);
  space.call('M', 'start', {}, { dir: repository });
  assert.match(space.call('M', 'read', { name: 'ticket/read-cuts-long-lines' }, { dir: repository }), /by session S1, claude-code 2\.1\.358, with memory/);
  assert.deepEqual(logOf(space), []);
  await mcp(t, space.database, { cwd: space.project, modernClient }).call('start');
  assert.deepEqual(logOf(space).map(({ issue, host }) => [issue, host]), [['no-session', 'claude-code 2.1.358']]);
});

// Last, because the server process remembers that its log failed.
test('a log that cannot be written stops nothing, and is reported itself', (t) => {
  const space = memory(t, agent);
  mkdirSync(`${space.database}.log`);
  const said = t.mock.method(process.stderr, 'write', () => true);
  assert.match(space.call('A', 'write', { nam: 'x' }), /^!INVALID_ARGUMENT/);
  assert.match(space.call('A', 'write', { name: 'a/b', about: 'x' }), /^Saved/);
  assert.match(String(said.mock.calls[0].arguments[0]), /^LOG_ERROR/);
  assert.match(space.call('M', 'start', {}, { dir: repository }), /its log cannot be used \(EISDIR\)/);
});
