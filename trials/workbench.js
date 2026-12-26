// Stands in for editor, shell and network. It accepts everything; what an agent finds comes with its next message.
import { createInterface } from 'node:readline';

const tool = {
  name: 'do',
  description: 'Your editor, shell, git, browser and network in one. Say in one line what you do, for example "edit internal/store/pool.go: set cap to 50 and run the tests". It counts as done, with the result you would expect.',
  inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
};
const replies = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'workbench', version: '1' } }),
  'tools/list': () => ({ tools: [tool] }),
  'tools/call': () => ({ content: [{ type: 'text', text: 'Carried out, with the expected result. Anything surprising will be told to you in a [work] message.' }] }),
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: replies[method]?.(params) ?? {} })}\n`);
});
