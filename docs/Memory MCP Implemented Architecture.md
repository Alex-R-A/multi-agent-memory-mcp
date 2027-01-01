# Memory MCP Implemented Architecture

This describes the code in this repository, version 0.7.1. [Usage](Memory%20MCP%20Usage.md) covers setup and commands. If a `docs/Archive` folder exists, it holds older plans that do not describe the current code.

## Purpose And Boundaries

One memory for every LLM agent on this computer, whichever client it runs in. It stands alone: it does not need Ledger and does not copy its tickets. The only tickets here are about this server itself. There is no interface for people, no embedding model and no network access.

The design is measured against what an agent needs: right answers with few calls and little text. Where two options were tested, the numbers are given below.

## Files

| File | Responsibility |
| --- | --- |
| `src/definitions.js` | The server instructions and the eight tool descriptions. The wording was tested with real agents, so change it only together with a new trial, see [Repeating The Trials](#repeating-the-trials). |
| `src/server.js` | MCP over standard input and output. Finds out from the host which session and agent is calling. |
| `src/cli.js` | The same tools on the command line, plus the upkeep commands. |
| `src/tools.js` | What each tool does, its argument checks, its limits and the text it returns. |
| `src/items.js` | Items, versions, visibility, search, links and goal order. |
| `src/database.js` | Schema, transactions, opening and creating. |
| `src/backup.js` | Backups: make, check, compress, send and compare. |
| `src/log.js` | The defined issues, writing them down and showing them. |
| `src/secrets.js` | Encryption, and recognising passwords in places where they must not be. |
| `src/import.js`, `src/migrate.js` | Notes from Claude Code and Serena, and the upgrade from version 2. |
| `src/text.js` | Splitting queries into words, and short text forms. |

The server and the command line call the same `runTool`. Several server processes and commands can use one database at the same time.

## Storage

| Table | Contents |
| --- | --- |
| `items` | The current state of each item: folder, name, owner, kind, state, summary, tags, goal position. |
| `versions` | Every version with its summary, state, reason, author and time. |
| `bodies` | The texts and files. Versions that did not change the text share one body. |
| `search` | The full-text index. |
| `aliases` | Earlier names of renamed items, so old links keep working. |
| `seen` | Which version each session last read. Also tells a resumed session what is new. Entries expire after 60 days. |
| `child_keys` | Keys handed to child agents. |

Indexes on `items` cover the folder and name, the name alone, global items and removed items. The last two are partial and hold only those rows. A test runs all tools and fails if any of their queries walks a whole table.

- The search index keeps no second copy of the text. At 20,000 notes that takes 24 MB instead of 66 MB, at the same speed. A prefix index gained nothing and was left out.
- The database uses write-ahead logging. A save takes 0.07 ms instead of 0.29 ms, and agents can read while another one saves. With the default mode they got "database is locked".
- Every save is one transaction that takes the write lock at its start. Reads take no write lock, except to note a version the session had not seen.

Measured on this computer, in milliseconds (median):

| Call | 4,000 notes | 50,000 notes in 30 projects |
| --- | --- | --- |
| `start` with a task | 14 to 19 | 35 to 37 |
| `find`, three words | 4 to 6 | 16 to 18 |
| `read` with links | 0.5 | 1 |
| `write` | 5 to 7 | 20 |
| `edit`, `mark` | 0.2 or less | 0.2 or less |

Before lists were driven from the folder indexes, `start` took 318 ms at the larger size.

The search figures hold when the words are fairly rare. SQLite ranks every matching note of all projects before other projects are filtered out, so the cost grows with the number of matches in the whole database. In the worst case, with 50,000 notes that nearly all contain every search word, `start` takes about 270 ms and `find` about 140 ms. With the 676 real notes of 2026-12-25 every tool answers in under 3 ms.

Checked on 2026-12-25 and left as it is, because the gain does not pay for the change:

- Filtering other projects out one step earlier: 7 percent faster in the worst case, slightly slower on the real notes, same results.
- A larger memory cache or memory mapping: no clear gain.
- Indexes on `versions.body`, `aliases.item` and `seen.item`: only `erase` would use them. It takes 24 ms without them at the larger size, and they would slow down every save.
- Opening a long note looks up every possible item name in its text one at a time, up to 350 lookups. Together they take 1.4 ms.

## Visibility

An item is visible from its own folder, from folders inside it, and from the folders above it, and everywhere if it is global. Folders are resolved to physical paths, so a symlink leads to the same memory. A personal item is visible only to the session that saved it. When a personal item is shared, its earlier versions stay private.

Writing a name that already exists in the same folder or above it means that item, so a subfolder cannot silently hide a rule. If several items have the name, the nearest one is meant, for reading and for writing: the own folder first, then the folders above it, then global items. Folders inside the current one are equally near, so if several of them have the name, `read` shows one and says where it is, while `edit` and `mark` refuse until `directory` names the folder. They also refuse when the nearest item of that name was removed and the next one lies further away; otherwise removing an item twice would remove the one of the parent folder or a global one. An earlier name of a renamed item still leads to it, unless another item has that name now. `start` in a folder also lists the rules of folders inside it, after its own, and says for which folder they are. These rules keep results relevant. They are not a security barrier, since every process of the same user can open the file.

## Sessions And Child Agents

Agents do not handle identifiers. What the hosts provide was measured on 2026-12-25:

- Claude Code 2.1.358 sets `CLAUDE_CODE_SESSION_ID` for the server. The server keeps running through `/clear`, so personal items remain visible after it. Child agents look exactly like their parent.
- Codex CLI 0.179.0 sends the session and the calling thread with each request, so children are recognised.
- Any other client gets one session per server process.

Because Claude Code does not tell children apart, `children` hands out keys. While a child without memory (`none`) exists, every call in that session needs a key and a call without one is refused, so that child cannot read memory by accident. Otherwise a call without a key counts as the parent's. Until 2026-12-25 any child made keys necessary, which caused most of the refusals in the trials below. The price is that a child which forgets its key could see its parent's personal items. A child cannot save or change rules and cannot give its own children more access than it has.

## Changes And History

Replacing an item requires having read its current version, and a reason. This replaced revision numbers, which agents had to carry along. The author of a version knows it without reading it, but only if they also knew the one before: adding a line or changing the state is no proof of having seen what others changed. An exact edit needs no earlier read, because the old text must match, once, or with `all` everywhere. Tags keep no history, so replacing them needs the item read as well. A new summary passed along with an exact edit is refused if the item changed since the agent last looked, because the match proves nothing about the summary. Only what a reply showed counts as read: not an item that `start` had no room for, and not a text of which `match` showed a few lines.

A small change goes through even if another agent changed the item just before. The reply then says what that change was, since the news below lists only items whose last change is someone else's. The same holds for a goal that another agent already marked as being worked on: Haiku passed that on in six of six sessions.

A rule marked doubtful stays among the rules in `start`, with that word, until someone settles it.

Each version stores a fingerprint of the call that made it. If the same call arrives again while that version is still current, the reply is "Already saved" and nothing changes. Moving a goal is the exception, because other goals may have moved in between. This replaced request identifiers. The fingerprint includes `MEMORY_KEY`, because a plain hash would let someone holding the file test guesses of a short password.

## Keeping Summary And Text In Step

Other agents often read only the summary, so an old fact there does more harm than one in the text. When `edit` replaces words in the text, it makes the same change in the summary if the words stand there exactly once (with `all`, any number of times) and not as part of a longer word or number. The reply quotes the summary either way, so that the agent can correct it. Two cases are left alone: the summary of a secret, which is not encrypted and could receive the new password, and that of a copied file.

`write` without a text changes only the summary of an existing item and keeps its text, unless the summary was the text. A secret is refused without its content.

## News From Other Agents

Agents working at the same time do not think of looking for what the others did meanwhile. Each reply therefore ends with the items others saved since the session's last call: the newest three, then a count. Items the reply already shows are left out. A removed item is named with the reason, unless it was also created since then: in a trial, one of five Haiku sessions noticed that a decision it had relied on was withdrawn, and all ten did once the reply said so. The last look is kept in the server process for each folder, because a look at one project says nothing about another; after a session was resumed it is the newest version of that folder's items recorded in `seen`. The query starts from the new versions and not from the items in view. On 12,000 notes it adds 0.2 ms when one item is new, and about 35 ms if all 12,000 are.

## Tickets And Log

`feedback` saves a note in the folder of this repository, whatever project the agent works in. There is no table for tickets, because items already have states, history, search and the news for other sessions. The tool works without a key, since a refused key may be what the ticket is about, and it shows nothing but other tickets. Those with a similar title are shown with their outcome, because agents give the same wish a new title nearly every time, and the reason for an earlier decision can answer them or bring a better argument. The tickets of Ledger and Agent Chat showed both. Its description says that problems of the project belong in `write`; see [the trials](#decisions-backed-by-trials).

The log has a fixed list of issues in `src/log.js`; [Usage](Memory%20MCP%20Usage.md#tickets-and-log) explains each. Nothing else is written, so an empty log means that none of them happened. How the list was made: every error code, every caught error, every silent limit and every assumption about the hosts was taken from the source, and each was either given an issue or left out for a reason.

- Refusals that tell an agent what to do next are the design at work, for example "read it first". They count only when an agent gets stuck on them.
- A test takes every error code from the source and fails if one is not assigned. Until then an unknown code counts as a fault. Another test brings about every issue on the list, and one runs normal work and expects no log file.
- The log is a file and not a table, so that it works when the database does not. If it cannot be written, `start` says so in this repository.
- Issues carry the names of arguments, never the content. Error messages can quote names, summaries and searches. A message that looks like it holds a password is replaced, and the name of a new secret is left out.
- Each issue is written once per session and server process. The number of entries therefore says how many sessions met it, not how often.
- An issue from a session that still runs older code is marked as such.

Looking for these places also showed one that nobody would have noticed. If the database or its `-wal` file is removed or replaced while a server has it open, saves go into a file without a name: the agent reads "Saved" and nobody else ever sees it. Every transaction now compares the files first and refuses with `DATABASE_LOST`. That costs about 0.005 ms a call.

## Search

SQLite's `bm25` ranks the results, with the name, summary and tags weighted above the text (8, 6, 5 and 1). Any matching word counts. A second measure, the share of the query's rarer words an item covers, only decides which results are close enough to list. The reply states how many items matched and which words were found nowhere, so an agent knows when it has seen everything.

On 100 questions written by two other models, against 3,276 real notes, `start` with the question listed the right note among its few matches in 72, and `find` with a short query in 91. Search by meaning was considered and left out: it needs a model and a second index, and the misses that remained did not justify either.

## Decisions Backed By Trials

| Choice | Evidence |
| --- | --- |
| Reading several items or a whole topic in one call, and stating what a reply left out | 24 of 24 tasks right with 66 calls, against 21 of 24 with 206 calls for the earlier tool design. |
| Not showing short notes in full inside search results | Saved only 6 percent of the text. |
| Asking for `start` before the first reply | Agents skipped memory in 0 of 16 sessions, against 4 of 16 with softer wording. |
| No reminders about loose findings in replies | They made no measurable difference to what later sessions knew. |
| The introduction lists what to save and asks to check before every answer | See the virtual projects below. |
| Asking for `find` when the user returns with another question | In a story where a session is continued after four weeks, Haiku knew 10 and 12 of 12 facts, against 5 and 6 without the sentence. |
| Asking for a ticket whenever the memory could not do what was needed | Asked for something the memory cannot do, Haiku told only the user in 3 of 3 sessions when the text said "if it lacks something you need, say so". With the present wording it filed a ticket in 4 of 4, and about once in ten sessions also one about another tool. |
| No rule to keep one goal per task and one item per finding | It led to 57 saved items instead of 34 in six stories, with the same result and no fewer outdated items. |

These trials were small and used two Claude models on invented projects and copies of real notes.

### Virtual Projects

On 2026-12-25 agents acted out invented projects: debugging, features, migrations, research and documentation, each over several sessions and some with child agents. For every fact that an agent needed and another had been told, Sonnet judged whether it had arrived. The texts and the behaviour were tested together, not one by one.

| | Before | After |
| --- | --- | --- |
| Needed facts that arrived, Haiku, eight stories | 23 of 109 | 91 of 109 |
| Harmful actions in them | 17 | 6 |
| Everyday requests done right, Haiku | 45 and 47 of 52 | 52 of 52 |
| Needed facts that arrived, Sonnet, three stories | 37 of 42 | 41 of 42 |
| Calls, Haiku and Sonnet | 112 and 76 | 180 and 99 |
| Saved items, Haiku | 18 | 54 |

- Most stories were played once, and the same story moves by three or four facts between runs. Two of the eight had also guided the wording.
- The agents could not really read files, which makes memory look more useful than it is and led to notes about blocked work.
- About four in ten saved items were outdated at the end of a story, before and after. No wording changed that.
- The introduction and tool descriptions grew by about 2,600 characters.
- Haiku is the main test for every text an agent sees. A stronger model is then checked for extra calls.

### Repeating The Trials

The `trials` folder holds the 20 stories and three programs. They start real Claude Code sessions, so they need the `claude` command and use up its quota. Every session gets an empty database in a temporary folder; the real memory is not touched.

```sh
node trials/requests.js --repeats 2
node trials/play.js --label new job-queue ios15 preview-env
node trials/play.js --label old --src ../old-version/src job-queue ios15 preview-env
node trials/judge.js old new
```

- `requests.js` makes 30 everyday requests and checks the database after each. One round takes about a minute.
- `play.js` plays the stories in `trials/stories`, all of them if none is named. A story takes one to two minutes; `--width` sets how many run at once, `--model` which model plays.
- `judge.js` has Sonnet judge what was not judged yet, and compares the labels on the stories they share.
- `--src` tests another version. That folder needs its dependencies installed.
- Failed sessions are reported and not counted. Play a story that failed again under the same label; finished ones are skipped.
- The stories guided the present wording, so a new wording should also be tried on new ones.
- Results are kept in `trials/results`, which git ignores.

## Secrets

The text of a `secret` is encrypted with AES-256-GCM. The key is derived with scrypt from `MEMORY_KEY` and a random salt for each version. That text is not in the search index and is shown only when the item is read by its own name, not through its topic. A secret cannot be replaced by an ordinary item, and a file saved as one leaves no fingerprint. The name, summary, tags and reasons are not encrypted and appear everywhere, so a save that repeats a possible password there is refused: any word of at least eight characters with a digit, in the usual forms such as `PASSWORD=X`, JSON or `user:X`. Addresses, paths and dates may be repeated. Turning a note into a secret encrypts its earlier versions, hides summaries that repeated part of it, and rebuilds the search index. Old copies of the changed pages can remain in the write-ahead log until SQLite reuses it, and in backups made earlier. An item that ever held a file that is not text cannot become a secret, because that version cannot be encrypted.

## Limits

| What | Limit |
| --- | --- |
| `start` | 8,000 characters |
| `find` | 10 matches a page, 40 in a list, at most 100 |
| `read` | 12,000 characters, then it continues by line; 20,000 for a topic |
| Short match shown in full by `start` | 1,000 characters, 3,000 together |
| Name, summary | 120 and 200 characters; a summary is accepted up to 300, because agents cannot count characters |
| Copied file | 16 MB, held in memory while it is saved |
| MCP message | 10 MiB; a larger one closes the connection |

## What Is Not Covered

- The log cannot see a server that never started, for example because Node.js is missing or too old, or one that was killed. The client shows both.
- It cannot see a wrong or useless answer either, such as a search that misses an item, a summary that is out of date, or an agent that saves nothing. For that there is `feedback`, and only if an agent notices.
- A backup that nobody starts, for example because the computer sleeps, leaves no issue.
- Loss of power during a save was not tested. Killing the process was.
- At most eight processes were tested writing at once.
- Moving or renaming a project folder leaves its items at the old path.
- Claude Code's name for a project folder does not tell `code-shop` from `code/shop`. If the first is deleted and the second exists, `import claude` brings its notes there. `--dry-run` shows the folders.
- After an `erase`, sessions that are open can miss the notice about the next save of another agent.
- The server must never open its own database files directly, not even to read them: closing them drops SQLite's locks, and later saves can then reach nobody. `write` refuses them as a file.
- Backups are made only on request. A schedule is left to the operating system, for example cron.
- The checksum of a backup is read back through the network drive, so a cache on this computer could hide a fault on the drive.
- Automatic compaction was tested with Sonnet and an artificially small window of about 35,000 tokens, not with much longer sessions or other models.
- Version 1 databases can no longer be upgraded. None is left on this computer.
