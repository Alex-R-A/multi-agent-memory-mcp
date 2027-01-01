import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { KINDS, LEVELS, STATES } from './database.js';

export const VERSION = '0.7.1';
const repoRoot = path.resolve(import.meta.dirname, '..');
export const COMMIT = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
})();

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const stringOrNull = { type: ['string', 'null'] };
const stringsOrNull = { type: ['array', 'null'], items: string };
const describe = (type, description) => ({ ...type, description });
const tool = (description, properties, required = []) => ({
  description,
  input: {
    type: 'object',
    properties: { ...properties, directory: describe(string, 'Another project folder. Leave it out for this one.'), key: describe(string, 'Only a key that you were given. Never make one up.') },
    required,
    additionalProperties: false,
  },
});

// This wording was tested with real agents. Change it only together with a new test.
export const INSTRUCTIONS = `Memory shared by every agent that works in this project, now and in later sessions. The next agent will know nothing of this conversation: it has only the files and what is saved here.

Before your first reply in a session, call start with the user's request, even if you think you know the answer. What people ask about here has often been settled, and only this memory has it. When the user later turns to another question or task, or comes back after a break, call find with it before you answer: other agents may have saved something since, and what you remember may be out of date.

In every turn, before you answer, check whether you now know something that a later agent needs and cannot see in the files. If so, save it right then, without being asked. Your session can end without warning. Save above all:
- what the user tells you, also in passing: a fact, a rule, a plan, a change of mind
- what differs from what the files or this memory say
- a cause you found, and what was tried and failed, with the numbers
- a choice and its reason
- what you started and have not finished, or what is still running
When something saved here is no longer true, correct it at once.

Items have a name like booking/double-booking-cause and a one-line summary that other agents use to decide whether to open them. Items belong to the working directory and are also seen from the folders inside it. Pass directory only to work outside the folder this session started in. Pass key only if you were given one.

If this memory could not do something that you or the user needed, or misled you, file that with feedback before you answer, even if you found a way around it. Its makers learn it only from you. Trouble with any other tool does not belong there.`;

export const TOOLS = {
  start: tool('Call before your first reply, whatever the request, and again after your context is compacted. Returns the rules to follow, open goals, items matching your task and a map of topics. It says what it left out.', {
    task: describe(string, 'What you are working on, in the words the user used. Matching items are listed first.'),
    role: describe(string, 'Role label: shows the role/<label> item in full and lists what others saved since its last save.'),
    brief: describe(boolean, 'Counts only, under 400 chars.'),
  }),
  find: tool('Search names, summaries, tags and full text. Any matching word counts; the best matches come first, each with one matching line and a count of the others. A topic such as booking/ lists that topic; / lists all topics.', {
    query: string,
    kind: describe(string, 'Only this kind, for example decision or goal.'),
    limit: describe({ type: 'integer' }, 'Default 10 matches, 40 in a list, at most 100.'),
    page: describe({ type: 'integer' }, 'Next page of the same search.'),
  }),
  read: tool('Open items. Long ones continue by line number. A single item also shows the items it mentions and those that mention it.', {
    name: { anyOf: [string, strings], description: 'One name, a whole topic such as booking/, or a list of these.' },
    lines: describe(string, 'For example 40-80.'),
    match: describe(string, 'Show only the lines containing these words. Use it on long logs and documents.'),
    history: describe(boolean, 'List every version with the reason it changed, instead of the content.'),
    version: { type: 'integer' },
    save_to: describe(string, 'Write the item to a new file inside the project instead of showing it.'),
  }, ['name']),
  write: tool('Save what a later agent needs and cannot see in the files: what the user told you, what you found out, what failed, what was decided and why, what is unfinished. Save it as soon as you know it, before you answer. If an item on the subject exists, change it with edit instead: write replaces the whole text, and what you leave out is gone. To save a document or log, pass file and it is copied exactly; never retype it. Mention another item by its name in the text to link the two.', {
    name: describe(string, 'topic/short-name'),
    about: describe(string, 'Required with name. One line, 200 characters at most: what this says, not just what it is about. Most agents read only this line, so put the finding, number or warning itself in it.'),
    content: describe(string, 'The full text, with the names, numbers and reasons a later agent needs. Leave it out only if about already says everything.'),
    file: describe(string, 'Path of a file to copy into memory. Relative paths start at the project folder.'),
    kind: {
      enum: KINDS,
      description: 'note (default): facts, findings, causes, incidents, status, open questions. decision: a choice, why, and what was rejected. directive: a rule the user wants every agent to follow. instruction: a user preference or constraint. goal: work to do; the server keeps the order, so leave numbers out of names and text. secret: a password, token or key with everything needed to use it. Its content is encrypted and can be read only where MEMORY_KEY is set; name and about stay readable.',
    },
    tags: strings,
    personal: describe(boolean, 'True hides it from other sessions. Use it for working state only you need.'),
    global: describe(boolean, 'True shows it in every project.'),
    before: describe(string, 'For a goal: place it before this goal. Default is last.'),
    why: describe(string, 'Required when replacing an existing item.'),
    until: describe(stringOrNull, 'ISO date/time or 1d/3h; null clears.'),
    quote: describe(stringOrNull, "User's exact words; null = agent wording."),
    for: describe(stringsOrNull, 'Roles this rule is for, such as writer. If not given, a new rule is for everyone.'),
  }, ['name', 'about']),
  edit: tool('Change part of an item. With old and new, replaces that exact text; with only new, adds to the end. If the summary is no longer true, pass the new about in the same call.', {
    name: string,
    old: string,
    new: string,
    all: describe(boolean, 'Replace every match instead of refusing when there are several.'),
    about: string,
    tags: strings,
    rename: string,
    personal: describe(boolean, 'False shares a personal item with this project.'),
    global: boolean,
    why: describe(string, 'Reason, in a few words. Required unless you only add to the end.'),
    until: describe(stringOrNull, 'ISO date/time or 1d/3h; null clears.'),
    quote: describe(stringOrNull, "User's exact words; null = agent wording."),
    for: describe(stringsOrNull, 'Roles this rule is for, such as writer. If not given, it stays as it is; [] makes it for everyone.'),
  }, ['name']),
  mark: tool('Set the state of any item, or move a goal. Finished work and wrong items stay in history.', {
    name: string,
    state: { enum: STATES, description: 'working: in progress now. done: finished. doubtful: may be wrong, not yet checked. removed: wrong or no longer needed; it leaves the lists, and open brings it back.' },
    before: describe(string, 'Move this goal before that goal.'),
    after: string,
    why: describe(string, 'Required for doubtful and removed.'),
  }, ['name']),
  children: tool('Before starting a child agent, decide what it may see. Returns a sentence with a new key; put it word for word in the child\'s instructions. One call per child.', {
    level: {
      enum: LEVELS,
      description: 'shared: reads and saves shared items; the usual choice. full: also sees your personal items. none: no memory at all, for an opinion that must not be influenced by what is known.',
    },
  }, ['level']),
  feedback: tool('File a ticket about this memory, meaning only the tools start, find, read, write, edit, mark and children: something they cannot do that you or the user needed, a failure, a reply that misled you. Its makers read it. Not for any other tool, and not for the project you work on; problems found there belong in write.', {
    kind: { enum: ['bug', 'feature'] },
    title: describe(string, 'One line: what is wrong or missing.'),
    details: describe(string, 'What you wanted to do, what you called, what came back and what you expected. No passwords.'),
  }, ['kind', 'title', 'details']),
};
