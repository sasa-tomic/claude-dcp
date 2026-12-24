import { trailingRef } from './ids'
import { assistantText, humanText, isQueuedCommand, promptText, tagOf } from './model'
import { API_REQUEST } from './platform'
import type { Row } from './rows'

export const serializeTranscript = (rows: readonly Row[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'

/** The bytes `text` takes in UTF-8, as the transcript stores it. Most lines are plain ASCII, and a loop over the characters of a transcript of
    300 MB took the plugin 10 s. */
export const utf8Length = (text: string) => (/[^\x00-\x7f]/.test(text) ? new TextEncoder().encode(text).length : text.length)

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

/** What the rows before the last boundary are still needed for once they are read: their ids and those of the model's messages, the highest
    message id dcp gave out, the text of each tagged prompt as sent (`last` is the latest prompt, whose tag follows it), and the rows
    the boundary's compaction left in place. */
export type Earlier = { uuids: Set<string>; messageIds: Set<string>; maxRef: number; sent: Map<string, string>; last: string | null; preserved: Row[] }

/** A transcript as read: its `rows` from the last boundary on, the boundary first, or all of them when there was none. `offset` is the byte
    the first of them starts at, where the next read starts, so the rows before it, hundreds of MB in a long session, are read once. */
export type Transcript = { offset: number; rows: Row[]; earlier: Earlier }

/** Where a read starts: at the boundary `uuid` an earlier one ended with. */
export type Known = { offset: number; uuid: string; earlier: Earlier }

/** Thrown when the boundary a read starts at is not where the read before it found it: Claude Code rewrote the file. */
export class MovedError extends Error {}

const tagRef = (row: Row) => {
  const ref = tagOf(row)
  return ref?.startsWith('m') ? Number(ref.slice(1)) : 0
}

/** The highest message id dcp tagged a row of the transcript with; those a compaction dropped count too. */
export const maxTagRef = ({ rows, earlier }: Transcript) => rows.reduce((max, row) => Math.max(max, tagRef(row)), earlier.maxRef)

/** Adds `rows`, which `boundary` ends, to `earlier`. */
function fold(earlier: Earlier, rows: readonly Row[], boundary: Row) {
  for (const row of rows) {
    if (row.uuid) earlier.uuids.add(row.uuid)
    if (row.type === 'assistant' && row.message?.id) earlier.messageIds.add(row.message.id)
    earlier.maxRef = Math.max(earlier.maxRef, tagRef(row))
    if (isQueuedCommand(row) || isPrompt(row)) earlier.last = humanText(row)
    const ref = row.attachment?.hookName === 'prompt.submit' ? tagOf(row) : null
    if (ref !== null && earlier.last !== null) earlier.sent.set(ref, earlier.last)
  }
  const kept: string[] = boundary.compactMetadata?.preservedMessages?.uuids ?? []
  earlier.preserved = [...earlier.preserved, ...rows].filter(row => kept.includes(row.uuid))
}

/** Takes the text of the transcript `path` piece by piece, from its start or from the boundary `known`, which it leaves as it is. A line
    Claude Code is still writing is left out, and so are its logs of each request, a third of a transcript. */
export function transcriptReader(path: string, known?: Known) {
  let { offset, earlier } = known ?? { offset: 0, earlier: { uuids: new Set<string>(), messageIds: new Set<string>(), maxRef: 0, sent: new Map<string, string>(), last: null, preserved: [] } }
  let [rows, rest, at, isOwn]: [Row[], string, number, boolean] = [[], '', offset, known === undefined]
  const add = (line: string) => {
    const start = at
    const from = start === known?.offset ? known : undefined
    const moved = () => new MovedError(`${path} no longer holds the compaction boundary ${from!.uuid} at byte ${start}`)
    at += utf8Length(line) + 1
    if (!from && (line === '' || line.startsWith(API_REQUEST))) return
    let row: Row
    try {
      row = JSON.parse(line)
    } catch (err) {
      if (from) throw moved()
      throw new Error(`${path}: invalid JSON in the line at byte ${start}: ${String(err)}`)
    }
    if (from && (!isBoundary(row) || row.uuid !== from.uuid)) throw moved()
    if (isBoundary(row) && !from) {
      if (!isOwn) earlier = { ...earlier, uuids: new Set(earlier.uuids), messageIds: new Set(earlier.messageIds), sent: new Map(earlier.sent) }
      isOwn = true
      fold(earlier, rows, row)
      rows = []
      offset = start
    }
    rows.push(row)
  }
  return {
    take(text: string) {
      const lines = (rest + text).split('\n')
      rest = lines.pop()!
      lines.forEach(add)
    },
    end(): Transcript {
      if (known && rows.length === 0) throw new MovedError(`${path} ends before the compaction boundary ${known.uuid} at byte ${offset}`)
      return { offset, rows, earlier }
    },
  }
}

/** `view` with each prompt of the user's that a compaction built anew given back, as `prompt`, its text as `sent`, found by its id: without it
    the user's own words would pass for anyone's and go with the next range. */
const withPrompts = (view: readonly Row[], sent: ReadonlyMap<string, string>): Row[] =>
  view.map(row => {
    const ref = row.turnOrigin === undefined ? trailingRef(promptText(row) ?? '') : null
    return ref !== null && sent.has(ref) ? { ...row, prompt: sent.get(ref) } : row
  })

/** The rows of the conversation as it stands: those after the last compaction's boundary, all of them when there was none. Claude
    Code's own compaction keeps the conversation's last rows where they are, before its boundary, and names them in its metadata: they
    follow its summary row. `uuids` names those it wrote; `allUuids` also those it never writes (verified on 2.1.355). */
export function conversationRows({ rows, earlier }: Transcript): Row[] {
  const boundary = rows.find(isBoundary)
  const after = withPrompts(withoutAbandoned(rows.filter(row => row !== boundary)), earlier.sent)
  const named = boundary?.compactMetadata?.preservedMessages
  if (named === undefined) return after
  const anchor = after.findIndex(row => row.uuid === named.anchorUuid)
  if (earlier.preserved.length !== named.uuids.length || anchor < 0) throw new Error(`the compaction boundary ${boundary!.uuid} names preserved rows or a summary row the transcript does not hold`)
  return [...after.slice(0, anchor + 1), ...earlier.preserved, ...after.slice(anchor + 1)]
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
