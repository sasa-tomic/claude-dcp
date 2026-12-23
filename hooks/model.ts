import { blockRef, loneRef, trailingRef } from './ids'
import type { Row } from './rows'

export const COMPRESSED_BLOCK_HEADER = '[Compressed conversation section]'
/** The head of a user message a block keeps, with the id its prompt had. */
export const KEPT_USER_HEAD = /^### User message (m\d{4,})$/gm
export const COMPRESS_TOOL = 'mcp__dcp__compress'
const CONTEXT_SUFFIX = '-context'
/** The model of Claude Code's own placeholder answers ("No response requested."), which carry no usage and were never the model's. */
export const SYNTHETIC_MODEL = '<synthetic>'

/** Rows `start..end` that one id covers; a tool result's id also names its call. */
export type Unit = { start: number; end: number; call?: ToolCall }
export type ToolCall = {
  id: string
  name: string
  input: Record<string, any>
  useRow: number
  resultRow?: number
  isError: boolean
  resultText: string
  /** The output only says a background agent started; its report arrives later as a task notification. */
  isLaunch: boolean
  turn: number
}
export type Block = { row: number; text: string }
export type Index = {
  units: Map<string, Unit>
  /** The units of each id that tags more than one message (a session written before 2026-12-23, or by two processes): no range may start or end at one. */
  repeats: Map<string, Unit[]>
  blocks: Map<number, Block>
  calls: ToolCall[]
  currentTurn: number
  maxMessageRef: number
  maxBlockId: number
  /** Block rows whose id an earlier block holds (a compaction before 2026-11-23 numbered them again), by the fresh id each is indexed under
      and gets in its text at the next compaction. */
  renumbered: Map<number, number>
}

const BLOCK_TAG = /<dcp-message-id>(b[1-9]\d*)<\/dcp-message-id>/g
/** A block's id: its last block tag, which ends its text, or which a compaction before 2026-11-23 followed with attachment text. */
const blockRefOf = (text: string): string | null => (text.startsWith(COMPRESSED_BLOCK_HEADER) ? ([...text.matchAll(BLOCK_TAG)].at(-1)?.[1] ?? null) : null)

/** The text of a prompt row; a companion row Claude Code adds to a tool result (an image's size, a skill's body) is not one. */
export const promptText = (row: Row): string | null => {
  if (row.type !== 'user' || row.turnCompanion === true) return null
  const content = row.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length === 0 || !content.every((b: Row) => b.type === 'text')) return null
  return content.map((b: Row) => b.text).join('')
}

/** The text blocks of an assistant row, joined. */
export const assistantText = (row: Row): string =>
  (Array.isArray(row.message?.content) ? row.message.content : [])
    .filter((block: Row) => block.type === 'text')
    .map((block: Row) => block.text)
    .join('')

export const isQueuedCommand = (row: Row) => row.type === 'attachment' && row.attachment?.type === 'queued_command'

/** The text of a message the user sent, a prompt or one queued while a turn ran, as sent (`prompt`: what a compaction built anew). Hook
    feedback, task notifications, subagent and plugin prompts are not. A row's `origin` does not tell: a session started inside another
    one writes none for its user (measured on 2.1.355). */
export function humanText(row: Row): string | null {
  if (isQueuedCommand(row)) return row.attachment.humanTurn === true ? blockText(row.attachment.prompt) : null
  return row.prompt ?? (row.turnOrigin === 'human' && row.isCompactSummary !== true ? promptText(row) : null)
}

/** The id carried by a hook_additional_context attachment that this plugin added to a prompt or a tool result, else null. */
export function tagOf(row: Row): string | null {
  const a = row.attachment
  if (row.type !== 'attachment' || a?.type !== 'hook_additional_context' || !['prompt.submit', 'tool.call'].includes(a.hookName) || !Array.isArray(a.content)) return null
  return a.content.map((entry: string) => loneRef(entry)).find(Boolean) ?? null
}

export const blockText = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: Row) => b.text ?? '').join('') : JSON.stringify(content)

function messageStart(rows: readonly Row[], useRow: number): number {
  const id = rows[useRow].message.id
  let start = useRow
  while (start > 0 && rows[start - 1].type === 'assistant' && rows[start - 1].message?.id === id) start--
  return start
}

export function indexRows(rows: readonly Row[]): Index {
  const calls: ToolCall[] = []
  const callById = new Map<string, ToolCall>()
  const seenAssistant = new Set<string>()
  rows.forEach((row, i) => {
    const content = row.message?.content
    if (row.type === 'assistant' && Array.isArray(content)) {
      seenAssistant.add(row.message.id)
      for (const b of content)
        if (b.type === 'tool_use') {
          const call: ToolCall = { id: b.id, name: b.name, input: b.input ?? {}, useRow: i, isError: false, resultText: '', isLaunch: false, turn: seenAssistant.size }
          calls.push(call)
          callById.set(b.id, call)
        }
    }
    if (row.type === 'user' && Array.isArray(content))
      for (const b of content)
        if (b.type === 'tool_result' && callById.has(b.tool_use_id)) {
          const call = callById.get(b.tool_use_id)!
          call.resultRow = i
          call.isError = b.is_error === true
          call.resultText = blockText(b.content)
          call.isLaunch = row.toolUseResult?.status === 'async_launched'
        }
  })

  const units = new Map<string, Unit>()
  const repeats = new Map<string, Unit[]>()
  const blocks = new Map<number, Block>()
  const claim = (ref: string, unit: Unit) => {
    const prior = repeats.get(ref) ?? (units.has(ref) ? [units.get(ref)!] : [])
    if (prior.length === 0) return void units.set(ref, unit)
    units.delete(ref)
    repeats.set(ref, [...prior, unit])
  }
  // the prompt a prompt.submit tag closes: a typed prompt row, or a queued command (a task notification) the turn took in
  let open = -1
  // a message a compaction built anew has no attachments, so its id ends its text: read only when no tag row follows it
  let built: { ref: string; unit: Unit } | null = null
  const claimBuilt = () => {
    if (built) claim(built.ref, built.unit)
    built = null
  }
  const repeated: number[] = []
  rows.forEach((row, i) => {
    if (row.type === 'user' || row.type === 'assistant') claimBuilt()
    const text = promptText(row)
    if (text !== null) {
      const block = blockRefOf(text)
      if (block !== null) {
        if (units.has(block)) return void repeated.push(i)
        claim(block, { start: i, end: i })
        blocks.set(Number(block.slice(1)), { row: i, text })
        return
      }
      const ref = trailingRef(text)
      open = i
      if (ref?.startsWith('m')) built = { ref, unit: { start: i, end: i } }
      return
    }
    const results = row.type === 'user' && Array.isArray(row.message?.content) ? row.message.content.filter((b: Row) => b.type === 'tool_result') : []
    // a built tool result's text is its id alone
    const resultRef = results.length === 1 ? loneRef(row.message.content.filter((b: Row) => b.type === 'text').map((b: Row) => b.text).join('')) : null
    if (resultRef?.startsWith('m')) {
      const call = callById.get(results[0].tool_use_id)!
      built = { ref: resultRef, unit: { start: messageStart(rows, call.useRow), end: i, call } }
    }
    if (isQueuedCommand(row)) open = i
    const tag = tagOf(row)
    if (!tag?.startsWith('m')) return
    built = null
    if (row.attachment.hookName === 'prompt.submit') {
      if (open < 0) throw new Error(`message id ${tag} at row ${i} has no prompt before it`)
      claim(tag, { start: open, end: i })
      open = -1
      return
    }
    const call = callById.get(String(row.attachment.toolUseID).replace(new RegExp(`${CONTEXT_SUFFIX}$`), ''))
    if (!call) throw new Error(`message id ${tag} at row ${i} names no tool call`)
    claim(tag, { start: messageStart(rows, call.useRow), end: i, call })
  })
  claimBuilt()

  // a user message a block keeps holds its id, so ids go on above it
  const keptRefs = [...blocks.values()].flatMap(b => [...b.text.matchAll(KEPT_USER_HEAD)].map(m => m[1]))
  const refNumbers = [...units.keys(), ...repeats.keys(), ...keptRefs].filter(r => r.startsWith('m')).map(r => Number(r.slice(1)))
  const highest = Math.max(0, ...blocks.keys())
  const renumbered = new Map(repeated.map((row, k) => [row, highest + k + 1]))
  for (const [row, id] of renumbered) {
    claim(blockRef(id), { start: row, end: row })
    blocks.set(id, { row, text: promptText(rows[row])! })
  }
  return {
    units,
    repeats,
    blocks,
    calls,
    currentTurn: seenAssistant.size,
    maxMessageRef: Math.max(0, ...refNumbers),
    maxBlockId: Math.max(0, ...blocks.keys()),
    renumbered,
  }
}
