#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { initializeDatabase, MemoryError, migrateDatabase, openDatabase, runOperation } from './memory.js';

const HELP = `Usage: memory-cli <operation> [--db ABSOLUTE_PATH] [--args JSON|-]

Use init to create a database or migrate to upgrade an existing version-one database.
The database path comes from --db, MEMORY_MCP_DATABASE, or ~/.memory-mcp/memory.sqlite3.
Pass operation arguments as JSON with --args, or use --args - to read JSON from stdin.

Operation arguments:
  new_session_id   {}
  register_session {session_id, parent_session_id?}
  add_memories     {directory, session_id, entries: [{category, content, title?, tags?, visibility?, global?}], request_id?}
  list_memories    {directory, session_id?, directory_scope?, categories?, tag?, visibility?, personal_owner?, include_deleted?, limit?, cursor?, max_response_bytes?}
  read_memory      {directory, record_id, session_id?, revision?, max_chars?, cursor?, include_deleted?, max_response_bytes?}
  update_memory    {directory, session_id, record_id, expected_revision, changes: {content?, title?, tags?, global?}, request_id?}
  delete_memory    {directory, session_id, record_id, expected_revision, request_id?}
  list_revisions   {directory, record_id, session_id?, include_deleted?, limit?, cursor?, max_response_bytes?}
  get_context      {directory, session_id?, categories?, max_items?, max_content_chars?, max_response_bytes?, include_ancestors?}

Directories must be absolute. Updates and deletes use the record's source_directory.
Visibility is shared or personal; global records must be shared. UUIDs are not authentication.
`;

let connection;
try {
  const { values, positionals } = parseArgs({
    options: {
      db: { type: 'string' },
      args: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  if (values.help || positionals.length === 0) {
    process.stdout.write(HELP);
  } else {
    if (positionals.length !== 1) throw new MemoryError('INVALID_ARGUMENT', 'Provide one operation');
    const operation = positionals[0];
    if (operation === 'init' || operation === 'migrate') {
      if (values.args !== undefined) throw new MemoryError('INVALID_ARGUMENT', `${operation} does not accept operation arguments`);
      process.stdout.write(`${JSON.stringify(operation === 'init' ? initializeDatabase(values.db) : migrateDatabase(values.db))}\n`);
    } else {
      let args = {};
      if (values.args !== undefined) {
        const json = values.args === '-' ? readFileSync(0, 'utf8') : values.args;
        try {
          args = JSON.parse(json);
        } catch {
          throw new MemoryError('INVALID_ARGUMENT', 'Arguments must be valid JSON');
        }
      }
      connection = openDatabase(values.db);
      const result = { ...runOperation(connection.db, operation, args), database_path: connection.databasePath };
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  }
} catch (error) {
  const code = error instanceof MemoryError ? error.code : 'CLI_ERROR';
  process.stderr.write(`${JSON.stringify({ error: { code, message: error.message } })}\n`);
  process.exitCode = 1;
} finally {
  connection?.db.close();
}
