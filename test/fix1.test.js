import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { environment, memory, repository } from './helpers.js';

const note = (name, about, content, more = {}) => ({ name, about, content, ...more });

test('sixteen rules with long texts show every name and full summary under 9,600 characters', (t) => {
  const { call } = memory(t);
  const rules = [];
  for (let k = 0; k < 16; k++) {
    const name = `rules/rule-${k}-${'n'.repeat(30)}`;
    const about = `Rule ${k}: ${'verify behavior carefully '.repeat(3)}`.trim();
    const content = `${'Full rule body text. '.repeat(60)}${k}`;
    rules.push({ name, about });
    call('A', 'write', note(name, about, content, { kind: k % 2 ? 'instruction' : 'directive' }));
  }
  const reply = call('B', 'start');
  assert.ok(reply.length < 9600, `${reply.length} characters`);
  for (const rule of rules) {
    assert.ok(reply.includes(rule.name), rule.name);
    assert.ok(reply.includes(rule.about), rule.about);
  }
  assert.match(reply, /RULES \(follow these; \(\+size\)/);
  assert.match(reply, /\(\+\d/);
  assert.match(reply, /\(full text\)/);
});

test('find shows every rule summary whole when there are more than twelve directives', (t) => {
  const { call } = memory(t);
  const summaries = [];
  for (let k = 0; k < 13; k++) {
    const about = `Directive ${k}: ${'keep the summary complete '.repeat(5)}`.trim().slice(0, 150);
    summaries.push(about);
    call('A', 'write', note(`directives/rule-${k}`, about, 'body', { kind: 'directive' }));
  }
  const reply = call('B', 'find', { kind: 'directive' });
  for (const about of summaries) assert.ok(reply.includes(about), about);
});

test('exact synonyms are accepted only when the real argument is absent and logged as misfits', (t) => {
  const { call, database, project } = memory(t);
  assert.equal(call('A', 'write', { name: 'a/one', summary: 'Saved with summary', content: 'body' }), `Saved a/one v1 (shared) in ${project}`);
  assert.match(call('A', 'read', { name: 'a/one' }), /Saved with summary/);
  assert.match(call('A', 'write', { name: 'a/two', about: 'Saved with about', content: 'body' }), /^Saved a\/two v1 \(shared\)/);
  assert.match(call('A', 'edit', { name: 'a/two', new: 'more', reason: 'clearer' }), /^Saved a\/two v2/);
  assert.match(call('A', 'start', { request: 'anything' }), /items in memory/);
  assert.match(call('A', 'write', { name: 'a/three', about: 'x', summary: 'y', content: 'z' }), /write has no argument summary\..*Did you mean about\?/);
  const log = readFileSync(`${database}.log`, 'utf8');
  assert.match(log, /"issue":"misfit"/);
  assert.match(log, /used summary for about/);
  assert.match(log, /used reason for why/);
  assert.match(log, /used request for task/);
});

test('find strips a trailing star, lists everything for empty queries, and searches a version as a phrase', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('v/one', 'First', 'x'));
  call('A', 'write', note('v/two', 'Second', 'released version 0.1.1 today'));
  call('A', 'write', note('v/three', 'Third', 'y'));
  for (const query of ['', '*']) {
    const reply = call('B', 'find', { query });
    assert.match(reply, /^3 items/);
    for (const name of ['v/one', 'v/two', 'v/three']) assert.ok(reply.includes(name), name);
    assert.ok(reply.indexOf('v/three') < reply.indexOf('v/two') && reply.indexOf('v/two') < reply.indexOf('v/one'), 'newest first');
  }
  assert.match(call('B', 'find', { query: 'released*' }), /v\/two/);
  const phrase = call('B', 'find', { query: '0.1.1' });
  assert.match(phrase, /Searching for "0\.1\.1" as a phrase\./);
  assert.match(phrase, /v\/two[\s\S]*line 1: released version 0\.1\.1 today/);
});

test('find ticket/ from any project shows tickets with state and reason, declined included', (t) => {
  const { call, other } = memory(t);
  call('A', 'feedback', { kind: 'bug', title: 'Broken widget', details: 'It broke.' });
  call('A', 'feedback', { kind: 'feature', title: 'Missing widget', details: 'I want it.' });
  call('M', 'mark', { name: 'ticket/broken-widget', state: 'done', why: 'fixed now' }, { dir: repository });
  call('M', 'mark', { name: 'ticket/missing-widget', state: 'removed', why: 'will not do' }, { dir: repository });
  const reply = call('B', 'find', { query: 'ticket/' }, { dir: other });
  assert.match(reply, /ticket\/broken-widget {2}\(done, because: fixed now\)/);
  assert.match(reply, /ticket\/missing-widget {2}\(declined, because: will not do\)/);
});

test('argument errors list directory and key and suggest a near name', (t) => {
  const { call } = memory(t);
  const error = call('A', 'write', { nam: 'a/b' });
  assert.match(error, /write has no argument nam\./);
  assert.match(error, /It takes: .*name.*about.*directory.*key/);
  assert.match(error, /Did you mean name\?/);
});

test('start shows a matching line for every match and names the item in read hints', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('m/body', 'Summary only', 'alpha appears on line one\nalpha appears again'));
  call('A', 'write', note('m/summary', 'beta in summary', 'nothing here'));
  const reply = call('B', 'start', { task: 'alpha beta' });
  assert.match(reply, /line 1: alpha appears on line one/);
  assert.match(reply, /read name="m\/body" match="alpha beta"/);
  const section = /MATCHES for your task[\s\S]*?(?:\n\n|$)/.exec(reply)?.[0] ?? '';
  assert.match(section, /m\/summary[\s\S]*\n    beta in summary/);
});

test('write warns about long rule text, a title-only summary, and a rule saved below the project root', (t) => {
  const { call, inner } = memory(t);
  const reply = call('A', 'write', note('rules/long', 'Short title', 'x'.repeat(801), { kind: 'directive', directory: inner }));
  assert.match(reply, /^Saved rules\/long v1/);
  assert.match(reply, /will never be shown whole/);
  assert.match(reply, /summary is only a title/);
  assert.match(reply, /applies only under inner; pass directory=.* for the whole project/);
});

test('hook output with twenty long rules and three long news items stays under 9,900', (t) => {
  const { call, database, project } = memory(t);
  for (let k = 0; k < 3; k++) {
    const name = `news/item-${k}-${'x'.repeat(80)}`;
    call('B', 'write', note(name, `News ${k} ${'summary '.repeat(25)}`.trim().slice(0, 200), 'news body'));
  }
  call('A', 'write', note('seed/item', 'Seed item', 'Seed.'));
  call('A', 'read', { name: 'seed/item' });
  for (let k = 0; k < 20; k++) {
    const about = `Rule ${k}: ${'keep every required behavior explicit and verified '.repeat(4)}`.trim().slice(0, 200);
    call('M', 'write', note(`rules/hook-${k}-${'n'.repeat(40)}`, about, 'Rule body. '.repeat(200), { kind: k % 2 ? 'instruction' : 'directive' }));
  }
  for (let k = 0; k < 3; k++) {
    const name = `news/item-${k}-${'x'.repeat(80)}`;
    call('B', 'mark', { name, state: 'removed', why: `reason ${k} ${'why '.repeat(60)}`.trim().slice(0, 250) });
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
  assert.match(result.stdout, /Saved by other agents since your last call:/);
  assert.match(result.stdout, /MORE RULES NOT SHOWN: find kind="directive" and find kind="instruction"/);
  assert.match(result.stdout, /find covers this folder, its subfolders, its parents and globals; removed items are excluded\./);
});

test('a nearer rule comes before a global rule and the recovery pointer names two working calls', (t) => {
  const { call, other } = memory(t);
  call('A', 'write', note('rules/global', 'Global rule', 'Global rule body.', { kind: 'directive', global: true, directory: other }));
  call('A', 'write', note('rules/local', 'Local rule', 'Local rule body.', { kind: 'directive' }));
  const reply = call('B', 'start');
  assert.ok(reply.indexOf('rules/local') < reply.indexOf('rules/global'));
  for (let k = 0; k < 60; k++) {
    call('O', 'write', note(`many/rule-${k}-${'n'.repeat(55)}`, `Directive ${k} ${'summary '.repeat(20)}`.trim(), 'text', { kind: k % 2 ? 'instruction' : 'directive' }));
  }
  const cut = call('B', 'start');
  assert.match(cut, /MORE RULES NOT SHOWN: find kind="directive" and find kind="instruction"/);
  assert.match(call('B', 'find', { kind: 'directive' }), /many\/rule-/);
  assert.match(call('B', 'find', { kind: 'instruction' }), /many\/rule-/);
});

test('a write reply names its absolute folder and a cut rule still matches a task', (t) => {
  const { call, inner, project } = memory(t);
  assert.equal(call('A', 'write', note('folder/one', 'Folder note', 'x')), `Saved folder/one v1 (shared) in ${project}`);
  const inInner = call('A', 'write', note('folder/two', 'Inner note', 'x', { directory: inner }));
  assert.ok(inInner.startsWith(`Saved folder/two v1 (shared) in ${inner}`), inInner);
  for (let k = 0; k < 60; k++) {
    const about = k === 59
      ? `zebra quokka exactcut ${'detailed instruction '.repeat(12)}`.trim()
      : `Rule ${k}: ${'detailed instruction '.repeat(12)}`.trim();
    call('O', 'write', note(`cut/rule-${k}-${'n'.repeat(50)}`, about, k === 59 ? 'zebra quokka exactcut line in body' : 'body', { kind: 'directive' }));
  }
  const reply = call('B', 'start', { task: 'zebra quokka exactcut' });
  assert.match(reply, /MORE RULES NOT SHOWN: find kind="directive" and find kind="instruction"/);
  const rulesSection = /RULES \(follow these[\s\S]*?(?=\n\n)/.exec(reply)?.[0] ?? '';
  assert.ok(!rulesSection.includes('cut/rule-59-'), 'the matching rule is among the cut rules');
  const matches = /MATCHES for your task[\s\S]*?(?=\n\n|$)/.exec(reply)?.[0] ?? '';
  assert.match(matches, /cut\/rule-59-/);
});

test('ticket/ is reserved for feedback and personal tickets stay out of another session ticket list', (t) => {
  const { call, store, other } = memory(t);
  call('A', 'feedback', { kind: 'bug', title: 'Private issue', details: 'Secret details.' });
  store.run("UPDATE items SET owner = 'A' WHERE name = 'ticket/private-issue'");
  assert.match(call('A', 'find', { query: 'ticket/' }, { dir: other }), /ticket\/private-issue/);
  const hidden = call('B', 'find', { query: 'ticket/' }, { dir: other });
  assert.match(hidden, /^0 items/);
  assert.doesNotMatch(hidden, /ticket\/private-issue/);
  const refused = call('A', 'write', note('ticket/made-up', 'Made up ticket', 'body'));
  assert.match(refused, /^!INVALID_ARGUMENT: .*ticket\/.*reserved.*feedback/);
  assert.doesNotMatch(call('A', 'find', { query: 'ticket/' }, { dir: other }), /ticket\/made-up/);
});
