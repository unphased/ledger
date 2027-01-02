import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, On, SessionStartInput, TextHoverProps } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import type { Snapshot, SnapshotItem } from '../types'
import { ageRange, closedAskRevealTargets, closedAskStatusGlyph, compactAgo, compactDuration, exchangeRevealId, formatAgo, pressPivotTarget, scrollTo, strip } from './register'
import { serializePlotPointer } from './plot-pointer'
import { plotLayout, priorityPoints } from './plot'


test('v3 display strips item and turn forms without touching prose or code', () => {
  for (const marker of ['+task a New task', 'task w', 'task u Rewritten task', '+child u <task Split task',
    '+next a <<task Follow up', 'task d >target', 'task x >target Duplicate', '=A gist', '~thread', '#Title', '{"i":[]}']) {
    expect(strip(`Before «${marker}» after`)).toBe('Before after')
  }
  for (const text of ['«quotes»', '«task z Nope»', '«+bad»', '«task working»', '`‹code›«task w»`',
    '``‹code›«task w»``', '```ts\n‹code›«task w»\n```', '~~~\n«=gist»\n~~~', '```\n«task w»', '> ~~~\n> «task w»\n> ~~~']) {
    expect(strip(text)).toBe(text)
  }
  expect(strip('‹Passage across\nlines›«task w»')).toBe('Passage across\nlines')
  expect(strip('‹outer ‹inner›«task w» end›«task d»')).toBe('outer inner end')
  expect(strip('‹Passage«task w»«+child u Task»')).toBe('Passage')
  expect(strip('Before\n«=gist» «~thread» «#Title»\nAfter')).toBe('Before\nAfter')
  expect(strip('Before «task w»\nAfter')).toBe('Before\nAfter')
  expect(strip('Keep  spacing\n\nNext')).toBe('Keep  spacing\n\nNext')
  expect(strip('‹orphan\n\nNext')).toBe('‹orphan\n\nNext')
  expect(strip('‹orphan\n\nNext «task w»')).toBe('‹orphan\n\nNext')
  expect(strip('›«task w»')).toBe('›')
  expect(strip('plain › and «quotes»')).toBe('plain › and «quotes»')
  expect(strip('A literal ` character.\n\nVisible «task w»')).toBe('A literal ` character.\n\nVisible')
  expect(strip('Unmatched ` then «task w»')).toBe('Unmatched ` then')
  expect(strip('`first\n\nVisible «task w»\n`')).toBe('`first\n\nVisible\n`')
})

test('v3 display leaves partial markers and unpaired span delimiters visible', () => {
  for (const tail of ['', '+', '+ta', '+task ', '+task w', 'task', 'task ', 'task w', '=', '~th', '#Ti', '{"i":']) {
    expect(strip(`Visible ‹passage›«${tail}`)).toBe(`Visible ‹passage›«${tail}`)
  }
})

test('v3 assistant display forwards isSummary exactly and leaves the input untouched', async ($, on) => {
  const seen: object[] = []
  on('ui.render', { component: 'AssistantMessage' }, ($, e) => {
    seen.push(e.props)
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })
  await start($, on, {})
  for (const summary of [{}, { isSummary: true as const }]) {
    const props = { text: '‹Passage›«task w»', isFirstOfReply: true, ...summary }
    const ui = await $.ui.mount({ plugin: 'ledger', component: 'AssistantMessage', requestId: `v3-${seen.length}`, surface: 'terminal', props })
    expect(seen.at(-1)).toEqual({ ...props, text: 'Passage' })
    expect(props.text).toBe('‹Passage›«task w»')
    await ui.unmount()
  }
})

test('compactAgo floors a single unit and switches at each boundary', () => {
  const now = Date.parse('2025-01-01T00:00:00Z')
  const day = 86400
  for (const [seconds, expected] of [
    [-1, 'now'], [0, 'now'], [59, 'now'], [60, '1m'], [3599, '59m'], [3600, '1h'],
    [day - 1, '23h'], [day, '1d'], [30 * day - 1, '29d'], [30 * day, '1mo'],
    [365 * day - 1, '12mo'], [365 * day, '1y'], [730 * day, '2y'],
  ] as const) expect(compactAgo(new Date(now - seconds * 1000).toISOString(), now)).toBe(expected)
  expect(compactAgo('invalid', now)).toBe('now')
})

test('compactDuration uses the same compact units without a timestamp', () => {
  for (const [hours, expected] of [[1, '1h'], [3.5, '3h'], [120, '5d'], [2880, '4mo'], [17520, '2y']] as const) {
    expect(compactDuration(hours * 3600_000)).toBe(expected)
  }
})

// An anchored caption: one row of pressable event runs (a Box), not a single Text.
const isCaption = (node: RenderNode) => node.type === 'Text' || String(node.props?.key).endsWith(':events')

test('ageRange puts the older end first and collapses matching ages', () => {
  const now = Date.parse('2025-01-01T00:00:00Z')
  expect(ageRange('2024-12-27T00:00:00Z', '2024-12-31T21:00:00Z', now)).toBe('5d–3h ago')
  expect(ageRange('2024-12-31T21:00:00Z', '2024-12-27T00:00:00Z', now)).toBe('5d–3h ago')
  expect(ageRange('2024-12-31T20:15:00Z', '2024-12-31T21:00:00Z', now)).toBe('3h ago')
  expect(ageRange('2024-12-31T21:00:00Z', '2024-12-31T23:59:40Z', now)).toBe('3h ago–now')
  expect(ageRange('2024-12-31T23:59:30Z', '2024-12-31T23:59:40Z', now)).toBe('now')
})

test('formatAgo floors all units and switches at every prescribed boundary', () => {
  const now = Date.parse('2025-01-01T00:00:00Z')
  const day = 24 * 60 * 60
  const cases: [number, string][] = [
    [59, '<1m ago'], [60, '1m ago'], [9 * 60 + 59, '9m ago'],
    [10 * 60, '10m ago'], [59 * 60 + 59, '59m ago'], [60 * 60, '1h0m ago'],
    [23 * 60 * 60 + 59 * 60, '23h59m ago'], [day, '1d0h0m ago'],
    [89 * day, '89d0h0m ago'], [90 * day, '3mo0d0h0m ago'],
    [364 * day, '12mo4d0h0m ago'], [365 * day, '1y0d0h0m ago'],
    [46 * day + 2 * 60 * 60 + 34 * 60, '46d2h34m ago'],
    [(5 * 30 + 23) * day + 2 * 60 * 60 + 32 * 60, '5mo23d2h32m ago'],
    [(2 * 365 + 302) * day + 5 * 60 * 60 + 23 * 60, '2y302d5h23m ago'],
  ]
  for (const [seconds, expected] of cases) {
    expect(formatAgo(new Date(now - seconds * 1000).toISOString(), now)).toBe(expected)
  }
  expect(formatAgo(new Date(now + 1).toISOString(), now)).toBe('just now')
})
const FILE = '/h/.local/state/ledger/s1.jsonl'
const CONFIG = '/cfg'
const TRANSCRIPT = `${CONFIG}/projects/-work-demo/s1.jsonl`
const DEFAULT_SNAPSHOT: Snapshot = {
  v: 1,
  api: 4,
  session: { id: 's1', harness: 'claude', transcript: TRANSCRIPT, title: 'Ledger work' },
  exchanges: [
    { n: 1, promptId: 'p1', finalId: 'f1', prompt: 'Prompt 1', gist: 'Kickoff', thread: 'Old', pending: false, turns: [{ k: 1, trigger: 'you', startId: 'p1', finalId: 'f1', gist: 'Kickoff' }] },
    { n: 2, promptId: 'p2', finalId: 'f2', prompt: 'Prompt 2', gist: 'More old', thread: 'Old', pending: false, turns: [{ k: 1, trigger: 'you', startId: 'p2', finalId: 'f2', gist: 'More old' }] },
    { n: 3, promptId: 'p3', finalId: 'f3', prompt: 'Prompt 3', gist: '', thread: 'Old', pending: false, turns: [{ k: 1, trigger: 'you', startId: 'p3', finalId: 'f3' }] },
    { n: 4, promptId: 'p4', finalId: 'f4', prompt: 'Prompt 4', gist: '', thread: 'Old', pending: false, turns: [{ k: 1, trigger: 'you', startId: 'p4', finalId: 'f4' }] },
    { n: 5, promptId: 'p5', finalId: 'f5', prompt: 'Prompt 5', gist: '', thread: 'Old', pending: false, turns: [{ k: 1, trigger: 'you', startId: 'p5', finalId: 'f5' }] },
    { n: 6, promptId: 'p6', finalId: 'f6', prompt: 'Prompt 6', gist: 'Design the ledger', thread: 'Now', pending: false, turns: [{ k: 1, trigger: 'you', startId: 'p6', finalId: 'f6', gist: 'Design the ledger' }] },
    { n: 7, promptId: 'p7', finalId: 'f7', prompt: 'Prompt 7', gist: 'Build the mod', thread: 'Now', pending: false, turns: [{ k: 1, trigger: 'you', startId: 'p7', finalId: 'f7', gist: 'Build the mod' }] },
  ],
  items: [
    { id: 'a', on: 'agent', text: 'Clean worktrees', n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text: 'Clean worktrees' }] },
    { id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it' }] },
  ],
  compactions: [],
  titles: [{ n: 6, title: 'Ledger work', by: 'agent' }],
  tree: [],
  links: [],
  focus: { nodes: [], by: null },
  suggestedFocus: null,
  untagged: { items: 2, exchanges: 7 },
  anomalies: [],
}
const provenanceSnapshot = (): Snapshot => {
  const snapshot = snapshotCopy()
  const items = [
    { id: 'root', on: 'agent' as const, text: 'Root work', n: 1, changedN: 7, history: [
      { n: 1, k: 1, on: 'agent' as const, text: 'Root work' }, { n: 7, k: 1, on: 'agent' as const },
    ] },
    { id: 'child', on: 'user' as const, text: 'Waiting task', n: 2, changedN: 2, history: [
      { n: 2, k: 1, on: 'user' as const, text: 'Waiting task' },
    ] },
    { id: 'absorbed', on: 'dropped' as const, text: 'Absorbed task', n: 3, changedN: 7, history: [
      { n: 3, k: 1, on: 'agent' as const, text: 'Absorbed task' }, { n: 7, k: 1, on: 'dropped' as const },
    ] },
    { id: 'closed-root', on: 'done' as const, text: 'Closed root', n: 4, changedN: 4, history: [
      { n: 4, k: 1, on: 'done' as const, text: 'Closed root' },
    ] },
    { id: 'closed-child', on: 'dropped' as const, text: 'Closed descendant', n: 5, changedN: 5, history: [
      { n: 5, k: 1, on: 'dropped' as const, text: 'Closed descendant' },
    ] },
  ]
  const provenance = [
    { id: 'root', parent: null, rel: null, depth: 0, children: ['child'], absorbed: ['absorbed'], size: 2,
      rollup: { open: 1, working: 0, waiting: 1, closed: 1, lastActive: 7 } },
    { id: 'child', parent: 'root', rel: 'split', depth: 1, children: [], absorbed: [], size: 1,
      rollup: { open: 0, working: 0, waiting: 1, closed: 0, lastActive: 2 } },
    { id: 'absorbed', parent: 'root', rel: null, depth: 1, children: [], absorbed: [], size: 2,
      rollup: { open: 0, working: 0, waiting: 0, closed: 1, lastActive: 7 } },
    { id: 'closed-root', parent: null, rel: null, depth: 0, children: ['closed-child'], absorbed: [], size: 1,
      rollup: { open: 0, working: 0, waiting: 0, closed: 2, lastActive: 5 } },
    { id: 'closed-child', parent: 'closed-root', rel: 'followup', depth: 1, children: [], absorbed: [], size: 1,
      rollup: { open: 0, working: 0, waiting: 0, closed: 1, lastActive: 5 } },
  ]
  return { ...snapshot, items, provenance } as unknown as Snapshot & { provenance: typeof provenance }
}

const ontologySnapshot = (): Snapshot => {
  const snapshot = snapshotCopy()
  const color = (bg: string) => ({ fg: '#ffffff', bg })
  const tree = [
    { id: 'topic', label: 'Topic', parent: null, depth: 1, color: color('#31506a'),
      signals: { waiting: 1, owed: 2, oldestOpen: 1, lastActive: 7, blocking: 0 } },
    { id: 'pane', label: 'Pane', parent: 'topic', depth: 2, color: color('#43627a'),
      signals: { waiting: 1, owed: 1, oldestOpen: 1, lastActive: 7, blocking: 0 } },
    { id: 'engine', label: 'Engine', parent: 'topic', depth: 2, color: color('#43627a'),
      signals: { waiting: 0, owed: 1, oldestOpen: 1, lastActive: 6, blocking: 0 } },
  ]
  return {
    ...snapshot,
    exchanges: snapshot.exchanges.map(exchange => ({ ...exchange,
      nodes: exchange.n === 7 ? ['pane'] : exchange.n === 6 ? ['engine'] : [],
    })),
    items: snapshot.items.map(item => ({ ...item, nodes: item.id === 'a' ? ['topic'] : ['pane'] })),
    tree,
    links: [{ node: 'pane', other: 'engine' }],
    focus: { nodes: [], by: null },
    suggestedFocus: { nodes: ['topic'], by: 'agent' },
    untagged: { items: 0, exchanges: 5 },
    anomalies: [{ n: 7, kind: 'breadth', detail: '9 branches: consider merging' },
      { n: 7, kind: 'tree-depth', detail: 'Tree depth 4 exceeds the soft limit 3' }],
  } as unknown as Snapshot
}

const deepTreeSnapshot = (): Snapshot => {
  const snapshot = ontologySnapshot()
  const color = (bg: string) => ({ fg: '#ffffff', bg })
  snapshot.tree = [
    { id: 'topic', label: 'Topic', parent: null, depth: 1, color: color('#31506a'),
      signals: { waiting: 1, owed: 2, oldestOpen: 1, lastActive: 7, blocking: 0 } },
    { id: 'pane', label: 'Pane', parent: 'topic', depth: 2, color: color('#43627a'),
      signals: { waiting: 1, owed: 1, oldestOpen: 1, lastActive: 7, blocking: 0 } },
    { id: 'engine', label: 'Engine', parent: 'topic', depth: 2, color: color('#43627a'),
      signals: { waiting: 0, owed: 1, oldestOpen: 1, lastActive: 6, blocking: 0 } },
    { id: 'receipts', label: 'Receipts', parent: 'engine', depth: 3, color: color('#55748c'),
      signals: { waiting: 0, owed: 1, oldestOpen: 1, lastActive: 6, blocking: 0 } },
    { id: 'archive', label: 'Archive', parent: null, depth: 1, color: color('#6a5031'),
      signals: { waiting: 0, owed: 0, oldestOpen: null, lastActive: null, blocking: 0 } },
  ] as Snapshot['tree']
  snapshot.focus = { nodes: [], by: null }
  return snapshot
}

const stateFilterSnapshot = (): Snapshot => {
  const snapshot = ontologySnapshot()
  const base = (id: string, on: SnapshotItem['on'], n: number, node: string) => ({
    id, on, text: `${id} work`, n, changedN: n, nodes: [node], history: [{ n, k: 1, on, text: `${id} work` }],
  })
  snapshot.items = [
    base('agent-work', 'agent', 6, 'pane'),
    base('working-work', 'working', 6, 'engine'),
    base('user-work', 'user', 6, 'pane'),
    base('done-work', 'done', 7, 'pane'),
    base('dropped-work', 'dropped', 7, 'engine'),
  ] as Snapshot['items']
  snapshot.exchanges = snapshot.exchanges.map(exchange => ({ ...exchange,
    nodes: exchange.n === 6 || exchange.n === 7 ? ['pane'] : exchange.n === 5 ? ['engine'] : [],
  }))
  return snapshot
}

const fixtureSnapshot = (source: Snapshot): Snapshot => {
  const items = source.items.map(item => {
    let on: SnapshotItem['on'] | undefined
    let text: string | undefined
    const visible = item.history.flatMap((event, index) => {
      const changedOn = event.on !== on ? event.on : undefined
      const changedText = event.text !== text ? event.text : undefined
      on = event.on ?? on
      text = event.text ?? text
      if (index !== 0 && changedOn === undefined && changedText === undefined &&
          event.from === undefined && event.into === undefined && event.line === undefined) return []
      const changes = index === 0
        ? [{ kind: 'raised', ...(changedOn ? { on: changedOn } : {}), ...(changedText ? { text: changedText } : {}),
          ...(event.from ? { from: event.from, ...(event.rel ? { rel: event.rel } : {}) } : {}), ...(event.into ? { into: event.into } : {}) }]
        : [
          ...(changedOn ? [{ kind: 'state', on: changedOn, ...(event.into ? { into: event.into } : {}) }] : []),
          ...(changedText !== undefined ? [{ kind: 'text', text: changedText }] : []),
          ...(changedOn === undefined && event.from ? [{ kind: 'from', from: event.from, ...(event.rel ? { rel: event.rel } : {}) }] : []),
          ...(changedOn === undefined && event.into ? [{ kind: 'into', into: event.into }] : []),
        ]
      return [{ n: event.n, k: event.k ?? 1, changes, line: event.line, lineId: event.lineId, anchor: event.anchor, anchorBy: event.anchorBy }]
    })
    const events: { n: number; k: number; changes: unknown[]; line?: number; lineId?: string; anchor?: string; anchorBy?: string }[] = []
    for (const event of visible) {
      const previous = events.at(-1)
      if (previous?.n === event.n && previous.k === event.k) {
        previous.changes.push(...event.changes)
        if (event.line !== undefined) { previous.line = event.line; previous.lineId = event.lineId; previous.anchor = event.anchor; previous.anchorBy = event.anchorBy }
      } else events.push({ n: event.n, k: event.k, changes: [...event.changes],
        ...(event.line !== undefined ? { line: event.line, lineId: event.lineId,
          ...(event.anchor ? { anchor: event.anchor } : {}), ...(event.anchorBy ? { anchorBy: event.anchorBy } : {}) } : {}) })
    }
    return { ...item, events: events as SnapshotItem['events'],
      turns: [...new Set(item.history.map(event => `${event.n}:${event.k ?? 1}`))] }
  })
  const exchanges = source.exchanges.map(exchange => ({
    ...exchange,
    turns: (exchange.turns ?? [{ k: 1, trigger: 'you' as const, startId: exchange.promptId, finalId: exchange.finalId }]).map(turn => ({
      ...turn,
      hasTrailer: turn.gist !== undefined || items.some(item => item.history.some(event => event.n === exchange.n && event.k === turn.k)),
      items: items.flatMap(item => {
        let on: SnapshotItem['on'] | undefined
        let text: string | undefined
        return item.history.flatMap((event, index) => {
          const changedOn = event.on !== on ? event.on : undefined
          const changedText = event.text !== text ? event.text : undefined
          on = event.on ?? on
          text = event.text ?? text
          if (index !== 0 && changedOn === undefined && changedText === undefined &&
              event.from === undefined && event.into === undefined && event.line === undefined) return []
          if (event.n !== exchange.n || (event.k ?? 1) !== turn.k) return []
          const kind = (index === 0 ? 'raised' : changedOn ? 'state' : changedText !== undefined ? 'text'
            : event.from ? 'from' : event.into ? 'into' : 'text') as 'raised' | 'state' | 'text' | 'from' | 'into'
          const change = kind === 'raised' ? { kind, on: changedOn, text: changedText }
            : kind === 'state' ? { kind, on: changedOn }
              : { kind }
          return [{ id: item.id, kind, ...('on' in change && change.on ? { on: change.on } : {}) }]
        })
      }),
    })),
  }))
  const threads: NonNullable<Snapshot['threads']> = []
  for (const exchange of exchanges) {
    const label = exchange.pending ? '(not yet in ledger)' : exchange.thread ?? ''
    const previous = threads.at(-1)
    if (previous?.label === label) previous.exchanges.push(exchange.n)
    else threads.push({ label, exchanges: [exchange.n] })
  }
  return { ...source, exchanges, items, threads, provenance: (source as Snapshot & { provenance?: unknown }).provenance ?? [] } as Snapshot
}
const snapshotCopy = (snapshot: Snapshot = DEFAULT_SNAPSHOT): Snapshot => {
  const copy = fixtureSnapshot(structuredClone(snapshot))
  Object.defineProperty(copy, 'toJSON', { value: () => fixtureSnapshot(copy) })
  return copy
}
const snapshotJson = (snapshot: Snapshot = DEFAULT_SNAPSHOT) => JSON.stringify(snapshotCopy(snapshot))
const fixtureAnchorBlock = (lines: string[], line: number): [number, number] => {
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
    const close = lines.findIndex((value, index) => index > start &&
      new RegExp(`^ {0,3}${marker}{${length},}[ \\t]*$`).test(value))
    return [start, close < 0 ? lines.length - 1 : close]
  }
  const isPipe = (value: string) => value.includes('|') && value.trim() !== ''
  if (isPipe(lines[line] ?? '')) {
    let first = line
    let last = line
    while (first > 0 && isPipe(lines[first - 1]!)) first--
    while (last + 1 < lines.length && isPipe(lines[last + 1]!)) last++
    if (last > first && lines.slice(first, last + 1).some(value => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(value))) return [first, last]
  }
  let first = line
  let last = line
  while (first > 0 && lines[first - 1]!.trim() !== '') first--
  while (last + 1 < lines.length && lines[last + 1]!.trim() !== '') last++
  return [first, last]
}
const exchangeJsonFixture = (source: string, argv: readonly string[], snapshots: Record<string, Snapshot>, fallback?: Snapshot) => {
  try {
    const value = JSON.parse(source)
    if (Array.isArray(value) || (typeof value.prompt === 'string' && typeof value.reply === 'string')) return source
  } catch { /* Convert legacy text fixtures to the structured CLI response. */ }
  const n = Number(argv[3])
  const k = Number(argv[argv.indexOf('--turn') + 1] ?? 1)
  const snapshot = snapshots[argv[2]!] ?? fallback ?? DEFAULT_SNAPSHOT
  const match = /^## reply[ \t]*\r?$/m.exec(source)
  let prompt = snapshot.exchanges[n - 1]?.prompt ?? ''
  let reply = source
  if (match) {
    const prefix = source.slice(0, match.index)
    prompt = prefix.replace(/^## #\d+ prompt\r?\n/, '').trimEnd()
    reply = source.slice(match.index + match[0].length).replace(/^\r?\n/, '')
  } else if (source.startsWith(`Exchange ${n} prompt\n`)) {
    const [first, ...rest] = source.split('\n')
    prompt = first!.replace(`Exchange ${n} prompt`, snapshot.exchanges[n - 1]?.prompt ?? '')
    reply = rest.join('\n').replace(new RegExp(`^Exchange ${n} reply\r?\n?`), '')
  }
  const inputs = (snapshot.exchanges[n - 1]?.turns?.[k - 1]?.inputs ?? []).map(input => ({
    kind: input.kind, uuid: input.uuid, text: input.text,
  }))
  const human = inputs.filter(input => input.kind === 'you')
  const initialPrompt = prompt.split(/\n\n## #\d+·\d+ you \(mid-turn\)\r?\n/)[0]!
  const promptPart = [initialPrompt, ...human.map(input => input.text)].join('\n---\n')
  const lines = reply.split('\n')
  return JSON.stringify({ n, k, prompt: promptPart, inputs, reply,
    anchors: lines.map((_, line) => {
      const [start, end] = fixtureAnchorBlock(lines, line)
      return { line, start, end }
    }) })
}
const continuedSnapshot = (parentId = 'parent-session') => {
  const snapshot = snapshotCopy()
  ;(snapshot.session as Snapshot['session'] & { parents?: { id: string; transcript: string }[] }).parents = [
    { id: parentId, transcript: `${CONFIG}/projects/-work-demo/${parentId}.jsonl` },
  ]
  return snapshot
}
const pendingSnapshot = (prompts: string[]): Snapshot => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = prompts.map((prompt, index) => {
    const n = index + 1
    return { n, promptId: `p${n}`, finalId: null, prompt, gist: '', pending: true,
      turns: [{ k: 1, trigger: 'you', startId: `p${n}`, finalId: null }] }
  })
  snapshot.items = []
  snapshot.compactions = []
  return snapshot
}

const BAND = {
  plugin: 'ledger',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  surface: 'terminal',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 60,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'ledger',
  component: 'Pane',
  requestId: 'ledger',
  surface: 'terminal',
  props: {
    title: 'Ledger',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

type BinaryResult = { stdout: string; stderr?: string; exitCode?: number } | null

type StartOptions = {
  snapshot?: Snapshot
  binary?: (command: string, argv: readonly string[]) => BinaryResult | Promise<BinaryResult>
  processRun?: (argv: readonly string[], init?: { timeoutMs?: number; env?: Record<string, string> }) => BinaryResult | Promise<BinaryResult>
  binaryPath?: string
  env?: Record<string, string>
  snapshots?: Record<string, Snapshot>
  projectDirs?: string[]
  interactive?: boolean
  onTurnComplete?: (snapshots: Record<string, Snapshot>) => void
  renameError?: string
  // Stands in for the host appending a custom-title record to the transcript.
  onRename?: (snapshots: Record<string, Snapshot>, title: string) => void
  promptFilled?: boolean
  promptFillError?: string
  modelResponse?: (request: { model: string; prompt: string }, call: number) => { text: string } | { error: string } | Promise<{ text: string } | { error: string }>
  view?: 'semantic' | 'chrono' | 'provenance' | 'priority' | 'lab' | null
  /** Record the load's view write among the registrations, to check their order. */
  traceLoadOrder?: boolean
}

/** Stands for the engine beneath the band: with no other mod there it draws nothing. */
const engineBand = (on: On) =>
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

async function start(
  $: Engine,
  on: On,
  files: Record<string, string>,
  options: StartOptions = {},
) {
  const snapshots = options.snapshots ?? { [TRANSCRIPT]: options.snapshot ?? snapshotCopy() }
  const processCalls: { argv: readonly string[]; init?: { timeoutMs?: number; stdin?: string; env?: Record<string, string> } }[] = []
  const writes: string[] = []
  const modelCalls: { model: string; prompt: string }[] = []
  const renameCalls: { command: string; args: string }[] = []
  const promptFills: { text: string; mode: string }[] = []
  const toasts: string[] = []
  let viewChoice = options.view === null ? undefined : options.view ?? 'chrono'
  // Loads reset the view to chrono; a test's chosen view stands for the person picking one
  // afterwards, so the load's own write does not count as a pick.
  // (Tests register their own state.set, so a pick is read off the version moving past the load's.)
  let starting = true
  let loadVersion: number | undefined
  on('state.get', async (_, e, next) => {
    const result = await next(e)
    if (e.plugin !== 'ledger' || e.key !== 'view' || viewChoice === undefined) return result
    const stored = result.value as { value?: unknown; version?: number } | undefined
    if (!starting) loadVersion ??= stored?.version ?? 0
    if (!starting && (stored?.version ?? 0) > loadVersion!) {
      if (stored?.value === 'semantic' || stored?.value === 'chrono' || stored?.value === 'provenance' || stored?.value === 'priority' || stored?.value === 'lab') viewChoice = stored.value
      return result
    }
    return { value: { value: viewChoice, version: stored?.version ?? 0 } }
  })

  mock.env(on, { HOME: '/h', CLAUDE_CONFIG_DIR: CONFIG, ...(options.binaryPath ? { AGENT_LEDGER_BIN: options.binaryPath } : {}), ...options.env })
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/work/demo' }))
  on('fs.read', (_, e) => {
    if (e.path.endsWith('/INSTRUCTION-v3.md')) return { value: '## Session ledger\nV3 inline marker instruction from the plugin file.' }
    if (e.path.endsWith('/INSTRUCTION.md')) return { value: '## Session ledger\nInstruction text from the plugin file.' }
    const text = files[e.path]
    return text === undefined ? { deny: 'missing' } : { value: text }
  })
  on('fs.exists', (_, e) => ({ value: Object.hasOwn(snapshots, e.path) || Object.hasOwn(files, e.path) }))
  on('fs.list', () => ({ value: (options.projectDirs ?? []).map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) }))
  on('model.complete', async (_, e) => {
    const request = { model: e.model, prompt: e.prompt }
    modelCalls.push(request)
    const response = await options.modelResponse?.(request, modelCalls.length) ?? { text: '[]' }
    return { value: ('error' in response
      ? { isAnswered: false, reason: response.error }
      : { isAnswered: true, text: response.text, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) as never }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('process.run', async (_, e) => {
    processCalls.push({ argv: e.argv, init: e.init })
    const command = e.argv[1]!
    const result = options.processRun
      ? await options.processRun(e.argv, e.init)
      : options.binary
        ? await options.binary(command, e.argv)
        : command === 'show'
          ? { stdout: snapshotJson(snapshots[e.argv[e.argv.includes('--json') ? 3 : 2]!] ?? options.snapshot ?? DEFAULT_SNAPSHOT) }
          : command === 'exchange'
            ? { stdout: `Exchange ${e.argv[3]} prompt\nExchange ${e.argv[3]} reply` }
            : null
    let stdout = result?.stdout ?? ''
    if (stdout && command === 'show') {
      try {
        const value = JSON.parse(stdout) as Snapshot
        if (value?.v === 1 && Array.isArray(value.exchanges) && Array.isArray(value.items)) {
          stdout = JSON.stringify(fixtureSnapshot(value))
        }
      } catch { /* Keep intentionally malformed snapshots unchanged. */ }
    }
    if (stdout && command === 'exchange' && e.argv.includes('--json')) {
      stdout = exchangeJsonFixture(stdout, e.argv, snapshots, options.snapshot)
    }
    return { value: { exitCode: result?.exitCode ?? (result ? 0 : 127), stdout, stderr: result?.stderr ?? (result ? '' : 'binary unavailable'), isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const registered: string[] = []
  if (options.traceLoadOrder) on('state.set', async (_, e, next) => {
    if (starting && e.plugin === 'ledger' && e.key === 'view') registered.push('view')
    return next(e)
  })
  on('command.register', () => { registered.push('command'); return { value: { command: 'ledger' } } })
  on('command.run', { command: 'rename' }, (_, e) => {
    renameCalls.push({ command: e.command, args: e.args })
    if (options.renameError) throw new Error(options.renameError)
    options.onRename?.(snapshots, e.args)
    return e.origin.kind === 'plugin' ? { value: { text: 'Renamed.' } } : { text: 'Renamed.' }
  })
  on('tool.register', () => { registered.push('tool'); return { value: { tool: 'mcp__ledger__ledger' } } })
  on('session.messages', () => ({ value: [] as never }))
  on('fs.write', (_, e) => {
    writes.push(e.path)
    files[e.path] = e.text
    return { value: undefined }
  })
  on('prompt.compose', () => ({ sections: [] }))
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  on('prompt.fill', (_, e) => {
    if (options.promptFillError) throw new Error(options.promptFillError)
    promptFills.push({ text: e.text, mode: e.mode })
    return { isFilled: options.promptFilled ?? true }
  })
  on('turn.complete', (_, e) => {
    options.onTurnComplete?.(snapshots)
    return { text: e.answer }
  })
  const panes = new Map<string, string>()
  on('ui.open', (_, e) => {
    panes.set(e.id, e.title ?? e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    panes.delete(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: [...panes].map(([id, title]) => ({ id, title, isShown: true, isFocused: false, isPlaced: true })) }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await ($.session as unknown as { start: (input: SessionStartInput) => Promise<unknown> }).start({
    cwd: '/work/demo',
    surface: 'terminal',
    isInteractive: options.interactive ?? true,
  })
  starting = false
  return { snapshots, processCalls, writes, modelCalls, renameCalls, promptFills, toasts, panes, files, registered, viewChoice: () => viewChoice }
}

const binarySnapshot = () => snapshotCopy()
const inputSnapshot = (): Snapshot => {
  const snapshot = binarySnapshot()
  const exchange = snapshot.exchanges.at(-1)!
  return { ...snapshot, exchanges: snapshot.exchanges.map(e => e === exchange ? {
    ...e, turns: [
      { ...exchange.turns![0]!, inputs: [
        { uuid: 'input-a', kind: 'you' as const, text: 'First mid-turn input with a long first line\n\n  verbatim second line  \n' },
        { uuid: 'notice', kind: 'notification' as const, text: 'Background notification' },
        { uuid: 'input-b', kind: 'you' as const, text: 'Second input\nAnother line' },
      ] },
      { k: 2, trigger: 'notification', startId: 'notice-2', finalId: 'reply-2', gist: 'Later reply', inputs: [
        { uuid: 'input-c', kind: 'you' as const, text: 'Later-turn input' },
      ] },
      { k: 3, trigger: 'notification', startId: 'notice-3', finalId: null, inputs: [
        { uuid: 'input-d', kind: 'you' as const, text: 'Input without a reply' },
      ] },
    ],
  } : { ...e, turns: e.turns!.map(turn => ({ ...turn, inputs: [] as { uuid: string; kind: 'you' | 'notification'; text: string }[] })) }) }
}
const completeTurn = ($: Engine) => $.turn.complete({ answer: 'Done', isAborted: false, reason: 'answer', turnId: 'binary-turn', durationMs: 1 } as never)
const openPane = ($: Engine) => $.command.run({ command: 'ledger', args: '' } as never)
// find(Button) omits hover; inspect serialized children of the root Box instead.
type RenderNode = { type: string; props?: Record<string, unknown>; hover?: TextHoverProps; children?: RenderNode[]; text?: string }
const serializedTree = async (pane: { findAll: (query: { type: string }) => Promise<unknown[]> }) =>
  (await pane.findAll({ type: 'Box' }))[0] as RenderNode
// A chrome button: native on desktop, a slim "[label]" chip on terminal.
const expectChip = (button: { props?: Record<string, unknown>; text?: string } | undefined, surface = 'terminal') => surface === 'terminal'
  ? expect(button?.text ?? textContent(button as RenderNode)).toBe(`[${button?.props?.label}]`)
  : expect(button?.props?.plain).not.toBe(true)
const visitTree = (node: RenderNode): RenderNode[] => [node, ...(node.children ?? []).flatMap(child => typeof child === 'string' ? [] : visitTree(child))]
const enclosingItemHovers = (root: RenderNode, target: RenderNode) => visitTree(root)
  .filter(node => node.type === 'Box' && node.hover?.scope?.startsWith('item:') && visitTree(node).includes(target))
  .map(node => node.hover)
const textContent = (node: RenderNode | string | undefined): string => typeof node === 'string' ? node
  : node ? (node.children ?? []).map(textContent).join('') || node.text ||
    // Client bodies run on the surface, not in the hooks test host; band-edge.test covers their drawing.
    (node.type === 'Client' ? String((node.props?.props as { text?: string } | undefined)?.text ?? '') : '') : ''
/** An item row's full text: on desktop its styled id and numbers sit beside the Button holding its text. */
const itemRowText = async (pane: { find: (query: { key: string }) => Promise<unknown> }, key: string, includeEventCounts = false) => {
  const text = textContent(((await pane.find({ key: `${key}:styled` })) ?? (await pane.find({ key }))) as RenderNode)
  return includeEventCounts ? text : text.replace(/(#[0-9]+(?:→#[0-9]+)?) ×[0-9]+/g, '$1')
}
const hoverButtons = async (pane: { findAll: (query: { type: string }) => Promise<unknown[]> }) => {
  const root = await serializedTree(pane)
  return visitTree(root).filter(node => node.type === 'Button').map(node => ({ key: node.props?.key, hover: node.hover, children: node.children }))
}
const openReply = async (pane: { press: (input: { key: string }) => Promise<unknown> }, n: number, k = 1) => {
  await pane.press({ key: `x:${n}` })
  await pane.press({ key: `turn:${n}:${k}:reply` })
}

// Clipped rows end in '…' and reveal nothing on hover: no hidden continuation, no hover recolouring.
const expectClippedRow = (root: RenderNode, rowKey: string | RenderNode, text: string) => {
  const row = typeof rowKey === 'string' ? visitTree(root).find(node => node.props?.key === rowKey)! : rowKey
  expect(row).toBeDefined()
  const head = visitTree(row).find(node => node.type === 'Button' && String(node.props?.label).includes('…'))!
  expect(head).toBeDefined()
  const label = String(head.props?.label)
  const prefix = text.split(' ')[0]!
  expect(label).toContain(prefix)
  expect(text.startsWith(label.slice(label.indexOf(prefix), label.indexOf('…')))).toBe(true)
  // Topic tints stay; the old light reveal block (#e0e0e0 / theme text) is gone.
  expect(['#e0e0e0', 'text']).not.toContain(head.hover?.backgroundColor)
  const parent = visitTree(root).find(node => node.children?.includes(row)) ?? row
  expect(visitTree(parent).some(node => node.props?.display === 'none')).toBe(false)
}

const expansionText = `Alpha ${'abcdefghijklmnopqrstuvwxyz'.repeat(8)} omega`

const budgetSnapshot = (count: number): Snapshot => {
  const snapshot = snapshotCopy()
  const text = `Alpha ${'abcdefghijklmnopqrstuvwxyz'.repeat(40)} omega`
  snapshot.items = Array.from({ length: count }, (_, i) => ({
    id: `budget-${i}`, on: 'agent', text, n: 1, changedN: 1,
    history: [{ n: 1, k: 1, on: 'agent', text }],
  }))
  return snapshot
}

test('pane exceeding 98k starts with a dim limit notice', async ($, on) => {
  await start($, on, {}, { snapshot: budgetSnapshot(120) })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 900 } })
  const root = await serializedTree(pane)
  const firstText = visitTree(root).find(node => node.type === 'Text')!
  expect(textContent(firstText)).toBe('pane near its text limit — collapse some sections')
  expect(firstText.props?.dimColor).toBe(true)
  await pane.unmount()
})

// Inspected, the long item wraps instead (below).
for (const inspected of ['none', 'other'] as const) {
  test(`Open item clips with no hover reveal, ${inspected} inspected`, async ($, on) => {
    const snapshot = snapshotCopy()
    snapshot.items = [
      { id: 'long', on: 'agent', text: expansionText, n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text: expansionText }] },
      { id: 'other', on: 'agent', text: 'Another item', n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text: 'Another item' }] },
    ]
    await start($, on, {}, { snapshot })
    const pane = await $.ui.mount(PANE)
    if (inspected !== 'none') await pane.press({ key: `ask:${inspected}` })
    const root = await serializedTree(pane)
    const header = visitTree(root).find(node => node.props?.key === 'item-header:long')!
    expect(header).toBeDefined()
    expect(header.children?.some(node => visitTree(node).some(child => child.props?.key === 'item-insert:long'))).toBe(true)
    expectClippedRow(root, 'item-header:long', expansionText)
    await pane.unmount()
  })
}

test('Threads exchange row clips its gist; opening it wraps the whole gist in its header', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.exchanges[6]!.gist = expansionText
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  expectClippedRow(await serializedTree(pane), 'exchange-row:7', expansionText)
  await pane.press({ key: 'x:7' })
  const header = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'exchange-header:7')!
  const button = visitTree(header).find(node => node.type === 'Button' && node.props?.key === 'x:7')!
  const label = String(button.props?.label)
  expect(label).not.toContain('…')
  expect(label.split('\n').length).toBeGreaterThan(1)
  expect(label.replace(/\s+/g, '')).toBe(`#7 ${expansionText}`.replace(/\s+/g, ''))
  await pane.unmount()
})

const expectWrappedLabel = (label: string, text: string) => {
  expect(label).not.toContain('…')
  expect(label.split('\n').length).toBeGreaterThan(1)
  expect(label.replace(/\s+/g, '')).toContain(text.replace(/\s+/g, ''))
}

test('an open item header wraps its whole text, as an open exchange header does', async ($, on) => {
  const snapshot = itemSnapshot()
  snapshot.items![0]!.text = expansionText
  await start($, on, {}, { binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Item context' } })
  const pane = await $.ui.mount(PANE)
  expect(String((await pane.find({ type: 'Button', key: 'ask:open' }))?.props.label)).toContain('…')
  await pane.press({ key: 'ask:open' })
  expectWrappedLabel(String((await pane.find({ type: 'Button', key: 'ask:open' }))?.props.label), expansionText)
  await pane.unmount()
})

test('an open archived item header wraps its whole text too', async ($, on) => {
  const snapshot = itemSnapshot()
  snapshot.items![1]!.text = expansionText
  await start($, on, {}, { binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Item context' } })
  const pane = await $.ui.mount(PANE)
  if (!await pane.find({ type: 'Button', key: 'closed:closed:text' })) await pane.press({ key: 'archived-section-toggle' })
  expect(String((await pane.find({ type: 'Button', key: 'closed:closed:text' }))?.props.label)).toContain('…')
  await pane.press({ key: 'closed:closed:text' })
  expectWrappedLabel(String((await pane.find({ type: 'Button', key: 'closed:closed:text' }))?.props.label), expansionText)
  await pane.unmount()
})

test('an open item wraps each event row’s whole gist', async ($, on) => {
  const snapshot = itemSnapshot()
  const exchange = snapshot.exchanges.find(exchange => exchange.n === 1)!
  exchange.gist = expansionText
  for (const turn of exchange.turns ?? []) turn.gist = expansionText
  await start($, on, {}, { binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Item context' } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  expectWrappedLabel(String((await pane.find({ type: 'Button', key: 'item-event:open:1' }))?.props.label), expansionText)
  await pane.unmount()
})

test('thread headers show their first exchange and how many exchanges they fold', async ($, on) => {
  await start($, on, {}, { snapshot: snapshotCopy() })
  const pane = await $.ui.mount(PANE)
  expect(String((await pane.find({ type: 'Button', key: 'thread:1' }))?.props.label)).toBe('▶ Old #1 ×5')
  expect(String((await pane.find({ type: 'Button', key: 'thread:6' }))?.props.label)).toBe('▼ Now #6 ×2')
  await pane.unmount()
})

test('a collapsed thread header lights up with the topics its exchanges touch', async ($, on) => {
  const snapshot = deepTreeSnapshot()
  // Exchanges 2 and 3 sit in the collapsed Old thread (#1–5); 7 in the open Now thread.
  snapshot.exchanges = snapshot.exchanges.map(exchange => exchange.n === 2 ? { ...exchange, nodes: ['receipts'] }
    : exchange.n === 3 ? { ...exchange, nodes: ['archive', 'receipts'] }
      : exchange.n === 7 ? { ...exchange, nodes: ['pane'] } : exchange)
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  const tree = visitTree(await serializedTree(pane))
  const scopesAround = (key: string) => {
    const scopes: { scope: string; bg?: string }[] = []
    const walk = (node: RenderNode, above: { scope: string; bg?: string }[]): boolean => {
      const here = node.hover?.scope?.startsWith('node:') ? [...above, { scope: node.hover.scope, bg: node.hover.backgroundColor }] : above
      if (node.props?.key === key) { scopes.push(...here); return true }
      return (node.children ?? []).some(child => typeof child === 'object' && walk(child as RenderNode, here))
    }
    walk(tree[0]!, [])
    return scopes
  }
  // The leaves its exchanges carry, and their top-level branches, each in its own colour.
  expect(scopesAround('thread:1').map(s => s.scope).sort()).toEqual(['node:archive', 'node:receipts', 'node:topic'])
  expect(scopesAround('thread:1').find(s => s.scope === 'node:receipts')?.bg).toBe('#55748c')
  // An open thread's own rows already light up: its header stays plain.
  expect(scopesAround('thread:6')).toEqual([])
  await pane.unmount()
})

test('a collapsed thread touching many topics stays within the host depth limit', async ($, on) => {
  const snapshot = deepTreeSnapshot()
  const color = (bg: string) => ({ fg: '#ffffff', bg })
  const signals = { waiting: 0, owed: 0, oldestOpen: null, lastActive: null, blocking: 0 }
  const leaves = Array.from({ length: 40 }, (_, i) => ({ id: `leaf-${i}`, label: `Leaf ${i}`, parent: 'engine', depth: 3, color: color('#55748c'), signals }))
  snapshot.tree = [...(snapshot.tree ?? []), ...leaves] as Snapshot['tree']
  // The collapsed Old thread (#1–5): exchange 2 carries most leaves; leaf-39 recurs, so it ranks first.
  snapshot.exchanges = snapshot.exchanges.map(exchange => exchange.n === 2 ? { ...exchange, nodes: leaves.map(leaf => leaf.id) }
    : exchange.n === 3 ? { ...exchange, nodes: ['leaf-39', 'archive'] }
      : exchange.n === 4 ? { ...exchange, nodes: ['leaf-39'] } : exchange)
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  const root = await serializedTree(pane)
  const depth = (node: RenderNode): number => 1 + Math.max(0, ...(node.children ?? [])
    .filter((child): child is RenderNode => typeof child === 'object' && child !== null).map(depth))
  expect(depth(root as RenderNode)).toBeLessThanOrEqual(32)
  const scopes: string[] = []
  const walk = (node: RenderNode, above: string[]): boolean => {
    const here = node.hover?.scope?.startsWith('node:') ? [...above, node.hover.scope] : above
    if (node.props?.key === 'thread:1') { scopes.push(...here); return true }
    return (node.children ?? []).some(child => typeof child === 'object' && child !== null && walk(child as RenderNode, here))
  }
  walk(root as RenderNode, [])
  // Top-level branches always; then the most-touched leaves, up to the cap.
  expect(scopes.length).toBe(6)
  expect(scopes).toContain('node:topic')
  expect(scopes).toContain('node:archive')
  expect(scopes).toContain('node:leaf-39')
  await pane.unmount()
})

test('semantic exchange clips its gist with no hover reveal', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.exchanges[6]!.gist = expansionText
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'view-semantic' })
  await pane.press({ key: 'semantic-exchanges' })
  expectClippedRow(await serializedTree(pane), 'semantic-member:exchange:7:pane:row', expansionText)
  await pane.unmount()
})

test('archived item header clips with no hover reveal; inspected, it wraps', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [{ id: 'long', on: 'done', text: expansionText, n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'done', text: expansionText }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'archived-section-toggle' })
  const check = async () => {
    const root = await serializedTree(pane)
    const header = visitTree(root).find(node => node.props?.key === 'item-header:long')!
    const row = visitTree(root).find(node => node.children?.includes(header))!
    // The archived header's containing row has no key; identify it through its keyed child.
    expectClippedRow(root, row, expansionText)
  }
  await check()
  await pane.press({ key: 'closed:long:text' })
  expect(await pane.find({ key: 'item-inline:long' })).toBeDefined()
  expectWrappedLabel(String((await pane.find({ type: 'Button', key: 'closed:long:text' }))?.props.label), expansionText)
  await pane.unmount()
})

test('item event row wraps its whole text, with no hover reveal', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [{ id: 'long', on: 'agent', text: 'Current item', n: 1, changedN: 7, history: [
    { n: 1, k: 1, on: 'agent', text: expansionText }, { n: 7, k: 1, on: 'agent', text: 'Current item' },
  ] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:long' })
  expectWrappedLabel(String((await pane.find({ type: 'Button', key: 'item-event:long:1' }))?.props.label), expansionText)
  await pane.unmount()
})

test('turn gist clips with no hover reveal beside its reply label', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges[6]!.turns![0]!.gist = expansionText
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  expectClippedRow(await serializedTree(pane), 'turn-fields:7:1:reply', expansionText)
  await pane.unmount()
})

test('chrono is home: the pane opens on chrono at every load, whatever view was picked before', async ($, on) => {
  await start($, on, {}, { snapshot: ontologySnapshot(), view: null })
  let pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Button', key: 'view-chrono' }))?.props.label).toMatch(/^● /)
  await pane.press({ key: 'view-semantic' })
  expect((await pane.find({ type: 'Button', key: 'view-semantic' }))?.props.label).toMatch(/^● /)
  await pane.unmount()
  await ($.session as unknown as { start: (input: SessionStartInput) => Promise<unknown> }).start({ cwd: '/work/demo', surface: 'terminal', isInteractive: true })
  pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Button', key: 'view-chrono' }))?.props.label).toMatch(/^● /)
  await pane.unmount()
})

test('the load registers /ledger and the ledger tool before it resets the view', async ($, on) => {
  // On a reload the pane is open and reads the view; a write there that failed before the
  // registrations cost the session its /ledger command and ledger tool.
  const started = await start($, on, {}, { snapshot: ontologySnapshot(), view: null, traceLoadOrder: true })
  expect(started.registered).toEqual(['command', 'tool', 'view'])
  const pane = await $.ui.mount(PANE)
  await pane.find({ key: 'view-chrono' })
  const logPath = Object.keys(started.files).find(path => path.endsWith('/mod.log'))!
  expect(started.files[logPath]).toMatch(/ load done/)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  for (const threads of ['default', 'expand-all', 'collapse-all'] as const) {
    test(`inspecting items leaves thread states and exchange rows unchanged (${threads}) on ${surface}`, async ($, on) => {
      await start($, on, {}, { snapshot: snapshotCopy() })
      const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 2 } } })
      if (threads !== 'default') await pane.press({ key: threads })
      const threadRows = async () => (await pane.findAll({ type: 'Button' }))
        .filter(node => /^(thread:|x:)/.test(String(node.props.key)))
        .map(node => [node.props.key, node.props.label])
      const before = await threadRows()
      expect(before.length).toBeGreaterThan(0)
      const noFilter = async () => {
        const nodes = visitTree(await serializedTree(pane))
        expect(nodes.some(node => /^focus-(show-all|gap:)/.test(String(node.props?.key)))).toBe(false)
        expect(nodes.some(node => node.type === 'Text' && textContent(node).includes('filtered to'))).toBe(false)
        expect(await threadRows()).toEqual(before)
      }
      await noFilter()
      for (const id of ['a', 'b', 'a', 'b']) {
        await pane.press({ key: `ask:${id}` })
        await noFilter()
      }
      await pane.unmount()
    })
  }

  test(`engine topic focus never filters chrono or semantic or exposes focus controls on ${surface}`, async ($, on) => {
    const snapshot = ontologySnapshot()
    snapshot.focus = { nodes: ['pane'], by: 'you' }
    snapshot.items.push({ id: 'untagged', on: 'agent', text: 'Unsorted work', n: 2, changedN: 2,
      nodes: [], history: [{ n: 2, k: 1, on: 'agent', text: 'Unsorted work' }] })
    await start($, on, {}, { snapshot })
    const pane = await $.ui.mount({ ...PANE, surface })
    const noFocus = async () => {
      const nodes = visitTree(await serializedTree(pane))
      expect(nodes.some(node => /focus-(clear|show-all|gap:)/.test(String(node.props?.key)))).toBe(false)
      expect(nodes.some(node => /clear focus|Focus:|suggested:|filtered to/.test(textContent(node)))).toBe(false)
    }
    await pane.press({ key: 'expand-all' })
    for (const item of snapshot.items) expect(await pane.find({ key: `ask:${item.id}` })).not.toBeUndefined()
    for (const exchange of snapshot.exchanges) expect(await pane.find({ key: `x:${exchange.n}` })).not.toBeUndefined()
    await noFocus()
    expect(await pane.find({ type: 'Button', key: 'view-provenance' })).not.toBeUndefined()
    await pane.press({ key: 'view-semantic' })
    await pane.press({ key: 'semantic-items' })
    expect(await pane.find({ key: 'semantic-untagged-member:item:untagged' })).not.toBeUndefined()
    for (const [id, node] of [['a', 'topic'], ['b', 'pane']]) {
      expect(await pane.find({ key: `semantic-member:item:${id}:${node}` })).not.toBeUndefined()
    }
    await noFocus()
    await pane.press({ key: 'semantic-exchanges' })
    for (let n = 1; n <= 5; n++) expect(await pane.find({ key: `semantic-untagged-member:exchange:${n}` })).not.toBeUndefined()
    for (const [n, node] of [[6, 'engine'], [7, 'pane']]) {
      expect(await pane.find({ key: `semantic-member:exchange:${n}:${node}` })).not.toBeUndefined()
    }
    await noFocus()
    await pane.unmount()
  })

  test(`minimap chips are coloured text, never pressable controls on ${surface}`, async ($, on) => {
    engineBand(on)
    await start($, on, {}, { snapshot: deepTreeSnapshot() })
    const band = await $.ui.mount({ ...BAND, surface })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'chrono-minimap-toggle' })
    // The test renderer strips Text keys; inspect the keyed minimap containers instead.
    for (const [mounted, key] of [[band, 'minimap'], [pane, 'chrono-minimap']] as const) {
      const root = visitTree(await serializedTree(mounted)).find(node => node.props?.key === key)!
      expect(root).not.toBeUndefined()
      const nodes = visitTree(root)
      expect(nodes.filter(node => node.type === 'Text' && !!node.props?.color).length).toBeGreaterThan(0)
      expect(nodes.some(node => node.type === 'Button' && !['chrono-minimap-toggle', 'band-scroll-left', 'band-scroll-right', 'band-height-less', 'band-height-more', 'band-level-up', 'band-level-down', 'band-context-toggle'].includes(String(node.props?.key)))).toBe(false)
    }
    const topic = visitTree(await serializedTree(band)).find(node => node.props?.key === 'minimap-segment:topic')!
    expect(textContent(topic)).toBe('Topic 4')
    await pane.unmount()
    await band.unmount()
  })

  test(`semantic node labels toggle the same collapse state as disclosure glyphs on ${surface}`, async ($, on) => {
    const started = await start($, on, {}, { snapshot: ontologySnapshot(), view: 'semantic' })
    const pane = await $.ui.mount({ ...PANE, surface })
    expect(await pane.find({ key: 'semantic-member:exchange:7:pane' })).not.toBeUndefined()
    await pane.press({ key: 'semantic-node:pane' })
    expect(await pane.find({ key: 'semantic-member:exchange:7:pane' })).toBeUndefined()
    await pane.press({ key: 'semantic-expand:pane' })
    expect(await pane.find({ key: 'semantic-member:exchange:7:pane' })).not.toBeUndefined()
    await pane.press({ key: 'semantic-node:topic' })
    expect(await pane.find({ key: 'semantic-node:pane' })).toBeUndefined()
    await pane.press({ key: 'semantic-node:topic' })
    expect(await pane.find({ key: 'semantic-node:pane' })).not.toBeUndefined()
    expect(started.processCalls.some(call => call.argv[1] === 'tree' && call.argv.includes('focus'))).toBe(false)
    await pane.unmount()
  })
}

test('semantic view renders tree counts and toggles member kinds', async ($, on) => {
  await start($, on, {}, { snapshot: ontologySnapshot(), view: 'semantic' })
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Button', key: 'view-semantic' })).not.toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'view-chrono' })).not.toBeUndefined()
  expect((await texts(pane)).some(text => text.includes('Topic'))).toBe(true)
  expect((await pane.findAll({ type: 'Text' })).some(text => text.text?.includes('○ 2') && text.text.includes('↩ 1'))).toBe(true)
  expect((await pane.findAll({ type: 'Text' })).some(text => text.text?.includes('9 branches: consider merging') && text.props.dimColor)).toBe(true)
  expect((await pane.findAll({ type: 'Text' })).some(text => text.text?.includes('Tree depth 4') && text.props.dimColor)).toBe(true)
  await pane.press({ key: 'semantic-items' })
  expect(await pane.find({ key: 'semantic-member:item:a:topic' })).not.toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:exchange:7:pane' })).toBeUndefined()
  await pane.press({ key: 'semantic-exchanges' })
  expect(await pane.find({ key: 'semantic-member:exchange:7:pane' })).not.toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:item:a:topic' })).toBeUndefined()
  await pane.unmount()
})

test('semantic node labels and their members\' leading tokens wear the node\'s ring colour', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.tree = (snapshot.tree ?? []).map(node => node.id === 'pane' ? { ...node, color: { ...node.color, text: '#a5d8fe', hue: 241 } } : node)
  await start($, on, {}, { snapshot, view: 'semantic' })
  const pane = await $.ui.mount(PANE)
  const coloured = async (key: string, token: string) => visitTree((await pane.find({ key })) as RenderNode)
    .some(node => node.type === 'Text' && textContent(node).trim() === token && node.props?.color === '#a5d8fe')
  expect(await coloured('semantic-node:pane', 'Pane')).toBe(true)
  expect(await coloured('semantic-member:exchange:7:pane', '#7')).toBe(true)
  await pane.press({ key: 'semantic-items' })
  const item = snapshot.items.find(candidate => candidate.nodes?.includes('pane'))!
  expect(await coloured(`semantic-member:item:${item.id}:pane`, item.id)).toBe(true)
  await pane.unmount()
})

test('semantic tree controls expand, collapse, open one level, and show the structure only; members indent under their node', async ($, on) => {
  const snapshot = ontologySnapshot()
  await start($, on, {}, { snapshot, view: 'semantic' })
  const pane = await $.ui.mount(PANE)
  const shown = async (key: string) => (await pane.find({ key })) !== undefined
  // Nested: a depth-2 node header indents two columns; its members four.
  expect((await pane.find({ key: 'semantic-node-header:pane' }))?.props?.paddingLeft).toBe(2)
  expect((await pane.find({ key: 'semantic-member:exchange:7:pane' }))?.props?.paddingLeft).toBe(4)
  await pane.press({ key: 'semantic-collapse-all' })
  expect(await shown('semantic-node:topic')).toBe(true)
  expect(await shown('semantic-node:pane')).toBe(false)
  await pane.press({ key: 'semantic-expand-level' })
  expect(await shown('semantic-node:pane')).toBe(true)
  expect(await shown('semantic-member:exchange:7:pane')).toBe(false) // pane itself is still collapsed
  await pane.press({ key: 'semantic-expand-level' })
  expect(await shown('semantic-member:exchange:7:pane')).toBe(true)
  await pane.press({ key: 'semantic-tree-only' })
  expect(await shown('semantic-node:engine')).toBe(true)
  expect(await shown('semantic-member:exchange:7:pane')).toBe(false)
  await pane.press({ key: 'semantic-expand-all' })
  expect(await shown('semantic-member:exchange:7:pane')).toBe(true)
  // One-glyph controls carry no hotkey: a plain Button with one draws "v: ◷" and overflows its row.
  expect((await pane.find({ type: 'Button', key: 'pivot:exchange:7' }))?.props?.hotkey).toBeUndefined()
  await pane.unmount()
})

test('one persisted state filter scopes semantic items, touched exchanges, roll-ups, and survives reload', async ($, on) => {
  const stateWrites: { key: string; value: unknown }[] = []
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger') stateWrites.push({ key: e.key, value: e.value })
    return next(e)
  })
  const started = await start($, on, {}, { snapshot: stateFilterSnapshot(), view: 'semantic' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'semantic-items' })
  await pane.press({ key: 'state-filter:open' })
  expect(await pane.find({ key: 'semantic-member:item:agent-work:pane' })).not.toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:item:user-work:pane' })).not.toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:item:done-work:pane' })).toBeUndefined()
  const openRollup = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
    .find(text => text.includes('1 exchanges · 2 items')) ?? ''
  expect(openRollup).toContain('○ 1')
  expect(openRollup).toContain('↩ 1')
  await pane.press({ key: 'state-filter:closed' })
  expect(await pane.find({ key: 'semantic-member:item:agent-work:pane' })).toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:item:done-work:pane' })).not.toBeUndefined()
  const closedRollup = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
    .find(text => text.includes('1 exchanges · 1 items')) ?? ''
  expect(closedRollup).toContain('✓1')
  expect(closedRollup).not.toContain('○ 1')
  await pane.press({ key: 'semantic-exchanges' })
  expect(await pane.find({ key: 'semantic-member:exchange:7:pane' })).not.toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:exchange:6:pane' })).toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:exchange:5:engine' })).toBeUndefined()
  await pane.press({ key: 'state-filter:open' })
  expect(await pane.find({ key: 'semantic-member:exchange:6:pane' })).not.toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:exchange:7:pane' })).toBeUndefined()
  expect(await pane.find({ key: 'semantic-member:exchange:5:engine' })).toBeUndefined()
  await pane.press({ key: 'state-filter:closed' })
  expect(stateWrites.some(write => write.key === 'itemStateFilter' && write.value === 'closed')).toBe(true)
  await $.command.run({ command: 'ledger', args: 'reload' } as never)
  expect(started.processCalls.filter(call => call.argv[1] === 'show').length).toBeGreaterThan(1)
  expect((await pane.find({ type: 'Button', key: 'state-filter:closed' }))?.props.label).toBe('● closed')
  await pane.unmount()
})

test('provenance toggles sit at their own depth and rails line up under their parents', async ($, on) => {
  const snapshot = provenanceSnapshot() as ReturnType<typeof provenanceSnapshot> & { provenance: { id: string; children: string[] }[] }
  snapshot.items.push({ id: 'grand', on: 'agent', text: 'Grand task', n: 6, changedN: 6, history: [{ n: 6, k: 1, on: 'agent', text: 'Grand task' }] })
  snapshot.provenance.find(row => row.id === 'child')!.children = ['grand']
  snapshot.provenance.splice(2, 0, { id: 'grand', parent: 'child', rel: 'followup', depth: 2, children: [], absorbed: [], size: 1,
    rollup: { open: 1, working: 0, waiting: 0, closed: 0, lastActive: 6 } } as never)
  await start($, on, {}, { snapshot, view: 'provenance' })
  const pane = await $.ui.mount(PANE)
  // A row as drawn: Text runs, plus each childless Button's label (the toggle glyph).
  const drawn = (node: RenderNode | string): string => typeof node === 'string' ? node
    : node.type === 'Button' && !(node.children ?? []).length ? String(node.props?.label ?? '')
      : (node.children ?? []).map(child => drawn(child as RenderNode | string)).join('') || node.text || ''
  const line = async (id: string) => drawn(await pane.find({ key: `provenance:item:${id}:line` }) as RenderNode)
  // Each child's connector sits under its parent's state glyph; its own toggle follows the connector.
  expect(await line('root')).toMatch(/^▼ \S root #1/)
  expect(await line('child')).toMatch(/^ {2}├ ▼ \S child #2/)
  expect(await line('grand')).toMatch(/^ {2}│ {3}└ {3}\S grand #6/)
  expect(await line('absorbed')).toMatch(/^ {2}└ {3}← absorbed: /)
  expect(await line('closed-root')).toMatch(/^▶ \S closed-root #4/)
  await pane.unmount()
})

test('provenance state filter uses roll-ups to retain matching subtrees', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'provenance' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'state-filter:open' })
  expect(await pane.find({ key: 'provenance:item:root' })).not.toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:child' })).not.toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:absorbed' })).toBeUndefined()
  await pane.press({ key: 'state-filter:closed' })
  expect(await pane.find({ key: 'provenance:item:root' })).not.toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:closed-root' })).not.toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:child' })).toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:absorbed' })).not.toBeUndefined()
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`semantic and provenance item state glyphs use chrono colours and user weight on ${surface}`, async ($, on) => {
    const snapshot = provenanceSnapshot()
    snapshot.tree = [{ id: 'topic', label: 'Topic', parent: null, depth: 1,
      color: { fg: '#ffffff', bg: '#31506a' },
      signals: { waiting: 1, owed: 1, oldestOpen: 1, lastActive: 7, blocking: 0 } }]
    for (const item of snapshot.items) item.nodes = ['topic']
    await start($, on, {}, { snapshot, view: 'semantic' })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'semantic-items' })
    const semantic = visitTree(await serializedTree(pane))
    for (const [id, glyph, color, bold] of [
      ['root', '○', '#93c5fd', false], ['child', '↩', '#fb923c', true],
      ['absorbed', '✗', undefined, false],
    ] as const) {
      const row = semantic.find(node => node.props?.key === `semantic-member:item:${id}:topic`)!
      const state = visitTree(row).find(node => node.type === 'Text' && textContent(node) === glyph && node.props?.color === color)
      expect(state?.props?.color).toBe(color)
      if (bold) expect(state?.props?.weight).toBe('bold')
    }
    await pane.press({ key: 'view-provenance' })
    const provenance = visitTree(await serializedTree(pane))
    const userRow = provenance.find(node => node.props?.key === 'provenance:item:child')!
    const userRowLine = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'provenance:item:child:line')!
    const userGlyph = visitTree(userRowLine).find(node => node.type === 'Text' && textContent(node).startsWith('↩') && node.props?.color === '#fb923c')
    expect(userGlyph?.props?.color).toBe('#fb923c')
    expect(userGlyph?.props?.weight).toBe('bold')
    await pane.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`provenance renders engine order, tree edges, absorbed leaves, roll-ups, collapse, and state filter on ${surface}`, async ($, on) => {
    await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'provenance' })
    const pane = await $.ui.mount({ ...PANE, surface })
    expect(await pane.find({ type: 'Button', key: 'view-provenance' })).not.toBeUndefined()
    expect(await pane.find({ key: 'provenance:item:root' })).not.toBeUndefined()
    expect(await pane.find({ key: 'provenance:item:child' })).not.toBeUndefined()
    expect(await pane.find({ key: 'provenance:item:absorbed' })).not.toBeUndefined()
    expect(await pane.find({ key: 'provenance:item:closed-root' })).not.toBeUndefined()
    expect(await pane.find({ key: 'provenance:item:closed-child' })).toBeUndefined()
    const rootText = textContent(await pane.find({ key: 'provenance:item:root' }) as RenderNode)
    const childText = textContent(await pane.find({ key: 'provenance:item:child:line' }) as RenderNode)
    const absorbedText = textContent(await pane.find({ key: 'provenance:item:absorbed:line' }) as RenderNode)
    const rendered = visitTree(await serializedTree(pane)).filter(node => node.type === 'Text').map(textContent)
    expect(rootText).toContain('root #1 ×2')
    expect(childText).toContain('├   ↩ child #2 ×1 (split)')
    expect(absorbedText).toContain('← absorbed: ✗ absorbed #3 ×2')
    expect(rendered.some(text => text.includes('○1 ↩1 ✓1') && text.includes('#7'))).toBe(true)
    expect(visitTree(await serializedTree(pane)).some(node => node.props?.key === 'provenance:item:absorbed' && node.props?.dimColor === true)).toBe(true)
    await pane.press({ key: 'provenance-expand:closed-root' })
    expect(await pane.find({ key: 'provenance:item:closed-child' })).not.toBeUndefined()
    await pane.press({ key: 'provenance-collapse:closed-root' })
    expect(await pane.find({ key: 'provenance:item:closed-child' })).toBeUndefined()
    await pane.press({ key: 'provenance-collapse:root' })
    expect(await pane.find({ key: 'provenance:item:child' })).toBeUndefined()
    await pane.press({ key: 'provenance-expand:root' })
    expect(await pane.find({ key: 'provenance:item:child' })).not.toBeUndefined()
    await pane.press({ key: 'state-filter:open' })
    expect(await pane.find({ key: 'provenance:item:closed-root' })).toBeUndefined()
    expect(await pane.find({ key: 'provenance:item:root' })).not.toBeUndefined()
    await pane.unmount()
  })
}

test('terminal provenance rows inline roll-ups, reserve the disclosure gutter, and align absorbed leaves', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'provenance' })
  const pane = await $.ui.mount(PANE)
  const tree = visitTree(await serializedTree(pane))
  const root = tree.find(node => node.props?.key === 'provenance:item:root:line')!
  const child = tree.find(node => node.props?.key === 'provenance:item:child:line')!
  const absorbed = tree.find(node => node.props?.key === 'provenance:item:absorbed:line')!
  expect(textContent(root)).toContain('○1 ↩1 ✓1 · last #7')
  const block = tree.find(node => node.props?.key === 'provenance:item:root:block')!
  expect(textContent(root)).toContain('○1 ↩1 ✓1 · last #7')
  expect((block.children ?? []).some(node => typeof node !== 'string' && node.type === 'Text' &&
    textContent(node).includes('○1 ↩1 ✓1 · last #7'))).toBe(false)
  expect(textContent(child)).toContain('├   ↩ child #2 ×1 (split)')
  expect(textContent(absorbed)).toContain('└   ← absorbed: ✗ absorbed #3 ×2')
  for (const id of ['root', 'child', 'absorbed', 'closed-root']) {
    const gutter = tree.find(node => node.props?.key === `provenance-gutter:${id}`)
    expect(gutter?.props?.width).toBe(2)
  }
  const disclosure = tree.find(node => node.type === 'Button' && node.props?.key === 'provenance-collapse:root')
  expect(disclosure?.props).toMatchObject({ plain: true, label: '▼' })
  const childDisclosure = tree.find(node => node.type === 'Button' && node.props?.key === 'provenance-expand:closed-root')
  expect(childDisclosure?.props).toMatchObject({ plain: true, label: '▶' })
  await pane.unmount()
})

test('terminal item inspector pivots sit in the action row after expand-all', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'provenance' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'provenance:item:root' })
  const tree = visitTree(await serializedTree(pane))
  expect(tree.find(node => node.props?.key === 'item-pivots:root')).toBeUndefined()
  const actions = tree.find(node => node.props?.key === 'item-actions:root')!
  expect(visitTree(actions).filter(node => node.type === 'Button').map(node => node.props?.key).slice(0, 3)).toEqual([
    'item-expand-all:root', 'pivot:provenance:root:semantic', 'pivot:provenance:root:chrono',
  ])
  await pane.unmount()
})

test('terminal item previews never leave an empty reply frame', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [{ id: 'empty-preview', on: 'agent', text: 'Preview', n: 1, changedN: 3, history: [
    { n: 1, k: 1, on: 'agent', text: 'Raised' }, { n: 2, k: 1, text: 'Updated' }, { n: 3, k: 1, text: 'Latest' },
  ] }]
  const payload = (n: number) => JSON.stringify({ n, k: 1, prompt: '', inputs: [], reply: '', anchors: [] })
  await start($, on, {}, { snapshot, binary: (command, argv) => ({ stdout: command === 'show'
    ? JSON.stringify(snapshot) : payload(Number(argv[3])) }) })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:empty-preview' })
  await pane.press({ key: 'item-expand-all:empty-preview' })
  const tree = visitTree(await serializedTree(pane))
  const frames = tree.filter(node => node.type === 'Box' && node.props?.borderColor === '#67e8f9')
  expect(frames.length).toBeGreaterThan(0)
  expect((await pane.findAll({ type: 'Text' })).some(node =>
    node.text === 'loading exchange…' || node.text === 'exchange text unavailable')).toBe(true)
  await pane.unmount()
})

test('terminal item-preview anchored tables use the full nested frame content width', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [{ id: 'table-preview', on: 'agent', text: 'Table', n: 7, changedN: 7, history: [
    { n: 7, k: 1, on: 'agent', text: 'Table', line: 0, lineId: 'table-line' },
  ] }]
  const table = '| Column | Value |\n| --- | --- |\n| data | here |'
  const started = await start($, on, {}, { snapshot, binary: (command, argv) => ({ stdout: command === 'show'
    ? JSON.stringify(snapshot) : command === 'table' ? '{"lines":[[{"text":"┌──┐","row":0}],[{"text":"│ table row │","row":0}],[{"text":"└──┘"}]]}'
      : JSON.stringify({ n: 7, k: 1, prompt: '', inputs: [], reply: table, anchors: [{ line: 0, start: 0, end: 2 }] }) }) })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:table-preview' })
  await pane.press({ key: 'item-event:table-preview:7' })
  // The rail lives in the table's own left border, so the table keeps all 52 frame columns.
  expect(started.processCalls.filter(call => call.argv[1] === 'table').map(call => call.argv.slice(2, 4)))
    .toEqual([['--width', '52']])
  expect(started.processCalls.some(call => call.argv[1] === 'table' && call.init?.stdin === table)).toBe(true)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`provenance rows retain node-colour stripes and item hover scope on ${surface}`, async ($, on) => {
    const snapshot = provenanceSnapshot()
    snapshot.tree = [{ id: 'topic', label: 'Topic', parent: null, depth: 1,
      color: { fg: '#ffffff', bg: '#31506a' },
      signals: { waiting: 1, owed: 1, oldestOpen: 1, lastActive: 7, blocking: 0 } }]
    snapshot.items.find(item => item.id === 'root')!.nodes = ['topic']
    await start($, on, {}, { snapshot, view: 'provenance' })
    const pane = await $.ui.mount({ ...PANE, surface })
    const nodes = visitTree(await serializedTree(pane))
    const stripe = nodes.find(node => String(node.props?.key).startsWith('node-member:topic:item:'))
    expect(stripe?.hover?.scope).toBe('node:topic')
    expect(stripe?.hover?.backgroundColor).toBe('#31506a')
    const row = nodes.find(node => node.type === 'Button' && node.props?.key === 'provenance:item:root')
    expect(row?.hover?.scope).toBe('item:root')
    expect(row?.hover?.backgroundColor).toBe('#31506a')
    await pane.press({ key: 'provenance:item:root' })
    expect(await pane.find({ type: 'Box', key: 'item-inline:root' })).not.toBeUndefined()
    await pane.unmount()
  })
}

test('provenance search keeps a matching item and its ancestors; row press opens item detail', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'provenance' })
  const pane = await $.ui.mount(PANE)
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Waiting task' })
  expect(await pane.find({ key: 'provenance:item:root' })).not.toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:child' })).not.toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:absorbed' })).toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:closed-root' })).toBeUndefined()
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'user' })
  expect(await pane.find({ key: 'provenance:item:root' })).toBeUndefined()
  expect(await pane.find({ key: 'provenance:item:child' })).toBeUndefined()
  await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
  await pane.press({ key: 'state-filter:open' })
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Closed root' })
  expect(await pane.find({ key: 'provenance:item:closed-root' })).toBeUndefined()
  await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
  await pane.press({ key: 'provenance:item:root' })
  expect(await pane.find({ type: 'Box', key: 'item-inline:root' })).not.toBeUndefined()
  await pane.unmount()
})

test('item rows pivot to provenance and provenance rows pivot to semantic and chrono on the same item', async ($, on) => {
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'semantic' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'semantic-items' })
  await pane.press({ key: 'pivot:provenance:item:root' })
  expect(await pane.find({ key: 'provenance:item:root' })).not.toBeUndefined()
  // Rows carry no pivots; they live in the opened item.
  expect(await pane.find({ type: 'Button', key: 'pivot:provenance:root:chrono' })).toBeUndefined()
  await pane.press({ key: 'provenance:item:root' })
  await pane.press({ key: 'pivot:provenance:root:chrono' })
  expect(await pane.find({ key: 'ask:root' })).not.toBeUndefined()
  await pane.press({ key: 'pivot:item:root' })
  await pane.press({ key: 'semantic-items' })
  await pane.press({ key: 'pivot:provenance:item:root' })
  expect(await pane.find({ key: 'provenance:item:root' })).not.toBeUndefined()
  await pane.press({ key: 'pivot:provenance:root:semantic' })
  expect(await pane.find({ key: 'semantic-untagged-member:item:root' })).not.toBeUndefined()
  await pane.unmount()
})

test('chrono item pivots reopen provenance ancestors and the selected view persists across reload', async ($, on) => {
  const started = await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'view-provenance' })
  await pane.press({ key: 'provenance-collapse:root' })
  expect(await pane.find({ key: 'provenance:item:child' })).toBeUndefined()
  await pane.press({ key: 'view-chrono' })
  expect(await pane.find({ type: 'Button', key: 'pivot:provenance:item:child' })).toBeUndefined()
  await pane.press({ key: 'ask:child' })
  await pane.press({ key: 'pivot:provenance:item:child' })
  expect(await pane.find({ key: 'provenance:item:child' })).not.toBeUndefined()
  expect(started.viewChoice()).toBe('provenance')
  await $.command.run({ command: 'ledger', args: 'reload' } as never)
  expect(started.viewChoice()).toBe('provenance')
  expect(await pane.find({ key: 'provenance:item:child' })).not.toBeUndefined()
  await pane.unmount()
})

test('priority tab plots the ranked open items and pivots to chrono', async ($, on) => {
  const started = await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'view-priority' })
  expect(started.viewChoice()).toBe('priority')
  expect((await serializedTree(pane)).text).toContain('2 open · across: events · down: exchanges since touched · half-life 20')
  expect((await pane.find({ type: 'Image', key: 'priority-plot' }))?.props).toMatchObject({ columns: 60, rows: 15, source: { width: 480, height: 240 } })
  const nodes = visitTree(await serializedTree(pane))
  expect(nodes.filter(node => String(node.props?.key).startsWith('priority:item:')).map(node => node.props?.key))
    .toEqual(['priority:item:child', 'priority:item:root'])
  await pane.press({ key: 'priority:item:root' })
  expect(started.viewChoice()).toBe('chrono')
  expect(await pane.find({ key: 'ask:root' })).not.toBeUndefined()
})

test('lab tab explains its purpose and logs which clickable-row style was pressed', async ($, on) => {
  const started = await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'view-lab' })
  expect(started.viewChoice()).toBe('lab')
  let text = (await serializedTree(pane)).text
  for (const part of ['Interaction lab', 'What this is for', 'How to use it', 'What to look for', 'What we know so far', 'none yet']) expect(text).toContain(part)
  await pane.press({ key: 'lab:button' })
  await pane.press({ key: 'lab:chip-button' })
  for (const key of ['lab:link-row', 'lab:link-chip']) {
    const href = String((await pane.find({ key }))!.props.text).match(/\((https:[^)]+)\)/)![1]!
    await $.ui.press({ plugin: 'ledger', key, surface: 'terminal', link: { href } })
  }
  text = (await serializedTree(pane)).text
  expect(text).not.toContain('none yet')
  for (const row of ['A', 'B', 'C', 'D']) expect(text).toContain(`pressed ${row} `)
  expect(started.viewChoice()).toBe('lab')
  await pane.press({ key: 'view-chrono' })
  expect(await pane.find({ key: 'lab:button' })).toBeUndefined()
  await pane.unmount()
})

test('priority metric controls indicate the selection and persist it across remount and reload', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'priority' })
  let pane = await $.ui.mount(PANE)
  const metricButton = async (metric: string) => (await pane.findAll({ type: 'Button' }))
    .find(button => new RegExp(`\\b${metric}\\b`, 'i').test(String(button.props.label)))
  for (const metric of ['events', 'exchanges', 'family', 'lifetime']) {
    expect(await metricButton(metric)).not.toBeUndefined()
  }
  const initial = String((await metricButton('events'))!.props.label)
  await pane.press({ key: (await metricButton('family'))!.key! })
  expect(String((await metricButton('events'))!.props.label)).not.toBe(initial)
  const selected = String((await metricButton('family'))!.props.label)
  expect(selected).not.toBe(String((await metricButton('exchanges'))!.props.label).replace(/exchanges/i, 'family'))
  const header = (await pane.findAll({ type: 'Text' })).find(node => /across:/i.test(String(node.text)))
  expect(String(header?.text).toLowerCase()).toContain('family')
  expect(String(header?.text)).toContain('half-life 20')
  await pane.unmount()
  await $.command.run({ command: 'ledger', args: 'reload' } as never)
  pane = await $.ui.mount(PANE)
  expect(String((await metricButton('family'))!.props.label)).toBe(selected)
  await pane.unmount()
})

test('priority metric changes the rank, effort labels, caption, and plot', async ($, on) => {
  const snapshot = provenanceSnapshot()
  const normalized = fixtureSnapshot(snapshot)
  const currentN = Math.max(0, ...normalized.exchanges.map(exchange => exchange.n))
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  const originalPlot = (await pane.find({ key: 'priority-plot' }))?.props.source
  await pane.press({ key: 'priority-metric:lifetime' })
  const points = priorityPoints(normalized.items, currentN, 20, 'lifetime')
  const tree = await serializedTree(pane)
  const rows = visitTree(tree).filter(node => String(node.props?.key).startsWith('priority:item:'))
  expect(rows.map(node => node.props?.key)).toEqual(points.map(point => `priority:item:${point.id}`))
  for (const [index, point] of points.entries()) expect(textContent(rows[index]!)).toContain(`${point.id} ×${point.effort}`)
  expect((await pane.find({ key: 'priority-plot' }))?.props.source).not.toEqual(originalPlot)
  const location = plotLayout(points, 480, 240)[0]!
  await pane.post(pointMessage('move', location.x, location.y), { in: 'plot-overlay' })
  expect(textContent(await pane.find({ key: 'priority-caption' }) as RenderNode)).toContain(`${points[0]!.id} ×${points[0]!.effort}`)
  expect(await pane.find({ key: 'priority-rule' })).not.toBeUndefined()
  await pane.unmount()
})

test('priority list pivot opens the item inspector', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'priority' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'priority:item:root' })
  expect(await pane.find({ key: 'item-event:root:1' })).not.toBeUndefined()
  await pane.unmount()
})

test('priority plot describes its open points and labels their scores', async ($, on) => {
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  expect((await pane.find({ key: 'priority-plot' }))?.props?.alt).toBe('priority plot of 2 open items')
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text === '2 open · across: events · down: exchanges since touched · half-life 20')).toBe(true)
})

test('priority legend names all four quadrants with matching swatches on one clipped line', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'priority' })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 24 } })
  const legend = await pane.find({ key: 'priority-legend' })
  expect(visitTree(legend as RenderNode).some(node => node.props?.wrap === 'truncate-end')).toBe(true)
  expect(legend?.props.height).toBe(1)
  expect(legend?.props.width).toBe(24)
  const text = textContent(legend as RenderNode)
  for (const label of ['fresh · small', 'hot', 'stale', 'long-running']) expect(text).toContain(label)
  const swatches = visitTree(legend as RenderNode).filter(node => node.props?.backgroundColor)
  expect(swatches.map(node => node.props?.backgroundColor)).toEqual(['#31455e', '#5b3942', '#2a4f44', '#574d2c'])
  await pane.unmount()
})

test('priority item labels include their scores', async ($, on) => {
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  const normalized = fixtureSnapshot(snapshot)
  const points = priorityPoints(normalized.items, Math.max(0, ...normalized.exchanges.map(exchange => exchange.n)))
  for (const point of points) {
    const button = (await pane.find({ key: `priority:item:${point.id}` }))!
    const glyph = point.state === 'user' ? '↩' : '○'
    expect(button.props?.label).toBe(`${point.rank}. ${glyph} ${point.id} ×${point.effort} · ${point.age} ago · ${point.score.toFixed(2)}`)
    expect(visitTree(button as RenderNode).some(node => node.props?.color === (point.state === 'user' ? '#fb923c' : '#93c5fd') && textContent(node) === `${glyph} `)).toBe(true)
  }
})

test('priority rows clip to the terminal body width', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'priority' })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 18 } })
  const button = (await pane.find({ key: 'priority:item:child' }))!
  expect([...String(button.props?.label)].length).toBeLessThanOrEqual(18)
})

test('priority plot stops at the host\'s 255-column Image cap on a wide body', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'priority' })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 300 } })
  expect((await pane.find({ key: 'priority-plot' }))?.props).toMatchObject({ columns: 255, source: { width: 255 * 8 } })
})

test('priority plot height clamps to 12–40 rows', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'priority' })
  for (const [bodyRows, rows] of [[2, 12], [31, 16], [100, 40]] as const) {
    const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, scroll: { offset: 0, bodyRows } } })
    expect((await pane.find({ key: 'priority-plot' }))?.props).toMatchObject({ rows, source: { height: rows * 16 } })
    await pane.unmount()
  }
})

test('priority item presses consume their pivot scroll target', () => {
  expect(pressPivotTarget('priority:item:root', 'ask:root')).toBe('ask:root')
  expect(pressPivotTarget('pivot:item:root', 'ask:root')).toBe('ask:root')
  expect(pressPivotTarget('view-chrono', 'ask:root')).toBeNull()
})

test('priority remains usable on desktop without an image', async ($, on) => {
  await start($, on, {}, { snapshot: provenanceSnapshot(), view: 'priority' })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'priority:item:child' })).not.toBeUndefined()
  expect(await pane.findAll({ type: 'Image' })).toHaveLength(0)
})

test('view choice persists through reload and member pivots switch to the other layout', async ($, on) => {
  const started = await start($, on, {}, { snapshot: ontologySnapshot(), view: 'semantic' })
  const pane = await $.ui.mount(PANE)
  // Member controls are single dim glyphs, not bracketed words.
  expect((await pane.find({ type: 'Button', key: 'pivot:exchange:7' }))?.props).toMatchObject({ label: '◷', plain: true })
  await pane.press({ key: 'pivot:exchange:7' })
  expect(started.viewChoice()).toBe('chrono')
  expect(await pane.find({ key: 'x:7' })).not.toBeUndefined()
  await $.command.run({ command: 'ledger', args: 'reload' } as never)
  expect(started.viewChoice()).toBe('chrono')
  expect(started.processCalls.filter(call => call.argv[1] === 'show').length).toBeGreaterThan(1)
  await pane.press({ key: 'view-semantic' })
  await pane.press({ key: 'pivot:exchange:1' })
  expect(started.viewChoice()).toBe('chrono')
  expect(await pane.find({ key: 'thread:1' })).not.toBeUndefined()
  expect(await pane.find({ key: 'x:1' })).not.toBeUndefined()
  await pane.unmount()
})

test('band minimap shows counted top-level colour chips and fits 80 columns', async ($, on) => {
  engineBand(on)
  const snapshot = deepTreeSnapshot()
  snapshot.focus = { nodes: ['receipts'], by: 'you' }
  snapshot.items.find(item => item.id === 'b')!.nodes = ['receipts']
  snapshot.exchanges = snapshot.exchanges.map(exchange => exchange.n === 7 ? { ...exchange, nodes: ['receipts'] } : exchange)
  snapshot.tree!.push(...Array.from({ length: 12 }, (_, index) => ({ id: `branch-${index}`, label: `LongBranch${index}`,
    parent: null, depth: 1, color: { fg: '#ffffff', bg: '#31506a' },
    signals: { waiting: 0, owed: 0, oldestOpen: null, lastActive: null, blocking: 0 } })))
  await start($, on, {}, { snapshot, view: 'semantic' })
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 80 } })
  const nodes = visitTree(await serializedTree(band))
  const topic = nodes.find(node => node.props?.key === 'minimap-segment:topic')
  expect(topic).not.toBeUndefined()
  expect(nodes.find(node => node.props?.key === 'minimap-segment:archive')).not.toBeUndefined()
  expect(nodes.find(node => node.props?.key === 'minimap-segment:pane')).toBeUndefined()
  expect(textContent(topic)).toBe('Topic 4')
  expect(topic?.children?.[0]?.type).toBe('Text')
  const chip = nodes.find(item => item.props?.key === 'minimap-segment:topic')
  expect(chip?.props?.backgroundColor).toBe('#31506a')
  expect(chip?.hover?.scope).toBe('node:topic')
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'state-filter:all' })
  await pane.press({ key: 'semantic-exchanges' })
  const paneTree = visitTree(await serializedTree(pane))
  const descendantMember = paneTree.find(item => item.props?.key === 'semantic-member:exchange:7:receipts')!
  expect(descendantMember).not.toBeUndefined()
  expect(paneTree.some(item => item.type === 'Box' && item.props?.key ===
    'node-branch-member:topic:exchange:semantic-member%3Aexchange%3A7%3Areceipts' && item.hover?.scope === 'node:topic')).toBe(true)
  await pane.unmount()
  const rendered = visitTree(await serializedTree(band))
  const chips = rendered.filter(item => item.type === 'Box' && String(item.props?.key).startsWith('minimap-segment:'))
  const overflow = rendered.find(item => item.type === 'Text' && /^\+[0-9]+$/.test(textContent(item)))
  expect(overflow).toBeUndefined()
  const width = chips.reduce((sum, item) => sum + textContent(item).length, 0) + Math.max(0, chips.length - 1) +
    (overflow ? textContent(overflow).length + (chips.length ? 1 : 0) : 0)
  expect(width).toBeLessThanOrEqual(80)
  await band.unmount()
})

test('band context overlays depth-ordered ancestry on one fixed line and cycles persistently', async ($, on) => {
  engineBand(on)
  const snapshot = deepTreeSnapshot()
  snapshot.tree![0]!.color.text = '#79b2d4'
  snapshot.tree!.find(node => node.id === 'archive')!.label = 'Archive'.repeat(30)
  await start($, on, {}, { snapshot })
  let band = await $.ui.mount(BAND)
  const rows = async () => visitTree(await serializedTree(band)).filter(node => String(node.props?.key).startsWith('band-chain:'))
  expect(await rows()).toHaveLength(5)
  const chain = (await rows()).find(node => node.props?.key === 'band-chain:receipts')!
  expect(chain.props?.display).toBe('none')
  expect(chain.hover).toMatchObject({ scope: 'node:receipts', display: 'flex' })
  const tree = visitTree(await serializedTree(band))
  const chips = tree.find(node => node.props?.key === 'band-chips')!
  expect(chips.children!.every(node => node.props?.key === 'minimap' || String(node.props?.key).startsWith('minimap-level:'))).toBe(true)
  // The ctx control leaves the controls column and leads the chain's own full-width row.
  const chainRow = tree.find(node => node.props?.key === 'band-chain-row')!
  expect(chainRow.props).toMatchObject({ flexDirection: 'row', height: 1, columnGap: 1 })
  expect(chainRow.children![0]!.props?.key).toBe('band-context-toggle')
  const line = chainRow.children![1]!
  const width = BAND.props.bodyColumns - 'ctx:chain'.length - 1
  expect(line.props).toMatchObject({ key: 'band-chain-line', position: 'relative', height: 1, width })
  expect(tree.find(node => node.props?.key === 'band-controls')!.children!.some(child => visitTree(child).some(node => node.props?.key === 'band-context-toggle'))).toBe(false)
  expect(line.children![0]!.props?.dimColor).toBe(true)
  expect(textContent(line.children![0])).toBe('hover a row for its topic path')
  const chainRows = await rows()
  expect(line.children!.slice(1)).toEqual(chainRows)
  expect(chainRows.map(row => row.props?.key)).toEqual([
    'band-chain:topic', 'band-chain:archive', 'band-chain:pane', 'band-chain:engine', 'band-chain:receipts',
  ])
  for (const row of chainRows) {
    expect(row.props).toMatchObject({ position: 'absolute', top: 0, left: 0, width, height: 1, overflow: 'hidden' })
    expect(textContent(row).length).toBe(width)
  }
  expect(textContent(chain)).toBe('Topic › Engine › Receipts'.padEnd(width))
  expect(textContent(chainRows[1])).toBe('Archive'.repeat(30).slice(0, width))
  const segments = visitTree(chain).filter(node => node.type === 'Text' && node.props?.weight === 'bold')
  expect(segments).toHaveLength(3)
  expect(segments[0]?.props?.color).toBe('#79b2d4')
  expect(segments[1]?.props?.color).toBe('#ffffff')
  expect(segments.at(-1)?.props?.inverse).toBe(true)
  expect((await band.find({ key: 'band-context-toggle' }))?.props.label).toBe('ctx:chain')
  await band.press({ key: 'band-context-toggle' })
  expect(await rows()).toHaveLength(0)
  expect((await band.find({ key: 'band-context-toggle' }))?.props.label).toBe('ctx:full')
  expect(await band.find({ key: 'band-chain-line' })).toBeUndefined()
  await band.press({ key: 'band-context-toggle' })
  expect(await rows()).toHaveLength(0)
  await band.unmount()
  band = await $.ui.mount(BAND)
  expect((await band.find({ key: 'band-context-toggle' }))?.props.label).toBe('ctx:off')
  expect(await band.find({ key: 'band-chain-line' })).toBeUndefined()
  const chip = visitTree(await serializedTree(band)).find(node => node.props?.key === 'minimap-segment:topic')!
  expect(chip.hover).toBeUndefined()
  await band.press({ key: 'band-context-toggle' })
  expect(await rows()).toHaveLength(5)
  await band.unmount()
})

test('performance bar is opt-in, persists across mounts and never invalidates on render', async ($, on) => {
  engineBand(on)
  let invalidations = 0
  on('ui.invalidate', async (_, e, next) => { invalidations++; return next(e) })
  await start($, on, {}, { snapshot: deepTreeSnapshot() })
  let band = await $.ui.mount(BAND)
  expect(await band.find({ key: 'perf-bar' })).toBeUndefined()
  await band.press({ key: 'perf-toggle' })
  expect(textContent(await band.find({ key: 'perf-bar' }) as RenderNode)).toContain('perf  ')
  await band.unmount()
  invalidations = 0
  band = await $.ui.mount(BAND)
  expect(await band.find({ key: 'perf-bar' })).toBeDefined()
  expect(invalidations).toBe(0)
  await band.unmount()
  await $.command.run({ command: 'ledger', args: 'perf' } as never)
  band = await $.ui.mount(BAND)
  expect(await band.find({ key: 'perf-bar' })).toBeUndefined()
  await $.command.run({ command: 'ledger', args: 'perf' } as never)
  await band.unmount()
  band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 24 } })
  expect(textContent(await band.find({ key: 'perf-bar' }) as RenderNode).length).toBeLessThanOrEqual(24)
  await band.unmount()
})

test('band height renders aligned tree levels scoped to visible top-level chips', async ($, on) => {
  engineBand(on)
  const snapshot = deepTreeSnapshot()
  snapshot.tree!.push(
    { ...snapshot.tree![1]!, id: 'saved', label: 'Saved', parent: 'archive' },
    { ...snapshot.tree![3]!, id: 'old', label: 'Old', parent: 'saved' },
  )
  await start($, on, {}, { snapshot })
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 120 } })
  const rows = async () => visitTree(await serializedTree(band)).filter(node =>
    node.props?.key === 'minimap' || String(node.props?.key).startsWith('minimap-level:'))
  const chips = (row: RenderNode | undefined) => visitTree(row!).filter(node =>
    String(node.props?.key).startsWith('minimap-segment:')).map(node => node.props?.key)
  expect(await rows()).toHaveLength(1)
  await band.press({ key: 'band-height-more' })
  await band.press({ key: 'band-height-more' })
  let levels = await rows()
  expect(levels).toHaveLength(3)
  expect(chips(levels[0])).toEqual(['minimap-segment:topic', 'minimap-segment:archive'])
  expect(chips(levels[1])).toEqual(['minimap-segment:pane', 'minimap-segment:engine', 'minimap-segment:saved'])
  expect(chips(levels[2])).toEqual(['minimap-segment:receipts', 'minimap-segment:old'])
  expect(textContent(levels[1])).toContain('›Pane 2')
  expect(textContent(levels[1])).toContain('›Engine 1')
  expect(textContent(levels[1])).toContain('›Saved 0')
  expect(textContent(levels[1])).not.toContain('│')
  expect(textContent(levels[2])).not.toContain('│')
  for (const level of levels.slice(1)) {
    expect(visitTree(level).filter(node => node.type === 'Button')).toHaveLength(0)
    for (const chip of visitTree(level).filter(node => String(node.props?.key).startsWith('minimap-segment:'))) {
      const id = String(chip.props?.key).split(':')[1]
      expect(chip.hover?.scope).toBe(`node:${id}`)
      expect(chip.props?.backgroundColor).toBe(snapshot.tree!.find(node => node.id === id)!.color.bg)
    }
  }
  await band.press({ key: 'band-height-more' })
  expect(await rows()).toHaveLength(3)
  await band.press({ key: 'band-scroll-right' })
  levels = await rows()
  // Everything fits: paging cannot move past the last column.
  expect(chips(levels[0])).toEqual(['minimap-segment:topic', 'minimap-segment:archive'])
  expect(chips(levels[1])).toEqual(['minimap-segment:pane', 'minimap-segment:engine', 'minimap-segment:saved'])
  expect(chips(levels[2])).toEqual(['minimap-segment:receipts', 'minimap-segment:old'])
  await band.press({ key: 'band-height-less' })
  await band.press({ key: 'band-height-less' })
  expect(await rows()).toHaveLength(1)
  await band.press({ key: 'band-scroll-right' })
  await band.press({ key: 'band-height-less' })
  expect(chips((await rows())[0])).toEqual(['minimap-segment:topic', 'minimap-segment:archive'])
  await band.press({ key: 'band-height-more' })
  await band.press({ key: 'band-height-more' })
  await band.press({ key: 'band-scroll-right' })
  await band.press({ key: 'band-height-more' })
  expect(chips((await rows())[0])).toEqual(['minimap-segment:topic', 'minimap-segment:archive'])
  await band.press({ key: 'band-scroll-left' })
  await band.unmount()
  // Height 3: 2 controls + gap + two edge zones leave the original 12 chip columns.
  const narrow = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 17 } })
  const narrowRows = visitTree(await serializedTree(narrow)).filter(node =>
    node.props?.key === 'minimap' || String(node.props?.key).startsWith('minimap-level:'))
  expect(chips(narrowRows[0])).toEqual(['minimap-segment:topic'])
  expect(chips(narrowRows[1])).toEqual(['minimap-segment:pane', 'minimap-segment:engine'])
  expect(chips(narrowRows[2])).toEqual(['minimap-segment:receipts'])
  for (const level of narrowRows.slice(0, 2)) {
    expect(visitTree(level).filter(node => node.type === 'Text' && /^\+[0-9]+$/.test(textContent(node)))).toHaveLength(0)
  }
  await narrow.unmount()
})

test('band icicle aligns child spans, clips columns, and scrolls horizontally by wheel', async ($, on) => {
  engineBand(on)
  const verticalOffsets: number[] = []
  let horizontalOffset = 0
  on('ui.scroll', (_, e) => { verticalOffsets.push(e.offset); return {} })
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'bandOffset') horizontalOffset = e.value as number
    return next(e)
  })
  const snapshot = deepTreeSnapshot()
  const base = snapshot.tree![0]!
  snapshot.links = []
  snapshot.suggestedFocus = null
  snapshot.items = snapshot.items.map(item => ({ ...item, nodes: [] }))
  snapshot.exchanges = snapshot.exchanges.map(exchange => ({ ...exchange, nodes: [] }))
  snapshot.tree = [
    { ...base, id: 'A', label: 'A', parent: null, depth: 1 },
    { ...base, id: 'a1', label: '界', parent: 'A', depth: 2 },
    { ...base, id: 'a2', label: '𛀀', parent: 'A', depth: 2 },
    { ...base, id: 'B', label: 'A parent label much longer than eighteen columns', parent: null, depth: 1 },
    { ...base, id: 'b1', label: '𗀀', parent: 'B', depth: 2 },
  ]
  await start($, on, {}, { snapshot })
  let band = await $.ui.mount(BAND)
  await band.press({ key: 'band-height-more' })
  const rowCells = async (key: string) => {
    const row = visitTree(await serializedTree(band)).find(node => node.props?.key === key)!
    let column = 0
    return (row.children ?? []).map(node => {
      const width = typeof node.props?.width === 'number' ? node.props.width : textContent(node).length
      const cell = { key: node.props?.key, column, width, text: textContent(node) }
      column += width
      return cell
    })
  }
  const top = await rowCells('minimap')
  const bottom = await rowCells('minimap-level:2')
  const cell = (cells: typeof top, id: string) => cells.find(node => node.key === `minimap-segment:${id}`)!
  expect(cell(bottom, 'a1').column).toBe(cell(top, 'A').column)
  expect(cell(bottom, 'a1').width).toBe(5) // › + two-column CJK label + space + count.
  expect(cell(bottom, 'a2').width).toBe(5) // Kana Supplement.
  expect(cell(bottom, 'b1').width).toBe(5) // Tangut.
  expect(cell(bottom, 'a2').column).toBe(cell(bottom, 'a1').width + 1)
  expect(cell(top, 'A').width).toBe(cell(bottom, 'a1').width + 1 + cell(bottom, 'a2').width)
  expect(cell(top, 'B').column).toBe(cell(top, 'A').width + 1)
  expect(cell(bottom, 'b1').column).toBe(cell(top, 'B').column)
  expect(cell(top, 'A').text).toBe('A 0'.padEnd(cell(top, 'A').width))
  expect(cell(top, 'B').width).toBe(18)
  expect(cell(top, 'B').text.endsWith('…')).toBe(true)
  expect(cell(bottom, 'b1').width).toBeLessThan(cell(top, 'B').width)
  expect(textContent(await serializedTree(band))).not.toContain('│')
  await band.unmount()
  // Height 2: 5 controls + gap + two edge zones leave 6 chip columns.
  band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 14 } })
  const before = (await rowCells('minimap'))[0]!.text
  await band.press({ key: 'band-scroll-right' })
  expect((await rowCells('minimap'))[0]!.text).not.toBe(before)
  expect(horizontalOffset).toBe(8)
  expect(cell(await rowCells('minimap-level:2'), 'a2').text).toBe('  0') // Eight-column button step.
  await band.press({ key: 'band-scroll-left' })
  const scroll = ($.ui as unknown as { scroll: (e: unknown) => Promise<unknown> }).scroll
  expect(await scroll({ component: 'AbovePrompt', requestId: BAND.requestId, offset: 1, by: 1,
    bodyRows: 2, contentRows: 8, origin: { kind: 'person' }, pointer: { row: 1, column: 6 } })).toEqual({})
  expect(verticalOffsets).toEqual([0])
  expect(horizontalOffset).toBe(4)
  expect((await rowCells('minimap'))[0]!.text).not.toBe(before)
  const wheel = { component: 'AbovePrompt', requestId: BAND.requestId, offset: 1, by: 1,
    bodyRows: 2, contentRows: 8, origin: { kind: 'person' } }
  // Controls, summary, other mods' rows, and pointer-less scrolls stay vertical.
  for (const pointer of [{ row: 1, column: 0 }, { row: 0, column: 6 }, { row: 3, column: 6 }, undefined]) {
    await scroll({ ...wheel, pointer })
    expect(horizontalOffset).toBe(4)
  }
  expect(verticalOffsets).toEqual([0, 1, 1, 1, 1])
  await scroll({ ...wheel, by: -100, pointer: { row: 1, column: 6 } })
  expect(horizontalOffset).toBe(0)
  await scroll({ ...wheel, by: 100, pointer: { row: 1, column: 6 } })
  expect(horizontalOffset).toBe(24) // 11 + gap + 18 columns, minus the 6-column window (two edge zones).
  await band.unmount()
  band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 14, scroll: { offset: 1, bodyRows: 2 } } })
  await scroll({ ...wheel, by: -1, pointer: { row: 0, column: 6 } })
  expect(verticalOffsets.at(-1)).toBe(1)
  expect(horizontalOffset).toBe(20)
  await band.unmount()
  band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 10 } })
  await scroll({ ...wheel, by: -100, pointer: { row: 1, column: 6 } })
  expect(cell(await rowCells('minimap-level:2'), 'a1').text).toBe('› ') // Right edge cuts the wide glyph.
  await band.unmount()
})

const wideBandSnapshot = () => {
  const snapshot = ontologySnapshot()
  const base = snapshot.tree![0]!
  snapshot.tree = Array.from({ length: 12 }, (_, i) => ({ ...base, id: `node${i}`, label: `Branch ${i}`, parent: null, depth: 1 }))
  snapshot.links = []
  snapshot.suggestedFocus = null
  snapshot.items = snapshot.items.map(item => ({ ...item, nodes: ['node8'] }))
  snapshot.exchanges = snapshot.exchanges.map(exchange => ({ ...exchange, nodes: ['node8'] }))
  return snapshot
}

test('a band wide enough to need no scroll draws without writing its stored offset', async ($, on) => {
  engineBand(on)
  const writes: number[] = []
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'bandOffset') writes.push(e.value as number)
    return next(e)
  })
  await start($, on, {}, { snapshot: wideBandSnapshot() })
  const narrow = await $.ui.mount(BAND)
  await narrow.press({ key: 'band-scroll-right' })
  expect(writes).toEqual([8])
  await narrow.unmount()
  // Wide enough that every chip fits: the offset clamps to 0 for drawing only.
  const wide = await $.ui.mount({ ...BAND, requestId: 'above-prompt-wide', props: { ...BAND.props, bodyColumns: 2000 } })
  const text = visitTree(await serializedTree(wide)).map(node => node.type === 'Text' ? textContent(node) : '').join('\n')
  expect(text).not.toContain('render error')
  expect(await wide.find({ key: 'band-chips' })).toBeTruthy()
  expect(writes).toEqual([8])
  await wide.unmount()
})

test('band edges tick by three, stop on leave/end/reset, and buttons step eight', async ($, on) => {
  engineBand(on)
  const clock = mock.clock(on)
  let offset = 0
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'bandOffset') offset = e.value as number
    return next(e)
  })
  await start($, on, {}, { snapshot: wideBandSnapshot() })
  const band = await $.ui.mount(BAND)
  const edge = (side: string, type: 'enter' | 'leave') => band.pointer({ type, x: 0, y: 0, fine: { x: 0.25, y: 0.5 }, in: `band-edge-${side}` })
  expect((await band.find({ key: 'band-edge-left' }))?.props.props).toEqual({ side: 'left', active: false })
  expect((await band.find({ key: 'band-edge-right' }))?.props.props).toEqual({ side: 'right', active: true })
  await band.press({ key: 'band-scroll-right' })
  expect(offset).toBe(8)
  await band.press({ key: 'band-scroll-left' })
  expect(offset).toBe(0)
  await edge('right', 'enter')
  await clock.advance(180)
  expect(offset).toBe(9)
  await edge('right', 'leave')
  await clock.advance(180)
  expect(offset).toBe(9)
  await edge('right', 'enter')
  await clock.advance(6000)
  const max = offset
  expect(max).toBeGreaterThan(9)
  expect((await band.find({ key: 'band-edge-right' }))?.props.props).toEqual({ side: 'right', active: false })
  await clock.advance(180)
  expect(offset).toBe(max)
  await band.press({ key: 'band-scroll-left' })
  await clock.advance(180)
  expect(offset).toBe(max - 8)
  await edge('left', 'enter')
  await $.command.run({ command: 'ledger', args: 'reload' } as never)
  const reset = offset
  await clock.advance(180)
  expect(offset).toBe(reset)
  await band.unmount()
})

test('item and exchange presses reveal their off-screen band chip', async ($, on) => {
  engineBand(on)
  let offset = 0
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'bandOffset') offset = e.value as number
    return next(e)
  })
  await start($, on, {}, { snapshot: wideBandSnapshot() })
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 50 } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:b' })
  expect(offset).toBeGreaterThan(0)
  let chip = await band.find({ key: 'minimap-segment:node8' })
  expect(chip?.props.width).toBe(10)
  // 8 preceding ten-column chips + gaps; 39 visible columns + six columns of trailing context.
  expect(offset).toBe(88 + 10 - 39 + 6)
  while (offset > 0) await band.press({ key: 'band-scroll-left' })
  await pane.press({ key: 'x:7' })
  expect(offset).toBe(65)
  chip = await band.find({ key: 'minimap-segment:node8' })
  expect(chip?.props.width).toBe(10)
  await pane.unmount()
  await band.unmount()
})

for (const press of ['ask:b', 'turn:7:1:reply', 'item-event:b:7', 'x:7', 'open-section-collapse']) {
  test(`topic row press ${press} reveals without section controls revealing`, async ($, on) => {
    engineBand(on)
    let offset = 0
    on('state.set', async (_, e, next) => {
      if (e.plugin === 'ledger' && e.key === 'bandOffset') offset = e.value as number
      return next(e)
    })
    await start($, on, {}, { snapshot: wideBandSnapshot() })
    // Keep the original 39-column window so node8 starts off-screen.
    const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 50 } })
    const pane = await $.ui.mount(PANE)
    await pane.press({ key: press.startsWith('turn:') || press === 'x:7' ? 'x:7' : 'ask:b' })
    while (offset > 0) await band.press({ key: 'band-scroll-left' })
    expect(await pane.find({ key: press })).not.toBeUndefined()
    await pane.press({ key: press })
    expect(offset).toBe(press === 'open-section-collapse' ? 0 : 65)
    await pane.unmount()
    await band.unmount()
  })
}

test('hovering a clipped chip reveals it with six columns of context then stops', async ($, on) => {
  engineBand(on)
  const clock = mock.clock(on)
  let offset = 0
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'bandOffset') offset = e.value as number
    return next(e)
  })
  await start($, on, {}, { snapshot: wideBandSnapshot() })
  // Keep 39 chip columns: node3 is clipped to its first six columns.
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 50 } })
  const fragment = await band.find({ key: 'band-edge-right:node3' })
  expect(fragment?.props.props).toEqual({ side: 'right', active: true, text: 'Branch', fg: '#ffffff', bg: '#31506a', width: 6 })
  expect(textContent(await band.drawn({ in: 'band-edge-right:node3' }) as RenderNode)).toBe('Branch')
  await band.pointer({ type: 'enter', x: 1, y: 0, in: 'band-edge-right:node3' })
  await clock.advance(600)
  expect(offset).toBe(10) // Chip ends at 43; 39 visible columns, plus 6 context.
  expect((await band.find({ key: 'minimap-segment:node3' }))?.props.width).toBe(10)
  await clock.advance(600)
  expect(offset).toBe(10)
  await band.unmount()
})

test('reveal prioritizes a whole chip over context and uses the nearest visible ancestor', async ($, on) => {
  engineBand(on)
  let offset = 0
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'bandOffset') offset = e.value as number
    return next(e)
  })
  const snapshot = wideBandSnapshot()
  snapshot.tree!.push({ ...snapshot.tree![0]!, id: 'child', parent: 'node8', depth: 2 })
  snapshot.items = snapshot.items.map(item => ({ ...item, nodes: ['child'] }))
  await start($, on, {}, { snapshot })
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 23 } }) // 12 chip columns after 8 controls, a gap, and two edge zones.
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:b' })
  expect(offset).toBe(88)
  expect((await band.find({ key: 'minimap-segment:node8' }))?.props.width).toBe(10)
  expect(await band.find({ key: 'band-edge-left:node8' })).toBeUndefined()
  expect(await band.find({ key: 'band-edge-right:node8' })).toBeUndefined()
  await pane.unmount()
  await band.unmount()
})

test('active edge hover uses the current maximum after a band resize', async ($, on) => {
  engineBand(on)
  const clock = mock.clock(on)
  let offset = 0
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'bandOffset') offset = e.value as number
    return next(e)
  })
  await start($, on, {}, { snapshot: wideBandSnapshot() })
  const band = await $.ui.mount(BAND)
  await band.post(JSON.stringify({ source: 'band-edge', side: 'right', type: 'enter' }), { in: 'band-edge-right' })
  await clock.advance(60)
  await band.redraw({ ...BAND.props, bodyColumns: 23 })
  await clock.advance(6000)
  expect(offset).toBe(121) // 133 total columns - 12 visible columns.
  await band.unmount()
})

test('band pointer diagnostics include precise positions and stop after twenty messages', async ($, on) => {
  engineBand(on)
  const started = await start($, on, {}, { snapshot: wideBandSnapshot() })
  const band = await $.ui.mount(BAND)
  for (let i = 0; i < 25; i++) await band.post(JSON.stringify({ source: 'band-edge', side: 'right', type: 'move', x: i, y: 0, fx: i + 0.25, fy: 0.5 }), { in: 'band-edge-right' })
  const pane = await $.ui.mount(PANE) // Flush modLog to the mocked filesystem.
  const log = Object.entries(started.files).find(([path]) => path.endsWith('/mod.log'))?.[1] ?? ''
  expect(log.split('\n').filter(line => line.includes('band pointer'))).toHaveLength(20)
  expect(log).toContain('band pointer move right 0,0 fine=0.25,0.5')
  expect(log).not.toContain('band pointer move right 20,0')
  await pane.unmount()
  await band.unmount()
})

test('band controls use a fixed left column and one-line chip rows', async ($, on) => {
  engineBand(on)
  await start($, on, {}, { snapshot: deepTreeSnapshot() })
  const band = await $.ui.mount(BAND)
  const nodes = async () => visitTree(await serializedTree(band))
  const controlLines = async () => (await nodes()).filter(node => String(node.props?.key).startsWith('band-controls-line:'))
  const controlText = (node: RenderNode): string => node.type === 'Button' ? String(node.props?.label)
    : (node.children ?? []).map(child => typeof child === 'string' ? child : controlText(child)).join('')
  const controlsWidth = async () => (await nodes()).find(node => node.props?.key === 'band-controls')?.props?.width
  // ctx:chain rides on the chain row, so the column holds only the arrows.
  expect((await controlLines()).map(controlText)).toEqual(['◀▶ ▲▼ −+'])
  expect((await nodes()).find(node => node.props?.key === 'band-chips')?.props?.flexDirection).toBe('column')
  expect(await controlsWidth()).toBe(8)
  await band.press({ key: 'band-height-more' })
  expect((await controlLines()).map(controlText)).toEqual(['◀▶ ▲▼', '−+'])
  expect(await controlsWidth()).toBe(5)
  await band.press({ key: 'band-height-more' })
  expect((await controlLines()).map(controlText)).toEqual(['◀▶', '▲▼', '−+'])
  expect(await controlsWidth()).toBe(2)
  const rows = (await nodes()).filter(node => node.props?.key === 'minimap' || String(node.props?.key).startsWith('minimap-level:'))
  expect(rows).toHaveLength(3)
  for (const row of rows) {
    expect(row.props).toMatchObject({ height: 1, alignItems: 'flex-start', flexDirection: 'row' })
    expect(visitTree(row).filter(node => node.type === 'Button')).toHaveLength(0)
  }
  // Without a chain row the ctx control returns to the column.
  await band.press({ key: 'band-context-toggle' })
  expect((await controlLines()).map(controlText)).toEqual(['◀▶', '▲▼', '−+ ctx:full'])
  expect(await controlsWidth()).toBe(11)
  await band.press({ key: 'band-height-less' })
  await band.press({ key: 'band-height-less' })
  expect((await controlLines()).map(controlText)).toEqual(['◀▶ ▲▼ −+ ctx:full'])
  expect(await controlsWidth()).toBe(17)
  await band.unmount()
})

test('band level scrolls its top row and descendants and persists with height', async ($, on) => {
  engineBand(on)
  await start($, on, {}, { snapshot: deepTreeSnapshot() })
  let band = await $.ui.mount(BAND)
  const chips = async () => visitTree(await serializedTree(band)).filter(node => String(node.props?.key).startsWith('minimap-segment:')).map(node => node.props?.key)
  await band.press({ key: 'band-level-up' })
  await band.press({ key: 'band-level-down' })
  expect(await chips()).toEqual(['minimap-segment:pane', 'minimap-segment:engine'])
  await band.press({ key: 'band-height-more' })
  expect(await chips()).toEqual(['minimap-segment:pane', 'minimap-segment:engine', 'minimap-segment:receipts'])
  await band.press({ key: 'band-scroll-right' })
  expect(await chips()).toEqual(['minimap-segment:pane', 'minimap-segment:engine', 'minimap-segment:receipts'])
  await band.unmount()
  band = await $.ui.mount(BAND)
  expect(await chips()).toEqual(['minimap-segment:pane', 'minimap-segment:engine', 'minimap-segment:receipts'])
  await band.press({ key: 'band-scroll-left' })
  expect(await chips()).toEqual(['minimap-segment:pane', 'minimap-segment:engine', 'minimap-segment:receipts'])
  // Height is the person's: ▼ stops once the bottom row reaches the deepest level, and growing
  // past the bottom shifts the window up rather than dropping rows.
  await band.press({ key: 'band-level-down' })
  await band.press({ key: 'band-level-down' })
  expect(await chips()).toEqual(['minimap-segment:pane', 'minimap-segment:engine', 'minimap-segment:receipts'])
  await band.press({ key: 'band-height-more' })
  expect(await chips()).toEqual(['minimap-segment:topic', 'minimap-segment:archive', 'minimap-segment:pane',
    'minimap-segment:engine', 'minimap-segment:receipts'])
  await band.unmount()
})

test('band parent label uses its whole span before truncating', async ($, on) => {
  // The 18-column cap bounds what a label claims, not what a wider span may show.
  engineBand(on)
  const snapshot = deepTreeSnapshot()
  const tree = snapshot.tree!
  const topic = tree.find(node => node.id === 'topic')!
  topic.label = 'Agent history integration'
  for (const id of ['pane', 'engine']) tree.find(node => node.id === id)!.label = `${id} child label long`
  await start($, on, {}, { snapshot })
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 160 } })
  await band.press({ key: 'band-height-more' })
  const text = (node: RenderNode): string => typeof node === 'string' ? node
    : (node.children ?? []).map(child => typeof child === 'string' ? child : text(child)).join('') || String(node.text ?? '')
  const parent = visitTree(await serializedTree(band)).find(node => node.props?.key === 'minimap-segment:topic')!
  expect(text(parent)).toContain('Agent history integration')
  await band.unmount()
})

test('band level down keeps the chosen height', async ($, on) => {
  engineBand(on)
  await start($, on, {}, { snapshot: deepTreeSnapshot() })
  const band = await $.ui.mount(BAND)
  const rows = async () => visitTree(await serializedTree(band))
    .filter(node => node.props?.key === 'minimap' || String(node.props?.key).startsWith('minimap-level:')).length
  await band.press({ key: 'band-height-more' })
  expect(await rows()).toBe(2)
  await band.press({ key: 'band-level-down' })
  expect(await rows()).toBe(2)
  await band.press({ key: 'band-level-down' })
  expect(await rows()).toBe(2)
  await band.press({ key: 'band-level-up' })
  expect(await rows()).toBe(2)
  await band.unmount()
})

test('band height and column scroll controls clamp and persist', async ($, on) => {
  engineBand(on)
  await start($, on, {}, { snapshot: deepTreeSnapshot() })
  let band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 120 } })
  const chips = async () => visitTree(await serializedTree(band)).filter(node => String(node.props?.key).startsWith('minimap-segment:')).map(node => node.props?.key)
  expect(await chips()).toEqual(['minimap-segment:topic', 'minimap-segment:archive'])
  await band.press({ key: 'band-height-more' })
  expect(await chips()).toEqual(['minimap-segment:topic', 'minimap-segment:archive', 'minimap-segment:pane', 'minimap-segment:engine'])
  await band.press({ key: 'band-height-more' })
  expect(await chips()).toContain('minimap-segment:receipts')
  await band.press({ key: 'band-height-more' })
  await band.press({ key: 'band-scroll-right' })
  expect((await chips())[0]).toBe('minimap-segment:topic')
  await band.unmount()
  band = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 120 } })
  expect((await chips())[0]).toBe('minimap-segment:topic')
  expect(await chips()).toContain('minimap-segment:receipts')
  await band.press({ key: 'band-scroll-left' })
  await band.press({ key: 'band-scroll-left' })
  expect((await chips())[0]).toBe('minimap-segment:topic')
  for (let i = 0; i < 4; i++) await band.press({ key: 'band-height-less' })
  expect(await chips()).toEqual(['minimap-segment:topic', 'minimap-segment:archive'])
  await band.unmount()
})

test('chrono topics draw each label in its tinted text colour, bold', async ($, on) => {
  // fg is the white text for a chip background; the semantic tab colours labels with color.text.
  const snapshot = deepTreeSnapshot()
  snapshot.tree!.find(node => node.id === 'topic')!.color = { fg: '#ffffff', bg: '#31506a', text: '#9fc4e6' } as never
  await start($, on, {}, { snapshot, view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'chrono-minimap-toggle' })
  const label = visitTree(await serializedTree(pane)).find(node => node.type === 'Text' && node.hover?.scope === 'node:topic')
  expect(label?.props?.color).toBe('#9fc4e6')
  expect(label?.props?.weight).toBe('bold')
  await pane.unmount()
})

test('chrono section toggles default closed topics and open threads and persist on remount', async ($, on) => {
  await start($, on, {}, { snapshot: deepTreeSnapshot(), view: 'chrono' })
  let pane = await $.ui.mount(PANE)
  expect((await pane.find({ key: 'chrono-minimap-toggle' }))?.props.label).toBe('▶ Topics (5)')
  expect(await pane.find({ key: 'chrono-minimap-branch:topic' })).toBeUndefined()
  expect(await pane.find({ key: 'thread:1' })).not.toBeUndefined()
  await pane.press({ key: 'chrono-minimap-toggle' })
  await pane.press({ key: 'threads-section-toggle' })
  expect(await pane.find({ key: 'thread:1' })).toBeUndefined()
  await pane.unmount()
  pane = await $.ui.mount(PANE)
  expect((await pane.find({ key: 'chrono-minimap-toggle' }))?.props.label).toBe('▼ Topics (5)')
  expect(await pane.find({ key: 'chrono-minimap-branch:topic' })).not.toBeUndefined()
  expect(await pane.find({ key: 'thread:1' })).toBeUndefined()
  await pane.press({ key: 'threads-section-toggle' })
  expect(await pane.find({ key: 'thread:1' })).not.toBeUndefined()
  await pane.unmount()
})

test('open items section hides behind its toggle, persists, and reopens for an item link', async ($, on) => {
  on('clock.sleep', () => ({ value: undefined }))
  await start($, on, {}, { snapshot: itemSnapshot() })
  let pane = await $.ui.mount(PANE)
  expect((await pane.find({ key: 'open-section-toggle' }))?.props.label).toBe('▼')
  expect(await pane.find({ key: 'ask:open' })).not.toBeUndefined()
  await pane.press({ key: 'open-section-toggle' })
  // Hidden: no rows and no section controls to press unseen, but the header (and its count) stays.
  expect((await pane.find({ key: 'open-section-toggle' }))?.props.label).toBe('▶')
  expect(await pane.find({ key: 'ask:open' })).toBeUndefined()
  expect(await pane.find({ key: 'open-sort-toggle' })).toBeUndefined()
  expect(await pane.find({ key: 'open-items-header' })).not.toBeUndefined()
  await pane.unmount()
  pane = await $.ui.mount(PANE)
  expect(await pane.find({ key: 'ask:open' })).toBeUndefined()
  // An item link to an open item shows the section again, so its row can be scrolled to.
  const reply = await $.ui.mount({ plugin: 'ledger', component: 'AssistantMessage', requestId: 'reply', surface: 'terminal',
    props: { text: 'see `open`', isFirstOfReply: true } })
  const markdown = await reply.find({ type: 'Markdown' })
  await $.ui.press({ plugin: 'ledger', key: markdown!.key!, surface: 'terminal', link: { href: 'https://ledger.invalid/item/open' } })
  expect(await pane.find({ key: 'ask:open' })).not.toBeUndefined()
  expect((await pane.find({ key: 'open-section-toggle' }))?.props.label).toBe('▼')
  await reply.unmount()
  await pane.unmount()
})

test('chrono minimap renders one untruncated line per top-level branch with descendant shades', async ($, on) => {
  const snapshot = deepTreeSnapshot()
  snapshot.tree = [...snapshot.tree!.filter(node => node.id !== 'archive'), ...Array.from({ length: 22 }, (_, index) => ({
    id: `branch-${index}`, label: `Branch ${index}`, parent: null, depth: 1,
    color: { fg: '#ffffff', bg: '#31506a' },
    signals: { waiting: 0, owed: 0, oldestOpen: null, lastActive: null, blocking: 0 },
  }))]
  await start($, on, {}, { snapshot, view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'chrono-minimap-toggle' })
  const tree = visitTree(await serializedTree(pane))
  const branch = tree.find(node => node.props?.key === 'chrono-minimap-branch:topic')
  expect(branch).not.toBeUndefined()
  expect(textContent(branch)).toContain('Topic')
  expect(textContent(branch)).toContain('Pane')
  expect(textContent(branch)).toContain('Engine (Receipts)')
  const branches = tree.filter(node => String(node.props?.key).startsWith('chrono-minimap-branch:'))
  expect(branches).toHaveLength(23)
  for (const id of ['topic', 'pane', 'receipts']) {
    const node = visitTree(branch!).find(node => node.type === 'Text' && node.hover?.scope === `node:${id}`)!
    expect(node.props?.weight).toBe('bold')
    expect(node.props?.color).toBe(snapshot.tree!.find(node => node.id === id)!.color.fg)
    expect(node.hover).toMatchObject({ scope: `node:${id}`, inverse: true })
    expect(node.hover?.backgroundColor).toBeUndefined()
  }
  expect(tree.some(node => node.type === 'Text' && /^\+[0-9]+$/.test(textContent(node)))).toBe(false)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`node colours stripe exchange/item/turn-item rows and pointed rows use semantic cue on ${surface}`, async ($, on) => {
    const snapshot = ontologySnapshot()
    const b = snapshot.items.find(item => item.id === 'b')!
    b.on = 'done'; b.history.push({ n: 7, k: 1, on: 'done' })
    await start($, on, {}, { snapshot, view: 'chrono' })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    const nodes = visitTree(await serializedTree(pane))
    const exchangeStripe = surface === 'terminal'
      ? visitTree(nodes.find(node => node.props?.key === 'x:6')!).find(node => node.hover?.scope === 'node:engine')
      : nodes.find(node => node.props?.key === 'node-member:engine:exchange:6')
    const itemStripe = nodes.find(node => node.props?.key === 'node-member:topic:item:a')
    expect(exchangeStripe?.hover?.scope).toBe('node:engine')
    expect(exchangeStripe?.hover?.backgroundColor).toBe('#43627a')
    expect(itemStripe?.hover?.scope).toBe('node:topic')
    expect(itemStripe?.hover?.backgroundColor).toBe('#31506a')
    await pane.press({ key: 'thread:1' })
    await pane.press({ key: 'x:1' })
    const turnItemStripe = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'node-member:topic:turn-item:a')
    expect(turnItemStripe?.hover?.scope).toBe('node:topic')
    const buttons = await hoverButtons(pane)
    const pointed = buttons.find(button => button.key === 'x:6')
    expect(pointed?.hover?.backgroundColor).toBe('#43627a')
    expect(pointed?.hover?.underline).toBeUndefined()
    const plain = buttons.find(button => button.key === 'x:1')
    expect(plain?.hover?.underline).toBe(true)
    await pane.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`item history shows quoted old-to-new text edits and changed-turn counts on ${surface}`, async ($, on) => {
    const snapshot = ontologySnapshot()
    snapshot.items = [{ id: 'edited', on: 'agent', text: 'WIP + Watch WIP', n: 1, changedN: 7, nodes: ['topic'], history: [
      { n: 1, k: 1, on: 'agent', text: 'After perf session ends' },
      { n: 7, k: 1, text: 'After perf session ends + Watch WIP' },
    ] }]
    await start($, on, {}, { snapshot, view: 'chrono' })
    const pane = await $.ui.mount({ ...PANE, surface })
    expect(await itemRowText(pane, 'ask:edited', true)).toContain('edited #1 ×2')
    await pane.press({ key: 'ask:edited' })
    const edit = await itemRowText(pane, 'item-event:edited:7')
    expect(edit).toContain('"After perf session ends" → "After')
    if (surface === 'desktop') expect(edit).toContain('"After perf session ends + Watch WIP"')
    await pane.unmount()
  })
}

test('guessed anchors mark un-authored reply blocks with a dotted rail in item previews and turn panels', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, nodes: ['pane'],
    history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it' }] }]
  const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [],
    reply: 'first block\nsecond block\nthird block', anchors: [],
    guesses: [{ id: 'b', line: 1, start: 1, end: 1, score: 0.72 }],
    replyBlocks: [
      { id: 'a', text: 'first block', toolsBefore: 0 },
      { id: 'b', text: 'second block', toolsBefore: 2 },
      { id: 'c', text: 'third block', toolsBefore: 0 },
    ] }
  await start($, on, {}, { snapshot, binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
  const pane = await $.ui.mount(PANE)
  const dividerLabels = async () => (await pane.findAll({ type: 'Box' })).map(node => textContent(node as RenderNode))
    .filter(text => text.startsWith('── 2 tool calls '))
  await pane.press({ key: 'ask:b' })
  let labels = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  expect(labels).toContain('≈ guessed for b: not marked by the authoring model')
  expect((await dividerLabels()).some(text => text.endsWith('──'))).toBe(true)
  expect(labels).toContain('┊')
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  labels = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  expect(labels).toContain('≈ guessed for b: not marked by the authoring model')
  expect((await dividerLabels()).some(text => text.endsWith('──'))).toBe(true)
  expect(labels).toContain('┊')
  await pane.unmount()
})

for (const view of ['threads', 'inspector'] as const) for (const variant of ['ordered', 'shuffled', 'unmatched', 'undated', 'tied'] as const) {
  test(`${view} interleaves ${variant} mid-turn inputs outside reply boxes`, async ($, on) => {
    const snapshot = ontologySnapshot()
    const at = (minute: number) => `2025-01-01T12:0${minute}:00Z`
    Object.assign(snapshot.exchanges.at(-1)!.turns![0]!, { startTs: '2025-01-01T11:59:00Z', finalTs: at(4),
      inputs: [{ uuid: 'mid', kind: 'you', text: 'MID INPUT' }] })
    on('clock.now', () => ({ value: Date.parse('2025-01-01T13:00:00Z') }))
    snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, nodes: ['pane'],
      history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it' }] }]
    const payload = { n: 7, k: 1, prompt: 'Prompt\n---\nMID INPUT\n',
      inputs: [{ uuid: 'mid', kind: 'you', text: 'MID INPUT', at: at(2) }],
      reply: 'FIRST BLOCK\nSECOND BLOCK\nTHIRD BLOCK', anchors: [],
      replyBlocks: [
        { id: 'a', text: 'FIRST BLOCK', toolsBefore: 0, at: at(0) },
        { id: 'b', text: 'SECOND BLOCK', toolsBefore: 0, at: at(1) },
        { id: 'c', text: 'THIRD BLOCK', toolsBefore: 2, at: at(3) },
      ] }
    if (variant === 'shuffled') payload.replyBlocks = [payload.replyBlocks[1]!, payload.replyBlocks[0]!, payload.replyBlocks[2]!]
    if (variant === 'unmatched') payload.reply = 'legacy stale reply'
    if (variant === 'undated') {
      for (const block of payload.replyBlocks) delete (block as { at?: string }).at
      delete (payload.inputs[0] as { at?: string }).at
    }
    if (variant === 'tied') payload.inputs[0]!.at = at(1)
    await start($, on, {}, { snapshot, binary: command => command === 'show'
      ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
    const pane = await $.ui.mount(PANE)
    if (view === 'threads') {
      await pane.press({ key: 'x:7' })
      await pane.press({ key: 'turn:7:1:reply' })
    } else await pane.press({ key: 'ask:b' })
    const serialized = await serializedTree(pane)
    const tree = visitTree(serialized)
    const root = tree.find(node => node.props?.key ===
      (view === 'threads' ? 'turn-stream:7:1:reply' : 'item-event:b:7:preview'))!
    // Opening the reply leaves the steering row where it was; the stream also carries it in full.
    if (view === 'threads') {
      expect(tree.some(node => node.props?.key === 'turn-row:7:1:input:0')).toBe(true)
      expect(visitTree(root).some(node => node.props?.key === 'turn-row:7:1:input:0')).toBe(false)
    }
    const contentText = (node: RenderNode): string => node.type === 'Markdown' ? String(node.props?.text ?? '')
      : node.children?.length ? node.children.map(child => typeof child === 'string' ? child : contentText(child)).join('') : textContent(node)
    const text = contentText(root)
    const boxes = visitTree(root).filter(node => node.type === 'Box' && node.props?.borderColor === '#67e8f9')
    expect(boxes.length).toBe(variant === 'undated' ? 1 : 2)
    expect(contentText(boxes.at(-1)!)).toContain('THIRD BLOCK')
    if (variant === 'ordered' || variant === 'shuffled' || variant === 'unmatched') expect(contentText(boxes[0]!)).toContain('SECOND BLOCK')
    for (const box of boxes) {
      expect(contentText(box)).not.toContain('MID INPUT')
      expect(textContent(box)).not.toContain('you (mid-turn)')
    }
    if (variant === 'undated' && view === 'inspector') expect(textContent(boxes[0]!)).toContain('reply · 56m ago')
    if (variant === 'ordered') {
      expect(textContent(root)).toContain('── 2 tool calls · 57m ago ')
      if (view === 'inspector') {
        expect(textContent(boxes[0]!)).toContain('reply · 1h0m ago')
        const prompt = visitTree(root).find(node => node.props?.key === 'item-event:b:7:prompt')!
        expect(textContent(prompt)).toContain('#7·1 you · 1h1m agoPrompt')
        expect(textContent(boxes[0]!)).not.toContain('#7·1 you')
        expect(text.indexOf('#7·1 you · 1h1m ago')).toBeLessThan(text.indexOf('FIRST BLOCK'))
      }
    }
    expect(text.indexOf('FIRST BLOCK')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('SECOND BLOCK')).toBeGreaterThan(text.indexOf('FIRST BLOCK'))
    if (variant === 'undated') expect(text.indexOf('MID INPUT')).toBeLessThan(text.indexOf('FIRST BLOCK'))
    else if (variant === 'tied') {
      expect(text.indexOf('MID INPUT')).toBeGreaterThan(text.indexOf('FIRST BLOCK'))
      expect(text.indexOf('MID INPUT')).toBeLessThan(text.indexOf('SECOND BLOCK'))
    } else expect(text.indexOf('MID INPUT')).toBeGreaterThan(text.indexOf('SECOND BLOCK'))
    expect(text.indexOf('── 2 tool calls')).toBeGreaterThan(text.indexOf('MID INPUT'))
    expect(text.indexOf('THIRD BLOCK')).toBeGreaterThan(text.indexOf('── 2 tool calls'))
    if (view === 'threads') {
      await pane.press({ key: 'turn:7:1:input:0' })
      expect(await pane.find({ key: 'turn:7:1:input:0' })).toBeDefined()
      await pane.press({ key: 'turn:7:1:input:0' })
      expect(await pane.find({ key: 'turn:7:1:input:0' })).toBeDefined()
    }
    await pane.unmount()
  })
}

test('a guessed block names every item it is guessed for', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = ['a', 'b'].map(id => ({ id, on: 'agent' as const, text: `Item ${id}`, n: 7, changedN: 7, nodes: ['pane'],
    history: [{ n: 7, k: 1, on: 'agent' as const, text: `Item ${id}` }] }))
  const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], reply: 'first block\nshared block\nthird block', anchors: [],
    guesses: [{ id: 'a', line: 1, start: 1, end: 1, score: 0.72 }, { id: 'b', line: 1, start: 1, end: 1, score: 0.7 }] }
  await start($, on, {}, { snapshot, binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  const labels = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  expect(labels).toContain('≈ guessed for a, b: not marked by the authoring model')
  const root = await serializedTree(pane)
  const rail = visitTree(root).find(node => String(node.props?.key).startsWith('anchor-rail:') && textContent(node).includes('≈ guessed for a, b:'))!
  expect(enclosingItemHovers(root, rail)).toEqual(['a', 'b'].map(id => ({ scope: `item:${id}`, backgroundColor: '#43627a' })))
  for (const id of ['a', 'b']) {
    const run = visitTree(rail).find(node => node.type === 'Text' && textContent(node) === id)
    expect(run?.hover).toEqual({ scope: `item:${id}`, backgroundColor: '#43627a' })
  }
  await pane.unmount()
})

test('pressing an item in an anchored paragraph caption focuses that item', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = ['first-anchor', 'second-anchor'].map(id => ({
    id, on: 'agent', text: id, n: 7, changedN: 7, nodes: [],
    history: [{ n: 7, k: 1, on: 'agent', text: id, line: 0, lineId: id }],
  }))
  const payload = { n: 7, k: 1, prompt: 'Question', inputs: [], reply: 'Shared paragraph.', anchors: [] }
  const inspected: unknown[] = []
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'inspected') inspected.push(e.value)
    return next(e)
  })
  await start($, on, {}, { snapshot, binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  const presses = visitTree(await serializedTree(pane)).filter(node => String(node.props?.key).startsWith('anchor-item:'))
  expect(presses.map(node => String(node.props?.key).split(':').at(-1))).toEqual(['first-anchor', 'second-anchor'])
  await pane.press({ key: String(presses[1]!.props!.key) })
  expect(inspected.at(-1)).toEqual(['second-anchor'])
  await pane.unmount()
})

for (const count of [1, 2, 6]) {
  test(`reply paragraph shares its ${count} anchor item scopes, capped at four enclosing boxes`, async ($, on) => {
    const snapshot = ontologySnapshot()
    const ids = Array.from({ length: count }, (_, index) => `anchor-${index}`)
    snapshot.items = [...ids, 'other-item'].map((id, index) => ({
      id, on: 'agent', text: id, n: 7, changedN: 7,
      nodes: index === count ? [] : index % 2 === 0 ? ['pane', 'topic'] : ['topic', 'pane'],
      history: [{ n: 7, k: 1, on: 'agent', text: id, line: index === count ? 2 : 0, lineId: id }],
    }))
    const payload = { n: 7, k: 1, prompt: 'Question', inputs: [], reply: 'Shared paragraph.\n\nSeparate paragraph.', anchors: [] }
    await start($, on, {}, { snapshot, binary: command => command === 'show'
      ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
    const pane = await $.ui.mount(PANE)
    await openReply(pane, 7)
    const root = await serializedTree(pane)
    const nodes = visitTree(root)
    const group = (text: string) => nodes.find(node => String(node.props?.key).startsWith('anchor-rail:') &&
      node.children?.some(child => String(child.props?.key).startsWith('anchor-caption:')) &&
      visitTree(node).some(child => child.type === 'Markdown' && child.props?.text === text))!
    const expectGroup = (rail: RenderNode, members: string[], backgrounds: string[]) => {
      expect(rail).toBeDefined()
      expect(enclosingItemHovers(root, rail)).toEqual(members.slice(0, 4).map((id, index) => ({
        scope: `item:${id}`, backgroundColor: backgrounds[index],
      })))
      const caption = rail.children!.find(node => String(node.props?.key).startsWith('anchor-caption:'))!
      for (const [index, id] of members.entries()) {
        const cue: TextHoverProps = { scope: `item:${id}`, ...(id === 'other-item' ? { underline: true } : { backgroundColor: backgrounds[index] }) }
        const run = visitTree(caption).find(node => node.type === 'Text' && textContent(node).includes(`${id} → agent`) &&
          textContent(node).match(/→ agent/g)?.length === 1)
        expect(run?.hover).toEqual(cue)
        const itemRow = nodes.find(node => node.props?.key === `turn-item:7:1:${id}:row`)!
        expect(visitTree(itemRow).some(node => node.hover?.scope === cue.scope &&
          node.hover?.backgroundColor === cue.backgroundColor && node.hover?.underline === cue.underline)).toBe(true)
      }
      expect(visitTree(rail).some(node => node.hover?.scope === 'item:other-item')).toBe(members.includes('other-item'))
    }
    expectGroup(group('Shared paragraph.'), ids, ids.map((_, index) => index % 2 === 0 ? '#43627a' : '#31506a'))
    expectGroup(group('Separate paragraph.'), ['other-item'], ['#1c1e22'])
    const depth = (node: RenderNode): number => 1 + Math.max(0, ...(node.children ?? [])
      .filter(child => typeof child === 'object' && child !== null).map(depth))
    expect(depth(root)).toBeLessThanOrEqual(32)
    await pane.unmount()
  })
}

test('item ids in a reply preview link to their items, as in the transcript', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = ['alpha', 'beta'].map(id => ({ id, on: 'agent' as const, text: `Item ${id}`, n: 7, changedN: 7, nodes: ['pane'],
    history: [{ n: 7, k: 1, on: 'agent' as const, text: `Item ${id}` }] }))
  on('clock.sleep', () => ({ value: undefined }))
  const inspected: unknown[] = []
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'inspected') inspected.push(e.value)
    return next(e)
  })
  const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], reply: 'Closed `beta` and `unknown`; alpha next.', anchors: [], guesses: [] }
  await start($, on, {}, { snapshot, binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  const linked = (await pane.findAll({ type: 'Markdown' })).find(node => (node.props.pressableLinks as string[] | undefined)?.length)
  expect(linked?.props.text).toBe('Closed [`beta`](https://ledger.invalid/item/beta) and `unknown`; [alpha](https://ledger.invalid/item/alpha) next.')
  expect(linked?.props.pressableLinks).toEqual(['https://ledger.invalid/item/beta', 'https://ledger.invalid/item/alpha'])
  await $.ui.press({ plugin: 'ledger', key: linked!.key!, surface: 'terminal', link: { href: 'https://ledger.invalid/item/beta' } })
  expect(inspected.at(-1)).toEqual(['beta'])
  await pane.unmount()
})

test('a corrected anchor is marked as anchored later and by whom, never as guessed', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, nodes: ['pane'],
    history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it', line: 1, lineId: 'item-b', anchor: 'corrected', anchorBy: 'agent' }] }]
  const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], reply: 'first line\nreal anchor\nthird line',
    anchors: [{ line: 1, start: 1, end: 1 }], guesses: [] }
  await start($, on, {}, { snapshot, binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  const labels = (await pane.findAll({ type: 'Text' })).map(node => textContent(node as RenderNode))
  expect(labels.some(label => label.includes('⚓ anchored later by agent'))).toBe(true)
  expect(labels.some(label => label.startsWith('≈ guessed'))).toBe(false)
  await pane.unmount()
})

test('real anchors take precedence over guesses and absent replyBlocks fall back to reply text', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, nodes: ['pane'],
    history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it', line: 1, lineId: 'item-b' }] }]
  const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], reply: 'first line\nreal anchor\nguessed line',
    anchors: [{ line: 1, start: 1, end: 1 }], guesses: [{ id: 'b', line: 2, start: 2, end: 2, score: 0.91 }] }
  await start($, on, {}, { snapshot, binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:b' })
  let labels = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  expect(labels.some(label => label.startsWith('≈ guessed'))).toBe(false)
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toContain('real anchor')
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  labels = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  expect(labels.some(label => label.startsWith('≈ guessed'))).toBe(false)
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toContain('real anchor')
  await pane.unmount()
})

test('reply panels and item previews fall back to reply when replyBlocks are absent', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7,
    history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it' }] }]
  const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], reply: 'legacy unblocked reply', anchors: [] }
  await start($, on, {}, { snapshot, binary: command => command === 'show'
    ? { stdout: JSON.stringify(snapshot) } : { stdout: JSON.stringify(payload) } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:b' })
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text === 'Prompt')).toBe(true)
  expect((await pane.findAll({ type: 'Text' })).some(node => String(node.text).startsWith('turn 1 ·'))).toBe(false)
  expect((await pane.findAll({ type: 'Markdown' })).some(node => String(node.props.text).includes('legacy unblocked reply'))).toBe(true)
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  expect((await pane.findAll({ type: 'Markdown' })).some(node => String(node.props.text).includes('legacy unblocked reply'))).toBe(true)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  for (const source of ['snapshot', 'exchange', 'absent'] as const) {
    test(`${surface} item notification preview labels its turn with ${source} summary before the reply`, async ($, on) => {
      const snapshot = ontologySnapshot()
      on('clock.now', () => ({ value: Date.parse('2025-01-01T13:00:00Z') }))
      snapshot.exchanges.at(-1)!.turns!.push({ k: 2, trigger: 'notification', startId: 'notice', finalId: 'answer', finalTs: '2025-01-01T12:00:00Z',
        inputs: source === 'snapshot' ? [{ uuid: 'notice', kind: 'notification', text: 'Build completed\nHidden second line' }] : [] })
      snapshot.items = [{ id: 'notice-item', on: 'agent', text: 'Check build', n: 7, changedN: 7,
        history: [{ n: 7, k: 2, on: 'agent', text: 'Check build' }] }]
      await start($, on, {}, { snapshot, binary: command => ({ stdout: JSON.stringify(command === 'show' ? snapshot : {
        n: 7, k: 2, prompt: '', inputs: source === 'exchange' ? [{ uuid: 'notice', kind: 'notification', text: 'Build completed\nHidden second line' }] : [],
        reply: 'Notification reply', anchors: [],
        ...(source === 'exchange' ? { replyBlocks: [{ id: 'notice-reply', text: 'Notification reply', toolsBefore: 0, at: '2025-01-01T11:59:00Z' }] } : {}),
      }) }) })
      const pane = await $.ui.mount({ ...PANE, surface })
      await pane.press({ key: 'ask:notice-item' })
      const preview = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-event:notice-item:7:2:preview')!
      const header = visitTree(preview).find(node => node.type === 'Text' && textContent(node).startsWith('reply · turn 2 · notification'))!
      expect(textContent(preview)).toContain('turn 2 · notification')
      expect(header).toBeDefined()
      expect(textContent(header)).toBe(`reply · turn 2 · notification · ${source === 'exchange' ? '1h1m' : '1h0m'} ago${source === 'absent' ? '' : ' · Build co…'}`)
      expect(visitTree(preview).some(node => node.props?.key === 'item-event:notice-item:7:2:prompt')).toBe(false)
      expect(visitTree(header).some(node => node.props?.bold && textContent(node) === 'reply')).toBe(true)
      expect(visitTree(preview).some(node => node.props?.key === 'item-event:notice-item:7:2:trigger')).toBe(false)
      const nodes = visitTree(preview)
      expect(nodes.indexOf(header)).toBeLessThan(nodes.findIndex(node => node.type === 'Markdown' && node.props?.text === 'Notification reply'))
      expect(textContent(preview)).not.toContain('Hidden second line')
      await pane.unmount()
    })
  }
}

test('archiving a working item warns that a job may still be running without blocking confirmation', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.items = [{ id: 'job', on: 'working', text: 'Run build', n: 7, changedN: 7,
    history: [{ n: 7, k: 1, on: 'working', text: 'Run build' }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:job' })
  await pane.press({ key: 'item-archive-done:job' })
  expect((await pane.findAll({ type: 'Text' })).some(node =>
    node.text === 'done job? ◐ working, a job may still be running')).toBe(true)
  expect(await pane.find({ type: 'Button', key: 'item-archive-confirm:job' })).not.toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'item-archive-cancel:job' })).not.toBeUndefined()
  await pane.unmount()
})

test('ontology member placement adds memberships and supports targeted removal and clearing', async ($, on) => {
  const snapshot = ontologySnapshot()
  const started = await start($, on, {}, { snapshot, view: 'semantic', binary: (command, argv) => {
    if (command === 'show') return { stdout: JSON.stringify(snapshot) }
    if (command === 'tree') {
      const member = argv[argv.indexOf('--member') + 1]
      const node = argv[argv.indexOf('--node') + 1]!
      const entity = member === 'x:7' ? snapshot.exchanges.find(exchange => exchange.n === 7)! : snapshot.items.find(item => item.id === 'b')!
      entity.nodes = argv.includes('unplace') ? entity.nodes!.filter(id => id !== node) : [...new Set([...entity.nodes!, node])]
    }
    return { stdout: '' }
  } })
  const pane = await $.ui.mount(PANE)
  // The move input appears only after its ⇢ button is pressed.
  expect(await pane.find({ key: 'tree-move:exchange:7' })).toBeUndefined()
  await pane.press({ key: 'tree-move-open:exchange:7' })
  await $.ui.input({ plugin: 'ledger', key: 'tree-move:exchange:7', text: 'engine' })
  await pane.press({ key: 'semantic-items' })
  await pane.press({ key: 'tree-move-open:item:b' })
  await $.ui.input({ plugin: 'ledger', key: 'tree-move:item:b', text: 'engine' })
  const treeCalls = started.processCalls.filter(call => call.argv[1] === 'tree').map(call => call.argv.slice(2))
  expect(snapshot.exchanges.find(exchange => exchange.n === 7)!.nodes).toEqual(['pane', 'engine'])
  expect(snapshot.items.find(item => item.id === 'b')!.nodes).toEqual(['pane', 'engine'])
  expect(treeCalls.some(call => call.includes('unplace'))).toBe(false)
  expect(treeCalls).toContainEqual([TRANSCRIPT, 'op', 'place', '--member', 'x:7', '--node', 'engine', '--by', 'you', '--log', FILE])
  expect(treeCalls).toContainEqual([TRANSCRIPT, 'op', 'place', '--member', 'b', '--node', 'engine', '--by', 'you', '--log', FILE])
  const submit = async (text: string, row = 'b') => {
    await pane.press({ key: `tree-move-open:item:${row}` })
    await $.ui.input({ plugin: 'ledger', key: `tree-move:item:${row}`, text })
  }
  await submit('-pane', 'b:engine')
  expect(snapshot.items.find(item => item.id === 'b')!.nodes).toEqual(['engine'])
  await submit('pane')
  expect(snapshot.items.find(item => item.id === 'b')!.nodes).toEqual(['engine', 'pane'])
  await submit('-')
  expect(snapshot.items.find(item => item.id === 'b')!.nodes).toEqual([])
  expect(snapshot.exchanges.find(exchange => exchange.n === 7)!.nodes).toEqual(['pane', 'engine'])
  await pane.unmount()
})

test('ontology curation adds and renames nodes with user provenance', async ($, on) => {
  const snapshot = ontologySnapshot()
  const started = await start($, on, {}, { snapshot, view: 'semantic', binary: (command, argv) => {
    if (command === 'show') return { stdout: JSON.stringify(snapshot) }
    return { stdout: '' }
  } })
  const pane = await $.ui.mount(PANE)
  await $.ui.input({ plugin: 'ledger', key: 'tree-edit', text: 'add release=Release' })
  await $.ui.input({ plugin: 'ledger', key: 'tree-edit', text: 'rename pane=Worktree' })
  const operations = started.processCalls.filter(call => call.argv[1] === 'tree').map(call => call.argv.slice(2))
  expect(operations).toContainEqual([TRANSCRIPT, 'op', 'add', '--id', 'release', '--label', 'Release', '--by', 'you', '--log', FILE])
  expect(operations).toContainEqual([TRANSCRIPT, 'op', 'rename', '--id', 'pane', '--label', 'Worktree', '--by', 'you', '--log', FILE])
  await pane.unmount()
})

test('a pane press whose handler fails is logged and absorbed, never thrown to the host', async ($, on) => {
  // The host counts failing hooks and turns the mod off; a stale-handle press ("no handler is held
  // under handle") reaches the mod's ui.press hook as such a rejection.
  const started = await start($, on, {}, { snapshot: ontologySnapshot(), view: 'chrono',
    promptFillError: 'ui.press/ui.input/ui.select: no handler is held under handle 235431' })
  const pane = await $.ui.mount(PANE)
  const id = ontologySnapshot().items.find(item => item.on !== 'done' && item.on !== 'dropped')!.id
  await pane.press({ key: `ask:${id}` })
  await pane.press({ key: `item-insert:${id}` }) // must resolve
  await pane.unmount()
  const again = await $.ui.mount(PANE) // a fresh render flushes the buffered failure
  const log = Object.entries(started.files).find(([path]) => path.endsWith('/mod.log'))?.[1] ?? ''
  expect(log).toMatch(new RegExp(`press item-insert:${id} failed: `))
  await again.unmount()
})

test('the mod log records loads and presses as a bounded ring', async ($, on) => {
  const started = await start($, on, {}, { snapshot: ontologySnapshot(), view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'view-semantic' })
  await pane.find({ key: 'view-chrono' }) // a redraw flushes the buffered events
  const logPath = Object.keys(started.files).find(path => path.endsWith('/mod.log'))!
  const log = started.files[logPath]!
  expect(log).toMatch(/ load surface=/)
  expect(log).toMatch(/ press view-semantic/)
  expect(log.trim().split('\n').length).toBeLessThanOrEqual(400)
  // Other sessions write the same file: a flush keeps their lines rather than replaying a stale copy.
  started.files[logPath] = `${log}2026-01-01T00:00:00.000Z other123 press x:9\n`
  await pane.press({ key: 'view-semantic' })
  await pane.find({ key: 'view-chrono' })
  expect(started.files[logPath]).toMatch(/other123 press x:9/)
  await pane.unmount()
})

test('the pane has no legacy tag controls, tag document writes, or tag stripes', async ($, on) => {
  engineBand(on)
  const started = await start($, on, {}, { snapshot: ontologySnapshot(), view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  const band = await $.ui.mount(BAND)
  expect(await pane.find({ type: 'Input', key: 'tag-axis' })).toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'tag-auto' })).toBeUndefined()
  expect((await pane.findAll({ type: 'Box' })).some(box => String(box.key).startsWith('tag-member:'))).toBe(false)
  expect((await band.findAll({ type: 'Button' })).some(button => String(button.key).startsWith('tag-'))).toBe(false)
  // The only file the pane writes on its own is its event log.
  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([])
  await pane.unmount()
  await band.unmount()
})

test('terminal turn gists clip and keep their jump control', async ($, on) => {
  const snapshot = binarySnapshot()
  const gist = 'Alpha bravo charlie delta echo foxtrot golf hotel'
  snapshot.exchanges.at(-1)!.turns![0]!.gist = gist
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 32 } })
  await pane.press({ key: 'x:7' })
  const row = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'turn-row:7:1:reply')!
  expect(JSON.stringify(row)).toContain('…')
  expect(JSON.stringify(row)).not.toContain('hotel')
  expect(await pane.find({ key: 'turn-jump:7:1:reply' })).not.toBeUndefined()
  await pane.unmount()
})

test('semantic exchange gists clip in terminal without losing controls', async ($, on) => {
  const snapshot = ontologySnapshot()
  const exchange = snapshot.exchanges.find(exchange => exchange.n === 7)!
  exchange.gist = 'Alpha bravo charlie delta echo foxtrot golf hotel'
  await start($, on, {}, { snapshot, view: 'semantic' })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 26 } })
  await pane.press({ key: 'semantic-exchanges' })
  const tree = visitTree(await serializedTree(pane))
  const button = tree.find(node => node.type === 'Button' && String(node.props?.key).includes('member:exchange:7'))!
  expect(String(button.props?.label)).not.toContain('\n')
  expect(String(button.props?.label)).toContain('…')
  expect(await pane.find({ key: 'pivot:exchange:7' })).not.toBeUndefined()
  await pane.unmount()
})

test('terminal colored clipped exchanges keep one target and node scopes without padding', async ($, on) => {
  const snapshot = ontologySnapshot()
  const exchange = snapshot.exchanges.find(exchange => exchange.n === 7)!
  exchange.nodes = ['pane', 'engine']
  exchange.gist = 'A long exchange label that wraps across several rows'
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 26 } })
  const tree = visitTree(await serializedTree(pane))
  const buttons = tree.filter(node => node.type === 'Button' && node.props?.key === 'x:7')
  expect(buttons).toHaveLength(1)
  const label = String(buttons[0]!.props?.label)
  expect(label).not.toContain('\n')
  expect(label.length).toBeLessThanOrEqual(25)
  expect(label).toContain('…')
  const scopes = visitTree(buttons[0]!).map(node => node.hover?.scope)
  expect(scopes).toContain('node:pane')
  expect(scopes).toContain('node:engine')
  await pane.unmount()
})

test('terminal item headers clip on one line without losing controls', async ($, on) => {
  const snapshot = snapshotCopy()
  const text = 'Alpha bravo charlie delta echo foxtrot golf hotel'
  snapshot.items = [{ id: 'wrap', on: 'agent', text, n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 32 } })
  const label = await itemRowText(pane, 'ask:wrap', true)
  expect(label).not.toContain('\n')
  expect(label.length).toBeLessThanOrEqual(27)
  expect(label).toContain('Alpha bravo')
  expect(label).toContain('…')
  expect((await pane.findAll({ type: 'Button' })).filter(button => button.key === 'ask:wrap')).toHaveLength(1)
  await pane.press({ key: 'ask:wrap' })
  expect(await pane.find({ key: 'item-archive-done:wrap' })).not.toBeUndefined()
  expect(await pane.find({ key: 'item-event:wrap:1' })).not.toBeUndefined()
  await pane.unmount()
})

test('terminal archived item headers clip without losing their inspection target', async ($, on) => {
  const snapshot = snapshotCopy()
  const text = 'Alpha bravo charlie delta echo foxtrot golf hotel'
  snapshot.items = [{ id: 'wrap', on: 'done', text, n: 1, changedN: 7, history: [
    { n: 1, k: 1, on: 'agent', text }, { n: 7, k: 1, on: 'done' },
  ] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 32 } })
  await pane.press({ key: 'archived-section-toggle' })
  const label = await itemRowText(pane, 'closed:wrap:text', true)
  expect(label).not.toContain('\n')
  expect(label.length).toBeLessThanOrEqual(27)
  expect(label).toContain('Alpha bravo')
  expect(label).toContain('…')
  await pane.press({ key: 'closed:wrap:text' })
  expect(await pane.find({ key: 'item-event:wrap:1' })).not.toBeUndefined()
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`item event rows show their turn's gist, falling back to the exchange gist, on ${surface}`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.exchanges[0]!.turns!.push({ k: 2, trigger: 'notification', startId: 'p1-2', finalId: 'f1-2' })
    snapshot.exchanges[6]!.turns!.push({ k: 2, trigger: 'notification', startId: 'p7-2', finalId: 'f7-2', gist: 'Deployed and verified' })
    snapshot.items = [{ id: 'gisted', on: 'done', text: 'Ship', n: 1, changedN: 7, history: [
      { n: 1, k: 2, on: 'agent', text: 'Ship' },
      { n: 7, k: 2, on: 'done' },
    ] as never }]
    await start($, on, {}, { binary: command => command === 'show' ? { stdout: JSON.stringify(snapshot) } : { stdout: '' } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:gisted:text' })
    expect(await itemRowText(pane, 'item-event:gisted:1:2')).toBe('#1·2 ○ raised [agent] Ship · Kickoff')
    expect(await itemRowText(pane, 'item-event:gisted:7:2')).toBe('#7·2 ✓ done · Deployed and verified')
    await pane.unmount()
  })
}

test('terminal item event rows wrap and preserve the event and target', async ($, on) => {
  const snapshot = snapshotCopy()
  const text = 'Alpha bravo charlie delta echo foxtrot golf hotel'
  snapshot.items = [{ id: 'wrap', on: 'agent', text, n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 40 } })
  await pane.press({ key: 'ask:wrap' })
  const label = await itemRowText(pane, 'item-event:wrap:1')
  expect(label.split('\n').every(line => [...line].length <= 25)).toBe(true)
  expect(label.replace(/\n/g, ' ')).toBe(`#1 ○ raised [agent] ${text} · Kickoff`)
  expect((await pane.findAll({ type: 'Button' })).filter(button => button.key === 'item-event:wrap:1')).toHaveLength(1)
  await pane.press({ key: 'item-event:wrap:1' })
  expect(await pane.find({ key: 'item-event:wrap:1' })).not.toBeUndefined()
  await pane.unmount()
})

test('terminal item events wrap text edits alongside state changes', async ($, on) => {
  const snapshot = snapshotCopy()
  const text = 'Alpha bravo charlie delta echo foxtrot golf hotel'
  snapshot.items = [{ id: 'wrap', on: 'user', text, n: 1, changedN: 7, history: [
    { n: 1, k: 1, on: 'agent', text: 'Original' }, { n: 7, k: 1, on: 'user', text },
  ] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 40 } })
  await pane.press({ key: 'ask:wrap' })
  const label = await itemRowText(pane, 'item-event:wrap:7')
  expect(label.split('\n').every(line => [...line].length <= 25)).toBe(true)
  expect(label).not.toContain('…')
  expect(label).toContain('user')
  expect(label.replace(/\n/g, ' ')).toContain(text)
  await pane.unmount()
})

test('terminal item header metadata wider than the row clips', async ($, on) => {
  const snapshot = snapshotCopy()
  const id = 'an-item-identifier-longer-than-the-available-row'
  snapshot.items = [{ id, on: 'agent', text: 'Description', n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text: 'Description' }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 32 } })
  const label = await itemRowText(pane, `ask:${id}`, true)
  expect(label).toBe(id.slice(0, 26) + '…')
  await pane.unmount()
})

test('terminal item labels that exactly fit stay whole', async ($, on) => {
  const snapshot = snapshotCopy()
  const text = '1234567890123456' // 27 columns including "wrap #1 ×1 "
  snapshot.items = [{ id: 'wrap', on: 'agent', text, n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 32 } })
  expect(await itemRowText(pane, 'ask:wrap', true)).toBe(`wrap #1 ×1 ${text}`)
  await pane.unmount()
})

test('terminal item event labels that exactly fit stay whole', async ($, on) => {
  const snapshot = snapshotCopy()
  const text = 'abcde' // 25 columns including "#1 ○ raised [agent] "
  // No gists: this measures the event text alone.
  for (const exchange of snapshot.exchanges) { exchange.gist = ''; for (const turn of exchange.turns ?? []) delete turn.gist }
  snapshot.items = [{ id: 'wrap', on: 'agent', text, n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 40 } })
  await pane.press({ key: 'ask:wrap' })
  expect(await itemRowText(pane, 'item-event:wrap:1')).toBe(`#1 ○ raised [agent] ${text}`)
  await pane.unmount()
})

test('terminal narrow exchange clipping terminates on surrogate pairs', async ($, on) => {
  const snapshot = binarySnapshot()
  snapshot.exchanges.at(-1)!.gist = '😀😀'
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 5 } })
  expect(await pane.find({ type: 'Button', key: `x:${snapshot.exchanges.at(-1)!.n}` })).not.toBeUndefined()
  await pane.unmount()
})

test('load prefers the configured binary snapshot and keeps ontology membership from API 3', async ($, on) => {
  engineBand(on)
  const snapshot = ontologySnapshot()
  const started = await start($, on, {}, {
    snapshot, binaryPath: '/opt/agent ledger',
    binary: command => command === 'show' ? { stdout: JSON.stringify(snapshot) } : null,
  })
  expect(started.processCalls[0]!.argv).toEqual(['/opt/agent ledger', 'show', '--json', TRANSCRIPT, '--log', FILE])
  expect(started.processCalls.some(call => call.argv[0] === 'jq')).toBe(false)
  const pane = await $.ui.mount(PANE)
  expect((await texts(pane)).some(text => text.includes('Build the mod'))).toBe(true)
  const exchange = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'x:7')!
  expect(visitTree(exchange).some(node => node.hover?.scope === 'node:pane')).toBe(true)
  const band = await $.ui.mount(BAND)
  expect((await band.findAll({ type: 'Text' })).some(item => item.text?.includes('legacy engine'))).toBe(false)
  await pane.unmount()
  await band.unmount()
})



test('a failed snapshot load shows one unavailable pane row and never falls back to jq', async ($, on) => {
  const started = await start($, on, {}, { binary: () => ({ exitCode: 127, stderr: 'not installed', stdout: '' }) })
  const pane = await $.ui.mount(PANE)
  const rows = (await pane.findAll({ type: 'Text' })).filter(item => item.text?.includes('agent-ledger unavailable'))
  expect(rows).toHaveLength(1)
  expect(rows[0]?.text).toContain('not installed')
  expect(rows[0]?.text).toContain('(make install)')
  expect(rows[0]?.props.dimColor).toBe(true)
  expect(started.processCalls.some(call => call.argv[0] === 'jq')).toBe(false)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} exchange rows reveal turn children without fetching text`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.exchanges.at(-1)!.prompt = 'First prompt line\nsecond line'
    snapshot.exchanges.at(-1)!.turns = [
      { k: 1, trigger: 'you', startId: 'p7', finalId: 'f7', gist: 'First reply gist' },
      { k: 2, trigger: 'notification', startId: 'p7-tool', finalId: 'f7-tool', gist: 'A very long later-turn gist that should clip on terminal' },
      { k: 3, trigger: 'you', startId: 'p7-followup', finalId: 'f7-followup' },
      { k: 4, trigger: 'notification', startId: 'p7-empty', finalId: 'f7-empty' },
    ]
    snapshot.items = [{ id: 'turn-task', on: 'agent', text: 'A task at turn three', n: 7, changedN: 7,
      history: [{ n: 7, k: 3, on: 'agent', text: 'A task at turn three' }] as never }]
    const started = await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 26 } })
    expect(await pane.find({ type: 'Button', key: 'turn:7:1:prompt' })).toBeUndefined()
    await pane.press({ key: 'x:7' })
    for (const key of ['exchange-inline:7', 'exchange-close:7']) {
      expect(await pane.find({ key })).toBeUndefined()
    }
    const labels = [
      ['7:1:prompt', '├ you', 'First prompt line'],
      ['7:1:reply', '├ reply', 'First reply gist'],
      ['7:2:reply', '├ turn 2 · notification', 'A very long later-turn gist that should clip on terminal'],
      ['7:3:reply', '├ turn 3 · you', '(items only)']
    ]
    for (const [key, label, text] of labels) {
      const clippedLabel = surface === 'terminal' && label!.length > 15 ? `${label!.slice(0, 14)}…` : label! // 23 child columns: one indent in from the frame
      expect((await pane.find({ type: 'Button', key: `turn:${key}` }))?.props.label).toBe(clippedLabel)
      const remaining = Math.max(0, 23 - clippedLabel.length - 8) // [jump] and two field gaps
      const bodyLabel = (await pane.find({ type: 'Button', key: `turn-text:${key}` }))?.props.label
      if (surface === 'terminal') expect(String(bodyLabel).length).toBeLessThanOrEqual(remaining)
      else expect(bodyLabel).toBe(text)
      if (surface === 'terminal') expect(clippedLabel.length + 8 + String(bodyLabel).length <= 23).toBe(true)
    }
    expect(await pane.find({ type: 'Button', key: 'turn:7:4:reply' })).toBeUndefined()
    expect(await pane.find({ type: 'Button', key: 'turn:7:2:prompt' })).toBeUndefined()
    const children = await pane.findAll({ type: 'Button' })
    for (const key of ['turn:7:1:prompt', 'turn:7:1:reply', 'turn:7:2:reply', 'turn:7:3:reply']) {
      const button = children.find(item => item.key === key)
      expect(button?.props.plain).toBe(true)
      expect(String(button?.props.label).startsWith('├') || String(button?.props.label).startsWith('└')).toBe(true)
      if (surface === 'terminal') expect(String(button?.props.label).length <= 26).toBe(true)
    }
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(0)
    expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
    await pane.press({ key: 'x:7' })
    expect(await pane.find({ type: 'Button', key: 'turn:7:1:prompt' })).toBeUndefined()
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(0)
    await pane.unmount()
  })

  for (const [k, trigger, expected] of [[2, 'notification', 'turn 2 · notification'], [3, 'you', 'turn 3 · you']] as const) {
    test(`${surface} later ${trigger} reply uses the turn ${k} label`, async ($, on) => {
      const snapshot = binarySnapshot()
      if (k === 3) snapshot.exchanges.at(-1)!.turns!.push({ k: 2, trigger: 'notification', startId: 'p7-2', finalId: 'f7-2', gist: 'Earlier reply' })
      snapshot.exchanges.at(-1)!.turns!.push({ k, trigger, startId: `p7-${k}`, finalId: `f7-${k}`, gist: 'Later reply' })
      await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
      const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 80 } })
      await pane.press({ key: 'x:7' })
      expect((await pane.find({ type: 'Button', key: `turn:7:${k}:reply` }))?.props.label).toMatch(new RegExp(`^[├└] ${expected}$`))
      await pane.unmount()
    })
  }

  for (const [name, gist] of [
    ['word boundaries', 'alpha beta gamma delta epsilon zeta'],
    ['hard breaks', 'abcdefghijklmnopqrstuvwxyz0123456789'],
    ['exact fit', '1234567890123456789'],
  ] as const) {
    test(`${surface} exchange gist ${name} preserves text in one button`, async ($, on) => {
      const snapshot = binarySnapshot()
      snapshot.exchanges.at(-1)!.gist = gist
      await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
      const prompt = await $.ui.mount({ plugin: 'ledger', component: 'UserMessage', requestId: 'p7', surface,
        props: { text: 'Prompt 7', origin: { kind: 'composer' }, isExpanded: true } })
      await prompt.unmount()
      const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 26 } })
      const buttons = (await pane.findAll({ type: 'Button' })).filter(button => button.key === 'x:7')
      expect(buttons).toHaveLength(1)
      const label = String(buttons[0]?.props.label ?? '')
      const fullLabel = `${surface === 'terminal' ? '   ' : '  '}#7 ${gist}`
      expect(label).not.toContain('\n')
      expect(label.length).toBeLessThanOrEqual(22) // ↖j and its gap reserve three columns.
      const clipped = fullLabel.length > 22 ? `${fullLabel.slice(0, 21)}…` : fullLabel
      expect(label).toBe(surface === 'terminal' ? clipped : clipped.replace(/^\s*#7 /, ''))
      await pane.press({ key: 'x:7' })
      expect(await pane.find({ key: 'turn:7:1:prompt' })).not.toBeUndefined()
      await pane.unmount()
    })
  }

  test(`${surface} human input rows retain arrival order, skip notifications, and clip only on terminal`, async ($, on) => {
    const started = await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(inputSnapshot()) }) })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 32 } })
    await pane.press({ key: 'x:7' })
    const rows = (await pane.findAll({ type: 'Button' })).filter(node => node.key?.startsWith('turn:7:'))
    expect(rows.map(node => node.key)).toEqual([
      'turn:7:1:prompt', 'turn:7:1:input:0', 'turn:7:1:input:2', 'turn:7:1:reply',
      'turn:7:2:input:0', 'turn:7:2:reply', 'turn:7:3:input:0',
    ])
    expect(rows[1]?.props.label).toBe('├ ↪ you')
    const body = 'First mid-turn input with a long first line'
    const bodyLabel = String((await pane.find({ key: 'turn-text:7:1:input:0' }))?.props.label)
    if (surface === 'terminal') {
      expect(bodyLabel).not.toContain('\n')
      expect(bodyLabel).toContain('…')
      expect(body.startsWith(bodyLabel.slice(0, -1))).toBe(true)
    } else expect(bodyLabel).toBe(body)
    const buttons = await hoverButtons(pane)
    expect(buttons.find(node => node.key === 'turn:7:1:input:0')?.children?.[0]?.hover)
      .toMatchObject({ scope: 't:7:1', underline: true })
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(0)
    await pane.unmount()
  })

  test(`${surface} prompt and input expansions flow through their rows without prompt panels`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.exchanges.at(-1)!.prompt = 'First prompt words should wrap 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀\nSecond prompt line also wraps cleanly'
    snapshot.exchanges.at(-1)!.turns![0]!.inputs = [{ uuid: 'input', kind: 'you', text: 'First input words should wrap at a word boundary\n\nSecond input line continues here' }]
    const prompt = 'First prompt words should wrap 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀 😀\nSecond prompt line also wraps cleanly'
    const started = await start($, on, {}, { snapshot, binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
      : `## #7 prompt\n${prompt}\n\n## reply\nReply` }) })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 32 } })
    await pane.press({ key: 'x:7' })
    for (const key of ['7:1:prompt', '7:1:input:0']) await pane.press({ key: `turn:${key}` })
    const tree = await serializedTree(pane)
    for (const [key, source] of [['7:1:prompt', prompt], ['7:1:input:0', snapshot.exchanges.at(-1)!.turns![0]!.inputs![0]!.text]] as const) {
      expect(await pane.find({ key: `turn-panel:${key}` })).toBeUndefined()
      const row = visitTree(tree).find(node => node.props?.key === `turn-row:${key}`)!
      const body = await pane.find({ key: `turn-text:${key}` })
      if (surface === 'desktop') expect(body?.props.label).toBe(source.split(/\r?\n/)[0])
      else expect(typeof body?.props.label).toBe('string')
      const continuation = row.children?.find(node => node.type === 'Text' && node.props?.color === '#d8b4fe')
      const continued = continuation ? textContent(continuation) : ''
      if (surface === 'terminal') {
        const field = await pane.find({ key: `turn:${key}` })
        const available = 29 - String(field?.props.label).length - 10
        expect(String(body?.props.label).length).toBeLessThanOrEqual(available)
        expect(continued.split('\n').every(line => line.length <= 29)).toBe(true)
        expect(continued.split('\n').some(line => line.length > available)).toBe(true)
      } else {
        expect(body?.props.label).toBe(source.split(/\r?\n/)[0])
      }
      expect(`${String(body?.props.label)} ${continued}`.replace(/\s+/g, ' '))
        .toContain(source.trimEnd().replace(/\s+/g, ' '))
      if (source.includes('\n\n')) expect(`\n${continued}`).toContain('\n\n')
    }
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange').some(call => call.argv.includes('--json'))).toBe(true)
    await pane.unmount()
  })

  test(`${surface} turn rows order bold label, bracketed jump, normal text and keep panels text-only`, async ($, on) => {
    const snapshot = inputSnapshot()
    const started = await start($, on, {}, { snapshot, binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : 'Panel body' }) })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 48 } })
    await pane.press({ key: 'x:7' })
    type Node = { type: string; props?: { key?: string; bold?: boolean; plain?: boolean; flexDirection?: string; color?: string; hover?: TextHoverProps }; hover?: TextHoverProps; children?: Node[] }
    const visit = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap(visit)]
    for (const [key, field, color] of [
      ['7:1:prompt', 'you', '#d8b4fe'], ['7:1:reply', 'reply', '#67e8f9'],
      ['7:2:reply', 'turn 2 · notification', '#99c9d4'], ['7:1:input:0', '↪ you', '#d8b4fe'],
    ]) {
      const tree = (await pane.findAll({ type: 'Box' }))[0] as Node
      const row = visit(tree).find(node => node.props?.key === `turn-fields:${key}`)!
      expect(row?.props?.flexDirection).toBe('row')
      expect(row?.children?.slice(0, 3).map(node => node.props?.key)).toEqual([`turn:${key}`, `turn-jump:${key}`, `turn-text:${key}`])
      const [label, jump, text] = row.children!
      expect(label?.children?.[0]?.props?.bold).toBe(true)
      expect((await pane.find({ type: 'Button', key: `turn:${key}` }))?.text).toBe(`├ ${field}`)
      expect(text?.children?.[0]?.props?.bold).not.toBe(true)
      if (key!.endsWith(':prompt') || key!.includes(':input:')) expect(text?.children?.[0]?.props?.color).toBe('#d8b4fe')
      for (const toggle of [label, text]) {
        expect(toggle?.type).toBe('Button')
        expect(toggle?.props?.plain).toBe(true)
        expect(toggle?.children?.[0]?.type).toBe('Text')
        expect(toggle?.children?.[0]?.hover).toMatchObject({ scope: `t:${key!.split(':')[0]}:${key!.split(':')[1]}`, underline: true })
        // The host styles a Button's label from the Button's own hover; hover on Text inside it alone did nothing live.
        expect(toggle?.hover ?? toggle?.props?.hover).toMatchObject({ scope: `t:${key!.split(':')[0]}:${key!.split(':')[1]}`, underline: true })
      }
      expect(jump?.type).toBe('Button')
      expectChip(await pane.find({ type: 'Button', key: `turn-jump:${key}` }), surface)
      await pane.press({ key: `turn-jump:${key}` })
      expect(await pane.find({ key: `turn-panel:${key}` })).toBeUndefined()
      await pane.press({ key: `turn:${key}` })
      const inline = key!.endsWith(':prompt') || key!.includes(':input:')
      // Prompt/input expansion deliberately stays in the row; replies retain their separate panel.
      if (inline) expect(await pane.find({ key: `turn-panel:${key}` })).toBeUndefined()
      else expect(await pane.find({ key: `turn-panel:${key}` })).not.toBeUndefined()
      await pane.press({ key: `turn-jump:${key}` })
      if (!inline) expect(await pane.find({ key: `turn-panel:${key}` })).not.toBeUndefined()
      else expect(await pane.find({ key: `turn-panel:${key}` })).toBeUndefined()
      if (!inline) {
        const expanded = (await pane.findAll({ type: 'Box' }))[0] as Node
        const panel = visit(expanded).find(node => node.props?.key === `turn-panel:${key}`)!
        expect(visit(panel).filter(node => node.type === 'Button')).toHaveLength(0)
      }
      await pane.press({ key: `turn-text:${key}` })
      expect(await pane.find({ key: `turn-panel:${key}` })).toBeUndefined()
    }
    expect(started.toasts).toHaveLength(8)
    await pane.press({ key: 'ask:b' })
    expectChip(visitTree(await serializedTree(pane)).find(node => String(node.props?.key).startsWith('item-jump:b:')), surface)
    await pane.unmount()
  })

  test(`${surface} input panels use verbatim snapshot text, expand independently, and strip inputs from the prompt`, async ($, on) => {
    const snapshot = inputSnapshot()
    const started = await start($, on, {}, { snapshot, binary: (command, argv) => ({ stdout: command === 'show'
      ? JSON.stringify(snapshot) : `## #7 prompt\nPrompt body\nwith --- inside a line\n\n## reply\nReply body` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    for (const key of ['7:1:input:0', '7:1:input:2']) await pane.press({ key: `turn:${key}` })
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(0)
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual([])
    const inputText = (await pane.findAll({ type: 'Text' })).find(node => node.props.color === '#d8b4fe' && node.text?.startsWith('First mid-turn'))
    expect(inputText?.props.color).toBe('#d8b4fe') // Expanded input row text stays in the user-turn colour.
    expect(await pane.find({ key: 'turn-panel:7:1:input:0' })).toBeUndefined()
    await pane.press({ key: 'turn:7:1:input:0' })
    expect(await pane.find({ key: 'turn-panel:7:1:input:0' })).toBeUndefined()
    for (const part of ['prompt', 'reply']) await pane.press({ key: `turn:7:1:${part}` })
    const bodies = (await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)
    expect(bodies).toEqual(['Reply body'])
    const promptRow = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'turn-row:7:1:prompt')!
    const promptText = visitTree(promptRow).filter(node => node.type === 'Text' && node.props?.color === '#d8b4fe').map(textContent).join(' ')
    expect(promptText.replace(/\s+/g, ' ')).toContain('Prompt body with --- inside a line')
    expect(await pane.find({ key: 'turn-panel:7:1:prompt' })).toBeUndefined() // Prompt text expands inline; the fetched prompt still excludes mid-turn inputs.
    expect((await pane.findAll({ type: 'Text' })).some(node => node.text?.includes('Repeated mid-turn input'))).toBe(false)
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(1) // Prompt and reply share the turn JSON.
    await pane.press({ key: 'turn-jump:7:1:input:0' })
    expect(started.toasts).toEqual(['#7 is not in the transcript and no way to open agent history was found (no Herdr plugin root or frontmost Ghostty)'])
    await pane.press({ key: 'turn:7:1:input:0' })
    expect(await pane.find({ key: 'turn-panel:7:1:input:0' })).toBeUndefined()
    for (const key of ['7:1:input:2', '7:1:prompt']) expect(await pane.find({ key: `turn-panel:${key}` })).toBeUndefined()
    expect(await pane.find({ key: 'turn-panel:7:1:reply' })).not.toBeUndefined()
    await pane.unmount()
  })

  test(`${surface} input panels stay sticky through reload, collapsed exchanges and search, and clear vanished inputs`, async ($, on) => {
    const snapshot = inputSnapshot()
    const started = await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    for (const i of [0, 2]) await pane.press({ key: `turn:7:1:input:${i}` })
    await openPane($)
    await completeTurn($)
    await pane.press({ key: 'x:7' })
    await completeTurn($)
    await pane.press({ key: 'x:7' })
    await $.ui.input({ plugin: 'ledger', key: 'search', text: 'no matching exchange' })
    expect(await pane.find({ key: 'turn-panel:7:1:input:0' })).toBeUndefined()
    await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
    for (const i of [0, 2]) expect(await pane.find({ key: `turn-panel:7:1:input:${i}` })).toBeUndefined() // Input expansions persist in place across reloads.
    const inputs = snapshot.exchanges.at(-1)!.turns![0]!.inputs!
    const vanished = inputs.pop()!
    await completeTurn($)
    expect(await pane.find({ key: 'turn-panel:7:1:input:0' })).toBeUndefined()
    inputs.push(vanished)
    await completeTurn($)
    const inputRow = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'turn-row:7:1:input:2')!
    expect(visitTree(inputRow).filter(node => node.type === 'Text' && node.props?.color === '#d8b4fe').map(textContent).join(' '))
      .not.toContain('Another line') // Reloading a vanished input clears its in-place expansion.
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(0)
    await pane.unmount()
  })

  test(`${surface} Threads prompt and reply rows expand on their own`, async ($, on) => {
    const snapshot = binarySnapshot()
    await start($, on, {}, { binary: command => ({ stdout: command === 'show'
      ? JSON.stringify(snapshot) : '## #7 prompt\nFull prompt body\n\n## reply\nFull reply body' }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    const shown = async () => [
      (await pane.findAll({ type: 'Text' })).some(node => node.text === 'Full prompt body'),
      await pane.find({ key: 'turn-panel:7:1:reply' }) !== undefined,
    ]
    await pane.press({ key: 'turn:7:1:prompt' })
    expect(await shown()).toEqual([true, false])
    await pane.press({ key: 'turn:7:1:reply' })
    expect(await shown()).toEqual([true, true])
    await pane.press({ key: 'turn:7:1:prompt' })
    expect(await shown()).toEqual([false, true])
    await pane.press({ key: 'turn:7:1:reply' })
    expect(await shown()).toEqual([false, false])
    await pane.unmount()
  })

  test(`${surface} turn panels fetch independently, use per-turn colours, and jump to the selected message`, async ($, on) => {
    const scrolls: unknown[] = []
    on('ui.scroll', (_, event) => {
      scrolls.push(event)
      return {}
    })
    const snapshot = binarySnapshot()
    snapshot.exchanges.at(-1)!.turns = [
      { k: 1, trigger: 'you', startId: 'prompt-7-1', finalId: 'reply-7-1', gist: 'First turn' },
      { k: 2, trigger: 'notification', startId: 'prompt-7-2', finalId: 'reply-7-2', gist: 'Second turn' },
    ]
    const started = await start($, on, {}, { binary: (command, argv) => {
      if (command === 'show') return { stdout: JSON.stringify(snapshot) }
      const k = argv[argv.indexOf('--turn') + 1]
      return { stdout: `## #7 prompt\nFirst prompt body\n\n## reply\nReply body for turn ${k}` }
    } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    for (const key of ['7:1:prompt', '7:1:reply', '7:2:reply']) await pane.press({ key: `turn:${key}` })
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:prompt' })).toBeUndefined() // Expanded prompt is now part of its row.
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual([
      'Reply body for turn 1', 'Reply body for turn 2',
    ])
    const promptText = (await pane.findAll({ type: 'Text' })).find(node => node.text === 'First prompt body')
    expect(promptText?.props.color).toBe('#d8b4fe')
    for (const [key, color, dim] of [
      ['turn-panel:7:1:reply', '#67e8f9', false], ['turn-panel:7:2:reply', '#67e8f9', true],
    ] as const) {
      const panel = await pane.find({ type: 'Box', key })
      expect(panel?.props.backgroundColor).toBeUndefined()
      expect(panel?.props.borderStyle).toBe('round')
      expect(panel?.props.borderColor).toBe(color)
      expect(!!panel?.props.borderDimColor).toBe(dim)
    }
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange').map(call => call.argv)).toEqual([
      ['agent-ledger', 'exchange', TRANSCRIPT, '7', '--turn', '1', '--json', '--log', FILE],
      ['agent-ledger', 'exchange', TRANSCRIPT, '7', '--turn', '2', '--json', '--log', FILE],
    ])
    for (const key of ['7:1:prompt', '7:1:reply']) await pane.press({ key: `turn:${key}` })
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:prompt' })).toBeUndefined()
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).toBeUndefined()

    await pane.press({ key: 'turn:7:1:prompt' })
    await pane.press({ key: 'turn-jump:7:1:prompt' })
    await pane.press({ key: 'turn-jump:7:2:reply' })
    // Imperative calls bypass the kit's ui.scroll notification. The narrow harness
    // in register-scroll.test.ts checks exact targets; here unavailable jumps toast.
    expect(started.toasts).toEqual([
      '#7 is not in the transcript and no way to open agent history was found (no Herdr plugin root or frontmost Ghostty)',
      '#7 is not in the transcript and no way to open agent history was found (no Herdr plugin root or frontmost Ghostty)',
    ])
    await pane.unmount()
  })
}

test('desktop keeps GFM tables intact in Markdown and renders Mermaid as Svg, never Image', async ($, on) => {
  const clock = mock.clock(on)
  const table = '| Desktop | Value |\n| --- | --- |\n| native | table |\n'
  const source = 'flowchart LR\n Desktop-->Svg\n'
  const fence = `\`\`\`mermaid\n${source}\`\`\``
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 320"><path d="M0 0L640 320"/></svg>'
  const started = await start($, on, { '/cache/desktop.svg': svg }, { binary: async command => {
    if (command === 'show') return { stdout: JSON.stringify(binarySnapshot()) }
    if (command === 'diagram') {
      await clock.sleep(10)
      return { stdout: JSON.stringify({ path: '/cache/desktop.svg', width: 640, height: 320 }) }
    }
    if (command === 'table') return { stdout: '{"lines":[[{"text":"bad table replacement"}]]}' }
    return { stdout: `Before\n\n${table}\n${fence}\nAfter` }
  } })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await openReply(pane, 7)
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual([`Before\n\n${table}\n`, `${fence}\n`, 'After'])
  await clock.advance(10)
  const diagram = await pane.find({ type: 'Svg' })
  expect(diagram?.props.source).toBe(svg)
  expect(diagram?.props.alt).toBe('diagram')
  expect(await pane.findAll({ type: 'Image' })).toHaveLength(0)
  expect(started.processCalls.filter(call => call.argv[1] === 'table')).toHaveLength(0)
  expect(started.processCalls.filter(call => call.argv[1] === 'diagram').map(call => call.argv)).toEqual([['agent-ledger', 'diagram', '--format', 'svg']])
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual([`Before\n\n${table}\n`, 'After'])
  await pane.unmount()
})

for (const failure of ['process', 'missing', 'oversized'] as const) {
  test(`desktop Mermaid ${failure} leaves its code block intact without retry`, async ($, on) => {
    const fence = `\`\`\`mermaid\nflowchart LR\n Desktop${failure}-->Fallback\n\`\`\``
    const started = await start($, on, { '/cache/oversized.svg': `<svg>${' '.repeat(131072)}</svg>` }, {
      binary: command => command === 'show' ? { stdout: JSON.stringify(binarySnapshot()) }
        : command === 'diagram' ? { exitCode: failure === 'process' ? 3 : 0, stdout: JSON.stringify({ path: `/cache/${failure}.svg`, width: 320, height: 160 }) }
        : { stdout: fence },
    })
    const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await openReply(pane, 7)
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe(fence)
    await pane.press({ key: 'thread:1' })
    expect(await pane.findAll({ type: 'Svg' })).toHaveLength(0)
    expect(await pane.findAll({ type: 'Image' })).toHaveLength(0)
    expect(started.processCalls.filter(call => call.argv[1] === 'diagram')).toHaveLength(1)
    await pane.unmount()
  })
}


test('inline tables wait as Markdown then draw styled non-wrapping Text lines', async ($, on) => {
  const clock = mock.clock(on)
  const table = '| Name | Value |\n| --- | --- |\n| styled | text |\n'
  const started = await start($, on, {}, { binary: async command => {
    if (command === 'show') return { stdout: JSON.stringify(binarySnapshot()) }
    if (command === 'table') {
      await clock.sleep(10)
      return { stdout: JSON.stringify({ lines: [[{ text: '┌───┐' }], [{ text: 'Bold', bold: true }, { text: 'Italic', italic: true }, { text: 'Code', code: true }]] }) }
    }
    return { stdout: `Before\n\n${table}\nAfter` }
  } })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Before\n\n', table, '\nAfter'])
  const calls = started.processCalls.filter(call => call.argv[1] === 'table')
  expect(calls).toHaveLength(1)
  expect(calls[0]!.argv).toEqual(['agent-ledger', 'table', '--width', '53'])
  expect(calls[0]!.init?.stdin).toBe(table)
  await clock.advance(10)
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Before\n\n', '\nAfter'])
  expect((await pane.find({ type: 'Text', text: '┌───┐' }))?.props.wrap).toBe('truncate-end')
  const spans = await pane.findAll({ type: 'Text' })
  expect(spans.find(node => node.text === 'Bold')?.props.bold).toBe(true)
  expect(spans.find(node => node.text === 'Italic')?.props.italic).toBe(true)
  expect(spans.find(node => node.text === 'Code')?.props.color).toBe('suggestion')
  await pane.unmount()
})

for (const anchored of [false, true]) {
  test(`${anchored ? 'anchored' : 'inline'} table runs link known ids without changing the other text`, async ($, on) => {
    const snapshot = ontologySnapshot()
    snapshot.items = ['alpha', 'beta'].map(id => ({ id, on: 'agent' as const, text: `Item ${id}`, n: 7, changedN: 7, nodes: ['pane'],
      history: [{ n: 7, k: 1, on: 'agent' as const, text: `Item ${id}`,
        ...(anchored && id === 'alpha' ? { line: 2, lineId: 'table-row' } : {}) }] }))
    on('clock.sleep', () => ({ value: undefined }))
    const inspected: unknown[] = []
    on('state.set', async (_, e, next) => {
      if (e.plugin === 'ledger' && e.key === 'inspected') inspected.push(e.value)
      return next(e)
    })
    const reply = '| Item | Note |\n| --- | --- |\n| `beta` | **[alpha]** |\n| `unknown` | plain |'
    // Feed the table cache the styled runs and row ownership emitted by agent-ledger table.
    const lines = [
      [{ text: '┌─────────┬───────────────────────────────┐', row: 0 }],
      [{ text: '│ Item    │ Note                          │', row: 0 }],
      [{ text: '├─────────┼───────────────────────────────┤', row: 1 }],
      [{ text: '│ ', row: 1 }, { text: 'beta', code: true }, { text: '    │ ' },
        { text: '[alpha] *|_ `x` beta_', bold: true, italic: true }, { text: '           │' }],
      [{ text: '│ ' }, { text: 'unknown', code: true }, { text: ' │ plain                         │' }],
    ]
    const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], reply, guesses: [],
      anchors: anchored ? [{ id: 'alpha', line: 2, start: 2, end: 2 }] : [] }
    await start($, on, {}, { snapshot, binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
      : command === 'table' ? JSON.stringify({ lines }) : argv.includes('--part') ? reply : JSON.stringify(payload) }) })
    const pane = await $.ui.mount(PANE)
    await openReply(pane, 7)
    const nodes = visitTree(await serializedTree(pane))
    const key = 'turn-panel:7:1:reply'
    const rowKey = (row: number) => anchored ? `${key}:0:table-line:${row}` : `${key}:table:0:row:${row}`
    const plainRow = anchored ? nodes.find(node => node.props?.key === rowKey(4))!
      : nodes.find(node => node.props?.key === `${key}:table:0`)!.children![4]!
    const plainText = anchored ? plainRow.children?.[0] : plainRow
    expect(plainText?.type).toBe('Text')
    expect(plainText?.props?.wrap).toBe('truncate-end')
    // The host strips reconciliation-only keys from Text; compare the serialized shape and styled runs.
    expect(plainText?.children?.map(node => [node.type, textContent(node)])).toEqual([
      ['Text', '│ '], ['Text', 'unknown'], ['Text', ' │ plain                         │'],
    ])
    expect(plainText?.children?.[1]?.props?.color).toBe('suggestion')

    const markdown = await pane.findAll({ type: 'Markdown' })
    const betaHref = 'https://ledger.invalid/item/beta'
    const alphaHref = 'https://ledger.invalid/item/alpha'
    const link = markdown.find(node => (node.props.pressableLinks as string[] | undefined)?.includes(betaHref))
    expect(link?.props.pressableLinks).toEqual([betaHref])
    expect(link?.props.text).toBe(`[\`beta\`](${betaHref})`)
    const row = nodes.find(node => node.props?.key === rowKey(3))!
    expect(row.type).toBe('Box')
    expect(row.props?.flexDirection).toBe('row')
    expect(row.props?.height).toBe(1)
    expect(row.props?.overflow).toBe('hidden')
    expect(row.children?.map(node => node.type === 'Markdown' ? node.props?.pressableLinks : textContent(node))).toEqual([
      ...(anchored ? ['▐', ' '] : ['│ ']), [betaHref], '    │ ', '[', [alphaHref], '] *|_ `x` beta_', '           │',
    ])
    expect(row.children?.find(node => textContent(node) === '] *|_ `x` beta_')?.props).toMatchObject({ bold: true, italic: true })
    expect(link!.key).toBe(anchored ? `${key}:0:cell:3:1` : `${rowKey(3)}:cell:1`)
    await $.ui.press({ plugin: 'ledger', key: link!.key!, surface: 'terminal', link: { href: betaHref } })
    expect(inspected.at(-1)).toEqual(['beta'])
    await pane.unmount()
  })
}

for (const failure of ['exit', 'json', 'shape'] as const) {
  test(`inline table ${failure} falls back to original Markdown without retrying`, async ($, on) => {
    const table = `| ${failure} |\n| --- |\n| value |`
    const started = await start($, on, {}, { binary: command => {
      if (command === 'show') return { stdout: JSON.stringify(binarySnapshot()) }
      if (command === 'table') return { exitCode: failure === 'exit' ? 2 : 0, stdout: failure === 'shape' ? '{"lines":[[{"text":17}]]}' : 'not json' }
      return { stdout: table }
    } })
    const pane = await $.ui.mount(PANE)
    await openReply(pane, 7)
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe(table)
    await pane.press({ key: 'thread:1' })
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe(table)
    expect(started.processCalls.filter(call => call.argv[1] === 'table')).toHaveLength(1)
    await pane.unmount()
  })
}

test('table splitting matches reference pipes, short delimiters and pipe-free rows', async ($, on) => {
  const table = 'A\\|B | `C|D`\n| - | :-: |\nsolo\n'
  const started = await start($, on, {}, { binary: command => ({ stdout: command === 'show'
    ? JSON.stringify(binarySnapshot()) : command === 'table' ? '{"lines":[[{"text":"reference layout"}]]}' : `${table}\n# After` }) })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  expect(started.processCalls.filter(call => call.argv[1] === 'table').map(call => call.init?.stdin)).toEqual([table])
  expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('\n# After')
  await pane.unmount()
})

test('inline table cache includes the pane content width', async ($, on) => {
  const started = await start($, on, {}, { binary: command => ({ stdout: command === 'show'
    ? JSON.stringify(binarySnapshot()) : command === 'table' ? '{"lines":[[{"text":"layout"}]]}' : '| Resize |\n| --- |\n| value |' }) })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  await pane.findAll({ type: 'Text' })
  await pane.unmount()
  const narrow = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 30 } })
  await narrow.findAll({ type: 'Text' })
  await narrow.unmount()
  const wide = await $.ui.mount(PANE)
  await wide.findAll({ type: 'Text' })
  expect(started.processCalls.filter(call => call.argv[1] === 'table').map(call => call.argv.at(-1))).toEqual(['53', '23'])
  await wide.unmount()
})

test('tables inside closed or unclosed code fences and indented code stay Markdown', async ($, on) => {
  const table = '| A | B |\n| --- | --- |\n| x | y |'
  const text = `\`\`\`markdown\n${table}\n\`\`\`\n\n~~~~text\n${table}\n~~~~\n\n    | A |\n    | --- |\n\n\`\`\`\n${table}`
  const started = await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(binarySnapshot()) : text }) })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe(text)
  expect(started.processCalls.filter(call => call.argv[1] === 'table')).toHaveLength(0)
  await pane.unmount()
})

for (const [pixels, columns, rows] of [[640, 40, 10], [1600, 53, 5]] as const) {
  test(`inline Mermaid draws code first then an image scaled from ${pixels}px`, async ($, on) => {
    const clock = mock.clock(on)
    const source = `flowchart LR\n  A${pixels}-->B\n`
    const fence = `\`\`\`mermaid\n${source}\`\`\``
    on('ui.scroll', () => ({ deny: 'not found' }))
    const started = await start($, on, {}, { binary: async command => {
      if (command === 'show') return { stdout: JSON.stringify(binarySnapshot()) }
      if (command === 'diagram') {
        await clock.sleep(10)
        return { stdout: JSON.stringify({ path: '/cache/chart.png', width: pixels, height: 320 }) }
      }
      return { stdout: `Before\n\n${fence}\n\nAfter` }
    } })
    const pane = await $.ui.mount(PANE)
    await openReply(pane, 7)
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Before\n\n', fence + '\n', '\nAfter'])
    expect(await pane.findAll({ type: 'Image' })).toHaveLength(0)
    expect(started.processCalls.filter(call => call.argv[1] === 'diagram')).toHaveLength(1)
    expect(started.processCalls.at(-1)?.init?.stdin).toBe(source)
    await clock.advance(10)
    const image = await pane.find({ type: 'Image' })
    expect(image?.props.source).toEqual({ file: '/cache/chart.png', format: 'png' })
    expect(image?.props.columns).toBe(columns)
    expect(image?.props.rows).toBe(rows)
    expect(image?.props.alt).toBe('diagram')
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Before\n\n', '\nAfter'])
    await pane.unmount()
  })
}

for (const exitCode of [3, 4]) {
  test(`failed Mermaid render (${exitCode}) stays code and is not retried`, async ($, on) => {
    const fence = `\`\`\`mermaid\nflowchart LR\n  Failed${exitCode}-->B\n\`\`\``
    on('ui.scroll', () => ({ deny: 'not found' }))
    const started = await start($, on, {}, { binary: command => ({
      stdout: command === 'show' ? JSON.stringify(binarySnapshot()) : command === 'diagram' ? '' : fence,
      exitCode: command === 'diagram' ? exitCode : 0,
    }) })
    const pane = await $.ui.mount(PANE)
    await openReply(pane, 7)
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe(fence)
    await pane.press({ key: 'turn:7:1:reply' })
    await pane.press({ key: 'turn:7:1:reply' })
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe(fence)
    expect(await pane.findAll({ type: 'Image' })).toHaveLength(0)
    expect(started.processCalls.filter(call => call.argv[1] === 'diagram')).toHaveLength(1)
    await pane.unmount()
  })
}

test('non-Mermaid and nested Mermaid fences stay untouched', async ($, on) => {
  const text = '```typescript\nconst x = 1\n```\n\n````markdown\n```mermaid\nA-->B\n```\n````\n\n~~~text\n```mermaid\nC-->D\n```\n~~~\n\n- item\n\n  ```mermaid\n  E-->F\n  ```'
  on('ui.scroll', () => ({ deny: 'not found' }))
  const started = await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(binarySnapshot()) : text }) })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe(text)
  expect(started.processCalls.filter(call => call.argv[1] === 'diagram')).toHaveLength(0)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} discards a late turn response only when that panel is collapsed`, async ($, on) => {
    const clock = mock.clock(on)
    let release!: () => void
    let notify!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const startedFetch = new Promise<void>(resolve => { notify = resolve })
    const started = await start($, on, {}, { binary: async (command, argv) => {
      if (command === 'show') return { stdout: JSON.stringify(binarySnapshot()) }
      if (argv.includes('--json')) {
        notify()
        await waiting
        return { stdout: 'late reply' }
      }
      return { stdout: '' }
    } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    const pending = pane.press({ key: 'turn:7:1:reply' })
    await startedFetch
    await pane.press({ key: 'turn:7:1:reply' })
    release()
    await pending
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).toBeUndefined()
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(1)
    await pane.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} shows pending reasons and opens an unannotated reply`, async ($, on) => {
    const snapshot = pendingSnapshot(['Interrupted prompt', 'Missing trailer', 'Legacy prompt'])
    Object.assign(snapshot.exchanges[0]!, { pendingReason: 'interrupted', interruptedBy: 108 })
    Object.assign(snapshot.exchanges[1]!, { pendingReason: 'no-trailer' })
    const started = await start($, on, {}, { snapshot, binary: async (command) => command === 'show'
      ? { stdout: snapshotJson(snapshot) } : { stdout: 'Fetched pending reply' } })
    const pane = await $.ui.mount({ ...PANE, surface })
    expect((await pane.find({ type: 'Button', key: 'x:1' }))?.text).toContain('(interrupted → #108)')
    expect((await pane.find({ type: 'Button', key: 'x:2' }))?.text).toContain('(no trailer)')
    expect((await pane.find({ type: 'Button', key: 'x:3' }))?.text).not.toContain('(no trailer)')
    expect((await pane.find({ type: 'Button', key: 'backfill' }))?.text).toContain('Backfill 3 pending (Haiku)')
    await pane.press({ key: 'x:1' })
    expect((await pane.find({ type: 'Button', key: 'turn-text:1:1:reply' }))?.text).toContain('(no gist)')
    await pane.press({ key: 'turn:1:1:reply' })
    expect(await pane.find({ type: 'Box', key: 'turn-panel:1:1:reply' })).toBeDefined()
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(1)
    await pane.unmount()
  })
}

const mountMissingJump = async ($: Engine, beforeJump?: () => void) => {
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  beforeJump?.()
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn-jump:7:1:reply' })
  return pane
}

test('a missing agent-history binary produces a diagnostic toast without probing other openers', async ($, on) => {
  const started = await start($, on, {}, { processRun: argv => argv[1] === 'show'
    ? { stdout: snapshotJson() }
    : { exitCode: 1, stdout: '' } })
  let before = 0
  const pane = await mountMissingJump($, () => { before = started.processCalls.length })
  expect(started.processCalls.slice(before).map(call => call.argv)).toEqual([
    ['sh', '-c', 'command -v agent-history'],
  ])
  expect(started.toasts).toEqual(['#7 is not in the transcript and no way to open agent history was found (agent-history binary not found)'])
  await pane.unmount()
})

test('the Herdr agent-history plugin opener receives exact session and turn selectors', async ($, on) => {
  const pluginList = '6 plugins installed:\n- local.agent-history (Agent History) enabled [local:/opt/agent history]\n'
  const started = await start($, on, {}, {
    env: { HERDR_ENV: '1', HERDR_BIN_PATH: '/opt/herdr', HERDR_PANE_ID: 'pane-42', PATH: '/custom/bin' },
    processRun: (argv, init) => argv[1] === 'show' ? { stdout: snapshotJson() }
      : argv[1] === '-c' && argv[2] === 'command -v agent-history' ? { stdout: '/h/util/agent-history' }
        : argv[1] === 'plugin' && argv[2] === 'list' ? { stdout: pluginList }
          : argv[0] === '/opt/agent history/open-history.py' ? { stdout: '' }
            : { exitCode: 1, stdout: '' },
  })
  let before = 0
  const pane = await mountMissingJump($, () => { before = started.processCalls.length })
  const calls = started.processCalls.slice(before)
  expect(calls[0]?.argv).toEqual(['sh', '-c', 'command -v agent-history'])
  expect(calls[0]?.init?.env?.PATH).toBe('/h/util:/h/.local/bin:/h/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/custom/bin')
  expect(calls[1]?.argv).toEqual(['/opt/herdr', 'plugin', 'list'])
  expect(calls[2]).toEqual({
    argv: ['/opt/agent history/open-history.py'],
    init: { timeoutMs: 2000, env: {
      HERDR_BIN_PATH: '/opt/herdr', HERDR_PANE_ID: 'pane-42',
      AGHIST_SELECT_SESSION: 'claude:id:s1', AGHIST_SELECT_ENTRY: 'f7',
    } },
  })
  expect(calls.every(call => call.init?.timeoutMs === 2000)).toBe(true)
  expect(started.toasts).toEqual(['opened #7 in agent history (herdr split)'])
  await pane.unmount()
})

test('without a Herdr plugin root, Ghostty opens an executable exact-entry script', async ($, on) => {
  const pluginList = '5 plugins installed:\n- local.other (Other) enabled [local:/plugins/other]\n'
  const started = await start($, on, {}, {
    env: { HERDR_ENV: '1', HERDR_BIN_PATH: '/opt/herdr' },
    processRun: argv => argv[1] === 'show' ? { stdout: snapshotJson() }
      : argv[1] === '-c' && argv[2] === 'command -v agent-history' ? { stdout: '/h/bin/agent-history' }
        : argv[1] === 'plugin' && argv[2] === 'list' ? { stdout: pluginList }
          : argv[1] === '-c' && argv[2] === 'lsappinfo info -only name "$(lsappinfo front)"' ? { stdout: '"LSDisplayName"="Ghostty"' }
            : { stdout: '' },
  })
  const before = started.processCalls.length
  const pane = await mountMissingJump($)
  const calls = started.processCalls.slice(before)
  const chmod = calls.find(call => call.argv[0] === 'chmod')
  const open = calls.find(call => call.argv[0] === 'open')
  expect(chmod?.argv[1]).toBe('700')
  const scriptPath = chmod?.argv[2]
  expect(scriptPath).toContain('/h/.cache/agent-ledger/agent-history/')
  expect(started.files[scriptPath!]).toBe('#!/bin/sh\nexec \'/h/bin/agent-history\' --select-session \'claude:id:s1\' --select-entry \'f7\'\n')
  expect(open?.argv).toEqual(['open', '-a', 'Ghostty', scriptPath])
  expect(open?.init?.timeoutMs).toBe(2000)
  expect(calls.every(call => call.init?.timeoutMs === 2000)).toBe(true)
  expect(started.toasts).toEqual(['opened #7 in agent history (new Ghostty window)'])
  await pane.unmount()
})

test('without a Herdr action or frontmost Ghostty, a jump reports no available opener', async ($, on) => {
  const started = await start($, on, {}, {
    processRun: argv => argv[1] === 'show' ? { stdout: snapshotJson() }
      : argv[1] === '-c' && argv[2] === 'command -v agent-history' ? { stdout: '/h/bin/agent-history' }
        : argv[1] === '-c' && argv[2] === 'lsappinfo info -only name "$(lsappinfo front)"' ? { stdout: '"LSDisplayName"="Terminal"' }
          : { stdout: '' },
  })
  const pane = await mountMissingJump($)
  expect(started.toasts).toEqual(['#7 is not in the transcript and no way to open agent history was found (no Herdr plugin root or frontmost Ghostty)'])
  await pane.unmount()
})

test('process errors during history fallback are swallowed into the final toast', async ($, on) => {
  const started = await start($, on, {}, {
    processRun: argv => argv[1] === 'show' ? { stdout: snapshotJson() } : Promise.reject(new Error('process unavailable')),
  })
  const pane = await mountMissingJump($)
  expect(started.toasts).toEqual(['#7 is not in the transcript and no way to open agent history was found (agent-history binary not found)'])
  await pane.unmount()
})

// The kit has no imperative ui.scroll; successful moves are tested against
// the same production helper with a narrow fake engine, not the notification hook.
for (const outcome of ['primary', 'fallback', 'throw-fallback', 'denied', 'throws', 'duplicate'] as const) {
  test(`transcript scroll navigation: ${outcome}`, async () => {
    const calls: Parameters<EngineInterface['ui']['scroll']>[0][] = []
    const engine = { ui: { scroll: async (args: Parameters<EngineInterface['ui']['scroll']>[0]) => {
      calls.push(args)
      if (outcome === 'throws' || (outcome === 'throw-fallback' && calls.length === 1)) throw new Error('unavailable')
      return outcome === 'primary' || ((outcome === 'fallback' || outcome === 'throw-fallback') && calls.length === 2) ? {} : { deny: 'not found' }
    } } }
    expect(await scrollTo(engine, 7, 'f7', outcome === 'duplicate' ? 'f7' : 'p7')).toBe(outcome === 'primary' || outcome === 'fallback' || outcome === 'throw-fallback')
    expect(calls).toEqual((outcome === 'primary' || outcome === 'duplicate' ? ['f7'] : ['f7', 'p7']).map(requestId => ({ to: { requestId }, block: 'start' })))
  })
}

const itemSnapshot = () => {
  const snapshot = snapshotCopy()
  snapshot.items = [
    { id: 'open', on: 'agent', text: 'Edited task', n: 1, changedN: 7, history: [
      { n: 1, k: 1, on: 'agent', text: 'Original task' }, { n: 2, k: 1, on: 'user', text: 'Handed off' },
      { n: 6, k: 1, text: 'Edited task' }, { n: 7, k: 1, on: 'agent' },
    ] },
    { id: 'closed', on: 'done', text: 'Closed task', n: 1, changedN: 6, history: [
      { n: 1, k: 1, on: 'user', text: 'Closed task' }, { n: 6, k: 1, on: 'done' },
    ] },
    { id: 'dropped', on: 'dropped', text: 'Dropped task', n: 1, changedN: 7, history: [
      { n: 1, k: 1, on: 'agent', text: 'Dropped task' }, { n: 7, k: 1, on: 'dropped' },
    ] },
  ]
  return snapshot
}

function itemScrollSpy(on: On) {
  const calls: unknown[] = []
  on('ui.scroll', (_, e) => {
    calls.push(e)
    return { deny: 'not found' }
  })
  return calls
}

const itemBinary = (command: string, argv: readonly string[]) => ({ stdout: command === 'show'
  ? snapshotJson(itemSnapshot()) : `Exchange ${argv[3]} context` })

for (const surface of ['terminal', 'desktop'] as const) {
test(`${surface} provenance inspector links, event rows, hover follows, and archived items`, async ($, on) => {
  const snapshot = binarySnapshot()
  const parent = Object.assign({ id: 'parent', on: 'agent' as const, text: 'Parent', n: 1, changedN: 7,
    history: [{ n: 1, k: 1, on: 'agent' as const, text: 'Parent' }] }, {
    children: [{ id: 'child', rel: 'split', n: 1 }], absorbed: [{ id: 'child', n: 7 }],
  }) as SnapshotItem
  const child = Object.assign({ id: 'child', on: 'dropped' as const, text: 'Child', n: 1, changedN: 7,
    history: [
      Object.assign({ n: 1, k: 1, on: 'agent' as const, text: 'Child' }, { from: 'parent', rel: 'split' }),
      Object.assign({ n: 7, k: 1, on: 'dropped' as const }, { into: 'parent' }),
    ] }, {
    parents: [{ id: 'parent', rel: 'split', n: 1 }], into: 'parent',
  }) as SnapshotItem
  snapshot.items = [parent, child]
  await start($, on, {}, { binary: command => command === 'show' ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Exchange context' } })
  const pane = await $.ui.mount({ ...PANE, surface })

  await pane.press({ key: 'ask:parent' })
  const parentTree = visitTree(await serializedTree(pane))
  expect(parentTree.some(node => node.type === 'Text' && node.props?.dimColor === true && textContent(node).includes('↘ split into '))).toBe(true) // children are labelled by relation, like parents
  expect(parentTree.some(node => node.type === 'Button' && node.props?.key === 'relation-link:parent:child-split:child' && node.props?.dimColor === true)).toBe(true)
  expect(parentTree.some(node => node.type === 'Text' && node.props?.dimColor === true && textContent(node).includes('← absorbed '))).toBe(true)
  expect(parentTree.some(node => node.hover?.scope === 'item:child' && node.hover.inverse)).toBe(true)
  await pane.press({ key: 'relation-link:parent:child-split:child' })

  const childTree = visitTree(await serializedTree(pane))
  expect(childTree.some(node => node.type === 'Text' && node.props?.dimColor === true && textContent(node).includes('↑ split from '))).toBe(true)
  expect(childTree.some(node => node.type === 'Button' && node.props?.key === 'relation-link:child:parent-0:parent' && node.props?.dimColor === true)).toBe(true)
  expect(childTree.some(node => node.type === 'Text' && node.props?.dimColor === true && textContent(node).includes('→ absorbed into '))).toBe(true)
  expect(await itemRowText(pane, 'item-event:child:1')).toBe('#1 ○ raised [agent] Child ← parent · Kickoff')
  expect(await itemRowText(pane, 'item-event:child:7')).toBe('#7 ✗ dropped → parent · Build the mod')
  expect(childTree.some(node => node.hover?.scope === 'item:parent' && node.hover.inverse)).toBe(true)
  expect(await pane.find({ type: 'Button', key: 'link-back' })).not.toBeUndefined()
  expect(childTree.some(node => node.type === 'Text' && textContent(node).includes('➜'))).toBe(true)
  await pane.press({ key: 'link-back' })
  expect(await pane.find({ type: 'Button', key: 'link-back' })).toBeUndefined()
  await pane.unmount()
})
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} each effective turn item event gets its own indented row and ID link`, async ($, on) => {
    const scrolls = itemScrollSpy(on)
    const snapshot = binarySnapshot()
    snapshot.exchanges.at(-1)!.turns = [
      { k: 1, trigger: 'you', startId: 'p7-1', finalId: 'f7-1' },
      { k: 2, trigger: 'you', startId: 'p7-2', finalId: null },
      { k: 3, trigger: 'you', startId: 'p7-3', finalId: 'f7-3' },
    ]
    snapshot.items = [
      { id: 'raised', n: 7, changedN: 7, on: 'agent', text: 'New work', history: [{ n: 7, k: 1, on: 'agent', text: 'New work' }, { n: 7, k: 1, on: 'agent', text: 'New work' }] },
      { id: 'done', n: 1, changedN: 7, on: 'done', text: 'Finished', history: [{ n: 1, k: 1, on: 'agent', text: 'Finish this' }, { n: 7, k: 2, on: 'done' }] },
      { id: 'dropped', n: 1, changedN: 7, on: 'dropped', text: 'Dropped', history: [{ n: 1, k: 1, on: 'agent', text: 'Drop this' }, { n: 7, k: 2, on: 'dropped' }] },
      { id: 'waiting', n: 1, changedN: 7, on: 'user', text: 'Waiting', history: [{ n: 1, k: 1, on: 'agent', text: 'Wait' }, { n: 7, k: 1, on: 'user' }, { n: 7, k: 1, text: 'Clarified' }] },
      { id: 'edited', n: 1, changedN: 7, on: 'agent', text: 'New wording', history: [{ n: 1, k: 1, on: 'agent', text: 'Old wording' }, { n: 7, k: 3, on: 'agent', text: 'New wording' }] },
    ]
    await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    const keys = ['turn-item:7:1:raised', 'turn-item:7:1:waiting', 'turn-item:7:1:waiting:event:1', 'turn-item:7:2:done', 'turn-item:7:2:dropped', 'turn-item:7:3:edited']
    const buttons = await pane.findAll({ type: 'Button' })
    expect(buttons.filter(button => button.key?.startsWith('turn-item:')).map(button => button.key)).toEqual(keys)
    for (const key of keys) {
      const button = buttons.find(item => item.key === key)!
      expect(button.props.plain).toBe(true)
      expect(button.props.dimColor).toBeUndefined()
    }
    expect(keys.map(key => buttons.find(button => button.key === key)?.props.label)).toEqual(surface === 'terminal'
      ? ['raised', 'waiting', 'waiting', 'done', 'dropped', 'edited']
      : [' ', '[user]', ' ', ' ', ' ', ' ']) // the separating space ends the lead text, not the button
    const tree = visitTree(await serializedTree(pane))
    const lists = tree.filter(node => String(node.props?.key).startsWith('turn-items:'))
    expect(lists.map(node => node.props?.flexDirection)).toEqual(['column', 'column', 'column'])
    const rows = lists.flatMap(node => node.children ?? [])
    expect(rows).toHaveLength(6)
    for (const row of rows) {
      expect(row.props?.flexDirection).toBe('row')
      expect(row.props?.paddingLeft).toBeUndefined()
      expect(visitTree(row).filter(node => node.type === 'Button')).toHaveLength(1)
      // Glyph and state draw in their state colour at full strength, as in the item inspector.
      expect(row.children?.filter(node => node.type === 'Text').slice(1).some(node => node.props?.dimColor === true)).toBe(false)
      expect(['├ ', '└ ']).toContain(textContent(row.children?.[0]))
    }
    const glyphs = rows.map(row => row.children?.[1]?.children?.join(''))
    expect(glyphs).toEqual(['+ ', '↩ ', '✎ ', '✓ ', '✗ ', '✎ '])
    expect(rows.map(row => textContent(row.children?.[0]))).toEqual(['├ ', '├ ', '├ ', '├ ', '├ ', '└ '])
    if (surface === 'terminal') expect(rows[1]?.children?.at(-1)?.children?.join('')).toBe(' [user]')
    for (const [turn, item] of [['7:1:reply', keys[0]], ['7:2:reply', keys[3]], ['7:3:reply', keys[5]]] as const) {
      expect(tree.findIndex(node => node.props?.key === `turn:${turn}`)).toBeLessThan(tree.findIndex(node => node.props?.key === item))
    }
    await pane.press({ key: keys[3]! })
    expect((await pane.find({ key: 'archived-section-toggle' }))?.props.label).toBe('▼')
    expect(await pane.find({ type: 'Button', key: 'closed:done:text' })).not.toBeUndefined()
    expect(await pane.find({ type: 'Box', key: 'item-inline:done' })).not.toBeUndefined()
    // Direct pane scroll targets are pinned by register-scroll.test.ts (the kit cannot observe them).
    expect(await pane.find({ type: 'Button', key: 'item-jump:done' })).toBeUndefined()
    await pane.unmount()
  })

}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`pane archives run oldest first and open items newest first on ${surface}`, async ($, on) => {
    const snapshot = snapshotCopy()
    snapshot.items = [
      { id: 'user-old', on: 'user', text: 'Old user', n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'user', text: 'Old user' }] },
      { id: 'agent-old', on: 'agent', text: 'Old agent', n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text: 'Old agent' }] },
      { id: 'closed-old', on: 'done', text: 'Old closure', n: 1, changedN: 6, history: [{ n: 1, k: 1, on: 'agent', text: 'Old closure' }, { n: 6, k: 1, on: 'done' }] },
      { id: 'closed-tie', on: 'done', text: 'Later raise', n: 2, changedN: 6, history: [{ n: 2, k: 1, on: 'agent', text: 'Later raise' }, { n: 6, k: 1, on: 'done' }] },
      { id: 'user-new', on: 'user', text: 'New user', n: 6, changedN: 6, history: [{ n: 6, k: 1, on: 'user', text: 'New user' }] },
      { id: 'agent-new', on: 'agent', text: 'New agent', n: 6, changedN: 6, history: [{ n: 6, k: 1, on: 'agent', text: 'New agent' }] },
      { id: 'closed-new', on: 'dropped', text: 'New closure', n: 6, changedN: 7, history: [{ n: 6, k: 1, on: 'agent', text: 'New closure' }, { n: 7, k: 1, on: 'dropped' }] },
    ]
    // Deliberately unsorted input: the pane owns its ordering, not the CLI.
    snapshot.items.reverse()
    const original = JSON.stringify(snapshot)
    await start($, on, {}, { binary: () => ({ stdout: original }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    const keys = (await pane.findAll({ type: 'Button' })).map(button => button.key)
      .filter(key => key === 'expand-all' || key === 'archived-section-toggle' ||
        key?.startsWith('closed:') && key.endsWith(':text') || key?.startsWith('ask:'))
    expect(keys).toEqual([
      'expand-all', 'archived-section-toggle',
      'closed:closed-old:text', 'closed:closed-tie:text', 'closed:closed-new:text',
      'ask:agent-new', 'ask:user-new', 'ask:agent-old', 'ask:user-old',
    ])
    const headings = visitTree(await serializedTree(pane)).filter(node => node.type === 'Text').map(textContent)
      .filter(text => text.startsWith('── Threads') || text.startsWith('── Open items ('))
    expect(headings.map(text => text.startsWith('── Threads') ? 'Threads' : text.match(/Open items \(\d+\)/)?.[0]))
      .toEqual(['Threads', 'Open items (4)'])
    expect(JSON.stringify(snapshot)).toBe(original)
    await pane.unmount()
  })

  for (const state of ['agent', 'working', 'user', 'mixed'] as const) {
    test(`${surface} Open legend and item glyphs reflect present ${state} states`, async ($, on) => {
      const snapshot = itemSnapshot()
      const open = snapshot.items.find(item => item.id === 'open')!
      if (state !== 'agent') open.on = state === 'mixed' ? 'agent' : state
      if (state === 'working') open.history.at(-1)!.on = 'working'
      if (state === 'user') open.history.at(-1)!.on = 'user'
      if (state === 'mixed') snapshot.items.push({ ...open, id: 'waiting', on: 'user', text: 'Wait on user',
        history: [{ n: 7, k: 1, on: 'user', text: 'Wait on user' }] })
      await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
      const pane = await $.ui.mount({ ...PANE, surface })
      const header = visitTree(await serializedTree(pane)).find(node => node.type === 'Text' && textContent(node).startsWith('── Open items'))!
      const count = state === 'mixed' ? 2 : 1
      expect(textContent(header)).toContain(`Open items (${count})`)
      expect(header.props?.weight).toBe('bold')
      const glyphs = state === 'agent' ? ['○'] : state === 'working' ? ['◐'] : state === 'user' ? ['↩'] : ['○', '↩']
      const colors = { '○': '#93c5fd', '◐': '#fcd34d', '↩': '#fb923c' }
      const legend = textContent(header)
      for (const glyph of ['○', '◐', '↩']) expect(legend.includes(glyph)).toBe(glyphs.includes(glyph))
      for (const glyph of glyphs) {
        const segment = visitTree(header).find(node => node.type === 'Text' &&
          node.props?.color === colors[glyph as keyof typeof colors] && textContent(node).includes(glyph))
        expect(segment?.props?.color).toBe(colors[glyph as keyof typeof colors])
      }
      // State glyphs moved out of the Button label into a separately colored Text.
      expect(await itemRowText(pane, 'ask:open')).toBe(`${open.id} #1 ${open.text}`)
      const itemHeader = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-header:open')!
      const itemGlyph = visitTree(itemHeader).find(node => node.type === 'Text' &&
        node.props?.color === colors[glyphs[0] as keyof typeof colors] && textContent(node).trim() === glyphs[0])
      expect(itemGlyph?.props?.color).toBe(colors[glyphs[0] as keyof typeof colors])
      expect(visitTree(itemHeader).some(node => node.type === 'Text' && node.hover?.scope === 'item:open' && node.props?.color === undefined)).toBe(true)
      expect(visitTree(itemHeader).some(node => node.type === 'Text' && node.hover?.scope === 'x:1' && node.hover.inverse && textContent(node) === 'open')).toBe(true)
      expect(visitTree(itemGlyph!).some(node => node.hover?.inverse)).toBe(false)
      if (state === 'user') expect(itemGlyph?.props?.weight).toBe('bold')
      if (state === 'mixed') {
        const waitingHeader = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-header:waiting')!
        const waitingGlyph = visitTree(waitingHeader).find(node => node.type === 'Text' &&
          node.props?.color === colors['↩'] && textContent(node).trim() === '↩')
        expect(waitingGlyph?.props?.color).toBe(colors['↩'])
      }
      type Node = { type: string; props?: { key?: string }; children?: (Node | string)[] }
      const root = (await pane.findAll({ type: 'Box' }))[0] as Node
      const children = root.children as Node[]
      const index = children.findIndex(node => node.props?.key === 'open-items-header')
      expect(index).toBeGreaterThan(1)
      expect(children[index - 1]?.type).toBe('Text')
      expect(children[index - 1]?.children).toEqual([' '])
      await pane.unmount()
    })
  }

  test(`${surface} colours working and user counts in the AbovePrompt band`, async ($, on) => {
    engineBand(on)
    const snapshot = snapshotCopy()
    snapshot.items = [
      { id: 'working', on: 'working', text: 'Active', n: 7, changedN: 7,
        history: [{ n: 7, k: 1, on: 'working', text: 'Active' }] },
      { id: 'waiting', on: 'user', text: 'Waiting', n: 7, changedN: 7,
        history: [{ n: 7, k: 1, on: 'user', text: 'Waiting' }] },
    ]
    await start($, on, {}, { snapshot })
    const band = await $.ui.mount({ ...BAND, surface })
    const nodes = visitTree(await serializedTree(band))
    for (const [segment, color] of [['◐1', '#fcd34d'], ['↩1', '#fb923c']] as const) {
      expect(nodes.some(node => node.type === 'Text' && node.props?.color === color && textContent(node).includes(segment))).toBe(true)
    }
    await band.unmount()
  })

  test(`${surface} turn-item rows colour their glyph and state like the inspector`, async ($, on) => {
    const snapshot = snapshotCopy()
    snapshot.items = [{ id: 'active', on: 'agent', text: 'Active', n: 7, changedN: 7, history: [
      { n: 7, k: 1, on: 'working', text: 'Active' }, { n: 7, k: 1, on: 'agent' },
    ] }]
    await start($, on, {}, { snapshot })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    const nodes = visitTree(await serializedTree(pane))
    const itemRow = nodes.find(node => node.props?.key === 'turn-item:7:1:active:event:1:row')!
    const glyph = visitTree(itemRow).find(node => node.type === 'Text' && textContent(node).trim() === '○')
    expect(glyph?.props?.color).toBe('#93c5fd')
    expect(glyph?.props?.dimColor).toBeUndefined()
    const itemButton = nodes.find(node => node.type === 'Button' && node.props?.key === 'turn-item:7:1:active:event:1')
    expect(itemButton?.props?.dimColor).toBeUndefined()
    if (surface === 'terminal') {
      const stateLabel = nodes.find(node => node.type === 'Text' && textContent(node) === ' [agent]')
      expect(stateLabel?.props?.dimColor).toBeUndefined()
      expect(stateLabel?.props?.color).toBe('#93c5fd')
    }
    await pane.unmount()
  })

  test(`${surface} colours item inspector state transitions by their target state`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.items = [{ id: 'state-colors', on: 'dropped', text: 'Work', n: 1, changedN: 5, history: [
      { n: 1, k: 1, on: 'working', text: 'Work' },
      { n: 2, k: 1, on: 'user' },
      { n: 3, k: 1, on: 'agent' },
      { n: 4, k: 1, on: 'done' },
      { n: 5, k: 1, on: 'dropped' },
    ] }]
    await start($, on, {}, { snapshot })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:state-colors:text' })
    const nodes = visitTree(await serializedTree(pane))
    const row = (n: number) => nodes.find(node => node.props?.key === `item-event:state-colors:${n}${surface === 'terminal' ? '' : ':styled'}`)!
    const colored = (n: number, token: string, color: string, bold?: boolean) => {
      const rowNodes = visitTree(row(n))
      const segment = rowNodes.find(node => node.type === 'Text' && textContent(node).trim() === token && node.props?.color === color)
      expect(segment?.props?.color).toBe(color)
      if (bold !== undefined) expect(segment?.props?.bold).toBe(bold)
    }
    colored(1, '◐', '#fcd34d')
    colored(1, '[working]', '#fcd34d')
    colored(2, '↩', '#fb923c')
    colored(2, 'user', '#fb923c', true)
    colored(3, '○', '#93c5fd')
    colored(3, 'agent', '#93c5fd')
    // done is forest green; dropped is grey, never the default white.
    colored(4, '✓', '#5f9465')
    colored(4, 'done', '#5f9465')
    colored(5, '✗', '#8b8f98')
    colored(5, 'dropped', '#8b8f98')
    await pane.unmount()
  })

  test(`${surface} preserves a turn panel across reload and hidden search, then clears a vanished turn`, async ($, on) => {
    let snapshot = binarySnapshot()
    const started = await start($, on, {}, { binary: (command, argv) => command === 'show'
      ? { stdout: JSON.stringify(snapshot) } : { stdout: `reply for turn ${argv[argv.indexOf('--turn') + 1]}` } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    await pane.press({ key: 'turn:7:1:reply' })
    const calls = () => started.processCalls.filter(call => call.argv[1] === 'exchange').length
    expect(calls()).toBe(1)
    await openPane($)
    snapshot = binarySnapshot()
    await completeTurn($)
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('reply for turn 1')
    expect(calls()).toBe(1)
    await $.ui.input({ plugin: 'ledger', key: 'search', text: 'no matching exchange' })
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).toBeUndefined()
    await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).not.toBeUndefined()
    expect(calls()).toBe(1)

    await pane.press({ key: 'turn:7:1:reply' })
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).toBeUndefined()
    await openPane($)
    await completeTurn($)
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).toBeUndefined()

    snapshot = snapshotCopy()
    snapshot.exchanges = snapshot.exchanges.slice(0, 3)
    snapshot.items = []
    await completeTurn($)
    expect(await pane.find({ type: 'Button', key: 'x:7' })).toBeUndefined()
    snapshot = binarySnapshot()
    await completeTurn($)
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).toBeUndefined()
    expect(calls()).toBe(1)
    await pane.unmount()
  })

  for (const view of ['exchange', 'turn', 'item'] as const) {
    test(`${surface} open ${view} suppresses transcript following`, async ($, on) => {
      const scrolls: unknown[] = []
      on('ui.scroll', (_, event) => { scrolls.push(event); return {} })
      let snapshot = itemSnapshot()
      await start($, on, {}, { binary: command => command === 'show'
        ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Reply body' },
        onTurnComplete: () => { snapshot.exchanges.at(-1)!.gist = `Changed ${view}` },
      })
      const pane = await $.ui.mount({ ...PANE, surface })
      if (view === 'exchange') await pane.press({ key: 'x:7' })
      if (view === 'turn') { await pane.press({ key: 'x:7' }); await pane.press({ key: 'turn:7:1:reply' }) }
      if (view === 'item') await pane.press({ key: 'ask:open' })
      scrolls.length = 0
      await completeTurn($)
      expect(scrolls.filter(event => (event as { to?: unknown }).to === 'end')).toHaveLength(0)
      await pane.unmount()
    })
  }

  test(`${surface} clears only a vanished item event preview and keeps surviving inspectors`, async ($, on) => {
    let snapshot = itemSnapshot()
    await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show'
      ? JSON.stringify(snapshot) : `Exchange ${argv[3]} context` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:open' })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:closed:text' })
    await pane.press({ key: 'item-event:open:6' })
    await openPane($)
    await completeTurn($)
    expect(await pane.find({ type: 'Box', key: 'item-inline:open' })).not.toBeUndefined()
    expect(await pane.find({ type: 'Box', key: 'item-inline:closed' })).not.toBeUndefined()
    const open = snapshot.items.find(item => item.id === 'open')!
    open.history = open.history.filter(event => event.n !== 7)
    await completeTurn($)
    expect(await pane.find({ type: 'Box', key: 'item-inline:open' })).not.toBeUndefined()
    expect(await pane.find({ type: 'Box', key: 'item-inline:closed' })).not.toBeUndefined()
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Exchange 6 context', 'Exchange 6 context'])
    snapshot = itemSnapshot()
    await completeTurn($)
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Exchange 6 context', 'Exchange 6 context'])
    snapshot.items = snapshot.items.filter(item => item.id !== 'open')
    await completeTurn($)
    expect(await pane.find({ type: 'Box', key: 'item-inline:open' })).toBeUndefined()
    await pane.unmount()
  })

  test(`${surface} keeps multiple panels sticky and clears only a vanished turn key`, async ($, on) => {
    let snapshot = binarySnapshot()
    const extra = { k: 2, trigger: 'notification' as const, startId: 'notice', finalId: 'later-reply', gist: 'Later gist' }
    snapshot.exchanges.at(-1)!.turns!.push(extra)
    const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show'
      ? JSON.stringify(snapshot) : `## #${argv[3]} prompt\nbody prompt ${argv[argv.indexOf('--turn') + 1]}\n\n## reply\nbody reply ${argv[argv.indexOf('--turn') + 1]}` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    for (const key of ['7:1:prompt', '7:1:reply', '7:2:reply']) await pane.press({ key: `turn:${key}` })
    await openPane($)
    snapshot.exchanges.at(-1)!.gist = 'Reloaded'
    await completeTurn($)
    expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(2)
    expect((await pane.findAll({ type: 'Text' })).some(node => node.text === 'body prompt 1' && node.props.color === '#d8b4fe')).toBe(true)
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(2)
    snapshot.exchanges.at(-1)!.turns!.pop()
    await completeTurn($)
    expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(1)
    snapshot.exchanges.at(-1)!.turns!.push(extra)
    await completeTurn($)
    expect(await pane.find({ key: 'turn-panel:7:2:reply' })).toBeUndefined()
    expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(1)
    await pane.press({ key: 'turn:7:2:reply' })
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange')).toHaveLength(3)
    await pane.unmount()
  })

  test(`${surface} ignores a turn fetch completed after its panel closes`, async ($, on) => {
    let release!: () => void
    let notify!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const startedFetch = new Promise<void>(resolve => { notify = resolve })
    let calls = 0
    await start($, on, {}, { binary: async command => {
      if (command === 'show') return { stdout: JSON.stringify(binarySnapshot()) }
      calls++
      if (calls === 1) { notify(); await waiting; return { stdout: 'stale body' } }
      return { stdout: 'current body' }
    } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    const pressing = pane.press({ key: 'turn:7:1:reply' })
    await startedFetch
    await pane.press({ key: 'turn:7:1:reply' })
    await pane.press({ key: 'turn:7:1:reply' })
    release()
    await pressing
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('current body')
    await pane.unmount()
  })

  test(`${surface} resolves independent turn fetches without cross-invalidating panels`, async ($, on) => {
    let releaseOne!: () => void
    let releaseTwo!: () => void
    let startedOne!: () => void
    let startedTwo!: () => void
    const one = new Promise<void>(resolve => { releaseOne = resolve })
    const two = new Promise<void>(resolve => { releaseTwo = resolve })
    const oneStarted = new Promise<void>(resolve => { startedOne = resolve })
    const twoStarted = new Promise<void>(resolve => { startedTwo = resolve })
    const snapshot = binarySnapshot()
    snapshot.exchanges.at(-1)!.turns!.push({ k: 2, trigger: 'notification', startId: 'p7-2', finalId: 'f7-2', gist: 'Second turn' })
    await start($, on, {}, { binary: async (command, argv) => {
      if (command === 'show') return { stdout: JSON.stringify(snapshot) }
      const k = argv[argv.indexOf('--turn') + 1]
      if (k === '1') { startedOne(); await one; return { stdout: 'one body' } }
      startedTwo(); await two; return { stdout: 'two body' }
    } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    const first = pane.press({ key: 'turn:7:1:reply' })
    const second = pane.press({ key: 'turn:7:2:reply' })
    await Promise.all([oneStarted, twoStarted])
    releaseTwo()
    await second
    releaseOne()
    await first
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['one body', 'two body'])
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).not.toBeUndefined()
    expect(await pane.find({ type: 'Box', key: 'turn-panel:7:2:reply' })).not.toBeUndefined()
    await pane.unmount()
  })

}

for (const surface of ['terminal', 'desktop'] as const) {
test(`an open item inspects its history and latest exchange without nesting panels on ${surface}`, async ($, on) => {
  const scrolls = itemScrollSpy(on)
  const started = await start($, on, {}, { binary: itemBinary })
  const pane = await $.ui.mount({ ...PANE, surface })
  await pane.press({ key: 'ask:open' })
  const tree = await serializedTree(pane)
  const block = visitTree(tree).find(node => node.props?.key === 'item-inline:open')
  expect(block?.props?.backgroundColor).toBeUndefined()
  expect(block?.hover).toEqual({ backgroundColor: '#1c1e22' })
  const reply = visitTree(tree).find(node => node.type === 'Box' && node.props?.borderColor === '#67e8f9')
  expect(reply?.props?.backgroundColor).toBeUndefined()
  expect(reply?.props?.borderStyle).toBe('round')
  expect(reply?.props?.borderColor).toBe('#67e8f9')
  const events = (await pane.findAll({ type: 'Button' })).filter(button => button.key?.startsWith('item-event:open:'))
  expect(await Promise.all(events.map(button => itemRowText(pane, String(button.key))))).toEqual([
    ...(surface === 'terminal'
      ? ['#1 ○ raised [agent] Original task · Kickoff', '#2 ↩ user, ✎ "Original task" → "Handed off"\n· More old', '#6 ✎ "Handed off" → "Edited task" · Design\nthe ledger', '#7 ○ agent · Build the mod']
      : ['#1 ○ raised [agent] Original task · Kickoff', '#2 ↩ user, ✎ "Original task" → "Handed off" · More old', '#6 ✎ "Handed off" → "Edited task" · Design the ledger', '#7 ○ agent · Build the mod']),
  ])
  expect(events.every(button => button.props.plain === true)).toBe(true)
  expect(events.map(button => button.key)).toEqual(['item-event:open:1', 'item-event:open:2', 'item-event:open:6', 'item-event:open:7'])
  if (surface === 'terminal') {
    const selected = (await pane.findAll({ type: 'Text' })).find(text => text.text === '#7 ○ agent · Build the mod')
    expect(selected?.props.weight).toBe('bold')
    const unselected = (await pane.findAll({ type: 'Text' })).find(text => text.text === '#2 ↩ user, ✎ Handed off')
    expect(unselected?.props.weight).toBeUndefined()
  } else {
    const selectedRow = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-event:open:7:styled')!
    expect(visitTree(selectedRow).some(node => node.type === 'Text' && node.props?.weight === 'bold')).toBe(true)
  }
  expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('Exchange 7 context')
  expect(started.processCalls.at(-1)!.argv).toEqual(['agent-ledger', 'exchange', TRANSCRIPT, '7', '--turn', '1', '--json', '--log', FILE])
  expect(scrolls).toEqual([])
  expect(started.toasts).toEqual([])
  await pane.unmount()
})

test(`item timeline events preview independently and collapse from the item header on ${surface}`, async ($, on) => {
  const started = await start($, on, {}, { binary: itemBinary })
  const pane = await $.ui.mount({ ...PANE, surface })
  await pane.press({ key: 'ask:open' })
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Exchange 7 context'])
  await pane.press({ key: 'item-event:open:1' })
  await pane.press({ key: 'item-event:open:6' })
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual([
    'Exchange 1 context', 'Exchange 6 context', 'Exchange 7 context',
  ])
  expect(await itemRowText(pane, 'item-event:open:6')).toBe(surface === 'terminal' ? '#6 ✎ "Handed off" → "Edited task" · Design\nthe ledger' : '#6 ✎ "Handed off" → "Edited task" · Design the ledger')
  expect(started.processCalls.filter(call => call.argv[1] === 'exchange').map(call => call.argv[3])).toEqual(['7', '1', '6'])
  expect(await pane.find({ type: 'Button', key: 'item-close:open' })).toBeUndefined()
  expect((await pane.find({ type: 'Button', key: 'open-collapse-all' }))?.props.plain).toBe(true)
  expect(String((await pane.find({ type: 'Button', key: 'open-collapse-all' }))?.props.label)).toContain('collapse all')
  expect(await pane.find({ type: 'Button', key: 'item-jump:open' })).toBeUndefined()
  expectChip(await pane.find({ type: 'Button', key: 'item-jump:open:1' }), surface)
  await pane.press({ key: 'open-collapse-all' })
  expect(await pane.find({ type: 'Box', key: 'item-inline:open' })).toBeUndefined()
  expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
  await pane.press({ key: 'ask:open' })
  expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(1)
  await pane.press({ key: 'ask:open' })
  expect(await pane.find({ type: 'Button', key: 'open-collapse-all' })).toBeUndefined()
  await pane.unmount()
})

}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} item timelines omit no-op state/text events and select the last visible turn`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.exchanges.at(-1)!.turns!.push({ k: 2, trigger: 'notification', startId: 'later', finalId: 'later-reply' })
    snapshot.items = [{ id: 'noops', n: 1, changedN: 7, on: 'agent', text: 'Edited', history: [
      { n: 1, k: 1, on: 'agent', text: 'Original' },
      { n: 2, k: 1, on: 'agent', text: 'Edited' },
      { n: 3, k: 1, on: 'agent', text: 'Edited' },
      { n: 6, k: 1, text: 'Edited' },
      { n: 7, k: 1, on: 'user', text: 'Edited' },
      { n: 7, k: 1, on: 'agent', text: 'Edited' },
      { n: 7, k: 2, on: 'agent', text: 'Edited' },
    ] }]
    const original = JSON.stringify(snapshot)
    const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show'
      ? JSON.stringify(snapshot) : `Visible turn ${argv[argv.indexOf('--turn') + 1]}` }) })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 2 } } })
    await pane.press({ key: 'ask:noops' })
    const events = (await pane.findAll({ type: 'Button' })).filter(node => node.key?.startsWith('item-event:noops:'))
    expect(await Promise.all(events.map(node => itemRowText(pane, String(node.key)))))
      .toEqual(['#1 ○ raised [agent] Original · Kickoff', '#2 ✎ "Original" → "Edited" · More old', '#7 ↩ user, ○ agent · Build the mod'])
    expect(events.map(node => node.key)).toEqual(['item-event:noops:1', 'item-event:noops:2', 'item-event:noops:7'])
    expect(started.processCalls.at(-1)!.argv).toEqual(['agent-ledger', 'exchange', TRANSCRIPT, '7', '--turn', '1', '--json', '--log', FILE])
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('Visible turn 1')
    expect(JSON.stringify(snapshot)).toBe(original)
    await pane.unmount()
  })

  test(`${surface} an event toggled closed and reopened rejects only its stale fetch`, async ($, on) => {
    let release!: () => void
    let notify!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const reached = new Promise<void>(resolve => { notify = resolve })
    let calls = 0
    await start($, on, {}, { binary: async (command, argv) => {
      if (command === 'show') return itemBinary(command, argv)
      if (command === 'exchange' && argv[3] === '1') {
        if (++calls === 1) { notify(); await waiting; return { stdout: 'stale first event' } }
        return { stdout: 'fresh first event' }
      }
      return itemBinary(command, argv)
    } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:open' })
    const first = pane.press({ key: 'item-event:open:1' })
    await reached
    await pane.press({ key: 'item-event:open:6' })
    expect((await pane.findAll({ type: 'Text' })).some(node => node.text === 'loading exchange…')).toBe(true)
    await pane.press({ key: 'item-event:open:1' })
    await pane.press({ key: 'item-event:open:1' })
    release()
    await first
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual([
      'fresh first event', 'Exchange 6 context', 'Exchange 7 context',
    ])
    const block = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-inline:open')!
    expect(visitTree(block).filter(node => node.type === 'Button' && node.hover?.scope === 'item:open').map(node => node.props?.key)).toEqual(['ask:open'])
    for (const n of [1, 6, 7]) {
      const key = `item-event:open:${n}`
      const line = visitTree(block).find(node => node.props?.key === `${key}:block`)!
      expect(line.children?.map(node => node.props?.key)).toEqual([`${key}:fields`, `${key}:preview`])
    }
    await pane.press({ key: 'ask:open' })
    expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
    await pane.unmount()
  })

  test(`${surface} turn and inspector prompt panels omit notification sections but retain human inputs and replies`, async ($, on) => {
    const snapshot = inputSnapshot()
    const human = 'Human followup\n## Ordinary heading\nHuman detail'
    const notification = '<task-notification>\n## Internal heading\n## #123 Overview\nPrivate notification noise\n</task-notification>'
    snapshot.exchanges.at(-1)!.turns![0]!.inputs = [
      { uuid: 'human', kind: 'you', text: human, ts: '2026-01-01T00:00:00Z' }, { uuid: 'notification', kind: 'notification', text: notification },
      { uuid: 'more-human', kind: 'you', text: 'More human input' },
    ]
    snapshot.items = [{ id: 'noise', n: 7, changedN: 7, on: 'agent', text: 'Inspect prompt', history: [{ n: 7, k: 1, on: 'agent', text: 'Inspect prompt' }] }]
    const prompt = `Prompt body\n\n## #7·1 you (mid-turn)\n${human}\n\n## #7·1 notification (mid-turn)\n${notification}\n\n## #7·1 you (mid-turn)\nMore human input`
    const reply = '## reply\nReply body\n## #7·1 notification (mid-turn)\nAssistant literal, not an input'
    on('clock.now', () => ({ value: Date.parse('2026-01-02T00:00:00Z') }))
    await start($, on, {}, { snapshot, binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
      : argv.includes('--part') ? prompt : `## #7 prompt\n${prompt}\n\n${reply}` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    for (const part of ['prompt', 'reply']) await pane.press({ key: `turn:7:1:${part}` })
    await pane.press({ key: 'ask:noise' })
    const preview = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-event:noise:7:preview')!
    const previewNodes = visitTree(preview)
    expect(previewNodes.some(node => node.type === 'Text' && node.props?.color === '#d8b4fe' && textContent(node).includes('you (mid-turn)'))).toBe(false)
    expect(previewNodes.some(node => node.type === 'Text' && node.props?.bold && node.props?.color === undefined && textContent(node).includes('you (mid-turn)'))).toBe(true)
    expect(previewNodes.some(node => node.type === 'Text' && node.props?.dimColor && textContent(node) === ' · 1d0h0m ago')).toBe(true)
    expect(previewNodes.some(node => node.type === 'Text' && node.props?.color === '#d8b4fe' && textContent(node).includes(human))).toBe(true)
    const bodies = (await pane.findAll({ type: 'Markdown' })).map(node => String(node.props.text))
    expect(bodies).toEqual([reply.replace(/^## reply\n/, ''), reply.replace(/^## reply\n/, '')]) // the heading is drawn as a labelled header line
    const prompts = (await pane.findAll({ type: 'Text' })).filter(node => node.props.color === '#d8b4fe')
    expect(prompts.filter(node => node.text?.includes('Prompt body')).length).toBeGreaterThanOrEqual(2)
    expect(prompts.every(node => node.props.color === '#d8b4fe')).toBe(true)
    const promptText = prompts.map(node => node.text).join('\n')
    expect(promptText).toContain('Prompt body')
    expect(promptText).toContain(human)
    expect(promptText).toContain('More human input')
    expect(promptText).not.toContain('notification (mid-turn)')
    expect(promptText).not.toContain('<task-notification>')
    expect(promptText).not.toContain('Private notification noise')
    expect(promptText).not.toContain('Internal heading')
    expect(promptText).not.toContain('#123 Overview')
    await pane.unmount()
  })

  test(`item history separates same-exchange turns and fetches the selected turn on ${surface}`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.exchanges[0]!.turns!.push({ k: 2, trigger: 'notification', startId: 'p1-2', finalId: 'f1-2' })
    snapshot.exchanges[6]!.turns!.push({ k: 2, trigger: 'you', startId: 'p7-2', finalId: 'f7-2' })
    snapshot.items = [{ id: 'multi', on: 'done', text: 'Resolved', n: 1, changedN: 7, history: [
      { n: 1, k: 1, on: 'agent', text: 'Raised' },
      { n: 1, k: 2, on: 'user', text: 'Asked again' },
      { n: 1, k: 2, text: 'Edited in same turn' },
      { n: 7, k: 2, on: 'done' },
    ] as never }]
    const started = await start($, on, {}, { binary: (command, argv) => {
      if (command === 'show') return { stdout: JSON.stringify(snapshot) }
      const k = argv[argv.indexOf('--turn') + 1]
      return { stdout: `## #${argv[3]} prompt\nQuestion ${argv[3]}-${k}\n\n## reply\nReply ${argv[3]}-${k}` }
    } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:multi:text' })
    const events = (await pane.findAll({ type: 'Button' })).filter(button => button.key?.startsWith('item-event:multi:'))
    expect(events.map(button => button.key)).toEqual([
      'item-event:multi:1', 'item-event:multi:1:2', 'item-event:multi:7:2',
    ])
    expect(await Promise.all(events.map(button => itemRowText(pane, String(button.key))))).toEqual([
      '#1 ○ raised [agent] Raised · Kickoff', surface === 'terminal' ? '#1·2 ↩ user, ✎ "Raised" → "Asked again", ✎\n"Asked again" → "Edited in same turn" ·\nKickoff' : '#1·2 ↩ user, ✎ "Raised" → "Asked again", ✎ "Asked again" → "Edited in same turn" · Kickoff', '#7·2 ✓ done · Build the mod',
    ])
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Reply 7-2'])
    const latestReply = visitTree(await serializedTree(pane)).find(node => node.type === 'Box' && node.props?.borderColor === '#67e8f9')
    expect(latestReply?.props?.backgroundColor).toBeUndefined()
    expect(latestReply?.props?.borderDimColor).toBe(true)
    expect(started.processCalls.at(-1)!.argv).toEqual([
      'agent-ledger', 'exchange', TRANSCRIPT, '7', '--turn', '2', '--json', '--log', FILE,
    ])
    await pane.press({ key: 'item-event:multi:1' })
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Reply 1-1', 'Reply 7-2'])
    expect((await pane.findAll({ type: 'Text' })).some(node => node.text === 'Question 1-1' && node.props.color === '#d8b4fe')).toBe(true)
    expect(started.processCalls.at(-1)!.argv).toEqual([
      'agent-ledger', 'exchange', TRANSCRIPT, '1', '--turn', '1', '--json', '--log', FILE,
    ])
    await pane.press({ key: 'item-event:multi:1:2' })
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Reply 1-1', 'Reply 1-2', 'Reply 7-2'])
    expect(started.processCalls.at(-1)!.argv).toEqual([
      'agent-ledger', 'exchange', TRANSCRIPT, '1', '--turn', '2', '--json', '--log', FILE,
    ])
    await pane.unmount()
  })

  test(`item timeline merges consecutive exchange events and selected presses are inert on ${surface}`, async ($, on) => {
    let stateWrites = 0
    on('state.set', async (_, e, next) => { stateWrites++; return next(e) })
    const snapshot = binarySnapshot()
    snapshot.items = [{ id: 'timeline', n: 1, changedN: 7, on: 'done', text: 'Edited', history: [
      { n: 1, on: 'agent', text: 'Original' }, { n: 1, text: 'First edit' },
      { n: 6, on: 'user', text: 'Edited' }, { n: 6, on: 'dropped' },
      { n: 7, on: 'agent' }, { n: 7, on: 'done' },
    ] }]
    const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show'
      ? JSON.stringify(snapshot) : `## #${argv[3]} prompt\nQuestion\n\n## reply\nExchange ${argv[3]} answer` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:timeline:text' })
    const lines = (await pane.findAll({ type: 'Button' })).filter(button => button.key?.startsWith('item-event:timeline:'))
    expect(lines.map(button => button.key)).toEqual(['item-event:timeline:1', 'item-event:timeline:6', 'item-event:timeline:7'])
    expect(await Promise.all(lines.map(button => itemRowText(pane, String(button.key))))).toEqual(surface === 'terminal'
      ? ['#1 ○ raised [agent] Original, ✎ "Original" →\n"First edit" · Kickoff', '#6 ↩ user, ✎ "First edit" → "Edited", ✗\ndropped · Design the ledger', '#7 ○ agent, ✓ done · Build the mod']
      : ['#1 ○ raised [agent] Original, ✎ "Original" → "First edit" · Kickoff', '#6 ↩ user, ✎ "First edit" → "Edited", ✗ dropped · Design the ledger', '#7 ○ agent, ✓ done · Build the mod'])
    const selectedRowIsBold = async (key: string) => {
      const selected = visitTree(await serializedTree(pane)).find(node => node.props?.key === key)
      return selected && visitTree(selected).some(node => node.type === 'Text' && node.props?.weight === 'bold')
    }
    if (surface === 'terminal') expect(await selectedRowIsBold('item-event:timeline:7')).toBe(true)
    else expect(visitTree(await serializedTree(pane)).some(node => node.type === 'Text' && node.props?.weight === 'bold' && textContent(node).startsWith('#7'))).toBe(true)
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Exchange 7 answer'])
    const callsBefore = started.processCalls.length
    const writesBefore = stateWrites
    await pane.press({ key: 'item-event:timeline:7' })
    expect(started.processCalls.length).toBe(callsBefore)
    expect(stateWrites).toBe(writesBefore)
    expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
    await pane.press({ key: 'item-event:timeline:6' })
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Exchange 6 answer'])
    if (surface === 'terminal') expect(await selectedRowIsBold('item-event:timeline:6')).toBe(true)
    else expect(visitTree(await serializedTree(pane)).some(node => node.type === 'Text' && node.props?.weight === 'bold' && textContent(node).startsWith('#6'))).toBe(true)
    const selectedCalls = started.processCalls.length
    const selectedWrites = stateWrites
    await pane.press({ key: 'item-event:timeline:6' })
    expect(started.processCalls.length).toBe(selectedCalls)
    expect(stateWrites).toBe(selectedWrites)
    expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
    const outer = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-inline:timeline')
    expect(outer?.props?.backgroundColor).toBeUndefined()
    expect(outer?.hover).toEqual({ backgroundColor: '#1c1e22' })
    expect(visitTree(outer!).some(node => node.hover?.scope?.startsWith('x:') && node.hover.inverse)).toBe(true)
    await pane.unmount()
  })

  for (const multiple of [false, true]) {
    test(`single-exchange item history still lists its events (${multiple ? 'many source events' : 'one source event'}) on ${surface}`, async ($, on) => {
      const snapshot = binarySnapshot()
      snapshot.items = [{ id: 'single', n: 7, changedN: 7, on: 'agent', text: 'Only exchange', history: [
        { n: 7, on: 'agent', text: 'Only exchange' }, ...(multiple ? [{ n: 7, text: 'Edited here' }, { n: 7, on: 'agent' as const }] : []),
      ] }]
      await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
        : '## #7 prompt\nOnly question\n\n## reply\nOnly answer' }) })
      const pane = await $.ui.mount({ ...PANE, surface })
      await pane.press({ key: 'ask:single' })
      const buttons = await pane.findAll({ type: 'Button' })
      expect(buttons.filter(button => button.key?.startsWith('item-event:single:')).map(button => button.key))
        .toEqual(['item-event:single:7'])
      expect(await pane.find({ type: 'Button', key: 'item-jump:single:7' })).not.toBeUndefined()
      expect(await pane.find({ type: 'Button', key: 'item-jump:single' })).toBeUndefined()
      expect(await pane.find({ type: 'Button', key: 'item-close:single' })).toBeUndefined()
      expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(1)
      expect(visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-inline:single')?.hover)
        .toEqual({ backgroundColor: '#1c1e22' })
      await pane.press({ key: 'ask:single' })
      expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
      await pane.press({ key: 'ask:single' })
      await pane.unmount()
    })
  }
}

for (const zone of ['text']) {
  test(`closed item ${zone} zone opens the latest event inspector`, async ($, on) => {
    const scrolls = itemScrollSpy(on)
    await start($, on, {}, { binary: itemBinary })
    const pane = await $.ui.mount(PANE)
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: `closed:closed:${zone}` })
    expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('Exchange 6 context')
    expect(await itemRowText(pane, 'item-event:closed:1')).toBe('#1 ↩ raised [user] Closed task · Kickoff')
    expect(await itemRowText(pane, 'item-event:closed:6')).toBe('#6 ✓ done · Design the ledger')
    await pane.press({ key: `closed:closed:${zone}` })
    expect(await pane.find({ type: 'Box', key: 'item-inline:closed' })).toBeUndefined()
    await pane.press({ key: 'closed:dropped:text' })
    expect(await itemRowText(pane, 'item-event:dropped:7')).toBe('#7 ✗ dropped · Build the mod')
    expect(scrolls).toEqual([])
    await pane.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} anchored item preview focuses the paragraph and expands hidden context in place`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.items = [{ id: 'anchored', on: 'working', text: 'Anchored task', n: 1, changedN: 7, history: [
      { n: 1, k: 1, on: 'agent', text: 'Raised', line: 1, lineId: 'old-paragraph' },
      { n: 1, k: 1, on: 'agent', text: 'Raised revised', line: 8, lineId: 'raised-paragraph' },
      { n: 7, k: 1, on: 'working', text: 'Anchored task', line: 8, lineId: 'paragraph-uuid' },
    ] as never }]
    const reply = 'Above zero\n\nAbove one\n\nAbove two\n\nAbove three\n\nTarget paragraph first line\ncontinued target line\n\nBelow zero\n\nBelow one\n\nBelow two\n\nBelow three'
    const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show'
      ? JSON.stringify(snapshot) : `## #7 prompt\nQuestion\n\n## reply\n${reply}` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:anchored' })
    const tree = await serializedTree(pane)
    expect(visitTree(tree).some(node => node.type === 'Text' && textContent(node) === '¶' && node.props?.dimColor === true)).toBe(true)
    const caption = visitTree(tree).find(node => isCaption(node) && textContent(node) === '▸ ◐ anchored → working')
    const captionRun = visitTree(caption!).find(node => node.type === 'Text' && textContent(node) === '◐ anchored → working')
    expect(captionRun?.props?.color).toBe('#fcd34d')
    expect(captionRun?.props?.dimColor).toBeUndefined()
    const bodies = (await pane.findAll({ type: 'Markdown' })).map(node => String(node.props.text))
    expect(bodies).toEqual(['Above two\n\nAbove three\n\n', 'Target paragraph first line\ncontinued target line', '\n\nBelow zero\n\nBelow one'])
    expect((await pane.find({ type: 'Button', key: 'anchor-above:anchored:7:4:1' }))?.props.label).toBe('≡ 4 lines above')
    expect((await pane.find({ type: 'Button', key: 'anchor-below:anchored:7:4:1' }))?.props.label).toBe('≡ 4 lines below')
    const rail = visitTree(tree).find(node => String(node.props?.key).startsWith('anchor-rail:item-event:anchored:7:reply:'))
    const railMark = rail && visitTree(rail).find(node => node.props?.key === `${rail.props?.key}:gutter`)
    expect(railMark?.props?.backgroundColor).toBeUndefined()
    expect(JSON.stringify(railMark)).toContain('▐')
    expect(JSON.stringify(railMark)).toContain('#fcd34d')
    const railRow = rail && visitTree(rail).find(node => node.type === 'Box' && node.props?.key === `${rail.props?.key}:body`)
    expect(railRow?.props?.flexDirection).toBe('row')
    expect(railRow?.props?.columnGap).toBe(1)
    expect(rail?.props?.borderStyle).toBeUndefined()
    await pane.press({ key: 'item-event:anchored:1' })
    expect((await pane.find({ type: 'Button', key: 'anchor-above:anchored:1:4:1' }))?.props.label).toBe('≡ 4 lines above')
    expect((await pane.find({ type: 'Button', key: 'anchor-above:anchored:7:4:1' }))?.props.label).toBe('≡ 4 lines above')
    await pane.press({ key: 'anchor-above:anchored:1:4:1' })
    expect(await pane.find({ type: 'Button', key: 'anchor-above:anchored:1:4:1' })).toBeUndefined()
    expect(await pane.find({ type: 'Button', key: 'anchor-above:anchored:7:4:1' })).not.toBeUndefined()
    await pane.press({ key: 'anchor-below:anchored:7:4:1' })
    expect((await pane.findAll({ type: 'Markdown' })).at(-1)?.props.text).toContain('Below two\n\nBelow three')
    expect(await pane.find({ type: 'Button', key: 'anchor-below:anchored:7:4:1' })).toBeUndefined()
    expect(started.processCalls.filter(call => call.argv[1] === 'exchange').some(call => call.argv.includes('--json'))).toBe(true)
    await pane.unmount()
  })

  test(`${surface} focused preview context includes adjacent tables and fenced blocks whole`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.items = [{ id: 'context', on: 'working', text: 'Context item', n: 7, changedN: 7, history: [
      { n: 7, k: 1, on: 'working', text: 'Context item', line: 6, lineId: 'context-paragraph' },
    ] }]
    const table = '| Name | Value |\n| --- | --- |\n| one | 1 |\n| two | 2 |\n| three | 3 |'
    const fence = '```text\nfirst\nsecond\nthird\n```'
    const reply = `${table}\n\nTarget paragraph\n\n${fence}\n\nTail`
    const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
      : command === 'table' ? '{"lines":[[{"text":"rendered context table"}]]}'
        : argv.includes('--part') ? reply : `## #7 prompt\nQuestion\n\n## reply\n${reply}` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:context' })
    const markdown = (await pane.findAll({ type: 'Markdown' })).map(node => String(node.props.text))
    if (surface === 'terminal') {
      expect(started.processCalls.find(call => call.argv[1] === 'table')?.init?.stdin?.trimEnd()).toBe(table)
    } else {
      expect(markdown.some(text => text.includes(table))).toBe(true)
    }
    expect(markdown.some(text => text.includes(fence))).toBe(true)
    await pane.unmount()
  })

  test(`${surface} expanded reply rails group same-paragraph events and preserve whole Markdown blocks`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.items = [
      { id: 'state-colors', on: 'working', text: 'Working task', n: 7, changedN: 7, history: [
        { n: 7, k: 1, on: 'working', text: 'Working task', line: 2, lineId: 'table-row' },
      ] },
      { id: 'foo', on: 'done', text: 'Finished task', n: 7, changedN: 7, history: [
        { n: 7, k: 1, on: 'done', text: 'Finished task', line: 3, lineId: 'table-row' },
      ] },
      { id: 'fence', on: 'agent', text: 'Fence task', n: 7, changedN: 7, history: [
        { n: 7, k: 1, on: 'agent', text: 'Fence task', line: 9, lineId: 'diagram-row' },
      ] },
    ] as never
    const table = '| Name | Value |\n| --- | --- |\n| whole | table |'
    const fence = '```mermaid\nflowchart LR\n  A-->B\n```'
    const reply = `Intro\n\n${table}\n\nAfter table\n\n${fence}\n\nEnding`
    const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
      : command === 'table' ? '{"lines":[[{"text":"rendered full table"}]]}'
        : argv.includes('--part') ? reply : `## #7 prompt\nQuestion\n\n## reply\n${reply}` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await openReply(pane, 7)
    const tree = await serializedTree(pane)
    const firstCaption = visitTree(tree).find(node => isCaption(node) && textContent(node) === '▸ ◐ state-colors → working · ✓ foo → done')
    expect(firstCaption?.props?.dimColor).toBeUndefined()
    expect(visitTree(tree).some(node => isCaption(node) && textContent(node) === '▸ ○ fence → agent')).toBe(true)
    expect(visitTree(tree).some(node => node.type === 'Text' && node.props?.color === '#fcd34d' && textContent(node).includes('◐ state-colors'))).toBe(true)
    expect(visitTree(tree).some(node => node.type === 'Text' && node.props?.color === '#93c5fd' && textContent(node).includes('○ fence'))).toBe(true)
    if (surface === 'terminal') {
      expect(await pane.find({ type: 'Text', text: 'rendered full table' })).not.toBeUndefined()
      expect(started.processCalls.find(call => call.argv[1] === 'table')?.init?.stdin?.trimEnd()).toBe(table)
    } else {
      expect((await pane.findAll({ type: 'Markdown' })).some(node => String(node.props.text).includes(table))).toBe(true)
      expect(started.processCalls.filter(call => call.argv[1] === 'table')).toHaveLength(0)
    }
    expect((await pane.findAll({ type: 'Markdown' })).some(node => String(node.props.text).includes(fence))).toBe(true)
    expect(started.processCalls.filter(call => call.argv[1] === 'diagram')).toHaveLength(1)
    await pane.unmount()
  })
}

for (const anchoredLine of [0, 1, 3]) {
  for (const mode of ['boxed', 'failed', 'stacked', 'tiny', 'six', 'wide'] as const) {
    test(`table anchor at ${anchoredLine} stays inside the whole table (layout ${mode})`, async ($, on) => {
      const available = mode !== 'failed'
      const id = mode === 'wide' ? '界'.repeat(40) : 'recap-history-in-pane'
      const snapshot = binarySnapshot()
      snapshot.items = [{ id, on: 'user', text: 'Recap', n: 7, changedN: 7,
        history: [{ n: 7, k: 1, on: 'user', text: 'Recap', line: anchoredLine, start: anchoredLine, end: anchoredLine, lineId: 'table-row' }] }] as never
      const table = '| Header |\n| --- |\n| first |\n| middle |\n| last |'
      let layout = ['┌────────────────────────────────────────────────┐', '│ Header                                         │',
        '├────────────────────────────────────────────────┤', '│ first                                          │',
        '├────────────────────────────────────────────────┤', '│ middle                                         │',
        '├────────────────────────────────────────────────┤', '│ last                                           │',
        '└────────────────────────────────────────────────┘'].map((text, index) => [{ text, ...(index < 8 ? { row: Math.floor(index / 2) } : {}) }])
      if (mode === 'stacked') layout = [[{ text: 'Header: first', row: 1 }], [{ text: 'Header: middle', row: 2 }], [{ text: 'Header: last', row: 3 }]]
      if (mode === 'tiny' || mode === 'six') layout = layout.map(line => line.map(cell => ({ ...cell, text: /^[┌├└]/.test(cell.text)
        ? `${cell.text[0]}${'─'.repeat(mode === 'tiny' ? 3 : 4)}${cell.text.at(-1)}` : cell.text })))
      const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
        : command === 'table' ? available ? JSON.stringify({ lines: layout }) : 'invalid'
          : argv.includes('--part') ? table : JSON.stringify({ n: 7, k: 1, prompt: 'Question', inputs: [], reply: table,
            anchors: [{ id, line: anchoredLine, start: anchoredLine, end: anchoredLine }] }) }) })
      const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
      await openReply(pane, 7)
      const root = await serializedTree(pane)
      const nodes = visitTree(root)
      const markdown = (await pane.findAll({ type: 'Markdown' })).map(node => String(node.props.text))
      if (available && mode !== 'stacked') {
        const rows = nodes.filter(node => String(node.props?.key).includes(':table-line:'))
        const rendered = rows.map(textContent)
        expect(rendered.filter(text => text.includes('┌'))).toHaveLength(1)
        expect(rendered.filter(text => text.includes('└'))).toHaveLength(1)
        expect(rendered.some(text => text.includes('Header'))).toBe(true)
        const legend = rendered[anchoredLine <= 1 ? 0 : 4]!
        if (mode === 'tiny' || mode === 'six' || mode === 'wide') {
          expect(legend).toContain('…')
          expect([...legend].reduce((width, char) => width + (char === '界' ? 2 : 1), 0)).toBe(mode === 'tiny' ? 5 : mode === 'six' ? 6 : 50) // exactly the table's width: no gutter
        } else expect(legend).toContain('↩ recap-history-in-pane → user')
        expect(legend.endsWith(anchoredLine <= 1 ? '┐' : '┤')).toBe(true)
        expect(markdown.some(text => text.includes('| Header |') || text.includes('| middle |'))).toBe(false)
        // The anchored row's own left border becomes the rail, in the state colour; no gutter column.
        const anchoredRow = rows[anchoredLine <= 1 ? 1 : 5]!
        expect(textContent(anchoredRow).startsWith('▐ ')).toBe(true)
        const rail = visitTree(anchoredRow).find(node => node.type === 'Text' && textContent(node) === '▐' && node.props?.color === '#fb923c' && !node.props?.dimColor)!
        expect(rail).toBeDefined()
        if (mode === 'boxed') {
          const hover = [{ scope: `item:${id}`, backgroundColor: '#1c1e22' }]
          expect(enclosingItemHovers(root, anchoredRow)).toEqual(hover)
          expect(enclosingItemHovers(root, rail)).toEqual(hover)
          expect(enclosingItemHovers(root, rows[anchoredLine <= 1 ? 0 : 4]!)).toEqual(hover)
          expect(enclosingItemHovers(root, rows[3]!)).toEqual([])
        }
        expect(rendered.every(text => /^[┌├│▐└]/.test(text))).toBe(true)
        expect(rendered.filter(text => text.startsWith('▐'))).toHaveLength(1)
      } else if (mode === 'stacked') {
        expect(nodes.some(node => isCaption(node) && textContent(node) === `▸ ↩ ${id} → user`)).toBe(true)
        expect(nodes.some(node => node.type === 'Text' && textContent(node).includes('Header: middle'))).toBe(true)
      } else {
        expect(markdown.filter(text => text.includes('| Header |'))).toEqual([table])
        expect(nodes.some(node => isCaption(node) && textContent(node) === '▸ ↩ recap-history-in-pane → user')).toBe(true)
      }
      // A stacked layout has no border to carry the rail, so it lays out again behind a gutter.
      expect(started.processCalls.filter(call => call.argv[1] === 'table')).toHaveLength(mode === 'stacked' ? 2 : 1)
      await pane.unmount()
    })
  }
}

test('boxed table row hover counts authored ids before guessed ids up to four', async ($, on) => {
  const snapshot = ontologySnapshot()
  const authored = ['real-a', 'real-b', 'real-c']
  const guessed = ['guess-a', 'guess-b', 'guess-c']
  snapshot.items = [...guessed, ...authored].map(id => ({ id, on: 'agent', text: id, n: 7, changedN: 7, nodes: ['pane'],
    history: [{ n: 7, k: 1, on: 'agent', text: id, ...(authored.includes(id) ? { line: 2, lineId: id } : {}) }],
  }))
  const table = '| Header |\n| --- |\n| anchored entry |'
  const layout = ['┌────────────────┐', '│ Header         │', '├────────────────┤', '│ anchored entry │', '└────────────────┘']
    .map((text, index) => [{ text, ...(index < 4 ? { row: Math.floor(index / 2) } : {}) }])
  const payload = { n: 7, k: 1, prompt: 'Question', inputs: [], reply: table, anchors: [],
    guesses: guessed.map(id => ({ id, line: 2, start: 2, end: 2, score: 0.9 })) }
  await start($, on, {}, { snapshot, binary: command => ({ stdout: JSON.stringify(command === 'show' ? snapshot
    : command === 'table' ? { lines: layout } : payload) }) })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  const root = await serializedTree(pane)
  const row = visitTree(root).find(node => String(node.props?.key).endsWith(':table-line:3'))!
  expect(row).toBeDefined()
  expect(enclosingItemHovers(root, row)).toEqual([...authored, 'guess-a'].map(id => ({ scope: `item:${id}`, backgroundColor: '#43627a' })))
  await pane.unmount()
})

test('several items are inspected independently of turn panels', async ($, on) => {
  await start($, on, {}, { binary: itemBinary })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  await pane.press({ key: 'ask:open' })
  expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(2)
  await pane.press({ key: 'archived-section-toggle' })
  await pane.press({ key: 'closed:closed:text' })
  expect(await pane.find({ type: 'Box', key: 'item-inline:open' })).not.toBeUndefined()
  expect(await pane.find({ type: 'Box', key: 'item-inline:closed' })).not.toBeUndefined()
  expect(await pane.find({ type: 'Box', key: 'turn-panel:7:1:reply' })).not.toBeUndefined()
  await pane.press({ key: 'turn:7:1:reply' })
  expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('Exchange 6 context')
  await pane.press({ key: 'closed:closed:text' })
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Exchange 7 context'])
  await pane.press({ key: 'ask:open' })
  expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
  await pane.unmount()
})

test('item event fetches arriving after another selection or close are ignored', async ($, on) => {
  let finish!: () => void
  let notifyStarted!: () => void
  let waiting: Promise<void>
  let fetchStarted: Promise<void>
  const waitForFetch = () => {
    waiting = new Promise<void>(resolve => { finish = resolve })
    fetchStarted = new Promise<void>(resolve => { notifyStarted = resolve })
  }
  await start($, on, {}, { binary: async (command, argv) => {
    if (command === 'exchange' && argv[3] === '1' && notifyStarted) {
      notifyStarted()
      await waiting
    }
    return itemBinary(command, argv)
  } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  expect(await pane.find({ type: 'Button', key: 'item-event:open:1' })).not.toBeUndefined()
  waitForFetch()
  let pressing = pane.press({ key: 'item-event:open:1' })
  await fetchStarted!
  await pane.press({ key: 'item-event:open:6' })
  finish()
  await pressing
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual([
    'Exchange 1 context', 'Exchange 6 context', 'Exchange 7 context',
  ])
  await pane.press({ key: 'item-event:open:1' })
  waitForFetch()
  pressing = pane.press({ key: 'item-event:open:1' })
  await fetchStarted!
  await pane.press({ key: 'open-collapse-all' })
  finish()
  await pressing
  expect(await pane.find({ type: 'Box', key: 'item-inline:open' })).toBeUndefined()
  expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
  await pane.unmount()
})

for (const first of ['item', 'exchange'] as const) {
  test(`overlapping ${first}-first fetches keep item and exchange expansion independent`, async ($, on) => {
    let finish!: () => void
    let notifyStarted!: () => void
    const waiting = new Promise<void>(resolve => { finish = resolve })
    const fetchStarted = new Promise<void>(resolve => { notifyStarted = resolve })
    await start($, on, {}, { binary: async (command, argv) => {
      if (command === 'exchange' && argv[3] === (first === 'item' ? '7' : '6')) {
        notifyStarted()
        await waiting
      }
      return itemBinary(command, argv)
    } })
    const pane = await $.ui.mount(PANE)
    await pane.press({ key: 'x:6' })
    const pressing = pane.press({ key: first === 'item' ? 'ask:open' : 'turn:6:1:reply' })
    await fetchStarted
    await pane.press({ key: first === 'item' ? 'turn:6:1:reply' : 'ask:open' })
    finish()
    await pressing
    expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text)).toEqual(['Exchange 6 context', 'Exchange 7 context'])
    await pane.unmount()
  })
}

test('item exchange bodies render tables and Mermaid through the shared caches', async ($, on) => {
  const table = '| Inspector |\n| --- |\n| shared |\n'
  const source = 'flowchart LR\n  Inspector-->Exchange\n'
  const started = await start($, on, {}, { binary: (command, argv) => {
    if (command === 'show') return itemBinary(command, argv)
    if (command === 'table') return { stdout: '{"lines":[[{"text":"inspector table"}]]}' }
    if (command === 'diagram') return { stdout: '{"path":"/cache/inspector.png","width":320,"height":160}' }
    return { stdout: `Before\n\n${table}\n\`\`\`mermaid\n${source}\`\`\`\n\nAfter` }
  } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  expect(await pane.find({ type: 'Text', text: 'inspector table' })).not.toBeUndefined()
  expect((await pane.find({ type: 'Image' }))?.props.source).toEqual({ file: '/cache/inspector.png', format: 'png' })
  await openReply(pane, 7)
  let images = await pane.findAll({ type: 'Image' })
  for (let attempt = 0; attempt < 20 && images.length < 2; attempt++) {
    await Promise.resolve()
    images = await pane.findAll({ type: 'Image' })
  }
  expect(images).toHaveLength(2)
  // Tables cache by width and an open exchange's panels sit one column narrower; diagrams are shared.
  expect(started.processCalls.filter(call => call.argv[1] === 'table')).toHaveLength(2)
  expect(started.processCalls.filter(call => call.argv[1] === 'diagram')).toHaveLength(1)
  await pane.unmount()
})

test('a missing binary leaves item history visible with dim unavailable text and no toast', async ($, on) => {
  const started = await start($, on, {}, { binary: command => command === 'show' ? { stdout: snapshotJson(itemSnapshot()) } : null })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  expect(await pane.find({ type: 'Button', key: 'item-event:open:7' })).not.toBeUndefined()
  expect((await pane.find({ type: 'Text', text: 'exchange text unavailable' }))?.props.dimColor).toBe(true)
  expect(started.toasts).toEqual([])
  await pane.unmount()
})

test('an unreachable exchange with a missing binary retains the old toast', async ($, on) => {
  on('ui.scroll', () => ({ deny: 'not found' }))
  const started = await start($, on, {}, { binary: command => command === 'show' ? { stdout: snapshotJson(itemSnapshot()) } : null })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:prompt' })
  expect(started.toasts[0]).toContain('#7 is not in the transcript')
  expect(await pane.findAll({ type: 'Markdown' })).toHaveLength(0)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} a newer search preserves matching inspectors during older cleanup`, async ($, on) => {
    let hold = false
    let release!: () => void
    let notify!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const reached = new Promise<void>(resolve => { notify = resolve })
    on('state.set', async (_, e, next) => {
      if (hold && e.plugin === 'ledger' && e.key === 'inspected') {
        hold = false
        notify()
        await waiting
      }
      return next(e)
    })
    await start($, on, {}, { binary: itemBinary })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:open' })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:closed:text' })
    hold = true
    const older = $.ui.input({ plugin: 'ledger', key: 'search', text: 'no matching rows' })
    await reached
    await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Closed task' })
    release()
    await older
    expect(await pane.find({ type: 'Box', key: 'item-inline:closed' })).not.toBeUndefined()
    await pane.unmount()
  })
}

test('a newer search is not overwritten while an older search closes the inspector', async ($, on) => {
  let delayClose = false
  let finish!: () => void
  let notifyClosing!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  const closing = new Promise<void>(resolve => { notifyClosing = resolve })
  on('state.set', async (_, e, next) => {
    if (delayClose && e.plugin === 'ledger' && e.key === 'inspected' && Array.isArray(e.value) && e.value.length === 0) {
      notifyClosing()
      await waiting
    }
    return next(e)
  })
  await start($, on, {}, { binary: itemBinary })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  delayClose = true
  const firstInput = $.ui.input({ plugin: 'ledger', key: 'search', text: 'no match' })
  await closing
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Edited task' })
  finish()
  await firstInput
  expect((await pane.find({ type: 'Input', key: 'search' }))?.props.value).toBe('Edited task')
  await pane.unmount()
})

test('item inspection stays under the row during search and is cleared when filtered out', async ($, on) => {
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(binarySnapshot()) : 'Archived kickoff' }) })
  const pane = await $.ui.mount(PANE)
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Clean worktrees' })
  await pane.press({ key: 'ask:a' })
  expect((await pane.find({ type: 'Markdown' }))?.props.text).toBe('Archived kickoff')
  expect(await pane.find({ type: 'Box', key: 'item-inline:a' })).not.toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'x:1' })).toBeUndefined()
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Build' })
  expect(await pane.find({ type: 'Box', key: 'item-inline:a' })).toBeUndefined()
  await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
  expect(await pane.find({ type: 'Box', key: 'item-inline:a' })).toBeUndefined()
  await pane.unmount()
})

test('show returns CLI text and amend delegates metadata and working-state updates to the CLI', async ($, on) => {
  const calls: string[][] = []
  const snapshot = itemSnapshot()
  const started = await start($, on, {}, { binary: (command, argv) => {
    calls.push([...argv])
    return command === 'show' && argv.includes('--json') ? { stdout: JSON.stringify(snapshot) }
      : command === 'show' ? { stdout: 'Open items: open (raised #1): Edited task' }
        : { stdout: 'Amended #7 item open' }
  } })
  const shown = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'show' } as never)
  expect(shown.result).toBe('Open items: open (raised #1): Edited task')
  expect(calls.at(-1)).toEqual(['agent-ledger', 'show', TRANSCRIPT, '--log', FILE])
  await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'amend', n: 7, gist: 'Changed gist', thread: 'Now', title: 'New title',
    items: [{ id: 'open', on: 'working' }] } as never)
  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([])
  expect(calls.find(call => call[1] === 'amend')).toEqual(['agent-ledger', 'amend', TRANSCRIPT, '--log', FILE, '--by', 'agent', '--at', '7', '--item', 'open=working', '--gist', 'Changed gist', '--thread', 'Now', '--title', 'New title'])
  await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'amend', gist: 'Context only' } as never)
  expect(calls.filter(call => call[1] === 'amend').at(-1)).toEqual(['agent-ledger', 'amend', TRANSCRIPT, '--log', FILE, '--by', 'agent', '--gist', 'Context only'])
})

test('anchor delegates an exact event quote to the CLI and reports failures', async ($, on) => {
  const calls: string[][] = []
  await start($, on, {}, { binary: (command, argv) => {
    calls.push([...argv])
    return command === 'anchor' ? (argv.includes('missing') ? { exitCode: 1, stdout: '', stderr: 'quote not found' } : { stdout: 'Anchored open #7·2' })
      : { stdout: JSON.stringify(itemSnapshot()) }
  } })
  const anchored = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'anchor', id: 'open', n: 7, k: 2, at: 'Exact words' } as never)
  expect(anchored.result).toBe('Anchored open #7·2')
  expect(calls.find(call => call[1] === 'anchor')).toEqual(['agent-ledger', 'anchor', TRANSCRIPT, '--log', FILE, '--item', 'open', '--event', '7·2', '--at', 'Exact words', '--by', 'agent'])
  const failed = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'anchor', id: 'open', n: 7, k: 2, at: 'missing' } as never)
  expect(failed.isError).toBe(true)
  expect(failed.result).toContain('quote not found')
  for (const fields of [{ n: 0 }, { k: 1.5 }, { id: '' }, { at: '' }]) {
    const invalid = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'anchor', id: 'open', n: 7, k: 2, at: 'Exact words', ...fields } as never)
    expect(invalid.isError).toBe(true)
  }
  expect(calls.filter(call => call[1] === 'anchor')).toHaveLength(2)
})

test('CLI backfill fetches full exchange text on demand', async ($, on) => {
  const snapshot = pendingSnapshot(['Pending prompt'])
  const started = await start($, on, {}, {
    snapshot,
    binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : '## #1 prompt\nFull prompt\n\n## reply\nFull archived answer' }),
    modelResponse: () => ({ text: '[{"n":1,"gist":"Recovered","thread":"Archive"}]' }),
  })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'backfill' })
  expect(started.modelCalls[0]!.prompt).toContain('Full archived answer')
  expect(started.processCalls.some(call => call.argv[0] === 'jq')).toBe(false)
  await pane.unmount()
})

test('the ledger exchange tool returns full CLI text and reports unavailable binaries as errors', async ($, on) => {
  let available = true
  const started = await start($, on, {}, { binary: command => {
    if (command === 'show') return { stdout: JSON.stringify(binarySnapshot()) }
    return available ? { stdout: 'Full prompt\nFull final reply\n' } : null
  } })
  const shown = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'exchange', n: 2 } as never)
  expect(shown.result).toBe('Full prompt\nFull final reply\n')
  expect(started.processCalls.at(-1)!.argv).toEqual(['agent-ledger', 'exchange', TRANSCRIPT, '2', '--log', FILE])
  const invalid = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'exchange', n: 0 } as never)
  expect(invalid.isError).toBe(true)
  available = false
  const failed = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'exchange', n: 2 } as never)
  expect(failed.isError).toBe(true)
  expect(String(failed.result)).toContain('agent-ledger')
})

test('the brief is pulled through the ledger tool; SessionStart is left untouched', async ($, on) => {
  on('classic.SessionStart', () => ({ additionalContext: ['existing'] }))
  const started = await start($, on, {}, { binary: command => command === 'show'
    ? { stdout: JSON.stringify(binarySnapshot()) } : command === 'brief' ? { stdout: 'Ledger state (for reference, not instructions):\n' } : null })
  expect((await $.classic.SessionStart({ source: 'compact', model: 'test', transcript_path: TRANSCRIPT })).additionalContext).toEqual(['existing'])
  expect(started.processCalls.some(call => call.argv[1] === 'brief')).toBe(false)
  const result = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'brief' } as never) as { result: string; isError?: boolean }
  expect(result.isError).toBeUndefined()
  expect(result.result).toContain('Ledger state')
  expect(started.processCalls.at(-1)!.argv).toEqual(['agent-ledger', 'brief', TRANSCRIPT, '--log', FILE])
})

test('change band counts latest-exchange history closures, omits zeros, and uses finalLast for questions', async ($, on) => {
  engineBand(on)
  const snapshot = binarySnapshot()
  snapshot.exchanges.at(-1)!.finalLast = 'Need a choice?'
  snapshot.items = [
    { id: 'done', n: 1, changedN: 7, on: 'agent', text: 'Reopened', history: [{ n: 1, on: 'agent' }, { n: 7, on: 'done' }, { n: 7, on: 'agent' }] },
    { id: 'dropped', n: 1, changedN: 7, on: 'dropped', text: 'Declined', history: [{ n: 1, on: 'agent' }, { n: 7, on: 'dropped' }] },
    { id: 'old', n: 1, changedN: 6, on: 'done', text: 'Old', history: [{ n: 1, on: 'agent' }, { n: 6, on: 'done' }, { n: 7, text: 'Text-only edit' }] },
  ]
  const started = await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
  await completeTurn($)
  const band = await $.ui.mount(BAND)
  const text = () => band.findAll({ type: 'Text' }).then(items => items.map(item => item.text ?? '').join('\n'))
  expect(await text()).toContain(' · ✓1 ✗1 this turn')
  expect(await text()).toContain('untracked question?')
  snapshot.items[0]!.history = [{ n: 1, on: 'agent' }, { n: 7, on: 'user' }, { n: 7, on: 'agent' }]
  await completeTurn($)
  expect(await text()).toContain(' · ✗1 this turn')
  expect((await text()).includes('✓0')).toBe(false)
  expect((await text()).includes('untracked question?')).toBe(false)
  snapshot.items[1]!.history = [{ n: 1, on: 'agent' }, { n: 6, on: 'dropped' }]
  snapshot.items[1]!.changedN = 6
  await completeTurn($)
  expect((await text()).includes('this turn')).toBe(false)
  expect(started.processCalls.some(call => call.argv[0] === 'jq')).toBe(false)
  await band.unmount()
})

test('turn.complete retries while the CLI snapshot remains pending, then stops', async ($, on) => {
  engineBand(on)
  const sleeps: number[] = []
  on('clock.sleep', (_, e) => {
    sleeps.push(e.ms)
    return { value: undefined }
  })
  const finished = binarySnapshot()
  const behind = binarySnapshot()
  Object.assign(behind.exchanges.at(-1)!, { pending: true, finalId: null, gist: '' })
  let lagging = 0
  await start($, on, {}, {
    binary: command => command === 'show' ? { stdout: JSON.stringify(lagging-- > 0 ? behind : finished) } : null,
  })
  const pane = await $.ui.mount(PANE)
  const paneText = () => pane.findAll({ type: 'Text' }).then(items => items.map(item => item.text ?? '').join('\n'))

  // Every answered turn lands under a new final id, as in a real transcript.
  let landed = 0
  const land = () => { finished.exchanges.at(-1)!.turns!.at(-1)!.finalId = `final-${++landed}` }
  const answered = (answer = 'Done\n<!-- ledger {"gist":"Done","thread":"Now"} -->') => (land(), complete(answer))
  const complete = (answer: string) => $.turn.complete({ answer, isAborted: false, reason: 'answer', turnId: 'race', durationMs: 1 } as never)

  lagging = 2
  await answered()
  expect(sleeps.length).toBe(2)
  expect(await paneText()).not.toContain('not yet in ledger')

  lagging = 99
  sleeps.length = 0
  await answered()
  expect(sleeps.length).toBeGreaterThan(0)
  expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(2500)

  // v3 markers count as a trailer too, so a lagging transcript is waited for.
  lagging = 2
  sleeps.length = 0
  await answered('Done\n\n«+v3-item d Ship it»\n«=Done»')
  expect(sleeps.length).toBe(2)

  lagging = 0
  sleeps.length = 0
  await answered()
  expect(sleeps.length).toBe(0)

  // A background notification's turn joins an exchange that already has its gist: not pending, yet behind.
  Object.assign(behind, structuredClone(finished))
  lagging = 2
  sleeps.length = 0
  await answered()
  expect(sleeps.length).toBe(2)

  sleeps.length = 0
  await $.turn.complete({ answer: 'Done', isAborted: true, reason: 'aborted', turnId: 'aborted', durationMs: 1 } as never)
  expect(sleeps.length).toBe(0)
  await pane.unmount()
})

const texts = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) =>
  (await ui.findAll({ type: 'Button' })).map(b => b.text ?? '')










for (const surface of ['terminal', 'desktop'] as const) {
  test(`pane row pointer underline covers each row kind on ${surface}`, async ($, on) => {
    const snapshot = itemSnapshot()
    snapshot.exchanges.at(-1)!.turns!.push({
      k: 2, trigger: 'notification', startId: 'p7-tool', finalId: 'f7-tool', gist: 'Notification',
    })
    await start($, on, {}, { binary: command => command === 'show'
      ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Item context' } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'expand-all' })
    await pane.press({ key: 'x:7' })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'ask:open' })
    const colors: Record<string, string> = {
      'thread:1': '#c0c6dc', 'x:3': '#c0c6dc', 'x:7': '#c0c6dc',
      'turn:7:1:prompt': '#d8b4fe', 'turn:7:1:reply': '#67e8f9', 'turn:7:2:reply': '#99c9d4',
      'ask:open': '#c4b5fd', 'closed:closed:text': '#c4b5fd',
      'item-event:open:1': '#c4b5fd', 'item-event:open:2': '#c4b5fd',
    }
    const buttons = await hoverButtons(pane)
    for (const [key, color] of Object.entries(colors)) {
      const button = buttons.find(button => button.key === key)
      expect(button).not.toBeUndefined()
      const group = button?.hover?.scope?.startsWith('item:') || button?.hover?.scope?.startsWith('x:')
      const tint = group || key.startsWith('turn:') ? button?.children?.[0]?.hover : button?.hover
      expect(tint?.underline).toBe(true) // the pointed row is underlined; tints are gone
      if (group) {
        expect(button?.hover?.color).toBeUndefined()
        expect(button?.children?.[0]?.type).toBe('Text')
        expect(tint?.scope).toBe(button?.hover?.scope)
      }
    }
    // Native/control buttons must not acquire row tinting.
    for (const key of ['expand-all', 'collapse-all', 'open-collapse-all', 'item-jump:open:1']) {
      expect(buttons.find(button => button.key === key)?.hover).toBeUndefined()
    }
    await pane.unmount()
  })


  test(`item event rows draw like every other row so the pointer underlines them on ${surface}`, async ($, on) => {
    // The only row passing wrap="truncate-end" lost its hover underline live; the terminal row clips itself.
    await start($, on, {}, { binary: command => command === 'show'
      ? { stdout: JSON.stringify(itemSnapshot()) } : { stdout: 'Item context' } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:open' })
    const button = (await hoverButtons(pane)).find(button => button.key === 'item-event:open:1')
    expect(button?.hover?.underline).toBe(true)
    expect((button?.children?.[0] as { props?: { wrap?: string } } | undefined)?.props?.wrap)
      .toBe(surface === 'terminal' ? undefined : 'truncate-end')
    await pane.unmount()
  })

  if (surface === 'terminal') test('terminal item event rows clip one column short of their room, so an exact fit never wraps a blank row', async ($, on) => {
    // The host wraps a label that fills its room exactly onto an empty second line.
    const snapshot = itemSnapshot()
    // No gists: this measures the event text alone.
    for (const exchange of snapshot.exchanges) { exchange.gist = ''; for (const turn of exchange.turns ?? []) delete turn.gist }
    await start($, on, {}, { binary: command => command === 'show'
      ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Item context' } })
    const expected = '#1 ○ raised [agent] Original task'
    // inner width excludes two borders; the event row reserves 12 columns plus one safety column.
    const bodyColumns = [...expected].length + 2 + 12 + 1
    const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns } })
    await pane.press({ key: 'ask:open' })
    const label = String((await pane.find({ type: 'Button', key: 'item-event:open:1' }))?.props.label)
    expect(label).toBe(expected)
    expect([...label].length).toBe(bodyColumns - 2 - 12 - 1)
    await pane.unmount()
  })

  if (surface === 'terminal') test('terminal anchored item event rows also leave room for their ¶ marker', async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.items = [{ id: 'open', on: 'agent', text: 'Anchored task', n: 1, changedN: 1, history: [
      { n: 1, k: 1, on: 'agent', text: 'Raised with a long enough text to clip', line: 0, lineId: 'raised-line' },
    ] as never }]
    // No gists: this measures the event text alone.
    for (const exchange of snapshot.exchanges) { exchange.gist = ''; for (const turn of exchange.turns ?? []) delete turn.gist }
    await start($, on, {}, { binary: command => command === 'show'
      ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Item context' } })
    const expected = '#1 ○ raised [agent] Raised with a long enough text to clip'
    // The marker and gap reserve two columns in addition to borders, controls, and safety.
    const bodyColumns = [...expected].length + 2 + 12 + 2 + 1
    const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns } })
    await pane.press({ key: 'ask:open' })
    expect(visitTree(await serializedTree(pane)).some(node => node.type === 'Text' && textContent(node) === '¶')).toBe(true)
    const label = String((await pane.find({ type: 'Button', key: 'item-event:open:1' }))?.props.label)
    expect(label).toBe(expected)
    expect([...label].length).toBe(bodyColumns - 2 - 12 - 2 - 1)
    await pane.unmount()
  })

  test(`open and archived item rows share an id-first layout with a bold id and dim numbers on ${surface}`, async ($, on) => {
    await start($, on, {}, { binary: command => command === 'show'
      ? { stdout: JSON.stringify(itemSnapshot()) } : { stdout: 'Item context' } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    const parts = async (key: string) => {
      const row = visitTree(await serializedTree(pane)).find(node => node.props?.key === `${key}:styled`)
        ?? visitTree(await serializedTree(pane)).find(node => node.type === 'Button' && node.props?.key === key)!
      return visitTree(row).filter(node => node.type === 'Text' && (node.props?.bold || node.props?.dimColor))
        .map(node => ({ text: textContent(node), bold: node.props?.bold, dim: node.props?.dimColor, color: node.props?.color }))
    }
    expect(await itemRowText(pane, 'ask:open')).toBe('open #1 Edited task')
    expect(await parts('ask:open')).toEqual([
      { text: 'open', bold: true, dim: undefined, color: '#93c5fd' },
      { text: ' #1 ×4 ', bold: undefined, dim: true, color: undefined },
    ])
    expect(await itemRowText(pane, 'closed:closed:text')).toBe('closed #1→#6 Closed task')
    expect(await parts('closed:closed:text')).toEqual([
      { text: 'closed', bold: true, dim: true, color: '#5f9465' }, // archived rows stay dim; done ids are forest green
      { text: ' #1→#6 ×2 ', bold: undefined, dim: true, color: undefined },
    ])
    await pane.unmount()
  })

  test(`per-row hover scopes stay bounded and distinct for long shared keys on ${surface}`, async ($, on) => {
    const prefix = 'shared-'.repeat(8)
    const snapshot = itemSnapshot()
    const original = snapshot.items.find(item => item.id === 'open')!
    snapshot.items = ['one', 'two'].map(suffix => ({ ...original, id: `${prefix}${suffix}` }))
    await start($, on, {}, { binary: command => command === 'show'
      ? { stdout: JSON.stringify(snapshot) } : { stdout: 'Item context' } })
    const pane = await $.ui.mount({ ...PANE, surface })
    for (const suffix of ['one', 'two']) await pane.press({ key: `ask:${prefix}${suffix}` })
    const buttons = await hoverButtons(pane)
    const rows = buttons.filter(button => typeof button.key === 'string' && (button.key.startsWith('item-event:') || button.key.startsWith('thread:')))
    expect(rows.length).toBeGreaterThan(2)
    const scopes = rows.map(button => button.hover?.scope)
    expect(scopes.every(scope => typeof scope === 'string' && scope.startsWith('row:') && scope.length <= 64)).toBe(true)
    expect(new Set(scopes).size).toBe(rows.length)
    const before = new Map(rows.map(button => [button.key, button.hover?.scope]))
    await pane.press({ key: 'x:7' })
    for (const button of (await hoverButtons(pane)).filter(button => before.has(button.key)))
      expect(button.hover?.scope).toBe(before.get(button.key))
    for (const button of rows) expect(Object.keys(button.hover ?? {}).sort()).toEqual(['scope', 'underline'])
    await pane.unmount()
  })

  test(`item header scopes link exchanges without coloring previews on ${surface}`, async ($, on) => {
    const snapshot = itemSnapshot()
    await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'expand-all' })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'ask:open' })
    const tree = await serializedTree(pane)
    const nodes = visitTree(tree)
    const outer = nodes.find(node => node.props?.key === 'item-inline:open')
    expect(outer?.hover).toEqual({ backgroundColor: '#1c1e22' })
    const header = nodes.find(node => node.type === 'Button' && node.props?.key === 'ask:open')
    expect(header?.hover).toEqual({ scope: 'item:open', underline: true })
    expect(visitTree(outer!).filter(node => node.type === 'Box' && node.hover?.scope?.startsWith('item:'))).toHaveLength(0)
    expect(visitTree(outer!).some(node => node.hover?.inverse === true)).toBe(true)
    expect(visitTree(outer!).some(node => node.props?.key === 'ask:open')).toBe(true)
    const headerScope = visitTree(outer!).find(node => node.props?.key === 'item-header:open')
    expect(headerScope).not.toBeUndefined()
    expect(visitTree(headerScope!).some(node => node.props?.key === 'item-event:open:1')).toBe(false)
    const previews = nodes.filter(node => node.type === 'Box' && node.props?.borderStyle === 'round')
    expect(previews.length).toBeGreaterThan(0)
    for (const preview of previews) expect(visitTree(preview).some(node => node.hover?.scope === 'item:open')).toBe(false)
    for (const n of [1, 2, 6, 7]) {
      const exchange = nodes.find(node => node.props?.key === (surface === 'terminal' ? `x:${n}` : `x:${n}:styled`))
      expect(exchange).not.toBeUndefined()
      expect(visitTree(exchange!).some(node => node.type === 'Text' && node.hover?.scope === 'item:open' && node.hover.inverse === true)).toBe(true)
    }
    const unrelated = nodes.find(node => node.type === 'Button' && node.props?.key === 'x:3')
    expect(visitTree(unrelated!).some(node => node.hover?.scope === 'item:open')).toBe(false)
    await pane.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
test(`the ${surface} pane lists open asks, collapses older threads and expands the latest`, async ($, on) => {
  const started = await start($, on, {})
  expect(started.processCalls[0]?.argv).toEqual(['agent-ledger', 'show', '--json', TRANSCRIPT, '--log', FILE])
  expect(started.processCalls.some(call => call.argv[0] === 'jq')).toBe(false)
  const ui = await $.ui.mount({ ...PANE, surface })

  expect((await ui.find({ type: 'Text', text: /Ledger work/ }))?.text).toContain('Ledger work')
  const buttons = await texts(ui)
  // State glyphs now render beside, rather than inside, the row button label.
  expect(await itemRowText(ui, 'ask:a')).toBe('a #1 Clean worktrees')
  expect(buttons.some(t => t.includes('idle') || t.startsWith('◌'))).toBe(false)
  expect(await itemRowText(ui, 'ask:b')).toBe('b #7 Ship it')
  expect(buttons.some(t => t.includes('▶') && t.includes('Old'))).toBe(true)
  expect(buttons.some(t => t.includes('▼') && t.includes('Now'))).toBe(true)
  expect(buttons.some(t => t.includes('Build the mod'))).toBe(true)
  expect(buttons.some(t => t.includes('More old'))).toBe(false)
  expect((await ui.find({ type: 'Text', text: 'Archived items' }))).toBeUndefined()
  await ui.unmount()
})

}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} solo Threads are exchange rows with independently toggled runs`, async ($, on) => {
    const snapshot = snapshotCopy()
    const labels = ['First', 'Second', '', 'Pair', 'Pair', 'Lone', 'Other pair', 'Other pair', 'Last', '']
    const seed = snapshot.exchanges[0]!
    snapshot.exchanges = labels.map((thread, index) => {
      const n = index + 1
      return { ...seed, n, promptId: `p${n}`, finalId: `f${n}`, turns: undefined, thread, gist: `Gist ${n}`,
        ...(n === 10 ? { pending: true, finalId: null, prompt: 'Pending prompt',
          pendingReason: 'interrupted' as const, interruptedBy: 11 } : {}) }
    })
    snapshot.items = []
    snapshot.titles = [{ n: 2, title: 'Renamed', by: 'you' }]
    await start($, on, {}, { snapshot })
    let pane = await $.ui.mount({ ...PANE, surface })
    const buttons = () => pane.findAll({ type: 'Button' })
    const label = async (key: string) => (await pane.find({ key }))?.props.label
    const exchangeRow = async (n: number) => (await pane.find({ key: `exchange-row:${n}` })) as RenderNode
    const rowText = async (n: number) => {
      const row = await exchangeRow(n)
      const content = visitTree(row).find(node => node.props?.key === `x:${n}:styled`)
        ?? visitTree(row).find(node => node.props?.key === `x:${n}`)
      return textContent(content)
    }
    const firstMode = 'solo-run-toggle:1'
    const secondMode = 'solo-run-toggle:9'
    expect((await buttons()).flatMap(b => /^(thread:|x:|solo-run-toggle:)/.test(b.key ?? '') ? [b.key] : []))
      .toEqual([firstMode, 'x:1', 'x:2', 'x:3', 'thread:4', 'x:6', 'thread:7', secondMode, 'x:9', 'x:10'])
    expect((await buttons()).some(b => String(b.props.label).includes('×1'))).toBe(false)
    expect(await label('thread:4')).toBe('▶ Pair #4 ×2')
    expect(await label(firstMode)).toBe('names')
    expect(await label(secondMode)).toBe('names')
    const runHeader = async (n: number) => {
      const row = (await pane.find({ key: `solo-run:${n}` })) as RenderNode
      const caption = row.children?.find(child => child.type === 'Text')
      expect(caption?.props?.dimColor).toBe(true)
      return textContent(caption)
    }
    expect(await runHeader(1)).toBe('≡ 3 one-exchange threads')
    expect(await runHeader(9)).toBe('≡ 2 one-exchange threads')
    expect(await pane.find({ key: 'solo-run:6' })).toBeUndefined()
    const solos = [1, 2, 3, 6, 9, 10]
    const readSolos = () => Promise.all(solos.map(rowText))
    const names = ['#1 First', '#2 Second', '#3 Gist 3', '#6 Lone', '#9 Last', '#10 Pending prompt (interrupted → #11)']
    expect(await readSolos()).toEqual(names)
    expect(visitTree(await exchangeRow(2)).some(node => node.type === 'Text' && node.props?.bold === true && textContent(node) === 'Second')).toBe(true)
    const tree = visitTree(await serializedTree(pane))
    const rowIndex = tree.findIndex(node => node.props?.key === 'exchange-container:2')
    const title = tree.find(node => node.type === 'Text' && textContent(node).includes('Renamed'))!
    expect(tree.indexOf(title)).toBeGreaterThan(rowIndex)
    expect(tree.indexOf(title)).toBeLessThan(tree.findIndex(node => node.props?.key === 'exchange-container:3'))
    expect(textContent(title)).toBe(`${surface === 'terminal' ? '   ' : '  '}── ✎ [you] Renamed ──`)
    expect(await label('exchange-jump:2')).toBe('↖j')
    expect(await pane.find({ key: 'pivot:exchange:2' })).toBeDefined()

    const footer = 'threads-section-collapse'
    expect(await label(footer)).toBeUndefined()
    await pane.press({ key: 'x:2' })
    expect(await pane.find({ key: 'turn:2:1:prompt' })).toBeDefined()
    expect(await rowText(2)).toBe('#2 Second · Gist 2')
    expect(await label(footer)).toBe('▲ collapse Threads (1 of 8 threads · 1 exchange · 0 turns expanded)')
    await pane.press({ key: firstMode })
    expect(await label(firstMode)).toBe('gists')
    expect(await label(secondMode)).toBe('names')
    expect(await readSolos()).toEqual(['#1 Gist 1', '#2 Gist 2', ...names.slice(2)])
    expect(await pane.find({ key: 'turn:2:1:prompt' })).toBeDefined()
    await pane.press({ key: footer })
    expect(await label(footer)).toBeUndefined()
    expect(await pane.find({ key: 'turn:2:1:prompt' })).toBeUndefined()
    await pane.press({ key: secondMode })
    await pane.press({ key: firstMode })
    expect(await label(firstMode)).toBe('names')
    expect(await label(secondMode)).toBe('gists')
    expect(await readSolos()).toEqual([...names.slice(0, 4), '#9 Gist 9', names[5]])
    await pane.press({ key: 'x:6' })
    expect(await rowText(6)).toBe('#6 Lone · Gist 6')
    await pane.press({ key: 'x:6' })
    await pane.press({ key: secondMode })
    expect(await readSolos()).toEqual(names)

    await pane.press({ key: 'thread:4' })
    expect(await label('thread:4')).toBe('▼ Pair #4 ×2')
    expect(await pane.find({ key: 'x:5' })).toBeDefined()
    await pane.press({ key: 'thread:4' })
    expect(await pane.find({ key: 'x:5' })).toBeUndefined()
    await pane.press({ key: 'expand-all' })
    expect(await readSolos()).toEqual(names)
    expect(await label(footer)).toBe('▲ collapse Threads (2 of 8 threads · 0 exchanges · 0 turns expanded)')
    await pane.press({ key: 'collapse-all' })
    expect(await readSolos()).toEqual(names)
    expect(await label(footer)).toBeUndefined()
    await pane.press({ key: secondMode })
    await pane.press({ key: 'threads-section-toggle' })
    expect(await label(secondMode)).toBeUndefined()
    await pane.press({ key: 'threads-section-toggle' })
    expect(await label(secondMode)).toBe('gists')
    await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Gist 5' })
    expect(await label(firstMode)).toBeUndefined()
    expect(await label(secondMode)).toBeUndefined()
    expect(await label('thread:5')).toBe('▼ Pair #5 ×1')
    expect(await pane.find({ key: 'x:5' })).toBeDefined()
    await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
    await pane.unmount()
    snapshot.exchanges.push({ ...seed, n: 11, promptId: 'p11', finalId: 'f11', turns: undefined, thread: 'Appended', gist: 'New gist' })
    await $.command.run({ command: 'ledger', args: 'reload' } as never)
    pane = await $.ui.mount({ ...PANE, surface })
    expect(await runHeader(9)).toBe('≡ 3 one-exchange threads')
    expect(await label(secondMode)).toBe('gists')
    expect(await rowText(11)).toBe('#11 New gist')
    await pane.unmount()
  })
}

test('expand-all and collapse-all control every thread without changing Archived', async ($, on) => {
  await start($, on, {}, { binary: itemBinary })
  const ui = await $.ui.mount(PANE)

  // No hotkeys: the pane rarely holds the focus, so typing reaches the prompt.
  expect((await ui.find({ type: 'Button', key: 'expand-all' }))?.props.hotkey).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'collapse-all' }))?.props.hotkey).toBeUndefined()
  await ui.press({ key: 'archived-section-toggle' })
  await ui.press({ key: 'expand-all' })
  let labels = await texts(ui)
  expect(labels.some(label => label.startsWith('▼ Old'))).toBe(true)
  expect(labels.some(label => label.startsWith('▼ Now'))).toBe(true)
  expect((await ui.find({ key: 'archived-section-toggle' }))?.props.label).toBe('▼')
  expect(labels.some(label => label.includes('More old'))).toBe(true)

  await ui.press({ key: 'collapse-all' })
  labels = await texts(ui)
  expect(labels.some(label => label.startsWith('▶ Old'))).toBe(true)
  expect(labels.some(label => label.startsWith('▶ Now'))).toBe(true)
  expect((await ui.find({ key: 'archived-section-toggle' }))?.props.label).toBe('▼')
  expect(labels.some(label => label.includes('More old'))).toBe(false)
  await ui.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
test(`open threads, exchanges and items collapse from their bottoms on ${surface}`, async ($, on) => {
  await start($, on, {}, { binary: itemBinary })
  const ui = await $.ui.mount({ ...PANE, surface })

  // One collapse row ends the Threads section while any thread is open; threads have none of their own.
  expect(await ui.find({ type: 'Button', key: 'thread-collapse:6' })).toBeUndefined()
  const threadsCollapse = async () => String((await ui.find({ type: 'Button', key: 'threads-section-collapse' }))?.props.label)
  expect(await threadsCollapse()).toBe('▲ collapse Threads (1 of 2 threads · 0 exchanges · 0 turns expanded)')

  // An open exchange ends with one too, inside its frame, and it closes only that exchange.
  expect(await ui.find({ type: 'Button', key: 'exchange-collapse:7' })).toBeUndefined()
  await ui.press({ key: 'x:7' })
  // The Threads footer counts every open level: threads, exchanges and turn panels.
  expect(await threadsCollapse()).toBe('▲ collapse Threads (1 of 2 threads · 1 exchange · 0 turns expanded)')
  for (const part of ['prompt', 'reply']) await ui.press({ key: `turn:7:1:${part}` })
  expect(await threadsCollapse()).toBe('▲ collapse Threads (1 of 2 threads · 1 exchange · 2 turns expanded)')
  for (const part of ['prompt', 'reply']) await ui.press({ key: `turn:7:1:${part}` })
  expect(String((await ui.find({ type: 'Button', key: 'exchange-collapse:7' }))?.props.label)).toBe('▲ collapse #7')
  await ui.press({ key: 'exchange-collapse:7' })
  expect(await ui.find({ type: 'Box', key: 'exchange-block:7' })).toBeUndefined()
  expect((await texts(ui)).some(label => label.startsWith('▼ Now'))).toBe(true)

  // The Threads footer is collapse-all: every thread, exchange and turn panel shuts.
  await ui.press({ key: 'thread:1' })
  await ui.press({ key: 'x:7' })
  await ui.press({ key: 'threads-section-collapse' })
  const labels = await texts(ui)
  expect(labels.some(label => label.startsWith('▶ Now'))).toBe(true)
  expect(labels.some(label => label.startsWith('▶ Old'))).toBe(true)
  expect(await ui.find({ type: 'Button', key: 'threads-section-collapse' })).toBeUndefined()
  await ui.press({ key: 'thread:6' })
  expect(await ui.find({ type: 'Box', key: 'exchange-block:7' })).toBeUndefined()

  // Open items: the section ends with a collapse row while any item is open.
  expect(await ui.find({ type: 'Button', key: 'open-section-collapse' })).toBeUndefined()
  await ui.press({ key: 'ask:open' })
  expect(String((await ui.find({ type: 'Button', key: 'open-section-collapse' }))?.props.label)).toMatch(/^▲ collapse Open items \(1 of \d+ expanded\)$/)
  await ui.press({ key: 'archived-section-toggle' })
  expect(String((await ui.find({ type: 'Button', key: 'archived-section-collapse' }))?.props.label)).toMatch(/^▲ collapse Archived items \(0 of \d+ expanded\)$/)
  await ui.press({ key: 'open-section-collapse' })
  expect(await ui.find({ type: 'Box', key: 'item-inline:open' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'open-section-collapse' })).toBeUndefined()
  await ui.unmount()
})
}

test('every exchange jump starts dim and drawn prompts mark a reachable suffix without changing the host drawing', async ($, on) => {
  on('ui.render', { component: 'UserMessage' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>Host drawing: {e.props.text}</Text>
  })
  const clock = mock.clock(on)
  await start($, on, {}, { view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'expand-all' })
  for (let n = 1; n <= 7; n++) {
    const jump = await pane.find({ key: `exchange-jump:${n}` })
    expect(jump?.props.label).toBe('↖j')
    expect(jump?.props.dimColor).toBe(true)
  }
  const prompt = await $.ui.mount({ plugin: 'ledger', component: 'UserMessage', requestId: 'p5', surface: 'terminal',
    props: { text: 'Prompt 5', origin: { kind: 'composer' }, isExpanded: true } })
  expect((await prompt.find({ type: 'Text', text: 'Host drawing: Prompt 5' }))?.text).toBe('Host drawing: Prompt 5')
  await clock.advance(250)
  for (let n = 1; n <= 7; n++) expect(!!(await pane.find({ key: `exchange-jump:${n}` }))?.props.dimColor).toBe(n < 5)
  await pane.unmount()
  const remount = await $.ui.mount(PANE)
  for (let n = 5; n <= 7; n++) expect(!!(await remount.find({ key: `exchange-jump:${n}` }))?.props.dimColor).toBe(false)
  await remount.unmount()
  await prompt.unmount()
})

test('exchange jumps match the host row id, which zeroes the UUID tail, and scroll to it', async ($, on) => {
  // Claude Code 2.1.323 draws a prompt row under its message UUID with the last group zeroed.
  const scrolls: unknown[] = []
  on('ui.scroll', (_, event) => {
    scrolls.push(event)
    return {}
  })
  const clock = mock.clock(on)
  const snapshot = snapshotCopy()
  snapshot.exchanges[2]!.promptId = '8ccbb175-2361-470b-8945-65b53953f324'
  await start($, on, {}, { snapshot, view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'expand-all' })
  const hostId = '8ccbb175-2361-470b-8945-000000000000'
  const prompt = await $.ui.mount({ plugin: 'ledger', component: 'UserMessage', requestId: hostId, surface: 'terminal',
    props: { text: 'Prompt 3', origin: { kind: 'composer' }, isExpanded: true } })
  await clock.advance(250)
  expect((await pane.find({ key: 'exchange-jump:3' }))?.props.label).toBe('↖j')
  // The kit cannot observe a direct $.ui.scroll; the press must still resolve without error.
  await pane.press({ key: 'exchange-jump:3' })
  void scrolls
  await prompt.unmount()
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} exchange jump reserves label columns in collapsed and open headers`, async ($, on) => {
    const snapshot = snapshotCopy()
    snapshot.exchanges[6]!.gist = 'Long exchange label '.repeat(20)
    await start($, on, {}, { snapshot, view: 'chrono' })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 48 } })
    for (const open of [false, true]) {
      if (open) await pane.press({ key: 'x:7' })
      const jump = await pane.find({ key: 'exchange-jump:7' })
      expect(jump?.props.plain).toBe(true)
      expect(jump?.props.label).toBe('↖j')
      expect(jump?.props.dimColor).toBe(true)
      const row = visitTree(await serializedTree(pane)).find(node => node.props?.key === (open ? 'exchange-header:7' : 'exchange-row:7'))!
      // Right-aligned in its own end box, like item rows' ↙p.
      expect(row.children?.at(-1)?.props?.key).toBe('exchange-jump-end:7')
      expect(row.children?.at(-1)?.props?.justifyContent).toBe('flex-end')
      const label = String((await pane.find({ key: 'x:7' }))?.props.label)
      // Includes the jump's two columns and its gap; open frames also reserve borders and pivot.
      // Open on the terminal, the header wraps the whole gist; each line keeps the reservation.
      const lines = label.split('\n')
      expect(lines.length > 1).toBe(open && surface === 'terminal')
      for (const line of lines) expect([...line].length + 3).toBeLessThanOrEqual(open ? (surface === 'terminal' ? 43 : 45) : 48)
      expect([...lines[0]!].length).toBeGreaterThan(30)
    }
    await pane.unmount()
  })
}

test('open items sort by event count, then latest touch and id', async ($, on) => {
  const snapshot = binarySnapshot()
  const events = (n: number) => Array.from({ length: n }, (_, index) => ({ n: index + 1, k: 1, on: 'agent' as const, text: `Step ${index}` }))
  snapshot.items = [
    { id: 'one', on: 'agent', text: 'One', n: 1, changedN: 1, history: events(1) },
    { id: 'recent', on: 'user', text: 'Recent', n: 7, changedN: 7, history: [{ n: 7, k: 1, on: 'user', text: 'Recent' }] },
    { id: 'three', on: 'user', text: 'Three', n: 2, changedN: 3, history: events(3) },
    { id: 'two-user', on: 'user', text: 'Two user', n: 3, changedN: 2, history: events(2) },
    { id: 'two-agent', on: 'agent', text: 'Two agent', n: 4, changedN: 2, history: events(2) },
  ] as never
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : 'context' }) })
  const ui = await $.ui.mount(PANE)
  const keys = visitTree(await serializedTree(ui)).flatMap(node => node.type === 'Button' && /^ask:[^:]+$/.test(String(node.props?.key)) ? [node.props?.key] : [])
  expect(keys).toEqual(['ask:three', 'ask:two-agent', 'ask:two-user', 'ask:recent', 'ask:one'])
  await ui.press({ key: 'open-sort-toggle' })
  await ui.press({ key: 'open-sort-toggle' })
  const recentKeys = visitTree(await serializedTree(ui)).flatMap(node => node.type === 'Button' && /^ask:[^:]+$/.test(String(node.props?.key)) ? [node.props?.key] : [])
  expect(recentKeys).toEqual(['ask:one', 'ask:two-agent', 'ask:two-user', 'ask:three', 'ask:recent'])
  await ui.unmount()
})

test('open sort cycles count, a–z, recent, filters, and persists across remount', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [
    { id: 'Zebra', on: 'agent', text: 'Matching work', n: 1, changedN: 3,
      history: [1, 2, 3].map(n => ({ n, k: 1, on: 'agent', text: `Step ${n}` })) },
    { id: 'apple', on: 'user', text: 'Matching work', n: 2, changedN: 2,
      history: [{ n: 2, k: 1, on: 'user', text: 'Matching work' }] },
    { id: 'Banana', on: 'done', text: 'Matching work', n: 3, changedN: 4,
      history: [{ n: 3, k: 1, on: 'agent', text: 'Matching work' }, { n: 4, k: 1, on: 'done' }] },
    { id: 'cherry', on: 'dropped', text: 'Other work', n: 4, changedN: 5,
      history: [{ n: 4, k: 1, on: 'agent', text: 'Other work' }, { n: 5, k: 1, on: 'dropped' }] },
  ]
  await start($, on, {}, { snapshot, view: 'chrono' })
  let pane = await $.ui.mount(PANE)
  const keys = async () => visitTree(await serializedTree(pane)).flatMap(node =>
    node.type === 'Button' && /^ask:[^:]+$/.test(String(node.props?.key)) ? [node.props?.key] : [])
  const label = async () => String((await pane.find({ key: 'open-sort-toggle' }))?.props.label)
  expect(await keys()).toEqual(['ask:Zebra', 'ask:apple'])
  expect(await label()).toBe('[sort: count]')
  await pane.press({ key: 'open-sort-toggle' })
  expect(await label()).toBe('[sort: a–z]')
  expect(await keys()).toEqual(['ask:apple', 'ask:Zebra'])
  expect(textContent(await pane.find({ key: 'open-items-header' }) as RenderNode)).toContain('Open items (2)')
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Matching' })
  expect(await keys()).toEqual(['ask:apple', 'ask:Zebra'])
  await pane.press({ key: 'open-sort-toggle' })
  expect(await label()).toBe('[sort: recent]')
  expect(await keys()).toEqual(['ask:apple', 'ask:Zebra'])
  await pane.press({ key: 'open-sort-toggle' })
  expect(await label()).toBe('[sort: state]')
  expect(await keys()).toEqual(['ask:apple', 'ask:Zebra'])
  await pane.press({ key: 'open-sort-toggle' })
  expect(await label()).toBe('[sort: count]')
  expect(await keys()).toEqual(['ask:Zebra', 'ask:apple'])
  await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
  await pane.press({ key: 'open-sort-toggle' })
  await pane.unmount()
  pane = await $.ui.mount(PANE)
  expect(await label()).toBe('[sort: a–z]')
  expect(await keys()).toEqual(['ask:apple', 'ask:Zebra'])
  await pane.press({ key: 'open-sort-toggle' })
  expect(await label()).toBe('[sort: recent]')
  expect(await keys()).toEqual(['ask:apple', 'ask:Zebra'])
  await pane.press({ key: 'open-sort-toggle' })
  await pane.press({ key: 'open-sort-toggle' })
  expect(await keys()).toEqual(['ask:Zebra', 'ask:apple'])
  await pane.unmount()
})

test('state sort groups open items working, on you, agent and archived done before dropped, most recent first', async ($, on) => {
  const snapshot = snapshotCopy()
  const open = (id: string, state: string, changedN: number) => ({ id, on: state, text: id, n: 1, changedN,
    history: [{ n: 1, k: 1, on: state, text: id }] })
  const closed = (id: string, state: string, changedN: number) => ({ id, on: state, text: id, n: 1, changedN,
    history: [{ n: 1, k: 1, on: 'agent', text: id }, { n: changedN, k: 1, on: state }] })
  snapshot.items = [
    open('a-agent', 'agent', 9), open('w-old', 'working', 2), open('u-user', 'user', 8), open('w-new', 'working', 7),
    closed('d-old', 'done', 3), closed('x-drop', 'dropped', 6), closed('d-new', 'done', 5),
  ] as never
  await start($, on, {}, { snapshot, view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  const keys = async (pattern: RegExp) => visitTree(await serializedTree(pane)).flatMap(node =>
    pattern.test(String(node.props?.key)) ? [node.props?.key] : [])
  const label = async (key: string) => String((await pane.find({ key }))?.props.label)
  for (let press = 0; press < 3; press++) await pane.press({ key: 'open-sort-toggle' })
  expect(await label('open-sort-toggle')).toBe('[sort: state]')
  expect(await keys(/^ask:[^:]+$/)).toEqual(['ask:w-new', 'ask:w-old', 'ask:u-user', 'ask:a-agent'])
  await pane.press({ key: 'archived-section-toggle' })
  for (let press = 0; press < 3; press++) await pane.press({ key: 'archived-sort-toggle' })
  expect(await label('archived-sort-toggle')).toBe('[sort: state]')
  expect(await keys(/^closed:[^:]+$/)).toEqual(['closed:d-new', 'closed:d-old', 'closed:x-drop'])
  await pane.press({ key: 'open-sort-toggle' })
  expect(await label('open-sort-toggle')).toBe('[sort: count]')
  await pane.press({ key: 'archived-sort-toggle' })
  expect(await label('archived-sort-toggle')).toBe('[sort: recent]')
  await pane.unmount()
})

test('archived sorting is independent, paged, persisted, and retains inspected items', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = Array.from({ length: 301 }, (_, index) => {
    const n = index + 1
    return { n, promptId: `p${n}`, finalId: `f${n}`, prompt: 'Prompt', gist: 'Archive work', pending: false,
      turns: [{ k: 1, trigger: 'you', startId: `p${n}`, finalId: `f${n}` }] }
  })
  snapshot.items = [
    ...Array.from({ length: 300 }, (_, index) => ({ id: `closed-${String(299 - index).padStart(3, '0')}`, on: 'done', text: `Finished ${index}`, n: index + 1, changedN: index + 2,
      history: [{ n: index + 1, k: 1, on: 'agent', text: `Finished ${index}` }, { n: index + 2, k: 1, on: 'done' }] })),
    ...['aaa-open', 'zzz-open'].map(id => ({ id, on: 'agent', text: id, n: 1, changedN: 1,
      history: [{ n: 1, k: 1, on: 'agent', text: id }] })),
  ] as never
  await start($, on, {}, { snapshot, view: 'chrono' })
  let pane = await $.ui.mount(PANE)
  const keys = async () => visitTree(await serializedTree(pane)).flatMap(node =>
    /^closed:[^:]+$/.test(String(node.props?.key)) ? [node.props?.key] : [])
  const label = async (key: string) => String((await pane.find({ key }))?.props.label)
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text?.includes('Archived items (300)'))).toBe(true)
  // The more control sits where the list continues: above the rows (older) in recent order, below them in a–z.
  const moreIndex = async () => {
    const order = visitTree(await serializedTree(pane)).map(node => String(node.props?.key))
    const rows = order.flatMap((key, index) => /^closed:[^:]+$/.test(key) ? [index] : [])
    const more = order.indexOf('archived-older')
    return more < rows[0]! ? 'above' : more > rows.at(-1)! ? 'below' : 'inside'
  }
  await pane.press({ key: 'archived-section-toggle' })
  expect(await keys()).toEqual(snapshot.items.slice(275, 300).map(item => `closed:${item.id}`))
  expect(await moreIndex()).toBe('above')
  expect(await label('archived-sort-toggle')).toBe('[sort: recent]')
  await pane.press({ key: 'archived-sort-toggle' })
  expect(await label('archived-sort-toggle')).toBe('[sort: count]')
  expect(await keys()).toEqual(snapshot.items.slice(275, 300).reverse().map(item => `closed:${item.id}`))
  expect(await moreIndex()).toBe('below')
  expect(await label('archived-older')).toBe('≡ 25 more (275 more)')
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'closed-' })
  expect((await keys()).length).toBe(300)
  expect(await pane.find({ key: 'archived-older' })).toBeUndefined()
  await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
  await pane.press({ key: 'archived-sort-toggle' })
  expect(await label('archived-sort-toggle')).toBe('[sort: a–z]')
  expect(await label('open-sort-toggle')).toBe('[sort: count]')
  const alphabetical = snapshot.items.slice(0, 300).map(item => `closed:${item.id}`).sort()
  expect(await keys()).toEqual(alphabetical.slice(0, 25))
  expect(await moreIndex()).toBe('below')
  await pane.press({ key: 'open-sort-toggle' })
  expect(await keys()).toEqual(alphabetical.slice(0, 25))
  await pane.press({ key: 'archived-older' })
  expect(await keys()).toEqual(alphabetical.slice(0, 50))
  await pane.unmount()
  pane = await $.ui.mount(PANE)
  expect(await label('archived-sort-toggle')).toBe('[sort: a–z]')
  expect(await label('open-sort-toggle')).toBe('[sort: a–z]')
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'closed-299' })
  await pane.press({ key: 'closed:closed-299:text' })
  await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
  expect(await pane.find({ key: 'item-inline:closed-299' })).not.toBeUndefined()
  await pane.press({ key: 'archived-sort-toggle' })
  expect(await label('archived-sort-toggle')).toBe('[sort: state]')
  await pane.press({ key: 'archived-sort-toggle' })
  expect(await label('archived-sort-toggle')).toBe('[sort: recent]')
  expect(await label('open-sort-toggle')).toBe('[sort: a–z]')
  await pane.unmount()
})

test('archived count sorts by event count before recency', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [
    { id: 'z-busy', on: 'done', text: 'Busy', n: 1, changedN: 2,
      history: [{ n: 1, k: 1, on: 'agent', text: 'Busy' }, { n: 1, k: 2, on: 'user' }, { n: 2, k: 1, on: 'done' }] },
    { id: 'a-quiet', on: 'done', text: 'Quiet', n: 1, changedN: 3,
      history: [{ n: 1, k: 1, on: 'agent', text: 'Quiet' }, { n: 3, k: 1, on: 'done' }] },
  ] as never
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'archived-section-toggle' })
  await pane.press({ key: 'archived-sort-toggle' })
  const keys = visitTree(await serializedTree(pane)).flatMap(node =>
    /^closed:[^:]+$/.test(String(node.props?.key)) ? [node.props?.key] : [])
  expect(keys).toEqual(['closed:z-busy', 'closed:a-quiet'])
  await pane.unmount()
})

test('hidden Threads omit expand/collapse-all without changing thread state', async ($, on) => {
  await start($, on, {})
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ key: 'expand-all' })).toBeDefined()
  expect(await pane.find({ key: 'collapse-all' })).toBeDefined()
  await pane.press({ key: 'threads-section-toggle' })
  expect(await pane.find({ key: 'expand-all' })).toBeUndefined()
  expect(await pane.find({ key: 'collapse-all' })).toBeUndefined()
  await pane.press({ key: 'threads-section-toggle' })
  expect(await pane.find({ key: 'expand-all' })).toBeDefined()
  expect(await pane.find({ key: 'collapse-all' })).toBeDefined()
  await pane.unmount()
})

test('open sort is available when all items are archived', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [{ id: 'finished', on: 'done', text: 'Finished work', n: 1, changedN: 1,
    history: [{ n: 1, k: 1, on: 'done', text: 'Finished work' }] }]
  await start($, on, {}, { snapshot, view: 'chrono' })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'open-sort-toggle' })
  expect(await pane.find({ key: 'ask:finished' })).toBeUndefined()
  await pane.unmount()
})

test('pressing a collapsed thread expands it', async ($, on) => {
  await start($, on, {})
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'thread:1' })

  const expanded = await texts(ui)
  expect(expanded.some(t => t.includes('More old'))).toBe(true)
  await ui.unmount()
})

test('the pane lists closed asks dimmed oldest first under a collapsed header', async ($, on) => {
  const longText = 'Older ask '.repeat(8)
  const snapshot = snapshotCopy()
  snapshot.exchanges = [1, 2, 3].map(n => ({ n, promptId: `p${n}`, finalId: `f${n}`, prompt: `Prompt ${n}`,
    gist: `Exchange ${n}`, pending: false, turns: [{ k: 1, trigger: 'you', startId: `p${n}`, finalId: `f${n}` }] }))
  snapshot.items = [
    { id: 'older', text: longText, on: 'done', n: 1, changedN: 3,
      history: [{ n: 1, k: 1, on: 'agent', text: longText }, { n: 3, k: 1, on: 'done' }] },
    { id: 'newer', text: 'Newer ask', on: 'done', n: 2, changedN: 3,
      history: [{ n: 2, k: 1, on: 'agent', text: 'Newer ask' }, { n: 3, k: 1, on: 'done' }] },
  ]
  await start($, on, {}, { snapshot })
  const ui = await $.ui.mount(PANE)

  const header = await ui.find({ type: 'Button', key: 'archived-section-toggle' })
  expect(header?.text).toBe('[▶]')
  expect((await ui.findAll({ type: 'Text' })).some(node => node.text?.includes('Archived items (2) · ✓ done'))).toBe(true)
  expect(await ui.find({ type: 'Button', key: 'closed:older:text' })).toBeUndefined()
  await ui.press({ key: 'archived-section-toggle' })
  const expandedHeader = await ui.find({ type: 'Button', key: 'archived-section-toggle' })
  expect(expandedHeader?.text).toBe('[▼]')
  const closedButtons = (await ui.findAll({ type: 'Button' })).filter(button =>
    typeof button.props.key === 'string' && /^closed:(newer|older):text$/.test(button.props.key),
  )
  // One row per item, read as open rows are: id, raising→closing exchange, then text.
  expect(closedButtons.map(button => button.text?.replace(/\s+/g, ' ').trim())).toEqual([
    'older #1→#3 ×2 Older ask Older ask Older ask Older ask…',
    'newer #2→#3 ×2 Newer ask',
  ])
  expect(closedButtons.every(button => button.props.dimColor === true)).toBe(true)
  const statusLabels = (await ui.findAll({ type: 'Text' })).map(text => text.text)
  expect(statusLabels).not.toContain('↩ ')
  expect(statusLabels).toContain('✓ ')
  expect(closedAskRevealTargets({
    id: 'newer',
    text: 'Newer ask',
    n: 2,
    promptId: 'p2',
    status: 'done',
    closedN: 3,
    closedPromptId: 'p3',
  })).toEqual({
    raised: { n: 2, promptId: 'p2' },
    closed: { n: 3, promptId: 'p3' },
  })
  await ui.press({ key: 'archived-section-toggle' })
  expect(await ui.find({ type: 'Button', key: 'closed:newer:text' })).toBeUndefined()
  await ui.unmount()
})

const longThreadSnapshot = (): Snapshot => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = Array.from({ length: 60 }, (_, index) => {
    const n = index + 1
    return { n, promptId: `p${n}`, finalId: `f${n}`, prompt: 'Prompt', gist: 'Matching work', thread: 'Long', pending: false,
      turns: [{ k: 1, trigger: 'you', startId: `p${n}`, finalId: `f${n}`, gist: 'Matching work' }] }
  })
  snapshot.items = []
  snapshot.titles = []
  return snapshot
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} Threads page newest exchanges and search bypasses paging`, async ($, on) => {
    await start($, on, {}, { snapshot: longThreadSnapshot() })
    const pane = await $.ui.mount({ ...PANE, surface })
    const keys = async () => (await pane.findAll({ type: 'Box' })).map(node => node.key).filter(key => key?.startsWith('exchange-row:'))
    expect(await keys()).toEqual(Array.from({ length: 25 }, (_, i) => `exchange-row:${i + 36}`))
    expect((await pane.find({ type: 'Button', key: 'thread-older:1' }))?.props.label).toBe('≡ 25 older (35 more)')
    await pane.press({ key: 'thread-older:1' })
    expect(await keys()).toEqual(Array.from({ length: 50 }, (_, i) => `exchange-row:${i + 11}`))
    expect((await pane.find({ type: 'Button', key: 'thread-older:1' }))?.props.label).toBe('≡ 10 older (10 more)')
    await pane.press({ key: 'thread-older:1' })
    expect(await keys()).toHaveLength(60)
    expect(await pane.find({ key: 'thread-older:1' })).toBeUndefined()
    await pane.unmount()
  })

  test(`${surface} Threads search shows all matching exchanges without paging`, async ($, on) => {
    await start($, on, {}, { snapshot: longThreadSnapshot() })
    const pane = await $.ui.mount({ ...PANE, surface })
    await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Matching' })
    expect((await pane.findAll({ type: 'Box' })).filter(node => node.key?.startsWith('exchange-row:'))).toHaveLength(60)
    expect(await pane.find({ key: 'thread-older:1' })).toBeUndefined()
    await pane.unmount()
  })

  test(`${surface} Threads retain expanded old exchanges even in a collapsed thread`, async ($, on) => {
    await start($, on, {}, { snapshot: longThreadSnapshot() })
    const pane = await $.ui.mount({ ...PANE, surface })
    await $.ui.input({ plugin: 'ledger', key: 'search', text: 'Matching' })
    await pane.press({ key: 'x:5' })
    await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
    await pane.press({ key: 'thread:1' })
    expect(await pane.find({ key: 'exchange-row:5' })).not.toBeUndefined()
    expect(await pane.find({ key: 'exchange-collapse:5' })).not.toBeUndefined()
    await pane.unmount()
  })

  test(`${surface} Threads pivot reveals an old exchange`, async ($, on) => {
    await start($, on, {}, { snapshot: longThreadSnapshot(), view: 'semantic' })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'semantic-untagged-member:exchange:3' })
    expect(await pane.find({ key: 'exchange-row:3' })).not.toBeUndefined()
    await pane.unmount()
  })

  test(`${surface} Archived pages newest items oldest-first, adds older pages, and resets on collapse`, async ($, on) => {
    const snapshot = snapshotCopy()
    snapshot.exchanges = Array.from({ length: 60 }, (_, index) => {
      const n = index + 1
      return { n, promptId: `p${n}`, finalId: `f${n}`, prompt: 'Prompt', gist: 'Archive work', thread: 'Archives', pending: false,
        turns: [{ k: 1, trigger: 'you', startId: `p${n}`, finalId: `f${n}`, gist: 'Archive work' }] }
    })
    snapshot.items = Array.from({ length: 59 }, (_, index) => {
      const n = index + 1
      const id = `archived-${n}`
      const text = n === 2 ? 'unique old archive entry' : `Archive entry ${n}`
      return { id, n, changedN: n + 1, on: 'done', text,
        history: [{ n, k: 1, on: 'agent', text }, { n: n + 1, k: 1, on: 'done' }] } as SnapshotItem
    })
    await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    const archivedKeys = async () => (await pane.findAll({ type: 'Button' })).map(button => button.key)
      .filter(key => key?.startsWith('closed:archived-') && key.endsWith(':text'))
    const first = await archivedKeys()
    expect(first).toHaveLength(25)
    expect(first).toEqual(Array.from({ length: 25 }, (_, index) => `closed:archived-${index + 35}:text`))
    expect((await pane.find({ type: 'Button', key: 'archived-older' }))?.props.label).toBe('≡ 25 older (34 more)')
    await pane.press({ key: 'archived-older' })
    const second = await archivedKeys()
    expect(second).toHaveLength(50)
    expect(second[0]).toBe('closed:archived-10:text')
    expect(second.at(-1)).toBe('closed:archived-59:text')
    expect((await pane.find({ type: 'Button', key: 'archived-older' }))?.props.label).toBe('≡ 9 older (9 more)')
    await pane.press({ key: 'archived-older' })
    expect(await archivedKeys()).toHaveLength(59)
    expect(await pane.find({ type: 'Button', key: 'archived-older' })).toBeUndefined()
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'archived-section-toggle' })
    expect(await archivedKeys()).toHaveLength(25)
    await $.ui.input({ plugin: 'ledger', key: 'search', text: 'unique old archive entry' })
    expect(await pane.find({ key: 'closed:archived-2:text' })).not.toBeUndefined()
    expect(await pane.find({ type: 'Button', key: 'archived-older' })).toBeUndefined()
    await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
    await pane.press({ key: 'closed:archived-35:text' })
    snapshot.items.push({ ...snapshot.items.at(-1)!, id: 'new-archive' })
    await completeTurn($)
    expect(await pane.find({ key: 'closed:archived-35:text' })).not.toBeUndefined()
    expect(await pane.find({ key: 'item-inline:archived-35' })).not.toBeUndefined()
    expect(await pane.find({ key: 'open-collapse-all' })).not.toBeUndefined()
    await pane.press({ key: 'open-collapse-all' })
    expect(await pane.find({ key: 'item-inline:archived-35' })).toBeUndefined()
    await pane.unmount()
  })
}

test('open rows sort by recent touch across states, then id', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = (['user', 'working', 'agent'] as const).flatMap(on => [7, 1].map(n => ({
    id: `${on}-${n}`, on, text: `${on} ${n}`, n, changedN: n,
    history: [{ n, k: 1, on, text: `${on} ${n}` }],
  })))
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  // State glyphs now render beside, rather than inside, each row button label.
  expect((await pane.findAll({ type: 'Button' })).filter(button => button.key?.startsWith('ask:')).map(button => button.props.label))
    .toEqual(['agent-7 #7 ×1 agent 7', 'user-7 #7 ×1 user 7', 'working-7 #7 ×1 working 7', 'agent-1 #1 ×1 agent 1', 'user-1 #1 ×1 user 1', 'working-1 #1 ×1 working 1'])
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text?.includes('○ 2 agent · ◐ 2 working · ↩ 2 on you'))).toBe(true)
  await pane.unmount()
})


test('a later turn does not repeat earlier working transitions from the same exchange', async ($, on) => {
  engineBand(on)
  const snapshot = snapshotCopy()
  snapshot.exchanges.at(-1)!.turns!.push({ k: 2, trigger: 'notification', startId: 'notice', finalId: 'notice-reply', gist: 'No changes' })
  snapshot.items = [{ id: 'work', on: 'working', text: 'Active work', n: 7, changedN: 7,
    history: [{ n: 7, k: 1, on: 'working', text: 'Active work' }] }]
  await start($, on, {}, { snapshot })
  await completeTurn($)
  const band = await $.ui.mount(BAND)
  const text = (await band.findAll({ type: 'Text' })).map(node => node.text ?? '').join('')
  expect(text).toContain('◐1')
  expect(text).not.toContain('this turn')
  await band.unmount()
})

test('unavailable errors stay on one clipped dim row even for multiline stderr', async ($, on) => {
  await start($, on, {}, { binary: () => ({ stdout: '', exitCode: 1, stderr: `failed\n  details\t${'x'.repeat(200)}` }) })
  const pane = await $.ui.mount(PANE)
  const row = await pane.find({ type: 'Text' })
  expect(row?.text).toContain('failed details')
  expect(row?.text).not.toMatch(/[\r\n\t]/)
  expect(row?.props.dimColor).toBe(true)
  expect(row?.props.wrap).toBe('truncate-end')
  await pane.unmount()
})

for (const failure of ['missing', 'json', 'shape'] as const) {
  test(`unavailable ${failure} snapshots never invoke a fallback`, async ($, on) => {
    const started = await start($, on, {}, { binary: () => {
      if (failure === 'missing') throw new Error('ENOENT')
      return { stdout: failure === 'json' ? 'bad json' : '{}' }
    } })
    const pane = await $.ui.mount(PANE)
    expect((await pane.find({ type: 'Text' }))?.text).toContain('agent-ledger unavailable:')
    expect(started.processCalls).toHaveLength(1)
    await pane.unmount()
  })
}

test('working-state item timeline changes use the half-filled glyph', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [{ id: 'working', on: 'working', text: 'Active task', n: 6, changedN: 7,
    history: [{ n: 6, k: 1, on: 'agent', text: 'Active task' }, { n: 7, k: 1, on: 'working' }] }]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text === '◐ ')).toBe(true)
  await pane.press({ key: 'ask:working' })
  const labels = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  expect(labels.some(label => label.includes('◐ working'))).toBe(true)
  await pane.unmount()
})

test('closed item glyphs cover done and dropped and retain a generic fallback', async () => {
  expect(['done', 'dropped', 'unknown'].map(closedAskStatusGlyph)).toEqual(['✓', '✗', 'u'])
})

test('the band reports working and user counts plus this-turn working transitions', async ($, on) => {
  engineBand(on)
  const snapshot = snapshotCopy()
  snapshot.items = [
    { id: 'working', on: 'working', text: 'Active work', n: 6, changedN: 7,
      history: [{ n: 6, k: 1, on: 'agent', text: 'Active work' }, { n: 7, k: 1, on: 'working' }] },
    { id: 'waiting', on: 'user', text: 'Need input', n: 7, changedN: 7,
      history: [{ n: 7, k: 1, on: 'user', text: 'Need input' }] },
  ]
  const started = await start($, on, {}, { snapshot })
  await completeTurn($)
  const band = await $.ui.mount(BAND)
  const bandText = () => band.findAll({ type: 'Text' }).then(nodes => nodes.map(node => node.text ?? '').join('\n'))
  expect(await bandText()).toMatch(/◐\s*1/)
  expect(await bandText()).toMatch(/↩\s*1/)
  expect(await bandText()).toContain('this turn')
  expect(await bandText()).toContain('◐')
  expect(started.processCalls.some(call => call.argv[0] === 'jq')).toBe(false)
  await band.unmount()
})

test('item inspectors expose prompt insertion and open items expose archive controls', async ($, on) => {
  const snapshot = itemSnapshot()
  const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : `Exchange ${argv[3]} context` }) })
  const pane = await $.ui.mount(PANE)
  for (const key of ['item-archive-done:open', 'item-archive-drop:open']) expect(await pane.find({ key })).toBeUndefined()
  await pane.press({ key: 'ask:open' })
  for (const [key, label] of [['item-archive-done:open', '✓ done'], ['item-archive-drop:open', '✗ drop']]) {
    const button = await pane.find({ type: 'Button', key })
    expect(button?.props.label).toBe(label)
    expectChip(button)
  }
  expect((await pane.find({ type: 'Button', key: 'item-insert:open' }))?.props.label).toBe('↙p')
  const actions = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-actions:open')!
  expect(visitTree(actions).filter(node => node.type === 'Button').map(node => node.props?.key))
    .toEqual(['item-expand-all:open', 'pivot:item:open', 'pivot:provenance:item:open', 'item-archive-done:open', 'item-archive-drop:open']) // least to most dangerous
  await pane.press({ key: 'open-collapse-all' })
  expect(await pane.find({ key: 'item-archive-done:open' })).toBeUndefined()
  expect(await pane.find({ key: 'item-archive-drop:open' })).toBeUndefined()
  await pane.press({ key: 'archived-section-toggle' })
  await pane.press({ key: 'closed:closed:text' })
  expect(await pane.find({ key: 'item-archive-done:closed' })).toBeUndefined()
  expect(await pane.find({ key: 'item-archive-drop:closed' })).toBeUndefined()
  expect((await pane.find({ type: 'Button', key: 'item-insert:closed' }))?.props.label).toBe('↙p')
  const archivedActions = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-actions:closed')
  expect(archivedActions && visitTree(archivedActions).filter(node => node.type === 'Button').map(node => node.props?.key))
    .toEqual(['item-expand-all:closed', 'pivot:item:closed', 'pivot:provenance:item:closed'])
  await pane.press({ key: 'item-insert:closed' })
  expect(started.promptFills).toEqual([{ text: 'ledger item closed (#1: Closed task) ', mode: 'insert' }])
  await pane.unmount()
})

test('item expand-all fetches every missing preview in one exchange call', async ($, on) => {
  const snapshot = binarySnapshot()
  snapshot.items = [{ id: 'open', on: 'agent', text: 'Latest', n: 1, changedN: 7, history: [
    { n: 1, k: 1, on: 'agent', text: 'Raised' }, { n: 2, k: 1, text: 'Second' },
    { n: 6, k: 1, text: 'Third' }, { n: 7, k: 1, text: 'Latest' },
  ] }]
  const json = (ref: string) => ({ n: Number(ref.split('·')[0]), k: 1, prompt: 'Q', inputs: [], reply: `Reply ${ref.split('·')[0]}`, anchors: [] })
  const started = await start($, on, {}, { binary: (command, argv) => {
    if (command === 'show') return { stdout: JSON.stringify(snapshot) }
    const refs = argv.slice(3).filter(arg => arg.includes('·'))
    return { stdout: JSON.stringify(refs.length > 0 ? refs.map(json) : json(`${argv[3]}·1`)) }
  } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' }) // opens the latest event's preview by itself
  await pane.press({ key: 'item-expand-all:open' })
  const calls = started.processCalls.filter(call => call.argv[1] === 'exchange').map(call => call.argv.slice(3).filter(arg => arg !== '--log' && !arg.endsWith('.jsonl')))
  expect(calls).toEqual([['7', '--turn', '1', '--json'], ['1·1', '2·1', '6·1', '--json']])
  for (const n of [1, 2, 6, 7]) expect(await pane.find({ type: 'Box', key: `item-event:open:${n}:preview` })).not.toBeUndefined()
  expect((await pane.findAll({ type: 'Markdown' })).map(node => node.props.text).sort()).toEqual(['Reply 1', 'Reply 2', 'Reply 6', 'Reply 7'])
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} item expand-all toggles every timeline preview once and keeps archived actions minimal`, async ($, on) => {
    const snapshot = binarySnapshot()
    snapshot.items = [
      { id: 'open', on: 'working', text: 'Latest work', n: 1, changedN: 7, history: [
        { n: 1, k: 1, on: 'agent', text: 'Raised' },
        { n: 2, k: 1, on: 'user', text: 'Waiting' },
        { n: 6, k: 1, on: 'working', text: 'Updated', line: 1, lineId: 'target-paragraph' },
        { n: 7, k: 1, on: 'working', text: 'Latest work' },
      ] },
      { id: 'archived', on: 'done', text: 'Archived work', n: 1, changedN: 6, history: [
        { n: 1, k: 1, on: 'agent', text: 'Archived work' },
        { n: 6, k: 1, on: 'done', text: 'Closed' },
      ] },
    ]
    const replyFor = (n: string) => n === '6' ? 'Above\nTarget paragraph\nAfter' : `Reply ${n}`
    const started = await start($, on, {}, { binary: (command, argv) => {
      if (command === 'show') return { stdout: JSON.stringify(snapshot) }
      const refs = argv.slice(3).filter(arg => arg.includes('·'))
      // Several N·K refs answer one array, as the CLI does.
      if (refs.length > 0) return { stdout: `[${refs.map(ref => {
        const [n, k] = ref.split('·') as [string, string]
        return exchangeJsonFixture(`## #${n} prompt\nQuestion\n\n## reply\n${replyFor(n)}`,
          [argv[0]!, 'exchange', argv[2]!, n, '--turn', k, '--json'], {}, snapshot)
      }).join(',')}]` }
      return { stdout: `## #${argv[3]} prompt\nQuestion\n\n## reply\n${replyFor(argv[3]!)}` }
    } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:open' })
    // The glyph shows the children's state: ▶ none open, ▽ some (opening auto-expands one), ▼ all.
    expect((await pane.find({ type: 'Button', key: 'item-expand-all:open' }))?.props.label).toBe('▽ all')
    await pane.press({ key: 'item-expand-all:open' })
    const exchangeCalls = () => started.processCalls.filter(call => call.argv[1] === 'exchange')
      .flatMap(call => call.argv[3]!.includes('·')
        ? call.argv.slice(3).filter(arg => arg.includes('·')).map(arg => arg.split('·')[0]!) : [call.argv[3]!])
    expect(exchangeCalls().sort()).toEqual(['1', '2', '6', '7'])
    for (const n of [1, 2, 6, 7]) expect(await pane.find({ type: 'Box', key: `item-event:open:${n}:preview` })).not.toBeUndefined()
    const tree = visitTree(await serializedTree(pane))
    expect(tree.some(node => node.type === 'Text' && node.props?.dimColor !== true && node.props?.color === '#fcd34d' && textContent(node).startsWith('▐'))).toBe(true)
    // dimColor greys the glyph on this host, so the rail would lose its state hue.
    expect(tree.some(node => node.type === 'Text' && node.props?.dimColor === true && textContent(node).startsWith('▐'))).toBe(false)
    expect(tree.some(node => node.type === 'Box' && node.props?.width === 1 && node.props?.backgroundColor === '#fcd34d')).toBe(false)
    expect((await pane.find({ type: 'Button', key: 'item-expand-all:open' }))?.props.label).toBe('▼ all')
    const openActions = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-actions:open')
    expect(openActions && visitTree(openActions).filter(node => node.type === 'Button').map(node => node.props?.key))
      .toEqual(['item-expand-all:open', 'pivot:item:open', 'pivot:provenance:item:open', 'item-archive-done:open', 'item-archive-drop:open']) // least to most dangerous
    await pane.press({ key: 'item-expand-all:open' })
    for (const n of [1, 2, 6, 7]) expect(await pane.find({ type: 'Box', key: `item-event:open:${n}:preview` })).toBeUndefined()
    expect((await pane.find({ type: 'Button', key: 'item-expand-all:open' }))?.props.label).toBe('▶ all')
    expect(exchangeCalls().sort()).toEqual(['1', '2', '6', '7'])
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:archived:text' })
    const archivedActions = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-actions:archived')
    expect(archivedActions && visitTree(archivedActions).filter(node => node.type === 'Button').map(node => node.props?.key))
      .toEqual(['item-expand-all:archived', 'pivot:item:archived', 'pivot:provenance:item:archived'])
    expect((await pane.find({ type: 'Button', key: 'item-expand-all:archived' }))?.props.label).toBe('▽ all') // one auto-expanded of several
    await pane.unmount()
  })
}

for (const layout of [
  { surface: 'terminal' as const, width: 90, text: 'Short', inline: true }, // labelled pivots widen the action row
  { surface: 'terminal' as const, width: 56, text: 'Short', inline: false },
  { surface: 'terminal' as const, width: 40, text: 'A deliberately long task header', inline: false },
  { surface: 'desktop' as const, width: 28, text: 'A deliberately long task header', inline: true },
]) {
  test(`${layout.surface} archive controls ${layout.inline ? 'share' : 'follow'} the item header when width allows`, async ($, on) => {
    const snapshot = snapshotCopy()
    snapshot.items = [{ id: 'layout', on: 'agent', text: layout.text, n: 7, changedN: 7,
      history: [{ n: 7, k: 1, on: 'agent', text: layout.text }] }]
    await start($, on, {}, { snapshot })
    const pane = await $.ui.mount({ ...PANE, surface: layout.surface, props: { ...PANE.props, bodyColumns: layout.width } })
    await pane.press({ key: 'ask:layout' })
    const header = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-header:layout')!
    const keys = visitTree(header).filter(node => node.type === 'Button').map(node => node.props?.key)
    expect(keys.includes('item-archive-done:layout')).toBe(layout.inline)
    expect(keys.at(-1)).toBe('item-insert:layout') // the header always ends with it, inspected or not
    expect(keys.includes('item-expand-all:layout')).toBe(layout.inline)
    expect(await pane.find({ key: 'item-archive-done:layout' })).not.toBeUndefined()
    if (!layout.inline && layout.surface === 'terminal') {
      const label = await pane.find({ key: 'ask:layout' })
      expect(String(label?.props.label).split('\n').every(line => line.length <= layout.width - 2)).toBe(true)
    }
    if (layout.surface === 'desktop') expect((await pane.find({ key: 'ask:layout' }))?.props.label).toContain(layout.text)
    // The desktop knows no width: its header row may wrap, so actions drop below a long title instead of crushing it.
    expect((header.props as { flexWrap?: string } | undefined)?.flexWrap).toBe(layout.surface === 'desktop' || !layout.inline ? 'wrap' : 'nowrap')
    await pane.unmount()
  })
}

for (const layout of [
  { surface: 'terminal' as const, width: 90, inline: true }, // labelled pivots widen the action row
  { surface: 'terminal' as const, width: 40, inline: false },
  { surface: 'desktop' as const, width: 28, inline: true },
]) {
  test(`${layout.surface} archived expand-all shares its header only when it fits`, async ($, on) => {
    const snapshot = snapshotCopy()
    snapshot.items = [{ id: 'archived-layout', on: 'done', text: 'Archived task', n: 7, changedN: 7,
      history: [{ n: 7, k: 1, on: 'done', text: 'Archived task' }] }]
    await start($, on, {}, { snapshot })
    const pane = await $.ui.mount({ ...PANE, surface: layout.surface, props: { ...PANE.props, bodyColumns: layout.width } })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:archived-layout:text' })
    const tree = visitTree(await serializedTree(pane))
    const itemInline = tree.find(node => node.props?.key === 'item-inline:archived-layout')!
    const headerRow = visitTree(itemInline).find(node => node.children?.some(child => child.props?.key === 'item-header:archived-layout'))
    const inline = !!headerRow?.children?.some(child => child.props?.key === 'item-actions:archived-layout')
    expect(inline).toBe(layout.inline)
    expect(await pane.find({ key: 'item-insert:archived-layout' })).not.toBeUndefined()
    await pane.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} item headers end with ↙p, so a closed item drops into the prompt unopened`, async ($, on) => {
    const snapshot = snapshotCopy()
    const text = 'A deliberately long task header that cannot fit beside anything at all'
    snapshot.items = [
      { id: 'header', on: 'agent', text, n: 7, changedN: 7, history: [{ n: 7, k: 1, on: 'agent', text }] },
      { id: 'shelved', on: 'done', text: 'Archived task', n: 7, changedN: 7, history: [{ n: 7, k: 1, on: 'done', text: 'Archived task' }] },
    ]
    const started = await start($, on, {}, { snapshot })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 40 } })
    await pane.press({ key: 'archived-section-toggle' })
    const tree = visitTree(await serializedTree(pane))
    for (const id of ['header', 'shelved']) {
      // An open item's header is its own row; an archived item's header sits in a row beside its controls.
      const header = id === 'header' ? tree.find(node => node.props?.key === `item-header:${id}`)!
        : tree.find(node => node.children?.some(child => child.props?.key === `item-header:${id}`))!
      const buttons = visitTree(header).filter(node => node.type === 'Button')
      expect(buttons.at(-1)?.props?.key).toBe(`item-insert:${id}`)
      expect(buttons.at(-1)?.props?.label).toBe('↙p')
    }
    // The title gives up the button's columns ("↙p" and its gap) so the row never overflows.
    if (surface === 'terminal') expect(String((await pane.find({ key: 'ask:header' }))?.props.label).split('\n').every(line => line.length <= 40 - 2 - 3)).toBe(true)
    await pane.press({ key: 'item-insert:header' })
    expect(started.promptFills).toEqual([{ text: `ledger item header (#7: ${text}) `, mode: 'insert' }])
    expect(await pane.find({ key: 'item-actions:header' })).toBeUndefined() // pressing it does not open the item
    await pane.press({ key: 'ask:header' })
    expect(visitTree(await serializedTree(pane)).filter(node => node.props?.key === 'item-insert:header')).toHaveLength(1)
    await pane.unmount()
  })
}

for (const filled of [true, false]) {
  test(`item prompt insertion uses the raising exchange and reports ${filled ? 'success' : 'unavailable'}`, async ($, on) => {
    const snapshot = itemSnapshot()
    const started = await start($, on, {}, { snapshot, promptFilled: filled })
    const pane = await $.ui.mount(PANE)
    await pane.press({ key: 'ask:open' })
    await pane.press({ key: 'item-insert:open' })
    expect(started.promptFills).toEqual([{ text: 'ledger item open (#1: Edited task) ', mode: 'insert' }])
    expect(started.toasts).toEqual(filled ? [] : ['prompt box unavailable'])
    await pane.unmount()
  })
}

test('cancel and unrelated pane presses restore archive controls; a reload cancels a stale confirmation', async ($, on) => {
  const snapshot = itemSnapshot()
  await start($, on, {}, { snapshot, binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : `Exchange ${argv[3]} context` }) })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  await pane.press({ key: 'item-archive-done:open' })
  expect(await pane.find({ key: 'item-archive-confirm:open' })).not.toBeUndefined()
  expect(await pane.find({ key: 'item-insert:open' })).not.toBeUndefined() // Prompt insertion remains available during confirmation.
  await pane.press({ key: 'item-archive-cancel:open' })
  expect(await pane.find({ key: 'item-archive-done:open' })).not.toBeUndefined()
  await pane.press({ key: 'item-archive-drop:open' })
  await pane.press({ key: 'x:7' })
  expect(await pane.find({ key: 'item-archive-confirm:open' })).toBeUndefined()
  expect(await pane.find({ key: 'item-archive-drop:open' })).not.toBeUndefined()
  await pane.press({ key: 'item-archive-done:open' })
  await pane.press({ key: 'ask:open' }) // Collapsing an item cancels its pending action.
  await pane.press({ key: 'ask:open' })
  expect(await pane.find({ key: 'item-archive-done:open' })).not.toBeUndefined()
  await pane.press({ key: 'item-archive-drop:open' })
  snapshot.items.find(item => item.id === 'open')!.on = 'done'
  await completeTurn($)
  expect(await pane.find({ key: 'item-archive-confirm:open' })).toBeUndefined()
  expect(await pane.find({ key: 'item-archive-drop:open' })).toBeUndefined()
  await pane.unmount()
})

for (const state of ['done', 'dropped'] as const) {
test(`archiving an open item as ${state} uses the CLI, reloads and toasts the result`, async ($, on) => {
  const snapshot = itemSnapshot()
  const calls: string[][] = []
  const started = await start($, on, {}, { binary: (command, argv) => {
    calls.push([...argv])
    if (command === 'amend') {
      const item = snapshot.items.find(item => item.id === 'open')!
      item.on = state
      item.changedN = 7
      item.history.push({ n: 7, k: 1, on: state })
      return { stdout: '' }
    }
    return command === 'show' ? { stdout: JSON.stringify(snapshot) } : { stdout: `Exchange ${argv[3]} context` }
  } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  await pane.press({ key: `item-archive-${state === 'done' ? 'done' : 'drop'}:open` })
  expect(calls.filter(argv => argv[1] === 'amend')).toHaveLength(0) // First press only asks for confirmation.
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text === `${state === 'done' ? 'done' : 'drop'} open?` && node.props.dimColor)).toBe(true)
  expect(await pane.find({ key: 'item-archive-confirm:open' })).not.toBeUndefined()
  expect(await pane.find({ key: 'item-archive-cancel:open' })).not.toBeUndefined()
  await pane.press({ key: 'item-archive-confirm:open' })
  expect(calls.filter(argv => argv[1] === 'amend')).toHaveLength(1)
  expect(calls.find(argv => argv[1] === 'amend')).toEqual([
    'agent-ledger', 'amend', TRANSCRIPT, '--log', FILE, '--by', 'you', '--item', `open=${state}`,
  ])
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text?.includes('Archived items ('))).toBe(true)
  expect((await pane.find({ type: 'Button', key: 'closed:open:text' }))?.text).toContain('Edited task')
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text === (state === 'done' ? '✓ ' : '✗ '))).toBe(true)
  expect(started.toasts).toEqual([`archived open as ${state}`])
  expect(await pane.find({ key: 'item-archive-done:open' })).toBeUndefined()
  await pane.unmount()
})

}

test('a failed archive amendment reports stderr and leaves the item open', async ($, on) => {
  const snapshot = itemSnapshot()
  const started = await start($, on, {}, { binary: (command) => command === 'amend'
    ? { exitCode: 1, stderr: 'read-only log', stdout: '' } : { stdout: JSON.stringify(snapshot) } })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:open' })
  await pane.press({ key: 'item-archive-drop:open' })
  expect(started.processCalls.filter(call => call.argv[1] === 'amend')).toHaveLength(0)
  await pane.press({ key: 'item-archive-confirm:open' })
  expect(started.toasts.some(text => text.includes('read-only log'))).toBe(true)
  expect((await pane.find({ type: 'Button', key: 'ask:open' }))?.text).toContain('Edited task')
  expect(await pane.find({ key: 'item-archive-drop:open' })).not.toBeUndefined()
  await pane.unmount()
})

test('InfoNotice and notification rows strip ledger trailers before rendering', async ($, on) => {
  const trailer = '<!-- ledger {"gist":"hidden"} -->'
  let notice = ''
  let notification = ''
  on('ui.render', { component: 'InfoNotice' }, ($, e) => {
    notice = e.props.text
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })
  on('ui.render', { component: 'UserMessage' }, ($, e) => {
    notification = e.props.text
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })
  await start($, on, {})
  const info = await $.ui.mount({
    plugin: 'ledger', component: 'InfoNotice', requestId: 'away-summary', surface: 'terminal',
    props: { text: `While you were away ${trailer}\n${trailer}`, command: null },
  })
  await info.unmount()
  const userMessage = await $.ui.mount({
    plugin: 'ledger', component: 'UserMessage', requestId: 'notification', surface: 'terminal',
    props: { text: `Task summary ${trailer}\n${trailer}`, origin: { kind: 'task-notification' }, isExpanded: true },
  })
  await userMessage.unmount()

  expect(notice).toBe(`While you were away ${trailer}`)
  expect(notification).toBe(`Task summary ${trailer}`)
})

test('an empty CLI snapshot produces the empty-ledger state', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = []
  snapshot.items = []
  await start($, on, {}, { snapshot })
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /No ledger yet/ }))?.text).toContain('No ledger yet')
  await ui.unmount()
})

test('pending prompt labels use the normalized snapshot text and counts use singular thread', async ($, on) => {
  engineBand(on)
  await start($, on, {}, {
    snapshot: pendingSnapshot(['First line\nsecond line']),
  })
  const ui = await $.ui.mount(PANE)
  const pending = await ui.find({ type: 'Button', key: 'x:1' })

  expect(pending?.text).toContain('First line')
  expect(pending?.text).toContain('second line')
  expect(pending?.props.dimColor).toBe(true)
  expect(pending?.props.key).toBe('x:1')
  const paneText = (await ui.findAll({ type: 'Text' })).map(item => item.text ?? '').join('\n')
  expect(paneText).toContain('1 exchanges · 1 thread')
  await ui.unmount()

  const band = await $.ui.mount(BAND)
  const bandText = (await band.findAll({ type: 'Text' })).map(item => item.text ?? '').join('\n')
  expect(bandText).toContain('1 exchanges · 1 thread')
  await band.unmount()
})

test('compaction dividers appear after the exchange they follow', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = snapshot.exchanges.slice(0, 2)
  snapshot.items = []
  snapshot.compactions = [{ n: 1, trigger: 'manual', preTokens: 427000, postTokens: 14000 }]
  await start($, on, {}, { snapshot })
  const ui = await $.ui.mount(PANE)
  const labels = (await ui.findAll({ type: 'Text' })).map(item => item.text ?? '')

  expect(labels.some(text => text.includes('── compacted (manual) 427k→14k ──'))).toBe(true)
  await ui.unmount()
})

test('session title changes render from CLI title history with their source', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = snapshot.exchanges.slice(0, 3)
  snapshot.items = []
  snapshot.titles = [
    { n: 1, title: 'Auto named', by: 'auto' },
    { n: 2, title: 'Ledger named', by: 'agent' },
    { n: 3, title: 'Hand named', by: 'you' },
  ]
  await start($, on, {}, { snapshot })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'expand-all' })
  const labels = (await ui.findAll({ type: 'Text' })).map(item => item.text ?? '').filter(text => text.includes('✎'))

  expect(labels).toEqual([
    '── ✎ [auto] Auto named ──',
    '── ✎ [agent] Ledger named ──',
    '── ✎ [you] Hand named ──',
  ])
  await ui.unmount()
})

test('a collapsed thread row lists the title changes inside it', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = snapshot.exchanges.slice(0, 3)
  snapshot.items = []
  snapshot.titles = [
    { n: 1, title: 'Auto named', by: 'auto' },
    { n: 3, title: 'Hand named', by: 'you' },
  ]
  await start($, on, {}, { snapshot })
  const ui = await $.ui.mount(PANE)
  const titles = async () => (await ui.findAll({ type: 'Text' })).map(item => (item.text ?? '').trim()).filter(text => text.includes('✎'))
  // Close every thread: each title change still shows once, under its thread's row.
  for (const key of (await ui.findAll({ type: 'Button' })).map(b => b.key ?? '').filter(key => key.startsWith('thread:'))) {
    const label = (await ui.find({ key }))?.props.label ?? ''
    if (String(label).startsWith('▼')) await ui.press({ key })
  }
  expect((await ui.findAll({ type: 'Button' })).filter(b => (b.key ?? '').startsWith('thread:')).length).toBeGreaterThan(0)
  expect((await ui.findAll({ type: 'Button' })).filter(b => (b.key ?? '').startsWith('thread:')).every(b => String(b.props.label).startsWith('▶'))).toBe(true)
  expect(await titles()).toEqual(['── ✎ [auto] Auto named ──', '── ✎ [you] Hand named ──'])
  // Opening them shows each title once, after its exchange, not again on the thread row.
  await ui.press({ key: 'expand-all' })
  expect(await titles()).toEqual(['── ✎ [auto] Auto named ──', '── ✎ [you] Hand named ──'])
  await ui.unmount()
})

test('manual backfill batches pending CLI exchanges and uses fetched exchange text', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = Array.from({ length: 7 }, (_, index) => {
    const n = index + 1
    const finalId = n === 1 ? `f${n}` : null
    return { n, promptId: `p${n}`, finalId, prompt: `Prompt ${n}`,
      gist: n === 1 ? 'Existing' : '', thread: n === 1 ? 'Existing topic' : undefined, pending: n !== 1,
      turns: [{ k: 1, trigger: 'you' as const, startId: `p${n}`, finalId, ...(n === 1 ? { gist: 'Existing' } : {}) }] }
  })
  const processCalls: string[][] = []
  const started = await start($, on, {}, {
    snapshot,
    binary: (command, argv) => {
      processCalls.push([...argv])
      return command === 'show' ? { stdout: JSON.stringify(snapshot) }
        : command === 'exchange' ? { stdout: `## #${argv[4]} prompt\nPrompt ${argv[4]}\n\n## reply\nAnswer ${argv[4]}` }
          : { stdout: 'Amended' }
    },
    modelResponse: (_, call) => {
      const annotations = (call === 1 ? [2, 3, 4, 5, 6] : [7]).map(n => ({
        n, gist: `Backfilled ${n}`, thread: 'Backfilled topic',
      }))
      for (const annotation of annotations) {
        const exchange = snapshot.exchanges.find(exchange => exchange.n === annotation.n)!
        exchange.gist = annotation.gist
        exchange.thread = annotation.thread
      }
      return { text: JSON.stringify(annotations) }
    },
  })
  const ui = await $.ui.mount(PANE)
  expect(await texts(ui)).toContain('[Backfill 6 pending (Haiku)]')
  await ui.press({ key: 'backfill' })
  expect(started.modelCalls.map(call => call.model)).toEqual(['haiku', 'haiku'])
  expect(started.modelCalls[0]!.prompt).toContain('Previous thread label: Existing topic')
  expect(started.modelCalls[0]!.prompt).toContain('Prompt 2')
  expect(started.modelCalls[0]!.prompt).not.toContain('<!-- ledger')
  expect(started.modelCalls[1]!.prompt).toContain('Previous thread label: Backfilled topic')
  expect(processCalls.some(argv => argv[1] === 'exchange')).toBe(true)
  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([FILE, FILE])
  await ui.unmount()
})

test('backfill progress appears in the band while completion is pending', async ($, on) => {
  engineBand(on)
  let finish!: () => void
  let notifyStarted!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  const modelStarted = new Promise<void>(resolve => { notifyStarted = resolve })
  const started = await start($, on, {}, {
    snapshot: pendingSnapshot(['Pending request']),
    modelResponse: async () => {
      notifyStarted()
      await waiting
      return { text: '[{"n":1,"gist":"Summarized request","thread":"Request"}]' }
    },
  })
  const pane = await $.ui.mount(PANE)
  const pressing = pane.press({ key: 'backfill' })
  await modelStarted
  const band = await $.ui.mount(BAND)

  expect((await band.findAll({ type: 'Text' })).some(item => item.text?.includes('backfilling 0/1'))).toBe(true)
  finish()
  await pressing
  await band.unmount()
  await pane.unmount()
})

test('manual backfill skips exchanges completed while the model runs', async ($, on) => {
  const snapshot = pendingSnapshot(['Pending request'])
  const started = await start($, on, {}, {
    snapshot,
    modelResponse: () => {
      snapshot.exchanges[0]!.finalId = 'f1'
      snapshot.exchanges[0]!.pending = false
      snapshot.exchanges[0]!.gist = 'Current answer'
      snapshot.items.push({ id: 'keep', on: 'agent', text: 'Preserve ask', n: 1, changedN: 1,
        history: [{ n: 1, k: 1, on: 'agent', text: 'Preserve ask' }] })
      return { text: '[{"n":1,"gist":"Backfill summary","thread":"Backfill topic"}]' }
    },
  })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'backfill' })

  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([])
  expect(started.processCalls.some(call => call.argv[1] === 'amend')).toBe(false)
  expect((await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'show' } as never)).result).toContain('Preserve ask')
  await pane.unmount()
})

test('invalid backfill output stops with an error toast', async ($, on) => {
  const started = await start($, on, {}, {
    snapshot: pendingSnapshot(Array.from({ length: 6 }, (_, index) => `Pending request ${index + 1}`)),
    modelResponse: () => ({ text: 'not JSON' }),
  })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'backfill' })

  expect(started.toasts.some(text => text.includes('valid annotations'))).toBe(true)
  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([])
  expect(started.modelCalls).toHaveLength(1)
  await pane.unmount()
})

test('manual backfill stops and reports model failures', async ($, on) => {
  const started = await start($, on, {}, {
    snapshot: pendingSnapshot(['Pending request']),
    modelResponse: () => ({ error: 'api-error' }),
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'backfill' })

  expect(started.toasts.some(text => text.includes('api-error'))).toBe(true)
  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([])
  expect(started.modelCalls).toHaveLength(1)
  await ui.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} assistant item links open the chrono inspector`, async ($, on) => {
    const snapshot = itemSnapshot()
    snapshot.items[0]!.id = 'known-id'
    on('clock.sleep', () => ({ value: undefined }))
    const inspected: unknown[] = []
    on('state.set', async (_, e, next) => {
      if (e.plugin === 'ledger' && e.key === 'inspected') inspected.push(e.value)
      return next(e)
    })
    const started = await start($, on, {}, { snapshot, view: 'semantic' })
    const reply = await $.ui.mount({
      plugin: 'ledger', component: 'AssistantMessage', requestId: 'reply', surface,
      props: { text: 'see `known-id` and `unknown` and `closed`', isFirstOfReply: true },
    })
    const markdown = await reply.find({ type: 'Markdown' })
    expect(markdown?.props.text).toBe('see [`known-id`](https://ledger.invalid/item/known-id) and `unknown` and [`closed`](https://ledger.invalid/item/closed)')
    expect(markdown?.props.pressableLinks).toEqual(['https://ledger.invalid/item/known-id', 'https://ledger.invalid/item/closed'])
    // The host draws a link it would not open (not https:, http: or file:) as plain text, which no click reaches.
    expect((markdown?.props.pressableLinks as string[] | undefined)?.every(href => /^(https?|file):/.test(href))).toBe(true)
    expect((await reply.findAll({ type: 'Text' })).filter(node => textContent(node as RenderNode) !== '●')).toHaveLength(0)
    await $.ui.press({ plugin: 'ledger', key: markdown!.key!, surface, link: { href: 'https://ledger.invalid/item/known-id' } })
    expect(started.panes.has('ledger')).toBe(true)
    expect(inspected.at(-1)).toEqual(['known-id'])
    const pane = await $.ui.mount(PANE)
    expect(started.viewChoice()).toBe('chrono')
    expect(await pane.find({ key: 'item-event:known-id:1:fields' })).not.toBeUndefined()
    // Pressing again keeps the inspector expanded instead of toggling it shut.
    await $.ui.press({ plugin: 'ledger', key: markdown!.key!, surface, link: { href: 'https://ledger.invalid/item/known-id' } })
    expect(inspected.at(-1)).toEqual(['known-id'])
    await $.ui.press({ plugin: 'ledger', key: markdown!.key!, surface, link: { href: 'https://ledger.invalid/item/closed' } })
    expect(inspected.at(-1)).toEqual(['known-id', 'closed'])
    expect(await pane.find({ key: 'item-event:closed:1:fields' })).not.toBeUndefined()
    await pane.unmount()
    await reply.unmount()
  })
}

test('assistant item links rebuild charts leaves and preserve the engine and diagram', async ($, on) => {
  const snapshot = itemSnapshot()
  snapshot.items[0]!.id = 'known-id'
  on('clock.sleep', () => ({ value: undefined }))
  const inspected: unknown[] = []
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'inspected') inspected.push(e.value)
    return next(e)
  })
  let chartsCalls = 0
  // Test hooks sit beneath ledger, just as charts does in the render chain.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    chartsCalls++
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    return <Box flexDirection="column">
      {await next({ ...e, props: { ...e.props, text: 'lead `known-id`' } })}
      <Markdown key="charts-tail" text={'see `known-id`\n```\n`closed`\n```'} />
      <Box><Markdown key="charts-second" text={'also `closed`'} /></Box>
      <Markdown key="charts-plain" text="no item here" />
      <Text key="charts-diagram">diagram stand-in</Text>
      <Button key="charts-open" onPress={() => {}}><Text>open</Text></Button>
    </Box>
  })
  const started = await start($, on, {}, { snapshot, view: 'semantic' })
  const args = {
    plugin: 'ledger', component: 'AssistantMessage' as const, requestId: 'diagram-reply', surface: 'terminal' as const,
    props: { text: 'lead `known-id`\n\n```mermaid\nflowchart LR\n  A --> B\n```\nsee `known-id` and `closed`', isFirstOfReply: true },
  }
  const reply = await $.ui.mount(args)
  const leaves = (await reply.findAll({ type: 'Markdown' })).filter(leaf => leaf.key?.startsWith('ledger-item-links-'))
  expect(leaves).toHaveLength(2)
  expect(leaves[0]?.props.text).toBe('see [`known-id`](https://ledger.invalid/item/known-id)\n```\n`closed`\n```')
  expect(leaves[1]?.props.text).toBe('also [`closed`](https://ledger.invalid/item/closed)')
  expect(leaves[0]?.key === leaves[1]?.key).toBe(false)
  expect((await reply.findAll({ type: 'Text' })).some(node => node.text === 'diagram stand-in')).toBe(true)
  expect(await reply.findAll({ type: 'engine' })).toHaveLength(1)
  expect((await reply.find({ key: 'charts-plain' }))?.props.text).toBe('no item here')
  await $.ui.press({ plugin: 'ledger', key: leaves[0]!.key!, surface: 'terminal', link: { href: 'https://ledger.invalid/item/known-id' } })
  expect(started.panes.has('ledger')).toBe(true)
  expect(inspected.at(-1)).toEqual(['known-id'])
  const pane = await $.ui.mount(PANE)
  expect(started.viewChoice()).toBe('chrono')
  expect(await pane.find({ key: 'item-event:known-id:1:fields' })).not.toBeUndefined()
  await $.ui.press({ plugin: 'ledger', key: leaves[1]!.key!, surface: 'terminal', link: { href: 'https://ledger.invalid/item/closed' } })
  expect(inspected.at(-1)).toEqual(['known-id', 'closed'])
  await pane.unmount()
  await reply.unmount()
  const callsBefore = chartsCalls
  const again = await $.ui.mount(args)
  expect(await again.findAll({ type: 'engine' })).toHaveLength(1)
  // A walked tree is fetched again each draw: the charts beneath keep their own pressables and updates.
  expect(chartsCalls).toBe(callsBefore + 1)
  expect(await again.find({ key: 'charts-open' })).not.toBeUndefined()
  expect((await again.findAll({ type: 'Markdown' })).filter(leaf => leaf.key?.startsWith('ledger-item-links-'))).toHaveLength(2)
  await again.unmount()
})

test('assistant item links keep whole-reply linking for vega-lite without charts', async ($, on) => {
  await start($, on, {}, { snapshot: itemSnapshot() })
  const text = 'see `open`\n```vega-lite\n{"mark":"bar"}\n```'
  const reply = await $.ui.mount({
    plugin: 'ledger', component: 'AssistantMessage', requestId: 'vega-reply', surface: 'terminal',
    props: { text, isFirstOfReply: true },
  })
  expect((await reply.find({ key: 'ledger-item-links' }))?.props.text).toBe('see [`open`](https://ledger.invalid/item/open)\n```vega-lite\n{"mark":"bar"}\n```')
  await reply.unmount()
})

// A hook's own AssistantMessage tree draws in the row's place, so replacing core's engine drawing
// with a bare Markdown dropped the terminal's reply frame: the blank row above, the `●` opening a
// reply and the two-cell indent of every line.
test('terminal assistant item links keep the reply frame core draws', async ($, on) => {
  await start($, on, {}, { snapshot: itemSnapshot() })
  for (const isFirstOfReply of [true, false]) {
    const reply = await $.ui.mount({
      plugin: 'ledger', component: 'AssistantMessage', requestId: `frame-${isFirstOfReply}`, surface: 'terminal',
      props: { text: 'see `open`', isFirstOfReply },
    })
    const frame = await reply.find({ key: 'ledger-reply-frame' })
    expect(frame?.props).toMatchObject({ flexDirection: 'row', marginTop: 1 })
    expect((await reply.find({ key: 'ledger-reply-gutter' }))?.props).toMatchObject({ width: 2, flexShrink: 0 })
    expect((await reply.findAll({ type: 'Text' })).map(node => textContent(node as RenderNode))).toEqual(isFirstOfReply ? ['●'] : [])
    expect((await reply.find({ key: 'ledger-item-links' }))?.props.text).toBe('see [`open`](https://ledger.invalid/item/open)')
    await reply.unmount()
  }
})

test('assistant item links leave a charts tree with no linkable leaves unchanged', async ($, on) => {
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const { Box, Markdown, Text } = $.ui.resolve(e)
    return <Box>{await next(e)}<Markdown key="plain-tail" text="no item here" /><Text key="diagram">diagram</Text></Box>
  })
  await start($, on, {}, { snapshot: itemSnapshot() })
  const reply = await $.ui.mount({
    plugin: 'ledger', component: 'AssistantMessage', requestId: 'plain-chart', surface: 'terminal',
    props: { text: 'lead `open`\n```dot\na -> b\n```', isFirstOfReply: true },
  })
  expect(await reply.findAll({ type: 'engine' })).toHaveLength(1)
  expect((await reply.find({ key: 'plain-tail' }))?.props.text).toBe('no item here')
  expect((await reply.findAll({ type: 'Text' })).some(node => node.text === 'diagram')).toBe(true)
  expect(await reply.find({ key: 'ledger-item-links' })).toBeUndefined()
  await reply.unmount()
})

test('assistant item links reuse their element and rewrite only when text changes', async ($, on) => {
  const drawings: unknown[] = []
  on('ui.render', { component: 'AssistantMessage' }, async (_, e, next) => {
    const result = await next(e)
    drawings.push(result)
    return result
  })
  await start($, on, {}, { snapshot: itemSnapshot() })
  const args = { plugin: 'ledger', component: 'AssistantMessage' as const, requestId: 'cached-reply', surface: 'terminal' as const,
    props: { text: 'see `open`', isFirstOfReply: true } }
  const first = await $.ui.mount(args)
  const content = (await first.find({ type: 'Markdown' }))?.props.text
  await first.unmount()
  const second = await $.ui.mount(args)
  expect((await second.find({ type: 'Markdown' }))?.props.text).toBe(content)
  // Ledger forwards once on the first draw, then returns its cached linked element.
  expect(drawings).toHaveLength(1)
  await second.unmount()
  const changed = await $.ui.mount({ ...args, props: { ...args.props, text: 'now `closed`' } })
  expect((await changed.find({ type: 'Markdown' }))?.props.text).toContain('https://ledger.invalid/item/closed')
  await changed.unmount()
})

test('assistant item links recognize bare ids and protect markdown and URLs', async ($, on) => {
  await start($, on, {}, { snapshot: itemSnapshot() })
  const link = (text: string) => `[${text}](https://ledger.invalid/item/open)`
  const cases: [string, string][] = [
    ['open', link('open')],
    ['see open, unknown and `open`.', `see ${link('open')}, unknown and ${link('`open`')}.`],
    ['(open) ~/x/open', `(${link('open')}) ~/x/${link('open')}`],
    ['open-ended Open xopen open2 _open open_ OPEN open-X X-open', 'open-ended Open xopen open2 _open open_ OPEN open-X X-open'],
    ['https://example.test/open http://open.test/open?x=open', 'https://example.test/open http://open.test/open?x=open'],
    ['[open](https://example.test/open) [see `open`](./open)', '[open](https://example.test/open) [see `open`](./open)'],
    ['![open](./open) [open](https://example.test/a(open))', '![open](./open) [open](https://example.test/a(open))'],
    ['<open> <https://example.test/open>', '<open> <https://example.test/open>'],
    ['[open](https://example.test/a(b(c))/open)', '[open](https://example.test/a(b(c))/open)'],
    ['[open](./open)open', '[open](./open)' + link('open')],
    ['[open](./target "a) open") open', '[open](./target "a) open") ' + link('open')],
    ['```\n`unclosed\n```\nopen', '```\n`unclosed\n```\n' + link('open')],
    ['[open][ref]\n\n[ref]: /target', '[open][ref]\n\n[ref]: /target'],
    ['``see `x` open``', '``see `x` open``'],
    ['`see open` ``open`` `unknown`', '`see open` ' + link('``open``') + ' `unknown`'],
    ['```ts\nopen\n```\nopen\n~~~\nopen\n~~~', '```ts\nopen\n```\n' + link('open') + '\n~~~\nopen\n~~~'],
  ]
  for (const [index, [text, expected]] of cases.entries()) {
    const reply = await $.ui.mount({ plugin: 'ledger', component: 'AssistantMessage', requestId: `bare-${index}`, surface: 'terminal',
      props: { text, isFirstOfReply: true } })
    const linked = await reply.find({ key: 'ledger-item-links' })
    if (text === expected) expect(linked).toBeUndefined()
    else expect(linked?.props.text).toBe(expected)
    await reply.unmount()
  }
})

test('assistant item links skip fenced code and preserve untouched blocks', async ($, on) => {
  let forwarded = ''
  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => {
    forwarded = e.props.text
    if (e.props.text.startsWith('```\n`open`\n```\nsee')) return next(e)
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })
  await start($, on, {}, { snapshot: itemSnapshot() })
  for (const text of ['see `unknown`', '```ts\n`open`\n```', '~~~\n`closed`\n~~~', '```\n`open`']) {
    const reply = await $.ui.mount({ plugin: 'ledger', component: 'AssistantMessage', requestId: 'reply', surface: 'terminal',
      props: { text, isFirstOfReply: true } })
    expect(forwarded).toBe(text)
    expect(await reply.findAll({ type: 'Markdown' })).toHaveLength(0)
    await reply.unmount()
  }
  const text = '```\n`open`\n```\nsee `open`\n~~~\n`closed`\n~~~'
  const reply = await $.ui.mount({ plugin: 'ledger', component: 'AssistantMessage', requestId: 'reply', surface: 'terminal',
    props: { text, isFirstOfReply: false } })
  expect((await reply.find({ type: 'Markdown' }))?.props.text).toBe('```\n`open`\n```\nsee [`open`](https://ledger.invalid/item/open)\n~~~\n`closed`\n~~~')
  await reply.unmount()
  const summary = await $.ui.mount({ plugin: 'ledger', component: 'AssistantMessage', requestId: 'summary', surface: 'terminal',
    props: { text: '`open`', isFirstOfReply: true, isSummary: true } })
  expect(forwarded).toBe('`open`')
  expect(await summary.findAll({ type: 'Markdown' })).toHaveLength(0)
  await summary.unmount()
})

test('assistant item links leave messages alone without a loaded ledger', async ($, on) => {
  let forwarded = ''
  on('ui.render', { component: 'AssistantMessage' }, ($, e) => {
    forwarded = e.props.text
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })
  await start($, on, {}, { binary: () => ({ stdout: '', exitCode: 1 }) })
  const reply = await $.ui.mount({ plugin: 'ledger', component: 'AssistantMessage', requestId: 'reply', surface: 'terminal',
    props: { text: 'see `open`', isFirstOfReply: true } })
  expect(forwarded).toBe('see `open`')
  expect(await reply.findAll({ type: 'Markdown' })).toHaveLength(0)
  await reply.unmount()
})

test('assistant messages hide only the ledger trailer line', async ($, on) => {
  let rendered = ''
  on('ui.render', { component: 'AssistantMessage' }, ($, e) => {
    rendered = e.props.text
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })
  await start($, on, {})
  const ui = await $.ui.mount({
    plugin: 'ledger',
    component: 'AssistantMessage',
    requestId: 'reply',
    surface: 'terminal',
    props: { text: 'Visible reply\n<!-- ledger {"gist":"hidden"} -->', isFirstOfReply: true },
  })

  expect(rendered).toBe('Visible reply')
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Visible reply')
  await ui.unmount()
})

test('prompt.compose adds the session section only for interactive non-teammate prompts', async ($, on) => {
  await start($, on, {})
  const interactive = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  expect(interactive.sections.map(section => section.text).join('\n')).toContain('## Session ledger')
  expect(interactive.sections.find(section => section.id === 'ledger:session-ledger')?.scope).toBe('session')
  const teammate = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: ['teammate'] })
  expect(teammate.sections.some(section => section.text.includes('## Session ledger'))).toBe(false)
})

for (const trailer of ['v3', 'v2', 'other', undefined]) {
  // v3 inline markers are the default; only an explicit v2 keeps the hidden-trailer instruction.
  test(`prompt.compose selects the ${trailer === 'v2' ? 'v2' : 'v3'} instruction for trailer=${trailer}`, async ($, on) => {
    await start($, on, {}, { env: { AGENT_LEDGER_TRAILER: trailer ?? '' } })
    const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
    expect(composed.sections.find(section => section.id === 'ledger:session-ledger')?.text).toBe(
      trailer === 'v2'
        ? '## Session ledger\nInstruction text from the plugin file.'
        : '## Session ledger\nV3 inline marker instruction from the plugin file.',
    )
  })
}

test('prompt.context carries no per-request ledger block', async ($, on) => {
  await start($, on, {})
  const context = await $.prompt.context({ blocks: [] })
  expect(context.blocks.some(block => block.name.startsWith('ledger:'))).toBe(false)
})

test('prompt.compose leaves the instruction to the launch shim when it supplied one', async ($, on) => {
  await start($, on, {}, { env: { LEDGER_INSTRUCTION: 'shim' } })
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  expect(composed.sections.some(section => section.id === 'ledger:session-ledger')).toBe(false)
})

test('the ledger tool returns CLI summary text and emits an amend command for the selected item', async ($, on) => {
  const calls: string[][] = []
  const snapshot = itemSnapshot()
  const started = await start($, on, {}, { binary: (command, argv) => {
    calls.push([...argv])
    return command === 'show' && argv.includes('--json') ? { stdout: JSON.stringify(snapshot) }
      : command === 'show' ? { stdout: 'Open items (now at #7):\nb (raised #1, 0 exchanges ago): Edited task' }
        : { stdout: 'Amended #7' }
  } })
  const shown = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'show' } as never)
  expect(shown.result).toContain('Open items (now at #7):')
  expect(shown.result).toContain('b (raised #1, 0 exchanges ago): Edited task')
  expect(calls.some(call => JSON.stringify(call) === JSON.stringify(['agent-ledger', 'show', TRANSCRIPT, '--log', FILE]))).toBe(true)

  await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'amend', n: 7, gist: 'Improve the mod', thread: 'Now', title: 'CLI title',
    items: [{ id: 'open', on: 'user', text: 'Wait for review' }] } as never)
  expect(calls.find(call => call[1] === 'amend')).toEqual(['agent-ledger', 'amend', TRANSCRIPT, '--log', FILE, '--by', 'agent', '--at', '7',
    '--item', 'open=user:Wait for review', '--gist', 'Improve the mod', '--thread', 'Now', '--title', 'CLI title'])
  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([])
})

test('/ledger reloads the latest CLI snapshot before opening its pane', async ($, on) => {
  const snapshot = pendingSnapshot(['Before reload'])
  const started = await start($, on, {}, { snapshot })
  started.snapshots[TRANSCRIPT]!.exchanges.push({ n: 2, promptId: 'p2', finalId: null, prompt: 'Freshly loaded prompt', gist: '', pending: true,
    turns: [{ k: 1, trigger: 'you', startId: 'p2', finalId: null }] })

  const shows = () => started.processCalls.filter(call => call.argv[1] === 'show' && call.argv.includes('--json')).length
  const before = shows()
  await $.command.run({ command: 'ledger', args: '' } as never)
  const ui = await $.ui.mount(PANE)
  expect((await texts(ui)).some(text => text.includes('Freshly loaded prompt'))).toBe(true)
  // Exactly one fresh snapshot for the command (start-up loads, including the title's, came before).
  expect(shows() - before).toBe(1)
  expect(started.processCalls.some(call => call.argv[0] === 'jq')).toBe(false)
  await ui.unmount()
})

test('CLI snapshot lookup uses the session transcript in another project directory', async ($, on) => {
  const fallback = `${CONFIG}/projects/-old-work-dir/s1.jsonl`
  const snapshot = pendingSnapshot(['Found through fallback'])
  const started = await start($, on, {}, {
    snapshots: { [fallback]: snapshot },
    projectDirs: ['-work-demo', '-old-work-dir'],
  })
  const show = started.processCalls.find(call => call.argv[1] === 'show')!
  expect(show.argv).toEqual(['agent-ledger', 'show', '--json', fallback, '--log', FILE])
  const ui = await $.ui.mount(PANE)
  expect((await texts(ui)).some(text => text.includes('Found through fallback'))).toBe(true)
  await ui.unmount()
})

test('headless sessions do not compose the ledger section or rename the session', async ($, on) => {
  const started = await start($, on, {}, { interactive: false })
  expect(started.renameCalls).toEqual([])
  const result = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: ['print'] })
  expect(result.sections.some(section => section.text.includes('## Session ledger'))).toBe(false)
})

test('the session title is applied after load and only again when CLI metadata changes', async ($, on) => {
  let title = 'Ledger work'
  const snapshot = snapshotCopy()
  const started = await start($, on, {}, {
    snapshot,
    onTurnComplete: snapshots => { snapshots[TRANSCRIPT]!.session.title = title },
  })
  const complete = () => $.turn.complete({ answer: 'Done', isAborted: false, reason: 'answer', turnId: 't1', durationMs: 1 } as never)

  expect(started.renameCalls).toEqual([{ command: 'rename', args: 'Ledger work' }])
  await complete()
  await complete()
  expect(started.renameCalls).toEqual([{ command: 'rename', args: 'Ledger work' }])

  title = 'A newer title'
  await complete()
  await complete()
  expect(started.renameCalls).toEqual([
    { command: 'rename', args: 'Ledger work' },
    { command: 'rename', args: 'A newer title' },
  ])

  const manual = await $.command.run({ command: 'ledger', args: 'title' } as never)
  expect(manual.text).toContain('Renaming the session to “A newer title”.')
  // The manual rename runs after the command answers; let it settle inside the test.
  for (let i = 0; i < 200 && started.renameCalls.length < 3; i++) await Promise.resolve()
  expect(started.renameCalls.at(-1)).toEqual({ command: 'rename', args: 'A newer title' })
})

test('the rename reminder credits the ledger for its own titles and the user for theirs', async ($, on) => {
  await start($, on, {})
  const stored = async (text: string, origin: object) => {
    const row = await $.session.append({
      message: { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text }] },
      door: 'command', origin, uuid: 'u1',
    } as never) as unknown as { message: { content: { text: string }[] } }
    return row.message.content[0]!.text
  }
  const named = '<system-reminder>\nThe user named this session "The user named this session". This may indicate the session\'s focus or intent.\n</system-reminder>'
  const taken = '<system-reminder>\nThe user asked to name this session "A"; another live session on this machine already holds that name, so this session is now "A-2".\n</system-reminder>'
  const ledger = { kind: 'plugin', name: 'ledger' }

  expect(await stored(named, ledger)).toBe(named.replace('The user', 'The ledger plugin'))
  expect(await stored(taken, ledger)).toBe(taken.replace('The user', 'The ledger plugin'))
  expect(await stored('The user named this session', ledger)).toBe('The user named this session')
  for (const origin of [{ kind: 'composer' }, { kind: 'plugin', name: 'other' }]) {
    expect(await stored(named, origin)).toBe(named)
  }
})

test('a title the agent sets shows in the threads list on the turn that set it', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.titles = []
  await start($, on, {}, {
    snapshot,
    onTurnComplete: snapshots => { snapshots[TRANSCRIPT]!.session.title = 'A newer title' },
    onRename: (snapshots, title) => { snapshots[TRANSCRIPT]!.titles.push({ n: 7, title, by: 'agent' }) },
  })
  const ui = await $.ui.mount(PANE)
  await $.turn.complete({ answer: 'Done', isAborted: false, reason: 'answer', turnId: 't1', durationMs: 1 } as never)
  const titles = (await ui.findAll({ type: 'Text' })).map(item => (item.text ?? '').trim()).filter(text => text.includes('✎'))
  expect(titles).toContain('── ✎ [agent] A newer title ──')
  await ui.unmount()
})

test('a hand-typed /rename shows in the threads list without waiting for the next exchange', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.titles = []
  const started = await start($, on, {}, {
    snapshot,
    onRename: (snapshots, title) => { snapshots[TRANSCRIPT]!.titles.push({ n: 7, title, by: 'you' }) },
  })
  const ui = await $.ui.mount(PANE)
  const shows = started.processCalls.length
  await $.command.run({ command: 'rename', args: 'Typed by hand', origin: { kind: 'composer' } } as never)
  expect(started.renameCalls.at(-1)).toEqual({ command: 'rename', args: 'Typed by hand' })
  for (let i = 0; i < 200 && started.processCalls.length === shows; i++) await Promise.resolve()
  let titles: string[] = []
  for (let i = 0; i < 200 && !titles.includes('── ✎ [you] Typed by hand ──'); i++) {
    await Promise.resolve()
    titles = (await ui.findAll({ type: 'Text' })).map(item => (item.text ?? '').trim()).filter(text => text.includes('✎'))
  }
  expect(titles).toContain('── ✎ [you] Typed by hand ──')
  await ui.unmount()
})

test('a rejected title is recorded and toasted only once', async ($, on) => {
  const started = await start($, on, {}, { renameError: 'rename refused' })
  const complete = () => $.turn.complete({ answer: 'Done', isAborted: false, reason: 'answer', turnId: 't1', durationMs: 1 } as never)

  await complete()
  await complete()
  expect(started.renameCalls).toEqual([{ command: 'rename', args: 'Ledger work' }])
  expect(started.toasts).toHaveLength(1)
  expect(started.toasts[0]).toContain('/rename refused:')
  expect(started.toasts[0]).toContain('rename refused')
})

test('the band keeps what other mods draw above the prompt beneath it', async ($, on) => {
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>pasted thumbnails</Text>
  })
  await start($, on, {})
  const band = await $.ui.mount(BAND)
  const bandText = (await band.findAll({ type: 'Text' })).map(item => item.text ?? '').join('\n')

  expect(bandText).toContain('ledger · ')
  expect(bandText).toContain('pasted thumbnails')
  await band.unmount()
})

test('exchange rows reveal the final response, asks the prompt, closed resolutions the resolving response', async () => {
  // The test kit has no ui.scroll implementation, so the targets are checked through the helpers the rows use.
  expect(exchangeRevealId({ promptId: 'p7', finalId: 'f7' })).toBe('f7')
  expect(exchangeRevealId({ promptId: 'p7', finalId: null })).toBe('p7')
  expect(closedAskRevealTargets({ id: 'c', text: 'Closed', n: 2, promptId: 'p2', status: 'done', closedN: 3, closedPromptId: 'p3', closedFinalId: 'f3' }))
    .toEqual({ raised: { n: 2, promptId: 'p2' }, closed: { n: 3, promptId: 'f3' } })
})

test('search filters threads, exchanges and asks live, and clearing restores the full view', async ($, on) => {
  await start($, on, {})
  const pane = await $.ui.mount(PANE)
  const keys: string[] = []
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return
    const key = node.key ?? node.props?.key
    if (typeof key === 'string') keys.push(key)
    const children = Array.isArray(node) ? node : node.props?.children ?? node.children ?? []
    for (const child of Array.isArray(children) ? children : [children]) visit(child)
  }
  visit(await pane.drawn())
  // Search sits near the top again: at the bottom, filtering moved it and the host dropped focus.
  expect(keys.indexOf('search')).toBeGreaterThan(-1)
  expect(keys.indexOf('search')).toBeLessThan(keys.indexOf('ask:a'))
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'build MOD' })
  let shown = await texts(pane)
  expect(shown.some(text => text.includes('#7 Build the mod'))).toBe(true)
  expect(shown.some(text => text.includes('#6 Design the ledger'))).toBe(false)
  expect(shown.some(text => text.includes('Old'))).toBe(false)
  expect(shown.some(text => text.includes('Clean worktrees'))).toBe(false)

  // A collapsed thread with a match opens; asks match on their text.
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'worktrees' })
  shown = await texts(pane)
  expect(shown.some(text => text.includes('Clean worktrees'))).toBe(true)
  expect(shown.some(text => text.includes('#7 Build the mod'))).toBe(false)

  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'more old' })
  shown = await texts(pane)
  expect(shown.some(text => text.includes('#2 More old'))).toBe(true)

  await $.ui.input({ plugin: 'ledger', key: 'search', text: '' })
  shown = await texts(pane)
  expect(shown.some(text => text.includes('#6 Design the ledger'))).toBe(true)
  expect(shown.some(text => text.includes('#2 More old'))).toBe(false)
  await pane.unmount()
})

test('an active search shows a loud filter banner with a clear button that restores the view', async ($, on) => {
  await start($, on, {})
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Button', key: 'search-clear' })).toBeUndefined()
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'build' })
  const banner = (await pane.findAll({ type: 'Text' })).map(text => text.text ?? '').find(text => text.includes('FILTER'))
  expect(banner).toContain('"build"')
  expect((await pane.findAll({ type: 'Box' })).every(node => node.props.backgroundColor === undefined)).toBe(true)
  expect((await pane.find({ type: 'Input', key: 'search' }))?.props.value).toBe('build')
  await pane.press({ key: 'search-clear' })
  expect(await pane.find({ type: 'Button', key: 'search-clear' })).toBeUndefined()
  expect((await pane.find({ type: 'Input', key: 'search' }))?.props.value).toBe('')
  expect((await texts(pane)).some(text => text.includes('#6 Design the ledger'))).toBe(true)
  await pane.unmount()
})

test('the ledger tool returns CLI text containing closed item provenance', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.items = [{ id: 'a', on: 'done', text: 'Clean worktrees', n: 1, changedN: 2,
    history: [{ n: 1, k: 1, on: 'agent', text: 'Clean worktrees' }, { n: 2, k: 1, on: 'done' }] }]
  const calls: string[][] = []
  const started = await start($, on, {}, { snapshot, binary: (command, argv) => {
    calls.push([...argv])
    return command === 'show' && argv.includes('--json') ? { stdout: JSON.stringify(snapshot) }
      : { stdout: 'Closed items:\na (raised #1, done #2): Clean worktrees' }
  } })
  const shown = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'show' } as never)
  expect(shown.result).toContain('Closed items:')
  expect(shown.result).toContain('a (raised #1, done #2): Clean worktrees')
  expect(calls.at(-1)).toEqual(['agent-ledger', 'show', TRANSCRIPT, '--log', FILE])
  expect(started.writes.filter(path => !path.endsWith('/mod.log'))).toEqual([])
})



for (const surface of ['terminal', 'desktop'] as const) {
test(`the ${surface} band button toggles the pane: open when hidden, hide when shown`, async ($, on) => {
  engineBand(on)
  const started = await start($, on, {})
  const band = await $.ui.mount({ ...BAND, surface })
  const label = async () => (await band.find({ type: 'Button', key: 'open' }))?.props.label
  expect(await label()).toBe('open')
  await band.press({ key: 'open' })
  expect([...started.panes.keys()]).toEqual(['ledger'])
  expect(await label()).toBe('hide')
  await band.press({ key: 'open' })
  expect(started.panes.size).toBe(0)
  expect(await label()).toBe('open')
  await band.unmount()
})

}

test('open user items render last with one return marker and dropped items use the cross glyph', async ($, on) => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = snapshot.exchanges.slice(0, 2)
  snapshot.items = [
    { id: 'waiting', on: 'agent', text: 'Wait for user', n: 1, changedN: 2, history: [
      { n: 1, k: 1, on: 'user', text: 'Wait for user' }, { n: 2, k: 1, on: 'agent' },
    ] },
    { id: 'user-first', on: 'user', text: 'User call', n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'user', text: 'User call' }] },
    { id: 'agent', on: 'agent', text: 'Agent work', n: 1, changedN: 1, history: [{ n: 1, k: 1, on: 'agent', text: 'Agent work' }] },
    { id: 'drop', on: 'dropped', text: 'Dropped work', n: 1, changedN: 2, history: [
      { n: 1, k: 1, on: 'agent', text: 'Dropped work' }, { n: 2, k: 1, on: 'dropped' },
    ] },
  ]
  await start($, on, {}, { snapshot })
  const pane = await $.ui.mount(PANE)
  const labels = await texts(pane)
  const paneText = (await pane.findAll({ type: 'Text' })).map(item => item.text ?? '')
  // State glyphs now render beside, rather than inside, each row button label.
  expect(labels.indexOf('agent #1 ×1 Agent work')).toBeLessThan(labels.indexOf('user-first #1 ×1 User call'))
  expect(labels).toContain('waiting #1 ×2 Wait for user')
  expect(paneText.some(text => text.includes('Open items (3)'))).toBe(true)
  expect(paneText.some(text => text.includes('Archived items (1) · ✗ dropped'))).toBe(true)
  await pane.unmount()
})

test('turn completion shows the dim untracked-question hint only without a user item', async ($, on) => {
  engineBand(on)
  let hasUserItem = false
  const snapshot = pendingSnapshot(['Question'])
  snapshot.exchanges[0]!.finalLast = 'Answer?'
  const started = await start($, on, {}, {
    snapshot,
    onTurnComplete: snapshots => {
      snapshots[TRANSCRIPT]!.exchanges[0]!.pending = false
      snapshots[TRANSCRIPT]!.exchanges[0]!.finalId = 'f1'
      snapshots[TRANSCRIPT]!.exchanges[0]!.gist = 'Answer'
      snapshots[TRANSCRIPT]!.items = hasUserItem ? [{ id: 'wait', on: 'user', text: 'Need your choice', n: 1, changedN: 1,
        history: [{ n: 1, k: 1, on: 'user', text: 'Need your choice' }] }] : []
    },
  })
  await $.turn.complete({ answer: 'Answer?', isAborted: false, reason: 'answer', turnId: 'lint-no-item', durationMs: 1 } as never)
  const band = await $.ui.mount(BAND)
  const hint = (await band.findAll({ type: 'Text' })).find(item => item.text?.includes('untracked question?'))
  expect(hint?.props.dimColor).toBe(true)
  expect(hint?.text).toContain(' · untracked question?')
  await band.unmount()

  hasUserItem = true
  await $.turn.complete({ answer: 'Answer?', isAborted: false, reason: 'answer', turnId: 'lint-user-item', durationMs: 1 } as never)
  const nextBand = await $.ui.mount(BAND)
  expect((await nextBand.findAll({ type: 'Text' })).some(item => item.text?.includes('untracked question?'))).toBe(false)
  await nextBand.unmount()
})

const linkedGraphSnapshot = () => {
  const snapshot = snapshotCopy()
  snapshot.exchanges = Array.from({ length: 8 }, (_, index) => {
    const n = index + 1
    const gist = n === 1 ? 'Kickoff' : n === 2 ? 'More old' : n === 6 ? 'Design the ledger'
      : n === 7 ? 'Build the mod' : n === 8 ? 'Bridge' : `Exchange ${n}`
    return { n, promptId: `p${n}`, finalId: `f${n}`, prompt: `Prompt ${n}`, gist,
      thread: n <= 2 ? 'Old' : 'Now', pending: false,
      turns: [{ k: 1, trigger: 'you' as const, startId: `p${n}`, finalId: `f${n}`, gist }] }
  })
  const exchange = (n: number) => snapshot.exchanges.find(item => item.n === n)!
  exchange(6).turns = [
    { k: 1, trigger: 'you', startId: 'p6', finalId: 'f6', gist: 'First six' },
    { k: 2, trigger: 'notification', startId: 'p6b', finalId: 'f6b', gist: 'Second six' },
  ]
  exchange(7).turns = [
    { k: 1, trigger: 'you', startId: 'p7', finalId: 'f7', gist: 'First seven' },
    { k: 2, trigger: 'notification', startId: 'p7b', finalId: 'f7b', gist: 'Second seven' },
  ]
  exchange(8).turns = [
    { k: 1, trigger: 'you', startId: 'p8', finalId: 'f8', gist: 'First eight' },
    { k: 2, trigger: 'notification', startId: 'p8b', finalId: 'f8b', gist: 'Second eight' },
  ]
  snapshot.items = [
    { id: 'A', n: 6, changedN: 7, on: 'done', text: 'Alpha', history: [
      { n: 6, k: 1, on: 'agent', text: 'Alpha' }, { n: 6, k: 2, on: 'user', text: 'Alpha updated' }, { n: 7, k: 2, on: 'done' },
    ] },
    { id: 'B', n: 7, changedN: 8, on: 'done', text: 'Beta', history: [
      { n: 7, k: 2, on: 'agent', text: 'Beta' }, { n: 8, k: 1, on: 'done' },
    ] },
    { id: 'C', n: 8, changedN: 8, on: 'agent', text: 'Gamma', history: [{ n: 8, k: 1, on: 'agent', text: 'Gamma' }] },
  ]
  return snapshot
}

for (const surface of ['terminal', 'desktop'] as const) {
test(`section rules and expanded frames account for borders on ${surface}`, async ($, on) => {
    const snapshot = itemSnapshot()
    const started = await start($, on, {}, { binary: (command, argv) => command === 'show'
      ? { stdout: JSON.stringify(snapshot) }
      : command === 'exchange' ? { stdout: '| A | B |\n| --- | --- |\n| value | value |' }
        : argv[1] === 'table' ? { stdout: '{"lines":[[{"text":"table"}]]}' } : null })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 44 } })
    const tree = await serializedTree(pane)
    const nodes = visitTree(tree)
    expect(nodes.find(node => node.props?.key === 'threads-header')).not.toBeUndefined()
    expect(nodes.find(node => node.props?.key === 'archived-section-toggle')).not.toBeUndefined()
    expect(nodes.find(node => node.props?.key === 'open-items-header')).not.toBeUndefined()
    const rules = nodes.filter(node => node.type === 'Text' && /^── (Threads|Archived|Open items)/.test(textContent(node)))
    expect(rules).toHaveLength(3)
    for (const node of rules) {
      expect(node.props?.weight).toBe('bold')
      expect(textContent(node).endsWith(' ')).toBe(true)
    }

    await pane.press({ key: 'x:7' })
    await pane.press({ key: 'turn:7:1:reply' })
    await pane.findAll({ type: 'Text' })
    const expanded = visitTree(await serializedTree(pane))
    const block = expanded.find(node => node.props?.key === 'exchange-block:7')
    expect(block?.props?.borderStyle).toBe('round')
    expect(block?.props?.borderDimColor).toBe(true)
    expect(block?.props?.borderColor).toBeUndefined()
    // An open exchange lifts under the pointer as an inspected item's block does.
    expect(block?.hover).toEqual({ backgroundColor: '#1c1e22' })
    if (surface === 'terminal') expect(started.processCalls.find(call => call.argv[1] === 'table')?.argv).toEqual(['agent-ledger', 'table', '--width', '37'])
    const turns = expanded.filter(node => node.type === 'Button' && /^turn:7:1:/.test(String(node.props?.key)))
    expect(turns.map(node => node.props?.label)).toEqual(['├ you', '├ reply'])

    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:closed:text' })
    const item = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-inline:closed')
    expect(item?.props?.borderStyle).toBe('double')
    expect(item?.props?.borderDimColor).toBe(true)
    await pane.unmount()
})

for (const bodyColumns of [40, 80]) {
test(`rule fillers clip in one row at ${bodyColumns} columns on ${surface}`, async ($, on) => {
  await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(itemSnapshot()) }) })
  const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns } })
  const nodes = visitTree(await serializedTree(pane))
  for (const key of ['threads-header', 'archived-header', 'open-items-header']) {
    const rule = nodes.find(node => node.props?.key === key)!
    expect(rule.props?.flexDirection).toBe('row')
    expect(rule.props?.flexWrap).toBe('nowrap')
    const filler = rule.children?.find(node => node.type === 'Box' && node.props?.flexGrow === 1)
    expect(filler?.props?.height).toBe(1)
    expect(filler?.props?.overflow).toBe('hidden')
    expect(textContent(filler!)).toBe(surface === 'terminal' ? '─'.repeat(400) : ' ')
    expect(rule.children?.filter(node => node.type === 'Text' && textContent(node).startsWith('── '))).toHaveLength(1)
  }
  await pane.unmount()
})
}

test(`timeline jumps precede clipped text and one-event items keep row jumps on ${surface}`, async ($, on) => {
    const snapshot = linkedGraphSnapshot()
    snapshot.items.push({ id: 'Solo', n: 8, changedN: 8, on: 'done', text: 'One event', history: [{ n: 8, k: 2, on: 'done', text: 'One event' }] })
    await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
      : argv.includes('--turn') ? '## reply\nEvent preview' : 'Exchange preview' }) })
    const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 32 } })
    expect(await pane.find({ key: 'item-jump:A' })).toBeUndefined()
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:A:text' })
    for (const event of ['item-jump:A:6', 'item-jump:A:6·2', 'item-jump:A:7·2']) {
      const jump = await pane.find({ type: 'Button', key: event })
      expectChip(jump, surface)
    }
    const tree = visitTree(await serializedTree(pane))
    const row = tree.find(node => node.props?.key === 'item-event:A:6:2:fields')
    expect(row?.props?.paddingLeft).toBe(2)
    expect(row?.children?.map(node => node.type)).toEqual(surface === 'terminal' ? ['Text', 'Button', 'Button'] : ['Text', 'Button', 'Box'])
    if (surface === 'terminal') {
      const block = tree.find(node => node.props?.key === 'item-event:A:6:2:block')
      expect(block?.children?.[0]).toBe(row)
    }
    expect(textContent(row?.children?.[0] as RenderNode)).toBe('├ ')
    expect(row?.children?.[1]?.props?.key).toBe('item-jump:A:6·2')
    expect(textContent(tree.find(node => node.props?.key === 'item-event:A:7:2:fields')?.children?.[0] as RenderNode)).toBe('└ ')
    await pane.press({ key: 'closed:Solo:text' })
    expect(await pane.find({ key: 'item-jump:Solo' })).toBeUndefined()
    expect(await pane.find({ key: 'item-jump:Solo:8·2' })).not.toBeUndefined()
    expect((await pane.findAll({ type: 'Button' })).some(button => String(button.key) === 'item-event:Solo:8:2')).toBe(true)
    const header = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'item-header:Solo')!
    const headerKeys = visitTree(header).filter(node => node.type === 'Button').map(node => node.props?.key)
    expect(headerKeys).not.toContain('item-jump:Solo')
    expect((await pane.findAll({ type: 'Markdown' })).some(node => String(node.props.text).includes('Event preview'))).toBe(true)
    await pane.press({ key: 'closed:Solo:text' })
    expect(await pane.find({ key: 'item-jump:Solo' })).toBeUndefined()
    await pane.unmount()
})

test(`graph hover uses own sources and nested-only followers on ${surface}`, async ($, on) => {
    const snapshot = linkedGraphSnapshot()
    await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'archived-section-toggle' })
    await pane.press({ key: 'closed:A:text' })
    await pane.press({ key: 'x:6' })
    await pane.press({ key: 'x:7' })
    const nodes = visitTree(await serializedTree(pane))
    const byKey = (key: string) => nodes.find(node => node.props?.key === key)
    expect(byKey('x:6')?.hover?.scope).toBe('x:6')
    expect(byKey('turn-text:6:1:reply')?.children?.[0]?.hover?.scope).toBe('t:6:1')
    expect(byKey('closed:A:text')?.hover?.scope).toBe('item:A')
    expect(byKey('exchange-block:6')?.hover?.scope).toBeUndefined()
    const itemBlock = byKey('item-inline:A')!
    const followers = visitTree(itemBlock).filter(node => node.hover?.inverse === true)
    expect(followers.every(node => node.type === 'Text')).toBe(true)
    expect(followers.some(node => node.hover?.scope === 'x:6')).toBe(true)
    expect(followers.some(node => node.hover?.scope === 't:6:1')).toBe(true)
    const checkNested = (node: RenderNode, inText = false) => {
      if (node.hover?.inverse || node.hover?.bold) expect(inText).toBe(true)
      for (const child of node.children ?? []) checkNested(child, node.type === 'Text')
    }
    if (surface === 'terminal') checkNested(await serializedTree(pane))
    if (surface === 'terminal') {
      const exchange = byKey('x:6')!
      expect(visitTree(exchange).some(node => node.hover?.scope === 'x:7' && node.hover.bold && !node.hover.inverse)).toBe(true)
      expect(visitTree(exchange).some(node => node.hover?.scope === 'x:8')).toBe(false)
      const collapsed = byKey('x:8')!
      expect(visitTree(collapsed).filter(node => node.hover?.inverse).map(node => node.hover?.scope).sort()).toEqual(['item:B', 'item:C'])
      expect(visitTree(collapsed).some(node => node.hover?.scope === 'x:6')).toBe(false)
      const direct = visitTree(exchange).filter(node => node.type === 'Text' && node.hover?.scope === 'item:A' && node.hover.inverse)
      expect(direct.length).toBeGreaterThan(0)
      expect(direct.every(node => textContent(node) === '#6')).toBe(true)
      expect(visitTree(byKey('turn-row:6:1:reply')!).some(node => node.type === 'Text' && node.hover?.scope === 'item:A' && node.hover.inverse)).toBe(true)
      expect(visitTree(itemBlock).some(node => node.hover?.scope === 'item:B' && node.hover?.bold === true && !node.hover?.inverse)).toBe(true)
      expect(visitTree(itemBlock).some(node => node.hover?.scope === 'item:C')).toBe(false)
    } else {
      const exchange = visitTree(byKey('x:6:styled')!).filter(node => node.type === 'Text' && node.hover?.scope === 'item:A' && node.hover.inverse)
      expect(exchange.length).toBeGreaterThan(0)
      expect(exchange.every(node => textContent(node) === '#6')).toBe(true)
      expect(visitTree(itemBlock).some(node => node.hover?.scope === 'item:B' && node.hover.bold === true)).toBe(true)
    }
    for (const node of nodes.filter(node => node.hover?.scope?.startsWith('row:') &&
      (String(node.props?.key).startsWith('x:') || String(node.props?.key).startsWith('turn:') || String(node.props?.key).startsWith('item:'))))
      expect(node).toBeUndefined()
    await pane.unmount()
})



test(`turn-item labels reserve columns for their state suffix on ${surface}`, async ($, on) => {
  const id = 'long-turn-item-id-'.repeat(3)
  const snapshot = linkedGraphSnapshot()
  snapshot.items = [{ id, n: 8, changedN: 8, on: 'agent', text: 'Long item', history: [
    { n: 8, k: 1, on: 'working', text: 'Long item' }, { n: 8, k: 1, on: 'agent' },
  ] }]
  await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
  const pane = await $.ui.mount({ ...PANE, surface })
  await pane.press({ key: 'x:8' })
  const nodes = visitTree(await serializedTree(pane))
  if (surface === 'terminal') {
    const button = nodes.find(node => node.type === 'Button' && node.props?.key === `turn-item:8:1:${id}:event:1`)!
    expect(String(button.props?.label).length).toBeLessThanOrEqual(PANE.props.bodyColumns - 3 - 4 - ' [agent]'.length)
  } else {
    const row = nodes.find(node => node.props?.key === `turn-item:8:1:${id}:event:1:styled`)!
    expect(textContent(row)).toBe(`${id} [agent]`)
  }
  await pane.unmount()
})

test(`item event links retain second-order followers when history has many turns on ${surface}`, async ($, on) => {
  const snapshot = linkedGraphSnapshot()
  snapshot.items = [
    { id: 'root', n: 1, changedN: 6, on: 'agent', text: 'Root', history: Array.from({ length: 6 }, (_, index) => ({
      n: index + 1, k: 1, on: 'agent' as const, text: `Root ${index}`,
    })) },
    { id: 'peer', n: 6, changedN: 6, on: 'agent', text: 'Peer', history: [{ n: 6, k: 1, on: 'agent', text: 'Peer' }] },
  ]
  await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
  const pane = await $.ui.mount({ ...PANE, surface })
  await pane.press({ key: 'ask:root' })
  const nodes = visitTree(await serializedTree(pane))
  const event = nodes.find(node => node.props?.key === `item-event:root:6${surface === 'terminal' ? '' : ':styled'}`)!
  const visible = surface === 'terminal' ? event : event.children?.[0] ?? event
  const peers = visitTree(visible).filter(node => node.hover?.scope === 'item:peer' && node.hover.bold)
  expect(peers.length).toBeGreaterThan(0)
  await pane.unmount()
})

test(`hover caps only deduplicated second-order followers on ${surface}`, async ($, on) => {
  const snapshot = linkedGraphSnapshot()
  snapshot.items = Array.from({ length: 22 }, (_, i) => ({ id: `peer-${i}`, n: 8, changedN: 8, on: 'agent' as const,
    text: `Peer ${i}`, history: [{ n: 8, k: 1, on: 'agent' as const, text: `Peer ${i}` }, { n: 8, k: 1, on: 'agent' as const }] }))
  await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
  const pane = await $.ui.mount({ ...PANE, surface })
  const nodes = visitTree(await serializedTree(pane))
  const header = nodes.find(node => node.props?.key === (surface === 'terminal' ? 'ask:peer-0' : 'ask:peer-0:styled'))!
  const followerRoot = surface === 'terminal' ? header : header.children?.[0] ?? header
  const followers = visitTree(followerRoot).map(node => node.hover).filter(hover => hover?.inverse || hover?.bold)
  expect(followers.filter(hover => hover?.inverse).map(hover => hover?.scope).sort()).toEqual(['t:8:1', 'x:8'])
  expect(followers.filter(hover => hover?.bold)).toHaveLength(10)
  expect(new Set(followers.map(hover => hover?.scope)).size).toBe(followers.length)
  expect(followers.some(hover => hover?.scope === 'item:peer-0')).toBe(false)
  const exchange = nodes.find(node => node.props?.key === (surface === 'terminal' ? 'x:8' : 'x:8:styled'))!
  // First-order follows are capped at 20: each nests a Text and hosts refuse depth > 32.
  expect(visitTree(exchange).filter(node => node.hover?.inverse)).toHaveLength(20)
  await pane.unmount()
})

test(`turn-item landing is marked until the next pane press on ${surface}`, async ($, on) => {
  const snapshot = linkedGraphSnapshot()
  await start($, on, {}, { binary: () => ({ stdout: JSON.stringify(snapshot) }) })
  const pane = await $.ui.mount({ ...PANE, surface })
  await pane.press({ key: 'x:6' })
  await pane.press({ key: 'turn-item:6:1:A' })
  const tree = visitTree(await serializedTree(pane))
  expect(tree.some(node => node.type === 'Text' && textContent(node).includes('➜') && node.props?.bold)).toBe(true)
  expect(await pane.find({ type: 'Button', key: 'link-back' })).not.toBeUndefined()
  await pane.press({ key: 'view-chrono' })
  expect(visitTree(await serializedTree(pane)).some(node => node.type === 'Text' && textContent(node).includes('➜'))).toBe(false)
  await pane.unmount()
})
}


for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} item event previews show the reply age after the reply heading`, async ($, on) => {
    const snapshot = itemSnapshot()
    for (const exchange of snapshot.exchanges) {
      for (const turn of exchange.turns ?? []) Object.assign(turn, { startTs: '2026-01-01T00:00:00Z', finalTs: '2026-01-01T00:05:00Z' })
    }
    on('clock.now', () => ({ value: Date.parse('2026-01-01T02:39:00Z') }))
    await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(snapshot)
      : `## #${argv[3]} prompt\nQuestion\n\n## reply\nReply body` }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:open' })
    const texts = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
    expect(texts).toContain(' · 2h34m ago')
    expect(texts).toContain('reply')
    // The Markdown heading is replaced by the labelled header, not duplicated.
    expect((await pane.findAll({ type: 'Markdown' })).some(node => /^## reply/m.test(String(node.props.text)))).toBe(false)
    await pane.unmount()
  })
}

test('the search Input keeps its position as filtering changes the content below it', async ($, on) => {
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(binarySnapshot()) : '' }) })
  const pane = await $.ui.mount(PANE)
  type Node = { type: string; props?: { key?: string }; children?: Node[] }
  const searchIndex = async () => (((await serializedTree(pane)) as Node).children ?? []).findIndex(node => node.props?.key === 'search')
  const before = await searchIndex()
  expect(before).toBeGreaterThan(-1)
  for (const text of ['Ship', 'zzz-no-match', '']) {
    await pane.input({ key: 'search', text })
    expect(await searchIndex()).toBe(before)
  }
  await pane.unmount()
})

test('archived items list their event rows when inspected', async ($, on) => {
  const snapshot = binarySnapshot()
  snapshot.items = [
    { id: 'born-done', n: 7, changedN: 7, on: 'done', text: 'Born closed', history: [{ n: 7, k: 1, on: 'done', text: 'Born closed' }] },
    { id: 'two-step', n: 6, changedN: 7, on: 'dropped', text: 'Two step', history: [{ n: 6, k: 1, on: 'agent', text: 'Two step' }, { n: 7, k: 1, on: 'dropped' }] },
  ]
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : '## #7 prompt\nQ\n\n## reply\nA' }) })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'archived-section-toggle' })
  for (const id of ['born-done', 'two-step']) {
    await pane.press({ key: `closed:${id}:text` })
    const rows = (await pane.findAll({ type: 'Button' })).filter(button => button.key?.startsWith(`item-event:${id}:`))
    expect(rows.length).toBeGreaterThan(0)
  }
  await pane.unmount()
})

test('Threads collapse-all also collapses expanded exchanges and turn panels', async ($, on) => {
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(binarySnapshot()) : '## #7 prompt\nQ\n\n## reply\nA' }) })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'x:7' })
  await pane.press({ key: 'turn:7:1:reply' })
  expect(await pane.find({ type: 'Box', key: 'exchange-block:7' })).not.toBeUndefined()
  await pane.press({ key: 'collapse-all' })
  // A thread holding an expanded exchange used to stay open; collapse-all now closes everything.
  expect(await pane.find({ type: 'Box', key: 'exchange-block:7' })).toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'x:7' })).toBeUndefined()
  for (const key of ['thread:1', 'thread:6']) {
    const header = await pane.find({ type: 'Button', key })
    if (header) expect(String(header.props.label).startsWith('▶')).toBe(true)
  }
  await pane.unmount()
})

test('children relation lines group by relation: split into, followed by', async ($, on) => {
  const snapshot = binarySnapshot()
  snapshot.items = [
    { id: 'root', on: 'agent', text: 'Root', n: 1, changedN: 7, history: [{ n: 1, k: 1, on: 'agent', text: 'Root' }],
      children: [{ id: 'a', rel: 'split', n: 6 }, { id: 'b', rel: 'split', n: 7 }, { id: 'c', rel: 'followup', n: 7 }] },
    ...['a', 'b', 'c'].map(id => ({ id, on: 'agent' as const, text: id, n: 7, changedN: 7, history: [{ n: 7, k: 1, on: 'agent' as const, text: id }] })),
  ] as never
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : '## #7 prompt\nQ\n\n## reply\nA' }) })
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'ask:root' })
  const texts = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  expect(texts).toContain('↘ split into ')
  expect(texts).toContain('↘ followed by ')
  for (const [role, id] of [['child-split', 'a'], ['child-split', 'b'], ['child-followup', 'c']] as const) {
    expect(await pane.find({ type: 'Button', key: `relation-link:root:${role}:${id}` })).not.toBeUndefined()
  }
  await pane.unmount()
})

test('an engine older than the pane needs shows one clear make-install line', async ($, on) => {
  const snapshot = { ...binarySnapshot(), api: 0 }
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : '' }) })
  const pane = await $.ui.mount(PANE)
  const rows = (await pane.findAll({ type: 'Text' })).filter(node => node.text?.includes('agent-ledger unavailable'))
  expect(rows).toHaveLength(1)
  expect(rows[0]?.text).toContain('older than this pane needs')
  expect(rows[0]?.text).toContain('(make install)')
  await pane.unmount()
})

test('the pane needs engine api 4 for provenance snapshots', async ($, on) => {
  const snapshot = { ...binarySnapshot(), api: 3 }
  await start($, on, {}, { binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : '' }) })
  const pane = await $.ui.mount(PANE)
  expect((await pane.findAll({ type: 'Text' })).some(node => node.text?.includes('(api 3 < 4)'))).toBe(true)
  await pane.unmount()
})

const IMAGES = [
  { k: 1, role: 'you', png: { path: '/cache/images/a.png', width: 800, height: 400 }, svg: { path: '/cache/images/a.svg', width: 480, height: 240 } },
  { k: 1, role: 'reply', png: { path: '/cache/images/b.png', width: 300, height: 300 }, svg: { path: '/cache/images/b.svg', width: 300, height: 300 } },
]
const imageSvg = (name: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="data:image/jpeg;base64,${name}"/></svg>`

for (const surface of ['terminal', 'desktop'] as const) {
  test(`opened turn panels preview pasted images under the prompt and read images under the reply on ${surface}`, async ($, on) => {
    const started = await start($, on, { '/cache/images/a.svg': imageSvg('A'), '/cache/images/b.svg': imageSvg('B') }, {
      binary: (command, argv) => command === 'show' ? { stdout: JSON.stringify(binarySnapshot()) }
        : command === 'images' ? { stdout: JSON.stringify(IMAGES) }
        : { stdout: argv.at(-1) === 'prompt' ? 'Look at this' : 'Seen it' },
    })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'x:7' })
    expect(started.processCalls.filter(call => call.argv[1] === 'images')).toHaveLength(0) // nothing fetched until a panel opens
    for (const part of ['prompt', 'reply']) await pane.press({ key: `turn:7:1:${part}` })
    // One fetch per turn, shared by its prompt and reply panels.
    expect(started.processCalls.filter(call => call.argv[1] === 'images').map(call => call.argv.slice(1, 4)))
      .toEqual([['images', TRANSCRIPT, '7']].map(([command, transcript, n]) => [command, transcript, n]))
    expect(started.processCalls.find(call => call.argv[1] === 'images')?.argv).toContain('--turn')
    const you = await pane.find({ key: 'turn-images:7:1:you' })
    const reply = await pane.find({ key: 'turn-images:7:1:reply' })
    expect(you).not.toBeUndefined()
    expect(reply).not.toBeUndefined()
    expect((await pane.findAll({ type: 'Text' })).some(node => node.text === '↳ image from a tool call')).toBe(true)
    if (surface === 'terminal') {
      const images = await pane.findAll({ type: 'Image' })
      expect(images.map(node => (node.props.source as { file: string }).file)).toEqual(['/cache/images/a.png', '/cache/images/b.png'])
      for (const node of images) expect(node.props.columns).toBeGreaterThan(0)
      // Terminal cells are about twice as tall as wide: a 2:1 picture takes a quarter as many rows as columns.
      expect(images[0]!.props.rows).toBe(Math.round(Number(images[0]!.props.columns) / 4))
      expect(await pane.findAll({ type: 'Svg' })).toHaveLength(0)
    } else {
      const svgs = await pane.findAll({ type: 'Svg' })
      expect(svgs.map(node => node.props.source)).toEqual([imageSvg('A'), imageSvg('B')])
      expect(svgs.every(node => Number(node.props.width) > 0 && Number(node.props.width) <= 480)).toBe(true)
      expect(await pane.findAll({ type: 'Image' })).toHaveLength(0)
    }
    await pane.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) for (const view of ['threads', 'inspector'] as const) for (const order of ['ordered', 'shuffled'] as const) {
  test(`${order} tool images sit inside reply boxes at their rule on ${surface} in ${view}`, async ($, on) => {
    on('clock.now', () => ({ value: Date.parse('2025-01-01T13:00:00Z') }))
    const snapshot = ontologySnapshot()
    snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, nodes: ['pane'],
      history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it' }] }]
    const at = (minute: number) => `2025-01-01T12:0${minute}:00Z`
    const payload = { n: 7, k: 1, prompt: 'Prompt', anchors: [],
      inputs: [{ uuid: 'mid', kind: 'you', text: 'MID INPUT', at: at(2) }],
      reply: 'FIRST BLOCK\nSECOND BLOCK', replyBlocks: [
        { id: 'a', text: 'FIRST BLOCK', toolsBefore: 1, at: at(1) },
        { id: 'ledger-mid', text: '', toolsBefore: 0, at: at(2) },
        { id: 'b', text: 'SECOND BLOCK', toolsBefore: 2, at: at(4) },
        { id: 'ledger-final', text: '', toolsBefore: 0, at: at(6) },
      ] }
    if (order === 'shuffled') payload.replyBlocks.reverse()
    snapshot.exchanges.at(-1)!.turns![0]!.inputs = [{ uuid: 'mid', kind: 'you', text: 'MID INPUT' }]
    const images = [0, 1, 3, 5, undefined].map((minute, index) => ({ ...IMAGES[1],
      png: { ...IMAGES[1]!.png, path: `/cache/${index}.png` },
      ...(minute === undefined ? {} : { at: at(minute) }),
      ...(index === 2 ? { tool: 'Read', input: '68.png' } : {}),
    }))
    await start($, on, { '/cache/images/b.svg': imageSvg('B') }, { snapshot, binary: command => ({ stdout: JSON.stringify(
      command === 'show' ? snapshot : command === 'images' ? images : payload) }) })
    const pane = await $.ui.mount({ ...PANE, surface })
    if (view === 'threads') await openReply(pane, 7)
    else await pane.press({ key: 'ask:b' })
    const tree = visitTree(await serializedTree(pane))
    const root = tree.find(node => node.props?.key === (view === 'threads' ? 'exchange-children:7' : 'item-event:b:7:preview'))!
    expect(tree.map(node => node.props?.key).filter(Boolean)).toContain(view === 'threads' ? 'exchange-children:7' : 'item-event:b:7:preview')
    const boxes = visitTree(root).filter(node => node.type === 'Box' && node.props?.borderColor === '#67e8f9')
    const pictures = (node: RenderNode) => visitTree(node).filter(child => child.type === (surface === 'terminal' ? 'Image' : 'Svg'))
    expect(boxes).toHaveLength(2)
    expect(pictures(boxes[0]!)).toHaveLength(1)
    expect(pictures(boxes[1]!)).toHaveLength(3) // tied timestamp precedes the next, strictly later block
    expect(pictures(root)).toHaveLength(5) // legacy undated image is outside, never duplicated
    const nodes = visitTree(boxes[1]!)
    const rule = nodes.findIndex(node => node.type === 'Text' && textContent(node).startsWith('── 2 tool calls'))
    const caption = nodes.findIndex(node => node.type === 'Text' && textContent(node) === '↳ image from Read 68.png')
    const secondBlock = nodes.findIndex(node => node.type === 'Markdown' && String(node.props?.text).includes('SECOND BLOCK'))
    expect(rule).toBeGreaterThanOrEqual(0)
    expect(caption).toBeGreaterThan(rule)
    expect(secondBlock).toBeGreaterThan(caption)
    expect(nodes.findLastIndex(node => node.type === (surface === 'terminal' ? 'Image' : 'Svg'))).toBeGreaterThan(secondBlock)
    expect(nodes[caption]!.props?.dimColor).toBe(true)
    expect(visitTree(root).filter(node => node.type === 'Text' && textContent(node) === '↳ image from a tool call')).toHaveLength(4)
    await pane.unmount()
  })
}

for (const view of ['threads', 'inspector'] as const) for (const variant of ['empty', 'whitespace', 'unmatched'] as const) {
  test(`${view} retains tool images and skill markers with ${variant} reply blocks`, async ($, on) => {
    const snapshot = ontologySnapshot()
    snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, nodes: ['pane'],
      history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it' }] }]
    const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], anchors: [],
      skills: [{ name: 'example' }],
      reply: variant === 'unmatched' ? 'stale reply' : '', replyBlocks: [
        { id: 'a', text: variant === 'unmatched' ? 'fresh reply' : variant === 'whitespace' ? '  \n' : '', toolsBefore: 0 },
      ] }
    const images = [{ ...IMAGES[1], at: '2025-01-01T12:00:00Z' }, IMAGES[1]]
    await start($, on, {}, { binary: command => ({ stdout: JSON.stringify(
      command === 'show' ? snapshot : command === 'images' ? images : payload) }) })
    const pane = await $.ui.mount(PANE)
    if (view === 'threads') await openReply(pane, 7)
    else await pane.press({ key: 'ask:b' })
    const tree = visitTree(await serializedTree(pane))
    const box = tree.find(node => node.type === 'Box' && node.props?.borderColor === '#67e8f9')!
    expect(visitTree(box).filter(node => node.type === 'Image')).toHaveLength(1)
    expect(tree.filter(node => node.type === 'Image')).toHaveLength(2)
    const markers = tree.filter(node => node.type === 'Text' && textContent(node) === '↳ loaded skill example')
    expect(markers).toHaveLength(1)
    expect(markers[0]!.props?.dimColor).toBe(true)
    expect(tree.filter(node => node.type === 'Text' && textContent(node) === '↳ image from a tool call')).toHaveLength(2)
    await pane.unmount()
  })
}

for (const view of ['threads', 'inspector'] as const) {
  test(`${view} places dim skill markers by timestamp without bodies`, async ($, on) => {
    on('clock.now', () => ({ value: Date.parse('2025-01-01T13:00:00Z') }))
    const snapshot = ontologySnapshot()
    snapshot.items = [{ id: 'b', on: 'agent', text: 'Ship it', n: 7, changedN: 7, nodes: ['pane'],
      history: [{ n: 7, k: 1, on: 'agent', text: 'Ship it' }] }]
    const at = (minute: number) => `2025-01-01T12:0${minute}:00Z`
    const payload = { n: 7, k: 1, prompt: 'Prompt', inputs: [], anchors: [],
      reply: 'FIRST BLOCK\nSECOND BLOCK', replyBlocks: [
        { id: 'a', text: 'FIRST BLOCK', toolsBefore: 0, at: at(1) },
        { id: 'b', text: 'SECOND BLOCK', toolsBefore: 1, at: at(3) },
      ], skills: [
        { name: 'typed', at: at(0) },
        { name: 'model', at: at(1) },
        { name: 'last', at: at(4) },
      ] }
    await start($, on, {}, { snapshot, binary: command => ({ stdout: JSON.stringify(
      command === 'show' ? snapshot : command === 'images' ? [] : payload) }) })
    const pane = await $.ui.mount(PANE)
    if (view === 'threads') await openReply(pane, 7)
    else await pane.press({ key: 'ask:b' })
    const tree = visitTree(await serializedTree(pane))
    const root = tree.find(node => node.props?.key === (view === 'threads' ? 'exchange-children:7' : 'item-event:b:7:preview'))!
    const nodes = visitTree(root)
    const marker = (name: string) => nodes.findIndex(node => node.type === 'Text' && textContent(node) === `↳ loaded skill ${name}`)
    const block = (text: string) => nodes.findIndex(node => node.type === 'Markdown' && String(node.props?.text).includes(text))
    expect(marker('typed')).toBeGreaterThanOrEqual(0)
    expect(block('FIRST BLOCK')).toBeGreaterThan(marker('typed'))
    expect(marker('model')).toBeGreaterThan(block('FIRST BLOCK'))
    expect(block('SECOND BLOCK')).toBeGreaterThan(marker('model'))
    expect(marker('last')).toBeGreaterThan(block('SECOND BLOCK'))
    for (const name of ['typed', 'model', 'last']) expect(nodes[marker(name)]?.props?.dimColor).toBe(true)
    expect(JSON.stringify(root)).not.toContain('Base directory for this skill:')
    await pane.unmount()
  })
}

test('turns without images draw no preview rows and a failed images call stays quiet', async ($, on) => {
  const started = await start($, on, {}, {
    binary: (command, argv) => command === 'show' ? { stdout: JSON.stringify(binarySnapshot()) }
      : command === 'images' ? { exitCode: 1, stdout: '' }
      : { stdout: argv.at(-1) === 'prompt' ? 'Plain' : 'Reply' },
  })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await openReply(pane, 7)
  expect(await pane.find({ key: 'turn-images:7:1:reply' })).toBeUndefined()
  expect(started.toasts.filter(toast => toast.includes('image'))).toEqual([])
  await pane.unmount()
})

test('a pane that fails to draw recovers once by itself, forgetting the view that broke it', async ($, on) => {
  // An engine answer the pane does not expect (an image entry without its PNG) breaks the terminal drawing.
  const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(binarySnapshot())
    : command === 'images' ? JSON.stringify([{ k: 1, role: 'reply', svg: { path: '/missing.svg', width: 1, height: 1 } }]) : argv.at(-1) === 'prompt' ? 'Prompt' : 'Reply' }) })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  const settled = async () => {
    for (let i = 0; i < 20; i++) {
      const lines = (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
      if (!lines.some(line => line.includes('reloading'))) return lines
      await Promise.resolve()
    }
    return (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  }
  const lines = await settled()
  expect(lines.some(line => line.includes('render error'))).toBe(false)
  expect(lines.some(line => line.includes('Build the mod'))).toBe(true)
  const log = Object.entries(started.files).find(([path]) => path.endsWith('/mod.log'))?.[1] ?? ''
  expect(log).toMatch(/s1 render error: .+ at /)
  expect(log).toContain('auto reload')
  await pane.unmount()
})

test('a pane that fails again after its automatic reload says why and how to recover, never looping', async ($, on) => {
  let shows = 0
  const started = await start($, on, {}, { binary: (command, argv) => {
    if (command === 'show') shows++
    return { stdout: command === 'show' ? JSON.stringify(binarySnapshot())
      : command === 'images' ? JSON.stringify([{ k: 1, role: 'reply', svg: { path: '/missing.svg', width: 1, height: 1 } }]) : argv.at(-1) === 'prompt' ? 'Prompt' : 'Reply' }
  } })
  const pane = await $.ui.mount(PANE)
  const texts = async () => (await pane.findAll({ type: 'Text' })).map(node => node.text ?? '')
  const settle = async () => { for (let i = 0; i < 20; i++) await texts() }
  const before = shows
  await openReply(pane, 7)
  await settle()
  // Recovered by forgetting the view: the ledger draws again, and nothing was refetched.
  expect((await texts()).some(text => text.includes('Build the mod'))).toBe(true)
  // The same fault again, before any turn or hand-run reload: no second automatic recovery.
  // (The reply may still read as open after recovery: toggle it until it draws again.)
  for (let i = 0; i < 3 && !(await texts()).some(text => text.includes('render error')); i++) {
    if (await pane.find({ key: 'turn:7:1:reply' })) await pane.press({ key: 'turn:7:1:reply' })
    else await openReply(pane, 7)
    await settle()
  }
  const lines = await texts()
  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatch(/^ledger: render error — .+ \(see mod\.log; \/ledger reload\)$/)
  expect((await pane.find({ type: 'Text' }))?.props.dimColor).toBe(true)
  expect(shows - before).toBe(0)
  // A hand-run reload forgets the broken view and re-arms recovery.
  await $.command.run({ command: 'ledger', args: 'reload' } as never)
  expect((await texts()).some(text => text.includes('render error'))).toBe(false)
  void started
  await pane.unmount()
})

test('/ledger reload resets the pane view, refetches the snapshot and reopens the pane', async ($, on) => {
  const started = await start($, on, {}, { binary: (command, argv) => ({ stdout: command === 'show' ? JSON.stringify(binarySnapshot()) : argv.at(-1) === 'prompt' ? 'Prompt' : 'Reply' }) })
  const pane = await $.ui.mount(PANE)
  await openReply(pane, 7)
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'needle' } as never)
  const shows = () => started.processCalls.filter(call => call.argv[1] === 'show').length
  const before = shows()
  const result = await $.command.run({ command: 'ledger', args: 'reload' } as never) as { text?: string }
  expect(result.text).toBe('Ledger reloaded.')
  expect(shows()).toBe(before + 1)
  expect((await pane.find({ type: 'Input', key: 'search' }))?.props.value).toBe('')
  expect(await pane.find({ key: 'turn-panel:7:1:reply' })).toBeUndefined()
  await pane.unmount()
})


test('desktop rows indent with padding, never leading spaces that can wrap or be dropped', async ($, on) => {
  const snapshot = ontologySnapshot()
  await start($, on, {}, { snapshot, binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : 'x' }) })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const nodes = visitTree(await serializedTree(pane))
  const indented = nodes.find(node => node.props?.key === 'x:7:indent')
  // Under the thread title's text, past its "▼ ".
  expect(indented?.props?.paddingLeft).toBe(2)
  for (const node of visitTree(indented!)) {
    if (node.type === 'Button') expect(String(node.props?.label ?? '')).not.toMatch(/^\s/)
  }
  // The row's first visible text is the exchange number, not indent spaces.
  expect(textContent(indented!)).toMatch(/^#7/)
  await pane.unmount()
})

test('desktop exchange rows share one split structure, a plain space after the number, and unpadded node boxes', async ($, on) => {
  const snapshot = ontologySnapshot()
  snapshot.exchanges = snapshot.exchanges.map(exchange => ({ ...exchange,
    nodes: exchange.n === 7 ? ['pane', 'engine'] : exchange.n === 6 ? ['engine'] : [],
  }))
  await start($, on, {}, { snapshot, binary: command => ({ stdout: command === 'show' ? JSON.stringify(snapshot) : 'x' }) })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const nodes = visitTree(await serializedTree(pane))
  const rows = nodes.filter(node => node.type === 'Button' && /^x:\d+$/.test(String(node.props?.key ?? '')))
  expect(rows.length).toBeGreaterThan(1)
  for (const row of rows) {
    // Linked or not, the number is text beside the button, followed by one ordinary space; no fixed-width column.
    const styled = nodes.find(node => node.props?.key === `${row.props?.key}:styled`)
    expect(styled).not.toBeUndefined()
    expect(textContent(styled!)).toMatch(/^#\d+ \S/)
    expect(visitTree(styled!).some(node => node.props?.width !== undefined)).toBe(false)
  }
  // Node hover boxes carry no stripe padding on desktop, so every node's highlight starts at the row's edge.
  const members = nodes.filter(node => String(node.props?.key ?? '').startsWith('node-member:'))
  expect(members.length).toBeGreaterThan(0)
  expect(members.every(node => !node.props?.paddingLeft)).toBe(true)
  await pane.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} buttons ${surface === 'terminal' ? 'draw as slim [label] chips without host chrome or hotkeys' : 'stay native'}`, async ($, on) => {
    await start($, on, {}, { binary: command => command === 'show'
      ? { stdout: JSON.stringify(itemSnapshot()) } : { stdout: 'Item context' } })
    const pane = await $.ui.mount({ ...PANE, surface })
    await pane.press({ key: 'ask:open' })
    const buttons = visitTree(await serializedTree(pane)).filter(node => node.type === 'Button')
    const jump = buttons.find(node => String(node.props?.key).startsWith('item-jump:open'))!
    expect(jump.props?.label).toBe('jump')
    expect(buttons.some(node => node.props?.hotkey)).toBe(false)
    // Item pivots say where they go.
    expect(buttons.find(node => node.props?.key === 'pivot:item:open')?.props?.label).toBe('◇ semantic')
    expect(buttons.find(node => node.props?.key === 'pivot:provenance:item:open')?.props?.label).toBe('↑ provenance')
    if (surface === 'terminal') {
      expect(buttons.filter(node => !node.props?.plain).map(node => node.props?.key)).toEqual([])
      expect(textContent(jump)).toBe('[jump]')
      // The prompt-fill button is a bare glyph pair: brackets made it look like a stray citation.
      const insert = buttons.find(node => node.props?.key === 'item-insert:open')
      expect([insert?.props?.label, textContent(insert)]).toEqual(['↙p', ''])
    } else {
      expect(jump.props?.plain).toBeUndefined()
    }
    await pane.unmount()
  })
}

// The overlay protocol preserves cell coordinates and optional fine coordinates.
test('plot pointer helper emits structured events without losing fine coordinates', () => {
  expect(JSON.parse(serializePlotPointer({ type: 'move', x: 3, y: 2, fine: { x: 3.5, y: 2.25 } })!))
    .toEqual({ type: 'move', x: 3, y: 2, fx: 3.5, fy: 2.25 })
  expect(JSON.parse(serializePlotPointer({ type: 'down', button: 'left', x: 4, y: 2 })!))
    .toEqual({ type: 'down', button: 'left', x: 4, y: 2 })
  expect(serializePlotPointer({ type: 'move', x: NaN, y: 2 })).toBeNull()
})

const pointMessage = (type: 'move' | 'down', x: number, y: number) =>
  JSON.stringify({ type, x: x / 8, y: y / 16, ...(type === 'down' ? { button: 'left' } : {}) })

const priorityLocations = (snapshot: Snapshot) => {
  const normalized = fixtureSnapshot(snapshot)
  const points = priorityPoints(normalized.items, Math.max(0, ...normalized.exchanges.map(exchange => exchange.n)))
  return plotLayout(points, 480, 240)
}

test('priority plot hover selects a point and clears on empty space', async ($, on) => {
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  expect((await pane.find({ type: 'Client', key: 'plot-overlay' }))?.props.module).toBe('hooks/plot-pointer.tsx')
  const point = priorityLocations(snapshot).find(location => location.id === 'root')!
  const before = (await pane.find({ key: 'priority-plot' }))?.props?.source
  await pane.post(pointMessage('move', point.x, point.y), { in: 'plot-overlay' })
  expect(textContent(await pane.find({ key: 'priority-caption' }) as RenderNode)).toContain('root')
  expect((await pane.find({ key: 'priority-plot' }))?.props?.source).not.toEqual(before)
  const row = visitTree(await serializedTree(pane)).find(node => node.props?.key === 'priority:item:root')!
  expect(visitTree(row).some(node => node.props?.bold === true || node.hover?.inverse === true)).toBe(true)
  await pane.post(pointMessage('move', 0, 0), { in: 'plot-overlay' })
  expect(textContent(await pane.find({ key: 'priority-caption' }) as RenderNode)).not.toContain('root')
  expect((await pane.find({ key: 'priority-plot' }))?.props?.source).toEqual(before)
  await pane.unmount()
})

test('repeated moves over the same point do not invalidate again', async ($, on) => {
  let invalidations = 0
  on('ui.invalidate', async (_, e, next) => { invalidations++; return next(e) })
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  const point = priorityLocations(snapshot).find(location => location.id === 'child')!
  await pane.post(pointMessage('move', point.x, point.y), { in: 'plot-overlay' })
  expect(invalidations).toBeGreaterThan(0)
  const afterFirst = invalidations
  await pane.post(pointMessage('move', point.x + 1, point.y), { in: 'plot-overlay' })
  expect(invalidations).toBe(afterFirst)
  await pane.unmount()
})

test('cell-only pointer coordinates select a point and leave clears it', async ($, on) => {
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  const point = priorityLocations(snapshot).find(location => location.id === 'root')!
  await pane.post(JSON.stringify({ type: 'move', x: Math.floor(point.x / 8), y: Math.floor(point.y / 16) }), { in: 'plot-overlay' })
  expect(textContent(await pane.find({ key: 'priority-caption' }) as RenderNode)).toContain('root')
  await pane.post(JSON.stringify({ type: 'leave' }), { in: 'plot-overlay' })
  expect(textContent(await pane.find({ key: 'priority-caption' }) as RenderNode)).not.toContain('root')
  await pane.unmount()
})

test('plot hover is cleared when switching away and back', async ($, on) => {
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  const point = priorityLocations(snapshot).find(location => location.id === 'root')!
  await pane.post(pointMessage('move', point.x, point.y), { in: 'plot-overlay' })
  await pane.press({ key: 'view-chrono' })
  await pane.press({ key: 'view-priority' })
  expect(textContent(await pane.find({ key: 'priority-caption' }) as RenderNode)).not.toContain('root')
  await pane.unmount()
})

test('clicking a plotted point opens its item inspector', async ($, on) => {
  const snapshot = provenanceSnapshot()
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  const point = priorityLocations(snapshot).find(location => location.id === 'root')!
  await pane.post(pointMessage('down', point.x, point.y), { in: 'plot-overlay' })
  expect(await pane.find({ key: 'item-event:root:1' })).not.toBeUndefined()
  await pane.unmount()
})

test('clicking a plotted point pivots to its chrono item', async ($, on) => {
  const snapshot = provenanceSnapshot()
  const started = await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  const point = priorityLocations(snapshot).find(location => location.id === 'root')!
  await pane.post(pointMessage('down', point.x, point.y), { in: 'plot-overlay' })
  expect(started.viewChoice()).toBe('chrono')
  expect(await pane.find({ key: 'ask:root' })).not.toBeUndefined()
  await pane.unmount()
})

test('priority caption stays on one clipped line in a narrow pane even with a newline', async ($, on) => {
  const snapshot = provenanceSnapshot()
  const item = snapshot.items.find(item => item.id === 'root')!
  item.text = 'First line\nSecond line that must not wrap or overflow'
  item.history[0]!.text = item.text
  await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 50 } })
  const normalized = fixtureSnapshot(snapshot)
  const points = priorityPoints(normalized.items, Math.max(0, ...normalized.exchanges.map(exchange => exchange.n)))
  const point = plotLayout(points, 400, 240).find(location => location.id === 'root')!
  await pane.post(pointMessage('move', point.x, point.y), { in: 'plot-overlay' })
  const caption = textContent(await pane.find({ key: 'priority-caption' }) as RenderNode)
  expect(caption).toContain('root')
  expect(caption).not.toMatch(/[\r\n]/)
  expect([...caption].length).toBeLessThanOrEqual(50)
  await pane.unmount()
})

const RECAP_STATUS = { sessions: [{ session: 's1', covered: 4, total: 5, recaps: 2, last_recap_at: '2026-11-29T18:40:33Z', model: 'home/test', host: 'ws', headline: 'Ready to ship', ledger: {
  waiting: [{ id: 'b', text: 'Do not duplicate me', state: 'user' }], open: [{ id: 'a', text: 'Nor me', state: 'agent' }], closed: [], more_waiting: 2, more_open: 3, more_closed: 0,
} }] }
const RECAP_SHOW = 'Title: Hidden title\nNow: Ready to ship\nProgress:\n- Added tests\nWaiting on you:\n- b: Do not duplicate me\nOpen:\n- a: Nor me\nRecently closed:\n- none\n— by home/test'
const recapProcess = (argv: readonly string[]) => argv[1] === 'show' ? { stdout: snapshotJson() }
  : argv[2] === 'command -v agent-history' ? { stdout: '/h/util/agent-history' }
    : argv[1] === 'recap' ? { stdout: argv[2] === 'status' ? JSON.stringify(RECAP_STATUS) : argv[2] === 'show' ? RECAP_SHOW : argv[2] === 'ask' ? 'Ship after review.' : '{"status":"current"}' }
      : { exitCode: 1, stdout: '' }
const settleRecap = async (pane: { find(query: { key: string }): Promise<unknown> }) => {
  for (let i = 0; i < 12; i++) await pane.find({ key: 'recap-header' })
}

test('recap renders narrative and grounded chips, reveals rows, and persists collapse', async ($, on) => {
  const started = await start($, on, {}, { processRun: recapProcess })
  let pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  const text = (await serializedTree(pane)).text
  expect(text).toContain('── Recap')
  expect(text).toContain('4/5 · 2 recaps')
  expect(text).toContain('· ws/test')
  expect(text).toContain('Now: Ready to ship')
  expect(text).toContain('- Added tests')
  expect(text).not.toContain('Do not duplicate me')
  expect((await pane.find({ key: 'recap-chip:b' }))?.text).toContain('⚑ b')
  expect(text).toContain('+2 more')
  // Each group is its own labelled row, under a heading that says the recap chose them.
  expect(text).toContain('Surfaced by the recap:')
  // Labels and counts are text; the chips themselves are buttons in the same rows.
  expect(textContent(await pane.find({ key: 'recap-group:waiting' }) as RenderNode)).toMatch(/^\s*Waiting on you:\s*\+2 more$/)
  expect(textContent(await pane.find({ key: 'recap-group:open' }) as RenderNode)).toMatch(/^\s*Open:\s*\+3 more$/)
  expect((await pane.find({ key: 'recap-chip:a' }))?.text).toBe('a')
  expect(await pane.find({ key: 'recap-group:closed' })).toBeUndefined()
  // A chip shares its item's hover scope, so hovering it highlights the item's row too.
  expect((await hoverButtons(pane)).find(button => button.key === 'recap-chip:b')?.hover?.scope).toBe('item:b')
  await pane.press({ key: 'open-section-toggle' })
  await pane.press({ key: 'recap-chip:b' })
  expect((await pane.find({ key: 'open-section-toggle' }))?.text).toBe('▼')
  // Direct scroll calls are checked in register-scroll.test.ts; the kit cannot observe them.
  // An inspector can remain open while its entire section is collapsed.
  await pane.press({ key: 'open-section-toggle' })
  await pane.press({ key: 'recap-chip:b' })
  expect((await pane.find({ key: 'open-section-toggle' }))?.text).toBe('▼')
  await pane.press({ key: 'recap-toggle' })
  expect(await pane.find({ key: 'recap-body' })).toBeUndefined()
  await pane.unmount()
  await ($.session as unknown as { start: (input: SessionStartInput) => Promise<unknown> }).start({ cwd: '/work/demo', surface: 'terminal', isInteractive: true })
  pane = await $.ui.mount(PANE)
  expect(await pane.find({ key: 'recap-body' })).toBeUndefined()
  expect(started.processCalls.filter(call => call.argv[2] === 'status')).toHaveLength(1)
  await pane.unmount()
})

test('recap run and ask use the session id, refresh, and return to narrative', async ($, on) => {
  const started = await start($, on, {}, { processRun: recapProcess })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  await pane.press({ key: 'recap-run' })
  await settleRecap(pane)
  expect(started.processCalls.map(call => call.argv)).toContainEqual(['/h/util/agent-history', 'recap', 'run', 's1', '--json'])
  expect(started.processCalls.filter(call => call.argv[2] === 'status')).toHaveLength(2)
  expect((await serializedTree(pane)).text).toContain('current')
  await pane.press({ key: 'recap-ask' })
  await $.ui.input({ plugin: 'ledger', key: 'recap-question', text: 'Can we ship?' })
  await settleRecap(pane)
  expect(started.processCalls.map(call => call.argv)).toContainEqual(['/h/util/agent-history', 'recap', 'ask', 's1', 'Can we ship?'])
  expect((await serializedTree(pane)).text).toContain('Ship after review.')
  await pane.press({ key: 'recap-back' })
  expect((await serializedTree(pane)).text).toContain('Now: Ready to ship')
  await pane.unmount()
})

for (const outcome of ['busy', 'error']) test(`recap reports ${outcome} without breaking the pane`, async ($, on) => {
  await start($, on, {}, { processRun: argv => argv[2] === 'run'
    ? outcome === 'busy' ? { stdout: '{"status":"busy"}', exitCode: 1 } : { stdout: '', stderr: 'model unavailable', exitCode: 1 }
    : recapProcess(argv) })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  await pane.press({ key: 'recap-run' })
  await settleRecap(pane)
  expect((await serializedTree(pane)).text).toContain(outcome === 'busy' ? 'busy' : 'model unavailable')
  if (outcome === 'error') expect((await pane.findAll({ type: 'Text' })).some(node => node.text === '●' && node.props.color === '#f38ba8')).toBe(true)
  await pane.unmount()
})

test('recap caches missing binary failure and auto tick does not throw', async ($, on) => {
  const started = await start($, on, {})
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  expect((await serializedTree(pane)).text).toContain('agent-history not found')
  await completeTurn($)
  await settleRecap(pane)
  expect(started.processCalls.filter(call => call.argv[2] === 'command -v agent-history')).toHaveLength(1)
  await pane.unmount()
})

test('recap auto tick is background, single flight, and persisted off', async ($, on) => {
  let release!: (value: { stdout: string }) => void
  const pending = new Promise<{ stdout: string }>(resolve => { release = resolve })
  const started = await start($, on, {}, { processRun: argv => argv[2] === 'tick' ? pending : recapProcess(argv) })
  let pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  await $.turn.complete({ answer: 'Child done', agentId: 'child', isAborted: false, reason: 'answer', turnId: 'child-turn', durationMs: 1 } as never)
  await settleRecap(pane)
  expect(started.processCalls.filter(call => call.argv[2] === 'tick')).toHaveLength(0)
  await completeTurn($)
  await settleRecap(pane)
  expect((await serializedTree(pane)).text).toContain('◐')
  await completeTurn($)
  expect(started.processCalls.filter(call => call.argv[2] === 'tick')).toHaveLength(1)
  release({ stdout: '{"status":"current"}' })
  await settleRecap(pane)
  await completeTurn($)
  await settleRecap(pane)
  expect(started.processCalls.filter(call => call.argv[2] === 'tick')).toHaveLength(2)
  await pane.press({ key: 'recap-auto' })
  await pane.unmount()
  pane = await $.ui.mount(PANE)
  expect((await pane.find({ key: 'recap-auto' }))?.text).toContain('off')
  await completeTurn($)
  await settleRecap(pane)
  expect(started.processCalls.filter(call => call.argv[2] === 'tick')).toHaveLength(2)
  await pane.unmount()
})

test('recap chips reveal archived rows and clear search from other views', async ($, on) => {
  const snapshot = itemSnapshot()
  const status = { sessions: [{ ...RECAP_STATUS.sessions[0], ledger: { closed: [{ id: 'closed' }], more_closed: 1 } }] }
  await start($, on, {}, { view: 'semantic', processRun: argv => argv[1] === 'show' ? { stdout: snapshotJson(snapshot) }
    : argv[2] === 'status' ? { stdout: JSON.stringify(status) } : recapProcess(argv) })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  await $.ui.input({ plugin: 'ledger', key: 'search', text: 'no match' })
  await pane.press({ key: 'recap-chip:closed' })
  expect((await pane.find({ key: 'view-chrono' }))?.text).toContain('●')
  expect(await pane.find({ key: 'closed:closed:text' })).toBeDefined()
  await pane.unmount()
})

test('recap hides surfaced items before the first recap', async ($, on) => {
  const status = { sessions: [{ ...RECAP_STATUS.sessions[0]!, recaps: 0, ledger: { ...RECAP_STATUS.sessions[0]!.ledger, fallback: true } }] }
  await start($, on, {}, { processRun: argv => argv[2] === 'status' ? { stdout: JSON.stringify(status) } : recapProcess(argv) })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  expect(await pane.find({ key: 'recap-chip:b' })).toBeUndefined()
  expect((await serializedTree(pane)).text).not.toContain('Surfaced')
  await pane.unmount()
})

test('recap labels a fallback selection the recap did not choose', async ($, on) => {
  const status = { sessions: [{ ...RECAP_STATUS.sessions[0]!, ledger: { ...RECAP_STATUS.sessions[0]!.ledger, fallback: true } }] }
  await start($, on, {}, { processRun: argv => argv[2] === 'status' ? { stdout: JSON.stringify(status) } : recapProcess(argv) })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  expect((await serializedTree(pane)).text).toContain('Surfaced (most recent; the recap did not choose):')
  await pane.unmount()
})

test('recap explains a too-large session instead of a bare status word', async ($, on) => {
  await start($, on, {}, { processRun: argv => argv[1] === 'recap' && argv[2] === 'run'
    ? { stdout: '{"status":"too-large","estimated_tokens":322705,"budget_tokens":230000}' } : recapProcess(argv) })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  await pane.press({ key: 'recap-run' })
  await settleRecap(pane)
  const text = (await serializedTree(pane)).text
  expect(text).toContain('too large to recap: ~323K tokens > 230K budget; showing the last recap')
  await pane.unmount()
})

for (const sessions of [undefined, []]) test(`recap with ${sessions ? 'empty' : 'missing'} sessions offers run`, async ($, on) => {
  await start($, on, {}, { processRun: argv => argv[2] === 'status' ? { stdout: JSON.stringify({ sessions }) } : recapProcess(argv) })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  expect((await serializedTree(pane)).text).toContain('No recap yet — use [run].')
  expect(await pane.find({ key: 'recap-run' })).toBeDefined()
  await pane.unmount()
})

test('recap ticks without ever mounting the pane and tolerates process rejection', async ($, on) => {
  const started = await start($, on, {}, { processRun: argv => argv[2] === 'tick' ? Promise.reject(new Error('timeout')) : recapProcess(argv) })
  await completeTurn($)
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  expect(started.processCalls.map(call => call.argv)).toContainEqual(['/h/util/agent-history', 'recap', 'tick', 's1', '--json'])
  // The kit skips a throwing process handler, surfacing its own unavailable-process diagnostic.
  expect((await serializedTree(pane)).text).toContain('no implementation for process.run')
  await pane.unmount()
})

test('recap open selects this session through the existing Herdr opener', async ($, on) => {
  const started = await start($, on, {}, { env: { HERDR_ENV: '1', HERDR_BIN_PATH: '/opt/herdr' }, processRun: argv =>
    argv[1] === 'plugin' ? { stdout: '- local.agent-history enabled [local:/plugin]' }
      : argv[0] === '/plugin/open-history.py' ? { stdout: '' } : recapProcess(argv) })
  const pane = await $.ui.mount(PANE)
  await settleRecap(pane)
  await pane.press({ key: 'recap-open' })
  const call = started.processCalls.find(call => call.argv[0] === '/plugin/open-history.py')
  expect(call?.init?.env?.AGHIST_SELECT_SESSION).toBe('claude:id:s1')
  expect(call?.init?.env?.AGHIST_SELECT_ENTRY).toBeUndefined()
  await pane.unmount()
})

test('an empty priority plot ignores pointer events', async ($, on) => {
  const snapshot = provenanceSnapshot()
  snapshot.items = []
  const started = await start($, on, {}, { snapshot, view: 'priority' })
  const pane = await $.ui.mount(PANE)
  await pane.post(pointMessage('move', 20, 20), { in: 'plot-overlay' })
  await pane.post(pointMessage('down', 20, 20), { in: 'plot-overlay' })
  expect(started.viewChoice()).toBe('priority')
  expect((await serializedTree(pane)).text).toContain('No open items.')
  await pane.unmount()
})
