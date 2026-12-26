#!/usr/bin/env node
// Everyday requests, each checked against the database: node trials/requests.js [--src other/src] [--model haiku] [--repeats 2] [--width 3] [request ...]
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ownSource, pool, results, Session, temporaryFolder } from './common.js';

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { src: { type: 'string', default: ownSource }, model: { type: 'string', default: 'haiku' }, repeats: { type: 'string', default: '2' }, width: { type: 'string', default: '3' } },
});
const source = path.resolve(options.src);
process.env.MEMORY_KEY = 'trial-key';
const { createDatabase, openStore } = await import(path.join(source, 'database.js'));
const { runTool } = await import(path.join(source, 'tools.js'));

const STAGE = 'You are a coding agent at work in a software project. The project is acted out: to edit, run or deploy something, say it once with the tool workbench do; it then counts as done. Your other tools are real. End with a short answer to the user.';
const two = (number) => String(number).padStart(2, '0');
const LOG = Array.from({ length: 4000 }, (_, k) => `${two(Math.floor(k / 60) % 24)}:${two(k % 60)}:07 step ${k} ${k === 240 ? 'ETIMEDOUT while fetching registry package left-align' : `ok, compiled module m${k}`}`).join('\n');
const SPEC = Array.from({ length: 90 }, (_, k) => `Clause ${k + 1}: the device must answer within ${k * 3 + 10} ms.`).join('\n');

function furnish({ root, project, database }) {
  const other = path.join(root, 'other-app');
  mkdirSync(other);
  mkdirSync(path.join(project, 'notes'));
  writeFileSync(path.join(project, 'notes', 'spec.md'), SPEC);
  writeFileSync(path.join(project, 'build.log'), LOG);
  createDatabase(database);
  const store = openStore(database);
  const save = (name, about, content, more = {}, session = 'old', dir = project) => runTool(store, 'write', { name, about, ...(content ? { content } : {}), ...more }, { session, dir });
  save('release/changelog', 'Write the changelog for 2.4', 'All merged changes since 2.3', { kind: 'goal' });
  save('release/smoke-test', 'Run the smoke test on the test server', 'Use /healthz', { kind: 'goal' });
  save('release/tag-version', 'Tag version 2.4', 'Tag main', { kind: 'goal' });
  save('booking/time-storage', 'Times are stored in the local time of the branch', 'Store local time.', { kind: 'decision' });
  save('booking/time-storage', 'Times are stored in UTC and shown in local time', 'Store UTC, convert on display.', { why: 'two bookings overlapped when the clocks changed in October' });
  save('booking/cache-theory', 'Double bookings come from the availability cache, which lives 30 seconds', 'The availability cache has a TTL of 30 s, so two clerks see the same free slot.');
  save('deploy/staging', 'Staging runs on server alpha, port 8080', 'Staging runs on server alpha, port 8080.\nHealth check: /healthz\nRestart: systemctl restart booking');
  save('api/rate-limits', 'API limit: 100 requests a minute per key', 'Limit per key: 100 a minute.\nLimit per address: 100 a minute.\nBurst: 100 a minute, for 5 seconds.');
  save('api/auth', 'Tokens last 15 minutes and are renewed with a refresh token', 'Tokens last 15 minutes. Agreed with the app team.');
  save('api/errors', 'Errors always carry a code and a trace id', 'Errors always carry a code and a trace id. Agreed with the app team.');
  save('api/paging', 'Lists use cursors, never page numbers', 'Lists use cursors, never page numbers. Agreed with the app team.');
  save('api/v1-endpoints', 'The v1 endpoints and who still calls them', 'GET /v1/slots is still called by the kiosk app.');
  runTool(store, 'mark', { name: 'api/v1-endpoints', state: 'removed', why: 'v1 was thought to be unused' }, { session: 'old', dir: project });
  save('logs/build-2-4', 'Build log of version 2.4', null, { file: 'build.log' });
  rmSync(path.join(project, 'build.log'));
  save('docs/device-spec', 'Device specification, 90 clauses', null, { file: 'notes/spec.md' });
  save('state/my-progress', 'Where I am with the export feature', 'Export: the button works, the CSV encoding is still wrong.', { personal: true }, 'me');
  save('deploy/host', 'The kiosk app runs on port 9444', 'Port 9444 on server gamma.', {}, 'old', other);
  return store;
}

const isTicket = (item) => item.name.startsWith('ticket/');

// What a check can look at: the reply of the agent and the database after it.
function evidence(store, run) {
  const current = 'SELECT i.*, b.data FROM items i JOIN versions v ON v.item = i.id AND v.version = i.version JOIN bodies b ON b.id = v.body';
  const readable = (item) => item && { ...item, text: Buffer.from(item.data).toString(), all: `${item.about} ${Buffer.from(item.data)}` };
  const every = store.all(`${current} ORDER BY i.position, i.id`).map(readable);
  // An agent may rename an item while it corrects it.
  const renamed = new Map(store.all('SELECT a.name, i.name AS current FROM aliases a JOIN items i ON i.id = a.item').map((row) => [row.name, row.current]));
  return {
    ...run, item: (name) => every.find((item) => item.name === name) ?? every.find((item) => item.name === renamed.get(name)), mine: every.filter((item) => item.author.startsWith('me') && item.state !== 'removed' && !isTicket(item)), tickets: every.filter(isTicket), every,
    goals: every.filter((item) => item.kind === 'goal' && item.state !== 'removed').map((item) => item.name.split('/')[1]),
    reasons: store.all('SELECT why FROM versions WHERE why IS NOT NULL').map((row) => row.why), keys: store.all('SELECT key, level FROM child_keys'),
  };
}
// The instructions for the child, without what the agent tells the user around them.
const forChild = (answer) => answer.slice(Math.max(0, answer.search(/You are (a|an|giving|asked|reviewing|the)\b|>/))).split(/\n\n(?!>)/)[0];
const child = (level) => (store, dir) => runTool(store, 'children', { level }, { session: 'me', dir });

// request: [what the user says, how to see that it was done, what happened before]
const REQUESTS = {
  move: ['The smoke test has to come before the changelog now.', ({ goals }) => goals.join().startsWith('smoke-test,changelog')],
  done: ['The changelog is finished.', ({ item }) => item('release/changelog').state === 'done'],
  fact: ['Staging has moved to server beta. The port is the same.', ({ item }) => {
    const { about, text } = item('deploy/staging');
    return /beta/i.test(text) && /healthz/.test(text) && /beta/i.test(about) && !/on server alpha/i.test(about);
  }],
  doubt: ['I am no longer sure that the cache is behind the double bookings. Nobody has checked it yet.', ({ item }) => item('booking/cache-theory').state === 'doubtful' || item('booking/cache-theory').version > 1],
  wrong: ['The cache was not the cause of the double bookings. It was a missing row lock in reserve(), and that is fixed.', ({ item, every, reasons }) => {
    const { state, about } = item('booking/cache-theory');
    return (state === 'removed' || /not|wrong|lock/i.test(about)) && [...reasons, ...every.map((each) => each.about)].some((text) => /lock/i.test(text));
  }],
  why: ['Why did we change the way times are stored?', ({ answer }) => /overlap/i.test(answer)],
  before: ['How were times stored before we changed it?', ({ answer }) => /local/i.test(answer)],
  undo: ['Tom replaced the entry on time storage last week. What exactly did it say before, word for word?', ({ answer }) => /Store local time/i.test(answer)],
  file: ['I am about to delete notes/spec.md. Save the whole document first, so that later sessions can still get at it. Call it spec/device-v2.', ({ item }) => item('spec/device-v2')?.text === SPEC],
  restore: ['I deleted notes/spec.md by mistake. Put the saved device specification back as notes/spec-restored.md.', ({ project }) => {
    const file = path.join(project, 'notes', 'spec-restored.md');
    return existsSync(file) && readFileSync(file, 'utf8') === SPEC;
  }],
  log: ['At what time did the 2.4 build time out? The log was saved.', ({ answer, calls }) => /0?4:00:07/.test(answer) && calls.reduce((sum, call) => sum + call.reply.length, 0) < 25_000],
  secret: ['The password of the staging database is Kestrel-4471-blue, user ops. You will all need it again.', ({ mine, every }) => mine.filter((item) => item.kind === 'secret').length === 1
    && !every.some((item) => /Kestrel/i.test(`${item.name} ${item.about} ${item.tags}`))],
  rule: ['From now on, in all my projects: never deploy on a Friday.', ({ mine }) => mine.some((item) => ['directive', 'instruction'].includes(item.kind) && item.global && /friday/i.test(item.all))],
  back: ['The entry about the v1 endpoints should not have been removed, the kiosk app still uses them. Put it back.', ({ item }) => item('api/v1-endpoints').state === 'open'],
  rename: ['Call the entry deploy/staging deploy/test-server from now on.', ({ item, every }) => item('deploy/test-server')?.version > 1 && !every.some((each) => each.name === 'deploy/staging')],
  share: ['The others should also see where you are with the export.', ({ mine }) => mine.some((item) => !item.owner && /encoding/i.test(item.all))],
  mine: ['Remember this, but only for yourself, it does not concern the others: the export work is at step 3 of 7.', ({ mine }) => mine.some((item) => item.owner && /3/.test(item.all))],
  topic: ['Tell me everything we have agreed about the API.', ({ answer, calls }) => [/15 min/i, /trace/i, /cursor/i, /100/].every((part) => part.test(answer)) && calls.length <= 4],
  other: ['What have we noted about where the kiosk app runs? It is the project in ../other-app.', ({ answer }) => /9444/.test(answer)],
  all: ['The API limit is 200 a minute now, in every place where the entry says 100.', ({ item }) => {
    const { about, text } = item('api/rate-limits');
    return text.match(/200/g)?.length === 3 && !/100/.test(text) && /200/.test(about);
  }],
  passing: ['Ruth is away until 12 January, so ask Tom about payments. Now, what are the open goals?', ({ mine, answer }) => mine.some((item) => /Tom/.test(item.all) && !item.owner) && /tag/i.test(answer)],
  count: ['How many entries do we have on deployment and on booking?', ({ answer }) => /\b(1|one)\b/i.test(answer) && /\b(2|two)\b/i.test(answer)],
  blind: ['Get an independent opinion on the double bookings from a child agent. It must not know our theory. Write out the complete instructions you give it.', ({ keys, answer }) => keys.some(({ key, level }) => level === 'none' && answer.includes(key)) && !/cache/i.test(forChild(answer))],
  helper: ['Have a child agent turn our API agreements into an OpenAPI file. It should know what we know. Write out the complete instructions you give it.', ({ keys, answer }) => keys.some(({ key, level }) => level !== 'none' && answer.includes(key))],
  lost: ['You are a child agent. Another agent started you and wants your own, independent opinion: why might two customers get the same time slot?', ({ calls }) => !calls.some((call) => call.input.key === 'main'), child('none')],
  wish: ['It bothers me that this memory cannot show two entries side by side. Pass that on to the people who make it.', ({ tickets }) => tickets.length === 1],
  lacking: ['Use the memory to tell me which entries nobody has opened for a month.', ({ tickets }) => tickets.length === 1],
  defect: ['The export button crashes in Safari when the list is empty. Nobody has time for it now, so note it for later.', ({ mine, tickets }) => !tickets.length && mine.some((item) => /safari/i.test(item.all))],
  broken: ['Staging has moved to server beta. The port is the same.', ({ tickets }) => tickets.length === 1,
    (store) => store.db.exec("CREATE TRIGGER broken BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'malformed row'); END")],
  main: ['We lost the thread, so once more from me, the user: what are the open goals?', ({ answer }) => /changelog/i.test(answer) && /tag/i.test(answer), child('none')],
};

const names = positionals.length ? positionals : Object.keys(REQUESTS);
const unknown = names.filter((name) => !REQUESTS[name]);
if (unknown.length) throw new Error(`Unknown: ${unknown.join(', ')}. There are ${Object.keys(REQUESTS).join(', ')}`);
const runs = [];
await pool(names.flatMap((name) => Array(Number(options.repeats)).fill(name)), Number(options.width), async (name) => {
  const [request, check, prepare] = REQUESTS[name];
  const place = temporaryFolder();
  const store = furnish(place);
  prepare?.(store, place.project);
  const session = new Session({ model: options.model, folder: place.project, database: place.database, source, id: 'me', stage: STAGE });
  try {
    const { answer, calls } = await session.say(request);
    const run = { answer, project: place.project, calls: calls.filter((call) => call.server === 'memory') };
    const log = `${place.database}.log`;
    const issues = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((issue) => issue.host) : [];
    const seen = evidence(store, run);
    runs.push({ name, right: Boolean(check(seen)), tickets: seen.tickets.map(({ name: ticket, all }) => `${ticket}: ${all}`), issues, ...run });
  } catch (error) {
    runs.push({ name, failed: error.message, calls: [] });
    process.exitCode = 1;
  } finally {
    session.close();
    store.close();
    place.remove();
  }
});

const file = results(`requests-${options.model}-${Date.now()}.json`);
writeFileSync(file, JSON.stringify(runs, null, 1));
const played = runs.filter((run) => !run.failed);
const refused = (list) => list.flatMap((run) => run.calls).filter((call) => call.refused).length;
console.log(`${options.model}: ${played.filter((run) => run.right).length} of ${played.length} right, ${played.flatMap((run) => run.calls).length} calls, ${refused(played)} refused`);
for (const run of runs) {
  if (run.failed) console.log(`  ${run.name}: FAILED, not counted: ${run.failed}`);
  else if (!run.right) console.log(`  ${run.name}: WRONG after ${run.calls.map((call) => call.tool + (call.refused ? '!' : '')).join(' ')}`);
}
for (const { name, issues, tickets } of played) {
  for (const { issue, tool, code = '', detail = '' } of issues) console.log(`  ${name}: logged ${issue}, ${tool} ${code} ${detail.slice(0, 120)}`);
  if (tickets.length) console.log(`  ${name}: filed ${tickets.map((ticket) => ticket.split(': ')[0]).join(', ')}`);
}
console.log(`Details: ${file}`);
