export type ItemState = 'agent' | 'working' | 'user' | 'done' | 'dropped'
export type Item = { id: string; on: ItemState; text?: string }
/** Internal normalized event also represents legacy text-only v1 updates. */
export type ItemEvent = {
  id: string
  on?: ItemState
  text?: string
  from?: string
  rel?: 'split' | 'followup'
  into?: string
  derived?: boolean
  line?: number
  lineId?: string
}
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

export type TurnItem = { id: string; on?: ItemState; kind: 'raised' | 'state' | 'text' | 'from' | 'into' }
export type Turn = {
  k: number
  trigger: 'you' | 'notification' | 'interrupt' | 'other'
  startId: string
  finalId: string | null
  startTs?: string
  finalTs?: string
  gist?: string
  finalLast?: string
  inputs?: { uuid: string; kind: 'you' | 'notification'; text: string; ts?: string }[]
  /** Whether the pane should offer this turn's reply panel. */
  hasTrailer?: boolean
  /** Effective item changes in this turn, in item/event order. */
  items?: TurnItem[]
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
  /** Last visible reply line; snapshots do not carry full reply text. */
  finalLast?: string
  turns?: Turn[]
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
  on: 'agent' | 'working' | 'user'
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

export type ItemRelation = { id: string; rel: 'split' | 'followup'; n: number }
export type AbsorbedItem = { id: string; n: number }

export type ItemChange = {
  kind: 'raised' | 'state' | 'text' | 'from' | 'into'
  on?: ItemState
  text?: string
  from?: string
  into?: string
  rel?: 'split' | 'followup'
}
export type ItemTimelineEvent = {
  n: number
  k: number
  changes: ItemChange[]
  line?: number
  lineId?: string
}
export type SnapshotItem = {
  id: string
  on: ItemState
  text: string
  n: number
  changedN: number
  parents?: ItemRelation[]
  children?: ItemRelation[]
  absorbed?: AbsorbedItem[]
  into?: string
  history: ({ n: number; k?: number } & Omit<ItemEvent, 'id'>)[]
  /** Deduped timeline rows; history remains raw replay data. */
  events?: ItemTimelineEvent[]
  /** Every turn touching this item, as `n:k`. */
  turns?: string[]
}

export type SnapshotThread = { label: string; exchanges: number[] }
export type Snapshot = {
  v: number
  /** Engine compatibility level; frontends require a minimum. */
  api?: number
  session: { id: string; harness: string; transcript: string; title?: string; parents?: { id: string; transcript: string }[] }
  exchanges: { n: number; promptId: string; finalId: string | null; prompt: string; gist: string; thread?: string; pending: boolean; finalLast?: string; turns?: Turn[] }[]
  items: SnapshotItem[]
  threads?: SnapshotThread[]
  compactions: Compaction[]
  titles: TitleChange[]
}

export type ExchangeJson = {
  n: number
  k?: number
  prompt: string
  inputs: { kind: 'you' | 'notification'; uuid: string; text: string }[]
  reply: string
  anchors: { line: number; start: number; end: number }[]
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
  /** Normalized item history from the Rust snapshot. */
  items?: SnapshotItem[]
}

declare module 'claude-code' {
  interface PluginState {
    ledger: {
      /** Legacy latest-relative thread toggles, read once when threadStates has no shaped value. */
      toggled: number[]
      /** Explicit first-exchange-to-open state; null means migrate legacy toggles once. */
      threadStates: Shaped<Record<string, boolean> | null>
      /** Session id whose pane atoms are retained across plugin reloads. */
      sessionId: string | null
      appliedTitle: string | null
      interactive: boolean
      /** The pane's search text; empty shows everything. */
      search: string
      /** Tags whose members stay highlighted in the pane until a pane press. */
      pinned: string[]
      /** Exchanges showing their child turn rows. */
      openExchanges: number[]
      /** Independently expanded turn parts, keyed n:k:part. */
      openTurns: string[]
      /** Independently open item inspectors. */
      inspected: string[]
    }
  }
}
