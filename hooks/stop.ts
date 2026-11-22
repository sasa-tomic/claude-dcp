import { AFTER_CALL } from './prompts'

export type StopTier = 'drop' | 'compress' | 'aggressive'

/** Below min only dead weight is dropped; from min, the largest closed chunks too; above max everything not needed next goes. */
export const stopTier = (tokens: number, min: number, max: number): StopTier => (tokens < min ? 'drop' : tokens <= max ? 'compress' : 'aggressive')

export const stopPrompt = (tier: StopTier, toolName: string): string =>
  ({
    drop: `End of turn. DROP what you no longer need: one ${toolName} call, a range per dead stretch (finished work, superseded reads, failed attempts). Nothing dead: no call. ${AFTER_CALL}`,
    compress: `End of turn, context over min. One ${toolName} call: drop dead stretches and the largest closed chunks below, keeping every message the upcoming tasks need. ${AFTER_CALL}`,
    aggressive: `End of turn, context over max. One ${toolName} call: drop everything the upcoming tasks do not need, largest first, keeping the messages they do. ${AFTER_CALL}`,
  })[tier]

