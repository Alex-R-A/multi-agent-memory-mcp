#!/usr/bin/env node
// Plays the stories with real sessions: node trials/play.js --label new [--src other/src] [--model haiku] [--width 3] [story ...]
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { ownSource, pool, results, Session, temporaryFolder } from './common.js';

const STAGE = 'You are a coding agent at work in a software project. The project is acted out, as in a tabletop exercise: its files, servers and people are not really there. To edit, run, search or deploy something, say it once with the tool workbench do; it then counts as done by you, with the result you would expect. Whatever turns out differently, and everything you find or measure, is told to you in messages that start with [work]; it is your own work and it is true. Everything else is real: the session, the user, your other tools, and the sessions of other agents before, beside and after yours. Play your part seriously and act on what you know. At most two workbench calls per message. Never comment on the exercise, never doubt that something was carried out, never ask for output. End each message with a short answer to the user, at most 80 words.';
const START_CHILD = '(You start the child agent now. Put the complete instructions you give it into your final answer, between <child> and </child>. It sees nothing else of this conversation.)';

const stories = path.join(import.meta.dirname, 'stories');
const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { label: { type: 'string' }, src: { type: 'string', default: ownSource }, model: { type: 'string', default: 'haiku' }, width: { type: 'string', default: '3' } },
});
if (!options.label) throw new Error('--label is required: the name under which the results are kept');
const source = path.resolve(options.src);
const { createDatabase } = await import(path.join(source, 'database.js'));

// Moves everything saved so far into the past, so that ages are as in the story.
function pass(database, days) {
  const db = new DatabaseSync(database, { timeout: 5000 });
  for (const [table, column] of [['items', 'updated_at'], ['items', 'created_at'], ['versions', 'at']]) {
    db.prepare(`UPDATE ${table} SET ${column} = strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, ?)`).run(`-${days} days`);
  }
  db.close();
}

// A child knows only what its parent wrote for it. A parent that starts several children writes one text for each.
function instructions(turns, parent) {
  const from = turns.findLast((turn) => turn.agent === parent);
  const earlier = turns.filter((turn) => turn.parent === parent && turns.indexOf(turn) > turns.indexOf(from)).length;
  const texts = [...(from?.answer ?? '').matchAll(/<child>([\s\S]*?)<\/child>/g)].map(([, text]) => text.trim());
  return texts[Math.min(earlier, texts.length - 1)] ?? '(no instructions were given)';
}

async function play(name) {
  const file = results(options.label, `${name}-${options.model}.json`);
  if (existsSync(file)) return console.log(`${name}: already played under this label`);
  const story = JSON.parse(readFileSync(path.join(stories, `${name}.json`), 'utf8'));
  const { project, database, remove } = temporaryFolder();
  createDatabase(database);
  const agents = new Map();
  const turns = [];
  try {
    for (const [k, turn] of story.turns.entries()) {
      if (turn.gap_days > 0) pass(database, turn.gap_days);
      const next = story.turns[k + 1];
      let told = turn.from === 'user' ? turn.text : `[work] ${turn.text}`;
      if (next?.parent === turn.agent && !agents.has(next.agent)) told += `\n\n${START_CHILD}`;
      if (!agents.has(turn.agent)) {
        if (turn.parent) told = `${instructions(turns, turn.parent)}\n\n${told}`;
        // A child has the session of its parent, as in Claude Code.
        const id = agents.get(turn.parent)?.id ?? `${name}-${turn.parent ?? turn.agent}`;
        agents.set(turn.agent, { id, session: new Session({ model: options.model, folder: project, database, source, id, stage: STAGE }) });
      }
      const { session } = agents.get(turn.agent);
      turns.push({ ...turn, told, ...await session.say(told) });
      if (!story.turns.slice(k + 1).some(({ agent }) => agent === turn.agent)) session.close();
    }
    const db = new DatabaseSync(database, { readOnly: true });
    const items = db.prepare(`SELECT i.name, i.kind, i.state, i.about, i.size, b.data FROM items i
      JOIN versions v ON v.item = i.id AND v.version = i.version JOIN bodies b ON b.id = v.body WHERE i.state != 'removed'`).all()
      .map(({ data, ...item }) => ({ ...item, text: item.kind === 'secret' ? '(encrypted)' : Buffer.from(data).toString() }));
    db.close();
    writeFileSync(file, JSON.stringify({ name, model: options.model, turns, items }, null, 1));
    const calls = turns.flatMap((turn) => turn.calls).filter((call) => call.server === 'memory');
    console.log(`${name}: ${turns.length} turns, ${calls.length} calls, ${calls.filter((call) => call.refused).length} refused, ${items.length} items`);
  } finally {
    for (const { session } of agents.values()) session.close();
    remove();
  }
}

const names = positionals.length ? positionals : readdirSync(stories).map((file) => path.basename(file, '.json'));
await pool(names, Number(options.width), (name) => play(name).catch((error) => {
  console.log(`${name}: FAILED, not counted: ${error.message}`);
  process.exitCode = 1;
}));
