// Shared by the trials: real Claude Code sessions that get this server, or another version of it, with an empty database.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
export const ownSource = path.join(here, '..', 'src');

// Without the caller's own session, memory key and built-in notes, which would leak into the trial.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^CLAUDE(CODE|_CODE)|^MEMORY/.test(name))),
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
};
const PLAIN = ['--tools', '', '--strict-mcp-config', '--setting-sources', 'project', '--no-session-persistence'];

export const results = (...names) => {
  const file = path.join(here, 'results', ...names);
  mkdirSync(path.dirname(file), { recursive: true });
  return file;
};

export function temporaryFolder() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'memory-trial-')));
  mkdirSync(path.join(root, 'project'));
  return { root, project: path.join(root, 'project'), database: path.join(root, 'memory.sqlite3'), remove: () => rmSync(root, { recursive: true, force: true }) };
}

export async function pool(jobs, width, work) {
  const queue = [...jobs];
  await Promise.all(Array.from({ length: width }, async () => {
    while (queue.length) await work(queue.shift());
  }));
}

// A session that failed must not count as an agent that knew nothing, so every failure is an error.
export class Session {
  #child;
  #calls = [];
  #settle = null;

  constructor({ model, folder, database, source, id, stage }) {
    const server = (file, args = [], own = {}) => ({ command: process.execPath, args: ['--no-warnings', file, ...args], env: own });
    const mcpServers = {
      memory: server(path.join(source, 'server.js'), ['--db', database], { CLAUDE_CODE_SESSION_ID: id, MEMORY_KEY: 'trial-key' }),
      workbench: server(path.join(here, 'workbench.js')),
    };
    this.#child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', model,
      '--mcp-config', JSON.stringify({ mcpServers }), '--allowedTools', 'mcp__memory', 'mcp__workbench', '--append-system-prompt', stage, ...PLAIN],
    { cwd: folder, env, stdio: ['pipe', 'pipe', 'ignore'] });
    this.#child.stdin.on('error', () => {});
    this.#child.on('error', (error) => this.#settle?.(error));
    this.#child.on('close', () => this.#settle?.(new Error('the session ended')));
    let rest = '';
    this.#child.stdout.on('data', (data) => {
      const lines = (rest + data).split('\n');
      rest = lines.pop();
      lines.forEach((line) => this.#event(line));
    });
  }

  #event(line) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.type === 'result') return this.#settle?.(event.is_error ? new Error(event.result ?? 'the session failed') : null, event.result ?? '');
    const parts = Array.isArray(event.message?.content) ? event.message.content : [];
    for (const part of parts) {
      const [, server, tool] = /^mcp__(memory|workbench)__(\w+)$/.exec(part.name ?? '') ?? [];
      if (part.type === 'tool_use' && server) this.#calls.push({ id: part.id, server, tool, input: part.input });
      const call = part.type === 'tool_result' && this.#calls.find(({ id }) => id === part.tool_use_id);
      if (!call) continue;
      call.reply = typeof part.content === 'string' ? part.content : (part.content ?? []).map((piece) => piece.text ?? '').join('');
      call.refused = Boolean(part.is_error);
    }
  }

  say(text, seconds = 180) {
    this.#calls = [];
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#settle(new Error(`no answer in ${seconds} s`)), seconds * 1000);
      this.#settle = (error, answer) => {
        clearTimeout(timer);
        this.#settle = null;
        if (error) reject(error);
        else resolve({ answer, calls: this.#calls.map(({ server, tool, input, reply = '', refused = false }) => ({ server, tool, input, reply, refused })) });
      };
      this.#child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    });
  }

  close() { this.#child.kill(); }
}

// One question to a model without tools, answered in JSON.
export function ask(model, question) {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', ['-p', '--model', model, '--output-format', 'json', ...PLAIN], { cwd: tmpdir(), env, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.on('error', reject);
    child.on('close', () => {
      try {
        const events = [JSON.parse(output)].flat();
        const { result } = events.find((event) => event.type === 'result');
        resolve(JSON.parse(result.slice(result.search(/[[{]/), Math.max(result.lastIndexOf(']'), result.lastIndexOf('}')) + 1)));
      } catch (error) { reject(new Error(`no usable answer: ${error.message}`)); }
    });
    child.stdin.end(question);
  });
}
