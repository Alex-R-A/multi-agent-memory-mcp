# Memory MCP Usage

This is the initial implementation slice. It provides a local MCP server and a CLI using the same SQLite database. Ordered goals, goal posts, attachment-specific records, automatic checkpoints, and automatic identity recovery are not implemented yet.

## Setup

Node.js 22.16 or newer is required. On the tested Node.js 22.23.4 installation, the built-in SQLite module is experimental and emits a warning on stderr.

From the repository directory, install the dependencies and create a database:

```sh
npm install
node src/cli.js init
```

The default database is `~/.memory-mcp/memory.sqlite3`. Both the server and CLI use `--db` first, then the `MEMORY_MCP_DATABASE` environment variable, then that default. A configured path must be absolute. The `init` command refuses to replace an existing file; other operations require an already initialized, compatible database.

For a version-one database, stop older server processes, make a SQLite-aware backup, and run `node src/cli.js migrate` with the same database path. Migration checks current content against its revision, converts and verifies each historical body, and commits the schema change in one transaction. It needs temporary disk space and SQLite native memory for the largest legacy revision. An older server that checks the schema version will reject the migrated database. A new server will not open a version-one database until it is migrated.

Start the server with `node /absolute/path/to/memory_mcp/src/server.js`, optionally followed by `--db` and the absolute database path. It communicates over standard input and output and identifies itself as `memoria-maxima-mcp`. Configure the MCP client with `memoria-maxima-mcp` as the registration name, launch that command, and select the same database as the CLI. [Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) describes client configuration. Registering a server changes Codex configuration; this project does not do that automatically.

An MCP input message is limited to 10 MiB of serialized bytes, including the JSON-RPC envelope and any escaping. When this limit is exceeded, the server reports a transport error on stderr and closes the connection; the request is not processed. Use the CLI for larger writes. CLI input and full content replacements are still parsed in memory, so available memory limits their size.

## Claude Code's Built-In Memory

Claude Code keeps its own notes for each project, which it calls auto memory. It is on by default, separate from this server, and stored as files in `~/.claude/projects/<project>/memory/`. Codex and other clients do not load those files, so a fact saved there is missing from the shared memory.

The two compete. On 2026-12-25, with Claude Code 2.1.358 and a prototype of the next version of this server, Fable saved project facts in the built-in memory in 4 of 5 sessions, and in 2 of those it saved nothing through MCP. Sonnet did so in 0 of 5.

### Effect On Compaction

Compaction does not depend on the built-in memory. Claude Code replaces the conversation with a summary whether it is on or off. The difference is what comes back afterwards:

- On: the first 200 lines or 25 KB of the project's `MEMORY.md` index are loaded at session start and again after compaction.
- Off: those notes are neither written nor loaded. Nothing from this server is loaded automatically either; the agent has to call `get_context`.
- Either way: the summary, the system prompt, and the project's root `CLAUDE.md` remain available.

Four test sessions were compacted, with Fable and Sonnet, each with the built-in memory on and off. All four summaries were made, at about the same length for each model, and every follow-up question was answered correctly. The sessions held only 34,000 to 39,000 tokens, so this does not show what a much longer session loses.

### Switching Safely

Keep the built-in memory on until this server can replace it. Then, in this order:

1. Copy the existing built-in notes into this server. Turning the feature off stops Claude from loading them.
2. Make sure context is loaded again after compaction. An instruction to call `get_context` depends on the agent following it. Claude Code can also run a `SessionStart` hook with the `compact` matcher, whose output is added to the compacted context. That hook has not been built or tested here.
3. Turn the built-in memory off for one project by setting `"autoMemoryEnabled": false` in that project's Claude Code settings, and work through at least one long session with a compaction.
4. Turn it off everywhere through `/memory`, or with the environment variable `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. The variable overrides the setting.

Codex has a similar feature named `memories`. It was off in the Codex CLI 0.179.0 installation checked on the same date; `codex features list` shows its state.

Official references: [Claude Code memory](https://code.claude.com/docs/en/memory), [what survives compaction](https://code.claude.com/docs/en/context-window#what-survives-compaction), and [hooks](https://code.claude.com/docs/en/hooks#sessionstart).

## Session Identity

Run `node src/cli.js new_session_id` to generate a UUID. Preserve that UUID outside conversation text that may be compacted; generating a new UUID does not recover an earlier session's personal memories. Each write requires the writer's UUID. Shared reads may omit it, but then personal context is unavailable.

A child can call `register_session` with its own `session_id` and `parent_session_id`. It can then read the parent's eligible personal records as well as its own, but cannot edit the parent's personal records. Registering the same relationship again is safe; changing an existing relationship is rejected.

Session UUIDs and parent relationships are cooperative identifiers, not authentication. Another caller that supplies the same UUID or claims a parent relationship can access the corresponding personal records. Actual identity preservation across compaction has not been tested.

## CLI Operations

Run `node src/cli.js --help` for the available operations and their arguments. Operations take a JSON object using `--args`; use `--args -` to read that object from standard input. Successful responses are JSON on stdout and include the opened database path. Errors are JSON on stderr and return a nonzero exit status; the Node.js experimental warning may also appear on stderr.

For example, run `node src/cli.js add_memories --args -`, then supply a JSON object like the one below and end standard input. Replace the directory with an existing absolute directory and the session placeholder with the UUID for the current session.

```json
{
  "directory": "/absolute/path/to/project",
  "session_id": "replace-with-the-current-session-uuid",
  "entries": [
    {"category": "prime_directives", "content": "An example directive", "visibility": "shared"},
    {"category": "project", "content": "A personal checkpoint", "visibility": "personal", "tags": ["current work"]}
  ]
}
```

`add_memories` creates all entries in one transaction, with one to 100 entries per call. Categories are strings; common values include `prime_directives`, `user_instructions`, `environment`, `project`, and `history`. Content must not be blank. A record can have up to 50 tags, each at most 128 UTF-16 code units; categories are limited to 128 and titles to 512. A shared record is the default. A record marked `global: true` must be shared and is visible from every directory using the database.

`list_memories` returns metadata and a continuation cursor, with the most recently written records first. Repeat the same filters, item limit, and response byte limit when continuing. Cursors from earlier list implementations are rejected; restart the list if that happens. Without a tag it searches the requested directory and its ancestors; with a tag it searches the directory and all descendants. Either can be overridden with `directory_scope`. Global records are included in both scopes. Tag searches return metadata and tags, not the memory body. Tag equality uses JavaScript uppercase conversion; Unicode normalization and locale-specific matching are not applied.

Use `read_memory` with a record ID to retrieve content. When it returns `next_cursor`, supply that cursor with the same record ID and directory to continue reading the same revision. `max_chars` limits content in Unicode code points, not tokens. List and revision cursors return `PAGINATION_CHANGED` when their visible results change; restart the list. Unrelated private writes do not invalidate a cursor, and continuous visible changes can prevent a complete traversal.

`update_memory` and `delete_memory` require the record's returned `source_directory`, the writer's UUID, and its current `expected_revision`. An obsolete revision fails instead of silently overwriting a newer one. Updates can replace content, title, tags, or the global flag. Promoting a personal record to global shares its current version; earlier personal revisions keep their original visibility. Deletion hides a record from normal results but retains its revisions. Use `include_deleted` to inspect retained history; restoring a deleted record is not implemented.

For `add_memories`, `update_memory`, and `delete_memory`, an optional `request_id` lets a caller safely retry an uncertain result. Reuse the same ID and arguments with the same session UUID; the server returns the committed result. Reusing that ID for different arguments or another operation returns `REQUEST_ID_CONFLICT`. IDs are case-sensitive strings up to 128 UTF-16 code units, and receipts are retained. Without a request ID, a lost response can still leave the outcome ambiguous or allow a duplicate create.

`get_context` returns a bounded selection of applicable records, with directives first and personal records ahead of ordinary shared notes. Among personal records at the same directory and priority, it selects the most recently written first. `max_content_chars` bounds returned titles and body text in Unicode code points. The result marks truncated fields and reports visible omitted records; it does not designate a current handoff or verify freshness.

`get_context`, `list_memories`, `list_revisions`, and `read_memory` accept `max_response_bytes`, defaulting to 65,536 and capped at 262,144. It bounds the UTF-8 serialized successful MCP tool result, including metadata and both text and structured representations, but excludes JSON-RPC and client framing. The calculation reserves space for modern protocol metadata even for older clients and CLI calls. A byte-limited result reports `response_limited`; list excerpts also report `excerpt_truncated`. If required metadata or a single character cannot fit, the operation returns `RESPONSE_LIMIT_TOO_SMALL`. These byte limits are not token limits and cannot prevent a client from truncating the response further.

## Directory Behavior

Existing directories are resolved to physical paths. A child sees eligible records from its physical ancestors, plus global records; siblings do not automatically inherit each other's records. This can differ from logical ancestry through a symlink. A descendant tag search does not include unrelated siblings. Direct reads, revision lists, and mutations can use the returned source directory when it no longer exists and its surviving ancestors can still be resolved. Directory-based discovery requires an existing directory.

## Verification And Limits

Run `npm test` for storage, privacy, pagination, revision, migration, CLI, and local MCP protocol tests. These tests use temporary databases and do not verify an actual client compaction or automatic handoff. Record history is not a backup of the database.

Listing and context retrieval scan the session's visible metadata before directory and tag filtering. Revision bodies are stored in chunks, so paged reads and metadata-only edits do not load a whole body into the Node heap. A full content replacement still has to be supplied and parsed as one request. Each revision retains its own body chunks, so repeated metadata edits to a large record increase disk use. Migration rollback was tested after an injected failure and a killed process; those checks do not establish power-loss behavior on every filesystem.
