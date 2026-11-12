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
const common = {
  directory: { ...string, description: 'Absolute directory path. Discovery and creation require an existing directory; direct reads, updates, and deletes can use a missing source_directory if a surviving ancestor resolves. Edits and deletes require the exact source_directory. Existing paths follow physical symlink targets.' },
  session_id: { ...string, description: 'Session UUID. Required for writes; supply it on reads for personal records. Registration is needed only to read personal records of a direct parent.' },
};
const record = { ...common, record_id: { ...string, description: 'UUID returned when the memory was created or listed.' } };
const requestId = { ...string, description: 'Optional case-sensitive retry key of at most 128 UTF-16 code units, unique per session across write operations. Reuse it with identical arguments after an uncertain result. Another operation or different arguments return REQUEST_ID_CONFLICT.' };
const expectedRevision = { ...integer, description: 'Current revision last observed for this record. A stale revision returns REVISION_CONFLICT.' };
const maxResponseBytes = { ...integer, description: 'Maximum UTF-8 bytes in the serialized successful MCP result, excluding JSON-RPC framing. Default 65536, maximum 262144; not a token limit.' };
const pagination = {
  limit: { ...integer, description: 'Maximum items per page. Default 25, maximum 100; the byte limit may reduce the page.' },
  cursor: { ...string, description: 'next_cursor from the previous page. Repeat the same filters and limits; restart if PAGINATION_CHANGED is returned.' },
  max_response_bytes: maxResponseBytes,
};
const MCP_INPUT_LIMIT_BYTES = 10 * 1024 * 1024;
const entry = schema({
  category: { ...string, description: 'Nonblank category, at most 128 UTF-16 code units. Examples: prime_directives, user_instructions, environment, project, history. Custom categories are allowed.' },
  content: { ...string, description: 'Nonblank memory text. Each entry is a separate record.' },
  title: { type: ['string', 'null'], description: 'Optional nonblank title, at most 512 UTF-16 code units; null or omission means no title.' },
  tags: { ...strings, description: 'Optional tags, up to 50 nonblank strings of at most 128 UTF-16 code units each. Matching and deduplication are case-insensitive.' },
  visibility: { enum: ['shared', 'personal'], description: 'Defaults to shared. Personal records belong to the writing session and are also readable by a registered direct child in scope.' },
  global: { ...boolean, description: 'Defaults to false. On creation, true requires shared visibility and makes the record visible in every directory.' },
}, ['category', 'content']);

const tools = {
  new_session_id: {
    description: 'Generate a session UUID. Preserve it outside compacted context; a new UUID cannot recover earlier personal memory. This does not register the session.',
    input: schema({}),
  },
  register_session: {
    description: 'Register a session and optional direct parent. The child can read personal records of its parent in scope, but cannot edit them. Repeating the same registration succeeds; adding or changing a parent later conflicts.',
    input: schema({
      session_id: { ...string, description: 'UUID of the session being registered.' },
      parent_session_id: { ...string, description: 'Optional direct parent UUID. Specify it on the first registration; it cannot be added or changed later.' },
    }, ['session_id']),
  },
  add_memories: {
    description: 'Create 1 to 100 memories atomically in one existing directory. Returns each record ID and revision. Use request_id for safe retries after an uncertain result.',
    input: schema({
      ...common, request_id: requestId,
      entries: { type: 'array', items: entry, minItems: 1, maxItems: 100, description: 'Memories to create together; if one fails, none are created.' },
    }, ['directory', 'session_id', 'entries']),
  },
  list_memories: {
    description: 'List visible memory metadata, newest write first. With a tag, default scope is the directory and descendants; otherwise it is the directory and ancestors. Global records are included in either scope. Read selected results using their source_directory.',
    input: schema({
      ...common,
      directory_scope: { enum: ['ancestors', 'descendants'], description: 'Override the default directory scope. Both choices include the specified directory and eligible global records.' },
      categories: { ...strings, description: 'Optional exact, case-sensitive category filter.' },
      tag: { ...string, description: 'Optional case-insensitive tag filter. Tag results contain metadata and tags, not body excerpts.' },
      visibility: { enum: ['all', 'shared', 'personal'], description: 'Filter eligible records by visibility; default all. Personal includes the caller and its registered direct parent.' },
      personal_owner: { enum: ['own', 'parent'], description: 'Return only personal records owned by the caller or its registered direct parent. Requires session_id; incompatible with shared visibility.' },
      include_deleted: { ...boolean, description: 'Include soft-deleted records; default false.' },
      ...pagination,
    }, ['directory']),
  },
  read_memory: {
    description: 'Read one visible memory or historical revision in pages. Both the current record and selected revision must be accessible; a cursor pins the revision and rechecks access. Use source_directory for a descendant search result.',
    input: schema({
      ...record,
      revision: { ...integer, description: 'Optional historical revision; defaults to the current revision. A cursor retains its selected revision.' },
      max_chars: { ...integer, description: 'Maximum body content per page in Unicode code points. Default 4096, maximum 32768; the byte limit may reduce it.' },
      cursor: { ...string, description: 'next_cursor from a prior read of this record; continue with the same record and directory.' },
      include_deleted: { ...boolean, description: 'Allow reading a soft-deleted record or its retained revisions; default false.' },
      max_response_bytes: maxResponseBytes,
    }, ['directory', 'record_id']),
  },
  update_memory: {
    description: 'Replace selected fields of one record at its source_directory. Supply the observed revision; stale edits fail. Setting global true publishes the current version of a personal record to all directories; older personal revisions remain personal.',
    input: schema({
      ...record, expected_revision: expectedRevision, request_id: requestId,
      changes: { ...schema({
        content: { ...string, description: 'Replace the entire body with nonblank text.' },
        title: { type: ['string', 'null'], description: 'Replace the title with nonblank text of at most 512 UTF-16 code units, or use null to clear it.' },
        tags: { ...strings, description: 'Replace the full tag list, using up to 50 nonblank strings of at most 128 UTF-16 code units each. Matching and deduplication are case-insensitive. Use an empty array to remove all tags.' },
        global: { ...boolean, description: 'Set global scope. Turning it off retains the current visibility; a shared record does not become personal.' },
      }), description: 'Fields to replace; at least one is required. Only the owner can edit a personal record; any session can edit a shared record.' },
    }, ['directory', 'session_id', 'record_id', 'expected_revision', 'changes']),
  },
  delete_memory: {
    description: 'Soft-delete one record at its source_directory using its observed revision. Only the owner can delete a personal record; any session can delete a shared record. With include_deleted, retained revisions are readable only when both the current record and selected revision are accessible. There is no restore operation.',
    input: schema({ ...record, expected_revision: expectedRevision, request_id: requestId }, ['directory', 'session_id', 'record_id', 'expected_revision']),
  },
  list_revisions: {
    description: 'List visible revisions, newest first, with author, time, and change type. Use read_memory with a revision to retrieve its content. Deleted records require include_deleted.',
    input: schema({ ...record, include_deleted: { ...boolean, description: 'Include the retained revisions of a soft-deleted record; default false.' }, ...pagination }, ['directory', 'record_id']),
  },
  get_context: {
    description: 'Get bounded context for a directory: directives first, then eligible personal and shared records. Content may be truncated or omitted; inspect the flags and omitted_count, then use read_memory for details. Without session_id only shared records are available.',
    input: schema({
      ...common,
      categories: { ...strings, description: 'Optional exact, case-sensitive category filter.' },
      max_items: { ...integer, description: 'Maximum included records. Default 25, maximum 100.' },
      max_content_chars: { ...integer, description: 'Maximum title and body content in Unicode code points. Default 8000, maximum 32768; not a token limit.' },
      max_response_bytes: maxResponseBytes,
      include_ancestors: { ...boolean, description: 'Include physical ancestor directories; default true. Global records remain eligible when false.' },
    }, ['directory']),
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
      instructions: `Directory-scoped memory: get_context reads the working directory, physical ancestors, and global records. Supply the same preserved session UUID to access personal memory; a registered child can also read personal records of its direct parent in scope. Anyone can supply another UUID or claim a parent relationship; these identifiers are not authentication. Checkpoints and identity recovery are not automatic. Memory database: ${connection.databasePath}. CLI script: ${fileURLToPath(new URL('./cli.js', import.meta.url))}. For CLI fallback, run Node with that script, the operation name, --db and the database path, and --args -; provide the tool arguments as JSON on stdin. MCP input messages are limited to 10 MiB including JSON-RPC framing; larger messages close the connection; use the CLI for larger writes.`,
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
