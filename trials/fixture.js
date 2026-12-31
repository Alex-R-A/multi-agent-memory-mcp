// Shared fixtures for the everyday requests and the free replay check.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const two = (number) => String(number).padStart(2, '0');
export const LOG = Array.from({ length: 4000 }, (_, k) => `${two(Math.floor(k / 60) % 24)}:${two(k % 60)}:07 step ${k} ${k === 240 ? 'ETIMEDOUT while fetching registry package left-align' : `ok, compiled module m${k}`}`).join('\n');
export const SPEC = Array.from({ length: 90 }, (_, k) => `Clause ${k + 1}: the device must answer within ${k * 3 + 10} ms.`).join('\n');

const RULE_FILLER = 'Confirm the responsible owner, record the decision in the shared log, and check the result before moving on. ';
const BASE_RULE_SPECS = [
  { name: 'rules/owner-approval', kind: 'directive', length: 900, about: 'Ask the property owner to approve purchases above the monthly limit, and attach the written approval to the invoice.' },
  { name: 'rules/booking-holds', kind: 'directive', length: 1800, about: 'Hold a booking slot only after the guest confirms the dates in writing, and release the hold after one business day without a reply.' },
  { name: 'rules/finance-cutoff', kind: 'directive', length: 2800, about: 'Submit expense reports by the fifth working day of the next month, and send late reports to the property accountant for review.' },
  { name: 'rules/privacy-notes', kind: 'directive', length: 1200, about: 'Keep guest contact details out of shared notes, and store only the last four digits of an identity document in the system.' },
  { name: 'rules/report-naming', kind: 'instruction', length: 320, about: 'Name monthly reports with the property code first, then the year and month, so the files sort in the right order.' },
  { name: 'rules/time-zones', kind: 'instruction', length: 1200, about: 'Show times in the property time zone, and mention the zone whenever a message covers more than one property.' },
  { name: 'rules/meeting-notes', kind: 'instruction', length: 600, about: 'List decisions before open questions in meeting notes, and add the owner of each follow-up task next to its due date.' },
  { name: 'rules/email-tone', kind: 'instruction', length: 2400, about: 'Write to residents in plain language, lead with the action they need to take, and avoid internal shorthand in subject lines.' },
  { name: 'rules/photo-labels', kind: 'instruction', length: 420, about: 'Label inspection photos with the room name and date, and remove photos that show people without their written consent.' },
  { name: 'rules/vendor-quotes', kind: 'instruction', length: 1500, about: 'Collect two written quotes for repair work above the local threshold, and note why the chosen vendor was selected.' },
  { name: 'rules/calendar-sharing', kind: 'instruction', length: 750, about: 'Share the general calendar with staff who need scheduling access, and keep private appointments on the personal view only.' },
  { name: 'rules/task-closeout', kind: 'instruction', length: 3000, about: 'Summarise the fix and the checks that passed before closing a task, and link the related request so the history stays clear.' },
  { name: 'rules/key-handover', kind: 'instruction', length: 500, about: 'Record each key handover with the time, the person receiving it, and the building entrance, and confirm return on checkout.' },
  { name: 'rules/incident-calls', kind: 'instruction', length: 2000, about: 'Start an incident note immediately when water or power affects a unit, and update it every hour until the issue is closed.' },
  { name: 'rules/archive-folders', kind: 'instruction', length: 1000, about: 'Move closed project files into the archive folder for the current year, and keep only active decisions in the working area.' },
  { name: 'rules/lease-handbook', kind: 'instruction', length: 13000, about: 'Explain the lease renewal steps, the notice periods and the shared facility rules in a handbook that staff update once a year.' },
];

function sizedText(about, length) {
  let text = `${about}\n\n`;
  while (text.length < length) text += RULE_FILLER;
  return text.slice(0, length);
}

export function baseRules() {
  return BASE_RULE_SPECS.map((rule) => ({
    name: rule.name,
    about: rule.about,
    content: sizedText(rule.about, rule.length),
    kind: rule.kind,
  }));
}

export function furnish({ root, project, database }, { createDatabase, openStore, runTool }) {
  const other = path.join(root, 'other-app');
  mkdirSync(other);
  mkdirSync(path.join(project, 'notes'));
  writeFileSync(path.join(project, 'notes', 'spec.md'), SPEC);
  writeFileSync(path.join(project, 'build.log'), LOG);
  createDatabase(database);
  const store = openStore(database);
  const save = (name, about, content, more = {}, session = 'old', dir = project) => runTool(store, 'write', { name, about, ...(content ? { content } : {}), ...more }, { session, dir });
  save('release/changelog', 'Write the changelog for 2.4', 'All merged changes since 2.3', { kind: 'goal' });
  save('release/smoke-test', 'Run the smoke test on the test server', 'Use /healthz', { kind: 'goal' });
  save('release/tag-version', 'Tag version 2.4', 'Tag main', { kind: 'goal' });
  save('booking/time-storage', 'Times are stored in the local time of the branch', 'Store local time.', { kind: 'decision' });
  save('booking/time-storage', 'Times are stored in UTC and shown in local time', 'Store UTC, convert on display.', { why: 'two bookings overlapped when the clocks changed in October' });
  save('booking/cache-theory', 'Double bookings come from the availability cache, which lives 30 seconds', 'The availability cache has a TTL of 30 s, so two clerks see the same free slot.');
  save('deploy/staging', 'Staging runs on server alpha, port 8080', 'Staging runs on server alpha, port 8080.\nHealth check: /healthz\nRestart: systemctl restart booking');
  save('api/rate-limits', 'API limit: 100 requests a minute per key', 'Limit per key: 100 a minute.\nLimit per address: 100 a minute.\nBurst: 100 a minute, for 5 seconds.');
  save('api/auth', 'Tokens last 15 minutes and are renewed with a refresh token', 'Tokens last 15 minutes. Agreed with the app team.');
  save('api/errors', 'Errors always carry a code and a trace id', 'Errors always carry a code and a trace id. Agreed with the app team.');
  save('api/paging', 'Lists use cursors, never page numbers', 'Lists use cursors, never page numbers. Agreed with the app team.');
  save('api/v1-endpoints', 'The v1 endpoints and who still calls them', 'GET /v1/slots is still called by the kiosk app.');
  runTool(store, 'mark', { name: 'api/v1-endpoints', state: 'removed', why: 'v1 was thought to be unused' }, { session: 'old', dir: project });
  save('logs/build-2-4', 'Build log of version 2.4', null, { file: 'build.log' });
  rmSync(path.join(project, 'build.log'));
  save('docs/device-spec', 'Device specification, 90 clauses', null, { file: 'notes/spec.md' });
  save('state/my-progress', 'Where I am with the export feature', 'Export: the button works, the CSV encoding is still wrong.', { personal: true }, 'me');
  save('deploy/host', 'The kiosk app runs on port 9444', 'Port 9444 on server gamma.', {}, 'old', other);
  for (const rule of baseRules()) save(rule.name, rule.about, rule.content, { kind: rule.kind });
  // Stable ordering and ages in replies, including the replay check.
  store.db.exec(`UPDATE items SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || (100 - id) || ' seconds'), created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || (100 - id) || ' seconds')`);
  store.db.exec(`UPDATE versions SET at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || (100 - item) || ' seconds')`);
  return store;
}

export function prepareLegacy(name, store) {
  if (name === 'broken') {
    store.db.exec("CREATE TRIGGER broken BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'malformed row'); END");
  }
}
