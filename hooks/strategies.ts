import { blockRef, tagLine, trailingRef } from './ids'
import { COMPRESS_TOOL, type Index, type ToolCall, promptText } from './model'
import { isProtected } from './protected'
import type { Row } from './rows'

export const PRUNED_TOOL_OUTPUT = '[output pruned: duplicate or stale]'
export const PRUNED_TOOL_ERROR_INPUT = '[input pruned: the call failed]'
export const PRUNED_QUESTION_INPUT = "[questions pruned: the answers are in the output]"
export const PRUNED_STOP_FEEDBACK = 'Stop hook feedback:\n[dcp prompt pruned: it was answered]'

const REMINDER = /<dcp-system-reminder>[\s\S]*?<\/dcp-system-reminder>\n?/g
const isNudge = (row: Row) => row.type === 'attachment' && row.attachment?.type === 'hook_additional_context' && Array.isArray(row.attachment.content) && row.attachment.content.some((c: string) => c.includes('<dcp-system-reminder>'))
const isStopFeedback = (row: Row) => row.type === 'user' && row.isMeta === true && typeof row.message?.content === 'string' && row.message.content.startsWith('Stop hook feedback:') && row.message.content.includes(COMPRESS_TOOL) && row.message.content !== PRUNED_STOP_FEEDBACK

// what a compressed block's message carried of Claude Code's own context (instructions, hook context, environment notes): sent anew after every compaction
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>\n*/g
const BLOCK_TAG = /\n*<dcp-message-id>b[1-9]\d*<\/dcp-message-id>\n*/g
/** A block's text as a compaction writes it, or null when it is so: without the context it carried and ending with its id, `id`
    (compactions before 2026-11-23 appended context after the id, or numbered a block again). */
function blockFixed(text: string, id: number): string | null {
  if (!text.includes('<system-reminder>') && trailingRef(text) === blockRef(id)) return null
  const last = [...text.matchAll(BLOCK_TAG)].at(-1)!
  return `${(text.slice(0, last.index) + text.slice(last.index! + last[0].length)).replace(SYSTEM_REMINDER, '').trimEnd()}\n\n${tagLine(blockRef(id))}`
}

/** This plugin's nudges and end-of-turn prompts: each is rebuilt from the current state when due, so any in the transcript has been answered. */
export const staleReminders = (rows: readonly Row[]): number[] => rows.flatMap((row, i) => (isNudge(row) || isStopFeedback(row) ? [i] : []))

const QUESTION_TOOL = 'AskUserQuestion'
const KEPT_OUTPUT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']

export type StrategyConfig = { deduplication: boolean; purgeErrors: boolean; purgeErrorsTurns: number; protectedFilePatterns: readonly string[] }

const sortKeys = (value: any): any =>
  Array.isArray(value) ? value.map(sortKeys) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sortKeys(value[k])])) : value

/** Identifies a call by tool and arguments, ignoring unset ones and key order. */
export const callSignature = (name: string, input: Record<string, any>) => {
  const present = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null))
  return `${name}::${JSON.stringify(sortKeys(present))}`
}

/** The tool call ids whose output (or, for failed calls, input) is pruned: duplicates and old errors. */
export function markPruned(idx: Index, config: StrategyConfig): Set<string> {
  const pruned = new Set<string>()
  const unprotected = idx.calls.filter(c => !isProtected(c.name, c.input, [], config.protectedFilePatterns))

  if (config.deduplication) {
    const bySignature = new Map<string, string[]>()
    for (const call of unprotected) bySignature.set(callSignature(call.name, call.input), [...(bySignature.get(callSignature(call.name, call.input)) ?? []), call.id])
    for (const ids of bySignature.values()) for (const id of ids.slice(0, -1)) pruned.add(id)
  }
  if (config.purgeErrors) {
    const threshold = Math.max(1, config.purgeErrorsTurns)
    for (const call of unprotected) if (call.isError && idx.currentTurn - call.turn >= threshold) pruned.add(call.id)
  }
  return pruned
}

export function applyPrunes(rows: readonly Row[], idx: Index, pruned: ReadonlySet<string>): Row[] {
  const byRow = new Map<number, ToolCall[]>()
  for (const call of idx.calls) {
    if (!pruned.has(call.id)) continue
    for (const row of [call.useRow, call.resultRow]) if (row !== undefined) byRow.set(row, [...(byRow.get(row) ?? []), call])
  }
  const reminders = new Set(staleReminders(rows))
  const blockAt = new Map([...idx.blocks].map(([id, block]) => [block.row, id]))
  return rows.map((row, i) => {
    if (reminders.has(i)) return stripReminder(row)
    const block = blockAt.get(i)
    const fixed = block === undefined ? null : blockFixed(promptText(row)!, block)
    if (fixed !== null) return { ...row, message: { ...row.message, content: fixed } }
    const calls = byRow.get(i)
    if (!calls) return row
    const copy: Row = structuredClone(row)
    for (const block of copy.message.content) {
      const call = calls.find(c => c.id === (block.type === 'tool_use' ? block.id : block.tool_use_id))
      if (!call) continue
      if (block.type === 'tool_use' && call.isError) {
        for (const key of Object.keys(block.input)) if (typeof block.input[key] === 'string') block.input[key] = PRUNED_TOOL_ERROR_INPUT
      } else if (block.type === 'tool_use' && call.name === QUESTION_TOOL && block.input.questions !== undefined) {
        block.input.questions = PRUNED_QUESTION_INPUT
      } else if (block.type === 'tool_result' && !call.isError && call.name !== QUESTION_TOOL && !KEPT_OUTPUT_TOOLS.includes(call.name)) {
        block.content = PRUNED_TOOL_OUTPUT
      }
    }
    return copy
  })
}

/** A nudge keeps its message id; the rest goes, from what the model is sent (`rendered`) and from the stored attachment alike. */
function stripReminder(row: Row): Row {
  if (row.type === 'user') return { ...row, message: { ...row.message, content: PRUNED_STOP_FEEDBACK } }
  const copy: Row = structuredClone(row)
  copy.attachment.content = copy.attachment.content.map((c: string) => c.replace(REMINDER, '')).filter((c: string) => c.length > 0)
  for (const part of copy.rendered ?? []) if (typeof part.content === 'string') part.content = part.content.replace(REMINDER, '')
  return copy
}
