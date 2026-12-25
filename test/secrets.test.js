import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { environment, memory, repository } from './helpers.js';

process.env.MEMORY_KEY = 'test-key';
const PASSWORD = 'Pine-Ridge-7710';
const secret = { name: 'ops/db-login', kind: 'secret', about: 'Login for the test database', content: `user ops\npassword ${PASSWORD}` };
const onDisk = ({ root, store }) => {
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return Buffer.concat(readdirSync(root).filter((name) => name.startsWith('memory.sqlite3')).map((name) => readFileSync(path.join(root, name))));
};

test('a secret is readable by name and nowhere else, neither in replies nor on disk', (t) => {
  const { call, project, ...space } = memory(t);
  call('A', 'write', secret);
  assert.match(call('B', 'read', { name: 'ops/db-login' }), new RegExp(PASSWORD));
  assert.match(call('B', 'read', { name: ['ops/db-login'] }), new RegExp(PASSWORD));
  const elsewhere = [call('B', 'start', { task: 'database login' }), call('B', 'find', { query: 'database login' }), call('B', 'find', { query: PASSWORD }),
    call('B', 'find', { query: 'ops/' }), call('B', 'read', { name: 'ops/' }), call('B', 'read', { name: 'ops/db-login', save_to: 'x.txt' })];
  for (const reply of elsewhere) assert.doesNotMatch(reply, new RegExp(PASSWORD));
  assert.match(elsewhere[1], /encrypted; read it by name/);
  assert.match(elsewhere[2], /^Nothing found/);
  assert.match(elsewhere[5], /^!NOT_ALLOWED/);
  assert.deepEqual(readdirSync(project), ['inner']);
  assert.equal(onDisk(space).includes(PASSWORD), false);
});

test('secrets need the right key, and everything else works without it', (t) => {
  const { call } = memory(t);
  t.after(() => { process.env.MEMORY_KEY = 'test-key'; });
  call('A', 'write', secret);
  process.env.MEMORY_KEY = 'another';
  assert.match(call('A', 'read', { name: 'ops/db-login' }), /^!WRONG_KEY/);
  delete process.env.MEMORY_KEY;
  assert.match(call('A', 'read', { name: 'ops/db-login' }), /^!LOCKED/);
  assert.match(call('A', 'write', { ...secret, name: 'ops/other' }), /^!LOCKED.*Nothing was done/);
  assert.match(call('A', 'find', { query: 'ops/' }), /^1 item\n/);
  assert.match(call('A', 'edit', { name: 'ops/db-login', about: 'Login for staging', why: 'moved' }), /v2/);
  assert.match(call('A', 'mark', { name: 'ops/db-login', state: 'done' }), /done/);
  process.env.MEMORY_KEY = 'test-key';
  assert.match(call('A', 'read', { name: 'ops/db-login' }), new RegExp(PASSWORD));
});

test('a password repeated in readable fields is refused', (t) => {
  const { call } = memory(t);
  for (const more of [{ about: `Login ${PASSWORD}` }, { tags: [PASSWORD.toLowerCase()] }, { name: `ops/${PASSWORD}` }, { why: `was ${PASSWORD}` }]) {
    assert.match(call('A', 'write', { ...secret, ...more }), /^!INVALID_ARGUMENT: Part of the secret/);
  }
  assert.match(call('A', 'write', { ...secret, about: 'Login for user ops' }), /^Saved/, 'an ordinary word may repeat');
  for (const more of [{ about: PASSWORD, why: 'x' }, { about: 'Login', why: PASSWORD }, { tags: [PASSWORD], why: 'x' }]) {
    assert.match(call('A', 'edit', { name: secret.name, ...more }), /^!INVALID_ARGUMENT: Part of the secret/);
  }
  assert.match(call('A', 'mark', { name: secret.name, state: 'removed', why: `${PASSWORD} expired` }), /^!INVALID_ARGUMENT: Part of the secret/);
});

test('turning a note into a secret also seals its earlier versions', (t) => {
  const { call, ...space } = memory(t);
  call('A', 'write', { name: 'ops/db-login', about: 'Login', content: `password ${PASSWORD}` });
  call('A', 'mark', { name: 'ops/db-login', state: 'working' });
  call('A', 'write', { ...secret, why: 'was not encrypted' });
  assert.equal(onDisk(space).includes(PASSWORD), false);
  assert.match(call('A', 'read', { name: 'ops/db-login', version: 1 }), new RegExp(PASSWORD));
  assert.match(call('A', 'read', { name: 'ops/db-login', version: 2 }), new RegExp(PASSWORD));
  assert.match(call('A', 'find', { query: PASSWORD }), /^Nothing found/);
});

test('sealing a note clears the search index, old summaries and reasons', (t) => {
  const { call, ...space } = memory(t);
  call('A', 'write', { name: 'ops/db-login', about: `Login zebra7710`, content: 'password zebra7710' });
  call('A', 'edit', { name: 'ops/db-login', about: 'Login', why: 'zebra7710 was in the summary' });
  assert.equal(onDisk(space).includes('zebra7710'), true, 'the search below can find it');
  call('A', 'write', { name: 'ops/db-login', kind: 'secret', about: 'Login', content: 'password zebra7710', why: 'seal it' });
  assert.equal(onDisk(space).includes('zebra7710'), false);
  assert.match(call('A', 'read', { name: 'ops/db-login', version: 1 }), /password zebra7710/);
});

test('the stored record of a call does not let anyone test guesses of a password', (t) => {
  const { call, store, project } = memory(t);
  t.after(() => { process.env.MEMORY_KEY = 'test-key'; });
  const args = { about: 'Door', content: '4711', kind: 'secret', name: 'ops/door' };
  call('A', 'write', args);
  assert.match(call('A', 'write', args), /^Already saved/);
  const guess = createHash('sha256').update(JSON.stringify(['write', project, 'A', JSON.stringify(Object.entries(args)), undefined])).digest('hex');
  const stored = () => store.all('SELECT call FROM versions ORDER BY version').map((row) => row.call);
  assert.notEqual(stored()[0], guess);
  delete process.env.MEMORY_KEY;
  call('A', 'write', { name: 'ops/gate', about: 'Gate', content: '4712' });
  process.env.MEMORY_KEY = 'test-key';
  call('A', 'write', { name: 'ops/gate', about: 'Gate', content: '4712', kind: 'secret', why: 'seal it' });
  assert.equal(store.get("SELECT call FROM versions v JOIN items i ON i.id = v.item WHERE i.name = 'ops/gate' AND v.version = 1").call, null);
});

test('a key file can be saved, but only as a secret', (t) => {
  const { call, project } = memory(t);
  writeFileSync(path.join(project, 'server.pem'), 'KEY-abc-12345');
  assert.match(call('A', 'write', { name: 'ops/key', about: 'Server key', file: 'server.pem' }), /^!LOOKS_SECRET.*kind="secret"/);
  assert.match(call('A', 'write', { name: 'ops/key', about: 'Server key', file: 'server.pem', kind: 'secret' }), /^Saved/);
  assert.match(call('B', 'read', { name: 'ops/key' }), /KEY-abc-12345/);
});

test('erasing needs a person, asks for the name and leaves no trace on disk', { skip: process.platform === 'win32' }, (t) => {
  const { call, database, project, ...space } = memory(t);
  call('A', 'write', { name: 'ops/oops', about: 'a mistake', content: `password ${PASSWORD}` });
  call('A', 'edit', { name: 'ops/oops', new: 'more' });
  call('A', 'write', { name: 'ops/keep', about: 'keep', content: 'zebra' });
  const args = [path.join(repository, 'src/cli.js'), '--db', database, '--directory', project, 'erase', 'ops/oops'];
  const piped = spawnSync(process.execPath, args, { encoding: 'utf8', env: environment, input: 'ops/oops\n' });
  assert.match(piped.stderr, /^NOT_ALLOWED.*person at a terminal/);
  const terminal = (answer) => spawnSync('python3', ['-c', `import os, pty, sys
pid, fd = pty.fork()
if pid == 0: os.execv(sys.argv[1], sys.argv[1:])
out = b''
while b'erase it: ' not in out: out += os.read(fd, 4096)
os.write(fd, b'${answer}\\n')
while True:
    try: part = os.read(fd, 4096)
    except OSError: break
    if not part: break
    out += part
print(out.decode())`, process.execPath, ...args], { encoding: 'utf8', env: environment }).stdout;
  assert.match(terminal('ops/wrong'), /does not match\. Nothing was erased/);
  assert.match(call('A', 'read', { name: 'ops/oops' }), new RegExp(PASSWORD));
  assert.match(terminal('ops/oops'), /all 2 of its versions[\s\S]*Erased ops\/oops/);
  assert.match(call('A', 'read', { name: 'ops/oops' }), /^!NOT_FOUND/);
  assert.match(call('A', 'find', { query: 'zebra' }), /ops\/keep/);
  assert.equal(onDisk(space).includes(PASSWORD), false);
});
