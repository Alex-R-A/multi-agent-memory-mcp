import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ABOUT_ACCEPTED, ABOUT_LIMIT, fail, KINDS, LEVELS, NAME_LIMIT, RULES } from './database.js';
import { COMMIT, TOOLS, VERSION } from './definitions.js';
import {
  byId, bytesOf, close, countVisible, distance, documentFrequency, elsewhereMatches, elsewhereNamed, EXPIRED, goals, isAbove, isCurrent, links, LISTED, LISTED_LIVE, LIVE, locate, locateToChange, markSeen, nearest,
  physicalDirectory, PLACE, placeGoal, REMOVED, renamedFrom, save, scope, search, seenVersion, textOf, tidyName, unread, version, VISIBLE,
} from './items.js';
import { CODE_OF, failure, freshIssues, isStuck, record } from './log.js';
import { fingerprint, holdsCredential, looksSecret } from './secrets.js';
import { age, clip, count, oneLine, size, slug, words, wordsCut } from './text.js';

const START_LIMIT = 9400;
const RULES_LIMIT = 5000;
const ROLE_LIMIT = 2000;
const HOOK_LIMIT = 9900;
const HOOK_HEADING_RESERVE = 160;
const SYNONYMS = { request: 'task', summary: 'about', reason: 'why' };
const UNTIL_RELATIVE = /^(\d+(?:\.\d+)?)([smhdw])$/i;
const UNTIL_UNITS = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
const WHOLE_LIMIT = 3000;
const WHOLE_ITEM_LIMIT = 1000;
const READ_LIMIT = 12000;
const TOPIC_LIMIT = 20000;
const TOPIC_ITEM_LIMIT = 6000;
const LINE_LIMIT = 1000;
const SCAN_LIMIT = 1000000;
const HISTORY_LIMIT = 40;
const FILE_LIMIT = 16 * 1024 * 1024;
// No reply should come near this. If one does, a limit above was forgotten.
const LONG_REPLY = 30000;
const SLOW_MS = 1000;
// Tickets about this server are items of the folder it lies in, so whoever works on it there finds them.
const HOME = physicalDirectory(path.dirname(import.meta.dirname), true);
const VERSION_TAG = ` (Memoria ${VERSION}, ${COMMIT})`;

function editDistance(left, right) {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[right.length];
}

function argumentSuggestion(name, known) {
  if (SYNONYMS[name] && known.includes(SYNONYMS[name])) return SYNONYMS[name];
  let best;
  let score = Infinity;
  for (const candidate of known) {
    if (['directory', 'key'].includes(candidate)) continue;
    const distance = editDistance(name, candidate);
    if (distance < score) { best = candidate; score = distance; }
  }
  return score <= Math.max(1, Math.floor((best?.length ?? 0) / 3)) ? best : undefined;
}

function normalizeArguments(store, tool, args) {
  if (!tool || !Object.hasOwn(TOOLS, tool)) return args;
  const known = Object.keys(TOOLS[tool].input.properties);
  const next = { ...args };
  for (const [alias, real] of Object.entries(SYNONYMS)) {
    if (!known.includes(real) || known.includes(alias)) continue;
    if (!Object.hasOwn(args, alias) || Object.hasOwn(args, real)) continue;
    next[real] = args[alias];
    delete next[alias];
    store.issue('misfit', `used ${alias} for ${real}`);
  }
  return next;
}

function checkArguments(tool, args) {
  const { properties, required } = (TOOLS[tool] ?? fail(`Unknown tool ${tool}`, 'UNKNOWN_TOOL')).input;
  const known = Object.keys(properties);
  const odd = Object.keys(args).filter((name) => !known.includes(name));
  if (odd.length) {
    const suggestion = argumentSuggestion(odd[0], known);
    fail(`${tool} has no argument ${odd.join(', ')}. It takes: ${known.join(', ')}. Nothing was done.${suggestion ? ` Did you mean ${suggestion}?` : ''}`);
  }
  for (const name of required) if (args[name] === undefined) fail(`${tool} needs ${name}. Nothing was done.`);
  const fits = (type, value) => {
    if (type.enum) return type.enum.includes(value);
    if (type.anyOf) return type.anyOf.some((option) => fits(option, value));
    if (Array.isArray(type.type)) return type.type.some((kind) => fits({ ...type, type: kind }, value));
    if (type.type === 'null') return value === null;
    if (type.type === 'array') return Array.isArray(value) && value.every((entry) => fits(type.items, entry));
    if (type.type === 'integer') return Number.isSafeInteger(value) && value >= 1;
    return typeof value === type.type && (typeof value !== 'string' || value.isWellFormed());
  };
  const wanted = (type) => {
    if (type.enum) return `one of ${type.enum.join(', ')}`;
    if (Array.isArray(type.type)) {
      const nullable = type.type.includes('null');
      const base = type.type.find((kind) => kind !== 'null');
      if (base === 'string') return nullable ? 'valid text or null' : 'valid text';
      if (base === 'array') return nullable ? 'a list of strings or null' : 'a list of strings';
    }
    if (type.anyOf) {
      const nonNull = type.anyOf.filter((option) => option.type !== 'null');
      const nullable = nonNull.length !== type.anyOf.length;
      if (nullable && nonNull.length === 1) {
        if (nonNull[0].type === 'string') return 'valid text or null';
        if (nonNull[0].type === 'array') return 'a list of strings or null';
      }
      return 'a name or a list of names';
    }
    return { array: 'a list of strings', integer: 'a whole number from 1', boolean: 'true or false', string: 'valid text', null: 'null' }[type.type];
  };
  for (const [name, value] of Object.entries(args)) {
    if (!fits(properties[name], value)) fail(`${name} must be ${wanted(properties[name])}. Nothing was done.`);
  }
}

// context: { session, thread, hostKnowsChildren, dir }. thread is set only when the host says a child agent is calling.
function identify(store, tool, args, { session, thread = null, hostKnowsChildren = false }) {
  const keys = store.all('SELECT key, level FROM child_keys WHERE session = ?', session);
  const child = (id, level) => ({
    own: `${session}/${id}`, author: `${session}/${id}`, session: level === 'full' ? session : `${session}/${id}`, child: true, level,
  });
  if (args.key !== undefined && args.key !== 'main') {
    const found = keys.find((row) => row.key === args.key) ?? fail(tool === 'children' ? 'Leave key out. The server makes the key for the child.' : 'Unknown key. Leave key out unless you were given one.', 'BAD_KEY');
    if (found.level === 'none') {
      fail('You were asked to work without memory so that your view stays independent. Nothing was read or saved. Put your findings in your reply.', 'NO_MEMORY');
    }
    return child(found.key, found.level);
  }
  // Only a child that must not see the memory makes it matter who is calling. Otherwise a call without a key is the session's.
  if (thread ? keys.length : keys.some((row) => row.level === 'none') && args.key !== 'main' && !hostKnowsChildren) {
    fail(`Child agents work in this session, so a call must say who makes it. If another agent started you, pass the key from your instructions; if they contain none, work without memory.${thread ? '' : ' If it is you who talks with the user, pass key="main" from now on.'}`, 'KEY_NEEDED');
  }
  if (thread) return child(thread, 'shared');
  return { own: session, author: session, session, child: false, level: 'full' };
}

function forRoles(item) {
  if (!item?.for_roles) return [];
  try {
    const roles = JSON.parse(item.for_roles);
    return Array.isArray(roles) ? roles.filter((role) => typeof role === 'string') : [];
  } catch {
    return [];
  }
}

const roleBase = (role) => role.toLowerCase().split('-')[0];
function roleMatches(requested, roles) {
  if (!requested) return false;
  const wanted = requested.toLowerCase();
  return roles.some((role) => {
    const value = role.toLowerCase();
    return value === wanted || value === roleBase(wanted) || roleBase(value) === wanted;
  });
}

const label = (item) => [item.kind, item.owner && 'personal', item.global && 'global', item.state !== 'open' && item.state,
  forRoles(item).length ? `for ${forRoles(item).join(', ')}` : null]
  .filter(Boolean).join(', ');
const brief = (item) => `${item.name} [${label(item)}]: ${clip(item.about, 113)}`;

function line(item, dir) {
  const where = item.dir === dir || item.global ? '' : `, in ${path.relative(dir, item.dir) || item.dir}`;
  return `${item.name}  [${label(item)}]  ${age(item.updated_at)}, ${size(item.size)}, v${item.version}${where}\n    ${item.about}`;
}

const partial = (hit, wanted) => (hit.matched.length < wanted.length
  ? `\n    has ${hit.matched.length} of your ${wanted.length} words: ${hit.matched.join(', ')}` : '');

function matchingLine(store, item, hit, query) {
  if (item.kind === 'secret') return '\n    encrypted; read it by name';
  if (item.size > SCAN_LIMIT) return `\n    long; see its lines: read name="${item.name}" match="${query}"`;
  const text = textOf(store, version(store, item));
  if (text === null) return '';
  const scored = text.split('\n').map((content, number) => {
    const lower = content.toLowerCase();
    return { content, number, score: hit.matched.reduce((sum, word) => sum + (lower.includes(word) ? hit.weights[word] : 0), 0) };
  }).filter((entry) => entry.score && !item.about.startsWith(entry.content.replace(/^[#>*\-\s]+/, '').slice(0, 60)));
  if (!scored.length) return '';
  scored.sort((a, b) => b.score - a.score || a.number - b.number);
  const others = scored.filter((entry) => entry.score >= scored[0].score * 0.99).length - 1;
  return `\n    line ${scored[0].number + 1}: ${clip(scored[0].content.trim(), 220)}${others
    ? `\n    ${others} more matching lines: read name="${item.name}" match="${query}"` : ''}`;
}

// Shared non-secret items with every query word, or this exact name, in folders this place cannot see.
// The reply and the log name folders and counts only, never an item name.
function elsewhereReply(store, place, query, { kind = null, exact = false, here = 0 } = {}) {
  const rows = exact ? elsewhereNamed(store, place, tidyName(query)) : elsewhereMatches(store, place, query, { kind });
  const shownRows = rows.filter(({ n }) => n > here);
  if (!shownRows.length) return null;
  const folders = shownRows.map(({ dir, n }) => `${dir} has ${n}`).join(', ');
  const top = shownRows[0].n;
  store.issue('found-elsewhere', `here ${here}, elsewhere ${top}: ${folders}`, { expected: here, actual: top });
  return `${count(here, 'item')} here ${here === 1 ? 'has' : 'have'} all your words; ${folders}. Pass directory=${shownRows[0].dir} to search there.`;
}

function topics(store, place) {
  return store.all(`SELECT CASE WHEN instr(i.name, '/') THEN substr(i.name, 1, instr(i.name, '/')) ELSE '(no topic)' END AS topic,
    count(*) AS n, max(i.updated_at) AS newest FROM items i WHERE ${LISTED_LIVE}
    GROUP BY topic COLLATE NOCASE ORDER BY newest DESC`, place.bind);
}

function notice(store) {
  const tickets = store.get(`SELECT count(*) AS n FROM items WHERE dir = ? AND name >= 'ticket/' AND name < 'ticket0'
    AND state NOT IN ('done', 'removed')`, HOME).n;
  const issues = freshIssues(store.file);
  if (!tickets && !issues) return null;
  return `ABOUT THIS MEMORY SERVER, tell the user: ${[tickets && `${count(tickets, 'open ticket')}, see find with query="ticket/" (to close one, mark it done and say why)`,
    issues && `${issues}, see: node ${path.join(HOME, 'src', 'cli.js')} log`].filter(Boolean).join('; ')}`;
}

// Items stay at the old path when a project folder is moved, and nobody looks there.
function lookForMoved(store, dir) {
  const old = store.all("SELECT dir, count(*) AS n FROM items WHERE state != 'removed' GROUP BY dir")
    .find((row) => path.basename(row.dir) === path.basename(dir) && row.dir !== dir && !existsSync(row.dir));
  if (old) store.issue('moved-folder', `${count(old.n, 'item')} at ${old.dir}`);
}

const linesLength = (lines) => lines.reduce((sum, entry) => sum + entry.length + 1, 0);

function visibleRoleNames(store, place) {
  return store.all(`SELECT DISTINCT i.name FROM items i WHERE i.name >= 'role/' AND i.name < 'role0' AND ${LISTED_LIVE}
    ORDER BY i.name`, place.bind).map((row) => row.name);
}

function roleNoteLines(store, item, dir, preface = null) {
  const lines = preface ? [preface] : [];
  lines.push(`ROLE ${line(item, dir)}`);
  const raw = textOf(store, version(store, item));
  if (raw === null) return lines;
  const text = raw.trim();
  if (text && text !== item.about) {
    const shown = text.length > ROLE_LIMIT ? text.slice(0, ROLE_LIMIT).toWellFormed() : text;
    lines.push(`    ${shown.replaceAll('\n', '\n    ')}`);
  }
  if (text.length > ROLE_LIMIT) lines.push(`    (+${size(text.length - ROLE_LIMIT)}, read name="${item.name}")`);
  return lines;
}

function roleSinceLines(store, place, who, item) {
  const at = store.get('SELECT rowid AS at FROM versions WHERE item = ? AND version = ?', item.id, item.version).at;
  const rows = store.all(`SELECT i.*, max(v.rowid) AS lastsave FROM versions v JOIN items i ON i.id = v.item
    WHERE v.rowid > :after AND v.author != :me AND i.state != 'removed' AND ${LIVE} AND ${PLACE}
    GROUP BY i.id ORDER BY lastsave DESC`, { ...place.bind, after: at, me: who.author });
  const newest = rows.slice(0, 3);
  return [
    `Saved since your role note (${age(item.updated_at)}): ${count(rows.length, 'item')}${newest.length ? `; newest ${newest.length}:` : ''}`,
    ...newest.map((row) => `  ${row.name}: ${row.about}`),
  ];
}

function start(store, args, { place, who, dir, opened, maxLength = START_LIMIT }) {
  const requestedRole = args.role?.trim();
  const totals = store.get(`SELECT count(*) AS items, count(*) FILTER (WHERE i.kind = 'decision') AS decisions,
    count(i.owner) AS personal, count(*) FILTER (WHERE i.global = 0) AS here FROM items i WHERE ${LISTED_LIVE}`, place.bind);
  if (!existsSync(dir) && !store.get('SELECT count(*) AS n FROM items WHERE dir = ?', dir).n) return `There is no folder ${dir}${VERSION_TAG}`;
  if (!totals.here) lookForMoved(store, dir);
  const rules = store.all(`SELECT i.* FROM items i WHERE i.kind IN ('directive', 'instruction') AND i.state != 'done' AND ${LISTED_LIVE}
    ORDER BY i.kind, i.id`, place.bind);
  const baseOrder = new Map(rules.map((rule, index) => [rule.id, index]));
  rules.sort((a, b) => {
    const am = requestedRole && forRoles(a).length && !roleMatches(requestedRole, forRoles(a)) ? 1 : 0;
    const bm = requestedRole && forRoles(b).length && !roleMatches(requestedRole, forRoles(b)) ? 1 : 0;
    return am - bm || distance(a, place) - distance(b, place) || baseOrder.get(a.id) - baseOrder.get(b.id);
  });
  const nowAll = store.all(`SELECT i.* FROM items i WHERE ${LISTED_LIVE} AND i.until IS NOT NULL AND i.state != 'done'
    ORDER BY i.until ASC, i.id`, place.bind);
  if (args.brief) {
    const countsLine = `Rules: ${rules.length}, items: ${totals.items}, NOW: ${nowAll.length}\nShort form, counts only. Call start without brief for the rules, goals and matching items.`;
    let folder = dir;
    let reply = `Memoria ${VERSION}, ${COMMIT}\nFolder: ${folder}\n${countsLine}`;
    if (reply.length >= 400) {
      const excess = reply.length - 399;
      folder = `${folder.slice(0, Math.max(1, folder.length - excess - 3))}...`;
      reply = `Memoria ${VERSION}, ${COMMIT}\nFolder: ${folder}\n${countsLine}`;
    }
    return reply;
  }
  const open = goals(store, place).filter((goal) => goal.state !== 'done');
  const number = (value, unit) => (value ? count(value, unit) : `no ${unit}s`);
  const out = [`${totals.items
    ? `${count(totals.items, 'item')} in memory for ${dir}: ${number(rules.length, 'rule')}, ${number(open.length, 'open goal')}, ${number(totals.decisions, 'decision')}, ${totals.personal || 'no'} personal`
    : `no memory for ${dir}; pass directory if your project is elsewhere`}${VERSION_TAG}`];
  const closingLine = args.task
    ? 'Not listed here does not mean not saved. find covers this folder, its subfolders, its parents and globals; removed items are excluded.'
    : 'Pass task="what you are working on" to see matching items first. find covers this folder, its subfolders, its parents and globals; removed items are excluded.';

  let roleItem = null;
  let roleLines = [];
  if (requestedRole) {
    const roleName = `role/${requestedRole}`;
    roleItem = nearest(store.all(`SELECT i.* FROM items i WHERE i.name = :name AND ${LISTED_LIVE}`, { ...place.bind, name: roleName }), place) ?? null;
    roleLines = roleItem ? roleNoteLines(store, roleItem, dir)
      : [`ROLE ${roleName} not found.`, `Existing role notes: ${visibleRoleNames(store, place).join(', ') || 'none'}.`, 'To save a role note: write name="role/<label>".'];
  } else {
    roleItem = store.all(`SELECT i.*, max(v.rowid) AS lastsave FROM items i JOIN versions v ON v.item = i.id
      WHERE i.name >= 'role/' AND i.name < 'role0' AND v.author = :me AND ${LISTED_LIVE}
      GROUP BY i.id ORDER BY lastsave DESC LIMIT 1`, { ...place.bind, me: who.author })[0] ?? null;
    if (roleItem) roleLines = roleNoteLines(store, roleItem, dir, `Using ${roleItem.name}, the role note this session saved most recently.`);
  }
  const roleEndLine = !roleItem
    ? (() => {
      const names = visibleRoleNames(store, place);
      return names.length
        ? `Role notes: ${names.join(', ')}. Load one: call start role=<name>.`
        : 'No role notes yet. To save one: write name="role/<label>"; to load one: call start role=<name>.';
    })()
    : null;
  const sinceLines = roleItem ? roleSinceLines(store, place, who, roleItem) : [];

  const allWanted = args.task?.trim() ? words(args.task) : [];
  const selectedWords = allWanted
    .map((word, index) => ({ word, index, count: documentFrequency(store, place, word) }))
    .sort((a, b) => {
      const left = a.count || Infinity;
      const right = b.count || Infinity;
      return left === right ? a.index - b.index : left - right;
    })
    .slice(0, 5).map((entry) => entry.word);
  const matchedLine = selectedWords.length ? `matched on: ${selectedWords.join(' ')}` : null;
  const taskCut = args.task?.trim() ? wordsCut(args.task) : 0;
  const cutLine = taskCut ? `Note: only the first 32 words were searched; ${taskCut} more were not.` : null;
  const matchedNote = [matchedLine, cutLine].filter(Boolean).join('\n') || null;
  const found = selectedWords.length ? search(store, place, selectedWords.join(' ')) : [];
  const matching = new Set(close(found).map((hit) => hit.id));

  const roleReserve = linesLength(roleLines);
  const sinceReserve = linesLength(sinceLines);
  const matchedReserve = matchedNote ? matchedNote.length + 2 : 0;
  const roleEndReserve = roleEndLine ? roleEndLine.length + 2 : 0;
  let left = maxLength - out[0].length;
  let tail = (totals.items > 12 ? 1300 : 150) + closingLine.length + 2 + roleEndReserve + matchedReserve;
  const add = (...lines) => {
    const length = lines.reduce((sum, entry) => sum + entry.length + 1, 0);
    if (length > left) return false;
    left -= length;
    out.push(...lines);
    return true;
  };
  const shown = new Set();
  const news = place.ancestors.includes(HOME) && notice(store);
  if (news) add('', news);

  let listedRules = [];
  if (rules.length) {
    const pointerLine = (count) => `${count} MORE RULES NOT SHOWN: find kind="directive" and find kind="instruction"`;
    const pointerReserve = pointerLine(rules.length).length + 2;
    add('', 'RULES (follow these; (+size) is the extra full text beyond the summary, shown below where room allows)');
    const planned = roleReserve + sinceReserve;
    const capacity = Math.max(0, left - tail - pointerReserve - 1 - planned);
    let room = Math.min(RULES_LIMIT, capacity);
    let lineRoom = capacity;
    let listed = 0;
    listedRules = [];
    for (const rule of rules) {
      const text = textOf(store, version(store, rule));
      const extra = text === null ? rule.size : Math.max(0, text.length - rule.about.length);
      const where = rule.global ? ', global' : isAbove(rule, place) ? '' : `, only for work in ${path.relative(dir, rule.dir)}`;
      const entry = `- ${rule.name} [${rule.kind}${rule.state === 'doubtful' ? ', doubtful' : ''}${forRoles(rule).length ? `, for ${forRoles(rule).join(', ')}` : ''}${where}, saved ${age(rule.updated_at)}${rule.author === who.author ? ' by you' : ''}]: ${rule.about}${extra > 0 ? ` (+${size(extra)})` : ''}`;
      if (entry.length > room || entry.length + 1 > lineRoom) continue;
      if (!add(entry)) continue;
      room -= entry.length;
      lineRoom -= entry.length + 1;
      listed++;
      listedRules.push(rule);
      shown.add(rule.id);
    }
    if (listed < rules.length) {
      store.issue('rules-cut', `${rules.length - listed} of ${rules.length} not shown`, { expected: rules.length, actual: listed });
      const line = pointerLine(rules.length - listed);
      if (!add(line)) out.push(line);
    }
  }

  if (roleLines.length) {
    if (!add(...roleLines)) out.push(...roleLines);
  }
  if (roleItem) {
    opened.push(roleItem);
    shown.add(roleItem.id);
  }
  if (sinceLines.length) {
    if (!add(...sinceLines)) out.push(...sinceLines);
  }

  // A short match is shown whole, which saves the agent the call to open it.
  let whole = WHOLE_LIMIT;
  const inFull = (item) => {
    if (item.kind === 'secret' || item.size > Math.min(whole, WHOLE_ITEM_LIMIT)) return null;
    const text = textOf(store, version(store, item))?.trim();
    if (!text) return null;
    whole -= item.size;
    opened.push(item);
    return text === item.about ? '' : `\n    Full text:\n    ${text.replaceAll('\n', '\n    ')}`;
  };

  // `keep` is the room a section must leave for the ones after it, so that long goals cannot push out the matches.
  const section = (title, items, total, more, entry, keep = 0, note = null) => {
    const entries = [];
    let room = left - tail - 200 - keep - (note ? note.length + 1 : 0);
    for (const item of items) {
      const before = [opened.length, whole];
      const text = entry(item, entries.length);
      if (text.length + 1 > room) {
        // What was not shown was not read.
        [opened.length, whole] = before;
        break;
      }
      room -= text.length + 1;
      entries.push(text);
      shown.add(item.id);
    }
    if (!entries.length) return;
    add('', typeof title === 'function' ? title(entries.length) : title, ...(note ? [note] : []), ...entries);
    if (entries.length < total && more) add(`${total - entries.length} more: ${more}`);
  };
  const entry = (item) => line(item, dir) + (matching.has(item.id) ? inFull(item) ?? '' : '');
  const entryNow = (item) => `- ${item.name} [${label(item)}] until ${item.until}: ${clip(item.about, 160)}`;
  section('NOW', nowAll.slice(0, 5), nowAll.length, null, entryNow, 800);
  section('GOALS, in order', open.slice(0, 5), open.length, 'find with kind="goal"', (goal, k) => `${k + 1}. ${entry(goal)}`, 2000);
  const mine = store.all(`SELECT i.* FROM items i WHERE i.owner IS NOT NULL AND ${LISTED_LIVE} ORDER BY i.updated_at DESC, i.id LIMIT 4`, place.bind)
    .filter((item) => !shown.has(item.id));
  section('YOUR PERSONAL ITEMS', mine, totals.personal, 'find searches them too', entry, 1500);
  if (args.task?.trim()) {
    const listedRuleIds = new Set(listedRules.map((rule) => rule.id));
    const ruleHits = found.filter((hit) => listedRuleIds.has(hit.id)).slice(0, 2);
    const hits = [
      ...ruleHits,
      ...close(found.filter((hit) => !shown.has(hit.id))),
    ];
    if (hits.length) {
      section((listed) => `MATCHES for your task, best ${listed} of ${hits.length}${hits.length > listed ? '; find shows the rest' : ''}`,
        hits.slice(0, 8), 0, null, (hit) => {
          const item = byId(store, hit.id);
          const evidence = matchingLine(store, item, hit, args.task) || `\n    ${clip(item.about, 220)}`;
          return line(item, dir) + (inFull(item) ?? partial(hit, selectedWords)) + evidence;
        }, 0, matchedNote);
    } else {
      const message = `MATCHES for your task: ${allWanted.length ? 'nothing close' : 'not searched, it has only common words'}`;
      if (matchedNote) add('', matchedNote, message);
      else add('', message);
    }
  }
  const newestAll = store.all(`SELECT i.* FROM items i WHERE i.state != 'done' AND ${LISTED_LIVE} ORDER BY i.updated_at DESC, i.id`, place.bind)
    .filter((item) => !shown.has(item.id));
  const newest = newestAll.slice(0, args.task ? 4 : 8);
  section('NEWEST OTHER ITEMS', newest, newestAll.length, 'find with query="/"', (item) => line(item, dir));
  if (listedRules?.length) {
    const fullHeading = 'RULE TEXT (nearest folder first, then newest)';
    let fullRoom = Math.max(0, left - tail - fullHeading.length - 2);
    const blocks = [];
    const nearestRules = [...listedRules].sort((a, b) => distance(a, place) - distance(b, place)
      || b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
    for (const rule of nearestRules) {
      const text = textOf(store, version(store, rule));
      if (text === null || !text.trim() || text.trim() === rule.about) continue;
      const block = `- ${rule.name} (full text)\n    ${text.trim().replaceAll('\n', '\n    ')}`;
      if (block.length + 1 > fullRoom) continue;
      blocks.push({ rule, block });
      fullRoom -= block.length + 1;
    }
    if (blocks.length && add('', fullHeading)) {
      for (const { rule, block } of blocks) {
        if (!add(block)) break;
        opened.push(rule);
      }
    }
  }
  if (totals.items > 12) {
    const all = topics(store, place);
    const names = [];
    for (const { topic, n } of all) {
      if (names.length === 25 || names.join(', ').length + topic.length > 1000) break;
      names.push(`${topic} ${n}`);
    }
    const topicsLine = `TOPICS (${all.length}, newest first): ${names.join(', ')}${all.length > names.length ? `, ${all.length - names.length} more: find with query="/"` : ''}`;
    if (!add('', topicsLine)) out.push('', topicsLine);
  }
  if (!add('', closingLine)) out.push('', closingLine);
  if (roleEndLine && !add('', roleEndLine)) out.push('', roleEndLine);
  return out.join('\n');
}

function removedEarlier(store, place, query) {
  const wanted = words(query);
  if (!wanted.length) return [];
  return store.all(`SELECT i.* FROM items i WHERE ${REMOVED} ORDER BY i.updated_at DESC`, place.bind)
    .filter((item) => isAbove(item, place))
    .filter((item) => { const text = `${item.name} ${item.about} ${item.tags}`.toLowerCase(); return wanted.filter((word) => text.includes(word)).length * 2 >= wanted.length; })
    .slice(0, 3).map((item) => `Removed earlier: ${item.name}, because: ${version(store, item).why ?? 'not given'}`);
}

const isTopic = (value) => typeof value === 'string' && /^[^\s/][^\s]*\/$/.test(value);

function inTopic(store, place, topic, kind = null, { live = true } = {}) {
  return store.all(`SELECT i.* FROM items i WHERE i.name >= :low AND i.name < :high AND (:kind IS NULL OR i.kind = :kind) AND ${live ? LISTED_LIVE : LISTED}
    ORDER BY i.updated_at DESC, i.id`, { ...place.bind, low: topic, high: `${topic.slice(0, -1)}0`, kind });
}

function pageOf(total, limit, page) {
  const pages = Math.max(1, Math.ceil(total / limit));
  if (page > pages) fail(`There ${pages === 1 ? 'is only 1 page' : `are only ${pages} pages`}`);
  return { from: (page - 1) * limit, note: pages > 1 ? `, page ${page} of ${pages}${page < pages ? `; next: page=${page + 1}` : ''}` : '' };
}

function find(store, args, { place, dir }) {
  const { page = 1 } = args;
  const kind = args.kind || null;
  if (kind && !KINDS.includes(kind)) fail(`kind is one of ${KINDS.join(', ')}. To search tags, use query.`);
  let query = args.query?.trim();
  if (query?.endsWith('*')) query = query.replace(/\*+$/, '').trim();
  if (!existsSync(dir) && !store.get('SELECT count(*) AS n FROM items WHERE dir = ?', dir).n) return `There is no folder ${dir}`;
  const expiredLine = (names) => {
    const unique = [...new Set(names)];
    return unique.length ? `${count(unique.length, 'expired item')} ${unique.length === 1 ? 'matches' : 'match'}: ${unique.join(', ')}` : '';
  };
  const withExpired = (text, names) => {
    const line = expiredLine(names);
    return line ? `${text}\n${line}` : text;
  };
  if (query === '/') {
    const expired = store.all(`SELECT DISTINCT i.name FROM items i WHERE ${PLACE} AND i.state != 'removed' AND ${EXPIRED}
      ORDER BY i.updated_at DESC, i.id`, place.bind).map((row) => row.name);
    return withExpired(topics(store, place).map(({ topic, n }) => `${topic} ${n}`).join(', ') || 'Nothing saved yet.', expired);
  }
  if (query === 'ticket/') {
    const base = `SELECT i.* FROM items i WHERE i.name >= 'ticket/' AND i.name < 'ticket0' AND i.dir = :home
      AND (i.owner IS NULL OR i.owner IN (:own, :session))`;
    const bind = { home: HOME, own: place.bind.own, session: place.bind.session };
    const tickets = store.all(`${base} AND ${LIVE} ORDER BY i.updated_at DESC, i.id`, bind);
    const expired = store.all(`${base} AND ${EXPIRED} ORDER BY i.updated_at DESC, i.id`, bind).map((item) => item.name);
    if (!tickets.length) return withExpired('0 items', expired);
    const limit = Math.min(args.limit ?? 40, 100);
    const { from, note } = pageOf(tickets.length, limit, page);
    const shown = tickets.slice(from, from + limit);
    return withExpired([`${count(tickets.length, 'item')}${note}`, ...shown.map((item) => `${item.name}  (${outcome(store, item)})\n    ${item.about}`)].join('\n'), expired);
  }
  const gone = query && !isTopic(query) ? removedEarlier(store, place, query) : [];
  const nothing = () => {
    if (!gone.length && !countVisible(store, place)) return 'Nothing is saved for this project yet.';
    return [`Nothing found among ${count(countVisible(store, place, kind), kind ?? 'item')}. Try other words; any one matching word is enough.`, ...gone].join('\n');
  };

  if (!query || isTopic(query)) {
    const items = query ? inTopic(store, place, query, kind)
      : kind === 'goal' ? goals(store, place)
        : kind ? store.all(`SELECT i.* FROM items i WHERE i.kind = :kind AND ${LISTED_LIVE} ORDER BY i.updated_at DESC, i.id DESC`, { ...place.bind, kind })
          : store.all(`SELECT i.* FROM items i WHERE ${LISTED_LIVE} ORDER BY i.updated_at DESC, i.id DESC`, place.bind);
    const expired = (query ? store.all(`SELECT i.name FROM items i WHERE i.name >= :low AND i.name < :high AND (:kind IS NULL OR i.kind = :kind)
        AND ${PLACE} AND i.state != 'removed' AND ${EXPIRED} ORDER BY i.updated_at DESC, i.id`, { ...place.bind, low: query, high: `${query.slice(0, -1)}0`, kind })
      : kind ? store.all(`SELECT i.name FROM items i WHERE i.kind = :kind AND ${PLACE} AND i.state != 'removed' AND ${EXPIRED}
          ORDER BY i.updated_at DESC, i.id DESC`, { ...place.bind, kind })
        : store.all(`SELECT i.name FROM items i WHERE ${PLACE} AND i.state != 'removed' AND ${EXPIRED} ORDER BY i.updated_at DESC, i.id DESC`, place.bind))
      .map((row) => row.name);
    if (!items.length) return withExpired(nothing(), expired);
    const limit = Math.min(args.limit ?? 40, 100);
    const { from, note } = pageOf(items.length, limit, page);
    const shown = items.slice(from, from + limit);
    return withExpired([`${count(items.length, 'item')}${note}`, ...shown.map((item) => (shown.length > 12 && !RULES.includes(item.kind) ? brief(item) : line(item, dir)))].join('\n'), expired);
  }

  const wanted = words(query);
  const raw = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const version = raw.length > 1 && /^\d+(?:\.\d+)+$/.test(query);
  const phrase = version || (!wanted.length && raw.length > 0 && raw.every((word) => word.length === 1));
  if (!wanted.length && !phrase) fail(`"${clip(query, 60)}" has only words that are too common to search. Add a distinctive one, or list the topics with query="/".`);
  const hits = phrase ? search(store, place, query, { kind, phrase: true }) : search(store, place, query, { kind });
  const every = wanted.length ? hits.filter((hit) => hit.matched.length === wanted.length).length : 0;
  const elsewhere = wanted.length && every < 3 ? elsewhereReply(store, place, query, { kind, here: every }) : null;
  const expired = (phrase ? search(store, place, query, { kind, phrase: true, expired: true }) : search(store, place, query, { kind, expired: true }))
    .map((hit) => hit.name);
  const cut = wordsCut(query);
  const cutNote = cut ? `\nNote: only the first 32 words were searched; ${cut} more were not.` : '';
  if (!hits.length) {
    if (elsewhere) return withExpired([elsewhere, ...gone].join('\n') + cutNote, expired);
    return withExpired(nothing() + cutNote, expired);
  }
  const good = phrase || wanted.length <= 1 ? hits : close(hits);
  const limit = Math.min(args.limit ?? 10, 100);
  const { from, note } = pageOf(good.length, limit, page);
  const shown = good.length ? good.slice(from, from + limit) : hits.slice(0, 3);
  const weak = hits.length - good.length;
  const out = [good.length ? `${count(good.length, 'close match', 'close matches')}${weak ? ` and ${weak} weak` : ''}${note}`
    : `No close match, only ${count(hits.length, 'weak one')}. Nearest 3:`];
  if (page === 1) {
    if (phrase) out.push(`Searching for "${query}" as a phrase.`);
    else if (wanted.length === 1) out.push(`These are all the items containing "${wanted[0]}" ${wanted[0].length > 3 ? 'or a longer form of it' : 'as a word of its own'}. Other spellings need another search.`);
    else if (every) {
      const inFields = hits.filter((hit) => hit.matched.length === wanted.length && hit.inFields.length === wanted.length);
      const named = inFields.length ? `: ${inFields.slice(0, 3).map((hit) => hit.name).join(', ')}${inFields.length > 3 ? ` and ${inFields.length - 3} more` : ''}` : '';
      out.push(`${count(every, 'item')} ${every === 1 ? 'has' : 'have'} all ${wanted.length} words; in ${inFields.length} of them all ${wanted.length} are in the name, summary and tags taken together${named}.`);
    }
    else if (!elsewhere) out.push(`No item has all your words. Items with each word or a longer form: ${wanted.map((word) => `${word} ${hits.filter((hit) => hit.matched.includes(word)).length}`).join(', ')}.`);
    if (elsewhere) out.push(elsewhere);
  }
  const terms = phrase ? [] : wanted;
  for (const hit of shown) {
    const item = byId(store, hit.id);
    if (limit > 20) out.push(RULES.includes(item.kind) ? line(item, dir) : brief(item));
    else out.push(line(item, dir) + (terms.length ? partial(hit, terms) : '') + ((!terms.length || hit.matched.length * 2 >= terms.length) ? matchingLine(store, item, hit, query) : ''));
  }
  return withExpired([...out, ...gone].join('\n') + cutNote, expired);
}

function readSeveral(store, args, context) {
  const { place, dir } = context;
  if (args.lines || args.match || args.version || args.save_to || args.history) fail('lines, match, history, version and save_to need a single name');
  const named = Array.isArray(args.name);
  const asked = new Set((named ? args.name : []).filter((name) => !isTopic(name)).map((name) => locate(store, place, name, { removed: true }).id));
  const items = [...new Map((named ? args.name : [args.name]).flatMap((name) => (isTopic(name) ? inTopic(store, place, name, null, { live: false })
    : [locate(store, place, name, { removed: true })])).map((item) => [item.id, item])).values()];
  if (!items.length) fail(named ? 'name is empty' : `No topic ${args.name}`, named ? 'INVALID_ARGUMENT' : 'NOT_FOUND');
  let left = TOPIC_LIMIT;
  const out = [];
  const rest = [];
  for (const item of items) {
    const locked = item.kind === 'secret' && !asked.has(item.id);
    const text = locked ? '(secret; open it by its own name)'
      : item.size > Math.min(left, TOPIC_ITEM_LIMIT) ? null : textOf(store, version(store, item)) ?? '(not text; use save_to to get the file)';
    if (text === null) {
      rest.push(item);
      continue;
    }
    left -= text.length;
    if (!locked) context.opened.push(item);
    const validity = validityLine(item);
    out.push(`${validity ? `${validity}\n` : ''}${line(item, dir)}\n---\n${text.trim()}\n`);
  }
  if (rest.length) {
    out.push(`NOT SHOWN, ${rest.length} too long for this reply; open them by name:\n${rest.slice(0, 60).map((item) => `${item.name} (${size(item.size)}): ${clip(item.about, 103)}`).join('\n')}${rest.length > 60 ? `\nand ${rest.length - 60} more: find with query="${args.name}"` : ''}`);
  }
  return out.join('\n');
}

function history(store, args, item, who) {
  const all = store.all('SELECT version, state, about, owner, why, at FROM versions WHERE item = ? ORDER BY version DESC', item.id)
    .filter((row) => !row.owner || [who.own, who.session].includes(row.owner));
  const from = args.lines === undefined ? 1 : Number(/^\d+/.exec(args.lines)?.[0] ?? fail('lines looks like 40-80')) || 1;
  const shown = all.slice(from - 1, from - 1 + HISTORY_LIMIT);
  const more = all.length - (from - 1) - shown.length;
  return [`${item.name} history, newest first`,
    ...shown.map((row) => `v${row.version}  ${age(row.at)}  ${row.state}  ${row.about}${row.why ? `\n    why: ${row.why}` : ''}`),
    ...(more > 0 ? [`${more} older: read with history=true and lines="${from + HISTORY_LIMIT}-"`] : [])].join('\n');
}

function saveTo(store, row, item, target, dir) {
  if (row.format === 'sealed') fail('A secret is not written to a file. Read it instead.', 'NOT_ALLOWED');
  const file = path.resolve(dir, target);
  const parent = physicalDirectory(path.dirname(file), false);
  if (parent !== dir && !parent.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)) fail(`save_to must be inside ${dir}`);
  mkdirSync(parent, { recursive: true });
  try {
    writeFileSync(path.join(parent, path.basename(file)), bytesOf(store, row), { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') fail(`${file} already exists. Choose another name.`, 'FILE_EXISTS');
    throw error;
  }
  return `Wrote ${item.name}${row.version === item.version ? '' : ` v${row.version}`} to ${file}`;
}

function originNote(store, item) {
  if (!item.source) return '';
  const { path: file, hash } = JSON.parse(item.source);
  let state = 'is gone; this copy is what remains';
  try {
    state = createHash('sha256').update(readFileSync(file)).digest('hex') === hash ? 'is unchanged' : 'has CHANGED since this copy';
  } catch (error) {
    if (error.code !== 'ENOENT') {
      state = 'cannot be read';
      store.issue('unreadable', `${file}: ${error.code}`);
    }
  }
  return `\nCopied from ${file}; the original ${state}.`;
}

function matchLines(lines, match) {
  const wanted = words(match);
  if (!wanted.length) fail('match needs at least one distinctive word');
  const scored = lines.map((content, number) => {
    const lower = content.toLowerCase();
    return { content, number, found: wanted.filter((word) => lower.includes(word)) };
  });
  const best = scored.reduce((most, entry) => Math.max(most, entry.found.length), 0);
  if (!best) return `No line matches "${match}" (${lines.length} lines in all).`;
  const matches = scored.filter((entry) => entry.found.length === best);
  const shown = [];
  let used = 0;
  for (const { content, number, found } of matches) {
    const at = Math.max(0, content.toLowerCase().indexOf(found[0]) - 200);
    const text = content.length > LINE_LIMIT
      ? `...${content.slice(at, at + LINE_LIMIT).toWellFormed()}... (this line has ${content.length} characters; read with lines="${number + 1}+${at + 1}")` : content;
    if (used + text.length > READ_LIMIT) break;
    used += text.length;
    shown.push(`${number + 1}: ${text}`);
  }
  const missed = matches.length - shown.length;
  return `${shown.length} of ${lines.length} lines${missed ? `; ${missed} more matched but did not fit` : ''}${best < wanted.length ? `; no line has all of your words, these have ${best} of ${wanted.length}` : ''}\n${shown.join('\n')}`;
}

// lines is "40", "40-80", "40-", or "40+12001" to continue inside one very long line.
function pickLines(lines, wanted) {
  const [, first, offset, dash, last] = /^\s*(\d+)(?:\+(\d+))?\s*(?:(-)\s*(\d+)?)?\s*$/.exec(wanted ?? '1-') ?? fail('lines looks like 40-80');
  const begin = Math.max(1, Number(first));
  if (begin > lines.length) fail(`There are only ${lines.length} lines`);
  const end = Math.min(lines.length, dash ? Number(last ?? lines.length) : begin);
  const out = [];
  let room = READ_LIMIT;
  let skip = Math.max(0, Number(offset ?? 1) - 1);
  for (let number = begin; number <= end; number++) {
    const text = lines[number - 1].slice(skip);
    if (text.length > room) {
      if (out.length) return { text: out.join('\n'), next: `${number}-` };
      let part = text.slice(0, READ_LIMIT);
      // Do not end a continuation between the two halves of a surrogate pair.
      const last = part.charCodeAt(part.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) part = part.slice(0, -1);
      return { text: part.toWellFormed(), next: `${number}+${skip + part.length + 1}-` };
    }
    out.push(text);
    room -= text.length + 1;
    skip = 0;
  }
  return { text: out.join('\n'), next: null };
}

function quoteBlock(row) {
  if (row?.quote === null || row?.quote === undefined) return [];
  if (row.quote === '') return ["Agent's wording:", '    No user quote was given.'];
  return ["User's words:", ...row.quote.split('\n').map((line) => `    ${line}`)];
}

function validityLine(item) {
  if (!item?.until) return null;
  const untilMs = Date.parse(item.until);
  if (!Number.isFinite(untilMs)) return null;
  const elapsed = Date.now() - untilMs;
  if (elapsed <= 0) return `Valid until ${item.until}.`;
  const hours = elapsed / 3600000;
  const rounded = Math.max(1, Math.round(hours));
  const ago = rounded < 48 ? `${rounded}h ago` : `${Math.round(hours / 24)}d ago`;
  return `EXPIRED: this was valid until ${item.until}, ${ago}; treat it as history.`;
}

function read(store, args, context) {
  const { place, who, dir } = context;
  if (Array.isArray(args.name) || isTopic(args.name)) return readSeveral(store, args, context);
  let item;
  try {
    item = locate(store, place, args.name, { removed: true });
  } catch (error) {
    if (error?.code === 'NOT_FOUND') {
      const line = elsewhereReply(store, place, args.name, { exact: true });
      if (line) return line;
    }
    throw error;
  }
  const validity = validityLine(item);
  const validityPrefix = validity ? `${validity}\n` : '';
  if (args.history) return `${validityPrefix}${history(store, args, item, who)}`;
  const row = version(store, item, args.version);
  if (row.owner && ![who.own, who.session].includes(row.owner)) fail(`v${row.version} was personal to another session`, 'NOT_YOURS');
  const old = row.version !== item.version;
  if (args.save_to !== undefined) return saveTo(store, row, item, args.save_to, dir);
  const text = textOf(store, row);
  // A few matching lines are not enough to replace the whole text.
  if (!old && args.match === undefined) context.opened.push(item);
  const head = old
    ? `${item.name}  v${row.version} of ${item.version}, NOT CURRENT, saved ${age(row.at)}. Read without version for the current text.\n    ${row.about}`
    : line(item, dir);
  const quoted = quoteBlock(row);
  const quotedText = quoted.length ? `\n${quoted.join('\n')}` : '';
  if (text === null) return `${validityPrefix}${head}${quotedText}${originNote(store, item)}\n---\n(not text; use save_to to get the file)`;
  const lines = text.split('\n');
  if (args.match !== undefined) return `${validityPrefix}${head}${quotedText}\n--- ${matchLines(lines, args.match)}`;
  const tags = JSON.parse(item.tags);
  const part = pickLines(lines, args.lines);
  const out = [];
  if (validity) out.push(validity);
  out.push(head);
  if (!old && item.version > 1) out.push(`    changed ${item.version - 1}x, last because: ${row.why ?? 'not given'}`);
  if (!old && tags.length) out.push(`    tags: ${tags.join(', ')}`);
  if (!old && item.source) out.push(originNote(store, item).trim());
  if (quoted.length) out.push(...quoted);
  out.push('---', part.text);
  if (part.next) out.push(`--- continues: read with lines="${part.next}" (${lines.length} lines in all)`);
  if (!old && args.lines === undefined && item.kind !== 'secret' && !item.source) {
    const { to, from } = links(store, place, item, text);
    for (const [title, others] of [['Mentions', to], ['Mentioned by', from]]) {
      if (others.length) out.push('', `${title}:`, ...others.slice(0, 10).map((other) => `  ${brief(other)}`), ...(others.length > 10 ? [`  and ${others.length - 10} more`] : []));
    }
  } else if (!old && args.lines === undefined && item.kind === 'secret') {
    const { from } = links(store, place, item, '');
    if (from.length) out.push('', 'Mentioned by:', ...from.slice(0, 10).map((other) => `  ${brief(other)}`));
  }
  return out.join('\n');
}

function situation(store, who, item) {
  const saved = `saved ${age(item.updated_at)}`;
  if (isCurrent(store, who, item)) return `v${item.version}, ${saved}`;
  const { why } = version(store, item);
  const by = item.author === who.author ? 'by you' : 'by another agent';
  return seenVersion(store, who.author, item)
    ? `changed since you read it: now v${item.version}, ${saved} ${by}${why ? `, because: ${why}` : ''}`
    : `at v${item.version}, ${saved} ${by}, and you have not opened it`;
}

function needReason(args, item) {
  if (!args.why?.trim()) fail(`why is required when changing something that exists. In a few words, why does ${item.name} change? It is kept in the item's history.`);
}

function guardRules(who, kind, changing) {
  if (who.child && RULES.includes(kind)) {
    fail(changing ? 'A child agent cannot change rules.' : 'A child agent cannot save rules. Put it in your reply and let the main agent decide.', 'NOT_ALLOWED');
  }
}

const guardOwner = (who, item) => {
  if (item.owner && item.owner !== who.own) fail('Only the session that owns a personal item can change it', 'NOT_YOURS');
};

function validName(given) {
  const name = tidyName(given);
  if (!name) fail('name is required (topic/short-name)');
  if (name.toLowerCase().startsWith('ticket/')) fail('Names starting with ticket/ are reserved for server tickets filed with feedback. To report a problem with this memory, use the feedback tool.');
  if (name.length > NAME_LIMIT) fail(`name is ${name.length} characters; keep it to ${NAME_LIMIT}`);
  if (/^\/|\/$|\/\/|["\p{Cc}]/u.test(name)) fail('A name looks like topic/short-name');
  return name;
}

function validAbout(given) {
  const about = oneLine(given);
  if (!about) fail('about is required: one line saying what this holds, so another agent can decide whether to open it');
  if (about.length > ABOUT_ACCEPTED) fail(`about is ${about.length} characters; keep it to ${ABOUT_LIMIT}`);
  return about;
}

function parseUntil(value) {
  if (value === null) return null;
  if (typeof value !== 'string') fail('until must be an ISO date/time or a relative time like 1d or 3h. Nothing was done.');
  const input = value.trim();
  if (!input) return null;
  const relative = UNTIL_RELATIVE.exec(input);
  if (relative) return new Date(Date.now() + Number(relative[1]) * UNTIL_UNITS[relative[2].toLowerCase()]).toISOString();
  const parsed = Date.parse(input);
  if (!Number.isFinite(parsed)) fail(`until must be an ISO date/time or a relative time like 1d or 3h; got "${clip(input, 80)}". Nothing was done.`);
  return new Date(parsed).toISOString();
}

function validQuote(value, kind) {
  if (value === undefined) return undefined;
  if (kind === 'secret') fail('A secret cannot carry a quote. Nothing was done.', 'NOT_ALLOWED');
  if (value === null) return '';
  const text = String(value);
  return text.trim() ? text : '';
}

function validFor(value, kind) {
  if (!RULES.includes(kind)) fail('for is only for rules (directive or instruction). Nothing was done.');
  if (value === null) return null;
  const seen = new Set();
  const roles = value.map((role) => role.trim()).filter(Boolean).filter((role) => {
    const key = role.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return roles.length ? JSON.stringify(roles) : null;
}

function validTags(store, tags) {
  const all = [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
  const kept = all.slice(0, 50).map((tag) => clip(tag, 100));
  const dropped = all.length - kept.length;
  const clipped = all.slice(0, 50).filter((tag) => tag.length > 100).length;
  let notice = '';
  if (kept.join() !== all.join()) {
    store.issue('cut', `${count(all.length, 'tag')}, the longest with ${Math.max(...all.map((tag) => tag.length))} characters`);
    const parts = [dropped && `${dropped} dropped`, clipped && `${clipped} clipped to 100 characters`].filter(Boolean);
    notice = `\nTags: ${parts.join(', ')} (${kept.length} kept).`;
  }
  return { json: JSON.stringify(kept), notice };
}

function loadFile(store, args, dir) {
  if (args.content !== undefined) fail('Give content or file, not both');
  const file = path.resolve(dir, args.file);
  if (!existsSync(file) || !statSync(file).isFile()) fail(`No file at ${file}. Relative paths start at ${dir}.`, 'NO_SUCH_FILE');
  // Opening and closing these files here drops SQLite's locks on them. Another process could then delete the log that this
  // one still writes to, and what is saved afterwards would reach nobody.
  const own = store.db.location();
  if ([own, `${own}-wal`, `${own}-shm`].includes(realpathSync.native(file))) fail('That file is this memory itself. To copy it, use: memory-cli backup FILE', 'NOT_ALLOWED');
  if (args.kind !== 'secret' && (looksSecret(realpathSync.native(file)) || looksSecret(file))) {
    fail('That looks like a file holding passwords or keys. Not saved: every session could read it. Save what is needed with kind="secret".', 'LOOKS_SECRET');
  }
  if (statSync(file).size > FILE_LIMIT) fail('Files are limited to 16 MB', 'TOO_LARGE');
  const bytes = readFileSync(file);
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { bytes, hash, source: JSON.stringify({ path: file, hash }) };
}

const repeated = (store, item, call) => item && version(store, item).call === call;
const alreadyDone = (item) => `Already saved: ${item.name} v${item.version} in ${item.dir}. This call repeats the one that saved it, so nothing changed.`;

function ruleWarnings(store, saved, rootDir) {
  if (!RULES.includes(saved.kind)) return '';
  const warnings = [];
  const text = textOf(store, version(store, saved));
  const length = text === null ? saved.size : text.length;
  if (length > 800) warnings.push(`Warning: rule text is ${length} characters; it will never be shown whole in start.`);
  if (saved.about.toLowerCase() === saved.name.split('/').at(-1).toLowerCase().replaceAll('-', ' ')
    || (words(saved.about).length <= 4 && !/[.!?]$/.test(saved.about))) {
    warnings.push('Warning: summary is only a title; say what the rule requires so agents can decide whether to open it.');
  }
  if (!saved.global && rootDir && saved.dir !== rootDir && saved.dir.startsWith(rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep)) {
    warnings.push(`Warning: applies only under ${path.relative(rootDir, saved.dir)}; pass directory=${rootDir} for the whole project.`);
  }
  return warnings.length ? `\n${warnings.join('\n')}` : '';
}

function write(store, args, { place, who, dir, call, file, rootDir }) {
  const name = validName(args.name);
  if (args.personal && args.global) fail('personal and global cannot both be true');
  guardRules(who, args.kind, false);
  const taken = store.all(`SELECT i.* FROM items i WHERE i.name = :name AND ${VISIBLE}`, { ...place.bind, name })
    .filter((item) => isAbove(item, place) && (args.personal ? item.owner === who.own : !item.owner));
  const prior = nearest(taken, place);
  if (repeated(store, prior, call)) return alreadyDone(prior);
  if (prior) {
    guardRules(who, prior.kind, true);
    const current = isCurrent(store, who, prior);
    if (!current || !args.why?.trim()) {
      fail(`${prior.name} exists${prior.dir === dir ? '' : `${prior.global ? ' as a global item' : ` in ${prior.dir}`}`}, ${situation(store, who, prior)}. It says: ${prior.about}\nTo change part of it use edit. To replace all of it${current ? '' : ', read it, then'} write with about, content and why.`, 'ALREADY_EXISTS');
    }
  }
  const about = validAbout(args.about);
  const kind = args.kind ?? prior?.kind ?? (file ? 'file' : 'note');
  if (args.before !== undefined && kind !== 'goal') fail('before is only for goals. Nothing was saved.');
  let forJson;
  if (args.for !== undefined) {
    if (!RULES.includes(kind)) fail('for is only for rules (directive or instruction). Nothing was saved.');
    forJson = validFor(args.for, kind);
  } else forJson = RULES.includes(kind) ? prior?.for_roles ?? null : null;
  const untilValue = args.until !== undefined ? parseUntil(args.until) : prior?.until ?? null;
  const quoteOption = args.quote !== undefined ? validQuote(args.quote, kind) : kind === 'secret' ? null : undefined;
  // Without content only the summary of an existing item changes. Taking the summary for the text would throw the text away.
  const given = file || args.content?.trim();
  const keep = Boolean(prior && !given && textOf(store, version(store, prior)) !== prior.about);
  if (!given && (kind === 'secret' || prior?.kind === 'secret') && !(keep && kind === prior.kind)) fail('content is required: the password, token or key itself, and what is needed to use it');
  if (prior?.kind === 'secret' && kind !== 'secret') {
    fail(`${prior.name} is a secret. As a ${kind} its text would be readable for everyone and in every search. Nothing was saved. Leave kind out to keep it encrypted, or save what is not secret under another name.`, 'NOT_ALLOWED');
  }
  const tagInfo = args.tags ? validTags(store, args.tags) : null;
  const body = file ? file.bytes : keep ? undefined : args.content?.trim() ? args.content : about;
  const saved = file ? `, ${size(file.bytes.length)} copied from the file` : '';
  // A secret keeps no fingerprint of its file, because a short password could be guessed from it.
  const common = { about, kind, source: kind === 'secret' ? null : keep ? prior.source : file?.source ?? null, until: untilValue, for_roles: forJson };
  const position = () => (kind === 'goal' ? placeGoal(store, prior ? scope(prior.dir, who) : place, args, prior?.id) : null);
  const quoteArgs = quoteOption !== undefined ? { quote: quoteOption } : {};
  if (prior) {
    const next = save(store, {
      ...prior, ...common, tags: tagInfo ? tagInfo.json : prior.tags,
      state: prior.state === 'doubtful' ? 'open' : prior.state,
      global: args.global === undefined ? prior.global : Number(args.global),
      position: kind === 'goal' && prior.kind === 'goal' && args.before === undefined ? prior.position : position(),
    }, body, { why: args.why.trim(), author: who.author, call, ...quoteArgs });
    return `Saved ${next.name} v${next.version}${next.owner ? ' (personal)' : next.global ? ' (global)' : ''} in ${next.dir}${saved}${reach(prior, next)}${prior.state === 'doubtful' ? '. It was marked doubtful; it is open again' : prior.state === 'done' ? '. It is still marked done; if there is work left, mark it open' : ''}${keep ? '. Only the summary was changed; to replace the text, pass content' : ''}${ruleWarnings(store, next, rootDir)}${tagInfo?.notice ?? ''}`;
  }
  if (!args.global && !args.directory && [homedir(), path.parse(dir).root].includes(dir)) store.issue('wide-folder');
  const former = renamedFrom(store, place, name);
  const topic = name.includes('/') ? `${name.split('/')[0].toLowerCase()}/` : null;
  const related = topic ? search(store, place, `${name.replace(/[/_-]/g, ' ')} ${about}`)
    .filter((hit) => hit.dir === dir && hit.strength >= 0.3 && hit.name.toLowerCase().startsWith(topic)).slice(0, 3) : [];
  const created = save(store, { dir, name, ...common, tags: tagInfo ? tagInfo.json : '[]', owner: args.personal ? who.own : null, global: args.global ? 1 : 0,
    position: position() }, body, { why: args.why?.trim() || null, author: who.author, call, ...quoteArgs });
  return `Saved ${name} v1 (${args.personal ? 'personal' : args.global ? 'shared, global' : 'shared'}) in ${created.dir}${saved}${former && former.state !== 'removed' && isAbove(former, place) ? `\n${former.name} had this name before. If both say the same, remove one.` : ''}${related.length
    ? `\nAlso under ${topic} If this makes one of them wrong, edit or mark it:\n${related.map((hit) => `  ${hit.name}: ${byId(store, hit.id).about}`).join('\n')}` : ''}${ruleWarnings(store, created, rootDir)}${tagInfo?.notice ?? ''}`;
}

// The summary with the same correction, if it holds the old words once, or everywhere with `all`, and not as part of a longer word.
function corrected(about, old, added, all) {
  const words = new RegExp(`(?<![\\p{L}\\p{N}])${old.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu');
  const times = about.match(words)?.length ?? 0;
  const next = about.replace(words, () => added);
  const fits = next.trim() && !next.includes('\n') && next.length <= ABOUT_ACCEPTED;
  return fits && (times === 1 || (all && times)) ? next : undefined;
}

const changedSince = (store, { who, since }, item) => item.author !== who.author && (seenVersion(store, who.author, item) !== undefined ||
  (since !== null && store.get('SELECT rowid AS place FROM versions WHERE item = ? AND version = ?', item.id, item.version).place > since));

// Who can see an item is easily changed by mistake, for example by a client that fills in every flag.
const reach = (before, after) => (before.owner && !after.owner ? '. Every agent in this project can see it now'
  : before.global && !after.global ? `. It is no longer global: only agents in ${after.dir} see it` : !before.global && after.global ? '. Every project sees it now' : '');

// What is saved does not show in the news, because its last change is now one's own.
function meanwhile(store, { who, since }, item, state) {
  if (state === 'working' && item.state === 'working') {
    // Who took it, which is not always who changed it last.
    const taken = store.get(`SELECT author, at FROM versions WHERE item = :item AND version >
      ifnull((SELECT max(version) FROM versions WHERE item = :item AND state != 'working'), 0) ORDER BY version LIMIT 1`, { item: item.id });
    if (taken.author !== who.author) {
      store.issue('collision', `session ${taken.author} had taken it on ${taken.at}`);
      return `\nAnother agent had already marked it working, ${age(taken.at)}. Do not both do the same work: ask the user, or take something else.`;
    }
  }
  const last = store.get('SELECT rowid AS place, why FROM versions WHERE item = ? AND version = ?', item.id, item.version);
  if (item.author === who.author || since === null || last.place <= since) return '';
  store.issue('collision', `session ${item.author} had just changed it`);
  return `\nAnother agent changed it after your last call${last.why ? `, because: ${clip(last.why, 200)}` : ''}. Its summary was: "${item.about}"`;
}

const whereOf = (item, dir) => (item.owner ? ' (your personal item)' : item.global ? ' (global)' : item.dir === dir ? '' : ` in ${path.relative(dir, item.dir)}`);

function clashes(store, { id, dir, name, owner }) {
  const other = store.get(`SELECT name FROM items WHERE dir = ? AND name = ? AND state != 'removed' AND ifnull(owner, '') = ? AND id != ?`,
    dir, name, owner ?? '', id);
  if (other) fail(`${other.name} is taken by another item`, 'ALREADY_EXISTS');
}

function edit(store, args, context) {
  const { place, who, call, dir } = context;
  const item = locateToChange(store, place, args.name, call);
  if (repeated(store, item, call)) return alreadyDone(item);
  guardOwner(who, item);
  guardRules(who, item.kind, true);
  let { old, about } = args;
  const { rename } = args;
  let added = args.new;
  if (added === undefined && about === undefined && args.tags === undefined && rename === undefined && args.personal === undefined && args.global === undefined
    && args.until === undefined && args.quote === undefined && args.for === undefined) {
    fail('Nothing to change. Give new (with old to replace text, without it to add to the end), or about, tags, rename, until, quote, for.');
  }
  if (old !== undefined && (!old || added === undefined)) fail('old needs the exact text to replace, and new the text to put there');
  // A correction belongs in the summary too, or agents that read only the summary go on with the old fact. Not for a secret:
  // its summary is not encrypted, and the new text may be the password.
  if (old && !item.source) {
    const inText = textOf(store, version(store, item)).includes(old);
    if (inText) about ??= item.kind === 'secret' ? undefined : corrected(item.about, old, added, args.all);
    else if (about === undefined && item.about.includes(old)) {
      about = corrected(item.about, old, added, args.all);
      if (about === undefined) fail(`The text of ${item.name} does not contain old. Its summary does, but not clearly once: "${item.about}". Pass the whole new about instead.`, 'NO_MATCH');
      old = added = undefined;
    }
  }
  if (args.personal && !item.owner) fail('A shared item cannot become personal, because others may have read it.');
  if (args.global && args.personal) fail('personal and global cannot both be true');
  // Some clients fill in every flag. Together these two mean nothing, and sharing cannot be undone.
  if (args.personal === false && args.global === false && item.owner) {
    fail('personal=false shows the item to every agent in this project for good. Nothing was done. Leave personal and global out to keep it yours, or leave only global out to share it.');
  }
  // An exact match proves knowledge of the text, not of the summary or the tags.
  const blind = args.tags || (about !== undefined && old === undefined) || (args.about !== undefined && changedSince(store, context, item));
  if (blind && !isCurrent(store, who, item)) {
    fail(`${item.name} is ${situation(store, who, item)}. Read it, then repeat this.`, 'READ_FIRST');
  }
  if (old !== undefined || about !== undefined || added === undefined) needReason(args, item);
  let body;
  if (added !== undefined) {
    if (item.source) fail('This is a copied file. Save a new copy with write and file.');
    const text = textOf(store, version(store, item));
    if (old === undefined) body = `${text}${text.endsWith('\n') ? '' : '\n'}${added}`;
    else {
      const parts = text.split(old);
      if (parts.length === 1) fail(`old text not found in ${item.name}${isCurrent(store, who, item) ? '; it must match exactly' : `, which is ${situation(store, who, item)}`}. Read it, then repeat.`, 'NO_MATCH');
      if (parts.length > 2 && !args.all) fail(`old text appears ${parts.length - 1} times. Include more of the surrounding text, or pass all=true.`, 'MANY_MATCHES');
      body = parts.join(added);
    }
    if (!body.trim()) fail('That would leave the item empty. To take it away, mark it removed.');
  }
  let forJson = item.for_roles;
  if (args.for !== undefined) {
    if (!RULES.includes(item.kind)) fail('for is only for rules (directive or instruction). Nothing was done.');
    forJson = validFor(args.for, item.kind);
  }
  const untilValue = args.until !== undefined ? parseUntil(args.until) : item.until;
  const quoteOption = args.quote !== undefined ? validQuote(args.quote, item.kind) : undefined;
  const tagInfo = args.tags ? validTags(store, args.tags) : null;
  const name = rename === undefined ? item.name : validName(rename);
  const owner = args.personal === false || args.global ? null : item.owner;
  clashes(store, { ...item, name, owner });
  if (name.toLowerCase() !== item.name.toLowerCase()) {
    store.run('INSERT OR IGNORE INTO aliases (name, item) VALUES (?, ?)', item.name, item.id);
    store.run('DELETE FROM aliases WHERE name = ? AND item = ?', name, item.id);
  }
  const next = save(store, { ...item, name, owner, about: about === undefined ? item.about : validAbout(about),
    tags: tagInfo ? tagInfo.json : item.tags, global: args.global === undefined ? item.global : Number(args.global),
    until: untilValue, for_roles: forJson },
  body, { why: args.why?.trim() || null, author: who.author, call, ...(quoteOption !== undefined ? { quote: quoteOption } : {}) });
  const summary = args.about !== undefined || (about === undefined && added === undefined) ? ''
    : about === undefined ? `\nIts summary still says: "${item.about}". If that is no longer right, edit about.` : `\nIts summary now says: "${next.about}"`;
  return `Saved ${next.name} v${next.version}${next.owner ? ' (your personal item)' : next.global ? ' (global)' : ''} in ${next.dir}${reach(item, next)}${summary}${meanwhile(store, context, item)}${tagInfo?.notice ?? ''}`;
}

function mark(store, args, context) {
  const { place, who, call, dir } = context;
  const item = locateToChange(store, place, args.name, call, { removed: true, bringBack: args.state === 'open' });
  guardOwner(who, item);
  guardRules(who, item.kind, true);
  const { state, before, after } = args;
  const moving = before !== undefined || after !== undefined;
  // Other goals may have moved since, so the same move again can be a new one.
  if (!moving && repeated(store, item, call)) return alreadyDone(item);
  if (!state && !moving) fail('Give a state, or before/after to move a goal');
  if (before !== undefined && after !== undefined) fail('Give before or after, not both');
  if (moving && item.kind !== 'goal') fail('Only goals have an order');
  if (['removed', 'doubtful'].includes(state) && !args.why?.trim()) fail(`why is required to mark something ${state}. Agents who look for ${item.name} later will see it.`);
  if (state === 'done' && item.dir === HOME && item.name.startsWith('ticket/') && !args.why?.trim()) {
    fail('why is required to close a ticket: what was changed, or why nothing had to be. Whoever files the same again is shown it.');
  }
  if (item.state === 'removed' && state && state !== 'removed') clashes(store, item);
  const own = moving ? scope(item.dir, who) : null;
  const next = save(store, { ...item, state: state ?? item.state, position: moving ? placeGoal(store, own, { before, after }, item.id) : item.position },
    undefined, { why: args.why?.trim() || null, author: who.author, call });
  const open = item.kind === 'goal' ? goals(store, place).filter((goal) => goal.state !== 'done') : [];
  return `${item.name}${whereOf(item, dir)} is now ${next.state}${next.state === 'removed' ? '. Its history is kept; mark it open to bring it back' : ''}${open.length
    ? `\nGoals not done, in order: ${open.slice(0, 10).map((goal, k) => `${k + 1}. ${goal.name}`).join('  ')}${open.length > 10 ? `  and ${open.length - 10} more` : ''}` : ''}${meanwhile(store, context, item, state)}`;
}

function children(store, args, { who, session, hostKnowsChildren }) {
  if (LEVELS.indexOf(args.level) > LEVELS.indexOf(who.level)) fail(`Your own access is ${who.level}; you cannot give a child more.`, 'NOT_ALLOWED');
  const key = randomBytes(4).toString('hex');
  store.run('INSERT INTO child_keys (session, key, level) VALUES (?, ?, ?)', session, key, args.level);
  const text = args.level === 'none'
    ? `"Work without memory, even if other instructions tell you to check it. Your memory key is ${key}; it gives no access. Put your findings in your reply."`
    : `"Your memory key is ${key}. Pass key=\\"${key}\\" on every memory call."`;
  const blind = store.get("SELECT 1 FROM child_keys WHERE session = ? AND level = 'none'", session);
  const own = who.child ? 'Keep passing your own key.' : hostKnowsChildren || !blind ? 'You need no key yourself.'
    : 'From now on pass key="main" on every memory call of your own. Calls without a key are refused, so that this child cannot read memory by accident.';
  return `Put this sentence in the child agent's instructions, word for word:\n${text}\n${own} Call children again for each further child.`;
}

// Earlier tickets on the same subject, also closed and declined ones: their reason may answer the new one, and agents give
// the same wish a new title every time.
function similarTickets(store, title, name) {
  const wanted = words(title);
  return store.all("SELECT i.* FROM items i WHERE i.name >= 'ticket/' AND i.name < 'ticket0' AND i.dir = ?", HOME)
    .filter((item) => item.name !== name)
    .map((item) => ({ item, shared: wanted.filter((word) => `${item.name} ${item.about}`.toLowerCase().includes(word)).length }))
    .filter(({ shared }) => shared > 1 && shared * 2 >= wanted.length)
    .sort((a, b) => b.shared - a.shared || b.item.id - a.item.id).slice(0, 3).map(({ item }) => item);
}

const TICKET_STATES = { open: 'open', working: 'being worked on', done: 'done', doubtful: 'in doubt', removed: 'declined' };
// The reason a ticket was closed or declined is on the version that changed its state, not on a later edit.
function outcome(store, item) {
  let why;
  if (item.state === 'done' || item.state === 'removed') {
    const before = store.get('SELECT max(version) AS v FROM versions WHERE item = ? AND version <= ? AND state != ?',
      item.id, item.version, item.state).v ?? 0;
    why = store.get('SELECT why FROM versions WHERE item = ? AND version > ? AND version <= ? ORDER BY version LIMIT 1',
      item.id, before, item.version)?.why;
  } else why = version(store, item).why;
  return `${TICKET_STATES[item.state]}${why && item.state !== 'open' ? `, because: ${clip(why, 300)}` : ''}`;
}

// Works without a key, because a refused key may be what the ticket is about. It shows nothing but other tickets.
function feedback(store, args, { session, thread, host }, dir) {
  const title = validAbout(args.title);
  const details = args.details.trim();
  if (!details) fail('details is required: what you did, what came back and what you expected');
  if (holdsCredential(`${title}\n${details}`)) fail('That seems to hold a password or key, and tickets are not encrypted. Nothing was filed. Leave it out.', 'LOOKS_SECRET');
  const author = thread ?? session;
  const call = fingerprint(JSON.stringify(['feedback', author, args.kind, title, details]));
  const name = `ticket/${slug(title) || 'untitled'}`;
  const similar = similarTickets(store, title, name);
  const text = `${details}\n\n${similar.length ? `Perhaps the same as ${similar.map((item) => item.name).join(', ')}\n` : ''}Filed from ${dir} by session ${session}${host ? `, ${host}` : ''}, with memory ${VERSION}, code of ${CODE_OF}. Issues logged for it: memory-cli log --session ${session}`;
  const prior = store.get("SELECT * FROM items WHERE dir = ? AND name = ? AND owner IS NULL ORDER BY state = 'removed', id DESC LIMIT 1", HOME, name);
  if (repeated(store, prior, call)) return `Already filed as ${prior.name}.`;
  const closed = prior && ['done', 'removed'].includes(prior.state);
  const before = prior && outcome(store, prior);
  if (prior) {
    save(store, { ...prior, state: closed ? 'open' : prior.state }, `${textOf(store, version(store, prior))}\n\n---\n${title}\n${text}`, { why: 'reported again', author, call });
  } else {
    save(store, { dir: HOME, name, kind: 'note', about: `${args.kind === 'bug' ? 'Bug' : 'Feature request'}: ${title}`, tags: JSON.stringify([args.kind]) }, text, { author, call });
  }
  return `${prior ? `Added to the ticket ${name}, which existed already (${before})${closed ? ' and is open again' : ''}` : `Filed as ${name}`}. No answer will come here, so go on with your work.${similar.length
    ? `\nEarlier tickets that may be about the same:\n${similar.map((item) => `  ${item.name} (${outcome(store, item)}): ${item.about}`).join('\n')}` : ''}`;
}

// Agents at work at the same time do not think of looking what the others did meanwhile, so each reply says it. A
// session that was resumed has a new server; its last look is then the newest version it saw. Versions are numbered in the
// order they were saved.
const newestVersion = (store) => store.get('SELECT max(rowid) AS newest FROM versions').newest ?? 0;
// Per folder, because a look at one project says nothing about another.
const look = (who, dir) => `${who.author}\n${dir}`;
const lookedAt = (store, who, dir) => store.looks.get(look(who, dir)) ?? store.get(`SELECT max(v.rowid) AS newest FROM seen s
  JOIN versions v ON v.item = s.item AND v.version = s.version JOIN items i ON i.id = s.item WHERE s.who = ? AND i.dir = ?`, who.author, dir).newest;

function newsRows(store, { who, place, since }, reply = '') {
  if (since === null || since === newestVersion(store)) return [];
  // It starts from the new versions, which are few. A removal is news too, but not of an item that came and went meanwhile.
  return store.all(`SELECT i.* FROM versions v JOIN items i ON i.id = v.item
    WHERE v.rowid > :since AND v.author != :me AND i.author != :me AND ${PLACE}
      AND (i.state != 'removed' OR (SELECT e.rowid FROM versions e WHERE e.item = i.id AND e.version = 1) <= :since)
    GROUP BY i.id ORDER BY max(v.rowid) DESC`, { ...place.bind, since, me: who.author })
    .filter((item) => !reply.includes(item.about));
}

function newsLine(store, item) {
  return `  ${brief(item)}${item.state === 'removed' ? `, because: ${clip(version(store, item).why ?? 'not given', 200)}` : ''}`;
}

function newsBound(store, rows) {
  if (!rows.length) return 0;
  const longest = rows.map((item) => newsLine(store, item).length).sort((a, b) => b - a).slice(0, 3);
  const lines = longest.reduce((sum, n) => sum + n, 0) + Math.max(0, longest.length - 1);
  const rest = rows.length - Math.min(3, rows.length);
  const footer = rest > 0 ? `\n  and ${rest} more`.length : 0;
  return '\n\nSaved by other agents since your last call:\n'.length + lines + footer;
}

function renderNews(store, rows, reply, maxLength = Infinity) {
  if (!rows.length) return reply;
  const header = '\n\nSaved by other agents since your last call:\n';
  const lines = [];
  for (const item of rows.slice(0, 3)) {
    const line = newsLine(store, item);
    const remaining = rows.length - (lines.length + 1);
    const footer = remaining > 0 ? `\n  and ${remaining} more` : '';
    if (reply.length + header.length + [...lines, line].join('\n').length + footer.length > maxLength) break;
    lines.push(line);
  }
  if (!lines.length) return reply;
  const rest = rows.length - lines.length;
  return `${reply}${header}${lines.join('\n')}${rest > 0 ? `\n  and ${rest} more` : ''}`;
}

function news(store, { who, place, since }, reply, maxLength = Infinity) {
  return renderNews(store, newsRows(store, { who, place, since }, reply), reply, maxLength);
}
const READERS = { start, find, read };
const WRITERS = { write, edit, mark, children };

const canonical = (value) => JSON.stringify(Object.keys(value).sort().map((name) => [name, value[name]]));

function perform(store, tool, args, caller, trace) {
  args = normalizeArguments(store, tool, args);
  checkArguments(tool, args);
  const saving = tool in WRITERS;
  const dir = physicalDirectory(args.directory ? path.resolve(caller.dir, args.directory) : caller.dir, tool === 'write');
  trace.dir = dir;
  if (tool === 'feedback') return store.write(() => feedback(store, args, caller, dir));
  const prepare = () => {
    const who = identify(store, tool, args, caller);
    const since = lookedAt(store, who, dir);
    if (since === null && tool !== 'start' && !who.child && !args.directory && caller.host !== 'cli') store.issue('no-start');
    return { who, dir, place: scope(dir, who), session: caller.session, hostKnowsChildren: caller.hostKnowsChildren, opened: [], since, rootDir: caller.dir };
  };
  if (!saving) {
    const [reply, context, fresh, newest] = store.read(() => {
      const ready = prepare();
      let text;
      if (tool === 'start') {
        if (args.brief) {
          text = READERS.start(store, args, ready);
        } else {
          const candidateRows = newsRows(store, ready);
          const newsLength = newsBound(store, candidateRows);
          ready.maxLength = Math.min(START_LIMIT, Math.max(0, HOOK_LIMIT - HOOK_HEADING_RESERVE - newsLength));
          const own = READERS[tool](store, args, ready);
          text = renderNews(store, newsRows(store, ready, own), own, Infinity);
        }
      } else {
        text = news(store, ready, READERS[tool](store, args, ready));
      }
      return [text, ready, unread(store, ready.who, ready.opened), newestVersion(store)];
    });
    // Reading takes no write lock unless there is a new version to remember. If that cannot be saved the reply still
    // stands; the agent is only asked to read again before it replaces the item.
    if (fresh.length) {
      try { store.write(() => markSeen(store, context.who.author, fresh)); } catch (error) { store.issue('fault', `what was read could not be noted: ${error.message}`); }
    }
    store.looks.set(look(context.who, dir), newest);
    return reply;
  }
  const file = tool === 'write' && args.file !== undefined ? loadFile(store, args, dir) : null;
  const [reply, who, newest] = store.write(() => {
    const context = prepare();
    const call = fingerprint(JSON.stringify([tool, dir, context.who.author, canonical(args), file?.hash]));
    const text = news(store, context, WRITERS[tool](store, args, { ...context, call, file }));
    return [text, context.who, newestVersion(store)];
  });
  // Only after the transaction is saved, so a refused call does not swallow the notice.
  store.looks.set(look(who, dir), newest);
  return reply;
}

const SAVE_TOOLS = new Set(['write', 'edit']);
const REFUSAL_CODES = new Set(['READ_FIRST', 'ALREADY_EXISTS', 'NO_MATCH']);
const UNSAVED_CALLS = 5;
const nameKey = (name) => tidyName(String(name)).toLowerCase();

function savedNameOf(tool, reply) {
  if (!SAVE_TOOLS.has(tool) || !reply.startsWith('Saved ')) return null;
  return /^Saved (\S+) v/.exec(reply)?.[1] ?? null;
}

// A refused save gets five more calls of its session to save the same name; at the sixth call or on exit it is logged.
function settleUnsaved(store, session, refusal) {
  let pending = store.unsaved.get(session);
  if (!pending && !refusal) return;
  if (!pending) {
    pending = new Map();
    store.unsaved.set(session, pending);
  }
  if (refusal) pending.set(refusal.key, { left: UNSAVED_CALLS, entry: refusal.entry });
  for (const [key, waiting] of pending) {
    if (refusal && key === refusal.key) continue;
    waiting.left -= 1;
    if (waiting.left <= 0) {
      pending.delete(key);
      record(store.file, waiting.entry);
    }
  }
  if (!pending.size) store.unsaved.delete(session);
}

function flushUnsaved(store) {
  for (const pending of store.unsaved.values()) {
    for (const waiting of pending.values()) record(store.file, waiting.entry);
  }
  store.unsaved.clear();
}

// Runs a tool and logs the issues it met. A call without any leaves no trace.
export function runTool(store, tool, args, caller) {
  const began = performance.now();
  store.issues = [];
  store.flushUnsaved = () => flushUnsaved(store);
  // The name of a secret that was refused can be the password itself.
  const name = args.name === undefined || args.kind === 'secret' ? undefined : clip([args.name].flat().join(', '), 200);
  const { session, host } = caller;
  const trace = {};
  const dir = () => {
    if (trace.dir) return trace.dir;
    const given = args.directory ? path.resolve(caller.dir, args.directory) : caller.dir;
    try { return physicalDirectory(given, false); } catch { return given; }
  };
  try {
    if (caller.unnamed) store.issue('no-session');
    const reply = perform(store, tool, args, caller, trace);
    store.refusals.delete(session);
    const saved = savedNameOf(tool, reply);
    if (saved) {
      const pending = store.unsaved.get(session);
      if (pending) {
        pending.delete(nameKey(saved));
        if (tool === 'edit' && typeof args.name === 'string') pending.delete(nameKey(args.name));
        if (!pending.size) store.unsaved.delete(session);
      }
    }
    settleUnsaved(store, session, null);
    if (reply.length > LONG_REPLY) store.issue('long', `${reply.length} characters`, { expected: LONG_REPLY, actual: reply.length });
    return reply;
  } catch (error) {
    const found = failure(error);
    if (found.issue) store.issues.push(found);
    if (found.issue !== 'fault' && isStuck(store.refusals, { session, tool, name, code: found.code })) store.issues.push({ ...found, issue: 'stuck' });
    let refusal = null;
    if (SAVE_TOOLS.has(tool) && REFUSAL_CODES.has(found.code)) {
      const target = tool === 'edit' && found.code === 'ALREADY_EXISTS' && typeof args.rename === 'string' ? args.rename : args.name;
      if (typeof target === 'string') {
        refusal = {
          key: nameKey(target),
          entry: {
            issue: 'not-saved', code: found.code, detail: `not saved within ${UNSAVED_CALLS} calls: ${found.detail}`,
            tool, name, dir: dir(), host, session, thread: caller.thread ?? undefined, args: Object.keys(args).slice(0, 20),
            ...(found.where ? { where: found.where } : {}),
          },
        };
      }
    }
    settleUnsaved(store, session, refusal);
    throw error;
  } finally {
    const ms = Math.round(performance.now() - began);
    if (ms >= SLOW_MS) store.issue('slow', undefined, { expected: SLOW_MS, actual: ms });
    for (const issue of store.issues) {
      record(store.file, { ...issue, host, session, thread: caller.thread ?? undefined, dir: dir(), tool, name, args: Object.keys(args).slice(0, 20), ms });
    }
  }
}
