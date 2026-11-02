export type ItemState = 'agent' | 'user' | 'done' | 'dropped'
export type Item = { id: string; on: ItemState; text?: string }
/** Internal normalized event also represents legacy text-only v1 updates. */
export type ItemEvent = { id: string; on?: ItemState; text?: string }
/** Legacy v1 annotation fields, accepted when loading old sessions and backfill lines. */
export type Ask = { id: string; text: string }
export type Update = { id: string; status?: string; text?: string; n?: number }
export type Annotation = {
  gist?: string
  thread?: string
  items?: ItemEvent[]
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
  kind: 'prompt'
  text: string
} | {
  uuid: string
  kind: 'assistant'
  text: string
  /** Standalone trailer candidates preserved before display text is clipped. */
  ledgerText?: string
}

/** A transcript compaction boundary, positioned after exchange n. */
export type Compaction = { n: number; trigger: 'auto' | 'manual'; preTokens: number; postTokens: number }

/** A change of session title, positioned after exchange n; by says who set it. */
export type TitleChange = { n: number; title: string; by: 'auto' | 'agent' | 'you' }

/** A run of consecutive exchanges sharing one thread label. */
export type Thread = { label: string; exchanges: Exchange[] }

export type OpenAsk = {
  id: string
  text: string
  on: 'agent' | 'user'
  /** The exchange that raised it. */
  n: number
  promptId: string
}

export type ClosedAsk = Omit<OpenAsk, 'on'> & {
  status: 'done' | 'dropped'
  closedN: number
  closedPromptId: string
  /** The resolving exchange's final response, where a resolution click lands. */
  closedFinalId?: string
}

export type Ledger = {
  title: string | null
  count: number
  lastN: number
  threads: Thread[]
  compactions: Compaction[]
  titles: TitleChange[]
  open: OpenAsk[]
  closed: ClosedAsk[]
}

declare module 'claude-code' {
  interface PluginState {
    ledger: {
      /** First exchange numbers of threads toggled away from the default. */
      toggled: number[]
      appliedTitle: string | null
      interactive: boolean
      /** The pane's search text; empty shows everything. */
      search: string
      /** Tags whose members stay highlighted in the pane until a pane press. */
      pinned: string[]
    }
  }
}
