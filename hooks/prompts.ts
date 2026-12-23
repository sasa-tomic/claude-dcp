import { approxTokens } from './nudges'
import { ANSWERED_TURNS, COMPRESS_REPLY, KEPT_HEADER, KEPT_USER_LIMIT, RECENT_AI_MESSAGES } from './compress'

/** `memory`: Claude Code's auto memory is on, so what later sessions may need is saved there before its range is dropped. */
export function systemPrompt(tool: string, protectedTools: readonly string[], memory: boolean): string {
  const sections = [
    'Closed work leaves the conversation in bulk, rarely: each removal makes the whole conversation be written to the cache again. A <dcp-system-reminder> says when it is due and how much to drop; until then, just work.',
    `${tool} is your only context tool: it drops ranges of the conversation by their IDs; you never write their content. What it drops is removed before your next step once it adds up to enough, and a <dcp-system-reminder> continues you.`,
    '<dcp-message-id> tags and <dcp-system-reminder> blocks are injected metadata; never write them. Reminders list the uncompressed ranges with their sizes.',
    'DROP a range once nothing in it is needed for the upcoming tasks: settled research, verified work, dead ends, failed attempts, superseded reads and output.',
    'KEEP every message the upcoming tasks need (files being edited, exact errors, findings, decisions, text you will quote, work in progress): end or split ranges around them.',
    `Delete big tool outputs first. Compression always keeps verbatim: the user's messages (up to ${KEPT_USER_LIMIT}; past that, list marginal ones in drop), your last ${RECENT_AI_MESSAGES} text messages, and the answers of the last ${ANSWERED_TURNS} turns. Never compress a turn's final answer: end each range at a tool-output id.`,
    'Drop oldest first, in one call with several ranges, and leave the recent thread whole: what the current step reads, found or changed. When unsure whether a recent message is still needed, keep it.',
  ]
  if (memory)
    sections.push(
      `Before every ${tool} call, including those reminders ask for, save densely to memory (see the Memory section) anything in its ranges that later sessions may need.`,
    )
  if (protectedTools.length > 0)
    sections.push(`The outputs of ${protectedTools.map(t => `\`${t}\``).join(', ')} survive compression.`)
  return sections.join('\n\n')
}

export function toolDescription(tool: string): string {
  return `Drop ranges of the conversation by their IDs. A range runs from startId to endId inclusive; its messages and tool outputs leave the context, except what the environment keeps verbatim. You write IDs only, never content: a message the upcoming tasks need must stay outside every range.

Boundaries: startId and endId are IDs visible in context, mNNNN for a message and bN for an earlier compressed block (shown under a "[Compressed conversation section]" header). startId must not come after endId. Ranges in one call must not overlap; pass independent ranges as separate entries of one ${tool} call. A range inside a range already queued is skipped; a range covering queued ranges replaces them.

Blocks inside a range: what they kept verbatim (under ${KEPT_HEADER}) is carried over into the range's block.

save: IDs of tool outputs in the range whose text may be needed later. Each is written to a file and its path kept in the block; read the file when you need it. Outputs not saved are gone.

drop: once the conversation keeps more than ${KEPT_USER_LIMIT} user messages, IDs of user messages in the range that add only marginal value to the task at hand (acknowledgements, superseded or completed requests). They leave the context; every user message not dropped stays verbatim. Kept ones show their ID in their "### User message mNNNN" head.`
}

const reminder = (lines: string[], guidance: string) => ['<dcp-system-reminder>', ...lines, ...(guidance ? ['', guidance] : []), '</dcp-system-reminder>'].join('\n')

const due = (tool: string, size: number, target: number) =>
  `The conversation is over its limit at ${approxTokens(size)}: call ${tool} once, dropping at least ${approxTokens(target)} of closed work, oldest first. Keep the recent thread and every message the upcoming tasks need.`

/** Over the max, after a tool result. */
export function limitNudge(tool: string, size: number, target: number, guidance: string): string {
  return reminder([due(tool, size, target), 'Finish an atomic step in progress first. The ranges below can be passed as they are.'], guidance)
}

/** The compress tool's answer: what was queued, what an earlier call already covered, and when it takes effect. */
export function queuedResult(messages: number, notes: readonly string[]): string {
  return [`Queued ${messages} message${messages === 1 ? '' : 's'} for compression. They are removed once the queue adds up to what the reminder asked for. Do not include them in another call.`, ...notes].join('\n')
}

/** A prompt this plugin submits, on one line: Claude Code always draws it, whatever a hook says. */
const ownPrompt = (text: string) => `<dcp-system-reminder>${text}</dcp-system-reminder>`

/** Continues a turn the plugin stopped to apply its compressions, applied or not; the system prompt says what the reminder means. */
export const CONTINUE_PROMPT = ownPrompt('Continue the task where it stopped, heeding what the user has said since.')

/** The reply after a compress call: one non-empty word, so the turn's answer ends in text the transcript check finds and nothing is printed twice. */
export const AFTER_CALL = `Write no text before the call; after it, answer with the single word ${COMPRESS_REPLY}.`

/** What /dcp-prune asks: drop the largest closed chunks, whatever the context size. */
export function prunePrompt(tool: string, hint: string): string {
  return ownPrompt(`/dcp-prune: one ${tool} call dropping closed work, largest first. Keep every message the upcoming tasks need.${hint ? ` Focus: ${hint}` : ''} ${AFTER_CALL}`)
}

/** Over the max, at a turn's end. */
export const stopPrompt = (tool: string, size: number, target: number) => `End of turn. ${due(tool, size, target)} ${AFTER_CALL}`
