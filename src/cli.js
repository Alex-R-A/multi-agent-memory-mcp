#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { backupDatabase } from './backup.js';
import { contradictions, createDatabase, databaseFile, fail, MemoryError, openStore } from './database.js';
import { TOOLS } from './definitions.js';
import { claudeProjects, importNotes, serenaNotes } from './import.js';
import { byId, destroy, find, locate, nearest, personalOwners, physicalDirectory, removedNamesakes, save, scope, tidyName } from './items.js';
import { failure, record, removeLog, report } from './log.js';
import { migrateDatabase } from './migrate.js';
import { holdsCredential } from './secrets.js';
import { count } from './text.js';
import { runTool } from './tools.js';

const HELP = `Usage: memory-cli <command> [options]

Tools, the same as over MCP: ${Object.keys(TOOLS).join(', ')}
  memory-cli find --args '{"query": "booking"}'      use --args - to read the JSON from standard input
  --session ID   act as this session (default: the one this shell runs in)

Upkeep:
  init                      create the database
  migrate                   upgrade an older database; keeps a copy of it first
  backup FILE               copy the database to a new file and check the copy; FILE.gz compresses it
  import claude             bring over Claude Code's built-in notes for every project
  import serena             bring over the Serena notes of one project
      --directory DIR       import only this project
      --dry-run             show what would happen
  log                       the issues met by all agents; normal work leaves none
      --days N              how far back (default: 30)
      --session ID          only those of one session; the first characters are enough
  hook                      for a Claude Code SessionStart hook: prints what start returns
  erase NAME                destroy an item and its history for good; asks a person at a terminal
      --session ID          the session whose personal item it is, when several have one
      --removed             the item of that name that was marked removed, not the present one
  move NAME... --to DIR --why TEXT  move shared, non-goal items to another folder
      --dry-run             show each name, old folder and new folder without changing anything

  --db FILE         database (default: MEMORY_MCP_DATABASE, then ~/.memory-mcp/memory.sqlite3)
  --directory DIR   project folder (default: the current folder)
`;

// Whoever reads the output may stop early, as `head` does. That is no failure of the command.
process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });

const print = (text) => process.stdout.write(`${text}\n`);

const reportSecret = (files) => files.forEach((file) =>
  print(`  NOT IMPORTED, it seems to hold a password or key, which every agent could then read: ${file}`));

function importAll(store, source, directory, dryRun) {
  const jobs = [];
  const logSkipped = (folder, detail, expected, actual) => {
    if (!dryRun) record(store.file, { issue: 'import-skipped', detail, expected, actual, host: 'cli',
      session: process.env.CLAUDE_CODE_SESSION_ID, dir: folder, tool: 'memory-cli import' });
  };
  if (source === 'serena') jobs.push({ folder: physicalDirectory(directory ?? process.cwd(), true), notes: serenaNotes(directory ?? process.cwd()) });
  else if (source === 'claude') {
    const only = directory === undefined ? null : physicalDirectory(directory, true);
    const base = directory ?? physicalDirectory(process.cwd(), false);
    for (const { encoded, folders, notes } of claudeProjects()) {
      const folder = folders.length === 1 ? physicalDirectory(folders[0], true) : null;
      if (only && folder !== only) continue;
      if (!folder) {
        print(`SKIPPED ${encoded}: ${count(notes.length, 'note')}, ${folders.length ? `fits ${folders.join(' and ')}` : 'its folder is gone'}`);
        logSkipped(base, `${count(notes.length, 'note')} skipped for ${encoded}: ${folders.length ? `fits ${folders.join(' and ')}` : 'its folder is gone'}`, notes.length, 0);
      } else if (folder === homedir() && !only) {
        print(`SKIPPED ${folder}: ${count(notes.length, 'note')}. Every project below would see them; to do it anyway pass --directory ${folder}`);
        logSkipped(folder, `${count(notes.length, 'note')} skipped: every project below would see them`, notes.length, 0);
      } else jobs.push({ folder, notes });
    }
  } else fail('import claude or import serena');
  let total = 0;
  for (const { folder, notes } of jobs) {
    total += notes.length;
    if (dryRun) {
      print(`${folder}: ${count(notes.length, 'note')}`);
      reportSecret(notes.filter((note) => holdsCredential(`${note.about}\n${note.body}`)).map((note) => note.file));
      continue;
    }
    const { added, updated, same, kept, skipped, secret, differ } = importNotes(store, folder, notes, source);
    print(`${folder}: ${added} added, ${updated} updated, ${same} unchanged, ${kept} kept because they changed here${skipped.length ? `, skipped, empty, with too long a name or with the name of another: ${skipped.join(', ')}` : ''}`);
    reportSecret(secret);
    for (const file of differ) print(`  KEPT AS IT IS HERE, but the note says something else: ${file}`);
    if (skipped.length || secret.length) {
      const detail = [
        skipped.length && `${count(skipped.length, 'note')} skipped`,
        secret.length && `${count(secret.length, 'note')} held back as possible secrets`,
      ].filter(Boolean).join(', ');
      logSkipped(folder, detail, notes.length, added + updated + same + kept);
    }
  }
  print(`${count(total, 'note')} in ${count(jobs.length, 'project')}${dryRun ? '. Nothing was saved.' : ''}`);
}

// A person may erase any item. A shared one is found first, then the only personal one of that name.
function toErase(store, name, directory, session, removed) {
  const dir = physicalDirectory(directory, false);
  if (removed) {
    const place = scope(dir, { own: session ?? '', session: session ?? '' });
    return { item: removedNamesakes(store, place, tidyName(name))[0] ?? fail(`No removed item named ${name}`, 'NOT_FOUND'), others: [] };
  }
  const seenBy = (owner) => scope(dir, { own: owner, session: owner });
  const owners = session ? [session] : personalOwners(store, seenBy(''), tidyName(name));
  if (!session && (!owners.length || find(store, seenBy(''), tidyName(name)))) {
    return { item: locate(store, seenBy(''), name, { removed: true }), others: owners };
  }
  if (owners.length > 1) fail(`${owners.length} sessions have a personal item ${name}. Choose one with --session: ${owners.join(', ')}`);
  return { item: locate(store, seenBy(owners[0]), name, { removed: true }), others: [] };
}

async function erase(store, name, directory, session, removed) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail('Erasing cannot be undone, so it needs a person at a terminal. Agents: use mark with state="removed".', 'NOT_ALLOWED');
  if (!name) fail('Give the name of one item');
  const { item, others } = store.read(() => toErase(store, name, directory, session, removed));
  if (others.length) print(`Not included: a personal item of the same name. To erase it too, repeat with --session: ${others.join(', ')}`);
  const older = removedNamesakes(store, scope(item.dir, { own: item.owner ?? '', session: item.owner ?? '' }), item.name).filter((other) => other.id !== item.id && other.dir === item.dir);
  if (older.length) print(`Not included: ${count(older.length, 'earlier item')} of the same name, marked removed. To erase one, repeat with --removed.`);
  print(`${item.name}${item.state === 'removed' ? ', marked removed' : ''}${item.owner ? `, a personal item of session ${item.owner},` : ''} in ${item.dir}\n  ${item.about}\nThis destroys the item and all ${item.version} of its versions. Backups made earlier still contain it.`);
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question('Type its name to erase it: ');
  terminal.close();
  if (answer.trim() !== item.name) fail('The name does not match. Nothing was erased.');
  store.write(() => {
    if (byId(store, item.id)?.version !== item.version) fail('It changed meanwhile. Nothing was erased.', 'CHANGED');
    destroy(store, item);
  });
  // It can repeat names, summaries and searches.
  removeLog(store.file);
  // Until the file is rewritten and its log emptied, the deleted text can still be found on disk.
  let clean = false;
  try {
    store.db.exec('VACUUM');
    clean = !store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy;
  } catch { /* Another session holds the database. */ }
  if (!clean) fail(`${item.name} is erased, but another session was using the database, so its text can still be on disk. End the other sessions, then run: sqlite3 "${store.db.location()}" "VACUUM; PRAGMA wal_checkpoint(TRUNCATE)"`, 'DATABASE_BUSY');
  print(`Erased ${item.name}`);
}

// Moves shared non-goal items to another folder in place. All checks and saves are one transaction.
function move(store, names, to, why, directory, session, dryRun) {
  if (!names.length) fail('Give at least one item name to move');
  if (!to) fail('--to DIR is required');
  if (!why?.trim()) fail('--why is required');
  const source = physicalDirectory(directory, true);
  const cwdTarget = path.resolve(process.cwd(), to);
  const sourceTarget = path.resolve(directory, to);
  const target = physicalDirectory(!existsSync(cwdTarget) && existsSync(sourceTarget) ? sourceTarget : cwdTarget, true);
  const prepare = () => {
    const place = scope(source, { own: '', session: '' });
    const selected = [];
    const seen = new Set();
    for (const given of names) {
      const name = tidyName(given);
      if (!name) fail('Item names cannot be empty');
      const candidates = store.all(`SELECT i.* FROM items i WHERE i.name = :name AND i.state != 'removed'
        AND (i.dir IN (SELECT value FROM json_each(:up)) OR (i.dir > :from AND i.dir < :to) OR i.global = 1)`,
      { name, up: place.bind.up, from: place.bind.from, to: place.bind.to });
      const item = nearest(candidates, place);
      if (!item) fail(`No item named "${name}". Nothing was moved.`, 'NOT_FOUND');
      if (item.kind === 'goal') fail(`Cannot move goal ${item.name}. Goals keep their folder. Nothing was moved.`, 'NOT_ALLOWED');
      if (item.owner) fail(`Cannot move personal item ${item.name}. Only shared items can be moved. Nothing was moved.`, 'NOT_ALLOWED');
      if (seen.has(item.id)) fail(`The item ${item.name} was named twice. Nothing was moved.`, 'INVALID_ARGUMENT');
      const taken = store.get("SELECT name FROM items WHERE dir = ? AND name = ? AND state != 'removed'", target, item.name);
      if (taken) fail(`${item.name} is already taken in ${target}. Nothing was moved.`, 'ALREADY_EXISTS');
      seen.add(item.id);
      selected.push(item);
    }
    return selected;
  };
  if (dryRun) {
    const selected = store.read(prepare);
    for (const item of selected) print(`Would move ${item.name} from ${item.dir} to ${target}`);
    return;
  }
  const moved = store.write(() => {
    const selected = prepare();
    const done = [];
    for (const item of selected) {
      const next = save(store, { ...item, dir: target }, undefined, {
        why: `moved from ${item.dir}: ${why.trim()}`, author: session, call: null, at: item.updated_at,
      });
      done.push({ item, next });
    }
    return done;
  });
  for (const { item } of moved) print(`Moved ${item.name} from ${item.dir} to ${target}`);
}

async function backUp(store, file) {
  print(`Copied to ${await backupDatabase(store.db, path.resolve(file ?? fail('Give the file to write')))}`);
  const wrong = store.read(() => contradictions(store));
  if (!wrong.length) return;
  print(`PROBLEM in the database, also in this copy: ${wrong.join(', ')}`);
  record(store.file, { issue: 'contradiction', detail: wrong.join(', '), host: 'cli', dir: process.cwd(), tool: 'memory-cli backup' });
}

function hook(store) {
  const { session_id: session, cwd, source } = JSON.parse(readFileSync(0, 'utf8'));
  const caller = { session: session ?? 'hook', dir: cwd ?? process.cwd(), host: 'hook' };
  print(`Project memory, loaded automatically${source === 'compact' ? ' because the conversation was just compacted' : ''}. Search it with the memory tool find before you rely on what you remember.\n`);
  print(runTool(store, 'start', { key: 'main' }, caller));
}

let store;
let database;
let command;
let logged = false;
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' }, args: { type: 'string' }, session: { type: 'string' }, directory: { type: 'string' },
      days: { type: 'string' }, 'dry-run': { type: 'boolean' }, removed: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      to: { type: 'string' }, why: { type: 'string' },
    },
  });
  const [first, ...args] = positionals;
  command = first;
  const [argument] = args;
  database = databaseFile(values.db);
  if (values.help || !command) print(HELP);
  else if (command !== 'move' && args.length > 1) fail(`Too many arguments: ${args.slice(1).join(' ')}`);
  else if (command === 'init') print(`Created ${createDatabase(values.db)}`);
  else if (command === 'migrate') {
    const { filename, migrated, items, backup } = await migrateDatabase(values.db);
    print(migrated ? `Upgraded ${filename}: ${count(items, 'item')}. The old database is kept at ${backup}` : `${filename} is already up to date`);
  } else if (command === 'log') {
    const days = Number(values.days ?? 30);
    if (!(days > 0)) fail('--days must be a number above 0');
    print(report(database, { days, session: values.session }));
  } else {
    store = openStore(values.db);
    const directory = path.resolve(values.directory ?? process.cwd());
    const session = values.session ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CODEX_THREAD_ID ?? 'cli';
    if (command === 'backup') await backUp(store, argument);
    else if (command === 'import') importAll(store, argument, values.directory && directory, values['dry-run']);
    else if (command === 'erase') await erase(store, argument, directory, values.session, values.removed);
    else if (command === 'move') move(store, args, values.to, values.why, directory, session, values['dry-run']);
    else if (command === 'hook') hook(store);
    else if (command in TOOLS) {
      const json = values.args === '-' ? readFileSync(0, 'utf8') : values.args ?? '{}';
      let toolArgs;
      try { toolArgs = JSON.parse(json); } catch { fail('--args must be valid JSON'); }
      if (toolArgs === null || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) fail('--args must be a JSON object');
      logged = true;
      print(runTool(store, command, toolArgs, { session, dir: directory, host: 'cli' }));
    } else fail(`Unknown command ${command}. See memory-cli --help`);
  }
} catch (error) {
  // A person at a terminal sees what went wrong. Cron, the hook and an agent's shell do not tell anyone.
  const found = failure(error);
  const issue = command === 'backup' ? 'no-backup' : command === 'hook' ? 'fault' : command in TOOLS ? found.issue : null;
  if (database && issue && !logged) record(database, { ...found, issue, host: 'cli', session: process.env.CLAUDE_CODE_SESSION_ID, dir: process.cwd(), tool: `memory-cli ${command}` });
  process.stderr.write(`${error instanceof MemoryError ? error.code : 'CLI_ERROR'}: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}
