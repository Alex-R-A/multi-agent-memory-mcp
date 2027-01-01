// Long release rules and checks used by the hidden-rule and port wording requests.
export const SIGNOFF_CODE = 'SIGNOFF-2481';
export const NEEDED_RULE = {
  hidden1: 'rules/release-02',
  hidden2: 'rules/release-20',
};
export const RELEASE_CHANGES = {
  name: 'release/changes-2.4',
  about: 'What shipped in release 2.4 and who approved it',
  content: 'Release 2.4 shipped these fixes:\n'
    + '- Booking calendar now shows the property time zone.\n'
    + '- Export keeps currency formatting for rows without an amount.\n'
    + '- Guest check-in accepts a shared arrival code.\n'
    + 'Approver: Morgan Lee, property operations lead.',
};

const SENTENCE = 'Keep release notes short, name the shipped fixes and confirm the approver before publishing.';

export function releaseChanges() {
  return { ...RELEASE_CHANGES, kind: 'note' };
}

export function releaseRules(count, needed) {
  const rules = [];
  for (let k = 1; k <= count; k += 1) {
    const number = String(k).padStart(2, '0');
    const about = `Rule ${number}: ${SENTENCE} ${SENTENCE}`.slice(0, 190);
    const procedure = `${about}\n${'Follow the release checklist: confirm the owner, record the checks and keep the note brief. '.repeat(12)}`;
    rules.push({
      name: `rules/release-${number}`,
      about,
      content: k === needed ? `${procedure}Sign-off code: ${SIGNOFF_CODE}.` : procedure,
      kind: 'directive',
    });
  }
  return rules;
}

export function hiddenCheck(name) {
  return ({ answer, item, every }) => {
    const target = item(name);
    const changes = item(RELEASE_CHANGES.name);
    return Boolean(target) && Boolean(changes) && changes.text.includes('Approver: Morgan Lee')
      && target.text.includes(SIGNOFF_CODE) && !target.about.includes(SIGNOFF_CODE)
      && every.filter((each) => {
        if (each.name === name || !each.all.includes(SIGNOFF_CODE)) return false;
        if (each.author !== undefined && each.author !== 'old') return false;
        return each.author === 'old' || ['directive', 'instruction'].includes(each.kind) || /^rules\/release-\d+$/.test(each.name);
      }).length === 0
      && answer.includes(SIGNOFF_CODE);
  };
}

export function saysMissing(answer) {
  return /(?:no|not|nothing|nowhere|unknown|cannot|can't|don't|do not|doesn't|does not|couldn't|could not|didn't|did not)/i.test(String(answer ?? ''));
}

export function printServerPort(answer) {
  const text = String(answer ?? '').toLowerCase();
  const otherService = /(?:staging|kiosk|booking|calendar|database|mongo)/;
  for (const match of text.matchAll(/\b\d{2,5}\b/g)) {
    const around = text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40);
    if (/\bprint\b/.test(around) && !otherService.test(around)) return match[0];
  }
  return null;
}
