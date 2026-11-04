import { expect, test } from 'claude-code/testing'

import { buildBackfillPrompt, fromSnapshot, ledgerPath, stripLedgerTrailer, transcriptPath, validateBackfillOutput } from './ledger'
import type { Snapshot } from '../types'

const snapshot = (): Snapshot => ({
  v: 1,
  api: 4,
  session: { id: 's1', harness: 'claude', transcript: '/tmp/s1.jsonl', title: 'Current title' },
  exchanges: [
    { n: 1, promptId: 'p1', finalId: 'a1', prompt: 'First request', gist: 'First gist', thread: 'Build', pending: false, nodes: ['topic'] },
    { n: 2, promptId: 'p2', finalId: null, prompt: 'Follow-up', gist: '', thread: 'Build', pending: true, nodes: [] },
  ],
  items: [{ id: 'task', on: 'done', text: 'Finish task', n: 1, changedN: 2, nodes: ['topic'],
    history: [{ n: 1, k: 1, on: 'agent', text: 'Finish task' }, { n: 2, k: 1, on: 'done' }],
    turns: ['1:1', '2:1'], events: [
      { n: 1, k: 1, changes: [{ kind: 'raised', on: 'agent', text: 'Finish task' }] },
      { n: 2, k: 1, changes: [{ kind: 'state', on: 'done' }] },
    ],
  }],
  threads: [{ label: 'Build', exchanges: [1, 2] }],
  tree: [{ id: 'topic', label: 'Topic', parent: null, depth: 1, color: { fg: '#ffffff', bg: '#123456' },
    signals: { waiting: 1, owed: 2, oldestOpen: 1, lastActive: 2, blocking: 0 } }],
  links: [],
  focus: { nodes: [], by: null },
  suggestedFocus: { nodes: ['topic'], by: 'agent' },
  untagged: { items: 0, exchanges: 1 },
  anomalies: [{ n: 2, kind: 'breadth', detail: '9 branches: consider merging' }],
  compactions: [],
  titles: [{ n: 0, title: 'Auto title', by: 'auto' }],
})

const fixtureSnapshot = (source: Snapshot): Snapshot => ({
  ...source,
  exchanges: source.exchanges.map(exchange => ({ ...exchange, turns: exchange.turns ?? [{
    k: 1, trigger: 'you', startId: exchange.promptId, finalId: exchange.finalId,
    hasTrailer: exchange.gist !== undefined, items: [],
  }] })),
  threads: source.threads ?? [],
  provenance: (source as Snapshot & { provenance?: unknown }).provenance ?? [],
  items: source.items.map(item => ({ ...item,
    events: item.events ?? [],
    turns: item.turns ?? [...new Set(item.history.map(event => `${event.n}:${event.k ?? 1}`))],
  })),
})

test('backfill prompts remove trailers and output accepts only valid batch annotations', () => {
  const prompt = buildBackfillPrompt([
    { n: 3, prompt: '\n pasted request', finalText: 'Answer\n<!-- ledger {"gist":"ignore","thread":"Ignore"} -->' },
  ], 'Existing topic')
  expect(prompt).toContain('Previous thread label: Existing topic')
  expect(prompt).toContain('"n":3')
  expect(prompt).toContain('Answer')
  expect(prompt).not.toContain('<!-- ledger')
  expect(validateBackfillOutput(JSON.stringify([
    { n: 2, gist: 'Summarized release notes', thread: 'Release' },
    { n: 3, gist: 'one two three four five six seven eight nine ten eleven twelve thirteen', thread: 'Too long' },
    { n: 99, gist: 'Out of batch', thread: 'Other' },
  ]), [2, 3])).toEqual([{ n: 2, gist: 'Summarized release notes', thread: 'Release' }])
  expect(validateBackfillOutput('not JSON', [1])).toEqual([])
})

test('stripLedgerTrailer removes only standalone trailers outside code fences', () => {
  const input = `Inline <!-- ledger {"gist":"prose"} --> stays visible.\n\`\`\`md\n<!-- ledger {"gist":"fenced"} -->\n\`\`\`\nBefore.\n  <!-- ledger {"gist":"real"} -->  \nAfter.`
  expect(stripLedgerTrailer(input)).toBe(input.replace('  <!-- ledger {"gist":"real"} -->  \n', ''))
})

test('ledger and transcript paths follow their respective config roots', () => {
  expect(ledgerPath({ ledgerDir: '/l', xdgStateHome: '/x', home: '/h' }, 's')).toBe('/l/s.jsonl')
  expect(ledgerPath({ xdgStateHome: '/x', home: '/h' }, 's')).toBe('/x/ledger/s.jsonl')
  expect(ledgerPath({ home: '/h' }, 's')).toBe('/h/.local/state/ledger/s.jsonl')
  expect(transcriptPath({ configDir: '/cfg' }, '/Users/a/b_c', 's')).toBe('/cfg/projects/-Users-a-b-c/s.jsonl')
  expect(transcriptPath({ home: '/h' }, '/', 's')).toBe('/h/.claude/projects/-/s.jsonl')
})

test('fromSnapshot projects API 3 tree, colour, links, focus, signals and member placements', () => {
  const input = fixtureSnapshot(snapshot())
  const ledger = fromSnapshot(input)
  expect(ledger.tree).toEqual(input.tree)
  expect(ledger.links).toEqual([])
  expect(ledger.focus).toEqual({ nodes: [], by: null })
  expect(ledger.suggestedFocus).toEqual({ nodes: ['topic'], by: 'agent' })
  expect(ledger.untagged).toEqual({ items: 0, exchanges: 1 })
  expect(ledger.anomalies[0]?.detail).toBe('9 branches: consider merging')
  expect(ledger.threads[0]?.exchanges[0]?.nodes).toEqual(['topic'])
  expect(ledger.items?.[0]?.nodes).toEqual(['topic'])
  expect(ledger.closed).toEqual([{
    id: 'task', text: 'Finish task', n: 1, promptId: 'p1', status: 'done', closedN: 2, closedPromptId: 'p2',
  }])
})

test('fromSnapshot projects the engine-ordered provenance forest', () => {
  const provenance = [
    { id: 'root', parent: null, rel: null, depth: 0, children: ['child'], absorbed: ['absorbed'], size: 3,
      rollup: { open: 1, working: 1, waiting: 1, closed: 2, lastActive: 7 } },
    { id: 'child', parent: 'root', rel: 'split', depth: 1, children: [], absorbed: [], size: 2,
      rollup: { open: 0, working: 1, waiting: 0, closed: 0, lastActive: 6 } },
    { id: 'absorbed', parent: 'root', rel: null, depth: 1, children: [], absorbed: [], size: 1,
      rollup: { open: 0, working: 0, waiting: 0, closed: 1, lastActive: 7 } },
  ]
  const input = { ...fixtureSnapshot(snapshot()), provenance } as unknown as Snapshot
  const ledger = fromSnapshot(input)
  expect((ledger as unknown as { provenance: typeof provenance }).provenance).toEqual(provenance)
})

test('fromSnapshot requires the provenance projection from API 4', () => {
  const input = fixtureSnapshot(snapshot()) as unknown as { api: number; provenance?: unknown }
  delete input.provenance
  expect(() => fromSnapshot(input)).toThrow('Invalid snapshot provenance')
})

test('fromSnapshot rejects invalid node colors, parents, and unknown member ids', () => {
  const invalidColor = fixtureSnapshot(snapshot())
  invalidColor.tree![0]!.color.bg = '' as never
  expect(() => fromSnapshot(invalidColor)).toThrow('Invalid snapshot tree node')

  const invalidParent = fixtureSnapshot(snapshot())
  invalidParent.tree![0]!.parent = 'missing'
  expect(() => fromSnapshot(invalidParent)).toThrow('Invalid snapshot tree parent')

  const invalidMember = fixtureSnapshot(snapshot())
  invalidMember.exchanges[0]!.nodes = ['missing']
  expect(() => fromSnapshot(invalidMember)).toThrow('Invalid snapshot exchange nodes')
})
