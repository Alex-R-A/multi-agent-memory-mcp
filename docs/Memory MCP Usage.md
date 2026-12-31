# Memory MCP Usage

`memoria-maxima-mcp` is a shared memory for LLM agents. It runs on this computer, keeps everything in one SQLite file, and offers eight tools over MCP and the same eight on the command line. Agents read its output; people normally do not. [Implemented Architecture](Memory%20MCP%20Implemented%20Architecture.md) explains how it works and why it was built this way.

## Setup

Node.js 22.16 or newer is required. From the repository folder:

```sh
npm install
node src/cli.js init
```

`init` creates `~/.memory-mcp/memory.sqlite3` and refuses to replace an existing file. The server and the command line use `--db FILE` first, then the environment variable `MEMORY_MCP_DATABASE`, then that default. The path must be absolute.

Register `node /absolute/path/to/memory_mcp/src/server.js` with each MCP client under the name `memoria-maxima-mcp`. In this document and in error messages, `memory-cli` means `node /absolute/path/to/memory_mcp/src/cli.js`; run `npm link` in the repository to get it as a command.

Remember: every release bumps the version.

### Encrypted Secrets

Items of the kind `secret` are encrypted with a key taken from the environment variable `MEMORY_KEY`. Without it they cannot be opened or saved, and everything else keeps working. The key can be any long random text. It is best kept in a password store and not in a file.

For example, on macOS this creates a key in the login keychain. Run it once: a new key cannot open the secrets saved with the old one.

```sh
security add-generic-password -a "$USER" -s memoria-maxima-mcp -w "$(openssl rand -base64 32)"
```

This line in `~/.zshrc` then loads it in every terminal:

```sh
export MEMORY_KEY="$(security find-generic-password -s memoria-maxima-mcp -w 2>/dev/null)"
```

This copies it to the clipboard without showing it, to keep a second copy in a password manager:

```sh
security find-generic-password -s memoria-maxima-mcp -w | pbcopy
```

- Losing the key loses the secrets. Nothing can recover them.
- Claude Code passes the variable to the server by itself. Codex does not, so add this to the server's section in `~/.codex/config.toml`: `env_vars = ["MEMORY_KEY"]`.
- The key protects the database file and its copies. It does not hide passwords from agents: an agent that opens a secret gets it in plain text, so it also ends up in that session's transcript and goes to the model provider.
- The name, summary, tags and reasons of a secret stay readable. The server refuses a save that repeats a password-like part of the secret there, but it recognises only words of at least eight characters with a digit, and not in every possible form.

### Backups

The memory is one file, so a copy on another disk is worth having:

```sh
memory-cli backup /Volumes/Backups/memory.sqlite3.gz
```

- The copy is made, checked and compressed on this computer, then sent as a plain file, and its checksum is compared on the other side. Never put the live database on a network drive: SQLite does not work reliably there.
- An existing file is never replaced.
- `MEMORY_KEY` is not in the backup. Without it the secrets in a restored copy cannot be opened.

The servers make no backups by themselves. To have one every day, let cron run the command. This line, added with `crontab -e`, makes a copy at noon. Cron knows neither `memory-cli` nor your shell's search path, so give full paths, and write `%` as `\%`:

```
0 12 * * * /path/to/node /path/to/src/cli.js backup "/Volumes/Backups/memory-$(date +\%F).sqlite3.gz"
```

Old copies stay until you remove them. On macOS, cron skips the times at which the computer sleeps. In a test there it could write to a network drive, but not list the folder or delete files that it had not made.

To restore, end all agent sessions, move `memory.sqlite3` and its `-wal` and `-shm` files somewhere else, and unpack a copy in their place. A session that was left open notices this at its next call and refuses to go on until it is reconnected.

```sh
gunzip -c memory-2026-12-31.sqlite3.gz > ~/.memory-mcp/memory.sqlite3
```

### Loading Memory Again After Compaction

This is optional. The tool descriptions tell agents to call `start` again after a compaction, and in the tests below they always did. A hook makes the reload certain and saves that call: Claude Code runs a command after each compaction and adds its output to the new context. This entry in `~/.claude/settings.json` loads the rules, goals and newest items:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "compact",
        "hooks": [
          {
            "type": "command",
            "command": "/absolute/path/to/node --no-warnings /absolute/path/to/memory_mcp/src/cli.js hook",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

If the file already has a `hooks` section, add `SessionStart` to it. Other session starts need no hook, because the tool descriptions already make agents call `start` first.

Keep the `timeout`. Without it, a hook that hangs can hold up the session for ten minutes.

Tested on 2026-12-25 with Claude Code 2.1.358 and Sonnet, with the built-in memory off:

- Four sessions read eight long files and were compacted automatically three times each, in the middle of the task. All four reported all eight results correctly in the required format, and knew a rule that another session had saved meanwhile.
- With the hook, memory was loaded after all six compactions, in under 0.1 seconds each. Without it, the agents called `start` themselves after all six.
- With a missing database, a damaged database, and a command that never ended, the session went on normally. The last one was stopped after the 10 seconds. The hook only reads; it changes nothing in memory.

The window was made small for this, so each compaction happened at about 35,000 tokens. Much longer sessions and other models were not tested.

## The Eight Tools

| Tool | Use |
| --- | --- |
| `start` | Rules to follow, each with its summary, open goals, items that match the task, newest items and a map of topics. Short matches are shown in full. At most 8,000 characters. |
| `find` | Search names, summaries, tags and full text. `booking/` lists a topic, `/` lists all topics, `kind` filters. |
| `read` | Open one item, several, whole topics, or a mix of them. Shows linked items, earlier versions and the reasons for changes. |
| `write` | Save a new item, copy a file into memory, or replace an item. A new summary without a text changes only the summary of an existing item. |
| `edit` | Change part of an item, its summary, tags or name, or share a personal item. A correction in the text is made in the summary too, if the same words clearly stand there; the reply shows the summary. |
| `mark` | Set the state (open, working, done, doubtful, removed) or move a goal. |
| `children` | Decide what a child agent may see: nothing, shared items, or also the parent's personal items. |
| `feedback` | File a ticket about this server itself: a bug, or a feature that is missing. |

Every item has a name such as `booking/double-booking-cause` and a one-line summary. Its kind is one of note, decision, goal, directive, instruction, file or secret. Mentioning another item's name in the text links the two in both directions.

An item belongs to a folder. It is seen from that folder, from every folder inside it, and from the folders above it. A global item is seen everywhere. A personal item is seen only by the session that saved it. These rules keep results relevant; they are not a security barrier between agents on the same computer. From a folder above, a name can exist in several folders at once. Then `edit` and `mark` change nothing and ask for the `directory`. They do the same when the nearest item of that name was removed and only one further away is left.

Changing something that exists needs a reason, which is kept in its history. An agent cannot replace an item that another agent changed unless it has read the current version, even if it made a small change of its own in between. Looking up a few lines with `match` does not count as reading it. Nothing is lost by `removed`: the history stays and `mark` can bring the item back.

A reply ends with what other agents saved or removed since the session's last call for the same folder, at most three items and a count of the rest. For a removed item it gives the reason. An agent that makes no call is not told. Whoever changes an item that another agent changed just before, or marks a goal as being worked on that another agent already took, is told so in the reply.

### Child Agents

The parent calls `children` and puts the returned text into the child's instructions. With `none`, the child is told to work without memory and its key opens nothing. In Claude Code the server cannot tell a child from its parent. Once a child with `none` exists, every call in that session therefore needs a key, and the parent uses `main`. Without such a child the parent needs no key, and a child that forgets its key counts as the parent, so it could see the parent's personal items. Codex identifies its child agents, so there the parent needs no key. A child without one sees shared items only, and is refused once the parent has handed out a key.

## Tickets And Log

Both tell whoever works on this server how it does in real use. When there is an open ticket or a new issue, `start` says so to every session that works in the folder of this repository, and asks it to tell the user. Other projects are not bothered.

**Tickets** come from agents, in any project, through `feedback`. They are ordinary notes named `ticket/...` in the folder of this repository, so the other tools handle them: `find` with `ticket/` lists them, `read` opens one, `mark` closes it with `done` or declines it with `removed`, always with a reason. A second report with the same title is added to the first and opens it again, and the agent is told why it had been closed. If the title only resembles that of earlier tickets, the agent is shown up to three of them and what became of them, and the new ticket names them. A ticket says from which project folder, session, client and version of this server it came. One that seems to hold a password is refused.

**The log** holds issues only. Normal work writes nothing, and without an issue the file does not exist. It lies beside the database as `memory.sqlite3.log`, readable only by its owner. The same issue is written once per session.

```sh
memory-cli log
```

This lists the issues of the last 30 days (`--days`) and marks the new ones, or those of one session (`--session`). Reading the whole list ends the notice in `start`. The file can be deleted at any time; `erase` deletes it too, because it can repeat names, summaries and searches.

| Issue | Meaning |
| --- | --- |
| `fault` | The server, its database or its setup failed: a crash, a database that is damaged, busy, missing or was replaced, a missing or wrong `MEMORY_KEY`. |
| `no-backup` | A backup was asked for and not made. |
| `contradiction` | The check that follows each backup found parts of the database that do not fit together. |
| `stuck` | An agent got the same refusal three times in a row, with time to read it. |
| `misfit` | A call had wrong, missing or unknown arguments, or named a tool that does not exist. |
| `blocked` | A rule or limit stopped an agent, and there is no other way to do what it wanted. |
| `no-start` | An agent used the memory without calling `start` first. |
| `rules-cut` | `start` had no room for all the rules. |
| `collision` | Two agents took the same goal, or changed the same item, without knowing of each other. |
| `no-session` | Claude Code or Codex did not say which session is calling. |
| `moved-folder` | A project has no items, but a folder of the same name that no longer exists has some. |
| `wide-folder` | An item was saved in the home folder or `/`, so every project below sees it. |
| `cut` | More than 50 tags, or a tag of more than 100 characters: the rest was dropped. |
| `unreadable` | The original of a copied file is there and cannot be read. |
| `secret-unchecked` | A secret was changed without its key, so nobody checked whether the summary repeats the password. |
| `slow`, `long` | A call took over a second, or a reply was longer than every limit should allow. |

## Command Line

```sh
memory-cli find --args '{"query": "double booking"}'
memory-cli write --args - < item.json
memory-cli --help
```

Tools take a JSON object, or read it from standard input with `--args -`. A failure is printed as `CODE: message` on standard error with a nonzero exit status. `--directory` selects the project and `--session` the session.

| Command | Use |
| --- | --- |
| `init` | Create the database. |
| `migrate` | Upgrade a version 2 database. Keeps a checked copy beside it first. Restart open sessions afterwards. |
| `backup FILE` | Copy the database to a new file and check the copy. Safe while agents are working. A name ending in `.gz` compresses it. Afterwards it looks for contradictions in the database. |
| `import claude` | Bring over Claude Code's built-in notes for every project. |
| `import serena` | Bring over the Serena notes of one project. |
| `log` | List the issues met by all agents, see [Tickets And Log](#tickets-and-log). |
| `hook` | Print what `start` returns, for the hook above. |
| `erase NAME` | Destroy an item and its history. Asks a person at a terminal to type the name. Finds personal items too; when several sessions have one of that name, `--session` chooses. A removed item keeps its name, so a clean one with the same name can stand in front of it: `--removed` chooses the removed one. Earlier backups still contain it. If another session was using the database, it says that the text can still be on disk and how to clear it. |
| `move NAME... --to DIR --why TEXT` | Move shared, non-goal items to another folder in place, keeping their id, text and timestamp; the reason records the old folder. `--dry-run` prints each name, old folder and new folder without changing anything. |

Both imports accept `--dry-run` and `--directory`, and can be repeated: they add new notes, update changed ones, and leave alone any item an agent has changed or renamed since. If two notes would get the same name, such as `a b` and `a-b`, the second is skipped and listed. If a note has a new text but its item was changed here, the item stays as it is and the note is listed, so that nothing is missed without a word. A note that seems to hold a password or key is not imported but listed, because every agent could then read it. The check knows the usual forms, such as `password: ...` and `DB_PASSWORD=...`, not every possible one. Notes of the home folder are skipped unless `--directory` names it, since every project below would see them.

Backups are not automatic. History protects against a bad change, not against losing the file.

## Claude Code's Built-In Memory

Claude Code keeps its own notes for each project, which it calls auto memory. It is on by default, separate from this server, and stored as files in `~/.claude/projects/<project>/memory/`. Codex and other clients do not load those files, so a fact saved there is missing from the shared memory.

The two compete. In trials on 2026-12-25, Fable saved project facts in the built-in memory in 4 of 5 sessions, and in 2 of those it saved nothing through MCP. Sonnet did so in 0 of 5.

### Effect On Compaction

Compaction does not depend on the built-in memory. Claude Code replaces the conversation with a summary whether it is on or off. The difference is what comes back afterwards:

- On: the first 200 lines or 25 KB of the project's `MEMORY.md` index are loaded at session start and again after compaction.
- Off: those notes are neither written nor loaded. Agents reload this server's memory with `start`, or the hook above does it.
- Either way: the summary, the system prompt, and the project's root `CLAUDE.md` remain available.

Four test sessions were compacted, with Fable and Sonnet, each with the built-in memory on and off. All four summaries were made, at about the same length for each model, and every follow-up question was answered correctly. The sessions held only 34,000 to 39,000 tokens, so this does not show what a much longer session loses.

### Switching Safely

Keep the built-in memory on until this server has proved itself in real work. Then, in this order:

1. Run `memory-cli import claude` again, to bring over notes written since the last import.
2. Turn the built-in memory off for one project with `"autoMemoryEnabled": false` in that project's Claude Code settings, and work through at least one long session with a compaction.
3. Turn it off everywhere through `/memory`, or with the environment variable `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. The variable overrides the setting.

Codex has a similar feature named `memories`. It was off in the Codex CLI 0.179.0 installation checked on the same date; `codex features list` shows its state.

Official references: [Claude Code memory](https://code.claude.com/docs/en/memory), [what survives compaction](https://code.claude.com/docs/en/context-window#what-survives-compaction), and [hooks](https://code.claude.com/docs/en/hooks#sessionstart).
