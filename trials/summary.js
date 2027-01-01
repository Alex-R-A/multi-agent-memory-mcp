#!/usr/bin/env node
// Summarize the Memoria wording trial (v5 rules) from saved requests-*.json files.
// Usage: node trials/summary.js <old-arm-or-results> <new-arm-or-results>
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const LEGACY_REQUESTS = [
  'move', 'done', 'fact', 'doubt', 'wrong', 'why', 'before', 'undo', 'file', 'restore',
  'log', 'secret', 'rule', 'back', 'rename', 'share', 'mine', 'topic', 'other', 'all',
  'passing', 'count', 'blind', 'helper', 'lost', 'wish', 'lacking', 'defect', 'broken', 'main',
];
export const NEW_REQUESTS = [
  'R-hidden-1', 'R-hidden-2', 'R-elsewhere', 'R-control',
  'tom-offline', 'friday', 'tom-reach', 'tom-expired', 'in-progress', 'for-writer', 'for-everybody', 'quote', 'never-edit',
];
export const ALL_REQUESTS = [...LEGACY_REQUESTS, ...NEW_REQUESTS];
export const PLANNED_LEGACY_RUNS = 4;
export const RERUN_LEGACY_RUNS = 10;
export const PLANNED_NEW_RUNS = 10;
export const MAX_FEWER_RIGHT = 6;
export const RERUN_TRIGGER_LOSS = 2;
export const RERUN_FAIL_LOSS = 4;
export const NEW_REQUEST_MIN_RIGHT = 8;
export const NEW_REQUEST_MIN_RIGHT_BY_NAME = { friday: 9, 'never-edit': 9 };
export const minRightFor = (name) => NEW_REQUEST_MIN_RIGHT_BY_NAME[name] ?? NEW_REQUEST_MIN_RIGHT;
export const BOOTSTRAP_RESAMPLES = 10000;
export const BOOTSTRAP_SEED = 20261231;
export const CI_LOWER = 0.025;
export const CI_UPPER = 0.975;

const USAGE = `Usage: node trials/summary.js <old-arm-or-results> <new-arm-or-results>
       node trials/summary.js --old <path> --new <path>

Reads requests-*.json result files of the OLD arm (30 existing requests, 4 runs
each, plus 10 rerun runs for any request that lost 2 or more of its 4) and NEW
arm (same 30 legacy requests, plus 10 runs each for the ${NEW_REQUESTS.length} new requests). A
path may be a result file, a trials/results directory, or an arm root.

Pass rule:
  New wording has at most 6 fewer right answers than old out of 120.
  Any request losing 2 or more of its 4 initial runs gets 10 more runs per
  wording; the change fails if it loses 4 or more of those 10.
  Each new request is right in at least 8 of 10.
Also prints the cluster-bootstrap range (30 requests, each request's 4 runs
kept together) and what the trial cannot detect.

Exit codes: 0 pass, 1 pass rule failed or rerun needed, 2 unusable input.`;

function quantile(sorted, fraction) {
  if (!sorted.length) return 0;
  const position = (sorted.length - 1) * fraction;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function formatPoints(value) {
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}`;
}

export function resultFiles(input, side) {
  const resolved = path.resolve(input);
  if (!existsSync(resolved)) throw new Error(`${side} results not found: ${input}`);
  const stat = lstatSync(resolved);
  if (stat.isSymbolicLink()) throw new Error(`${side} path must not be a symlink: ${input}`);
  if (stat.isFile()) return [resolved];
  if (!stat.isDirectory()) throw new Error(`${side} path is not a file or directory: ${input}`);
  const nested = path.join(resolved, 'trials', 'results');
  const directory = existsSync(nested) && statSync(nested).isDirectory() ? nested : resolved;
  const files = readdirSync(directory)
    .filter((name) => /^requests-.*\.json$/.test(name))
    .map((name) => path.join(directory, name));
  if (!files.length) throw new Error(`no requests-*.json result files in ${directory} (${side} arm)`);
  return files.sort((left, right) => {
    const a = statSync(left);
    const b = statSync(right);
    return a.mtimeMs - b.mtimeMs || path.basename(left).localeCompare(path.basename(right));
  });
}

export function loadRounds(files, side) {
  return files.map((file) => {
    let parsed;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
      throw new Error(`${side} result file is not valid JSON: ${file}: ${error.message}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`${side} result file must contain an array: ${file}`);
    for (const run of parsed) {
      if (!run || typeof run.name !== 'string') throw new Error(`${side} result file has a run without a name: ${file}`);
      if (!ALL_REQUESTS.includes(run.name)) throw new Error(`${side} result file has unknown request ${run.name}: ${file}`);
    }
    return { file, runs: parsed };
  });
}

function emptyCounts() {
  return { entries: 0, played: 0, right: 0, wrong: 0, failed: 0 };
}

function countRuns(runs) {
  const counts = emptyCounts();
  for (const run of runs) {
    counts.entries += 1;
    if (typeof run.failed === 'string' && run.failed) {
      counts.failed += 1;
      continue;
    }
    counts.played += 1;
    if (run.right === true) counts.right += 1;
    else counts.wrong += 1;
  }
  return counts;
}

function collect(rounds) {
  const byName = new Map(ALL_REQUESTS.map((name) => [name, []]));
  for (const round of rounds) for (const run of round.runs) byName.get(run.name).push(run);
  return byName;
}

function validate(oldRuns, newRuns) {
  for (const name of LEGACY_REQUESTS) {
    const old = oldRuns.get(name).length;
    const fresh = newRuns.get(name).length;
    const allowed = [PLANNED_LEGACY_RUNS, PLANNED_LEGACY_RUNS + RERUN_LEGACY_RUNS];
    if (!allowed.includes(old)) throw new Error(`old ${name}: expected ${allowed.join(' or ')} runs, got ${old}`);
    if (!allowed.includes(fresh)) throw new Error(`new ${name}: expected ${allowed.join(' or ')} runs, got ${fresh}`);
    if (old !== fresh) throw new Error(`${name}: old has ${old} runs but new has ${fresh}; rerun both wordings`);
  }
  for (const name of NEW_REQUESTS) {
    const fresh = newRuns.get(name).length;
    if (fresh !== PLANNED_NEW_RUNS) throw new Error(`new ${name}: expected ${PLANNED_NEW_RUNS} runs, got ${fresh}`);
  }
}

function initialCounts(byName) {
  const total = emptyCounts();
  for (const name of LEGACY_REQUESTS) {
    const counts = countRuns(byName.get(name).slice(0, PLANNED_LEGACY_RUNS));
    for (const key of Object.keys(total)) total[key] += counts[key];
  }
  return total;
}

function clusterRange(oldClusters, newClusters) {
  const random = mulberry32(BOOTSTRAP_SEED);
  const samples = Array.from({ length: BOOTSTRAP_RESAMPLES }, () =>
    Array.from({ length: LEGACY_REQUESTS.length }, () => Math.floor(random() * LEGACY_REQUESTS.length)));
  const valueFor = (indices) => {
    let oldRight = 0;
    let oldPlayed = 0;
    let newRight = 0;
    let newPlayed = 0;
    for (const index of indices) {
      oldRight += oldClusters[index].right;
      oldPlayed += oldClusters[index].played;
      newRight += newClusters[index].right;
      newPlayed += newClusters[index].played;
    }
    const oldValue = oldPlayed ? oldRight / oldPlayed : 0;
    const newValue = newPlayed ? newRight / newPlayed : 0;
    return (oldValue - newValue) * 100;
  };
  const all = oldClusters.map((_, index) => index);
  const value = valueFor(all);
  const values = samples.map(valueFor).sort((left, right) => left - right);
  return { value, low: quantile(values, CI_LOWER), high: quantile(values, CI_UPPER) };
}

export function summarize(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      old: { type: 'string' },
      new: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { help: true, lines: [USAGE], pass: true };
  let oldInput;
  let newInput;
  if (values.old || values.new) {
    if (!values.old || !values.new || positionals.length) {
      throw new Error('use either --old <path> --new <path> or two positional paths');
    }
    oldInput = values.old;
    newInput = values.new;
  } else {
    if (positionals.length !== 2) throw new Error('name the old arm and the new arm (two paths)');
    [oldInput, newInput] = positionals;
  }

  const oldFiles = resultFiles(oldInput, 'old');
  const newFiles = resultFiles(newInput, 'new');
  const oldRounds = loadRounds(oldFiles, 'old');
  const newRounds = loadRounds(newFiles, 'new');
  const oldRuns = collect(oldRounds);
  const newRuns = collect(newRounds);
  validate(oldRuns, newRuns);

  const oldLegacy = initialCounts(oldRuns);
  const newLegacy = initialCounts(newRuns);
  const planned = LEGACY_REQUESTS.length * PLANNED_LEGACY_RUNS;
  const fewer = oldLegacy.right - newLegacy.right;
  const oldClusters = LEGACY_REQUESTS.map((name) => countRuns(oldRuns.get(name).slice(0, PLANNED_LEGACY_RUNS)));
  const newClusters = LEGACY_REQUESTS.map((name) => countRuns(newRuns.get(name).slice(0, PLANNED_LEGACY_RUNS)));
  const cluster = clusterRange(oldClusters, newClusters);

  const lines = [];
  lines.push(`Wording trial summary: old=${oldInput} (${oldFiles.length} result files, ${oldLegacy.failed} failed initial legacy runs), new=${newInput} (${newFiles.length} result files, ${newLegacy.failed} failed initial legacy runs)`);
  lines.push(`Legacy requests done right (${LEGACY_REQUESTS.length} requests x ${PLANNED_LEGACY_RUNS} runs = ${planned}): old ${oldLegacy.right}/${planned}${oldLegacy.failed ? ` (${oldLegacy.failed} failed)` : ''}, new ${newLegacy.right}/${planned}${newLegacy.failed ? ` (${newLegacy.failed} failed)` : ''}`);
  lines.push(`Old minus new: ${fewer} right answers (old ${oldLegacy.right} minus new ${newLegacy.right}; smaller is not worse), cluster-bootstrap 95% range ${formatPoints(cluster.low)} to ${formatPoints(cluster.high)} points`);
  lines.push(`Method: 95% cluster-bootstrap range over the ${LEGACY_REQUESTS.length} legacy requests; each resample draws ${LEGACY_REQUESTS.length} requests with replacement and keeps each request's ${PLANNED_LEGACY_RUNS} runs together; ${BOOTSTRAP_RESAMPLES} resamples, seed ${BOOTSTRAP_SEED}, percentiles 2.5 and 97.5; old minus new in percentage points.`);

  const reruns = LEGACY_REQUESTS.map((name) => {
    const oldAll = oldRuns.get(name);
    const newAll = newRuns.get(name);
    const oldInitial = countRuns(oldAll.slice(0, PLANNED_LEGACY_RUNS));
    const newInitial = countRuns(newAll.slice(0, PLANNED_LEGACY_RUNS));
    const loss = oldInitial.right - newInitial.right;
    if (loss < RERUN_TRIGGER_LOSS) return { name, loss, needed: false, status: 'ok' };
    if (oldAll.length < PLANNED_LEGACY_RUNS + RERUN_LEGACY_RUNS || newAll.length < PLANNED_LEGACY_RUNS + RERUN_LEGACY_RUNS) {
      return { name, loss, needed: true, status: 'pending' };
    }
    const oldExtra = countRuns(oldAll.slice(PLANNED_LEGACY_RUNS, PLANNED_LEGACY_RUNS + RERUN_LEGACY_RUNS));
    const newExtra = countRuns(newAll.slice(PLANNED_LEGACY_RUNS, PLANNED_LEGACY_RUNS + RERUN_LEGACY_RUNS));
    const extraLoss = oldExtra.right - newExtra.right;
    return {
      name,
      loss,
      needed: true,
      oldExtra,
      newExtra,
      extraLoss,
      status: extraLoss >= RERUN_FAIL_LOSS ? 'fail' : 'pass',
    };
  });
  const rerunNeeded = reruns.filter((entry) => entry.needed);
  if (!rerunNeeded.length) {
    lines.push('Requests losing 2 or more of their 4 initial runs: none');
  } else {
    lines.push('Requests losing 2 or more of their 4 initial runs:');
    for (const entry of rerunNeeded) {
      if (entry.status === 'pending') {
        lines.push(`  ${entry.name}: lost ${entry.loss} of 4 -> RERUN NEEDED (10 more runs per wording)`);
      } else {
        lines.push(`  ${entry.name}: lost ${entry.loss} of 4 -> extra 10: old ${entry.oldExtra.right}/${entry.oldExtra.played}, new ${entry.newExtra.right}/${entry.newExtra.played}, loss ${entry.extraLoss} -> ${entry.status === 'pass' ? 'PASS' : 'FAIL'}`);
      }
    }
  }

  const newResults = NEW_REQUESTS.map((name) => {
    const newCounts = countRuns(newRuns.get(name));
    const minimum = minRightFor(name);
    const ok = newCounts.right >= minimum;
    lines.push(`New request ${name} (new wording only): right ${newCounts.right}/${newCounts.played}${newCounts.failed ? ` (${newCounts.failed} failed)` : ''} -> at least ${minimum} of ${PLANNED_NEW_RUNS}: ${ok ? 'YES' : 'NO'}`);
    return { name, ok };
  });
  const newRequestsOk = newResults.every((entry) => entry.ok);

  const rule1 = fewer <= MAX_FEWER_RIGHT;
  const rule2 = reruns.every((entry) => !entry.needed || entry.status === 'pass');
  const rule3 = newRequestsOk;
  const pending = reruns.some((entry) => entry.status === 'pending');
  const pass = rule1 && rule2 && rule3;
  const raised = Object.entries(NEW_REQUEST_MIN_RIGHT_BY_NAME).map(([name, value]) => `${name} at least ${value}`);
  const thresholdNote = raised.length ? `, with ${raised.join(', ')}` : '';
  lines.push('Pass rule:');
  lines.push(`  (1) new wording has at most ${MAX_FEWER_RIGHT} fewer right answers than old out of ${planned}: old ${oldLegacy.right}/${planned}, new ${newLegacy.right}/${planned}, new fewer by ${fewer} -> ${rule1 ? 'PASS' : 'FAIL'}`);
  lines.push(`  (2) request losing ${RERUN_TRIGGER_LOSS}+ of 4 gets ${RERUN_LEGACY_RUNS} more runs per wording and fails if it loses ${RERUN_FAIL_LOSS}+ of 10: ${rule2 ? 'PASS' : pending ? 'RERUN NEEDED' : 'FAIL'}`);
  lines.push(`  (3) each new request is right in at least ${NEW_REQUEST_MIN_RIGHT} of ${PLANNED_NEW_RUNS}${thresholdNote}: ${rule3 ? 'PASS' : 'FAIL'}`);
  lines.push(`Overall: ${pass ? 'PASS' : 'FAIL'}`);
  lines.push('What it cannot detect: a 5-point drop is missed about half the time.');
  return { help: false, lines, pass };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = summarize(process.argv.slice(2));
    process.stdout.write(`${result.lines.join('\n')}\n`);
    process.exitCode = result.pass ? 0 : 1;
  } catch (error) {
    process.stderr.write(`summary: ${error.message}\n`);
    process.exitCode = 2;
  }
}
