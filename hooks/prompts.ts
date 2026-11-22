import { ANSWERED_TURNS, COMPRESS_REPLY, KEPT_HEADER, KEPT_USER_LIMIT, RECENT_AI_MESSAGES } from './compress'

/** `memory`: Claude Code's auto memory is on, so what later sessions may need leaves a range through it instead of a summary. */
export function systemPrompt(tool: string, protectedTools: readonly string[], memory: boolean): string {
  const sections = [
    'Every request re-sends the whole conversation: stale content costs tokens and attention on every step. Manage the context continuously, not as cleanup later.',
    `${tool} is your only context tool: it replaces ranges of the conversation with your summaries, or drops them. A call takes effect before your next step if that saves enough, otherwise when the turn ends: the session forks and a <dcp-system-reminder> continues you in the fork.`,
    '<dcp-message-id> tags and <dcp-system-reminder> blocks are injected metadata; never write them. Reminders list the uncompressed ranges with their sizes.',
    'COMPRESS a range once its raw text has served its purpose: settled research, verified work, exhausted exploration. Drop dead ends, failed attempts and superseded reads and output at once.',
    'DO NOT COMPRESS what the next steps need verbatim (files being edited, exact errors, text you will quote) or work in progress.',
    `Delete big tool outputs first. Compression always keeps verbatim: the user's messages (up to ${KEPT_USER_LIMIT}; past that, list marginal ones in drop), your last ${RECENT_AI_MESSAGES} text messages, and the answers of the last ${ANSWERED_TURNS} turns. Never compress a turn's final answer: end each range at a tool-output id.`,
    'Compress what has closed at once, not at a limit: one call with several ranges, largest first. Small compressions stay queued until together they are worth the fork that applies them.',
  ]
  if (memory)
    sections.push(
      `Before every ${tool} call, including those reminders ask for, save densely to memory (see the Memory section) anything in its ranges that later sessions may need but the active tasks do not. Summaries then keep only what the active tasks need.`,
    )
  if (protectedTools.length > 0)
    sections.push(`The outputs of ${protectedTools.map(t => `\`${t}\``).join(', ')} survive compression; leave them out of summaries.`)
  return sections.join('\n\n')
}

export function toolDescription(tool: string): string {
  return `Replace spans of the conversation with summaries. A range runs from startId to endId inclusive; its messages and tool outputs leave the context.

Summary: it must let you continue with the range gone. Leave summary out to drop a dead range (failed attempts, superseded reads, finished work) when nothing in it is needed again: it costs no output, and only what the environment keeps verbatim stays. Keep paths, signatures, decisions with their reasons, constraints, findings and open items. Drop failed attempts, bulky output and back-and-forth. Do not repeat user messages or your recent text messages: the environment keeps them verbatim.

Boundaries: startId and endId are IDs visible in context, mNNNN for a message and bN for an earlier compressed block (shown under a "[Compressed conversation section]" header). startId must not come after endId. Ranges in one call must not overlap; pass independent ranges as separate entries of one ${tool} call. A range inside a range already queued is skipped; a range covering queued ranges replaces them.

Blocks inside a range: your summary replaces theirs, so rewrite what is still needed of them, denser; what they kept verbatim (under ${KEPT_HEADER}) is carried over for you.

save: IDs of tool outputs in the range whose text may be needed later. Each is written to a file and its path kept in the block; read the file when you need it. Outputs not saved are gone.

drop: once the conversation keeps more than ${KEPT_USER_LIMIT} user messages, IDs of user messages in the range that add only marginal value to the task at hand (acknowledgements, superseded or completed requests). They leave the context; every user message not dropped stays verbatim. Kept ones show their ID in their "### User message mNNNN" head.`
}

const reminder = (lines: string[], guidance: string) => ['<dcp-system-reminder>', ...lines, ...(guidance ? ['', guidance] : []), '</dcp-system-reminder>'].join('\n')

/** Over the max limit: compress now. */
export function limitNudge(tool: string, guidance: string): string {
  return reminder(
    [
      'CRITICAL: the context is over the maximum limit.',
      `You MUST call ${tool} now, before continuing the task. Finish an atomic step in progress first.`,
      'Cover as much closed history as is safe in one call, largest and oldest first; the ranges below can be passed as they are. Leave only the newest working messages.',
      'Summaries must carry everything needed to continue.',
    ],
    guidance,
  )
}

/** Over the min limit, many tool results into a turn: compress what has closed. */
export function iterationNudge(tool: string, guidance: string): string {
  return reminder(
    [
      'The context is over the minimum limit and you have been working for a while since the last user message.',
      `If a range below is closed (finished research, verified work, dead ends, superseded reads and output), call ${tool} on it now. Keep what the next steps need.`,
    ],
    guidance,
  )
}

/** The compress tool's answer: what was queued, what an earlier call already covered, and when it takes effect. */
export function queuedResult(messages: number, notes: readonly string[], agentsBusy: boolean): string {
  return [
    `Queued ${messages} message${messages === 1 ? '' : 's'} for compression. They are removed before your next step if that saves enough, otherwise when the turn ends. Do not include them in another call.`,
    ...notes,
    ...(agentsBusy ? ['A queued compression cannot execute until all subagents finish. Do not start new subagents; use SendMessage to ask the running ones to wrap up, or TaskStop those you no longer need. After that, use subagents as usual.'] : []),
  ].join('\n')
}

/** The prompt that continues a turn the plugin stopped to apply its compressions; the system prompt says what the reminder means. */
export const continuePrompt = (removed: string) => reminder([`Compressions applied (${removed}). Continue the task.`], '')

/** The reply after a compress call: one non-empty word, so the turn's answer ends in text the fork check finds and nothing is printed twice. */
export const AFTER_CALL = `Write no text before the call; after it, answer with the single word ${COMPRESS_REPLY}.`

/** What /dcp-prune asks: the largest closed chunks, summarised densely, whatever the context size. */
/** The /dcp-prune focus over the max limit when none is given. */
export const MERGE_HINT = 'merge all older compressed blocks into one dense block'

export function prunePrompt(tool: string, hint: string): string {
  return reminder(
    [
      `/dcp-prune: one ${tool} call over closed work, largest first; merge blocks into dense summaries (paths, signatures, decisions, errors, open items). Leave the newest working messages.${hint ? ` Focus: ${hint}` : ''}`,
      AFTER_CALL,
    ],
    '',
  )
}
