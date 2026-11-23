import { assistantText } from './model'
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

/** The rows of the conversation as it stands: those after the last compaction's boundary, all of them when there was none. Claude
    Code's own compaction keeps the conversation's last rows where they are, before its boundary, and names them in its metadata
    (verified on 2.1.326): they follow its summary row. */
export function sinceBoundary(rows: readonly Row[]): Row[] {
  const at = rows.findLastIndex(isBoundary)
  const after = withoutAbandoned(rows.slice(at + 1))
  const preserved = at < 0 ? undefined : rows[at].compactMetadata?.preservedMessages
  if (preserved === undefined) return after
  const kept: Row[] = rows.slice(0, at).filter(row => preserved.allUuids.includes(row.uuid))
  const anchor = after.findIndex(row => row.uuid === preserved.anchorUuid)
  if (kept.length !== preserved.allUuids.length || anchor < 0) throw new Error(`the compaction boundary ${rows[at].uuid} names preserved rows or a summary row the transcript does not hold`)
  return [...after.slice(0, anchor + 1), ...kept, ...after.slice(anchor + 1)]
}

/** Throws unless the transcript already holds the turn's final answer, since the file is written asynchronously. */
export function assertCurrent(rows: readonly Row[], answer: string, path: string): void {
  const last = rows.findLast(row => row.type === 'assistant' && assistantText(row).trim() !== '')
  if (!last || !answer.includes(assistantText(last).trim()))
    throw new Error(`${path} does not yet end with the turn's final answer; it lags the session`)
}

/** Throws unless the transcript holds the results of the `ran` tool calls and of every call it holds, since the file is written
    asynchronously: a compaction over a call without its result would be refused by the API, and one missing a call would lose it. */
export function assertAnswered(rows: readonly Row[], ran: readonly string[], path: string): void {
  const blocks = (type: string, role: string) => rows.flatMap(row => (row.type === role && Array.isArray(row.message?.content) ? row.message.content.filter((b: Row) => b.type === type) : []))
  const answered = new Set(blocks('tool_result', 'user').map((b: Row) => b.tool_use_id))
  const open = [...new Set([...ran, ...blocks('tool_use', 'assistant').map((b: Row) => b.id)])].filter(id => !answered.has(id))
  if (open.length > 0) throw new Error(`${path} does not yet hold the results of ${open.join(', ')}; it lags the session`)
}
