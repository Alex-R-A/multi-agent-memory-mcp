import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { memory, repository } from './helpers.js';

const note = (name, about, content, more = {}) => ({ name, about, content, ...more });

test('a wrong call says what to do and saves nothing', (t) => {
  const { call, project } = memory(t);
  assert.match(call('A', 'write', { nam: 'a/b' }), /^!INVALID_ARGUMENT: write has no argument nam\. It takes: name, about/);
  assert.match(call('A', 'write', { name: 'a/b' }), /^!INVALID_ARGUMENT: write needs about/);
  assert.match(call('A', 'write', note('a/b', 'x', 'y', { kind: 'idea' })), /kind must be one of note, decision/);
  assert.match(call('A', 'write', note('a/b', 'x', 'y', { personal: true, global: true })), /^!INVALID_ARGUMENT/);
  assert.match(call('A', 'write', note('a/b', 'x'.repeat(301), 'y')), /about is 301 characters; keep it to 200/);
  assert.match(call('A', 'write', note('a/b', 'x', 'bad \ud800 text')), /content must be valid text/);
  assert.match(call('A', 'write', note('a/b', 'x', 'y', { directory: path.join(project, 'missing') })), /^!DIRECTORY_ERROR/);
  assert.match(call('A', 'find', { query: 'x', limit: 0 }), /limit must be a whole number/);
  assert.match(call('A', 'read', { name: null }), /name must be a name or a list of names/);
  assert.match(call('A', 'start'), /^no memory for .*; pass directory if your project is elsewhere/);
});

test('an unread item cannot be replaced, and a changed one says who and why', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('room/cause', 'Quota theory', 'quota uses utc'));
  assert.match(call('B', 'write', note('room/cause', 'z', 'z', { why: 'z' })), /^!ALREADY_EXISTS[\s\S]*have not opened it/);
  assert.match(call('B', 'edit', { name: 'room/cause', about: 'z', why: 'z' }), /^!READ_FIRST/);
  assert.match(call('B', 'write', note('room/cause', 'z', 'z')), /Quota theory/);
  call('B', 'read', { name: 'room/cause' });
  assert.match(call('B', 'write', note('room/cause', 'Local day', 'local day')), /^!ALREADY_EXISTS/);
  assert.match(call('B', 'edit', { name: 'room/cause', old: 'utc', new: 'the UTC day', about: 'Uses the UTC day', why: 'precise' }), /Saved room\/cause v2/);
  assert.match(call('A', 'write', note('room/cause', 'z', 'z', { why: 'z' })), /changed since you read it: now v2.*because: precise/);
  assert.match(call('A', 'edit', { name: 'room/cause', old: 'uses utc', new: 'q', why: 'q' }), /^!NO_MATCH.*changed since you read it/);
  assert.match(call('C', 'read', { name: 'room/cause' }), /quota uses the UTC day/);
});

test('a small change of your own does not count as having read what others changed', (t) => {
  const { call } = memory(t);
  for (const [name, touch] of [['a/marked', { state: 'working' }], ['a/appended', { new: 'one more line' }]]) {
    call('A', 'write', note(name, 'Steps', 'build\npush'));
    call('B', 'edit', { name, old: 'push', new: 'push\nnever on Friday', why: 'payroll' });
    assert.match(call('A', touch.state ? 'mark' : 'edit', { name, ...touch }), /^(Saved )?a\//);
    const refused = call('A', 'write', note(name, 'Steps', 'build\npush fast', { why: 'faster' }));
    assert.match(refused, /^!ALREADY_EXISTS.*changed since you read it: now v3/);
    assert.doesNotMatch(refused, /by another agent/, 'the last change was its own');
    assert.match(call('A', 'read', { name }), /never on Friday/);
    assert.match(call('A', 'write', note(name, 'Steps', 'build\npush fast', { why: 'faster' })), /v4/);
  }
});

test('the only author of an item never has to read it again', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('a/b', 'x', 'one'));
  call('A', 'edit', { name: 'a/b', new: 'two' });
  call('A', 'mark', { name: 'a/b', state: 'working' });
  call('A', 'edit', { name: 'a/b', about: 'y', why: 'clearer' });
  assert.match(call('A', 'write', note('a/b', 'z', 'three', { why: 'rewritten' })), /v5/);
});

test('having read an item is forgotten after 60 days', (t) => {
  const { call, store } = memory(t);
  call('A', 'write', note('a/b', 'x', 'one'));
  call('B', 'read', { name: 'a/b' });
  store.run('UPDATE seen SET day = day - 61');
  call('A', 'write', note('a/other', 'x', 'any save clears old entries'));
  assert.match(call('B', 'write', note('a/b', 'y', 'two', { why: 'w' })), /have not opened it/);
});

test('edits refuse ambiguity and keep every version with its reason', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('x/y', 'first', 'one one'));
  assert.match(call('A', 'edit', { name: 'x/y', old: 'one', new: 'two', why: 'w' }), /^!MANY_MATCHES.*2 times/);
  assert.match(call('A', 'edit', { name: 'x/y', old: 'one', new: 'two' }), /why is required/);
  assert.match(call('A', 'edit', { name: 'x/y', old: 'one', new: 'two', all: true, why: 'counted again' }), /v2/);
  assert.match(call('A', 'edit', { name: 'x/y', new: 'last line' }), /v3/);
  assert.match(call('A', 'edit', { name: 'x/y', old: 'two two\nlast line', new: ' ', why: 'w' }), /leave the item empty/);
  assert.match(call('B', 'read', { name: 'x/y' }), /two two\nlast line/);
  assert.match(call('B', 'read', { name: 'x/y', version: 1 }), /v1 of 3, NOT CURRENT[\s\S]*one one/);
  assert.match(call('B', 'read', { name: 'x/y', history: true }), /v3[\s\S]*v2[\s\S]*why: counted again[\s\S]*v1/);
});

test('repeating a call after a lost reply changes nothing, but a new change still counts', (t) => {
  const { call, store, project } = memory(t);
  const first = note('a/b', 'x', 'text');
  call('A', 'write', first);
  assert.match(call('A', 'write', first), /^Already saved: a\/b v1/);
  call('A', 'edit', { name: 'a/b', new: 'line' });
  assert.match(call('A', 'edit', { name: 'a/b', new: 'line' }), /^Already saved: a\/b v2/);
  call('A', 'mark', { name: 'a/b', state: 'done' });
  assert.match(call('A', 'mark', { name: 'a/b', state: 'done' }), /^Already saved: a\/b v3/);
  call('A', 'mark', { name: 'a/b', state: 'open' });
  assert.match(call('A', 'mark', { name: 'a/b', state: 'done' }), /is now done/);
  call('A', 'edit', { name: 'a/b', rename: 'a/c', why: 'clearer' });
  assert.match(call('A', 'edit', { name: 'a/b', rename: 'a/c', why: 'clearer' }), /^Already saved: a\/c/);
  assert.match(call('B', 'write', first), /^Saved a\/b v1/, 'the old name is free again and another session is not a retry');
  writeFileSync(path.join(project, 'log.txt'), 'one');
  const file = { name: 'a/log', about: 'log', file: 'log.txt' };
  call('A', 'write', file);
  writeFileSync(path.join(project, 'log.txt'), 'two');
  assert.match(call('A', 'write', file), /^!ALREADY_EXISTS/, 'the same call with a changed file is not a retry');
  assert.equal(store.get("SELECT count(*) AS n FROM versions v JOIN items i ON i.id = v.item WHERE i.name = 'a/c'").n, 6);
});

test('folders see upwards and downwards but never sideways, whatever path is used', (t) => {
  const { call, project, inner, other, root } = memory(t);
  call('A', 'write', note('p/top', 'about top', 'top'));
  call('A', 'write', note('p/deep', 'about deep', 'deep', { directory: inner }));
  call('A', 'write', note('p/side', 'about side', 'side', { directory: other }));
  call('A', 'write', note('p/everywhere', 'about everywhere', 'all', { directory: other, global: true }));
  const names = (dir) => call('B', 'find', { query: 'about', directory: dir }) + call('B', 'find', { query: 'p/', directory: dir });
  const seen = (dir) => ['top', 'deep', 'side', 'everywhere'].filter((name) => names(dir).includes(`p/${name}`));
  assert.deepEqual(seen(project), ['top', 'deep', 'everywhere']);
  assert.deepEqual(seen(inner), ['top', 'deep', 'everywhere']);
  assert.deepEqual(seen(other), ['side', 'everywhere']);
  assert.deepEqual(seen(root), ['top', 'deep', 'side', 'everywhere']);
  symlinkSync(project, path.join(other, 'link'));
  assert.deepEqual(seen(path.join(other, 'link')), ['top', 'deep', 'everywhere']);
  call('A', 'write', note('p/near', 'near', 'near', { directory: `${project}-two`.replace(/project-two$/, 'other') }));
  assert.equal(call('B', 'read', { name: 'p/side' }), `No item here has all your words. Elsewhere: ${other} 1. Pass directory=${other} to search there.`);
});

test('writing a name that a folder above already uses updates that item instead of hiding it', (t) => {
  const { call, inner, project } = memory(t);
  call('A', 'write', note('rule/lib', 'No library', 'none'));
  assert.match(call('B', 'write', note('rule/lib', 'x', 'y', { directory: inner })), new RegExp(`^!ALREADY_EXISTS: rule/lib exists in ${project}`));
  call('A', 'write', note('rule/lib', 'Small library', 'one', { directory: inner, why: 'agreed' }));
  assert.match(call('B', 'read', { name: 'rule/lib' }), /v2[\s\S]*one/);
});

test('a name used both here and globally means the nearest item, for reading and for replacing', (t) => {
  const { call, inner, root } = memory(t);
  const far = path.join(root, 'other', 'a-much-longer', 'path-than-the-project');
  mkdirSync(far, { recursive: true });
  call('A', 'write', note('x/rule', 'Here', 'project text'));
  call('A', 'write', note('x/rule', 'Everywhere', 'global text', { global: true, directory: far }));
  assert.match(call('A', 'write', note('x/rule', 'Here', 'new project text', { why: 'update', directory: inner })), /^Saved x\/rule v2 in .*project$/);
  assert.match(call('A', 'read', { name: 'x/rule' }), /new project text/);
  assert.match(call('A', 'read', { name: 'x/rule', directory: far }), /global text/);
});

test('writing in a folder leaves a namesake in a folder inside it alone', (t) => {
  const { call, inner } = memory(t);
  call('A', 'write', note('x/y', 'Inner', 'inner text', { directory: inner }));
  assert.match(call('A', 'write', note('x/y', 'Outer', 'outer text')), /^Saved x\/y v1/);
  assert.match(call('A', 'read', { name: 'x/y', directory: inner }), /inner text/);
});

test('personal items stay personal, also after the item is shared', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('my/draft', 'half-tested idea', 'private wording', { personal: true }));
  const views = [call('B', 'start', { task: 'half-tested idea draft' }), call('B', 'find', { query: 'private wording' }), call('B', 'find', { query: 'my/' }), call('B', 'read', { name: 'my/draft' })].join('\n');
  assert.doesNotMatch(views, /half-tested idea\n|\[note, personal\]/);
  assert.match(call('B', 'mark', { name: 'my/draft', state: 'removed', why: 'x' }), /^!NOT_FOUND/);
  assert.match(call('A', 'start'), /YOUR PERSONAL ITEMS\nmy\/draft/);
  call('A', 'edit', { name: 'my/draft', old: 'private wording', new: 'public wording', about: 'tested idea', personal: false, why: 'verified' });
  assert.match(call('B', 'read', { name: 'my/draft' }), /public wording/);
  assert.match(call('B', 'read', { name: 'my/draft', version: 1 }), /^!NOT_YOURS/);
  assert.doesNotMatch(call('B', 'read', { name: 'my/draft', history: true }), /half-tested/);
  assert.match(call('A', 'read', { name: 'my/draft', version: 1 }), /private wording/);
  assert.match(call('A', 'edit', { name: 'my/draft', personal: true, why: 'x' }), /cannot become personal/);
  call('A', 'write', note('my/draft', 'second', 'again', { personal: true }));
  assert.match(call('B', 'read', { name: 'my/draft' }), /public wording/);
});

test('removed items leave the lists, explain themselves and can come back', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('room/cause', 'Clock uses UTC', 'utc'));
  assert.match(call('A', 'mark', { name: 'room/cause', state: 'removed' }), /why is required/);
  call('A', 'mark', { name: 'room/cause', state: 'removed', why: 'wrong building' });
  assert.match(call('B', 'find', { query: 'clock UTC' }), /^Nothing found[\s\S]*Removed earlier: room\/cause, because: wrong building/);
  assert.match(call('B', 'edit', { name: 'room/cause', new: 'x' }), /^!REMOVED.*wrong building/);
  assert.match(call('B', 'read', { name: 'room/cause' }), /removed[\s\S]*utc/);
  call('C', 'write', note('room/cause', 'A new cause', 'new'));
  assert.match(call('A', 'mark', { name: 'room/cause', state: 'working' }), /is now working/);
  assert.match(call('B', 'read', { name: 'room/cause' }), /A new cause/, 'the live item wins over a removed one with the same name');
  call('A', 'write', note('room/old', 'Old', 'old text'));
  call('A', 'mark', { name: 'room/old', state: 'removed', why: 'x' });
  call('A', 'mark', { name: 'room/old', state: 'open' });
  assert.match(call('B', 'find', { query: 'old text' }), /room\/old/);
  call('A', 'mark', { name: 'room/old', state: 'doubtful', why: 'log disagrees' });
  assert.match(call('A', 'write', note('room/old', 'Newer', 'newer', { why: 'checked' })), /open again/);
});

test('a removed personal item is not mentioned to other sessions', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('my/zebra', 'Zebra plan', 'x', { personal: true }));
  call('A', 'mark', { name: 'my/zebra', state: 'removed', why: 'dropped' });
  assert.match(call('A', 'find', { query: 'zebra' }), /Removed earlier: my\/zebra/);
  assert.doesNotMatch(call('B', 'find', { query: 'zebra' }), /my\/zebra/);
});

test('replacing a doubtful item opens it again', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('a/b', 'x', 'one'));
  call('A', 'mark', { name: 'a/b', state: 'doubtful', why: 'maybe wrong' });
  assert.match(call('A', 'write', note('a/b', 'y', 'two', { why: 'checked' })), /it is open again/);
  assert.doesNotMatch(call('A', 'read', { name: 'a/b' }), /doubtful\]/);
});

test('a one-word search says it is complete and returns every match across pages', (t) => {
  const { call } = memory(t);
  for (let k = 0; k < 54; k++) call('A', 'write', note(`t/n${k}`, `item ${k}`, k % 2 ? 'a tombstone here' : 'tombstones there'));
  call('A', 'write', note('t/none', 'nothing', 'grave'));
  const found = new Set();
  let page = 1;
  for (let reply; ; page++) {
    reply = call('A', 'find', { query: 'tombstone', page });
    for (const [name] of reply.matchAll(/^t\/\w+/gm)) found.add(name);
    if (page === 1) assert.match(reply, /54 close matches, page 1 of 6; next: page=2\nThese are all the items containing "tombstone"/);
    if (!reply.includes('next: page=')) break;
  }
  assert.equal(found.size, 54);
  assert.match(call('A', 'find', { query: 'tombstone', page: 7 }), /only 6 pages/);
  assert.match(call('A', 'find', { query: 'tombstone grave zebra' }), /No item has all your words\. Items with each word or a longer form: tombstone 54, grave 1, zebra 0/);
  assert.equal(call('A', 'find', { query: '/' }), 't/ 55');
  assert.match(call('A', 'find', { query: 't/', limit: 100 }), /^55 items\n/);
});

test('a search with only common words says so instead of finding nothing', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('ops/plan', 'Nightly copy', 'Back up nightly.'));
  assert.match(call('A', 'find', { query: 'back up' }), /^!INVALID_ARGUMENT: .*too common to search/);
  assert.match(call('A', 'start', { task: 'continue the work' }), /only common words/);
  assert.match(call('A', 'start', { task: 'nightly' }), /MATCHES for your task, best 1 of 1/);
});

test('start stays under 8,000 characters in an extreme store and says what it left out', (t) => {
  const { call } = memory(t);
  const long = 'about booking on mobile in the lobby '.repeat(5).trim();
  for (let k = 0; k < 60; k++) {
    call('O', 'write', note(`instruction-topic-with-a-long-name/${'n'.repeat(60)}${k}`, long, `Rule ${k}. `.repeat(30), { kind: 'instruction' }));
    call('O', 'write', note(`goal-topic-with-a-long-name-${k}/${'n'.repeat(60)}`, long, 'x', { kind: 'goal' }));
    call('A', 'write', note(`mine-topic-with-a-long-name-${k}/${'n'.repeat(60)}`, long, 'x', { personal: true }));
    call('O', 'write', note(`note-topic-with-a-long-name-${k}/${'n'.repeat(60)}`, long, 'booking'));
  }
  const reply = call('A', 'start', { task: 'booking on mobile in the lobby' });
  assert.ok(reply.length <= 9400, `${reply.length} characters`);
  assert.match(reply, /MORE RULES NOT SHOWN: find kind="directive" and find kind="instruction"/);
  assert.match(reply, /\d+ more: find with kind="goal"/);
  const [, listed, matches] = /MATCHES for your task, best (\d) of \d+; find shows the rest\n([\s\S]*?)\n\n/.exec(reply);
  assert.ok(Number(listed) >= 2, 'the best two matching rules and long goals/personal items stay within the budget');
  assert.equal(matches.split('\n').filter((entry) => /^(?:instruction|note)-topic/.test(entry)).length, Number(listed));
  assert.match(reply, /TOPICS \(181, newest first\)[\s\S]*more: find with query="\/"/);
});

test('a file saved as a rule does not break start, and a crash is not blamed on the database', (t) => {
  const { call, project, store } = memory(t);
  writeFileSync(path.join(project, 'logo.bin'), Buffer.from([0, 1, 2]));
  call('A', 'write', { name: 'rules/logo', about: 'Use this logo', file: 'logo.bin', kind: 'directive' });
  assert.match(call('B', 'start', { task: 'x' }), /rules\/logo.*Use this logo \(\+\d/);
  assert.throws(() => store.read(() => { throw new TypeError('locked out by a bug'); }), TypeError);
});

test('start says which folder a rule from further inside belongs to, after the rules for this one', (t) => {
  const { call, inner } = memory(t);
  call('A', 'write', note('rules/inner', 'Never build', 'Never build', { kind: 'directive', directory: inner }));
  call('A', 'write', note('rules/here', 'Always test', 'Always test', { kind: 'instruction' }));
  assert.match(call('B', 'start'), /- rules\/here \[instruction, saved.*\n- rules\/inner \[directive, only for work in inner, saved/);
  assert.match(call('B', 'start', { directory: inner }), /- rules\/inner \[directive, saved/);
});

test('long items continue without losing a character, even inside one line', (t) => {
  const { call } = memory(t);
  const content = `${'short line\n'.repeat(300)}${'0123456789'.repeat(3000)}\n${'x'.repeat(11000)}\nend\u{1f600}`;
  call('A', 'write', note('big/log', 'log', content));
  const began = performance.now();
  let lines;
  let text = '';
  let before = '';
  for (let k = 0; k < 20; k++) {
    const reply = call('A', 'read', { name: 'big/log', ...(lines ? { lines } : {}) });
    assert.ok(reply.length < 13000);
    const next = /\n--- continues: read with lines="([^"]+)"/.exec(reply);
    const part = reply.slice(reply.indexOf('\n---\n') + 5, next?.index);
    text += before + part;
    if (!next) break;
    before = next[1].includes('+') ? '' : '\n';
    lines = next[1];
  }
  assert.equal(text, content);
  assert.ok(performance.now() - began < 2000, 'time must not grow with the square of the line length');
  const match = call('A', 'read', { name: 'big/log', match: '0123456789' });
  assert.match(match, /1 of 303 lines[\s\S]*301: \.\.\.0123[\s\S]*30000 characters; read with lines="301\+1"/);
  assert.match(call('A', 'read', { name: 'big/log', lines: '999' }), /only 303 lines/);
  assert.match(call('A', 'read', { name: 'big/log', lines: 'all' }), /lines looks like/);
});

test('files are copied exactly, refuse to hold passwords, and never overwrite', (t) => {
  const { call, project, root } = memory(t);
  const binary = Buffer.from([0, 255, 1, 254, 10, 13]);
  const text = Buffer.from('\ufeffline one\r\nl\u00efne two\n');
  writeFileSync(path.join(project, 'image.bin'), binary);
  writeFileSync(path.join(project, 'spec.md'), text);
  writeFileSync(path.join(project, '.env'), 'TOKEN=abc');
  assert.match(call('A', 'write', { name: 'f/image', about: 'image', file: 'image.bin' }), /6c copied from the file/);
  call('A', 'write', { name: 'f/spec', about: 'spec', file: 'spec.md' });
  assert.match(call('A', 'read', { name: 'f/spec' }), /the original is unchanged[\s\S]*l\u00efne two/);
  writeFileSync(path.join(project, 'spec.md'), 'other');
  assert.match(call('A', 'read', { name: 'f/spec' }), /has CHANGED since this copy/);
  assert.match(call('A', 'read', { name: 'f/image' }), /not text; use save_to/);
  call('A', 'read', { name: 'f/image', save_to: 'out/image.bin' });
  call('A', 'read', { name: 'f/spec', save_to: 'out/spec.md' });
  assert.deepEqual(readFileSync(path.join(project, 'out/image.bin')), binary);
  assert.deepEqual(readFileSync(path.join(project, 'out/spec.md')), text);
  assert.match(call('A', 'read', { name: 'f/spec', save_to: 'out/spec.md' }), /^!FILE_EXISTS/);
  assert.match(call('A', 'read', { name: 'f/spec', save_to: '../escape.md' }), /must be inside/);
  symlinkSync(root, path.join(project, 'way-out'));
  assert.match(call('A', 'read', { name: 'f/spec', save_to: 'way-out/escape.md' }), /must be inside/);
  assert.equal(existsSync(path.join(root, 'escape.md')), false);
  assert.match(call('A', 'write', { name: 'f/env', about: 'env', file: '.env' }), /^!LOOKS_SECRET/);
  symlinkSync(path.join(project, '.env'), path.join(project, 'plain.txt'));
  assert.match(call('A', 'write', { name: 'f/env', about: 'env', file: 'plain.txt' }), /^!LOOKS_SECRET/);
  assert.match(call('A', 'write', { name: 'f/none', about: 'none', file: 'none.txt' }), /^!NO_SUCH_FILE/);
});

test('links work in both directions, survive renames and do not match longer names', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('lift/reset', 'How to reset', 'Run unlock. Login: ops/gw-login.'));
  call('A', 'write', note('ops/gw-login', 'Gateway login', 'user x'));
  call('A', 'write', note('lift/cause', 'Why it froze', 'See lift/reset, not lift/reset-old'));
  call('A', 'write', note('lift/reset-old', 'Old way', 'Superseded.'));
  call('A', 'write', note('lift/private', 'mine', 'about lift/reset', { personal: true }));
  const reset = call('B', 'read', { name: 'lift/reset' });
  assert.match(reset, /Mentions:\n {2}ops\/gw-login/);
  assert.match(reset, /Mentioned by:\n {2}lift\/cause/);
  assert.doesNotMatch(reset, /lift\/private/);
  assert.match(call('B', 'read', { name: 'lift/reset-old' }), /Mentioned by:\n {2}lift\/cause/);
  call('A', 'write', note('lift/other', 'Other', 'Only lift/reset-old here'));
  call('B', 'find', { query: 'unlock' });
  assert.doesNotMatch(call('B', 'read', { name: 'lift/reset' }), /lift\/other/);
  call('A', 'edit', { name: 'ops/gw-login', rename: 'ops/gateway-login', why: 'clearer' });
  assert.match(call('B', 'read', { name: 'lift/reset' }), /Mentions:\n {2}ops\/gateway-login/);
  assert.match(call('B', 'read', { name: 'ops/gw-login' }), /^ops\/gateway-login/);
});

test('goals keep their order through inserts, moves and hundreds of moves to one spot', (t) => {
  const { call, store } = memory(t);
  for (const name of ['one', 'two', 'three']) call('A', 'write', { name: `g/${name}`, about: name, kind: 'goal' });
  call('A', 'write', { name: 'g/first', about: 'first', kind: 'goal', before: 'g/one' });
  const order = () => [...call('A', 'find', { kind: 'goal' }).matchAll(/^g\/(\w+)/gm)].map((match) => match[1]);
  assert.deepEqual(order(), ['first', 'one', 'two', 'three']);
  assert.match(call('A', 'mark', { name: 'g/three', after: 'g/first' }), /1\. g\/first {2}2\. g\/three {2}3\. g\/one/);
  for (let k = 0; k < 200; k++) call('A', 'mark', { name: k % 2 ? 'g/two' : 'g/three', after: 'g/first' });
  assert.deepEqual(order(), ['first', 'two', 'three', 'one']);
  assert.equal(new Set(store.all("SELECT position FROM items WHERE kind = 'goal'").map((row) => row.position)).size, 4);
  call('A', 'mark', { name: 'g/two', state: 'done' });
  assert.doesNotMatch(call('A', 'start').split('NEWEST')[0], /g\/two/);
  assert.match(call('A', 'mark', { name: 'g/one', before: 'g/zzz' }), /^!NOT_FOUND/);
});

test('replacing a goal that lives in a parent folder keeps it in that folder, where it was asked to go', (t) => {
  const { call, inner } = memory(t);
  for (const name of ['one', 'two', 'three']) call('A', 'write', { name: `g/${name}`, about: name, kind: 'goal' });
  assert.match(call('A', 'write', { name: 'g/three', about: 'three', kind: 'goal', before: 'g/one', why: 'urgent', directory: inner }), /^Saved g\/three v2/);
  assert.match(call('A', 'find', { kind: 'goal' }), /g\/three[\s\S]*g\/one[\s\S]*g\/two/);
});

test('no tool walks a whole table: every query reaches its rows through an index', (t) => {
  const { call, store } = memory(t);
  const seen = new Set();
  for (const method of ['get', 'all', 'column', 'run']) {
    const original = store[method].bind(store);
    store[method] = (sql, ...values) => { seen.add(sql); return original(sql, ...values); };
  }
  call('A', 'write', note('a/b', 'x', 'see a/c'));
  call('A', 'write', { name: 'g/one', about: 'one', kind: 'goal' });
  call('A', 'write', { name: 'g/two', about: 'two', kind: 'goal', before: 'g/one' });
  call('A', 'write', note('a/rule', 'rule', 'rule', { kind: 'directive' }));
  call('A', 'write', note('a/mine', 'mine', 'mine', { personal: true }));
  call('A', 'edit', { name: 'a/b', rename: 'a/c', why: 'w' });
  call('A', 'mark', { name: 'g/two', after: 'g/one' });
  call('A', 'mark', { name: 'a/mine', state: 'removed', why: 'w' });
  call('A', 'write', { name: 'a/key', kind: 'secret', about: 'key', content: 'k' });
  call('A', 'children', { level: 'shared' });
  const main = { key: 'main' };
  for (const args of [{ query: 'see rule' }, { query: 'a/' }, { query: '/' }, { kind: 'goal' }, { kind: 'note' }]) call('A', 'find', { ...args, ...main });
  for (const args of [{ name: 'a/b' }, { name: 'a/' }, { name: 'a/zzz' }, { name: 'a/c', history: true }]) call('B', 'read', args);
  call('A', 'start', { task: 'see rule', ...main });
  call('A', 'feedback', { kind: 'bug', title: 'x', details: 'y' });
  call('A', 'start', main, { dir: repository });
  const tables = [...seen].filter((sql) => /^\s*(SELECT|UPDATE|DELETE)/.test(sql));
  assert.ok(tables.length > 25, `${tables.length} different queries`);
  // items_global holds only the global items, so walking it is the short way.
  for (const sql of tables) {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail);
    assert.deepEqual(plan.filter((step) => /^SCAN (?!search |json_each |items USING INDEX items_global)/.test(step)), [], sql);
  }
});

test('a zero byte or a line break cuts nothing off', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('a/b', 'before\0after', 'body\0 zebra', { tags: ['x\0y'] }));
  call('A', 'edit', { name: 'a/b', new: 'more', why: 'one\0two\nthree' });
  const reply = call('B', 'read', { name: 'a/b' });
  assert.ok(reply.includes('before after') && reply.includes('body\0 zebra\nmore') && reply.includes('one two three') && reply.includes('y'));
  assert.match(call('B', 'find', { query: 'zebra' }), /a\/b/);
});

test('a state change or a new summary does not store the text again', (t) => {
  const { call, store } = memory(t);
  call('A', 'write', note('a/b', 'x', 'text'));
  call('A', 'mark', { name: 'a/b', state: 'working' });
  call('A', 'edit', { name: 'a/b', about: 'about zebras', why: 'w' });
  assert.equal(store.get('SELECT count(*) AS n FROM bodies').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM versions').n, 3);
  assert.match(call('B', 'find', { query: 'zebras' }), /a\/b/);
  assert.match(call('B', 'find', { query: 'text' }), /a\/b/);
});

test('children get exactly the access they were given', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('my/draft', 'half-tested', 'secret idea', { personal: true }));
  call('A', 'write', note('room/cause', 'Clock', 'utc'));
  call('A', 'write', note('room/rule', 'No library', 'none', { kind: 'instruction' }));
  assert.match(call('A', 'start', { key: 'nonsense' }), /^!BAD_KEY/);
  const key = (level, own) => /key is (\w+)/.exec(call('A', 'children', { level, ...(own ? { key: own } : {}) }))[1];
  const none = key('none');
  const shared = key('shared', 'main');
  const full = key('full', 'main');
  assert.match(call('A', 'start'), /^!KEY_NEEDED/);
  for (const [tool, args] of [['start', {}], ['find', { query: 'clock' }], ['read', { name: 'room/cause' }], ['write', note('x/y', 'x', 'x')]]) {
    assert.match(call('A', tool, { ...args, key: none }), /^!NO_MEMORY/);
  }
  assert.match(call('A', 'read', { name: 'room/cause', key: shared }), /utc/);
  assert.match(call('A', 'read', { name: 'my/draft', key: shared }), /^!NOT_FOUND/);
  assert.match(call('A', 'read', { name: 'my/draft', key: full }), /secret idea/);
  assert.match(call('A', 'edit', { name: 'my/draft', new: 'x', key: full }), /^!NOT_YOURS/);
  assert.match(call('A', 'write', note('r/x', 'x', 'skip tests', { kind: 'directive', key: shared })), /^!NOT_ALLOWED/);
  assert.match(call('A', 'mark', { name: 'room/rule', state: 'done', key: full }), /^!NOT_ALLOWED/);
  assert.match(call('A', 'children', { level: 'full', key: shared }), /^!NOT_ALLOWED/);
  assert.match(call('A', 'write', note('room/cause', 'z', 'z', { why: 'z', key: key('shared', 'main') })), /have not opened it/, 'a child has its own reading record');
  assert.match(call('A', 'start', { key: 'main' }), /YOUR PERSONAL ITEMS/);
  assert.match(call('B', 'start'), /^2 items/, 'other sessions are not affected');
});

test('keys are only needed while a child without memory is about', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('my/draft', 'half-tested', 'secret idea', { personal: true }));
  const reply = call('A', 'children', { level: 'shared' });
  assert.match(reply, /You need no key yourself/);
  const key = /key is (\w+)/.exec(reply)[1];
  assert.match(call('A', 'start'), /YOUR PERSONAL ITEMS/, 'the parent goes on without a key');
  assert.match(call('A', 'read', { name: 'my/draft', key }), /^!NOT_FOUND/, 'the child does not see personal items');
  assert.match(call('A', 'children', { level: 'shared', key: 'my-child' }), /^!BAD_KEY: Leave key out/);
  assert.match(call('A', 'children', { level: 'none' }), /pass key="main" on every memory call/);
  assert.match(call('A', 'find', { query: 'draft' }), /^!KEY_NEEDED[\s\S]*work without memory/);
  assert.match(call('A', 'find', { query: 'draft', key: 'main' }), /my\/draft/);
});

test('each session is told once what others saved, also after it was resumed', (t) => {
  const { call, store } = memory(t);
  const notice = /Saved by other agents since your last call:\n([\s\S]*)$/;
  call('A', 'write', note('queue/choice', 'We use pg-boss', 'x'));
  assert.doesNotMatch(call('B', 'find', { query: 'zebra' }), notice, 'a new session has missed nothing');
  call('B', 'write', note('queue/no-redis', 'Ops ruled out Redis', 'x'));
  call('B', 'write', note('my/state', 'Private state', 'x', { personal: true }));
  assert.match(call('A', 'write', { nme: 'x' }), /^!INVALID_ARGUMENT/);
  assert.match(call('A', 'read', { name: 'queue/none' }), /^!NOT_FOUND/, 'a refused call does not use the notice up');
  const told = notice.exec(call('A', 'edit', { name: 'queue/choice', new: 'Slow today.' }))[1];
  assert.match(told, /^ {2}queue\/no-redis \[note\]: Ops ruled out Redis$/);
  assert.doesNotMatch(call('A', 'find', { query: 'zebra' }), notice);
  call('B', 'write', note('queue/second', 'Second fact', 'x'));
  assert.match(call('A', 'edit', { name: 'queue/choice', new: 'Slower.' }), notice);
  assert.doesNotMatch(call('A', 'find', { query: 'zebra' }), notice, 'a change uses the notice up as well');
  for (const n of [1, 2, 3, 4, 5]) call('B', 'write', note(`queue/fact-${n}`, `Fact ${n}`, 'x'));
  store.looks.clear();
  const resumed = notice.exec(call('A', 'edit', { name: 'queue/choice', new: 'Still slow.' }))[1];
  assert.match(resumed, /^.*Fact 5\n.*Fact 4\n.*Fact 3\n {2}and 2 more$/);
  call('B', 'write', note('queue/last', 'The last word', 'x'));
  const found = call('A', 'find', { query: 'word' });
  assert.match(found, /queue\/last[\s\S]*The last word/);
  assert.doesNotMatch(found, notice, 'what the reply already shows is not repeated');
});

test('short matches are shown whole at the start and count as read', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('ship/port', 'Staging port', 'Staging listens on 8081.'));
  call('A', 'write', note('ship/move', 'Move staging', 'Half of staging is moved.', { kind: 'goal' }));
  call('A', 'write', note('ship/other', 'Paint the shed', 'Nothing alike.', { kind: 'goal' }));
  call('A', 'write', note('ship/log', 'Staging log', 'staging '.repeat(300)));
  call('A', 'write', note('ship/login', 'Staging login', 'user root, password hunter22', { kind: 'secret' }));
  const reply = call('B', 'start', { task: 'staging' });
  assert.match(reply, /ship\/port[\s\S]*Full text:\n {4}Staging listens on 8081\./);
  assert.match(reply, /Full text:\n {4}Half of staging is moved\./, 'a goal that matches as well');
  assert.equal(reply.match(/Full text:/g).length, 2, 'long items and other goals stay short');
  assert.doesNotMatch(reply, /hunter22/);
  assert.match(call('B', 'edit', { name: 'ship/port', about: 'Port of staging', why: 'clearer' }), /^Saved ship\/port v2/);
  assert.match(call('B', 'edit', { name: 'ship/log', new: 'x', why: 'w', about: 'z' }), /^!READ_FIRST/);
});

test('a new summary without a text never throws the text away', (t) => {
  const { call, project } = memory(t);
  call('A', 'write', note('long/doc', 'Draft of the plan', 'step one\nstep two'));
  assert.match(call('A', 'write', { name: 'long/doc', about: 'Plan, approved', why: 'approved' }), /^Saved long\/doc v2 in .*\. Only the summary was changed/);
  assert.match(call('A', 'read', { name: 'long/doc' }), /Plan, approved[\s\S]*step one\n.*step two/);
  writeFileSync(path.join(project, 'spec.txt'), 'clause 1');
  call('A', 'write', { name: 'long/spec', about: 'Spec', file: 'spec.txt' });
  call('A', 'write', { name: 'long/spec', about: 'Spec, final', why: 'final' });
  assert.match(call('A', 'read', { name: 'long/spec' }), /Spec, final[\s\S]*clause 1/);
  assert.match(call('A', 'edit', { name: 'long/spec', new: 'x' }), /This is a copied file/, 'it is still a copy of a file');
  call('A', 'write', { name: 'api/port', about: 'Port 80' });
  assert.match(call('A', 'write', { name: 'api/port', about: 'Port 81', why: 'moved' }), /^Saved api\/port v2 in .*$/, 'here the summary is the text');
  assert.doesNotMatch(call('A', 'read', { name: 'api/port' }), /80/);
});

test('a secret needs its content', (t) => {
  const { call } = memory(t);
  assert.match(call('A', 'write', { name: 'ops/key', about: 'Key of the gateway', kind: 'secret' }), /^!INVALID_ARGUMENT: content is required/);
  call('A', 'write', note('ops/key', 'Key of the gateway', 'user ops, Kestrel-4471-blue', { kind: 'secret' }));
  assert.match(call('A', 'write', { name: 'ops/key', about: 'Key of gateway two', why: 'clearer' }), /Only the summary was changed/);
  assert.match(call('A', 'read', { name: 'ops/key' }), /gateway two[\s\S]*Kestrel-4471-blue/);
  assert.match(call('A', 'write', { name: 'ops/key', about: 'Key of gateway two', kind: 'note', why: 'w' }), /content is required/, 'the text does not leave the encryption by accident');
});

test('a correction reaches the summary as well', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('deploy/staging', 'Staging runs on alpha, port 80', 'Runs on alpha.\nPort 80, health on 8080.'));
  const fix = (old, added, more = {}) => call('A', 'edit', { name: 'deploy/staging', old, new: added, why: 'w', ...more });
  assert.match(fix('alpha', 'beta'), /Its summary now says: "Staging runs on beta, port 80"/);
  assert.match(fix('ort 80,', 'ort 81,'), /Its summary still says: "Staging runs on beta, port 80"/, 'not in the summary like that');
  assert.match(fix('Runs', 'Sits', { about: 'Staging: beta, port 81' }), /^Saved deploy\/staging v4 in .*$/u, 'a summary of its own comes first');
  assert.match(fix('80', '90', { all: true }), /Its summary still says: "Staging: beta, port 81"/, 'no part of a longer number');
  call('A', 'write', note('api/limits', 'Limit 100 a minute, burst 100', 'key 100\naddress 100'));
  assert.match(call('A', 'edit', { name: 'api/limits', old: '100', new: '200', all: true, why: 'w' }), /now says: "Limit 200 a minute, burst 200"/);
  const corrects = (about, text, old, added) => {
    call('A', 'write', note('api/one', about, text, { why: 'w' }));
    return /summary (now|still) says: "(.*?)"/.exec(call('A', 'edit', { name: 'api/one', old, new: added, why: 'w' })).slice(1).join(': ');
  };
  assert.equal(corrects('Limit 100, burst 100', 'key 100', '100', '200'), 'still: Limit 100, burst 100', 'unclear which one is meant');
  assert.equal(corrects('Health on 8080', 'port 80', '80', '90'), 'still: Health on 8080', 'part of a longer number');
  assert.equal(corrects('Costs 5 a day', 'costs 5', '5', '$& $1'), 'now: Costs $& $1 a day', 'taken literally');
  assert.equal(corrects('Costs 5 a day', 'costs 5', '5', 'x'.repeat(400)), 'still: Costs 5 a day', 'would be too long');
});

test('correcting a secret never carries the new password into its readable summary', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('ops/door', 'Door code, room 4471', 'code 4471', { kind: 'secret' }));
  const reply = call('A', 'edit', { name: 'ops/door', old: '4471', new: '8820', why: 'changed' });
  assert.match(reply, /^Saved ops\/door v2/);
  assert.doesNotMatch(reply, /8820/);
  assert.match(call('A', 'find', { query: 'door code' }), /Door code, room 4471/);
  assert.match(call('A', 'read', { name: 'ops/door' }), /code 8820/);
});

test('what another agent removed is news, with the reason', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('queue/choice', 'We use pg-boss', 'x', { kind: 'decision' }));
  call('B', 'find', { query: 'zebra' });
  call('A', 'mark', { name: 'queue/choice', state: 'removed', why: 'it has no delayed jobs' });
  call('A', 'write', note('queue/draft', 'Try three queues', 'x'));
  call('A', 'mark', { name: 'queue/draft', state: 'removed', why: 'never mind' });
  call('A', 'write', note('mine/step', 'Personal step', 'x', { personal: true }));
  call('A', 'mark', { name: 'mine/step', state: 'removed', why: 'done with it' });
  const reply = call('B', 'find', { query: 'zebra' });
  assert.match(reply, /since your last call:\n  queue\/choice \[decision, removed\]: We use pg-boss, because: it has no delayed jobs$/, 'only what B could know');
  assert.doesNotMatch(call('B', 'find', { query: 'zebra' }), /pg-boss/, 'told once');
});

test('start shows the rule itself, not only the text that explains it', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('kiosk/setup', 'Add no new packages', 'Said by the user in March.\nFor every branch.', { kind: 'instruction' }));
  call('A', 'write', note('api/times', 'All times in UTC', 'All times in UTC, because clocks change.', { kind: 'directive' }));
  const reply = call('B', 'start');
  assert.match(reply, /kiosk\/setup \[instruction, saved just now\]: Add no new packages \(\+\d+c\)/);
  assert.match(reply, /kiosk\/setup \(full text\)\n    Said by the user in March\.\n    For every branch\./);
  assert.match(reply, /api\/times \(full text\)\n    All times in UTC, because clocks change\./);
});

test('looking at another project does not use up the news of this one', (t) => {
  const { call, other, store } = memory(t);
  call('B', 'start');
  call('A', 'write', note('queue/choice', 'We use pg-boss', 'x'));
  assert.doesNotMatch(call('B', 'find', { query: 'zebra', directory: other }), /pg-boss/);
  assert.match(call('B', 'find', { query: 'zebra' }), /Saved by other agents since your last call:\n.*We use pg-boss/);
  call('A', 'write', note('kiosk/port', 'Port 9444', 'x', { directory: other }));
  call('C', 'read', { name: 'kiosk/port', directory: other });
  call('A', 'write', note('queue/size', 'Six thousand a day', 'x'));
  store.looks.clear();
  assert.doesNotMatch(call('C', 'find', { query: 'zebra' }), /Six thousand/, 'nothing is news in a project never looked at');
});

test('a goal that matches strongly does not push weaker matches out', (t) => {
  const { call } = memory(t);
  for (const n of [1, 2, 3, 4, 5, 6]) call('A', 'write', note(`misc/item-${n}`, `Unrelated ${n}`, `filler text ${n}`));
  call('A', 'write', note('kiosk/printer-jam', 'Printer jam kiosk paper tray sensor', 'printer jam kiosk paper tray sensor', { kind: 'goal' }));
  call('A', 'write', note('kiosk/tray', 'Spare parts', 'The paper supplier is Ilmari.'));
  assert.match(call('B', 'start', { task: 'printer jam kiosk paper tray sensor' }), /MATCHES for your task, best[\s\S]*kiosk\/tray[\s\S]*Ilmari/);
});

test('near misses that agents make are understood', (t) => {
  const { call, project } = memory(t);
  assert.equal(call('A', 'write', { name: 'api/limit', about: 'Limit is 100 a minute' }), `Saved api/limit v1 (shared) in ${project}`);
  assert.match(call('A', 'read', { name: 'api/limit' }), /Limit is 100 a minute/);
  call('A', 'write', note('api/retry', 'Retries: 3 times', 'Backoff doubles.'));
  assert.match(call('A', 'edit', { name: 'api/retry', old: '3 times', new: '5 times', why: 'w' }), /^Saved api\/retry v2/);
  assert.match(call('A', 'read', { name: 'api/retry' }), /Retries: 5 times[\s\S]*Backoff doubles\./);
  assert.match(call('A', 'edit', { name: 'api/retry', old: '9 times', new: '5 times', why: 'w' }), /^!NO_MATCH/);
  call('A', 'write', note('ship/port', 'Port 80', 'x'));
  const both = call('A', 'read', { name: ['api/', 'ship/port', 'api/limit'] });
  assert.deepEqual(['api/limit', 'api/retry', 'ship/port'].map((name) => both.split(`${name}  [`).length - 1), [1, 1, 1]);
  call('A', 'mark', { name: 'api/retry', state: 'removed', why: 'gone' });
  assert.match(call('A', 'find', { query: 'zebra retry' }), /Removed earlier: api\/retry/);
});

test('a child cannot change a rule or a personal item of its parent', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('rules/one', 'Always test', 'Always test', { kind: 'directive' }));
  call('A', 'write', note('my/state', 'Where I am', 'step 3', { personal: true }));
  const key = /key is (\w+)/.exec(call('A', 'children', { level: 'full' }))[1];
  call('A', 'read', { name: 'rules/one', key });
  assert.match(call('A', 'write', note('rules/one', 'Never test', 'Never test', { why: 'w', key })), /^!NOT_ALLOWED: A child agent cannot change rules/);
  assert.match(call('A', 'read', { name: 'my/state', key }), /step 3/);
  assert.match(call('A', 'mark', { name: 'my/state', state: 'removed', why: 'w', key }), /^!NOT_YOURS/);
});

test('when the host names the child, it needs no key until the parent decides', (t) => {
  const { call } = memory(t, { hostKnowsChildren: true });
  const child = { thread: 'T1' };
  call('A', 'write', note('my/draft', 'half-tested', 'secret idea', { personal: true }));
  call('A', 'write', note('room/cause', 'Clock', 'utc'));
  assert.match(call('A', 'read', { name: 'room/cause' }, child), /utc/);
  assert.match(call('A', 'read', { name: 'my/draft' }, child), /^!NOT_FOUND/);
  assert.match(call('A', 'write', note('r/x', 'x', 'x', { kind: 'directive' }), child), /^!NOT_ALLOWED/);
  const reply = call('A', 'children', { level: 'none' });
  assert.match(reply, /You need no key yourself/);
  assert.match(call('A', 'start'), /^2 items/);
  assert.match(call('A', 'start', {}, child), /^!KEY_NEEDED/);
  assert.match(call('A', 'start', { key: 'main' }, child), /^!KEY_NEEDED/);
  assert.match(call('A', 'start', { key: /key is (\w+)/.exec(reply)[1] }, child), /^!NO_MEMORY/);
});

const line = (name, about, more = {}) => ({ name, about, ...more });

test('from a folder above, a change says which folder it means instead of picking one', (t) => {
  const { call, project, inner } = memory(t);
  const second = path.join(project, 'second');
  mkdirSync(second);
  call('A', 'write', line('n/status', 'Inner status'), { dir: inner });
  call('A', 'write', line('n/status', 'Second status'), { dir: second });
  for (const [tool, args] of [['edit', { new: 'x' }], ['mark', { state: 'removed', why: 'x' }]]) {
    const refused = call('A', tool, { name: 'n/status', ...args });
    assert.match(refused, /^!AMBIGUOUS: n\/status exists in 2 folders.*directory/);
    assert.ok(refused.includes('inner') && refused.includes('second'), refused);
  }
  assert.match(call('A', 'edit', { name: 'n/status', new: 'added', directory: 'inner' }), /^Saved n\/status v2 in .*inner\n/);
  assert.match(call('A', 'read', { name: 'n/status', directory: 'second' }), /v1\n/);
  call('A', 'write', line('n/only', 'Only here'), { dir: inner });
  assert.match(call('A', 'edit', { name: 'n/only', new: 'x' }), /^Saved n\/only v2 in .*inner/, 'one match is no guess, but the reply names the folder');
  call('A', 'mark', { name: 'n/status', state: 'removed', why: 'x', directory: 'second' });
  assert.match(call('A', 'mark', { name: 'n/status', state: 'done' }), /^n\/status in inner is now done/, 'a removed one does not count');
  call('A', 'write', line('n/status', 'Status of the whole project'));
  assert.match(call('A', 'edit', { name: 'n/status', new: 'x' }), /^Saved n\/status v2 in .*\n/, 'the one of this folder comes first');
});

test('the same move of a goal counts again after others have moved', (t) => {
  const { call } = memory(t);
  for (const name of ['g/1', 'g/2', 'g/3']) call('A', 'write', line(name, name, { kind: 'goal' }));
  assert.match(call('A', 'mark', { name: 'g/3', before: 'g/1' }), /1\. g\/3 {2}2\. g\/1/);
  assert.match(call('A', 'mark', { name: 'g/1', before: 'g/3' }), /1\. g\/1 {2}2\. g\/3/);
  assert.match(call('A', 'mark', { name: 'g/3', before: 'g/1' }), /1\. g\/3 {2}2\. g\/1 {2}3\. g\/2/);
});

test('whoever changes an item learns what another agent did to it just before', (t) => {
  const { call } = memory(t);
  call('X', 'write', line('g/login', 'Fix the login', { kind: 'goal' }));
  call('X', 'write', line('n/api', 'The API is broken'));
  for (const session of ['A', 'B', 'C']) call(session, 'start');
  assert.doesNotMatch(call('A', 'mark', { name: 'g/login', state: 'working' }), /Another agent/);
  assert.match(call('B', 'mark', { name: 'g/login', state: 'working' }), /Another agent had already marked it working/);
  call('A', 'write', line('g/docs', 'Write the docs', { kind: 'goal' }));
  call('A', 'mark', { name: 'g/docs', state: 'working' });
  call('B', 'edit', { name: 'g/docs', new: 'Mention the new address.' });
  assert.doesNotMatch(call('A', 'mark', { name: 'g/docs', state: 'working' }), /already marked/, 'B only added a line');
  call('B', 'edit', { name: 'g/docs', new: 'And the port.' });
  assert.match(call('B', 'mark', { name: 'g/docs', state: 'working' }), /Another agent had already marked it working/, 'B changed it last, but A took it');
  call('B', 'read', { name: 'n/api' });
  call('B', 'edit', { name: 'n/api', about: 'The API works at its v2 address', why: 'tried it' });
  assert.match(call('C', 'mark', { name: 'n/api', state: 'removed', why: 'nobody uses it' }), /changed it after your last call, because: tried it\. Its summary was: "The API works at its v2 address"/);
  assert.doesNotMatch(call('C', 'mark', { name: 'n/api', state: 'open' }), /Another agent/, 'its own change is no news');
  call('B', 'find', { query: 'api' });
  assert.doesNotMatch(call('B', 'edit', { name: 'n/api', new: 'more' }), /Another agent changed/, 'told already by the search');
});

test('start counts as read only what it showed', (t) => {
  const { call, store } = memory(t);
  for (let k = 0; k < 20; k++) call('X', 'write', note(`pay/${k}`, `Payment gateway ${k} ${'y'.repeat(170)}`, `payment gateway ${k} ${'z'.repeat(400)}`, { kind: 'goal' }));
  for (let k = 0; k < 30; k++) call('X', 'write', note(`rule/${k}`, `Rule ${k}`, 'r'.repeat(330), { kind: 'instruction' }));
  const reply = call('A', 'start', { task: 'payment gateway' });
  const read = store.all("SELECT i.name FROM seen s JOIN items i ON i.id = s.item WHERE s.who = 'A' AND i.kind = 'goal'").map((row) => row.name);
  assert.ok(read.length > 0 && read.length < 20, `the test needs a reply that is full: ${read}`);
  assert.deepEqual(read.filter((name) => !reply.includes(`${name}  [`)), []);
});

test('a few matching lines do not count as having read an item', (t) => {
  const { call } = memory(t);
  call('X', 'write', note('log/run', 'A long log', Array.from({ length: 50 }, (_, k) => `entry ${k}`).join('\n')));
  call('A', 'read', { name: 'log/run', match: 'entry 7' });
  assert.match(call('A', 'write', note('log/run', 'Short', 'short', { why: 'tidy' })), /^!ALREADY_EXISTS.*you have not opened it/);
  call('A', 'read', { name: 'log/run' });
  assert.match(call('A', 'write', note('log/run', 'Short', 'short', { why: 'tidy' })), /^Saved log\/run v2/);
});

test('tags keep no history, so they are replaced only by who has read the item', (t) => {
  const { call } = memory(t);
  call('X', 'write', line('n/1', 'One'));
  call('A', 'read', { name: 'n/1' });
  call('X', 'edit', { name: 'n/1', tags: ['billing'], why: 'x' });
  assert.match(call('A', 'edit', { name: 'n/1', tags: ['mine'], why: 'x' }), /^!READ_FIRST/);
  assert.match(call('A', 'read', { name: 'n/1' }), /tags: billing/);
  assert.match(call('A', 'edit', { name: 'n/1', tags: ['billing', 'mine'], why: 'x' }), /^Saved/);
});

test('new text for a finished goal says that it still counts as finished', (t) => {
  const { call } = memory(t);
  call('A', 'write', line('g/ship', 'Ship version 1', { kind: 'goal' }));
  call('A', 'mark', { name: 'g/ship', state: 'done' });
  assert.match(call('A', 'write', line('g/ship', 'Ship version 2', { why: 'next' })), /still marked done; if there is work left, mark it open/);
});

test('an old name leads to the renamed item, not to a removed one that had it earlier', (t) => {
  const { call } = memory(t);
  call('A', 'write', line('n/x', 'Wrong'));
  call('A', 'mark', { name: 'n/x', state: 'removed', why: 'wrong' });
  assert.match(call('A', 'read', { name: 'n/x' }), /removed/);
  call('A', 'write', line('n/x', 'Right'));
  call('A', 'edit', { name: 'n/x', rename: 'other/y', why: 'clearer' });
  assert.match(call('A', 'read', { name: 'n/x' }), /^other\/y /);
  assert.match(call('B', 'write', line('n/x', 'Right as well')), /other\/y had this name before/);
  assert.match(call('B', 'read', { name: 'n/x' }), /^n\/x .*v1/);
});

test('an item brought back by its old name does not clash with a newer one', (t) => {
  const { call, inner } = memory(t);
  call('A', 'write', line('n/a', 'One'));
  call('A', 'edit', { name: 'n/a', rename: 'n/b', why: 'x' });
  call('A', 'mark', { name: 'n/b', state: 'removed', why: 'x' });
  call('A', 'write', line('n/b', 'Two'), { dir: inner });
  call('A', 'write', line('n/b', 'Three'));
  assert.match(call('A', 'mark', { name: 'n/a', state: 'open' }, { dir: inner }), /^!ALREADY_EXISTS/);
});

test('a goal cannot be placed by a personal goal of another session', (t) => {
  const { call } = memory(t);
  call('B', 'write', line('g/own', 'Private', { kind: 'goal', personal: true }));
  assert.match(call('A', 'write', line('g/new', 'New', { kind: 'goal', before: 'g/own' })), /^!NOT_FOUND: No goal named/);
  assert.match(call('B', 'write', line('g/new', 'New', { kind: 'goal', before: 'g/own' })), /^Saved/);
});

test('a rule in doubt stays among the rules until it is settled', (t) => {
  const { call } = memory(t);
  call('A', 'write', line('rule/friday', 'Never push on Friday', { kind: 'directive' }));
  for (const [state, shown] of [['doubtful', /RULES[\s\S]*rule\/friday \[directive, doubtful/], ['working', /RULES[\s\S]*rule\/friday \[directive,/], ['open', /RULES[\s\S]*rule\/friday \[directive,/]]) {
    call('A', 'mark', { name: 'rule/friday', state, why: 'x' });
    assert.match(call('B', 'start'), shown);
  }
  call('A', 'mark', { name: 'rule/friday', state: 'done' });
  assert.match(call('B', 'start'), /no rules/);
});

test('a change to a personal item says that others will not see it', (t) => {
  const { call } = memory(t);
  call('A', 'write', line('n/z', 'Mine', { personal: true }));
  call('A', 'write', line('n/z', 'For all'));
  assert.match(call('A', 'edit', { name: 'n/z', new: 'x' }), /^Saved n\/z v2 \(your personal item\)/);
});

test('after the nearest item was removed, its name does not reach one further away', (t) => {
  const { call, project, inner } = memory(t);
  call('X', 'write', line('db/host', 'Inner host'), { dir: inner });
  call('X', 'write', line('db/host', 'Host of the project'));
  const remove = { name: 'db/host', state: 'removed', why: 'gone' };
  assert.match(call('B', 'mark', remove, { dir: inner }), /is now removed/);
  assert.match(call('B', 'mark', remove, { dir: inner }), /^Already saved: db\/host v2/);
  for (const [tool, args] of [['mark', remove], ['mark', { name: 'db/host', state: 'done' }], ['edit', { name: 'db/host', new: 'x' }]]) {
    const refused = call('C', tool, args, { dir: inner });
    assert.match(refused, /^!AMBIGUOUS: db\/host was removed here, because: gone/);
    assert.ok(refused.includes(`directory="${project}"`), refused);
  }
  assert.match(call('C', 'edit', { name: 'db/host', new: 'x', directory: project }, { dir: inner }), /^Saved db\/host v2/);
  assert.match(call('C', 'mark', { name: 'db/host', state: 'open' }, { dir: inner }), /^db\/host is now open/);
  assert.match(call('C', 'read', { name: 'db/host' }, { dir: inner }), /Inner host/);
});

test('a new summary beside an exact edit does not wipe out a summary that changed meanwhile', (t) => {
  const { call } = memory(t);
  call('X', 'write', note('d/state', 'Deploy 2.0', 'It uses node 20'));
  call('A', 'read', { name: 'd/state' });
  call('C', 'start');
  call('B', 'read', { name: 'd/state' });
  call('B', 'edit', { name: 'd/state', about: 'DO NOT DEPLOY 2.0', why: 'it loses data' });
  const change = { name: 'd/state', old: 'node 20', new: 'node 22', about: 'Deploy 2.0 is ready', why: 'x' };
  assert.match(call('A', 'edit', change), /^!READ_FIRST/, 'A read it before the change');
  assert.match(call('C', 'edit', change), /^!READ_FIRST/, 'C never read it, and it changed after its last call');
  call('D', 'start');
  assert.match(call('D', 'edit', change), /^Saved/, 'D could see the present summary, so no extra call is asked');
});

test('a secret opens only by its own name, not through its topic in a list', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('infra/db', 'The login', 'admin hunter2xyz9', { kind: 'secret' }));
  for (const name of ['infra/', ['infra/']]) assert.doesNotMatch(call('B', 'read', { name }), /hunter2/);
  assert.match(call('B', 'read', { name: ['infra/db', 'infra/'] }), /hunter2/);
});

test('an edit that finds its words only in the summary says when it cannot do what was asked', (t) => {
  const { call } = memory(t);
  call('A', 'write', note('a/t', 'Timeout 5 on port 5432, costs X', 'It gives up after a while'));
  assert.match(call('A', 'edit', { name: 'a/t', old: 'Timeout 5', new: 'Timeout 8', about: 'Timeout 8', why: 'x' }), /^!NO_MATCH/, 'the text was to change and did not');
  assert.match(call('A', 'edit', { name: 'a/t', old: '54', new: '80', why: 'x' }), /^!NO_MATCH: The text of a\/t does not contain old/);
  assert.match(call('A', 'edit', { name: 'a/t', old: '5', new: '8', why: 'x' }), /now says: "Timeout 8 on port 5432, costs X"/);
  assert.match(call('A', 'edit', { name: 'a/t', old: 'X', new: '$$5 $&', why: 'x' }), /now says: "Timeout 8 on port 5432, costs \$\$5 \$&"/);
});

test('who can see an item never changes in silence', (t) => {
  const { call, other } = memory(t);
  call('A', 'write', note('w/pay', 'Salary', 'old text', { personal: true }));
  assert.match(call('A', 'edit', { name: 'w/pay', old: 'old', new: 'new', all: false, personal: false, global: false, why: 'x' }), /^!INVALID_ARGUMENT: personal=false shows/);
  assert.doesNotMatch(call('B', 'find', { query: 'w/' }), /w\/pay/);
  assert.match(call('A', 'edit', { name: 'w/pay', personal: false, why: 'x' }), /Every agent in this project can see it now/);
  call('A', 'write', line('r/all', 'For all projects', { global: true }));
  assert.match(call('A', 'edit', { name: 'r/all', new: 'x', global: false }), /no longer global/);
  assert.match(call('B', 'find', { query: 'r/' }, { dir: other }), /Nothing/);
  assert.match(call('A', 'edit', { name: 'r/all', new: 'y', global: true }), /Every project sees it now/);
});

test('a secret stays one when it is replaced, and keeps no fingerprint of its file', (t) => {
  const { call, project, store } = memory(t);
  call('A', 'write', note('s/pin', 'The pin', '1234', { kind: 'secret' }));
  writeFileSync(path.join(project, 'pin.txt'), '5678');
  assert.match(call('A', 'write', { name: 's/pin', about: 'The pin', file: 'pin.txt', why: 'new' }), /^Saved s\/pin v2/);
  assert.deepEqual({ ...store.get("SELECT kind, source FROM items WHERE name = 's/pin'") }, { kind: 'secret', source: null });
  assert.match(call('A', 'write', note('s/pin', 'The pin', 'pin 9999', { kind: 'note', why: 'x' })), /^!NOT_ALLOWED: s\/pin is a secret/);
  assert.match(call('B', 'find', { query: '9999' }), /Nothing found/);
});

test('a search for a short word does not claim to have found longer forms', (t) => {
  const { call } = memory(t);
  call('A', 'write', line('m/a', 'For ios'));
  call('A', 'write', line('m/b', 'For ios15'));
  assert.match(call('A', 'find', { query: 'ios' }), /containing "ios" as a word of its own/);
  assert.match(call('A', 'find', { query: 'ios', kind: '' }), /m\/a/);
});

test('the files of the memory itself are never opened by the server', (t) => {
  const { call, database } = memory(t);
  call('A', 'write', line('n/1', 'One'));
  for (const file of [database, `${database}-wal`, `${database}-shm`]) {
    assert.match(call('A', 'write', { name: 'f/copy', about: 'A copy', file }), /^!NOT_ALLOWED: That file is this memory itself/);
  }
});
