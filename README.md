# Multi-Agent Memory

**One agent learns something. Every later agent can look it up.** This is a local
MCP server that gives your coding agents one shared, searchable memory per
project, whichever client they run in.

[Install](#install) | [First use](#first-use) | [Passwords](#passwords-and-keys) | [Usage](docs/Memory%20MCP%20Usage.md) | [How it works](docs/Memory%20MCP%20Implemented%20Architecture.md)

Claude Code, Codex and other local MCP clients share one SQLite file under
the same operating-system account. The server makes no network connections and
needs no account, hosted service or embedding model. What an agent reads from
memory still goes to that agent's model provider, like everything else it reads.

## What agents can keep

- **Notes and decisions**, with the reason for every change. Old versions stay
  readable.
- **Rules** that every session sees at its start.
- **Goals** in order, with their state.
- **Files**, stored as exact copies, so they survive when the original is
  deleted.
- **Passwords and keys**, encrypted in the database.

An item belongs to a project folder. Agents see it from that folder, the
folders inside it and the folders above it. An item can also be global, or
personal to one session.

## Why agents get along with it

- **Few calls.** `start` returns the rules, open goals and items that match the
  task, in at most 8,000 characters. Search results show the matching line and
  say how much was left out.
- **No silent overwriting.** An agent cannot replace an item that another agent
  changed until it has read the current version.
- **Doubt is visible.** Items show their age, and an agent can mark one as
  doubtful or removed and say why.
- **It says when it does not work.** Agents can file a ticket about the memory
  itself, and what goes wrong is logged. Normal work logs nothing.
- **Child agents on your terms.** The parent decides whether a child sees
  nothing, the shared items, or everything. "Nothing" is useful for an
  independent second opinion.

## Install

You need Node.js 22.16 or newer.

```sh
git clone https://github.com/Alex-R-A/multi-agent-memory-mcp.git
cd multi-agent-memory-mcp
npm install
node src/cli.js init
```

`init` creates the database at `~/.memory-mcp/memory.sqlite3`. Then register the
server with your clients, from the same folder:

```sh
claude mcp add --scope user memoria-maxima-mcp -- node "$PWD/src/server.js"
codex mcp add memoria-maxima-mcp -- node "$PWD/src/server.js"
```

Any other client that starts local MCP servers can run the same
`node /path/to/src/server.js`. Keep the folder in place, because the clients run
the server from it. Sessions that are already open need a restart.

There is no npm package yet.

## First use

The server tells agents when to use it, so you can simply work. To try it, tell
one agent:

```text
Save to memory that we store all times in UTC, and why: two bookings
overlapped when the clocks changed.
```

Then ask another agent, in a new session in the same project:

```text
Which time zone should the new report use?
```

Claude Code also has a memory of its own, which is on by default and which other
clients cannot read. Some models save a second copy there.
[Usage](docs/Memory%20MCP%20Usage.md#claude-codes-built-in-memory) compares the
two and shows how to turn it off.

To bring over what Claude Code has already noted for all your projects, look
first and then import:

```sh
node src/cli.js import claude --dry-run
node src/cli.js import claude
```

## Passwords and keys

A plain note is stored unencrypted and shows up in searches, which is wrong for a
password. Agents can save it as a `secret` instead, which is encrypted with a key
from the environment variable `MEMORY_KEY`. Everything else works without that key. [Usage](docs/Memory%20MCP%20Usage.md#encrypted-secrets)
explains how to set it.

This protects the database file and its copies. It does **not** hide a password
from agents: one that opens a secret gets it in plain text, so it also appears in
that session's transcript and goes to the model provider. If you lose the key,
the secrets are lost.

## Good to know

- This is an early version. It has been tested on macOS only.
- Backups are not automatic. `node src/cli.js backup FILE.gz` makes a checked and compressed copy,
  also while agents are working. [Usage](docs/Memory%20MCP%20Usage.md#backups) shows how to run it every day
  and how to restore a copy.
- Folders and personal items keep results relevant. They are not a security
  barrier, since every program under your account can open the file.
- Moving a project folder leaves its items at the old path.

## Development

```sh
npm test
```

[Implemented Architecture](docs/Memory%20MCP%20Implemented%20Architecture.md)
describes the code, the measurements behind its design, and what was not tested.

## License

[Apache License 2.0](LICENSE)
