export type Ask = { id: string; text: string }
export type Update = { id: string; status: string; n?: number }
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
}

export type TranscriptRow = {
  uuid: string
  kind: 'prompt' | 'assistant'
  text: string
}

/** A run of consecutive exchanges sharing one thread label. */
export type Thread = { label: string; exchanges: Exchange[] }

export type OpenAsk = {
  id: string
  text: string
  /** The exchange that raised it. */
  n: number
  promptId: string
  /** Open for DROPPED_AFTER exchanges or more. */
  isDropped: boolean
}

export type Ledger = {
  title: string | null
  count: number
  lastN: number
  threads: Thread[]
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
