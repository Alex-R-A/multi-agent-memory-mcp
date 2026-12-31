import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { decodeProject } from '../src/import.js';
import { environment, memory, repository } from './helpers.js';

const encode = (folder) => folder.replace(/[^a-zA-Z0-9]/g, '-');

function claudeHome({ root, project }) {
  const folder = path.join(root, '.claude', 'projects', encode(project), 'memory');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'MEMORY.md'), '- [Lib](no-lib.md) - index');
  writeFileSync(path.join(folder, 'no-lib.md'), '---\nname: no-library\ndescription: "Use \\"plain\\" dates"\nmetadata:\n  type: feedback\n---\n\nNo library. See [[clock]] and [[unknown]].\n');
  writeFileSync(path.join(folder, 'clock.md'), '---\nname: clock\ndescription: The clock uses UTC\ntype: project\n---\nUTC everywhere.');
  writeFileSync(path.join(folder, 'plain.md'), '# Plain\n\nNo header at all, and a stray \0 byte.');
  utimesSync(path.join(folder, 'clock.md'), new Date(), new Date(Date.now() - 10 * 86400000));
  return folder;
}

const cli = (space, args) => spawnSync(process.execPath, [path.join(repository, 'src/cli.js'), '--db', space.database, ...args],
  { cwd: space.project, encoding: 'utf8', env: { ...environment, HOME: space.root } });

test('built-in notes arrive with their summary, age and links, and a second run only brings changes', (t) => {
  const { call, ...space } = memory(t);
  const folder = claudeHome(space);
  assert.match(cli(space, ['import', 'claude', '--dry-run']).stdout, new RegExp(`${space.project}: 3 notes\n3 notes in 1 project\\. Nothing was saved`));
  assert.match(call('A', 'start'), /^no memory for .*; pass directory if your project is elsewhere/);
  assert.match(cli(space, ['import', 'claude']).stdout, /3 added, 0 updated, 0 unchanged/);
  const note = call('A', 'read', { name: 'feedback/no-lib' });
  assert.match(note, /Use "plain" dates[\s\S]*See \[\[project\/clock\]\] and \[\[unknown\]\]\.[\s\S]*Mentions:\n {2}project\/clock/);
  assert.match(call('A', 'read', { name: 'project/clock' }), /10d ago/);
  const plain = call('A', 'read', { name: 'note/plain' });
  assert.ok(plain.includes('Plain: No header at all, and a stray byte.') && plain.includes('a stray \0 byte'));
  call('A', 'edit', { name: 'feedback/no-lib', new: 'Changed by an agent.' });
  writeFileSync(path.join(folder, 'no-lib.md'), '---\nname: no-library\ntype: feedback\n---\nChanged in the file too.');
  writeFileSync(path.join(folder, 'plain.md'), '# Plain\n\nNow longer.');
  assert.match(cli(space, ['import', 'claude']).stdout, /0 added, 1 updated, 1 unchanged, 1 kept because they changed here/);
  assert.match(call('A', 'read', { name: 'feedback/no-lib' }), /Changed by an agent/);
  assert.match(call('A', 'read', { name: 'note/plain' }), /v2[\s\S]*Now longer/);
  writeFileSync(path.join(folder, 'clock.md'), '---\nname: clock\ndescription: The clock uses local time\ntype: project\n---\nUTC everywhere.');
  assert.match(cli(space, ['import', 'claude']).stdout, /1 updated/, 'only the summary changed');
  assert.match(call('A', 'find', { query: 'clock' }), /The clock uses local time/);
});

test('notes written straight into MEMORY.md are not lost, and a plain index is not a note', (t) => {
  const { call, ...space } = memory(t);
  const folder = path.join(space.root, '.claude', 'projects', encode(space.project), 'memory');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'MEMORY.md'), '# Memory\n\n- [Clock](clock.md) - index line\n\n## Build\n- Use the slow linker.\n');
  assert.match(cli(space, ['import', 'claude']).stdout, /1 added/);
  const note = call('A', 'read', { name: 'note/memory-md' });
  assert.match(note, /MEMORY\.md itself: Memory, Build[\s\S]*Use the slow linker/);
  assert.doesNotMatch(note, /index line/);
  writeFileSync(path.join(folder, 'MEMORY.md'), '# Memory\n- [Clock](clock.md) - index line\n* [Other](other.md): another\n');
  assert.match(cli(space, ['import', 'claude']).stdout, /^0 notes in 0 projects/);
});

test('notes of the home folder are skipped unless it is named, because every project would see them', (t) => {
  const space = memory(t);
  claudeHome({ root: space.root, project: space.root });
  assert.match(cli(space, ['import', 'claude']).stdout, /SKIPPED .*3 notes\. Every project below would see them[\s\S]*0 notes in 0 projects/);
  assert.match(cli(space, ['import', 'claude', '--directory', space.root]).stdout, /3 added/);
});

test('a note holding a password is left out and named, and ordinary talk about passwords is not', (t) => {
  const { call, ...space } = memory(t);
  const folder = claudeHome(space);
  const held = ['ssh via `sshpass -p heron host`', 'curl -u admin:heron1 http://x', 'mongodb://root:heron@db/x', 'password: heron77', 'DB_PASSWORD=heron-77x', 'export GITHUB_TOKEN="heron77abc"', 'token sk-abcdefghijklmnop1234',
    '-----BEGIN RSA PRIVATE KEY-----'];
  held.forEach((text, k) => writeFileSync(path.join(folder, `held-${k}.md`), `Deploy: ${text}`));
  const fine = ['CACHE_KEY=user:42', 'export MEMORY_KEY="$(security find)"', 'API_KEY=<yours1>', 'the password is hard-coded in the script', 'use sshpass -p "$PASS"', 'mongodb://user:<password>@db', 'log in at https://x.local/login:8080/a', 'secret: ask the user'];
  fine.forEach((text, k) => writeFileSync(path.join(folder, `fine-${k}.md`), text));
  assert.equal(cli(space, ['import', 'claude', '--dry-run']).stdout.match(/NOT IMPORTED/g).length, held.length);
  const { stdout } = cli(space, ['import', 'claude']);
  assert.match(stdout, new RegExp(`${3 + fine.length} added`));
  held.forEach((_, k) => assert.match(stdout, new RegExp(`NOT IMPORTED.*held-${k}\\.md`)));
  assert.doesNotMatch(stdout + call('A', 'find', { query: 'heron' }), /heron[^"]/);
});

test('Serena notes keep their names and an unknown source is refused', (t) => {
  const { call, ...space } = memory(t);
  mkdirSync(path.join(space.project, '.serena/memories/api'), { recursive: true });
  writeFileSync(path.join(space.project, '.serena/memories/api/login.md'), '# Login\n\nUse the token header.');
  writeFileSync(path.join(space.project, '.serena/memories/empty.md'), '\n');
  assert.match(cli(space, ['import', 'serena']).stdout, /1 added.*skipped, empty, with too long a name or with the name of another: .*empty\.md/);
  assert.match(call('A', 'read', { name: 'api/login' }), /Login: Use the token header\./);
  assert.match(cli(space, ['import', 'other']).stderr, /import claude or import serena/);
});

test('an encoded project name leads back to every folder that fits it', (t) => {
  const { root } = memory(t);
  for (const name of ['my_app', 'my-app', 'my']) mkdirSync(path.join(root, name, 'app.v2'), { recursive: true });
  assert.deepEqual(decodeProject(encode(path.join(root, 'my', 'app.v2')), root).sort(), [path.join(root, 'my', 'app.v2')]);
  assert.deepEqual(decodeProject(encode(path.join(root, 'my-app')), root).sort(), [path.join(root, 'my-app'), path.join(root, 'my_app')]);
  assert.deepEqual(decodeProject(encode(path.join(root, 'gone')), root), []);
});

test('a note that was renamed here does not come back under its old name', (t) => {
  const { call, ...space } = memory(t);
  claudeHome(space);
  cli(space, ['import', 'claude']);
  call('A', 'read', { name: 'project/clock' });
  assert.match(call('A', 'edit', { name: 'project/clock', rename: 'time/zone', about: 'The clock uses local time', why: 'measured' }), /^Saved/);
  assert.match(cli(space, ['import', 'claude']).stdout, /0 added, 0 updated, .* 1 kept/);
  assert.match(call('A', 'read', { name: 'project/clock' }), /^time\/zone [\s\S]*local time/);
});

test('two notes whose names become the same do not replace each other', (t) => {
  const { call, ...space } = memory(t);
  const folder = path.join(space.project, '.serena/memories');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'a b.md'), 'First text');
  writeFileSync(path.join(folder, 'a-b.md'), 'Second text');
  for (const expected of [/1 added, 0 updated.*name of another: .*a-b\.md/, /0 added, 0 updated, 1 unchanged.*name of another: .*a-b\.md/]) assert.match(cli(space, ['import', 'serena']).stdout, expected);
  assert.match(call('A', 'read', { name: 'a-b' }), /v1[\s\S]*First text/);
});

test('a second import names the notes whose news it did not bring over', (t) => {
  const { call, ...space } = memory(t);
  const folder = claudeHome(space);
  cli(space, ['import', 'claude']);
  for (const name of ['project/clock', 'note/plain']) call('A', 'mark', { name, state: 'working' });
  writeFileSync(path.join(folder, 'clock.md'), '---\nname: clock\ndescription: The clock uses UTC\ntype: project\n---\nSTOP: the customer cancelled.');
  const { stdout } = cli(space, ['import', 'claude']);
  assert.match(stdout, /2 kept[\s\S]*KEPT AS IT IS HERE.*clock\.md \(project\/clock\)/);
  assert.doesNotMatch(stdout, /KEPT AS IT IS HERE.*plain\.md/);
});

test('a note that changed its type is still the same note, and a folder named like a note does no harm', (t) => {
  const { call, ...space } = memory(t);
  const folder = claudeHome(space);
  mkdirSync(path.join(folder, 'drafts.md'));
  assert.match(cli(space, ['import', 'claude']).stdout, /3 added/);
  writeFileSync(path.join(folder, 'clock.md'), '---\nname: clock\ndescription: The clock uses UTC\ntype: reference\n---\nUTC everywhere.');
  assert.match(cli(space, ['import', 'claude']).stdout, /0 added, [12] updated/);
  assert.match(call('A', 'read', { name: 'project/clock' }), /^reference\/clock /);
  assert.match(call('A', 'find', { query: 'project/' }), /Nothing found/);
  assert.match(cli(space, ['import', 'claude']).stdout, /0 added, 0 updated, 3 unchanged/);
});
