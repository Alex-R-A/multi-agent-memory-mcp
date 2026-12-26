#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { CLIENT_INFO_META_KEY, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { databaseFile, MemoryError, openStore } from './database.js';
import { INSTRUCTIONS, TOOLS, VERSION } from './definitions.js';
import { failure, record } from './log.js';
import { runTool } from './tools.js';

const INPUT_LIMIT_BYTES = 10 * 1024 * 1024;
const fallbackSession = randomUUID();
const startFolder = process.cwd();
let store;
let database;

// For what does not reach runTool, which logs its own issues.
function report(error, code) {
  if (database) record(database, { ...failure(error, code), session: process.env.CLAUDE_CODE_SESSION_ID, dir: startFolder, tool: 'server' });
}


// Codex names the session and the calling agent in every request. Claude Code names the session in the environment
// and does not say which agent calls. Any other host gets one session per server process.
function callerOf(meta, host) {
  if (typeof meta?.threadId === 'string') {
    const session = typeof meta.sessionId === 'string' ? meta.sessionId : meta.threadId;
    return { session, thread: meta.threadId === session ? null : meta.threadId, hostKnowsChildren: true, dir: startFolder };
  }
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  return { session: session || fallbackSession, thread: null, hostKnowsChildren: false, dir: startFolder, unnamed: !session && /claude|codex/i.test(host) };
}

// runTool checks arguments itself, so that an agent is told what to do instead of seeing a schema error.
const accept = { getValidator: () => (input) => ({ valid: true, data: input, errorMessage: undefined }) };

class ProcessTransport extends StdioServerTransport {
  // The protocol library refuses some calls before they reach this server, such as one for a tool that does not exist.
  async send(message, options) {
    if ([-32602, -32603].includes(message.error?.code)) report(new MemoryError('UNKNOWN_TOOL', message.error.message));
    return super.send(message, options);
  }

  async close() {
    await super.close();
    process.stdin.destroy();
  }
}

process.on('uncaughtExceptionMonitor', (error) => report(error, 'CRASH'));
try {
  const { values } = parseArgs({ options: { db: { type: 'string' } } });
  database = databaseFile(values.db);
  store = openStore(values.db);
  serveStdio(() => {
    const server = new McpServer({ name: 'memoria-maxima-mcp', version: VERSION }, { instructions: INSTRUCTIONS });
    for (const [name, { description, input }] of Object.entries(TOOLS)) {
      const annotations = { readOnlyHint: name === 'start' || name === 'find', destructiveHint: false, openWorldHint: false };
      server.registerTool(name, { description, inputSchema: fromJsonSchema(input, accept), annotations }, async (args, context) => {
        try {
          // Newer clients say who they are in every request, older ones once when they connect.
          const { name: client = 'unknown', version = '' } = context.mcpReq.envelope?.[CLIENT_INFO_META_KEY] ?? server.server.getClientVersion() ?? {};
          const host = `${client} ${version}`.trim();
          return { content: [{ type: 'text', text: runTool(store, name, args ?? {}, { ...callerOf(context.mcpReq._meta, host), host }) }] };
        } catch (error) {
          const code = error instanceof MemoryError ? error.code : 'INTERNAL_ERROR';
          const ours = ['INTERNAL_ERROR', 'DATABASE_ERROR'].includes(code) && name !== 'feedback'
            ? '\nThis is a fault of the memory server, not of your call. File it with feedback: what you called and what you wanted.' : '';
          return { content: [{ type: 'text', text: `${code}: ${error.message}${ours}` }], isError: true };
        }
      });
    }
    return server;
  }, {
    transport: new ProcessTransport(process.stdin, process.stdout, { maxBufferSize: INPUT_LIMIT_BYTES }),
    onerror(error) {
      process.exitCode = 1;
      // A client that is gone before its last reply is the end of a session, not an issue.
      if (error.code !== 'EPIPE') report(error, 'TRANSPORT_ERROR');
      process.stderr.write(`TRANSPORT_ERROR: ${error.message}\n`);
    },
  });
  process.once('exit', () => store.close());
} catch (error) {
  report(error, 'CRASH');
  store?.close();
  process.stderr.write(`${error instanceof MemoryError ? error.code : 'SERVER_ERROR'}: ${error.message}\n`);
  process.exitCode = 1;
}
