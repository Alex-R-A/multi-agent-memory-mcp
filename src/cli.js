#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { backupDatabase, createDatabase, fail, MemoryError, openStore } from './database.js';
import { TOOLS } from './definitions.js';
import { claudeProjects, importNotes, serenaNotes } from './import.js';
import { byId, compactSearch, locate, scope } from './items.js';
import { migrateDatabase } from './migrate.js';
import { holdsCredential } from './secrets.js';
import { count } from './text.js';
import { physicalDirectory, runTool } from './tools.js';

const HELP = `Usage: memory-cli <command> [options]

Tools, the same as over MCP: ${Object.keys(TOOLS).join(', ')}
  memory-cli find --args '{"query": "booking"}'      use --args - to read the JSON from standard input
  --session ID   act as this session (default: the one this shell runs in)

Upkeep:
  init                      create the database
  migrate                   upgrade an older database; keeps a copy of it first
  backup FILE               copy the database to a new file and check the copy
  import claude             bring over Claude Code's built-in notes for every project
  import serena             bring over the Serena notes of one project
      --directory DIR       import only this project
      --dry-run             show what would happen
  hook                      for a Claude Code SessionStart hook: prints what start returns
  erase NAME                destroy an item and its history for good; asks a person at a terminal

  --db FILE         database (default: MEMORY_MCP_DATABASE, then ~/.memory-mcp/memory.sqlite3)
  --directory DIR   project folder (default: the current folder)
`;

const print = (text) => process.stdout.write(`${text}\n`);

const reportSecret = (files) => files.forEach((file) =>
  print(`  NOT IMPORTED, it seems to hold a password or key, which every agent could then read: ${file}`));

function importAll(store, source, directory, dryRun) {
  const jobs = [];
  if (source === 'serena') jobs.push({ folder: physicalDirectory(directory ?? process.cwd(), true), notes: serenaNotes(directory ?? process.cwd()) });
  else if (source === 'claude') {
    const only = directory === undefined ? null : physicalDirectory(directory, true);
    for (const { encoded, folders, notes } of claudeProjects()) {
      const folder = folders.length === 1 ? physicalDirectory(folders[0], true) : null;
      if (only && folder !== only) continue;
      if (!folder) print(`SKIPPED ${encoded}: ${count(notes.length, 'note')}, ${folders.length ? `fits ${folders.join(' and ')}` : 'its folder is gone'}`);
      else if (folder === homedir() && !only) print(`SKIPPED ${folder}: ${count(notes.length, 'note')}. Every project below would see them; to do it anyway pass --directory ${folder}`);
      else jobs.push({ folder, notes });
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
    const { added, updated, same, kept, skipped, secret } = importNotes(store, folder, notes, source);
    print(`${folder}: ${added} added, ${updated} updated, ${same} unchanged, ${kept} kept because they changed here${skipped.length ? `, skipped, empty or with too long a name: ${skipped.join(', ')}` : ''}`);
    reportSecret(secret);
  }
  print(`${count(total, 'note')} in ${count(jobs.length, 'project')}${dryRun ? '. Nothing was saved.' : ''}`);
}

async function erase(store, name, directory) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail('Erasing cannot be undone, so it needs a person at a terminal. Agents: use mark with state="removed".', 'NOT_ALLOWED');
  if (!name) fail('Give the name of one item');
  const place = scope(physicalDirectory(directory, false), { own: '', session: '' });
  const item = store.read(() => locate(store, place, name, { removed: true }));
  print(`${item.name} in ${item.dir}\n  ${item.about}\nThis destroys the item and all ${item.version} of its versions. Backups made earlier still contain it.`);
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question('Type its name to erase it: ');
  terminal.close();
  if (answer.trim() !== item.name) fail('The name does not match. Nothing was erased.');
  store.write(() => {
    if (byId(store, item.id)?.version !== item.version) fail('It changed meanwhile. Nothing was erased.', 'CHANGED');
    const bodies = store.all('SELECT DISTINCT body FROM versions WHERE item = ?', item.id);
    store.run('DELETE FROM search WHERE rowid = ?', item.id);
    store.run('DELETE FROM items WHERE id = ?', item.id);
    for (const { body } of bodies) store.run('DELETE FROM bodies WHERE id = ?', body);
    compactSearch(store);
  });
  store.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
  print(`Erased ${item.name}`);
}

function hook(store) {
  const { session_id: session, cwd, source } = JSON.parse(readFileSync(0, 'utf8'));
  const caller = { session: session ?? 'hook', dir: cwd ?? process.cwd() };
  print(`Project memory, loaded automatically${source === 'compact' ? ' because the conversation was just compacted' : ''}. Search it with the memory tool find before you rely on what you remember.\n`);
  print(runTool(store, 'start', { key: 'main' }, caller));
}

let store;
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' }, args: { type: 'string' }, session: { type: 'string' }, directory: { type: 'string' },
      'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, argument, ...extra] = positionals;
  if (values.help || !command) print(HELP);
  else if (extra.length) fail(`Too many arguments: ${extra.join(' ')}`);
  else if (command === 'init') print(`Created ${createDatabase(values.db)}`);
  else if (command === 'migrate') {
    const { filename, migrated, items, backup } = await migrateDatabase(values.db);
    print(migrated ? `Upgraded ${filename}: ${count(items, 'item')}. The old database is kept at ${backup}` : `${filename} is already up to date`);
  } else {
    store = openStore(values.db);
    const directory = path.resolve(values.directory ?? process.cwd());
    if (command === 'backup') print(`Copied to ${await backupDatabase(store.db, path.resolve(argument ?? fail('Give the file to write')))}`);
    else if (command === 'import') importAll(store, argument, values.directory && directory, values['dry-run']);
    else if (command === 'erase') await erase(store, argument, directory);
    else if (command === 'hook') hook(store);
    else if (command in TOOLS) {
      const json = values.args === '-' ? readFileSync(0, 'utf8') : values.args ?? '{}';
      let args;
      try { args = JSON.parse(json); } catch { fail('--args must be valid JSON'); }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('--args must be a JSON object');
      const session = values.session ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CODEX_THREAD_ID ?? 'cli';
      print(runTool(store, command, args, { session, dir: directory }));
    } else fail(`Unknown command ${command}. See memory-cli --help`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof MemoryError ? error.code : 'CLI_ERROR'}: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}
