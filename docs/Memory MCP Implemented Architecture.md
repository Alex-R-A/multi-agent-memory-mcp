# Memory MCP Implemented Architecture

This document describes the code in the current repository, not the broader [architecture proposal](Memory%20MCP%20Architecture%20Proposal.md). The server is named `memoria-maxima-mcp`. It provides directory-scoped text records through a local MCP server and a CLI backed by the same SQLite database. [Usage](Memory%20MCP%20Usage.md) covers setup and commands.

Ordered goals, goal posts, attachment-specific records, automatic checkpoint creation, and automatic session identity recovery are not implemented. A caller can store prose or a reference in a generic record, but the server does not assign goal status, manage a queue, fetch attachments, or infer when a checkpoint should be written. Ledger remains separate.

## Processes And Interfaces

The implementation uses Node.js 22.16 or newer, the official MCP SDK, and Node's built-in `node:sqlite` module. The MCP server uses standard input and output; the CLI opens the database directly. Both call the same operations in `src/memory.js`. Multiple MCP server processes and CLI invocations can use one database file, subject to SQLite locking and their filesystem permissions.

The database path is chosen by explicit `--db`, then `MEMORY_MCP_DATABASE`, then `~/.memory-mcp/memory.sqlite3`. The path must be absolute. Initialization is explicit and refuses an existing file. Normal opens require an existing database with the expected application ID and schema version. Successful tool and CLI responses identify the opened database. MCP initialization also identifies the database and CLI script.

The MCP server exposes the following implemented tools. Fields after a semicolon are optional.

| Tool | Inputs | Current behavior |
| --- | --- | --- |
| `new_session_id` | None | Generate a UUID without registering or preserving it. |
| `register_session` | `session_id`; `parent_session_id` | Persist an optional direct-parent relationship. An identical registration is idempotent; adding or changing a parent after registration conflicts. |
| `add_memories` | `directory`, `session_id`, `entries`; `request_id` | Atomically create one to 100 text records and return their IDs and revisions. |
| `list_memories` | `directory`; `session_id`, `directory_scope`, `categories`, `tag`, `visibility`, `personal_owner`, `include_deleted`, `limit`, `cursor`, `max_response_bytes` | List visible metadata in most-recent-write order. Non-tag results include excerpts; tag results omit body excerpts. |
| `read_memory` | `directory`, `record_id`; `session_id`, `revision`, `max_chars`, `cursor`, `include_deleted`, `max_response_bytes` | Read a current or retained historical body in pages pinned to one revision. |
| `update_memory` | `directory`, `session_id`, `record_id`, `expected_revision`, `changes`; `request_id` | Replace content, title, tags, or the global flag. A stale revision fails. |
| `delete_memory` | `directory`, `session_id`, `record_id`, `expected_revision`; `request_id` | Soft-delete a record and retain its revisions. |
| `list_revisions` | `directory`, `record_id`; `session_id`, `include_deleted`, `limit`, `cursor`, `max_response_bytes` | List visible revision numbers, authors, timestamps, and change types, newest first. |
| `get_context` | `directory`; `session_id`, `categories`, `max_items`, `max_content_chars`, `max_response_bytes`, `include_ancestors` | Return a bounded, prioritized view of eligible records with truncation and omission information. |

The CLI exposes these operations using JSON arguments, as well as explicit `init` and `migrate` commands. MCP calls return structured content and a JSON text representation. Tool failures return an error code and message. The MCP input buffer is limited to 10 MiB including the serialized request envelope; an oversized message closes the connection. CLI input is not subject to that MCP limit, but is parsed in memory.

## Records And Storage

Each current record has a UUID, physical origin directory, category, body, optional title and tags, visibility, optional personal owner, global flag, creator and last writer, timestamps, revision, and deletion marker. Categories are nonempty strings; `prime_directives`, `user_instructions`, `environment`, `project`, and `history` are conventions, and custom categories are allowed. Category labels alone do not implement specialized goal or attachment behavior.

Tags are optional. A record accepts up to 50 tags, each at most 128 UTF-16 code units. Deduplication and tag matching use JavaScript uppercase conversion; Unicode normalization and locale-specific matching are not applied. A title is limited to 512 UTF-16 code units and a category to 128. The body must be nonblank. Updates replace the complete content or tag list when those fields are supplied; a null title clears it.

Schema version two uses these tables:

| Table | Implemented contents |
| --- | --- |
| `memory_records` | Current record metadata, creation sequence, and a placeholder content column. |
| `memory_revisions` | One metadata snapshot per record revision, with author, timestamp, and operation. Each snapshot retains its own scope and visibility. |
| `memory_chunks` | Ordered UTF-16LE body chunks for every retained revision. |
| `sessions` | Session UUID and optional direct parent UUID. |
| `write_receipts` | Session and request ID, operation fingerprint, and committed result for supported retryable writes. |

Bodies are stored in chunks of at most 16,384 UTF-16 code units, without splitting a valid surrogate pair at a chunk boundary. Paged reads do not load a whole body into the Node heap. Each revision retains its own chunks, including metadata-only edits and deletion, so repeated edits to a large record increase database size. Full replacement content is still received and parsed as one request.

## Directory Scope And Visibility

Existing directories are resolved to physical paths, including symlink targets. Directory inheritance follows physical ancestors, not the logical parent of a symlink. Discovery requires an existing directory. Direct reads and mutations can address a missing source directory when the server can resolve its surviving ancestors; this cannot recover the former target of a removed or retargeted symlink. Project moves and separate worktrees are not automatically mapped to one identity.

Shared records are visible within their directory scope. A global record is shared and visible from every directory using the database. Global records remain eligible when ancestor inheritance is disabled or a descendant tag search is requested. Sibling directory records do not otherwise inherit from one another.

Personal records belong to the writing session. Their owner and a registered direct child can read them when directory scope permits. A child cannot edit or delete the parent's personal records, and the parent does not automatically receive the child's personal records. Any session can edit or delete a shared record. Supplying a session UUID on reads includes its eligible personal context; omitting it gives shared-only reads. The `personal_context_available` flag indicates that a session ID was supplied, not that a checkpoint was found.

Session UUIDs and parent claims are cooperative identifiers, not authentication. A caller can supply another UUID or claim a parent relationship. The host must preserve a session UUID outside context that may be compacted. Registration is not required for ordinary reads or writes; it is needed for a child's access to its direct parent's personal records.

Setting `global` to true on a personal record immediately publishes its current version as shared. Its earlier personal revisions retain their original access rules. Setting global scope to false does not turn a shared record into a personal record. Direct reads and revision lists check access to both the current record and the selected historical revision.

## Retrieval And Pagination

`get_context` selects prime directives first, then user instructions, the caller's personal records, permitted parent personal records, project and environment records, and other categories. Within those priorities it favors nearer directories; personal records at the same directory and priority use most-recent-write order. Content or records can be excluded by the limits, and the response labels truncation and counts visible omissions. It does not identify a designated handoff or verify whether a stored claim remains current.

An untagged list defaults to the requested directory and its ancestors. A tag search defaults to that directory and all descendants; the caller can explicitly select either scope. Category filters use exact case-sensitive strings, while tag matching is case-insensitive. Visibility filtering occurs before pagination. A list cursor is tied to the selected filters and limits and detects changes to the visible result set; continuation then returns `PAGINATION_CHANGED` and the caller must restart. This is not a retained search snapshot, and continuous writes can prevent a traversal from finishing.

A record-read cursor pins the record and revision, so a concurrent update cannot mix bodies from different revisions. The server checks access again on each page. `include_deleted` is required to inspect a deleted current record or its retained history; no same-ID restore operation is implemented.

`get_context`, `list_memories`, `list_revisions`, and `read_memory` bound successful serialized MCP results by `max_response_bytes`, default 65,536 and maximum 262,144 bytes. The calculation includes text, structured content, and space for modern protocol metadata, but excludes JSON-RPC and client framing. Character limits use Unicode code points, not model tokens. If essential metadata or the next character cannot fit, the operation returns `RESPONSE_LIMIT_TOO_SMALL`. A client can still truncate a response independently.

## Changes, History, And Recovery

Each write uses a SQLite `BEGIN IMMEDIATE` transaction. The current metadata, revision snapshot, body chunks, and optional retry receipt commit or roll back together. Reads use a transaction for a consistent database snapshot during one operation. The server configures a five-second SQLite busy timeout and returns `DATABASE_BUSY` when the database remains locked. It does not select a journal mode itself.

Updates and deletes require the current `expected_revision` and the exact returned `source_directory`. A conflicting revision returns `REVISION_CONFLICT` rather than replacing a newer change. `request_id` is optional for create, update, and delete. The key is scoped to a session across these operations; an identical retry returns the committed result, while different arguments or a different operation return `REQUEST_ID_CONFLICT`. Receipts are retained. Without a reused request ID, a lost response can leave the result uncertain.

Deletion hides the current record from ordinary reads and creates a retained deletion revision. Revision history is per record, not a database backup or a snapshot of the entire project. The API does not offer permanent deletion or restoration.

Version-one databases require the explicit CLI migration. In one transaction the migration verifies current content against its current revision, converts and verifies each historical body, removes the old body copies from metadata, and updates the schema version. Stop older server processes and take a SQLite-aware backup first. Migration requires temporary disk space and SQLite native memory for the largest legacy revision.

## Verification And Limits

The test suite exercises the local MCP and CLI, version migration and rollback, revision-pinned reads, directory and session visibility, interrupted writes, retry receipts, lock conflicts, and bounded pagination. Process termination tests do not establish behavior under physical power loss. Cross-process tests do not cover every possible interleaving or sustained load.

No test has established that a real Codex client preserves a memory UUID across compaction or writes a useful checkpoint before an interruption. The CLI can recover existing memory when the server connection is unavailable, provided it can open the same database and the caller retains the required UUID and directory.
