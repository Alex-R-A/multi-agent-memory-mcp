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

Start the server with `node /absolute/path/to/memory_mcp/src/server.js`, optionally followed by `--db` and the absolute database path. It communicates over standard input and output. Configure the MCP client to launch that command and select the same database as the CLI. [Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) describes client configuration. Registering a server changes Codex configuration; this project does not do that automatically.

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

`list_memories` returns metadata and a continuation cursor, with the most recently written records first. Repeat the same filters and limit when continuing. Cursors from before the revision-sequence ordering change are rejected; restart the list if that happens. Without a tag it searches the requested directory and its ancestors; with a tag it searches the directory and all descendants. Either can be overridden with `directory_scope`. Global records are included in both scopes. Tag searches return metadata and tags, not the memory body. Tag equality uses JavaScript uppercase conversion; Unicode normalization and locale-specific matching are not applied.

Use `read_memory` with a record ID to retrieve content. When it returns `next_cursor`, supply that cursor with the same record ID and directory to continue reading the same revision. `max_chars` limits content in Unicode code points, not tokens. List pagination is live and may repeat or miss records changed between pages.

`update_memory` and `delete_memory` require the record's returned `source_directory`, the writer's UUID, and its current `expected_revision`. An obsolete revision fails instead of silently overwriting a newer one. Updates can replace content, title, tags, or the global flag. Promoting a personal record to global shares its current version; earlier personal revisions keep their original visibility. Deletion hides a record from normal results but retains its revisions. Use `include_deleted` to inspect retained history; restoring a deleted record is not implemented.

`get_context` returns a bounded selection of applicable records, with directives first and personal records ahead of ordinary shared notes. Among personal records at the same directory and priority, it selects the most recently written first. `max_content_chars` bounds returned titles and body text in Unicode code points; metadata and protocol framing are outside that limit. The result marks truncated fields and reports visible omitted records. It does not provide a strict token or total-response limit, designate a current handoff, or verify that stored information remains fresh.

## Directory Behavior

Existing directories are resolved to physical paths. A child sees eligible records from its physical ancestors, plus global records; siblings do not automatically inherit each other's records. This can differ from logical ancestry through a symlink. A descendant tag search does not include unrelated siblings. Direct reads, revision lists, and mutations can use the returned source directory when it no longer exists and its surviving ancestors can still be resolved. Directory-based discovery requires an existing directory.

## Verification And Limits

Run `npm test` for storage, privacy, pagination, revision, CLI, and local MCP protocol tests. These tests use temporary databases and do not verify an actual client compaction or automatic handoff. Record history is not a backup of the database. Retry receipts are not implemented, so after a lost write response the caller cannot assume a revision conflict proves whether its earlier write committed.

Listing and context retrieval scan the session's visible metadata before directory and tag filtering, then load bodies only for selected results that need them. Paged reads, selected excerpts, and mutations still load a whole record or revision into the Node heap. A record larger than the available heap can terminate the process even when the requested page is small. In a local test, attempted updates and deletes that terminated this way left the original record and revision intact; this does not cover every failure timing or filesystem condition.
