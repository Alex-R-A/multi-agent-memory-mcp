#!/usr/bin/env node
// Run plan for the Memoria wording trial v5: about 370 sessions.
// 30 existing requests x 4 runs x 2 arms (240) + 13 new requests x 10 runs on new only (130).
// Any existing request losing 2+ of its 4 runs gets 10 more runs per wording.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { LEGACY_REQUESTS, NEW_REQUESTS, loadRounds, resultFiles } from './summary.js';

const LEGACY_ROUNDS = 4;
const NEW_ROUNDS = 10;
const RERUN_ROUNDS = 10;
const LEGACY_SESSIONS = LEGACY_REQUESTS.length * LEGACY_ROUNDS * 2;
const NEW_SESSIONS = NEW_REQUESTS.length * NEW_ROUNDS;
const USAGE = `Usage: node trials/wording-trial.mjs --old <old-arm> --new <new-arm> [options]

Runs the wording trial plan (about ${LEGACY_SESSIONS + NEW_SESSIONS} sessions before any rerun, width 3):
  - ${LEGACY_REQUESTS.length} existing requests x ${LEGACY_ROUNDS} runs x 2 arms = ${LEGACY_SESSIONS} sessions, arms alternated by round
  - conditional rerun: any request losing 2 or more of its 4 runs gets 10 more runs per wording
  - ${NEW_REQUESTS.length} new requests x ${NEW_ROUNDS} runs on the NEW wording only = ${NEW_SESSIONS} sessions
  - summary at the end

Each arm is a real directory copy (no symlinks) with real node_modules, src
and the trial code in trials/: the old arm is a copy of d2c7737 with the trial
patch applied; the new arm is the same copy with the wording patch applied.

Options:
  --old <dir>     old arm directory (required)
  --new <dir>     new arm directory (required)
  --model <name>  model for the sessions (default haiku)
  --width <n>     sessions run at once by requests.js (default 3)
  --dry-run       print the commands without running sessions
  --help          this text`;

function quote(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`;
}

function validateArm(input, side) {
  const resolved = path.resolve(input);
  if (!existsSync(resolved)) throw new Error(`${side} arm not found: ${input}`);
  const stat = lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${side} arm must be a real directory, not a symlink: ${input}`);
  for (const name of readdirSync(resolved)) {
    if (lstatSync(path.join(resolved, name)).isSymbolicLink()) throw new Error(`${side} arm has a top-level symlink: ${name}`);
  }
  for (const relative of ['trials/requests.js', 'trials/summary.js', 'src', 'node_modules']) {
    const target = path.join(resolved, relative);
    if (!existsSync(target)) throw new Error(`${side} arm is missing ${relative}: ${resolved}`);
    if (relative !== 'trials/requests.js' && relative !== 'trials/summary.js'
      && lstatSync(target).isSymbolicLink()) {
      throw new Error(`${side} arm has a symlink at ${relative}: ${resolved}`);
    }
  }
  if (!lstatSync(path.join(resolved, 'node_modules')).isDirectory()) {
    throw new Error(`${side} arm node_modules must be a copied directory: ${resolved}`);
  }
  const requests = readFileSync(path.join(resolved, 'trials', 'requests.js'), 'utf8');
  if (!NEW_REQUESTS.every((name) => requests.includes(`'${name}'`))) throw new Error(`${side} arm trials/requests.js does not include the ${NEW_REQUESTS.length} new requests`);
  return resolved;
}

function runArm(dir, requestNames, model, width, repeats = 1) {
  return [
    path.join(dir, 'trials', 'requests.js'),
    '--model', model,
    '--repeats', String(repeats),
    '--width', String(width),
    '--src', path.join(dir, 'src'),
    ...requestNames,
  ];
}

function initialRight(runs) {
  let right = 0;
  let played = 0;
  for (const run of runs.slice(0, LEGACY_ROUNDS)) {
    if (typeof run.failed === 'string' && run.failed) continue;
    played += 1;
    if (run.right === true) right += 1;
  }
  return { right, played };
}

function affectedRequests(oldDir, newDir) {
  const oldRuns = loadRounds(resultFiles(oldDir, 'old'), 'old')
    .flatMap((round) => round.runs).filter((run) => LEGACY_REQUESTS.includes(run.name));
  const newRuns = loadRounds(resultFiles(newDir, 'new'), 'new')
    .flatMap((round) => round.runs).filter((run) => LEGACY_REQUESTS.includes(run.name));
  const grouped = (runs) => new Map(LEGACY_REQUESTS.map((name) => [name, runs.filter((run) => run.name === name)]));
  const oldByName = grouped(oldRuns);
  const newByName = grouped(newRuns);
  return LEGACY_REQUESTS.filter((name) => {
    const old = initialRight(oldByName.get(name) ?? []);
    const fresh = initialRight(newByName.get(name) ?? []);
    return old.played > 0 && fresh.played > 0 && old.right - fresh.right >= 2;
  });
}

function runCommand(args, cwd, dryRun, label) {
  if (dryRun) {
    process.stdout.write(`${label} ${process.execPath} ${args.map(quote).join(' ')}\n`);
    return 0;
  }
  process.stdout.write(`${label} running requests.js\n`);
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' });
  if (result.error) throw new Error(`${label} ${result.error.message}`);
  return result.status ?? 1;
}

function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      old: { type: 'string' },
      new: { type: 'string' },
      model: { type: 'string', default: 'haiku' },
      width: { type: 'string', default: '3' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!values.old || !values.new) throw new Error('--old <old-arm> and --new <new-arm> are required');
  const width = Number(values.width);
  if (!Number.isSafeInteger(width) || width < 1) throw new Error(`--width must be a positive whole number, got ${values.width}`);
  const oldDir = validateArm(values.old, 'old');
  const newDir = validateArm(values.new, 'new');
  const dryRun = values['dry-run'];
  let failed = 0;

  process.stdout.write(`Wording trial plan: ${LEGACY_REQUESTS.length} existing requests x ${LEGACY_ROUNDS} runs x 2 arms = ${LEGACY_SESSIONS} sessions, arms alternated by round; conditional rerun: any request losing 2 or more of its 4 runs gets ${RERUN_ROUNDS} more runs per wording; ${NEW_REQUESTS.length} new requests x ${NEW_ROUNDS} runs on the new wording only = ${NEW_SESSIONS} sessions; base total ${LEGACY_SESSIONS + NEW_SESSIONS} sessions; --repeats 1; width ${width}.\n`);
  process.stdout.write(`Old arm: ${oldDir}\nNew arm: ${newDir}\n`);

  for (let round = 1; round <= LEGACY_ROUNDS; round += 1) {
    const order = round % 2 === 1 ? [['old', oldDir], ['new', newDir]] : [['new', newDir], ['old', oldDir]];
    for (const [side, directory] of order) {
      const args = runArm(directory, LEGACY_REQUESTS, values.model, width);
      const status = runCommand(args, directory, dryRun, `Legacy round ${round} ${side}:`);
      if (status !== 0) failed += 1;
    }
  }

  if (dryRun) {
    process.stdout.write(`Conditional rerun step: for each legacy request losing 2 or more of its 4 initial runs, run it on both arms with --repeats ${RERUN_ROUNDS} --width ${width} --src <arm>/src <request>\n`);
  } else {
    const rerunNames = affectedRequests(oldDir, newDir);
    if (!rerunNames.length) {
      process.stdout.write('Conditional rerun step: none needed\n');
    } else {
      for (let index = 0; index < rerunNames.length; index += 1) {
        const name = rerunNames[index];
        const order = index % 2 === 0 ? [['old', oldDir], ['new', newDir]] : [['new', newDir], ['old', oldDir]];
        for (const [side, directory] of order) {
          const args = runArm(directory, [name], values.model, width, RERUN_ROUNDS);
          const status = runCommand(args, directory, false, `Rerun ${name} ${side}:`);
          if (status !== 0) failed += 1;
        }
      }
    }
  }

  for (let round = 1; round <= NEW_ROUNDS; round += 1) {
    const args = runArm(newDir, NEW_REQUESTS, values.model, width);
    const status = runCommand(args, newDir, dryRun, `New-only round ${round} new:`);
    if (status !== 0) failed += 1;
  }

  const summaryArgs = [path.join(newDir, 'trials', 'summary.js'), '--old', oldDir, '--new', newDir];
  process.stdout.write(`Summary: ${process.execPath} ${summaryArgs.map(quote).join(' ')}\n`);
  if (failed) {
    process.stderr.write(`${failed} arm/replay run(s) exited nonzero; inspect their result files before trusting the summary.\n`);
    return 1;
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`wording-trial: ${error.message}\n`);
  process.exitCode = 2;
}
