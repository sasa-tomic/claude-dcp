---
name: guide
description: Use when working on or troubleshooting the claude-dcp plugin: compress tool, status line, nudges, compactions, its code and tests.
---

# dcp guide

Dynamic context pruning. What it is, how it differs from opencode-dynamic-context-pruning, and what is not implemented: `README.md` in the plugin root. Options: `userConfig` in `.claude-plugin/plugin.json`.

## Using it

- The model calls `mcp__dcp__compress` with `content: [{ startId, endId, save?, drop? }]`: ids only, the range is dropped; any other field is refused. IDs are the `<dcp-message-id>` tags: `mNNNN` for a prompt or one tool output, `bN` for an earlier block.
- The call only validates and queues. Before the next request the turn is stopped; at its end dcp calls `$.session.compact()`, its own `session.compact` hook hands back the conversation with the ranges replaced, dcp repairs what Claude Code wrote (see Restarts in `README.md`), and a plugin prompt continues the work, whatever became of the compaction. Until then the context is unchanged.
- A range removes everything between its two IDs: prompts, assistant text and thinking, tool calls and results, and stale token-count reminders. Skill and tool listings, instructions and environment stay; where they belong to a message the compaction rebuilds, what they say moves into its text. Only content between tagged IDs can be addressed, so history from before the plugin was loaded cannot.
- Compress closed work only; the tool description says how.
- Feedback: the end of the hint line under the prompt (`dcp: …`, a `PromptHint` `tail`; terminal only) shows the real context size and the tokens saved so far, measured from the API's counts; right after a compaction it shows `compressed ~X (estimate)` until the first reply. It is also written to `~/.claude/dcp-status-<session id>` for status line scripts, which Claude Code re-runs only on its own events, so such a line can lag one turn. The stats are kept in `~/.claude/dcp/<session id>.stats.json` (the queue in `<id>.queue.json`); session start deletes those files and the status file of sessions with no transcript left.
- `/plugin configure dcp@claude-dcp` changes thresholds. A smaller distance between `minContextLimit` and `maxContextLimit` compacts more often.

## Troubleshooting

Start with `~/.claude/dcp.log` (last 200 lines; errors also toast). Then the session transcript: `~/.claude/projects/<cwd with every non-alphanumeric as ->/<session id>.jsonl`. Read it without the request-log rows: `grep -v -e '^{"type":"api-request' <file>`.

| Symptom | Cause and check |
| --- | --- |
| No compress tool | Plugin not enabled (`claude plugin list`), the session predates the install (`/reload-plugins`), or it is headless (`claude -p`, SDK): see Headless in `README.md`. |
| `startId … is not available in the current conversation context` | The ID is not in the transcript: already compressed away, mistyped, or the transcript still lags (retried 10 × 500 ms first). |
| `content[i] (…) overlaps content[j] (…)` / `partly overlaps … queued by an earlier call` | Two ranges of one call share rows, or a range cuts through one queued earlier and not applied yet: cover all of it to replace it, or none. A range inside a queued one is skipped, with a note in the result. |
| Stop never held back | `classic.Stop` skips when `stop_hook_active`, a compress was queued this turn, no real token figure exists yet, or the conversation is not over the max. |
| Compress answered, no compaction | The queue is applied at the end of a turn the plugin stopped (`turn.step`) or that ended with an answer; an aborted turn keeps it. Look for `ERROR` in the log, and for `compaction waits:` (it names the limits; `README.md` "Timing" says when it runs). |
| `does not yet end with the turn's final answer; it lags the session` | The transcript never caught up within the attempts; the compaction was skipped and the queue kept for the next turn end. |
| `does not yet hold the results of …; it lags the session` | A stopped turn's transcript never held every tool call the turn ran, with its result, within the attempts; the compaction was skipped and the queue kept. |
| `the compaction was refused` | A hook above dcp's vetoed the compaction of a stopped turn; the queue waits for the next turn end. |
| `compaction put off to the next request` | A message that waited started a turn before the compaction could run. That turn applies the queue, and its end continues the stopped work. |
| `another plugin dropped the prompt dcp submitted` | The one failure that leaves a stopped turn without a prompt to continue it: type one. |
| `could not repair the transcript` / `expected … once in a transcript row` | The repair after a compaction failed; the live session is fine, a restart may load the compressed range again. The queue is already cleared. |
| `no transcript found for session X` | No `~/.claude/projects/*/X.jsonl` exists; lookup: `findTranscript` in `hooks/register.ts`. |
| `could not read the whole transcript` | The outside command that reads it (`readTranscript` in `hooks/platform.ts`: `grep`, or `powershell.exe` on Windows) failed on the file found; its exit status and stderr are in the message. |
| No status line | No model response yet, so no real token figure (the line appears after the first response, or right after a compaction); or a subagent turn. |
| Tags missing | Subagent turns are untagged by design. Otherwise a hook was skipped: the engine prints a dim transcript line and `claude --debug` has the reason. |

A hook that throws is skipped by the engine with a dim transcript line. Only the compaction path reports its failures to the log and a toast; elsewhere the dim line is the only trace.

## Changing the code

Module map is in `hooks/`: `register.ts` wires events; `compress.ts` plans ranges and builds blocks with their kept-verbatim part; `protected.ts` matches protected tools and files; `ids.ts` formats and parses ids; `stats.ts` records turns, compactions and repeated calls for `/dcp-stats`; `apply.ts` plans the compaction's messages and the transcript repair; `strategies.ts` dedup, purge and stale dcp reminders; `nudges.ts` limits and the block and history reports; `prompts.ts` system prompt, tool description, nudges, end-of-turn, compress result and continue prompts; `platform.ts` the outside commands, per platform; `model.ts` finds tags, blocks and tool calls in rows; `transcript.ts` paths and parsing.

- Test first. Everything runs through the engine: `claude plugin test .`; also `claude plugin validate .` and `npx tsc -p .`. `hooks/rows.fixture.ts` builds transcripts; `world.fixture.ts` answers the engine's ops (`fs.*`, `process.run`, `session.*`, `ui.*`, `command.run`) with `on(...)` hooks that return `{ value }`, and plays Claude Code's compaction, its two mistakes included.
- Start every child process through `exec`/`run` in `platform.ts` (cwd Claude Code's own folder): a child inherits the session's cwd otherwise, and fails with `ENOENT posix_spawn` once that directory is gone (a removed worktree).
- Get the transcript path only from `findTranscript` in `hooks/register.ts`, at every read; never derive it from `$.session.cwd()` or keep it.
- A helper that takes `$` must be a top-level function: the validator rejects a closure that receives `$`.
- Never use `$.store`: it is one value shared by every session and capped at 4 MiB, and once full it refused every write, every session's compress queue included. Per-session state goes in a file named by session id; never keep a "pending" marker there — a stale one from a non-interactive run once made fresh sessions report work that never happened.
- Row layout facts the code relies on (verified on 2.1.316, internal and version-dependent): every tag is a `hook_additional_context` attachment row (`hookName` `prompt.submit` after a prompt's user row, `tool.call` after a `tool_result` row and any `turnCompanion` rows it brings (an image's size, a skill's body), whose `toolUseID` is the call id plus `-context`); only blocks carry their tag as the last line of a user row's text; an assistant message may span several rows sharing `message.id`. Re-verify with a `claude -p` run in a scratch directory before changing them.
- Local loading: [README.md#local-source-checkout](../../README.md#local-source-checkout).
- Hands-on checks after a change: drive a tmux interactive session through a compaction, then `claude --resume` it and check what the model sees; `claude -p` must show no compress tool. Started from a Claude session, unset `CLAUDE_CODE_CHILD_SESSION` for the child, or it saves no transcript.
