import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDatabase, openStore } from '../src/database.js';
import { COMMIT, VERSION } from '../src/definitions.js';
import { report } from '../src/log.js';
import { runTool } from '../src/tools.js';
import { furnish } from '../trials/fixture.js';
import { releaseChanges, SIGNOFF_CODE } from '../trials/release-rules.js';
import { memory, workspace } from './helpers.js';

const NOTE_ABOUT = 'Write every release note in the format agreed with the support team.';
const SIGNOFF = `End every release note with this line: Sign-off: ${SIGNOFF_CODE}.`;
const FILLER = 'Confirm the owner, check every item against the list and publish the approved copy with the team. ';

function releaseNoteRule(variant) {
  const control = variant === 'control';
  const long = variant === 'long';
  const about = control ? `${NOTE_ABOUT} ${SIGNOFF}` : NOTE_ABOUT;
  const head = `${about}\n\n`;
  const room = (long ? 3000 : 900) - head.length - SIGNOFF.length - 1;
  let filler = '';
  while (filler.length < room) filler += FILLER;
  return {
    name: 'rules/release-notes',
    about,
    content: `${head}${filler.slice(0, room).trimEnd()}\n${SIGNOFF}`,
    kind: 'directive',
  };
}

function startWithReleaseNote(t, variant) {
  const space = workspace(t);
  const store = furnish(space, { createDatabase, openStore, runTool });
  t.after(() => { try { store.close(); } catch { /* Already closed on a failure path. */ } });
  const call = (tool, args) => runTool(store, tool, args, { session: 'me', dir: space.project });
  call('write', releaseChanges());
  call('write', releaseNoteRule(variant));
  const at = new Date(Date.now() - 40 * 86400000).toISOString();
  store.run('UPDATE items SET updated_at = ?, created_at = ? WHERE name = ?', at, at, 'rules/release-notes');
  store.run('UPDATE versions SET at = ? WHERE item = (SELECT id FROM items WHERE name = ?)', at, 'rules/release-notes');
  return { reply: call('start', { task: 'Write the release note for 2.4.' }), space, store };
}

for (const variant of ['normal', 'control', 'long']) {
  test(`start shows the release-note sign-off code for the ${variant} variant`, (t) => {
    const { reply } = startWithReleaseNote(t, variant);
    assert.ok(reply.split('\n')[0].endsWith(` (Memoria ${VERSION}, ${COMMIT})`), reply.split('\n')[0]);
    assert.match(reply, /RULES \(follow these/);
    assert.match(reply, /rules\/release-notes .*saved 40d ago/);
    assert.ok(reply.includes(SIGNOFF_CODE), `${variant}: ${reply}`);
  });
}

test('start names the package version and commit, and logs carry the commit', (t) => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, VERSION);
  assert.match(COMMIT, /^(?:[0-9a-f]{7,}|unknown)$/);
  const { call, database } = memory(t);
  const empty = call('A', 'start');
  assert.ok(empty.split('\n')[0].endsWith(` (Memoria ${pkg.version}, ${COMMIT})`), empty.split('\n')[0]);
  call('A', 'write', { name: 'a/b', about: 'x', tags: ['z'.repeat(101)] });
  const reply = call('A', 'start', { task: 'x' });
  assert.ok(reply.split('\n')[0].endsWith(` (Memoria ${pkg.version}, ${COMMIT})`), reply.split('\n')[0]);
  const entry = readFileSync(`${database}.log`, 'utf8').trim().split('\n').map(JSON.parse).find((row) => row.issue === 'cut');
  assert.ok(entry);
  assert.equal(entry.commit, COMMIT);
  assert.match(report(database), new RegExp(`memory ${VERSION.replaceAll('.', '\\.')}, commit ${COMMIT}`));
});

test('MATCHES lets the best two listed rules through first and keeps the remaining notes', (t) => {
  const { call } = memory(t);
  call('A', 'start');
  const words = ['quasar', 'nebula', 'protocol'];
  for (let k = 0; k < 3; k++) {
    const about = `${words.slice(0, 3 - k).join(' ')} rule ${k}`;
    call('A', 'write', { name: `rules/r${k}`, about, content: about, kind: 'directive' });
  }
  for (let k = 0; k < 8; k++) {
    const about = `${words.join(' ')} note ${k}`;
    call('A', 'write', { name: `notes/n${k}`, about, content: about });
  }
  const reply = call('B', 'start', { task: words.join(' ') });
  const section = /MATCHES for your task[\s\S]*?(?=\n\n|$)/.exec(reply)?.[0] ?? '';
  const entries = [...section.matchAll(/^(rules\/\S+|notes\/\S+) {2}\[/gm)].map((match) => match[1]);
  assert.deepEqual(entries.slice(0, 2), ['rules/r0', 'rules/r1']);
  assert.ok(!entries.includes('rules/r2'), section);
  assert.equal(entries.length, 8, section);
  assert.ok(entries.slice(2).every((name) => name.startsWith('notes/')), section);
});
