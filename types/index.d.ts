/** The number of the last message id given out. */
export type LastRef = number

declare module 'claude-code' {
  interface PluginState {
    dcp: { lastRef: LastRef }
  }
}
