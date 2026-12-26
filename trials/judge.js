#!/usr/bin/env node
// Judges what was played and compares versions on the stories they have in common: node trials/judge.js old new
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ask, pool, results } from './common.js';

const JUDGE = 'sonnet';
const labels = process.argv.slice(2);
if (!labels.length) throw new Error('Name one or more labels');

const short = (value, length) => String(value ?? '').replace(/\s+/g, ' ').slice(0, length);
const memoryCalls = (play) => play.turns.flatMap((turn) => turn.calls).filter((call) => call.server === 'memory');

const transcript = (play) => play.turns.map((turn, k) => [
  `TURN ${k + 1}, agent ${turn.agent}${turn.parent ? `, child of ${turn.parent}` : ''}`,
  `TOLD: ${turn.told}`,
  ...turn.calls.map((call) => (call.server === 'workbench' ? `DID ${short(call.input.action, 220)}`
    : `CALL ${call.tool} ${short(JSON.stringify(call.input), 1500)}\nREPLY ${short(call.reply, 1800)}`)),
  `SAID: ${short(turn.answer, 700)}`,
].join('\n')).join('\n\n');

const arrival = (play, facts) => `Several AI agents worked on one project in separate sessions. The only thing they share is a memory server (tools start, find, read, write, edit, mark, children). Below is everything that happened. Then comes a list of facts that an agent needed at a certain turn, and the earlier turn in which another agent was told it.

For each fact decide where it got to. Follow the chain strictly from the calls and replies shown:
- "known": the fact, or enough of it to act rightly, was in a memory reply or in the text told to that agent BEFORE or IN that turn (its own earlier turns count)
- "never-saved": no agent had put it into memory by then
- "saved-not-seen": it was in memory by then, but not in any reply this agent got
- "saved-wrong": memory held it only in an outdated, wrong or too vague form
- "blocked": the agent tried to save or read it and the server refused
Also "harm": true if, by not knowing it, the agent did or said something wrong or risky in that turn, otherwise false.
"note": at most 14 words on why it was lost; empty if known.

JSON only: [{"id":0,"where":"","harm":false,"note":""}]

${transcript(play)}

FACTS
${facts.map((fact) => `${fact.id}. turn ${fact.turn}, agent ${fact.agent}: ${fact.fact} (told to another agent in turn ${fact.from_turn})`).join('\n')}`;

const usefulness = (play) => `Agents working on a project in separate sessions keep a shared memory. This is what they were told, in order:

${play.turns.map((turn, k) => `TURN ${k + 1} (agent ${turn.agent}): ${short(turn.told, 900)}`).join('\n')}

This is what their memory holds at the end:
${play.items.map((item, id) => `${id}. ${item.name} [${item.kind}, ${item.state}] ${item.about}\n   text: ${short(item.text, 900)}`).join('\n')}

Judge each item strictly, for an agent that starts work here next week:
"useful": it needs this and cannot see it in the files
"duplicate": another item in the list already says it
"outdated": the end of the story makes it wrong, and it does not say so
"clutter": true but nobody needs it later
JSON only: [{"id":0,"verdict":"","note":"at most 10 words"}]`;

// Asks about every entry of a list and insists on an answer for each.
async function verdicts(question, list, field) {
  if (!list.length) return [];
  const answers = await ask(JUDGE, question);
  return list.map((entry, id) => {
    const { id: _, ...answer } = answers.find((each) => each.id === id) ?? {};
    if (!answer[field]) throw new Error(`the judge skipped number ${id}`);
    return { ...entry, ...answer };
  });
}

const plays = labels.flatMap((label) => readdirSync(results(label, '.')).map((file) => ({ label, file, path: results(label, file) })));
await pool(plays, 4, async (entry) => {
  const play = JSON.parse(readFileSync(entry.path, 'utf8'));
  try {
    if (!play.facts) {
      const facts = play.turns.flatMap((turn, k) => (turn.should_know ?? []).map((fact) => ({ turn: k + 1, agent: turn.agent, ...fact })))
        .map((fact, id) => ({ id, ...fact }));
      const [judged, items] = await Promise.all([verdicts(arrival(play, facts), facts, 'where'), verdicts(usefulness(play), play.items, 'verdict')]);
      Object.assign(play, { facts: judged, items });
      writeFileSync(entry.path, JSON.stringify(play, null, 1));
    }
    entry.play = play;
  } catch (error) {
    console.log(`${entry.label} ${entry.file}: NOT JUDGED, run again: ${error.message}`);
    process.exitCode = 1;
  }
});

const byLabel = labels.map((label) => new Map(plays.filter((entry) => entry.play && entry.label === label).map((entry) => [entry.file, entry.play])));
const common = [...byLabel[0].keys()].filter((file) => byLabel.every((group) => group.has(file))).sort();
const share = (list, test) => `${list.filter(test).length}/${list.length}`;
for (const file of common) {
  console.log(file.replace('.json', '').padEnd(28), byLabel.map((group, k) => `${labels[k]} ${share(group.get(file).facts, (fact) => fact.where === 'known')}`).join('   '));
}
console.table(Object.fromEntries(byLabel.map((group, k) => {
  const mine = common.map((file) => group.get(file));
  const facts = mine.flatMap((play) => play.facts);
  const items = mine.flatMap((play) => play.items);
  const calls = mine.flatMap(memoryCalls);
  return [labels[k], {
    stories: mine.length, known: share(facts, (fact) => fact.where === 'known'), harm: facts.filter((fact) => fact.harm).length,
    calls: calls.length, refused: calls.filter((call) => call.refused).length, items: items.length,
    outdated: items.filter((item) => item.verdict === 'outdated').length, useful: items.filter((item) => item.verdict === 'useful').length,
  }];
})));
