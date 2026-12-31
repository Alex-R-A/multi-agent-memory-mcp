import { appendFileSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { MemoryError } from './database.js';
import { COMMIT, VERSION } from './definitions.js';
import { holdsCredential } from './secrets.js';
import { clip, count } from './text.js';

// Everything that is ever logged. A refusal that tells an agent what to do instead is not an issue by itself, but a
// refusal whose save never happens, or a lookup that finds nothing here while shared matches exist elsewhere, is logged.
export const ISSUES = {
  fault: { description: 'The server, its database or its setup failed.', lookAt: 'src/database.js and src/server.js' },
  'no-backup': { description: 'A backup was asked for and not made.', lookAt: 'src/cli.js backUp' },
  contradiction: { description: 'The daily check of a backup found parts of the database that do not fit together.', lookAt: 'src/database.js contradictions and src/cli.js backUp' },
  stuck: { description: 'An agent got the same refusal three times in a row, so it did not understand what it was told.', lookAt: 'src/log.js isStuck and src/tools.js runTool' },
  misfit: { description: 'A call had wrong, missing or unknown arguments. The description of the tool may be unclear.', lookAt: 'src/tools.js checkArguments and normalizeArguments' },
  blocked: { description: 'A rule or limit stopped an agent for good, with no other way to do what it wanted. The rule may be too strict.', lookAt: 'src/tools.js guards and src/secrets.js' },
  'no-start': { description: 'An agent used the memory without calling start first, so it has not seen the rules.', lookAt: 'src/tools.js perform' },
  'rules-cut': { description: 'start had no room for all the rules.', lookAt: 'src/tools.js start rule budget' },
  collision: { description: 'Two agents took the same goal, or changed the same item, without knowing of each other.', lookAt: 'src/tools.js meanwhile' },
  'no-session': { description: 'Claude Code or Codex did not say which session is calling. After a restart it counts as another agent.', lookAt: 'src/server.js callerOf' },
  'moved-folder': { description: 'A project has no items, but a folder of the same name that no longer exists has some. It was probably moved.', lookAt: 'src/tools.js lookForMoved' },
  'wide-folder': { description: 'An item was saved in the home folder or /, so every project below sees it. The client may have started there by mistake.', lookAt: 'src/tools.js write wide-folder guard' },
  cut: { description: 'Part of what an agent saved was dropped without telling it.', lookAt: 'src/tools.js validTags' },
  unreadable: { description: 'The original of a copied file is there and cannot be read, so nobody knows whether it changed.', lookAt: 'src/tools.js originNote' },
  'secret-unchecked': { description: 'A secret was changed without its key, so nobody checked whether its summary repeats the password.', lookAt: 'src/items.js unsealed' },
  slow: { description: 'A call took more than a second.', lookAt: 'src/tools.js runTool timing' },
  long: { description: 'A reply was longer than every limit should allow.', lookAt: 'src/tools.js LONG_REPLY' },
  'found-elsewhere': { description: 'A lookup found no visible item with all the query words, while shared items elsewhere matched.', lookAt: 'src/tools.js elsewhereReply and src/items.js elsewhereMatches' },
  'not-saved': { description: 'A save was refused and the same name was not saved within the next five calls of that session or before exit; retrying the SAME failing name restarts the 5-call window.', lookAt: 'src/tools.js runTool refusal tracking' },
  'import-skipped': { description: 'An import skipped notes or held notes back as possible secrets.', lookAt: 'src/cli.js importAll and src/import.js importNotes' },
};
// Every code an agent can get. A test fails when a new one is missing here, and until then it counts as a fault.
export const CODES = {
  fault: ['INTERNAL_ERROR', 'DATABASE_ERROR', 'DATABASE_BUSY', 'DATABASE_LOST', 'DATABASE_NOT_FOUND', 'SCHEMA_INCOMPATIBLE', 'TRANSPORT_ERROR', 'CRASH', 'LOCKED', 'WRONG_KEY'],
  misfit: ['INVALID_ARGUMENT', 'UNKNOWN_TOOL', 'BAD_KEY'],
  blocked: ['NOT_ALLOWED', 'NOT_YOURS', 'LOOKS_SECRET', 'TOO_LARGE'],
  // The reply says what to do next, so only getting stuck on them is an issue.
  guidance: ['ALREADY_EXISTS', 'READ_FIRST', 'NOT_FOUND', 'REMOVED', 'NO_MATCH', 'MANY_MATCHES', 'AMBIGUOUS', 'KEY_NEEDED', 'NO_MEMORY', 'NO_SUCH_VERSION',
    'NO_SUCH_FILE', 'FILE_EXISTS', 'DIRECTORY_ERROR', 'DATABASE_EXISTS', 'CHANGED'],
};
const STUCK_AFTER = 3;
// Calls closer together than this were sent at once, without waiting for the first reply.
const THINKING_MS = 1000;
const SHOWN = 10;

const fileOf = (database) => `${database}.log`;

export const removeLog = (database) => rmSync(fileOf(database), { force: true });

function siteIn(frames, skip = []) {
  for (const frame of frames) {
    if (skip.some((part) => frame.includes(part))) continue;
    const match = /\/src\/([^:\s)]+):(\d+):\d+/.exec(frame);
    if (match) return `src/${match[1]}:${match[2]}`;
  }
  return null;
}

export function callerSite() {
  const frames = String(new Error().stack ?? '').split('\n').filter((line) => /^\s+at /.test(line) && !line.includes('node:'));
  return siteIn(frames, ['/src/log.js:']) ?? 'src/log.js:0';
}

function errorSite(error, fault = false) {
  const frames = String((error?.cause ?? error)?.stack ?? '').split('\n')
    .filter((line) => /^\s+at /.test(line) && !line.includes('node:'));
  if (fault) {
    const named = frames.map((line) => {
      const match = /\/src\/([^:\s)]+):(\d+)(?::\d+)?/.exec(line);
      return match ? `src/${match[1]}:${match[2]}` : line.replace(/^\s+at |file:\/\/\S*\//g, '');
    });
    return named.slice(0, 4).join(' < ') || undefined;
  }
  return siteIn(frames, ['/src/database.js:']) ?? undefined;
}

// The log lies beside the database, so that it also works when the database does not. What cannot be logged must not stop
// the call, but a log that stays empty because it cannot be written would look like good news.
let broken = '';
function append(database, line) {
  try {
    appendFileSync(fileOf(database), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`, { mode: 0o600 });
  } catch (error) {
    if (!broken && error.code !== 'ENOENT') process.stderr.write(`LOG_ERROR: ${error.message}\n`);
    broken = error.code;
  }
}

// Sessions go on with the code they started with, so an issue can come from a mistake that is already corrected.
const codeDate = () => {
  try { return Math.max(...readdirSync(import.meta.dirname).map((name) => statSync(path.join(import.meta.dirname, name)).mtimeMs)); } catch { return 0; }
};
const ownDate = codeDate();
const codeIsOld = () => codeDate() > ownDate;
export const localTime = (time) => new Date(time).toLocaleString('sv').slice(0, 16);
export const CODE_OF = localTime(ownDate);

// The same issue is written once per session and server process, however often it comes back.
const written = new Set();
export function record(database, entry) {
  const info = ISSUES[entry.issue] ?? { description: 'Unknown issue.', lookAt: 'src/log.js' };
  const expected = Number(entry.expected);
  const actual = Number(entry.actual);
  const normalized = {
    ...entry,
    version: entry.version ?? VERSION,
    commit: entry.commit ?? COMMIT,
    where: entry.where ?? callerSite(),
    lookAt: entry.lookAt ?? info.lookAt,
    expected: Number.isFinite(expected) ? expected : 1,
    actual: Number.isFinite(actual) ? actual : 0,
  };
  const key = JSON.stringify([database, normalized.session, normalized.issue, normalized.tool, normalized.name, normalized.code, normalized.detail]);
  if (written.has(key)) return;
  written.add(key);
  append(database, { ...normalized, old: codeIsOld() || undefined });
}

// What an error says about itself, where it came from, and for a fault its stack.
export function failure(error, unexpected = 'INTERNAL_ERROR') {
  const code = error instanceof MemoryError ? error.code : unexpected;
  const text = String(error?.message ?? error);
  const detail = holdsCredential(text) ? '(hidden, it seems to hold a password)' : clip(text, 500);
  const issue = Object.keys(CODES).find((kind) => CODES[kind].includes(code)) ?? 'fault';
  const where = errorSite(error, issue === 'fault');
  if (issue !== 'fault') return { issue: issue === 'guidance' ? null : issue, code, detail, ...(where ? { where } : {}) };
  return { issue, code, detail, ...(where ? { where } : {}) };
}

// refusals: the last refusal of each session. Returns true when the same one comes for the third time in a row.
export function isStuck(refusals, { session, tool, name, code }) {
  const now = Date.now();
  const last = refusals.get(session);
  const same = last?.code === code && (code === 'KEY_NEEDED' || (last.tool === tool && last.name === name));
  if (same && now - last.at < THINKING_MS) return false;
  const times = same ? last.times + 1 : 1;
  refusals.set(session, { tool, name, code, times, at: now });
  return times === STUCK_AFTER;
}

function readLog(database) {
  let text;
  try { text = readFileSync(fileOf(database), 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') broken = error.code;
    return { issues: [], fresh: [] };
  }
  const lines = text.split('\n').flatMap((line) => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });
  const isIssue = (line) => Boolean(line.issue);
  return { issues: lines.filter(isIssue), fresh: lines.slice(lines.findLastIndex((line) => line.read) + 1).filter(isIssue) };
}

const byIssue = (issues) => [...Map.groupBy(issues, ({ issue }) => issue)].sort(([a], [b]) => Object.keys(ISSUES).indexOf(a) - Object.keys(ISSUES).indexOf(b));

export function freshIssues(database) {
  const { fresh } = readLog(database);
  return [fresh.length && `${count(fresh.length, 'new issue')} in its log (${byIssue(fresh).map(([issue, list]) => `${list.length} ${issue}`).join(', ')})`,
    broken && `its log cannot be used (${broken})`].filter(Boolean).join(', ');
}

function lineOf({ at, host, session, dir, tool, name, args, ms, code, detail, where, old, version, commit, expected, actual, lookAt }, isNew) {
  const facts = [
    host ?? 'unknown host',
    `session ${session ?? 'unknown'}`,
    `in ${dir}`,
    ...(version ? [`memory ${version}`] : []),
    ...(commit ? [`commit ${commit}`] : []),
    ...(Number.isFinite(expected) && Number.isFinite(actual) ? [`expected ${expected}, actual ${actual}`] : []),
    ...(lookAt ? [`look at: ${lookAt}`] : []),
  ];
  return `  ${isNew ? 'NEW ' : ''}${localTime(at)}  ${tool}${name ? ` ${name}` : ''}${args?.length ? ` (${args.join(', ')})` : ''}${ms === undefined ? '' : `, ${ms} ms`}: ${[code, detail].filter(Boolean).join(': ').replaceAll('\n', ' ')}${where
    ? `\n    at ${where}` : ''}\n    ${facts.join(', ')}${old ? ', still running older code' : ''}`;
}

// Showing everything settles the notice in start.
export function report(database, { days = 30, session } = {}) {
  const from = new Date(Date.now() - days * 86400000).toISOString();
  const { issues, fresh } = readLog(database);
  const shown = issues.filter((entry) => (session ? String(entry.session).startsWith(session) : entry.at >= from));
  if (!session && fresh.length) append(database, { read: true });
  if (!shown.length) return session ? `No issues logged for session ${session}.` : `No issues in the last ${count(days, 'day')}.`;
  const isNew = new Set(fresh);
  return [`${count(shown.length, 'issue')}${session ? ` in session ${session}` : ` in the last ${count(days, 'day')}`}, ${shown.filter((entry) => isNew.has(entry)).length} new since the log was last read`,
    ...byIssue(shown).flatMap(([issue, list]) => ['', `${issue}, ${list.length}: ${ISSUES[issue]?.description ?? ''}${ISSUES[issue]?.lookAt ? ` (look at: ${ISSUES[issue].lookAt})` : ''}`, ...list.toReversed().slice(0, SHOWN).map((entry) => lineOf(entry, isNew.has(entry))),
      ...(list.length > SHOWN ? [`  and ${list.length - SHOWN} older`] : [])])].join('\n');
}
