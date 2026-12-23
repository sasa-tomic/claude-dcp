import { trailingRef } from './ids'
import { assistantText, humanText, isQueuedCommand, promptText, tagOf } from './model'
import type { Row } from './rows'

export function parseTranscript(text: string, path: string): Row[] {
  return text
    .split('\n')
    .filter(line => line !== '')
    .map((line, i) => {
      try {
        return JSON.parse(line)
      } catch (err) {
        throw new Error(`${path}:${i + 1}: invalid JSON in transcript: ${String(err)}`)
      }
    })
}

export const serializeTranscript = (rows: readonly Row[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'

/** The bytes `text` takes in UTF-8, as the transcript stores it. */
export function utf8Length(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0)!
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

/** The row a compaction writes before the conversation it leaves; the rows before it are history the next request no longer holds. */
export const isBoundary = (row: Row) => row.type === 'system' && row.subtype === 'compact_boundary'

const isPrompt = (row: Row) => row.type === 'user' && !(Array.isArray(row.message?.content) && row.message.content.some((b: Row) => b.type === 'tool_result'))

/** `view` without the prompts the user interrupted and sent again, and the rows hanging off them: a prompt a later prompt with the same
    parent replaced (verified on 2.1.326), which Claude Code no longer hands a compaction. Siblings of other kinds (parallel tool calls
    and their results) stay. */
function withoutAbandoned(view: readonly Row[]): Row[] {
  const promptsOf = new Map<string, Row[]>()
  for (const row of view) if (isPrompt(row) && row.parentUuid != null) promptsOf.set(row.parentUuid, [...(promptsOf.get(row.parentUuid) ?? []), row])
  const dropped = new Set([...promptsOf.values()].flatMap(prompts => prompts.slice(0, -1).map(row => row.uuid)))
  if (dropped.size === 0) return [...view]
  for (const row of view) if (row.parentUuid != null && dropped.has(row.parentUuid)) dropped.add(row.uuid)
  return view.filter(row => !dropped.has(row.uuid))
}

/** `view` with each prompt of the user's that a compaction built anew given back, as `prompt`, its text as sent, found in the `earlier` rows by
    its id: without it the user's own words would pass for anyone's and go with the next range. */
function withPrompts(view: readonly Row[], earlier: readonly Row[]): Row[] {
  const sent = new Map<string, string>()
  let last: string | null = null
  for (const row of earlier) {
    if (isQueuedCommand(row) || isPrompt(row)) last = humanText(row)
    const ref = row.attachment?.hookName === 'prompt.submit' ? tagOf(row) : null
    if (ref !== null && last !== null) sent.set(ref, last)
  }
  return view.map(row => {
    const ref = row.turnOrigin === undefined ? trailingRef(promptText(row) ?? '') : null
    return ref !== null && sent.has(ref) ? { ...row, prompt: sent.get(ref) } : row
  })
}

/** The rows of the conversation as it stands: those after the last compaction's boundary, all of them when there was none. Claude
    Code's own compaction keeps the conversation's last rows where they are, before its boundary, and names them in its metadata: they
    follow its summary row. `uuids` names those it wrote; `allUuids` also those it never writes (verified on 2.1.355). */
export function sinceBoundary(rows: readonly Row[]): Row[] {
  const at = rows.findLastIndex(isBoundary)
  const after = withPrompts(withoutAbandoned(rows.slice(at + 1)), rows.slice(0, at + 1))
  const preserved = at < 0 ? undefined : rows[at].compactMetadata?.preservedMessages
  if (preserved === undefined) return after
  const kept: Row[] = rows.slice(0, at).filter(row => preserved.uuids.includes(row.uuid))
  const anchor = after.findIndex(row => row.uuid === preserved.anchorUuid)
  if (kept.length !== preserved.uuids.length || anchor < 0) throw new Error(`the compaction boundary ${rows[at].uuid} names preserved rows or a summary row the transcript does not hold`)
  return [...after.slice(0, anchor + 1), ...kept, ...after.slice(anchor + 1)]
}

/** Throws unless the transcript already holds the turn's final answer, since the file is written asynchronously. */
export function assertCurrent(rows: readonly Row[], answer: string, path: string): void {
  const last = rows.findLast(row => row.type === 'assistant' && assistantText(row).trim() !== '')
  if (!last || !answer.includes(assistantText(last).trim()))
    throw new Error(`${path} does not yet end with the turn's final answer; it lags the session`)
}

/** Throws unless the transcript holds the results of the `ran` tool calls and of every call of the model's last message, since the file is
    written asynchronously: a compaction over a call without its result would be refused by the API, and one missing a call would lose it.
    A call the model has answered after has no result to wait for: the request went out without it. */
export function assertAnswered(rows: readonly Row[], ran: readonly string[], path: string): void {
  const blocks = (type: string, of: (row: Row) => boolean) => rows.flatMap(row => (of(row) && Array.isArray(row.message?.content) ? row.message.content.filter((b: Row) => b.type === type) : []))
  const last = rows.findLast(row => row.type === 'assistant')?.message.id
  const answered = new Set(blocks('tool_result', row => row.type === 'user').map((b: Row) => b.tool_use_id))
  const open = [...new Set([...ran, ...blocks('tool_use', row => row.type === 'assistant' && row.message.id === last).map((b: Row) => b.id)])].filter(id => !answered.has(id))
  if (open.length > 0) throw new Error(`${path} does not yet hold the results of ${open.join(', ')}; it lags the session`)
}
