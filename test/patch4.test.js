import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOLS } from '../src/definitions.js';
import { memory } from './helpers.js';

const note = (name, about, content, more = {}) => ({ name, about, content, ...more });

test('until accepts ISO and relative times, hides expired items from start and find, names them, and keeps read', (t) => {
  const { call, store, project } = memory(t);
  const untilText = 'ISO date/time or 1d/3h; null clears.';
  assert.equal(TOOLS.write.input.properties.until.description, untilText);
  assert.equal(TOOLS.edit.input.properties.until.description, untilText);
  const began = Date.now();
  const relative = call('A', 'write', note('status/soon', 'Short status', 'still working', { until: '3h' }));
  assert.match(relative, /^Saved status\/soon v1/);
  const stored = store.get("SELECT until FROM items WHERE name = 'status/soon'").until;
  assert.ok(Date.parse(stored) >= began + 3 * 3600000 - 2000 && Date.parse(stored) <= Date.now() + 3 * 3600000 + 2000, stored);
  const iso = call('A', 'write', note('status/iso', 'ISO status', 'ends later', { until: '2030-01-02T03:04:05Z' }));
  assert.match(iso, /^Saved status\/iso v1/);
  assert.equal(store.get("SELECT until FROM items WHERE name = 'status/iso'").until, '2030-01-02T03:04:05.000Z');
  assert.match(call('A', 'write', note('status/old', 'Old status', 'old words', { until: '2000-01-01T00:00:00Z' })), /^Saved/);
  assert.match(call('A', 'write', note('status/live', 'Live status', 'live words')), /^Saved/);
  assert.match(call('A', 'write', note('status/bad', 'Bad until', 'x', { until: 'not-a-date' })), /^!INVALID_ARGUMENT: until must be/);
  const start = call('B', 'start');
  assert.doesNotMatch(start, /status\/old/);
  assert.match(start, /\n- status\/iso \[note\] until 2030-01-02T03:04:05\.000Z: ISO status/);
  assert.match(start, /\n- status\/soon \[note\] until \d{4}-\d\d-\d\dT[\d:.]+Z: Short status/);
  const found = call('B', 'find', { query: 'old words' });
  assert.doesNotMatch(found, /^status\/old {2}\[/m);
  assert.match(found, /1 expired item matches: status\/old/);
  const listed = call('B', 'find', { query: 'status/' });
  assert.doesNotMatch(listed, /status\/old {2}\[/);
  assert.match(listed, /1 expired item matches: status\/old/);
  assert.match(call('B', 'find', { query: 'live words' }), /status\/live/);
  assert.match(call('B', 'read', { name: 'status/old' }), /old words/);
  assert.doesNotMatch(call('B', 'find', { query: 'live words' }), /^status\/old {2}\[/m);
  assert.match(call('A', 'edit', { name: 'status/old', until: '1d', why: 'renewed' }), /^Saved status\/old v2/);
  assert.match(call('B', 'find', { query: 'old words' }), /^1 close match/);
  assert.match(call('B', 'read', { name: 'status/old' }), /old words/);
  assert.match(call('A', 'start', { task: 'old words' }), /status\/old/);
});

test('read marks an expired item as EXPIRED first, shows Valid until for a live one, and adds no line without until', (t) => {
  const { call } = memory(t);
  const past = new Date(Date.now() - 3 * 3600000).toISOString();
  call('A', 'write', note('read/expired', 'Expired note', 'old content', { until: past }));
  const expired = call('B', 'read', { name: 'read/expired' });
  const lines = expired.split('\n');
  assert.equal(lines[0], `EXPIRED: this was valid until ${past}, 3h ago; treat it as history.`);
  assert.match(expired, /old content/);
  const twoDays = new Date(Date.now() - (2 * 24 * 3600 + 1) * 1000).toISOString();
  call('A', 'write', note('read/expired-days', 'Expired days note', 'old days', { until: twoDays }));
  assert.equal(call('B', 'read', { name: 'read/expired-days' }).split('\n')[0], `EXPIRED: this was valid until ${twoDays}, 2d ago; treat it as history.`);
  const future = new Date(Date.now() + 2 * 3600000).toISOString();
  call('A', 'write', note('read/valid', 'Live note', 'live content', { until: future }));
  const valid = call('B', 'read', { name: 'read/valid' });
  assert.equal(valid.split('\n')[0], `Valid until ${future}.`);
  assert.match(valid, /live content/);
  call('A', 'write', note('read/plain', 'Plain note', 'plain content'));
  const plain = call('B', 'read', { name: 'read/plain' });
  assert.doesNotMatch(plain, /EXPIRED:|Valid until/);
  assert.match(plain, /^read\/plain {2}\[/);
});

test('quote has absent, given and explicitly none states, is stored on versions and shown as a labelled read block', (t) => {
  const { call, store } = memory(t);
  assert.equal(TOOLS.write.input.properties.quote.type.includes('null'), true);
  call('A', 'write', note('dec/one', 'Decision one', 'body', { quote: 'Use the exact words.' }));
  assert.match(call('B', 'read', { name: 'dec/one' }), /User's words:\n    Use the exact words\./);
  call('A', 'edit', { name: 'dec/one', new: 'more', why: 'add' });
  assert.match(call('B', 'read', { name: 'dec/one' }), /User's words:\n    Use the exact words\./);
  call('A', 'edit', { name: 'dec/one', quote: 'Second exact quote.', why: 'quote' });
  assert.match(call('B', 'read', { name: 'dec/one' }), /User's words:\n    Second exact quote\./);
  assert.match(call('B', 'read', { name: 'dec/one', version: 1 }), /User's words:\n    Use the exact words\./);
  call('A', 'edit', { name: 'dec/one', quote: null, why: 'none' });
  const read = call('B', 'read', { name: 'dec/one' });
  assert.doesNotMatch(read, /Second exact quote|Use the exact words/);
  assert.match(read, /Agent's wording:\n    No user quote was given\./);
  call('A', 'edit', { name: 'dec/one', quote: '', why: 'blank none' });
  assert.match(call('B', 'read', { name: 'dec/one' }), /Agent's wording:/);
  assert.match(call('A', 'edit', { name: 'dec/one', quote: 'Third.', why: 'given again' }), /^Saved/);
  assert.match(call('B', 'read', { name: 'dec/one' }), /User's words:\n    Third\./);
  call('A', 'write', note('dec/plain', 'Plain decision', 'body'));
  assert.doesNotMatch(call('B', 'read', { name: 'dec/plain' }), /User's words|Agent's wording|quote/i);
  assert.equal(store.get("SELECT quote FROM versions WHERE item = (SELECT id FROM items WHERE name = 'dec/one') AND version = 4").quote, '');
});

test('for scopes rules, orders them by role, matches a hyphen prefix, keeps role notes exact, and preserves on summary-only edit', (t) => {
  const { call, store } = memory(t);
  assert.equal(TOOLS.write.input.properties.for.description, 'Roles this rule is for, such as writer. If not given, a new rule is for everyone.');
  assert.equal(TOOLS.edit.input.properties.for.description, 'Roles this rule is for, such as writer. If not given, it stays as it is; [] makes it for everyone.');
  call('A', 'write', note('role/writer-2', 'Writer two seat', 'Writer two note.'));
  call('A', 'write', note('role/writer-3', 'Writer three seat', 'Writer three note.'));
  call('A', 'write', note('rules/all', 'Everyone rule', 'All must do.', { kind: 'directive' }));
  call('A', 'write', note('rules/writer', 'Writer rule', 'Writers must do.', { kind: 'directive', for: ['writer'] }));
  call('A', 'write', note('rules/manager', 'Manager rule', 'Managers must do.', { kind: 'instruction', for: ['manager'] }));
  const two = call('B', 'start', { role: 'writer-2' });
  assert.match(two, /ROLE role\/writer-2[\s\S]*Writer two note\./);
  assert.doesNotMatch(two, /Writer three note/);
  const lines = two.split('\n').filter((line) => line.startsWith('- rules/'));
  const at = (name) => lines.findIndex((line) => line.startsWith(`- ${name} `));
  assert.ok(at('rules/writer') >= 0 && at('rules/all') >= 0 && at('rules/manager') >= 0, lines.join('\n'));
  assert.ok(Math.max(at('rules/writer'), at('rules/all')) < at('rules/manager'), 'matching and universal rules come first');
  assert.match(lines[at('rules/manager')], /for manager/);
  assert.match(lines[at('rules/writer')], /for writer/);
  const three = call('B', 'start', { role: 'writer-3' });
  assert.match(three, /ROLE role\/writer-3[\s\S]*Writer three note\./);
  assert.doesNotMatch(three, /Writer two note/);
  assert.match(call('B', 'start', { role: 'writer' }), /ROLE role\/writer not found/);
  assert.match(call('A', 'edit', { name: 'rules/writer', about: 'Writers must do it', why: 'clearer' }), /^Saved/);
  assert.match(store.get("SELECT for_roles FROM items WHERE name = 'rules/writer'").for_roles, /writer/);
  assert.match(call('B', 'start', { role: 'writer-2' }).split('\n').find((line) => line.startsWith('- rules/writer ')), /for writer/);
  assert.match(call('A', 'edit', { name: 'rules/writer', for: [], why: 'everyone' }), /^Saved/);
  assert.equal(store.get("SELECT for_roles FROM items WHERE name = 'rules/writer'").for_roles, null);
  assert.match(call('A', 'write', note('notes/plain', 'Plain', 'Body', { for: ['writer'] })), /^!INVALID_ARGUMENT: for is only for rules/);
  assert.match(call('A', 'write', note('rules/manager', 'Manager rule', 'Managers must do.', { kind: 'instruction', why: 'update' })), /^Saved/);
  assert.match(store.get("SELECT for_roles FROM items WHERE name = 'rules/manager'").for_roles, /manager/);
  call('A', 'write', note('rules/unsearchable', 'Nothing here', 'No matching term.', { kind: 'directive', for: ['architect'] }));
  const found = call('C', 'find', { query: 'architect' });
  assert.match(found, /^Nothing found/);
  assert.doesNotMatch(found, /rules\/unsearchable/);
});

test('role ordering keeps the overflow notice and retrieval commands when matching rules fill the budget', (t) => {
  const { call } = memory(t);
  for (let k = 0; k < 70; k++) {
    const about = `Writer rule ${String(k).padStart(2, '0')}: ${'write the exact required behavior '.repeat(5)}`.trim().slice(0, 180);
    call('A', 'write', note(`rules/writer-${String(k).padStart(2, '0')}`, about, 'body', { kind: 'directive', for: ['writer'] }));
  }
  call('A', 'write', note('rules/manager-only', 'Manager rule', 'body', { kind: 'instruction', for: ['manager'] }));
  const reply = call('B', 'start', { role: 'writer-2' });
  assert.ok(reply.length < 9600, `${reply.length} characters`);
  assert.match(reply, /MORE RULES NOT SHOWN: find kind="directive" and find kind="instruction"/);
});

test('the elsewhere hint fires for fewer than 3 all-word matches only when another folder has more and prints both numbers', (t) => {
  const { call, project, other } = memory(t);
  call('A', 'write', note('here/one', 'quokka zephyr one', 'quokka zephyr'));
  call('A', 'write', note('here/two', 'quokka zephyr two', 'quokka zephyr'));
  for (let k = 0; k < 3; k++) call('A', 'write', note(`other/${k}`, 'quokka zephyr there', 'quokka zephyr', { directory: other }));
  const hinted = call('B', 'find', { query: 'quokka zephyr' });
  assert.match(hinted, /2 items here have all your words; /);
  assert.ok(hinted.includes(`${other} has 3`), hinted);
  assert.ok(hinted.includes(`Pass directory=${other} to search there.`), hinted);
  call('A', 'write', note('here/three', 'quokka zephyr three', 'quokka zephyr'));
  for (let k = 3; k < 5; k++) call('A', 'write', note(`other/${k}`, 'quokka zephyr there', 'quokka zephyr', { directory: other }));
  const noHint = call('B', 'find', { query: 'quokka zephyr' });
  assert.doesNotMatch(noHint, /here have all your words/);
  assert.match(noHint, /3 items have all 2 words/);
  const none = memory(t);
  none.call('A', 'write', note('only/one', 'quokka zephyr', 'quokka zephyr', { directory: none.other }));
  const zero = none.call('B', 'find', { query: 'quokka zephyr' });
  assert.match(zero, /0 items here have all your words; /);
  assert.ok(zero.includes(`${none.other} has 1`), zero);
});

test('save replies report tags dropped and clipped', (t) => {
  const { call } = memory(t);
  const fifty = Array.from({ length: 50 }, (_, k) => `tag${k}`);
  const dropped = call('A', 'write', note('tags/many', 'Many tags', 'body', { tags: [...fifty, 'extra'] }));
  assert.match(dropped, /Tags: 1 dropped/);
  const clipped = call('A', 'write', note('tags/long', 'Long tag', 'body', { tags: ['x'.repeat(101)] }));
  assert.match(clipped, /Tags: 1 clipped to 100 characters/);
  const both = call('A', 'edit', { name: 'tags/many', tags: [...fifty.slice(0, 49), 'y'.repeat(101), 'z'], why: 'tags' });
  assert.match(both, /Tags: 1 dropped, 1 clipped to 100 characters/);
});

test('start brief returns only version, folder and counts under 400 chars, and NOW lists up to five soonest ends', (t) => {
  const { call, project } = memory(t);
  call('A', 'write', note('rules/one', 'Rule one', 'Rule body.', { kind: 'directive' }));
  call('A', 'write', note('rules/two', 'Rule two', 'Rule body.', { kind: 'instruction' }));
  for (let k = 1; k <= 6; k++) {
    call('A', 'write', note(`now/${k}`, `Status ${k}`, `Status body ${k}`, { until: `2030-01-0${k}T00:00:00Z` }));
  }
  const brief = call('B', 'start', { brief: true });
  assert.ok(brief.length < 400, `${brief.length} characters`);
  assert.match(brief, /^Memoria 0\.7\.1, /);
  assert.ok(brief.includes(`Folder: ${project}`));
  assert.match(brief, /\nRules: 2, items: 8, NOW: 6\nShort form, counts only\. Call start without brief for the rules, goals and matching items\.$/);
  assert.doesNotMatch(brief, /Rule body|Status body|RULES/);
  const full = call('B', 'start');
  const nowSection = /\nNOW\n([\s\S]*?)(?:\n\n|$)/.exec(full)?.[1] ?? '';
  const nowLines = nowSection.split('\n').filter((line) => line.startsWith('- now/'));
  assert.equal(nowLines.length, 5);
  assert.match(nowLines[0], /^- now\/1 \[note\] until 2030-01-01T00:00:00\.000Z: Status 1$/);
  assert.match(nowLines[4], /^- now\/5 \[note\] until 2030-01-05T00:00:00\.000Z: Status 5$/);
  assert.ok(!nowSection.includes('now/6'));
});

test('find says how many all-word items hold every word across name, summary and tags, and names up to three', (t) => {
  const { call } = memory(t);
  // All three words only in the text: counted as an all-word item, not as a summary one.
  call('A', 'write', note('long/body', 'Unrelated summary', `${'filler text '.repeat(40)} quokka zephyr marmot`));
  // The words spread over name, summary and tags: counts, because the three fields are taken together.
  call('A', 'write', note('quokka/spread', 'zephyr notes', 'body', { tags: ['marmot'] }));
  // One word only in the body: an all-word item, but not in the fields.
  call('A', 'write', note('quokka/half', 'zephyr here', 'marmot in the body only'));
  const one = call('B', 'find', { query: 'quokka zephyr marmot' });
  assert.match(one, /\n3 items have all 3 words; in 1 of them all 3 are in the name, summary and tags taken together: quokka\/spread\.\n/);
  assert.doesNotMatch(one, /listed among the first/);
  for (let k = 0; k < 4; k++) call('A', 'write', note(`quokka/full-${k}`, 'quokka zephyr marmot', 'body'));
  const five = call('B', 'find', { query: 'quokka zephyr marmot' });
  assert.match(five, /in 5 of them all 3 are in the name, summary and tags taken together: [^\n]+ and 2 more\.\n/);
  const none = memory(t);
  none.call('A', 'write', note('only/body', 'Unrelated', 'quokka zephyr'));
  none.call('A', 'write', note('only/body-two', 'Unrelated too', 'quokka zephyr again'));
  none.call('A', 'write', note('only/body-three', 'Still unrelated', 'quokka and zephyr'));
  assert.match(none.call('B', 'find', { query: 'quokka zephyr' }), /3 items have all 2 words; in 0 of them all 2 are in the name, summary and tags taken together\.\n/);
});
