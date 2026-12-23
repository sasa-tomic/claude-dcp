# claude-dcp

Dynamic context pruning for Claude Code: a reimplementation, with its own code and prompts, of the idea behind [opencode-dynamic-context-pruning](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning) (range mode).

The model gets a `compress` tool. It drops closed conversation ranges, named by their message ids: the model writes ids only, never content, so a call costs a few dozen output tokens. The compression is applied in place through Claude Code's own compaction, which a plugin may answer: the session, its id and the prompt box stay as they are. A compress call stops the turn before its next request; once compacted, a plugin prompt continues the work.

## Why prune continuously

Compaction, as Anthropic [defines it](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), summarizes a conversation that is nearing the context window limit. By then the model is working with a full context, and the summary is written in one pass over everything. This plugin prunes as soon as a range closes, mid-turn included, so the context stays small the whole session. Ranges nothing upcoming needs (finished work, superseded file reads, failed attempts) are dropped; the messages still needed stay as they are.

- **Accuracy.** Every study below finds that models get worse as the input grows, even on simple retrieval. Chroma's [Context Rot](https://research.trychroma.com/context-rot) (18 LLMs) finds performance degrades with input length in every experiment, and that distractors (text on a related topic that does not answer the question) make it worse. Stale tool output and abandoned approaches are exactly such distractors. [NoLiMa](https://arxiv.org/abs/2502.05167) (13 LLMs claiming at least 128K tokens): at 32K tokens, 11 models fall below 50% of their short-context baseline; GPT-4o drops from 99.3% to 69.7%. [RULER](https://arxiv.org/abs/2404.06654) (17 LLMs claiming at least 32K): only about half hold up at 32K. [Lost in the Middle](https://arxiv.org/abs/2307.03172) finds information in the middle of a long context is used worst. Anthropic names the same effect "context rot" and says to treat context as a finite resource ([Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).
- **Cost.** Every turn re-sends the whole conversation, so the cost of a turn grows with its size. With [prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) a cache read costs 0.1x the base input price (0.05x on Sonnet 5.5 and Opus 5.5) and a 5-minute cache write 1.25x. Halving the context from 200k to 100k halves the cache-read cost of every later turn. A compaction rewrites the cache from its first change on: at 0.1x reads, a full rewrite costs about as much as 10 turns of the saving, then it is net positive (about 23 turns at 0.05x). Pruning pays off in long sessions, not in short ones. Anthropic reports, for its own context-editing feature on an internal agentic-search eval, 29% better results and, in a 100-turn web-search eval, 84% fewer tokens ([Managing context](https://www.anthropic.com/news/context-management)).
- **Headroom.** A session that stays small never reaches the limit, so there is no forced compaction in the middle of a task.

None of these numbers measure this plugin. The studies test retrieval benchmarks and other models, and Anthropic's figures are for a different mechanism. The cost break-even is arithmetic from the published price multipliers, and assumes the compaction misses the cache entirely.

## Install

```
/plugin install dcp --marketplace sasa-tomic/claude-dcp
```

Validated with Claude Code 2.1.326. The `prompt.compose` hook does not run in a plugin that a person installs where an organization manages Claude Code.

### Local source checkout

```bash
claude --plugin-dir /path/to/claude-dcp
```

If using `CLAUDE_CODE_PLUGIN_DIRS` instead, retain any unrelated plugins there. When testing a worktree, replace the path to the main checkout; directories in that variable load before `--plugin-dir`, and the first plugin with a given name wins. Restart after changing the loaded directory set.

## Configure

Every option is optional; the defaults suit most sessions. Review and change them with `/plugin configure dcp@claude-dcp`.

## Update

```
/plugin marketplace update claude-dcp
```

Then `/plugin`, Installed tab, dcp, Update now. Restart Claude Code after updating.

## Remove

```
/plugin uninstall dcp --prune
/plugin marketplace remove claude-dcp
/reload-plugins
```

## Pruning on demand

`/dcp-prune [hint]` asks the model to drop the largest closed chunks now; the hint says where to focus (`/dcp-prune the audit work`). Its compaction ignores the limits. The compaction still happens when the turn ends.

## Restarts

The transcript keeps the whole history: each compaction writes a boundary and the conversation after it, and `claude --resume` loads what follows the last boundary. Claude Code 2.1.326 writes two mistakes into the rows a compaction keeps, which would make a restart load something other than what the model saw: a kept tool result still points at its call's row before the boundary (the compressed range comes back), and a kept reply keeps its message id (replies sharing it are merged into duplicates). dcp repairs both right after each compaction, overwriting each id in place with one of the same length, so what Claude Code appends meanwhile is untouched (`repairPatches` in `hooks/apply.ts`).

## What a block keeps

A block is the line that replaces a dropped range, followed by a `[Kept verbatim]` part the plugin builds: every message you typed, headed by its message id (past `KEPT_USER_LIMIT` of them in the conversation, reminders ask the model to name the marginal ones in a range's `drop`, and only those leave), the model's last text messages (not its one-word reply after a compress call) and the answers of the last turns (counts: `KEPT_USER_LIMIT`, `RECENT_AI_MESSAGES`, `ANSWERED_TURNS` in `hooks/compress.ts`; a message leaves a block once a later range merging that block finds it older than that), outputs of protected tools and files (not a background agent's launch notice: its report arrives later as a message), and the paths of outputs the model chose to `save` (written to `dcp-outputs/` of the project folder and deleted after `outputDays`). A range over earlier blocks merges them, carrying their kept parts over, so blocks never nest. A range keeping nothing leaves only the block line. The terminal draws a block as one dim line naming it and its size, followed by the messages it keeps; ctrl+o shows it in full.

## Measuring

`/dcp-stats` reads figures the plugin records at each turn end. It reports the context per segment between compactions, the tokens each compaction removed, the cache write each one forced, the tokens billed by kind, and the calls that repeated one compressed away. That last figure is a proxy for lost information, not a measure of accuracy.

What a compaction removed is measured, not estimated: the context of the last request before it minus the context of the first request after it, both as the API counted them. It reads slightly low, since that first request also holds your next prompt. The engine keeps reporting the old figures until that request, so until then the compaction shows only its estimate, and the end-of-turn prompts and limit nudges stay silent.

Sizes in the nudge lists and the compaction decision are estimates. They use the tokens per character of this conversation, measured on the API's counts: from one request to the next, the input grows by what the answer and the rows after it weigh. Code and JSON take more tokens per character than prose, so no fixed rate is assumed.

A compaction rewrites the prompt cache from its first change on, so a saving in context is not a saving in cost until enough turns follow; the per-segment lines show both sides.

## What differs from opencode-dynamic-context-pruning

- **Ids:** each `<dcp-message-id>` tag is added as hidden context, after a prompt and after each tool result, so one id names one prompt or one tool output (opencode: one id per message). Prompt text is never edited. Assistant text is untagged.
- **Timing:** `compress` validates and queues. Before the next request the turn is stopped (`turn.step`, `$.turn.abort`); once the transcript holds every call the turn ran, the session is compacted and a plugin prompt continues the work. Before two answered requests can size the compaction, the queue waits for the turn end instead. A later call folds into the queue: a range inside a queued one is skipped, one covering queued ranges replaces them, a partial overlap is refused. A compaction runs only when the conversation is over `maxContextLimit` and the queue removes at least `maxContextLimit` less `minContextLimit`, as each one makes the cache rewrite nearly the whole conversation; until then the queue waits. A turn a waiting message started first is stopped before its next request instead. A compaction dcp did not start (`/compact`, Claude Code's own near the window limit) replaces the conversation with its summary, so the queue is dropped.
- **Nudges:** opencode's turn and iteration nudges are replaced by one reminder, sent only while the conversation is over `maxContextLimit`: after tool results, at most every `nudgeFrequency`, and once at the end of a turn, held back by a `classic.Stop` hook. It says how much to drop to reach `minContextLimit` and lists the uncompressed history per user turn as ready ranges with sizes, prompts and tools, and the largest single messages. The limits count the conversation alone: the system prompt, the tools and the session context Claude Code attaches anew survive every compaction. A message that holds only reminders and an id is not drawn (ctrl+o shows it).
- **Memory:** when Claude Code's auto memory is on (its `memory` section is in the system prompt), the system prompt asks the model to save to memory, before each `compress` call, what the ranges hold that later sessions may need.
- **Headless:** dcp stays off in a `claude -p` or SDK run (no tool, prompt, tags or stop hook): Claude Code refuses a plugin's compaction there.
- **Strategies:** when a compress is applied: deduplication, purge-errors, and dcp's answered nudges and end-of-turn prompts are cut to their id or a stub. A message whose content changes is handed to the compaction rebuilt, which drops its attachments, so dcp moves what they told the model (its id tag, a diagnostics note) into its text.
- **Tool names:** prompts name the registered tool `mcp__dcp__compress`; protected tools default to Claude Code's `Task`, `Agent`, `Skill`, `TodoWrite`.
- **Tokens:** context size and the tokens a compaction removed are the API's counts; sizes of blocks and messages are estimates (see Measuring).
- **Log:** `~/.claude/dcp.log`; failures also toast.

## Not implemented

Message mode, manual mode and `/dcp` commands, per-model limits, turn protection, custom prompt overrides, subagent support, compression notifications.
