import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(repository, 'src', 'cli.js');
const server = path.join(repository, 'src', 'server.js');
const environment = { ...process.env, NODE_NO_WARNINGS: '1' };
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function cliSync(operation, database, args) {
  const command = [cli, operation, '--db', database];
  if (args !== undefined) command.push('--args', '-');
  return spawnSync(process.execPath, command, {
    cwd: repository,
    encoding: 'utf8',
    env: environment,
    input: args === undefined ? undefined : JSON.stringify(args),
  });
}

function cliAsync(operation, database, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, operation, '--db', database, '--args', '-'], {
      cwd: repository, env: environment, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(args));
  });
}

function mcpClient(t, database) {
  const child = spawn(process.execPath, [server, '--db', database], {
    cwd: repository, env: environment, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let nextId = 1;
  const pending = new Map();
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      for (const request of pending.values()) {
        clearTimeout(request.timeout);
        request.reject(new Error(`Non-JSON MCP output: ${line}`));
      }
      pending.clear();
      return;
    }
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    clearTimeout(request.timeout);
    if (response.error) request.reject(new Error(JSON.stringify(response.error)));
    else request.resolve(response.result);
  });
  const finished = new Promise((resolve) => child.once('close', (code, signal) => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(new Error(`MCP exited: ${code ?? signal}; ${stderr}`));
    }
    pending.clear();
    resolve({ code, signal, stderr });
  }));
  child.once('error', (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    pending.clear();
  });
  t.after(async () => {
    let timeout;
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      timeout = setTimeout(() => child.kill('SIGKILL'), 1000);
    }
    await finished;
    clearTimeout(timeout);
    lines.close();
  });
  return {
    child,
    finished,
    request(method, params) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP request timed out: ${method}; ${stderr}`));
        }, 5000);
        pending.set(id, { resolve, reject, timeout });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
    },
  };
}

test('MCP and CLI share persistent records and reject competing stale writes', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-interface-'));
  const project = path.join(root, 'project');
  const database = path.join(root, 'memory.sqlite3');
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const created = cliSync('add_memories', database, {
    directory: project,
    session_id: A,
    entries: [
      { category: 'project', content: 'Original shared', tags: ['Node JS'] },
      { category: 'project', content: 'Private draft', visibility: 'personal' },
    ],
  });
  assert.equal(created.status, 0, created.stderr);
  const [shared, personal] = JSON.parse(created.stdout).items;

  const client = mcpClient(t, database);
  const initializedMcp = await client.request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'memory-test', version: '1.0.0' },
  });
  assert.equal(initializedMcp.serverInfo.name, 'memory-mcp');
  assert.ok(initializedMcp.instructions.includes(JSON.parse(initialized.stdout).database_path));
  assert.ok(initializedMcp.instructions.includes(cli));
  client.notify('notifications/initialized');
  const listed = await client.request('tools/list', {});
  assert.ok(listed.tools.some((tool) => tool.name === 'read_memory'));

  const read = await client.request('tools/call', {
    name: 'read_memory', arguments: { directory: project, session_id: B, record_id: shared.record_id },
  });
  assert.equal(read.structuredContent.content, 'Original shared');
  const hidden = await client.request('tools/call', {
    name: 'read_memory', arguments: { directory: project, session_id: B, record_id: personal.record_id },
  });
  assert.equal(hidden.isError, true);
  assert.equal(JSON.parse(hidden.content[0].text).error.code, 'NOT_FOUND_OR_INACCESSIBLE');
  const promoted = await client.request('tools/call', {
    name: 'update_memory', arguments: {
      directory: project, session_id: A, record_id: personal.record_id, expected_revision: 1,
      changes: { content: 'Public version', global: true },
    },
  });
  assert.equal(promoted.structuredContent.visibility, 'shared');
  const current = await client.request('tools/call', {
    name: 'read_memory', arguments: { directory: project, session_id: B, record_id: personal.record_id },
  });
  assert.equal(current.structuredContent.content, 'Public version');
  const oldPrivate = await client.request('tools/call', {
    name: 'read_memory', arguments: { directory: project, session_id: B, record_id: personal.record_id, revision: 1 },
  });
  assert.equal(oldPrivate.isError, true);
  assert.equal(JSON.parse(oldPrivate.content[0].text).error.code, 'NOT_FOUND_OR_INACCESSIBLE');
  const updated = await client.request('tools/call', {
    name: 'update_memory', arguments: {
      directory: project, session_id: B, record_id: shared.record_id, expected_revision: 1, changes: { content: 'Updated over MCP' },
    },
  });
  assert.equal(updated.structuredContent.revision, 2);
  client.child.stdin.end();
  const stopped = await client.finished;
  assert.equal(stopped.code, 0, stopped.stderr);

  const recovered = cliSync('read_memory', database, { directory: project, session_id: A, record_id: shared.record_id });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).content, 'Updated over MCP');

  const results = await Promise.all([A, B].map((sessionId) => cliAsync('update_memory', database, {
    directory: project, session_id: sessionId, record_id: shared.record_id, expected_revision: 2,
    changes: { content: `Update from ${sessionId}` },
  })));
  assert.deepEqual(results.map((result) => result.status).sort(), [0, 1]);
  const failure = results.find((result) => result.status === 1);
  assert.equal(JSON.parse(failure.stderr).error.code, 'REVISION_CONFLICT');
  const finalRead = cliSync('read_memory', database, { directory: project, record_id: shared.record_id });
  assert.equal(JSON.parse(finalRead.stdout).revision, 3);
});

test('the current MCP protocol supports batched creation and reports invalid visibility', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-modern-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);

  const client = mcpClient(t, database);
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'memory-test', version: '1.0.0' },
  };
  const request = (method, params) => client.request(method, { ...params, _meta: meta });
  const discovery = await request('server/discover', {});
  assert.ok(discovery.supportedVersions.includes('2026-07-28'));
  const added = await request('tools/call', {
    name: 'add_memories', arguments: {
      directory: root, session_id: A,
      entries: [
        { category: 'prime_directives', content: 'First', title: null, tags: ['\u00c9tude'] },
        { category: 'prime_directives', content: 'Second' },
      ],
    },
  });
  assert.equal(added.structuredContent.items.length, 2);
  assert.deepEqual(JSON.parse(added.content[0].text), added.structuredContent);
  const tagged = await request('tools/call', {
    name: 'list_memories', arguments: { directory: root, tag: '\u00e9TUDE' },
  });
  assert.equal(tagged.structuredContent.items.length, 1);
  assert.equal(tagged.structuredContent.items[0].record_id, added.structuredContent.items[0].record_id);
  const rejected = await request('tools/call', {
    name: 'add_memories', arguments: {
      directory: root, session_id: A,
      entries: [{ category: 'project', content: 'Private', visibility: 'personal', global: true }],
    },
  });
  assert.equal(rejected.isError, true);
  assert.equal(JSON.parse(rejected.content[0].text).error.code, 'INVALID_ARGUMENT');
  client.child.stdin.end();
  const stopped = await client.finished;
  assert.equal(stopped.code, 0, stopped.stderr);
});

test('two MCP server processes reject one competing update to the same revision', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-servers-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const clients = [mcpClient(t, database), mcpClient(t, database)];
  await Promise.all(clients.map((client) => client.request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'memory-test', version: '1.0.0' },
  })));
  for (const client of clients) client.notify('notifications/initialized');
  const created = await clients[0].request('tools/call', {
    name: 'add_memories', arguments: {
      directory: root, session_id: A, entries: [{ category: 'project', content: 'Before' }],
    },
  });
  const recordId = created.structuredContent.items[0].record_id;
  const results = await Promise.all(clients.map((client, index) => client.request('tools/call', {
    name: 'update_memory', arguments: {
      directory: root, session_id: index === 0 ? A : B, record_id: recordId,
      expected_revision: 1, changes: { content: `Writer ${index}` },
    },
  })));
  assert.equal(results.filter((result) => result.isError).length, 1);
  assert.equal(results.filter((result) => result.structuredContent?.revision === 2).length, 1);
  const failure = results.find((result) => result.isError);
  assert.equal(JSON.parse(failure.content[0].text).error.code, 'REVISION_CONFLICT');
  const reads = await Promise.all(clients.map((client) => client.request('tools/call', {
    name: 'read_memory', arguments: { directory: root, record_id: recordId },
  })));
  assert.equal(reads[0].structuredContent.content, reads[1].structuredContent.content);
  assert.equal(reads[0].structuredContent.revision, 2);
  for (const client of clients) client.child.stdin.end();
  const stopped = await Promise.all(clients.map((client) => client.finished));
  for (const result of stopped) assert.equal(result.code, 0, result.stderr);
});
