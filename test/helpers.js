import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createDatabase, openStore } from '../src/database.js';
import { runTool } from '../src/tools.js';

export const repository = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const environment = { ...process.env, NODE_NO_WARNINGS: '1', MEMORY_KEY: 'test-key' };
delete environment.CLAUDE_CODE_SESSION_ID;
delete environment.CODEX_THREAD_ID;
delete environment.MEMORY_MCP_DATABASE;

export function workspace(t) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'memory-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, 'inner'), { recursive: true });
  mkdirSync(path.join(root, 'other'));
  return { root, project, inner: path.join(project, 'inner'), other: path.join(root, 'other'), database: path.join(root, 'memory.sqlite3') };
}

// memory('session', 'tool', args) returns the reply, or "!CODE: message" when the call is refused.
export function memory(t, options = {}) {
  const space = workspace(t);
  createDatabase(space.database);
  const store = openStore(space.database);
  t.after(() => store.close());
  const call = (session, tool, args = {}, caller = {}) => {
    try {
      return runTool(store, tool, args, { session, dir: space.project, ...options, ...caller });
    } catch (error) {
      return `!${error.code ?? `CRASH ${error.stack}`}: ${error.message}`;
    }
  };
  return { ...space, store, call };
}

// Clients of the 2026 protocol, such as Claude Code, do not introduce themselves first. They say who they are in every request.
const envelope = (clientInfo) => ({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': clientInfo, 'io.modelcontextprotocol/clientCapabilities': {} });

export function mcp(t, database, { env = environment, cwd = repository, modernClient } = {}) {
  const child = spawn(process.execPath, [path.join(repository, 'src', 'server.js'), '--db', database], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let next = 1;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.resolve(message);
    pending.delete(message.id);
  });
  const closed = new Promise((resolve) => child.once('close', (code, signal) => {
    for (const { reject } of pending.values()) reject(new Error(`server closed: ${stderr}`));
    resolve({ code, signal, stderr });
  }));
  t.after(async () => { child.kill(); await closed; });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const ready = modernClient ? Promise.resolve() : request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }).then((reply) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return reply.result;
  });
  const call = async (name, args = {}, given) => {
    await ready;
    const meta = modernClient ? { ...envelope(modernClient), ...given } : given;
    const { result, error } = await request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    if (error) throw new Error(JSON.stringify(error));
    return `${result.isError ? '!' : ''}${result.content[0].text}`;
  };
  return { child, ready, request, call, closed };
}
