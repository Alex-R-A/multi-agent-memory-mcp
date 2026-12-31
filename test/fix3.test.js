import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDatabase, openStore } from '../src/database.js';
import { COMMIT, VERSION } from '../src/definitions.js';
import { ISSUES } from '../src/log.js';
import { runTool } from '../src/tools.js';
import { environment, memory, repository, workspace } from './helpers.js';

const note = (name, about, content, more = {}) => ({ name, about, content, ...more });
const logOf = ({ database }) => {
  if (!existsSync(`${database}.log`)) return [];
  const text = readFileSync(`${database}.log`, 'utf8').trim();
  return text ? text.split('\n').map((line) => JSON.parse(line)) : [];
};
const cli = (space, args, input) => spawnSync(process.execPath, [path.join(repository, 'src', 'cli.js'), '--db', space.database, ...args], {
  cwd: space.project, env: environment, encoding: 'utf8', input,
});

function readWhole(call, name) {
  let lines;
  let text = '';
  let before = '';
  for (let k = 0; k < 1000; k++) {
    const reply = call('A', 'read', { name, ...(lines ? { lines } : {}) });
    assert.ok(reply.length < 30000, `${reply.length} characters`);
    const next = /\n--- continues: read with lines="([^"]+)"/.exec(reply);
    const start = reply.indexOf('\n---\n') + 5;
    text += before + reply.slice(start, next ? next.index : undefined);
    if (!next) return text;
    before = next[1].includes('+') ? '' : '\n';
    lines = next[1];
  }
  throw new Error(`read of ${name} did not finish`);
}

test('find and read report shared matches elsewhere by folder and count, never names, and log found-elsewhere', (t) => {
  const { call, database, other } = memory(t);
  const earlier = process.env.MEMORY_KEY;
  process.env.MEMORY_KEY = 'test-key';
  t.after(() => { if (earlier === undefined) delete process.env.MEMORY_KEY; else process.env.MEMORY_KEY = earlier; });
  call('A', 'start');
  call('B', 'start');
  call('A', 'write', note('k/port', 'kiosk port', 'kiosk port 9444', { directory: other }));
  call('A', 'write', note('k/private', 'kiosk port private', 'kiosk port 9444', { directory: other, personal: true }));
  call('A', 'write', note('k/secret', 'kiosk port secret', 'kiosk port 9444', { directory: other, kind: 'secret' }));
  const expected = `No item here has all your words. Elsewhere: ${other} 1. Pass directory=${other} to search there.`;
  const found = call('B', 'find', { query: 'kiosk port' });
  assert.equal(found, expected);
  assert.doesNotMatch(found, /k\/port|k\/private|k\/secret/);
  const entry = logOf({ database }).find((row) => row.issue === 'found-elsewhere');
  assert.ok(entry);
  assert.equal(entry.expected, 0);
  assert.equal(entry.actual, 1);
  assert.match(entry.detail, /here 0, elsewhere 1/);
  assert.equal(entry.version, VERSION);
  assert.match(entry.where, /^src\/[a-z]+\.js:\d+/);
  assert.equal(entry.lookAt, ISSUES['found-elsewhere'].lookAt);
  assert.equal(call('B', 'read', { name: 'k/port' }), expected);
  assert.match(call('B', 'find', { query: 'only-private-elsewhere' }), /^Nothing/);
  call('A', 'write', note('k/local', 'kiosk local', 'kiosk port 1111'));
  assert.match(call('B', 'find', { query: 'kiosk port' }), /k\/local/);
});

test('start and find given a missing directory with no items say there is no folder', (t) => {
  const { call, project } = memory(t);
  call('A', 'start');
  call('A', 'write', note('p/one', 'present', 'zebra'));
  const missing = path.join(project, 'missing');
  assert.equal(call('A', 'start', {}, { dir: missing }), `There is no folder ${missing} (Memoria ${VERSION}, ${COMMIT})`);
  assert.equal(call('A', 'find', { query: 'zebra' }, { dir: missing }), `There is no folder ${missing}`);
  assert.equal(call('A', 'find', { query: 'zebra', directory: 'missing' }), `There is no folder ${missing}`);
});

test('a refused save logs not-saved after five calls or on exit, and a timely save clears it', (t) => {
  const space = memory(t, { host: 'claude-code 2' });
  const { call } = space;
  call('A', 'start');
  call('B', 'start');
  call('A', 'write', note('r/first', 'initial', 'body'));
  assert.match(call('B', 'edit', { name: 'r/first', about: 'changed', why: 'x' }), /^!READ_FIRST/);
  for (let k = 0; k < 4; k++) call('B', 'find', { query: 'zebra' });
  assert.equal(logOf(space).filter((row) => row.issue === 'not-saved').length, 0);
  call('B', 'find', { query: 'zebra' });
  let entries = logOf(space).filter((row) => row.issue === 'not-saved');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'r/first');
  assert.equal(entries[0].code, 'READ_FIRST');
  assert.match(entries[0].detail, /not saved within 5 calls/);
  assert.match(entries[0].where, /^src\/tools\.js:\d+/);
  assert.equal(entries[0].version, VERSION);
  call('A', 'write', note('r/second', 'initial', 'body'));
  assert.match(call('B', 'edit', { name: 'r/second', about: 'changed', why: 'x' }), /^!READ_FIRST/);
  call('B', 'read', { name: 'r/second' });
  assert.match(call('B', 'edit', { name: 'r/second', about: 'changed', why: 'x' }), /^Saved r\/second v2/);
  for (let k = 0; k < 6; k++) call('B', 'find', { query: 'zebra' });
  assert.equal(logOf(space).filter((row) => row.issue === 'not-saved' && row.name === 'r/second').length, 0);
  call('A', 'write', note('r/exit', 'initial', 'body'));
  const result = cli(space, ['write', '--session', 'B', '--args', JSON.stringify({ name: 'r/exit', about: 'changed' })]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ALREADY_EXISTS/);
  entries = logOf(space).filter((row) => row.issue === 'not-saved' && row.name === 'r/exit');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].code, 'ALREADY_EXISTS');
  assert.equal(entries[0].session, 'B');
  call('A', 'write', note('r/third', 'initial', 'body'));
  call('B', 'read', { name: 'r/third' });
  assert.match(call('B', 'edit', { name: 'r/third', old: 'nope', new: 'x', why: 'x' }), /^!NO_MATCH/);
  for (let k = 0; k < 5; k++) call('B', 'find', { query: 'zebra' });
  entries = logOf(space).filter((row) => row.issue === 'not-saved' && row.name === 'r/third');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].code, 'NO_MATCH');
  call('A', 'write', note('r/retry', 'initial', 'body'));
  assert.match(call('B', 'edit', { name: 'r/retry', about: 'changed', why: 'x' }), /^!READ_FIRST/);
  for (let k = 0; k < 3; k++) call('B', 'find', { query: 'zebra' });
  assert.match(call('B', 'edit', { name: 'r/retry', about: 'changed', why: 'x' }), /^!READ_FIRST/);
  for (let k = 0; k < 4; k++) call('B', 'find', { query: 'zebra' });
  assert.equal(logOf(space).filter((row) => row.issue === 'not-saved' && row.name === 'r/retry').length, 0);
  call('B', 'find', { query: 'zebra' });
  assert.equal(logOf(space).filter((row) => row.issue === 'not-saved' && row.name === 'r/retry').length, 1);
});

test('before is refused on a non-goal write; long queries note the 32-word cutoff and dotted versions are kept', (t) => {
  const { call } = memory(t);
  call('A', 'start');
  assert.match(call('A', 'write', note('a/note', 'x', 'y', { before: 'g/one' })), /^!INVALID_ARGUMENT: before is only for goals\. Nothing was saved\./);
  assert.match(call('A', 'read', { name: 'a/note' }), /^!NOT_FOUND/);
  call('A', 'write', { name: 'g/one', about: 'one', kind: 'goal' });
  call('A', 'write', { name: 'g/two', about: 'two', kind: 'goal' });
  assert.match(call('A', 'write', { name: 'g/three', about: 'three', kind: 'goal', before: 'g/one' }), /^Saved g\/three v1/);
  assert.deepEqual([...call('A', 'find', { kind: 'goal' }).matchAll(/^g\/(\w+)/gm)].map((match) => match[1]), ['three', 'one', 'two']);
  const forty = Array.from({ length: 40 }, (_, k) => `word${k}`).join(' ');
  assert.match(call('A', 'find', { query: forty }), /Note: only the first 32 words were searched; 8 more were not\./);
  assert.match(call('A', 'start', { task: forty }), /Note: only the first 32 words were searched; 8 more were not\./);
  call('A', 'write', note('v/both', 'walrus and version', 'version 0.1.1 walrus together'));
  call('A', 'write', note('v/walrus', 'walrus only', 'walrus only'));
  call('A', 'write', note('v/version', 'version only', 'version 0.1.1 only'));
  const found = call('A', 'find', { query: '0.1.1 walrus' });
  assert.match(found, /v\/both/);
  assert.match(found, /has all 2 words/);
  const versionOnly = call('A', 'find', { query: '0.1.1 quasar' });
  assert.match(versionOnly, /v\/version/);
  assert.match(versionOnly, /v\/version[\s\S]*has 1 of your 2 words: 0\.1\.1/);
});

test('import logs skipped notes and notes held back as possible secrets with counts', (t) => {
  const space = memory(t);
  const folder = path.join(space.project, '.serena', 'memories');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'good.md'), '# Good\n\nUse the slow linker.');
  writeFileSync(path.join(folder, 'empty.md'), '\n');
  writeFileSync(path.join(folder, 'held.md'), 'Deploy: password: heron77');
  const result = cli(space, ['import', 'serena']);
  assert.match(result.stdout, /1 added/);
  const entry = logOf(space).find((row) => row.issue === 'import-skipped');
  assert.ok(entry, result.stderr);
  assert.equal(entry.expected, 3);
  assert.equal(entry.actual, 1);
  assert.match(entry.detail, /1 note skipped, 1 note held back as possible secrets/);
  assert.match(entry.where, /^src\/cli\.js:\d+/);
  assert.equal(entry.version, VERSION);
});

test('log entries carry file and line, version, expected and actual numbers, resolved folder and look-at hints', (t) => {
  const space = memory(t, { host: 'claude-code 2' });
  const { call, project, root } = space;
  call('A', 'start');
  const link = path.join(root, 'project-link');
  symlinkSync(project, link);
  call('A', 'write', note('a/b', 'x', 'y', { tags: ['z'.repeat(101)], directory: link }));
  const cut = logOf(space).find((row) => row.issue === 'cut');
  assert.ok(cut);
  assert.equal(cut.dir, project);
  assert.match(cut.where, /^src\/tools\.js:\d+/);
  assert.equal(cut.version, VERSION);
  assert.equal(typeof cut.expected, 'number');
  assert.equal(typeof cut.actual, 'number');
  assert.equal(cut.lookAt, ISSUES.cut.lookAt);
  for (let k = 0; k < 30; k++) call('A', 'write', note(`rule/${k}`, `Rule ${k} ${'x'.repeat(250)}`, 'y'.repeat(700), { kind: 'instruction' }));
  const reply = call('A', 'start');
  const left = Number(/(\d+) MORE RULES NOT SHOWN/.exec(reply)?.[1]);
  assert.ok(left > 0);
  const rulesCut = logOf(space).find((row) => row.issue === 'rules-cut');
  assert.ok(rulesCut);
  assert.equal(rulesCut.expected, 30);
  assert.equal(rulesCut.actual, 30 - left);
  for (const info of Object.values(ISSUES)) {
    assert.equal(typeof info.description, 'string');
    assert.equal(typeof info.lookAt, 'string');
    assert.ok(info.lookAt.length > 0);
  }
  const shown = cli(space, ['log']).stdout;
  assert.match(shown, new RegExp(`memory ${VERSION.replaceAll('.', '\\.')}`));
  assert.match(shown, /expected 30, actual \d+/);
  assert.match(shown, /look at: src\//);
  assert.match(shown, /at src\/tools\.js:\d+/);
});

test('find ticket/ shows the closing reason from the version that closed the ticket after later edits', (t) => {
  const { call, other } = memory(t);
  call('A', 'feedback', { kind: 'bug', title: 'Broken widget', details: 'It broke.' });
  call('M', 'mark', { name: 'ticket/broken-widget', state: 'done', why: 'fixed now' }, { dir: repository });
  call('M', 'edit', { name: 'ticket/broken-widget', new: 'Follow-up note.' }, { dir: repository });
  assert.match(call('B', 'find', { query: 'ticket/' }, { dir: other }), /ticket\/broken-widget {2}\(done, because: fixed now\)/);
  call('A', 'feedback', { kind: 'feature', title: 'Missing widget', details: 'I want it.' });
  call('M', 'mark', { name: 'ticket/missing-widget', state: 'removed', why: 'will not do' }, { dir: repository });
  assert.match(call('B', 'find', { query: 'ticket/' }, { dir: other }), /ticket\/missing-widget {2}\(declined, because: will not do\)/);
});

test('durability round trips zero bytes, emoji, CRLF, control characters and 8M characters after close and reopen', (t) => {
  const space = workspace(t);
  createDatabase(space.database);
  let store = openStore(space.database);
  t.after(() => { try { store.close(); } catch { /* Already closed on a failure path. */ } });
  const call = (session, tool, args = {}, caller = {}) => {
    try { return runTool(store, tool, args, { session, dir: space.project, ...caller }); }
    catch (error) { return `!${error.code ?? `CRASH ${error.stack}`}: ${error.message}`; }
  };
  call('A', 'start');
  const cases = {
    'dur/zero': 'zero\0byte\nsecond\0line',
    'dur/emoji': `${'a'.repeat(11999)}😀${'b'.repeat(100)}`,
    'dur/crlf': 'line one\r\nline two\r\n\r\nlast\r\n',
    'dur/controls': '\0\x01\x02\x1f\x7f\u0085\u2028\u2029\nend',
    'dur/large': 'x'.repeat(8_000_000),
  };
  for (const [name, content] of Object.entries(cases)) {
    assert.match(call('A', 'write', note(name, 'durability', content)), /^Saved /);
  }
  store.close();
  store = openStore(space.database);
  for (const [name, content] of Object.entries(cases)) {
    assert.equal(readWhole(call, name), content, name);
  }
});
