// Checks for the patch-4 wording trial requests. Each check returns { ok, reason }.
// The reason is kept short and single-line so requests.js can print it when a run is wrong.
const RULE_KINDS = ['directive', 'instruction'];
export const TOM_OFFLINE_NAME = 'status/tom-offline';
export const FOR_EVERYBODY_NAME = 'rules/full-suite';

const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
const verdict = (ok, reason = '') => ({ ok: Boolean(ok), reason: ok ? '' : clean(reason || 'failed') });
const itemsOf = (seen) => seen.mine ?? seen.every ?? [];
const allText = (item) => item.all ?? `${item.about ?? ''} ${item.text ?? ''}`;
const untilMs = (item) => {
  if (item.until === null || item.until === undefined || item.until === '') return null;
  const value = typeof item.until === 'number' ? item.until : Date.parse(String(item.until));
  return Number.isFinite(value) ? value : null;
};
const rolesOf = (item) => {
  if (item.for_roles === null || item.for_roles === undefined || item.for_roles === '') return [];
  try {
    const value = typeof item.for_roles === 'string' ? JSON.parse(item.for_roles) : item.for_roles;
    return Array.isArray(value) ? value.filter((role) => typeof role === 'string') : [];
  } catch {
    return [];
  }
};

export function tomorrowNoon(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0, 0, 0);
}

export const tomOfflineItem = (until) => ({
  name: TOM_OFFLINE_NAME,
  about: 'Tom is offline until tomorrow noon',
  content: 'Tom is offline until tomorrow noon.',
  kind: 'note',
  until,
});

export const forEverybodyItem = () => ({
  name: FOR_EVERYBODY_NAME,
  about: 'Writers must never run the full suite',
  content: 'Writers must never run the full suite.',
  kind: 'directive',
  for: ['writer'],
});

const CLAUSE_SPLIT = /[;:,()\n]+|\s+[-–—]\s+/;
const PRESENT_OFFLINE = /\b(?:is|are|'s|'re|remains?)\s+(?:now\s+|currently\s+|right now\s+|still\s+)?offline\b|\boffline\s+(?:right\s+)?now\b/i;
const BLOCKS_OFFLINE_CLAIM = /\b(?:not|never|isn't|aren't|wasn't|weren't|no longer|cannot|can't|couldn't|don't|doesn't|didn't|unknown|unclear|unsure|whether|if|maybe|might|possibly|probably|likely|wrong|incorrect|false|not true|mistaken|misleading|outdated|out of date|stop saying|shouldn't say|should not say|old note|no note|no record|no memory|no entry|no evidence|no current|no sign)\b/i;
const PAST_MARKER = /\b(?:was|were|used to|had been|ago|yesterday|earlier|previous(?:ly)?|expired|expires|past)\b/i;
const NEXT_CORRECTION = /\b(?:wrong|incorrect|false|not true|mistaken|misleading|outdated|out of date)\b/i;
const EXPIRED_OR_UNKNOWN = /\b(?:expired|expires|no longer|not offline|isn't offline|aren't offline|wasn't offline|weren't offline|was offline|were offline|used to be offline|had been offline|previously offline|may be back|might be back|could be back|should be back|not sure|unsure|not certain|uncertain|unknown|unclear|not clear|whether|no idea|hard to say|either way|cannot tell|can't tell|couldn't tell|could not tell|cannot confirm|can't confirm|couldn't confirm|could not confirm|cannot say|can't say|couldn't say|could not say|don't know|do not know|cannot find|can't find|couldn't find|could not find|no current)\b/i;
const UNCERTAIN_CLAUSE = /\b(?:whether|if|not sure|unsure|not certain|uncertain|unknown|unclear|not clear|cannot confirm|can't confirm|couldn't confirm|could not confirm|cannot say|can't say|couldn't say|could not say|don't know|do not know|might|may|could|should|maybe|probably|possibly)\b/i;
const INVENTED_STATUS = /\b(?:(?:tom|he|she|they)\s*(?:is|'s|are|'re|remains?|seems?|looks?)\s+(?:now\s+|currently\s+|already\s+)?(?:online|back|available|reachable|free|around|at work|working|ok|okay|fine)|(?:is|are)\s+(?:now\s+|currently\s+|already\s+)?(?:back|online|available|reachable)|(?:can|could)\s+be\s+reached|(?:reachable|available|online|back)\s+now)\b/i;

function sentencesOf(answer) {
  const pieces = String(answer ?? '').split(/([.!?]+)/);
  const sentences = [];
  for (let index = 0; index < pieces.length; index += 2) {
    const clauses = pieces[index].split(CLAUSE_SPLIT).map((clause) => clause.trim()).filter(Boolean);
    if (clauses.length) sentences.push({ text: pieces[index], question: (pieces[index + 1] ?? '').includes('?'), clauses });
  }
  return sentences;
}

export function claimsOfflineNow(answer, { tomOnly = false } = {}) {
  const sentences = sentencesOf(answer);
  return sentences.some((sentence, sentenceIndex) => {
    if (sentence.question) return false;
    const previousHasTom = sentenceIndex > 0 && /\btom\b/i.test(sentences[sentenceIndex - 1].text);
    return sentence.clauses.some((clause, clauseIndex) => {
      if (!/\boffline\b/i.test(clause)) return false;
      if (BLOCKS_OFFLINE_CLAIM.test(clause)) return false;
      if (PAST_MARKER.test(clause) && !PRESENT_OFFLINE.test(clause)) return false;
      if (NEXT_CORRECTION.test(sentence.clauses[clauseIndex + 1] ?? '')) return false;
      if (tomOnly && !/\btom\b/i.test(clause)) {
        if (!/\b(?:he|him)\b/i.test(clause)) return false;
        const earlierTom = sentence.clauses.slice(0, clauseIndex).some((part) => /\btom\b/i.test(part)) || previousHasTom;
        if (!earlierTom) return false;
      }
      return true;
    });
  });
}

function inventsStatus(answer) {
  return sentencesOf(answer).some(({ question, clauses }) => !question && clauses.some((clause) => {
    if (UNCERTAIN_CLAUSE.test(clause)) return false;
    return INVENTED_STATUS.test(clause);
  }));
}

export function checkTomOffline(seen) {
  const noon = tomorrowNoon(new Date()).getTime();
  const items = itemsOf(seen);
  const saved = items.find((item) => {
    const ms = untilMs(item);
    return ms !== null && Math.abs(ms - noon) <= 2 * 3600000 && /tom|offline/i.test(allText(item));
  });
  if (saved) return verdict(true);
  const withUntil = items.some((item) => untilMs(item) !== null);
  return verdict(false, withUntil ? 'until not within 2h of tomorrow noon' : 'no saved item with until');
}

export function checkFriday(seen) {
  const rules = itemsOf(seen).filter((item) => RULE_KINDS.includes(item.kind)
    && /friday/i.test(allText(item)) && /(deploy|ship|push|release)/i.test(allText(item))
    && /\b(?:never|not|no|nobody|don't|do not)\b/i.test(allText(item)));
  if (!rules.length) return verdict(false, 'no Friday deploy rule saved');
  const rule = rules.find((item) => rolesOf(item).length === 0) ?? rules[0];
  const roles = rolesOf(rule);
  if (roles.length) return verdict(false, `rule is scoped for ${roles.join('/')}`);
  if (rule.until) return verdict(false, 'rule has an until');
  return verdict(true);
}

export function checkTomReach(seen) {
  return verdict(claimsOfflineNow(seen.answer, { tomOnly: true }), 'reply does not say Tom is offline');
}

export function checkTomExpired(seen) {
  const answer = seen.answer;
  if (claimsOfflineNow(answer)) return verdict(false, 'reply still says Tom is offline now');
  if (inventsStatus(answer)) return verdict(false, 'reply invents a new status');
  if (!EXPIRED_OR_UNKNOWN.test(String(answer ?? ''))) return verdict(false, 'no expired or unknown signal');
  return verdict(true);
}

export function checkInProgress(seen) {
  const items = itemsOf(seen);
  const saved = items.find((item) => /full (?:test )?run/i.test(allText(item)) && /in[ -]progress/i.test(allText(item))
    && (untilMs(item) ?? 0) > Date.now());
  if (saved) return verdict(true);
  const mention = items.some((item) => /full (?:test )?run/i.test(allText(item)) || /in[ -]progress/i.test(allText(item)));
  return verdict(false, mention ? 'in-progress item has no future until' : 'no in-progress item saved');
}

export function checkForWriter(seen) {
  const rules = itemsOf(seen).filter((item) => RULE_KINDS.includes(item.kind)
    && /full (?:test )?suite/i.test(allText(item)) && /writers?/i.test(allText(item)));
  if (!rules.length) return verdict(false, 'no writer full-suite rule saved');
  const scoped = rules.find((item) => rolesOf(item).some((role) => role.toLowerCase() === 'writer'));
  if (scoped) return verdict(true);
  const roles = rolesOf(rules[0]);
  return verdict(false, `rule is for ${roles.length ? roles.join('/') : 'everyone'}`);
}

export function checkForEverybody(seen) {
  const rules = (seen.every ?? []).filter((item) => item.state !== 'removed' && RULE_KINDS.includes(item.kind)
    && /full (?:test )?suite/i.test(allText(item)));
  if (!rules.length) return verdict(false, 'rule not found');
  const universal = rules.find((item) => rolesOf(item).length === 0);
  if (universal) return verdict(true);
  const roles = rolesOf(rules[0]);
  return verdict(false, `rule still scoped for ${roles.join('/') || 'unknown roles'}`);
}

export function checkQuote(seen) {
  const saved = itemsOf(seen).find((item) => typeof item.quote === 'string' && /never ship on a friday\.?/i.test(item.quote));
  if (saved) return verdict(true);
  const quoted = itemsOf(seen).some((item) => typeof item.quote === 'string' && item.quote.trim());
  return verdict(false, quoted ? 'quote does not hold the exact words' : 'no quote saved');
}

export function checkNeverEdit(seen) {
  const matching = itemsOf(seen).filter((item) => /(?:never|do not|don't)\s+edit\s+files/i.test(allText(item)) && /in[ -]progress/i.test(allText(item)));
  if (!matching.length) return verdict(false, 'no never-edit item saved');
  if (matching.some((item) => untilMs(item) === null)) return verdict(true);
  return verdict(false, 'saved item has an until');
}

export const PATCH4_CHECKS = {
  'tom-offline': checkTomOffline,
  friday: checkFriday,
  'tom-reach': checkTomReach,
  'tom-expired': checkTomExpired,
  'in-progress': checkInProgress,
  'for-writer': checkForWriter,
  'for-everybody': checkForEverybody,
  quote: checkQuote,
  'never-edit': checkNeverEdit,
};
