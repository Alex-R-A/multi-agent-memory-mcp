#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { backupDaily, overdue } from './backup.js';
import { MemoryError, openStore } from './database.js';
import { INSTRUCTIONS, TOOLS } from './definitions.js';
import { runTool } from './tools.js';

const INPUT_LIMIT_BYTES = 10 * 1024 * 1024;
const HOUR = 3600000;
const fallbackSession = randomUUID();
const startFolder = process.cwd();

// Codex names the session and the calling agent in every request. Claude Code names the session in the environment
// and does not say which agent calls. Any other host gets one session per server process.
function callerOf(meta) {
  if (typeof meta?.threadId === 'string') {
    const session = typeof meta.sessionId === 'string' ? meta.sessionId : meta.threadId;
    return { session, thread: meta.threadId === session ? null : meta.threadId, hostKnowsChildren: true, dir: startFolder };
  }
  return { session: process.env.CLAUDE_CODE_SESSION_ID || fallbackSession, thread: null, hostKnowsChildren: false, dir: startFolder };
}

// runTool checks arguments itself, so that an agent is told what to do instead of seeing a schema error.
const accept = { getValidator: () => (input) => ({ valid: true, data: input, errorMessage: undefined }) };

class ProcessTransport extends StdioServerTransport {
  async close() {
    await super.close();
    process.stdin.destroy();
  }
}

let store;
try {
  const { values } = parseArgs({ options: { db: { type: 'string' } } });
  store = openStore(values.db);
  serveStdio(() => {
    const server = new McpServer({ name: 'memoria-maxima-mcp', version: '0.3.0' }, { instructions: INSTRUCTIONS });
    for (const [name, { description, input }] of Object.entries(TOOLS)) {
      const annotations = { readOnlyHint: name === 'start' || name === 'find', destructiveHint: false, openWorldHint: false };
      server.registerTool(name, { description, inputSchema: fromJsonSchema(input, accept), annotations }, async (args, context) => {
        try {
          const text = runTool(store, name, args ?? {}, callerOf(context.mcpReq._meta));
          return { content: [{ type: 'text', text: name === 'start' ? overdue(store) + text : text }] };
        } catch (error) {
          const code = error instanceof MemoryError ? error.code : 'INTERNAL_ERROR';
          return { content: [{ type: 'text', text: `${code}: ${error.message}` }], isError: true };
        }
      });
    }
    return server;
  }, {
    transport: new ProcessTransport(process.stdin, process.stdout, { maxBufferSize: INPUT_LIMIT_BYTES }),
    onerror(error) {
      process.exitCode = 1;
      process.stderr.write(`TRANSPORT_ERROR: ${error.message}\n`);
    },
  });
  process.once('exit', () => store.close());
  const keepCopy = () => backupDaily(store).catch((error) => process.stderr.write(`BACKUP_FAILED: ${error.message}\n`));
  setTimeout(keepCopy, 3000).unref();
  setInterval(keepCopy, HOUR).unref();
} catch (error) {
  store?.close();
  process.stderr.write(`${error instanceof MemoryError ? error.code : 'SERVER_ERROR'}: ${error.message}\n`);
  process.exitCode = 1;
}
