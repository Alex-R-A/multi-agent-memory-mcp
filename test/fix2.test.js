import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { environment, memory, repository } from './helpers.js';

const note = (name, about, content, more = {}) => ({ name, about, content, ...more });

test('start role shows the role item whole, caps at 2,000 with a read hint, and counts it as read', (t) => {
  const { call, store } = memory(t);
  call('A', 'write', note('rules/one', 'Rule one', 'Rule body.', { kind: 'directive' }));
  const content = 'r'.repeat(2500);
  call('A', 'write', note('role/lead', 'Lead role', content));
  call('A', 'write', note('role/small', 'Small role', 'Do exactly this.'));
  const reply = call('B', 'start', { role: 'lead' });
  assert.match(reply, /ROLE role\/lead {2}\[note\].*just now.*v1/);
  assert.ok(reply.indexOf('RULES (follow these') < reply.indexOf('ROLE role/lead'), 'role comes right after RULES');
  assert.ok(reply.includes(content.slice(0, 2000)));
  assert.ok(!reply.includes(content), 'text is capped');
  assert.match(reply, /\(\+500c, read name="role\/lead"\)/);
  const item = store.get("SELECT id, version FROM items WHERE name = 'role/lead'");
  assert.equal(store.get("SELECT version FROM seen WHERE who = 'B' AND item = ?", item.id)?.version, item.version, 'role item counted as read');
  const small = call('B', 'start', { role: 'small' });
  assert.match(small, /ROLE role\/small/);
  assert.match(small, /Do exactly this\./);
});

test('an unknown role lists the existing role notes and how to save one', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('role/lead', 'Lead role', 'Lead body.'));
  call('A', 'write', note('role/qa', 'QA role', 'QA body.'));
  const reply = call('B', 'start', { role: 'missing' });
  assert.match(reply, /ROLE role\/missing not found\./);
  assert.match(reply, /Existing role notes: role\/lead, role\/qa\./);
  assert.match(reply, /write name="role\/<label>"/);
});

test('start without role uses the session last role note and otherwise ends with role choices', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('role/first', 'First role', 'First body.'));
  call('A', 'write', note('role/second', 'Second role', 'Second body.'));
  call('B', 'write', note('role/other', 'Other role', 'Other body.'));
  const fallback = call('A', 'start');
  assert.match(fallback, /Using role\/second, the role note this session saved most recently\./);
  assert.match(fallback, /ROLE role\/second/);
  assert.match(fallback, /Second body\./);
  assert.doesNotMatch(fallback, /First body\./);
  const choices = call('C', 'start');
  assert.match(choices, /Role notes: role\/first, role\/other, role\/second\. Load one: call start role=<name>\.$/);
  assert.doesNotMatch(choices, /ROLE role\//);
});

test('start with a role reports exactly what others saved since its last save', (t) => {
  const { call, inner, other } = memory(t);
  call('A', 'write', note('role/lead', 'Lead role', 'Lead body.'));
  call('B', 'write', note('before/item', 'Saved before', 'x'));
  call('A', 'write', note('role/lead', 'Lead role', 'Lead body.', { why: 'refresh' }));
  call('B', 'write', note('after/one', 'First after', 'x'));
  call('B', 'write', note('after/two', 'Second after', 'x', { directory: inner }));
  call('B', 'write', note('after/three', 'Third after', 'x', { global: true, directory: other }));
  call('B', 'write', note('hidden/four', 'Hidden after', 'x', { directory: other }));
  call('A', 'write', note('self/five', 'Self after', 'x'));
  call('B', 'write', note('after/five', 'Newest after', 'x'));
  const reply = call('A', 'start', { role: 'lead' });
  const section = /Saved since your role note \([^)]*\): 4 items; newest 3:\n([\s\S]*?)(?:\n\n|$)/.exec(reply)?.[0] ?? '';
  assert.ok(section, reply);
  assert.match(section, /after\/five: Newest after/);
  assert.match(section, /after\/three: Third after/);
  assert.match(section, /after\/two: Second after/);
  assert.doesNotMatch(section, /after\/one|before\/item|hidden\/four|self\/five/);
});

test('start task matches use the five rarest words and print matched on', (t) => {
  const { call } = memory(t);
  for (let k = 0; k < 8; k++) {
    call('A', 'write', note(`distractor/${k}`, `generic everyday sentence filler ${k}`, 'generic everyday sentence filler'));
  }
  call('A', 'write', note('project/target', 'quokka zephyr nimbus target', 'quokka zephyr nimbus'));
  const reply = call('B', 'start', { task: 'generic everyday sentence filler project quokka zephyr nimbus' });
  const matched = /^matched on: (.+)$/m.exec(reply)?.[1] ?? '';
  const chosen = matched.split(' ');
  assert.ok(chosen.length > 0 && chosen.length <= 5, matched);
  for (const rare of ['quokka', 'zephyr', 'nimbus']) assert.ok(chosen.includes(rare), `matched on ${matched}`);
  const section = /MATCHES for your task[\s\S]*?(?:\n\n|$)/.exec(reply)?.[0] ?? '';
  assert.match(section, /^matched on: /m);
  const names = [...section.matchAll(/^([^\s]+) {2}\[/gm)].map((match) => match[1]);
  assert.equal(names[0], 'project/target', section);
});

test('hook output with a 2,000-character role note stays under 9,900', (t) => {
  const { call, database, project } = memory(t);
  call('A', 'write', note('role/hook-role', 'Hook role', 'r'.repeat(2500)));
  for (let k = 0; k < 20; k++) {
    const about = `Rule ${k}: ${'keep every required behavior explicit and verified '.repeat(4)}`.trim().slice(0, 200);
    call('M', 'write', note(`rules/hook-${k}-${'n'.repeat(40)}`, about, 'Rule body. '.repeat(200), { kind: k % 2 ? 'instruction' : 'directive' }));
  }
  const result = spawnSync(process.execPath, [path.join(repository, 'src', 'cli.js'), '--db', database, 'hook'], {
    cwd: project,
    env: environment,
    input: JSON.stringify({ session_id: 'A', cwd: project, source: 'compact', hook_event_name: 'SessionStart' }),
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.length < 9900, `${result.stdout.length} characters`);
  assert.match(result.stdout, /Using role\/hook-role, the role note this session saved most recently\./);
  assert.match(result.stdout, /ROLE role\/hook-role/);
  assert.match(result.stdout, /\(\+500c, read name="role\/hook-role"\)/);
  assert.match(result.stdout, /MORE RULES NOT SHOWN: find kind="directive" and find kind="instruction"/);
  assert.match(result.stdout, /find covers this folder, its subfolders, its parents and globals; removed items are excluded\./);
});
