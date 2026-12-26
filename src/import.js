import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ABOUT_LIMIT, fail, NAME_LIMIT } from './database.js';
import { bytesOf, physicalDirectory, save, scope, tidyName, version } from './items.js';
import { holdsCredential } from './secrets.js';
import { clip, firstLine, oneLine } from './text.js';

const encode = (folder) => folder.replace(/[^a-zA-Z0-9]/g, '-');

// Claude Code names a project's note folder after its path with every other character replaced by "-".
// That cannot be reversed directly, so this walks the real folders whose encoded path fits.
export function decodeProject(encoded, root = '/') {
  const found = [];
  const walk = (folder) => {
    const name = folder === '/' ? '-' : encode(folder);
    if (name === encoded) found.push(folder);
    if (!encoded.startsWith(name)) return;
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && encoded.startsWith(encode(path.join(folder, entry.name)))) walk(path.join(folder, entry.name));
    }
  };
  walk(root);
  return found;
}

function parseClaudeNote(file) {
  const raw = readFileSync(file, 'utf8');
  const [, head = '', body = raw] = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw) ?? [];
  const field = (name) => {
    const value = new RegExp(`^\\s*${name}:\\s*(.+)$`, 'm').exec(head)?.[1].trim();
    if (!value?.startsWith('"')) return value?.replace(/^'(.*)'$/, '$1');
    try { return JSON.parse(value); } catch { return value; }
  };
  const id = path.basename(file, '.md');
  const type = /^(user|feedback|project|reference)$/.exec(field('type') ?? '')?.[1] ?? 'note';
  return { file, id, slug: field('name') ?? id, name: `${type}/${id}`, about: field('description') || firstLine(body), body: body.trim(), tags: ['claude-code'] };
}

// MEMORY.md is normally an index of the other files, but some hold notes of their own. Those are kept as one note.
function parseIndex(file) {
  const lines = readFileSync(file, 'utf8').split('\n').filter((line) => !/^\s*[-*]\s*\[.*\]\([^)]*\.md\)/.test(line));
  if (!lines.some((line) => line.trim() && !line.startsWith('#'))) return [];
  const headings = lines.filter((line) => /^##? /.test(line)).map((line) => line.replace(/^#+ /, '').trim());
  return [{ file, id: 'memory-md', slug: 'memory-md', name: 'note/memory-md', body: lines.join('\n').trim(), tags: ['claude-code'],
    about: `Notes kept in MEMORY.md itself: ${headings.join(', ') || firstLine(lines.join('\n'))}` }];
}

export function claudeProjects(root = path.join(homedir(), '.claude', 'projects')) {
  const projects = [];
  for (const encoded of existsSync(root) ? readdirSync(root).sort() : []) {
    const folder = path.join(root, encoded, 'memory');
    if (!existsSync(folder)) continue;
    const notes = readdirSync(folder).filter((name) => name.endsWith('.md'))
      .flatMap((name) => (name === 'MEMORY.md' ? parseIndex : parseClaudeNote)(path.join(folder, name)));
    if (!notes.length) continue;
    // Links between notes use the bare name; give them the full one so they keep working.
    const names = new Map(notes.flatMap((note) => [[note.slug, note.name], [note.id, note.name]]));
    for (const note of notes) note.body = note.body.replace(/\[\[([^\]\n]+)\]\]/g, (link, name) => (names.has(name) ? `[[${names.get(name)}]]` : link));
    projects.push({ encoded, folders: decodeProject(encoded), notes });
  }
  return projects;
}

export function serenaNotes(directory) {
  const root = path.join(directory, '.serena', 'memories');
  if (!existsSync(root)) fail(`No Serena notes at ${root}`, 'NOT_FOUND');
  return readdirSync(root, { recursive: true }).filter((name) => name.endsWith('.md')).sort().map((name) => {
    const file = path.join(root, name);
    const body = readFileSync(file, 'utf8');
    return { file, name: name.slice(0, -3).split(path.sep).join('/'), about: firstLine(body), body, tags: ['serena'] };
  });
}

// Running it again brings over new and changed notes, and leaves alone any item an agent has changed here since.
export function importNotes(store, directory, notes, source) {
  const author = `import:${source}`;
  const dir = physicalDirectory(directory, true);
  const place = scope(dir, { own: author, session: author });
  const result = { added: 0, updated: 0, same: 0, kept: 0, skipped: [], secret: [] };
  store.write(() => {
    for (const note of notes) {
      const name = tidyName(note.name);
      if (!note.body.trim() || name.length > NAME_LIMIT) {
        result.skipped.push(note.file);
        continue;
      }
      if (holdsCredential(`${note.about}\n${note.body}`)) {
        result.secret.push(note.file);
        continue;
      }
      const item = store.get('SELECT * FROM items WHERE dir = ? AND name = ? AND owner IS NULL ORDER BY state = \'removed\' LIMIT 1', place.dir, name);
      const fields = { dir, name, kind: item?.kind ?? 'note', about: clip(oneLine(note.about) || name, ABOUT_LIMIT), tags: JSON.stringify(note.tags) };
      const at = new Date(statSync(note.file).mtimeMs).toISOString();
      if (!item) {
        save(store, fields, note.body, { author, at, call: null });
        result.added++;
      } else if (item.author !== author) result.kept++;
      else {
        const sameText = bytesOf(store, version(store, item)).equals(Buffer.from(note.body));
        if (sameText && item.about === fields.about) {
          result.same++;
          continue;
        }
        save(store, { ...item, ...fields }, sameText ? undefined : note.body, { author, at, why: `the ${source} note changed` });
        result.updated++;
      }
    }
  });
  return result;
}
