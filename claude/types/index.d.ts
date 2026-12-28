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
  /** Set only when a later anchor correction placed `line`. */
  anchor?: 'corrected'
  anchorBy?: 'you' | 'agent'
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
  /** What a notification turn was woken by, e.g. `Background command "…" completed (exit code 0)`. */
  summary?: string
  finalLast?: string
  inputs?: { uuid: string; kind: 'you' | 'notification'; text: string; ts?: string }[]
  skills?: { name: string; at?: string }[]
  /** Whether the pane should offer this turn's reply panel. */
  hasTrailer?: boolean
  /** Effective item changes in this turn, in item/event order. */
  items?: TurnItem[]
}

export type Exchange = {
  n: number
  nodes?: string[]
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
  /** How the line was set: authored placement, an `at` quote, or a later correction. */
  anchor?: 'placed' | 'quoted' | 'corrected'
  anchorBy?: 'you' | 'agent'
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
  nodes?: string[]
  history: ({ n: number; k?: number } & Omit<ItemEvent, 'id'>)[]
  /** Deduped timeline rows; history remains raw replay data. */
  events?: ItemTimelineEvent[]
  /** Every turn touching this item, as `n:k`. */
  turns?: string[]
}

export type SnapshotThread = { label: string; exchanges: number[] }
/** fg: text on bg; text: the node's hue readable on the pane background; hue: its ring angle. */
export type TreeColor = { fg: string; bg: string; text?: string; hue?: number }
export type TreeSignals = { waiting: number; owed: number; oldestOpen: number | null; lastActive: number | null; blocking: number }
export type TreeNode = { id: string; label: string; parent: string | null; depth: number; color: TreeColor; signals: TreeSignals }
export type TreeFocus = { nodes: string[]; by: 'you' | 'agent' | null }
export type TreeLink = { node: string; other: string }
export type ProvenanceRollup = { open: number; working: number; waiting: number; closed: number; lastActive: number | null }
export type ProvenanceRow = {
  id: string
  parent: string | null
  rel: 'split' | 'followup' | null
  depth: number
  children: string[]
  absorbed: string[]
  size: number
  rollup: ProvenanceRollup
}
export type TreeAnomaly = { n: number; kind: string; detail: string; id?: string }
export type Snapshot = {
  v: number
  /** Engine compatibility level; frontends require a minimum. */
  api?: number
  session: { id: string; harness: string; transcript: string; title?: string; parents?: { id: string; transcript: string }[] }
  exchanges: { n: number; promptId: string; finalId: string | null; prompt: string; gist: string; thread?: string; pending: boolean; finalLast?: string; turns?: Turn[]; nodes?: string[] }[]
  items: SnapshotItem[]
  threads?: SnapshotThread[]
  compactions: Compaction[]
  titles: TitleChange[]
  tree?: TreeNode[]
  links?: TreeLink[]
  /** API 4's engine-ordered provenance forest. */
  provenance?: ProvenanceRow[]
  focus?: TreeFocus
  suggestedFocus?: TreeFocus | null
  untagged?: { items: number; exchanges: number }
  anomalies?: TreeAnomaly[]
}

export type ExchangeJson = {
  n: number
  k?: number
  prompt: string
  inputs: { kind: 'you' | 'notification'; uuid: string; text: string; at?: string }[]
  reply: string
  anchors: { line: number; start: number; end: number }[]
  /** Heuristic reply spans, distinct from author-authored item anchors. */
  guesses?: { id: string; line: number; start: number; end: number; score: number }[]
  placements?: { id: string; line: number; anchor: 'placed' | 'quoted' | 'corrected'; by?: 'you' | 'agent' }[]
  /** Loaded skill names, never their bodies. */
  skills?: { name: string; at?: string }[]
  /** Optional tool-aware reply pieces; offsets remain relative to `reply`. */
  replyBlocks?: { id: string; text: string; toolsBefore: number; at?: string }[]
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
  tree: TreeNode[]
  links: TreeLink[]
  provenance: ProvenanceRow[]
  focus: TreeFocus
  suggestedFocus: TreeFocus | null
  untagged: { items: number; exchanges: number }
  anomalies: TreeAnomaly[]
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
      /** Prompt rows already drawn by the host, retained across plugin reloads. */
      drawnPrompts: string[]
      /** Learned contiguous transcript suffix and history prefix for exchange jumps. */
      jumpReach: { reachableFrom: number | null; historyThrough: number | null }
      appliedTitle: string | null
      interactive: boolean
      /** The pane's search text; empty shows everything. */
      search: string
      /** Semantic, chronological, or provenance pane topology, persisted per session. */
      view: 'semantic' | 'chrono' | 'provenance' | 'priority'
      /** Effort metric used for the priority plot and ranking. */
      perfBar: boolean
      bandContext: 'chain' | 'full' | 'off'
      bandHeight: number
      bandLevel: number
      bandOffset: number
      minimapOpen: boolean
      threadsOpen: boolean
      soloRunGists: Record<string, boolean>
      openItemsOpen: boolean
      recapOpen: boolean
      recapAuto: boolean
      priorityMetric: 'events' | 'exchanges' | 'family' | 'lifetime'
      openSort: 'count' | 'alpha' | 'recent' | 'state'
      archivedSort: 'recent' | 'count' | 'alpha' | 'state'
      /** Explicit per-node expansion overrides for the provenance forest. */
      provenanceStates: Record<string, boolean>
      /** Shared all/open/closed item-state filter for semantic and provenance views. */
      itemStateFilter: 'all' | 'open' | 'closed'
      /** Member kind displayed beneath semantic nodes. */
      semanticMembers: 'exchanges' | 'items'
      /** Collapsed semantic node ids. */
      collapsedNodes: string[]
      /** Semantic view shows only the node structure, no member rows. */
      semanticTreeOnly: boolean
      /** Exchanges showing their child turn rows. */
      openExchanges: number[]
      /** Independently expanded turn parts, keyed n:k:part. */
      openTurns: string[]
      /** Independently open item inspectors. */
      inspected: string[]
    }
  }
}
