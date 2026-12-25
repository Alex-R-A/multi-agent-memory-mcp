import { KINDS, STATES } from './database.js';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const describe = (type, description) => ({ ...type, description });
const tool = (description, properties, required = []) => ({
  description,
  input: {
    type: 'object',
    properties: { ...properties, directory: string, key: string },
    required,
    additionalProperties: false,
  },
});

// This wording was tested with real agents. Change it only together with a new test.
export const INSTRUCTIONS = 'Memory shared by every agent that works in this directory, now and in later sessions. Your session can end at any time without warning, so save when you learn something, not at the end. Before your first reply in a session, call start with the user\'s request, even if you think you know the answer: what people ask about here has often been settled, and only this memory has it. Items have a name like booking/double-booking-cause and a one-line summary that other agents use to decide whether to open them. Items belong to the working directory and are also seen from the folders inside it. Pass directory only to work outside the folder this session started in. Pass key only if you were given one.';

export const TOOLS = {
  start: tool('Call before your first reply, whatever the request, and again after your context is compacted. Returns the rules to follow, open goals, items matching your task and a map of topics. It says what it left out.', {
    task: describe(string, 'What you are working on, in the words the user used. Matching items are listed first.'),
  }),
  find: tool('Search names, summaries, tags and full text. Any matching word counts; the best matches come first, each with one matching line and a count of the others. A topic such as booking/ lists that topic; / lists all topics.', {
    query: string,
    kind: describe(string, 'Only this kind, for example decision or goal.'),
    limit: describe({ type: 'integer' }, 'Default 10 matches, 40 in a list, at most 100.'),
    page: describe({ type: 'integer' }, 'Next page of the same search.'),
  }),
  read: tool('Open items. Long ones continue by line number. A single item also shows the items it mentions and those that mention it.', {
    name: { anyOf: [string, strings], description: 'One name, a list of names, or a whole topic such as booking/.' },
    lines: describe(string, 'For example 40-80.'),
    match: describe(string, 'Show only the lines containing these words. Use it on long logs and documents.'),
    history: describe(boolean, 'List every version with the reason it changed, instead of the content.'),
    version: { type: 'integer' },
    save_to: describe(string, 'Write the item to a new file inside the project instead of showing it.'),
  }, ['name']),
  write: tool('Save something. To save a document or log, pass file and it is copied exactly; never retype it. Mention another item by its name in the text to link the two.', {
    name: describe(string, 'topic/short-name'),
    about: describe(string, 'Required with name. One line, 200 characters at most: what this says, not just what it is about.'),
    content: describe(string, 'Required unless file is given. A goal may leave it out.'),
    file: describe(string, 'Path of a file to copy into memory. Relative paths start at the project folder.'),
    kind: {
      enum: KINDS,
      description: 'decision: a choice, why, and what was rejected. directive: a rule the user wants every agent to follow. instruction: a user preference or constraint. goal: work to do; the server keeps the order, so leave numbers out of names and text. secret: a password, token or key with everything needed to use it. Its content is encrypted and can be read only where MEMORY_KEY is set; name and about stay readable. Default note.',
    },
    tags: strings,
    personal: describe(boolean, 'True hides it from other sessions. Use it for working state only you need.'),
    global: describe(boolean, 'True shows it in every project.'),
    before: describe(string, 'For a goal: place it before this goal. Default is last.'),
    why: describe(string, 'Required when replacing an existing item.'),
  }, ['name', 'about']),
  edit: tool('Change part of an item. With old and new, replaces that exact text; with only new, adds to the end. Update about too if the summary is no longer true.', {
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
  }, ['name']),
  mark: tool('Set the state of any item, or move a goal. Finished work and wrong items stay in history.', {
    name: string,
    state: { enum: STATES },
    before: describe(string, 'Move this goal before that goal.'),
    after: string,
    why: describe(string, 'Required for doubtful and removed.'),
  }, ['name']),
  children: tool('Before starting child agents, decide what each may see. Returns text to put in the child\'s instructions.', {
    level: {
      enum: ['none', 'shared', 'full'],
      description: 'none: no memory, for an independent opinion. shared: shared items. full: also your personal items.',
    },
  }, ['level']),
};
