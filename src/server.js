#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { MemoryError, openDatabase, runOperation, SERVER_INFO } from './memory.js';

const string = { type: 'string' };
const integer = { type: 'integer', minimum: 1 };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const common = { directory: string, session_id: string };
const record = { ...common, record_id: string };
const pagination = { limit: integer, cursor: string, max_response_bytes: integer };
const MCP_INPUT_LIMIT_BYTES = 10 * 1024 * 1024;
const entry = schema({
  category: string,
  content: string,
  title: { type: ['string', 'null'] },
  tags: strings,
  visibility: { enum: ['shared', 'personal'] },
  global: boolean,
}, ['category', 'content']);

const tools = {
  new_session_id: {
    description: 'Generate a UUID for a session. Preserve it across compaction; generating a new UUID cannot recover an old one.',
    input: schema({}),
  },
  register_session: {
    description: 'Register a session and optional direct parent. The child can read eligible parent personal memories but cannot edit them.',
    input: schema({ session_id: string, parent_session_id: string }, ['session_id']),
  },
  add_memories: {
    description: 'Atomically create records. Reuse a request_id after a lost response to avoid creating duplicates.',
    input: schema({ ...common, request_id: string, entries: { type: 'array', items: entry, minItems: 1, maxItems: 100 } }, ['directory', 'session_id', 'entries']),
  },
  list_memories: {
    description: 'List visible records. Tag searches default to the directory and all descendants; other searches default to ancestors.',
    input: schema({
      ...common, directory_scope: { enum: ['ancestors', 'descendants'] }, categories: strings, tag: string,
      visibility: { enum: ['all', 'shared', 'personal'] }, personal_owner: { enum: ['own', 'parent'] },
      include_deleted: boolean, ...pagination,
    }, ['directory']),
  },
  read_memory: {
    description: 'Read visible memory content in pages. A continuation cursor retains the selected revision.',
    input: schema({ ...record, revision: integer, max_chars: integer, cursor: string, include_deleted: boolean, max_response_bytes: integer }, ['directory', 'record_id']),
  },
  update_memory: {
    description: 'Update a record at its source directory. Supply the revision last observed; changing a personal record to global makes its current version shared.',
    input: schema({
      ...record, expected_revision: integer, request_id: string,
      changes: schema({ content: string, title: { type: ['string', 'null'] }, tags: strings, global: boolean }),
    }, ['directory', 'session_id', 'record_id', 'expected_revision', 'changes']),
  },
  delete_memory: {
    description: 'Hide a record at its source directory while retaining its revisions. A current revision is required.',
    input: schema({ ...record, expected_revision: integer, request_id: string }, ['directory', 'session_id', 'record_id', 'expected_revision']),
  },
  list_revisions: {
    description: 'List visible historical revisions of a record. Deleted records require include_deleted.',
    input: schema({ ...record, include_deleted: boolean, ...pagination }, ['directory', 'record_id']),
  },
  get_context: {
    description: 'Get a bounded view of eligible records. max_response_bytes limits the serialized MCP result, including both representations.',
    input: schema({ ...common, categories: strings, max_items: integer, max_content_chars: integer, max_response_bytes: integer, include_ancestors: boolean }, ['directory']),
  },
};

class ProcessStdioTransport extends StdioServerTransport {
  async close() {
    await super.close();
    process.stdin.destroy();
  }
}

let connection;
try {
  const { values } = parseArgs({ options: { db: { type: 'string' } } });
  connection = openDatabase(values.db);
  serveStdio(() => {
    const server = new McpServer(SERVER_INFO, {
      instructions: `Memory database: ${connection.databasePath}. CLI script: ${fileURLToPath(new URL('./cli.js', import.meta.url))}. MCP input messages are limited to 10 MiB including JSON-RPC framing; larger messages close the connection. Use the CLI with the same database path for larger writes or if MCP is unavailable. Session UUIDs are cooperative identifiers, not authentication.`,
    });
    for (const [name, definition] of Object.entries(tools)) {
      server.registerTool(name, { description: definition.description, inputSchema: fromJsonSchema(definition.input) }, async (args) => {
        try {
          const result = { ...runOperation(connection.db, name, args), database_path: connection.databasePath };
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
        } catch (error) {
          const code = error instanceof MemoryError ? error.code : 'DATABASE_ERROR';
          return { content: [{ type: 'text', text: JSON.stringify({ error: { code, message: error.message } }) }], isError: true };
        }
      });
    }
    return server;
  }, {
    transport: new ProcessStdioTransport(process.stdin, process.stdout, { maxBufferSize: MCP_INPUT_LIMIT_BYTES }),
    onerror(error) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ error: { code: 'TRANSPORT_ERROR', message: error.message } })}\n`);
    },
  });
  process.once('exit', () => connection.db.close());
} catch (error) {
  connection?.db.close();
  const code = error instanceof MemoryError ? error.code : 'SERVER_ERROR';
  process.stderr.write(`${JSON.stringify({ error: { code, message: error.message } })}\n`);
  process.exitCode = 1;
}
