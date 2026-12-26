import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

test('a repeated password is noticed in the forms agents write it, and an address may repeat', (t) => {
  const { call } = memory(t);
  const save = (content, about) => call('A', 'write', { name: `ops/n${Math.random()}`, kind: 'secret', content, about });
  for (const content of ['DB_PASSWORD=Heron77xy', '{"token":"Heron77xy"}', 'The password is Heron77xy.', 'ops:Heron77xy', "pass='Heron77xy';", 'password: Heron77xy']) {
    assert.match(save(content, 'Login, password Heron77xy'), /^!INVALID_ARGUMENT: Part of the secret/, content);
  }
  for (const content of ['P@ssw0rd-9', 'user ops password P@ssw0rd-9', 'The password is P@ssw0rd-9.', '{"password": "P@ssw0rd-9"}']) {
    assert.match(save(content, 'Login P@ssw0rd-9'), /Part of the secret/, `${content} looks like an address`);
  }
  assert.match(save('ops Heron=77;9x', 'Login Heron=77;9x'), /Part of the secret/, 'a password may hold any character');
  for (const address of ['https://db1.example.com:5432/app', 'db1.example.com', 'db1.example.com:5432', '192.168.1.120', 'deploy@server-01', '/etc/app/config-2.json', '2026-12-25']) {
    assert.match(save(`for ${address}, password Heron77xy`, `Login for ${address}`), /^Saved/, address);
  }
});

test('a file that is not text cannot be turned into a secret, because its old version would stay readable', (t) => {
  const { call, project } = memory(t);
  writeFileSync(path.join(project, 'store.bin'), Buffer.from([0, 1, 2]));
  call('A', 'write', { name: 'ops/store', about: 'Key store', file: 'store.bin' });
  assert.match(call('A', 'write', { name: 'ops/store', about: 'Key store', content: 'x', kind: 'secret', why: 'w' }), /^!NOT_ALLOWED: .*another name/);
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
  const { call, project, store } = memory(t);
  writeFileSync(path.join(project, 'server.pem'), 'KEY-abc-12345');
  assert.match(call('A', 'write', { name: 'ops/key', about: 'Server key', file: 'server.pem' }), /^!LOOKS_SECRET.*kind="secret"/);
  assert.match(call('A', 'write', { name: 'ops/key', about: 'Server key', file: 'server.pem', kind: 'secret' }), /^Saved/);
  assert.match(call('B', 'read', { name: 'ops/key' }), /KEY-abc-12345/);
  assert.equal(store.get('SELECT source FROM items').source, null, 'a hash would let someone test guesses');
});

test('erasing needs a person, asks for the name and leaves no trace on disk', { skip: process.platform === 'win32' }, (t) => {
  const { call, database, project, ...space } = memory(t);
  call('A', 'write', { name: 'ops/oops', about: 'a mistake', content: `password ${PASSWORD}` });
  call('A', 'edit', { name: 'ops/oops', new: 'more' });
  call('A', 'write', { name: 'ops/keep', about: 'keep', content: 'zebra' });
  for (const session of ['A', 'B']) call(session, 'write', { name: 'ops/mine', about: 'personal mistake', content: `of ${session}`, personal: true });
  const command = (...rest) => [path.join(repository, 'src/cli.js'), '--db', database, '--directory', project, 'erase', ...rest];
  call('A', 'find', { query: `the ${PASSWORD.slice(0, 1)}` });
  assert.equal(existsSync(`${database}.log`), true, 'the log can repeat what was asked for');
  const piped = spawnSync(process.execPath, command('ops/oops'), { encoding: 'utf8', env: environment, input: 'ops/oops\n' });
  assert.match(piped.stderr, /^NOT_ALLOWED.*person at a terminal/);
  const terminal = (answer, args = command(answer)) => spawnSync('python3', ['-c', `import os, pty, sys
pid, fd = pty.fork()
if pid == 0: os.execv(sys.argv[1], sys.argv[1:])
out, answered = b'', False
while True:
    try: part = os.read(fd, 4096)
    except OSError: break
    if not part: break
    out += part
    if b'erase it: ' in out and not answered:
        answered = True
        os.write(fd, b'${answer}\\n')
print(out.decode())`, process.execPath, ...args], { encoding: 'utf8', env: environment }).stdout;
  assert.match(terminal('ops/wrong', command('ops/oops')), /does not match\. Nothing was erased/);
  assert.match(call('A', 'read', { name: 'ops/oops' }), new RegExp(PASSWORD));
  assert.match(terminal('ops/oops'), /all 2 of its versions[\s\S]*Erased ops\/oops/);
  assert.match(call('A', 'read', { name: 'ops/oops' }), /^!NOT_FOUND/);
  assert.match(terminal('ops/mine'), /2 sessions have a personal item.*--session/);
  assert.match(terminal('ops/mine', command('ops/mine', '--session', 'B')), /Erased ops\/mine/);
  assert.match(call('B', 'read', { name: 'ops/mine' }), /^!NOT_FOUND/);
  assert.match(call('A', 'read', { name: 'ops/mine' }), /of A/);
  call('A', 'write', { name: 'ops/mine', about: 'shared namesake', content: 'for all' });
  assert.match(terminal('ops/mine'), /Not included: a personal item of the same name.*--session: A[\s\S]*shared namesake[\s\S]*Erased/);
  assert.match(terminal('ops/mine'), /personal item of session A[\s\S]*Erased ops\/mine/);
  assert.match(call('A', 'find', { query: 'zebra' }), /ops\/keep/);
  assert.equal(existsSync(`${database}.log`), false);
  // A removed item keeps its name, so the clean one that replaced it must not be the only one that is mentioned.
  call('A', 'write', { name: 'ops/twice', about: 'first', content: 'with a password' });
  call('A', 'mark', { name: 'ops/twice', state: 'removed', why: 'password' });
  call('A', 'write', { name: 'ops/twice', about: 'second', content: 'clean' });
  assert.match(terminal('no', command('ops/twice')), /1 earlier item of the same name, marked removed.*--removed[\s\S]*second/);
  assert.match(terminal('ops/twice', command('ops/twice', '--removed')), /ops\/twice, marked removed[\s\S]*first[\s\S]*Erased/);
  assert.match(call('A', 'read', { name: 'ops/twice' }), /second[\s\S]*clean/);
  // A session in the middle of reading keeps the old pages alive, so nobody may be told that the text is gone.
  call('A', 'write', { name: 'ops/late', about: 'late', content: 'x' });
  const reader = new DatabaseSync(database);
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM items').get();
  assert.match(terminal('ops/late'), /DATABASE_BUSY: ops\/late is erased, but .* can still be on disk/);
  reader.close();
  assert.match(call('A', 'read', { name: 'ops/late' }), /^!NOT_FOUND/);
  // Last, because reading the files in this process drops the locks of its own connection.
  assert.equal(onDisk(space).includes(PASSWORD), false);
});
