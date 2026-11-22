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

/** The rows of the conversation as it stands: those after the last compaction's boundary, all of them when there was none. */
export const sinceBoundary = (rows: readonly Row[]): Row[] => rows.slice(rows.findLastIndex(isBoundary) + 1)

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
