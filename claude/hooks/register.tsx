import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement, RenderNode, TextHoverProps } from 'claude-code'

import type { Annotation, ClosedAsk, Exchange, ExchangeJson, Item, ItemChange, Ledger, ProvenanceRow, Snapshot, SnapshotItem, Thread, Turn, TreeNode } from '../types'
import { buildBackfillPrompt, filterLedger, fromSnapshot, ledgerPath, stripLedgerTrailer, transcriptPath, validateBackfillOutput } from './ledger'
import { plotQuadrants, createPlotRasterCache, nearestPoint, plotLayout, priorityPoints } from './plot'
import type { EffortMetric, PlotLocation } from './plot'
export { stripLedgerTrailer } from './ledger'
import { renderLab } from './lab'
import { createPerf, formatPerf, utf8Bytes } from './perf'

/** Display-only v3 stripping: never parses events or mutates stored messages. */
export function strip(text: string): string {
  const removed = new Uint8Array(text.length)
  const markers = new Set<number>()
  const openers: number[] = []
  const erase = (start: number, end: number) => removed.fill(1, start, end)
  const item = /^\+?[a-z0-9][a-z0-9-]* [awudx](?: |$)/
  let fence = ''
  for (let i = 0; i < text.length;) {
    if (i === 0 || text[i - 1] === '\n') {
      const lineEnd = text.indexOf('\n', i)
      const end = lineEnd < 0 ? text.length : lineEnd + 1
      const line = text.slice(i, end).replace(/\r?\n$/, '')
      const match = line.match(/^ {0,3}(?:>[ \t]?)*[ \t]*(`{3,}|~{3,})(.*)$/)
      if (fence) {
        if (match && match[1]![0] === fence[0] && match[1]!.length >= fence.length && !match[2]!.trim()) fence = ''
        i = end
        continue
      }
      if (match) { openers.length = 0; fence = match[1]!; i = end; continue }
      if (!line.trim() || blockStart(line) || /^\s*\|/.test(line)) openers.length = 0
    }
    if (text[i] === '`') {
      const ticks = text.slice(i).match(/^`+/)![0]
      let close = i + ticks.length
      while ((close = text.indexOf(ticks, close)) >= 0) {
        if (text[close - 1] !== '`' && text[close + ticks.length] !== '`') break
        close += ticks.length
      }
      // Unmatched backticks are prose, and code spans cannot cross blocks.
      const boundary = text.slice(i, close < 0 ? text.length : close).search(/\n[ \t]*\n/)
      i = close < 0 || boundary >= 0 ? i + ticks.length : close + ticks.length
      continue
    }
    if (text[i] === '‹') { openers.push(i); i++; continue }
    const start = text[i] === '›' ? i + 1 : i
    if (text[start] === '«') {
      const close = text.indexOf('»', start + 1)
      const contents = close < 0 ? '' : text.slice(start + 1, close)
      if (close >= 0 && (/^[=~#{]/.test(contents) || item.test(contents))) {
        const end = close + 1
        const opener = openers.pop()
        if (opener !== undefined) {
          erase(opener, opener + 1)
          if (start !== i) erase(i, start)
        }
        erase(start, end)
        markers.add(start)
        i = end
        continue
      }
    }
    i++
  }
  // Tidy only gaps left by markers; preserve all unrelated Markdown spacing.
  const lines: string[] = []
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline
    let line = '', hadMarker = false
    for (let i = start; i < end;) {
      if (removed[i] || text[i] === ' ' || text[i] === '\t' || text[i] === '\r') {
        const from = i
        let gapMarker = false
        while (i < end && (removed[i] || /[ \t\r]/.test(text[i]!))) {
          if (markers.has(i)) gapMarker = true
          i++
        }
        hadMarker ||= gapMarker
        const gap = text.slice(from, i).split('').filter((_, k) => !removed[from + k]).join('')
        line += gapMarker ? (line && i < end && gap ? ' ' : '') : gap
      } else { line += text[i]; i++ }
    }
    if (!hadMarker || line.trim()) lines.push(line + (newline < 0 ? '' : '\n'))
    start = newline < 0 ? text.length : newline + 1
  }
  return lines.join('')
}

const perf = createPerf()
let perfEnabled = false
let perfLoggedAt = performance.now()
// Event-driven only: an idle session neither redraws nor writes a summary.
function perfSummary() {
  const now = performance.now()
  if (!perfEnabled || now - perfLoggedAt < 5000) return
  perfLoggedAt = now
  modLog(formatPerf(perf, 1900).map(part => part.text).join(''))
}

const PANE = 'ledger'
/** Minimum engine snapshot `api` level this pane relies on (agent_ledger::API_LEVEL). */
const ENGINE_API = 4
const toggled = atom({ plugin: 'ledger', key: 'toggled' } as const, [])
const threadStates = atom({ plugin: 'ledger', key: 'threadStates' } as const, null, { shape: 'thread-open-map-v1' })
const activeSession = atom({ plugin: 'ledger', key: 'sessionId' } as const, null)
const drawnPrompts = atom({ plugin: 'ledger', key: 'drawnPrompts' } as const, [])
const jumpReach = atom({ plugin: 'ledger', key: 'jumpReach' } as const, { reachableFrom: null, historyThrough: null })
const learnReachable = ($: EngineInterface, n: number) => update($, jumpReach, reach => ({
  reachableFrom: Math.min(reach.reachableFrom ?? n, n),
  historyThrough: reach.historyThrough !== null && n <= reach.historyThrough ? n - 1 : reach.historyThrough,
}))
const appliedTitle = atom({ plugin: 'ledger', key: 'appliedTitle' } as const, null)
const interactive = atom({ plugin: 'ledger', key: 'interactive' } as const, false)
const search = atom({ plugin: 'ledger', key: 'search' } as const, '')
const view = atom({ plugin: 'ledger', key: 'view' } as const, 'chrono')
const perfBar = atom({ plugin: 'ledger', key: 'perfBar' } as const, false)
const bandContext = atom({ plugin: 'ledger', key: 'bandContext' } as const, 'chain')
const bandHeight = atom({ plugin: 'ledger', key: 'bandHeight' } as const, 1)
const bandLevel = atom({ plugin: 'ledger', key: 'bandLevel' } as const, 0)
const bandOffset = atom({ plugin: 'ledger', key: 'bandOffset' } as const, 0)
const minimapOpen = atom({ plugin: 'ledger', key: 'minimapOpen' } as const, false)
const threadsOpen = atom({ plugin: 'ledger', key: 'threadsOpen' } as const, true)
const soloRunGists = atom({ plugin: 'ledger', key: 'soloRunGists' } as const, {})
const openItemsOpen = atom({ plugin: 'ledger', key: 'openItemsOpen' } as const, true)
const recapOpen = atom({ plugin: 'ledger', key: 'recapOpen' } as const, true)
const recapAuto = atom({ plugin: 'ledger', key: 'recapAuto' } as const, true)
const priorityMetric = atom({ plugin: 'ledger', key: 'priorityMetric' } as const, 'events')
const openSort = atom({ plugin: 'ledger', key: 'openSort' } as const, 'count')
const archivedSort = atom({ plugin: 'ledger', key: 'archivedSort' } as const, 'recent')
const semanticMembers = atom({ plugin: 'ledger', key: 'semanticMembers' } as const, 'exchanges')
const itemStateFilter = atom({ plugin: 'ledger', key: 'itemStateFilter' } as const, 'all')
const collapsedNodes = atom({ plugin: 'ledger', key: 'collapsedNodes' } as const, [])
/** Semantic view shows only the node structure, no member rows. */
const semanticTreeOnly = atom({ plugin: 'ledger', key: 'semanticTreeOnly' } as const, false)
const provenanceStates = atom({ plugin: 'ledger', key: 'provenanceStates' } as const, {})
const openExchanges = atom({ plugin: 'ledger', key: 'openExchanges' } as const, [])
const openTurns = atom({ plugin: 'ledger', key: 'openTurns' } as const, [])
const inspected = atom({ plugin: 'ledger', key: 'inspected' } as const, [])

// Transcript-derived data stays in memory; drawn prompt ids are also retained across plugin reloads.
let currentLedger: Ledger | null = null
let currentItemIds = new Set<string>()
let itemIdsVersion = 0
const assistantMessages = new Map<string, { text: string; stripped: string; version: number; surface: string; summary: boolean | undefined; element?: RenderElement; walked?: boolean }>()
const userMessages = new Map<string, { text: string; stripped: string }>()
export const transcriptRenderStats = { rewrites: 0 }
const drawnMessages = new Set<string>()
let drawnMessagesTimer: { cancel: () => void } | null = null
// The host's id for a prompt row: Claude Code 2.1.323 zeroes the message UUID's last group, so match
// on the first four groups and scroll with the id the host drew.
const rowIdKey = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-/.test(id) ? id.slice(0, 23) : id
// Rebuilt only when the set changed, so a pane draw costs one lookup per exchange.
let drawnByKey = new Map<string, string>()
let drawnByKeySize = -1
function drawnRowId(messageId: string) {
  if (drawnByKeySize !== drawnMessages.size) {
    drawnByKey = new Map([...drawnMessages].map(id => [rowIdKey(id), id]))
    drawnByKeySize = drawnMessages.size
  }
  return drawnByKey.get(rowIdKey(messageId))
}
async function learnDrawnReach($: EngineInterface) {
  const first = currentLedger?.threads.flatMap(thread => thread.exchanges).reduce<number | null>((first, exchange) =>
    exchange.promptId != null && drawnRowId(exchange.promptId) !== undefined
      ? Math.min(first ?? exchange.n, exchange.n) : first, null)
  if (first != null) {
    const reach = await read($, jumpReach)
    if (reach.reachableFrom === null || first < reach.reachableFrom) await learnReachable($, first)
  }
}
// Kept for the session: the host never redraws a transcript row it already drew, so a cleared id never
// comes back. Only a failed jump (the row is gone) removes one.
let loadVersion = 0
// After /clear the pane keeps the old session's ledger until the new one has a reply to show.
// Until then every read and write goes to the session on show, never to the one the host has bound.
let staleSession: string | null = null
const shownSession = async ($: EngineInterface) => staleSession ?? await $.session.id()
// The last turn a turn.complete settled, so the next one can tell a lagging transcript from its own.
let settledTurn: string | undefined
const lastTurnKey = () => {
  const last = currentLedger?.threads.flatMap(thread => thread.exchanges)
    .reduce<Exchange | undefined>((last, exchange) => !last || exchange.n > last.n ? exchange : last, undefined)
  const turn = last && turnsOf(last).at(-1)
  return turn && last.pending !== true ? `${last.n}:${turn.k}:${turn.finalId}` : undefined
}
let searchVersion = 0
let backfillRunning = false
let backfillProgress: { done: number; total: number } | null = null
const titleFailuresNotified = new Set<string>()
let questionHint = false
let unavailableReason: string | null = null
// One automatic recovery per failure streak: a turn or a hand-run /ledger reload re-arms it, so a
// drawing that keeps failing settles on its notice instead of reloading in a loop.
let autoRecoverArmed = true
let changeSummary = ''
type Part = 'prompt' | 'reply'
type TurnPart = Part | `input:${number}`
const turnText = new Map<string, string | null>()
const turnData = new Map<string, ExchangeJson | null>()
/** A picture in a turn, as `agent-ledger images` caches it; `svgSource` is read for graphical surfaces. */
type TurnImage = {
  k: number
  role: 'you' | 'reply'
  at?: string
  tool?: string
  input?: string
  png: { path: string; width: number; height: number }
  svg: { path: string; width: number; height: number }
  svgSource?: string
}
/** Each turn's pictures by `n:k`, fetched once when one of its panels first opens. */
const turnImages = new Map<string, TurnImage[]>()
const turnRequests = new Map<string, symbol>()
const USER_TURN_FG = '#d8b4fe'
const nodeScope = (id: string) => `node:${encodeURIComponent(id)}`
const isDescendant = (tree: readonly TreeNode[], node: TreeNode, ancestor: string) => {
  let parent = node.parent
  while (parent) {
    if (parent === ancestor) return true
    parent = tree.find(candidate => candidate.id === parent)?.parent ?? null
  }
  return false
}
const REPLY_BORDER = '#67e8f9'
// Not neutral #262626: that is the host's own sidebar background, so the tint vanished in a docked pane.
const ITEM_BLOCK_HOVER = '#1c1e22'
const THREAD_PAGE = 25
// Topic hover scopes a folded thread header nests, branches first: each costs a tree level.
const THREAD_SCOPE_CAP = 6
const threadLimits = new Map<number, number>()
const ARCHIVED_PAGE = 25
// Re-anchor delays after a press: no API reports the redrawn frame, and a big pane can take
// longer than one short delay to lay out, so repeat (an anchored row re-anchors as a no-op).
const REANCHOR_MS = 50
const REANCHOR_SCHEDULE = [50, 150, 400]
let bandScrollTimer: { cancel: () => void } | null = null
let bandScrollSide: 'left' | 'right' | null = null
let bandScrollElement: string | null = null
let bandScrollVersion = 0
let bandPointerLogs = 0
let bandGeometry: { requestId: string; width: number; max: number; spans: Map<string, { start: number; width: number }>; zones: Map<string, { side: 'left' | 'right'; nodeId?: string }> } | null = null

function stopBandScroll() {
  bandScrollVersion++
  bandScrollTimer?.cancel()
  bandScrollTimer = null
  bandScrollSide = null
  bandScrollElement = null
}

function bandRevealTarget(span: { start: number; width: number }, width: number, side: 'left' | 'right') {
  const context = Math.min(6, Math.max(0, width - span.width))
  return side === 'left' || span.width > width ? span.start - context : span.start + span.width - width + context
}

async function revealBandNode($: EngineInterface, id?: string) {
  const geometry = bandGeometry
  const tree = currentLedger?.tree
  if (!geometry || !tree?.length || !id || geometry.width <= 0) return
  let node = tree.find(node => node.id === id)
  while (node && !geometry.spans.has(node.id)) node = tree.find(parent => parent.id === node!.parent)
  const span = node && geometry.spans.get(node.id)
  if (!span) return
  await update($, bandOffset, offset => {
    const end = span.start + span.width
    if (span.start >= offset && end <= offset + geometry.width) return offset
    stopBandScroll()
    // Oversize chips cannot fit: show their leading edge rather than hide their label.
    const target = bandRevealTarget(span, geometry.width, span.start < offset ? 'left' : 'right')
    return Math.max(0, Math.min(geometry.max, target))
  })
}

let ageTimer: { cancel: () => void } | null = null
let ageLabelsAt: ((now: number) => string) | undefined
let renderedAgeSignature = ''
let hasNonTurnAges = false
type PaneLayout = { offset: number; bodyRows: number; totalRows: number; headers: { key: string; row: number }[] }
let paneLayout: PaneLayout | null = null
let priorityItemRows = new Map<string, number>()
const priorityBlock = (key: string): 'center' | 'start' =>
  (priorityItemRows.get(key) ?? Infinity) <= (paneLayout?.bodyRows ?? 0) ? 'center' : 'start'
const priorityScrollKey = (key: string, block: 'center' | 'start' | 'nearest') =>
  block === 'center' ? key.replace(/^(?:ask|closed):/, 'item-inline:') : key

export function formatAgo(timestamp: string, now: number): string {
  const elapsed = Date.parse(timestamp)
  if (!Number.isFinite(elapsed) || elapsed > now) return 'just now'
  const seconds = Math.floor((now - elapsed) / 1000)
  // Minutes are the finest unit: a per-second clock would redraw the pane every second.
  if (seconds < 60) return '<1m ago'
  const minutes = Math.floor(seconds / 60)
  if (seconds < 60 * 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  const minute = minutes % 60
  if (seconds < 24 * 60 * 60) return `${hours}h${minute}m ago`
  const days = Math.floor(hours / 24)
  const hour = hours % 24
  if (seconds < 90 * 24 * 60 * 60) return `${days}d${hour}h${minute}m ago`
  const totalDays = Math.floor(seconds / (24 * 60 * 60))
  if (seconds < 365 * 24 * 60 * 60) return `${Math.floor(totalDays / 30)}mo${totalDays % 30}d${hour}h${minute}m ago`
  return `${Math.floor(totalDays / 365)}y${totalDays % 365}d${hour}h${minute}m ago`
}

const GAP_MS = 60 * 60_000

export function compactDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (!Number.isFinite(minutes) || minutes < 1) return '0m'
  if (minutes < 60) return `${minutes}m`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`
  const days = Math.floor(minutes / 1440)
  if (days < 30) return `${days}d`
  if (days < 365) return `${Math.floor(days / 30)}mo`
  return `${Math.floor(days / 365)}y`
}

export function compactAgo(timestamp: string | number, now: number): string {
  const at = typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp
  const duration = compactDuration(now - at)
  return duration === '0m' ? 'now' : duration
}

export function ageRange(startTs: string | number, endTs: string | number, now: number): string {
  const start = typeof startTs === 'string' ? Date.parse(startTs) : startTs
  const end = typeof endTs === 'string' ? Date.parse(endTs) : endTs
  const older = compactAgo(Math.min(start, end), now)
  const newer = compactAgo(Math.max(start, end), now)
  if (older === newer) return older === 'now' ? 'now' : `${older} ago`
  return newer === 'now' ? `${older} ago–now` : `${older}–${newer} ago`
}

// Hover follow scopes nest one Text each; hosts refuse trees deeper than 32.
const FOLLOW_CAP = 20
let closedLimit = ARCHIVED_PAGE
// Unassociated rows use inverse/underline; semantic rows use node colours when pointed.
const rowHover = (key: string): TextHoverProps => {
  const scope = `row:${encodeURI(key)}`
  if (scope.length <= 64) return { scope, underline: true }
  // Keep long item-event keys distinct without exceeding the host's scope limit.
  let hash = 0xcbf29ce484222325n
  for (const character of key) hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0)!)) * 0x100000001b3n)
  return { scope: `row:${hash.toString(16)}`, underline: true }
}
type ItemPreview = { n: number; k: number; data?: ExchangeJson | null; line?: number; lineId?: string; state?: SnapshotItem['on']; correctedBy?: string }
const itemPreviews = new Map<string, Map<string, ItemPreview>>()
const anchorContexts = new Set<string>()
type AnchoredEvent = { id: string; on: SnapshotItem['on']; line: number; lineId?: string; start?: number; end?: number; guessed?: boolean; correctedBy?: string }
// Corrections written after the fact (`agent-ledger anchor`, trailer `anchors`) are shown apart from authored placement.
const correctedBy = (event: { anchor?: string; anchorBy?: string }) =>
  event.anchor === 'corrected' ? { correctedBy: event.anchorBy ?? 'agent' } : {}
const anchorContextKey = (id: string, n: number, k: number, side: 'above' | 'below') => `${side}:${encodeURIComponent(id)}:${n}:${k}`
const eventKey = (n: number, k = 1) => `${n}:${k}`
const itemSelections = new Map<string, { n: number; k: number }>()
const itemArchiveConfirmations = new Map<string, 'done' | 'dropped'>()
let landing: { target: string; origin: string; n: number; k: number } | null = null
let pivotTarget: string | null = null
const plotRaster = createPlotRasterCache()
let plotImage: { pixels: Uint8Array; rgba: string } | undefined
let plotHover: string | undefined
let plotLocations: PlotLocation[] = []
let plotPivot: ((id: string, owns: () => boolean) => Promise<void>) | undefined

export function pressPivotTarget(element: string, target: string | null): string | null {
  return element.startsWith('pivot:') || element.startsWith('priority:item:') ? target : null
}
/** Members whose "move to node" input is open (semantic view). */
const movingMembers = new Set<string>()
/** One glyph per view: the view switch spells them out, pivot buttons use them alone. */
const VIEW_GLYPHS = { semantic: '◇', chrono: '◷', provenance: '↑', priority: '◎', lab: '∴' } as const
/** Recent presses on the lab tab's samples, newest first. */
let labPresses: string[] = []
let panePressVersion = 0

// Older snapshots have just one turn.
const turnsOf = (exchange: Exchange): Turn[] => exchange.turns ?? [{
  k: 1, trigger: 'you' as const, startId: exchange.promptId, finalId: exchange.finalId,
  ...(exchange.gist ? { gist: exchange.gist } : {}), hasTrailer: false, items: [],
}]
type TimeSpan = { start: number; end: number }
const exchangeSpan = (exchange: Exchange): TimeSpan | undefined => {
  const turns = turnsOf(exchange)
  const last = turns.at(-1)
  const start = Date.parse(turns[0]?.startTs ?? '')
  const end = Date.parse(last?.finalTs ?? last?.startTs ?? '')
  if (Number.isFinite(start) && Number.isFinite(end)) return { start, end }
}

const spanning = (exchanges: Exchange[]) => {
  let start = Infinity, end = -Infinity
  for (const exchange of exchanges) {
    const span = exchangeSpan(exchange)
    if (span) { start = Math.min(start, span.start); end = Math.max(end, span.end) }
  }
  if (start !== Infinity) return { start, end }
}

const turnExists = (key: string) => {
  const [n, k, part, i] = key.split(':')
  const exchange = currentLedger?.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === Number(n))
  const turn = exchange && turnsOf(exchange).find(turn => turn.k === Number(k))
  return !!(turn && (part === 'input' ? turn.inputs?.[Number(i)]?.kind === 'you'
    : part === 'prompt' ? turn.k === 1 : part === 'reply' && (turn.hasTrailer === true || exchange?.pending === true)))
}
const timestampForPart = (turn: Turn, part: TurnPart) => part === 'prompt' ? turn.startTs
  : part === 'reply' ? turn.finalTs
    : turn.inputs?.[Number(part.split(':')[1])]?.ts
const openPreviewTimestamps = (exchangeNs: readonly number[], turnKeys: readonly string[]) => {
  const timestamps: string[] = []
  for (const exchange of currentLedger?.threads.flatMap(thread => thread.exchanges) ?? []) {
    if (!exchangeNs.includes(exchange.n)) continue
    for (const turn of turnsOf(exchange)) {
      const parts: TurnPart[] = [...(turn.k === 1 ? ['prompt' as const] : []),
        ...(turn.inputs ?? []).flatMap((input, i) => input.kind === 'you' ? [`input:${i}` as const] : []),
        ...(turn.hasTrailer === true ? ['reply' as const] : [])]
      for (const part of parts) {
        if (!turnKeys.includes(`${exchange.n}:${turn.k}:${part}`)) continue
        const timestamp = timestampForPart(turn, part)
        if (timestamp) timestamps.push(timestamp)
      }
    }
  }
  return timestamps
}
const stopAgeTimer = () => {
  ageTimer?.cancel()
  ageTimer = null
  ageLabelsAt = undefined
  hasNonTurnAges = false
}
// Once a minute, never per second: every redraw replaces each Button's handle, and a click that
// lands mid-redraw meets a stale one ("no handler is held under handle N").
const AGE_TICK_MS = 60_000
function syncAgeTimer($: EngineInterface, labelsAt: ((now: number) => string) | undefined, signature: string, nonTurnAges: boolean) {
  if (!labelsAt) { stopAgeTimer(); return }
  ageLabelsAt = labelsAt
  renderedAgeSignature = signature
  hasNonTurnAges = nonTurnAges
  ageTimer ??= $.clock.every(AGE_TICK_MS, async () => {
    const timer = ageTimer
    const now = await $.clock.now()
    if (timer !== ageTimer || !ageLabelsAt) return
    const signature = ageLabelsAt(now)
    if (signature !== renderedAgeSignature) {
      renderedAgeSignature = signature
      $.ui.invalidate('ui.render')
    }
  })
}
const refreshAgeTimer = async ($: EngineInterface) => {
  // The next render picks up newly visible labels. Stop immediately when the last turn preview closes.
  if (hasNonTurnAges || !ageTimer) return
  const [exchangeNs, turnKeys] = await Promise.all([read($, openExchanges), read($, openTurns)])
  if (!hasNonTurnAges && !openPreviewTimestamps(exchangeNs, turnKeys).length) stopAgeTimer()
}
type ItemChangeSegment = { text: string; color?: string; bold?: boolean }
type ItemTimelineChange = { text: string; segments: ItemChangeSegment[] }
const itemEventRows = (item: SnapshotItem) => {
  let previousText = ''
  const quote = (text: string) => JSON.stringify(text)
  return (item.events ?? []).map(event => {
  const makeChange = (segments: ItemChangeSegment[]): ItemTimelineChange => ({
    text: segments.map(segment => segment.text).join(''), segments,
  })
  const changes = event.changes.flatMap((change: ItemChange) => {
    const on = change.on
    const color = on ? STATE_COLORS[on] : undefined
    switch (change.kind) {
      case 'raised':
        if (change.text !== undefined) previousText = change.text
        return [makeChange([
          { text: `${on ? STATE_GLYPHS[on] : '○'} `, color, bold: on === 'user' },
          { text: 'raised' },
          ...(on ? [{ text: ` [${on}]`, color, bold: on === 'user' }] : []),
          ...(change.text ? [{ text: ` ${change.text}` }] : []),
          ...(change.from ? [{ text: ` ← ${change.from}` }] : []),
          ...(change.into ? [{ text: ` → ${change.into}` }] : []),
        ])]
      case 'state': return on ? [makeChange([
        { text: STATE_GLYPHS[on], color, bold: on === 'user' },
        { text: ` ${on}${change.into ? ` → ${change.into}` : ''}`, color, bold: on === 'user' },
      ])] : []
      case 'text': {
        if (change.text === undefined) return []
        const before = previousText
        previousText = change.text
        return [makeChange([{ text: `✎ ${quote(before)} → ${quote(change.text)}` }])]
      }
      case 'from': return change.from ? [makeChange([{ text: `← ${change.from}` }])] : []
      case 'into': return change.into ? [makeChange([{ text: `→ ${change.into}` }])] : []
    }
  })
  const state = [...event.changes].reverse().find(change => change.on)?.on ?? item.on
  const anchors = event.line === undefined ? [] : [{ id: item.id, on: state, line: event.line, lineId: event.lineId, ...correctedBy(event) }]
  return { n: event.n, k: event.k, changes, anchors }
  })
}
const ITEM_LINK = 'https://ledger.invalid/item/'
const mermaidCache = new Map<string, { path: string; width: number; height: number; source?: string } | null>()
const mermaidRunning = new Set<string>()
type TableCell = { text: string; bold?: boolean; italic?: boolean; code?: boolean; row?: number }
type TableLine = TableCell[]
const tableCache = new Map<string, TableLine[] | null>()
const tableRunning = new Set<string>()

type ToolInput = Omit<Annotation, 'items' | 'asks' | 'updates'> & { items?: Item[]; action?: 'show' | 'brief' | 'exchange' | 'amend' | 'anchor'; n?: number; k?: number; id?: string; at?: string }

async function pathsFor($: EngineInterface) {
  const [ledgerDir, xdgStateHome, home, sessionId] = await Promise.all([
    $.env.get('LEDGER_DIR'),
    $.env.get('XDG_STATE_HOME'),
    $.env.get('HOME'),
    shownSession($),
  ])
  const env = { ledgerDir, xdgStateHome, home }
  return { ledger: ledgerPath(env, sessionId) }
}

// Mod event log (~/.local/state/ledger/mod.log): the last MOD_LOG_LINES events across sessions,
// for diagnosing a pane that dies without a trace. Only some hooks' $ can write files (not
// session.start, ui.press or ui.open), so events are buffered and the pane's render flushes them;
// $.fs has no append, so the ring is rewritten whole.
const MOD_LOG_LINES = 400
let modLogPending: string[] = []
let lastBandGeometryLine = ''
function invalidateRender($: EngineInterface) {
  $.ui.invalidate('ui.render')
}
function timeTranscript<T>(kind: 'assistant' | 'user', draw: () => T): T {
  try { return perf.time(kind, draw) } finally { perfSummary() }
}
// Terminal buttons draw as slim "[label]" chips: the host's "[ label ]" chrome costs two columns a button.
// A plain Button still inverts under the focus and the pointer; desktop keeps its native buttons.
function slimButton<B>(Button: B, terminal: boolean): B {
  if (!terminal) return Button
  const Host = Button as (props: never) => RenderNode
  return (({ children, ...props }: Record<string, unknown> & { label?: string; plain?: true }) => props.plain || props.label === undefined
    ? h(Host, props, ...(children === undefined ? [] : Array.isArray(children) ? children : [children]))
    : h(Host, { ...props, plain: true }, `[${props.label}]`)) as B
}

function modLog(event: string) {
  modLogPending.push(`${new Date().toISOString()} ${event.replace(/\s+/g, ' ').slice(0, 2000)}`)
  if (modLogPending.length > MOD_LOG_LINES) modLogPending = modLogPending.slice(-MOD_LOG_LINES)
}
// Diagnostic: the host stops drawing a pane's text past some budget ("… N more characters, not drawn").
// Count hidden text too: the host charges it even when it is not drawn.
let lastTreeCharsBucket = 0
const lastGuardLog: Record<string, number> = {}
function treeChars(tree: unknown) {
  return perf.time('treeChars', () => {
  let total = 0, hidden = 0
  const walk = (node: unknown, inHidden: boolean) => {
    if (typeof node === 'string' || typeof node === 'number') {
      const n = String(node).length
      total += n
      if (inHidden) hidden += n
      return
    }
    if (Array.isArray(node)) { for (const child of node) walk(child, inHidden); return }
    if (!node || typeof node !== 'object') return
    const element = node as { props?: Record<string, unknown>; children?: unknown }
    const hiddenHere = inHidden || element.props?.display === 'none'
    if (typeof element.props?.label === 'string') walk(element.props.label, hiddenHere)
    walk(element.children ?? element.props?.children, hiddenHere)
  }
  walk(tree, false)
  return { total, hidden }
  })
}
function logTreeChars(tree: unknown, action?: string) {
  const { total, hidden } = treeChars(tree)
  // Fine-grained while the host budget is unknown: log every 2,000-character change.
  const bucket = Math.floor(total / 2_000)
  const now = Date.now()
  const logAction = action !== undefined && (lastGuardLog[action] === undefined || now - lastGuardLog[action]! >= 30_000)
  if (logAction) lastGuardLog[action!] = now
  if (action === undefined ? bucket !== lastTreeCharsBucket : logAction) {
    modLog(`pane chars ${total} (visible ${total - hidden}, hidden ${hidden})${logAction ? ` — ${action}` : ''}`)
  }
  if (action === undefined) lastTreeCharsBucket = bucket
  return { total, hidden }
}

async function flushModLog($: EngineInterface) {
  if (modLogPending.length === 0) return
  try {
    const [ledgerDir, stateHome, home, sessionId] = await Promise.all([
      $.env.get('LEDGER_DIR'), $.env.get('XDG_STATE_HOME'), $.env.get('HOME'), $.session.id(),
    ])
    const dir = ledgerDir || (stateHome ? `${stateHome}/ledger` : `${home}/.local/state/ledger`)
    const path = `${dir}/mod.log`
    // Re-read every flush: other sessions write this file too, and a cached copy would erase their lines.
    const existing = (await readFile($, path)).split('\n').filter(Boolean)
    const short = sessionId.slice(0, 8)
    const modLogLines = [...existing, ...modLogPending.map(line => line.replace(' ', ` ${short} `))].slice(-MOD_LOG_LINES)
    modLogPending = []
    await $.fs.write(path, `${modLogLines.join('\n')}\n`)
  } catch {
    // Logging never breaks the pane.
  }
}

async function pathFor($: EngineInterface) {
  return (await pathsFor($)).ledger
}

async function readFile($: EngineInterface, path: string) {
  try {
    return await $.fs.read(path)
  } catch {
    return ''
  }
}

async function pathExists($: EngineInterface, path: string) {
  try {
    return await $.fs.exists(path)
  } catch {
    return false
  }
}

async function transcriptFile($: EngineInterface) {
  const [configuredRoot, home, cwd, sessionId] = await Promise.all([
    $.env.get('CLAUDE_CONFIG_DIR'),
    $.env.get('HOME'),
    $.session.cwd(),
    shownSession($),
  ])
  const configDir = configuredRoot || `${home ?? ''}/.claude`
  const primary = transcriptPath({ configDir }, cwd, sessionId)
  if (await pathExists($, primary)) return primary

  const projectsDir = `${configDir}/projects`
  let entries: { name: string; kind: string }[] = []
  try {
    entries = await $.fs.list(projectsDir)
  } catch {
    // A transcript may not have been created yet.
  }
  for (const entry of entries) {
    if (entry.kind !== 'dir') continue
    const candidate = `${projectsDir}/${entry.name}/${sessionId}.jsonl`
    if (await pathExists($, candidate)) return candidate
  }
  return primary
}

async function runLedger($: EngineInterface, args: string[], stdin?: string) {
  const binary = (await $.env.get('AGENT_LEDGER_BIN')) || 'agent-ledger'
  let result
  const start = performance.now()
  try {
    result = await $.process.run([binary, ...args], { timeoutMs: 30_000, ...(stdin === undefined ? {} : { stdin }) })
  } finally {
    // Capture process wall time before measuring UTF-8 output size.
    const ms = performance.now() - start
    const bytes = args[0] === 'show' && result ? utf8Bytes(result.stdout) : undefined
    perf.add(`engine:${args[0] ?? 'unknown'}`, ms, bytes)
    perfSummary()
  }
  if (result.exitCode !== 0) throw new Error(`${binary} exited ${result.exitCode}: ${result.stderr.trim()}`)
  if (result.isStdoutTruncated) throw new Error(`${binary} output was truncated`)
  return result.stdout
}

async function exchangeText($: EngineInterface, n: number, k?: number, part?: Part) {
  const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
  return runLedger($, ['exchange', transcript, String(n), '--log', path,
    ...(k === undefined ? [] : ['--turn', String(k)]), ...(part ? ['--part', part] : [])])
}

// Turns fetched together by prefetchExchanges, each taken by the next exchangeJson that asks for it.
const prefetchedExchanges = new Map<string, ExchangeJson>()

/** One replay for several turns (the CLI's `N·K …` form); a failure leaves each to its own call. */
async function prefetchExchanges($: EngineInterface, refs: { n: number; k: number }[]) {
  if (refs.length < 2) return
  try {
    const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
    const data = JSON.parse(await runLedger($, ['exchange', transcript, ...refs.map(ref => `${ref.n}·${ref.k}`), '--json', '--log', path])) as ExchangeJson[]
    if (!Array.isArray(data) || data.length !== refs.length) return
    refs.forEach((ref, index) => prefetchedExchanges.set(`${ref.n}:${ref.k}`, data[index]!))
  } catch { /* Each preview fetches alone. */ }
}

async function exchangeJson($: EngineInterface, n: number, k: number): Promise<ExchangeJson> {
  const prefetched = prefetchedExchanges.get(`${n}:${k}`)
  if (prefetched) {
    prefetchedExchanges.delete(`${n}:${k}`)
    return prefetched
  }
  const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
  return JSON.parse(await runLedger($, ['exchange', transcript, String(n), '--turn', String(k), '--json', '--log', path])) as ExchangeJson
}

const promptWithoutInputs = (data: ExchangeJson) => {
  let prompt = data.prompt.replace(/\n$/, '')
  for (const input of data.inputs.filter(input => input.kind === 'you').reverse()) {
    const suffix = `\n---\n${input.text}`
    if (prompt.endsWith(suffix)) prompt = prompt.slice(0, -suffix.length)
  }
  return prompt
}
const itemPreviewPrompt = (data: ExchangeJson, k: number) => k !== 1 ? null : {
  text: promptWithoutInputs(data).trimEnd(),
  inputs: data.inputs.filter(input => input.kind === 'you'),
}

/** Forget everything the module holds about the drawn ledger: on a new session, or `/ledger reload`. */
function resetModuleState(resetDrawn = false) {
  stopBandScroll()
  bandGeometry = null
  titleFailuresNotified.clear()
  backfillRunning = false
  backfillProgress = null
  questionHint = false
  currentLedger = null
  currentItemIds.clear()
  itemIdsVersion++
  assistantMessages.clear()
  userMessages.clear()
  if (resetDrawn) {
    drawnMessages.clear()
    drawnMessagesTimer?.cancel()
    drawnMessagesTimer = null
  }
  searchVersion++
  unavailableReason = null
  changeSummary = ''
  turnText.clear()
  turnData.clear()
  turnImages.clear()
  turnRequests.clear()
  stopAgeTimer()
  itemSelections.clear()
  itemArchiveConfirmations.clear()
  itemPreviews.clear()
  landing = null
  panePressVersion++
  plotHover = undefined
  plotLocations = []
  plotPivot = undefined
  closedLimit = ARCHIVED_PAGE
  threadLimits.clear()
  paneLayout = null
  priorityItemRows.clear()
}

// The part of /ledger reload that a drawing can do: forget the view, fetched turns and caches that
// broke it. The loaded ledger stays (a refetch would draw the same); no process runs in a render.
async function recoverPane($: EngineInterface) {
  turnText.clear()
  turnData.clear()
  turnImages.clear()
  turnRequests.clear()
  itemSelections.clear()
  itemArchiveConfirmations.clear()
  itemPreviews.clear()
  plotHover = undefined
  plotLocations = []
  plotPivot = undefined
  threadLimits.clear()
  paneLayout = null
  tableCache.clear()
  mermaidCache.clear()
  await resetViewState($)
  $.ui.invalidate('ui.render')
}

// A failed drawing (a throw, or a tree the host refused or timed out on) never leaves the pane
// blank: the first in a streak recovers by itself (true when it ran); a repeat shows the notice.
async function recoverOnce($: EngineInterface) {
  if (!autoRecoverArmed) return false
  autoRecoverArmed = false
  modLog('render failed: auto reload')
  try { await recoverPane($) } catch { /* The notice on the next failure covers it. */ }
  return true
}

function renderNotice($: EngineInterface, e: Parameters<EngineInterface['ui']['resolve']>[0], reason: string) {
  const { Text } = $.ui.resolve(e)
  return <Text dimColor wrap="truncate-end">{`ledger: render error — ${reason} (see mod.log; /ledger reload)`}</Text>
}

/** The view state a pane keeps across reloads; cleared for a new session or `/ledger reload`. */
async function resetViewState($: EngineInterface, resetFilter = false) {
  await update($, inspected, () => [])
  await update($, openExchanges, () => [])
  await update($, openTurns, () => [])
  await update($, toggled, () => [])
  await update($, threadStates, () => null)
  await update($, collapsedNodes, () => [])
  await update($, semanticTreeOnly, () => false)
  await update($, provenanceStates, () => ({}))
  if (resetFilter) await update($, itemStateFilter, () => 'all')
  await update($, search, () => '')
}

async function resetSessionState($: EngineInterface) {
  await update($, recapAuto, () => true)
  await update($, recapOpen, () => true)
  await update($, jumpReach, () => ({ reachableFrom: null, historyThrough: null }))
  await resetViewState($, true)
  await update($, appliedTitle, () => null)
}

/** Move the pane to the session the host swapped to; the caller loads. Drawn rows stay: the host never redraws them. */
async function adoptSession($: EngineInterface) {
  staleSession = null
  loadVersion++
  resetModuleState()
  recapState = freshRecap()
  settledTurn = undefined
  const id = await $.session.id()
  await update($, activeSession, () => id)
  await resetSessionState($)
}

/** Regular loads use only the CLI snapshot; ontology and provenance data comes from API 4. */
async function load($: EngineInterface) {
  const version = ++loadVersion
  const [ledgerFile, transcript] = await Promise.all([pathFor($), transcriptFile($)])
  let snapshot: Snapshot
  let parsed: Ledger
  let reason: string | null = null
  try {
    const json = await runLedger($, ['show', '--json', transcript, '--log', ledgerFile])
    snapshot = perf.time('parse', () => JSON.parse(json) as Snapshot)
    // The binary updates on `make install`, the mod on file change: say so when they disagree.
    if (!((snapshot.api ?? 0) >= ENGINE_API)) throw new Error(`agent-ledger is older than this pane needs (api ${snapshot.api ?? 0} < ${ENGINE_API})`)
    parsed = fromSnapshot(snapshot)
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error)
    if (version !== loadVersion) return false
    unavailableReason = reason
    $.ui.invalidate('ui.render')
    return false
  }
  if (version !== loadVersion) return false
  unavailableReason = null
  const ledger = parsed.count > 0 ? parsed : null
  const changed = JSON.stringify(currentLedger) !== JSON.stringify(ledger)
  const previousLayout = changed ? paneLayout : null
  const pressVersion = panePressVersion
  let scrollToAfterLoad: { to: { key: string }; block: 'start' } | { to: 'end' } | null = null
  if (previousLayout && (await $.ui.panes()).some(pane => pane.id === PANE)) {
    if (previousLayout.offset + previousLayout.bodyRows >= previousLayout.totalRows - 1) scrollToAfterLoad = { to: 'end' }
    else {
      const row = previousLayout.headers.find(header => header.row >= previousLayout.offset)
        ?? previousLayout.headers.at(-1)
      if (row) scrollToAfterLoad = { to: { key: row.key }, block: 'start' }
    }
  }
  currentLedger = ledger
  await learnDrawnReach($)
  const ids = new Set(ledger?.items?.map(item => item.id) ?? [])
  if (ids.size !== currentItemIds.size || [...ids].some(id => !currentItemIds.has(id))) itemIdsVersion++
  currentItemIds = ids
  const openItemIds = new Set(currentLedger?.open.map(item => item.id) ?? [])
  for (const id of itemArchiveConfirmations.keys()) if (!openItemIds.has(id)) itemArchiveConfirmations.delete(id)
  await update($, openExchanges, list => list.filter(n =>
    currentLedger?.threads.some(thread => thread.exchanges.some(exchange => exchange.n === n))))
  await update($, openTurns, list => list.filter(turnExists))
  for (const key of new Set([...turnText.keys(), ...turnRequests.keys()])) {
    if (!turnExists(key)) { turnText.delete(key); turnRequests.delete(key) }
  }
  for (const key of turnData.keys()) {
    const [n, k] = key.split(':').map(Number)
    const exchange = currentLedger?.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === n)
    if (!exchange?.turns?.some(turn => turn.k === k)) turnData.delete(key)
  }
  await update($, inspected, list => list.filter(id => currentLedger?.items?.some(item => item.id === id)))
  for (const [id, previews] of itemPreviews) {
    const item = currentLedger?.items?.find(item => item.id === id)
    const keys = new Set(item ? (item.events ?? []).map(event => eventKey(event.n, event.k)) : [])
    for (const key of previews.keys()) if (!keys.has(key)) previews.delete(key)
    if (!item) itemPreviews.delete(id)
    const selected = itemSelections.get(id)
    if (selected && !keys.has(eventKey(selected.n, selected.k))) itemSelections.delete(id)
  }
  await refreshAgeTimer($)
  // The snapshot is not $.state, so nothing redraws by itself.
  $.ui.invalidate('ui.render')
  if (scrollToAfterLoad && version === loadVersion) {
    try {
      await $.clock.sleep(REANCHOR_MS)
      if (version === loadVersion && pressVersion === panePressVersion) {
        if (scrollToAfterLoad.to === 'end') await $.ui.scroll({ to: 'end', in: PANE })
        else await $.ui.scroll({ to: scrollToAfterLoad.to, in: PANE, block: scrollToAfterLoad.block })
      }
    } catch { /* Pane no longer placed. */ }
  }
  return version === loadVersion && changed
}

async function backfill($: EngineInterface) {
  if (backfillRunning || !currentLedger) return
  const exchanges = currentLedger.threads.flatMap(thread => thread.exchanges)
  const pending = exchanges.filter(exchange => exchange.pending)
  if (pending.length === 0) return

  backfillRunning = true
  backfillProgress = { done: 0, total: pending.length }
  $.ui.invalidate('ui.render')
  try {
    const firstPending = exchanges.findIndex(exchange => exchange.pending)
    let previousThread = exchanges.slice(0, firstPending).map(exchange => exchange.thread).filter(Boolean).at(-1) ?? ''
    for (let offset = 0; offset < pending.length; offset += 5) {
      const batch = pending.slice(offset, offset + 5)
      const result = await $.model.complete({
        model: 'haiku',
        prompt: buildBackfillPrompt(await Promise.all(batch.map(async exchange => ({
          n: exchange.n,
          prompt: exchange.prompt,
          // A snapshot has no full reply; fetch archived prompt + reply only on demand.
          finalText: await exchangeText($, exchange.n),
        }))), previousThread),
        effort: 'low',
      })
      if (!result.isAnswered) throw new Error(result.reason)

      const annotations = new Map(validateBackfillOutput(result.text, batch.map(exchange => exchange.n)).map(item => [item.n, item]))
      if (annotations.size === 0) throw new Error('No valid annotations in backfill response')
      await load($)
      const stillPending = new Set(currentLedger?.threads.flatMap(thread => thread.exchanges).filter(exchange => exchange.pending).map(exchange => exchange.promptId) ?? [])
      const lines = batch.flatMap(exchange => {
        const annotation = annotations.get(exchange.n)
        if (!annotation || !stillPending.has(exchange.promptId)) return []
        previousThread = annotation.thread
        return [JSON.stringify({
          v: 1,
          n: exchange.n,
          prompt_id: exchange.promptId,
          ...(exchange.finalId ? { final_id: exchange.finalId } : {}),
          gist: annotation.gist,
          thread: annotation.thread,
          source: 'backfill',
        })]
      })
      if (lines.length > 0) {
        const path = await pathFor($)
        const text = await readFile($, path)
        await $.fs.write(path, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`)
      }
      await load($)
      backfillProgress.done += batch.length
      $.ui.invalidate('ui.render')
    }
  } catch (error) {
    $.ui.toast(`Backfill stopped: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    backfillRunning = false
    backfillProgress = null
    $.ui.invalidate('ui.render')
  }
}

type InlineChunk =
  | { kind: 'markdown'; markdown: string }
  | { kind: 'mermaid' | 'table'; markdown: string; source: string }

function pipePositions(line: string) {
  const pipes: number[] = []
  const escaped = (index: number) => {
    let slashes = 0
    for (let before = index - 1; before >= 0 && line[before] === '\\'; before--) slashes++
    return slashes % 2 === 1
  }
  for (let i = 0; i < line.length;) {
    if (line[i] === '`') {
      let runEnd = i + 1
      while (line[runEnd] === '`') runEnd++
      if (!escaped(i)) {
        const runLength = runEnd - i
        let matched = false
        for (let cursor = runEnd; cursor < line.length;) {
          if (line[cursor] !== '`') {
            cursor++
            continue
          }
          let closeEnd = cursor + 1
          while (line[closeEnd] === '`') closeEnd++
          if (closeEnd - cursor === runLength) {
            i = closeEnd
            matched = true
            break
          }
          cursor = closeEnd
        }
        if (matched) continue
      }
      i = runEnd
      continue
    }
    if (line[i] === '|' && !escaped(i)) pipes.push(i)
    i++
  }
  return pipes
}

function tableCells(line: string, pipes = pipePositions(line)) {
  const content = line.trim()
  const positions = line === content ? pipes : pipePositions(content)
  const cells: string[] = []
  let start = 0
  for (const pipe of positions) {
    cells.push(content.slice(start, pipe).trim())
    start = pipe + 1
  }
  cells.push(content.slice(start).trim())
  if (positions[0] === 0) cells.shift()
  if (positions.at(-1) === content.length - 1) cells.pop()
  return cells
}

function indentColumns(line: string) {
  let columns = 0
  for (const char of line) {
    if (char === ' ') columns++
    else if (char === '\t') columns += 4 - columns % 4
    else break
  }
  return columns
}

function blockStart(line: string) {
  if (indentColumns(line) >= 4) return true
  const content = line.trimStart()
  return /^(?:#{1,6}(?:[ \t]|$)|[*+-](?:[ \t]+|$)|\d{1,9}[.)](?:[ \t]+|$)|>(?:[ \t]?|$))/.test(content) ||
    /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/.test(content)
}

function splitInline(text: string, tables = true): InlineChunk[] | null {
  const lines: { start: number; next: number; text: string }[] = []
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\n', start)
    const next = end < 0 ? text.length : end + 1
    lines.push({ start, next, text: text.slice(start, end < 0 ? text.length : end).replace(/\r$/, '') })
    start = next
  }

  const blocks: { start: number; end: number; kind: 'mermaid' | 'table'; source: string }[] = []
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!.text
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (opening) {
      const marker = opening[1]!
      let closingIndex = -1
      for (let cursor = i + 1; cursor < lines.length; cursor++) {
        const closing = lines[cursor]!.text.match(/^ {0,3}(`+|~+)[ \t]*$/)
        if (closing && closing[1]![0] === marker[0] && closing[1]!.length >= marker.length) {
          closingIndex = cursor
          break
        }
      }
      if (closingIndex < 0) break
      const end = lines[closingIndex]!.next
      // Only column-zero fences are standalone; indented fences may belong to a list.
      if (line.startsWith(marker) && opening[2]!.trim().toLowerCase() === 'mermaid') {
        blocks.push({ start: lines[i]!.start, end, kind: 'mermaid', source: text.slice(lines[i]!.next, lines[closingIndex]!.start) })
      }
      i = closingIndex + 1
      continue
    }

    const header = lines[i]!
    const delimiter = lines[i + 1]
    if (tables && delimiter && !blockStart(line) && !blockStart(delimiter.text) && !/^ {0,3}(`{3,}|~{3,})/.test(delimiter.text)) {
      const pipes = pipePositions(line)
      const headers = tableCells(line, pipes)
      const delimiterPipes = pipePositions(delimiter.text)
      const delimiters = tableCells(delimiter.text, delimiterPipes)
      if (pipes.length > 0 && delimiterPipes.length > 0 && headers.length === delimiters.length && headers.length > 0 &&
        delimiters.every(cell => /^:?-+:?$/.test(cell))) {
        let last = i + 1
        while (last + 1 < lines.length) {
          const body = lines[last + 1]!
          if (!body.text.trim() || blockStart(body.text) || /^ {0,3}(`{3,}|~{3,})/.test(body.text)) break
          last++
        }
        const end = lines[last]!.next
        const source = text.slice(header.start, end)
        blocks.push({ start: header.start, end, kind: 'table', source })
        i = last + 1
        continue
      }
    }
    i++
  }

  if (blocks.length === 0) return null
  const chunks: InlineChunk[] = []
  let start = 0
  for (const block of blocks) {
    if (block.start > start) chunks.push({ kind: 'markdown', markdown: text.slice(start, block.start) })
    chunks.push({ kind: block.kind, markdown: text.slice(block.start, block.end), source: block.source })
    start = block.end
  }
  if (start < text.length) chunks.push({ kind: 'markdown', markdown: text.slice(start) })
  return chunks
}

function absolutePath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && (
    path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path)
  )
}

const mermaidCacheKey = (source: string, format: 'png' | 'svg') => JSON.stringify([format, source])

function renderMermaid($: EngineInterface, source: string, format: 'png' | 'svg', isCurrent: () => boolean) {
  const key = mermaidCacheKey(source, format)
  if (mermaidCache.has(key) || mermaidRunning.has(key)) return
  mermaidRunning.add(key)
  void (async () => {
    let diagram: { path: string; width: number; height: number; source?: string } | null = null
    try {
      const value: unknown = JSON.parse(await runLedger($, format === 'svg' ? ['diagram', '--format', 'svg'] : ['diagram'], source))
      if (value === null || typeof value !== 'object') throw new Error('Invalid Mermaid result')
      const result = value as Record<string, unknown>
      if (!absolutePath(result.path) || typeof result.width !== 'number' || !Number.isFinite(result.width) || result.width <= 0 ||
        typeof result.height !== 'number' || !Number.isFinite(result.height) || result.height <= 0) {
        throw new Error('Invalid Mermaid result')
      }
      const markup = format === 'svg' ? await $.fs.read(result.path) : undefined
      if (markup !== undefined && (!markup.trim() || markup.length > 131072)) throw new Error('Invalid SVG source size')
      diagram = { path: result.path, width: result.width, height: result.height, source: markup }
    } catch {
      // Keep the Markdown fence when rendering is unavailable or returns invalid metadata.
    }
    mermaidRunning.delete(key)
    if (isCurrent()) mermaidCache.set(key, diagram)
    $.ui.invalidate('ui.render')
  })()
}

function parseTableLines(value: unknown): TableLine[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !('lines' in value) || !Array.isArray(value.lines)) {
    throw new Error('Invalid table result')
  }
  return value.lines.map((line: unknown) => {
    if (!Array.isArray(line)) throw new Error('Invalid table result')
    return line.map((cell: unknown) => {
      if (typeof cell !== 'object' || cell === null || Array.isArray(cell) || !('text' in cell) || typeof cell.text !== 'string' ||
        ('bold' in cell && typeof cell.bold !== 'boolean') || ('italic' in cell && typeof cell.italic !== 'boolean') ||
        ('code' in cell && typeof cell.code !== 'boolean') ||
        ('row' in cell && (typeof cell.row !== 'number' || !Number.isInteger(cell.row) || cell.row < 0))) throw new Error('Invalid table result')
      const bold = 'bold' in cell ? cell.bold : undefined
      const italic = 'italic' in cell ? cell.italic : undefined
      const code = 'code' in cell ? cell.code : undefined
      return {
        text: cell.text,
        ...(typeof bold === 'boolean' ? { bold } : {}),
        ...(typeof italic === 'boolean' ? { italic } : {}),
        ...(typeof code === 'boolean' ? { code } : {}),
        ...('row' in cell && typeof cell.row === 'number' ? { row: cell.row } : {}),
      }
    })
  })
}

const tableCacheKey = (source: string, width: number) => JSON.stringify([width, source])

function renderTable($: EngineInterface, source: string, width: number, isCurrent: () => boolean) {
  const key = tableCacheKey(source, width)
  if (tableCache.has(key) || tableRunning.has(key)) return
  tableRunning.add(key)
  void (async () => {
    let lines: TableLine[] | null = null
    try {
      lines = parseTableLines(JSON.parse(await runLedger($, ['table', '--width', String(width)], source)))
    } catch {
      // Keep the original Markdown when rendering is unavailable or returns invalid data.
    }
    tableRunning.delete(key)
    if (isCurrent()) tableCache.set(key, lines)
    $.ui.invalidate('ui.render')
  })()
}

const clip = (text: string, width: number) => {
  if (width <= 0) return ''
  if (text.length <= width) return text
  let prefix = ''
  for (const char of text) {
    if (prefix.length + char.length > width - 1) break
    prefix += char
  }
  return `${prefix}…`
}
/** A run of a row label with its own styling; the runs read as one label. */
type LabelPart = { text: string; bold?: boolean; dim?: boolean; color?: string; force?: boolean; hover?: TextHoverProps }
/** On the terminal, clip the joined label to its columns, then cut the result back along the runs. */
const labelParts = (label: string | LabelPart[], columns: number, terminal: boolean): LabelPart[] => {
  const source = typeof label === 'string' ? [{ text: label }] : label
  const parts = terminal ? source.map(part => ({ ...part, text: part.text.replace(/[\r\n\t]+/g, ' ') })) : source
  const joined = parts.map(part => part.text).join('')
  const rest = [...(terminal ? clip(joined, columns) : joined)]
  return parts.flatMap((part, index) => {
    const text = rest.splice(0, index === parts.length - 1 ? rest.length : [...part.text].length).join('')
    return text ? [{ ...part, text }] : []
  })
}
/** An item's row: its id (bold, in its state color), its exchange numbers (dim), then its text. */
const itemLabel = (id: string, numbers: string, text: string, color?: string): LabelPart[] =>
  [{ text: id, bold: true, color }, { text: ` ${numbers} `, dim: true }, { text }]
const firstLineChunk = (line: string, width: number): [string, string] => {
  if (width <= 0) return ['', line]
  if (line.length <= width) return [line, '']
  const chars = [...line]
  let count = 0
  let units = 0
  while (count < chars.length && units + chars[count]!.length <= width) {
    units += chars[count]!.length
    count++
  }
  const boundary = chars.slice(0, count).lastIndexOf(' ')
  const cut = boundary > 0 && chars.slice(0, boundary).some(char => char !== ' ') ? boundary : count
  const rest = chars.slice(cut)
  while (rest[0] === ' ') rest.shift()
  return [chars.slice(0, cut).join('').trimEnd(), rest.join('')]
}
const wrapLine = (line: string, width: number): string[] => {
  const rows: string[] = []
  let rest = line
  while (width > 0 && rest.length > width) {
    const [row, next] = firstLineChunk(rest, width)
    if (next === rest) {
      // A surrogate pair cannot fit in a one-unit row; consume it with a visible placeholder.
      rows.push('�')
      rest = [...rest].slice(1).join('')
    } else {
      rows.push(row)
      rest = next
    }
  }
  rows.push(rest)
  return rows
}
const inlinePromptText = (text: string, firstWidth: number, lineWidth: number, terminal: boolean) => {
  const lines = text.trimEnd().split(/\r?\n/)
  if (!terminal) return { first: lines.shift() ?? '', rest: lines.length ? [lines.join('\n')] : [] }
  const [first, remainder] = firstLineChunk(lines[0] ?? '', firstWidth)
  return {
    first,
    rest: [
      ...(remainder ? [remainder] : []),
      ...lines.slice(1),
    ].flatMap(line => wrapLine(line, lineWidth)),
  }
}

// The gist says what the turn was about, so a state-only row (#239 ✓ done) reads without expanding.
const itemEventLabel = (line: ReturnType<typeof itemEventRows>[number], gist?: string): LabelPart[] => [
  { text: `#${line.n}${line.k > 1 ? `·${line.k}` : ''} ` },
  ...line.changes.flatMap((change, index) => [
    ...(index ? [{ text: ', ' }] : []),
    ...change.segments.map(segment => ({ text: segment.text.replace(/[\r\n\t]+/g, ' '), color: segment.color, bold: segment.bold, force: true })),
  ]),
  ...(gist ? [{ text: ` · ${gist.replace(/[\r\n\t]+/g, ' ')}`, dim: true }] : []),
]

// First exchange and how many the thread folds, like item rows' ×N: sizes scan without range math.
const span = (thread: Thread) => `#${thread.exchanges[0]!.n} ×${thread.exchanges.length}`

const tokenLabel = (tokens: number) => tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : `${tokens}`
const titleLabel = (change: Ledger['titles'][number]) => `── ✎ [${change.by}] ${change.title} ──`
const compactLabel = (compact: Ledger['compactions'][number]) =>
  `── compacted (${compact.trigger}) ${tokenLabel(compact.preTokens)}→${tokenLabel(compact.postTokens)} ──`

type ThreadOpenStates = Record<string, boolean>

async function threadOpenStatesFor($: EngineInterface, ledger: Ledger): Promise<ThreadOpenStates> {
  const states = await read($, threadStates)
  if (states !== null) return states
  const legacy = await read($, toggled)
  const latest = ledger.threads.at(-1)?.exchanges[0]?.n
  const valid = new Set(ledger.threads.map(thread => thread.exchanges[0]!.n))
  const migrated = Object.fromEntries(legacy.filter(first => valid.has(first)).map(first => [String(first), first !== latest]))
  await update($, threadStates, () => migrated)
  return migrated
}

const isOpen = (l: Ledger, thread: Thread, states: ThreadOpenStates) => {
  const first = thread.exchanges[0]!.n
  return states[String(first)] ?? thread === l.threads.at(-1)
}

function revealThreadExchange(n: number, ledger = currentLedger) {
  const thread = ledger?.threads.find(thread => thread.exchanges.some(exchange => exchange.n === n))
  if (!thread) return
  const first = thread.exchanges[0]!.n
  const index = thread.exchanges.findIndex(exchange => exchange.n === n)
  const limit = Math.ceil((thread.exchanges.length - index) / THREAD_PAGE) * THREAD_PAGE
  threadLimits.set(first, Math.max(threadLimits.get(first) ?? THREAD_PAGE, limit))
  return thread
}

async function openThreadExchange($: EngineInterface, n: number) {
  const thread = revealThreadExchange(n)
  if (thread && currentLedger && !isOpen(currentLedger, thread, (await read($, threadStates)) ?? {})) {
    await update($, threadStates, states => ({ ...states, [String(thread.exchanges[0]!.n)]: true }))
  }
}

export async function scrollTo($: { ui: Pick<EngineInterface['ui'], 'scroll'> }, n: number, messageId: string, fallbackId?: string): Promise<boolean> {
  revealThreadExchange(n)
  const scroll = async (requestId: string) => {
    try {
      return !(await $.ui.scroll({ to: { requestId }, block: 'start' })).deny
    } catch {
      return false
    }
  }
  return await scroll(messageId) || !!(fallbackId && fallbackId !== messageId && await scroll(fallbackId))
}

const HISTORY_PROCESS_TIMEOUT = 2_000
const historyProcess = ($: EngineInterface, argv: string[], env?: Record<string, string>) =>
  $.process.run(argv, { timeoutMs: HISTORY_PROCESS_TIMEOUT, ...(env ? { env } : {}) })
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

async function locateHistory($: EngineInterface) {
  const [home, path] = await Promise.all([$.env.get('HOME'), $.env.get('PATH')])
  const searchPath = [
    ...(home ? [`${home}/util`, `${home}/.local/bin`, `${home}/.cargo/bin`] : []),
    '/opt/homebrew/bin', '/usr/local/bin', path,
  ].filter(Boolean).join(':')
  const located = await historyProcess($, ['sh', '-c', 'command -v agent-history'], { PATH: searchPath })
  return located.exitCode === 0 ? located.stdout.trim() : ''
}

type RecapStatus = {
  session: string; covered: number; total: number; recaps: number; last_recap_at?: string; model?: string; host?: string; headline?: string
  ledger?: { waiting?: { id: string }[]; open?: { id: string }[]; closed?: { id: string }[]; more_waiting?: number; more_open?: number; more_closed?: number; fallback?: boolean }
}
type RecapState = {
  loaded: boolean; refreshing?: Promise<void>; binary?: Promise<string>; running: boolean; failed: boolean
  status?: RecapStatus; narrative?: string; message?: string; asking: boolean; answer?: string
}
// The machine in place of Pi's `home` provider; recaps from before it was recorded have no host.
const recapModel = ({ model, host }: RecapStatus) => !model ? 'unknown model' : host ? model.replace(/^home\//, `${host}/`) : model
const freshRecap = (): RecapState => ({ loaded: false, running: false, failed: false, asking: false })
let recapState = freshRecap()
const recapBinary = ($: EngineInterface, state: RecapState) => state.binary ??= locateHistory($).catch(() => '')
const shortRecapError = (error: unknown) => String(error instanceof Error ? error.message : error).replace(/\s+/g, ' ').slice(0, 240)

async function refreshRecap($: EngineInterface, state = recapState): Promise<void> {
  if (state.refreshing) return state.refreshing
  state.loaded = true
  state.refreshing = (async () => {
    try {
      const binary = await recapBinary($, state)
      if (!binary) { state.message = 'agent-history not found'; return }
      const sid = await shownSession($)
      const result = await historyProcess($, [binary, 'recap', 'status', sid, '--json'])
      if (result.exitCode !== 0) throw new Error(result.stderr || 'recap status failed')
      const sessions = JSON.parse(result.stdout).sessions as RecapStatus[] | undefined
      state.status = sessions?.find(session => session.session === sid)
      state.narrative = undefined
      if (state.status?.recaps) {
        const shown = await historyProcess($, [binary, 'recap', 'show', sid])
        if (shown.exitCode !== 0) throw new Error(shown.stderr || 'recap show failed')
        // Grounded item lists and byline are intentionally replaced by row handles.
        state.narrative = shown.stdout.split(/\r?\n/).filter(line => !line.startsWith('Title:'))
          .join('\n').split(/^(?:Waiting on you:|Open:|Recently closed:|— by )/m)[0]!.trim()
      }
    } catch (error) { state.failed = true; state.message = shortRecapError(error) }
    finally { state.refreshing = undefined; if (state === recapState) $.ui.invalidate('ui.render') }
  })()
  return state.refreshing
}

async function runRecap($: EngineInterface, action: 'run' | 'tick' | 'ask', question?: string) {
  const state = recapState
  if (state.running) return
  state.running = true
  state.failed = false
  state.message = undefined
  $.ui.invalidate('ui.render')
  try {
    // Never race an initial read with the post-operation refresh.
    if (state.refreshing) await state.refreshing
    const binary = await recapBinary($, state)
    if (!binary) { state.message = 'agent-history not found'; return }
    const sid = await shownSession($)
    const result = await $.process.run([binary, 'recap', action, sid, ...(action === 'ask' ? [question!] : ['--json'])], { timeoutMs: 300_000 })
    if (action === 'ask') {
      if (result.exitCode !== 0) throw new Error(result.stderr || 'recap ask failed')
      state.answer = result.stdout.trim()
      state.asking = false
    } else {
      let report: { status?: string; estimated_tokens?: number; budget_tokens?: number } = {}
      try { report = JSON.parse(result.stdout.trim().split('\n').at(-1)!) } catch { /* Report process diagnostics below. */ }
      const status = report.status
      if (result.exitCode !== 0 && status !== 'busy') throw new Error(result.stderr || status || 'recap failed')
      const k = (tokens?: number) => `${Math.round((tokens ?? 0) / 1000)}K`
      state.message = status === 'too-large'
        ? `too large to recap: ~${k(report.estimated_tokens)} tokens > ${k(report.budget_tokens)} budget; showing the last recap`
        : status || 'recap complete'
    }
  } catch (error) { state.failed = true; state.message = shortRecapError(error) }
  finally {
    await refreshRecap($, state)
    state.running = false
    if (state === recapState) $.ui.invalidate('ui.render')
  }
}

async function openHistoryFallback($: EngineInterface, n: number, entryId: string, recap = false) {
  const toast = async (message: string) => { try { await $.ui.toast(message) } catch { /* Press handlers never throw. */ } }
  const unavailable = (reason: string) => toast(recap ? `Could not open recap in agent history (${reason})` : `#${n} is not in the transcript and no way to open agent history was found (${reason})`)
  const openedLabel = recap ? 'recap' : `#${n}`
  try {
    if (!entryId && !recap) {
      await unavailable('the turn UUID is unavailable')
      return
    }
    const [home, herdrEnv, herdrBin, herdrPaneId, xdgCacheHome, sessionId] = await Promise.all([
      $.env.get('HOME'), $.env.get('HERDR_ENV'), $.env.get('HERDR_BIN_PATH'),
      $.env.get('HERDR_PANE_ID'), $.env.get('XDG_CACHE_HOME'), shownSession($),
    ])
    const binary = await locateHistory($)
    if (!binary) {
      await unavailable('agent-history binary not found')
      return
    }
    const selector = `claude:id:${sessionId}`

    if (herdrEnv === '1' && herdrBin) {
      try {
        const plugins = await historyProcess($, [herdrBin, 'plugin', 'list'])
        const match = plugins.exitCode === 0
          ? /^-\s+local\.agent-history\b.*\s\[local:(.+)\]\s*$/m.exec(plugins.stdout)
          : null
        const root = match?.[1]
        if (root) {
          const result = await historyProcess($, [`${root.replace(/\/$/, '')}/open-history.py`], {
            HERDR_BIN_PATH: herdrBin,
            ...(herdrPaneId ? { HERDR_PANE_ID: herdrPaneId } : {}),
            AGHIST_SELECT_SESSION: selector,
            ...(!recap ? { AGHIST_SELECT_ENTRY: entryId } : {}),
          })
          if (result.exitCode === 0) {
            await toast(`opened ${openedLabel} in agent history (herdr split)`)
            return
          }
        }
      } catch {
        // A missing or failing Herdr plugin should not prevent trying Ghostty.
      }
    }

    try {
      const frontmost = await historyProcess($, ['sh', '-c', 'lsappinfo info -only name "$(lsappinfo front)"'])
      const cacheRoot = xdgCacheHome || (home ? `${home}/.cache` : '')
      if (frontmost.exitCode === 0 && frontmost.stdout.includes('Ghostty') && cacheRoot) {
        const safeSession = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_')
        const scriptPath = `${cacheRoot.replace(/\/$/, '')}/agent-ledger/agent-history/${safeSession}-${Date.now()}.sh`
        const script = `#!/bin/sh\nexec ${shellQuote(binary)} --select-session ${shellQuote(selector)}${recap ? '' : ` --select-entry ${shellQuote(entryId)}`}\n`
        await $.fs.write(scriptPath, script)
        const executable = await historyProcess($, ['chmod', '700', scriptPath])
        if (executable.exitCode !== 0) throw new Error('could not make history script executable')
        const opened = await historyProcess($, ['open', '-a', 'Ghostty', scriptPath])
        if (opened.exitCode === 0) {
          await toast(`opened ${openedLabel} in agent history (new Ghostty window)`)
          return
        }
      }
    } catch {
      // This is a best-effort fallback; report the ordinary unavailable toast below.
    }
    await unavailable('no Herdr plugin root or frontmost Ghostty')
  } catch {
    await unavailable('agent-history binary not found')
  }
}

async function closeInspector($: EngineInterface, id: string) {
  itemPreviews.delete(id)
  await update($, inspected, list => list.filter(open => open !== id))
}

/** A hidden Open items section shows again when something targets one of its rows. */
async function showOpenSection($: EngineInterface, id: string) {
  if (currentLedger?.open.some(item => item.id === id) && !(await read($, openItemsOpen))) await update($, openItemsOpen, () => true)
}
async function inspectItem($: EngineInterface, id: string, selectedN?: number, selectedK = 1) {
  await showOpenSection($, id)
  if (selectedN !== undefined) await openThreadExchange($, selectedN)
  await revealBandNode($, currentLedger?.items?.find(item => item.id === id)?.nodes?.[0])
  const openIds = await read($, inspected)
  if (selectedN === undefined && openIds.includes(id)) return closeInspector($, id)
  const item = currentLedger?.items?.find(item => item.id === id)
  if (!item?.history.length) return
  const requested = selectedN === undefined ? itemSelections.get(id) : { n: selectedN, k: selectedK }
  const events = item.events ?? []
  const event = requested
    ? events.findLast(event => event.n === requested.n && event.k === requested.k && event.line !== undefined)
      ?? events.find(event => event.n === requested.n && event.k === requested.k)
      ?? events.at(-1)!
    : events.at(-1)!
  const { n, k } = event
  itemSelections.set(id, { n, k })
  let previews = itemPreviews.get(id)
  if (!previews) { previews = new Map(); itemPreviews.set(id, previews) }
  const key = eventKey(n, k)
  if (selectedN !== undefined && previews.has(key)) {
    previews.delete(key)
    $.ui.invalidate('ui.render')
    return
  }
  const state = [...event.changes].reverse().find(change => change.on)?.on ?? item.on
  const preview: ItemPreview = { n, k,
    ...(event.line !== undefined ? { line: event.line, lineId: event.lineId, state, ...(correctedBy(event).correctedBy ? { correctedBy: correctedBy(event).correctedBy } : {}) } : {}),
  }
  previews.set(key, preview)
  $.ui.invalidate('ui.render')
  if (!openIds.includes(id)) await update($, inspected, list => currentLedger?.items?.some(item => item.id === id)
    ? [...new Set([...list, id])] : list)
  void fetchTurnImages($, n, k)
  let data: ExchangeJson | null = null
  try {
    data = await exchangeJson($, n, k)
  } catch {
    // History remains useful without the binary.
  }
  if (itemPreviews.get(id)?.get(key) !== preview) return
  preview.data = data
  $.ui.invalidate('ui.render')
}

async function searchItems($: EngineInterface, value: string) {
  const version = ++searchVersion
  await update($, search, () => value)
  const ids = await read($, inspected)
  if (currentLedger) {
    const visible = filterLedger(currentLedger, value.trim())
    for (const id of ids) {
      if (version !== searchVersion) return
      if (![...visible.open, ...visible.closed].some(item => item.id === id)) await closeInspector($, id)
    }
  }
}

async function toggleTurn($: EngineInterface, n: number, k: number, part: TurnPart) {
  const key = `${n}:${k}:${part}`
  if (!turnExists(key)) return
  const list = await update($, openTurns, list => list.includes(key) ? list.filter(open => open !== key) : [...list, key])
  await refreshAgeTimer($)
  if (list.includes(key)) await fetchTurnText($, n, k, part)
  else turnRequests.delete(key)
}

async function restoreOpenPanels($: EngineInterface) {
  const [turnKeys, inspectedIds] = await Promise.all([read($, openTurns), read($, inspected)])
  await Promise.all([
    ...turnKeys.filter(turnExists).map(key => {
      const [n, k, part] = key.split(':')
      return fetchTurnText($, Number(n), Number(k), part as TurnPart)
    }),
    ...inspectedIds.map(id => {
      const item = currentLedger?.items?.find(item => item.id === id)
      const event = item?.events?.at(-1)
      return event && !itemPreviews.get(id)?.size ? inspectItem($, id, event.n, event.k) : undefined
    }),
  ])
}

async function fetchTurnImages($: EngineInterface, n: number, k: number) {
  const key = `${n}:${k}`
  if (turnImages.has(key)) return
  turnImages.set(key, [])
  try {
    const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
    const images = JSON.parse(await runLedger($, ['images', transcript, String(n), '--turn', String(k), '--log', path])) as TurnImage[]
    for (const image of images) image.svgSource = (await readFile($, image.svg.path)) || undefined
    turnImages.set(key, images)
  } catch {
    // Previews are extras: a failure leaves the turn's text as it was.
    return
  }
  if (turnImages.get(key)?.length) $.ui.invalidate('ui.render')
}

async function fetchTurnText($: EngineInterface, n: number, k: number, part: TurnPart) {
  const key = `${n}:${k}:${part}`
  if (part !== 'prompt' && part !== 'reply') return
  void fetchTurnImages($, n, k)
  const request = Symbol()
  turnRequests.set(key, request)
  if (turnText.has(key)) return
  try {
    const dataKey = `${n}:${k}`
    let data = turnData.get(dataKey)
    if (data === undefined) {
      data = await exchangeJson($, n, k)
      turnData.set(dataKey, data)
    }
    if (!data) throw new Error('exchange JSON unavailable')
    if (turnRequests.get(key) !== request || !turnExists(key)) return
    turnText.set(key, part === 'prompt' ? promptWithoutInputs(data) : data.reply)
  } catch {
    if (turnRequests.get(key) !== request || !turnExists(key)) return
    turnData.set(`${n}:${k}`, null)
    turnText.set(key, null)
    $.ui.toast(`#${n} is not in the transcript (inline text unavailable)`)
  }
  $.ui.invalidate('ui.render')
}

const STATE_GLYPHS: Record<SnapshotItem['on'], string> = {
  agent: '○', working: '◐', user: '↩', done: '✓', dropped: '✗',
}
const STATE_COLORS: Partial<Record<SnapshotItem['on'], string>> = {
  // done is a muted forest green so archived rows keep their dim feel; dropped is grey (uncoloured read as white).
  agent: '#93c5fd', working: '#fcd34d', user: '#fb923c', done: '#5f9465', dropped: '#8b8f98',
}
const CLOSED_STATUS_GLYPHS: Record<string, string> = {
  done: STATE_GLYPHS.done,
  dropped: STATE_GLYPHS.dropped,
}

export function closedAskStatusGlyph(status: string) {
  return Object.hasOwn(CLOSED_STATUS_GLYPHS, status) ? CLOSED_STATUS_GLYPHS[status]! : status[0] ?? '?'
}

/** An exchange row lands on its final response; an ask on the prompt that raised it. */
export const exchangeRevealId = (exchange: { promptId: string; finalId?: string | null }) => exchange.finalId ?? exchange.promptId

export function closedAskRevealTargets(ask: ClosedAsk) {
  return {
    raised: { n: ask.n, promptId: ask.promptId },
    closed: { n: ask.closedN, promptId: ask.closedFinalId ?? ask.closedPromptId },
  }
}

async function renameTitle($: EngineInterface, title: string) {
  let renamed = false
  try {
    await $.command.run({ command: 'rename', args: title })
    renamed = true
  } catch (error) {
    if (!titleFailuresNotified.has(title)) {
      titleFailuresNotified.add(title)
      $.ui.toast(`/rename refused: ${String(error)}`)
    }
  }
  await update($, appliedTitle, () => title)
  if (renamed) await loadTitle($, title)
}

// /rename appends its title record after the last load: reload so the threads list shows
// the change now, retrying briefly while the record is not on disk yet.
async function loadTitle($: EngineInterface, title: string) {
  for (const ms of [0, 100, 200, 400, 800]) {
    if (ms) await $.clock.sleep(ms)
    await load($)
    if (currentLedger?.titles.at(-1)?.title === title) break
  }
}

async function applyLoadedTitle($: EngineInterface) {
  if (!(await read($, interactive))) return
  const title = currentLedger?.title
  if (!title || title === (await read($, appliedTitle))) return
  await renameTitle($, title)
}

async function treeOperation($: EngineInterface, operation: string, fields: Record<string, string>) {
  const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
  const args = ['tree', transcript, 'op', operation]
  for (const [key, value] of Object.entries(fields)) args.push(`--${key}`, value)
  args.push('--by', 'you', '--log', path)
  await runLedger($, args)
  await load($)
}

async function placeMember($: EngineInterface, kind: 'item' | 'exchange', member: string, from: string[], target: string) {
  const memberRef = kind === 'exchange' ? `x:${member}` : member
  try {
    if (target.startsWith('-')) {
      const nodes = target === '-' ? from : [target.slice(1)]
      for (const node of nodes) await treeOperation($, 'unplace', { member: memberRef, node })
    } else if (target) await treeOperation($, 'place', { member: memberRef, node: target })
  } catch (error) {
    $.ui.toast(`Placement failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function editTree($: EngineInterface, input: string) {
  const match = /^(add|rename)\s+([^=\s]+)\s*=\s*(.+)$/.exec(input.trim())
  if (!match) { $.ui.toast('Use add id=Label or rename id=Label'); return }
  const [, operation, id, label] = match
  try {
    if (operation === 'add') await treeOperation($, 'add', { id: id!, label: label!.trim() })
    else await treeOperation($, 'rename', { id: id!, label: label!.trim() })
  } catch (error) {
    $.ui.toast(`Tree edit failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// Known item ids (bare or in code spans, outside fences and links) become pressable item links.
const ITEM_TOKENS = /(?<!`)(?<ticks>`+)(?<code>[\s\S]*?)(?<!`)\k<ticks>(?!`)|(?<![A-Za-z0-9_-])(?<bare>[a-z0-9-]+)(?![A-Za-z0-9_-])/
const MARKDOWN_CONTEXT = /^ {0,3}(?<marker>`{3,}|~{3,})(?<tail>[^\n]*)(?:\n|$)|(?<link>!?\[(?:\\.|[^\]\\]|\[[^\]]*\])*\]\()|!?\[(?:\\.|[^\]\\]|\[[^\]]*\])*\]\[[^\]\n]*\]|<[^>\n]*>|https?:\/\/[^\s<>]+/
function linkifyItemIds(text: string, ids: Set<string>, literalCode?: boolean) {
  const hrefs = new Set<string>()
  const spans: { start: number; end: number; markdown: string; href: string }[] = []
  let fence = ''
  let rewritten = ''
  let copied = 0
  const literal = literalCode !== undefined
  const pattern = new RegExp(literal ? ITEM_TOKENS.source : `${MARKDOWN_CONTEXT.source}|${ITEM_TOKENS.source}`, 'gm')
  for (let match; (match = pattern.exec(text));) {
    const { marker, tail = '', link, ticks, code, bare } = match.groups!
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && !tail.trim()) fence = ''
      continue
    }
    if (fence) {
      const newline = text.indexOf('\n', match.index)
      pattern.lastIndex = newline < 0 ? text.length : newline + 1
      continue
    }
    if (link) {
      // Destinations can contain arbitrarily nested (or escaped) parentheses.
      let depth = 1
      let quote = ''
      for (let i = pattern.lastIndex; i < text.length; i++) {
        if (text[i] === '\\') i++
        else if (quote) { if (text[i] === quote) quote = '' }
        else if (depth === 1 && /\s/.test(text[i - 1] ?? '') && (text[i] === '"' || text[i] === "'")) quote = text[i]!
        else if (text[i] === '(') depth++
        else if (text[i] === ')' && --depth === 0) {
          pattern.lastIndex = i + 1
          break
        }
      }
      continue
    }
    const id = code ?? bare
    if (!id || !ids.has(id)) continue
    // The host draws only https:, http: and file: links; .invalid never resolves should a cmd-click open it.
    const href = `${ITEM_LINK}${id}`
    if (href.length > 2048 || (!hrefs.has(href) && hrefs.size >= 256)) continue
    hrefs.add(href)
    if (literal) {
      // The table engine has already parsed markup. Keep everything outside the ID in Text (even literal ticks).
      const start = match.index + (ticks?.length ?? 0)
      const label = (literalCode || ticks) && /^[a-z0-9-]+$/.test(id) ? `\`${id}\`` : id.replace(/[!-/:-@\[-`{-~]/g, '\\$&')
      spans.push({ start, end: start + id.length, markdown: `[${label}](${href})`, href })
    } else {
      rewritten += text.slice(copied, match.index) + `[${ticks ?? ''}${id}${ticks ?? ''}](${href})`
      copied = pattern.lastIndex
    }
  }
  return { rewritten: rewritten + text.slice(copied), hrefs, spans }
}

// A pressed item link, from the transcript or a pane preview: reveal the item in the chrono inspector.
async function openItemLink($: EngineInterface, href: string) {
  const id = href.startsWith(ITEM_LINK) ? href.slice(ITEM_LINK.length) : ''
  if (!currentItemIds.has(id)) return
  modLog(`link ${id}`)
  await showOpenSection($, id)
  if (!(await $.ui.panes()).some(pane => pane.id === PANE && pane.isShown)) {
    await $.ui.open({ id: PANE, title: 'Ledger', focus: true })
  }
  await update($, search, () => '')
  await update($, view, () => 'chrono')
  if (!(await read($, inspected)).includes(id)) await inspectItem($, id)
  const key = currentLedger?.closed.some(item => item.id === id) ? `closed:${id}` : `ask:${id}`
  const press = ++panePressVersion
  for (const ms of [0, ...REANCHOR_SCHEDULE]) {
    if (ms) await $.clock.sleep(ms)
    if (press !== panePressVersion) break
    try { await $.ui.scroll({ to: { key }, in: PANE, block: 'start' }) } catch { /* Pane no longer placed. */ }
  }
}

export const register: Register = on => {
  const bandWindows = new Map<string, { left: number; width: number; height: number; offset: number; max: number }>()
  on('session.start', async ($, e, next) => {
    modLog(`load surface=${e.surface ?? 'none'} interactive=${e.isInteractive}`)
    const isTopInteractive = e.isInteractive && e.surface !== null
    const sessionId = await $.session.id()
    const previousSessionId = await read($, activeSession)
    const sameSession = previousSessionId === null || previousSessionId === sessionId
    await update($, activeSession, () => sessionId)
    if (previousSessionId === sessionId && drawnMessagesTimer) await update($, drawnPrompts, () => [...drawnMessages])
    resetModuleState(true)
    if (!sameSession || previousSessionId === null) recapState = freshRecap()
    if (!sameSession) {
      await update($, drawnPrompts, () => [])
      await resetSessionState($)
    }
    for (const id of await read($, drawnPrompts)) drawnMessages.add(id)
    await update($, interactive, () => isTopInteractive)
    await $.command.register({ name: 'ledger', description: 'Show this session’s ledger beside the chat; reload resets a stuck or blank pane', argumentHint: '[reload|title]' })
    if (isTopInteractive) {
      await $.tool.register({
        name: 'ledger',
        description: 'Session ledger. brief: the state to reload after a compaction (title, thread, open items, recent gists). Show or amend it with item state updates, anchor an item event with id, n, k, at, retrieve full prompt/reply text by exchange n (exchange, including before compaction); topic-tree curation is handled by agent-ledger tree.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['show', 'brief', 'exchange', 'amend', 'anchor'] },
            n: { type: 'integer', minimum: 1, description: 'Exchange number; required for exchange and anchor, optional amendment point (latest by default).' },
            k: { type: 'integer', minimum: 1, description: 'Turn number; required for anchor.' },
            id: { type: 'string', description: 'Item id; required for anchor.' },
            at: { type: 'string', description: 'Exact reply quote; required for anchor.' },
            gist: { type: 'string' },
            thread: { type: 'string' },
            items: { type: 'array', items: { type: 'object', properties: {
              id: { type: 'string' },
              on: { type: 'string', enum: ['agent', 'working', 'user', 'done', 'dropped'] },
              text: { type: 'string' },
            }, required: ['id', 'on'] } },
            title: { type: 'string' },
          },
          required: ['action'],
        },
      })
    }
    await load($)
    settledTurn = lastTurnKey()
    if (currentLedger) await threadOpenStatesFor($, currentLedger)
    await applyLoadedTitle($)
    // A plugin reload keeps which panels are open but not their fetched text: fetch it again.
    if (sameSession && previousSessionId !== null) void restoreOpenPanels($)
    // Every load opens on chrono, the view that stays usable in a terminal; the others are a press away.
    // Last, and never fatal: on a reload the pane is open and reads this key, and a write that failed
    // before the registrations above cost the session its /ledger command and ledger tool.
    try {
      await update($, view, () => 'chrono')
    } catch (error) {
      modLog(`view reset failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    }
    modLog('load done')
    return next(e)
  })

  // /clear, /resume, /branch and /rewind swap the session in place: no session.start follows.
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.id === undefined) return result
    try {
      const shown = staleSession ?? await read($, activeSession)
      modLog(`swap ${shown?.slice(0, 8)} -> ${result.id.slice(0, 8)}`)
      const isEmpty = e.id === undefined && !e.messages?.length
      if (isEmpty && shown && currentLedger) {
        staleSession = shown
        $.ui.invalidate('ui.render')
      } else {
        if (result.id !== shown || staleSession) await adoptSession($)
        // An empty session may have no transcript yet, which the engine reports as an error.
        if (isEmpty) $.ui.invalidate('ui.render')
        else {
          await load($)
          settledTurn = lastTurnKey()
        }
      }
    } catch (error) {
      modLog(`swap failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    }
    return result
  })

  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    if (!(await read($, interactive)) || e.traits.includes('print') || e.traits.includes('teammate') || e.traits.includes('analysis')) return result
    // The launch shim already appended the instruction (it works even where org policy skips this hook).
    if ((await $.env.get('LEDGER_INSTRUCTION')) === 'shim') return result
    // v3 inline markers by default; AGENT_LEDGER_TRAILER=v2 keeps hidden trailers.
    const instruction = (await $.env.get('AGENT_LEDGER_TRAILER')) === 'v2' ? 'INSTRUCTION.md' : 'INSTRUCTION-v3.md'
    const text = await readFile($, `${$.plugin.root}/${instruction}`)
    if (!text) return result
    const section = { id: 'ledger:session-ledger', text, scope: 'session' as const }
    return { sections: [...result.sections.filter(item => item.id !== section.id), section] }
  })

  // Probe: do the host's own side calls (/btw, recap blurbs) cross model.fork / model.complete?
  // Logs who called and the heads of prompt and reply to mod.log; never changes the call.
  const probeModelCall = (op: string, e: unknown, origin: unknown, result: unknown) => {
    try {
      const prompt = String((e as { prompt?: unknown }).prompt ?? '')
      const reply = result && typeof result === 'object' && 'text' in result ? String((result as { text: unknown }).text) : ''
      modLog(`${op} origin=${JSON.stringify(origin ?? null)} prompt=${JSON.stringify(prompt.slice(0, 300))} reply=${JSON.stringify(reply.slice(0, 300))}`)
    } catch { /* A probe never breaks the call. */ }
  }
  on('model.fork', async ($, e, next) => {
    const result = await next(e)
    probeModelCall('model.fork', e, (next as unknown as { origin?: unknown }).origin, result)
    return result
  })
  on('model.complete', async ($, e, next) => {
    const result = await next(e)
    probeModelCall('model.complete', e, (next as unknown as { origin?: unknown }).origin, result)
    return result
  })

  on('ui.invalidate', async (_, e, next) => {
    perf.add('invalidate', 0)
    perfSummary()
    return next(e)
  })

  // A hand-typed /rename shows in the threads list at once, not after the next exchange.
  on('command.run', { command: 'rename' }, async ($, e, next) => {
    const result = await next(e)
    if (e.origin.kind !== 'plugin' && e.args.trim()) void loadTitle($, e.args.trim())
    return result
  })

  // Claude Code follows /rename with a reminder that "The user named this session", even when
  // this plugin ran it for an agent-set title. Credit the ledger, for the model and the transcript.
  on('session.append', (_, e, next) => {
    if (e.origin.kind !== 'plugin' || !('name' in e.origin) || e.origin.name !== 'ledger') return next(e)
    const content = e.message.content.map(block => block.type === 'text' && typeof block.text === 'string'
      ? { ...block, text: block.text.replace(/^(<system-reminder>\s*)The user (?=(?:named|asked to name) this session )/, '$1The ledger plugin ') }
      : block)
    return next({ ...e, message: { ...e.message, content } })
  })

  on('command.run', { command: 'ledger' }, async ($, e) => {
    if (e.args.trim() === 'perf') {
      perfEnabled = await update($, perfBar, value => !value)
      return { text: `Ledger performance bar ${perfEnabled ? 'on' : 'off'} (passive, 5s window).` }
    }
    // The relief valve for a wedged or blank pane: drop all held state, refetch, reopen.
    if (e.args.trim() === 'reload') {
      autoRecoverArmed = true
      resetModuleState()
      tableCache.clear()
      mermaidCache.clear()
      await resetViewState($)
      await load($)
      await $.ui.close({ id: PANE })
      await $.ui.open({ id: PANE, title: 'Ledger', focus: true })
      return { text: 'Ledger reloaded.' }
    }
    await load($)
    if (e.args.trim() === 'title') {
      const title = currentLedger?.title
      if (!title) return { text: 'This ledger has no title yet.' }
      if (await read($, interactive)) void renameTitle($, title)
      return { text: `Renaming the session to “${title}”.` }
    }
    await $.ui.open({ id: PANE, title: 'Ledger', focus: true })
    return { text: 'Ledger pane opened.' }
  })

  on('tool.call', { tool: 'mcp__ledger__ledger' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'The ledger tool is for the main session.' }
    if (staleSession) await adoptSession($)
    const input = e as unknown as ToolInput
    if (input.action === 'brief' || input.action === 'show') {
      try {
        const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
        return { result: await runLedger($, [input.action, transcript, '--log', path]) }
      } catch (error) {
        return { isError: true, result: `agent-ledger ${input.action} failed: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (input.action === 'exchange') {
      if (!Number.isInteger(input.n) || input.n! < 1) return { isError: true, result: 'exchange needs a positive integer n.' }
      try {
        return { result: await exchangeText($, input.n!) }
      } catch (error) {
        return { isError: true, result: `agent-ledger exchange failed: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (input.action === 'anchor') {
      if (!input.id?.trim() || !input.at?.trim() || !Number.isInteger(input.n) || input.n! < 1 || !Number.isInteger(input.k) || input.k! < 1) {
        return { isError: true, result: 'anchor needs id, positive integer n and k, and at (a reply quote).' }
      }
      try {
        const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
        const result = await runLedger($, ['anchor', transcript, '--log', path, '--item', input.id, '--event', `${input.n}·${input.k}`, '--at', input.at, '--by', 'agent'])
        await load($)
        return { result }
      } catch (error) {
        return { isError: true, result: `agent-ledger anchor failed: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (input.action === 'amend') {
      try {
        const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
        const args = ['amend', transcript, '--log', path, '--by', 'agent']
        if (input.n !== undefined) args.push('--at', String(input.n))
        for (const item of input.items ?? []) args.push('--item', `${item.id}=${item.on}${item.text === undefined ? '' : `:${item.text}`}`)
        for (const field of ['gist', 'thread', 'title'] as const) {
          if (input[field] !== undefined) args.push(`--${field}`, input[field]!)
        }
        const result = await runLedger($, args)
        await load($)
        return { result }
      } catch (error) {
        return { isError: true, result: `agent-ledger amend failed: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    await load($)
    return { result: 'Use action show, brief, exchange with n, amend, or anchor with id, n, k, at.' }
  })

  // Pane presses own their content anchor; hover never changes view state.
  // The press handler runs first: a transcript scroll is honoured only while it answers the person's input.
  on('ui.message', async ($, e, next) => {
    if (e.element.startsWith('band-edge-')) {
      let event: { source?: string; type?: string; side?: string; x?: number; y?: number; fx?: number; fy?: number }
      try { event = JSON.parse(String(e.data)) } catch { return {} }
      if (!event || event.source !== 'band-edge' || (event.side !== 'left' && event.side !== 'right')) return {}
      if (bandPointerLogs++ < 20) modLog(`band pointer ${event.type} ${event.side} ${event.x},${event.y} fine=${event.fx !== undefined && event.fy !== undefined ? `${event.fx},${event.fy}` : 'none'}`)
      if (event.type === 'leave') {
        if (bandScrollElement === e.element) stopBandScroll()
      } else if (event.type === 'enter') {
        stopBandScroll()
        if (!bandGeometry || bandGeometry.requestId !== e.requestId) return {}
        const zone = bandGeometry.zones.get(e.element)
        if (!zone || zone.side !== event.side) return {}
        const side = event.side
        const generation = bandScrollVersion
        bandScrollSide = side
        bandScrollElement = e.element
        bandScrollTimer = $.clock.every(60, async () => {
          if (generation !== bandScrollVersion) return
          const geometry = bandGeometry
          if (!geometry || !currentLedger?.tree.length) { stopBandScroll(); return }
          await update($, bandOffset, value => {
            if (generation !== bandScrollVersion) return value
            const span = zone.nodeId ? geometry.spans.get(zone.nodeId) : undefined
            if (zone.nodeId && !span) { stopBandScroll(); return value }
            const target = span ? bandRevealTarget(span, geometry.width, side) : side === 'left' ? 0 : geometry.max
            const limit = Math.max(0, Math.min(geometry.max, target))
            if (side === 'left' ? value <= limit : value >= limit) { stopBandScroll(); return value }
            const offset = side === 'left' ? Math.max(limit, value - 3) : Math.min(limit, value + 3)
            if (offset === limit || offset === 0 || offset === geometry.max) stopBandScroll()
            return offset
          })
        })
      }
      return {}
    }
    if (e.element !== 'plot-overlay') return next(e)
    let event: { type?: string; x?: number; y?: number; fx?: number; fy?: number; button?: string }
    try { event = JSON.parse(String(e.data)) } catch { return {} }
    if (!event || typeof event !== 'object') return {}
    if (event.type === 'leave') {
      if (plotHover !== undefined) { plotHover = undefined; invalidateRender($) }
      return {}
    }
    if ((event.type !== 'move' && event.type !== 'down') || !Number.isFinite(event.x) || !Number.isFinite(event.y)) return {}
    const x = event.fx ?? (event.x! + 0.5), y = event.fy ?? (event.y! + 0.5)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return {}
    const id = nearestPoint(plotLocations, x * 8, y * 16)
    if (event.type === 'move' && id !== plotHover) { plotHover = id; invalidateRender($) }
    if (event.type === 'down' && event.button === 'left' && id && plotPivot) {
      const press = ++panePressVersion
      await plotPivot(id, () => press === panePressVersion)
      if (press !== panePressVersion) return {}
      const target = pivotTarget ?? `ask:${id}`
      for (const ms of [0, ...REANCHOR_SCHEDULE]) {
        if (ms) await $.clock.sleep(ms)
        if (press !== panePressVersion) break
        const block = priorityBlock(target)
        try { await $.ui.scroll({ to: { key: priorityScrollKey(target, block) }, in: PANE, block }) } catch { /* Frame may not be ready yet. */ }
      }
      if (pivotTarget === target) pivotTarget = null
    }
    return {}
  })
  on('ui.press', async ($, e, next) => {
    // Clear before the button runs, so a link can establish a fresh landing.
    if (e.plugin === 'ledger' && e.component === 'Pane') {
      modLog(`press ${e.element}`)
      panePressVersion++
      if (landing) {
        landing = null
        $.ui.invalidate('ui.render')
      }
      const retained = /^item-archive-(?:confirm|cancel):(.+)$/.exec(e.element)?.[1]
      let canceled = false
      for (const id of itemArchiveConfirmations.keys()) if (id !== retained) {
        itemArchiveConfirmations.delete(id)
        canceled = true
      }
      if (canceled) $.ui.invalidate('ui.render')
    }
    const pressVersion = panePressVersion
    let result: Awaited<ReturnType<typeof next>>
    try {
      result = await next(e)
    } catch (error) {
      if (e.plugin !== 'ledger') throw error
      // Never let a press failure reach the host: it counts failing hooks and turns the whole mod
      // off (trailers reappear, the pane dies). The usual case is a press on a Button from a frame
      // that has just been redrawn ("no handler is held under handle"): redraw and carry on.
      modLog(`press ${e.element} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      $.ui.invalidate('ui.render')
      return { element: e.element }
    }
    if (e.plugin === 'ledger' && e.component === 'Pane') {
      const element = e.element
      if (element.startsWith('priority:item:') && pressVersion !== panePressVersion) return result
      // Only content rows reveal topics; footers, jumps and other controls are not targets.
      const itemId = /^(?:ask:|closed:|item-event:|priority:item:|provenance:item:|semantic-(?:untagged-)?member:item:)([^:]+)/.exec(element)?.[1]
      const exchangeN = /^(?:x:|turn:|turn-text:|semantic-(?:untagged-)?member:exchange:)(\d+)(?::|$)/.exec(element)?.[1]
      const node = itemId ? currentLedger?.items?.find(item => item.id === itemId)?.nodes?.[0]
        : exchangeN ? currentLedger?.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === Number(exchangeN))?.nodes?.[0]
        : undefined
      await revealBandNode($, node)
      // Keep a content toggle where it was pressed; fetching or rendering never scrolls.
      const pivot = pressPivotTarget(element, pivotTarget)
      const footer = /^exchange-collapse:(\d+)$/.exec(element)
      let key = pivot ?? (element === 'archived-section-collapse' ? 'archived-section-toggle'
        : element === 'open-section-collapse' ? 'open-items-header'
        : element === 'threads-section-collapse' ? 'threads-header'
        : footer ? `x:${footer[1]}`
        : /^(x:|thread:|thread-older:|solo-run-toggle:|turn:|turn-text:|ask:|closed:|item-event:|item-insert:|item-expand-all:|item-archive-(done|drop|confirm|cancel):|anchor-(above|below):)/.test(element) ||
          ['expand-all', 'collapse-all', 'open-collapse-all', 'archived-section-toggle', 'archived-older'].includes(element) ? element : null)
      // Disappearing controls anchor real headers, not blank Text (whose keys the native renderer drops).
      const archiveId = /^item-archive-(?:done|drop|confirm|cancel):(.+)$/.exec(element)?.[1]
      if (archiveId) key = currentLedger?.open.some(item => item.id === archiveId) ? `ask:${archiveId}` : 'open-items-header'
      if (key === 'archived-older' && closedLimit >= (currentLedger?.closed.length ?? 0)) key = 'archived-section-toggle'
      const olderThread = /^thread-older:(\d+)$/.exec(key ?? '')
      if (olderThread) {
        const first = Number(olderThread[1])
        const thread = currentLedger?.threads.find(thread => thread.exchanges[0]?.n === first)
        if (thread && (threadLimits.get(first) ?? THREAD_PAGE) >= thread.exchanges.length) key = `thread:${first}`
      }
      if (key === 'open-collapse-all' && currentLedger) {
        const visible = filterLedger(currentLedger, (await read($, search)).trim())
        key = visible.open.length > 0 ? 'open-items-header' : visible.closed.length > 0 ? 'archived-section-toggle' : 'threads-header'
      }
      // Anchor again once the host has redrawn: the first scroll meets the stale frame, where the
      // row is still visible, so rows inserted above it (an inspector closing) would push it off.
      const block = () => element.startsWith('priority:item:') && pivot ? priorityBlock(pivot)
        : pivot || /^(ask:|closed:|item-expand-all:)/.test(element) ? 'start' : 'nearest'
      if (key) try {
        const press = panePressVersion
        for (const ms of [0, ...REANCHOR_SCHEDULE]) {
          if (ms) await $.clock.sleep(ms)
          if (press !== panePressVersion) break // a newer press owns the scroll now
          if (element.startsWith('priority:item:')) {
            const alignment = block()
            try { await $.ui.scroll({ to: { key: priorityScrollKey(key, alignment) }, in: PANE, block: alignment }) } catch { /* Frame may not be ready yet. */ }
          } else await $.ui.scroll({ to: { key }, in: PANE, block: block() })
        }
      } catch { /* Pane no longer placed. */ }
      if (pivot && pivotTarget === pivot) pivotTarget = null
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) autoRecoverArmed = true
    if (e.agentId === undefined && staleSession) await adoptSession($)
    // turn.complete is the final visible answer (including interruptions); agentId marks
    // child loops, not this session's exchange. Recap work never holds up the turn.
    if (e.agentId === undefined && await read($, recapAuto)) void runRecap($, 'tick')
    await load($)
    // The transcript can lag the answer: retry briefly while its trailer (v2 line or v3 markers) is not on disk yet.
    if (e.reason === 'answer' && (stripLedgerTrailer(e.answer) !== e.answer || strip(e.answer) !== e.answer)) {
      for (const ms of [100, 200, 400, 800]) {
        // A notification's turn joins an exchange that already has a gist, so not pending is not enough.
        const landed = lastTurnKey()
        if (landed !== undefined && landed !== settledTurn) break
        await $.clock.sleep(ms)
        await load($)
      }
    }
    if (e.agentId === undefined) settledTurn = lastTurnKey()
    const latest = currentLedger?.threads.flatMap(thread => thread.exchanges).at(-1)
    const items = currentLedger?.items ?? []
    questionHint = latest?.finalLast?.endsWith('?') === true &&
      !items.some(item => item.history.some(event => event.n === latest.n && event.on === 'user'))
    const latestK = latest && turnsOf(latest).at(-1)?.k
    const changedTo = (state: SnapshotItem['on']) => items.filter(item => (item.events ?? [])
      .some(event => event.n === latest?.n && event.k === latestK &&
        event.changes.some(change => (change.kind === 'raised' || change.kind === 'state') && change.on === state))).length
    const done = changedTo('done')
    const dropped = changedTo('dropped')
    const working = changedTo('working')
    changeSummary = done || dropped || working ? ` · ${[working ? `◐${working}` : '', done ? `✓${done}` : '', dropped ? `✗${dropped}` : ''].filter(Boolean).join(' ')} this turn` : ''
    await applyLoadedTitle($)
    return result
  })

  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => timeTranscript('assistant', () => {
    let cached = assistantMessages.get(e.requestId)
    if (!cached || cached.text !== e.props.text || cached.version !== itemIdsVersion || cached.surface !== e.surface || cached.summary !== e.props.isSummary) {
      cached = { text: e.props.text, stripped: strip(stripLedgerTrailer(e.props.text)), version: itemIdsVersion, surface: e.surface, summary: e.props.isSummary }
      assistantMessages.set(e.requestId, cached)
    } else if (cached.element) return cached.element
    else if (!cached.walked) {
      const text = cached.stripped
      return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
    }
    const text = cached.stripped
    const forward = () => text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
    if (e.props.isSummary || !currentLedger || !currentItemIds.size) return forward()
    const linkify = (text: string) => (transcriptRenderStats.rewrites++, linkifyItemIds(text, currentItemIds))
    const whole = linkify(text)
    if (!whole.hrefs.size) return forward()
    // next() props are plain data; a link callback must live on our own Markdown.
    const { Box, Markdown, Text } = $.ui.resolve(e)
    const linked = (key: string, { rewritten, hrefs }: ReturnType<typeof linkify>) => <Markdown key={key} text={rewritten} pressableLinks={[...hrefs]} onLinkPress={link => openItemLink($, link.href)} />
    // Our tree draws in the row's place: on the terminal, redraw the frame core's own drawing had
    // (blank row above, `●` opening a reply, two-cell indent) or the reply lands flush at column 0.
    const framed = (body: RenderElement) => e.surface !== 'terminal' ? body : (
      <Box key="ledger-reply-frame" flexDirection="row" marginTop={1}>
        <Box key="ledger-reply-gutter" width={2} flexShrink={0}>{e.props.isFirstOfReply ? [<Text key="ledger-reply-bullet">●</Text>] : []}</Box>
        <Box key="ledger-reply-body" flexGrow={1} flexShrink={1}>{body}</Box>
      </Box>
    )
    return (async () => {
      const tree = await forward()
      if (tree.type === 'engine') return cached.element = framed(linked('ledger-item-links', whole))
      let i = 0
      const walk = (node: RenderElement): RenderElement => {
        if (node.type === 'engine') return node
        if (node.type === 'Markdown' && !('press' in node)) {
          const result = linkify(node.props.text)
          if (result.hrefs.size) return linked(`ledger-item-links-${i++}`, result)
        }
        if (!node.children) return node
        const children = node.children.map(child => typeof child === 'string' ? child : walk(child))
        return children.some((child, index) => child !== node.children![index]) ? { ...node, children } : node
      }
      // Never cache a walked tree: it holds what the plugins beneath drew this time (their pressable
      // elements, images still rendering), which a later draw must fetch again from next(e).
      cached.walked = true
      return walk(tree)
    })()
  }))

  on('ui.render', { component: 'InfoNotice' }, ($, e, next) => {
    const text = stripLedgerTrailer(e.props.text)
    return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
  })

  on('ui.render', { component: 'UserMessage' }, ($, e, next) => timeTranscript('user', () => {
    if (!drawnMessages.has(e.requestId)) {
      drawnMessages.add(e.requestId)
      if (!drawnMessagesTimer) drawnMessagesTimer = $.clock.every(250, () => {
        drawnMessagesTimer?.cancel()
        drawnMessagesTimer = null
        void update($, drawnPrompts, () => [...drawnMessages])
        void learnDrawnReach($)
        $.ui.invalidate('ui.render')
      })
    }
    let cached = userMessages.get(e.requestId)
    if (!cached || cached.text !== e.props.text) {
      cached = { text: e.props.text, stripped: stripLedgerTrailer(e.props.text) }
      userMessages.set(e.requestId, cached)
    }
    const text = cached.stripped
    return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
  }))

  // The band's open/hide label follows the pane, however it was opened or closed.
  on('ui.open', async ($, e, next) => {
    const result = await next(e)
    if (e.id === PANE) {
      modLog('pane open')
      try { await $.ui.scroll({ to: 'end', in: PANE }) } catch { /* Pane no longer placed. */ }
    }
    return result
  })
  on('ui.close', async ($, e, next) => {
    const result = await next(e)
    if (e.id === PANE) {
      modLog('pane close')
      $.ui.invalidate('ui.render')
    }
    return result
  })

  on('ui.scroll', { component: 'AbovePrompt' }, async ($, e, next) => {
    const band = bandWindows.get(e.requestId)
    const pointer = e.pointer
    if (!band || !pointer || e.origin.kind !== 'person' ||
        pointer.row + band.offset < 1 || pointer.row + band.offset >= 1 + band.height ||
        pointer.column < band.left || pointer.column >= band.left + band.width) return next(e)
    await update($, bandOffset, value => Math.max(0, Math.min(band.max, value + e.by * 4)))
    return next({ ...e, offset: band.offset })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const bandStart = performance.now()
    try {
    perfEnabled = await read($, perfBar)
    const l = currentLedger
    if (e.props.hasSurvey || !l) {
      bandWindows.delete(e.requestId)
      stopBandScroll()
      bandGeometry = null
      return next(e)
    }
    const elements = $.ui.resolve(e)
    const { Box, Text } = elements
    const Client = 'Client' in elements ? elements.Client : undefined
    const Button = slimButton($.ui.resolve(e).Button, e.surface === 'terminal')
    // Other mods (image-view's paste thumbnails) draw here too: keep theirs below ours.
    const below = await next(e)
    const threadCount = `${l.threads.length} ${l.threads.length === 1 ? 'thread' : 'threads'}`
    // Shown, not merely open: a pane tabbed behind another still reads "open", which brings it forward.
    const paneUp = (await $.ui.panes()).some(pane => pane.id === PANE && pane.isShown)
    const counts = ([
      ['working', '◐', l.open.filter(item => item.on === 'working').length],
      ['user', '↩', l.open.filter(item => item.on === 'user').length],
    ] as const).filter(([, , count]) => count > 0)
    const row = (
      <Box>
        <Text dimColor>
          ledger{staleSession ? ' (stale)' : ''} · {l.count} exchanges · {threadCount} · {l.open.length} open{counts.length > 0 ? [
            ' · ',
            ...counts.flatMap(([state, glyph, count], index) => [
              ...(index > 0 ? [' '] : []),
              <Text key={`open-count:${state}`} color={STATE_COLORS[state]}>{`${glyph}${count}`}</Text>,
            ]),
          ] : null}
          {backfillProgress ? ` · backfilling ${backfillProgress.done}/${backfillProgress.total}` : ''}{questionHint ? ' · untracked question?' : ''}{changeSummary}{' '}
        </Text>
        {/* ⏱ draws two cells wide in most terminals but is measured as one: the space gives it its second cell. */}
        <Button key="perf-toggle" label={perfEnabled ? '⏱ ●' : '⏱ '}
          onPress={async () => { perfEnabled = await update($, perfBar, value => !value) }} />
        <Button
          key="open"
          label={paneUp ? 'hide' : 'open'}
          onPress={async () => {
            await (paneUp ? $.ui.close({ id: PANE }) : $.ui.open({ id: PANE, title: 'Ledger', focus: true }))
            $.ui.invalidate('ui.render')
          }}
        />
      </Box>
    )
    const context = await read($, bandContext)
    const maxDepth = Math.max(1, ...l.tree.map(node => node.depth))
    // Height is the person's choice; the level window slides so it always fills that many rows.
    const maxHeight = maxDepth
    const height = Math.max(1, Math.min(maxHeight, await read($, bandHeight)))
    const topLevel = Math.max(0, Math.min(maxDepth - height, await read($, bandLevel)))
    const ordered: TreeNode[] = []
    const visit = (parent: string | null) => {
      for (const node of l.tree.filter(node => node.parent === parent)) {
        ordered.push(node)
        visit(node.id)
      }
    }
    visit(null)
    const branches = ordered.filter(node => node.depth === topLevel + 1)
    // ctx:chain leads the chain's own row, leaving the column to the arrows ("◀▶ ▲▼ −+" wrapped by height).
    const chainRow = context === 'chain'
    const controlWidth = chainRow ? (height === 1 ? 8 : height === 2 ? 5 : 2) : (height === 1 ? 9 : 3) + `ctx:${context}`.length
    const chainWidth = Math.max(0, (e.props.bodyColumns > 0 ? e.props.bodyColumns : 80) - `ctx:${context}`.length - 1)
    const bandWidth = Math.max(0, (e.props.bodyColumns > 0 ? e.props.bodyColumns : 80) - controlWidth - 3)
    // One entry per display column; '' is the second cell of a wide grapheme.
    const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    const cellsFor = (label: string) => [...graphemes.segment(label)].flatMap(({ segment }) => {
      if (/^[\p{Mark}\p{Control}\p{Format}]+$/u.test(segment)) return []
      const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f251}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\ufe0f/u.test(segment)
      return wide ? [segment, ''] : [segment]
    })
    const sliceCells = (cells: string[], start: number, end: number) => {
      const sliced = cells.slice(start, end)
      // A half-visible wide glyph becomes a blank cell, never spills past the window.
      if (sliced.length && cells[start] === '') sliced[0] = ' '
      if (sliced.length && cells[end] === '') sliced[sliced.length - 1] = ' '
      return sliced
    }
    type Chip = { node: TreeNode; cells: string[]; width: number; start: number; children: Chip[] }
    const layout = (node: TreeNode): Chip => {
      const descendants = new Set(l.tree.filter(candidate => candidate.id === node.id || isDescendant(l.tree, candidate, node.id))
        .map(candidate => candidate.id))
      const members = new Set([
        ...(l.items ?? []).flatMap(item => item.nodes?.some(id => descendants.has(id)) ? [`item:${item.id}`] : []),
        ...l.threads.flatMap(thread => thread.exchanges.flatMap(exchange =>
          exchange.nodes?.some(id => descendants.has(id)) ? [`exchange:${exchange.n}`] : [])),
      ])
      const full = cellsFor(`${node.depth > 1 ? '›' : ''}${node.label.replace(/\s+/g, ' ')} ${members.size}`)
      const children = node.depth < topLevel + height ? ordered.filter(child => child.parent === node.id).map(layout) : []
      // The cap bounds the width a label claims; a span widened by its children shows more of it.
      const width = Math.max(Math.min(full.length, 18), children.reduce((sum, child) => sum + child.width, 0) + Math.max(0, children.length - 1))
      const cells = full.length > width ? [...sliceCells(full, 0, width - 1), '…'] : full
      cells.push(...Array<string>(width - cells.length).fill(' '))
      return { node, cells, width, start: 0, children }
    }
    const roots = branches.map(layout)
    const chipRows = Array.from({ length: height }, (_, index) => ({ level: topLevel + index + 1, chips: [] as Chip[] }))
    const position = (chips: Chip[], start: number) => {
      for (const chip of chips) {
        chip.start = start
        chipRows[chip.node.depth - topLevel - 1]!.chips.push(chip)
        position(chip.children, start)
        start += chip.width + 1
      }
    }
    position(roots, 0)
    const totalWidth = roots.reduce((sum, chip) => sum + chip.width, 0) + Math.max(0, roots.length - 1)
    const maxOffset = Math.max(0, totalWidth - bandWidth)
    const storedOffset = await read($, bandOffset)
    const offset = Math.max(0, Math.min(maxOffset, storedOffset))
    // Clamp for drawing only: a render may not write state (the host throws), and a wider band
    // must not lose the stored offset it will want again when narrowed.
    const geometryLine = `band cols=${e.props.bodyColumns} width=${bandWidth} total=${totalWidth} height=${height} branches=${branches.length} offset=${offset}`
    if (geometryLine !== lastBandGeometryLine) { lastBandGeometryLine = geometryLine; modLog(geometryLine) }
    bandWindows.set(e.requestId, { left: controlWidth + 1, width: bandWidth,
      height: branches.length ? height : 0, offset: e.props.scroll.offset, max: maxOffset })
    const zones = new Map<string, { side: 'left' | 'right'; nodeId?: string }>([
      ['band-edge-left', { side: 'left' }], ['band-edge-right', { side: 'right' }],
    ])
    for (const { chips } of chipRows) for (const chip of chips) {
      if (chip.start + chip.width <= offset || chip.start >= offset + bandWidth) continue
      const side = chip.start < offset ? 'left' : chip.start + chip.width > offset + bandWidth ? 'right' : null
      if (side) zones.set(`band-edge-${side}:${chip.node.id}`, { side, nodeId: chip.node.id })
    }
    bandGeometry = branches.length ? { requestId: e.requestId, width: bandWidth, max: maxOffset, zones,
      spans: new Map(chipRows.flatMap(row => row.chips.map(chip => [chip.node.id, { start: chip.start, width: chip.width }] as const))) } : null
    if (!bandGeometry || (bandScrollSide === 'left' && offset === 0) || (bandScrollSide === 'right' && offset === maxOffset)) stopBandScroll()
    const page = 8
    const scrollControls = <Box flexDirection="row" height={1}>
      <Button key="band-scroll-left" plain label="◀" onPress={() => update($, bandOffset, () => Math.max(0, offset - page))} />
      <Button key="band-scroll-right" plain label="▶" onPress={() => update($, bandOffset, () => Math.min(maxOffset, offset + page))} />
    </Box>
    const changeLevel = async (level: number) => {
      if (level === topLevel) return
      stopBandScroll()
      await update($, bandLevel, () => level)
      await update($, bandOffset, () => 0)
    }
    const levelControls = <Box flexDirection="row" height={1}>
      <Button key="band-level-up" plain label="▲" onPress={() => changeLevel(Math.max(0, topLevel - 1))} />
      <Button key="band-level-down" plain label="▼" onPress={() => changeLevel(Math.min(maxDepth - height, topLevel + 1))} />
    </Box>
    const heightControls = <Box flexDirection="row" height={1}>
      <Button key="band-height-less" plain label="−" onPress={() => update($, bandHeight, () => Math.max(1, height - 1))} />
      <Button key="band-height-more" plain label="+" onPress={async () => {
        const grown = Math.min(maxHeight, height + 1)
        await update($, bandHeight, () => grown)
        await update($, bandLevel, () => Math.min(topLevel, maxDepth - grown))
      }} />
    </Box>
    const contextControl = <Button key="band-context-toggle" plain label={`ctx:${context}`}
      onPress={() => update($, bandContext, value => value === 'chain' ? 'full' : value === 'full' ? 'off' : 'chain')} />
    const controlLines = height === 1 ? [[scrollControls, levelControls, heightControls]]
      : height === 2 ? [[scrollControls, levelControls], [heightControls]]
      : [[scrollControls], [levelControls], [heightControls]]
    if (!chainRow) controlLines.at(-1)!.push(contextControl)
    return (
      <Box flexDirection="column">
        {row}
        {branches.length > 0 && <Box key="band-area" flexDirection="row" alignItems="flex-start" columnGap={1}>
          <Box key="band-controls" flexDirection="column" width={controlWidth} flexShrink={0}>
            {controlLines.map((groups, index) => <Box key={`band-controls-line:${index}`}
              flexDirection="row" alignItems="flex-start" height={1}>
              {groups.flatMap((group, groupIndex) => [
                ...(groupIndex > 0 ? [<Text key={`gap:${groupIndex}`}> </Text>] : []), group,
              ])}
            </Box>)}
          </Box>
          <Box key="band-chip-window" flexDirection="row" columnGap={0}>
          {Client ? <Client key="band-edge-left" module="./band-edge.tsx" props={{ side: 'left', active: offset > 0 }} width={1} height={height} /> : <Text> </Text>}
          <Box key="band-chips" flexDirection="column" width={bandWidth} flexShrink={0}>
          {chipRows.map(({ level, chips }, rowIndex) => {
            let cursor = offset
            return <Box key={rowIndex === 0 ? 'minimap' : `minimap-level:${level}`}
              flexDirection="row" flexWrap="nowrap" alignItems="flex-start" height={1}>
              {chips.filter(chip => chip.start + chip.width > offset && chip.start < offset + bandWidth)
                .flatMap(({ node, cells, start, width }) => {
                  const left = Math.max(start, offset)
                  const right = Math.min(start + width, offset + bandWidth)
                  const gap = left - cursor
                  cursor = right
                  const text = sliceCells(cells, left - start, right - start).join('')
                  const side = bandScrollSide && bandScrollElement === `band-edge-${bandScrollSide}:${node.id}`
                    ? bandScrollSide : start < offset ? 'left' : start + width > offset + bandWidth ? 'right' : null
                  return [
                    ...(gap > 0 ? [<Text key={`minimap-gap:${node.id}`}>{' '.repeat(gap)}</Text>] : []),
                    side && Client ? <Box key={`minimap-segment:${node.id}`} width={right - left} flexShrink={0}>
                      <Client key={`band-edge-${side}:${node.id}`} module="./band-edge.tsx"
                        props={{ side, active: true, text, fg: node.color.fg, bg: node.color.bg, width: right - left }}
                        width={right - left} height={1} />
                    </Box> : <Box key={`minimap-segment:${node.id}`} width={right - left} flexShrink={0}
                      backgroundColor={node.color.bg} hover={context === 'off' ? undefined : { scope: nodeScope(node.id), backgroundColor: node.color.bg }}>
                      <Text key={`minimap-node:${node.id}`} color={node.color.fg}
                        hover={context === 'off' ? undefined : { scope: nodeScope(node.id), inverse: true }}>{text}</Text>
                    </Box>,
                  ]
                })}
            </Box>
          })}
          </Box>
          {Client ? <Client key="band-edge-right" module="./band-edge.tsx" props={{ side: 'right', active: offset < maxOffset }} width={1} height={height} /> : <Text> </Text>}
          </Box>
        </Box>}
        {branches.length > 0 && chainRow && <Box key="band-chain-row" flexDirection="row" height={1} columnGap={1}>
          {contextControl}
          <Box key="band-chain-line" position="relative" height={1} width={chainWidth}>
          <Text dimColor>hover a row for its topic path</Text>
          {[...l.tree].sort((a, b) => a.depth - b.depth).map(node => {
            const chain = [node]
            const seen = new Set([node.id])
            let parent = l.tree.find(candidate => candidate.id === node.parent)
            while (parent && !seen.has(parent.id)) {
              chain.unshift(parent)
              seen.add(parent.id)
              parent = l.tree.find(candidate => candidate.id === parent!.parent)
            }
            let remaining = chainWidth
            const clipped = (label: string) => {
              const cells = cellsFor(label.replace(/\s+/g, ' '))
              const width = Math.min(remaining, cells.length)
              remaining -= width
              return sliceCells(cells, 0, width).join('')
            }
            const segments = chain.flatMap((segment, index) => [
              ...(index > 0 ? [<Text key={`chain-separator:${segment.id}`} dimColor>{clipped(' › ')}</Text>] : []),
              <Text key={`chain-segment:${segment.id}`} weight="bold" color={segment.color.text ?? segment.color.fg}
                inverse={segment.id === node.id}>{clipped(segment.label)}</Text>,
            ])
            return <Box key={`band-chain:${node.id}`} position="absolute" top={0} left={0}
              width={chainWidth} height={1} overflow="hidden" display="none" flexDirection="row"
              hover={{ scope: nodeScope(node.id), display: 'flex' }}>
              {segments}<Text>{' '.repeat(remaining)}</Text>
            </Box>
          })}
          </Box>
        </Box>}
        {perfEnabled && <Box key="perf-bar" height={1} overflow="hidden">
          <Text wrap="truncate-end">{formatPerf(perf, e.props.bodyColumns > 0 ? e.props.bodyColumns : 80)
            .map((part, index) => <Text key={`perf:${index}`} color={part.color}>{part.text}</Text>)}</Text>
        </Box>}
        {below}
      </Box>
    )
    } catch (error) {
      // A throw would make the host skip the band silently: report it there and in mod.log.
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim()
      const frame = error instanceof Error ? error.stack?.split('\n').find(line => line.trim().startsWith('at '))?.trim() : undefined
      modLog(`band render error (cols=${e.props.bodyColumns}): ${reason}${frame ? ` ${frame}` : ''}`)
      await flushModLog($)
      const { Text } = $.ui.resolve(e)
      return <Text dimColor wrap="truncate-end">{`ledger band: render error — ${reason} (see mod.log)`}</Text>
    } finally {
      perf.add('band', performance.now() - bandStart)
      perfSummary()
      // ui.render can write files even with the pane closed; keep summaries durable there too.
      if (perfEnabled) await flushModLog($)
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await flushModLog($)
    const renderStart = performance.now()
    let syncRenderedAges = stopAgeTimer
    try {
      let tree = await drawPane()
      syncRenderedAges()
      const chars = logTreeChars(tree)
      if (chars.total > 98_000) {
        const { Box, Text } = $.ui.resolve(e)
        tree = <Box flexDirection="column"><Text dimColor>pane near its text limit — collapse some sections</Text>{tree}</Box>
        logTreeChars(tree, 'budget guard: near text limit notice')
      }
      return tree
    } catch (error) {
      // Never leave the pane blank: report the failure in the pane and mod.log.
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim()
      const frame = error instanceof Error ? error.stack?.split('\n').find(line => line.trim().startsWith('at '))?.trim() : undefined
      modLog(`render error: ${reason}${frame ? ` ${frame}` : ''}`)
      if (await recoverOnce($)) {
        try {
          syncRenderedAges = stopAgeTimer
          const recovered = await drawPane()
          syncRenderedAges()
          await flushModLog($)
          return recovered
        } catch (again) {
          const reason = (again instanceof Error ? again.message : String(again)).replace(/\s+/g, ' ').trim()
          modLog(`render error after auto reload: ${reason}`)
          await flushModLog($)
          return renderNotice($, e, reason)
        }
      }
      await flushModLog($)
      return renderNotice($, e, reason)
    }
    finally {
      perf.add('pane', performance.now() - renderStart)
      perfSummary()
    }
    // The pane's whole drawing; kept at the handler's indentation to keep this diff small.
    async function drawPane() {
    const prepStart = performance.now()
    const elements = $.ui.resolve(e)
    const { Box, Markdown, Text } = elements
    const terminal = e.surface === 'terminal'
    const Button = slimButton(elements.Button, terminal)
    const Image = terminal && 'Image' in elements ? elements.Image : undefined
    const Svg = !terminal && 'Svg' in elements ? elements.Svg : undefined
    const diagramFormat = terminal ? 'png' : 'svg'
    const Input = 'Input' in elements ? elements.Input : undefined
    const Client = 'Client' in elements ? elements.Client : undefined
    const l = currentLedger
    if (unavailableReason !== null) return <Text dimColor wrap="truncate-end">{`agent-ledger unavailable: ${unavailableReason.replace(/\s+/g, ' ').trim()} (make install)`}</Text>
    if (!l) return <Text dimColor>No ledger yet for this session.</Text>
    const flipped = await read($, toggled)
    const threadOpenValue = (await read($, threadStates)) ?? {}
    const query = (await read($, search)).trim()
    const paneView = await read($, view)
    const topicsExpanded = await read($, minimapOpen)
    const threadsExpanded = await read($, threadsOpen)
    const gistRuns = await read($, soloRunGists)
    const openExpanded = await read($, openItemsOpen)
    if (paneView !== 'priority') { plotHover = undefined; plotLocations = []; plotPivot = undefined }
    const memberKind = await read($, semanticMembers)
    const stateFilter = await read($, itemStateFilter)
    const collapsed = await read($, collapsedNodes)
    const treeOnly = await read($, semanticTreeOnly)
    const provenanceState = await read($, provenanceStates)
    const exchangeNs = await read($, openExchanges)
    for (const n of exchangeNs) revealThreadExchange(n, l)
    const visibleThreadExchanges = (thread: Thread) => query ? thread.exchanges
      : thread.exchanges.slice(-(threadLimits.get(thread.exchanges[0]!.n) ?? THREAD_PAGE))
    const turnKeys = await read($, openTurns)
    const inspectedIds = await read($, inspected)
    // A search shows only matching rows, with every section holding a match opened.
    const searched = query ? filterLedger(l, query) : l
    const soloNs = new Set(l.threads.flatMap(thread => thread.exchanges.length === 1 ? [thread.exchanges[0]!.n] : []))
    const isSoloThread = (thread: Thread) => soloNs.has(thread.exchanges[0]!.n)
    const soloRuns = new Map<number, { first: number; count: number; exchanges: Exchange[] }>()
    let run: { first: number; count: number; exchanges: Exchange[] } | undefined
    for (const thread of searched.threads) {
      if (!isSoloThread(thread)) { run = undefined; continue }
      const n = thread.exchanges[0]!.n
      run ??= { first: n, count: 0, exchanges: [] }
      run.count++
      run.exchanges.push(thread.exchanges[0]!)
      soloRuns.set(n, run)
    }
    const allExchanges = l.threads.flatMap(thread => thread.exchanges)
    let reach = await read($, jumpReach)
    // Drawing is pure; the prompt-row timer persists this evidence outside ui.render.
    for (const exchange of allExchanges) if (exchange.promptId != null && drawnRowId(exchange.promptId) !== undefined) {
      reach = {
        reachableFrom: Math.min(reach.reachableFrom ?? exchange.n, exchange.n),
        historyThrough: reach.historyThrough !== null && exchange.n <= reach.historyThrough ? exchange.n - 1 : reach.historyThrough,
      }
    }
    const itemMatchesFilter = (item: SnapshotItem) => stateFilter === 'all' ||
      (stateFilter === 'open' ? item.on === 'agent' || item.on === 'working' || item.on === 'user'
        : item.on === 'done' || item.on === 'dropped')
    const exchangeItems = (exchange: Exchange) => {
      const touched = new Set<string>()
      for (const turn of turnsOf(exchange)) for (const item of turn.items ?? []) touched.add(item.id)
      for (const item of l.items ?? []) if (item.turns?.some(key => {
        const [n, k] = key.split(':')
        return Number(n) === exchange.n && turnsOf(exchange).some(turn => turn.k === Number(k))
      })) touched.add(item.id)
      return (l.items ?? []).filter(item => touched.has(item.id))
    }
    const exchangeMatchesFilter = (exchange: Exchange) => {
      if (stateFilter === 'all') return true
      const touched = exchangeItems(exchange)
      return stateFilter === 'open' ? touched.some(item => item.on === 'agent' || item.on === 'working' || item.on === 'user')
        : touched.length > 0 && touched.every(item => item.on === 'done' || item.on === 'dropped')
    }
    const closedOpen = !!query || searched.closed.some(ask => inspectedIds.includes(ask.id)) || flipped.includes(0)
    const baseThreadOpen = (thread: Thread) => isOpen(l, thread, threadOpenValue)
    const threadOpen = (thread: Thread) => thread.exchanges.some(exchange => exchangeNs.includes(exchange.n)) ||
      (!isSoloThread(thread) && (!!query || baseThreadOpen(thread)))
    const expandedThreads = threadsExpanded && !query ? searched.threads.filter(threadOpen) : []
    const threadSpans = new Map<number, TimeSpan>()
    const threadGaps = new Map<number, string>()
    let previousEnd: number | undefined
    const measureGap = (n: number, start?: number, end?: number) => {
      if (start !== undefined && previousEnd !== undefined && start - previousEnd >= GAP_MS) {
        threadGaps.set(n, `┄ ${compactDuration(start - previousEnd)} later`)
      }
      previousEnd = end
    }
    for (const thread of threadsExpanded && paneView === 'chrono' ? searched.threads : []) {
      const first = thread.exchanges[0]!.n
      const run = soloRuns.get(first)
      if (!run || (run.first === first && run.count > 1)) {
        const span = spanning(run?.exchanges ?? thread.exchanges)
        if (span) threadSpans.set(first, span)
      }
      if (!run && !threadOpen(thread)) {
        measureGap(first, exchangeSpan(thread.exchanges[0]!)?.start, exchangeSpan(thread.exchanges.at(-1)!)?.end)
        continue
      }
      // An expanded header is not an exchange row; never put a gap under it before its first exchange.
      if (!run) previousEnd = undefined
      for (const exchange of visibleThreadExchanges(thread)) {
        const span = exchangeSpan(exchange)
        measureGap(exchange.n, span?.start, span?.end)
      }
    }
    const itemEventCount = (id: string) => l.items?.find(item => item.id === id)?.events?.length ?? 0
    const archivedMode = await read($, archivedSort)
    // State sort groups the list by what each row is waiting on; ties fall back to most recent first.
    const stateRank = (state: string) => { const rank = ['working', 'user', 'agent', 'done', 'dropped'].indexOf(state); return rank < 0 ? 99 : rank }
    const archivedOrder = (a: ClosedAsk, b: ClosedAsk) => archivedMode === 'alpha'
      ? a.id.toLowerCase().localeCompare(b.id.toLowerCase())
      : archivedMode === 'count' ? itemEventCount(b.id) - itemEventCount(a.id) || b.closedN - a.closedN || b.n - a.n
      : archivedMode === 'state' ? stateRank(a.status) - stateRank(b.status) || b.closedN - a.closedN || b.n - a.n
      : a.closedN - b.closedN || a.n - b.n
    const archivedPageLimit = (index: number, length: number) => Math.ceil((archivedMode === 'recent' ? length - index : index + 1) / ARCHIVED_PAGE) * ARCHIVED_PAGE
    const sortedClosed = [...searched.closed].sort(archivedOrder)
    // Keep inspected archives in view even when new closures push them off a page.
    if (!query) for (const [index, item] of sortedClosed.entries()) {
      if (inspectedIds.includes(item.id)) closedLimit = Math.max(closedLimit, archivedPageLimit(index, sortedClosed.length))
    }
    const visibleClosed = query ? sortedClosed : archivedMode === 'recent' ? sortedClosed.slice(-closedLimit) : sortedClosed.slice(0, closedLimit)
    // Paging reveals where the list continues: above in recent order, below in count and a–z.
    const archivedMore = closedOpen && !query && visibleClosed.length < sortedClosed.length && <Button key="archived-older" plain
      label={`≡ ${Math.min(ARCHIVED_PAGE, sortedClosed.length - visibleClosed.length)} ${archivedMode === 'recent' ? 'older' : 'more'} (${sortedClosed.length - visibleClosed.length} more)`}
      onPress={() => { closedLimit += ARCHIVED_PAGE; $.ui.invalidate('ui.render') }} />
    const lastTouched = (id: string) => l.items?.find(item => item.id === id)?.changedN ?? 0
    const sortMode = await read($, openSort)
    // Equal event counts put the most recently touched item first.
    const sortedOpen = sortMode === 'alpha'
      ? [...searched.open]
        .sort((a, b) => a.id.toLowerCase().localeCompare(b.id.toLowerCase()))
      : sortMode === 'recent'
      ? [...searched.open].sort((a, b) => lastTouched(a.id) - lastTouched(b.id) || a.id.localeCompare(b.id))
      : sortMode === 'state'
      ? [...searched.open].sort((a, b) => stateRank(a.on) - stateRank(b.on) || lastTouched(b.id) - lastTouched(a.id) || a.id.localeCompare(b.id))
      : [...searched.open].sort((a, b) => itemEventCount(b.id) - itemEventCount(a.id) ||
        lastTouched(b.id) - lastTouched(a.id) || a.id.localeCompare(b.id))
    const knownStatuses = Object.keys(CLOSED_STATUS_GLYPHS) as ClosedAsk['status'][]
    const statuses = [...new Set(l.closed.map(ask => ask.status))]
    const legendStatuses = [
      ...knownStatuses.filter(status => statuses.includes(status)),
      ...statuses.filter(status => !Object.hasOwn(CLOSED_STATUS_GLYPHS, status)),
    ]
    // Counted per state so the header answers "how many wait on me" at a glance.
    const openLegend = ([['agent', 'agent'], ['working', 'working'], ['user', 'on you']] as const)
      .flatMap(([state, label]) => {
        const count = searched.open.filter(ask => ask.on === state).length
        return count > 0 ? [{ state, segment: `${STATE_GLYPHS[state]} ${count} ${label}` }] : []
      })
    const width = e.props.bodyColumns > 0 ? e.props.bodyColumns : 40
    // Outer exchange/item border (2), nested reply border (2), reply padding (2).
    const innerWidth = Math.max(1, width - 2)
    const contentWidth = Math.max(1, innerWidth - 4)
    // An open exchange's turn rows and panels sit one column in from its header.
    const childWidth = Math.max(1, innerWidth - 1)
    const rowLabel = (text: string, columns = width) => terminal ? clip(text, columns) : text
    const staleBanner = staleSession && <Text key="stale-session" color="#f9e2af" weight="bold" wrap="truncate-end">
      {rowLabel(`⚠ stale: session ${staleSession} · the new session shows after its first reply`)}
    </Text>
    const turnParts = (n: number, turn: Turn): TurnPart[] => [...(turn.k === 1 ? ['prompt' as const] : []),
      ...(turn.inputs ?? []).flatMap((input, i) => input.kind === 'you' ? [`input:${i}` as const] : []),
      ...(turn.hasTrailer === true || l.threads.some(thread => thread.exchanges.some(exchange => exchange.n === n && exchange.pending)) ? ['reply' as const] : [])]
    const exchangeAt = (n: number) => l.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === n)
    const turnAt = (n: number, k: number) => exchangeAt(n)?.turns?.find(turn => turn.k === k)
    // The turn's own gist, else the exchange's: a hand-back turn may carry none.
    const gistAt = (n: number, k: number) => turnAt(n, k)?.gist || exchangeAt(n)?.gist || undefined
    const itemTurnHeader = (n: number, k: number, data: ExchangeJson) => {
      const turn = turnAt(n, k)
      if (!turn || turn.trigger === 'you') return null
      const summary = (data.inputs.find(input => input.kind === 'notification')?.text ??
        turn.inputs?.find(input => input.kind === 'notification')?.text)?.split(/\r?\n/)[0]
      return { label: `turn ${k} · ${turn.trigger}`, summary }
    }
    const previewHasAges = inspectedIds.some(id => [...(itemPreviews.get(id)?.values() ?? [])].some(preview => {
      const turn = turnAt(preview.n, preview.k)
      return turn?.startTs || turn?.finalTs || turn?.inputs?.some(input => input.kind === 'you' && input.ts) ||
        preview.data?.replyBlocks?.some(block => block.at) || preview.data?.inputs.some(input => input.at)
    }))
    const now = threadSpans.size || previewHasAges || openPreviewTimestamps(exchangeNs, turnKeys).length ? await $.clock.now() : 0
    const threadLabelsAt = (at: number) => [...threadSpans].map(([n, span]) => [n, ageRange(span.start, span.end, at)] as const)
    const threadLabels = new Map(threadLabelsAt(now))
    const shownAges = new Set<string>()
    let itemAges = false
    const showAge = (timestamp: string, item = true) => {
      shownAges.add(timestamp)
      itemAges ||= item
      return formatAgo(timestamp, now)
    }
    // Exchange rows lead with a compact age (#7 3h ago · gist), so when a row happened reads without opening it.
    const rowAges = new Set<number>()
    const rowAge = (exchange: Exchange) => {
      const start = now ? exchangeSpan(exchange)?.start : undefined
      if (start === undefined) return ''
      rowAges.add(start)
      const age = compactAgo(start, now)
      return age === 'now' ? 'now' : `${age} ago`
    }
    syncRenderedAges = () => {
      const labelsAt = (at: number) => [...threadLabelsAt(at).map(([, age]) => age),
        ...[...shownAges].map(timestamp => formatAgo(timestamp, at)),
        ...[...rowAges].map(start => compactAgo(start, at))].join('|')
      const signature = labelsAt(now)
      syncAgeTimer($, signature ? labelsAt : undefined, signature, itemAges || threadLabels.size > 0 || rowAges.size > 0)
    }
    const turnItems = (n: number, k: number) => {
      const occurrence = new Map<string, number>()
      return (turnAt(n, k)?.items ?? []).map(item => {
        const count = occurrence.get(item.id) ?? 0
        occurrence.set(item.id, count + 1)
        const base = `turn-item:${n}:${k}:${item.id}`
        const key = count === 0 ? base : `${base}:event:${count}`
        const glyph = item.kind === 'raised' ? '+' : item.kind === 'state' && item.on ? STATE_GLYPHS[item.on] : '✎'
        return { id: item.id, key, glyph,
          on: item.kind === 'state' && (item.on === 'agent' || item.on === 'working' || item.on === 'user') ? item.on : undefined }
      })
    }
    const turnAnchors = (n: number, k: number): AnchoredEvent[] => {
      const data = turnData.get(`${n}:${k}`)
      const spans = data?.anchors ?? []
      const events = (l.items ?? []).flatMap(item => (item.events ?? []).flatMap(event =>
        event.n === n && event.k === k ? [{ item, event }] : []))
      const realIds = new Set(events.filter(({ event }) => event.line !== undefined).map(({ item }) => item.id))
      const real = events.flatMap(({ item, event }) => {
        if (event.line === undefined) return []
        const span = spans.find(anchor => anchor.line === event.line)
        const state = [...event.changes].reverse().find(change => change.on)?.on ?? item.on
        return [{ id: item.id, on: state, line: event.line, lineId: event.lineId, ...correctedBy(event),
          ...(span ? { start: span.start, end: span.end } : {}) }]
      })
      const guessed = events.flatMap(({ item, event }) => {
        if (event.line !== undefined || realIds.has(item.id)) return []
        const guess = data?.guesses?.find(candidate => candidate.id === item.id)
        if (!guess) return []
        const state = [...event.changes].reverse().find(change => change.on)?.on ?? item.on
        return [{ id: item.id, on: state, line: guess.line, start: guess.start, end: guess.end, guessed: true }]
      })
      return [...real, ...guessed]
    }
    const revealItem = async (id: string, origin: string, n: number, k: number) => {
      const version = panePressVersion
      const archived = [...l.closed].sort(archivedOrder)
      const index = archived.findIndex(item => item.id === id)
      if (index >= 0) {
        closedLimit = Math.max(closedLimit, archivedPageLimit(index, archived.length))
        await update($, toggled, list => [...new Set([...list, 0])])
      }
      if (query) await searchItems($, '')
      await showOpenSection($, id)
      if (!(await read($, inspected)).includes(id)) await inspectItem($, id)
      if (version !== panePressVersion) return
      const target = index >= 0 ? `closed:${id}` : `ask:${id}`
      landing = { target, origin, n, k }
      $.ui.invalidate('ui.render')
      try { await $.ui.scroll({ to: { key: target }, in: PANE, block: 'center' }) } catch { /* Pane no longer placed. */ }
    }
    const recap = recapState
    if (!recap.loaded) void refreshRecap($, recap)
    const recapExpanded = await read($, recapOpen)
    const autoRecap = await read($, recapAuto)
    const recapStatus = recap.status
    const recapSection = <Box key="recap-section" flexDirection="column">
      <Text> </Text>
      <Box key="recap-header" flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text weight="bold">── Recap</Text>
        <Text color={recap.running ? '#f9e2af' : recap.failed ? '#f38ba8' : recapStatus ? '#a6e3a1' : undefined} dimColor={!recap.running && !recap.failed && !recapStatus}>{recap.running ? '◐' : '●'}</Text>
        {recapStatus && <Text dimColor>{`${recapStatus.covered}/${recapStatus.total} · ${recapStatus.recaps} recaps · ${recapStatus.last_recap_at ? formatAgo(recapStatus.last_recap_at, Date.now()) : 'never'} · ${recapModel(recapStatus)}`}</Text>}
        <Button key="recap-run" label="run" onPress={() => { void runRecap($, 'run') }} />
        <Button key="recap-ask" label="ask" onPress={() => { recap.asking = true; recap.answer = undefined; $.ui.invalidate('ui.render') }} />
        <Button key="recap-open" label="open" onPress={() => openHistoryFallback($, 0, '', true)} />
        <Button key="recap-auto" label={`auto: ${autoRecap ? 'on' : 'off'}`} onPress={() => update($, recapAuto, value => !value)} />
        <Button key="recap-toggle" plain label={recapExpanded ? '▼' : '▶'} onPress={() => update($, recapOpen, value => !value)} />
      </Box>
      {recapExpanded && <Box key="recap-body" flexDirection="column">
        {recap.message && <Text dimColor={!recap.failed} color={recap.failed ? '#f38ba8' : undefined}>{recap.message}</Text>}
        {recap.asking && Input && <Input key="recap-question" placeholder="Ask about this session…" onSubmit={(question: string) => {
          if (question.trim()) void runRecap($, 'ask', question.trim())
        }} />}
        {recap.answer !== undefined ? <Box flexDirection="column"><Text>{recap.answer}</Text>
          <Button key="recap-back" label="back" onPress={() => { recap.answer = undefined; $.ui.invalidate('ui.render') }} />
        </Box> : <Box flexDirection="column">
          {recap.narrative || recapStatus?.headline ? <Text>{recap.narrative || `Now: ${recapStatus!.headline}`}</Text>
            : !recap.message && <Text dimColor>{recap.loaded && !recap.refreshing ? 'No recap yet — use [run].' : 'Loading recap…'}</Text>}
          {/* Surfaced items only exist once a recap has chosen them; each group gets its own label. */}
          {recapStatus?.ledger && recapStatus.recaps > 0 && <Box key="recap-surfaced" flexDirection="column">
            <Text dimColor>{recapStatus.ledger.fallback ? 'Surfaced (most recent; the recap did not choose):' : 'Surfaced by the recap:'}</Text>
            {([['waiting', 'Waiting on you'], ['open', 'Open'], ['closed', 'Recently closed']] as const).map(([group, label]) => {
              const items = recapStatus.ledger![group] ?? []
              const more = recapStatus.ledger![`more_${group}`] ?? 0
              if (items.length === 0 && more === 0) return null
              return <Box key={`recap-group:${group}`} flexDirection="row" flexWrap="wrap" columnGap={1}>
                <Text dimColor>{`  ${label}:`}</Text>
                {items.map(item => <Button key={`recap-chip:${item.id}`} plain label={`${group === 'waiting' ? '⚑ ' : ''}${item.id}`}
                  hover={{ scope: `item:${item.id}`, underline: true }} onPress={async () => {
                    const row = l.items?.find(row => row.id === item.id)
                    if (!row) return
                    if (paneView !== 'chrono') await update($, view, () => 'chrono')
                    await revealItem(item.id, `recap-chip:${item.id}`, row.n, 1)
                  }} />)}
                {more > 0 && <Text key={`recap-more:${group}`} dimColor>{`+${more} more`}</Text>}
              </Box>
            })}
          </Box>}
        </Box>}
      </Box>}
    </Box>
    // A conservative terminal estimate. Diagrams/tables and missing text are unknown.
    const wrapped = (text: string, columns: number) => text.split(/\r?\n/).reduce((rows, line) => rows + Math.max(1, Math.ceil([...line].length / columns)), 0)
    const panelRows = (text: string | null | undefined, prompt: boolean) => text == null || /[^\x20-\x7e\r\n]/.test(text) ? Infinity
      : !prompt && /```|^\s*\|/m.test(text) ? Infinity : wrapped(text, prompt ? Math.max(1, innerWidth - 2) : contentWidth) + (prompt ? 0 : 2)
    const exchangeText = (exchange: Exchange) => {
      const reason = exchange as Exchange & { pendingReason?: 'interrupted' | 'no-trailer'; interruptedBy?: number }
      const pendingLabel = reason.pendingReason === 'interrupted' && reason.interruptedBy != null
        ? ` (interrupted → #${reason.interruptedBy})` : reason.pendingReason === 'no-trailer' ? ' (no trailer)' : ''
      return exchange.pending ? `${exchange.promptText ?? ''}${pendingLabel}` : exchange.gist
    }
    const pendingAtTop = l.threads.some(thread => thread.exchanges.some(exchange => exchange.pending)) && !backfillRunning
    let estimatedRows = (staleSession ? 1 : 0) + (l.title ? 1 : 0) + 1 + (Input ? 1 : 0) + (query ? 1 : 0) + 1 +
      (pendingAtTop ? 1 : 0) + 1 + 1 + l.compactions.filter(compact => compact.n === 0).length + l.titles.filter(title => title.n === 0).length
    estimatedRows += l.tree.length > 0 ? 1 + (topicsExpanded ? l.tree.filter(node => node.parent === null).length : 0) : 0
    const rowHeaders: { key: string; row: number }[] = []
    for (const thread of threadsExpanded ? searched.threads : []) {
      const first = thread.exchanges[0]!.n
      const run = soloRuns.get(first)
      if (run?.first === first && run.count > 1) estimatedRows++
      if (!run) {
        if (!threadOpen(thread) && threadGaps.has(first)) estimatedRows++
        rowHeaders.push({ key: `thread:${first}`, row: estimatedRows })
        estimatedRows++
        if (!threadOpen(thread)) {
          estimatedRows += l.titles.filter(title => thread.exchanges.some(exchange => exchange.n === title.n)).length
          continue
        }
      }
      const visible = visibleThreadExchanges(thread)
      if (visible.length < thread.exchanges.length) estimatedRows++
      for (const exchange of visible) {
        if (threadGaps.has(exchange.n)) estimatedRows++
        rowHeaders.push({ key: `x:${exchange.n}`, row: estimatedRows })
        estimatedRows++
        if (exchangeNs.includes(exchange.n)) estimatedRows += 2 // Outer border.
        if (exchangeNs.includes(exchange.n)) for (const turn of turnsOf(exchange)) {
          const parts = turnParts(exchange.n, turn)
          estimatedRows += parts.length + turnItems(exchange.n, turn.k).length + (turn.summary && parts.includes('reply') ? 1 : 0)
          // An expanded reply wraps its gist and summary: past one row they need measured layout too.
          if (terminal && turnKeys.includes(`${exchange.n}:${turn.k}:reply`) &&
            Math.max(turn.gist?.length ?? 0, turn.summary?.length ?? 0) > childWidth - 40) estimatedRows = Infinity
          // Split reply borders and interleaved input labels need measured layout.
          if (turnKeys.includes(`${exchange.n}:${turn.k}:reply`) && turnData.get(`${exchange.n}:${turn.k}`)?.replyBlocks?.length &&
            turn.inputs?.some(input => input.kind === 'you')) estimatedRows = Infinity
          for (const part of parts) if (turnKeys.includes(`${exchange.n}:${turn.k}:${part}`)) {
            const input = part.startsWith('input:') ? turn.inputs?.[Number(part.split(':')[1])] : undefined
            estimatedRows += panelRows(input?.text ?? turnText.get(`${exchange.n}:${turn.k}:${part}`), part === 'prompt' || !!input)
          }
        }
        if (exchangeNs.includes(exchange.n)) estimatedRows++ // Footer collapse.
        estimatedRows += l.compactions.filter(c => c.n === exchange.n).length + l.titles.filter(t => t.n === exchange.n).length
      }
    }
    if (expandedThreads.length > 0) estimatedRows++ // Footer collapse.
    const itemRows = new Map<string, number>()
    const itemEstimatedRows = (id: string, forceOpen = false) => {
      let rows = 1 // Each item header occupies exactly one row.
      if (!inspectedIds.includes(id) && !forceOpen) return rows
      const item = l.items?.find(item => item.id === id)
      const lines = item ? itemEventRows(item) : []
      const relationRows = item ? (item.parents?.length ?? 0) +
        (item.children?.some(child => child.rel !== 'followup') ? 1 : 0) + (item.children?.some(child => child.rel === 'followup') ? 1 : 0) +
        ((item.on === 'done' || item.on === 'dropped') && item.into ? 1 : 0) + (item.absorbed?.length ? 1 : 0) : 0
      rows += 2 + relationRows + lines.length + (l.open.some(item => item.id === id) ? 1 : 0) // Border, timeline, relation links, archive controls.
      for (const preview of itemPreviews.get(id)?.values() ?? []) {
        if (!preview.data) rows = Infinity
        else {
          const header = itemTurnHeader(preview.n, preview.k, preview.data)
          const prompt = header === null ? itemPreviewPrompt(preview.data, preview.k) : null
          if (prompt?.text) rows += 1 // Originating prompt header.
          if (preview.data.replyBlocks?.length && preview.data.inputs.some(input => input.kind === 'you')) rows = Infinity
          if (prompt) {
            if (prompt.text) rows += panelRows(prompt.text, true)
            for (const input of prompt.inputs) {
              const ts = turnAt(preview.n, preview.k)?.inputs?.find(item => item.uuid === input.uuid)?.ts
              const ago = ts ? formatAgo(ts, now) : ''
              rows += wrapped(`#${preview.n}·${preview.k} you (mid-turn)${ago ? ` · ${ago}` : ''}`, Math.max(1, innerWidth - 2))
              rows += panelRows(input.text.trimEnd(), true)
            }
          }
          rows += panelRows(preview.data.reply, false)
        }
      }
      return rows
    }
    const estimateItem = (id: string, open = l.open.some(item => item.id === id)) => {
      rowHeaders.push({ key: open ? `ask:${id}` : `closed:${id}:raised`, row: estimatedRows })
      const rows = itemEstimatedRows(id)
      if (inspectedIds.includes(id)) itemRows.set(open ? `ask:${id}` : `closed:${id}`, rows)
      estimatedRows += rows
    }
    if (searched.closed.length) {
      estimatedRows += 2
      if (closedOpen) {
        if (visibleClosed.length < sortedClosed.length) estimatedRows++
        for (const item of visibleClosed) estimateItem(item.id)
        estimatedRows++ // Footer collapse.
      }
    }
    if (sortedOpen.length) estimatedRows++ // Spacer.
    if (searched.open.length || searched.closed.length || inspectedIds.length) estimatedRows++ // Header.
    for (const item of sortedOpen) estimateItem(item.id, true)
    if (sortedOpen.some(item => inspectedIds.includes(item.id))) estimatedRows++ // Footer collapse.
    if (paneView === 'priority') {
      // Estimate the inspector before switching views, then remeasure on each chrono render.
      for (const item of l.open) if (!itemRows.has(`ask:${item.id}`)) itemRows.set(`ask:${item.id}`, itemEstimatedRows(item.id, true))
    }
    if (paneView === 'chrono' || paneView === 'priority') priorityItemRows = itemRows
    paneLayout = {
      offset: e.props.scroll.offset,
      bodyRows: e.props.scroll.bodyRows,
      totalRows: estimatedRows,
      headers: rowHeaders,
    }
    const items = l.items ?? []
    const turnsForItem = (id: string) => items.find(item => item.id === id)?.turns ?? []
    const idsForTurn = (key: string) => items.filter(item => item.turns?.includes(key)).map(item => item.id)
    const idsForExchange = (n: number) => items.filter(item => item.turns?.some(turn => turn.startsWith(`${n}:`))).map(item => item.id)
    type Follow = { scope: string; inverse?: true; bold?: true }
    const follows = (strong: string[], subtle: string[] = []): Follow[] => {
      const first = [...new Set(strong)].slice(0, FOLLOW_CAP)
      const second = [...new Set(subtle)].filter(scope => !first.includes(scope)).slice(0, Math.max(0, 12 - first.length))
      return [...first.map(scope => ({ scope, inverse: true as const })),
        ...second.map(scope => ({ scope, bold: true as const }))]
    }
    const relatedTurns = (ids: string[]) => [...new Set(ids.flatMap(id => turnsForItem(id)))]
    const exchangeFollow = (n: number) => {
      const ids = idsForExchange(n)
      const others = relatedTurns(ids).filter(turn => Number(turn.split(':')[0]) !== n)
      return follows(ids.map(id => `item:${id}`),
        [...others.map(turn => `x:${turn.split(':')[0]}`), ...others.map(turn => `t:${turn}`)])
    }
    const turnFollow = (n: number, k: number) => {
      const key = eventKey(n, k)
      const ids = idsForTurn(key)
      return follows(ids.map(id => `item:${id}`), relatedTurns(ids).filter(turn => turn !== key).map(turn => `t:${turn}`))
    }
    const itemRelated = (id: string) => [...new Set(turnsForItem(id).flatMap(turn => idsForTurn(turn))
      .filter(other => other !== id))]
    const itemFollow = (id: string) => {
      const turns = turnsForItem(id)
      const peers = new Set<string>()
      const item = (l.items ?? []).find(item => item.id === id)
      for (const related of [
        ...(item?.parents ?? []).map(relation => relation.id),
        ...(item?.children ?? []).map(relation => relation.id),
        ...(item?.absorbed ?? []).map(relation => relation.id),
        ...(item?.into ? [item.into] : []),
      ]) if (related !== id) peers.add(related)
      for (const other of l.items ?? []) {
        if (other.id === id) continue
        if (other.into === id || other.parents?.some(relation => relation.id === id) ||
          other.children?.some(relation => relation.id === id) || other.absorbed?.some(relation => relation.id === id)) peers.add(other.id)
      }
      const first = [...peers].map(peer => `item:${peer}`)
      first.push(...turns.flatMap(turn => [`x:${turn.split(':')[0]}`, `t:${turn}`]))
      return follows(first, itemRelated(id).map(other => `item:${other}`))
    }
    // Always called inside an outer Text. Only that outer Text/its Button heats a row.
    // The host guarantees nested follow-only Text on terminal, not desktop.
    /** A turn's pictures for one side: the cached PNG on the terminal, the SVG thumbnail elsewhere. */
    const imagePreviews = (n: number, k: number, role: TurnImage['role'],
      images = (turnImages.get(`${n}:${k}`) ?? []).filter(image => image.role === role), suffix = '') => {
      if (images.length === 0) return null
      const columns = Math.max(1, Math.min(contentWidth - 2, 60))
      return <Box key={`turn-images:${n}:${k}:${role}${suffix}`} flexDirection="column" rowGap={1}>
        {images.map((image, index) => <Box key={`image-preview:${index}`} flexDirection="column">
          {role === 'reply' && <Text dimColor>{image.tool
            ? `↳ image from ${image.tool}${image.input ? ` ${image.input}` : ''}` : '↳ image from a tool call'}</Text>}
          {Image
          // Terminal cells are about twice as tall as they are wide.
          ? <Image key={`turn-image:${n}:${k}:${role}${suffix}:${index}`} source={{ file: image.png.path, format: 'png' }} columns={columns}
            rows={Math.max(1, Math.min(255, Math.round(columns * image.png.height / image.png.width / 2)))} alt="image" />
          : Svg && image.svgSource
            ? <Svg key={`turn-image:${n}:${k}:${role}${suffix}:${index}`} source={image.svgSource} alt="image" width={Math.min(image.svg.width, 480)} />
            : null}
        </Box>)}
      </Box>
    }
    /** A steering message in full, where it landed in a reply stream. */
    const midTurnInput = (key: string, n: number, k: number, text: string, ago?: string) => <Box key={key} flexDirection="column" paddingX={1}>
      <Text><Text bold>{`#${n}·${k} you (mid-turn)`}</Text>{ago && <Text dimColor>{` · ${ago}`}</Text>}</Text>
      <Text color={USER_TURN_FG}>{text.trimEnd()}</Text>
    </Box>
    const trailingReplyImages = (n: number, k: number, data?: ExchangeJson | null, suffix = '') => imagePreviews(n, k, 'reply',
      (turnImages.get(`${n}:${k}`) ?? []).filter(image => image.role === 'reply' && (!image.at || !data?.replyBlocks?.length)), suffix)
    const collapseThreads = async () => {
      // A full collapse: expanded exchanges and turn panels would otherwise hold their threads open.
      await update($, openExchanges, () => [])
      await update($, openTurns, () => [])
      await refreshAgeTimer($)
      await update($, threadStates, states => ({
        ...states,
        ...Object.fromEntries(l.threads.map(thread => [String(thread.exchanges[0]!.n), false])),
      }))
    }
    // A clipped row ends in '…'; opening the row shows the rest.
    const clipLabel = (text: string, width: number) => {
      const flat = text.replace(/[\r\n\t]+/g, ' ')
      if (!terminal || flat.length <= width) return { head: terminal ? flat : text, truncated: false }
      return { head: width <= 0 ? '' : `${flat.slice(0, Math.max(0, width - 1))}…`, truncated: true }
    }
    const clippedParts = (parts: LabelPart[], result: { head: string; truncated: boolean }): LabelPart[] => {
      const normalized = terminal ? parts.map(part => ({ ...part, text: part.text.replace(/[\r\n\t]+/g, ' ') })) : parts
      if (!result.truncated) return normalized
      return [...sliceParts(normalized, 0, result.head.length - 1), { text: '…' }]
    }
    // Open, a terminal row wraps its whole label instead of clipping it; each part keeps its style across breaks.
    const wrappedParts = (parts: LabelPart[], width: number): LabelPart[] => {
      const flat = parts.map(part => ({ ...part, text: part.text.replace(/[\r\n\t]+/g, ' ') }))
      const text = flat.map(part => part.text).join('')
      let at = 0
      return wrapLine(text, width).flatMap((line, index) => {
        const start = text.indexOf(line, at)
        if (start < 0) return [...(index ? [{ text: '\n' }] : []), { text: line }]
        at = start + line.length
        return [...(index ? [{ text: '\n' }] : []), ...sliceParts(flat, start, at)]
      })
    }
    const followLabel = (label: JSX.Element | string | (JSX.Element | string)[], subscriptions: Follow[]) => subscriptions.reduce<JSX.Element | string | (JSX.Element | string)[]>(
      (child, hover) => <Text hover={hover}>{child}</Text>, label)
    const ruleFiller = () => <Box flexGrow={1} width={0} minWidth={0} height={1} overflow="hidden">
      <Text>{terminal ? '─'.repeat(400) : ' '}</Text>
    </Box>
    const linkedMarkdown = (key: string, text: string, hrefs: string[]) =>
      <Markdown key={key} text={text} pressableLinks={hrefs} onLinkPress={link => openItemLink($, link.href)} />
    // Prose links known item ids as the transcript does; a press reveals the item here.
    const itemMarkdown = (key: string, text: string) => {
      const { rewritten, hrefs } = linkifyItemIds(text, currentItemIds)
      return hrefs.size ? linkedMarkdown(key, rewritten, [...hrefs]) : <Markdown key={key} text={text} />
    }
    const tableRow = (key: string, line: TableLine, cellKey: (column: number) => string, anchored?: { rail?: JSX.Element }) => {
      const rail = anchored?.rail
      const leaves = rail ? [rail] : []
      let hasLinks = false
      line.forEach((cell, column) => {
        const key = cellKey(column)
        const text = rail && column === 0 ? cell.text.slice(1) : cell.text
        const plain = (key: string, text: string) => <Text key={key} bold={cell.bold || undefined}
          italic={cell.italic || undefined} color={cell.code ? 'suggestion' : undefined}>{text}</Text>
        const spans = currentItemIds.size && linkifyItemIds(text, currentItemIds, !!cell.code).spans
        if (!spans || !spans.length) { leaves.push(plain(key, text)); return }
        hasLinks = true
        let offset = 0
        spans.forEach(({ start, end, markdown, href }, index) => {
          if (start > offset) leaves.push(plain(`${key}:text:${offset}`, text.slice(offset, start)))
          leaves.push(linkedMarkdown(index ? `${key}:link:${index}` : key, markdown, [href]))
          offset = end
        })
        if (offset < text.length) leaves.push(plain(`${key}:text:${offset}`, text.slice(offset)))
      })
      // Markdown is a block leaf, not an inline child of Text. Put only linked rows in the clipped leaf layout.
      if (hasLinks) return <Box key={key} flexDirection="row" height={1} overflow="hidden">{leaves}</Box>
      return anchored ? <Box key={key} flexDirection="row"><Text wrap="truncate-end">{leaves}</Text></Box>
        : <Text key={key} wrap="truncate-end">{leaves}</Text>
    }
    const exchangeBody = (text: string, key: string, isCurrent: () => boolean, bodyWidth = contentWidth) => {
      const chunks = splitInline(text, terminal)
      if (!chunks) return itemMarkdown(`${key}:markdown`, text)
      return chunks.map((chunk, index) => {
        if (chunk.kind === 'markdown') return itemMarkdown(`${key}:markdown:${index}`, chunk.markdown)
        if (chunk.kind === 'table') {
          const cacheKey = tableCacheKey(chunk.source, bodyWidth)
          const lines = tableCache.get(cacheKey)
          if (!tableCache.has(cacheKey)) renderTable($, chunk.source, bodyWidth, isCurrent)
          if (!lines) return <Markdown key={`${key}:markdown:${index}`} text={chunk.markdown} />
          return (
            <Box key={`${key}:table:${index}`} flexDirection="column">
              {lines.map((line, row) => {
                const rowKey = `${key}:table:${index}:row:${row}`
                return tableRow(rowKey, line, column => `${rowKey}:cell:${column}`)
              })}
            </Box>
          )
        }
        const diagram = mermaidCache.get(mermaidCacheKey(chunk.source, diagramFormat))
        if (!diagram) {
          renderMermaid($, chunk.source, diagramFormat, isCurrent)
          return <Markdown key={`${key}:markdown:${index}`} text={chunk.markdown} />
        }
        if (!terminal) return Svg && diagram.source
          ? <Svg key={`${key}:diagram:${index}`} source={diagram.source} alt="diagram" />
          : <Markdown key={`${key}:markdown:${index}`} text={chunk.markdown} />
        if (!Image) return <Markdown key={`${key}:markdown:${index}`} text={chunk.markdown} />
        const columns = Math.max(1, Math.min(512, bodyWidth, Math.ceil(diagram.width / 16)))
        const rows = Math.max(1, Math.min(255, Math.round(columns * diagram.height / diagram.width / 2)))
        return <Image key={`${key}:diagram:${index}`} source={{ file: diagram.path, format: 'png' }} columns={columns} rows={rows} alt="diagram" />
      })
    }
    const anchorItemBackground = (id: string) => {
      for (const nodeId of l.items?.find(item => item.id === id)?.nodes ?? []) {
        const node = l.tree.find(candidate => candidate.id === nodeId)
        if (node) return node.color.bg
      }
      return undefined
    }
    const anchorLabelHover = (id: string): TextHoverProps => {
      const scope = `item:${id}`
      const backgroundColor = anchorItemBackground(id)
      return backgroundColor ? { scope, backgroundColor } : { scope, underline: true }
    }
    const anchorGroupHover = (key: string, events: AnchoredEvent[], content: JSX.Element) => {
      if (events.length === 0) return content
      const authored = events.filter(event => !event.guessed)
      const guessed = events.filter(event => event.guessed)
      // One Box per distinct scope. Bound the added depth and give authored anchors first claim.
      const ids = [...new Set([...authored, ...guessed].map(event => event.id))].slice(0, 4)
      return ids.reduceRight((child, id) => <Box key={`anchor-hover:${key}:${id}`} flexDirection="column"
        hover={{ scope: `item:${id}`, backgroundColor: anchorItemBackground(id) ?? ITEM_BLOCK_HOVER }}>{child}</Box>, content)
    }
    const anchorCaption = (events: AnchoredEvent[], key: string) => {
      const authored = events.filter(event => !event.guessed)
      const guessedIds = [...new Set(events.filter(event => event.guessed).map(event => event.id))]
      return <Box key={key} flexDirection="column">
        {/* Each event is a press target: it focuses its item, as an item link does. */}
        {authored.length > 0 && <Box key={`${key}:events`} flexDirection="row" flexWrap="wrap">
          <Text>{'▸ '}</Text>
          {authored.map((event, index) => {
            const label = `${STATE_GLYPHS[event.on]} ${event.id} → ${event.on}`
            const hover = anchorLabelHover(event.id)
            return <Box key={`${key}:event:${index}`} flexDirection="row">
              {index > 0 && <Text>{' · '}</Text>}
              <Button key={`anchor-item:${key}:${index}:${event.id}`} plain label={label} hover={hover}
                onPress={() => openItemLink($, `${ITEM_LINK}${event.id}`)}>
                <Text color={STATE_COLORS[event.on]} hover={hover}>{label}</Text>
              </Button>
            </Box>
          })}
        </Box>}
        {authored.some(event => event.correctedBy) && <Text key={`${key}:corrected`} dimColor>
          {`⚓ anchored later by ${[...new Set(authored.flatMap(event => event.correctedBy ?? []))].join(' and ')}`}</Text>}
        {guessedIds.length > 0 && <Text key={`${key}:guessed`} dimColor>
          {'≈ guessed for '}{guessedIds.flatMap((id, index) => [index ? ', ' : '',
            <Text key={`${key}:guessed:${id}`} hover={anchorLabelHover(id)}>{id}</Text>,
          ])}{': not marked by the authoring model'}</Text>}
      </Box>
    }
    // Rail glyphs are clipped to the content's height, so only an upper bound is needed: wrapped prose rows plus
    // slack, and a tall allowance only when a fence or table may draw as an image or a laid-out grid.
    const railRows = (text: string, bodyWidth: number) =>
      wrapped(text, Math.max(1, bodyWidth - 2)) + 4 + (/```|~~~|^\s*\|/m.test(text) ? 200 : 0)
    const anchorRail = (text: string, key: string, events: AnchoredEvent[], isCurrent: () => boolean, bodyWidth = contentWidth, body?: JSX.Element) => {
      const color = STATE_COLORS[events[0]!.on]
      const isGuessed = events.some(event => event.guessed)
      return anchorGroupHover(key, events, <Box key={`anchor-rail:${key}`} flexDirection="column">
        {anchorCaption(events, `anchor-caption:${key}`)}
        <Box key={`anchor-rail:${key}:body`} flexDirection="row" columnGap={1}>
          {isGuessed
            ? <Text key={`anchor-rail:${key}:gutter`} dimColor>{text.split('\n').map(() => '┊').join('\n')}</Text>
            : <Box key={`anchor-rail:${key}:gutter`} width={1} position="relative" overflow="hidden">
                {/* No left-border-only Box prop: clip a glyph strip to the sibling's wrapped height. */}
                <Box position="absolute" top={0} bottom={0} left={0} width={1} overflow="hidden">
                  <Text color={color}>{'▐\n'.repeat(railRows(text, bodyWidth))}</Text>
                </Box>
              </Box>}
          <Box key={`anchor-rail:${key}:content`} flexGrow={1} flexDirection="column">
            {/* Tables and diagrams lay out beside the rail: one gutter column plus the gap. */}
            {body ?? exchangeBody(text, `${key}:body`, isCurrent, Math.max(1, bodyWidth - 2))}
          </Box>
        </Box>
      </Box>)
    }
    const anchoredTable = (source: string, start: number, key: string, events: AnchoredEvent[], isCurrent: () => boolean, bodyWidth: number) => {
      // The rail is the anchored row's own left border, so the table keeps the full width.
      const width = Math.max(1, bodyWidth)
      const cacheKey = tableCacheKey(source, width)
      if (terminal && !tableCache.has(cacheKey)) renderTable($, source, width, isCurrent)
      const layout = terminal ? tableCache.get(cacheKey) : null
      // Loading or failed: the whole table as Markdown beside a whole-table rail, without asking for a second layout.
      // Stacked layouts and older engines (no row on boxed lines) lay out again behind the rail.
      if (!layout?.some(line => line[0]?.row !== undefined && /^[┌├]/.test(line[0].text))) return anchorRail(source, key, events, isCurrent, bodyWidth,
        terminal && !layout?.length ? <Markdown key={`${key}:table-markdown`} text={source} /> : undefined)
      return <Box key={`${key}:table`} flexDirection="column">
        {layout.map((line, index) => {
          const row = line[0]?.row
          const rowEvents = row === undefined ? [] : events.filter(event => {
            const first = event.start ?? event.line
            const last = event.end ?? event.line
            const sourceLine = start + (row === 0 ? 0 : row + 1)
            return sourceLine <= last && sourceLine + (row === 0 ? 1 : 0) >= first
          })
          const raw = line.map(cell => cell.text).join('')
          const rule = /^[┌├]/.test(raw)
          const roomy = raw.length >= 7
          let remaining = Math.max(0, raw.length - (roomy ? 6 : 2))
          // Measure graphemes in terminal cells, including wide IDs and combining marks.
          const segments = rowEvents.flatMap((event, eventIndex) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
            `${eventIndex ? ' · ' : ''}${event.guessed ? '≈ ' : ''}${STATE_GLYPHS[event.on]} ${event.id} → ${event.on}`,
          )].map(({ segment }) => ({ text: segment, event, width: /^[\p{Mark}\p{Control}\p{Format}]+$/u.test(segment) ? 0
            : /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f251}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\ufe0f/u.test(segment) ? 2 : 1 })))
          const clipped = segments.reduce((sum, segment) => sum + segment.width, 0) > remaining
          if (clipped && remaining) remaining--
          const visible: typeof segments = []
          for (const segment of segments) {
            if (segment.width > remaining) break
            visible.push(segment)
            remaining -= segment.width
          }
          if (clipped && raw.length > 2) visible.push({ text: '…', event: rowEvents[0]!, width: 1 })
          const labels = visible.map(({ text, event }, eventIndex) => <Text key={`${key}:legend:${eventIndex}`}
            color={STATE_COLORS[event.on]} dimColor={event.guessed || undefined}>{text}</Text>)
          const rowKey = `${key}:table-line:${index}`
          const hoverKey = `${key}:table-hover:${index}`
          if (rule && rowEvents.length) return anchorGroupHover(hoverKey, rowEvents, <Box key={rowKey} flexDirection="row">
            <Text wrap="truncate-end"><Text>{`${raw[0]}${roomy ? '─ ' : ''}`}{labels}{`${roomy ? ' ' : ''}${'─'.repeat(remaining + (roomy ? 1 : 0))}${raw.at(-1)}`}</Text></Text>
          </Box>)
          const guessedRow = rowEvents.some(event => event.guessed)
          const rail = rowEvents.length > 0 && !rule && line[0]?.text.startsWith('│')
            ? <Text key={`${key}:rail:${index}`} color={STATE_COLORS[rowEvents[0]!.on]}
                dimColor={guessedRow || undefined}>{guessedRow ? '┊' : '▐'}</Text> : undefined
          return anchorGroupHover(hoverKey, rowEvents, tableRow(rowKey, line, column => `${key}:cell:${index}:${column}`, { rail }))
        })}
      </Box>
    }
    // Pipe tables in a reply, by source line range.
    const replyTables = (text: string) => {
      const tables: { start: number; end: number; source: string }[] = []
      let offset = 0
      for (const chunk of splitInline(text) ?? []) {
        const start = text.slice(0, offset).split('\n').length - 1
        if (chunk.kind === 'table') tables.push({ start, end: start + chunk.markdown.replace(/\n$/, '').split('\n').length - 1, source: chunk.source })
        offset += chunk.markdown.length
      }
      return tables
    }
    const anchoredReply = (text: string, key: string, isCurrent: () => boolean, events: AnchoredEvent[], bodyWidth = contentWidth) => {
      if (!events.length) return exchangeBody(text, key, isCurrent, bodyWidth)
      const lines = text.split('\n')
      const tables = replyTables(text)
      const groups: { start: number; end: number; events: AnchoredEvent[]; table?: typeof tables[number] }[] = []
      for (const event of events) {
        let start = event.start ?? event.line
        let end = event.end ?? event.line
        if (event.line < 0 || event.line >= lines.length || start < 0 || end >= lines.length) continue
        const table = tables.find(table => start >= table.start && end <= table.end)
        if (table) { start = table.start; end = table.end }
        const group = groups.find(group => group.start === start && group.end === end &&
          (table || group.events[0]?.guessed === event.guessed))
        if (group) group.events.push(event)
        else groups.push({ start, end, events: [event], table })
      }
      if (!groups.length) return exchangeBody(text, key, isCurrent, bodyWidth)
      groups.sort((a, b) => a.start - b.start)
      const rendered: JSX.Element[] = []
      const appendBody = (body: string, bodyKey: string) => {
        const content = exchangeBody(body, bodyKey, isCurrent, bodyWidth)
        rendered.push(...(Array.isArray(content) ? content : [content]))
      }
      let cursor = 0
      for (const [index, group] of groups.entries()) {
        if (group.start < cursor) continue
        if (group.start > cursor) {
          const before = lines.slice(cursor, group.start).join('\n') + '\n'
          appendBody(before, `${key}:before:${index}`)
        }
        const groupText = lines.slice(group.start, group.end + 1).join('\n')
        rendered.push(group.table
          ? anchoredTable(group.table.source, group.start, `${key}:${group.start}`, group.events, isCurrent, bodyWidth)
          : anchorRail(groupText, `${key}:${group.start}`, group.events, isCurrent, bodyWidth))
        cursor = group.end + 1
      }
      if (cursor < lines.length) {
        const after = '\n' + lines.slice(cursor).join('\n')
        appendBody(after, `${key}:after`)
      }
      return rendered
    }
    const renderReplyBlocks = (data: ExchangeJson, key: string, isCurrent: () => boolean,
      events: AnchoredEvent[] = [], bodyWidth = contentWidth, selected?: string[]) => {
      const blocks = data.replyBlocks?.filter(block => block.text.trim())
      const skills = data.skills ?? []
      const skillMarkers = (loads: typeof skills) => loads.map(skill =>
        <Text key={`${key}:skill:${skills.indexOf(skill)}`} dimColor>{`↳ loaded skill ${skill.name}`}</Text>)
      if (!blocks?.length) return <Box flexDirection="column">
        {skillMarkers(skills)}
        {anchoredReply(data.reply, key, isCurrent, events, bodyWidth)}
        {!!data.replyBlocks?.length && imagePreviews(data.n, data.k ?? 1, 'reply',
          (turnImages.get(`${data.n}:${data.k ?? 1}`) ?? []).filter(image => image.role === 'reply' && !!image.at), `:${key}:empty`)}
      </Box>
      const lineAt = (offset: number) => data.reply.slice(0, Math.max(0, offset)).split(/\r?\n/).length - 1
      let cursor = 0
      const positioned = blocks.map(block => {
        const startChar = data.reply.indexOf(block.text, cursor)
        if (startChar < 0) return selected ? { block, start: -1, end: -1 } : null
        const start = lineAt(startChar)
        const end = lineAt(startChar + Math.max(0, block.text.length - 1))
        cursor = startChar + block.text.length
        return { block, start, end }
      })
      const images = (turnImages.get(`${data.n}:${data.k ?? 1}`) ?? []).filter(image => image.role === 'reply' && image.at)
      if (positioned.some(block => block === null)) return <Box flexDirection="column">
        {skillMarkers(skills)}
        {anchoredReply(data.reply, key, isCurrent, events, bodyWidth)}
        {imagePreviews(data.n, data.k ?? 1, 'reply', images, `:${key}:fallback`)}
      </Box>
      const dated = blocks.filter(block => block.at).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!))
      let datedIndex = 0
      const imageBlocks = selected ? blocks.map(block => block.at ? dated[datedIndex++]! : block) : blocks
      const target = (entry: { at?: string }) => !entry.at ? imageBlocks[0]
        : imageBlocks.find(block => block.at && Date.parse(block.at) > Date.parse(entry.at!))
      const rendered: JSX.Element[] = []
      const ordered = selected ? selected.map(id => positioned.find(entry => entry?.block.id === id)!) : positioned
      for (const entry of ordered) {
        const { block, start, end } = entry!
        const index = imageBlocks.indexOf(block)
        if (index > 0 && block.toolsBefore > 0) {
          const ago = block.at ? showAge(block.at) : ''
          const calls = `${block.toolsBefore} tool ${block.toolsBefore === 1 ? 'call' : 'calls'}${ago ? ` · ${ago}` : ''}`
          rendered.push(<Box key={`${key}:tools:${index}`} flexDirection="row">
            <Text dimColor>{`── ${calls} `}</Text>{ruleFiller()}<Text dimColor>──</Text>
          </Box>)
        }
        const previews = imagePreviews(data.n, data.k ?? 1, 'reply', images.filter(image => target(image) === block), `:${key}:${block.id}`)
        if (previews) rendered.push(previews)
        rendered.push(...skillMarkers(skills.filter(skill => target(skill) === block)))
        const localEvents = events.flatMap(event => {
          if (event.line < start || event.line > end) return []
          return [{ ...event, line: event.line - start,
            ...(event.start !== undefined ? { start: Math.max(0, event.start - start) } : {}),
            ...(event.end !== undefined ? { end: Math.min(end - start, event.end - start) } : {}) }]
        })
        const content = anchoredReply(block.text, `${key}:block:${block.id}`, isCurrent, localEvents, bodyWidth)
        rendered.push(...(Array.isArray(content) ? content : [content]))
        if (block === imageBlocks.at(-1)) {
          const after = images.filter(image => !target(image))
          // End-of-turn pictures follow the last text, rather than preceding it.
          if (after.length) rendered.push(imagePreviews(data.n, data.k ?? 1, 'reply', after, `:${key}:end`)!)
          rendered.push(...skillMarkers(skills.filter(skill => !target(skill))))
        }
      }
      return rendered
    }
    // Undated entries retain their legacy slots; sort only the dated entries, stably.
    // Each assistant run gets its own border, so user inputs are always outside it.
    const renderReplyStream = (data: ExchangeJson, key: string, isCurrent: () => boolean,
      events: AnchoredEvent[], bodyWidth: number,
      inputs: { at?: string; render: () => JSX.Element }[],
      box: (content: JSX.Element | JSX.Element[], first: boolean, index: number, at?: string) => JSX.Element) => {
      if (!data.replyBlocks?.some(block => block.text.trim())) return [
        ...inputs.map(input => input.render()),
        box(renderReplyBlocks(data, key, isCurrent, events, bodyWidth), true, 0),
      ]
      const entries: { at?: string; input?: typeof inputs[number]; block?: NonNullable<ExchangeJson['replyBlocks']>[number] }[] = [
        ...inputs.map(input => ({ at: input.at, input })),
        ...(data.replyBlocks ?? []).map(block => ({ at: block.at, block })),
      ]
      const dated = entries.filter(entry => entry.at).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!))
      let datedIndex = 0
      const ordered = entries.map(entry => entry.at ? dated[datedIndex++]! : entry)
      const rendered: JSX.Element[] = []
      let run: string[] = []
      let boxIndex = 0
      const flush = () => {
        if (!run.length) return
        const content = renderReplyBlocks(data, `${key}:run:${boxIndex}`, isCurrent, events, bodyWidth, run)
        rendered.push(box(content, boxIndex === 0, boxIndex++, data.replyBlocks?.find(block => block.id === run[0])?.at))
        run = []
      }
      for (const entry of ordered) {
        if (entry.input) {
          flush()
          rendered.push(entry.input.render())
        } else if (entry.block?.text.trim()) run.push(entry.block.id)
      }
      flush()
      return rendered
    }
    const itemJump = (id: string, n: number, k: number) => (
      <Button key={`item-jump:${id}:${n}${k > 1 ? `·${k}` : ''}`} label="jump" onPress={async () => {
        await openThreadExchange($, n)
        const exchange = l.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === n)
        const turn = exchange && turnsOf(exchange).find(turn => turn.k === k)
        const item = l.items?.find(item => item.id === id)
        const lineId = item?.events?.findLast(event => event.n === n && event.k === k && event.line !== undefined)?.lineId
        const target = turn && (lineId ?? turn.finalId ?? turn.startId)
        const fallbackId = turn && (lineId ? turn.finalId ?? turn.startId : turn.startId)
        if (!turn || !target || !await scrollTo($, n, target, fallbackId)) await openHistoryFallback($, n, target ?? '')
        $.ui.invalidate('ui.render')
      }} />
    )
    const landingFor = (id: string) => landing?.target === `ask:${id}` || landing?.target === `closed:${id}`
    const backButton = (id: string) => {
      const link = landingFor(id) ? landing : null
      return link && <Button key="link-back" plain label={`[← back to #${link.n}·${link.k}]`} onPress={async () => {
        landing = null
        $.ui.invalidate('ui.render')
        try { await $.ui.scroll({ to: { key: link.origin }, in: PANE, block: 'center' }) } catch { /* Pane no longer placed. */ }
      }} />
    }
    // Every chrono item header ends with this, so an item drops into the prompt without opening it.
    const JUMP_LABEL = '↖j'
    const jumpColumns = [...JUMP_LABEL].length + 1
    const INSERT_LABEL = '↙p'
    const insertColumns = [...INSERT_LABEL].length + 1 // a bare "↙p" (no brackets) plus the gap before it
    const insertButton = (id: string) => <Box key={`item-insert-end:${id}`} flexGrow={1} flexShrink={0} flexDirection="row" justifyContent="flex-end">
      <Button key={`item-insert:${id}`} plain label={INSERT_LABEL} onPress={async () => {
        const item = l.items?.find(item => item.id === id)
        const result = await $.prompt.fill({ text: `ledger item ${id} (#${item?.n}: ${item?.text ?? ''}) `, mode: 'insert' })
        if (!result.isFilled) $.ui.toast('prompt box unavailable')
      }} />
    </Box>
    const itemInspector = (id: string, header: JSX.Element | ((actions: JSX.Element | null) => JSX.Element), layout?: { width: number; columns: number }) => {
      const renderHeader = (actions: JSX.Element | null) => typeof header === 'function' ? header(actions) : header
      if (!inspectedIds.includes(id)) return renderHeader(null)
      const item = l.items?.find(item => item.id === id)
      if (!item?.history.length) return null
      const lines = itemEventRows(item)
      const sourceK = Number(item.turns?.at(-1)?.split(':')[1] ?? 1)
      const relationLine = (role: string, prefix: string, ids: string[]) => {
        const targets = [...new Set(ids)]
        if (targets.length === 0) return null
        return <Box key={`item-relation:${id}:${role}`} flexDirection="row" flexWrap="wrap">
          <Text dimColor>{prefix}</Text>
          {targets.map((target, index) => {
            const key = `relation-link:${id}:${role}:${target}`
            const label = rowLabel(target, Math.max(1, innerWidth - [...prefix].length - 2))
            return <Box key={`${key}:wrap`} flexDirection="row">
              {index > 0 && <Text dimColor>, </Text>}
              <Button key={key} plain dimColor label={label}
                onPress={() => revealItem(target, key, item.changedN, sourceK)}>
                <Text dimColor>{label}</Text>
              </Button>
            </Box>
          })}
        </Box>
      }
      const relations = [
        ...(item.parents ?? []).map((parent, index) => relationLine(`parent-${index}`, `↑ ${parent.rel === 'followup' ? 'followup of ' : 'split from '}`, [parent.id])),
        // Children are labelled by relation, like parent lines: one line per relation present.
        relationLine('child-split', '↘ split into ', (item.children ?? []).filter(child => child.rel !== 'followup').map(child => child.id)),
        relationLine('child-followup', '↘ followed by ', (item.children ?? []).filter(child => child.rel === 'followup').map(child => child.id)),
        ...(item.on === 'done' || item.on === 'dropped' ? [relationLine('into', '→ absorbed into ', item.into ? [item.into] : [])] : []),
        relationLine('absorbed', '← absorbed ', (item.absorbed ?? []).map(child => child.id)),
      ].filter((line): line is JSX.Element => line !== null)
      const previews = itemPreviews.get(id)
      const open = item.on === 'agent' || item.on === 'working' || item.on === 'user'
      const pending = itemArchiveConfirmations.get(id)
      const allPreviewsOpen = lines.length > 0 && lines.every(line => previews?.has(eventKey(line.n, line.k)))
      const somePreviewsOpen = lines.some(line => previews?.has(eventKey(line.n, line.k)))
      // Shows the children's state like a disclosure triangle; pressing opens all unless all are open.
      const expandAllGlyph = allPreviewsOpen ? '▼' : somePreviewsOpen ? '▽' : '▶'
      const expandAllButton = <Button key={`item-expand-all:${id}`} label={`${expandAllGlyph} all`} onPress={async () => {
        if (lines.every(line => itemPreviews.get(id)?.has(eventKey(line.n, line.k)))) {
          itemPreviews.delete(id)
          $.ui.invalidate('ui.render')
          return
        }
        const missing = lines.filter(line => !itemPreviews.get(id)?.has(eventKey(line.n, line.k)))
        await prefetchExchanges($, missing.map(line => ({ n: line.n, k: line.k })))
        for (const line of missing) await inspectItem($, id, line.n, line.k)
      }} />
      const archiveButtons = open && (pending
        ? <>
            <Text dimColor>{`${pending === 'done' ? 'done' : 'drop'} ${id}?${item.on === 'working' ? ' ◐ working, a job may still be running' : ''}`}</Text>
            <Button key={`item-archive-confirm:${id}`} label="confirm" onPress={async () => {
              itemArchiveConfirmations.delete(id)
              $.ui.invalidate('ui.render')
              try {
                const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
                await runLedger($, ['amend', transcript, '--log', path, '--by', 'you', '--item', `${id}=${pending}`])
                await load($)
                $.ui.toast(`archived ${id} as ${pending}`)
              } catch (error) {
                $.ui.toast(error instanceof Error ? error.message : String(error))
              }
            }} />
            <Button key={`item-archive-cancel:${id}`} label="cancel" onPress={() => {
              itemArchiveConfirmations.delete(id)
              $.ui.invalidate('ui.render')
            }} />
          </>
        : (['done', 'dropped'] as const).map(state => <Button
            key={`item-archive-${state === 'done' ? 'done' : 'drop'}:${id}`}
            label={state === 'done' ? '✓ done' : '✗ drop'}
            onPress={() => {
              itemArchiveConfirmations.set(id, state)
              $.ui.invalidate('ui.render')
            }} />))
      const chronoTarget = item.on === 'done' || item.on === 'dropped' ? `closed:${id}:text` : `ask:${id}`
      // Labelled, not bare glyphs: the action row has room, and a lone ◇ or ↑ did not say where it goes.
      const pivots: [key: string, view: 'semantic' | 'chrono' | 'provenance', go: () => void][] = paneView === 'provenance' ? [
        [`pivot:provenance:${id}:semantic`, 'semantic', () => pivotTo('semantic', semanticKey('item', id, item.nodes?.[0]), item.n, id)],
        [`pivot:provenance:${id}:chrono`, 'chrono', () => pivotTo('chrono', chronoTarget, item.n, id)],
      ] : paneView === 'chrono' ? [
        [`pivot:item:${id}`, 'semantic', () => pivotTo('semantic', semanticKey('item', id, item.nodes?.[0]), item.n, id)],
        [`pivot:provenance:item:${id}`, 'provenance', () => pivotTo('provenance', `provenance:item:${id}`, undefined, id)],
      ] : []
      const pivotLabel = (view: keyof typeof VIEW_GLYPHS) => `${VIEW_GLYPHS[view]} ${view}`
      const pivotButtons = pivots.map(([key, view, go]) => <Button key={key} dimColor label={pivotLabel(view)} onPress={go} />)
      const controls = <Box key={`item-actions:${id}`} flexDirection="row" columnGap={1}>
        {/* Least to most dangerous: view, pivot, archive. A chrono header carries the prompt button; other views keep it here. */}
        {expandAllButton}
        {pivotButtons}
        {typeof header !== 'function' && insertButton(id)}
        {archiveButtons}
      </Box>
      const promptText = pending && `${pending === 'done' ? 'done' : 'drop'} ${id}?${item.on === 'working' ? ' ◐ working, a job may still be running' : ''}`
      const buttonWidth = (label: string) => [...label].length + (terminal ? 2 : 4)
      const expandAllWidth = buttonWidth('▼ all') + pivots.reduce((sum, [, view]) => sum + buttonWidth(pivotLabel(view)) + 1, 0)
      const actionsWidth = open
        ? pending
          ? promptText!.length + buttonWidth('confirm') + buttonWidth('cancel') + expandAllWidth + 3
          : buttonWidth('✓ done') + buttonWidth('✗ drop') + expandAllWidth + 2
        : expandAllWidth
      const inline = !!controls && !!layout && (!terminal || layout.width + 1 + actionsWidth <= layout.columns)
      const headerNode = renderHeader(inline ? controls : null)
      return (
        <Box key={`item-inline:${id}`} flexDirection="column" borderStyle="double" borderDimColor hover={{ backgroundColor: ITEM_BLOCK_HOVER }}>
          {headerNode}
          {relations}
          {controls && !inline && controls}
          {lines.map((line, index) => {
            const key = `item-event:${id}:${line.n}${line.k > 1 ? `:${line.k}` : ''}`
            const preview = previews?.get(eventKey(line.n, line.k))
            const data = preview?.data
            const guess = preview?.line === undefined && line.anchors.length === 0
              ? data?.guesses?.find(candidate => candidate.id === id) : undefined
            const previewLine = preview?.line ?? guess?.line
            const guessedSpan = guess ? { line: guess.line, start: guess.start, end: guess.end } : undefined
            const previewAnchors = [...(guessedSpan ? [guessedSpan] : []), ...(data?.anchors ?? [])]
            const turnHeader = data ? itemTurnHeader(line.n, line.k, data) : null
            const parts = data ? { prompt: turnHeader === null ? itemPreviewPrompt(data, line.k) : null, reply: data.reply, anchors: previewAnchors } : null
            const hasReplyText = !!parts && (parts.reply.trim().length > 0 ||
              !!data?.replyBlocks?.some(block => block.text.trim().length > 0))
            const previewBodyWidth = Math.max(1, contentWidth - 2)
            const replyHeading = (at?: string) => {
              const ts = at ?? turnAt(line.n, line.k)?.finalTs
              const metadata = `${turnHeader ? ` · ${turnHeader.label}` : ''}${ts ? ` · ${showAge(ts)}` : ''}`
              const summary = turnHeader?.summary ? clip(` · ${turnHeader.summary}`, Math.max(0, previewBodyWidth - [...`reply${metadata}`].length)) : ''
              return <Text key={`${key}:reply-heading`}><Text bold>reply</Text><Text dimColor>{metadata}{summary}</Text></Text>
            }
            const previewAnchorEvents: AnchoredEvent[] = [
              ...line.anchors.map(anchor => {
                const span = data?.anchors.find(candidate => candidate.line === anchor.line)
                return { ...anchor, ...(span ? { start: span.start, end: span.end } : {}) }
              }),
              ...(guess ? [{ id, on: preview?.state ?? item.on, line: guess.line, start: guess.start, end: guess.end, guessed: true }] : []),
            ]
            const isCurrent = () => itemPreviews.get(id)?.get(eventKey(line.n, line.k)) === preview && preview?.data === data
            const eventColumns = Math.max(1, innerWidth - (terminal ? 12 : 14) - (line.anchors.length > 0 ? 2 : 0) - (terminal ? 1 : 0))
            const eventLabel = itemEventLabel(line, gistAt(line.n, line.k))
            const eventExpansion = clipLabel(eventLabel.map(part => part.text).join(''), eventColumns)
            const related = itemRelated(id).map(other => `item:${other}`)
            const subscriptions = follows([`x:${line.n}`, `t:${line.n}:${line.k}`], related)
            return <Box key={`${key}:block`} flexDirection="column">
              <Box key={`${key}:fields`} flexDirection="row" paddingLeft={2} columnGap={1}>
                <Text>{index === lines.length - 1 ? '└ ' : '├ '}</Text>
                {itemJump(id, line.n, line.k)}
                {row(key, terminal ? wrappedParts(eventLabel, eventColumns) : clippedParts(eventLabel, eventExpansion), () => inspectItem($, id, line.n, line.k), false, rowHover(key), subscriptions,
                  // The terminal row clips itself; a wrap prop there cost it the pointer underline. Without one the
                  // host wraps a label that fills its room exactly onto a blank second line, so leave a column spare.
                  // An anchored row also gives its ¶ marker and gap two columns.
                  eventColumns, !!preview,
                  terminal ? undefined : 'truncate-end')}
                {line.anchors.length > 0 && <Text key={`${key}:anchor-marker`} dimColor>¶</Text>}
              </Box>
              {preview && <Box key={`${key}:preview`} flexDirection="column">
                {parts ? <Box key={`${key}:parts`} flexDirection="column">
                  {parts.prompt !== null && <Box key={`${key}:prompt`} flexDirection="column" paddingX={1}>
                    {parts.prompt.text !== '' && <>
                      <Text><Text bold>{`#${line.n}·${line.k} you`}</Text>{(() => {
                        const ts = turnAt(line.n, line.k)?.startTs
                        return ts ? <Text dimColor>{` · ${showAge(ts)}`}</Text> : null
                      })()}</Text>
                      <Text color={USER_TURN_FG}>{parts.prompt.text}</Text>
                    </>}
                    {!data?.replyBlocks?.length && parts.prompt.inputs.map((input, i) => {
                      const ts = turnAt(line.n, line.k)?.inputs?.find(item => item.uuid === input.uuid)?.ts
                      const ago = ts ? showAge(ts) : ''
                      return <Box key={`${key}:input:${i}`} flexDirection="column">
                        <Text><Text bold>{`#${line.n}·${line.k} you (mid-turn)`}</Text>{ago && <Text dimColor>{` · ${ago}`}</Text>}</Text>
                        <Text color={USER_TURN_FG}>{input.text.trimEnd()}</Text>
                      </Box>
                    })}
                  </Box>}
                  {data && (data.replyBlocks?.length || data.skills?.length) ? renderReplyStream(data, `${key}:reply`, isCurrent, previewAnchorEvents, previewBodyWidth,
                    data.inputs.filter(input => input.kind === 'you').map((input, i) => ({ at: input.at, render: () => {
                      const ts = input.at ?? turnAt(line.n, line.k)?.inputs?.find(item => item.uuid === input.uuid)?.ts
                      const ago = ts ? showAge(ts) : ''
                      return midTurnInput(`${key}:input:${i}`, line.n, line.k, input.text, ago)
                    } })), (content, first, index, at) => <Box key={`${key}:reply:${index}`} flexDirection="column"
                      borderStyle="round" borderColor={REPLY_BORDER} borderDimColor={line.k > 1 || undefined} paddingX={1}>
                      {first && replyHeading(at)}
                      {content}
                    </Box>) : <Box key={`${key}:reply`} flexDirection="column" borderStyle="round" borderColor={REPLY_BORDER}
                    borderDimColor={line.k > 1 || undefined} paddingX={1}>
                    {replyHeading()}
                    {!hasReplyText ? <Text dimColor>exchange text unavailable</Text> : data?.replyBlocks?.length
                      ? renderReplyBlocks(data, `${key}:reply`, isCurrent, previewAnchorEvents, previewBodyWidth)
                      : previewLine === undefined ? exchangeBody(parts.reply, `${key}:reply`, isCurrent, previewBodyWidth) : (() => {
                      const replyLines = parts.reply.split('\n')
                      if (previewLine < 0 || previewLine >= replyLines.length) return exchangeBody(parts.reply, `${key}:reply`, isCurrent, previewBodyWidth)
                      const anchor = guessedSpan ?? parts.anchors.find(anchor => anchor.line === previewLine)
                      if (!anchor) return exchangeBody(parts.reply, `${key}:reply`, isCurrent, previewBodyWidth)
                      // An anchor inside a table previews the whole table, the row marked in its border.
                      const table = replyTables(parts.reply).find(table => anchor.start >= table.start && anchor.end <= table.end)
                      const start = table?.start ?? anchor.start
                      const end = table?.end ?? anchor.end
                      const blockAt = (line: number) => parts.anchors.find(anchor => anchor.line === line)
                      const aboveFirst = Math.max(0, start - 3)
                      const aboveStart = aboveFirst < start ? blockAt(aboveFirst)?.start ?? aboveFirst : start
                      const belowFirst = end + 1
                      const belowLast = Math.min(replyLines.length - 1, belowFirst + 2)
                      const belowEnd = belowFirst <= belowLast ? (blockAt(belowLast)?.end ?? belowLast) + 1 : belowFirst
                      const aboveHidden = aboveStart
                      const belowHidden = replyLines.length - belowEnd
                      const aboveKey = anchorContextKey(id, line.n, line.k, 'above')
                      const belowKey = anchorContextKey(id, line.n, line.k, 'below')
                      const aboveExpanded = anchorContexts.has(aboveKey)
                      const belowExpanded = anchorContexts.has(belowKey)
                      const above = aboveExpanded ? replyLines.slice(0, start) : replyLines.slice(aboveStart, start)
                      const below = belowExpanded ? replyLines.slice(end + 1) : replyLines.slice(end + 1, belowEnd)
                      const state = preview.state ?? item.on
                      const event: AnchoredEvent = { id, on: state, line: previewLine, lineId: preview.lineId,
                        ...(anchor ? { start: anchor.start, end: anchor.end } : {}), ...(guess ? { guessed: true } : {}),
                        ...(preview.correctedBy ? { correctedBy: preview.correctedBy } : {}) }
                      const toggleContext = (contextKey: string) => {
                        anchorContexts.add(contextKey)
                        $.ui.invalidate('ui.render')
                      }
                      return <Box flexDirection="column">
                        {aboveHidden > 0 && !aboveExpanded && <Button key={`anchor-above:${id}:${line.n}:${aboveHidden}:${line.k}`} plain dimColor
                          label={`≡ ${aboveHidden} lines above`} onPress={() => toggleContext(aboveKey)} />}
                        {above.length > 0 && exchangeBody(`${above.join('\n')}\n`, `${key}:above`, isCurrent, previewBodyWidth)}
                        {table
                          ? anchoredTable(table.source, table.start, `${key}:reply:${start}`, [event], isCurrent, previewBodyWidth)
                          : anchorRail(replyLines.slice(start, end + 1).join('\n'), `${key}:reply:${start}`, [event], isCurrent, previewBodyWidth)}
                        {belowHidden > 0 && !belowExpanded && <Button key={`anchor-below:${id}:${line.n}:${belowHidden}:${line.k}`} plain dimColor
                          label={`≡ ${belowHidden} lines below`} onPress={() => toggleContext(belowKey)} />}
                        {below.length > 0 && exchangeBody(`\n${below.join('\n')}`, `${key}:below`, isCurrent, previewBodyWidth)}
                      </Box>
                    })()}
                  </Box>}
                  {trailingReplyImages(line.n, line.k, data, `:${key}`)}
                </Box> : <Text dimColor>{preview?.data === null ? 'exchange text unavailable' : 'loading exchange…'}</Text>}
              </Box>}
            </Box>
          })}
        </Box>
      )
    }
    const pendingCount = l.threads.flatMap(thread => thread.exchanges).filter(exchange => exchange.pending).length
    const threadCount = `${l.threads.length} ${l.threads.length === 1 ? 'thread' : 'threads'}`
    const sliceParts = (parts: LabelPart[], start: number, end: number) => {
      let offset = 0
      return parts.flatMap(part => {
        const from = Math.max(start, offset)
        const to = Math.min(end, offset + part.text.length)
        const text = from < to ? part.text.slice(from - offset, to - offset) : ''
        offset += part.text.length
        return text ? [{ ...part, text }] : []
      })
    }
    const followedParts = (parts: LabelPart[], subscriptions: Follow[], tokenStart: number, tokenEnd: number, offset = 0, dim = false) => {
      const linked = subscriptions.filter(follow => follow.inverse)
      const bold = subscriptions.filter(follow => follow.bold)
      const result: (JSX.Element | string)[] = []
      let cursor = offset
      for (const [index, part] of parts.entries()) {
        const end = cursor + part.text.length
        const cuts = [...new Set([cursor, end,
          ...(tokenStart > cursor && tokenStart < end ? [tokenStart] : []),
          ...(tokenEnd > cursor && tokenEnd < end ? [tokenEnd] : []),
        ])].sort((a, b) => a - b)
        for (let slice = 0; slice < cuts.length - 1; slice++) {
          const from = cuts[slice]!
          const to = cuts[slice + 1]!
          const text = part.text.slice(from - cursor, to - cursor)
          if (!text) continue
          let child: JSX.Element | string = part.bold || part.dim || part.color || part.force || part.hover
            ? <Text key={`${index}:${slice}`} bold={part.bold || undefined} weight={part.bold ? 'bold' : undefined}
              dimColor={part.dim || dim || undefined} color={part.color} hover={part.hover}>{text}</Text>
            : text
          if (from < tokenEnd && to > tokenStart) child = linked.reduce<JSX.Element | string>((value, follow) => <Text hover={follow}>{value}</Text>, child)
          result.push(child)
        }
        cursor = end
      }
      return followLabel(result, bold)
    }
    const row = (key: string, label: string | LabelPart[], onPress: () => void, dim = false, hover = rowHover(key), subscriptions: Follow[] = [], columns = width, bold = false, wrap?: 'wrap' | 'end' | 'middle' | 'truncate' | 'truncate-start' | 'truncate-middle' | 'truncate-end'): JSX.Element => {
      const parts = labelParts(label, columns, terminal && !(typeof label === 'string' ? label : label.map(part => part.text).join('')).includes('\n'))
      const text = parts.map(part => part.text).join('')
      const cue = { ...(hover.backgroundColor ? hover : { ...hover, underline: true }) }
      // On graphical surfaces an indent is padding: leading spaces wrap onto their own line or vanish in a native button.
      const indent = terminal ? 0 : text.length - text.trimStart().length
      if (indent > 0) return <Box key={`${key}:indent`} flexDirection="row" paddingLeft={indent} flexShrink={1} minWidth={0}>
        {row(key, sliceParts(parts, indent, text.length), onPress, dim, hover, subscriptions, columns, bold, wrap)}
      </Box>
      const first = /\S+/.exec(text)
      const tokenStart = first?.index ?? text.length
      const tokenEnd = first ? tokenStart + first[0].length : tokenStart
      const styled = parts.length > 1 && parts.some(part => part.bold || part.dim || part.color || part.force)
      // Desktop exchange rows always split "#n" from their text, so every row has one structure (and one hover shape).
      const splitNumber = !terminal && /^x:\d+$/.test(key)
      // A desktop button draws its own label in one plain style; give styled runs and follower cues a Text beside it.
      if (!terminal && (styled || subscriptions.length > 0 || splitNumber)) {
        const leadEnd = styled ? parts.slice(0, -1).reduce((sum, part) => sum + part.text.length, 0) : tokenEnd
        // The separating space ends the lead; a button whose label starts with one pads it again.
        const tailStart = leadEnd + (text.slice(leadEnd).length - text.slice(leadEnd).trimStart().length)
        const lead = sliceParts(parts, 0, tailStart)
        const tail = sliceParts(parts, tailStart, text.length)
        const tailText = tail.map(part => part.text).join('') || ' '
        const leadText = <Text bold={bold || undefined} weight={bold ? 'bold' : undefined} hover={cue}>
          {followedParts(lead, subscriptions, tokenStart, tokenEnd, 0, dim)}
        </Text>
        const button = <Button key={key} plain label={tailText} dimColor={dim || undefined} hover={cue} onPress={onPress}>
          {(!hover.scope?.startsWith('row:') || subscriptions.length > 0) && <Text bold={bold || undefined} weight={bold ? 'bold' : undefined} wrap={wrap} hover={cue}>
            {followedParts(tail, subscriptions, tokenStart, tokenEnd, tailStart, dim)}
          </Text>}
        </Button>
        return <Box key={`${key}:styled`} flexDirection="row" flexShrink={1} minWidth={0}>
          {leadText}
          <Box flexShrink={1} minWidth={0}>{button}</Box>
        </Box>
      }
      const button = <Button key={key} plain label={text} dimColor={dim || undefined} hover={cue} onPress={onPress}>
        {(parts.some(part => part.hover) || !hover.scope?.startsWith('row:') || subscriptions.length > 0) && <Text bold={bold || undefined} weight={bold ? 'bold' : undefined} wrap={wrap} hover={cue}>
          {followedParts(parts, subscriptions, tokenStart, tokenEnd, 0, dim)}
        </Text>}
      </Button>
      // Graphical surfaces lay rows out as flex items: let the row shrink so its label wraps.
      return terminal ? button : <Box key={`${key}:shrink`} flexShrink={1} minWidth={0}>{button}</Box>
    }
    const coloredMember = (
      kind: 'exchange' | 'item' | 'turn-item',
      id: string,
      memberNodes: string[] | undefined,
      label: string | LabelPart[],
      onPress: () => void,
      dim: boolean,
      hover: TextHoverProps,
      subscriptions: Follow[] = [],
      columns = width,
      actions: { key: string; start: number; end: number; onPress: () => void; hover: TextHoverProps }[] = [],
    ) => {
      const nodes = (memberNodes ?? []).flatMap(id => {
        const node = l.tree.find(candidate => candidate.id === id)
        return node ? [node] : []
      })
      const memberId = kind === 'exchange' ? id.replace(/^x:/, '')
        : kind === 'item' ? id.replace(/^ask:/, '').replace(/^closed:/, '').replace(/:text$/, '')
          : id.replace(/^turn-item:\d+:\d+:/, '').replace(/:event:\d+$/, '')
      const stripeKey = (nodeId: string) => `node-member:${nodeId}:${kind}:${encodeURIComponent(memberId)}`
      const branchNodes = [...new Map(nodes.map(node => {
        let branch = node
        while (branch.parent) branch = l.tree.find(candidate => candidate.id === branch.parent) ?? branch
        return [branch.id, branch] as const
      })).values()]
      const branchHover = (content: JSX.Element) => branchNodes.reduceRight<JSX.Element>((child, branch) => <Box
        key={`node-branch-member:${branch.id}:${kind}:${encodeURIComponent(memberId)}`}
        flexDirection="row" flexShrink={1} minWidth={0}
        hover={{ scope: nodeScope(branch.id), backgroundColor: branch.color.bg }}>{child}</Box>, content)
      if (terminal && kind === 'item' && (typeof label === 'string' ? label : label.map(part => part.text).join('')).includes('\n')) {
        const parts = typeof label === 'string' ? [{ text: label }] : label
        const text = parts.map(part => part.text).join('')
        const cue = nodes.length ? { ...hover, backgroundColor: nodes[0]!.color.bg } : { ...hover, underline: true }
        const content = <Text hover={cue}>{followedParts(parts, subscriptions, 0, text.indexOf(' '), 0, dim)}</Text>
        const scoped = [...branchNodes, ...nodes].reduceRight<JSX.Element>((child, node) => <Text
          hover={{ scope: nodeScope(node.id), backgroundColor: node.color.bg }}>{child}</Text>, content)
        return <Button key={id} plain label={text} dimColor={dim || undefined} hover={cue} onPress={onPress}>{scoped}</Button>
      }
      if (terminal && kind === 'exchange') {
        // Keep a single hit target and never pad into the reserved terminal column.
        // Each physical line retains node and branch hover scopes without adding width.
        const parts = typeof label === 'string' ? [{ text: label }] : label
        const text = parts.map(part => part.text).join('')
        const lines = text.split('\n')
        const cue = nodes.length ? { ...hover, backgroundColor: nodes[0]!.color.bg } : { ...hover, underline: true }
        return branchHover(<Button key={id} plain label={text} dimColor={dim || undefined} hover={cue} onPress={onPress}>
          {lines.map((line, lineIndex) => {
            const first = /\S+/.exec(line)
            const tokenStart = first?.index ?? line.length
            const tokenEnd = first ? tokenStart + first[0].length : tokenStart
            const offset = lines.slice(0, lineIndex).reduce((sum, previous) => sum + previous.length + 1, 0)
            const lineParts = sliceParts(parts, offset, offset + line.length)
            const stripeText = nodes.length ? nodes.map((node, index) => {
              const chars = [...line]
              const start = chars.slice(0, Math.floor(chars.length * index / nodes.length)).join('').length
              const end = chars.slice(0, Math.floor(chars.length * (index + 1) / nodes.length)).join('').length
              return <Text key={`${stripeKey(node.id)}${lineIndex ? `:${lineIndex}` : ''}`}
                hover={{ scope: nodeScope(node.id), backgroundColor: node.color.bg }}>
                <Text hover={{ scope: hover.scope, backgroundColor: node.color.bg }}>
                  {followedParts(sliceParts(lineParts, start, end), subscriptions, tokenStart, tokenEnd, start, dim)}
                </Text>
              </Text>
            }) : followedParts(lineParts, subscriptions, tokenStart, tokenEnd, 0, dim)
            const scoped = branchNodes.reduceRight<JSX.Element | JSX.Element[]>((child, branch) => <Text
              key={`node-branch-member:${branch.id}:${kind}:${encodeURIComponent(memberId)}:${lineIndex}`}
              hover={{ scope: nodeScope(branch.id), backgroundColor: branch.color.bg }}>{child}</Text>, <Text>{stripeText}</Text>)
            return <Text key={String(lineIndex)} hover={cue}>{lineIndex > 0 ? '\n' : ''}{scoped}</Text>
          })}
        </Button>)
      }
      const fallback = row(id, label, onPress, dim, hover, subscriptions, columns)
      if (nodes.length === 0) return fallback
      const rowScope: TextHoverProps = { scope: hover.scope ?? `row:${encodeURI(id)}` }
      if (!terminal) {
        const content = row(id, label, onPress, dim, { ...rowScope, backgroundColor: nodes[0]!.color.bg }, subscriptions, columns)
        // No per-node stripe padding on desktop: every node's hover box spans the row from the same edge.
        const striped = nodes.reduceRight<JSX.Element>((child, node) => <Box
          key={stripeKey(node.id)} flexDirection="row"
          flexShrink={1} minWidth={0} hover={{ scope: nodeScope(node.id), backgroundColor: node.color.bg }}>
          <Box flexDirection="row" flexShrink={1} minWidth={0}
            hover={{ scope: rowScope.scope, backgroundColor: node.color.bg }}>{child}</Box>
        </Box>, content)
        return branchHover(striped)
      }
      const parts = labelParts(label, columns, true)
      const sourceText = parts.map(part => part.text).join('')
      const text = sourceText.padEnd(columns)
      const segmentWidth = Math.floor(columns / nodes.length)
      const first = /\S+/.exec(sourceText)
      const tokenStart = first?.index ?? sourceText.length
      const tokenEnd = first ? tokenStart + first[0].length : tokenStart
      const paddedParts = sourceText.length < columns ? [...parts, { text: ' '.repeat(columns - sourceText.length) }] : parts
      const actionParts = new Map<string, number>()
      const follow = (from: number, to: number, key: string | undefined, node: TreeNode) => <Text key={key}
        hover={{ scope: rowScope.scope, backgroundColor: node.color.bg }}>
        {followedParts(sliceParts(paddedParts, from, to), subscriptions, tokenStart, tokenEnd, from, dim)}
      </Text>
      const striped = <Box key={`${id}:stripes`} flexDirection="row">
        {nodes.map((node, index) => {
          const start = index * segmentWidth
          const end = index === nodes.length - 1 ? columns : start + segmentWidth
          const pieces: JSX.Element[] = []
          let cursor = start
          for (const action of actions) {
            const actionStart = Math.max(cursor, start, action.start)
            const actionEnd = Math.min(end, action.end)
            if (actionStart >= actionEnd) continue
            if (cursor < actionStart) pieces.push(follow(cursor, actionStart, `text:${cursor}`, node))
            const part = actionParts.get(action.key) ?? 0
            actionParts.set(action.key, part + 1)
            const key = part === 0 ? action.key : `${action.key}:segment:${part}`
            pieces.push(<Button key={key} plain label={text.slice(actionStart, actionEnd)}
              hover={{ ...rowScope, backgroundColor: node.color.bg }} dimColor={dim || undefined} onPress={action.onPress}>
              <Text hover={{ ...rowScope, backgroundColor: node.color.bg }}>
                {followedParts(sliceParts(paddedParts, actionStart, actionEnd), subscriptions, tokenStart, tokenEnd, actionStart, dim)}
              </Text>
            </Button>)
            cursor = actionEnd
          }
          if (cursor < end) pieces.push(follow(cursor, end, `text:${cursor}`, node))
          return <Box key={stripeKey(node.id)} width={end - start}
            flexDirection="row" hover={{ scope: nodeScope(node.id), backgroundColor: node.color.bg }}>
            {pieces}
          </Box>
        })}
      </Box>
      return branchHover(striped)
    }

    const exchanges = allExchanges
    const semanticKey = (kind: 'item' | 'exchange', id: string, nodeId?: string) =>
      nodeId ? `semantic-member:${kind}:${id}:${nodeId}` : `semantic-untagged-member:${kind}:${id}`
    const pivotTo = async (targetView: 'semantic' | 'chrono' | 'provenance', targetKey: string, n?: number, itemId?: string, owns = () => true) => {
      pivotTarget = targetKey
      if (targetView === 'semantic' && itemId) {
        await update($, semanticMembers, () => 'items')
        await update($, search, () => '')
        const itemNodes = l.items?.find(item => item.id === itemId)?.nodes ?? []
        const visibleAncestors = new Set(itemNodes)
        for (const nodeId of itemNodes) {
          let parent = l.tree.find(node => node.id === nodeId)?.parent ?? null
          while (parent) {
            visibleAncestors.add(parent)
            parent = l.tree.find(node => node.id === parent)?.parent ?? null
          }
        }
        await update($, collapsedNodes, list => list.filter(id => !visibleAncestors.has(id)))
      }
      if (targetView === 'provenance' && itemId) {
        const ancestors: string[] = []
        let parent = l.provenance.find(row => row.id === itemId)?.parent ?? null
        while (parent) {
          ancestors.push(parent)
          parent = l.provenance.find(row => row.id === parent)?.parent ?? null
        }
        await update($, provenanceStates, states => ({ ...states, ...Object.fromEntries(ancestors.map(id => [id, true])) }))
        await update($, search, () => '')
      }
      if (targetView === 'chrono' && n !== undefined) {
        revealThreadExchange(n, l)
        const thread = l.threads.find(thread => thread.exchanges.some(exchange => exchange.n === n))
        if (thread) {
          const first = String(thread.exchanges[0]!.n)
          await update($, threadStates, states => ({ ...(states ?? {}), [first]: true }))
        }
        await update($, search, () => '')
      }
      const pivotLedger = currentLedger ?? l
      if (targetView === 'chrono' && itemId && pivotLedger.closed.some(item => item.id === itemId)) {
        const sorted = [...pivotLedger.closed].sort(archivedOrder)
        const index = sorted.findIndex(item => item.id === itemId)
        if (index >= 0) closedLimit = Math.max(closedLimit, archivedPageLimit(index, sorted.length))
        await update($, toggled, list => [...new Set([...list, 0])])
      }
      if (owns()) await update($, view, current => owns() ? targetView : current)
    }
    const viewSwitch = <Box key="view-switch" flexDirection="row" flexWrap="wrap" columnGap={1}>
      <Button key="view-semantic" label={paneView === 'semantic' ? `● ${VIEW_GLYPHS.semantic} semantic` : `${VIEW_GLYPHS.semantic} semantic`}
        onPress={() => update($, view, () => 'semantic')} />
      <Button key="view-chrono" label={paneView === 'chrono' ? `● ${VIEW_GLYPHS.chrono} chrono` : `${VIEW_GLYPHS.chrono} chrono`}
        onPress={() => update($, view, () => 'chrono')} />
      <Button key="view-provenance" label={paneView === 'provenance' ? `● ${VIEW_GLYPHS.provenance} provenance` : `${VIEW_GLYPHS.provenance} provenance`}
        onPress={() => update($, view, () => 'provenance')} />
      <Button key="view-priority" label={paneView === 'priority' ? `● ${VIEW_GLYPHS.priority} priority` : `${VIEW_GLYPHS.priority} priority`}
        onPress={() => update($, view, () => 'priority')} />
      <Button key="view-lab" label={paneView === 'lab' ? `● ${VIEW_GLYPHS.lab} lab` : `${VIEW_GLYPHS.lab} lab`}
        onPress={() => update($, view, () => 'lab')} />
    </Box>
    // The node's tinted text colour, as the semantic tab draws it; fg is for text on its chip.
    const topicText = (node: TreeNode) => node.color.text ?? node.color.fg
    const miniMap = <Box key="chrono-minimap" flexDirection="column">
      <Button key="chrono-minimap-toggle" plain label={`${topicsExpanded ? '▼' : '▶'} Topics (${l.tree.length})`}
        onPress={() => update($, minimapOpen, value => !value)} />
      {topicsExpanded && l.tree.filter(node => node.parent === null).map(branch => {
        const children = l.tree.filter(node => node.parent === branch.id)
        return <Box key={`chrono-minimap-branch:${branch.id}`} flexDirection="row" flexWrap="wrap">
          <Text key={`chrono-minimap-node:${branch.id}`} weight="bold" color={topicText(branch)}
            hover={{ scope: nodeScope(branch.id), inverse: true }}>{branch.label}</Text>
          {children.flatMap((child, index) => [
            <Text key={`chrono-minimap-separator:${child.id}`} dimColor>{`${index === 0 ? ' ' : ' · '}`}</Text>,
            <Text key={`chrono-minimap-node:${child.id}`} weight="bold" color={topicText(child)}
              hover={{ scope: nodeScope(child.id), inverse: true }}>{child.label}</Text>,
            ...l.tree.filter(node => node.parent === child.id).map(grandchild => <Text key={`chrono-minimap-node:${grandchild.id}`}
              weight="bold" color={topicText(grandchild)} hover={{ scope: nodeScope(grandchild.id), inverse: true }}>
              {` (${grandchild.label})`}
            </Text>),
          ])}
        </Box>
      })}
    </Box>
    const notes = l.anomalies.filter(anomaly => anomaly.kind === 'breadth' || anomaly.kind === 'tree-depth')
    const descendantIds = (node: TreeNode) => new Set(l.tree.filter(candidate =>
      candidate.id === node.id || isDescendant(l.tree, candidate, node.id)).map(candidate => candidate.id))
    const nodeCounts = (node: TreeNode) => {
      const descendants = descendantIds(node)
      return {
        exchanges: exchanges.filter(exchange => exchangeMatchesFilter(exchange) &&
          exchange.nodes?.some(id => descendants.has(id))).length,
        items: (l.items ?? []).filter(item => itemMatchesFilter(item) &&
          item.nodes?.some(id => descendants.has(id))).length,
      }
    }
    const nodeRollup = (node: TreeNode) => {
      const descendants = descendantIds(node)
      const items = (l.items ?? []).filter(item => itemMatchesFilter(item) &&
        item.nodes?.some(id => descendants.has(id)))
      const open = stateFilter === 'closed' ? '○ 0 ↩ 0' : `○ ${node.signals.owed} ↩ ${node.signals.waiting}`
      const closed = stateFilter === 'open' ? '' : [
        ...([['done', '✓'], ['dropped', '✗']] as const).flatMap(([state, glyph]) => {
          const count = items.filter(item => item.on === state).length
          return count > 0 ? [`${glyph}${count}`] : []
        }),
      ].join(' ')
      return `${open}${closed ? ` ${closed}` : ''}`
    }
    // Compact member controls: one dim glyph each, at the end of the member's row.
    const stateFilterControl = <Box key="state-filter-control" flexDirection="row" columnGap={1}>
      {(['all', 'open', 'closed'] as const).map(state => <Button key={`state-filter:${state}`}
        label={stateFilter === state ? `● ${state}` : state}
        onPress={() => update($, itemStateFilter, () => state)} />)}
    </Box>
    const memberControlsWidth = (kind: 'exchange' | 'item') => kind === 'item' ? 6 : 4
    const memberControls = (kind: 'exchange' | 'item', id: string, pivot: () => Promise<void>) => {
      const moveKey = `${kind}:${id}`
      return <Box key={`semantic-actions:${kind}:${id}`} flexDirection="row" columnGap={1} flexShrink={0}>
        <Button key={`pivot:${kind}:${id}`} plain dimColor label={VIEW_GLYPHS.chrono} onPress={pivot} />
        {kind === 'item' && <Button key={`pivot:provenance:item:${id}`} plain dimColor label={VIEW_GLYPHS.provenance}
          onPress={() => pivotTo('provenance', `provenance:item:${id}`, undefined, id)} />}
        {Input && <Button key={`tree-move-open:${moveKey}`} plain dimColor label="⇢" onPress={() => {
          if (movingMembers.has(moveKey)) movingMembers.delete(moveKey)
          else movingMembers.add(moveKey)
          $.ui.invalidate('ui.render')
        }} />}
      </Box>
    }
    const memberMoveInput = (kind: 'exchange' | 'item', id: string, nodes: string[], memberRef = id) =>
      Input && movingMembers.has(`${kind}:${id}`) && <Input key={`tree-move:${kind}:${id}`} placeholder="add to node id · -id to remove · - to clear"
        onSubmit={async (value: string) => {
          movingMembers.delete(`${kind}:${id}`)
          await placeMember($, kind, memberRef, nodes, value.trim())
        }} />
    // Semantic indentation: two columns per tree level; members sit one level under their node.
    const SEMANTIC_INDENT = 2
    const semanticExchange = (exchange: Exchange, nodeId?: string, indent = SEMANTIC_INDENT) => {
      const key = semanticKey('exchange', String(exchange.n), nodeId)
      const controlId = nodeId && nodeId !== exchange.nodes?.[0] ? `${exchange.n}:${nodeId}` : String(exchange.n)
      // Members wear their node's colour on their leading token (the node they are listed under).
      const nodeText = l.tree.find(node => node.id === nodeId)?.color.text
      const rawLabel: LabelPart[] = [
        { text: `#${exchange.n}`, color: nodeText, bold: nodeText ? true : undefined },
        { text: ` ${terminal ? exchangeText(exchange) : exchange.pending ? exchange.promptText ?? '' : exchange.gist}` },
      ]
      const columns = Math.max(1, width - indent - memberControlsWidth('exchange') - 1)
      const expanded = clipLabel(rawLabel.map(part => part.text).join(''), columns)
      const label = clippedParts(rawLabel, expanded)
      const target = `x:${exchange.n}`
      return <Box key={key} flexDirection="column" paddingLeft={indent}>
        <Box key={`${key}:row`} flexDirection="row" columnGap={1}>
          {coloredMember('exchange', key, exchange.nodes, label, () => pivotTo('chrono', target, exchange.n), exchange.pending === true,
            { scope: key }, [], Math.max(1, width - indent - memberControlsWidth('exchange')))}
          {memberControls('exchange', controlId, () => pivotTo('chrono', target, exchange.n))}
        </Box>
        {memberMoveInput('exchange', controlId, exchange.nodes ?? [], String(exchange.n))}
      </Box>
    }
    const semanticItem = (item: SnapshotItem, nodeId?: string, indent = SEMANTIC_INDENT) => {
      const key = semanticKey('item', item.id, nodeId)
      const controlId = nodeId && nodeId !== item.nodes?.[0] ? `${item.id}:${nodeId}` : item.id
      const archived = item.on === 'done' || item.on === 'dropped'
      const target = archived ? `closed:${item.id}:text` : `ask:${item.id}`
      const count = item.events?.length ?? 0
      const nodeText = l.tree.find(node => node.id === nodeId)?.color.text
      const rawLabel: LabelPart[] = [
        { text: `${STATE_GLYPHS[item.on]} `, color: STATE_COLORS[item.on], bold: item.on === 'user' },
        { text: item.id, color: nodeText, bold: nodeText ? true : undefined },
        { text: ` #${item.n} ×${count} ` }, { text: item.text },
      ]
      const label = labelParts(rawLabel, Math.max(1, width - indent - memberControlsWidth('item') - 1), terminal)
      return <Box key={key} flexDirection="column" paddingLeft={indent}>
        <Box flexDirection="row" columnGap={1}>
          {coloredMember('item', key, item.nodes, label, () => pivotTo('chrono', target, item.n, item.id), archived,
            { scope: `item:${item.id}` }, itemFollow(item.id), Math.max(1, width - indent - memberControlsWidth('item')))}
          {memberControls('item', controlId, () => pivotTo('chrono', target, item.n, item.id))}
        </Box>
        {memberMoveInput('item', controlId, item.nodes ?? [], item.id)}
      </Box>
    }
    const renderSemantic = () => {
      const hiddenByCollapse = (node: TreeNode) => {
        let parent = node.parent
        while (parent) {
          if (collapsed.includes(parent)) return true
          parent = l.tree.find(candidate => candidate.id === parent)?.parent ?? null
        }
        return false
      }
      const memberIndent = (node: TreeNode) => node.depth * SEMANTIC_INDENT
      const membersOf = (node: TreeNode) => memberKind === 'exchanges'
        ? exchanges.filter(exchange => exchangeMatchesFilter(exchange) && exchange.nodes?.includes(node.id)) : (l.items ?? []).filter(item => itemMatchesFilter(item) && item.nodes?.includes(node.id))
      const listForNode = (node: TreeNode) => memberKind === 'exchanges'
        ? exchanges.filter(exchange => exchangeMatchesFilter(exchange) && exchange.nodes?.includes(node.id)).map(exchange => semanticExchange(exchange, node.id, memberIndent(node)))
        : (l.items ?? []).filter(item => itemMatchesFilter(item) && item.nodes?.includes(node.id)).map(item => semanticItem(item, node.id, memberIndent(node)))
      // Depth-first order: parents before their children, siblings in tree order (l.tree is creation order).
      const ordered: TreeNode[] = []
      const placeChildren = (parent: string | null) => {
        for (const node of l.tree) if ((node.parent ?? null) === parent && !ordered.includes(node)) { ordered.push(node); placeChildren(node.id) }
      }
      placeChildren(null)
      for (const node of l.tree) if (!ordered.includes(node)) { ordered.push(node); placeChildren(node.id) }
      const hasChildren = (node: TreeNode) => l.tree.some(candidate => candidate.parent === node.id)
      const allNodeIds = l.tree.map(node => node.id)
      const untaggedExchanges = exchanges.filter(exchange => exchangeMatchesFilter(exchange) && !exchange.nodes?.length)
      const untaggedItems = (l.items ?? []).filter(item => itemMatchesFilter(item) && !item.nodes?.length)
      const anomalyNotes = notes.map(anomaly => <Text key={`tree-note:${anomaly.kind}`} dimColor>{anomaly.detail}</Text>)
      return <Box flexDirection="column">
        {staleBanner}
        {l.title && <Text weight="bold">{rowLabel(l.title)}</Text>}
        {viewSwitch}
        <Text dimColor>{`${l.count} exchanges · ${threadCount} · ${l.tree.length} nodes`}</Text>
        {anomalyNotes}
        {Input && <Input key="tree-edit" placeholder="add id=Label / rename id=Label" onSubmit={(value: string) => editTree($, value)} />}
        {Input && <Input key="search" placeholder="search…" value={query}
          onInput={(value: string) => void searchItems($, value)} onSubmit={(value: string) => void searchItems($, value)} />}
        <Box flexDirection="row" columnGap={1}>
          <Button key="semantic-exchanges" label={memberKind === 'exchanges' ? '● exchanges' : 'exchanges'}
            onPress={() => update($, semanticMembers, () => 'exchanges')} />
          <Button key="semantic-items" label={memberKind === 'items' ? '● items' : 'items'}
            onPress={() => update($, semanticMembers, () => 'items')} />
        </Box>
        {stateFilterControl}
        <Box key="semantic-tree-controls" flexDirection="row" columnGap={1}>
          <Button key="semantic-expand-all" label="▼ all" onPress={async () => {
            await update($, collapsedNodes, () => [])
            await update($, semanticTreeOnly, () => false)
          }} />
          <Button key="semantic-collapse-all" label="▶ all" onPress={() => update($, collapsedNodes, () => allNodeIds)} />
          <Button key="semantic-expand-level" label="+1 level" onPress={() => update($, collapsedNodes, list =>
            // Open every collapsed node that is currently visible: the shown depth grows by one.
            list.filter(id => { const node = l.tree.find(candidate => candidate.id === id); return node ? hiddenByCollapse(node) : false }))} />
          <Button key="semantic-tree-only" label={treeOnly ? '● tree only' : 'tree only'} onPress={async () => {
            if (!treeOnly) await update($, collapsedNodes, () => [])
            await update($, semanticTreeOnly, () => !treeOnly)
          }} />
        </Box>
        {ordered.filter(node => !hiddenByCollapse(node)).map(node => {
          const counts = nodeCounts(node)
          const isCollapsed = collapsed.includes(node.id)
          const indent = (node.depth - 1) * SEMANTIC_INDENT
          const expandable = hasChildren(node) || (!treeOnly && membersOf(node).length > 0)
          const related = l.links.filter(link => link.node === node.id || link.other === node.id)
            .map(link => l.tree.find(other => other.id === (link.node === node.id ? link.other : link.node))?.label).filter(Boolean)
          const countText = `${nodeRollup(node)} · ${counts.exchanges} exchanges · ${counts.items} items`
          // One row: disclosure glyph, label, counts. The label gives way first.
          const labelWidth = Math.max(1, width - indent - 2 - 1 - [...countText].length - (related.length > 0 ? 0 : 0))
          const label = rowLabel(node.label, labelWidth)
          return <Box key={`semantic-node-block:${node.id}`} flexDirection="column">
            <Box key={`semantic-node-header:${node.id}`} flexDirection="row" paddingLeft={indent}>
              {expandable
                ? <Button key={`semantic-expand:${node.id}`} plain label={isCollapsed ? '▶' : '▼'}
                    onPress={() => update($, collapsedNodes, list => list.includes(node.id)
                      ? list.filter(id => id !== node.id) : [...list, node.id])} />
                : <Text> </Text>}
              <Text> </Text>
              <Button key={`semantic-node:${node.id}`} plain label={label} hover={{ scope: nodeScope(node.id), backgroundColor: node.color.bg }}
                onPress={() => update($, collapsedNodes, list => list.includes(node.id)
                  ? list.filter(id => id !== node.id) : [...list, node.id])}>
                <Text color={node.color.text ?? node.color.fg} weight="bold">{label}</Text>
              </Button>
              <Text> </Text>
              <Text key={`semantic-count:${node.id}`} dimColor wrap="truncate-end">{countText}</Text>
            </Box>
            {related.length > 0 && !isCollapsed && <Text dimColor wrap="truncate-end">{`${' '.repeat(indent + 2)}↔ ${related.join(', ')}`}</Text>}
            {!isCollapsed && !treeOnly && listForNode(node)}
          </Box>
        })}
        <Box key="semantic-untagged" flexDirection="column">
          <Text dimColor>{`untagged · ${l.untagged.exchanges} exchanges · ${l.untagged.items} items`}</Text>
          {memberKind === 'exchanges' ? untaggedExchanges.map(exchange => semanticExchange(exchange))
            : untaggedItems.map(item => semanticItem(item))}
        </Box>
        {recapSection}
        {pendingCount > 0 && !backfillRunning && <Button key="backfill" label={`Backfill ${pendingCount} pending (Haiku)`} onPress={() => backfill($)} />}
      </Box>
    }

    const renderProvenance = () => {
      const byId = new Map(l.provenance.map(row => [row.id, row]))
      const itemsById = new Map((l.items ?? []).map(item => [item.id, item]))
      const active = (row: ProvenanceRow) => row.rollup.open + row.rollup.working + row.rollup.waiting > 0
      const matchesFilter = (row: ProvenanceRow) => stateFilter === 'all' ||
        (stateFilter === 'open' ? active(row) : row.rollup.closed > 0)
      const matchedItems = query ? filterLedger(l, query) : null
      const matchedIds = matchedItems ? new Set([...matchedItems.open, ...matchedItems.closed].map(item => item.id)) : null
      const visible = new Set<string>()
      for (const row of l.provenance) {
        if (query) {
          if (!matchedIds!.has(row.id) || !matchesFilter(row)) continue
          let parent: string | null = row.id
          while (parent) {
            const ancestor = byId.get(parent)
            if (!ancestor || !matchesFilter(ancestor)) break
            visible.add(parent)
            parent = ancestor.parent
          }
        } else if (matchesFilter(row)) visible.add(row.id)
      }
      const childrenOf = (row: ProvenanceRow) => [...row.children, ...row.absorbed]
        .filter(id => visible.has(id) && byId.has(id))
      const expandedByDefault = (row: ProvenanceRow) => row.children.some(id => {
        const child = byId.get(id)
        return child !== undefined && active(child)
      })
      const rowHasVisibleDescendant = (row: ProvenanceRow): boolean => childrenOf(row).some(id => {
        const child = byId.get(id)!
        return visible.has(id) && (matchedIds?.has(child.id) === true || rowHasVisibleDescendant(child))
      })
      const renderRow = (id: string, ancestorLast: boolean[], isLast: boolean): JSX.Element[] => {
        const row = byId.get(id)
        const item = itemsById.get(id)
        if (!row || !item || !visible.has(id)) return []
        const children = childrenOf(row)
        const explicitlyExpanded = provenanceState[id]
        const expanded = query && rowHasVisibleDescendant(row)
          ? true : explicitlyExpanded ?? expandedByDefault(row)
        // A child's connector sits under its parent's state glyph, after the parent's two-column toggle
        // gutter; each ancestor below the root adds a four-column rail. The row's own toggle follows.
        const prefix = row.depth === 0 ? '' : `  ${ancestorLast.map(last => last ? '    ' : '│   ').join('')}${isLast ? '└ ' : '├ '}`
        const absorbed = row.parent !== null && byId.get(row.parent)?.absorbed.includes(row.id) === true
        const relation = row.rel ? ` (${row.rel})` : ''
        const label: LabelPart[] = absorbed
          ? [{ text: '← absorbed: ' },
            { text: `${STATE_GLYPHS[item.on]} `, color: STATE_COLORS[item.on], bold: item.on === 'user' },
            { text: `${item.id} #${item.n} ×${row.size}` }]
          : [{ text: `${STATE_GLYPHS[item.on]} `, color: STATE_COLORS[item.on], bold: item.on === 'user' },
            { text: `${item.id} #${item.n} ×${row.size}${relation}` }]
        const key = `provenance:item:${row.id}`
        const archived = item.on === 'done' || item.on === 'dropped'
        const hasChildren = row.children.length + row.absorbed.length > 0
        const rollupText = hasChildren
          ? `${([['open', '○'], ['working', '◐'], ['waiting', '↩'], ['closed', '✓']] as const)
            .flatMap(([state, glyph]) => row.rollup[state] > 0 ? [`${glyph}${row.rollup[state]}`] : []).join(' ')}` +
            `${row.rollup.lastActive === null ? '' : ` · last #${row.rollup.lastActive}`}`
          : ''
        const shownRollup = rollupText && terminal ? clip(rollupText, Math.max(1, width - 4)) : rollupText
        const rollupWidth = shownRollup ? [...shownRollup].length : 0
        const rowWidth = Math.max(1, width - prefix.length - 2 - (rollupWidth ? rollupWidth + 1 : 0))
        const rowElement = <Box key={`${key}:line`} flexDirection="row" flexWrap="wrap" columnGap={rollupWidth ? 1 : 0}>
          {prefix && <Text key={`provenance-rails:${row.id}`}>{prefix}</Text>}
          <Box key={`provenance-gutter:${row.id}`} width={2} flexShrink={0} flexDirection="row">
            {children.length > 0
              ? <Button key={`provenance-${expanded ? 'collapse' : 'expand'}:${row.id}`} plain
                  label={expanded ? '▼' : '▶'}
                  onPress={() => update($, provenanceStates, states => ({ ...states, [row.id]: !expanded }))} />
              : <Text>{' '}</Text>}
            <Text>{' '}</Text>
          </Box>
          {coloredMember('item', key, item.nodes, label, () => inspectItem($, row.id), absorbed || archived,
            { scope: `item:${row.id}` }, itemFollow(row.id), rowWidth,
            [{ key, start: 0, end: rowWidth, onPress: () => inspectItem($, row.id), hover: { scope: `item:${row.id}` } }])}
          {shownRollup && <Text key={`provenance-rollup:${row.id}`} dimColor>{shownRollup}</Text>}
        </Box>
        return [<Box key={`${key}:block`} flexDirection="column">
          {rowElement}{itemInspector(row.id, <></>)}
          {expanded && children.flatMap((childId, index) => renderRow(childId,
            row.depth === 0 ? [] : [...ancestorLast, isLast], index === children.length - 1))}
        </Box>]
      }
      const roots = l.provenance.filter(row => row.parent === null && visible.has(row.id))
      return <Box flexDirection="column">
        {staleBanner}
        {l.title && <Text weight="bold">{rowLabel(l.title)}</Text>}
        {viewSwitch}
        <Text dimColor>{`${l.count} exchanges · ${threadCount} · ${l.provenance.length} items`}</Text>
        {Input && <Input key="search" placeholder="search…" value={query}
          onInput={(value: string) => void searchItems($, value)} onSubmit={(value: string) => void searchItems($, value)} />}
        {stateFilterControl}
        {roots.flatMap((row, index) => renderRow(row.id, [], index === roots.length - 1))}
        {roots.length === 0 && <Text dimColor>{query ? 'No matching provenance items.' : 'No provenance items.'}</Text>}
        {recapSection}
        {pendingCount > 0 && !backfillRunning && <Button key="backfill" label={`Backfill ${pendingCount} pending (Haiku)`} onPress={() => backfill($)} />}
      </Box>
    }

    perf.add('prep', performance.now() - prepStart)
    if (paneView === 'priority') return perf.timeAsync('plot', async () => {
      const metric = await read($, priorityMetric)
      const points = priorityPoints(l.items ?? [], Math.max(0, ...allExchanges.map(exchange => exchange.n)), 20, metric)
      const openPriorityItem = async (id: string, owns: () => boolean) => {
        const ledger = currentLedger ?? l
        const item = ledger.items?.find(item => item.id === id)
        if (!item || !owns()) return
        await revealBandNode($, item.nodes?.[0])
        const target = ledger.closed.some(closed => closed.id === id) ? `closed:${id}` : `ask:${id}`
        if (!(await read($, inspected)).includes(id) && owns())
          await update($, inspected, ids => owns() && !ids.includes(id) ? [...ids, id] : ids)
        if (!owns()) return
        await pivotTo('chrono', target, item.n, id, owns)
      }
      // One Image: the host caps it at 255 columns, and a wider pane just gets a plot that stops there.
      const columns = Math.max(1, Math.min(255, width))
      const rows = Math.max(12, Math.min(40, Math.round(e.props.scroll.bodyRows * 0.5)))
      const pixelWidth = columns * 8, pixelHeight = rows * 16
      plotLocations = plotLayout(points, pixelWidth, pixelHeight)
      if (!points.some(point => point.id === plotHover)) plotHover = undefined
      plotPivot = openPriorityItem
      const hovered = points.find(point => point.id === plotHover)
      const hoveredItem = l.items?.find(item => item.id === plotHover)
      const rgba = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).concat(255) as unknown as readonly [number, number, number, number]
      const colors = { agent: rgba(STATE_COLORS.agent!), working: rgba(STATE_COLORS.working!), user: rgba(STATE_COLORS.user!) }
      // Every changed selection also changes the caption and bold row, so it needs a render
      // anyway. Reuse the base raster rather than sending a second image payload via blit.
      const pixels = Image ? perf.time('raster', () => plotRaster.render(points, pixelWidth, pixelHeight, colors, metric, plotHover)) : undefined
      if (pixels && plotImage?.pixels !== pixels) plotImage = { pixels, rgba: (pixels as Uint8Array & { toBase64(): string }).toBase64() }
      const plot = Image && <Image key="priority-plot" columns={columns} rows={rows} alt={`priority plot of ${points.length} open items`}
        source={{ rgba: plotImage!.rgba, width: pixelWidth, height: pixelHeight }} />
      return <Box flexDirection="column">
        {staleBanner}
        {l.title && <Text weight="bold">{rowLabel(l.title)}</Text>}
        {viewSwitch}
        <Box key="priority-metrics" flexDirection="row" columnGap={1}>
          {(['events', 'exchanges', 'family', 'lifetime'] as EffortMetric[]).map(choice =>
            <Button key={`priority-metric:${choice}`} label={`${choice === metric ? '● ' : ''}${choice}`}
              onPress={() => update($, priorityMetric, () => choice)} />)}
        </Box>
        <Text key="priority-header" dimColor>{`${points.length} open · across: ${metric} · down: exchanges since touched · half-life 20`}</Text>

        <Box key="priority-plot-frame" position="relative" flexDirection="column">
          {plot}
          {plot && Client && <Box position="absolute" top={0} left={0}>
            <Client key="plot-overlay" module="./plot-pointer.tsx" width={columns} height={rows} />
          </Box>}
        </Box>
        <Box key="priority-legend" width={width} height={1}><Text wrap="truncate-end">
          {plotQuadrants.map(({ label, color }) => <Text key={`quadrant:${label}`}>
            <Text backgroundColor={`#${color.slice(0, 3).map(c => c.toString(16).padStart(2, '0')).join('')}`}> </Text>{` ${label}  `}
          </Text>)}
        </Text></Box>
        <Box key="priority-caption"><Text dimColor={!hovered}>
          {hovered && hoveredItem ? `${hovered.rank}. ` : clip('Hover over a dot to inspect · click to open', width)}
          {hovered && hoveredItem && <Text color={STATE_COLORS[hoveredItem.on]}>{STATE_GLYPHS[hoveredItem.on]}</Text>}
          {hovered && hoveredItem && clip(` ${hoveredItem.id} ×${hovered.effort} · ${hovered.age} ago · ${hovered.score.toFixed(2)} — ${hoveredItem.text.replace(/[\r\n]+/g, ' ')}`, Math.max(0, width - `${hovered.rank}. `.length - 1))}
        </Text></Box>
        <Box key="priority-rule" flexDirection="row"><Text dimColor>── </Text>{ruleFiller()}</Box>
        {points.map(point => {
          const item = l.items!.find(item => item.id === point.id)!
          return row(`priority:item:${item.id}`, [
            { text: `${point.rank}. ` },
            { text: `${STATE_GLYPHS[item.on]} `, color: STATE_COLORS[item.on], bold: item.on === 'user' },
            { text: `${item.id} ×${point.effort} · ${point.age} ago · ${point.score.toFixed(2)}` },
          ], () => {
            const press = panePressVersion
            return openPriorityItem(item.id, () => press === panePressVersion)
          }, false, { scope: `item:${item.id}` }, [], width, point.id === plotHover)
        })}
        {points.length === 0 && <Text dimColor>No open items.</Text>}
        {recapSection}
      </Box>
    })
    if (paneView === 'semantic') return perf.time('semantic', renderSemantic)
    if (paneView === 'provenance') return renderProvenance()
    if (paneView === 'lab') return <Box flexDirection="column" rowGap={1}>
      {staleBanner}
      {viewSwitch}
      {renderLab(elements, labPresses, what => {
        labPresses = [`${new Date().toLocaleTimeString()} pressed ${what}`, ...labPresses].slice(0, 6)
        $.ui.invalidate('ui.render')
      })}
    </Box>

    const gapRow = (n: number, indent: number) => {
      const label = threadGaps.get(n)
      return label && <Box key={`gap:${n}`} paddingLeft={indent}><Text dimColor>{label}</Text></Box>
    }
    return (
      <Box flexDirection="column">
        {staleBanner}
        {l.title && <Text weight="bold">{rowLabel(l.title)}</Text>}
        {viewSwitch}
        {l.tree.length > 0 && miniMap}
        <Text dimColor>
          {l.count} exchanges · {threadCount}
        </Text>
        {/* Search stays near the top: focus follows an element's position, and nothing above it changes while filtering. */}
        {Input && (
          <Input
            key="search"
            placeholder="search…"
            value={query}
            onInput={(value: string) => void searchItems($, value)}
            onSubmit={(value: string) => void searchItems($, value)}
          />
        )}
        {query && (
          <Box flexDirection="row" columnGap={1}>
            <Text color="#f9e2af" weight="bold">
              {rowLabel(`▶ FILTER "${query}" · ${searched.threads.reduce((sum, thread) => sum + thread.exchanges.length, 0)} exchanges · ${searched.open.length + searched.closed.length} items`, Math.max(0, width - 10))}
            </Text>
            <Button key="search-clear" label="clear" onPress={() => void update($, search, () => '')} />
          </Box>
        )}
        {pendingCount > 0 && !backfillRunning && <Button key="backfill" label={`Backfill ${pendingCount} pending (Haiku)`} onPress={() => backfill($)} />}
        <Text> </Text>
        <Box key="threads-header" flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Text weight="bold" wrap="truncate-end">── Threads </Text>
          <Button key="threads-section-toggle" plain label={threadsExpanded ? '▼' : '▶'}
            onPress={() => update($, threadsOpen, value => !value)} />
          {ruleFiller()}
          {query && <Text color="#f9e2af" weight="bold">{`(filtered: "${query}")`}</Text>}
          {threadsExpanded && <Button
            key="expand-all"
            label="▼"
            onPress={() => void update($, threadStates, states => ({
              ...states,
              ...Object.fromEntries(l.threads.filter(thread => !isSoloThread(thread)).map(thread => [String(thread.exchanges[0]!.n), true])),
            }))}
          />}
          {threadsExpanded && <Button
            key="collapse-all"
            label="▶"
            onPress={collapseThreads}
          />}
        </Box>
        {l.compactions.flatMap((compact, index) => compact.n === 0 ? [<Text key={`compact:${index}`} dimColor>{compactLabel(compact)}</Text>] : [])}
        {l.titles.flatMap((change, index) => change.n === 0 ? [<Text key={`title:${index}`} dimColor wrap="truncate-end">{titleLabel(change).replace(/[\r\n\t]+/g, ' ')}</Text>] : [])}
        {threadsExpanded && perf.time('threads', () => searched.threads.flatMap(thread => {
          // Folded, a thread still lights up for the topics its exchanges touch (each leaf and its
          // top-level branch, as exchange rows do), so a topic hover finds it without opening it.
          // Each scope is one nested Box, so cap them: the host refuses trees deeper than 32.
          const threadScoped = (first: number, thread: Thread, header: JSX.Element) => {
            const branches = new Map<string, TreeNode>()
            const leaves = new Map<string, { node: TreeNode; count: number }>()
            for (const id of thread.exchanges.flatMap(exchange => [...new Set(exchange.nodes ?? [])])) {
              let node = l.tree.find(candidate => candidate.id === id)
              if (!node) continue
              const leaf = leaves.get(node.id)
              leaves.set(node.id, { node, count: (leaf?.count ?? 0) + 1 })
              for (let parent = node.parent; parent;) {
                const next = l.tree.find(candidate => candidate.id === parent)
                if (!next) break
                node = next
                parent = next.parent
              }
              branches.set(node.id, node)
            }
            const ranked = [...leaves.values()].filter(leaf => !branches.has(leaf.node.id))
              .sort((a, b) => b.count - a.count).map(leaf => leaf.node)
            const nodes = [...branches.values(), ...ranked].slice(0, THREAD_SCOPE_CAP)
            return nodes.reduceRight<JSX.Element>((child, node) => <Box key={`thread-node:${first}:${node.id}`}
              flexDirection="row" flexShrink={1} minWidth={0}
              hover={{ scope: nodeScope(node.id), backgroundColor: node.color.bg }}>{child}</Box>, header)
          }
          const first = thread.exchanges[0]!.n
          const run = soloRuns.get(first)
          const solo = !!run
          const showGists = run && run.count > 1 && gistRuns[run.first]
          const name = solo && !showGists && thread.label.trim() !== '(not yet in ledger)' ? thread.label.trim() : ''
          const open = threadOpen(thread)
          const key = `thread:${first}`
          const marker = open ? '▼' : '▶'
          const numbers = span(thread)
          const age = threadLabels.get(first)
          const suffix = age ? ` ${age}` : ''
          const label = clip(thread.label.replace(/[\r\n\t]+/g, ' '), width - marker.length - numbers.length - suffix.length - 2)
          const heading = `${marker}${label ? ` ${label}` : ''} ${numbers}`
          const toggle = () => update($, threadStates, states => ({
            ...states, [String(first)]: !(states?.[String(first)] ?? thread === l.threads.at(-1)),
          }))
          const header = solo ? null : !age ? row(key, heading, toggle)
            : terminal ? <Button key={key} plain label={heading + suffix} hover={rowHover(key)} onPress={toggle}>
              <Text>{heading}<Text dimColor>{suffix}</Text></Text>
            </Button> : <Box key={`${key}:aged`} flexDirection="row">
              <Button key={key} plain label={heading} hover={rowHover(key)} onPress={toggle}><Text>{heading}</Text></Button>
              <Box flexShrink={0}><Text dimColor>{suffix}</Text></Box>
            </Box>
          // A closed thread still shows the title changes inside it, indented under its label.
          if (header && !open) return [gapRow(first, 0), threadScoped(first, thread, header), ...l.titles.flatMap((change, index) => thread.exchanges.some(exchange => exchange.n === change.n)
            ? [<Text key={`title:${index}`} dimColor wrap="truncate-end">{`${' '.repeat(terminal ? 3 : 2)}${titleLabel(change).replace(/[\r\n\t]+/g, ' ')}`}</Text>] : [])]
          const visible = visibleThreadExchanges(thread)
          const remaining = thread.exchanges.length - visible.length
          return [
            header,
            run?.first === first && run.count > 1 && <Box key={`solo-run:${first}`} flexDirection="row" columnGap={1}>
              <Text dimColor>{`≡ ${run.count} one-exchange threads${suffix}`}</Text>
              <Button key={`solo-run-toggle:${first}`} label={showGists ? 'gists' : 'names'}
                onPress={() => update($, soloRunGists, runs => ({ ...runs, [first]: !runs[first] }))} />
            </Box>,
            ...(remaining > 0 ? [
              <Button key={`thread-older:${first}`} plain
                label={`≡ ${Math.min(THREAD_PAGE, remaining)} older (${remaining} more)`}
                onPress={() => {
                  threadLimits.set(first, (threadLimits.get(first) ?? THREAD_PAGE) + THREAD_PAGE)
                  $.ui.invalidate('ui.render')
                }} />,
            ] : []),
            ...visible.flatMap(exchange => {
              const gist = exchangeText(exchange)
              const key = `x:${exchange.n}`
              const exchangeOpen = exchangeNs.includes(exchange.n)
              // The open frame's header shares its row with the one-glyph ◇ pivot and its gap.
              const jumpable = exchange.promptId != null
              const reachable = reach.reachableFrom !== null && exchange.n >= reach.reachableFrom
              const history = reach.historyThrough !== null && exchange.n <= reach.historyThrough
              const columns = Math.max(1, (exchangeOpen ? innerWidth - (terminal ? 2 : 0) : width - (solo ? 2 : 0)) - (jumpable ? jumpColumns : 0))
              // Only collapsed rows within a multi-exchange thread sit under its title text.
              const indent = exchangeOpen || solo ? 0 : terminal ? 3 : 2
              const prefix = `${' '.repeat(indent)}#${exchange.n} `
              const age = rowAge(exchange)
              const agePart = age ? `${age} · ` : ''
              const displayLabel = name && exchangeOpen ? `${name} · ${gist}` : name || gist
              const exchangeLabel = prefix + agePart + displayLabel
              const onPress = async () => {
                await update($, openExchanges, list => list.includes(exchange.n)
                  ? list.filter(n => n !== exchange.n)
                  : currentLedger?.threads.some(thread => thread.exchanges.some(e => e.n === exchange.n)) ? [...list, exchange.n] : list)
                await refreshAgeTimer($)
              }
              const subscriptions = exchangeFollow(exchange.n)
              const labelWidth = Math.max(1, columns - 1)
              const clipped = terminal ? clipLabel(exchangeLabel, labelWidth)
                : { head: clip(exchangeLabel, labelWidth), truncated: exchangeLabel.length > labelWidth }
              const ageParts = agePart ? [{ text: agePart, dim: true }] : []
              const labelParts = name && !exchangeOpen ? [{ text: prefix }, ...ageParts, { text: name, bold: true }]
                : [{ text: prefix }, ...ageParts, { text: displayLabel }]
              // Open, the terminal header wraps the whole gist; closed, it clips to one row.
              const clippedLabel = terminal && exchangeOpen ? wrappedParts(labelParts, labelWidth)
                : clippedParts(labelParts, clipped)
              const highlighted = coloredMember('exchange', key, exchange.nodes, clippedLabel, onPress, exchange.pending === true,
                  { scope: key }, subscriptions, columns,
                  [{ key, start: 0, end: columns, onPress, hover: { scope: key } }])
              const semanticTarget = semanticKey('exchange', String(exchange.n), exchange.nodes?.[0])
              const pivotButton = <Button key={`pivot:exchange:${exchange.n}`} plain dimColor label={VIEW_GLYPHS.semantic}
                onPress={() => pivotTo('semantic', semanticTarget, exchange.n)} />
              // Right-aligned like item rows' ↙p, so the jumps form one column.
              const jumpButton = jumpable && <Box key={`exchange-jump-end:${exchange.n}`} flexGrow={1} flexShrink={0} flexDirection="row" justifyContent="flex-end">
                <Button key={`exchange-jump:${exchange.n}`} plain label={JUMP_LABEL}
                  dimColor={!reachable && !history} onPress={async () => {
                  await learnDrawnReach($)
                  const target = drawnRowId(exchange.promptId!) ?? exchange.promptId!
                  if (await scrollTo($, exchange.n, target)) {
                    await learnReachable($, exchange.n)
                  } else {
                    // A failed row also invalidates older drawn evidence: transcript rows form a suffix.
                    const exchanges = currentLedger?.threads.flatMap(thread => thread.exchanges) ?? []
                    for (const older of exchanges) if (older.n <= exchange.n && older.promptId != null) {
                      const id = drawnRowId(older.promptId)
                      if (id) drawnMessages.delete(id)
                    }
                    await update($, drawnPrompts, () => [...drawnMessages])
                    const newest = Math.max(...exchanges.map(exchange => exchange.n))
                    await update($, jumpReach, reach => ({
                      historyThrough: Math.max(reach.historyThrough ?? exchange.n, exchange.n),
                      reachableFrom: reach.reachableFrom !== null && exchange.n >= reach.reachableFrom
                        ? exchange.n < newest ? exchange.n + 1 : null : reach.reachableFrom,
                    }))
                    await openHistoryFallback($, exchange.n, exchange.promptId!)
                  }
                  $.ui.invalidate('ui.render')
                }}><Text color={history ? '#b48ead' : undefined}>{JUMP_LABEL}</Text></Button>
              </Box>
              const childKeys = turnsOf(exchange).flatMap(turn => [...turnParts(exchange.n, turn).map(part => `turn:${exchange.n}:${turn.k}:${part}`),
                ...turnItems(exchange.n, turn.k).map(item => item.key)])
              const children = exchangeOpen ? turnsOf(exchange).flatMap(turn => {
                  const parts = turnParts(exchange.n, turn)
                  const panel = turnData.get(`${exchange.n}:${turn.k}`)
                  const interleaved = turnKeys.includes(`${exchange.n}:${turn.k}:reply`) && !!panel?.replyBlocks?.length
                  const renderPart = (part: TurnPart): JSX.Element => {
                    const key = `${exchange.n}:${turn.k}:${part}`
                    const input = part.startsWith('input:') ? turn.inputs?.[Number(part.split(':')[1])] : undefined
                    const prompt = part === 'prompt' || !!input
                    const field = input ? '↪ you' : part === 'prompt' ? 'you'
                      : turn.k === 1 ? 'reply' : `turn ${turn.k} · ${turn.trigger}`
                    const preview = input ? input.text.split(/\r?\n/)[0] ?? ''
                      : part === 'prompt' ? exchange.prompt.split(/\r?\n/)[0] ?? '' : turn.gist ?? (exchange.pending ? '(no gist)' : '(items only)')
                    // Reserve [jump] (six terminal columns, eight on desktop) and two inter-field gaps.
                    const items = turnItems(exchange.n, turn.k)
                    const last = childKeys.at(-1) === `turn:${key}`
                    const expanded = turnKeys.includes(key)
                    const timestamp = expanded ? timestampForPart(turn, part) : undefined
                    const ago = timestamp ? showAge(timestamp, false) : ''
                    const ageLabel = ago ? ` · ${ago}` : ''
                    const labelWidth = Math.max(1, childWidth - (terminal ? 8 : 10) - (terminal ? ageLabel.length : 0))
                    const label = rowLabel(`${last ? '└' : '├'} ${field}`, labelWidth)
                    const bodyWidth = Math.max(0, childWidth - label.length - ageLabel.length - (terminal ? 8 : 10))
                    const hover: TextHoverProps = { scope: `t:${exchange.n}:${turn.k}`, underline: true }
                    const subscriptions = turnFollow(exchange.n, turn.k)
                    const toggle = () => toggleTurn($, exchange.n, turn.k, part)
                    const text = input ? input.text : turnText.get(key)
                    const panelData = turnData.get(`${exchange.n}:${turn.k}`)
                    const request = turnRequests.get(key)
                    // Expanded, a prompt shows its text and a terminal reply its whole gist (desktop never clips it).
                    const inlineSource = !expanded ? null : prompt ? text : terminal ? preview : null
                    const inlineText = inlineSource != null
                      ? inlinePromptText(inlineSource, bodyWidth, childWidth, terminal) : null
                    const expandedPreview = clipLabel(preview, bodyWidth)
                    const body = inlineText ? inlineText.first : terminal ? expandedPreview.head : rowLabel(preview, bodyWidth)
                    return <Box key={`turn-row:${key}`} flexDirection="column">
                      <Box key={`turn-fields:${key}`} flexDirection="row" columnGap={1}>
                        <Button key={`turn:${key}`} plain label={label} hover={hover} onPress={toggle}>
                          <Text bold hover={hover}>
                            {followLabel(label, subscriptions)}{ageLabel ? <Text dimColor>{ageLabel}</Text> : null}
                          </Text>
                        </Button>
                        <Button key={`turn-jump:${key}`} label="jump" onPress={async () => {
                          const target = input ? input.uuid : part === 'prompt' ? turn.startId : turn.finalId
                          if (!target || !await scrollTo($, exchange.n, target)) await openHistoryFallback($, exchange.n, target ?? '')
                        }} />
                        <Button key={`turn-text:${key}`} plain label={body} hover={hover} onPress={toggle}>
                          <Text color={prompt ? USER_TURN_FG : undefined} hover={hover}>{inlineText || !terminal ? followLabel(body, subscriptions) : followedParts(clippedParts([{ text: preview }], expandedPreview), subscriptions, 0, 0)}</Text>
                        </Button>
                      </Box>
                      {inlineText && inlineText.rest.length > 0 && <Text color={prompt ? USER_TURN_FG : undefined}>{inlineText.rest.join('\n')}</Text>}
                      {part === 'reply' && turn.summary && <Text key={`turn-summary:${key}`} dimColor wrap={expanded ? undefined : 'truncate-end'}>{`${last ? ' ' : '│'} ↳ ${turn.summary}`}</Text>}
                      {part === 'prompt' && expanded && imagePreviews(exchange.n, turn.k, 'you')}
                      {prompt && expanded && text === null && <Text dimColor>exchange text unavailable</Text>}
                      {part === parts.at(-1) && items.length > 0 && <Box key={`turn-items:${exchange.n}:${turn.k}`} flexDirection="column">
                        {items.map(item => {
                          const itemHover = { scope: `item:${item.id}` }
                          const suffix = item.on ? ` [${item.on}]` : ''
                          // State colours as the item inspector draws them; the id reads at normal strength.
                          const label: string | LabelPart[] = terminal ? item.id : [{ text: item.id }, { text: suffix, color: item.on ? STATE_COLORS[item.on] : undefined }]
                          const sourceItem = (l.items ?? []).find(candidate => candidate.id === item.id)
                          const itemPress = () => revealItem(item.id, item.key, exchange.n, turn.k)
                          const labelRow = coloredMember('turn-item', item.key, sourceItem?.nodes, label,
                            itemPress, false, itemHover, itemFollow(item.id), Math.max(1, childWidth - 4 - suffix.length),
                            [{ key: item.key, start: 0, end: Math.max(1, childWidth - 4 - suffix.length),
                              onPress: itemPress, hover: itemHover }])
                          return <Box key={`${item.key}:row`} flexDirection="row">
                            <Text>{`${childKeys.at(-1) === item.key ? '└' : '├'} `}</Text>
                            <Text color={item.on ? STATE_COLORS[item.on] : undefined} weight={item.on === 'user' ? 'bold' : undefined}>{`${item.glyph} `}</Text>
                            {labelRow}
                            {terminal && item.on && <Text color={STATE_COLORS[item.on]} weight={item.on === 'user' ? 'bold' : undefined}>{` [${item.on}]`}</Text>}
                          </Box>
                        })}
                      </Box>}
                      {expanded && !prompt && interleaved && panelData ? <Box key={`turn-stream:${key}`} flexDirection="column">{renderReplyStream(panelData, `turn-panel:${key}`,
                        () => turnRequests.get(key) === request && turnText.get(key) === text,
                        turnAnchors(exchange.n, turn.k), Math.max(1, contentWidth - 1),
                        (turn.inputs ?? []).flatMap((input, i) => input.kind === 'you' ? [{
                          at: panelData.inputs.find(entry => entry.uuid === input.uuid)?.at,
                          render: () => midTurnInput(`turn-stream:${key}:input:${i}`, exchange.n, turn.k, input.text, input.ts && showAge(input.ts, false)),
                        }] : []), (content, _first, index) => <Box key={`turn-panel:${key}:${index}`} flexDirection="column" paddingX={1}
                          borderStyle="round" borderColor={REPLY_BORDER} borderDimColor={turn.k > 1 || undefined}>
                          {content}
                        </Box>)}{trailingReplyImages(exchange.n, turn.k, panelData)}</Box> : expanded && !prompt && <Box key={`turn-panel:${key}`} flexDirection="column" paddingX={1}
                        borderStyle="round" borderColor={REPLY_BORDER} borderDimColor={turn.k > 1 || undefined}>
                        {text != null ? panelData
                          ? renderReplyBlocks(panelData, `turn-panel:${key}`, () => turnRequests.get(key) === request && turnText.get(key) === text,
                            turnAnchors(exchange.n, turn.k), Math.max(1, contentWidth - 1))
                          : anchoredReply(text, `turn-panel:${key}`, () => turnRequests.get(key) === request && turnText.get(key) === text,
                            turnAnchors(exchange.n, turn.k), Math.max(1, contentWidth - 1))
                          : <Text dimColor>{text === null ? 'exchange text unavailable' : 'loading exchange…'}</Text>}
                        {trailingReplyImages(exchange.n, turn.k, panelData)}
                      </Box>}
                    </Box>
                  }
                  return parts.map(renderPart)
                }) : []
              const block = exchangeOpen ? <Box key={`exchange-block:${exchange.n}`} flexDirection="column" borderStyle="round" borderDimColor hover={{ backgroundColor: ITEM_BLOCK_HOVER }}>
                <Box key={`exchange-header:${exchange.n}`} flexDirection="row" columnGap={1}>{highlighted}{pivotButton}{jumpButton}</Box>
                <Box key={`exchange-children:${exchange.n}`} flexDirection="column" paddingLeft={1}>{children}</Box>
                <Button key={`exchange-collapse:${exchange.n}`} plain label={`▲ collapse #${exchange.n}`}
                  hover={rowHover(`exchange-collapse:${exchange.n}`)} onPress={onPress} />
              </Box> : highlighted
              return [
                gapRow(exchange.n, indent),
                <Box key={`exchange-container:${exchange.n}`} flexDirection="column">
                  <Box key={`exchange-row:${exchange.n}`} flexDirection="row" columnGap={1}>{block}{!exchangeOpen && solo && pivotButton}{!exchangeOpen && jumpButton}</Box>
                </Box>,
                ...l.compactions.flatMap((compact, index) => compact.n === exchange.n ? [<Text key={`compact:${index}`} dimColor>{compactLabel(compact)}</Text>] : []),
                ...l.titles.flatMap((change, index) => change.n === exchange.n ? [<Text key={`title:${index}`} dimColor wrap="truncate-end">{`${solo ? ' '.repeat(terminal ? 3 : 2) : ''}${titleLabel(change).replace(/[\r\n\t]+/g, ' ')}`}</Text>] : []),
              ]
            }),
          ]
        }))}
        {expandedThreads.length > 0 && <Button key="threads-section-collapse" plain
          label={(() => {
            // Count every open level under open threads: threads, exchanges, and turn panels in open exchanges.
            const shown = expandedThreads.flatMap(thread => thread.exchanges.map(exchange => exchange.n))
            const exchanges = shown.filter(n => exchangeNs.includes(n))
            const turns = turnKeys.filter(key => exchanges.includes(Number(key.split(':')[0])))
            const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
            return `▲ collapse Threads (${expandedThreads.length} of ${count(searched.threads.length, 'thread')} · ${count(exchanges.length, 'exchange')} · ${count(turns.length, 'turn')} expanded)`
          })()}
          hover={rowHover('threads-section-collapse')} onPress={collapseThreads} />}
        {searched.closed.length > 0 && <Text> </Text>}
        {searched.closed.length > 0 && (
          <Box key="archived-header" flexDirection="row" flexWrap="nowrap" columnGap={1}>
            <Text weight="bold" wrap="truncate-end">{`── Archived items (${searched.closed.length}) · ${legendStatuses.map(status => `${closedAskStatusGlyph(status)} ${status}`).join(' ')} `}</Text>
            {ruleFiller()}
            <Button key="archived-sort-toggle" plain label={`[sort: ${archivedMode === 'alpha' ? 'a–z' : archivedMode}]`}
              onPress={() => update($, archivedSort, mode => mode === 'recent' ? 'count' : mode === 'count' ? 'alpha' : mode === 'alpha' ? 'state' : 'recent')} />
            <Button key="archived-section-toggle" label={closedOpen ? '▼' : '▶'} onPress={async () => {
                if (closedOpen) {
                  closedLimit = ARCHIVED_PAGE
                  for (const item of searched.closed) if (inspectedIds.includes(item.id)) await closeInspector($, item.id)
                }
                await update($, toggled, list => closedOpen ? list.filter(n => n !== 0) : [...list, 0])
              }} />
          </Box>
        )}
        {archivedMode === 'recent' && archivedMore}
        {closedOpen && perf.time('archived', () => visibleClosed.map(ask => {
          const onPress = () => inspectItem($, ask.id)
          const marked = landingFor(ask.id)
          const glyph = `${closedAskStatusGlyph(ask.status)} `
          const prefix = `${marked ? '➜ ' : ''}${glyph}`
          const columns = inspectedIds.includes(ask.id) ? innerWidth : width
          const rawLabel = itemLabel(ask.id, `#${ask.n}→#${ask.closedN} ×${itemEventCount(ask.id)}`, ask.text, ask.status === 'done' ? STATE_COLORS.done : undefined)
          const labelColumns = Math.max(1, columns - [...prefix].length - insertColumns)
          const label = terminal && inspectedIds.includes(ask.id) ? wrappedParts(rawLabel, labelColumns)
            : clippedParts(rawLabel, clipLabel(rawLabel.map(part => part.text).join(''), labelColumns))
          const headerWidth = [...prefix].length + label.reduce((sum, part) => sum + [...part.text].length, 0)
          const back = marked ? landing : null
          const backWidth = back ? 1 + [...`[← back to #${back.n}·${back.k}]`].length : 0
          const subscriptions = itemFollow(ask.id)
          const itemHover = { scope: `item:${ask.id}` }
          const rowKey = `closed:${ask.id}:text`
          const rowColumns = Math.max(1, columns - [...prefix].length - insertColumns)
          const labelWidth = label.reduce((sum, part) => sum + part.text.length, 0)
          const item = (
            <Box key={`item-header:${ask.id}`} flexDirection="row" flexShrink={terminal ? undefined : 1} minWidth={terminal ? undefined : 0}>
              <Text hover={{ ...itemHover, underline: true }}><Text bold={marked || undefined} dimColor={ask.status === 'done' ? undefined : true}
                color={ask.status === 'done' ? STATE_COLORS.done : undefined}>{followLabel(prefix, subscriptions.filter(follow => follow.bold))}</Text></Text>
              {coloredMember('item', rowKey, l.items?.find(item => item.id === ask.id)?.nodes, label,
                onPress, true, itemHover, subscriptions, rowColumns,
                [{ key: rowKey, start: 0, end: labelWidth, onPress, hover: itemHover }])}
            </Box>
          )
          return <Box key={`closed:${ask.id}`} flexDirection="column">
            {itemInspector(ask.id, actions => <Box flexDirection="column">
              <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                {item}{actions}{backButton(ask.id)}{insertButton(ask.id)}
              </Box>
            </Box>, { width: headerWidth + backWidth + insertColumns, columns })}
          </Box>
        }))}
        {archivedMode !== 'recent' && archivedMore}
        {closedOpen && searched.closed.length > 0 && <Button
          key="archived-section-collapse"
          plain
          label={`▲ collapse Archived items (${searched.closed.filter(item => inspectedIds.includes(item.id)).length} of ${searched.closed.length} expanded)`}
          hover={rowHover('archived-section-collapse')}
          onPress={async () => {
            closedLimit = ARCHIVED_PAGE
            for (const item of searched.closed) if (inspectedIds.includes(item.id)) await closeInspector($, item.id)
            await update($, toggled, list => list.filter(n => n !== 0))
          }}
        />}
        {sortedOpen.length > 0 && <Text> </Text>}
        {(searched.open.length > 0 || searched.closed.length > 0 || inspectedIds.length > 0) && <Box key="open-items-header" flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Text weight="bold" wrap="truncate-end">
            {`── Open items (${searched.open.length}) · `}
            {openLegend.flatMap(({ state, segment }, index) => [
              ...(index > 0 ? [' · '] : []),
              <Text key={`open-legend:${state}`} color={STATE_COLORS[state]}>{segment}</Text>,
            ])}
            {' '}
          </Text>
          <Button key="open-section-toggle" plain label={openExpanded ? '▼' : '▶'}
            onPress={() => update($, openItemsOpen, value => !value)} />
          {ruleFiller()}
          {openExpanded && <Button key="open-sort-toggle" plain label={`[sort: ${sortMode === 'alpha' ? 'a–z' : sortMode}]`}
            onPress={() => update($, openSort, mode => mode === 'count' ? 'alpha' : mode === 'alpha' ? 'recent' : mode === 'recent' ? 'state' : 'count')} />}
          {openExpanded && inspectedIds.length > 0 && <Button key="open-collapse-all" plain label="[collapse all]" onPress={async () => {
            itemPreviews.clear()
            await update($, inspected, () => [])
          }} />}
        </Box>}
        {openExpanded && perf.time('open', () => sortedOpen.map(ask => {
          const key = `ask:${ask.id}`
          const marked = landingFor(ask.id)
          const stateGlyph = STATE_GLYPHS[ask.on]
          const prefix = `${marked ? '➜ ' : ''}${stateGlyph} `
          const rawLabel = itemLabel(ask.id, `#${ask.n} ×${itemEventCount(ask.id)}`, ask.text, STATE_COLORS[ask.on])
          const onPress = () => inspectItem($, ask.id)
          const itemHover = { scope: `item:${ask.id}` }
          const itemTextHover = { ...itemHover, underline: true as const }
          const subscriptions = itemFollow(ask.id)
          const columns = inspectedIds.includes(ask.id) ? innerWidth : width
          const labelColumns = Math.max(1, columns - [...prefix].length - insertColumns)
          const label = terminal && inspectedIds.includes(ask.id) ? wrappedParts(rawLabel, labelColumns)
            : clippedParts(rawLabel, clipLabel(rawLabel.map(part => part.text).join(''), labelColumns))
          const item = (actions: JSX.Element | null) => <Box flexDirection="column">
          <Box key={`item-header:${ask.id}`} flexDirection="row"
            // The terminal measured that the actions fit; the desktop cannot, so its row wraps them below a long title.
            flexWrap={actions && terminal ? 'nowrap' : 'wrap'} columnGap={1}>
            <Box key={`item-header-label:${ask.id}`} flexDirection="row" flexShrink={terminal ? undefined : 1} minWidth={terminal ? undefined : 0}>
              <Box flexDirection="row">
                {marked && <Text hover={itemTextHover}><Text bold>{followLabel('➜ ', subscriptions.filter(follow => follow.bold))}</Text></Text>}
                <Text hover={itemTextHover}><Text color={STATE_COLORS[ask.on]} weight={ask.on === 'user' ? 'bold' : undefined}>
                  {followLabel(`${stateGlyph} `, subscriptions.filter(follow => follow.bold))}
                </Text></Text>
              </Box>
              {coloredMember('item', key, l.items?.find(item => item.id === ask.id)?.nodes, label,
                onPress, false, itemHover, subscriptions, Math.max(1, columns - [...prefix].length - insertColumns),
                [{ key, start: 0, end: label.reduce((sum, part) => sum + part.text.length, 0), onPress, hover: itemHover }])}
            </Box>
            {actions}
            {backButton(ask.id)}
            {insertButton(ask.id)}
          </Box>
          </Box>
          const headerWidth = [...prefix].length + label.reduce((sum, part) => sum + [...part.text].length, 0)
          const back = landingFor(ask.id) ? landing : null
          const backWidth = back ? 1 + [...`[← back to #${back.n}·${back.k}]`].length : 0
          return itemInspector(ask.id, item, { width: headerWidth + backWidth + insertColumns, columns })
        }))}
        {openExpanded && inspectedIds.some(id => sortedOpen.some(item => item.id === id)) && <Button
          key="open-section-collapse"
          plain
          label={`▲ collapse Open items (${sortedOpen.filter(item => inspectedIds.includes(item.id)).length} of ${sortedOpen.length} expanded)`}
          hover={rowHover('open-section-collapse')}
          onPress={async () => {
            itemPreviews.clear()
            await update($, inspected, () => [])
          }}
        />}
        {recapSection}
      </Box>
    )
    }
  // Failures the hook cannot catch itself: a tree the host refused, or a drawing past its budget.
  }).catch(async ($, e, next) => {
    const reason = `${next.error.kind}: ${next.error.message}`.replace(/\s+/g, ' ').trim()
    modLog(`render error (host): ${reason}`)
    // The recovery invalidates, so the next drawing replaces this notice when it succeeds.
    await recoverOnce($)
    await flushModLog($)
    return renderNotice($, e, reason)
  })
}
