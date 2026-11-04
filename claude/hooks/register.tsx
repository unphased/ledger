import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TextHoverProps } from 'claude-code'

import type { Annotation, ClosedAsk, Exchange, Item, Ledger, Snapshot, SnapshotItem, Thread, Turn } from '../types'
import { buildAutoTagPrompt, buildBackfillPrompt, buildTagPrompt, filterLedger, fromSnapshot, replaceTags, ledgerPath, mergeAutoTags, mergeTags, parseTagDocument, selectUntaggedItems, stripLedgerTrailer, tagColor, tagScope, tagsPath, transcriptPath, validateAutoTagOutput, validateBackfillOutput, validateTagOutput } from './ledger'
import type { ReviewedItems, SemanticTag, TagInput } from './ledger'
export { stripLedgerTrailer } from './ledger'

const PANE = 'ledger'
/** Minimum engine snapshot `api` level this pane relies on (agent_ledger::API_LEVEL). */
const ENGINE_API = 2
const toggled = atom({ plugin: 'ledger', key: 'toggled' } as const, [])
const threadStates = atom({ plugin: 'ledger', key: 'threadStates' } as const, null, { shape: 'thread-open-map-v1' })
const activeSession = atom({ plugin: 'ledger', key: 'sessionId' } as const, null)
const appliedTitle = atom({ plugin: 'ledger', key: 'appliedTitle' } as const, null)
const interactive = atom({ plugin: 'ledger', key: 'interactive' } as const, false)
const search = atom({ plugin: 'ledger', key: 'search' } as const, '')
const pinned = atom({ plugin: 'ledger', key: 'pinned' } as const, [])
const openExchanges = atom({ plugin: 'ledger', key: 'openExchanges' } as const, [])
const openTurns = atom({ plugin: 'ledger', key: 'openTurns' } as const, [])
const inspected = atom({ plugin: 'ledger', key: 'inspected' } as const, [])

// Transcript-derived data stays in memory; render hooks never access it through state APIs.
let currentLedger: Ledger | null = null
let currentTags: SemanticTag[] = []
let currentReviewed: ReviewedItems = { exchanges: [], asks: [] }
let loadVersion = 0
let searchVersion = 0
let backfillRunning = false
let backfillProgress: { done: number; total: number } | null = null
const titleFailuresNotified = new Set<string>()
let tagRunning = false
let tagProgress: string | null = null
const tagFileWrites = new Map<string, Promise<void>>()
let questionHint = false
let autoTagEnabled = false
let unavailableReason: string | null = null
let changeSummary = ''
type Part = 'prompt' | 'reply'
type TurnPart = Part | `input:${number}`
const turnText = new Map<string, string | null>()
/** A picture in a turn, as `agent-ledger images` caches it; `svgSource` is read for graphical surfaces. */
type TurnImage = {
  k: number
  role: 'you' | 'reply'
  png: { path: string; width: number; height: number }
  svg: { path: string; width: number; height: number }
  svgSource?: string
}
/** Each turn's pictures by `n:k`, fetched once when one of its panels first opens. */
const turnImages = new Map<string, TurnImage[]>()
const turnRequests = new Map<string, symbol>()
const USER_TURN_FG = '#d8b4fe'
const REPLY_BORDER = '#67e8f9'
const ITEM_BLOCK_HOVER = '#262626'
const ARCHIVED_PAGE = 25
// Re-anchor delays after a press: no API reports the redrawn frame, and a big pane can take
// longer than one short delay to lay out, so repeat (an anchored row re-anchors as a no-op).
const REANCHOR_MS = 50
const REANCHOR_SCHEDULE = [50, 150, 400]
let ageTimer: { cancel: () => void } | null = null
let ageTimerPeriod = 0
type PaneLayout = { offset: number; bodyRows: number; totalRows: number; headers: { key: string; row: number }[] }
let paneLayout: PaneLayout | null = null

export function formatAgo(timestamp: string, now: number): string {
  const elapsed = Date.parse(timestamp)
  if (!Number.isFinite(elapsed) || elapsed > now) return 'just now'
  const seconds = Math.floor((now - elapsed) / 1000)
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (seconds < 10 * 60) return `${minutes}m${seconds % 60}s ago`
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

// Hover follow scopes nest one Text each; hosts refuse trees deeper than 32.
const FOLLOW_CAP = 20
/** A tag's item ids that a chip or slice follows on hover: open items first, capped. */
const followedAsks = (tag: { asks: string[] }) => {
  const open = new Set(currentLedger?.open.map(item => item.id) ?? [])
  return [...tag.asks.filter(id => open.has(id)), ...tag.asks.filter(id => !open.has(id))].slice(0, FOLLOW_CAP)
}
let closedLimit = ARCHIVED_PAGE
let focusSignature = ''
let focusShowAll = false
const unfoldedExchanges = new Map<number, string>()
// The pointed row is underlined: inverse marks direct links and bold marks same-turn items,
// and colour tints were confused with tag colours.
const rowHover = (key: string): TextHoverProps => {
  const scope = `row:${encodeURI(key)}`
  if (scope.length <= 64) return { scope, underline: true }
  // Keep long item-event keys distinct without exceeding the host's scope limit.
  let hash = 0xcbf29ce484222325n
  for (const character of key) hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0)!)) * 0x100000001b3n)
  return { scope: `row:${hash.toString(16)}`, underline: true }
}
type ItemPreview = { n: number; k: number; text?: string | null; line?: number; lineId?: string; state?: SnapshotItem['on'] }
const itemPreviews = new Map<string, Map<string, ItemPreview>>()
const anchorContexts = new Set<string>()
type AnchoredEvent = { id: string; on: SnapshotItem['on']; line: number; lineId?: string }
const anchorContextKey = (id: string, n: number, k: number, side: 'above' | 'below') => `${side}:${encodeURIComponent(id)}:${n}:${k}`
const anchorBlock = (lines: string[], line: number): [number, number] => {
  if (!Number.isInteger(line) || line < 0 || line >= lines.length) return [0, Math.max(0, lines.length - 1)]
  let start = -1
  let marker = ''
  let length = 0
  for (let index = 0; index <= line; index++) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(lines[index] ?? '')
    if (!fence) continue
    if (!marker) { start = index; marker = fence[1]![0]!; length = fence[1]!.length }
    else if (fence[1]![0] === marker && fence[1]!.length >= length) {
      if (index === line) return [start, index]
      marker = ''; start = -1
    }
  }
  if (marker && start >= 0) {
    let end = lines.length - 1
    for (let index = start + 1; index < lines.length; index++) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[index] ?? '')
      if (close && close[1]![0] === marker && close[1]!.length >= length) { end = index; break }
    }
    return [start, end]
  }
  const isPipe = (value: string) => value.includes('|') && value.trim() !== ''
  if (isPipe(lines[line] ?? '')) {
    let first = line
    let last = line
    while (first > 0 && isPipe(lines[first - 1]!)) first--
    while (last + 1 < lines.length && isPipe(lines[last + 1]!)) last++
    const table = lines.slice(first, last + 1)
    if (table.length > 1 && table.some(value => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(value))) return [first, last]
  }
  let first = line
  let last = line
  while (first > 0 && lines[first - 1]!.trim() !== '') first--
  while (last + 1 < lines.length && lines[last + 1]!.trim() !== '') last++
  return [first, last]
}
const eventKey = (n: number, k = 1) => `${n}:${k}`
const itemSelections = new Map<string, { n: number; k: number }>()
const itemArchiveConfirmations = new Map<string, 'done' | 'dropped'>()
let landing: { target: string; origin: string; n: number; k: number } | null = null
let panePressVersion = 0

// Older snapshots have just one turn.
const turnsOf = (exchange: Exchange): Turn[] => exchange.turns ?? [{
  k: 1, trigger: 'you' as const, startId: exchange.promptId, finalId: exchange.finalId,
  ...(exchange.gist ? { gist: exchange.gist } : {}),
}]
const hasTrailer = (ledger: Ledger, n: number, turn: { k: number; gist?: string }) =>
  turn.gist !== undefined || !!ledger.items?.some(item => item.history.some(event => event.n === n && event.k === turn.k))
const turnExists = (key: string) => {
  const [n, k, part, i] = key.split(':')
  const exchange = currentLedger?.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === Number(n))
  const turn = exchange && turnsOf(exchange).find(turn => turn.k === Number(k))
  return !!(turn && (part === 'input' ? turn.inputs?.[Number(i)]?.kind === 'you'
    : part === 'prompt' ? turn.k === 1 : part === 'reply' && hasTrailer(currentLedger!, Number(n), turn)))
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
        ...(hasTrailer(currentLedger!, exchange.n, turn) ? ['reply' as const] : [])]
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
  ageTimerPeriod = 0
}
const syncAgeTimer = ($: EngineInterface, timestamps: readonly string[], now: number) => {
  if (timestamps.length === 0) { stopAgeTimer(); return }
  const period = timestamps.some(timestamp => {
    const parsed = Date.parse(timestamp)
    return !Number.isFinite(parsed) || now - parsed < 10 * 60 * 1000
  }) ? 1000 : 60_000
  if (ageTimer && ageTimerPeriod === period) return
  stopAgeTimer()
  ageTimerPeriod = period
  ageTimer = $.clock.every(period, () => $.ui.invalidate('ui.render'))
}
const refreshAgeTimer = async ($: EngineInterface) => {
  const [exchangeNs, turnKeys] = await Promise.all([read($, openExchanges), read($, openTurns)])
  const timestamps = openPreviewTimestamps(exchangeNs, turnKeys)
  if (timestamps.length === 0) { stopAgeTimer(); return }
  syncAgeTimer($, timestamps, await $.clock.now())
}
// Keep raw history for links; only the inspector's effective changes become timeline rows.
const visibleItemEvents = (history: SnapshotItem['history']) => {
  let on: SnapshotItem['on'] | undefined
  let text: string | undefined
  return history.flatMap((event, index) => {
    const state = event.on ?? on
    const changed = { ...event, state,
      on: event.on !== on ? event.on : undefined,
      text: event.text !== text ? event.text : undefined,
    }
    on = state
    text = event.text ?? text
    return index === 0 || changed.on !== undefined || changed.text !== undefined || event.from !== undefined || event.into !== undefined || event.line !== undefined ? [changed] : []
  })
}
type ItemChangeSegment = { text: string; color?: string; bold?: boolean }
type ItemTimelineChange = { text: string; segments: ItemChangeSegment[] }
const itemTimeline = (item: SnapshotItem) => {
  const lines: { n: number; k: number; changes: ItemTimelineChange[]; anchors: AnchoredEvent[] }[] = []
  visibleItemEvents(item.history).forEach((event, index) => {
    const stateColor = event.on ? STATE_COLORS[event.on] : undefined
    const makeChange = (segments: ItemChangeSegment[]): ItemTimelineChange => ({
      text: segments.map(segment => segment.text).join(''), segments,
    })
    const relation = (kind: 'from' | 'into') => event[kind] ? ` ${kind === 'from' ? '←' : '→'} ${event[kind]}` : ''
    const changes: ItemTimelineChange[] = []
    if (index === 0) {
      const segments: ItemChangeSegment[] = [
        { text: `${event.on ? STATE_GLYPHS[event.on] : '○'} `, color: stateColor, bold: event.on === 'user' },
        { text: 'raised' },
        ...(event.on ? [{ text: ` [${event.on}]`, color: stateColor, bold: event.on === 'user' }] : []),
        ...(event.text ? [{ text: ` ${event.text}` }] : []),
        ...(event.from ? [{ text: ` ← ${event.from}` }] : []),
        ...(event.into ? [{ text: ` → ${event.into}` }] : []),
      ]
      changes.push(makeChange(segments))
    } else {
      if (event.on) {
        changes.push(makeChange([
          { text: STATE_GLYPHS[event.on], color: stateColor, bold: event.on === 'user' },
          { text: ` ${event.on}${relation('into')}`, color: stateColor, bold: event.on === 'user' },
        ]))
      }
      if (event.text !== undefined) changes.push(makeChange([{ text: `✎ ${event.text}` }]))
      if (event.from && !event.on) changes.push(makeChange([{ text: `← ${event.from}` }]))
      if (event.into && !event.on) changes.push(makeChange([{ text: `→ ${event.into}` }]))
    }
    const previous = lines.at(-1)
    const k = event.k ?? 1
    const anchors = event.line === undefined ? [] : [{ id: item.id, on: event.state ?? item.on, line: event.line, lineId: event.lineId }]
    if (previous?.n === event.n && previous.k === k) {
      previous.changes.push(...changes)
      previous.anchors.push(...anchors)
    } else lines.push({ n: event.n, k, changes, anchors })
  })
  return lines
}
const previewParts = (text: string, k: number) => {
  const split = /^## reply[ \t]*$/m.exec(text)
  return { prompt: k === 1 && split ? text.slice(0, split.index).replace(/^## #\d+ prompt\r?\n/, '').trimEnd() : null,
    reply: split ? text.slice(split.index) : text }
}
// Only generated exchange headings delimit inputs: ordinary Markdown headings stay in their body.
const withoutNotificationInputs = (text: string) => text
  .split(/(?=^## (?:#\d+(?:·\d+)? (?:prompt|you|notification|interrupt|other)(?: \(mid-turn\))?|reply)\r?$)/m)
  .filter(section => !/^## #\d+·\d+ notification \(mid-turn\)(?:\r?\n|$)/.test(section))
  .join('')
const mermaidCache = new Map<string, { path: string; width: number; height: number; source?: string } | null>()
const mermaidRunning = new Set<string>()
type TableCell = { text: string; bold?: boolean; italic?: boolean; code?: boolean }
type TableLine = TableCell[]
const tableCache = new Map<string, TableLine[] | null>()
const tableRunning = new Set<string>()

type ToolInput = Omit<Annotation, 'items' | 'asks' | 'updates'> & { items?: Item[]; action?: 'show' | 'brief' | 'exchange' | 'amend' | 'tags' | 'set_tags'; n?: number; tags?: TagInput[] }

async function pathsFor($: EngineInterface) {
  const [ledgerDir, xdgStateHome, home, sessionId] = await Promise.all([
    $.env.get('LEDGER_DIR'),
    $.env.get('XDG_STATE_HOME'),
    $.env.get('HOME'),
    $.session.id(),
  ])
  const env = { ledgerDir, xdgStateHome, home }
  return { ledger: ledgerPath(env, sessionId), tags: tagsPath(env, sessionId) }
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

async function withTagFileLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const previous = tagFileWrites.get(path) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  const queued = previous.then(() => current)
  tagFileWrites.set(path, queued)
  await previous
  try {
    return await action()
  } finally {
    release()
    if (tagFileWrites.get(path) === queued) tagFileWrites.delete(path)
  }
}

async function writeTags($: EngineInterface, path: string, text: string) {
  return withTagFileLock(path, () => $.fs.write(path, text))
}

async function tagsForLoad($: EngineInterface, path: string, parents: Snapshot['session']['parents'] = []) {
  return withTagFileLock(path, async () => {
    if (await pathExists($, path)) return readFile($, path)
    for (const parent of parents ?? []) {
      const parentPath = path.replace(/[^/]+\.tags\.json$/, `${parent.id}.tags.json`)
      if (!(await pathExists($, parentPath))) continue
      const inherited = await readFile($, parentPath)
      if (await pathExists($, path)) return readFile($, path)
      try {
        await $.fs.write(path, inherited)
        return inherited
      } catch {
        return readFile($, path)
      }
    }
    return ''
  })
}

async function transcriptFile($: EngineInterface) {
  const [configuredRoot, home, cwd, sessionId] = await Promise.all([
    $.env.get('CLAUDE_CONFIG_DIR'),
    $.env.get('HOME'),
    $.session.cwd(),
    $.session.id(),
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
  const result = await $.process.run([binary, ...args], { timeoutMs: 30_000, ...(stdin === undefined ? {} : { stdin }) })
  if (result.exitCode !== 0) throw new Error(`${binary} exited ${result.exitCode}: ${result.stderr.trim()}`)
  if (result.isStdoutTruncated) throw new Error(`${binary} output was truncated`)
  return result.stdout
}

async function exchangeText($: EngineInterface, n: number, k?: number, part?: Part) {
  const [transcript, path] = await Promise.all([transcriptFile($), pathFor($)])
  return runLedger($, ['exchange', transcript, String(n), '--log', path,
    ...(k === undefined ? [] : ['--turn', String(k)]), ...(part ? ['--part', part] : [])])
}

/** Forget everything the module holds about the drawn ledger: on a new session, or `/ledger reload`. */
function resetModuleState() {
  titleFailuresNotified.clear()
  backfillRunning = false
  backfillProgress = null
  currentTags = []
  tagRunning = false
  tagProgress = null
  questionHint = false
  autoTagEnabled = false
  currentLedger = null
  searchVersion++
  unavailableReason = null
  changeSummary = ''
  turnText.clear()
  turnImages.clear()
  turnRequests.clear()
  stopAgeTimer()
  itemSelections.clear()
  itemArchiveConfirmations.clear()
  itemPreviews.clear()
  landing = null
  panePressVersion++
  closedLimit = ARCHIVED_PAGE
  focusSignature = ''
  focusShowAll = false
  unfoldedExchanges.clear()
  paneLayout = null
}

/** The view state a pane keeps across reloads; cleared for a new session or `/ledger reload`. */
async function resetViewState($: EngineInterface) {
  await update($, inspected, () => [])
  await update($, openExchanges, () => [])
  await update($, openTurns, () => [])
  await update($, toggled, () => [])
  await update($, threadStates, () => null)
  await update($, pinned, () => [])
  await update($, search, () => '')
}

/** Regular loads use only the CLI snapshot and the separate tags file. */
async function load($: EngineInterface) {
  const version = ++loadVersion
  const [{ ledger: ledgerFile, tags: tagsFile }, transcript] = await Promise.all([pathsFor($), transcriptFile($)])
  let snapshot: Snapshot
  let parsed: Ledger
  let reason: string | null = null
  try {
    snapshot = JSON.parse(await runLedger($, ['show', '--json', transcript, '--log', ledgerFile])) as Snapshot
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
  const tagsText = await tagsForLoad($, tagsFile, snapshot.session.parents)
  const exchanges = parsed.threads.flatMap(thread => thread.exchanges)
  const asks = [...parsed.open, ...parsed.closed]
  const tagDocument = parseTagDocument(tagsText, exchanges.map(exchange => exchange.n), asks.map(ask => ask.id))
  const previousTags = currentTags
  currentTags = tagDocument.tags
  currentReviewed = tagDocument.reviewed
  autoTagEnabled = tagDocument.auto
  const ledger = parsed.count > 0 ? parsed : null
  const changed = JSON.stringify(currentLedger) !== JSON.stringify(ledger) || JSON.stringify(previousTags) !== JSON.stringify(tagDocument.tags)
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
  const openItemIds = new Set(currentLedger?.open.map(item => item.id) ?? [])
  for (const id of itemArchiveConfirmations.keys()) if (!openItemIds.has(id)) itemArchiveConfirmations.delete(id)
  await update($, openExchanges, list => list.filter(n =>
    currentLedger?.threads.some(thread => thread.exchanges.some(exchange => exchange.n === n))))
  await update($, openTurns, list => list.filter(turnExists))
  for (const key of new Set([...turnText.keys(), ...turnRequests.keys()])) {
    if (!turnExists(key)) { turnText.delete(key); turnRequests.delete(key) }
  }
  await update($, inspected, list => list.filter(id => currentLedger?.items?.some(item => item.id === id)))
  for (const [id, previews] of itemPreviews) {
    const item = currentLedger?.items?.find(item => item.id === id)
    const keys = new Set(item ? visibleItemEvents(item.history).map(event => eventKey(event.n, event.k)) : [])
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

async function tagAxis($: EngineInterface, rawAxis: string) {
  const axis = rawAxis.trim()
  const snapshot = currentLedger
  if (tagRunning || !axis || !snapshot) return
  const exchanges = snapshot.threads.flatMap(thread => thread.exchanges)
  const open = snapshot.open.map(({ id, text }) => ({ id, text }))
  const closed = snapshot.closed.map(({ id, text }) => ({ id, text }))
  tagRunning = true
  tagProgress = `tagging ${axis}`
  $.ui.invalidate('ui.render')
  try {
    const result = await $.model.complete({
      model: 'haiku',
      prompt: buildTagPrompt(
        axis,
        currentTags,
        exchanges.map(exchange => ({
          n: exchange.n,
          label: exchange.pending ? exchange.promptText ?? '' : exchange.gist,
          thread: exchange.thread,
        })),
        open,
        closed,
      ),
      effort: 'low',
    })
    if (!result.isAnswered) throw new Error(result.reason)

    await load($)
    const live = currentLedger
    if (!live) throw new Error('No ledger available after tagging response')
    const liveExchanges = live.threads.flatMap(thread => thread.exchanges)
    const liveAsks = [...live.open, ...live.closed]
    const { tags: path } = await pathsFor($)
    const existing = parseTagDocument(
      await readFile($, path),
      liveExchanges.map(exchange => exchange.n),
      liveAsks.map(ask => ask.id),
    )
    const incoming = validateTagOutput(
      result.text,
      axis,
      liveExchanges.map(exchange => exchange.n),
      liveAsks.map(ask => ask.id),
      existing.tags,
    )
    if (incoming.length === 0) throw new Error('No valid tags in response')
    const createsTag = incoming.some(tag => !existing.tags.some(current => current.name.toLowerCase() === tag.name.toLowerCase()))
    await writeTags($, path, JSON.stringify({
      tags: mergeTags(existing.tags, incoming),
      auto: existing.auto,
      reviewed: createsTag ? { exchanges: [], asks: [] } : existing.reviewed,
    }))
    await load($)
  } catch (error) {
    $.ui.toast(`Tagging stopped: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    tagRunning = false
    tagProgress = null
    $.ui.invalidate('ui.render')
  }
}

async function removeTag($: EngineInterface, name: string) {
  const ledger = currentLedger
  if (!ledger) return
  const exchanges = ledger.threads.flatMap(thread => thread.exchanges)
  const asks = [...ledger.open, ...ledger.closed]
  try {
    const { tags: path } = await pathsFor($)
    const document = parseTagDocument(
      await readFile($, path),
      exchanges.map(exchange => exchange.n),
      asks.map(ask => ask.id),
    )
    await writeTags($, path, JSON.stringify({ tags: document.tags.filter(tag => tag.name !== name), auto: document.auto, reviewed: document.reviewed }))
    await load($)
  } catch (error) {
    $.ui.toast(`Tag removal failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function runAutoTag($: EngineInterface, force = false) {
  const snapshot = currentLedger
  if (tagRunning || !snapshot || (!force && !autoTagEnabled)) return
  const exchanges = snapshot.threads.flatMap(thread => thread.exchanges)
  const asks = [
    ...snapshot.open.map(({ id, text, n }) => ({ id, text, n })),
    ...snapshot.closed.map(({ id, text, n, status }) => ({ id, text, n, status })),
  ]
  const candidates = selectUntaggedItems(
    exchanges.map(exchange => ({ n: exchange.n, label: exchange.pending ? exchange.promptText ?? '' : exchange.gist })),
    asks,
    currentTags,
    currentReviewed,
  )
  if (candidates.length === 0 || (!force && candidates.length < 5)) return

  tagRunning = true
  tagProgress = `auto-tagging ${candidates.length} items`
  $.ui.invalidate('ui.render')
  try {
    const result = await $.model.complete({
      model: 'haiku',
      prompt: buildAutoTagPrompt(currentTags, candidates),
      effort: 'low',
    })
    if (!result.isAnswered) throw new Error(result.reason)

    await load($)
    const live = currentLedger
    if (!live) return
    const liveExchanges = live.threads.flatMap(thread => thread.exchanges)
    const liveAsks = [
      ...live.open.map(({ id, text, n }) => ({ id, text, n })),
      ...live.closed.map(({ id, text, n, status }) => ({ id, text, n, status })),
    ]
    const keys = new Set(candidates.map(item => item.kind === 'exchange' ? `exchange:${item.n}` : `ask:${item.id}`))
    const stillUntagged = selectUntaggedItems(
      liveExchanges.map(exchange => ({ n: exchange.n, label: exchange.pending ? exchange.promptText ?? '' : exchange.gist })),
      liveAsks,
      currentTags,
      currentReviewed,
    ).filter(item => keys.has(item.kind === 'exchange' ? `exchange:${item.n}` : `ask:${item.id}`))
    if (stillUntagged.length === 0) return
    const incoming = validateAutoTagOutput(
      result.text,
      currentTags,
      stillUntagged.flatMap(item => item.kind === 'exchange' ? [item.n] : []),
      stillUntagged.flatMap(item => item.kind === 'ask' ? [item.id] : []),
    )
    const { tags: path } = await pathsFor($)
    const document = parseTagDocument(
      await readFile($, path),
      liveExchanges.map(exchange => exchange.n),
      liveAsks.map(ask => ask.id),
    )
    const tags = mergeAutoTags(document.tags, incoming)
    const oldNames = new Set(document.tags.map(tag => tag.name))
    const createsTag = tags.some(tag => !oldNames.has(tag.name))
    const taggedExchanges = new Set(incoming.flatMap(tag => tag.exchanges))
    const taggedAsks = new Set(incoming.flatMap(tag => tag.asks))
    const reviewed = createsTag ? { exchanges: [], asks: [] } : {
      exchanges: [...new Set([
        ...document.reviewed.exchanges,
        ...stillUntagged.flatMap(item => item.kind === 'exchange' && !taggedExchanges.has(item.n) ? [item.n] : []),
      ])],
      asks: [...new Set([
        ...document.reviewed.asks,
        ...stillUntagged.flatMap(item => item.kind === 'ask' && !taggedAsks.has(item.id) ? [item.id] : []),
      ])],
    }
    await writeTags($, path, JSON.stringify({ tags, auto: document.auto, reviewed }))
    await load($)
  } catch (error) {
    $.ui.toast(`Auto-tagging stopped: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    tagRunning = false
    tagProgress = null
    $.ui.invalidate('ui.render')
  }
}

async function toggleAutoTag($: EngineInterface) {
  const ledger = currentLedger
  if (!ledger) return
  const exchanges = ledger.threads.flatMap(thread => thread.exchanges)
  const asks = [...ledger.open, ...ledger.closed]
  const enabled = !autoTagEnabled
  try {
    const { tags: path } = await pathsFor($)
    const document = parseTagDocument(
      await readFile($, path),
      exchanges.map(exchange => exchange.n),
      asks.map(ask => ask.id),
    )
    await writeTags($, path, JSON.stringify({ tags: document.tags, auto: enabled, reviewed: document.reviewed }))
    await load($)
    if (enabled) await runAutoTag($, true)
  } catch (error) {
    $.ui.toast(`Auto-tag setting failed: ${error instanceof Error ? error.message : String(error)}`)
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
        ('code' in cell && typeof cell.code !== 'boolean')) throw new Error('Invalid table result')
      const bold = 'bold' in cell ? cell.bold : undefined
      const italic = 'italic' in cell ? cell.italic : undefined
      const code = 'code' in cell ? cell.code : undefined
      return {
        text: cell.text,
        ...(typeof bold === 'boolean' ? { bold } : {}),
        ...(typeof italic === 'boolean' ? { italic } : {}),
        ...(typeof code === 'boolean' ? { code } : {}),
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

const clip = (text: string, width: number) =>
  width <= 0 ? '' : text.length <= width ? text : `${text.slice(0, width - 1)}…`
/** A run of a row label with its own styling; the runs read as one label. */
type LabelPart = { text: string; bold?: boolean; dim?: boolean; color?: string; force?: boolean }
/** On the terminal, clip the joined label to its columns, then cut the result back along the runs. */
const labelParts = (label: string | LabelPart[], columns: number, terminal: boolean): LabelPart[] => {
  const parts = typeof label === 'string' ? [{ text: label }] : label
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
    rows.push(row)
    rest = next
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

const span = (thread: Thread) => {
  const first = thread.exchanges[0]!.n
  const last = thread.exchanges[thread.exchanges.length - 1]!.n
  return first === last ? `#${first}` : `#${first}–${last}`
}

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

export async function scrollTo($: { ui: Pick<EngineInterface['ui'], 'scroll'> }, _n: number, messageId: string, fallbackId?: string): Promise<boolean> {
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

async function openHistoryFallback($: EngineInterface, n: number, entryId: string) {
  const toast = async (message: string) => { try { await $.ui.toast(message) } catch { /* Press handlers never throw. */ } }
  const unavailable = (reason: string) => toast(`#${n} is not in the transcript and no way to open agent history was found (${reason})`)
  try {
    if (!entryId) {
      await unavailable('the turn UUID is unavailable')
      return
    }
    const [home, path, herdrEnv, herdrBin, herdrPaneId, xdgCacheHome, sessionId] = await Promise.all([
      $.env.get('HOME'), $.env.get('PATH'), $.env.get('HERDR_ENV'), $.env.get('HERDR_BIN_PATH'),
      $.env.get('HERDR_PANE_ID'), $.env.get('XDG_CACHE_HOME'), $.session.id(),
    ])
    const searchPath = [
      ...(home ? [`${home}/util`, `${home}/.local/bin`, `${home}/.cargo/bin`] : []),
      '/opt/homebrew/bin', '/usr/local/bin', path,
    ].filter(Boolean).join(':')
    const located = await historyProcess($, ['sh', '-c', 'command -v agent-history'], { PATH: searchPath })
    const binary = located.exitCode === 0 ? located.stdout.trim() : ''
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
            AGHIST_SELECT_ENTRY: entryId,
          })
          if (result.exitCode === 0) {
            await toast(`opened #${n} in agent history (herdr split)`)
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
        const script = `#!/bin/sh\nexec ${shellQuote(binary)} --select-session ${shellQuote(selector)} --select-entry ${shellQuote(entryId)}\n`
        await $.fs.write(scriptPath, script)
        const executable = await historyProcess($, ['chmod', '700', scriptPath])
        if (executable.exitCode !== 0) throw new Error('could not make history script executable')
        const opened = await historyProcess($, ['open', '-a', 'Ghostty', scriptPath])
        if (opened.exitCode === 0) {
          await toast(`opened #${n} in agent history (new Ghostty window)`)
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

async function inspectItem($: EngineInterface, id: string, selectedN?: number, selectedK = 1) {
  const openIds = await read($, inspected)
  if (selectedN === undefined && openIds.includes(id)) return closeInspector($, id)
  const item = currentLedger?.items?.find(item => item.id === id)
  if (!item?.history.length) return
  const requested = selectedN === undefined ? itemSelections.get(id) : { n: selectedN, k: selectedK }
  const events = visibleItemEvents(item.history)
  const event = requested
    ? events.findLast(event => event.n === requested.n && (event.k ?? 1) === requested.k && event.line !== undefined)
      ?? events.find(event => event.n === requested.n && (event.k ?? 1) === requested.k)
      ?? events.at(-1)!
    : events.at(-1)!
  const { n } = event
  const k = event.k ?? 1
  itemSelections.set(id, { n, k })
  let previews = itemPreviews.get(id)
  if (!previews) { previews = new Map(); itemPreviews.set(id, previews) }
  const key = eventKey(n, k)
  if (selectedN !== undefined && previews.has(key)) {
    previews.delete(key)
    $.ui.invalidate('ui.render')
    return
  }
  const preview: ItemPreview = { n, k,
    ...(event.line !== undefined ? { line: event.line, lineId: event.lineId, state: event.state ?? item.on } : {}),
  }
  previews.set(key, preview)
  $.ui.invalidate('ui.render')
  if (!openIds.includes(id)) await update($, inspected, list => currentLedger?.items?.some(item => item.id === id)
    ? [...new Set([...list, id])] : list)
  let text: string | null = null
  try {
    text = await exchangeText($, n, k)
    const reply = /^## reply[ \t]*$/m.exec(text)
    if (reply) text = withoutNotificationInputs(text.slice(0, reply.index)) + text.slice(reply.index)
  } catch {
    // History remains useful without the binary.
  }
  if (itemPreviews.get(id)?.get(key) !== preview) return
  preview.text = text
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
  const list = await update($, openTurns, list => list.includes(key)
    ? list.filter(open => open !== key) : turnExists(key) ? [...list, key] : list)
  await refreshAgeTimer($)
  if (!list.includes(key)) { turnRequests.delete(key); return }
  await fetchTurnText($, n, k, part)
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
      const event = item && visibleItemEvents(item.history).at(-1)
      return event && !itemPreviews.get(id)?.size ? inspectItem($, id, event.n, event.k ?? 1) : undefined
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
    const fetched = await exchangeText($, n, k, part)
    const text = part === 'prompt' ? withoutNotificationInputs(fetched) : fetched
    if (turnRequests.get(key) !== request || !turnExists(key)) return
    const separator = part === 'prompt' ? text.search(/^---\r?$/m) : -1
    turnText.set(key, separator < 0 ? text : text.slice(0, separator).trimEnd())
  } catch {
    if (turnRequests.get(key) !== request || !turnExists(key)) return
    turnText.set(key, null)
    $.ui.toast(`#${n} is not in the transcript (inline text unavailable)`)
  }
  $.ui.invalidate('ui.render')
}

const STATE_GLYPHS: Record<SnapshotItem['on'], string> = {
  agent: '○', working: '◐', user: '↩', done: '✓', dropped: '✗',
}
const STATE_COLORS: Partial<Record<SnapshotItem['on'], string>> = {
  agent: '#93c5fd', working: '#fcd34d', user: '#fb923c',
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
  try {
    await $.command.run({ command: 'rename', args: title })
  } catch (error) {
    if (!titleFailuresNotified.has(title)) {
      titleFailuresNotified.add(title)
      $.ui.toast(`/rename refused: ${String(error)}`)
    }
  }
  await update($, appliedTitle, () => title)
}

async function applyLoadedTitle($: EngineInterface) {
  if (!(await read($, interactive))) return
  const title = currentLedger?.title
  if (!title || title === (await read($, appliedTitle))) return
  await renameTitle($, title)
}

function showTags(tags: readonly SemanticTag[], exchangeNs: readonly number[], askIds: readonly string[]) {
  const taggedNs = new Set(tags.flatMap(tag => tag.exchanges))
  const taggedAsks = new Set(tags.flatMap(tag => tag.asks))
  return [
    ...tags.map(tag => `- ${tag.name} (${tag.axis}): exchanges ${tag.exchanges.map(n => `#${n}`).join(' ') || '-'}; items ${tag.asks.join(' ') || '-'}`),
    `Untagged: exchanges ${exchangeNs.filter(n => !taggedNs.has(n)).map(n => `#${n}`).join(' ') || '-'}; items ${askIds.filter(id => !taggedAsks.has(id)).join(' ') || '-'}`,
  ].join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const isTopInteractive = e.isInteractive && e.surface !== null
    const sessionId = await $.session.id()
    const previousSessionId = await read($, activeSession)
    const sameSession = previousSessionId === null || previousSessionId === sessionId
    await update($, activeSession, () => sessionId)
    resetModuleState()
    if (!sameSession) {
      await resetViewState($)
      await update($, appliedTitle, () => null)
    }
    await update($, interactive, () => isTopInteractive)
    await $.command.register({ name: 'ledger', description: 'Show this session’s ledger beside the chat; reload resets a stuck or blank pane', argumentHint: '[reload|title]' })
    if (isTopInteractive) {
      await $.tool.register({
        name: 'ledger',
        description: 'Session ledger. brief: the state to reload after a compaction (title, thread, open items, recent gists). Show or amend it with item state updates, retrieve full prompt/reply text by exchange n (exchange, including before compaction), list its tags (tags), or replace the whole tag set (set_tags: each tag is name, optional from, exchanges, asks); not for routine use.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['show', 'brief', 'exchange', 'amend', 'tags', 'set_tags'] },
            n: { type: 'integer', minimum: 1, description: 'Exchange number; required for exchange, optional amendment point (latest by default).' },
            gist: { type: 'string' },
            thread: { type: 'string' },
            items: { type: 'array', items: { type: 'object', properties: {
              id: { type: 'string' },
              on: { type: 'string', enum: ['agent', 'working', 'user', 'done', 'dropped'] },
              text: { type: 'string' },
            }, required: ['id', 'on'] } },
            title: { type: 'string' },
            tags: { type: 'array', items: { type: 'object', properties: {
              name: { type: 'string' },
              from: { type: 'string' },
              axis: { type: 'string' },
              exchanges: { type: 'array', items: { type: 'number' } },
              asks: { type: 'array', items: { type: 'string' } },
            }, required: ['name', 'exchanges', 'asks'] } },
          },
          required: ['action'],
        },
      })
    }
    await load($)
    if (currentLedger) await threadOpenStatesFor($, currentLedger)
    await applyLoadedTitle($)
    // A plugin reload keeps which panels are open but not their fetched text: fetch it again.
    if (sameSession && previousSessionId !== null) void restoreOpenPanels($)
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    if (!(await read($, interactive)) || e.traits.includes('print') || e.traits.includes('teammate') || e.traits.includes('analysis')) return result
    // The launch shim already appended the instruction (it works even where org policy skips this hook).
    if ((await $.env.get('LEDGER_INSTRUCTION')) === 'shim') return result
    const text = await readFile($, `${$.plugin.root}/INSTRUCTION.md`)
    if (!text) return result
    const section = { id: 'ledger:session-ledger', text, scope: 'session' as const }
    return { sections: [...result.sections.filter(item => item.id !== section.id), section] }
  })

  on('command.run', { command: 'ledger' }, async ($, e) => {
    // The relief valve for a wedged or blank pane: drop all held state, refetch, reopen.
    if (e.args.trim() === 'reload') {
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
    const current = currentLedger
    if ((input.action === 'tags' || input.action === 'set_tags') && current) {
      const exchangeNs = current.threads.flatMap(thread => thread.exchanges).map(exchange => exchange.n)
      const askIds = [...current.open, ...current.closed].map(ask => ask.id)
      const { tags: path } = await pathsFor($)
      const document = parseTagDocument(await readFile($, path), exchangeNs, askIds)
      if (input.action === 'set_tags') {
        if (!Array.isArray(input.tags)) return { result: 'set_tags needs tags: [{ name, from?, exchanges, asks }].' }
        const next = replaceTags(document.tags, document.reviewed, input.tags, exchangeNs, askIds)
        await writeTags($, path, JSON.stringify({ tags: next.tags, auto: document.auto, reviewed: next.reviewed }))
        await load($)
        return { result: showTags(next.tags, exchangeNs, askIds) }
      }
      return { result: showTags(document.tags, exchangeNs, askIds) }
    }
    return { result: 'Use action show, brief, exchange with n, tags, set_tags, or amend.' }
  })

  // Any press in the pane clears pinned tag highlights; hovering never does.
  // The press handler runs first: a transcript scroll is honoured only while it answers the person's input.
  on('ui.press', async ($, e, next) => {
    // Clear before the button runs, so a link can establish a fresh landing.
    if (e.plugin === 'ledger' && e.component === 'Pane') {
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
    const result = await next(e)
    if (e.plugin === 'ledger' && e.component === 'Pane') {
      if ((await read($, pinned)).length > 0) await update($, pinned, () => [])
      // Keep a content toggle where it was pressed; fetching or rendering never scrolls.
      let key = e.element === 'archived-section-collapse' ? 'archived-section-toggle'
        : /^(x:|thread:|turn:|turn-text:|ask:|closed:|item-event:|item-insert:|item-expand-all:|item-archive-(done|drop|confirm|cancel):|focus-gap:|anchor-(above|below):)/.test(e.element) ||
          ['expand-all', 'collapse-all', 'open-collapse-all', 'archived-section-toggle', 'archived-older', 'focus-show-all'].includes(e.element) ? e.element : null
      // Disappearing controls anchor real headers, not blank Text (whose keys the native renderer drops).
      if (key === 'focus-show-all') key = 'threads-header'
      const archiveId = /^item-archive-(?:done|drop|confirm|cancel):(.+)$/.exec(e.element)?.[1]
      if (archiveId) key = currentLedger?.open.some(item => item.id === archiveId) ? `ask:${archiveId}` : 'open-items-header'
      if (key === 'archived-older' && closedLimit >= (currentLedger?.closed.length ?? 0)) key = 'archived-section-toggle'
      if (key === 'open-collapse-all' && currentLedger) {
        const visible = filterLedger(currentLedger, (await read($, search)).trim())
        key = visible.open.length > 0 ? 'open-items-header' : visible.closed.length > 0 ? 'archived-section-toggle' : 'threads-header'
      }
      // Anchor again once the host has redrawn: the first scroll meets the stale frame, where the
      // row is still visible, so rows inserted above it (an inspector closing) would push it off.
      const block = /^(ask:|closed:|item-expand-all:)/.test(e.element) ? 'start' : 'nearest'
      if (key) try {
        const press = panePressVersion
        await $.ui.scroll({ to: { key }, in: PANE, block })
        for (const ms of REANCHOR_SCHEDULE) {
          await $.clock.sleep(ms)
          if (press !== panePressVersion) break // a newer press owns the scroll now
          await $.ui.scroll({ to: { key }, in: PANE, block })
        }
      } catch { /* Pane no longer placed. */ }
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    await load($)
    // The transcript can lag the answer: retry briefly while its trailer is not on disk yet.
    if (e.reason === 'answer' && stripLedgerTrailer(e.answer) !== e.answer) {
      for (const ms of [100, 200, 400, 800]) {
        if (currentLedger?.threads.flatMap(thread => thread.exchanges).at(-1)?.pending !== true) break
        await $.clock.sleep(ms)
        await load($)
      }
    }
    const latest = currentLedger?.threads.flatMap(thread => thread.exchanges).at(-1)
    const items = currentLedger?.items ?? []
    questionHint = latest?.finalLast?.endsWith('?') === true &&
      !items.some(item => item.history.some(event => event.n === latest.n && event.on === 'user'))
    const latestK = latest && turnsOf(latest).at(-1)?.k
    const changedTo = (state: SnapshotItem['on']) => items.filter(item => visibleItemEvents(item.history)
      .some(event => event.n === latest?.n && (event.k ?? 1) === latestK && event.on === state)).length
    const done = changedTo('done')
    const dropped = changedTo('dropped')
    const working = changedTo('working')
    changeSummary = done || dropped || working ? ` · ${[working ? `◐${working}` : '', done ? `✓${done}` : '', dropped ? `✗${dropped}` : ''].filter(Boolean).join(' ')} this turn` : ''
    await applyLoadedTitle($)
    await runAutoTag($)
    return result
  })

  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => {
    const text = stripLedgerTrailer(e.props.text)
    return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
  })

  on('ui.render', { component: 'InfoNotice' }, ($, e, next) => {
    const text = stripLedgerTrailer(e.props.text)
    return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
  })

  on('ui.render', { component: 'UserMessage' }, ($, e, next) => {
    const text = stripLedgerTrailer(e.props.text)
    return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
  })

  // The band's open/hide label follows the pane, however it was opened or closed.
  on('ui.open', async ($, e, next) => {
    const result = await next(e)
    if (e.id === PANE) {
      $.ui.invalidate('ui.render')
      try { await $.ui.scroll({ to: 'end', in: PANE }) } catch { /* Pane no longer placed. */ }
    }
    return result
  })
  on('ui.close', async ($, e, next) => {
    const result = await next(e)
    if (e.id === PANE) $.ui.invalidate('ui.render')
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const l = currentLedger
    if (e.props.hasSurvey || !l) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    // Other mods (image-view's paste thumbnails) draw here too: keep theirs below ours.
    const below = await next(e)
    const threadCount = `${l.threads.length} ${l.threads.length === 1 ? 'thread' : 'threads'}`
    const pins = await read($, pinned)
    // Shown, not merely open: a pane tabbed behind another still reads "open", which brings it forward.
    const paneUp = (await $.ui.panes()).some(pane => pane.id === PANE && pane.isShown)
    const counts = ([
      ['working', '◐', l.open.filter(item => item.on === 'working').length],
      ['user', '↩', l.open.filter(item => item.on === 'user').length],
    ] as const).filter(([, , count]) => count > 0)
    const row = (
      <Box>
        <Text dimColor>
          ledger · {l.count} exchanges · {threadCount} · {l.open.length} open{counts.length > 0 ? [
            ' · ',
            ...counts.flatMap(([state, glyph, count], index) => [
              ...(index > 0 ? [' '] : []),
              <Text key={`open-count:${state}`} color={STATE_COLORS[state]}>{`${glyph}${count}`}</Text>,
            ]),
          ] : null}
          {backfillProgress ? ` · backfilling ${backfillProgress.done}/${backfillProgress.total}` : ''}{tagProgress ? ` · ${tagProgress}` : ''}{questionHint ? ' · untracked question?' : ''}{changeSummary}{' '}
        </Text>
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
    return (
      <Box flexDirection="column">
        {row}
        {currentTags.length > 0 && (
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            {currentTags.map(tag => (
              <Box
                key={`tag-chip:${encodeURIComponent(tag.name)}`}
                backgroundColor={pins.includes(tag.name) ? tagColor(tag.color ?? 0).bg : undefined}
                hover={{ scope: tagScope(tag.name), backgroundColor: tagColor(tag.color ?? 0).bg }}
              >
                <Button
                  key={`tag-pin:${encodeURIComponent(tag.name)}`}
                  plain
                  label={tag.name}
                  onPress={() => void update($, pinned, list => list.includes(tag.name) ? list.filter(name => name !== tag.name) : [...list, tag.name])}
                >
                  {pins.includes(tag.name) && <Text color={tagColor(tag.color ?? 0).fg} weight="bold">◆ </Text>}
                  <Text color={tagColor(tag.color ?? 0).fg} weight={pins.includes(tag.name) ? 'bold' : undefined}>
                    {e.surface === 'terminal' ? followedAsks(tag).reduce<JSX.Element | string>((child, id) => <Text hover={{ scope: `item:${id}`, backgroundColor: tagColor(tag.color ?? 0).bg }}>{child}</Text>, tag.name) : tag.name}
                  </Text>
                </Button>
                <Button key={`tag-remove:${encodeURIComponent(tag.name)}`} label=" ×" plain onPress={() => void removeTag($, tag.name)} />
              </Box>
            ))}
          </Box>
        )}
        {below}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    try {
      return await drawPane()
    } catch (error) {
      // Never leave the pane blank: say what broke and how to recover.
      const { Text } = $.ui.resolve(e)
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim()
      return <Text dimColor wrap="truncate-end">{`ledger pane failed: ${reason} — run /ledger reload`}</Text>
    }
    // The pane's whole drawing; kept at the handler's indentation to keep this diff small.
    async function drawPane() {
    const elements = $.ui.resolve(e)
    const { Box, Button, Markdown, Text } = elements
    const terminal = e.surface === 'terminal'
    const Image = terminal && 'Image' in elements ? elements.Image : undefined
    const Svg = !terminal && 'Svg' in elements ? elements.Svg : undefined
    const diagramFormat = terminal ? 'png' : 'svg'
    const Input = 'Input' in elements ? elements.Input : undefined
    const l = currentLedger
    if (unavailableReason !== null) return <Text dimColor wrap="truncate-end">{`agent-ledger unavailable: ${unavailableReason.replace(/\s+/g, ' ').trim()} (make install)`}</Text>
    if (!l) return <Text dimColor>No ledger yet for this session.</Text>
    const flipped = await read($, toggled)
    const threadOpenValue = (await read($, threadStates)) ?? {}
    const query = (await read($, search)).trim()
    const pins = await read($, pinned)
    const exchangeNs = await read($, openExchanges)
    const turnKeys = await read($, openTurns)
    const inspectedIds = await read($, inspected)
    // A search shows only matching rows, with every section holding a match opened.
    const v = query ? filterLedger(l, query) : l
    // Pinned tags open the sections holding their members, so scrolling shows every hit.
    const pinnedTags = currentTags.filter(tag => pins.includes(tag.name))
    const pinnedNs = new Set(pinnedTags.flatMap(tag => tag.exchanges))
    const pinnedAsks = new Set(pinnedTags.flatMap(tag => tag.asks))
    const focus = new Set((l.items ?? []).filter(item => inspectedIds.includes(item.id)).flatMap(item => item.history.map(event => event.n)))
    const focusNs = [...focus].sort((a, b) => a - b)
    const signature = focusNs.join(',')
    if (signature !== focusSignature) {
      focusSignature = signature
      focusShowAll = false
      unfoldedExchanges.clear()
    }
    const closedOpen = !!query || v.closed.some(ask => pinnedAsks.has(ask.id) || inspectedIds.includes(ask.id)) || flipped.includes(0)
    const baseThreadOpen = (thread: Thread) => isOpen(l, thread, threadOpenValue)
    const threadOpen = (thread: Thread) => query || thread.exchanges.some(exchange => focus.has(exchange.n) || unfoldedExchanges.has(exchange.n) || pinnedNs.has(exchange.n) || exchangeNs.includes(exchange.n)) ? true : baseThreadOpen(thread)
    const sortedClosed = [...v.closed].sort((a, b) => a.closedN - b.closedN || a.n - b.n)
    // Keep inspected archives in view even when new closures push them off a page.
    if (!query) for (const [index, item] of sortedClosed.entries()) {
      if (inspectedIds.includes(item.id)) closedLimit = Math.max(closedLimit, Math.ceil((sortedClosed.length - index) / ARCHIVED_PAGE) * ARCHIVED_PAGE)
    }
    const visibleClosed = query ? sortedClosed : sortedClosed.slice(-closedLimit)
    const openOrder = { agent: 0, working: 1, user: 2 }
    const sortedOpen = [...v.open].sort((a, b) => openOrder[a.on] - openOrder[b.on] || a.n - b.n)
    const knownStatuses = Object.keys(CLOSED_STATUS_GLYPHS) as ClosedAsk['status'][]
    const statuses = [...new Set(l.closed.map(ask => ask.status))]
    const legendStatuses = [
      ...knownStatuses.filter(status => statuses.includes(status)),
      ...statuses.filter(status => !Object.hasOwn(CLOSED_STATUS_GLYPHS, status)),
    ]
    // Counted per state so the header answers "how many wait on me" at a glance.
    const openLegend = ([['agent', 'agent'], ['working', 'working'], ['user', 'waits on you']] as const)
      .flatMap(([state, label]) => {
        const count = v.open.filter(ask => ask.on === state).length
        return count > 0 ? [{ state, segment: `${STATE_GLYPHS[state]} ${count} ${label}` }] : []
      })
    const width = e.props.bodyColumns > 0 ? e.props.bodyColumns : 40
    // Outer exchange/item border (2), nested reply border (2), reply padding (2).
    const innerWidth = Math.max(1, width - 2)
    const contentWidth = Math.max(1, innerWidth - 4)
    // An open exchange's turn rows and panels sit one column in from its header.
    const childWidth = Math.max(1, innerWidth - 1)
    const rowLabel = (text: string, columns = width) => terminal ? clip(text, columns) : text
    const turnParts = (n: number, turn: Turn): TurnPart[] => [...(turn.k === 1 ? ['prompt' as const] : []),
      ...(turn.inputs ?? []).flatMap((input, i) => input.kind === 'you' ? [`input:${i}` as const] : []),
      ...(hasTrailer(l, n, turn) ? ['reply' as const] : [])]
    const visibleExchangeNs = exchangeNs.filter(n => v.threads.some(thread => thread.exchanges.some(exchange => exchange.n === n)))
    const turnAt = (n: number, k: number) => l.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === n)
      ?.turns?.find(turn => turn.k === k)
    // Item event previews label their reply with its age too, so they keep the timer alive.
    const previewTimestamps = inspectedIds.flatMap(id => [...(itemPreviews.get(id)?.values() ?? [])]
      .flatMap(preview => turnAt(preview.n, preview.k)?.finalTs ?? []))
    const timestamps = [...openPreviewTimestamps(visibleExchangeNs, turnKeys), ...previewTimestamps]
    const now = timestamps.length > 0 ? await $.clock.now() : 0
    syncAgeTimer($, timestamps, now)
    const turnItems = (n: number, k: number) => (l.items ?? []).flatMap(item => {
      const events = visibleItemEvents(item.history)
      let occurrence = 0
      return events.flatMap((event, index) => {
        if (event.n !== n || (event.k ?? 1) !== k) return []
        const base = `turn-item:${n}:${k}:${item.id}`
        const key = occurrence === 0 ? base : `${base}:event:${occurrence}`
        occurrence++
        const glyph = index === 0 ? '+' : event.on ? STATE_GLYPHS[event.on] : '✎'
        return [{ id: item.id, key, glyph, on: index > 0 && (event.on === 'agent' || event.on === 'working' || event.on === 'user') ? event.on : undefined }]
      })
    })
    const turnAnchors = (n: number, k: number): AnchoredEvent[] => (l.items ?? []).flatMap(item => {
      let state: SnapshotItem['on'] | undefined
      return item.history.flatMap(event => {
        state = event.on ?? state
        return event.n === n && (event.k ?? 1) === k && event.line !== undefined
          ? [{ id: item.id, on: state ?? item.on, line: event.line, lineId: event.lineId }]
          : []
      })
    })
    const revealItem = async (id: string, origin: string, n: number, k: number) => {
      const version = panePressVersion
      const archived = [...l.closed].sort((a, b) => a.closedN - b.closedN || a.n - b.n)
      const index = archived.findIndex(item => item.id === id)
      if (index >= 0) {
        closedLimit = Math.max(closedLimit, Math.ceil((archived.length - index) / ARCHIVED_PAGE) * ARCHIVED_PAGE)
        await update($, toggled, list => [...new Set([...list, 0])])
      }
      if (query) await searchItems($, '')
      if (!(await read($, inspected)).includes(id)) await inspectItem($, id)
      if (version !== panePressVersion) return
      const target = index >= 0 ? `closed:${id}` : `ask:${id}`
      landing = { target, origin, n, k }
      $.ui.invalidate('ui.render')
      try { await $.ui.scroll({ to: { key: target }, in: PANE, block: 'center' }) } catch { /* Pane no longer placed. */ }
    }
    // A conservative terminal estimate. Diagrams/tables and missing text are unknown.
    const wrapped = (text: string, columns: number) => text.split(/\r?\n/).reduce((rows, line) => rows + Math.max(1, Math.ceil([...line].length / columns)), 0)
    const panelRows = (text: string | null | undefined, prompt: boolean) => text == null || /[^\x20-\x7e\r\n]/.test(text) ? Infinity
      : !prompt && /```|^\s*\|/m.test(text) ? Infinity : wrapped(text, prompt ? Math.max(1, innerWidth - 2) : contentWidth) + (prompt ? 0 : 2)
    const pendingAtTop = l.threads.some(thread => thread.exchanges.some(exchange => exchange.pending)) && !backfillRunning
    let estimatedRows = (l.title ? 1 : 0) + 1 + (Input ? 1 : 0) + (query ? 1 : 0) + 1 + (tagProgress ? 1 : 0) +
      (pendingAtTop ? 1 : 0) + 1 + 1 + l.compactions.filter(compact => compact.n === 0).length + l.titles.filter(title => title.n === 0).length
    const rowHeaders: { key: string; row: number }[] = []
    let firstFocusRow: number | undefined
    let lastItemRow = 0
    for (const thread of v.threads) {
      rowHeaders.push({ key: `thread:${thread.exchanges[0]!.n}`, row: estimatedRows })
      estimatedRows++
      if (!threadOpen(thread)) continue
      for (const exchange of thread.exchanges) {
        if (focus.has(exchange.n) && firstFocusRow === undefined) firstFocusRow = estimatedRows
        rowHeaders.push({ key: `x:${exchange.n}`, row: estimatedRows })
        estimatedRows++
        if (exchangeNs.includes(exchange.n)) estimatedRows += 2 // Outer border.
        if (exchangeNs.includes(exchange.n)) for (const turn of turnsOf(exchange)) {
          const parts = turnParts(exchange.n, turn)
          estimatedRows += parts.length + turnItems(exchange.n, turn.k).length
          for (const part of parts) if (turnKeys.includes(`${exchange.n}:${turn.k}:${part}`)) {
            const input = part.startsWith('input:') ? turn.inputs?.[Number(part.split(':')[1])] : undefined
            estimatedRows += panelRows(input?.text ?? turnText.get(`${exchange.n}:${turn.k}:${part}`), part === 'prompt' || !!input)
          }
        }
        estimatedRows += l.compactions.filter(c => c.n === exchange.n).length + l.titles.filter(t => t.n === exchange.n).length
      }
    }
    const estimateItem = (id: string) => {
      rowHeaders.push({ key: l.open.some(item => item.id === id) ? `ask:${id}` : `closed:${id}:raised`, row: estimatedRows })
      estimatedRows++
      if (!inspectedIds.includes(id)) return
      const item = l.items?.find(item => item.id === id)
      const lines = item ? itemTimeline(item) : []
      const relationRows = item ? (item.parents?.length ?? 0) + (item.children?.length ? 1 : 0) +
        ((item.on === 'done' || item.on === 'dropped') && item.into ? 1 : 0) + (item.absorbed?.length ? 1 : 0) : 0
      estimatedRows += 2 + relationRows + (lines.length > 1 ? lines.length : 0) + (l.open.some(item => item.id === id) ? 1 : 0) // Border, timeline, relation links, archive controls.
      for (const preview of itemPreviews.get(id)?.values() ?? []) {
        if (preview.text == null) estimatedRows = Infinity
        else {
          const parts = previewParts(preview.text, preview.k)
          if (parts.prompt !== null) estimatedRows += panelRows(parts.prompt, true)
          estimatedRows += panelRows(parts.reply, false)
        }
      }
      lastItemRow = estimatedRows
    }
    if (v.closed.length) {
      estimatedRows += 2
      if (closedOpen) {
        if (visibleClosed.length < sortedClosed.length) estimatedRows++
        for (const item of visibleClosed) estimateItem(item.id)
        estimatedRows++ // Footer collapse.
      }
    }
    if (v.open.length) estimatedRows += 2
    for (const item of sortedOpen) estimateItem(item.id)
    const fits = terminal && e.props.bodyColumns > 0 && firstFocusRow !== undefined &&
      Number.isFinite(lastItemRow - firstFocusRow) && lastItemRow - firstFocusRow <= e.props.scroll.bodyRows
    const filtering = focus.size > 0 && !fits && !focusShowAll
    paneLayout = {
      offset: e.props.scroll.offset,
      bodyRows: e.props.scroll.bodyRows,
      totalRows: estimatedRows + (filtering ? 1 : 0),
      headers: filtering ? rowHeaders.map(header => ({ ...header, row: header.row + 1 })) : rowHeaders,
    }
    // Inspecting collapses every thread to the item's exchanges, but exchanges the person expanded stay.
    const kept = (n: number) => focus.has(n) || unfoldedExchanges.has(n) || exchangeNs.includes(n)
    const gaps = new Map<number, number[]>()
    if (filtering) {
      let run: number[] = []
      const flush = () => { if (run.length) gaps.set(run[0]!, run); run = [] }
      for (const exchange of v.threads.flatMap(thread => thread.exchanges)) {
        if (kept(exchange.n)) flush()
        else run.push(exchange.n)
      }
      flush()
    }
    // Snapshot edges, not effective timeline changes: even a no-op can touch a turn.
    const history = new Map((l.items ?? []).map(item => [item.id,
      [...new Set(item.history.map(event => eventKey(event.n, event.k ?? 1)))]]))
    const turnMembers = new Map<string, string[]>()
    const exchangeMembers = new Map<number, string[]>()
    for (const [id, turns] of history) {
      for (const turn of turns) turnMembers.set(turn, [...(turnMembers.get(turn) ?? []), id])
      for (const n of new Set(turns.map(turn => Number(turn.split(':')[0]))))
        exchangeMembers.set(n, [...(exchangeMembers.get(n) ?? []), id])
    }
    type Follow = { scope: string; inverse?: true; bold?: true }
    const follows = (strong: string[], subtle: string[] = []): Follow[] => {
      const first = [...new Set(strong)].slice(0, FOLLOW_CAP)
      const second = [...new Set(subtle)].filter(scope => !first.includes(scope)).slice(0, Math.max(0, 12 - first.length))
      return [...first.map(scope => ({ scope, inverse: true as const })),
        ...second.map(scope => ({ scope, bold: true as const }))]
    }
    const relatedTurns = (ids: string[]) => [...new Set(ids.flatMap(id => history.get(id) ?? []))]
    const exchangeFollow = (n: number) => {
      const ids = exchangeMembers.get(n) ?? []
      const others = relatedTurns(ids).filter(turn => Number(turn.split(':')[0]) !== n)
      return follows(ids.map(id => `item:${id}`),
        [...others.map(turn => `x:${turn.split(':')[0]}`), ...others.map(turn => `t:${turn}`)])
    }
    const turnFollow = (n: number, k: number) => {
      const key = eventKey(n, k)
      const ids = turnMembers.get(key) ?? []
      return follows(ids.map(id => `item:${id}`), relatedTurns(ids).filter(turn => turn !== key).map(turn => `t:${turn}`))
    }
    const itemRelated = (id: string) => [...new Set((history.get(id) ?? []).flatMap(turn => turnMembers.get(turn) ?? [])
      .filter(other => other !== id))]
    const itemFollow = (id: string) => {
      const turns = history.get(id) ?? []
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
    const imagePreviews = (n: number, k: number, role: TurnImage['role']) => {
      const images = (turnImages.get(`${n}:${k}`) ?? []).filter(image => image.role === role)
      if (images.length === 0) return null
      const columns = Math.max(1, Math.min(contentWidth - 2, 60))
      return <Box key={`turn-images:${n}:${k}:${role}`} flexDirection="column" rowGap={1}>
        {images.map((image, index) => Image
          // Terminal cells are about twice as tall as they are wide.
          ? <Image key={`turn-image:${n}:${k}:${role}:${index}`} source={{ file: image.png.path, format: 'png' }} columns={columns}
            rows={Math.max(1, Math.min(255, Math.round(columns * image.png.height / image.png.width / 2)))} alt="image" />
          : Svg && image.svgSource
            ? <Svg key={`turn-image:${n}:${k}:${role}:${index}`} source={image.svgSource} alt="image" width={Math.min(image.svg.width, 480)} />
            : null)}
      </Box>
    }
    const followLabel = (label: JSX.Element | string | (JSX.Element | string)[], subscriptions: Follow[]) => subscriptions.reduce<JSX.Element | string | (JSX.Element | string)[]>(
      (child, hover) => <Text hover={hover}>{child}</Text>, label)
    const ruleFiller = () => <Box flexGrow={1} width={0} minWidth={0} height={1} overflow="hidden">
      <Text>{terminal ? '─'.repeat(400) : ' '}</Text>
    </Box>
    const exchangeBody = (text: string, key: string, isCurrent: () => boolean, bodyWidth = contentWidth) => {
      const chunks = splitInline(text, terminal)
      if (!chunks) return <Markdown text={text} />
      return chunks.map((chunk, index) => {
        if (chunk.kind === 'markdown') return <Markdown key={`${key}:markdown:${index}`} text={chunk.markdown} />
        if (chunk.kind === 'table') {
          const cacheKey = tableCacheKey(chunk.source, bodyWidth)
          const lines = tableCache.get(cacheKey)
          if (!tableCache.has(cacheKey)) renderTable($, chunk.source, bodyWidth, isCurrent)
          if (!lines) return <Markdown key={`${key}:markdown:${index}`} text={chunk.markdown} />
          return (
            <Box key={`${key}:table:${index}`} flexDirection="column">
              {lines.map((line, row) => (
                <Text key={`${key}:table:${index}:row:${row}`} wrap="truncate-end">
                  {line.map((cell, column) => (
                    <Text key={`${key}:table:${index}:row:${row}:cell:${column}`}
                      bold={cell.bold || undefined} italic={cell.italic || undefined} color={cell.code ? 'suggestion' : undefined}
                    >{cell.text}</Text>
                  ))}
                </Text>
              ))}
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
    const anchorCaption = (events: AnchoredEvent[], key: string) => events.length === 1
      ? <Text key={key} color={STATE_COLORS[events[0]!.on]}>{`▸ ${STATE_GLYPHS[events[0]!.on]} ${events[0]!.id} → ${events[0]!.on}`}</Text>
      : <Text key={key}>
          {'▸ '}{events.map((event, index) => <Text key={`${key}:event:${index}`} color={STATE_COLORS[event.on]}>
            {`${index ? ' · ' : ''}${STATE_GLYPHS[event.on]} ${event.id} → ${event.on}`}
          </Text>)}
        </Text>
    const anchorRail = (text: string, key: string, events: AnchoredEvent[], isCurrent: () => boolean, bodyWidth = contentWidth) => {
      const color = STATE_COLORS[events[0]!.on]
      return <Box key={`anchor-rail:${key}`} flexDirection="column">
        {anchorCaption(events, `anchor-caption:${key}`)}
        <Box key={`anchor-rail:${key}:body`} flexDirection="row" columnGap={1}>
          <Box key={`anchor-rail:${key}:gutter`} width={1} backgroundColor={color} />
          <Box key={`anchor-rail:${key}:content`} flexGrow={1} flexDirection="column">
            {exchangeBody(text, `${key}:body`, isCurrent, bodyWidth)}
          </Box>
        </Box>
      </Box>
    }
    const anchoredReply = (text: string, key: string, isCurrent: () => boolean, events: AnchoredEvent[], bodyWidth = contentWidth) => {
      if (!events.length) return exchangeBody(text, key, isCurrent, bodyWidth)
      const lines = text.split('\n')
      const groups: { start: number; end: number; events: AnchoredEvent[] }[] = []
      for (const event of events) {
        if (event.line < 0 || event.line >= lines.length) continue
        const [start, end] = anchorBlock(lines, event.line)
        const group = groups.find(group => group.start === start && group.end === end)
        if (group) group.events.push(event)
        else groups.push({ start, end, events: [event] })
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
        rendered.push(anchorRail(lines.slice(group.start, group.end + 1).join('\n'), `${key}:${group.start}`, group.events, isCurrent, bodyWidth))
        cursor = group.end + 1
      }
      if (cursor < lines.length) {
        const after = '\n' + lines.slice(cursor).join('\n')
        appendBody(after, `${key}:after`)
      }
      return rendered
    }
    const itemJump = (id: string, n: number, k: number) => (
      <Button key={`item-jump:${id}:${n}${k > 1 ? `·${k}` : ''}`} label="jump" onPress={async () => {
        const exchange = l.threads.flatMap(thread => thread.exchanges).find(exchange => exchange.n === n)
        const turn = exchange && turnsOf(exchange).find(turn => turn.k === k)
        const item = l.items?.find(item => item.id === id)
        const lineId = item?.history.findLast(event => event.n === n && (event.k ?? 1) === k && event.line !== undefined)?.lineId
        const target = turn && (lineId ?? turn.finalId ?? turn.startId)
        const fallbackId = turn && (lineId ? turn.finalId ?? turn.startId : turn.startId)
        if (!turn || !target || !await scrollTo($, n, target, fallbackId)) await openHistoryFallback($, n, target ?? '')
      }} />
    )
    const landingFor = (id: string) => landing?.target === `ask:${id}` || landing?.target === `closed:${id}`
    const backButton = (id: string) => {
      const link = landingFor(id) ? landing : null
      return link && <Button key="link-back" plain label={`[ ← back to #${link.n}·${link.k} ]`} onPress={async () => {
        landing = null
        $.ui.invalidate('ui.render')
        try { await $.ui.scroll({ to: { key: link.origin }, in: PANE, block: 'center' }) } catch { /* Pane no longer placed. */ }
      }} />
    }
    const itemInspector = (id: string, header: JSX.Element | ((actions: JSX.Element | null) => JSX.Element), layout?: { width: number; columns: number }) => {
      const renderHeader = (actions: JSX.Element | null) => typeof header === 'function' ? header(actions) : header
      if (!inspectedIds.includes(id)) return renderHeader(null)
      const item = l.items?.find(item => item.id === id)
      if (!item?.history.length) return null
      const lines = itemTimeline(item)
      const sourceK = item.history.at(-1)?.k ?? 1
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
        ...(item.parents ?? []).map((parent, index) => relationLine(`parent-${index}`, `↖ ${parent.rel === 'followup' ? 'followup of ' : 'split from '}`, [parent.id])),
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
        for (const line of lines) {
          if (!itemPreviews.get(id)?.has(eventKey(line.n, line.k))) await inspectItem($, id, line.n, line.k)
        }
      }} />
      const promptButton = <Button key={`item-insert:${id}`} label="↙ prompt" onPress={async () => {
        const result = await $.prompt.fill({ text: `ledger item ${id} (#${item.n}: ${item.text ?? ''}) `, mode: 'insert' })
        if (!result.isFilled) $.ui.toast('prompt box unavailable')
      }} />
      const archiveButtons = open && (pending
        ? <>
            <Text dimColor>{`${pending === 'done' ? 'done' : 'drop'} ${id}?`}</Text>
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
      const controls = <Box key={`item-actions:${id}`} flexDirection="row" columnGap={1}>
        {/* Least to most dangerous: view, draft, archive. */}
        {expandAllButton}
        {promptButton}
        {archiveButtons}
      </Box>
      const promptText = pending && `${pending === 'done' ? 'done' : 'drop'} ${id}?`
      const buttonWidth = (label: string) => [...label].length + 4
      const expandAllWidth = buttonWidth('▼ all')
      const actionsWidth = open
        ? pending
          ? buttonWidth('↙ prompt') + promptText!.length + buttonWidth('confirm') + buttonWidth('cancel') + expandAllWidth + 4
          : buttonWidth('↙ prompt') + buttonWidth('✓ done') + buttonWidth('✗ drop') + expandAllWidth + 3
        : expandAllWidth + buttonWidth('↙ prompt') + 1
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
            const text = preview?.text
            const parts = text != null ? previewParts(text, line.k) : null
            const isCurrent = () => itemPreviews.get(id)?.get(eventKey(line.n, line.k)) === preview && preview?.text === text
            const eventLabel: LabelPart[] = [{ text: `#${line.n}${line.k > 1 ? `·${line.k}` : ''} ` }]
            line.changes.forEach((change, changeIndex) => {
              if (changeIndex) eventLabel.push({ text: ', ' })
              eventLabel.push(...change.segments.map(segment => ({
                text: segment.text.replace(/[\r\n\t]+/g, ' '), color: segment.color, bold: segment.bold, force: true,
              })))
            })
            const related = itemRelated(id).map(other => `item:${other}`)
            const subscriptions = follows([`x:${line.n}`, `t:${line.n}:${line.k}`], related)
            return <Box key={`${key}:block`} flexDirection="column">
              <Box key={`${key}:fields`} flexDirection="row" paddingLeft={2} columnGap={1}>
                <Text>{index === lines.length - 1 ? '└ ' : '├ '}</Text>
                {itemJump(id, line.n, line.k)}
                {row(key, eventLabel, () => inspectItem($, id, line.n, line.k), false, rowHover(key), subscriptions,
                  Math.max(1, innerWidth - 14), !!preview, 'truncate-end')}
                {line.anchors.length > 0 && <Text key={`${key}:anchor-marker`} dimColor>¶</Text>}
              </Box>
              {preview && <Box key={`${key}:preview`} flexDirection="column">
                {parts ? <>
                  {parts.prompt !== null && <Box key={`${key}:prompt`} flexDirection="column" paddingX={1}>
                    <Text color={USER_TURN_FG}>{parts.prompt.trimEnd()}</Text>
                  </Box>}
                  <Box key={`${key}:reply`} flexDirection="column" borderStyle="round" borderColor={REPLY_BORDER}
                    borderDimColor={line.k > 1 || undefined} paddingX={1}>
                    {(() => {
                      const finalTs = turnAt(line.n, line.k)?.finalTs
                      const ago = finalTs ? formatAgo(finalTs, now) : ''
                      return <Text key={`${key}:reply-heading`}><Text bold>reply</Text>{ago && <Text dimColor>{` · ${ago}`}</Text>}</Text>
                    })()}
                    {preview.line === undefined ? exchangeBody(parts.reply.replace(/^## reply[ \t]*\r?\n?/, ''), `${key}:reply`, isCurrent) : (() => {
                      const body = parts.reply!.replace(/^## reply[ \t]*\r?\n?/, '')
                      const replyLines = body.split('\n')
                      if (preview.line! < 0 || preview.line! >= replyLines.length) return exchangeBody(parts.reply, `${key}:reply`, isCurrent)
                      const [start, end] = anchorBlock(replyLines, preview.line!)
                      const aboveFirst = Math.max(0, start - 3)
                      const aboveStart = aboveFirst < start ? anchorBlock(replyLines, aboveFirst)[0] : start
                      const belowFirst = end + 1
                      const belowLast = Math.min(replyLines.length - 1, belowFirst + 2)
                      const belowEnd = belowFirst <= belowLast ? anchorBlock(replyLines, belowLast)[1] + 1 : belowFirst
                      const aboveHidden = aboveStart
                      const belowHidden = replyLines.length - belowEnd
                      const aboveKey = anchorContextKey(id, line.n, line.k, 'above')
                      const belowKey = anchorContextKey(id, line.n, line.k, 'below')
                      const aboveExpanded = anchorContexts.has(aboveKey)
                      const belowExpanded = anchorContexts.has(belowKey)
                      const above = aboveExpanded ? replyLines.slice(0, start) : replyLines.slice(aboveStart, start)
                      const below = belowExpanded ? replyLines.slice(end + 1) : replyLines.slice(end + 1, belowEnd)
                      const state = preview.state ?? item.on
                      const event = { id, on: state, line: preview.line!, lineId: preview.lineId }
                      const toggleContext = (contextKey: string) => {
                        anchorContexts.add(contextKey)
                        $.ui.invalidate('ui.render')
                      }
                      return <Box flexDirection="column">
                        {aboveHidden > 0 && !aboveExpanded && <Button key={`anchor-above:${id}:${line.n}:${aboveHidden}:${line.k}`} plain dimColor
                          label={`≡ ${aboveHidden} lines above`} onPress={() => toggleContext(aboveKey)} />}
                        {above.length > 0 && exchangeBody(`${above.join('\n')}\n`, `${key}:above`, isCurrent)}
                        {anchorRail(replyLines.slice(start, end + 1).join('\n'), `${key}:reply:${start}`, [event], isCurrent)}
                        {belowHidden > 0 && !belowExpanded && <Button key={`anchor-below:${id}:${line.n}:${belowHidden}:${line.k}`} plain dimColor
                          label={`≡ ${belowHidden} lines below`} onPress={() => toggleContext(belowKey)} />}
                        {below.length > 0 && exchangeBody(`\n${below.join('\n')}`, `${key}:below`, isCurrent)}
                      </Box>
                    })()}
                  </Box>
                </> : <Text dimColor>{text === null ? 'exchange text unavailable' : 'loading exchange…'}</Text>}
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
          let child: JSX.Element | string = part.bold || part.dim || part.color || part.force
            ? <Text key={`${index}:${slice}`} bold={part.bold || undefined} weight={part.bold ? 'bold' : undefined}
              dimColor={part.dim || dim || undefined} color={part.color}>{text}</Text>
            : text
          if (from < tokenEnd && to > tokenStart) child = linked.reduce<JSX.Element | string>((value, follow) => <Text hover={follow}>{value}</Text>, child)
          result.push(child)
        }
        cursor = end
      }
      return followLabel(result, bold)
    }
    const row = (key: string, label: string | LabelPart[], onPress: () => void, dim = false, hover = rowHover(key), subscriptions: Follow[] = [], columns = width, bold = false, wrap?: 'wrap' | 'end' | 'middle' | 'truncate' | 'truncate-start' | 'truncate-middle' | 'truncate-end'): JSX.Element => {
      const parts = labelParts(label, columns, terminal)
      const text = parts.map(part => part.text).join('')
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
        const leadText = <Text bold={bold || undefined} weight={bold ? 'bold' : undefined} hover={{ ...hover, underline: true }}>
          {followedParts(lead, subscriptions, tokenStart, tokenEnd, 0, dim)}
        </Text>
        const button = <Button key={key} plain label={tailText} dimColor={dim || undefined} hover={hover} onPress={onPress}>
          {(!hover.scope?.startsWith('row:') || subscriptions.length > 0) && <Text bold={bold || undefined} weight={bold ? 'bold' : undefined} wrap={wrap} hover={{ ...hover, underline: true }}>
            {followedParts(tail, subscriptions, tokenStart, tokenEnd, tailStart, dim)}
          </Text>}
        </Button>
        return <Box key={`${key}:styled`} flexDirection="row" flexShrink={1} minWidth={0}>
          {leadText}
          <Box flexShrink={1} minWidth={0}>{button}</Box>
        </Box>
      }
      const button = <Button key={key} plain label={text} dimColor={dim || undefined} hover={hover} onPress={onPress}>
        {(!hover.scope?.startsWith('row:') || subscriptions.length > 0) && <Text bold={bold || undefined} weight={bold ? 'bold' : undefined} wrap={wrap} hover={{ ...hover, underline: true }}>
          {followedParts(parts, subscriptions, tokenStart, tokenEnd, 0, dim)}
        </Text>}
      </Button>
      // Graphical surfaces lay rows out as flex items: let the row shrink so its label wraps.
      return terminal ? button : <Box key={`${key}:shrink`} flexShrink={1} minWidth={0}>{button}</Box>
    }
    const exchangeGutter = Math.max(0, ...l.threads.flatMap(thread => thread.exchanges)
      .map(exchange => currentTags.filter(tag => tag.exchanges.includes(exchange.n)).length))
    const tagged = (
      node: ReturnType<typeof row>,
      kind: string,
      id: string,
      member: (tag: SemanticTag) => boolean,
      label: string | LabelPart[],
      dim: boolean,
      actions: { key: string; start: number; end: number; onPress: () => void; hover: TextHoverProps }[],
      subscriptions: Follow[] = [],
      columns = width,
    ) => {
      const tags = currentTags.filter(member)
      // Each tag adds a one-column stripe on desktop; pad exchange rows in fewer tags so all their text lines up.
      const gutter = !terminal && kind === 'exchange' ? exchangeGutter - tags.length : 0
      const padded = gutter > 0
        ? <Box key={`x:${id}:gutter`} flexDirection="row" paddingLeft={gutter} flexShrink={1} minWidth={0}>{node}</Box> : node
      if (tags.length === 0) return padded
      const parts = labelParts(label, columns, terminal)
      const sourceText = parts.map(part => part.text).join('')
      // A row in a pinned tag stays lit, showing all its tags, as hover does.
      const pinnedLit = tags.some(tag => pins.includes(tag.name))
      // Graphical surfaces keep one native, flowing row instead of terminal-sized button slices.
      if (!terminal) return tags.reduceRight((child, tag) => (
        <Box key={`tag-member:${encodeURIComponent(tag.name)}:${kind}:${encodeURIComponent(id)}`}
          flexDirection="column" paddingLeft={1} flexShrink={1} minWidth={0}
          backgroundColor={pinnedLit ? tagColor(tag.color ?? 0).bg : undefined}
          hover={{ scope: tagScope(tag.name), backgroundColor: tagColor(tag.color ?? 0).bg }}>
          {child}
        </Box>
      ), padded)
      const text = sourceText.padEnd(columns)
      const segmentWidth = Math.floor(columns / tags.length)
      const first = /\S+/.exec(sourceText)
      const tokenStart = first?.index ?? sourceText.length
      const tokenEnd = first ? tokenStart + first[0].length : tokenStart
      const paddedParts = sourceText.length < columns ? [...parts, { text: ' '.repeat(columns - sourceText.length) }] : parts
      const actionParts = new Map<string, number>()
      const follow = (sliceStart: number, sliceEnd: number, key: string | undefined, hover: TextHoverProps) => (
        <Text key={key} hover={hover}>
          {followedParts(sliceParts(paddedParts, sliceStart, sliceEnd), subscriptions, tokenStart, tokenEnd, sliceStart, dim)}
        </Text>
      )
      return (
        <Box flexDirection="row">
          {tags.map((tag, index) => {
            const start = index * segmentWidth
            const end = index === tags.length - 1 ? columns : start + segmentWidth
            const pieces = []
            let cursor = start
            for (const action of actions) {
              const actionStart = Math.max(cursor, start, action.start)
              const actionEnd = Math.min(end, action.end)
              if (actionStart >= actionEnd) continue
              if (cursor < actionStart) pieces.push(follow(cursor, actionStart, `text:${cursor}`, action.hover))
              const part = actionParts.get(action.key) ?? 0
              actionParts.set(action.key, part + 1)
              const key = part === 0 ? action.key : `${action.key}:segment:${part}`
              const actionHover = action.hover
              pieces.push(
                <Button key={key} plain label={text.slice(actionStart, actionEnd)} hover={actionHover}
                  dimColor={dim || undefined} onPress={action.onPress}>
                  {follow(actionStart, actionEnd, undefined, { ...actionHover, underline: true })}
                </Button>,
              )
              cursor = actionEnd
            }
            if (cursor < end) pieces.push(follow(cursor, end, `text:${cursor}`, actions[0]!.hover))
            return (
              <Box key={`tag-member:${encodeURIComponent(tag.name)}:${kind}:${encodeURIComponent(id)}`}
                width={end - start} flexDirection="row"
                backgroundColor={pinnedLit ? tagColor(tag.color ?? 0).bg : undefined}
                hover={{ scope: tagScope(tag.name), backgroundColor: tagColor(tag.color ?? 0).bg }}>
                {pieces}
              </Box>
            )
          })}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {l.title && <Text weight="bold">{rowLabel(l.title)}</Text>}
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
              {rowLabel(`▶ FILTER "${query}" · ${v.threads.reduce((sum, thread) => sum + thread.exchanges.length, 0)} exchanges · ${v.open.length + v.closed.length} items`, Math.max(0, width - 10))}
            </Text>
            <Button key="search-clear" label="clear" onPress={() => void update($, search, () => '')} />
          </Box>
        )}
        <Box flexDirection="row" columnGap={1}>
          {Input && <Input key="tag-axis" placeholder="tag by… e.g. build vs plan" onSubmit={(value: string) => void tagAxis($, value)} />}
          <Button key="tag-auto" label={autoTagEnabled ? 'auto ✓' : 'auto'} onPress={() => void toggleAutoTag($)} />
        </Box>
        {tagProgress && <Text dimColor>{tagProgress}…</Text>}
        {pendingCount > 0 && !backfillRunning && <Button key="backfill" label={`Backfill ${pendingCount} pending`} onPress={() => backfill($)} />}
        <Text> </Text>
        {filtering && <Box flexDirection="row" columnGap={1}>
          <Text dimColor wrap="truncate-end">{`filtered to ${focus.size} ${focus.size === 1 ? 'exchange' : 'exchanges'} of ${inspectedIds.join(', ')} ·`}</Text>
          <Button key="focus-show-all" label="show all" onPress={() => { focusShowAll = true; $.ui.invalidate('ui.render') }} />
        </Box>}
        <Box key="threads-header" flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Text weight="bold" wrap="truncate-end">── Threads </Text>
          {ruleFiller()}
          {query && <Text color="#f9e2af" weight="bold">{`(filtered: "${query}")`}</Text>}
          <Button
            key="expand-all"
            label="▼"
            hotkey="e"
            onPress={() => void update($, threadStates, states => ({
              ...states,
              ...Object.fromEntries(l.threads.map(thread => [String(thread.exchanges[0]!.n), true])),
            }))}
          />
          <Button
            key="collapse-all"
            label="▶"
            hotkey="c"
            onPress={async () => {
              // A full collapse: expanded exchanges and turn panels would otherwise hold their threads open.
              unfoldedExchanges.clear()
              await update($, openExchanges, () => [])
              await update($, openTurns, () => [])
              await refreshAgeTimer($)
              await update($, threadStates, states => ({
                ...states,
                ...Object.fromEntries(l.threads.map(thread => [String(thread.exchanges[0]!.n), false])),
              }))
            }}
          />
        </Box>
        {l.compactions.flatMap((compact, index) => compact.n === 0 ? [<Text key={`compact:${index}`} dimColor>{compactLabel(compact)}</Text>] : [])}
        {l.titles.flatMap((change, index) => change.n === 0 ? [<Text key={`title:${index}`} dimColor wrap="truncate-end">{titleLabel(change).replace(/[\r\n\t]+/g, ' ')}</Text>] : [])}
        {v.threads.flatMap(thread => {
          const first = thread.exchanges[0]!.n
          const header = row(
            `thread:${first}`,
            `${threadOpen(thread) ? '▼' : '▶'} ${thread.label} ${span(thread)}`,
            () => void update($, threadStates, states => {
              const current = states ?? {}
              const key = String(first)
              return { ...current, [key]: !(current[key] ?? thread === l.threads.at(-1)) }
            }),
          )
          if (!filtering && !threadOpen(thread)) return [header]
          return [
            ...(!filtering || thread.exchanges.some(exchange => kept(exchange.n)) ? [header] : []),
            ...thread.exchanges.flatMap(exchange => {
              if (filtering && !kept(exchange.n)) {
                const run = gaps.get(exchange.n)
                if (!run) return []
                const gapKey = `focus-gap:${run[0]}:${run.at(-1)}`
                return [<Button key={gapKey} plain
                  label={`≡ #${run[0]}–#${run.at(-1)} (${run.length})`} onPress={() => {
                    for (const n of run) unfoldedExchanges.set(n, gapKey)
                    $.ui.invalidate('ui.render')
                  }} />]
              }
              const label = exchange.pending ? exchange.promptText ?? '' : exchange.gist
              const key = `x:${exchange.n}`
              const exchangeOpen = exchangeNs.includes(exchange.n)
              const columns = exchangeOpen ? innerWidth : width
              // Collapsed rows indent under their thread; inside the open frame the header aligns with its ├ rows.
              // Collapsed rows indent under their thread title's text; on desktop the tag stripes already take some of that.
              const indent = exchangeOpen ? 0 : terminal ? 3 : Math.max(0, 2 - exchangeGutter)
              const exchangeLabel = `${' '.repeat(indent)}#${exchange.n} ${label}`
              const onPress = async () => {
                await update($, openExchanges, list => list.includes(exchange.n)
                  ? list.filter(n => n !== exchange.n)
                  : currentLedger?.threads.some(thread => thread.exchanges.some(e => e.n === exchange.n)) ? [...list, exchange.n] : list)
                await refreshAgeTimer($)
              }
              const subscriptions = exchangeFollow(exchange.n)
              const item = row(key, exchangeLabel, onPress, exchange.pending, { scope: key }, subscriptions, columns)
              const highlighted = tagged(item, 'exchange', `${exchange.n}`, tag => tag.exchanges.includes(exchange.n), exchangeLabel, exchange.pending === true, [
                { key, start: 0, end: columns, onPress, hover: { scope: key } },
              ], subscriptions, columns)
              const gapAnchor = unfoldedExchanges.get(exchange.n)
              const childKeys = turnsOf(exchange).flatMap(turn => [...turnParts(exchange.n, turn).map(part => `turn:${exchange.n}:${turn.k}:${part}`),
                ...turnItems(exchange.n, turn.k).map(item => item.key)])
              const children = exchangeOpen ? turnsOf(exchange).flatMap(turn => {
                  const parts = turnParts(exchange.n, turn)
                  return parts.map(part => {
                    const key = `${exchange.n}:${turn.k}:${part}`
                    const input = part.startsWith('input:') ? turn.inputs?.[Number(part.split(':')[1])] : undefined
                    const prompt = part === 'prompt' || !!input
                    const field = input ? '↪ you' : part === 'prompt' ? 'you'
                      : turn.k === 1 ? 'reply' : `·${turn.k} ${turn.trigger}`
                    const preview = input ? input.text.split(/\r?\n/)[0] ?? ''
                      : part === 'prompt' ? exchange.prompt.split(/\r?\n/)[0] ?? '' : turn.gist ?? '(items only)'
                    // Reserve eight columns for [ jump ] and two inter-field gaps.
                    const items = turnItems(exchange.n, turn.k)
                    const last = childKeys.at(-1) === `turn:${key}`
                    const expanded = turnKeys.includes(key)
                    const timestamp = expanded ? timestampForPart(turn, part) : undefined
                    const ago = timestamp ? formatAgo(timestamp, now) : ''
                    const ageLabel = ago ? ` · ${ago}` : ''
                    const labelWidth = Math.max(1, childWidth - 10 - (terminal ? ageLabel.length : 0))
                    const label = rowLabel(`${last ? '└' : '├'} ${field}`, labelWidth)
                    const bodyWidth = Math.max(0, childWidth - label.length - ageLabel.length - 10)
                    const hover = { scope: `t:${exchange.n}:${turn.k}`, underline: true as const }
                    const subscriptions = turnFollow(exchange.n, turn.k)
                    const toggle = () => toggleTurn($, exchange.n, turn.k, part)
                    const text = input ? input.text : turnText.get(key)
                    const request = turnRequests.get(key)
                    const inlineText = prompt && expanded && text != null
                      ? inlinePromptText(text, bodyWidth, childWidth, terminal) : null
                    const body = inlineText ? inlineText.first : rowLabel(preview, bodyWidth)
                    return <Box key={`turn-row:${key}`} flexDirection="column">
                      <Box key={`turn-fields:${key}`} flexDirection="row" columnGap={1}>
                        <Button key={`turn:${key}`} plain label={label} onPress={toggle}>
                          <Text bold hover={hover}>
                            {followLabel(label, subscriptions)}{ageLabel ? <Text dimColor>{ageLabel}</Text> : null}
                          </Text>
                        </Button>
                        <Button key={`turn-jump:${key}`} label="jump" onPress={async () => {
                          const target = input ? input.uuid : part === 'prompt' ? turn.startId : turn.finalId
                          if (!target || !await scrollTo($, exchange.n, target)) await openHistoryFallback($, exchange.n, target ?? '')
                        }} />
                        <Button key={`turn-text:${key}`} plain label={body} onPress={toggle}>
                          <Text color={prompt ? USER_TURN_FG : undefined} hover={hover}>{followLabel(body, subscriptions)}</Text>
                        </Button>
                      </Box>
                      {inlineText && inlineText.rest.length > 0 && <Text color={USER_TURN_FG}>{inlineText.rest.join('\n')}</Text>}
                      {part === 'prompt' && expanded && imagePreviews(exchange.n, turn.k, 'you')}
                      {prompt && expanded && text === null && <Text dimColor>exchange text unavailable</Text>}
                      {part === parts.at(-1) && items.length > 0 && <Box key={`turn-items:${exchange.n}:${turn.k}`} flexDirection="column">
                        {items.map(item => {
                          const itemHover = { scope: `item:${item.id}` }
                          const suffix = item.on ? ` [${item.on}]` : ''
                          const label: string | LabelPart[] = terminal ? item.id : [{ text: item.id, dim: true }, { text: suffix, dim: true }]
                          return <Box key={`${item.key}:row`} flexDirection="row">
                            <Text>{`${childKeys.at(-1) === item.key ? '└' : '├'} `}</Text>
                            <Text color={item.on ? STATE_COLORS[item.on] : undefined} weight={item.on === 'user' ? 'bold' : undefined} dimColor>{`${item.glyph} `}</Text>
                            {row(item.key, label, () => revealItem(item.id, item.key, exchange.n, turn.k), true, itemHover,
                              itemFollow(item.id), Math.max(1, childWidth - 4 - suffix.length))}
                            {terminal && item.on && <Text dimColor>{` [${item.on}]`}</Text>}
                          </Box>
                        })}
                      </Box>}
                      {expanded && !prompt && <Box key={`turn-panel:${key}`} flexDirection="column" paddingX={1}
                        borderStyle="round" borderColor={REPLY_BORDER} borderDimColor={turn.k > 1 || undefined}>
                        {text != null ? anchoredReply(text, `turn-panel:${key}`, () => turnRequests.get(key) === request && turnText.get(key) === text,
                          turnAnchors(exchange.n, turn.k), Math.max(1, contentWidth - 1))
                          : <Text dimColor>{text === null ? 'exchange text unavailable' : 'loading exchange…'}</Text>}
                        {imagePreviews(exchange.n, turn.k, 'reply')}
                      </Box>}
                    </Box>
                  })
                }) : []
              const block = exchangeOpen ? <Box key={`exchange-block:${exchange.n}`} flexDirection="column" borderStyle="round" borderDimColor hover={{ backgroundColor: ITEM_BLOCK_HOVER }}>
                {highlighted}
                <Box key={`exchange-children:${exchange.n}`} flexDirection="column" paddingLeft={1}>{children}</Box>
              </Box> : highlighted
              return [
                gapAnchor?.startsWith(`focus-gap:${exchange.n}:`)
                  ? <Box key={gapAnchor} flexDirection="column">{block}</Box> : block,
                ...l.compactions.flatMap((compact, index) => compact.n === exchange.n ? [<Text key={`compact:${index}`} dimColor>{compactLabel(compact)}</Text>] : []),
                ...l.titles.flatMap((change, index) => change.n === exchange.n ? [<Text key={`title:${index}`} dimColor wrap="truncate-end">{titleLabel(change).replace(/[\r\n\t]+/g, ' ')}</Text>] : []),
              ]
            }),
          ]
        })}
        {v.closed.length > 0 && <Text> </Text>}
        {v.closed.length > 0 && (
          <Box key="archived-header" flexDirection="row" flexWrap="nowrap" columnGap={1}>
            <Text weight="bold" wrap="truncate-end">{`── Archived (${v.closed.length}) · ${legendStatuses.map(status => `${closedAskStatusGlyph(status)} ${status}`).join(' ')} `}</Text>
            {ruleFiller()}
            <Button key="archived-section-toggle" label={closedOpen ? '▼' : '▶'} onPress={async () => {
                if (closedOpen) {
                  closedLimit = ARCHIVED_PAGE
                  for (const item of v.closed) if (inspectedIds.includes(item.id)) await closeInspector($, item.id)
                }
                await update($, toggled, list => closedOpen ? list.filter(n => n !== 0) : [...list, 0])
              }} />
          </Box>
        )}
        {closedOpen && !query && visibleClosed.length < sortedClosed.length && <Button key="archived-older" plain
          label={`≡ ${Math.min(ARCHIVED_PAGE, sortedClosed.length - visibleClosed.length)} older (${sortedClosed.length - visibleClosed.length} more)`}
          onPress={() => { closedLimit += ARCHIVED_PAGE; $.ui.invalidate('ui.render') }} />}
        {closedOpen && visibleClosed.map(ask => {
          const onPress = () => inspectItem($, ask.id)
          const marked = landingFor(ask.id)
          const glyph = `${closedAskStatusGlyph(ask.status)} `
          const prefix = `${marked ? '➜ ' : ''}${glyph}`
          const columns = inspectedIds.includes(ask.id) ? innerWidth : width
          const label = itemLabel(ask.id, `#${ask.n}→#${ask.closedN}`, ask.text)
          const headerWidth = [...prefix].length + label.reduce((sum, part) => sum + [...part.text].length, 0)
          const back = marked ? landing : null
          const backWidth = back ? 1 + [...`[ ← back to #${back.n}·${back.k} ]`].length : 0
          const subscriptions = itemFollow(ask.id)
          const itemHover = { scope: `item:${ask.id}` }
          const rowKey = `closed:${ask.id}:text`
          const rowColumns = Math.max(1, columns - [...prefix].length)
          const labelWidth = label.reduce((sum, part) => sum + part.text.length, 0)
          const item = (
            <Box key={`item-header:${ask.id}`} flexDirection="row" flexShrink={terminal ? undefined : 1} minWidth={terminal ? undefined : 0}>
              <Text hover={{ ...itemHover, underline: true }}><Text bold={marked || undefined} dimColor>{followLabel(prefix, subscriptions.filter(follow => follow.bold))}</Text></Text>
              {tagged(row(rowKey, label, onPress, true, itemHover, subscriptions, rowColumns, marked),
                'ask', ask.id, tag => tag.asks.includes(ask.id), label, true,
                [{ key: rowKey, start: 0, end: labelWidth, onPress, hover: itemHover }], subscriptions, rowColumns)}
            </Box>
          )
          return <Box key={`closed:${ask.id}`} flexDirection="column">
            {itemInspector(ask.id, actions => <Box flexDirection="row" flexWrap="wrap" columnGap={actions ? 1 : undefined}>
              {item}{actions}{backButton(ask.id)}
            </Box>, { width: headerWidth + backWidth, columns })}
          </Box>
        })}
        {closedOpen && v.closed.length > 0 && <Button
          key="archived-section-collapse"
          plain
          label={`▲ collapse Archived (${v.closed.length})`}
          hover={rowHover('archived-section-collapse')}
          onPress={async () => {
            closedLimit = ARCHIVED_PAGE
            for (const item of v.closed) if (inspectedIds.includes(item.id)) await closeInspector($, item.id)
            await update($, toggled, list => list.filter(n => n !== 0))
          }}
        />}
        {v.open.length > 0 && <Text> </Text>}
        {(v.open.length > 0 || inspectedIds.length > 0) && <Box key="open-items-header" flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Text weight="bold" wrap="truncate-end">
            {`── Open items (${v.open.length}) · `}
            {openLegend.flatMap(({ state, segment }, index) => [
              ...(index > 0 ? [' · '] : []),
              <Text key={`open-legend:${state}`} color={STATE_COLORS[state]}>{segment}</Text>,
            ])}
            {' '}
          </Text>
          {ruleFiller()}
          {inspectedIds.length > 0 && <Button key="open-collapse-all" plain label="[ collapse all ]" onPress={async () => {
            itemPreviews.clear()
            await update($, inspected, () => [])
          }} />}
        </Box>}
        {sortedOpen.map(ask => {
          const key = `ask:${ask.id}`
          const marked = landingFor(ask.id)
          const stateGlyph = STATE_GLYPHS[ask.on]
          const prefix = `${marked ? '➜ ' : ''}${stateGlyph} `
          const label = itemLabel(ask.id, `#${ask.n}`, ask.text, STATE_COLORS[ask.on])
          const onPress = () => inspectItem($, ask.id)
          const itemHover = { scope: `item:${ask.id}` }
          const itemTextHover = { ...itemHover, underline: true as const }
          const subscriptions = itemFollow(ask.id)
          const columns = inspectedIds.includes(ask.id) ? innerWidth : width
          const item = (actions: JSX.Element | null) => <Box key={`item-header:${ask.id}`} flexDirection="row"
            // The terminal measured that the actions fit; the desktop cannot, so its row wraps them below a long title.
            flexWrap={actions && terminal ? 'nowrap' : 'wrap'} columnGap={actions ? 1 : undefined}>
            <Box flexDirection="row" flexShrink={terminal ? undefined : 1} minWidth={terminal ? undefined : 0}>
              <Box flexDirection="row">
                {marked && <Text hover={itemTextHover}><Text bold>{followLabel('➜ ', subscriptions.filter(follow => follow.bold))}</Text></Text>}
                <Text hover={itemTextHover}><Text color={STATE_COLORS[ask.on]} weight={ask.on === 'user' ? 'bold' : undefined}>
                  {followLabel(`${stateGlyph} `, subscriptions.filter(follow => follow.bold))}
                </Text></Text>
              </Box>
              {tagged(
                row(key, label, onPress, false, itemHover, subscriptions, Math.max(1, columns - [...prefix].length), marked),
                'ask', ask.id, tag => tag.asks.includes(ask.id), label, false,
                [{ key, start: 0, end: label.reduce((sum, part) => sum + part.text.length, 0), onPress, hover: itemHover }],
                subscriptions, Math.max(1, columns - [...prefix].length),
              )}
            </Box>
            {actions}
            {backButton(ask.id)}
          </Box>
          const headerWidth = [...prefix].length + label.reduce((sum, part) => sum + [...part.text].length, 0)
          const back = landingFor(ask.id) ? landing : null
          const backWidth = back ? 1 + [...`[ ← back to #${back.n}·${back.k} ]`].length : 0
          return itemInspector(ask.id, item, { width: headerWidth + backWidth, columns })
        })}
      </Box>
    )
    }
  })
}
