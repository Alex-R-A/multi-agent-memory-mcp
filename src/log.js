import { appendFileSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { MemoryError } from './database.js';
import { holdsCredential } from './secrets.js';
import { clip, count } from './text.js';

// Everything that is ever logged. Normal work leaves no line: a refusal that tells an agent what to do instead, or a search
// that finds nothing, is not an issue.
export const ISSUES = {
  fault: 'The server, its database or its setup failed.',
  'no-backup': 'A backup was asked for and not made.',
  contradiction: 'The daily check of a backup found parts of the database that do not fit together.',
  stuck: 'An agent got the same refusal three times in a row, so it did not understand what it was told.',
  misfit: 'A call had wrong, missing or unknown arguments. The description of the tool may be unclear.',
  blocked: 'A rule or limit stopped an agent for good, with no other way to do what it wanted. The rule may be too strict.',
  'no-start': 'An agent used the memory without calling start first, so it has not seen the rules.',
  'rules-cut': 'start had no room for all the rules.',
  collision: 'Two agents took the same goal, or changed the same item, without knowing of each other.',
  'no-session': 'Claude Code or Codex did not say which session is calling. After a restart it counts as another agent.',
  'moved-folder': 'A project has no items, but a folder of the same name that no longer exists has some. It was probably moved.',
  'wide-folder': 'An item was saved in the home folder or /, so every project below sees it. The client may have started there by mistake.',
  cut: 'Part of what an agent saved was dropped without telling it.',
  unreadable: 'The original of a copied file is there and cannot be read, so nobody knows whether it changed.',
  'secret-unchecked': 'A secret was changed without its key, so nobody checked whether its summary repeats the password.',
  slow: 'A call took more than a second.',
  long: 'A reply was longer than every limit should allow.',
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
  const key = JSON.stringify([database, entry.session, entry.issue, entry.tool, entry.name, entry.code, entry.detail]);
  if (written.has(key)) return;
  written.add(key);
  append(database, { ...entry, old: codeIsOld() || undefined });
}

// What an error says about itself, and for a fault also where in this code it came from.
export function failure(error, unexpected = 'INTERNAL_ERROR') {
  const code = error instanceof MemoryError ? error.code : unexpected;
  const text = String(error?.message ?? error);
  const detail = holdsCredential(text) ? '(hidden, it seems to hold a password)' : clip(text, 500);
  const issue = Object.keys(CODES).find((kind) => CODES[kind].includes(code)) ?? 'fault';
  if (issue !== 'fault') return { issue: issue === 'guidance' ? null : issue, code, detail };
  const frames = ((error?.cause ?? error)?.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line) && !line.includes('node:'));
  return { issue, code, detail, where: frames.slice(0, 4).map((line) => line.replace(/^\s+at |file:\/\/\S*\//g, '')).join(' < ') };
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

function lineOf({ at, host, session, dir, tool, name, args, ms, code, detail, where, old }, isNew) {
  return `  ${isNew ? 'NEW ' : ''}${localTime(at)}  ${tool}${name ? ` ${name}` : ''}${args?.length ? ` (${args.join(', ')})` : ''}${ms === undefined ? '' : `, ${ms} ms`}: ${[code, detail].filter(Boolean).join(': ').replaceAll('\n', ' ')}${where
    ? `\n    at ${where}` : ''}\n    ${host ?? 'unknown host'}, session ${session ?? 'unknown'}, in ${dir}${old ? ', still running older code' : ''}`;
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
    ...byIssue(shown).flatMap(([issue, list]) => ['', `${issue}, ${list.length}: ${ISSUES[issue] ?? ''}`, ...list.toReversed().slice(0, SHOWN).map((entry) => lineOf(entry, isNew.has(entry))),
      ...(list.length > SHOWN ? [`  and ${list.length - SHOWN} older`] : [])])].join('\n');
}
