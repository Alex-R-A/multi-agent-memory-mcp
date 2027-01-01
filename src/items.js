import { isUtf8 } from 'node:buffer';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fail } from './database.js';
import { exposes, refuseExposed, seal, unseal } from './secrets.js';
import { oneLine, words } from './text.js';

const SEEN_DAYS = 60;
const today = () => Math.floor(Date.now() / 86400000);

// Follows links, so one folder has one memory whatever path was used to reach it.
export function physicalDirectory(given, mustExist) {
  let current = given;
  const missing = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      if (!statSync(real).isDirectory()) fail(`${given} is not a folder`, 'DIRECTORY_ERROR');
      return path.join(real, ...missing);
    } catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(current) === current) throw error;
      if (mustExist) fail(`There is no folder ${given}. Nothing was saved.`, 'DIRECTORY_ERROR');
      missing.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
}

// What a caller may see from a directory: its own folder, the folders above it, the folders inside it, and global items.
const NEARBY = '(i.dir IN (SELECT value FROM json_each(:up)) OR (i.dir > :from AND i.dir < :to) OR i.global = 1)';
export const PLACE = `${NEARBY}
  AND (i.owner IS NULL OR i.owner IN (:own, :session))`;
export const VISIBLE = `i.state != 'removed' AND ${PLACE}`;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
export const LIVE = `(i.until IS NULL OR i.until > ${NOW})`;
export const EXPIRED = `(i.until IS NOT NULL AND i.until <= ${NOW})`;

// The same rule for lists. It starts from the folder indexes, so other projects' items are never touched.
const listed = (state) => `i.id IN (
    SELECT id FROM items WHERE state ${state} AND dir IN (SELECT value FROM json_each(:up))
    UNION ALL SELECT id FROM items WHERE state ${state} AND dir > :from AND dir < :to
    UNION ALL SELECT id FROM items WHERE state ${state} AND global = 1
  ) AND (i.owner IS NULL OR i.owner IN (:own, :session))`;
export const LISTED = listed("!= 'removed'");
export const LISTED_LIVE = `${LISTED} AND ${LIVE}`;
export const REMOVED = listed("= 'removed'");

export function scope(dir, who) {
  const up = [dir];
  while (path.dirname(up.at(-1)) !== up.at(-1)) up.push(path.dirname(up.at(-1)));
  const inside = dir.endsWith(path.sep) ? dir : dir + path.sep;
  // The character after the separator closes the range of paths that start with it.
  const end = inside.slice(0, -1) + String.fromCharCode(path.sep.charCodeAt(0) + 1);
  return { dir, ancestors: up, bind: { up: JSON.stringify(up), from: inside, to: end, own: who.own, session: who.session } };
}

export function distance(item, place) {
  const above = place.ancestors.indexOf(item.dir);
  if (above >= 0) return above;
  return item.global ? 500 : 900;
}

export const isAbove = (item, place) => distance(item, place) <= 500;

// The one rule for which item a name means when several have it.
export function nearest(rows, place) {
  return rows.sort((a, b) => (a.state === 'removed') - (b.state === 'removed') ||
    distance(a, place) - distance(b, place) || Boolean(b.owner) - Boolean(a.owner) || b.id - a.id)[0];
}

export const tidyName = (name) => name.trim().replace(/\s+/g, '-');

export const renamedFrom = (store, place, name) => nearest(store.all(`SELECT i.* FROM aliases a JOIN items i ON i.id = a.item
  WHERE a.name = :name AND ${PLACE}`, { ...place.bind, name }), place);

// The item that has the name now, then one that had it before. A removed item gives way to one that is still there.
export function find(store, place, name) {
  const named = nearest(store.all(`SELECT i.* FROM items i WHERE i.name = :name AND ${PLACE}`, { ...place.bind, name }), place);
  if (named && named.state !== 'removed') return named;
  const renamed = renamedFrom(store, place, name);
  return named && (!renamed || renamed.state === 'removed') ? named : renamed;
}

// For a person at a terminal, who may see that other sessions have a personal item of this name.
export const personalOwners = (store, place, name) => store.all(`SELECT DISTINCT i.owner FROM items i
  WHERE i.name = :name AND i.owner IS NOT NULL AND ${NEARBY}`, { up: place.bind.up, from: place.bind.from, to: place.bind.to, name })
  .map((row) => row.owner);

export const removedNamesakes = (store, place, name) => store.all(`SELECT i.* FROM items i WHERE i.name = :name AND i.state = 'removed' AND ${PLACE}`, { ...place.bind, name })
  .sort((a, b) => distance(a, place) - distance(b, place) || b.id - a.id);

export function locate(store, place, given, { removed = false } = {}) {
  const name = tidyName(given);
  const item = find(store, place, name);
  if (item && (removed || item.state !== 'removed')) return item;
  if (item) fail(`${item.name} was removed, because: ${version(store, item).why ?? 'no reason given'}. read still opens it.`, 'REMOVED');
  const near = search(store, place, name.replace(/[/_-]/g, ' ')).slice(0, 3).map((hit) => hit.name);
  return fail(`No item named "${name}".${near.length ? ` Closest: ${near.join(', ')}` : ''}`, 'NOT_FOUND');
}

// A change must hit the item that is meant. Reading may take the next best one, since the reply shows which it was.
export function locateToChange(store, place, given, call, { removed = false, bringBack = false } = {}) {
  const item = locate(store, place, given, { removed });
  const namesakes = store.all(`SELECT i.* FROM items i WHERE i.name IN (:name, :current) AND ${PLACE}`, { ...place.bind, name: tidyName(given), current: item.name });
  // The same call again belongs to the item it changed, also when that one is removed by now.
  const changed = namesakes.find((other) => version(store, other).call === call);
  if (changed) return changed;
  const gone = nearest(namesakes.filter((other) => other.state === 'removed' && item.state !== 'removed' && distance(other, place) < distance(item, place)), place);
  if (gone && bringBack) return gone;
  if (gone) {
    fail(`${gone.name} was removed ${gone.dir === place.dir ? 'here' : `in ${gone.dir}`}, because: ${version(store, gone).why ?? 'no reason given'}. Another item of that name is ${item.global ? 'global' : `in ${item.dir}`}. Nothing was done. If you mean that one, repeat the call with directory="${item.dir}".`, 'AMBIGUOUS');
  }
  if (isAbove(item, place)) return item;
  const folders = [...new Set(namesakes.filter((other) => !isAbove(other, place) && (other.state === 'removed') === (item.state === 'removed')).map((other) => other.dir))];
  if (folders.length > 1) {
    fail(`${item.name} exists in ${folders.length} folders. Nothing was done. Repeat the call with directory set to the one you mean: ${folders.map((dir) => path.relative(place.dir, dir)).join(', ')}`, 'AMBIGUOUS');
  }
  return item;
}

export function version(store, item, number = item.version) {
  return store.get('SELECT * FROM versions WHERE item = ? AND version = ?', item.id, number) ??
    fail(`${item.name} has versions 1 to ${item.version}`, 'NO_SUCH_VERSION');
}

export function bytesOf(store, row) {
  const { data } = store.get('SELECT data FROM bodies WHERE id = ?', row.body);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

export function textOf(store, row) {
  if (row.format === 'binary') return null;
  return row.format === 'sealed' ? unseal(bytesOf(store, row)) : bytesOf(store, row).toString('utf8');
}

const isText = (bytes) => !bytes.includes(0) && isUtf8(bytes);

// The index stems words, and a word longer than three letters also matches longer words that start with it.
const term = (word) => `"${word}"${word.length > 3 ? '*' : ''}`;

export const countVisible = (store, place, kind = null) =>
  store.get(`SELECT count(*) AS n FROM items i WHERE ${LISTED_LIVE} AND (:kind IS NULL OR i.kind = :kind)`, { ...place.bind, kind }).n;

export function documentFrequency(store, place, word) {
  return store.get(`SELECT count(*) AS n FROM search JOIN items i ON i.id = search.rowid
    WHERE search MATCH :match AND ${VISIBLE} AND ${LIVE}`, { ...place.bind, match: term(word) }).n;
}

// SQLite's bm25 decides the order. `strength` is the share of the query's meaning an item covers, where a rare word
// counts more and a word in the name, summary or tags counts double. It only decides what is close enough to show.
export function search(store, place, query, { kind = null, phrase = false, expired = false } = {}) {
  const wanted = words(query);
  if (!wanted.length && !phrase) return [];
  const matchText = phrase ? `"${String(query).trim().replaceAll('"', '""')}"` : wanted.map(term).join(' OR ');
  const rows = store.all(`SELECT i.id, i.name, i.dir, i.state, i.updated_at, bm25(search, 8, 6, 5, 1) AS rank
    FROM search JOIN items i ON i.id = search.rowid
    WHERE search MATCH :match AND ${VISIBLE} AND ${expired ? EXPIRED : LIVE} AND (:kind IS NULL OR i.kind = :kind)`,
  { ...place.bind, kind, match: matchText });
  if (!rows.length) return [];
  if (phrase) {
    const literal = String(query).trim().toLowerCase();
    const order = (hit) => hit.rank * (hit.state === 'done' ? 0.7 : 1);
    return rows.map((row) => ({ ...row, weight: 1, matched: [literal], weights: { [literal]: 1 }, strength: 1 }))
      .sort((a, b) => order(a) - order(b) || b.updated_at.localeCompare(a.updated_at));
  }
  const total = countVisible(store, place, kind);
  const hits = new Map(rows.map((row) => [row.id, { ...row, weight: 0, matched: [], inFields: [] }]));
  const weights = {};
  let all = 0;
  for (const word of wanted) {
    const known = (match) => store.column('SELECT rowid FROM search WHERE search MATCH ?', match).map((id) => hits.get(id)).filter(Boolean);
    const matches = known(term(word));
    const weight = matches.length ? Math.log(1 + total / matches.length) : 0;
    weights[word] = weight;
    all += weight;
    for (const hit of matches) {
      hit.weight += weight;
      hit.matched.push(word);
    }
    for (const hit of known(`{name about tags} : ${term(word)}`)) {
      hit.weight += weight;
      hit.inFields.push(word);
    }
  }
  const order = (hit) => hit.rank * (hit.state === 'done' ? 0.7 : 1);
  return [...hits.values()]
    .map((hit) => ({ ...hit, strength: hit.weight / (2 * all), weights }))
    .sort((a, b) => order(a) - order(b) || b.updated_at.localeCompare(a.updated_at));
}

export function close(hits) {
  const best = Math.max(0, ...hits.slice(0, 100).map((hit) => hit.strength));
  return hits.filter((hit) => hit.strength >= 0.15 && hit.strength >= best * 0.45);
}

// Shared items outside what this place sees that have every query word, counted by folder. No item names leave here.
export function elsewhereMatches(store, place, query, { kind = null } = {}) {
  const wanted = words(query);
  if (!wanted.length) return [];
  return store.all(`SELECT i.dir, count(*) AS n FROM search JOIN items i ON i.id = search.rowid
    WHERE search MATCH :match AND i.state != 'removed' AND ${LIVE} AND i.owner IS NULL AND i.kind != 'secret'
      AND (:kind IS NULL OR i.kind = :kind) AND NOT (${NEARBY})
    GROUP BY i.dir ORDER BY n DESC, i.dir`, { up: place.bind.up, from: place.bind.from, to: place.bind.to, kind, match: wanted.map(term).join(' AND ') });
}

// The same for a read by an exact name.
export function elsewhereNamed(store, place, name) {
  return store.all(`SELECT i.dir, count(*) AS n FROM items i
    WHERE i.name = :name AND i.state != 'removed' AND ${LIVE} AND i.owner IS NULL AND i.kind != 'secret' AND NOT (${NEARBY})
    GROUP BY i.dir ORDER BY n DESC, i.dir`, { up: place.bind.up, from: place.bind.from, to: place.bind.to, name });
}

export const byId = (store, id) => store.get('SELECT * FROM items WHERE id = ?', id);

export function goals(store, place) {
  return store.all(`SELECT i.* FROM items i WHERE i.kind = 'goal' AND ${LISTED_LIVE}`, place.bind)
    .sort((a, b) => distance(a, place) - distance(b, place) || a.position - b.position || a.id - b.id);
}

export function placeGoal(store, place, { before, after }, skip = null) {
  const rows = () => store.all(`SELECT id, name, owner, position FROM items WHERE dir = ? AND kind = 'goal' AND state != 'removed'
    ORDER BY position, id`, place.dir).filter((goal) => goal.id !== skip);
  let ordered = rows();
  const anchor = before ?? after;
  if (anchor === undefined) return (ordered.at(-1)?.position ?? 0) + 1;
  const wanted = tidyName(anchor).toLowerCase();
  const index = ordered.findIndex((goal) => goal.name.toLowerCase() === wanted && [null, place.bind.own, place.bind.session].includes(goal.owner));
  if (index < 0) fail(`No goal named "${anchor}" in ${place.dir}`, 'NOT_FOUND');
  const between = () => {
    const at = ordered[index].position;
    const low = before === undefined ? at : ordered[index - 1]?.position ?? at - 1;
    const high = before === undefined ? ordered[index + 1]?.position ?? at + 1 : at;
    return { low, high, middle: (low + high) / 2 };
  };
  let gap = between();
  if (gap.middle <= gap.low || gap.middle >= gap.high) {
    ordered.forEach((goal, k) => store.run('UPDATE items SET position = ? WHERE id = ?', k + 1, goal.id));
    ordered = rows();
    gap = between();
  }
  return gap.middle;
}

const indexed = (item) => [item.name, item.about, JSON.parse(item.tags).join(' ')].join('\0') + (item.state === 'removed');

// Saves a new version. `body` is a string, a Buffer, or undefined to keep the current one.
export function save(store, item, body, options) {
  const { why: reason = null, author, call = null, at = new Date().toISOString() } = options;
  const why = reason && oneLine(reason);
  const before = item.id === undefined ? null : byId(store, item.id);
  const previous = before ? version(store, before) : null;
  const quote = Object.hasOwn(options, 'quote') && options.quote !== undefined ? options.quote : previous?.quote ?? null;
  // A small change is no proof that its author knows what others changed before it.
  const informed = !before || seenVersion(store, author, before) === before.version;
  const next = { state: 'open', owner: null, global: 0, tags: '[]', position: null, source: null, until: null, for_roles: null, ...item,
    about: oneLine(item.about), version: (before?.version ?? 0) + 1, updated_at: at, author };
  let stored;
  let text = null;
  if (body === undefined) {
    stored = previous;
    if (next.kind === 'secret') refuseExposed(unsealed(store, stored), [next.name, next.about, next.tags, why].join(' '));
  } else {
    const plain = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    text = isText(plain) || typeof body === 'string' ? plain.toString('utf8') : null;
    next.size = text === null ? plain.length : text.length;
    if (next.kind === 'secret') {
      if (text === null) fail('A secret must be text');
      refuseExposed(text, [next.name, next.about, next.tags, why].join(' '));
    }
    const data = next.kind === 'secret' ? seal(text) : plain;
    stored = { format: next.kind === 'secret' ? 'sealed' : text === null ? 'binary' : 'text',
      body: Number(store.run('INSERT INTO bodies (data) VALUES (?)', data).lastInsertRowid) };
  }
  const fields = [next.dir, next.name, next.owner, next.global, next.kind, next.state, next.about, next.tags, next.until, next.for_roles,
    next.version, next.size, next.position, next.source, next.updated_at, next.author];
  if (before) {
    store.run(`UPDATE items SET dir = ?, name = ?, owner = ?, global = ?, kind = ?, state = ?, about = ?, tags = ?, until = ?, for_roles = ?,
      version = ?, size = ?, position = ?, source = ?, updated_at = ?, author = ? WHERE id = ?`, ...fields, next.id);
  } else {
    next.created_at = item.created_at ?? at;
    next.id = Number(store.run(`INSERT INTO items (dir, name, owner, global, kind, state, about, tags, until, for_roles, version, size,
      position, source, updated_at, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...fields, next.created_at).lastInsertRowid);
  }
  store.run(`INSERT INTO versions (item, version, body, format, about, state, owner, why, author, at, call, quote)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, next.id, next.version, stored.body, stored.format, next.about, next.state,
  next.owner, why, author, at, call, quote);
  if (informed) markSeen(store, author, [next]);
  if (!before || body !== undefined || indexed(before) !== indexed(next)) index(store, next, stored, text);
  if (next.kind === 'secret' && before && before.kind !== 'secret') {
    sealHistory(store, next.id);
    compactSearch(store);
  }
  return next;
}

function index(store, item, stored, text) {
  store.run('DELETE FROM search WHERE rowid = ?', item.id);
  if (item.state === 'removed') return;
  const body = stored.format === 'text' ? text ?? textOf(store, stored) : '';
  store.run('INSERT INTO search (rowid, name, about, tags, body) VALUES (?, ?, ?, ?, ?)',
    item.id, item.name, item.about, JSON.parse(item.tags).join(', '), body);
}

// Without the right key a secret's summary and state can still change; only the check for a repeated password is skipped.
function unsealed(store, row) {
  try { return textOf(store, row); } catch {
    store.issue('secret-unchecked');
    return '';
  }
}

// Turning an ordinary note into a secret must not leave the password readable in its history or in the search index,
// where a deleted entry's words stay until the index is merged.
function sealHistory(store, id) {
  if (store.get("SELECT 1 FROM versions WHERE item = ? AND format = 'binary'", id)) {
    const { name } = byId(store, id);
    fail(`${name} held a file that is not text. That version cannot be encrypted and would stay readable. Save the secret under another name. If the old file must go too, ask the user to run: memory-cli erase ${name}`, 'NOT_ALLOWED');
  }
  for (const { body } of store.all("SELECT DISTINCT body FROM versions WHERE item = ? AND format = 'text'", id)) {
    const text = textOf(store, { body, format: 'text' });
    store.run('UPDATE bodies SET data = ? WHERE id = ?', seal(text), body);
    store.run("UPDATE versions SET format = 'sealed', call = NULL WHERE item = ? AND body = ?", id, body);
    for (const old of store.all('SELECT version, about, why FROM versions WHERE item = ?', id)) {
      const hide = (value) => (value && exposes(text, value) ? '(hidden: it repeated part of the secret)' : value);
      store.run('UPDATE versions SET about = ?, why = ? WHERE item = ? AND version = ?', hide(old.about), hide(old.why), id, old.version);
    }
  }
}

const compactSearch = (store) => store.run("INSERT INTO search (search) VALUES ('optimize')");

// Destroys an item with its history. The caller still has to rewrite the file, where deleted text can remain.
export function destroy(store, item) {
  const bodies = store.all('SELECT DISTINCT body FROM versions WHERE item = ?', item.id);
  store.run('DELETE FROM search WHERE rowid = ?', item.id);
  store.run('DELETE FROM items WHERE id = ?', item.id);
  for (const { body } of bodies) store.run('DELETE FROM bodies WHERE id = ?', body);
  compactSearch(store);
}

export const seenVersion = (store, author, item) =>
  store.get('SELECT version FROM seen WHERE who = ? AND item = ?', author, item.id)?.version;

export const unread = (store, who, items) => items.filter((item) => (seenVersion(store, who.author, item) ?? 0) < item.version);

export const isCurrent = (store, who, item) => unread(store, who, [item]).length === 0;

export function markSeen(store, author, items) {
  if (!items.length) return;
  store.run('DELETE FROM seen WHERE day < ?', today() - SEEN_DAYS);
  for (const item of items) {
    store.run('INSERT OR REPLACE INTO seen (who, item, version, day) VALUES (?, ?, ?, ?)', author, item.id, item.version, today());
  }
}

// Splitting is linear. A pattern that searches for names inside the text takes seconds on one very long line.
const namesIn = (text) => new Set(text.split(/[^\p{L}\p{N}_./-]+/u)
  .filter((part) => part.includes('/') && part.length <= 130).map((part) => part.replace(/^[./]+|[./]+$/g, '')).slice(0, 200));

export function links(store, place, item, text) {
  const ids = new Set([item.id]);
  const to = [];
  for (const name of namesIn(text)) {
    const other = find(store, place, name);
    if (other && other.state !== 'removed' && !ids.has(other.id)) {
      ids.add(other.id);
      to.push(other);
    }
  }
  const from = [];
  const phrase = words(item.name).length && item.name.includes('/') ? `body : "${item.name.replaceAll('"', '')}"` : null;
  if (phrase) {
    const escaped = item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const whole = new RegExp(`(?<![\\p{L}\\p{N}_/-])${escaped}(?![\\p{L}\\p{N}_/-])`, 'iu');
    for (const other of store.all(`SELECT i.* FROM search JOIN items i ON i.id = search.rowid
      WHERE search MATCH :match AND ${VISIBLE} LIMIT 200`, { ...place.bind, match: phrase })) {
      if (!ids.has(other.id) && whole.test(textOf(store, version(store, other)))) from.push(other);
    }
  }
  return { to, from };
}
