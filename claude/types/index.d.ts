export type Ask = { id: string; text: string }
/** Settles an ask (status), or rewrites an open ask's text (text alone, e.g. to point at its plan). */
export type Update = { id: string; status?: string; text?: string; n?: number }
export type Annotation = {
  gist?: string
  thread?: string
  asks?: Ask[]
  updates?: Update[]
  title?: string
}

export type Exchange = {
  n: number
  promptId: string
  finalId: string | null
  gist: string
  thread?: string
  annotation?: Annotation
  pending?: boolean
  promptText?: string
  prompt: string
  finalText: string
}

export type TranscriptRow = {
  uuid: string
  kind: 'prompt' | 'assistant'
  text: string
}

/** A transcript compaction boundary, positioned after exchange n. */
export type Compaction = { n: number; trigger: 'auto' | 'manual'; preTokens: number; postTokens: number }

/** A run of consecutive exchanges sharing one thread label. */
export type Thread = { label: string; exchanges: Exchange[] }

export type OpenAsk = {
  id: string
  text: string
  /** The exchange that raised it. */
  n: number
  /** The last exchange that raised or repointed it; idle counts from here. */
  touched: number
  promptId: string
  /** Untouched for DROPPED_AFTER exchanges or more. */
  isDropped: boolean
}

export type Ledger = {
  title: string | null
  count: number
  lastN: number
  threads: Thread[]
  compactions: Compaction[]
  open: OpenAsk[]
}

declare module 'claude-code' {
  interface PluginState {
    ledger: {
      /** First exchange numbers of threads toggled away from the default. */
      toggled: number[]
      appliedTitle: string | null
      interactive: boolean
    }
  }
}
