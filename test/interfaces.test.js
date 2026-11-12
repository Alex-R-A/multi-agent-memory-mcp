import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
const C = '33333333-3333-4333-8333-333333333333';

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

function mcpClient(t, database, env = environment) {
  const args = database === undefined ? [server] : [server, '--db', database];
  const child = spawn(process.execPath, args, {
    cwd: repository, env, stdio: ['pipe', 'pipe', 'pipe'],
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
  assert.equal(initializedMcp.serverInfo.name, 'memoria-maxima-mcp');
  assert.equal(initializedMcp.serverInfo.version, JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8')).version);
  assert.ok(initializedMcp.instructions.includes(JSON.parse(initialized.stdout).database_path));
  assert.ok(initializedMcp.instructions.includes(cli));
  client.notify('notifications/initialized');
  const listed = await client.request('tools/list', {});
  assert.ok(listed.tools.some((tool) => tool.name === 'read_memory'));
  for (const tool of listed.tools) {
    assert.ok(tool.description, `${tool.name} has no description`);
    const checkFields = (schema, prefix) => {
      for (const [name, field] of Object.entries(schema.properties ?? {})) {
        const fieldName = `${prefix}.${name}`;
        assert.ok(field.description, `${fieldName} has no description`);
        if (field.properties) checkFields(field, fieldName);
        if (field.items?.properties) checkFields(field.items, `${fieldName}[]`);
      }
    };
    checkFields(tool.inputSchema, tool.name);
  }
  const definitions = new Map(listed.tools.map((tool) => [tool.name, tool]));
  assert.match(definitions.get('list_memories').description, /Global records are included/);
  assert.match(definitions.get('update_memory').description, /publishes the current version/);
  assert.match(definitions.get('update_memory').inputSchema.properties.changes.properties.tags.description, /Replace the full tag list/);
  assert.match(definitions.get('get_context').description, /Without session_id only shared records/);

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

test('MCP and CLI honor the configured database and an explicit CLI override', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-database-config-'));
  const configured = path.join(root, 'configured.sqlite3');
  const override = path.join(root, 'override.sqlite3');
  const missing = path.join(root, 'missing.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const database of [configured, override]) {
    const initialized = cliSync('init', database);
    assert.equal(initialized.status, 0, initialized.stderr);
  }
  const env = { ...environment, MEMORY_MCP_DATABASE: configured };
  const create = (content, database) => spawnSync(process.execPath, [
    cli, 'add_memories', ...(database ? ['--db', database] : []), '--args', '-',
  ], {
    cwd: repository, encoding: 'utf8', env,
    input: JSON.stringify({ directory: root, session_id: A, entries: [{ category: 'project', content }] }),
  });
  const configuredWrite = create('Configured database');
  const overrideWrite = create('Override database', override);
  assert.equal(configuredWrite.status, 0, configuredWrite.stderr);
  assert.equal(overrideWrite.status, 0, overrideWrite.stderr);
  assert.equal(JSON.parse(configuredWrite.stdout).database_path, realpathSync.native(configured));
  assert.equal(JSON.parse(overrideWrite.stdout).database_path, realpathSync.native(override));
  const client = mcpClient(t, undefined, env);
  const initializedMcp = await client.request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'memory-test', version: '1.0.0' },
  });
  assert.ok(initializedMcp.instructions.includes(realpathSync.native(configured)));
  client.notify('notifications/initialized');
  const context = await client.request('tools/call', {
    name: 'get_context', arguments: { directory: root },
  });
  assert.deepEqual(context.structuredContent.items.map((item) => item.content), ['Configured database']);
  client.child.stdin.end();
  const stopped = await client.finished;
  assert.equal(stopped.code, 0, stopped.stderr);
  const fallback = cliSync('get_context', configured, { directory: root });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.deepEqual(JSON.parse(fallback.stdout).items.map((item) => item.content), ['Configured database']);
  const missingRead = spawnSync(process.execPath, [cli, 'get_context', '--args', '-'], {
    cwd: repository, encoding: 'utf8', env: { ...environment, MEMORY_MCP_DATABASE: missing },
    input: JSON.stringify({ directory: root }),
  });
  assert.equal(missingRead.status, 1);
  assert.equal(JSON.parse(missingRead.stderr).error.code, 'DATABASE_NOT_FOUND');
  assert.equal(existsSync(missing), false);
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

test('concurrent CLI retries with the same request ID create one record', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-retry-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const args = { directory: root, session_id: A, request_id: 'same-request', entries: [{ category: 'project', content: 'Once' }] };
  const responses = await Promise.all([cliAsync('add_memories', database, args), cliAsync('add_memories', database, args)]);
  for (const response of responses) assert.equal(response.status, 0, response.stderr);
  assert.equal(JSON.parse(responses[0].stdout).items[0].record_id, JSON.parse(responses[1].stdout).items[0].record_id);
  const listed = cliSync('list_memories', database, { directory: root });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).items.length, 1);
});

test('concurrent different writes using one request ID commit only one payload', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-retry-conflict-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const requests = ['First payload', 'Second payload'].map((content) => ({
    directory: root, session_id: A, request_id: 'conflicting-retry', entries: [{ category: 'project', content }],
  }));
  const responses = await Promise.all(requests.map((request) => cliAsync('add_memories', database, request)));
  assert.deepEqual(responses.map((response) => response.status).sort(), [0, 1]);
  const winningIndex = responses.findIndex((response) => response.status === 0);
  const losingIndex = 1 - winningIndex;
  assert.equal(JSON.parse(responses[losingIndex].stderr).error.code, 'REQUEST_ID_CONFLICT');
  const created = JSON.parse(responses[winningIndex].stdout).items[0];
  const listed = cliSync('list_memories', database, { directory: root });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).items.map((item) => item.record_id), [created.record_id]);
  const read = cliSync('read_memory', database, { directory: root, record_id: created.record_id });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).content, requests[winningIndex].entries[0].content);
  const retry = cliSync('add_memories', database, requests[winningIndex]);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).items[0].record_id, created.record_id);
});

test('the same request ID in different sessions creates separate private records', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-retry-sessions-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const requests = [A, B].map((sessionId) => ({
    directory: root, session_id: sessionId, request_id: 'same-key',
    entries: [{ category: 'project', content: `Private ${sessionId}`, visibility: 'personal' }],
  }));
  const responses = await Promise.all(requests.map((request) => cliAsync('add_memories', database, request)));
  for (const response of responses) assert.equal(response.status, 0, response.stderr);
  const ids = responses.map((response) => JSON.parse(response.stdout).items[0].record_id);
  assert.notEqual(ids[0], ids[1]);
  for (const [index, sessionId] of [A, B].entries()) {
    const listed = cliSync('list_memories', database, { directory: root, session_id: sessionId });
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).items.map((item) => item.record_id), [ids[index]]);
  }
  const shared = cliSync('list_memories', database, { directory: root });
  assert.equal(shared.status, 0, shared.stderr);
  assert.deepEqual(JSON.parse(shared.stdout).items, []);
});

test('competing parent registrations persist only the winning parent across processes', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-parent-race-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const parents = [A, C];
  const records = parents.map((sessionId) => {
    const created = cliSync('add_memories', database, {
      directory: root, session_id: sessionId,
      entries: [{ category: 'project', content: `Parent ${sessionId}`, visibility: 'personal' }],
    });
    assert.equal(created.status, 0, created.stderr);
    return JSON.parse(created.stdout).items[0];
  });
  const requests = parents.map((parentSessionId) => ({ session_id: B, parent_session_id: parentSessionId }));
  const responses = await Promise.all(requests.map((request) => cliAsync('register_session', database, request)));
  assert.deepEqual(responses.map((response) => response.status).sort(), [0, 1]);
  const winningIndex = responses.findIndex((response) => response.status === 0);
  const losingIndex = 1 - winningIndex;
  assert.equal(JSON.parse(responses[losingIndex].stderr).error.code, 'SESSION_CONFLICT');
  assert.equal(JSON.parse(responses[winningIndex].stdout).parent_session_id, parents[winningIndex]);
  assert.equal(cliSync('register_session', database, requests[winningIndex]).status, 0);
  const own = cliSync('add_memories', database, {
    directory: root, session_id: B, entries: [{ category: 'project', content: 'Child private', visibility: 'personal' }],
  });
  assert.equal(own.status, 0, own.stderr);
  const ownId = JSON.parse(own.stdout).items[0].record_id;
  const client = mcpClient(t, database);
  await client.request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'memory-test', version: '1.0.0' },
  });
  client.notify('notifications/initialized');
  const context = await client.request('tools/call', {
    name: 'get_context', arguments: { directory: root, session_id: B },
  });
  assert.deepEqual(new Set(context.structuredContent.items.map((item) => item.record_id)), new Set([records[winningIndex].record_id, ownId]));
  const denied = await client.request('tools/call', {
    name: 'read_memory', arguments: { directory: root, session_id: B, record_id: records[losingIndex].record_id },
  });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).error.code, 'NOT_FOUND_OR_INACCESSIBLE');
  client.child.stdin.end();
  const stopped = await client.finished;
  assert.equal(stopped.code, 0, stopped.stderr);
  const fallback = cliSync('read_memory', database, { directory: root, session_id: B, record_id: records[winningIndex].record_id });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(JSON.parse(fallback.stdout).content, `Parent ${parents[winningIndex]}`);
});

test('receipts recover create, update, and delete results after the writer dies after commit', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-lost-response-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const script = `
    const { openDatabase, runOperation } = await import(process.argv[1]);
    const connection = openDatabase(process.argv[2]);
    runOperation(connection.db, process.argv[3], JSON.parse(process.argv[4]));
    process.kill(process.pid, 'SIGKILL');
  `;
  const loseResponse = (operation, args) => {
    const child = spawnSync(process.execPath, [
      '--input-type=module', '-e', script, new URL('../src/memory.js', import.meta.url).href,
      database, operation, JSON.stringify(args),
    ], { encoding: 'utf8', env: environment, timeout: 30000 });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const retry = cliSync(operation, database, args);
    assert.equal(retry.status, 0, retry.stderr);
    return JSON.parse(retry.stdout);
  };
  const create = { directory: root, session_id: A, request_id: 'create', entries: [{ category: 'project', content: 'Once' }] };
  const created = loseResponse('add_memories', create);
  const recordId = created.items[0].record_id;
  const updated = loseResponse('update_memory', {
    directory: root, session_id: A, record_id: recordId, expected_revision: 1, request_id: 'update', changes: { content: 'Updated' },
  });
  assert.equal(updated.revision, 2);
  const deleted = loseResponse('delete_memory', {
    directory: root, session_id: A, record_id: recordId, expected_revision: 2, request_id: 'delete',
  });
  assert.equal(deleted.revision, 3);
  const listed = cliSync('list_memories', database, { directory: root, include_deleted: true });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).items.length, 1);
  const revisions = cliSync('list_revisions', database, { directory: root, record_id: recordId, include_deleted: true });
  assert.equal(revisions.status, 0, revisions.stderr);
  assert.deepEqual(JSON.parse(revisions.stdout).items.map((item) => item.revision), [3, 2, 1]);
});

test('the MCP context result stays within the requested serialized byte limit', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-context-cap-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const created = cliSync('add_memories', database, {
    directory: root, session_id: A,
    entries: [{ category: 'prime_directives', content: '\u{1f642}\\"'.repeat(2000), tags: ['tag\\"'.repeat(15)] }],
  });
  assert.equal(created.status, 0, created.stderr);
  const client = mcpClient(t, database);
  await client.request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'memory-test', version: '1.0.0' },
  });
  client.notify('notifications/initialized');
  const cap = 2048;
  const response = await client.request('tools/call', {
    name: 'get_context', arguments: { directory: root, max_response_bytes: cap, max_content_chars: 8000 },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') <= cap);
  assert.equal(response.structuredContent.response_limited, true);
  assert.equal(response.structuredContent.items[0].truncated, true);
  const recordId = response.structuredContent.items[0].record_id;
  const list = await client.request('tools/call', {
    name: 'list_memories', arguments: { directory: root, max_response_bytes: cap },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(list), 'utf8') <= cap);
  assert.equal(list.structuredContent.items[0].record_id, recordId);
  assert.equal(list.structuredContent.items[0].excerpt_truncated, true);
  const read = await client.request('tools/call', {
    name: 'read_memory', arguments: { directory: root, record_id: recordId, max_response_bytes: cap },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(read), 'utf8') <= cap);
  assert.equal(read.structuredContent.response_limited, true);
  assert.ok(read.structuredContent.next_cursor);
  client.child.stdin.end();
  const stopped = await client.finished;
  assert.equal(stopped.code, 0, stopped.stderr);
});

test('modern MCP results stay within the byte limit for every bounded read', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-modern-cap-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const created = cliSync('add_memories', database, {
    directory: root, session_id: A,
    entries: Array.from({ length: 8 }, (_, index) => ({ category: 'project', title: `Record ${index}`, content: '\\"'.repeat(2000) })),
  });
  assert.equal(created.status, 0, created.stderr);
  const recordId = JSON.parse(created.stdout).items[0].record_id;
  const client = mcpClient(t, database);
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'memory-test', version: '1.0.0' },
  };
  const request = (name, args) => client.request('tools/call', { name, arguments: args, _meta: meta });
  for (let revision = 1; revision <= 15; revision++) {
    const updated = await request('update_memory', {
      directory: root, session_id: A, record_id: recordId, expected_revision: revision, changes: { title: `Revision ${revision}` },
    });
    assert.equal(updated.isError, undefined);
  }
  const cap = 2048;
  const version = JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8')).version;
  for (const [name, args] of [
    ['read_memory', { directory: root, record_id: recordId, max_chars: 4000 }],
    ['get_context', { directory: root, max_content_chars: 8000 }],
    ['list_memories', { directory: root, limit: 25 }],
    ['list_revisions', { directory: root, record_id: recordId, limit: 25 }],
  ]) {
    const result = await request(name, { ...args, max_response_bytes: cap });
    assert.equal(result.isError, undefined, `${name} returned an error`);
    assert.equal(result.resultType, 'complete');
    assert.deepEqual(result._meta['io.modelcontextprotocol/serverInfo'], { name: 'memoria-maxima-mcp', version });
    assert.equal(result.structuredContent.response_limited, true, `${name} did not exercise the byte limit`);
    assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= cap, `${name} exceeded the byte limit`);
  }
  client.child.stdin.end();
  const stopped = await client.finished;
  assert.equal(stopped.code, 0, stopped.stderr);
});

test('near-limit MCP writes succeed and oversized requests close without changing memory', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-mcp-input-cap-'));
  const database = path.join(root, 'memory.sqlite3');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initialized = cliSync('init', database);
  assert.equal(initialized.status, 0, initialized.stderr);
  const client = mcpClient(t, database);
  await client.request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'memory-test', version: '1.0.0' },
  });
  client.notify('notifications/initialized');
  const accepted = await client.request('tools/call', {
    name: 'add_memories', arguments: {
      directory: root, session_id: A, entries: [{ category: 'project', content: 'x'.repeat(10 * 1024 * 1024 - 65536) }],
    },
  });
  assert.equal(accepted.isError, undefined);
  const recordId = accepted.structuredContent.items[0].record_id;
  await assert.rejects(client.request('tools/call', {
    name: 'add_memories', arguments: {
      directory: root, session_id: A, entries: [{ category: 'project', content: 'x'.repeat(10 * 1024 * 1024) }],
    },
  }), /MCP exited:/);
  const stopped = await client.finished;
  assert.notEqual(stopped.code, 0);
  assert.match(stopped.stderr, /ReadBuffer exceeded maximum size/);
  const listed = cliSync('list_memories', database, { directory: root });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).items.map((item) => item.record_id), [recordId]);
});
