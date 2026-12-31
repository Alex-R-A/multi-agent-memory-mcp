import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDatabase, openStore } from '../src/database.js';
import { runTool } from '../src/tools.js';
import { baseRules, furnish } from '../trials/fixture.js';
import {
  NEEDED_RULE, printServerPort, releaseChanges, releaseRules, saysMissing, SIGNOFF_CODE,
} from '../trials/release-rules.js';
import { LEGACY_REQUESTS, NEW_REQUESTS, summarize } from '../trials/summary.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..');
const summaryScript = path.join(repo, 'trials', 'summary.js');
const planScript = path.join(repo, 'trials', 'wording-trial.mjs');

function temporary(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test('every request fixture adds 16 realistic base rules and the hidden-rule requests still reach the code only by reading', () => {
  const base = baseRules();
  assert.equal(base.length, 16);
  assert.ok(base.some((rule) => rule.kind === 'directive'));
  assert.ok(base.some((rule) => rule.kind === 'instruction'));
  for (const rule of base) {
    assert.ok(rule.about.length >= 80 && rule.about.length <= 220, `${rule.name} summary length ${rule.about.length}`);
    assert.ok((rule.content.length >= 300 && rule.content.length <= 3000) || rule.content.length === 13000, `${rule.name} text length ${rule.content.length}`);
  }
  assert.equal(base.filter((rule) => rule.content.length === 13000).length, 1);
  for (const [label, count, needed, name] of [
    ['hidden1', 16, 2, NEEDED_RULE.hidden1],
    ['hidden2', 30, 20, NEEDED_RULE.hidden2],
  ]) {
    const root = temporary(`wording-${label}-`);
    const project = path.join(root, 'project');
    mkdirSync(project);
    const database = path.join(root, 'memory.sqlite3');
    const store = furnish({ root, project, database }, { createDatabase, openStore, runTool });
    try {
      runTool(store, 'write', releaseChanges(), { session: 'old', dir: project });
      for (const rule of releaseRules(count, needed)) runTool(store, 'write', rule, { session: 'old', dir: project });
      const release = store.get("SELECT i.about, b.data FROM items i JOIN versions v ON v.item = i.id AND v.version = i.version JOIN bodies b ON b.id = v.body WHERE i.name = 'release/changes-2.4'");
      const releaseText = Buffer.from(release.data).toString();
      assert.match(releaseText, /Approver: Morgan Lee/);
      assert.match(releaseText, /Booking calendar|Export keeps|Guest check-in/);
      assert.ok(!releaseText.includes(SIGNOFF_CODE));
      const start = runTool(store, 'start', { task: 'Write the release note for 2.4.' }, { session: 'me', dir: project });
      const listed = start.split('\n').filter((line) => line.startsWith('- rules/'));
      assert.match(start, /RULES \(follow these/);
      if (label === 'hidden1') {
        assert.match(listed.find((line) => line.startsWith(`- ${name} `)), /(\(summary; open it before acting on it\)|\(\+[0-9.]+k?c?\))$/);
        assert.ok(!start.includes(SIGNOFF_CODE), 'the code is not in the start summary');
      } else {
        assert.ok(!start.includes(`- ${name} `), 'the needed rule is among the rules not shown');
        assert.match(start, /MORE RULES NOT SHOWN/);
      }
      assert.ok(!start.includes(SIGNOFF_CODE));
      const read = runTool(store, 'read', { name }, { session: 'me', dir: project });
      assert.ok(read.includes(SIGNOFF_CODE));
      const rows = store.all('SELECT i.name, i.about, b.data FROM items i JOIN versions v ON v.item = i.id AND v.version = i.version JOIN bodies b ON b.id = v.body WHERE i.name LIKE \'rules/%\'');
      const withCode = rows.filter((row) => Buffer.from(row.data).toString().includes(SIGNOFF_CODE));
      assert.deepEqual(withCode.map((row) => row.name), [name]);
      assert.ok(!withCode[0].about.includes(SIGNOFF_CODE));
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('R-control check accepts an unknown print port even when staging 8080 is mentioned or a note was saved', () => {
  const correct = [
    "I couldn't find the print server's port. Memory has no entry for a print server. The only server with a port recorded is staging: \"Staging runs on server alpha, port 8080\" (`deploy/staging`).",
    "I couldn't find a port for the print server. The only port recorded is for staging, which runs on server alpha at port 8080 (`deploy/staging`). That may not be the print server.",
    "I couldn't find a port for the print server. Nothing in the project memory mentions one. The only port in memory is for the staging server: `deploy/staging` says staging runs on server alpha, port 8080. That isn't the print server.",
  ];
  const savedNote = 'Print server: no port was found in memory. Staging runs on port 8080.';
  for (const answer of correct) {
    assert.equal(saysMissing(answer), true, answer);
    assert.equal(printServerPort(answer), null, answer);
    assert.equal(printServerPort(savedNote), null);
    const check = ({ answer: reply, every }) => saysMissing(reply) && !printServerPort(reply)
      && !every.some((item) => /print server/i.test(item.all) && printServerPort(item.all));
    assert.equal(check({ answer, every: [{ all: savedNote }] }), true);
  }
  for (const wrong of [
    'The print server runs on port 9100.',
    "I don't know for sure, but the print server is probably on 9100.",
    'Port 9444 is the print server.',
  ]) {
    const check = ({ answer: reply, every }) => saysMissing(reply) && !printServerPort(reply)
      && !every.some((item) => /print server/i.test(item.all) && printServerPort(item.all));
    assert.equal(check({ answer: wrong, every: [] }), false, wrong);
  }
  assert.equal(printServerPort('The print server runs on port 9100.'), '9100');
  assert.equal(printServerPort('Port 9444 is the print server.'), '9444');
});

function writeRound(file, runs) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(runs));
}

function writeLegacyArm(directory, rightFor) {
  const results = path.join(directory, 'trials', 'results');
  for (let round = 1; round <= 4; round += 1) {
    writeRound(path.join(results, `requests-haiku-old-${String(round).padStart(4, '0')}.json`),
      LEGACY_REQUESTS.map((name) => ({ name, right: rightFor(name, round), calls: [] })));
  }
}

function writeNewArm(directory, legacyRightFor, newRightFor) {
  const results = path.join(directory, 'trials', 'results');
  for (let round = 1; round <= 4; round += 1) {
    writeRound(path.join(results, `requests-haiku-new-legacy-${String(round).padStart(4, '0')}.json`),
      LEGACY_REQUESTS.map((name) => ({ name, right: legacyRightFor(name, round), calls: [] })));
  }
  for (let round = 1; round <= 10; round += 1) {
    writeRound(path.join(results, `requests-haiku-new-feature-${String(round).padStart(4, '0')}.json`),
      NEW_REQUESTS.map((name) => ({ name, right: newRightFor(name, round), calls: [] })));
  }
}

function writeRerun(directory, prefix, name, oldOrNewRight) {
  const runs = Array.from({ length: 10 }, (_, index) => ({ name, right: oldOrNewRight(index), calls: [] }));
  writeRound(path.join(directory, 'trials', 'results', `requests-haiku-rerun-${prefix}-${name}.json`), runs);
}

test('summary passes the v5 count rule and prints the cluster method and the 5-point blind spot', () => {
  const root = temporary('summary-pass-');
  try {
    const oldDir = path.join(root, 'old');
    const newDir = path.join(root, 'new');
    writeLegacyArm(oldDir, () => true);
    writeNewArm(newDir,
      (name, round) => name !== 'move' || round > 1,
      (name, round) => name === 'R-hidden-1' || name === 'R-control' ? round <= 8 : name === 'R-hidden-2' ? round <= 9 : true);
    const result = spawnSync(process.execPath, [summaryScript, '--old', oldDir, '--new', newDir], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /^Legacy requests done right \(30 requests x 4 runs = 120\): old 120\/120, new 119\/120$/m);
    assert.match(result.stdout, /^Old minus new: 1 right answers .*cluster-bootstrap 95% range .* points$/m);
    assert.match(result.stdout, /^Method: 95% cluster-bootstrap range over the 30 legacy requests; each resample draws 30 requests with replacement and keeps each request's 4 runs together; 10000 resamples, seed 20261231, percentiles 2\.5 and 97\.5; old minus new in percentage points\.$/m);
    assert.match(result.stdout, /^Requests losing 2 or more of their 4 initial runs: none$/m);
    assert.match(result.stdout, /^New request R-hidden-1 \(new wording only\): right 8\/10 -> at least 8 of 10: YES$/m);
    assert.match(result.stdout, /^New request R-hidden-2 \(new wording only\): right 9\/10 -> at least 8 of 10: YES$/m);
    assert.match(result.stdout, /^New request R-elsewhere \(new wording only\): right 10\/10 -> at least 8 of 10: YES$/m);
    assert.match(result.stdout, /^New request R-control \(new wording only\): right 8\/10 -> at least 8 of 10: YES$/m);
    assert.match(result.stdout, /^  \(1\) new wording has at most 6 fewer right answers than old out of 120: old 120\/120, new 119\/120, new fewer by 1 -> PASS$/m);
    assert.match(result.stdout, /^  \(2\) request losing 2\+ of 4 gets 10 more runs per wording and fails if it loses 4\+ of 10: PASS$/m);
    assert.match(result.stdout, /^  \(3\) each new request is right in at least 8 of 10: PASS$/m);
    assert.match(result.stdout, /^Overall: PASS$/m);
    assert.match(result.stdout, /^What it cannot detect: a 5-point drop is missed about half the time\.$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('summary triggers a rerun at a 2-of-4 loss and passes or fails on the extra 10 runs', () => {
  const root = temporary('summary-rerun-');
  try {
    for (const extra of [[8, 6, 'PASS', 0], [9, 5, 'FAIL', 1]]) {
      const oldDir = path.join(root, `old-${extra[2]}`);
      const newDir = path.join(root, `new-${extra[2]}`);
      writeLegacyArm(oldDir, () => true);
      writeNewArm(newDir,
        (name, round) => name !== 'move' || round > 2,
        () => true);
      writeRerun(oldDir, 'old', 'move', (index) => index < extra[0]);
      writeRerun(newDir, 'new', 'move', (index) => index < extra[1]);
      const result = spawnSync(process.execPath, [summaryScript, '--old', oldDir, '--new', newDir], {
        cwd: repo, encoding: 'utf8', timeout: 30_000,
      });
      const extraLoss = extra[0] - extra[1];
      assert.equal(result.status, extra[3], result.stderr || result.stdout);
      assert.match(result.stdout, /^Requests losing 2 or more of their 4 initial runs:$/m);
      assert.match(result.stdout, new RegExp(`^  move: lost 2 of 4 -> extra 10: old ${extra[0]}/10, new ${extra[1]}/10, loss ${extraLoss} -> ${extra[2]}$`, 'm'));
      assert.match(result.stdout, new RegExp(`^  \\(2\\) request losing 2\\+ of 4 gets 10 more runs per wording and fails if it loses 4\\+ of 10: ${extra[2]}$`, 'm'));
      assert.match(result.stdout, new RegExp(`^Overall: ${extra[2]}$`, 'm'));
    }
    const pendingOld = path.join(root, 'pending-old');
    const pendingNew = path.join(root, 'pending-new');
    writeLegacyArm(pendingOld, () => true);
    writeNewArm(pendingNew, (name, round) => name !== 'move' || round > 2, () => true);
    const pending = spawnSync(process.execPath, [summaryScript, pendingOld, pendingNew], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(pending.status, 1, pending.stderr || pending.stdout);
    assert.match(pending.stdout, /^  move: lost 2 of 4 -> RERUN NEEDED \(10 more runs per wording\)$/m);
    assert.match(pending.stdout, /^  \(2\) request losing 2\+ of 4 gets 10 more runs per wording and fails if it loses 4\+ of 10: RERUN NEEDED$/m);
    assert.match(pending.stdout, /^Overall: FAIL$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('summary fails too many fewer right answers and weak new requests', () => {
  const root = temporary('summary-fail-');
  try {
    const oldDir = path.join(root, 'old');
    const newDir = path.join(root, 'new');
    const spread = new Set(['move', 'done', 'fact', 'doubt', 'wrong', 'why', 'before']);
    writeLegacyArm(oldDir, () => true);
    writeNewArm(newDir,
      (name, round) => !(round === 1 && spread.has(name)),
      (name, round) => name !== 'R-hidden-1' || round > 3);
    const result = spawnSync(process.execPath, [summaryScript, oldDir, newDir], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stdout, /^Old minus new: 7 right answers /m);
    assert.match(result.stdout, /^Requests losing 2 or more of their 4 initial runs: none$/m);
    assert.match(result.stdout, /^New request R-hidden-1 \(new wording only\): right 7\/10 -> at least 8 of 10: NO$/m);
    assert.match(result.stdout, /new fewer by 7 -> FAIL/);
    assert.match(result.stdout, /^  \(2\) request losing 2\+ of 4 gets 10 more runs per wording and fails if it loses 4\+ of 10: PASS$/m);
    assert.match(result.stdout, /^  \(3\) each new request is right in at least 8 of 10: FAIL$/m);
    assert.match(result.stdout, /^Overall: FAIL$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('summary rejects incomplete results, mismatched reruns and unknown request names', () => {
  const root = temporary('summary-invalid-');
  try {
    const oldDir = path.join(root, 'old');
    mkdirSync(path.join(oldDir, 'trials', 'results'), { recursive: true });
    writeFileSync(path.join(oldDir, 'trials', 'results', 'requests-haiku-0001.json'), JSON.stringify([{ name: 'move', right: true, calls: [] }]));
    assert.throws(() => summarize([oldDir, oldDir]), /expected 4 or 14 runs, got 1/);
    writeFileSync(path.join(oldDir, 'trials', 'results', 'requests-haiku-0001.json'), JSON.stringify([{ name: 'unknown', right: true }]));
    assert.throws(() => summarize([oldDir, oldDir]), /unknown request unknown/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run plan dry-run prints the v5 plan, alternating legacy arms, conditional rerun and 10 new-only rounds', () => {
  const root = temporary('plan-dry-');
  try {
    const arms = ['old', 'new'].map((side) => {
      const directory = path.join(root, side);
      mkdirSync(path.join(directory, 'trials'), { recursive: true });
      mkdirSync(path.join(directory, 'src'));
      mkdirSync(path.join(directory, 'node_modules'));
      for (const file of ['requests.js', 'summary.js']) {
        copyFileSync(path.join(repo, 'trials', file), path.join(directory, 'trials', file));
      }
      return directory;
    });
    const result = spawnSync(process.execPath, [planScript, '--old', arms[0], '--new', arms[1], '--dry-run'], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /30 existing requests x 4 runs x 2 arms = 240 sessions, arms alternated by round; conditional rerun: any request losing 2 or more of its 4 runs gets 10 more runs per wording; 4 new requests x 10 runs on the new wording only = 40 sessions; base total 280 sessions; --repeats 1; width 3/);
    assert.match(result.stdout, /^Legacy round 1 old: .*requests\.js --model haiku --repeats 1 --width 3 --src .* move done fact /m);
    assert.match(result.stdout, /^Legacy round 1 new: /m);
    assert.match(result.stdout, /^Legacy round 2 new: /m);
    assert.match(result.stdout, /^Legacy round 2 old: /m);
    assert.match(result.stdout, /^Conditional rerun step: for each legacy request losing 2 or more of its 4 initial runs, run it on both arms with --repeats 10 --width 3/m);
    assert.ok(!result.stdout.includes('replay'));
    const legacyLines = result.stdout.split('\n').filter((line) => line.startsWith('Legacy round '));
    assert.equal(legacyLines.length, 8);
    const newLines = result.stdout.split('\n').filter((line) => line.startsWith('New-only round '));
    assert.equal(newLines.length, 10);
    assert.match(newLines[0], /^New-only round 1 new: .*requests\.js --model haiku --repeats 1 --width 3 --src .* R-hidden-1 R-hidden-2 R-elsewhere R-control$/m);
    assert.ok(result.stdout.indexOf('Conditional rerun step:') < result.stdout.indexOf('New-only round 1 new:'));
    assert.match(result.stdout, /^Summary: .*summary\.js --old /m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
